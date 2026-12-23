import type { APIRoute } from 'astro';
import { envFrom, getSupabaseAdmin } from '@lib/supabase';
import { getLocaleFromRequest, type Locale } from '@lib/i18n';
import { maskEmailForLog } from '@lib/piiMask';
import { canonicalOrigin } from '@lib/appOrigin';
import { normalizeAndValidateEmail } from '@lib/emailNormalize';
import { checkPairedCapacity } from '@lib/pairedCapacityCheck';

export const prerender = false;

// POST /api/reserve/create
//
// Thin wrapper around create_reservation_atomic() PL/pgSQL function.
// The heavy lifting (SELECT FOR UPDATE slot lock, capacity check,
// guardian/customer dedup, all INSERTs) happens in one Postgres
// transaction on the DB side — TOCTOU-safe and orphan-free.
// This handler just validates the request, calls the RPC, maps its
// error code back to HTTP, and fires the notification emails.
//
// Payload shape (validated shallowly here — client-side wizard is the
// primary UX filter, this is defence in depth):
//
// {
//   slot_id: uuid,
//   term_id: uuid,
//   price_tier: 'regular' | 'member',
//   participants: [{ name, kana, birth_date, gender, height_cm,
//                    kart_experience_note?, photo_consent }, ...],
//   guardian: { name, kana, phone, email, postal_code?, address? },
//   emergency: { name, phone, relation },
//   signature: { type: 'drawn', image_data } | { type: 'typed', typed_name },
//   checked_safety_items: number[]
// }

