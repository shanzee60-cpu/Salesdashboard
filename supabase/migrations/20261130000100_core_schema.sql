-- WakaWax platform: core schema, roles and row-level security.
-- Money is integer cents everywhere. Business dates are Australia/Sydney calendar dates.

create extension if not exists citext;
create extension if not exists pgcrypto;

create schema if not exists app;
grant usage on schema app to authenticated, anon;

-- ---------------------------------------------------------------- enums
create type public.role_kind as enum ('rep', 'manager', 'admin');
create type public.shift_status as enum ('open', 'closed', 'day_off', 'cancelled');
create type public.entry_mode as enum ('ledger', 'aggregate');
create type public.sale_kind as enum ('sale', 'refund', 'aggregate');
create type public.payment_method as enum ('card', 'cash', 'other');
create type public.payment_source as enum ('receipt', 'manual', 'legacy');
create type public.cash_kind as enum ('float_in', 'handover', 'expense', 'other_in', 'other_out');
create type public.receipt_status as enum ('uploaded', 'needs_review', 'confirmed', 'rejected');
create type public.receipt_kind as enum ('transaction', 'settlement', 'unknown');
create type public.submission_status as enum ('draft', 'ready', 'queued', 'submitting', 'submitted', 'uncertain', 'failed', 'attention');
create type public.invoice_status as enum ('draft', 'issued', 'paid', 'overdue', 'void');
create type public.inventory_kind as enum ('opening', 'received', 'transfer_in', 'transfer_out', 'sold', 'damaged', 'demo', 'count_adjust');

-- ---------------------------------------------------------------- organisation & people
create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  timezone text not null default 'Australia/Sydney',
  currency text not null default 'AUD',
  week_start_dow smallint not null default 1 check (week_start_dow between 1 and 7), -- ISO: 1 = Monday
  week_length_days smallint not null default 7 check (week_length_days between 1 and 7),
  inventory_enabled boolean not null default false,
  auto_submit_forms boolean not null default false,
  leaderboard_enabled boolean not null default false,
  created_at timestamptz not null default now()
);

-- An employee exists before they first log in (historical records, invites).
-- user_id is linked automatically when someone signs up with the invited email.
create table public.employees (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  user_id uuid unique references auth.users(id) on delete set null,
  invite_email citext not null,
  full_name text not null,
  role public.role_kind not null default 'rep',
  manager_id uuid references public.employees(id),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (org_id, invite_email)
);

create table public.stations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  name text not null,
  address text,
  region text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (org_id, name)
);

create table public.employee_stations (
  employee_id uuid not null references public.employees(id) on delete cascade,
  station_id uuid not null references public.stations(id) on delete cascade,
  primary key (employee_id, station_id)
);

-- ---------------------------------------------------------------- products, prices, commission
create table public.products (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  code text not null,
  name text not null,
  sort_order int not null default 0,
  active boolean not null default true,
  track_inventory boolean not null default true,
  unique (org_id, code)
);

-- Price history. station_id null = default price. Latest effective_from wins; station-specific beats default.
create table public.product_prices (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id),
  station_id uuid references public.stations(id),
  price_cents int not null check (price_cents >= 0),
  effective_from date not null,
  note text,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now()
);
create index on public.product_prices (product_id, effective_from desc);

-- Commission history. employee_id null = default rate.
create table public.commission_rules (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id),
  employee_id uuid references public.employees(id),
  rate_cents int not null check (rate_cents >= 0),
  effective_from date not null,
  note text,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now()
);
create index on public.commission_rules (product_id, effective_from desc);

