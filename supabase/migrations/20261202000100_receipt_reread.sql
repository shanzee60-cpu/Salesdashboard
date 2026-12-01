-- "Read again": replace what the phone read from a receipt photo that is still waiting for a check.
create or replace function public.update_receipt_reading(p_receipt uuid, p_ocr_text text default null, p_extraction jsonb default null)
returns void language plpgsql security definer set search_path = public as $$
declare v public.receipts;
begin
  select * into v from public.receipts where id = p_receipt;
  if v.id is null then raise exception 'Receipt not found'; end if;
  perform app.own_open_shift(v.shift_id, true);
  if v.status not in ('uploaded', 'needs_review') then raise exception 'This receipt was already checked. Remove its payment first to read it again.'; end if;
  if p_extraction is not null and jsonb_typeof(p_extraction) <> 'object' then raise exception 'Bad reading'; end if;
  update public.receipts set ocr_text = left(p_ocr_text, 20000), extraction = p_extraction, status = 'needs_review' where id = v.id;
end $$;
revoke all on function public.update_receipt_reading(uuid, text, jsonb) from public, anon;
grant execute on function public.update_receipt_reading(uuid, text, jsonb) to authenticated;