export const POST: APIRoute = async ({ request, locals, clientAddress }) => {
  const env = envFrom(locals);
  const supabase = getSupabaseAdmin(env);

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }

  const {
    slot_id,
    term_id,
    price_tier,
    participants,
    guardian,
    emergency,
    signature,
    checked_safety_items,
    referral_code,
  } = body ?? {};

  // referral_code は入り口 URL の ?ref=xxx (localStorage 経由) または
  // ウィザード Step 1 の申込コード欄。予約完了後に UPDATE で
  // reservations.referral_code に書く。
  // 大文字に正規化して "kidskart"/"KIDSKART" 混在を防ぐ + 文字種を制限。
  const cleanRef = ((typeof referral_code === 'string' ? referral_code : '') || '')
    .trim()
    .toUpperCase()
    .slice(0, 60)
    .replace(/[^A-Z0-9_.-]/g, '');
  const validRef = cleanRef && /^[A-Z0-9_.-]+$/.test(cleanRef) ? cleanRef : null;

  // --- Shallow validation (defence in depth; wizard is the real filter) --
  if (!slot_id || !term_id) return json({ error: 'slot_id と term_id は必須です' }, 400);
  if (!Array.isArray(participants) || participants.length === 0) {
    return json({ error: '参加者情報が空です' }, 400);
  }
  if (!guardian?.name || !guardian?.phone || !guardian?.email) {
    return json({ error: '保護者情報が不足しています' }, 400);
  }
  // 住所 (都道府県・市区町村 + 番地) は必須。ウィザードで結合して送られてくる
  // ので、ここでは「空でない」「最低 5 文字」「数字を含む (= 番地部分の存在)」
  // の 3 条件で defense in depth バリデーション。JS を無効にして POST を直叩き
  // する bypass クライアントが都道府県だけ送って入力完了させるのを防ぐ。
  // 郵便番号は任意のまま。
  {
    const addr = (guardian?.address ?? '').trim();
    if (!addr) {
      return json({ error: '保護者の住所が未入力です' }, 400);
    }
    if (addr.length < 5 || !/\d/.test(addr)) {
      return json({ error: '保護者の住所が不完全です (都道府県・市区町村 + 番地が必要です)' }, 400);
    }
  }
  if (!emergency?.name || !emergency?.phone) {
    return json({ error: '緊急連絡先が不足しています' }, 400);
  }
  if (!signature?.type) return json({ error: '署名情報が不足しています' }, 400);
  if (signature.type === 'drawn' && !signature.image_data) {
    return json({ error: '署名が空です' }, 400);
  }
  if (signature.type === 'typed' && !signature.typed_name) {
    return json({ error: '署名（タイプ）が空です' }, 400);
  }
  if (!Array.isArray(checked_safety_items)) {
    return json({ error: '安全項目のチェックが不足しています' }, 400);
  }
  for (const p of participants) {
    if (!p.name || !p.kana || !p.birth_date || !p.gender || !p.height_cm) {
      return json({ error: '参加者情報に不足があります' }, 400);
    }
  }

  // メール正規化: 全角→半角、空白除去、非 ASCII 弾き。Resend が 422 で落として
  // サンキュー cron を毎日失敗させる事故 (2026-11-22) を入口で防ぐ。
  const emailCheck = normalizeAndValidateEmail(guardian.email);
  if (!emailCheck.ok) {
    return json({ error: emailCheck.message, field: 'guardian.email' }, 400);
  }
  const guardianEmail = emailCheck.email;

  // --- Turnstile verification (graceful skip when not configured) --------
  // If TURNSTILE_SECRET_KEY isn't set we skip — same reasoning as the
  // Resend path (dev/local should not require full prod config).
  if (env.TURNSTILE_SECRET_KEY) {
    const token = (body?.turnstile_token ?? '').trim();
    if (!token) {
      return json({ error: 'CAPTCHA チェックが未完了です', hint: 'turnstile_missing' }, 400);
    }
    try {
      const formData = new URLSearchParams();
      formData.set('secret', env.TURNSTILE_SECRET_KEY);
      formData.set('response', token);
      const ip = request.headers.get('CF-Connecting-IP') || clientAddress;
      if (ip) formData.set('remoteip', ip);
      const vr = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: formData,
      });
      const vd: any = await vr.json();
      if (!vd?.success) {
        console.warn('[reserve/create] turnstile verify failed', vd);
        return json({
          error: 'CAPTCHA 検証に失敗しました。ページを再読み込みしてお試しください',
          hint: 'turnstile_failed',
          detail: (vd?.['error-codes'] ?? []).join(','),
        }, 403);
      }
    } catch (e: any) {
      console.warn('[reserve/create] turnstile verify error:', e);
      return json({ error: 'CAPTCHA 検証中にエラーが発生しました', hint: 'turnstile_error' }, 502);
    }
  }

  // --- Paired capacity pre-check (リピート 50分/25分 連動) -----------------
  // create_reservation_atomic RPC は単体 slot の capacity しか見ないので、
  // 25分 の予約時に 50分 側の予約状況を考慮した残席を手前でチェックする。
  const pairErr = await checkPairedCapacity(supabase, {
    slotId: slot_id, requestedCount: Array.isArray(participants) ? participants.length : 1,
  });
  if (pairErr) return json({ error: pairErr.error, hint: pairErr.hint }, 409);

  // --- Single atomic RPC call --------------------------------------------
  // NOTE: 一般 WEB 予約は締切 (開始 3 時間前) チェックを DB 側で必ず通す。
  // p_bypass_cutoff は明示的に渡さない (デフォルト FALSE)。悪意ある
  // クライアントが payload に bypass_cutoff を混ぜても、この endpoint は
  // その値を無視 (RPC の別引数として渡さない) ので絶対に bypass されない。
  const { data: rpcResult, error: rpcErr } = await supabase.rpc('create_reservation_atomic', {
    payload: {
      slot_id,
      term_id,
      price_tier: price_tier === 'member' ? 'member' : 'regular',
      guardian: { ...guardian, email: guardianEmail },
      emergency,
      participants,
      signature,
      checked_safety_items,
      ip_address: request.headers.get('CF-Connecting-IP') || clientAddress || '',
      user_agent: request.headers.get('User-Agent') || '',
    },
    // p_bypass_cutoff を敢えて渡さない (DEFAULT FALSE で cutoff 判定される)
  });

  if (rpcErr) {
    // Custom SQLSTATE 'PGRSN' → domain error. Map to appropriate HTTP.
    const hint = rpcErr.hint ?? '';
    const message = rpcErr.message ?? '不明なエラー';
    if (rpcErr.code === 'PGRSN') {
      const httpCode =
        hint === 'slot_not_found' ? 404 :
        hint === 'slot_not_open'  ? 409 :
        hint === 'slot_full'      ? 409 :
        hint === 'slot_cutoff_passed' ? 409 :
        hint === 'terms_not_found' ? 400 :
        hint === 'empty_participants' || hint === 'missing_field' ? 400 :
        500;
      return json({ error: message, hint }, httpCode);
    }
    // Unexpected Postgres error
    return json({
      error: `予約の登録に失敗しました: ${message}`,
      detail: `${rpcErr.code ?? ''} ${rpcErr.details ?? ''} ${rpcErr.hint ?? ''}`.trim(),
    }, 500);
  }

  const result: any = rpcResult ?? {};
  if (!result.ok) {
    return json({ error: '予約作成が失敗しました', detail: JSON.stringify(result) }, 500);
  }

  // --- Save referral_code (best-effort, failure is non-fatal) ------------
  if (validRef && result.reservation_id) {
    const { error: refErr } = await supabase
      .from('reservations')
      .update({ referral_code: validRef })
      .eq('id', result.reservation_id);
    if (refErr) {
      console.warn('[reserve/create] failed to save referral_code:', refErr.message);
    }
  }

  // --- Fire-and-forget notification emails -------------------------------
  // Wrapped in ctx.waitUntil so Cloudflare Workers keeps the async fetch
  // alive after we return the response.
  // メール本文に埋め込む origin は PUBLIC_APP_URL を優先 (本番は常に
  // reserve.kidskart.org に固定、旧 workers.dev 経由アクセスでも影響なし)。
  const origin = canonicalOrigin(env, request);
  // 顧客側メールはリクエスト時のロケールで送信 (英語で予約した外国人には英語メール)。
  // 管理者宛て通知は常に日本語 (スタッフ向け)。
  const locale: Locale = getLocaleFromRequest(request);
  const emailPromise = sendConfirmationEmail(env, {
    to: guardianEmail,
    guardianName: guardian.name,
    guardianAddress: guardian.address ?? '',
    reservationNumber: result.reservation_number,
    status: result.status,
    dateIso: result.slot_date,
    startTime: result.slot_start_time,
    endTime: result.slot_end_time,
    courseName: result.course_name,
    participants: participants.map((p: any) => p.name),
    totalAmount: result.total_amount,
    priceTier: price_tier,
    origin,
    reservationId: result.reservation_id,
    cancelToken: result.cancel_token,
    locale,
  }).catch((e) => console.warn('[reserve/create] email send failed:', e));

  const adminEmailPromise = sendAdminNotification(env, {
    to: env.MAIL_ADMIN_TO || env.MAIL_REPLY_TO || '',
    reservationNumber: result.reservation_number,
    status: result.status,
    dateIso: result.slot_date,
    startTime: result.slot_start_time,
    endTime: result.slot_end_time,
    courseName: result.course_name,
    guardianName: guardian.name,
    guardianPhone: guardian.phone,
    guardianEmail: guardianEmail,
    participants: participants.map((p: any) => ({ name: p.name, birth_date: p.birth_date, height_cm: p.height_cm })),
    totalAmount: result.total_amount,
    priceTier: price_tier,
    origin,
    reservationId: result.reservation_id,
    slotId: slot_id,
  }).catch((e) => console.warn('[reserve/create] admin email send failed:', e));

  const runtimeCtx = (locals as any).runtime?.ctx;
  if (runtimeCtx && typeof runtimeCtx.waitUntil === 'function') {
    runtimeCtx.waitUntil(emailPromise);
    runtimeCtx.waitUntil(adminEmailPromise);
  } else {
    console.warn('[reserve/create] no runtime.ctx.waitUntil — email may be cancelled after response');
  }

  return json({
    ok: true,
    reservation_id: result.reservation_id,
    reservation_number: result.reservation_number,
    status: result.status,
  });
};

