-- WakaWax platform: pricing, shifts, sales ledger, payments, cash, receipts and reconciliation.
-- Every write goes through these security-definer functions, which check who the caller is.

alter table public.products add column invoice_label text;
alter table public.organizations add column variance_to_commission text not null default 'all'
  check (variance_to_commission in ('none', 'overs_only', 'all'));
alter table public.organizations add column variance_alert_cents int not null default 2000;
comment on column public.organizations.variance_to_commission is
  'How shift overs/shortages reach invoices. all = paid/deducted in full as "Extras" (existing A&N practice); overs_only; none = only via approved adjustments.';

-- ---------------------------------------------------------------- pricing
create or replace function public.price_for(p_product uuid, p_station uuid, p_date date) returns int
language sql stable security definer set search_path = public as $$
  select price_cents from public.product_prices
  where product_id = p_product and effective_from <= p_date and (station_id = p_station or station_id is null)
  order by (station_id is not null) desc, effective_from desc, created_at desc limit 1
$$;

create or replace function public.commission_for(p_product uuid, p_employee uuid, p_date date) returns int
language sql stable security definer set search_path = public as $$
  select rate_cents from public.commission_rules
  where product_id = p_product and effective_from <= p_date and (employee_id = p_employee or employee_id is null)
  order by (employee_id is not null) desc, effective_from desc, created_at desc limit 1
$$;

-- ---------------------------------------------------------------- guards
create or replace function app.require_me() returns public.employees
language plpgsql stable security definer set search_path = public as $$
declare v public.employees;
begin
  v := app.me();
  if v.id is null then raise exception 'Not signed in, or your account has not been set up by an administrator' using errcode = '42501'; end if;
  return v;
end $$;

-- The caller's own open shift (managers/admins may act on a shift they can view when p_allow_manager).
create or replace function app.own_open_shift(p_shift uuid, p_allow_manager boolean default false) returns public.shifts
language plpgsql stable security definer set search_path = public as $$
declare v_me public.employees; v public.shifts;
begin
  v_me := app.require_me();
  select * into v from public.shifts where id = p_shift;
  if v.id is null or v.org_id <> v_me.org_id then raise exception 'Shift not found' using errcode = 'P0002'; end if;
  if v.employee_id <> v_me.id and not (p_allow_manager and app.can_view_employee(v.employee_id) and v_me.role in ('manager','admin')) then
    raise exception 'You can only change your own shifts' using errcode = '42501';
  end if;
  if v.status <> 'open' then raise exception 'This shift is % and can no longer be changed. Ask a manager to reopen it.', v.status using errcode = '55000'; end if;
  return v;
end $$;

-- ---------------------------------------------------------------- shifts
create or replace function public.start_shift(p_station uuid, p_business_date date default null, p_opening_float_cents int default 0)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_date date; v_today date; v_existing public.shifts; v_id uuid;
begin
  v_me := app.require_me();
  v_today := app.today(v_me.org_id);
  v_date := coalesce(p_business_date, v_today);
  if v_date > v_today then raise exception 'A shift cannot start in the future'; end if;
  if v_date < v_today - 7 and v_me.role = 'rep' then raise exception 'Shifts older than 7 days need a manager'; end if;
  if p_opening_float_cents < 0 then raise exception 'Opening float cannot be negative'; end if;
  if p_station is not null then
    if not exists (select 1 from public.stations where id = p_station and org_id = v_me.org_id and active) then
      raise exception 'Unknown petrol station';
    end if;
    if exists (select 1 from public.employee_stations where employee_id = v_me.id)
       and not exists (select 1 from public.employee_stations where employee_id = v_me.id and station_id = p_station) then
      raise exception 'You are not assigned to that petrol station';
    end if;
  end if;
  select * into v_existing from public.shifts where employee_id = v_me.id and business_date = v_date and status <> 'cancelled';
  if v_existing.id is not null then
    if v_existing.status = 'open' then
      -- Same day, already open: switching site keeps the one shift (no duplicate).
      if p_station is not null and v_existing.station_id is distinct from p_station then
        update public.shifts set station_id = p_station where id = v_existing.id;
      end if;
      return v_existing.id;
    end if;
    raise exception 'You already have a % record for %', v_existing.status, v_date using errcode = '23505';
  end if;
  insert into public.shifts (org_id, employee_id, station_id, business_date, opening_float_cents)
  values (v_me.org_id, v_me.id, p_station, v_date, p_opening_float_cents) returning id into v_id;
  return v_id;
