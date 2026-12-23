// =============================================================================
// Paired capacity: リピート練習 50分 と 25分 の席の連動ロジック
//
// 背景:
//   同じ時間帯 (例: 15:00-15:50) にリピート練習 50分 (course.code='repeat_60')
//   と リピート練習 25分 (code='repeat_30') の slot を同時に走らせる運用。
//   物理的には同じカート・コースを共有している。
//     - 50分 の人は 50分まるまる使う (= 25分 x 2 枠を占有)
//     - 25分 の人は 25分だけ使う (前半 or 後半、どちらか 1 枠)
//     - 物理 capacity = 8 人 / 25分 枠
//
//   したがって 25分 の実効残席は 50分 予約数によって変動する:
//     25分 残り = (8 - 50分 予約数) × 2 − 25分 予約数
//     50分 が 8 名で埋まったら → 25分 は常に 0 (非表示扱い)
//
// 使い方:
//   const info = computePairedCapacity({ slots: allSlotsSameDay, reservedBy: { slotId: count } });
//   info.remainingFor(slotId) → 連動を考慮した残席数
//   info.isFullFor(slotId) → true なら表示を「満席」に
//
// 無関係なコース (体験教室 taiken 等) は従来通り slot.capacity - reserved を返す。
// =============================================================================

export const REPEAT_60_CODE = 'repeat_60'; // リピート練習 50分
export const REPEAT_30_CODE = 'repeat_30'; // リピート練習 25分

export type MinimalSlot = {
  id: string;
  date: string;         // YYYY-MM-DD
  start_time: string;   // HH:MM:SS or HH:MM
  capacity: number;
  courses?: { code?: string } | null;
};

export type PairedCapacityInput = {
  slots: MinimalSlot[];
  reservedBy: Map<string, number> | Record<string, number>;
};

export type PairedCapacityInfo = {
  remainingFor: (slotId: string) => number;
  isFullFor: (slotId: string) => boolean;
  /** For debugging / display: どの slot と pair してるか */
  pairFor: (slotId: string) => { pairedSlot: MinimalSlot | null; myCode: string | null };
};

function toMap(x: Map<string, number> | Record<string, number>): Map<string, number> {
  if (x instanceof Map) return x;
  const m = new Map<string, number>();
  for (const k of Object.keys(x)) m.set(k, Number(x[k] ?? 0));
  return m;
}

function hhmm(t: string): string {
  return (t || '').slice(0, 5);
}

/** 同 日 + 同 start_time で repeat_60 / repeat_30 を対応付ける */
function findPair(slot: MinimalSlot, all: MinimalSlot[]): MinimalSlot | null {
  const myCode = slot.courses?.code ?? '';
  const pairCode =
    myCode === REPEAT_60_CODE ? REPEAT_30_CODE :
    myCode === REPEAT_30_CODE ? REPEAT_60_CODE : null;
  if (!pairCode) return null;
  const key = `${slot.date}|${hhmm(slot.start_time)}`;
  for (const s of all) {
    if (s.id === slot.id) continue;
    if ((s.courses?.code ?? '') !== pairCode) continue;
    if (`${s.date}|${hhmm(s.start_time)}` === key) return s;
  }
  return null;
}

/**
 * 残席計算 (単発版)。slotId 1 つに対して「同日のすべての slot リスト」と
 * 予約数 map を渡すと、paired 考慮した残席を返す。
 *
 * 動作:
 *   - repeat_60: 従来通り capacity - reserved
 *     ただし 25分 slot (pair) が存在する時、25分 からの予約も 50分 枠を
 *     消費する扱いにはしない (50分 は単純に 8 枠だけ気にする)
 *   - repeat_30: `(repeat_60.capacity - repeat_60_reserved) × 2 - repeat_30_reserved`
 *     (repeat_60 が 1 名増えるごとに 25分 の受け入れ枠が 2 名減る)
 *   - その他: 従来通り capacity - reserved
 */
export function pairedRemaining(
  slot: MinimalSlot,
  allSlotsSameDay: MinimalSlot[],
  reservedByInput: Map<string, number> | Record<string, number>,
): number {
  const reservedBy = toMap(reservedByInput);
  const code = slot.courses?.code ?? '';
  const mine = reservedBy.get(slot.id) ?? 0;

  if (code === REPEAT_30_CODE) {
    const pair = findPair(slot, allSlotsSameDay); // repeat_60
    if (pair) {
      const pairReserved = reservedBy.get(pair.id) ?? 0;
      const effCap = Math.max(0, (pair.capacity - pairReserved) * 2);
      return Math.max(0, effCap - mine);
    }
    // ペアが無ければ単独扱い (capacity そのまま)
    return Math.max(0, slot.capacity - mine);
  }

  // repeat_60 と その他: 従来通り
  return Math.max(0, slot.capacity - mine);
}

/**
 * まとめて残席 map を作る版 (ページ側で使うのに便利)。
 */
export function computePairedCapacity(input: PairedCapacityInput): PairedCapacityInfo {
  const reservedBy = toMap(input.reservedBy);
  return {
    remainingFor: (slotId: string) => {
      const s = input.slots.find((x) => x.id === slotId);
      if (!s) return 0;
      return pairedRemaining(s, input.slots, reservedBy);
    },
    isFullFor: (slotId: string) => {
      const s = input.slots.find((x) => x.id === slotId);
      if (!s) return true;
      return pairedRemaining(s, input.slots, reservedBy) <= 0;
    },
    pairFor: (slotId: string) => {
      const s = input.slots.find((x) => x.id === slotId);
      if (!s) return { pairedSlot: null, myCode: null };
      return {
        pairedSlot: findPair(s, input.slots),
        myCode: s.courses?.code ?? null,
      };
    },
  };
}
