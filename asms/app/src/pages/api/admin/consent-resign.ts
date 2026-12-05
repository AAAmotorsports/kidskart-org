import type { APIRoute } from 'astro';
import { envFrom, getSupabaseAdmin } from '@lib/supabase';
import { verifySameOrigin } from '@lib/adminAuth';

export const prerender = false;

// POST /api/admin/consent-resign
//
// 既存予約に対して「iPad での本人署名」を事後に追加する。
// 典型シナリオ: 代理予約・電話予約・続けて予約で typed 署名
// ("[代理入力] 保護者名" 等) になっていた予約に、お客様来場時に
// iPad で本人署名を取り直す。
//
// consents テーブルは append-only (監査証跡維持) なので、既存の行は
// 一切書き換えず、新しい行を 1 件 INSERT する。 /admin/reception/[id]
// では consented_at 降順で取ってくるので、新しい方が「現在の署名」として
// 表示される (既存 UI 変更なし)。
//
// Body:
//   {
//     reservation_id: uuid,
//     image_data: string,  // data:image/png;base64,... (drawn canvas)
//     consenter_name?: string,  // 省略時は保護者名
//   }
//
// Response: { ok: true, consent_id, consented_at }

export const POST: APIRoute = async ({ request, locals, clientAddress }) => {
  const originErr = verifySameOrigin(request);
  if (originErr) return json({ error: `cross-origin blocked: ${originErr}` }, 403);

  const env = envFrom(locals);
  const supabase = getSupabaseAdmin(env);

  let body: any;
  try { body = await request.json(); }
  catch { return json({ error: 'invalid JSON' }, 400); }

  const reservationId: string = body?.reservation_id ?? '';
  const imageData: string = body?.image_data ?? '';
  const explicitConsenterName: string = (body?.consenter_name ?? '').trim();

  if (!reservationId) return json({ error: 'reservation_id は必須です' }, 400);
  if (!imageData || !imageData.startsWith('data:image/')) {
    return json({ error: '署名画像 (data:image/...) が未指定です' }, 400);
  }

  // 1) 予約と直近 consent を取得 (term_id / safety_items を流用するため)
  const { data: res, error: resErr } = await supabase
    .from('reservations')
    .select(`
      id, status,
      guardians(name),
      consents(id, consented_at, term_id, term_version, term_body_snapshot, term_hash_snapshot,
               consenter_name, checked_safety_items, declaration_text)
    `)
    .eq('id', reservationId)
    .maybeSingle();
  if (resErr) return json({ error: `予約取得失敗: ${resErr.message}` }, 500);
  if (!res) return json({ error: '予約が見つかりません' }, 404);
  if ((res as any).status === 'cancelled') {
    return json({ error: 'キャンセル済みの予約には署名を追加できません' }, 409);
  }

  const existingConsents: any[] = ((res as any).consents ?? []) as any[];
  if (existingConsents.length === 0) {
    return json({ error: '元の同意記録が見つかりません (予約ロジック異常)' }, 500);
  }
  // 最新 consent を元ネタに (term は揃える)
  const latest = [...existingConsents].sort(
    (a, b) => (b.consented_at ?? '').localeCompare(a.consented_at ?? ''),
  )[0];

  const consenterName = explicitConsenterName
    || (res as any).guardians?.name
    || latest.consenter_name
    || 'お客様';

  const ipHeader = request.headers.get('CF-Connecting-IP') || clientAddress || '';
  const isIpLike = /^[0-9a-fA-F:.]+$/.test(ipHeader);

  // 2) 新しい consent 行を INSERT (drawn 署名)
  const { data: inserted, error: insErr } = await supabase
    .from('consents')
    .insert({
      reservation_id: reservationId,
      term_id: latest.term_id,
      term_version: latest.term_version,
      term_body_snapshot: latest.term_body_snapshot,
      term_hash_snapshot: latest.term_hash_snapshot,
      consenter_name: consenterName,
      signature_type: 'drawn',
      signature_typed_name: null,
      signature_image_key: imageData,
      ip_address: isIpLike ? ipHeader : null,
      user_agent: '[consent-resign] ' + (request.headers.get('User-Agent') || ''),
      checked_safety_items: latest.checked_safety_items,
      declaration_text: latest.declaration_text,
    })
    .select('id, consented_at')
    .maybeSingle();
  if (insErr || !inserted) {
    console.warn('[consent-resign] insert failed:', insErr?.message);
    return json({ error: `同意記録の保存に失敗しました: ${insErr?.message ?? 'unknown'}` }, 500);
  }

  return json({
    ok: true,
    consent_id: (inserted as any).id,
    consented_at: (inserted as any).consented_at,
  });
};

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