-- ---------------------------------------------------------------- shifts & ledger
create table public.shifts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  employee_id uuid not null references public.employees(id),
  station_id uuid references public.stations(id),
  business_date date not null,
  status public.shift_status not null default 'open',
  entry_mode public.entry_mode,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  opening_float_cents int not null default 0 check (opening_float_cents >= 0),
  closing_cash_count_cents int check (closing_cash_count_cents >= 0),
  notes text,
  legacy boolean not null default false,
  created_at timestamptz not null default now()
);
-- One live shift per employee per day (cancelled shifts don't count).
create unique index shifts_one_per_day on public.shifts (employee_id, business_date) where status <> 'cancelled';
create index on public.shifts (org_id, business_date);

create table public.sales (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.shifts(id),
  client_id uuid not null unique, -- idempotency key from the device (offline-safe)
  kind public.sale_kind not null,
  claimed_card_cents int not null default 0, -- what the rep said the customer paid by; informational
  claimed_cash_cents int not null default 0,
  discount_reason text,
  voided_at timestamptz,
  voided_by uuid references public.employees(id),
  void_reason text,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now()
);
create index on public.sales (shift_id);

create table public.sale_lines (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.sales(id),
  product_id uuid not null references public.products(id),
  qty int not null check (qty > 0),
  unit_price_cents int not null check (unit_price_cents >= 0),  -- snapshot at time of sale
  discount_cents int not null default 0 check (discount_cents >= 0),
  commission_rate_cents int not null check (commission_rate_cents >= 0), -- snapshot
  check (discount_cents <= qty * unit_price_cents)
);
create index on public.sale_lines (sale_id);

-- Verified money received (card receipts, manual card entries). Cash is derived from the cash count.
create table public.payments (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.shifts(id),
  client_id uuid not null unique,
  method public.payment_method not null,
  amount_cents int not null check (amount_cents <> 0), -- negative = refund to card
  source public.payment_source not null,
  receipt_id uuid,
  note text,
  voided_at timestamptz,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now(),
  check (source <> 'manual' or (note is not null and length(trim(note)) > 0))
);
create index on public.payments (shift_id);

create table public.cash_movements (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.shifts(id),
  client_id uuid not null unique,
  kind public.cash_kind not null,
  amount_cents int not null check (amount_cents > 0),
  note text,
  voided_at timestamptz,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now()
);
create index on public.cash_movements (shift_id);

-- ---------------------------------------------------------------- receipts
create table public.receipts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  shift_id uuid not null references public.shifts(id),
  employee_id uuid not null references public.employees(id),
  storage_path text not null,
  file_sha256 text not null,
  status public.receipt_status not null default 'uploaded',
  kind public.receipt_kind not null default 'unknown',
  amount_cents int,
  is_refund boolean not null default false,
  provider text,
  txn_ref text,
  txn_at timestamptz,
  ocr_text text,
  ocr_confidence numeric(5,2),
  extraction jsonb,
  created_at timestamptz not null default now(),
  unique (org_id, file_sha256)
);
create unique index receipts_txn_ref_unique on public.receipts (org_id, provider, txn_ref)
  where txn_ref is not null and status <> 'rejected';
alter table public.payments add constraint payments_receipt_fk foreign key (receipt_id) references public.receipts(id);
create unique index payments_one_per_receipt on public.payments (receipt_id) where receipt_id is not null and voided_at is null;

-- ---------------------------------------------------------------- reconciliation snapshots
create table public.reconciliation_snapshots (
  id uuid primary key default gen_random_uuid(),
  shift_id uuid not null references public.shifts(id),
  expected_cents int not null,
  card_cents int not null,
  cash_sales_cents int not null,
  other_cents int not null,
  actual_cents int not null,
  variance_cents int not null,
  commission_cents int not null,
  units jsonb not null,            -- {"WW": 28, "MF": 3}
  detail jsonb not null,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now()
);
create index on public.reconciliation_snapshots (shift_id, created_at desc);

-- ---------------------------------------------------------------- inventory
create table public.inventory_movements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  employee_id uuid not null references public.employees(id),
  product_id uuid not null references public.products(id),
  shift_id uuid references public.shifts(id),
  sale_id uuid references public.sales(id),
  kind public.inventory_kind not null,
  qty int not null check (qty <> 0), -- signed: + into the rep's stock, - out of it
  note text,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now()
);
create index on public.inventory_movements (employee_id, product_id);

-- ---------------------------------------------------------------- Google Form integration
create table public.form_configs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  name text not null,
  form_url text not null,       -- respondent URL ending /viewform
  is_test boolean not null default true,
  active boolean not null default false,
  -- [{ "entry": "entry.123", "label": "Store", "source": "station_name", "required": true }]
  field_map jsonb not null default '[]',
  verified_at timestamptz,      -- set by an admin after checking against the real form
  created_at timestamptz not null default now()
);

create table public.submission_jobs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  shift_id uuid not null unique references public.shifts(id),
  form_config_id uuid references public.form_configs(id),
  status public.submission_status not null default 'draft',
  idempotency_key uuid not null unique default gen_random_uuid(),
  payload jsonb,
  prefill_url text,
  attempts int not null default 0,
  next_attempt_at timestamptz,
  locked_until timestamptz,
  last_error text,
  submitted_at timestamptz,
  verified_by uuid references public.employees(id),
  external_ref text,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table public.submission_attempts (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.submission_jobs(id),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text,
  detail text
);

-- ---------------------------------------------------------------- invoices
create table public.invoice_profiles (
  employee_id uuid primary key references public.employees(id),
  legal_name text not null,
  abn text,
  address text,
  email citext,
  payment_details text,
  bill_to_name text not null,
  bill_to_abn text,
  bill_to_address text,
  gst_registered boolean not null default false,
  next_invoice_number int not null default 1 check (next_invoice_number > 0),
  payment_terms_days int not null default 7,
  updated_at timestamptz not null default now()
);

