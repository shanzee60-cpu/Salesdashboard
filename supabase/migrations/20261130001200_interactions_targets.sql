-- Customer interactions (approach / demo) for the sales funnel, and personal targets.

create table if not exists public.interactions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id),
  employee_id uuid not null references public.employees(id),
  shift_id uuid not null references public.shifts(id) on delete cascade,
  kind text not null check (kind in ('approach', 'demo')),
  client_id uuid not null unique,               -- idempotency key from the device (offline-safe)
  created_at timestamptz not null default now(),
  voided_at timestamptz
);
create index if not exists interactions_shift on public.interactions (shift_id) where voided_at is null;
create index if not exists interactions_emp_time on public.interactions (employee_id, created_at);
alter table public.interactions enable row level security;
alter table public.interactions force row level security;
drop policy if exists interactions_read on public.interactions;
create policy interactions_read on public.interactions for select using (app.can_view_employee(employee_id));
grant select on public.interactions to authenticated;

-- Targets in bottles (all products together). null = not set.
alter table public.employees add column if not exists target_day int check (target_day between 1 and 1000);
alter table public.employees add column if not exists target_week int check (target_week between 1 and 7000);
alter table public.employees add column if not exists target_month int check (target_month between 1 and 30000);

create or replace function public.log_interaction(p_shift uuid, p_client_id uuid, p_kind text) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_shift public.shifts; v_id uuid;
begin
  select id into v_id from public.interactions where client_id = p_client_id;
  if v_id is not null then return v_id; end if;   -- replay
  v_shift := app.own_open_shift(p_shift, true);
  if p_kind not in ('approach', 'demo') then raise exception 'Unknown interaction'; end if;
  insert into public.interactions (org_id, employee_id, shift_id, kind, client_id)
  values (v_shift.org_id, v_shift.employee_id, p_shift, p_kind, p_client_id) returning id into v_id;
  return v_id;
end $$;

create or replace function public.undo_interaction(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v public.interactions;
begin
  select * into v from public.interactions where id = p_id;
  if v.id is null then raise exception 'Not found'; end if;
  perform app.own_open_shift(v.shift_id, true);
  update public.interactions set voided_at = now() where id = p_id and voided_at is null;
end $$;

create or replace function public.set_my_targets(p_day int, p_week int, p_month int) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees;
begin
  v_me := app.require_me();
  update public.employees set target_day = p_day, target_week = p_week, target_month = p_month where id = v_me.id;
end $$;

-- Deleting a shift also removes its interactions from the funnel.
create or replace function app.void_interactions_on_cancel() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'cancelled' and old.status <> 'cancelled' then
    update public.interactions set voided_at = now() where shift_id = new.id and voided_at is null;
  end if;
  return new;
end $$;
drop trigger if exists shifts_cancel_interactions on public.shifts;
create trigger shifts_cancel_interactions after update of status on public.shifts
  for each row execute function app.void_interactions_on_cancel();

revoke execute on function public.log_interaction(uuid, uuid, text), public.undo_interaction(uuid), public.set_my_targets(int, int, int) from anon, public;
grant execute on function public.log_interaction(uuid, uuid, text), public.undo_interaction(uuid), public.set_my_targets(int, int, int) to authenticated, service_role;
