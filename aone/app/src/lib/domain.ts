// A-ONE 予約システムの共通型・ラベル・整形。
//
// ★ 受付可否の判定ロジックはここには置かない。
//   ルールは DB 関数 (aone_check_availability / aone_day_state) が唯一の正。
//   ここにあるのは「DB が返した結果をどう見せるか」だけ。

export type ReservationKind = 'sport' | 'rp' | 'charter' | 'night';
export type Session = 'am' | 'pm';
export type CategoryStatus = 'open' | 'limited' | 'closed' | 'off';

export const KIND_LABELS: Record<ReservationKind, string> = {
  sport: 'スポーツ走行',
  rp: 'レースパック (RP)',
  charter: '貸切',
  night: 'ナイター',
};

export const KIND_SHORT: Record<ReservationKind, string> = {
  sport: '走行',
  rp: 'RP',
  charter: '貸切',
  night: 'ナイター',
};

export const STATUS_LABELS: Record<string, string> = {
  confirmed: '確定',
  contact_wait: '連絡待ち',
  checking: '確認中',
  completed: '完了',
  cancelled: 'キャンセル',
  no_show: '無断キャンセル',
};

export const CONTACT_METHOD_LABELS: Record<string, string> = {
  phone: '電話',
  email: 'メール',
  line: 'LINE',
  counter: '店頭',
  other: 'その他',
};

export const CHARTER_TYPE_LABELS: Record<string, string> = {
  with_karts: 'レンタルカート付き',
  course_only: 'コースのみ',
};

export const SOURCE_LABELS: Record<string, string> = {
  web: 'Web',
  phone: '電話',
  counter: '店頭',
  admin: '管理',
};

/**
 * 営業状況 — 営業しているかどうか。受付可否に影響する。
 *
 * 既定は「営業中」。closed / cancelled の日は予約を受け付けない
 * (判定は aone_check_availability。ここにあるのはラベルだけ)。
 */
export const BUSINESS_LABELS: Record<string, string> = {
  open: '営業中',
  checking: '営業確認中',
  cancelled: '走行中止',
  closed: '休業',
};

export const BUSINESS_EMOJI: Record<string, string> = {
  open: '🏁',
  checking: '❓',
  cancelled: '🚫',
  closed: '🈳',
};

/** 表示順 (管理画面のボタンの並び) */
export const BUSINESS_ORDER = ['open', 'checking', 'cancelled', 'closed'] as const;

/**
 * 路面状況 — 営業状況とは別軸。**受付可否には一切影響しない**。
 * 未設定 (null) のときは何も表示しない (雨の日に「ドライ」と出したら嘘になる)。
 */
export const SURFACE_LABELS: Record<string, string> = {
  dry: 'ドライ',
  wet: 'ウェット',
  drying: 'ウェット→ドライ',
  heavy_wet: 'ヘビーウェット',
};

export const SURFACE_EMOJI: Record<string, string> = {
  dry: '☀️',
  wet: '💧',
  drying: '🌤',
  heavy_wet: '🌧',
};

export const SURFACE_ORDER = ['dry', 'wet', 'drying', 'heavy_wet'] as const;

/** 路面状況の表示文字列 (未設定なら null) */
export function surfaceText(status?: string | null): string | null {
  if (!status) return null;
  return `${SURFACE_EMOJI[status] ?? ''} 路面 ${SURFACE_LABELS[status] ?? status}`.trim();
}

/**
 * イベントの参加申込 (エントリー) の様式。
 *
 * 走行の予約とは別台帳 (aone_event_entries)。聞く項目が違ううえ、
 * 走行枠を消費しないため (イベント日は予定が終日止めている)。
 */
export const ENTRY_TYPE_LABELS: Record<string, string> = {
  sprint: 'スプリント (レンタルカート)',
  endurance: '耐久 (レンタルカート)',
  series: 'RMC (マイカート)',
};

/** 管理画面のプルダウンの並び。使う頻度の高い順 */
export const ENTRY_TYPE_ORDER = ['sprint', 'endurance', 'series'] as const;