-- Weekly incentives, bonuses and approved adjustments. Never inferred.
create table public.weekly_adjustments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  employee_id uuid not null references public.employees(id),
  period_end date not null,
  kind text not null check (kind in ('incentive', 'bonus', 'overs_shortage', 'adjustment')),
  amount_cents int not null,
  note text,
  approved_by uuid references public.employees(id),
  approved_at timestamptz,
  created_by uuid references public.employees(id),
  created_at timestamptz not null default now()
);

create table public.invoices (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  employee_id uuid not null references public.employees(id),
  number int,                         -- assigned when issued
  period_start date not null,
  period_end date not null,
  issue_date date,
  due_date date,
  status public.invoice_status not null default 'draft',
  subtotal_cents int not null default 0,
  gst_cents int not null default 0,
  total_cents int not null default 0,
  revision int not null default 1,
  supersedes uuid references public.invoices(id),
  flags jsonb not null default '[]',
  snapshot jsonb,                     -- profile + lines as issued (immutable record)
  pdf_path text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  check (period_end >= period_start)
);
create unique index invoices_number_unique on public.invoices (employee_id, number) where number is not null;
create unique index invoices_one_live_per_period on public.invoices (employee_id, period_end) where status <> 'void';

create table public.invoice_lines (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  position int not null,
  item text not null,
  qty int not null,
  rate_cents int not null,
  amount_cents int not null,
  kind text not null check (kind in ('product', 'extras', 'incentive', 'bonus', 'adjustment', 'overs_shortage'))
);

-- ---------------------------------------------------------------- corrections, notifications, audit
create table public.correction_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  shift_id uuid not null references public.shifts(id),
  requested_by uuid not null references public.employees(id),
  message text not null,
  status text not null default 'open' check (status in ('open', 'approved', 'rejected')),
  resolved_by uuid references public.employees(id),
  resolution_note text,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  employee_id uuid not null references public.employees(id),
  kind text not null,
  title text not null,
  body text,
  link text,
  dedupe_key text not null,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  unique (employee_id, dedupe_key)
);

create table public.audit_log (
  id bigint generated always as identity primary key,
  org_id uuid,
  actor_user uuid,
  action text not null,
  table_name text not null,
  row_id text,
  before jsonb,
  after jsonb,
  at timestamptz not null default now()
);
create index on public.audit_log (org_id, at desc);

-- ---------------------------------------------------------------- helpers
create or replace function app.me() returns public.employees
language sql stable security definer set search_path = public as $$
  select e.* from public.employees e where e.user_id = auth.uid() and e.active limit 1
$$;

create or replace function app.my_org() returns uuid
language sql stable security definer set search_path = public as $$
  select org_id from public.employees where user_id = auth.uid() and active limit 1
$$;

create or replace function app.my_role() returns public.role_kind
language sql stable security definer set search_path = public as $$
  select role from public.employees where user_id = auth.uid() and active limit 1
$$;

create or replace function app.my_employee_id() returns uuid
language sql stable security definer set search_path = public as $$
  select id from public.employees where user_id = auth.uid() and active limit 1
$$;

-- Self, an admin of the same org, or the employee's manager.
create or replace function app.can_view_employee(p_employee uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.employees me, public.employees e
    where me.user_id = auth.uid() and me.active and e.id = p_employee and e.org_id = me.org_id
      and (e.id = me.id or me.role = 'admin' or (me.role = 'manager' and e.manager_id = me.id))
  )
$$;

create or replace function app.is_admin() returns boolean
language sql stable as $$ select app.my_role() = 'admin' $$;

create or replace function app.is_manager_or_admin() returns boolean
language sql stable as $$ select app.my_role() in ('manager', 'admin') $$;

create or replace function app.today(p_org uuid) returns date
language sql stable security definer set search_path = public as $$
  select (now() at time zone coalesce((select timezone from public.organizations where id = p_org), 'Australia/Sydney'))::date
$$;

-- Link a new auth user to their invited employee record (invite-only sign-up).
create or replace function app.link_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.employees set user_id = new.id
  where lower(invite_email) = lower(new.email) and user_id is null;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function app.link_new_user();

-- Generic audit trigger.
create or replace function app.audit() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_row jsonb;
begin
  v_row := to_jsonb(coalesce(new, old));
  v_org := coalesce((v_row->>'org_id')::uuid, app.my_org());
  insert into public.audit_log (org_id, actor_user, action, table_name, row_id, before, after)
  values (v_org, auth.uid(), lower(tg_op), tg_table_name, v_row->>'id',
          case when tg_op <> 'INSERT' then to_jsonb(old) end,
          case when tg_op <> 'DELETE' then to_jsonb(new) end);
  return coalesce(new, old);
