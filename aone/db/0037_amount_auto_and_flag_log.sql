-- =============================================================================
-- 金額のズレに気づけるようにする / 「手入力」を解除できるようにする
-- =============================================================================
-- 2026-11、7 名の予約に 8 名分の 52,800 円が入ったまま当日を迎えた。
-- 履歴を追うと、登録した日 (5 名のとき) に 52,800 円を手入力してあり、
-- そのあと 5 → 8 → 7 名と変わっても金額は据え置かれていた。
--
-- **システムは指示どおりに動いていた。** 問題は 3 つ:
--   1. 据え置かれていることが**どこにも出ない** (画面にもメールにも)
--   2. 一度「手入力」になると**画面から元に戻せない**
--   3. 会計済・手入力の切り替えが**履歴に残らない**ので、後から追えない
--
-- ここで入れるもの:
--   * aone_reservations.amount_auto … 「自動計算ならいくらか」を常に持つ。
--     画面はこれと amount を見比べて ⚠ を出す
--     (TypeScript 側で料金計算を再実装しないため。§1)
--   * aone_set_admin_flags() … 会計済・手入力・メモ・タグ・金額をまとめて変え、
--     **何が変わったかを履歴に残す**
-- =============================================================================

alter table aone_reservations
  add column if not exists amount_auto integer;

comment on column aone_reservations.amount_auto is
  '自動計算ならいくらになるか。手入力・会計済で据え置かれていても必ず入れる。'
  'amount と食い違っていたら画面に ⚠ を出す (0037)';

-- -----------------------------------------------------------------------------
-- 1. 作成時 — amount_auto を必ず入れる
-- -----------------------------------------------------------------------------
create or replace function aone_fill_amount() returns trigger
language plpgsql as $$
begin
  -- コースのみの貸切は都度見積り。自動計算の対象外なので amount_auto も持たない
  if new.charter_type = 'course_only' then
    new.amount_auto := null;
    if new.amount is not null then
      new.amount_manual := true;
    end if;
    return new;
  end if;

  -- ★ 手入力でも「本来いくらか」は必ず持っておく (0037)
  new.amount_auto := aone_auto_amount(new.kind, new.night_kind, new.party_size,
                                      new.vehicle_count, new.start_time, new.end_time);

  if new.amount is not null then
    new.amount_manual := true;   -- 明示的に渡された金額は尊重する
    return new;
  end if;

  new.amount := new.amount_auto;
  return new;
end;
$$;

drop trigger if exists aone_res_fill_amount on aone_reservations;
create trigger aone_res_fill_amount before insert on aone_reservations
  for each row execute function aone_fill_amount();

-- -----------------------------------------------------------------------------
-- 2. 変更時 — 据え置くときも amount_auto だけは更新する
-- -----------------------------------------------------------------------------
create or replace function aone_recalc_amount() returns trigger
language plpgsql as $$
declare
  v_auto integer;
begin
  -- コースのみの貸切は自動計算の対象外。入れた金額をそのまま尊重する
  if new.charter_type = 'course_only' then
    new.amount_auto := null;
    if new.amount is distinct from old.amount and new.amount is not null then
      new.amount_manual := true;
    end if;
    return new;
  end if;

  v_auto := aone_auto_amount(new.kind, new.night_kind, new.party_size,
                             new.vehicle_count, new.start_time, new.end_time);

  -- ★ 据え置く行でも「いま計算したらいくらか」は入れ直す。
  --   これが無いと、人数を変えても画面がズレに気づけない (0037)
  new.amount_auto := v_auto;

  -- 自動計算と違う金額を入れた = 値引き等の意図がある。以後は上書きしない
  if new.amount is distinct from old.amount
     and new.amount is distinct from v_auto then
    new.amount_manual := true;
    return new;
  end if;

  -- 手入力された金額と、会計済みのものは触らない
  if new.amount_manual or new.is_paid then
    return new;
  end if;

  -- 自動計算のままの行。常に現在の内容から計算し直す
  if v_auto is not null then
    new.amount := v_auto;
  end if;

  return new;
end;
$$;

drop trigger if exists aone_res_recalc_amount on aone_reservations;
create trigger aone_res_recalc_amount before update on aone_reservations
  for each row execute function aone_recalc_amount();