/**
 * 参加クラスの選択肢。RMC (マイカート) だけで使う。
 * レンタルカートの耐久・スプリントにクラス分けは無い。
 */
export const RACE_CLASSES = ['Light', 'Junior', 'Mini', 'Micro', 'ビギナー', 'SS'] as const;

export const ENTRY_STATUS_LABELS: Record<string, string> = {
  received: '受付済み',
  confirmed: '参加確定',
  cancelled: '取り消し',
};

/** 申込者の呼び方。耐久はチーム代表、ほかは本人 */
export function entryPersonLabel(type: string): string {
  return type === 'endurance' ? '代表者' : '参加者';
}

/** 「20,000 円 / チーム」。金額未設定なら null (「お問い合わせ」表示にする) */
export function entryPriceLabel(price: number | null, unit: string): string | null {
  if (price == null) return null;
  return `${yen(price)} / ${unit === 'team' ? 'チーム' : '人'}`;
}

export const BLOCK_KIND_LABELS: Record<string, string> = {
  race: 'レース',
  event: 'イベント',
  kids_event: 'キッズイベント',
  charter: '貸切',
  maintenance: 'メンテナンス',
  closed: '臨時休業',
  other: 'その他',
};

/**
 * 種別ラベルを頭に付ける予定の種類。
 *
 * レース・イベントは「何のイベントか」が伝わる方がよいので付ける。
 * 臨時休業・メンテナンス・貸切は、付けた名前だけで意味が通るうえ、
 * 付けると「臨時休業 休業日」のように二重になるので付けない。
 */
const BLOCK_PREFIXED_KINDS = new Set(['race', 'event', 'kids_event']);

/** 予定 (レース・イベント・臨時休業など) の表示名 */
export function blockLabel(kind: string, label?: string | null): string {
  const name = (label ?? '').trim();
  const kindLabel = BLOCK_KIND_LABELS[kind] ?? kind;

  if (!name) return kindLabel;
  // 名前が種別を含んでいれば、付けても二重になるだけ
  if (!BLOCK_PREFIXED_KINDS.has(kind) || name.includes(kindLabel)) return name;
  return `${kindLabel} ${name}`;
}

export const BLOCK_SCOPE_LABELS: Record<string, string> = {
  all: '終日すべて停止',
  am: '午前のみ停止',
  pm: '午後のみ停止',
  time: '指定時間のみ停止',
  sport: 'スポーツ走行のみ停止',
  rp: 'RP のみ停止',
  category: '特定カテゴリーのみ停止',
  only_category: '指定したカテゴリーだけ走れる (ほかは停止)',
};

/** ○ △ ✕ — の記号 (「今日走れる？」表示 — 仕様 7) */
export const STATUS_MARK: Record<CategoryStatus, string> = {
  open: '○',
  limited: '△',
  closed: '✕',
  off: '—',
};

export const STATUS_TEXT: Record<CategoryStatus, string> = {
  open: '走れます',
  limited: '残りわずか',
  closed: '受付停止',
  off: '対象外',
};

/**
 * カテゴリー 1 つの状態を利用者向けの一言にする。
 *
 * A-ONE の運用: カート・ミニバイクは予約なしの飛び込みでも走れるが、
 * キッズカートとその他 (大型バイク等) は事前予約が必要 (仕様外の実運用ルール)。
 * 「走れます」と出したせいでキッズの子が来て走れない、という事故を防ぐため、
 * 予約が要るカテゴリーは必ず「要予約」と出す。
 *
 * なお 'limited' (△ 残りわずか) はスポーツ走行では使わない (2026-08 オーナー指示)。
 * DB 側 (0007) が open / closed / off しか返さないので、この分岐は保険。
 */
export function categoryText(c: {
  status: CategoryStatus;
  requires_reservation?: boolean;
  walk_in_ok?: boolean;
  running?: boolean;
}): string {
  if (c.status === 'off') return '対象外';
  if (c.status === 'closed') return '受付停止';
  if (c.walk_in_ok) return c.status === 'limited' ? '走れます (残りわずか)' : '走れます';
  return c.status === 'limited' ? '要予約 (残りわずか)' : '要予約';
}

