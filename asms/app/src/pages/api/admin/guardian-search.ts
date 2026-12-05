import type { APIRoute } from 'astro';
import { envFrom, getSupabaseAdmin } from '@lib/supabase';
import { verifySameOrigin } from '@lib/adminAuth';

export const prerender = false;

// GET /api/admin/guardian-search?q=<name_or_phone_or_kana>
//
// 電話対応中に「過去に予約してくれた保護者」を検索して、
// 追加予約 (リピート) をワンクリックで作成するための検索 API。
//
// 検索キー:
//   - phone: 数字のみ抽出して prefix 一致 (ILIKE 'num%')
//   - name:  部分一致 (ILIKE %q%)
//   - kana:  部分一致 (ILIKE %q%)
//   いずれかにヒットすればマッチ (OR)
//
// 返す情報:
//   - guardian_id, name, phone, kana
//   - last_reservation: { id, slot_date, course_name, reservation_number }
//   (PII の email/住所は返さない — フォーム側で遷移後に取得する)

type GuardianResult = {
  id: string;
  name: string;
  phone: string;
  kana: string;
  last_reservation: {
    id: string;
    reservation_number: string;
    slot_date: string;
    course_name: string;
  } | null;
};

export const GET: APIRoute = async ({ request, locals }) => {
  const originErr = verifySameOrigin(request);
  if (originErr) return json({ error: `cross-origin blocked: ${originErr}` }, 403);

  const env = envFrom(locals);
  const supabase = getSupabaseAdmin(env);

  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim();
  if (q.length < 2) {
    return json({ results: [], note: 'q は 2 文字以上を指定してください' });
  }

  // 検索条件を組み立て: phone (数字のみ) か name/kana のテキスト
  const digitsOnly = q.replace(/[^0-9]/g, '');
  const esc = q.replace(/[\\%_]/g, (c) => `\\${c}`);
  const filters: string[] = [];
  if (digitsOnly.length >= 2) filters.push(`phone.ilike.${digitsOnly}%`);
  filters.push(`name.ilike.%${esc}%`);
  filters.push(`kana.ilike.%${esc}%`);

  const { data: rows, error } = await supabase
    .from('guardians')
    .select('id, name, kana, phone')
    .or(filters.join(','))
    .limit(10);
  if (error) {
    return json({ error: `search failed: ${error.message}` }, 500);
  }
  const guardians = (rows ?? []) as Array<{ id: string; name: string; kana: string; phone: string }>;

  // 各 guardian の直近 reservation を 1 件ずつ取る (effective = cancelled 以外、最新)
  const results: GuardianResult[] = [];
  for (const g of guardians) {
    const { data: lastRes } = await supabase
      .from('reservations')
      .select('id, reservation_number, slots(date, courses(name))')
      .eq('guardian_id', g.id)
      .neq('status', 'cancelled')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    const lr: any = lastRes;
    results.push({
      id: g.id,
      name: g.name,
      phone: g.phone,
      kana: g.kana,
      last_reservation: lr ? {
        id: lr.id,
        reservation_number: lr.reservation_number,
        slot_date: lr.slots?.date ?? '',
        course_name: lr.slots?.courses?.name ?? '',
      } : null,
    });
  }

  // 「直近予約がある人」を優先、無い人は末尾に
  results.sort((a, b) => {
    const da = a.last_reservation?.slot_date ?? '';
    const db = b.last_reservation?.slot_date ?? '';
    return db.localeCompare(da);
  });

  return json({ results });
};

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