end $$;

create or replace function public.mark_day_off(p_business_date date, p_note text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_existing public.shifts; v_id uuid;
begin
  v_me := app.require_me();
  if p_business_date > app.today(v_me.org_id) + 30 then raise exception 'Too far ahead'; end if;
  select * into v_existing from public.shifts where employee_id = v_me.id and business_date = p_business_date and status <> 'cancelled';
  if v_existing.id is not null then
    if v_existing.status = 'open' and not exists (select 1 from public.sales where shift_id = v_existing.id and voided_at is null) then
      update public.shifts set status = 'day_off', closed_at = now(), notes = p_note where id = v_existing.id;
      return v_existing.id;
    end if;
    raise exception 'That day already has a % shift with records', v_existing.status;
  end if;
  insert into public.shifts (org_id, employee_id, business_date, status, closed_at, notes)
  values (v_me.org_id, v_me.id, p_business_date, 'day_off', now(), p_note) returning id into v_id;
  return v_id;
end $$;

create or replace function public.set_cash_count(p_shift uuid, p_closing_cash_cents int, p_opening_float_cents int default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform app.own_open_shift(p_shift, true);
  if p_closing_cash_cents < 0 or coalesce(p_opening_float_cents, 0) < 0 then raise exception 'Cash amounts cannot be negative'; end if;
  update public.shifts set closing_cash_count_cents = p_closing_cash_cents,
    opening_float_cents = coalesce(p_opening_float_cents, opening_float_cents)
  where id = p_shift;
end $$;

-- ---------------------------------------------------------------- sales ledger
-- p_lines: [{"product_id": uuid | "code": "WW", "qty": 3, "discount_cents": 0}]
create or replace function public.record_sale(
  p_shift uuid, p_client_id uuid, p_lines jsonb,
  p_card_cents int default 0, p_cash_cents int default 0,
  p_kind public.sale_kind default 'sale', p_discount_reason text default null
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_shift public.shifts; v_me public.employees; v_existing public.sales; v_sale uuid;
  v_line jsonb; v_product public.products; v_qty int; v_disc int; v_price int; v_rate int;
  v_total int := 0; v_org public.organizations; v_has_disc boolean := false;
begin
  select * into v_existing from public.sales where client_id = p_client_id;
  if v_existing.id is not null then
    if v_existing.shift_id <> p_shift then raise exception 'Duplicate client id for a different shift'; end if;
    return v_existing.id; -- idempotent replay (offline sync, double tap)
  end if;
  v_shift := app.own_open_shift(p_shift, true);
  v_me := app.require_me();
  select * into v_org from public.organizations where id = v_shift.org_id;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then raise exception 'A sale needs at least one product'; end if;
  if p_card_cents < 0 or p_cash_cents < 0 then raise exception 'Payment amounts cannot be negative'; end if;

  -- Never mix per-sale entry with an end-of-day total for the same shift: that double counts.
  if p_kind = 'aggregate' and exists (select 1 from public.sales where shift_id = p_shift and kind <> 'aggregate' and voided_at is null) then
    raise exception 'This shift already has individual sales. Void them before entering a day total.';
  end if;
  if p_kind <> 'aggregate' and exists (select 1 from public.sales where shift_id = p_shift and kind = 'aggregate' and voided_at is null) then
    raise exception 'This shift was entered as a day total. Void the total before recording individual sales.';
  end if;
  if p_kind = 'aggregate' and exists (select 1 from public.sales where shift_id = p_shift and kind = 'aggregate' and voided_at is null) then
    raise exception 'This shift already has a day total. Void it to enter a new one.';
  end if;

  insert into public.sales (shift_id, client_id, kind, claimed_card_cents, claimed_cash_cents, discount_reason, created_by)
  values (p_shift, p_client_id, p_kind, p_card_cents, p_cash_cents, nullif(trim(p_discount_reason), ''), v_me.id)
  returning id into v_sale;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    select * into v_product from public.products
    where org_id = v_shift.org_id and active
      and (id = nullif(v_line->>'product_id', '')::uuid or code = v_line->>'code');
    if v_product.id is null then raise exception 'Unknown product %', coalesce(v_line->>'code', v_line->>'product_id'); end if;
    v_qty := (v_line->>'qty')::int;
    v_disc := coalesce((v_line->>'discount_cents')::int, 0);
    if v_qty is null or v_qty <= 0 then raise exception 'Quantity must be a positive whole number'; end if;
    if v_qty > 1000 then raise exception 'Quantity % looks wrong (over 1000)', v_qty; end if;
    v_price := public.price_for(v_product.id, v_shift.station_id, v_shift.business_date);
    v_rate := public.commission_for(v_product.id, v_shift.employee_id, v_shift.business_date);
    if v_price is null then raise exception 'No price is set for % on %', v_product.name, v_shift.business_date; end if;
    if v_rate is null then raise exception 'No commission rate is set for % on %', v_product.name, v_shift.business_date; end if;
    if v_disc < 0 or v_disc > v_qty * v_price then raise exception 'Invalid discount'; end if;
    if v_disc > 0 then v_has_disc := true; end if;
    insert into public.sale_lines (sale_id, product_id, qty, unit_price_cents, discount_cents, commission_rate_cents)
    values (v_sale, v_product.id, v_qty, v_price, v_disc, v_rate);
    v_total := v_total + v_qty * v_price - v_disc;
    if v_org.inventory_enabled and v_product.track_inventory then
      insert into public.inventory_movements (org_id, employee_id, product_id, shift_id, sale_id, kind, qty, created_by)
      values (v_shift.org_id, v_shift.employee_id, v_product.id, p_shift, v_sale, 'sold',
              case when p_kind = 'refund' then v_qty else -v_qty end, v_me.id);
    end if;
  end loop;

  if v_has_disc and (p_discount_reason is null or length(trim(p_discount_reason)) = 0) then
    raise exception 'A discount needs a reason';
  end if;
  if p_kind <> 'aggregate' and (p_card_cents + p_cash_cents) > 0 and (p_card_cents + p_cash_cents) <> v_total then
    raise exception 'Card + cash (%) must equal the sale total (%)', p_card_cents + p_cash_cents, v_total;
  end if;
  update public.shifts set entry_mode = case when p_kind = 'aggregate' then 'aggregate'::public.entry_mode else 'ledger'::public.entry_mode end
  where id = p_shift;
  return v_sale;
end $$;

create or replace function public.void_sale(p_sale uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v_sale public.sales; v_me public.employees;
begin
  select * into v_sale from public.sales where id = p_sale;
  if v_sale.id is null then raise exception 'Sale not found'; end if;
  perform app.own_open_shift(v_sale.shift_id, true);
  v_me := app.require_me();
  if v_sale.voided_at is not null then return; end if;
  if p_reason is null or length(trim(p_reason)) = 0 then raise exception 'Say why the sale is being undone'; end if;
  update public.sales set voided_at = now(), voided_by = v_me.id, void_reason = trim(p_reason) where id = p_sale;
  insert into public.inventory_movements (org_id, employee_id, product_id, shift_id, sale_id, kind, qty, note, created_by)
  select org_id, employee_id, product_id, shift_id, sale_id, 'count_adjust', -qty, 'Reversal of voided sale', v_me.id
  from public.inventory_movements where sale_id = p_sale and kind = 'sold';
  if not exists (select 1 from public.sales where shift_id = v_sale.shift_id and voided_at is null) then
    update public.shifts set entry_mode = null where id = v_sale.shift_id;
  end if;
end $$;

-- ---------------------------------------------------------------- payments & cash
create or replace function public.add_payment(p_shift uuid, p_client_id uuid, p_method public.payment_method,
  p_amount_cents int, p_note text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_me public.employees;
begin
  select id into v_id from public.payments where client_id = p_client_id;
  if v_id is not null then return v_id; end if;
  perform app.own_open_shift(p_shift, true);
  v_me := app.require_me();
  if p_method = 'cash' then raise exception 'Cash is worked out from your cash count, not entered as a payment'; end if;
  if p_amount_cents = 0 or abs(p_amount_cents) > 1000000 then raise exception 'Amount looks wrong'; end if;
  if p_note is null or length(trim(p_note)) = 0 then raise exception 'A payment without a receipt needs a note explaining it'; end if;
  insert into public.payments (shift_id, client_id, method, amount_cents, source, note, created_by)
  values (p_shift, p_client_id, p_method, p_amount_cents, 'manual', trim(p_note), v_me.id) returning id into v_id;
  return v_id;
end $$;

create or replace function public.void_payment(p_payment uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v public.payments;
begin
  select * into v from public.payments where id = p_payment;
  if v.id is null then raise exception 'Payment not found'; end if;
  perform app.own_open_shift(v.shift_id, true);
  if p_reason is null or length(trim(p_reason)) = 0 then raise exception 'Say why'; end if;
  update public.payments set voided_at = now(), note = coalesce(note, '') || ' [voided: ' || trim(p_reason) || ']' where id = p_payment;
  if v.receipt_id is not null then update public.receipts set status = 'needs_review' where id = v.receipt_id; end if;
end $$;

create or replace function public.add_cash_movement(p_shift uuid, p_client_id uuid, p_kind public.cash_kind,
  p_amount_cents int, p_note text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_me public.employees;
begin
  select id into v_id from public.cash_movements where client_id = p_client_id;
  if v_id is not null then return v_id; end if;
  perform app.own_open_shift(p_shift, true);
  v_me := app.require_me();
  if p_amount_cents <= 0 then raise exception 'Amount must be positive'; end if;
  if p_kind in ('expense', 'other_in', 'other_out') and (p_note is null or length(trim(p_note)) = 0) then
    raise exception 'Explain this cash movement in the note';
  end if;
  insert into public.cash_movements (shift_id, client_id, kind, amount_cents, note, created_by)
  values (p_shift, p_client_id, p_kind, p_amount_cents, nullif(trim(p_note), ''), v_me.id) returning id into v_id;
  return v_id;
end $$;

create or replace function public.void_cash_movement(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v public.cash_movements;
begin
  select * into v from public.cash_movements where id = p_id;
  if v.id is null then raise exception 'Not found'; end if;
  perform app.own_open_shift(v.shift_id, true);
  if p_reason is null or length(trim(p_reason)) = 0 then raise exception 'Say why'; end if;
  update public.cash_movements set voided_at = now(), note = coalesce(note, '') || ' [voided: ' || trim(p_reason) || ']' where id = p_id;
end $$;

-- ---------------------------------------------------------------- receipts
-- Registers an uploaded photo. Same file twice -> returns the existing receipt (duplicate=true).
create or replace function public.register_receipt(p_shift uuid, p_storage_path text, p_file_sha256 text,
  p_ocr_text text default null, p_extraction jsonb default null, p_ocr_confidence numeric default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_shift public.shifts; v_existing public.receipts; v_id uuid;
begin
  v_shift := app.own_open_shift(p_shift, true);
  if p_file_sha256 !~ '^[0-9a-f]{64}$' then raise exception 'Bad file hash'; end if;
  if p_storage_path not like v_shift.org_id::text || '/' || v_shift.employee_id::text || '/%' then
    raise exception 'Receipt must be stored in your own folder';
  end if;
  select * into v_existing from public.receipts where org_id = v_shift.org_id and file_sha256 = p_file_sha256;
  if v_existing.id is not null then
    return jsonb_build_object('id', v_existing.id, 'duplicate', true, 'shift_id', v_existing.shift_id, 'status', v_existing.status);
  end if;
  insert into public.receipts (org_id, shift_id, employee_id, storage_path, file_sha256, status, ocr_text, extraction, ocr_confidence)
  values (v_shift.org_id, p_shift, v_shift.employee_id, p_storage_path, p_file_sha256, 'needs_review',
          left(p_ocr_text, 20000), p_extraction, p_ocr_confidence)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'duplicate', false);
end $$;

-- A person confirms what the receipt says. Only 'transaction' receipts become payments;
-- settlement reports are kept for cross-checking so the same money is never counted twice.
create or replace function public.confirm_receipt(p_receipt uuid, p_kind public.receipt_kind, p_amount_cents int,
  p_is_refund boolean default false, p_provider text default null, p_txn_ref text default null, p_txn_at timestamptz default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.receipts; v_me public.employees; v_pay uuid; v_dupe public.receipts;
begin
  select * into v from public.receipts where id = p_receipt;
  if v.id is null then raise exception 'Receipt not found'; end if;
  perform app.own_open_shift(v.shift_id, true);
  v_me := app.require_me();
  if p_amount_cents is null or p_amount_cents <= 0 then raise exception 'Enter the amount shown on the receipt'; end if;
  if p_kind = 'unknown' then raise exception 'Choose whether this is a single payment or a settlement total'; end if;
  if p_txn_ref is not null and length(trim(p_txn_ref)) > 0 then
    select * into v_dupe from public.receipts where org_id = v.org_id and provider is not distinct from nullif(trim(p_provider), '')
      and txn_ref = trim(p_txn_ref) and id <> v.id and status <> 'rejected';
    if v_dupe.id is not null then
      return jsonb_build_object('duplicate', true, 'existing_receipt', v_dupe.id, 'message', 'This transaction reference is already on another receipt');
    end if;
  end if;
  update public.receipts set status = 'confirmed', kind = p_kind, amount_cents = p_amount_cents, is_refund = p_is_refund,
    provider = nullif(trim(p_provider), ''), txn_ref = nullif(trim(p_txn_ref), ''), txn_at = p_txn_at
  where id = v.id;
  update public.payments set voided_at = now() where receipt_id = v.id and voided_at is null;
  if p_kind = 'transaction' then
    insert into public.payments (shift_id, client_id, method, amount_cents, source, receipt_id, created_by)
    values (v.shift_id, gen_random_uuid(), 'card', case when p_is_refund then -p_amount_cents else p_amount_cents end, 'receipt', v.id, v_me.id)
    returning id into v_pay;
  end if;
  return jsonb_build_object('duplicate', false, 'payment_id', v_pay);
end $$;

create or replace function public.reject_receipt(p_receipt uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v public.receipts;
begin
  select * into v from public.receipts where id = p_receipt;
  if v.id is null then raise exception 'Receipt not found'; end if;
  perform app.own_open_shift(v.shift_id, true);
  update public.receipts set status = 'rejected', extraction = coalesce(extraction, '{}'::jsonb) || jsonb_build_object('rejected_reason', p_reason) where id = v.id;
  update public.payments set voided_at = now() where receipt_id = v.id and voided_at is null;
end $$;

-- ---------------------------------------------------------------- reconciliation
-- Expected = what the products sold are worth. Actual = verified card + cash taken + other.
-- Cash taken = closing count - float + cash handed over / paid out - non-sale cash put in.
-- Handing cash to a manager moves it; it never changes revenue.
create or replace function public.compute_reconciliation(p_shift uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_shift public.shifts; v_org public.organizations;
  v_expected int; v_commission int; v_units jsonb; v_card int; v_other int; v_cash int;
  v_handover int; v_out int; v_in int; v_float_in int; v_actual int; v_variance int;
  v_claimed_card int; v_claimed_cash int; v_discounts int; v_voids int; v_pending int; v_settlement int;
  v_flags jsonb := '[]'::jsonb; v_lines jsonb;
begin
  select * into v_shift from public.shifts where id = p_shift;
  if v_shift.id is null or not app.can_view_employee(v_shift.employee_id) then raise exception 'Shift not found'; end if;
  select * into v_org from public.organizations where id = v_shift.org_id;

  select coalesce(sum(case when s.kind = 'refund' then -1 else 1 end * (l.qty * l.unit_price_cents - l.discount_cents)), 0),
         coalesce(sum(case when s.kind = 'refund' then -1 else 1 end * l.qty * l.commission_rate_cents), 0),
         coalesce(sum(l.discount_cents), 0)
    into v_expected, v_commission, v_discounts
  from public.sales s join public.sale_lines l on l.sale_id = s.id
  where s.shift_id = p_shift and s.voided_at is null;

  select coalesce(jsonb_agg(jsonb_build_object(
           'code', code, 'name', name, 'invoice_label', invoice_label, 'units', units, 'value_cents', value_cents, 'rate_cents', rate)), '[]'::jsonb)
    into v_lines
  from (
    select p.code, p.name, coalesce(p.invoice_label, p.name) invoice_label, l.commission_rate_cents rate,
           sum(case when s.kind = 'refund' then -l.qty else l.qty end) units,
           sum(case when s.kind = 'refund' then -1 else 1 end * (l.qty * l.unit_price_cents - l.discount_cents)) value_cents,
           min(p.sort_order) so
    from public.sales s join public.sale_lines l on l.sale_id = s.id join public.products p on p.id = l.product_id
    where s.shift_id = p_shift and s.voided_at is null
    group by p.code, p.name, p.invoice_label, l.commission_rate_cents order by so
  ) t;
  select coalesce(jsonb_object_agg(code, u), '{}'::jsonb) into v_units from (
    select x->>'code' code, sum((x->>'units')::int) u from jsonb_array_elements(v_lines) x group by 1) z;

  select coalesce(sum(amount_cents) filter (where method = 'card'), 0), coalesce(sum(amount_cents) filter (where method = 'other'), 0)
    into v_card, v_other from public.payments where shift_id = p_shift and voided_at is null and method <> 'cash';
  select coalesce(sum(amount_cents) filter (where kind = 'handover'), 0),
         coalesce(sum(amount_cents) filter (where kind in ('expense', 'other_out')), 0),
         coalesce(sum(amount_cents) filter (where kind = 'other_in'), 0),
         coalesce(sum(amount_cents) filter (where kind = 'float_in'), 0)
    into v_handover, v_out, v_in, v_float_in
  from public.cash_movements where shift_id = p_shift and voided_at is null;
  select coalesce(sum(claimed_card_cents) filter (where voided_at is null), 0), coalesce(sum(claimed_cash_cents) filter (where voided_at is null), 0),
         count(*) filter (where voided_at is not null)
    into v_claimed_card, v_claimed_cash, v_voids from public.sales where shift_id = p_shift;
  select count(*) into v_pending from public.receipts where shift_id = p_shift and status in ('uploaded', 'needs_review');
  select sum(amount_cents) into v_settlement from public.receipts where shift_id = p_shift and status = 'confirmed' and kind = 'settlement';

  if v_shift.closing_cash_count_cents is not null then
    v_cash := v_shift.closing_cash_count_cents - v_shift.opening_float_cents - v_float_in + v_handover + v_out - v_in;
    v_actual := v_card + v_cash + v_other;
    v_variance := v_actual - v_expected;
  end if;

  if v_shift.closing_cash_count_cents is null and v_shift.status in ('open', 'closed') then
    v_flags := v_flags || jsonb_build_object('level', 'block', 'code', 'no_cash_count', 'message', 'Enter your closing cash count (0 if none).');
  end if;
  if v_cash < 0 then
    v_flags := v_flags || jsonb_build_object('level', 'warn', 'code', 'negative_cash', 'message', 'Cash taken works out negative. Check the float, count and handovers.');
  end if;
  if v_pending > 0 then
    v_flags := v_flags || jsonb_build_object('level', 'warn', 'code', 'receipts_unreviewed', 'message', v_pending || ' receipt photo(s) not reviewed yet.');
  end if;
  if v_claimed_card > 0 and v_card = 0 and not v_shift.legacy then
    v_flags := v_flags || jsonb_build_object('level', 'warn', 'code', 'card_unverified', 'message', 'Card sales recorded but no card receipts or settlement confirmed.');
  elsif v_claimed_card > 0 and v_claimed_card <> v_card then
    v_flags := v_flags || jsonb_build_object('level', 'info', 'code', 'card_mismatch',
      'message', format('Card sales tapped: $%s. Card receipts confirmed: $%s.', to_char(v_claimed_card / 100.0, 'FM999990.00'), to_char(v_card / 100.0, 'FM999990.00')));
  end if;
  if v_settlement is not null and v_settlement <> v_card then
    v_flags := v_flags || jsonb_build_object('level', 'warn', 'code', 'settlement_mismatch',
      'message', format('Settlement report says $%s but card payments add to $%s.', to_char(v_settlement / 100.0, 'FM999990.00'), to_char(v_card / 100.0, 'FM999990.00')));
  end if;
  if v_variance is not null and abs(v_variance) >= v_org.variance_alert_cents then
    v_flags := v_flags || jsonb_build_object('level', 'warn', 'code', 'large_variance',
      'message', format('%s of $%s. Check counts and receipts.', case when v_variance > 0 then 'Over' else 'Short' end, to_char(abs(v_variance) / 100.0, 'FM999990.00')));
  end if;
  if v_discounts > 0 then
    v_flags := v_flags || jsonb_build_object('level', 'info', 'code', 'discounts', 'message', format('Discounts given: $%s.', to_char(v_discounts / 100.0, 'FM999990.00')));
  end if;
  if v_expected = 0 and v_actual is not null and v_actual > 0 then
    v_flags := v_flags || jsonb_build_object('level', 'warn', 'code', 'money_no_sales', 'message', 'Money recorded but no sales.');
  end if;

  return jsonb_build_object(
    'shift_id', p_shift, 'status', v_shift.status, 'business_date', v_shift.business_date,
    'expected_cents', v_expected, 'card_cents', v_card, 'other_cents', v_other, 'cash_sales_cents', v_cash,
    'actual_cents', v_actual, 'variance_cents', v_variance, 'commission_cents', v_commission,
    'units', v_units, 'lines', v_lines,
    'cash', jsonb_build_object('opening_float', v_shift.opening_float_cents, 'float_in', v_float_in, 'closing_count', v_shift.closing_cash_count_cents,
                               'handed_over', v_handover, 'paid_out', v_out, 'other_in', v_in),
    'claimed', jsonb_build_object('card', v_claimed_card, 'cash', v_claimed_cash),
    'settlement_cents', v_settlement, 'voided_sales', v_voids, 'pending_receipts', v_pending,
    'flags', v_flags);
end $$;

create or replace function public.close_shift(p_shift uuid, p_notes text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_shift public.shifts; v_me public.employees; v_rec jsonb; v_form public.form_configs; v_org public.organizations;
begin
  v_shift := app.own_open_shift(p_shift, true);
  v_me := app.require_me();
  v_rec := public.compute_reconciliation(p_shift);
  if exists (select 1 from jsonb_array_elements(v_rec->'flags') f where f->>'level' = 'block') then
    raise exception '%', (select string_agg(f->>'message', ' ') from jsonb_array_elements(v_rec->'flags') f where f->>'level' = 'block');
  end if;
  if not exists (select 1 from public.sales where shift_id = p_shift and voided_at is null) then
    raise exception 'No sales recorded. Mark the day off instead, or record your sales.';
  end if;
  insert into public.reconciliation_snapshots (shift_id, expected_cents, card_cents, cash_sales_cents, other_cents, actual_cents,
    variance_cents, commission_cents, units, detail, created_by)
  values (p_shift, (v_rec->>'expected_cents')::int, (v_rec->>'card_cents')::int, (v_rec->>'cash_sales_cents')::int,
    (v_rec->>'other_cents')::int, (v_rec->>'actual_cents')::int, (v_rec->>'variance_cents')::int,
    (v_rec->>'commission_cents')::int, v_rec->'units', v_rec, v_me.id);
  update public.shifts set status = 'closed', closed_at = now(), notes = coalesce(nullif(trim(p_notes), ''), notes) where id = p_shift;

  select * into v_org from public.organizations where id = v_shift.org_id;
  select * into v_form from public.form_configs where org_id = v_shift.org_id and active and verified_at is not null
    order by created_at desc limit 1;
  insert into public.submission_jobs (org_id, shift_id, form_config_id, status, last_error)
  values (v_shift.org_id, p_shift, v_form.id,
          case when v_form.id is null then 'draft'::public.submission_status
               when v_org.auto_submit_forms then 'queued'::public.submission_status
               else 'ready'::public.submission_status end,
          case when v_form.id is null then 'No verified Google Form mapping is set up yet.' end)
  on conflict (shift_id) do update set status = case when submission_jobs.status = 'submitted' then 'attention'::public.submission_status else excluded.status end,
     form_config_id = excluded.form_config_id,
     last_error = case when submission_jobs.status = 'submitted' then 'Shift was corrected after the paperwork was submitted. Submit a correction.' else excluded.last_error end,
     updated_at = now();
  return v_rec;
end $$;

create or replace function public.reopen_shift(p_shift uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v public.shifts;
begin
  v_me := app.require_me();
  select * into v from public.shifts where id = p_shift;
  if v.id is null or not app.can_view_employee(v.employee_id) then raise exception 'Shift not found'; end if;
  if v_me.role not in ('manager', 'admin') then raise exception 'Only a manager can reopen a closed shift. Send a correction request instead.' using errcode = '42501'; end if;
  if p_reason is null or length(trim(p_reason)) = 0 then raise exception 'Give a reason'; end if;
  if v.legacy then raise exception 'Imported historical days cannot be reopened'; end if;
  update public.shifts set status = 'open', closed_at = null, notes = coalesce(notes || E'\n', '') || 'Reopened: ' || trim(p_reason) where id = p_shift;
end $$;

create or replace function public.request_correction(p_shift uuid, p_message text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v public.shifts; v_id uuid;
begin
  v_me := app.require_me();
  select * into v from public.shifts where id = p_shift;
  if v.id is null or not app.can_view_employee(v.employee_id) then raise exception 'Shift not found'; end if;
  if p_message is null or length(trim(p_message)) < 5 then raise exception 'Describe what needs correcting'; end if;
  insert into public.correction_requests (org_id, shift_id, requested_by, message)
  values (v.org_id, p_shift, v_me.id, trim(p_message)) returning id into v_id;
  return v_id;
end $$;

create or replace function public.resolve_correction(p_request uuid, p_approve boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v public.correction_requests;
begin
  v_me := app.require_me();
  if v_me.role not in ('manager', 'admin') then raise exception 'Managers only' using errcode = '42501'; end if;
  select * into v from public.correction_requests where id = p_request and org_id = v_me.org_id;
  if v.id is null then raise exception 'Not found'; end if;
  update public.correction_requests set status = case when p_approve then 'approved' else 'rejected' end,
    resolved_by = v_me.id, resolution_note = p_note, resolved_at = now() where id = p_request;
  if p_approve then perform public.reopen_shift(v.shift_id, coalesce(p_note, 'Correction approved: ' || v.message)); end if;
end $$;

-- ---------------------------------------------------------------- execute grants
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated;
revoke execute on all functions in schema app from public, anon;
grant execute on all functions in schema app to authenticated;
-- Trigger functions run as whichever role writes the row (incl. the auth service).
grant execute on function app.audit() to public;
grant execute on function app.link_new_user() to public;
