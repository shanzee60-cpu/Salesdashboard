-- Re-adding a receipt photo that was on a deleted (cancelled) shift, or that was rejected, used to be
-- silently ignored as a duplicate. Now the photo moves to the open shift and is read again.
create or replace function public.register_receipt(p_shift uuid, p_storage_path text, p_file_sha256 text,
  p_ocr_text text default null, p_extraction jsonb default null, p_ocr_confidence numeric default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_shift public.shifts; v_existing public.receipts; v_old_status public.shift_status; v_id uuid;
begin
  v_shift := app.own_open_shift(p_shift, true);
  if p_file_sha256 !~ '^[0-9a-f]{64}$' then raise exception 'Bad file hash'; end if;
  if p_storage_path not like v_shift.org_id::text || '/' || v_shift.employee_id::text || '/%' then
    raise exception 'Receipt must be stored in your own folder';
  end if;
  select * into v_existing from public.receipts where org_id = v_shift.org_id and file_sha256 = p_file_sha256;
  if v_existing.id is not null then
    select status into v_old_status from public.shifts where id = v_existing.shift_id;
    if v_existing.employee_id = v_shift.employee_id and v_existing.shift_id <> p_shift
       and (v_old_status = 'cancelled' or v_existing.status = 'rejected') then
      update public.payments set voided_at = now() where receipt_id = v_existing.id and voided_at is null;
      update public.receipts set shift_id = p_shift, storage_path = p_storage_path, status = 'needs_review', kind = 'unknown',
        amount_cents = null, is_refund = false, provider = null, txn_ref = null, txn_at = null,
        ocr_text = left(p_ocr_text, 20000), extraction = p_extraction, ocr_confidence = p_ocr_confidence
      where id = v_existing.id;
      return jsonb_build_object('id', v_existing.id, 'duplicate', false, 'moved', true);
    end if;
    return jsonb_build_object('id', v_existing.id, 'duplicate', true, 'shift_id', v_existing.shift_id, 'status', v_existing.status);
  end if;
  insert into public.receipts (org_id, shift_id, employee_id, storage_path, file_sha256, status, ocr_text, extraction, ocr_confidence)
  values (v_shift.org_id, p_shift, v_shift.employee_id, p_storage_path, p_file_sha256, 'needs_review',
          left(p_ocr_text, 20000), p_extraction, p_ocr_confidence)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'duplicate', false);
end $$;