end $$;

do $$ declare t text; begin
  foreach t in array array['organizations','employees','stations','products','product_prices','commission_rules',
    'shifts','sales','payments','cash_movements','receipts','invoice_profiles','weekly_adjustments','invoices',
    'form_configs','submission_jobs','correction_requests','inventory_movements'] loop
    execute format('create trigger audit_%1$s after insert or update or delete on public.%1$s for each row execute function app.audit()', t);
  end loop;
end $$;

-- ---------------------------------------------------------------- row-level security
-- Reads are open to whoever may view the employee. Financial writes go through
-- security-definer RPCs only (no insert/update policies on ledger tables), so the
-- business rules in those functions cannot be bypassed from a client.
do $$ declare t text; begin
  foreach t in array array['organizations','employees','stations','employee_stations','products','product_prices',
    'commission_rules','shifts','sales','sale_lines','payments','cash_movements','receipts','reconciliation_snapshots',
    'inventory_movements','form_configs','submission_jobs','submission_attempts','invoice_profiles','weekly_adjustments',
    'invoices','invoice_lines','correction_requests','notifications','audit_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
  end loop;
end $$;

create policy org_read on public.organizations for select using (id = app.my_org());
create policy org_admin_update on public.organizations for update using (id = app.my_org() and app.is_admin());

create policy emp_read on public.employees for select using (app.can_view_employee(id) or (org_id = app.my_org() and app.is_manager_or_admin()));

create policy stations_read on public.stations for select using (org_id = app.my_org());
create policy es_read on public.employee_stations for select using (app.can_view_employee(employee_id) or app.is_manager_or_admin());

create policy products_read on public.products for select using (org_id = app.my_org());
create policy prices_read on public.product_prices for select using (exists (select 1 from public.products p where p.id = product_id and p.org_id = app.my_org()));
create policy comm_read on public.commission_rules for select using (
  exists (select 1 from public.products p where p.id = product_id and p.org_id = app.my_org())
  and (employee_id is null or app.can_view_employee(employee_id)));

create policy shifts_read on public.shifts for select using (app.can_view_employee(employee_id));
create policy sales_read on public.sales for select using (exists (select 1 from public.shifts s where s.id = shift_id and app.can_view_employee(s.employee_id)));
create policy lines_read on public.sale_lines for select using (exists (select 1 from public.sales x join public.shifts s on s.id = x.shift_id where x.id = sale_id and app.can_view_employee(s.employee_id)));
create policy pay_read on public.payments for select using (exists (select 1 from public.shifts s where s.id = shift_id and app.can_view_employee(s.employee_id)));
create policy cash_read on public.cash_movements for select using (exists (select 1 from public.shifts s where s.id = shift_id and app.can_view_employee(s.employee_id)));
create policy receipts_read on public.receipts for select using (app.can_view_employee(employee_id));
create policy recon_read on public.reconciliation_snapshots for select using (exists (select 1 from public.shifts s where s.id = shift_id and app.can_view_employee(s.employee_id)));
create policy inv_mv_read on public.inventory_movements for select using (app.can_view_employee(employee_id));
create policy forms_read on public.form_configs for select using (org_id = app.my_org() and app.is_manager_or_admin());
create policy jobs_read on public.submission_jobs for select using (exists (select 1 from public.shifts s where s.id = shift_id and app.can_view_employee(s.employee_id)));
create policy attempts_read on public.submission_attempts for select using (exists (select 1 from public.submission_jobs j join public.shifts s on s.id = j.shift_id where j.id = job_id and app.can_view_employee(s.employee_id)));
create policy profile_read on public.invoice_profiles for select using (app.can_view_employee(employee_id));
create policy adj_read on public.weekly_adjustments for select using (app.can_view_employee(employee_id));
create policy invoices_read on public.invoices for select using (app.can_view_employee(employee_id));
create policy inv_lines_read on public.invoice_lines for select using (exists (select 1 from public.invoices i where i.id = invoice_id and app.can_view_employee(i.employee_id)));
create policy corr_read on public.correction_requests for select using (exists (select 1 from public.shifts s where s.id = shift_id and app.can_view_employee(s.employee_id)));
create policy notif_read on public.notifications for select using (employee_id = app.my_employee_id());
create policy notif_mark_read on public.notifications for update using (employee_id = app.my_employee_id()) with check (employee_id = app.my_employee_id());
create policy audit_read on public.audit_log for select using (org_id = app.my_org() and app.is_admin());

-- Column-level: users may only flip read_at on their notifications.
revoke update on public.notifications from authenticated;
grant update (read_at) on public.notifications to authenticated;

-- Nothing for anonymous users.
revoke all on all tables in schema public from anon;