async function sendConfirmationEmail(env: Env, args: {
  to: string;
  guardianName: string;
  guardianAddress: string;
  reservationNumber: string;
  status: string;
  dateIso: string;
  startTime: string;
  endTime: string | null;
  courseName: string;
  participants: string[];
  totalAmount: number;
  priceTier: string;
  origin: string;
  reservationId: string;
  cancelToken?: string;
  locale?: Locale;
}) {
  const isEn = args.locale === 'en';
  const tr = (jp: string, en: string) => isEn ? en : jp;
  const apiKey = env.RESEND_API_KEY;
  const envKeys = Object.keys(env).sort();
  if (!apiKey) {
    console.warn('[reserve/create] SKIP email: RESEND_API_KEY not set in runtime env. Available env keys:', envKeys);
    return;
  }
  if (!args.to) {
    console.warn('[reserve/create] SKIP email: no recipient address');
    return;
  }
  // PII 保護: Cloudflare Logs は保持期間が長いので、ログには email のドメインしか出さない。
  // 送信先追跡 (gmail/icloud 等の内訳) にはこれで十分。
  console.log('[reserve/create] sending email to', maskEmailForLog(args.to), 'via Resend (key ends with', apiKey.slice(-4), ')');
  const from = env.MAIL_FROM_ADDRESS || 'noreply@kidskart.org';
  const fromName = env.MAIL_FROM_NAME || '福岡キッズカートアカデミー';
  const replyTo = env.MAIL_REPLY_TO || undefined;

  const isPending = args.status === 'pending_approval';
  const weekdayJa = ['日', '月', '火', '水', '木', '金', '土'];
  const weekdayEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const monthsEn = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const d = new Date(args.dateIso + 'T00:00:00');
  const dateLabel = isEn
    ? `${monthsEn[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} (${weekdayEn[d.getDay()]})`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 (${weekdayJa[d.getDay()]})`;
  const timeLabel = `${args.startTime.slice(0, 5)}${args.endTime ? '–' + args.endTime.slice(0, 5) : ''}`;

  const [h, m] = args.startTime.split(':').map(Number);
  const totalMin = Math.max(0, h * 60 + m - 15);
  const checkIn = `${String(Math.floor(totalMin / 60)).padStart(2, '0')}:${String(totalMin % 60).padStart(2, '0')}`;

  const subject = isEn
    ? (isPending
        ? `[Pending Approval] Booking received — ${args.reservationNumber}`
        : `[Confirmed] ${dateLabel} ${args.startTime.slice(0, 5)} ${args.courseName} — ${args.reservationNumber}`)
    : (isPending
        ? `【承認待ち】ご予約を受付けました — ${args.reservationNumber}`
        : `【予約確定】${dateLabel} ${args.startTime.slice(0, 5)} ${args.courseName} — ${args.reservationNumber}`);

  // ---- 料金に関する追加案内 (日本語メールのみ) ---------------------------
  // (a) 一般料金で予約 かつ 日本国内在住 → トヨピー会員登録で割引になる案内
  //     「よくわからず 6,500 円で予約してしまう → 現場で 4,500 円に変更」の
  //     パターンを事前に減らすため。
  // (b) 会員料金で予約 → 当日受付でトヨピー会員画面の提示をお願いする
  //
  // 外国人向け英語メールにはこの案内は出さない (トヨピー = 日本国内限定の会員)。
  const JP_PREFECTURE_RE = /(北海道|青森県|岩手県|宮城県|秋田県|山形県|福島県|茨城県|栃木県|群馬県|埼玉県|千葉県|東京都|神奈川県|新潟県|富山県|石川県|福井県|山梨県|長野県|岐阜県|静岡県|愛知県|三重県|滋賀県|京都府|大阪府|兵庫県|奈良県|和歌山県|鳥取県|島根県|岡山県|広島県|山口県|徳島県|香川県|愛媛県|高知県|福岡県|佐賀県|長崎県|熊本県|大分県|宮崎県|鹿児島県|沖縄県)/;
  const isJapanResident = JP_PREFECTURE_RE.test(args.guardianAddress || '');
  const showMemberRecommendation = !isEn && isPending === false && args.priceTier === 'regular' && isJapanResident;
  const showMemberCardReminder = !isEn && args.priceTier === 'member';

  const detailUrl = `${args.origin}/reserve/complete/${args.reservationId}`;
  const cancelUrl = args.cancelToken ? `${args.origin}/reserve/cancel/${args.cancelToken}` : '';

  const text = isEn ? [
    `Dear ${args.guardianName},`,
    '',
    isPending
      ? 'Your booking request has been received.'
      : 'Your booking is confirmed. We look forward to seeing you.',
    '',
    `▼ Booking Details`,
    `Booking number: ${args.reservationNumber}`,
    `Status: ${isPending ? 'Awaiting approval' : 'Confirmed'}`,
    `Course: ${args.courseName}`,
    `Date: ${dateLabel}`,
    `Time: ${timeLabel}`,
    `Check-in from: ${checkIn} (15 min before start)`,
    `Participants: ${args.participants.join(', ')} (${args.participants.length})`,
    `Total: ¥${args.totalAmount.toLocaleString()}`,
    '',
    `▼ Booking details page`,
    detailUrl,
    '',
    ...(cancelUrl ? [`▼ Cancel booking`, cancelUrl, ''] : []),
    isPending
      ? "We'll review and send a confirmation shortly."
      : 'Please wear sneakers on the day. Jumpsuit and helmet are provided free. Gloves gifted on first visit, please bring your own from 2nd visit.',
    '',
    '━━━━━━━━━━━━━━━━━━━━',
    'Fukuoka Kids Kart Academy / A-One Circuit',
    '✉️ info@kidskart.org',
    '📞 +81-92-927-1177',
    '🌐 https://kidskart.org/',
    '━━━━━━━━━━━━━━━━━━━━',
  ].join('\n') : [
    `${args.guardianName} 様`,
    '',
    isPending
      ? '福岡キッズカートアカデミーへのご予約を受付けました。'
      : 'ご予約が確定しました。ご参加をお待ちしております。',
    '',
    `▼ 予約内容`,
    `予約番号: ${args.reservationNumber}`,
    `状態: ${isPending ? '承認待ち' : '確定'}`,
    `コース: ${args.courseName}`,
    `日付: ${dateLabel}`,
    `時間: ${timeLabel}`,
    `受付開始: ${checkIn}（開始15分前）`,
    `参加者: ${args.participants.join('・')} (${args.participants.length}名)`,
    `料金: ¥${args.totalAmount.toLocaleString()}（${args.priceTier === 'member' ? '会員' : '一般'}）`,
    '',
    `▼ 予約詳細ページ`,
    detailUrl,
    '',
    ...(cancelUrl ? [`▼ キャンセルはこちら`, cancelUrl, ''] : []),
    isPending
      ? '当社確認のうえ、あらためて確定通知をお送りします。'
      : '当日は運動靴でお越しください。つなぎ・ヘルメットは当社で無料貸出します（長袖長ズボン不要）。軍手は初回のみプレゼント、2 回目以降はご持参をお願いします。',
    '',
    ...(showMemberRecommendation ? [
      '▼ 💡 トヨピー会員料金のご案内',
      'ご予約時にご存知なかった場合: 「トヨピー会員」(入会無料) にご登録いただくと、1 名 ¥4,500 (一般より ¥2,000 お得) で参加できます。',
      '  🚗 事前登録はこちら: https://family-fukuoka-toyopet.com/pre-regist.html',
      '  ℹ️ トヨピー会員について: https://fukuoka-toyopet.jp/file/special/18101/21013/kids_membership/index.html',
      '当日受付でもその場でご登録・適用可能です。詳しくは当日スタッフまでお気軽にお尋ねください。',
      '',
    ] : []),
    ...(showMemberCardReminder ? [
      '▼ 📱 当日のお願い',
      'トヨピー会員料金でご予約いただきましたので、当日の受付時に「トヨピー会員画面」をスタッフにご提示ください (スマホ画面で可)。',
      '',
      'まだ会員登録がお済みでない方: 下記から事前登録いただくか、当日受付時にその場でもご登録いただけます (どちらも入会無料)。',
      '  🚗 事前登録はこちら: https://family-fukuoka-toyopet.com/pre-regist.html',
      '  ℹ️ トヨピー会員について: https://fukuoka-toyopet.jp/file/special/18101/21013/kids_membership/index.html',
      '',
    ] : []),
    '▼ 🔔 開催のお知らせを受け取る',
    '新しいスケジュールが公開されたら通知を受け取れます:',
    '  💬 LINE 友達追加: https://line.me/R/ti/p/@kidskart',
    '',
    '━━━━━━━━━━━━━━━━━━━━',
    '福岡キッズカートアカデミー / エーワンサーキット',
    '✉️ info@kidskart.org',
    '📞 092-927-1177',
    '🌐 https://kidskart.org/',
    '━━━━━━━━━━━━━━━━━━━━',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'ja'}"><head><meta charset="UTF-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:'Hiragino Maru Gothic ProN','Hiragino Sans',sans-serif;color:#163048;line-height:1.7;margin:0;padding:1.5rem;background:#f4f9fc">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:12px;padding:1.5rem 1.3rem;border:1px solid #d8e6f0">
    <div style="text-align:center;font-size:2rem;margin-bottom:.4rem">${isPending ? '⏳' : '✅'}</div>
    <h2 style="text-align:center;margin:0 0 .4rem;font-size:1.2rem">${
      tr(
        isPending ? 'ご予約を受付けました' : 'ご予約が確定しました',
        isPending ? 'Booking received' : 'Booking confirmed',
      )
    }</h2>
    <p style="text-align:center;margin:0 0 1rem;color:#3d556f;font-size:.9rem">${
      isEn ? `Dear ${escapeHtml(args.guardianName)},` : `${escapeHtml(args.guardianName)} 様`
    }</p>
    <table style="width:100%;border-collapse:collapse;font-size:.88rem;margin-bottom:1rem">
      <tr><td style="padding:.4rem 0;color:#7d8fa0;font-size:.74rem;font-weight:700">${tr('予約番号', 'Booking #')}</td><td style="padding:.4rem 0;text-align:right;font-family:monospace;color:#1a7fb8;font-weight:800">${escapeHtml(args.reservationNumber)}</td></tr>
      <tr><td style="padding:.4rem 0;color:#7d8fa0;font-size:.74rem;font-weight:700;border-top:1px dashed #d8e6f0">${tr('状態', 'Status')}</td><td style="padding:.4rem 0;text-align:right;border-top:1px dashed #d8e6f0">${isPending
        ? `<span style="background:rgba(255,201,67,.2);color:#e5631a;padding:2px 8px;border-radius:100px;font-weight:800;font-size:.74rem">${tr('承認待ち', 'Awaiting approval')}</span>`
        : `<span style="background:rgba(164,214,94,.2);color:#7eb13a;padding:2px 8px;border-radius:100px;font-weight:800;font-size:.74rem">${tr('確定', 'Confirmed')}</span>`}</td></tr>
      <tr><td style="padding:.4rem 0;color:#7d8fa0;font-size:.74rem;font-weight:700;border-top:1px dashed #d8e6f0">${tr('コース', 'Course')}</td><td style="padding:.4rem 0;text-align:right;border-top:1px dashed #d8e6f0">${escapeHtml(args.courseName)}</td></tr>
      <tr><td style="padding:.4rem 0;color:#7d8fa0;font-size:.74rem;font-weight:700;border-top:1px dashed #d8e6f0">${tr('日付', 'Date')}</td><td style="padding:.4rem 0;text-align:right;font-family:monospace;border-top:1px dashed #d8e6f0">${escapeHtml(dateLabel)}</td></tr>
      <tr><td style="padding:.4rem 0;color:#7d8fa0;font-size:.74rem;font-weight:700;border-top:1px dashed #d8e6f0">${tr('時間', 'Time')}</td><td style="padding:.4rem 0;text-align:right;font-family:monospace;border-top:1px dashed #d8e6f0">${escapeHtml(timeLabel)}</td></tr>
      <tr style="background:rgba(255,201,67,.1)"><td style="padding:.5rem .5rem;color:#7d8fa0;font-size:.74rem;font-weight:700">${tr('受付開始', 'Check-in')}</td><td style="padding:.5rem .5rem;text-align:right;font-family:monospace;color:#e5631a;font-weight:800">${escapeHtml(checkIn)} <span style="font-size:.68rem;color:#7d8fa0;font-weight:400;font-family:sans-serif">${tr('（開始15分前）', '(15 min before start)')}</span></td></tr>
      <tr><td style="padding:.4rem 0;color:#7d8fa0;font-size:.74rem;font-weight:700;border-top:1px dashed #d8e6f0">${tr('参加者', 'Participants')}</td><td style="padding:.4rem 0;text-align:right;border-top:1px dashed #d8e6f0">${escapeHtml(args.participants.join(isEn ? ', ' : '・'))} (${args.participants.length}${isEn ? '' : '名'})</td></tr>
      <tr><td style="padding:.4rem 0;color:#7d8fa0;font-size:.74rem;font-weight:700;border-top:1px dashed #d8e6f0">${tr('料金', 'Total')}</td><td style="padding:.4rem 0;text-align:right;font-family:monospace;border-top:1px dashed #d8e6f0">¥${args.totalAmount.toLocaleString()}${isEn ? '' : `（${args.priceTier === 'member' ? '会員' : '一般'}）`}</td></tr>
    </table>
    <p style="text-align:center;margin:1rem 0">
      <a href="${detailUrl}" style="display:inline-block;padding:.7rem 1.4rem;background:linear-gradient(135deg,#ff8a3d,#e5631a);color:#fff;text-decoration:none;border-radius:8px;font-weight:800">${tr('予約詳細を開く', 'Open booking details')}</a>
    </p>
    ${cancelUrl ? `<p style="text-align:center;margin:.5rem 0 1rem;font-size:.78rem"><a href="${cancelUrl}" style="color:#c73854;text-decoration:none;font-weight:700">${tr('🚫 予約をキャンセルする', '🚫 Cancel this booking')}</a></p>` : ''}
    ${showMemberRecommendation ? `<div style="background:#fff8e5;border:1px solid #ffd98a;border-radius:10px;padding:.9rem 1rem;margin:1rem 0;font-size:.84rem;color:#8a5a00;line-height:1.6">
      <div style="font-weight:800;color:#a66b00;font-size:.95rem;margin-bottom:.3rem">💡 トヨピー会員料金のご案内</div>
      ご予約時にご存知なかった場合: <strong>「トヨピー会員」(入会無料)</strong> にご登録いただくと、1 名 <strong>¥4,500</strong> (一般より ¥2,000 お得) で参加できます。<br>
      <div style="margin-top:.6rem;display:flex;flex-wrap:wrap;gap:.4rem">
        <a href="https://family-fukuoka-toyopet.com/pre-regist.html" style="display:inline-block;padding:.4rem .8rem;background:#fff;border:1px solid #e8a833;border-radius:6px;color:#a66b00;text-decoration:none;font-weight:700;font-size:.8rem">🚗 事前登録はこちら</a>
        <a href="https://fukuoka-toyopet.jp/file/special/18101/21013/kids_membership/index.html" style="display:inline-block;padding:.4rem .8rem;background:#fff;border:1px solid #ddd;border-radius:6px;color:#555;text-decoration:none;font-weight:700;font-size:.8rem">ℹ️ 会員について</a>
      </div>
      <div style="margin-top:.6rem;font-size:.78rem;color:#8a5a00">当日受付でもその場でご登録・適用可能です。</div>
    </div>` : ''}
    ${showMemberCardReminder ? `<div style="background:#eef7ff;border:1px solid #cde8f8;border-radius:10px;padding:.9rem 1rem;margin:1rem 0;font-size:.84rem;color:#1a5a8a;line-height:1.6">
      <div style="font-weight:800;color:#1a7fb8;font-size:.95rem;margin-bottom:.3rem">📱 当日のお願い</div>
      トヨピー会員料金でご予約いただきました。<br>
      当日の受付時に、<strong>「トヨピー会員画面」をスタッフにご提示</strong>ください (スマホ画面で OK)。
      <div style="margin-top:.7rem;padding-top:.6rem;border-top:1px dashed #cde8f8;font-size:.8rem;color:#1a5a8a">
        <strong>まだ会員登録がお済みでない方へ</strong>: 事前登録または当日その場でもご登録いただけます (どちらも入会無料)。
      </div>
      <div style="margin-top:.5rem;display:flex;flex-wrap:wrap;gap:.4rem">
        <a href="https://family-fukuoka-toyopet.com/pre-regist.html" style="display:inline-block;padding:.4rem .8rem;background:#fff;border:1px solid #1a7fb8;border-radius:6px;color:#1a7fb8;text-decoration:none;font-weight:700;font-size:.8rem">🚗 事前登録はこちら</a>
        <a href="https://fukuoka-toyopet.jp/file/special/18101/21013/kids_membership/index.html" style="display:inline-block;padding:.4rem .8rem;background:#fff;border:1px solid #ddd;border-radius:6px;color:#555;text-decoration:none;font-weight:700;font-size:.8rem">ℹ️ 会員について</a>
      </div>
    </div>` : ''}
    ${isPending
      ? `<p style="font-size:.82rem;color:#3d556f;background:rgba(255,201,67,.1);padding:.7rem;border-radius:8px;border:1px solid rgba(255,201,67,.4);margin:0 0 1rem">${tr('当社にて内容を確認のうえ、あらためて確定通知をお送りします。', "We'll review your booking and send a confirmation shortly.")}</p>`
      : (isEn
          ? '<div style="font-size:.82rem;color:#3d556f;background:rgba(58,169,232,.08);padding:.8rem;border-radius:8px;border:1px solid #cae7f7;margin:0 0 1rem;line-height:1.7"><strong style="color:#1a7fb8">What to Bring</strong><ul style="margin:.5rem 0 0;padding-left:1.2rem"><li><strong>Sneakers</strong> (please bring your own)</li><li>Jumpsuit & helmet: <strong>provided free</strong></li><li>Gloves: <strong>gifted on first visit</strong>, please bring your own from 2nd visit</li></ul></div>'
          : '<div style="font-size:.82rem;color:#3d556f;background:rgba(58,169,232,.08);padding:.8rem;border-radius:8px;border:1px solid #cae7f7;margin:0 0 1rem;line-height:1.7"><strong style="color:#1a7fb8">当日の装備について</strong><ul style="margin:.5rem 0 0;padding-left:1.2rem"><li><strong>運動靴</strong>(ご持参ください)</li><li>つなぎ・ヘルメット: 当社で<strong>無料貸出</strong>(長袖長ズボン不要)</li><li>軍手: <strong>初回のみプレゼント</strong>、2 回目以降はご持参ください</li></ul></div>')
    }

    ${isEn ? '' : `<div style="background:linear-gradient(135deg,rgba(6,199,85,.06),rgba(6,199,85,.02));border:1px solid #06c755;border-radius:10px;padding:.9rem;margin:1rem 0;text-align:center">
      <div style="font-weight:800;color:#06c755;font-size:.9rem;margin-bottom:.4rem">🔔 開催のお知らせを受け取る</div>
      <p style="font-size:.76rem;color:#3d556f;margin:0 0 .7rem">新しいスケジュールが公開されたら通知を受け取れます</p>
      <p style="margin:0">
        <a href="https://line.me/R/ti/p/@kidskart" style="display:inline-block;padding:.55rem 1.1rem;background:#06c755;color:#fff;text-decoration:none;border-radius:6px;font-weight:800;font-size:.82rem">💬 LINE 友達追加</a>
      </p>
    </div>`}

    <p style="text-align:center;font-size:.72rem;color:#7d8fa0;margin:1.5rem 0 0;border-top:1px solid #d8e6f0;padding-top:1rem">
      ${tr('福岡キッズカートアカデミー / エーワンサーキット', 'Fukuoka Kids Kart Academy / A-One Circuit')}<br>
      ✉️ <a href="mailto:info@kidskart.org" style="color:#1a7fb8;text-decoration:none">info@kidskart.org</a> / 📞 <a href="tel:0929271177" style="color:#1a7fb8;text-decoration:none">${isEn ? '+81-92-927-1177' : '092-927-1177'}</a><br>
      🌐 <a href="https://kidskart.org/" style="color:#1a7fb8;text-decoration:none">kidskart.org</a>
    </p>
  </div>
</body></html>`;

  const body: any = {
    from: `${fromName} <${from}>`,
    to: [args.to],
    subject,
    text,
    html,
  };
  if (replyTo) body.reply_to = replyTo;

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`Resend ${r.status}: ${t.slice(0, 200)}`);
  }
}

