-- Explicit table privileges. Row-level security then decides which ROWS each user sees.
-- Signed-in users can read (filtered by RLS); they cannot insert/update/delete ledger
-- tables directly; every write goes through the security-definer functions.
grant usage on schema public to authenticated, service_role;
grant select on all tables in schema public to authenticated;
grant update (read_at) on public.notifications to authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
alter default privileges in schema public grant select on tables to authenticated;
alter default privileges in schema public grant all on tables to service_role;
