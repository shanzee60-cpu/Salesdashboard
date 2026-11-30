-- Database test suite for the ledger, reconciliation and permissions.
-- Runs entirely inside a sub-transaction that is always rolled back: no data is left behind.
-- Usage: run this file, then `select tests.ledger_suite();` → jsonb {passed, failed, results[]}.
create schema if not exists tests;
revoke all on schema tests from public, anon, authenticated;

create or replace function tests.ledger_suite() returns jsonb language plpgsql as $$
declare
  r jsonb := '[]'::jsonb; v_out jsonb;
  org uuid := gen_random_uuid(); st uuid := gen_random_uuid(); st2 uuid := gen_random_uuid();
  ww uuid := gen_random_uuid(); mf uuid := gen_random_uuid();
  u_rep uuid := gen_random_uuid(); u_rep2 uuid := gen_random_uuid(); u_mgr uuid := gen_random_uuid(); u_admin uuid := gen_random_uuid();
  e_rep uuid; e_rep2 uuid; e_mgr uuid;
  sid uuid; sid2 uuid; s_a uuid; s_b uuid; s_b2 uuid; rec jsonb; n int; ok boolean; msg text; d date;
  c1 uuid := gen_random_uuid();
begin
  begin
    -- ---------- fixtures (as table owner)
    d := (now() at time zone 'Australia/Sydney')::date;
    insert into public.organizations (id, name) values (org, 'Test Org');
    insert into public.stations (id, org_id, name) values (st, org, 'Test Station A'), (st2, org, 'Test Station B');
    insert into public.products (id, org_id, code, name, sort_order) values (ww, org, 'WW', 'WakaWax', 1), (mf, org, 'MF', 'Microfibre', 2);
    insert into public.product_prices (product_id, price_cents, effective_from) values (ww, 2500, d - 30), (mf, 1000, d - 30);
    insert into public.commission_rules (product_id, rate_cents, effective_from) values (ww, 800, d - 30), (mf, 200, d - 30);
    insert into public.employees (org_id, invite_email, full_name, role) values (org, 'mgr@test.invalid', 'Manager', 'manager') returning id into e_mgr;
    insert into public.employees (org_id, invite_email, full_name, role, manager_id) values (org, 'rep@test.invalid', 'Rep One', 'rep', e_mgr) returning id into e_rep;
    insert into public.employees (org_id, invite_email, full_name, role) values (org, 'rep2@test.invalid', 'Rep Two', 'rep') returning id into e_rep2;
    insert into public.employee_stations values (e_rep, st), (e_rep, st2);
    insert into auth.users (id, email, aud, role) values
      (u_rep, 'rep@test.invalid', 'authenticated', 'authenticated'),
      (u_rep2, 'rep2@test.invalid', 'authenticated', 'authenticated'),
      (u_mgr, 'mgr@test.invalid', 'authenticated', 'authenticated'),
      (u_admin, 'stranger@test.invalid', 'authenticated', 'authenticated');
    select count(*) into n from public.employees where org_id = org and user_id is not null;
    r := r || jsonb_build_object('name', 'invited sign-ups link to employees; uninvited do not', 'pass', n = 3, 'detail', n);

    -- ---------- shift & the reference example
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_rep,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_rep::text, true);
    sid := public.start_shift(st, null, 0);
    r := r || jsonb_build_object('name', 'start_shift twice returns the same shift', 'pass', public.start_shift(st, null, 0) = sid);
    s_a := public.record_sale(sid, c1, '[{"code":"WW","qty":20}]', 50000, 0);
    s_b := public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":8},{"code":"MF","qty":3}]', 18000, 5000);
    r := r || jsonb_build_object('name', 'replaying a sale (same client id) is a no-op', 'pass',
      public.record_sale(sid, c1, '[{"code":"WW","qty":20}]', 50000, 0) = s_a);
    perform public.add_payment(sid, gen_random_uuid(), 'card', 68000, 'Card settlement total, receipt photo to follow');
    perform public.set_cash_count(sid, 5000, 0);
    rec := public.compute_reconciliation(sid);
    r := r || jsonb_build_object('name', '28 WW @ $25 + 3 MF @ $10 = $730 expected', 'pass', (rec->>'expected_cents')::int = 73000, 'detail', rec->'expected_cents');
    r := r || jsonb_build_object('name', '$680 card + $50 cash balances to zero', 'pass', (rec->>'variance_cents')::int = 0, 'detail', rec->'variance_cents');
    r := r || jsonb_build_object('name', 'commission at $8 / $2 = $230', 'pass', (rec->>'commission_cents')::int = 23000, 'detail', rec->'commission_cents');
    r := r || jsonb_build_object('name', 'units by product', 'pass', rec->'units' = '{"WW":28,"MF":3}'::jsonb, 'detail', rec->'units');

    -- cash handover changes where cash is, not revenue
    perform public.add_cash_movement(sid, gen_random_uuid(), 'handover', 3000, 'Handed to manager');
    perform public.set_cash_count(sid, 2000, 0);
    rec := public.compute_reconciliation(sid);
    r := r || jsonb_build_object('name', 'handing over $30 of the $50 keeps revenue and variance', 'pass',
      (rec->>'expected_cents')::int = 73000 and (rec->>'actual_cents')::int = 73000 and (rec->>'variance_cents')::int = 0, 'detail', rec->'cash');

    -- shortage and overs
    perform public.set_cash_count(sid, 1000, 0);
    rec := public.compute_reconciliation(sid);
    r := r || jsonb_build_object('name', '$10 missing cash shows as -$10 shortage', 'pass', (rec->>'variance_cents')::int = -1000, 'detail', rec->'variance_cents');
    perform public.set_cash_count(sid, 2500, 0);
    rec := public.compute_reconciliation(sid);
    r := r || jsonb_build_object('name', '$5 extra cash shows as +$5 overs', 'pass', (rec->>'variance_cents')::int = 500, 'detail', rec->'variance_cents');
    perform public.set_cash_count(sid, 2000, 0);

    -- void and replace
    perform public.void_sale(s_b, 'Wrong quantity');
    rec := public.compute_reconciliation(sid);
    r := r || jsonb_build_object('name', 'voiding a sale removes it from expected revenue', 'pass', (rec->>'expected_cents')::int = 50000, 'detail', rec->'expected_cents');
    s_b2 := public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":8},{"code":"MF","qty":3}]', 18000, 5000);

    -- refund
    perform public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":1}]', 0, 0, 'refund');
    rec := public.compute_reconciliation(sid);
    r := r || jsonb_build_object('name', 'a refund of 1 WW reduces expected by $25 and commission by $8', 'pass',
      (rec->>'expected_cents')::int = 70500 and (rec->>'commission_cents')::int = 22200, 'detail', jsonb_build_object('exp', rec->'expected_cents', 'comm', rec->'commission_cents'));

    -- mixing a day total with individual sales is refused
    begin
      perform public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":5}]', 0, 0, 'aggregate');
      ok := false;
    exception when others then ok := sqlerrm like '%individual sales%'; end;
    r := r || jsonb_build_object('name', 'day total cannot be added on top of individual sales (no double count)', 'pass', ok);

    -- discounts need a reason; card+cash must match total
    begin perform public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":2,"discount_cents":500}]'); ok := false;
    exception when others then ok := sqlerrm like '%reason%'; end;
    r := r || jsonb_build_object('name', 'discount without a reason is refused', 'pass', ok);
    begin perform public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":2}]', 1000, 1000); ok := false;
    exception when others then ok := sqlerrm like '%must equal%'; end;
    r := r || jsonb_build_object('name', 'split payment must add up to the sale total', 'pass', ok);
    begin perform public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":-2}]'); ok := false;
    exception when others then ok := true; end;
    r := r || jsonb_build_object('name', 'negative quantity is refused', 'pass', ok);
    begin perform public.add_payment(sid, gen_random_uuid(), 'card', 1000, ''); ok := false;
    exception when others then ok := sqlerrm like '%note%'; end;
    r := r || jsonb_build_object('name', 'manual card payment without a note is refused', 'pass', ok);

    -- historical prices stay put
    perform set_config('role','none',true); perform set_config('request.jwt.claims','',true); perform set_config('request.jwt.claim.sub','',true);
    insert into public.product_prices (product_id, price_cents, effective_from) values (ww, 3000, d + 1);
    insert into public.commission_rules (product_id, rate_cents, effective_from) values (ww, 900, d + 1);
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_rep,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_rep::text, true);
    rec := public.compute_reconciliation(sid);
    r := r || jsonb_build_object('name', 'future price/commission change does not alter recorded sales', 'pass', (rec->>'expected_cents')::int = 70500);

    -- ---------- permissions
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_rep2,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_rep2::text, true);
    select count(*) into n from public.shifts where id = sid;
    r := r || jsonb_build_object('name', 'another rep cannot see my shift', 'pass', n = 0);
    select count(*) into n from public.sales where shift_id = sid;
    r := r || jsonb_build_object('name', 'another rep cannot see my sales', 'pass', n = 0);
    begin perform public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":1}]'); ok := false;
    exception when others then ok := true; end;
    r := r || jsonb_build_object('name', 'another rep cannot add sales to my shift', 'pass', ok);
    begin perform public.compute_reconciliation(sid); ok := false;
    exception when others then ok := true; end;
    r := r || jsonb_build_object('name', 'another rep cannot read my reconciliation', 'pass', ok);
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_admin,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_admin::text, true);
    begin perform public.start_shift(null); ok := false;
    exception when others then ok := sqlerrm like '%not been set up%'; end;
    r := r || jsonb_build_object('name', 'an uninvited account can do nothing', 'pass', ok);
    select count(*) into n from public.employees;
    r := r || jsonb_build_object('name', 'an uninvited account sees no employees', 'pass', n = 0);
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_mgr,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_mgr::text, true);
    select count(*) into n from public.shifts where id = sid;
    r := r || jsonb_build_object('name', 'my manager can see my shift', 'pass', n = 1);

    -- direct table writes are blocked (must use the functions)
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_rep,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_rep::text, true);
    begin
      insert into public.sales (shift_id, client_id, kind) values (sid, gen_random_uuid(), 'sale'); ok := false;
    exception when others then ok := true; end;
    r := r || jsonb_build_object('name', 'direct insert into sales is blocked', 'pass', ok);
    begin
      update public.shifts set closing_cash_count_cents = 999999 where id = sid;
      get diagnostics n = row_count; ok := n = 0;
    exception when others then ok := true; end;
    r := r || jsonb_build_object('name', 'direct update of a shift is blocked', 'pass', ok);

    -- ---------- close, then locked
    rec := public.close_shift(sid, null);
    select count(*) into n from public.reconciliation_snapshots where shift_id = sid;
    r := r || jsonb_build_object('name', 'closing a shift saves a reconciliation snapshot', 'pass', n = 1);
    select count(*) into n from public.submission_jobs where shift_id = sid and status = 'draft';
    r := r || jsonb_build_object('name', 'closing creates a paperwork job (draft until a verified form is set up)', 'pass', n = 1);
    begin perform public.record_sale(sid, gen_random_uuid(), '[{"code":"WW","qty":1}]'); ok := false;
    exception when others then ok := sqlerrm like '%closed%'; end;
    r := r || jsonb_build_object('name', 'a closed shift cannot be changed', 'pass', ok);
    begin perform public.start_shift(st); ok := false;
    exception when others then ok := true; end;
    r := r || jsonb_build_object('name', 'no second shift on the same day', 'pass', ok);
    begin perform public.reopen_shift(sid, 'mistake'); ok := false;
    exception when others then ok := sqlerrm like '%manager%'; end;
    r := r || jsonb_build_object('name', 'a rep cannot reopen a closed shift', 'pass', ok);
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_mgr,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_mgr::text, true);
    perform public.reopen_shift(sid, 'Rep miscounted cash');
    select count(*) into n from public.shifts where id = sid and status = 'open';
    r := r || jsonb_build_object('name', 'a manager can reopen it', 'pass', n = 1);

    -- empty shift cannot be closed; day off works
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_rep2,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_rep2::text, true);
    sid2 := public.start_shift(null);
    perform public.set_cash_count(sid2, 0);
    begin perform public.close_shift(sid2); ok := false;
    exception when others then ok := sqlerrm like '%No sales%'; end;
    r := r || jsonb_build_object('name', 'a shift with no sales cannot be closed', 'pass', ok);
    perform public.mark_day_off(d);
    select count(*) into n from public.shifts where id = sid2 and status = 'day_off';
    r := r || jsonb_build_object('name', 'an empty open shift can become a day off', 'pass', n = 1);

    -- receipts: same photo twice is a duplicate; after the shift is deleted, re-adding it moves it to the new shift
    perform set_config('role','authenticated',true); perform set_config('request.jwt.claims', json_build_object('sub',u_rep,'role','authenticated')::text, true); perform set_config('request.jwt.claim.sub', u_rep::text, true);
    rec := public.register_receipt(sid, org || '/' || e_rep || '/' || sid || '/' || repeat('a', 64) || '.jpg', repeat('a', 64));
    r := r || jsonb_build_object('name', 'the same receipt photo twice is a duplicate', 'pass',
      (public.register_receipt(sid, org || '/' || e_rep || '/' || sid || '/' || repeat('a', 64) || '.jpg', repeat('a', 64))->>'duplicate')::boolean);
    perform public.confirm_receipt((rec->>'id')::uuid, 'transaction', 23000, false, 'Smartpay');
    perform public.cancel_shift(sid, 'started by mistake');
    sid2 := public.start_shift(st);
    rec := public.register_receipt(sid2, org || '/' || e_rep || '/' || sid2 || '/' || repeat('a', 64) || '.jpg', repeat('a', 64));
    select count(*) into n from public.receipts where id = (rec->>'id')::uuid and shift_id = sid2 and status = 'needs_review';
    r := r || jsonb_build_object('name', 'a receipt from a deleted shift moves to the new shift when added again', 'pass',
      not (rec->>'duplicate')::boolean and n = 1, 'detail', rec);
    perform public.confirm_receipt((rec->>'id')::uuid, 'transaction', 23000, false, 'Smartpay');
    -- day totals: 20 WW, $230 card (from the receipt) + $300 cash = $530 taken vs $500 expected
    rec := public.end_of_day(sid2, null, '{"WW":20}', 23000, 30000, null, false);
    r := r || jsonb_build_object('name', 'end of day: 20 WW, $230 card + $300 cash = +$30 extras, $160 commission', 'pass',
      (rec->>'expected_cents')::int = 50000 and (rec->>'card_cents')::int = 23000 and (rec->>'variance_cents')::int = 3000
      and (rec->>'commission_cents')::int = 16000, 'detail', rec);
    r := r || jsonb_build_object('name', 'extras are explained as earnings, not an error', 'pass',
      rec->'flags' @> '[{"code":"large_variance","level":"info"}]' and (rec->'flags')::text like '%towards your earnings%', 'detail', rec->'flags');

    perform set_config('role','none',true); perform set_config('request.jwt.claims','',true); perform set_config('request.jwt.claim.sub','',true);
    select count(*) into n from public.audit_log where org_id = org;
    r := r || jsonb_build_object('name', 'changes are written to the audit log', 'pass', n > 10, 'detail', n);

    raise exception 'tests_rollback';
  exception when others then
    perform set_config('role','none',true); perform set_config('request.jwt.claims','',true); perform set_config('request.jwt.claim.sub','',true);
    if sqlerrm <> 'tests_rollback' then
      r := r || jsonb_build_object('name', 'suite crashed', 'pass', false, 'detail', sqlerrm);
    end if;
  end;
  select jsonb_build_object(
    'passed', count(*) filter (where (x->>'pass')::boolean),
    'failed', count(*) filter (where not (x->>'pass')::boolean),
    'failures', coalesce(jsonb_agg(x) filter (where not (x->>'pass')::boolean), '[]'::jsonb),
    'results', jsonb_agg(x->>'name' || ': ' || case when (x->>'pass')::boolean then 'PASS' else 'FAIL' end))
  into v_out from jsonb_array_elements(r) x;
  return v_out;
end $$;
