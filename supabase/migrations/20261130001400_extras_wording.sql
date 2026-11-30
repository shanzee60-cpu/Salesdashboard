-- Overs and unders are the rep's own extras (sold above price / discounts) and count towards earnings,
-- so the reconciliation flag explains that instead of reading like an error.
do $mig$
declare v_def text;
begin
  select pg_get_functiondef('public.compute_reconciliation(uuid)'::regprocedure) into v_def;
  v_def := replace(v_def,
    $o$jsonb_build_object('level', 'warn', 'code', 'large_variance',
      'message', format('%s of $%s. Check counts and receipts.', case when v_variance > 0 then 'Over' else 'Short' end, to_char(abs(v_variance) / 100.0, 'FM999990.00')));$o$,
    $n$jsonb_build_object('level', 'info', 'code', 'large_variance',
      'message', case when v_variance > 0
        then format('Extras +$%s: counts towards your earnings.', to_char(v_variance / 100.0, 'FM999990.00'))
        else format('Under by $%s: comes off your earnings. If you gave no discount, check counts and receipts.', to_char(-v_variance / 100.0, 'FM999990.00')) end);$n$);
  if v_def not like '%counts towards your earnings%' then raise exception 'compute_reconciliation did not match; not changed'; end if;
  execute v_def;
end $mig$;