const WD = ['日', '月', '火', '水', '木', '金', '土'];

/**
 * 「クオ様」「田中さん」のように敬称込みで登録された名前から敬称を落とす。
 * 表示時に「様」を足すので、そのままだと「クオ様 様」になってしまう。
 * (DB 側にも同じ処理の aone_strip_honorific がある — 公開名の生成用)
 */
export function stripHonorific(name: string | null | undefined): string {
  return (name ?? '').trim().replace(/(様|さま|サマ|さん|サン|御中)\s*$/, '').trim();
}

/** 表示用の「○○ 様」。敬称が二重にならないようにする */
export function nameWithHonorific(name: string | null | undefined): string {
  const base = stripHonorific(name);
  return base ? `${base} 様` : '';
}

export function jaDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return `${y}年${m}月${d}日 (${WD[dowOf(iso)]})`;
}

/** 2026-08-26T06:21:50Z → 8/26 15:21 (JST)。管理画面の対応履歴などに使う */
export function jaDateTime(iso: string): string {
  const d = new Date(iso);
  const p = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  }).format(d);
  return p;
}

export function jaDateShort(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${Number(m)}/${Number(d)} (${WD[dowOf(iso)]})`;
}

/** ISO 日付 (YYYY-MM-DD) の曜日番号。タイムゾーンに依存しない計算。 */
export function dowOf(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function weekdayJa(iso: string): string {
  return WD[dowOf(iso)];
}

/** JST の「今日」を YYYY-MM-DD で返す (Worker は UTC で動くため必須) */
export function todayJst(): string {
  return isoInJst(new Date());
}

/** JST の「いま」の HH:MM */
export function nowHmJst(d: Date = new Date()): string {
  return new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(11, 16);
}

export function isoInJst(d: Date): string {
  const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

/** YYYY-MM-DD に日数を足す */
export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

/**
 * 「今日走れる？」で、いま何を見せるべきか (2026-08 オーナー確認)。
 *
 *   〜 コースオープン (8:30)      … 準備中。「8:30 コースオープン」と出す
 *   コースオープン 〜 クローズ    … 営業中
 *   クローズ (17:30) 〜 切替 (18:00) … 本日は終了しました
 *   切替 (18:00) 〜 24:00         … **翌日**を出す (もう今日の情報は要らない)
 *
 * 切り替え時刻はコースクローズの 30 分後。営業時間を変えれば一緒に動く。
 * 日付をまたいだあとは自然に「当日の準備中」に戻る (0:00〜8:30)。
 *
 * ★ これは **表示だけ**。予約の受付可否には一切かかわらない
 *   (受付判定は SQL 側 = `aone_check_availability` が唯一の正)。
 */
export type OpenPhase = 'before_open' | 'open' | 'after_close';

export interface DayFocus {
  /** 画面の主役にする日 */
  date: string;
  /** 18 時を過ぎて翌日に切り替わっているか */
  is_tomorrow: boolean;
  phase: OpenPhase;
  /** 翌日に切り替わる時刻 (HH:MM) */
  switch_time: string;
}

export const PHASE_LABELS: Record<OpenPhase, string> = {
  before_open: '準備中',
  open: '営業中',
  after_close: '本日は終了',
};

export const PHASE_EMOJI: Record<OpenPhase, string> = {
  before_open: '🕗',
  open: '🏁',
  after_close: '🌙',
};

/** HH:MM に分を足す (24 時を超えたら 23:59 で止める) */
function addMinutesHm(hm: string, minutes: number): string {
  const [h, m] = hm.split(':').map(Number);
  const t = h * 60 + m + minutes;
  if (t >= 24 * 60) return '23:59';
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

export function dayFocus(
  hours: { course_open?: string | null; course_close?: string | null } | null | undefined,
  today: string = todayJst(),
  nowHm: string = nowHmJst(),
): DayFocus {
  const open = hhmm(hours?.course_open) || '08:30';
  const close = hhmm(hours?.course_close) || '17:30';
  const switchTime = addMinutesHm(close, 30);

  if (nowHm >= switchTime) {
    return { date: addDays(today, 1), is_tomorrow: true, phase: 'before_open', switch_time: switchTime };
  }
  const phase: OpenPhase = nowHm < open ? 'before_open' : nowHm < close ? 'open' : 'after_close';
  return { date: today, is_tomorrow: false, phase, switch_time: switchTime };
}

/**
 * 頭に出すバッジ。臨時休業・走行中止は営業状況が勝つ
 * (時間帯より「今日はやっていない」ほうが大事)。
 */
export function openBadge(business: string, phase: OpenPhase): {
  label: string; emoji: string; tone: 'ok' | 'soft' | 'warn' | 'ng';
} {
  if (business === 'cancelled' || business === 'closed') {
    return { label: BUSINESS_LABELS[business] ?? business, emoji: BUSINESS_EMOJI[business] ?? '🚫', tone: 'ng' };
  }
  if (business === 'checking') {
    return { label: BUSINESS_LABELS.checking, emoji: BUSINESS_EMOJI.checking, tone: 'warn' };
  }
  return {
    label: PHASE_LABELS[phase],
    emoji: PHASE_EMOJI[phase],
    tone: phase === 'open' ? 'ok' : 'soft',
  };
}

/** 「本日は 8:30 コースオープンです」の 1 行。営業していない日は出さない */
export function openNote(
  business: string, f: DayFocus, courseOpen?: string | null,
): string | null {
  if (business === 'cancelled' || business === 'closed') return null;
  if (f.phase !== 'before_open') return null;
  // 見出しなので「08:30」ではなく「8:30」と書く (サイトのほかの表記に合わせる)
  const t = (hhmm(courseOpen) || '08:30').replace(/^0/, '');
  return `${f.is_tomorrow ? '明日' : '本日'}は ${t} コースオープンです`;
}

/**
 * 月のプルダウンに出す選択肢。
 *
 * 「8 月に 12 月の予定を見たい」が実運用でよくあるのに、前月・翌月ボタンだけだと
 * 4 回押すことになる。過去は 3 か月、先は 12 か月まで出す
 * (レースの予定は年内ぶんまでしか立たない)。
 *
 * 今見ている月がこの範囲の外なら、それも足す。選ぶ手段が消えるのを防ぐため。
 */
export function monthOptions(
  currentYm: string,
  todayIso: string = todayJst(),
): { ym: string; label: string }[] {
  const thisYm = todayIso.slice(0, 7);
  const [ty, tm] = thisYm.split('-').map(Number);
  const list: string[] = [];
  for (let i = -3; i <= 12; i++) {
    const d = new Date(Date.UTC(ty, tm - 1 + i, 1));
    list.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  if (/^\d{4}-\d{2}$/.test(currentYm) && !list.includes(currentYm)) {
    list.push(currentYm);
    list.sort();
  }
  return list.map((ym) => {
    const [y, m] = ym.split('-').map(Number);
    return { ym, label: `${y}年${m}月${ym === thisYm ? ' (今月)' : ''}` };
  });
}

/**
 * YYYY-MM-DD に月を足す (3 か月後のフォローメール用)。
 *
 * 足した先に同じ日が無いときは月末に丸める (5/31 の 3 か月前 → 2/28)。
 * 丸めた日は前後の日と重なることがあるが、送信済み列で二重送信は防げる。
 * 逆に丸めないと 2 月ぶんのフォローが誰にも届かなくなる。
 */
export function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

export function hhmm(t: string | null | undefined): string {
  return t ? t.slice(0, 5) : '';
}

/**
 * キャンセル規定。文面が画面とメールで食い違わないよう、ここ 1 か所に置く。
 *
 * レンタル (レースパック・貸切・ナイター) は 2026-09 にオーナー確認で改定:
 *   前日 18 時までの連絡は無料 / 当日のキャンセルは 50% / 連絡なしは 100%。
 * スポーツ走行は天候の影響が大きいので、これまでどおり当日でも無料。
 */
export const CANCEL_POLICY_RENTAL = [
  '前日 18 時までにご連絡いただければ、キャンセル料はいただきません。',
  '当日のキャンセルは、料金の 50% を申し受けます。',
  'ご連絡のないキャンセル (無断キャンセル) は、料金 100% を申し受けます。',
] as const;

export const CANCEL_POLICY_SPORT_LINES = [
  '天候の影響が大きいため、当日でもご連絡いただければキャンセル可能です (キャンセル料なし)。',
  '当日ご連絡のないキャンセル (無断キャンセル) は、料金 100% を申し受けます。',
] as const;

/** その予約に当てはまるキャンセル規定。持ち込みのスポーツ走行だけ別。 */
export function cancelPolicyLines(kind: string | null | undefined): readonly string[] {
  return kind === 'sport' ? CANCEL_POLICY_SPORT_LINES : CANCEL_POLICY_RENTAL;
}

/**
 * ご予約不要のレンタルカート走行の出し方。
 * 午前だけレースで埋まっている日があるので、午前 / 午後で分ける
 * (2026-09 オーナー指摘: 13 日は午前 ✕・午後 ○)。
 * 走れない日は null を返す — その日は休業やレースの名前が別に出ている。
 */
export function rentalMark(am: boolean, pm: boolean): string | null {
  if (am && pm) return 'レンタルカート ○';
  if (pm) return 'レンタルカート ○ 午後のみ';
  if (am) return 'レンタルカート ○ 午前のみ';
  return null;
}

/**
 * 午前だけ / 午後だけのときに添える印。両方またはどちらでもないときは null。
 * イベント名の横 (「レンタルカート耐久レース AM」) と、
 * 予約の入口 (「PM レンタルカートの予約」) の両方で使う。
 */
export function sessionTag(am: boolean, pm: boolean): 'AM' | 'PM' | null {
  if (am && !pm) return 'AM';
  if (pm && !am) return 'PM';
  return null;
}

/** 予定が午前だけ / 午後だけのときの印 (scope から)。 */
export function blockSessionTag(scope: string | null | undefined): 'AM' | 'PM' | null {
  return scope === 'am' ? 'AM' : scope === 'pm' ? 'PM' : null;
}

export function yen(n: number | null | undefined): string {
  return n == null ? '—' : `¥${n.toLocaleString('ja-JP')}`;
}

/** 予約 1 件の時間帯を人が読める形にする */
export function timeRangeLabel(r: {
  kind: string;
  session?: string | null;
  start_time?: string | null;
  end_time?: string | null;
}): string {
  if (r.kind === 'sport') {
    return r.session === 'am' ? 'AM (9:00〜12:00)' : 'PM (13:00〜16:30)';
  }
  const s = hhmm(r.start_time);
  const e = hhmm(r.end_time);
  return e ? `${s}〜${e}` : s;
}

/**
 * お客様にお見せする時間。**レースパックは開始時刻だけ**を出す
 * (2026-09 オーナー依頼。「13:00〜14:30」ではなく「13:00〜」)。
 * 90 分は目安で、実際に終わる時刻は当日の混み具合で動く。終わりまで書くと
 * 守れない約束になってしまう。
 * ★ 表示だけの話。`end_time` は枠の埋まり具合 (aone_rp_peak_groups) を
 *   数えるのに要るので、DB には今までどおり入れる — 消すと二重予約が起きる。
 * ★ ナイターのレースパックは対象外。あちらの終了時刻はスタッフが手で入れた
 *   約束の時刻で、自動で足した目安ではない
 */
export function customerTimeLabel(r: {
  kind: string;
  session?: string | null;
  start_time?: string | null;
  end_time?: string | null;
}): string {
  const s = hhmm(r.start_time);
  if (r.kind === 'rp' && s) return `${s}〜`;
  return timeRangeLabel(r);
}

/**
 * お客様がどこから来たか (?from=)。自動メールの効き目を数えるための目印。
 *
 * ★ DB 側の check 制約 (0034) と**同じ並び**にしておく。ここに無い値を
 *   送っても DB が捨てるだけだが、増やすときは両方を直す
 * ★ 入力経路 (source: web / 電話 / 店頭 / 管理) とは別の軸。
 *   メールのリンクから入った Web 予約は source=web / referrer=followup になる
 */
export const REFERRERS = ['followup', 'thanks', 'reminder', 'widget', 'schedule'] as const;

export type Referrer = (typeof REFERRERS)[number];

export const REFERRER_LABELS: Record<Referrer, string> = {
  followup: 'フォロー (3 か月後)',
  thanks: 'お礼 (当日)',
  reminder: 'リマインド (前日)',
  widget: 'ホームページの枠',
  schedule: 'スケジュール',
};

/** 自動メールのうち、送信数と予約数を並べて見たいもの (管理トップの集計) */
export const MAIL_REFERRERS: readonly Referrer[] = ['reminder', 'thanks', 'followup'];

/**
 * URL から拾った ?from= を安全な値に直す。知らない文字列は捨てる
 * (URL のパラメータは誰でも書き換えられるので、素通りさせると集計が汚れる)
 */
export function safeReferrer(v: string | null | undefined): Referrer | null {
  const s = (v ?? '').trim().toLowerCase();
  return (REFERRERS as readonly string[]).includes(s) ? (s as Referrer) : null;
}

/**
 * **空き状況の ○ 一覧**に出すカテゴリーの並び (2026-11 オーナー指示)。
 *
 * 同じ枠にまとめてあるもの (GR カート → カート) は **代表のカテゴリーに畳む**。
 * 「表示はカートだけでいい」— どれが予約できるかの話なので、同じ枠のものを
 * 2 行並べても、お客様には同じことしか伝わらない。
 *
 * ★ 使うのは「今日走れる？」(`/`・`/api/public/today`) **だけ**。
 *   スケジュールに出る「**その日に走る種類**」は畳まない — GR カートで
 *   予約が入ったら「GR カート」と出す (2026-12 現場からの依頼)。
 *   「予約できるか」と「何が走るか」は別の話。混ぜないこと
 * ★ 畳むのは表示だけ。予約フォームの選択肢からは外さない —
 *   お客様に選んでもらえないと「GR カートで来る」ことが分からない
 * ★ `running` は**まとめた側からも拾う**。GR カートだけ予約が入っている日も
 *   ○ 一覧では「カートが走っている」と出したい (消すと何も出なくなる)。
 */
export function foldCategories<
  T extends { code: string; class_group?: string | null; running?: boolean },
>(list: readonly T[] | null | undefined): T[] {
  const all = list ?? [];
  return all
    .filter((c) => !c.class_group)
    .map((head) => {
      const members = all.filter((c) => c.class_group === head.code);
      if (members.length === 0) return head;
      return { ...head, running: Boolean(head.running) || members.some((m) => m.running) };
    });
}

/**
 * 金額が人数・台数と合っていないか (2026-11 の事故)。
 *
 * 「手入力」「会計済」の予約は、人数を変えても金額が据え置かれる。これは
 * 値引きや精算済みの額を守るための意図した動きだが、**据え置かれていることが
 * どこにも出ない**ため、7 名の予約に 8 名分の金額が入ったまま当日を迎えた。
 *
 * 合っていないときだけ「本来の額」を返す。画面はこれが返ったら ⚠ を出す。
 *
 * ★ 金額の計算そのものは SQL 側 (`aone_auto_amount`) が唯一の正。ここで
 *   単価を掛け算し直さないこと — 表示と実際がズレる、いちばんタチの悪いバグになる。
 *   `amount_auto` は DB がトリガーで入れてくれる (0037)。
 */
export function amountMismatch(r: {
  amount?: number | null;
  amount_auto?: number | null;
}): number | null {
  if (r.amount == null || r.amount_auto == null) return null;
  return r.amount === r.amount_auto ? null : r.amount_auto;
}
