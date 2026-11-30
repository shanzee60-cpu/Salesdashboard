-- WakaWax platform: invoices, administration, storage, Google Form paperwork, notifications, scheduled jobs.

alter table public.organizations add column low_stock_units int not null default 10;

-- ---------------------------------------------------------------- week helpers
create or replace function app.period_start(p_org uuid, p_end date) returns date
language sql stable security definer set search_path = public as $$
  select p_end - ((extract(isodow from p_end)::int - o.week_start_dow + 7) % 7)
  from public.organizations o where o.id = p_org
$$;

-- The last day of the working week that contains p_date.
create or replace function app.period_end_for(p_org uuid, p_date date) returns date
language sql stable security definer set search_path = public as $$
  select (p_date - ((extract(isodow from p_date)::int - o.week_start_dow + 7) % 7)) + (o.week_length_days - 1)
  from public.organizations o where o.id = p_org
$$;

-- ---------------------------------------------------------------- invoice building
create or replace function app.build_invoice(p_employee uuid, p_period_end date) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_emp public.employees; v_org public.organizations; v_start date; v_inv public.invoices; v_id uuid;
  v_prof public.invoice_profiles; v_flags jsonb := '[]'::jsonb; v_pos int := 0; v_sub int := 0; v_extras int;
  r record; n int; v_has_inc boolean;
begin
  select * into v_emp from public.employees where id = p_employee;
  select * into v_org from public.organizations where id = v_emp.org_id;
  if p_period_end <> app.period_end_for(v_org.id, p_period_end) then
    raise exception 'Invoice periods end on % (the last day of the working week)', to_char(app.period_end_for(v_org.id, p_period_end), 'FMDay');
  end if;
  v_start := app.period_start(v_org.id, p_period_end);
  select * into v_prof from public.invoice_profiles where employee_id = p_employee;

  select * into v_inv from public.invoices where employee_id = p_employee and period_end = p_period_end and status <> 'void';
  if v_inv.id is not null and v_inv.status <> 'draft' then
    raise exception 'Invoice #% for this week is already %. Revise it instead.', v_inv.number, v_inv.status;
  end if;
  if v_inv.id is null then
    insert into public.invoices (org_id, employee_id, period_start, period_end)
    values (v_org.id, p_employee, v_start, p_period_end) returning id into v_id;
  else
    v_id := v_inv.id;
    delete from public.invoice_lines where invoice_id = v_id;
  end if;

  -- Product commission, one line per (product, rate) so qty x rate = amount always holds.
  for r in
    select coalesce(p.invoice_label, p.name) item, l.commission_rate_cents rate, min(p.sort_order) so,
           sum(case when s.kind = 'refund' then -l.qty else l.qty end)::int qty
    from public.shifts sh join public.sales s on s.shift_id = sh.id and s.voided_at is null
    join public.sale_lines l on l.sale_id = s.id join public.products p on p.id = l.product_id
    where sh.employee_id = p_employee and sh.status = 'closed' and sh.business_date between v_start and p_period_end
    group by 1, 2 order by 3, 2
  loop
    v_pos := v_pos + 1;
    insert into public.invoice_lines (invoice_id, position, item, qty, rate_cents, amount_cents, kind)
    values (v_id, v_pos, r.item, r.qty, r.rate, r.qty * r.rate, 'product');
    v_sub := v_sub + r.qty * r.rate;
  end loop;
  -- Fixed layout: every active product appears, even with 0 sold.
  for r in
    select coalesce(p.invoice_label, p.name) item, public.commission_for(p.id, p_employee, p_period_end) rate
    from public.products p where p.org_id = v_org.id and p.active
      and not exists (select 1 from public.invoice_lines il where il.invoice_id = v_id and il.item = coalesce(p.invoice_label, p.name))
    order by p.sort_order
  loop
    v_pos := v_pos + 1;
    insert into public.invoice_lines (invoice_id, position, item, qty, rate_cents, amount_cents, kind)
    values (v_id, v_pos, r.item, 0, coalesce(r.rate, 0), 0, 'product');
  end loop;

  -- Extras = the shifts' overs/shortages, per the company's configured rule.
  select coalesce(sum(case v_org.variance_to_commission when 'all' then rs.variance_cents
                                                       when 'overs_only' then greatest(rs.variance_cents, 0) else 0 end), 0)
    into v_extras
  from public.shifts sh
  join lateral (select variance_cents from public.reconciliation_snapshots x where x.shift_id = sh.id order by created_at desc limit 1) rs on true
  where sh.employee_id = p_employee and sh.status = 'closed' and sh.business_date between v_start and p_period_end;
  if v_org.variance_to_commission <> 'none' then
    v_pos := v_pos + 1;
    insert into public.invoice_lines (invoice_id, position, item, qty, rate_cents, amount_cents, kind)
    values (v_id, v_pos, 'Extras', 1, v_extras, v_extras, 'extras');
    v_sub := v_sub + v_extras;
    if v_extras < 0 then
      v_flags := v_flags || jsonb_build_object('level', 'warn', 'message', 'Extras are negative (shortages). Check before issuing.');
    end if;
  end if;

  -- Incentive, bonuses and approved adjustments. Never inferred.
  for r in
    select kind, sum(amount_cents)::int amount, bool_and(approved_at is not null) approved
    from public.weekly_adjustments where employee_id = p_employee and period_end = p_period_end group by kind
  loop
    v_pos := v_pos + 1;
    insert into public.invoice_lines (invoice_id, position, item, qty, rate_cents, amount_cents, kind)
    values (v_id, v_pos, initcap(replace(r.kind, '_', ' ')), 1, r.amount, r.amount, r.kind);
    v_sub := v_sub + r.amount;
    if not r.approved then
      v_flags := v_flags || jsonb_build_object('level', 'warn', 'message', initcap(r.kind) || ' has not been approved by a manager.');
    end if;
  end loop;
  select exists (select 1 from public.weekly_adjustments where employee_id = p_employee and period_end = p_period_end and kind = 'incentive') into v_has_inc;
  if not v_has_inc then
    v_pos := v_pos + 1;
    insert into public.invoice_lines (invoice_id, position, item, qty, rate_cents, amount_cents, kind)
    values (v_id, v_pos, 'Incentive', 1, 0, 0, 'incentive');
    v_flags := v_flags || jsonb_build_object('level', 'block', 'message', 'Enter this week''s incentive ($0 if none). It changes weekly and is never carried over.');
  end if;

  -- Completeness checks.
  select count(*) into n from public.shifts where employee_id = p_employee and status = 'open' and business_date between v_start and p_period_end;
  if n > 0 then v_flags := v_flags || jsonb_build_object('level', 'block', 'message', n || ' shift(s) in this week are still open.'); end if;
  select count(*) into n from generate_series(v_start, p_period_end, interval '1 day') g(d)
    where not exists (select 1 from public.shifts where employee_id = p_employee and business_date = g.d::date and status <> 'cancelled');
  if n > 0 then
    v_flags := v_flags || jsonb_build_object('level', 'block', 'message',
      n || ' day(s) have no record: ' || (select string_agg(to_char(g.d, 'Dy DD/MM'), ', ' order by g.d) from generate_series(v_start, p_period_end, interval '1 day') g(d)
        where not exists (select 1 from public.shifts where employee_id = p_employee and business_date = g.d::date and status <> 'cancelled'))
      || '. Log them or mark them as days off.');
  end if;
  select count(*) into n from public.receipts r2 join public.shifts sh on sh.id = r2.shift_id
    where sh.employee_id = p_employee and sh.business_date between v_start and p_period_end and r2.status in ('uploaded', 'needs_review');
  if n > 0 then v_flags := v_flags || jsonb_build_object('level', 'warn', 'message', n || ' receipt(s) not reviewed.'); end if;
  if v_prof.employee_id is null then
    v_flags := v_flags || jsonb_build_object('level', 'block', 'message', 'Add your invoice details (name, ABN, bill-to) in Settings.');
  end if;

  update public.invoices set period_start = v_start, subtotal_cents = v_sub,
    gst_cents = case when coalesce(v_prof.gst_registered, false) then round(v_sub / 10.0)::int else 0 end,
    total_cents = v_sub + case when coalesce(v_prof.gst_registered, false) then round(v_sub / 10.0)::int else 0 end,
    flags = v_flags
  where id = v_id;
  return v_id;