async function sendAdminNotification(env: Env, args: {
  to: string;
  reservationNumber: string;
  status: string;
  dateIso: string;
  startTime: string;
  endTime: string | null;
  courseName: string;
  guardianName: string;
  guardianPhone: string;
  guardianEmail: string;
  participants: Array<{ name: string; birth_date: string; height_cm: number }>;
  totalAmount: number;
  priceTier: string;
  origin: string;
  reservationId: string;
  slotId: string;
}) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[admin-notif] SKIP: RESEND_API_KEY not set');
    return;
  }
  if (!args.to) {
    console.warn('[admin-notif] SKIP: MAIL_ADMIN_TO not set');
    return;
  }
  const from = env.MAIL_FROM_ADDRESS || 'noreply@kidskart.org';
  const fromName = env.MAIL_FROM_NAME || '福岡キッズカートアカデミー';

  const isPending = args.status === 'pending_approval';
  const weekdayJa = ['日', '月', '火', '水', '木', '金', '土'];
  const d = new Date(args.dateIso + 'T00:00:00');
  const dateLabel = `${d.getMonth() + 1}/${d.getDate()} (${weekdayJa[d.getDay()]})`;
  const timeLabel = `${args.startTime.slice(0, 5)}${args.endTime ? '–' + args.endTime.slice(0, 5) : ''}`;

  const subject = isPending
    ? `【承認待ち予約】${dateLabel} ${args.startTime.slice(0, 5)} ${args.courseName} ${args.guardianName}様 (${args.participants.length}名)`
    : `【新規予約】${dateLabel} ${args.startTime.slice(0, 5)} ${args.courseName} ${args.guardianName}様 (${args.participants.length}名)`;

  const partList = args.participants
    .map((p) => `${p.name}(${p.birth_date} · ${p.height_cm}cm)`)
    .join(' / ');

  const slotUrl = `${args.origin}/admin/slots/${args.slotId}`;
  const resUrl = `${args.origin}/reserve/complete/${args.reservationId}`;

  const text = [
    `新規予約が入りました${isPending ? '（承認待ち）' : ''}。`,
    '',
    `予約番号: ${args.reservationNumber}`,
    `コース  : ${args.courseName}`,
    `日時   : ${dateLabel} ${timeLabel}`,
    `参加者  : ${partList}`,
    `保護者  : ${args.guardianName} / ${args.guardianPhone} / ${args.guardianEmail}`,
    `料金   : ¥${args.totalAmount.toLocaleString()} (${args.priceTier === 'member' ? '会員' : '一般'})`,
    '',
    `▼ スロット詳細（当日運用）`,
    slotUrl,
    '',
    `▼ 予約詳細`,
    resUrl,
    '',
    '━━━━━━━━━━━━━━━━━━━━',
    'ASMS 自動通知',
    '━━━━━━━━━━━━━━━━━━━━',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:'Hiragino Sans',sans-serif;color:#163048;margin:0;padding:1rem;background:#f4f9fc">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;padding:1.2rem 1.3rem;border:1px solid #d8e6f0">
    <div style="font-size:.72rem;color:#7d8fa0;font-family:monospace;margin-bottom:.5rem">ASMS 自動通知</div>
    <h2 style="margin:0 0 .8rem;font-size:1.1rem;color:${isPending ? '#e5631a' : '#7eb13a'}">
      ${isPending ? '⏳ 承認待ち予約が入りました' : '✅ 新規予約が入りました'}
    </h2>
    <table style="width:100%;border-collapse:collapse;font-size:.86rem;margin-bottom:1rem">
      <tr><td style="padding:.35rem 0;color:#7d8fa0;font-size:.72rem;font-weight:700;width:5.5em">予約番号</td><td style="padding:.35rem 0;font-family:monospace;color:#1a7fb8;font-weight:800">${escapeHtml(args.reservationNumber)}</td></tr>
      <tr><td style="padding:.35rem 0;color:#7d8fa0;font-size:.72rem;font-weight:700;border-top:1px dashed #d8e6f0">コース</td><td style="padding:.35rem 0;border-top:1px dashed #d8e6f0">${escapeHtml(args.courseName)}</td></tr>
      <tr><td style="padding:.35rem 0;color:#7d8fa0;font-size:.72rem;font-weight:700;border-top:1px dashed #d8e6f0">日時</td><td style="padding:.35rem 0;font-family:monospace;border-top:1px dashed #d8e6f0">${escapeHtml(dateLabel)} ${escapeHtml(timeLabel)}</td></tr>
      <tr><td style="padding:.35rem 0;color:#7d8fa0;font-size:.72rem;font-weight:700;border-top:1px dashed #d8e6f0;vertical-align:top">参加者</td><td style="padding:.35rem 0;border-top:1px dashed #d8e6f0">${escapeHtml(partList)}</td></tr>
      <tr><td style="padding:.35rem 0;color:#7d8fa0;font-size:.72rem;font-weight:700;border-top:1px dashed #d8e6f0;vertical-align:top">保護者</td><td style="padding:.35rem 0;border-top:1px dashed #d8e6f0">
        ${escapeHtml(args.guardianName)}<br>
        <span style="font-family:monospace;font-size:.76rem;color:#3d556f">📞 ${escapeHtml(args.guardianPhone)}</span><br>
        <span style="font-family:monospace;font-size:.76rem;color:#3d556f">✉️ ${escapeHtml(args.guardianEmail)}</span>
      </td></tr>
      <tr><td style="padding:.35rem 0;color:#7d8fa0;font-size:.72rem;font-weight:700;border-top:1px dashed #d8e6f0">料金</td><td style="padding:.35rem 0;font-family:monospace;color:#e5631a;font-weight:800;border-top:1px dashed #d8e6f0">¥${args.totalAmount.toLocaleString()} (${args.priceTier === 'member' ? '会員' : '一般'})</td></tr>
    </table>
    <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem">
      <a href="${slotUrl}" style="flex:1;padding:.6rem 1rem;background:#3aa9e8;color:#fff;text-decoration:none;border-radius:6px;font-weight:800;font-size:.84rem;text-align:center">📋 スロット詳細（当日運用）</a>
      <a href="${resUrl}" style="flex:1;padding:.6rem 1rem;background:#f4f9fc;color:#163048;border:1px solid #d8e6f0;text-decoration:none;border-radius:6px;font-weight:700;font-size:.84rem;text-align:center">予約詳細</a>
    </div>
    ${isPending ? '<p style="margin:1rem 0 0;padding:.6rem;background:rgba(255,201,67,.15);border:1px solid rgba(255,201,67,.4);border-radius:6px;font-size:.78rem">承認制コースです。管理画面から確認 → 確定通知を保護者へお送りください。</p>' : ''}
  </div>
</body></html>`;

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `${fromName} <${from}>`,
      to: [args.to],
      subject,
      text,
      html,
    }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`Resend admin-notif ${r.status}: ${t.slice(0, 200)}`);
  }
  console.log('[admin-notif] sent to', args.to);
}

function escapeHtml(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>
  )[c]);
}

function json(obj: any, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
