-- End-of-day in one step, and deleting a shift started by mistake.

-- Station check shared by start/end of day.
create or replace function app.check_station(v_me public.employees, p_station uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.stations where id = p_station and org_id = v_me.org_id and active) then
    raise exception 'Unknown petrol station';
  end if;
  if exists (select 1 from public.employee_stations where employee_id = v_me.id)
     and not exists (select 1 from public.employee_stations where employee_id = v_me.id and station_id = p_station) then
    raise exception 'You are not assigned to that petrol station';
  end if;
end $$;

-- Everything the rep types at the end of the day, saved atomically:
--   where they were, units per product code ({"WW": 30, "MF": 2}), card total, cash taken (not counting the float).
-- If the day was recorded sale by sale in the app, pass p_units = null and those sales are kept.
-- Re-running it replaces the earlier day total and card total (no duplicates).
create or replace function public.end_of_day(p_shift uuid, p_station uuid, p_units jsonb, p_card_cents int, p_cash_cents int,
  p_notes text default null, p_close boolean default true) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_shift public.shifts; v_me public.employees; v_lines jsonb := '[]'::jsonb; k text; v_qty int; v_sale uuid;
  v_other_card int; v_float_in int; v_handover int; v_out int; v_in int;
begin
  v_shift := app.own_open_shift(p_shift, true);
  v_me := app.require_me();
  if p_card_cents is null or p_cash_cents is null or p_card_cents < 0 or p_cash_cents < 0 then raise exception 'Card and cash must be 0 or more'; end if;
  if p_card_cents > 2000000 or p_cash_cents > 2000000 then raise exception 'That amount looks wrong'; end if;

  if p_station is not null and p_station is distinct from v_shift.station_id then
    perform app.check_station(v_me, p_station);
    update public.shifts set station_id = p_station where id = p_shift;  -- before pricing the sale
  end if;

  if p_units is not null then
    if jsonb_typeof(p_units) <> 'object' then raise exception 'Bad units'; end if;
    if exists (select 1 from public.sales where shift_id = p_shift and kind <> 'aggregate' and voided_at is null) then
      raise exception 'You recorded sales one by one today, so those are used. Undo them first if you want to enter day totals instead.';
    end if;
    for k in select jsonb_object_keys(p_units) loop
      v_qty := (p_units->>k)::int;
      if v_qty < 0 or v_qty > 1000 then raise exception 'Quantity % for % looks wrong', v_qty, k; end if;
      if v_qty > 0 then v_lines := v_lines || jsonb_build_object('code', k, 'qty', v_qty); end if;
    end loop;
    if jsonb_array_length(v_lines) = 0 then raise exception 'Enter how many you sold (or mark the day off)'; end if;
    for v_sale in select id from public.sales where shift_id = p_shift and kind = 'aggregate' and voided_at is null loop
      perform public.void_sale(v_sale, 'Replaced by end-of-day totals');
    end loop;
    perform public.record_sale(p_shift, gen_random_uuid(), v_lines, p_card_cents, p_cash_cents, 'aggregate');
  elsif not exists (select 1 from public.sales where shift_id = p_shift and voided_at is null) then
    raise exception 'Enter how many you sold';
  end if;

  -- Card: receipts already confirmed count; the end-of-day line tops up to the total typed in.
  update public.payments set voided_at = now(), note = note || ' [replaced]'
  where shift_id = p_shift and source = 'manual' and note = 'End-of-day card total' and voided_at is null;
  select coalesce(sum(amount_cents), 0) into v_other_card from public.payments where shift_id = p_shift and method = 'card' and voided_at is null;
  if p_card_cents < v_other_card then
    raise exception 'Your confirmed card receipts already add up to $% , more than the card total you entered', to_char(v_other_card / 100.0, 'FM999990.00');
  end if;
  if p_card_cents > v_other_card then
    insert into public.payments (shift_id, client_id, method, amount_cents, source, note, created_by)
    values (p_shift, gen_random_uuid(), 'card', p_card_cents - v_other_card, 'manual', 'End-of-day card total', v_me.id);
  end if;

  -- Cash: store the count that makes "cash taken" equal what was typed, given float and any handovers.
  select coalesce(sum(amount_cents) filter (where kind = 'float_in'), 0), coalesce(sum(amount_cents) filter (where kind = 'handover'), 0),
         coalesce(sum(amount_cents) filter (where kind in ('expense', 'other_out')), 0), coalesce(sum(amount_cents) filter (where kind = 'other_in'), 0)
    into v_float_in, v_handover, v_out, v_in
  from public.cash_movements where shift_id = p_shift and voided_at is null;
  update public.shifts set closing_cash_count_cents = greatest(0, p_cash_cents + opening_float_cents + v_float_in - v_handover - v_out + v_in),
    notes = coalesce(nullif(trim(p_notes), ''), notes)
  where id = p_shift;

  if p_close then return public.close_shift(p_shift, p_notes); end if;
  return public.compute_reconciliation(p_shift);