-- -----------------------------------------------------------------------------
-- 3. 既存の行に amount_auto を入れる
-- -----------------------------------------------------------------------------
-- ★ トリガーを**止めてから**入れる。止めずに UPDATE すると、単価を変えたあとの
--   古い予約まで新しい単価で計算し直してしまう
--   (「単価を変えても過去の予約の金額は変わらない」という約束を破る)。
--   0017 で一括 UPDATE がトリガーを踏んで事故を起こしている。同じ轍を踏まない
alter table aone_reservations disable trigger aone_res_recalc_amount;

update aone_reservations set amount_auto =
  case when charter_type = 'course_only' then null
       else aone_auto_amount(kind, night_kind, party_size,
                             vehicle_count, start_time, end_time) end
where amount_auto is null;

alter table aone_reservations enable trigger aone_res_recalc_amount;

-- -----------------------------------------------------------------------------
-- 4. 会計済・手入力の切り替えを履歴に残す
-- -----------------------------------------------------------------------------
-- これまで管理画面の「会計済にする」「メモ」は表を直接書き換えていたため、
-- **誰がいつ切り替えたのか分からなかった** (2026-11 に実際に追えなかった)。
-- ここを通せば aone_reservation_events に 1 行残る。
--
-- amount_manual を false にすると、トリガーが働いて金額が自動計算に戻る。
-- これが「自動計算に戻す」の正体 (列を 1 つ戻すだけ)。
create or replace function aone_set_admin_flags(payload jsonb) returns jsonb
language plpgsql volatile as $$
declare
  v_id      uuid := (payload->>'id')::uuid;
  v_before  aone_reservations%rowtype;
  v_row     aone_reservations%rowtype;
  v_changed jsonb;
begin
  select * into v_before from aone_reservations where id = v_id;
  if v_before.id is null then
    raise exception '予約が見つかりません' using errcode = 'AONE1', hint = 'not_found';
  end if;

  update aone_reservations set
    staff_memo = case when payload ? 'staff_memo'
                   then nullif(payload->>'staff_memo', '') else staff_memo end,
    tags       = case when payload ? 'tags'
                   then coalesce((select array_agg(x)
                                  from jsonb_array_elements_text(payload->'tags') x), '{}')
                   else tags end,
    amount     = case when payload ? 'amount'
                   then nullif(payload->>'amount', '')::int else amount end,
    is_paid       = coalesce((payload->>'is_paid')::boolean, is_paid),
    amount_manual = coalesce((payload->>'amount_manual')::boolean, amount_manual)
  where id = v_id
  returning * into v_row;

  -- 変わったものだけ残す (何も変わっていないのに行が増えると、履歴が読めなくなる)
  v_changed := jsonb_strip_nulls(jsonb_build_object(
    'is_paid', case when v_before.is_paid is distinct from v_row.is_paid
                 then jsonb_build_array(v_before.is_paid, v_row.is_paid) end,
    'amount_manual', case when v_before.amount_manual is distinct from v_row.amount_manual
                       then jsonb_build_array(v_before.amount_manual, v_row.amount_manual) end,
    'amount', case when v_before.amount is distinct from v_row.amount
                then jsonb_build_array(v_before.amount, v_row.amount) end,
    'staff_memo', case when v_before.staff_memo is distinct from v_row.staff_memo
                    then to_jsonb('変更'::text) end,
    'tags', case when v_before.tags is distinct from v_row.tags
              then to_jsonb(v_row.tags) end
  ));

  if v_changed <> '{}'::jsonb then
    insert into aone_reservation_events (reservation_id, event, actor, detail)
    values (v_id, 'flags', coalesce(nullif(payload->>'actor', ''), 'admin'),
            jsonb_build_object('changed', v_changed));
  end if;

  return jsonb_build_object(
    'ok', true, 'id', v_row.id,
    'amount', v_row.amount, 'amount_auto', v_row.amount_auto,
    'amount_manual', v_row.amount_manual, 'is_paid', v_row.is_paid,
    'changed', v_changed);
end;
$$;

alter function aone_set_admin_flags(jsonb) security definer set search_path = public, pg_temp;
revoke all on function aone_set_admin_flags(jsonb) from public, anon, authenticated;
grant execute on function aone_set_admin_flags(jsonb) to service_role;
