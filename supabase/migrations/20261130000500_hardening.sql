-- Hardening after the Supabase security advisor review.
-- price_for / commission_for are internal lookups (they do not check the caller's
-- organisation), so they are not callable from the API; the checked functions call them.
revoke execute on function public.price_for(uuid, uuid, date) from authenticated;
revoke execute on function public.commission_for(uuid, uuid, date) from authenticated;
alter function app.is_admin() set search_path = public;
alter function app.is_manager_or_admin() set search_path = public;
-- Test helpers live in the repository (supabase/tests), not in the live database.
drop function if exists tests.ledger_suite();
drop function if exists tests.invoice_check();
drop schema if exists tests;