end $$;

-- Delete (cancel) a shift: everything on it is voided and it disappears from history, totals and invoices.
-- Your own open shift or day off: any time. A closed shift: managers/admins only, and not once its paperwork was submitted.
create or replace function public.cancel_shift(p_shift uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v public.shifts; v_job public.submission_jobs;
begin
  v_me := app.require_me();
  select * into v from public.shifts where id = p_shift;
  if v.id is null or v.org_id <> v_me.org_id or not app.can_view_employee(v.employee_id) then raise exception 'Shift not found'; end if;
  if v.employee_id <> v_me.id and v_me.role not in ('manager', 'admin') then raise exception 'You can only delete your own shifts' using errcode = '42501'; end if;
  if p_reason is null or length(trim(p_reason)) = 0 then raise exception 'Say why'; end if;
  if v.legacy then raise exception 'Imported historical days cannot be deleted'; end if;
  if v.status = 'cancelled' then return; end if;
  if v.status = 'closed' then
    if v_me.role not in ('manager', 'admin') then raise exception 'This shift is closed. Ask a manager to delete it, or send a correction.' using errcode = '42501'; end if;
    select * into v_job from public.submission_jobs where shift_id = p_shift;
    if v_job.status = 'submitted' then raise exception 'The paperwork for this day was already submitted. Correct it instead of deleting it.'; end if;
    if exists (select 1 from public.invoices i where i.employee_id = v.employee_id and i.status not in ('draft', 'void')
               and v.business_date between i.period_start and i.period_end) then
      raise exception 'This day is on an issued invoice. Correct the invoice first.';
    end if;
  end if;

  insert into public.inventory_movements (org_id, employee_id, product_id, shift_id, sale_id, kind, qty, note, created_by)
  select m.org_id, m.employee_id, m.product_id, m.shift_id, m.sale_id, 'count_adjust', -m.qty, 'Reversal: shift deleted', v_me.id
  from public.inventory_movements m join public.sales s on s.id = m.sale_id
  where m.shift_id = p_shift and m.kind = 'sold' and s.voided_at is null;
  update public.sales set voided_at = now(), voided_by = v_me.id, void_reason = 'Shift deleted: ' || trim(p_reason) where shift_id = p_shift and voided_at is null;
  update public.payments set voided_at = now() where shift_id = p_shift and voided_at is null;
  update public.cash_movements set voided_at = now() where shift_id = p_shift and voided_at is null;
  delete from public.submission_jobs where shift_id = p_shift and status <> 'submitted';
  update public.shifts set status = 'cancelled', closed_at = coalesce(closed_at, now()),
    notes = coalesce(notes || E'\n', '') || 'Deleted: ' || trim(p_reason) where id = p_shift;
end $$;

revoke execute on function public.end_of_day(uuid, uuid, jsonb, int, int, text, boolean), public.cancel_shift(uuid, text) from anon, public;
grant execute on function public.end_of_day(uuid, uuid, jsonb, int, int, text, boolean), public.cancel_shift(uuid, text) to authenticated, service_role;
revoke execute on function app.check_station(public.employees, uuid) from anon, public;