end $$;

create or replace function app.assert_can_invoice(p_employee uuid) returns public.employees
language plpgsql stable security definer set search_path = public as $$
declare v_me public.employees;
begin
  v_me := app.require_me();
  if not app.can_view_employee(p_employee) then raise exception 'Not allowed' using errcode = '42501'; end if;
  return v_me;
end $$;

create or replace function public.generate_invoice(p_period_end date, p_employee uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_emp uuid;
begin
  v_me := app.require_me();
  v_emp := coalesce(p_employee, v_me.id);
  perform app.assert_can_invoice(v_emp);
  return app.build_invoice(v_emp, p_period_end);
end $$;

create or replace function public.issue_invoice(p_invoice uuid, p_acknowledge_warnings boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.invoices; v_prof public.invoice_profiles; v_num int; v_today date;
begin
  select * into v from public.invoices where id = p_invoice;
  if v.id is null then raise exception 'Invoice not found'; end if;
  perform app.assert_can_invoice(v.employee_id);
  if v.status <> 'draft' then raise exception 'Only drafts can be issued'; end if;
  perform app.build_invoice(v.employee_id, v.period_end); -- refresh numbers and checks
  select * into v from public.invoices where id = p_invoice;
  if exists (select 1 from jsonb_array_elements(v.flags) f where f->>'level' = 'block') then
    raise exception '%', (select string_agg(f->>'message', ' ') from jsonb_array_elements(v.flags) f where f->>'level' = 'block');
  end if;
  if exists (select 1 from jsonb_array_elements(v.flags) f where f->>'level' = 'warn') and not p_acknowledge_warnings then
    raise exception 'Review the warnings first: %', (select string_agg(f->>'message', ' ') from jsonb_array_elements(v.flags) f where f->>'level' = 'warn');
  end if;
  select * into v_prof from public.invoice_profiles where employee_id = v.employee_id for update;
  v_num := v_prof.next_invoice_number;
  update public.invoice_profiles set next_invoice_number = v_num + 1, updated_at = now() where employee_id = v.employee_id;
  v_today := app.today(v.org_id);
  update public.invoices set status = 'issued', number = v_num, issue_date = v_today,
    due_date = v_today + v_prof.payment_terms_days,
    snapshot = jsonb_build_object('profile', to_jsonb(v_prof) - 'next_invoice_number',
      'lines', (select jsonb_agg(to_jsonb(l) - 'invoice_id' order by position) from public.invoice_lines l where l.invoice_id = v.id))
  where id = v.id;
  return jsonb_build_object('id', v.id, 'number', v_num);
end $$;

create or replace function public.set_invoice_status(p_invoice uuid, p_status public.invoice_status) returns void
language plpgsql security definer set search_path = public as $$
declare v public.invoices;
begin
  select * into v from public.invoices where id = p_invoice;
  if v.id is null then raise exception 'Invoice not found'; end if;
  perform app.assert_can_invoice(v.employee_id);
  if p_status not in ('paid', 'issued') or v.status not in ('issued', 'overdue', 'paid') then
    raise exception 'Use issue or revise for that change';
  end if;
  update public.invoices set status = p_status, paid_at = case when p_status = 'paid' then now() end where id = p_invoice;
end $$;

-- Corrections never edit an issued invoice: it is voided and a new revision is drafted.
create or replace function public.revise_invoice(p_invoice uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v public.invoices; v_new uuid;
begin
  select * into v from public.invoices where id = p_invoice;
  if v.id is null then raise exception 'Invoice not found'; end if;
  perform app.assert_can_invoice(v.employee_id);
  if v.status not in ('issued', 'overdue') then raise exception 'Only issued invoices can be revised'; end if;
  if p_reason is null or length(trim(p_reason)) = 0 then raise exception 'Give a reason'; end if;
  update public.invoices set status = 'void', flags = flags || jsonb_build_object('level', 'info', 'message', 'Voided: ' || trim(p_reason)) where id = v.id;
  v_new := app.build_invoice(v.employee_id, v.period_end);
  update public.invoices set revision = v.revision + 1, supersedes = v.id where id = v_new;
  return v_new;
end $$;

create or replace function public.set_invoice_pdf(p_invoice uuid, p_path text) returns void
language plpgsql security definer set search_path = public as $$
declare v public.invoices;
begin
  select * into v from public.invoices where id = p_invoice;
  if v.id is null then raise exception 'Invoice not found'; end if;
  perform app.assert_can_invoice(v.employee_id);
  if p_path not like v.org_id::text || '/' || v.employee_id::text || '/%' then raise exception 'Bad path'; end if;
  update public.invoices set pdf_path = p_path where id = p_invoice;
end $$;

create or replace function public.upsert_invoice_profile(p_profile jsonb, p_employee uuid default null) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_emp uuid;
begin
  v_me := app.require_me();
  v_emp := coalesce(p_employee, v_me.id);
  if v_emp <> v_me.id and v_me.role <> 'admin' then raise exception 'Not allowed' using errcode = '42501'; end if;
  if coalesce(trim(p_profile->>'legal_name'), '') = '' or coalesce(trim(p_profile->>'bill_to_name'), '') = '' then
    raise exception 'Your name and the bill-to name are required';
  end if;
  if (p_profile->>'abn') is not null and regexp_replace(p_profile->>'abn', '\s', '', 'g') !~ '^\d{11}$' then
    raise exception 'An ABN has 11 digits';
  end if;
  insert into public.invoice_profiles (employee_id, legal_name, abn, address, email, payment_details, bill_to_name, bill_to_abn,
    bill_to_address, gst_registered, next_invoice_number, payment_terms_days)
  values (v_emp, trim(p_profile->>'legal_name'), nullif(trim(p_profile->>'abn'), ''), nullif(trim(p_profile->>'address'), ''),
    nullif(trim(p_profile->>'email'), ''), nullif(trim(p_profile->>'payment_details'), ''), trim(p_profile->>'bill_to_name'),
    nullif(trim(p_profile->>'bill_to_abn'), ''), nullif(trim(p_profile->>'bill_to_address'), ''),
    coalesce((p_profile->>'gst_registered')::boolean, false), coalesce((p_profile->>'next_invoice_number')::int, 1),
    coalesce((p_profile->>'payment_terms_days')::int, 7))
  on conflict (employee_id) do update set legal_name = excluded.legal_name, abn = excluded.abn, address = excluded.address,
    email = excluded.email, payment_details = excluded.payment_details, bill_to_name = excluded.bill_to_name,
    bill_to_abn = excluded.bill_to_abn, bill_to_address = excluded.bill_to_address, gst_registered = excluded.gst_registered,
    next_invoice_number = case when p_profile ? 'next_invoice_number' then excluded.next_invoice_number else invoice_profiles.next_invoice_number end,
    payment_terms_days = excluded.payment_terms_days, updated_at = now();
end $$;

create or replace function public.add_weekly_adjustment(p_period_end date, p_kind text, p_amount_cents int, p_note text default null, p_employee uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_emp uuid; v_id uuid; v_mgr boolean;
begin
  v_me := app.require_me();
  v_emp := coalesce(p_employee, v_me.id);
  if not app.can_view_employee(v_emp) then raise exception 'Not allowed' using errcode = '42501'; end if;
  v_mgr := v_me.role in ('manager', 'admin');
  if not v_mgr and p_kind <> 'incentive' then raise exception 'Only a manager can add bonuses or adjustments' using errcode = '42501'; end if;
  if p_kind = 'incentive' and p_amount_cents < 0 then raise exception 'Incentive cannot be negative'; end if;
  if p_period_end <> app.period_end_for(v_me.org_id, p_period_end) then raise exception 'Use the last day of the working week'; end if;
  delete from public.weekly_adjustments where employee_id = v_emp and period_end = p_period_end and kind = 'incentive' and p_kind = 'incentive';
  insert into public.weekly_adjustments (org_id, employee_id, period_end, kind, amount_cents, note, created_by, approved_by, approved_at)
  values (v_me.org_id, v_emp, p_period_end, p_kind, p_amount_cents, nullif(trim(p_note), ''), v_me.id,
          case when v_mgr or p_kind = 'incentive' then v_me.id end, case when v_mgr or p_kind = 'incentive' then now() end)
  returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------- administration
create or replace function app.require_admin() returns public.employees
language plpgsql stable security definer set search_path = public as $$
declare v public.employees;
begin
  v := app.require_me();
  if v.role <> 'admin' then raise exception 'Administrators only' using errcode = '42501'; end if;
  return v;
end $$;

create or replace function public.admin_upsert_employee(p_email text, p_full_name text, p_role public.role_kind,
  p_manager uuid default null, p_active boolean default true) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_id uuid;
begin
  v_me := app.require_admin();
  if p_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email'; end if;
  if p_manager is not null and not exists (select 1 from public.employees where id = p_manager and org_id = v_me.org_id and role in ('manager', 'admin')) then
    raise exception 'Manager must be a manager or admin in your organisation';
  end if;
  insert into public.employees (org_id, invite_email, full_name, role, manager_id, active, user_id)
  values (v_me.org_id, lower(trim(p_email)), trim(p_full_name), p_role, p_manager, p_active,
          (select id from auth.users where lower(email) = lower(trim(p_email))))
  on conflict (org_id, invite_email) do update set full_name = excluded.full_name, role = excluded.role,
    manager_id = excluded.manager_id, active = excluded.active
  returning id into v_id;
  if not exists (select 1 from public.employees where org_id = v_me.org_id and role = 'admin' and active) then
    raise exception 'There must always be at least one active administrator';
  end if;
  return v_id;
end $$;

create or replace function public.admin_upsert_station(p_name text, p_address text default null, p_region text default null,
  p_active boolean default true, p_id uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_id uuid;
begin
  v_me := app.require_me();
  if v_me.role not in ('manager', 'admin') then raise exception 'Managers only' using errcode = '42501'; end if;
  if p_id is null then
    insert into public.stations (org_id, name, address, region, active) values (v_me.org_id, trim(p_name), p_address, p_region, p_active)
    on conflict (org_id, name) do update set address = excluded.address, region = excluded.region, active = excluded.active
    returning id into v_id;
  else
    update public.stations set name = trim(p_name), address = p_address, region = p_region, active = p_active
    where id = p_id and org_id = v_me.org_id returning id into v_id;
  end if;
  return v_id;
end $$;

create or replace function public.set_station_assignment(p_employee uuid, p_station uuid, p_assigned boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees;
begin
  v_me := app.require_me();
  if v_me.role not in ('manager', 'admin') or not app.can_view_employee(p_employee) then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_assigned then insert into public.employee_stations values (p_employee, p_station) on conflict do nothing;
  else delete from public.employee_stations where employee_id = p_employee and station_id = p_station; end if;
end $$;

create or replace function public.admin_upsert_product(p_code text, p_name text, p_invoice_label text default null,
  p_sort_order int default 0, p_active boolean default true) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_id uuid;
begin
  v_me := app.require_admin();
  insert into public.products (org_id, code, name, invoice_label, sort_order, active)
  values (v_me.org_id, upper(trim(p_code)), trim(p_name), nullif(trim(p_invoice_label), ''), p_sort_order, p_active)
  on conflict (org_id, code) do update set name = excluded.name, invoice_label = excluded.invoice_label,
    sort_order = excluded.sort_order, active = excluded.active
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.admin_set_price(p_product_code text, p_price_cents int, p_effective_from date,
  p_station uuid default null, p_note text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_prod uuid; v_id uuid;
begin
  v_me := app.require_admin();
  select id into v_prod from public.products where org_id = v_me.org_id and code = upper(p_product_code);
  if v_prod is null then raise exception 'Unknown product'; end if;
  if p_price_cents < 0 then raise exception 'Price cannot be negative'; end if;
  insert into public.product_prices (product_id, station_id, price_cents, effective_from, note, created_by)
  values (v_prod, p_station, p_price_cents, p_effective_from, p_note, v_me.id) returning id into v_id;
  return v_id;
end $$;

create or replace function public.admin_set_commission(p_product_code text, p_rate_cents int, p_effective_from date,
  p_employee uuid default null, p_note text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_prod uuid; v_id uuid;
begin
  v_me := app.require_admin();
  select id into v_prod from public.products where org_id = v_me.org_id and code = upper(p_product_code);
  if v_prod is null then raise exception 'Unknown product'; end if;
  if p_rate_cents < 0 then raise exception 'Commission cannot be negative'; end if;
  insert into public.commission_rules (product_id, employee_id, rate_cents, effective_from, note, created_by)
  values (v_prod, p_employee, p_rate_cents, p_effective_from, p_note, v_me.id) returning id into v_id;
  return v_id;
end $$;

create or replace function public.admin_update_org(p_settings jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; k text;
begin
  v_me := app.require_admin();
  for k in select jsonb_object_keys(p_settings) loop
    if k not in ('name', 'week_start_dow', 'week_length_days', 'inventory_enabled', 'auto_submit_forms', 'leaderboard_enabled',
                 'variance_to_commission', 'variance_alert_cents', 'low_stock_units') then
      raise exception 'Setting % cannot be changed here', k;
    end if;
  end loop;
  update public.organizations set
    name = coalesce(p_settings->>'name', name),
    week_start_dow = coalesce((p_settings->>'week_start_dow')::smallint, week_start_dow),
    week_length_days = coalesce((p_settings->>'week_length_days')::smallint, week_length_days),
    inventory_enabled = coalesce((p_settings->>'inventory_enabled')::boolean, inventory_enabled),
    auto_submit_forms = coalesce((p_settings->>'auto_submit_forms')::boolean, auto_submit_forms),
    leaderboard_enabled = coalesce((p_settings->>'leaderboard_enabled')::boolean, leaderboard_enabled),
    variance_to_commission = coalesce(p_settings->>'variance_to_commission', variance_to_commission),
    variance_alert_cents = coalesce((p_settings->>'variance_alert_cents')::int, variance_alert_cents),
    low_stock_units = coalesce((p_settings->>'low_stock_units')::int, low_stock_units)
  where id = v_me.org_id;
  if (p_settings->>'auto_submit_forms')::boolean and not exists (
      select 1 from public.form_configs where org_id = v_me.org_id and active and verified_at is not null and not is_test) then
    raise exception 'Automatic submission needs a verified live form mapping first';
  end if;
end $$;

-- ---------------------------------------------------------------- inventory
create or replace function public.record_inventory(p_product_code text, p_kind public.inventory_kind, p_qty int, p_note text default null, p_employee uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_emp uuid; v_prod uuid; v_id uuid; v_signed int;
begin
  v_me := app.require_me();
  v_emp := coalesce(p_employee, v_me.id);
  if v_emp <> v_me.id and v_me.role not in ('manager', 'admin') then raise exception 'Not allowed' using errcode = '42501'; end if;
  if not app.can_view_employee(v_emp) then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_kind = 'sold' then raise exception 'Sales update stock automatically'; end if;
  if p_qty = 0 then raise exception 'Quantity cannot be zero'; end if;
  select id into v_prod from public.products where org_id = v_me.org_id and code = upper(p_product_code);
  if v_prod is null then raise exception 'Unknown product'; end if;
  v_signed := case when p_kind in ('opening', 'received', 'transfer_in') then abs(p_qty)
                   when p_kind in ('transfer_out', 'damaged', 'demo') then -abs(p_qty) else p_qty end;
  insert into public.inventory_movements (org_id, employee_id, product_id, kind, qty, note, created_by)
  values (v_me.org_id, v_emp, v_prod, p_kind, v_signed, nullif(trim(p_note), ''), v_me.id) returning id into v_id;
  return v_id;
end $$;

create or replace function public.stock_levels(p_employee uuid default null) returns table (product_code text, product_name text, on_hand int)
language sql stable security definer set search_path = public as $$
  select p.code, p.name, coalesce(sum(m.qty), 0)::int
  from public.products p
  left join public.inventory_movements m on m.product_id = p.id and m.employee_id = coalesce(p_employee, app.my_employee_id())
  where p.org_id = app.my_org() and p.track_inventory and app.can_view_employee(coalesce(p_employee, app.my_employee_id()))
  group by p.code, p.name, p.sort_order order by p.sort_order
$$;

-- ---------------------------------------------------------------- Google Form paperwork
-- field_map: [{"entry": "entry.123456", "label": "Store name", "source": "station_name"}]
-- Sources: business_date, business_date_dmy, employee_name, employee_email, station_name, station_region,
--          ww_units, mf_units, units:<CODE>, card_total, cash_total, actual_total, expected_total, variance,
--          commission, handed_over, notes, const:<text>
create or replace function app.form_value(p_source text, p_shift public.shifts, p_rec jsonb) returns text
language plpgsql stable security definer set search_path = public as $$
declare v_emp public.employees; v_st public.stations;
  money text := 'FM999999990.00';
begin
  select * into v_emp from public.employees where id = p_shift.employee_id;
  select * into v_st from public.stations where id = p_shift.station_id;
  return case
    when p_source = 'business_date' then to_char(p_shift.business_date, 'YYYY-MM-DD')
    when p_source = 'business_date_dmy' then to_char(p_shift.business_date, 'DD/MM/YYYY')
    when p_source = 'employee_name' then v_emp.full_name
    when p_source = 'employee_email' then v_emp.invite_email::text
    when p_source = 'station_name' then v_st.name
    when p_source = 'station_region' then v_st.region
    when p_source = 'ww_units' then coalesce(p_rec->'units'->>'WW', '0')
    when p_source = 'mf_units' then coalesce(p_rec->'units'->>'MF', '0')
    when p_source like 'units:%' then coalesce(p_rec->'units'->>substr(p_source, 7), '0')
    when p_source = 'card_total' then to_char((p_rec->>'card_cents')::int / 100.0, money)
    when p_source = 'cash_total' then to_char((p_rec->>'cash_sales_cents')::int / 100.0, money)
    when p_source = 'actual_total' then to_char((p_rec->>'actual_cents')::int / 100.0, money)
    when p_source = 'expected_total' then to_char((p_rec->>'expected_cents')::int / 100.0, money)
    when p_source = 'variance' then to_char((p_rec->>'variance_cents')::int / 100.0, money)
    when p_source = 'commission' then to_char((p_rec->>'commission_cents')::int / 100.0, money)
    when p_source = 'handed_over' then to_char((p_rec->'cash'->>'handed_over')::int / 100.0, money)
    when p_source = 'notes' then coalesce(p_shift.notes, '')
    when p_source like 'const:%' then substr(p_source, 7)
    else null end;
end $$;

create or replace function public.admin_save_form_config(p_name text, p_form_url text, p_field_map jsonb, p_is_test boolean default true, p_id uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_id uuid; f jsonb;
begin
  v_me := app.require_admin();
  if p_form_url !~ '^https://docs\.google\.com/forms/d/e/[A-Za-z0-9_-]+/viewform$' then
    raise exception 'Use the form''s respondent link ending in /viewform';
  end if;
  if jsonb_typeof(p_field_map) <> 'array' then raise exception 'Field map must be a list'; end if;
  for f in select * from jsonb_array_elements(p_field_map) loop
    if (f->>'entry') !~ '^entry\.\d+$' then raise exception 'Field ids look like entry.123456 (got %)', f->>'entry'; end if;
    if coalesce(f->>'source', '') = '' then raise exception 'Each field needs a source'; end if;
  end loop;
  if p_id is null then
    insert into public.form_configs (org_id, name, form_url, field_map, is_test)
    values (v_me.org_id, p_name, p_form_url, p_field_map, p_is_test) returning id into v_id;
  else
    -- Any edit clears verification: it must be re-checked against the real form.
    update public.form_configs set name = p_name, form_url = p_form_url, field_map = p_field_map, is_test = p_is_test,
      verified_at = null, active = false where id = p_id and org_id = v_me.org_id returning id into v_id;
  end if;
  return v_id;
end $$;

create or replace function public.admin_verify_form_config(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees;
begin
  v_me := app.require_admin();
  update public.form_configs set active = false where org_id = v_me.org_id and id <> p_id;
  update public.form_configs set verified_at = now(), active = true where id = p_id and org_id = v_me.org_id;
  -- Shifts closed before a form existed can now be submitted.
  update public.submission_jobs set form_config_id = p_id, status = 'ready', last_error = null, updated_at = now()
  where org_id = v_me.org_id and status = 'draft';
end $$;

-- Builds the prefilled respondent link. The person opens it, checks it, presses Submit.
create or replace function public.prepare_submission(p_shift uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_shift public.shifts; v_job public.submission_jobs; v_form public.form_configs; v_rec jsonb;
  f jsonb; v_val text; v_payload jsonb := '{}'::jsonb; v_url text; v_missing text[] := '{}';
begin
  select * into v_shift from public.shifts where id = p_shift;
  if v_shift.id is null or not app.can_view_employee(v_shift.employee_id) then raise exception 'Shift not found'; end if;
  select * into v_job from public.submission_jobs where shift_id = p_shift;
  if v_job.id is null then raise exception 'Close the shift first'; end if;
  select * into v_form from public.form_configs where id = coalesce(v_job.form_config_id,
    (select id from public.form_configs where org_id = v_shift.org_id and active and verified_at is not null order by created_at desc limit 1));
  if v_form.id is null or v_form.verified_at is null then
    return jsonb_build_object('status', 'draft', 'message', 'The Google Form has not been set up yet. An administrator needs to map its questions.');
  end if;
  select detail into v_rec from public.reconciliation_snapshots where shift_id = p_shift order by created_at desc limit 1;
  v_url := v_form.form_url || '?usp=pp_url';
  for f in select * from jsonb_array_elements(v_form.field_map) loop
    v_val := app.form_value(f->>'source', v_shift, v_rec);
    if v_val is null or v_val = '' then
      if coalesce((f->>'required')::boolean, false) then v_missing := v_missing || (f->>'label'); end if;
      continue;
    end if;
    v_payload := v_payload || jsonb_build_object(f->>'entry', v_val);
    v_url := v_url || '&' || (f->>'entry') || '=' || replace(replace(replace(replace(replace(replace(
      v_val, '%', '%25'), '&', '%26'), '+', '%2B'), ' ', '+'), '#', '%23'), '=', '%3D');
  end loop;
  update public.submission_jobs set form_config_id = v_form.id, payload = v_payload, prefill_url = v_url,
    status = case when status in ('draft', 'failed') then 'ready' else status end, updated_at = now()
  where id = v_job.id;
  return jsonb_build_object('status', 'ready', 'url', v_url, 'is_test', v_form.is_test, 'missing', to_jsonb(v_missing));
end $$;

-- The employee confirms Google showed "Your response has been recorded".
create or replace function public.confirm_submission(p_shift uuid, p_note text default null) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_job public.submission_jobs;
begin
  v_me := app.require_me();
  select j.* into v_job from public.submission_jobs j join public.shifts s on s.id = j.shift_id
    where j.shift_id = p_shift and app.can_view_employee(s.employee_id);
  if v_job.id is null then raise exception 'No paperwork job for this shift'; end if;
  if v_job.status = 'submitted' then return; end if;
  if v_job.prefill_url is null then raise exception 'Open the prefilled form first'; end if;
  insert into public.submission_attempts (job_id, finished_at, outcome, detail)
  values (v_job.id, now(), 'confirmed_by_person', coalesce(p_note, 'Employee confirmed Google''s "response recorded" page'));
  update public.submission_jobs set status = 'submitted', submitted_at = now(), verified_by = v_me.id,
    external_ref = 'person-confirmed', attempts = attempts + 1, updated_at = now() where id = v_job.id;
end $$;

-- Automatic submission (Apps Script / worker) uses these with the service role only.
create or replace function app.claim_submission_jobs(p_limit int default 5) returns setof public.submission_jobs
language plpgsql security definer set search_path = public as $$
begin
  return query
  update public.submission_jobs j set status = 'submitting', locked_until = now() + interval '5 minutes', attempts = attempts + 1, updated_at = now()
  where j.id in (
    select id from public.submission_jobs
    where status = 'queued' and coalesce(next_attempt_at, now()) <= now() and coalesce(locked_until, now()) <= now()
    order by created_at limit p_limit for update skip locked)
  returning j.*;
end $$;

create or replace function app.record_submission_result(p_job uuid, p_outcome text, p_external_ref text default null, p_detail text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v public.submission_jobs;
begin
  select * into v from public.submission_jobs where id = p_job for update;
  insert into public.submission_attempts (job_id, finished_at, outcome, detail) values (p_job, now(), p_outcome, p_detail);
  update public.submission_jobs set
    status = case p_outcome when 'submitted' then 'submitted'::public.submission_status
                            when 'uncertain' then 'uncertain'::public.submission_status   -- never auto-retried
                            when 'auth_expired' then 'attention'::public.submission_status
                            else case when attempts >= 5 then 'failed'::public.submission_status else 'queued'::public.submission_status end end,
    next_attempt_at = case when p_outcome not in ('submitted', 'uncertain', 'auth_expired') then now() + (interval '1 minute' * power(2, least(attempts, 8))) end,
    submitted_at = case when p_outcome = 'submitted' then now() end,
    external_ref = coalesce(p_external_ref, external_ref), last_error = case when p_outcome <> 'submitted' then p_detail end,
    locked_until = null, updated_at = now()
  where id = p_job;
end $$;
grant usage on schema app to service_role;

create or replace function public.retry_submission(p_shift uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v public.submission_jobs;
begin
  v_me := app.require_me();
  select j.* into v from public.submission_jobs j join public.shifts s on s.id = j.shift_id where j.shift_id = p_shift and app.can_view_employee(s.employee_id);
  if v.id is null then raise exception 'Not found'; end if;
  if v.status = 'uncertain' and v_me.role not in ('manager', 'admin') then
    raise exception 'This one may already have gone through. A manager must check the form responses before retrying.';
  end if;
  if v.status not in ('failed', 'attention', 'uncertain') then raise exception 'Nothing to retry'; end if;
  update public.submission_jobs set status = 'queued', next_attempt_at = now(), last_error = null, updated_at = now() where id = v.id;
end $$;

-- ---------------------------------------------------------------- dashboard
create or replace function public.dashboard_summary(p_from date, p_to date, p_employee uuid default null, p_station uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_me public.employees; v_out jsonb;
begin
  v_me := app.require_me();
  if p_to < p_from or p_to - p_from > 400 then raise exception 'Choose a range of up to 400 days'; end if;
  with sh as (
    select s.* from public.shifts s
    where s.org_id = v_me.org_id and s.business_date between p_from and p_to and s.status in ('open', 'closed')
      and app.can_view_employee(s.employee_id)
      and (p_employee is null or s.employee_id = p_employee) and (p_station is null or s.station_id = p_station)
  ), rec as (
    select sh.id shift_id, sh.employee_id, sh.station_id, sh.business_date, sh.status, sh.opened_at, sh.closed_at,
      coalesce(rs.detail, public.compute_reconciliation(sh.id)) d
    from sh left join lateral (select detail from public.reconciliation_snapshots x where x.shift_id = sh.id order by created_at desc limit 1) rs on true
  ), lines as (
    select r.business_date, r.employee_id, r.station_id, x->>'code' code, (x->>'units')::int units, (x->>'value_cents')::int value_cents,
           (x->>'units')::int * (x->>'rate_cents')::int commission_cents
    from rec r, jsonb_array_elements(r.d->'lines') x
  )
  select jsonb_build_object(
    'totals', jsonb_build_object(
      'shifts', (select count(*) from rec),
      'open_shifts', (select count(*) from rec where status = 'open'),
      'expected_cents', (select coalesce(sum((d->>'expected_cents')::int), 0) from rec),
      'card_cents', (select coalesce(sum((d->>'card_cents')::int), 0) from rec),
      'cash_cents', (select coalesce(sum((d->>'cash_sales_cents')::int), 0) from rec where d->>'cash_sales_cents' is not null),
      'variance_cents', (select coalesce(sum((d->>'variance_cents')::int), 0) from rec where status = 'closed'),
      'commission_cents', (select coalesce(sum(commission_cents), 0) from lines),
      'hours', (select round(coalesce(sum(extract(epoch from (closed_at - opened_at)) / 3600.0) filter (where closed_at is not null and not exists (select 1 from public.shifts z where z.id = rec.shift_id and z.legacy)), 0)::numeric, 1) from rec)),
    'units', (select coalesce(jsonb_object_agg(code, u), '{}'::jsonb) from (select code, sum(units) u from lines group by code) a),
    'by_day', (select coalesce(jsonb_agg(jsonb_build_object('date', business_date, 'revenue_cents', rev, 'commission_cents', com, 'units', u) order by business_date), '[]'::jsonb)
               from (select business_date, sum(value_cents) rev, sum(commission_cents) com, sum(units) u from lines group by business_date) b),
    'by_employee', case when v_me.role in ('manager', 'admin') then (select coalesce(jsonb_agg(jsonb_build_object('employee_id', employee_id, 'name', e.full_name,
               'revenue_cents', rev, 'commission_cents', com, 'units', u) order by rev desc), '[]'::jsonb)
               from (select employee_id, sum(value_cents) rev, sum(commission_cents) com, sum(units) u from lines group by employee_id) c join public.employees e on e.id = c.employee_id) end,
    'by_station', (select coalesce(jsonb_agg(jsonb_build_object('station_id', station_id, 'name', coalesce(st.name, 'No station'),
               'revenue_cents', rev, 'units', u) order by rev desc), '[]'::jsonb)
               from (select station_id, sum(value_cents) rev, sum(units) u from lines group by station_id) c left join public.stations st on st.id = c.station_id),
    'paperwork', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb) from (select j.status, count(*) n from public.submission_jobs j join rec on rec.shift_id = j.shift_id group by j.status) p),
    'pending_invoices', (select count(*) from public.invoices i where i.org_id = v_me.org_id and app.can_view_employee(i.employee_id)
                         and (p_employee is null or i.employee_id = p_employee) and i.status in ('draft', 'issued', 'overdue'))
  ) into v_out;
  return v_out;
end $$;

-- ---------------------------------------------------------------- notifications & scheduled jobs
create or replace function app.notify(p_employee uuid, p_kind text, p_title text, p_body text, p_link text, p_dedupe text) returns void
language sql security definer set search_path = public as $$
  insert into public.notifications (org_id, employee_id, kind, title, body, link, dedupe_key)
  select org_id, id, p_kind, p_title, p_body, p_link, p_dedupe from public.employees where id = p_employee and active
  on conflict (employee_id, dedupe_key) do nothing
$$;

create or replace function app.run_daily_jobs() returns jsonb
language plpgsql security definer set search_path = public as $$
declare o record; e record; v_today date; v_yday date; v_end date; n_inv int := 0; n_note int := 0; v_inv uuid;
begin
  for o in select * from public.organizations loop
    v_today := app.today(o.id);
    v_yday := v_today - 1;
    for e in select * from public.employees where org_id = o.id and active and role = 'rep' loop
      -- Missing record yesterday
      if not exists (select 1 from public.shifts where employee_id = e.id and business_date = v_yday and status <> 'cancelled') then
        perform app.notify(e.id, 'missing_shift', 'Nothing logged for ' || to_char(v_yday, 'Dy DD Mon'),
          'Log your sales or mark it as a day off.', '#history', 'missing:' || v_yday);
        n_note := n_note + 1;
      end if;
      -- Paperwork not finished
      if exists (select 1 from public.submission_jobs j join public.shifts s on s.id = j.shift_id
                 where s.employee_id = e.id and j.status in ('ready', 'failed', 'attention', 'uncertain') and s.business_date <= v_yday) then
        perform app.notify(e.id, 'paperwork', 'Daily paperwork not submitted', 'Open the shift and submit the Google Form.', '#shifts', 'paperwork:' || v_today);
      end if;
      -- Weekly draft invoice the day after the period ends
      v_end := app.period_end_for(o.id, v_yday);
      if v_end = v_yday and exists (select 1 from public.invoice_profiles where employee_id = e.id)
         and not exists (select 1 from public.invoices where employee_id = e.id and period_end = v_end and status <> 'draft') then
        v_inv := app.build_invoice(e.id, v_end);
        n_inv := n_inv + 1;
        perform app.notify(e.id, 'invoice_ready', 'Invoice for week ending ' || to_char(v_end, 'DD Mon') || ' is ready',
          'Enter the incentive, check it and issue it.', '#invoices', 'invoice:' || v_end);
        if e.manager_id is not null then
          perform app.notify(e.manager_id, 'invoice_ready', e.full_name || '''s invoice draft is ready', null, '#invoices', 'invoice:' || e.id || ':' || v_end);
        end if;
      end if;
    end loop;
    -- Overdue invoices
    update public.invoices set status = 'overdue' where org_id = o.id and status = 'issued' and due_date < v_today;
    -- Large unresolved variances go to the manager
    for e in
      select s.id shift_id, s.business_date, em.full_name, em.manager_id, rs.variance_cents
      from public.shifts s join public.employees em on em.id = s.employee_id
      join lateral (select variance_cents from public.reconciliation_snapshots x where x.shift_id = s.id order by created_at desc limit 1) rs on true
      where s.org_id = o.id and s.status = 'closed' and s.business_date = v_yday and abs(rs.variance_cents) >= o.variance_alert_cents
    loop
      if e.manager_id is not null then
        perform app.notify(e.manager_id, 'variance', e.full_name || ': ' || case when e.variance_cents > 0 then 'over' else 'short' end
          || ' $' || to_char(abs(e.variance_cents) / 100.0, 'FM99990.00') || ' on ' || to_char(e.business_date, 'DD Mon'), null, '#team', 'variance:' || e.shift_id);
      end if;
    end loop;
    -- Low stock
    if o.inventory_enabled then
      for e in
        select m.employee_id, p.name, sum(m.qty) on_hand from public.inventory_movements m join public.products p on p.id = m.product_id
        where m.org_id = o.id group by m.employee_id, p.name having sum(m.qty) < o.low_stock_units
      loop
        perform app.notify(e.employee_id, 'low_stock', 'Low stock: ' || e.name, e.on_hand || ' left', '#stock', 'stock:' || e.name || ':' || v_today);
      end loop;
    end if;
  end loop;
  return jsonb_build_object('invoices_built', n_inv, 'notified', n_note);
end $$;

create extension if not exists pg_cron;
-- 09:05 UTC = 20:05 Sydney (AEDT) / 19:05 (AEST): after a normal working day.
select cron.schedule('wakawax-daily-jobs', '5 9 * * *', $$select app.run_daily_jobs()$$);

-- ---------------------------------------------------------------- private file storage
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('receipts', 'receipts', false, 8388608, array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']),
  ('invoices', 'invoices', false, 5242880, array['application/pdf'])
on conflict (id) do nothing;

-- Paths are <org_id>/<employee_id>/<...>. You can upload into your own folder only;
-- you can read files of employees you are allowed to see. Nothing is public.
create policy wakawax_files_insert on storage.objects for insert to authenticated with check (
  bucket_id in ('receipts', 'invoices')
  and (storage.foldername(name))[1] = app.my_org()::text
  and (storage.foldername(name))[2] = app.my_employee_id()::text);
create policy wakawax_files_select on storage.objects for select to authenticated using (
  bucket_id in ('receipts', 'invoices')
  and (storage.foldername(name))[1] = app.my_org()::text
  and app.can_view_employee(((storage.foldername(name))[2])::uuid));

-- ---------------------------------------------------------------- function privileges
revoke execute on all functions in schema public from anon, public;
grant execute on all functions in schema public to authenticated, service_role;
revoke execute on all functions in schema app from anon, public;
grant execute on all functions in schema app to authenticated, service_role;
-- Server-only: the submission worker and the daily scheduler.
revoke execute on function app.claim_submission_jobs(int) from authenticated;
revoke execute on function app.record_submission_result(uuid, text, text, text) from authenticated;
revoke execute on function app.run_daily_jobs() from authenticated;
revoke execute on function app.build_invoice(uuid, date) from authenticated;
-- Trigger functions fire as whichever role writes the row (including the auth service).
grant execute on function app.audit() to public;
grant execute on function app.link_new_user() to public;
