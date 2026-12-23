// =============================================================================
// Paired capacity 検証 (サーバ側、/api/reserve/create と /api/admin/* 用)
//
// create_reservation_atomic RPC 自体はまだ paired 考慮していないので、
// その手前で admin / anon どちらの経路でも「25分 は 50分 の残りを見て判定する」
// チェックを入れる。これが true を返したら RPC 側で slot_full が返るのと同じ
// 扱いで 409 を返す。
//
// 使い方:
//   const err = await checkPairedCapacity(supabaseAdmin, {
//     slotId, requestedCount
//   });
//   if (err) return json(err, 409);
// =============================================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { pairedRemaining, REPEAT_30_CODE, REPEAT_60_CODE } from './pairedCapacity';

export type PairedCheckResult =
  | null
  | { error: string; hint: string; remaining: number };

export async function checkPairedCapacity(
  admin: SupabaseClient,
  args: { slotId: string; requestedCount: number },
): Promise<PairedCheckResult> {
  const { slotId, requestedCount } = args;

  // 対象 slot
  const { data: slot, error: slotErr } = await admin
    .from('slots')
    .select('id, date, start_time, capacity, status, courses(code)')
    .eq('id', slotId)
    .maybeSingle();
  if (slotErr || !slot) return null; // 判定不能なら素通し (RPC が slot_not_found を返す)

  const code = (slot as any).courses?.code ?? '';
  if (code !== REPEAT_30_CODE && code !== REPEAT_60_CODE) return null;

  const pairCode = code === REPEAT_60_CODE ? REPEAT_30_CODE : REPEAT_60_CODE;

  // 同日同時刻のペア slot
  const { data: siblings } = await admin
    .from('slots')
    .select('id, date, start_time, capacity, courses(code)')
    .eq('date', (slot as any).date)
    .eq('start_time', (slot as any).start_time)
    .neq('status', 'cancelled');
  const same = ((siblings ?? []) as any[]).filter((s) => s.id !== slotId && (s.courses?.code ?? '') === pairCode);
  if (same.length === 0) return null; // ペアが無ければ単独扱い → RPC に任せる

  // 自分 + ペアの予約人数を集計
  const allIds = [slotId, ...same.map((s: any) => s.id)];
  const { data: resRows } = await admin
    .from('reservations')
    .select('id, slot_id')
    .in('slot_id', allIds)
    .neq('status', 'cancelled');
  const resToSlot = new Map<string, string>();
  const resIds: string[] = [];
  for (const r of (resRows ?? []) as any[]) {
    resToSlot.set(r.id, r.slot_id);
    resIds.push(r.id);
  }
  const reserved = new Map<string, number>();
  if (resIds.length > 0) {
    const { data: parts } = await admin
      .from('reservation_participants')
      .select('reservation_id, attendance_status')
      .in('reservation_id', resIds)
      .neq('attendance_status', 'cancelled');
    for (const p of (parts ?? []) as any[]) {
      const sid = resToSlot.get(p.reservation_id);
      if (sid) reserved.set(sid, (reserved.get(sid) ?? 0) + 1);
    }
  }

  const allSlots = [
    { id: slotId, date: (slot as any).date, start_time: (slot as any).start_time,
      capacity: (slot as any).capacity, courses: { code } },
    ...same.map((s: any) => ({
      id: s.id, date: s.date, start_time: s.start_time,
      capacity: s.capacity, courses: { code: s.courses?.code ?? '' },
    })),
  ];
  const remaining = pairedRemaining(allSlots[0] as any, allSlots as any, reserved);

  if (requestedCount > remaining) {
    return {
      error: code === REPEAT_30_CODE
        ? `リピート 25分 の残席が不足しています (残 ${remaining} 名、要求 ${requestedCount} 名)。同時間帯のリピート 50分 の予約状況により残席が変動します。`
        : `リピート 50分 の残席が不足しています (残 ${remaining} 名、要求 ${requestedCount} 名)。`,
      hint: 'slot_full',
      remaining,
    };
  }
  return null;
}
