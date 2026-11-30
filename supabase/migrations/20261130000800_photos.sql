-- Profile photos and invoice photos (e.g. the original photographed invoices).
alter table public.employees add column if not exists avatar_path text;
alter table public.invoices add column if not exists photo_path text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('avatars', 'avatars', false, 2097152, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;
update storage.buckets set allowed_mime_types = array['application/pdf', 'image/jpeg', 'image/png', 'image/webp'], file_size_limit = 8388608
  where id = 'invoices';

-- Same rule as receipts/invoices: <org_id>/<employee_id>/..., write own folder, read people you can see.
drop policy if exists wakawax_files_insert on storage.objects;
drop policy if exists wakawax_files_select on storage.objects;
create policy wakawax_files_insert on storage.objects for insert to authenticated with check (
  bucket_id in ('receipts', 'invoices', 'avatars')
  and (storage.foldername(name))[1] = app.my_org()::text
  and (storage.foldername(name))[2] = app.my_employee_id()::text);
create policy wakawax_files_select on storage.objects for select to authenticated using (
  bucket_id in ('receipts', 'invoices', 'avatars')
  and (storage.foldername(name))[1] = app.my_org()::text
  and app.can_view_employee(((storage.foldername(name))[2])::uuid));

create or replace function public.set_my_avatar(p_path text) returns void
language plpgsql security definer set search_path = public as $$
declare v_me public.employees;
begin
  select * into v_me from public.employees where id = app.my_employee_id();
  if v_me.id is null then raise exception 'Not signed in'; end if;
  if p_path is not null and p_path not like v_me.org_id::text || '/' || v_me.id::text || '/%' then raise exception 'Bad path'; end if;
  update public.employees set avatar_path = p_path where id = v_me.id;
end $$;

create or replace function public.set_invoice_photo(p_invoice uuid, p_path text) returns void
language plpgsql security definer set search_path = public as $$
declare v public.invoices;
begin
  select * into v from public.invoices where id = p_invoice;
  if v.id is null then raise exception 'Invoice not found'; end if;
  perform app.assert_can_invoice(v.employee_id);
  if p_path not like v.org_id::text || '/' || v.employee_id::text || '/%' then raise exception 'Bad path'; end if;
  update public.invoices set photo_path = p_path where id = p_invoice;
end $$;

revoke execute on function public.set_my_avatar(text), public.set_invoice_photo(uuid, text) from anon, public;
grant execute on function public.set_my_avatar(text), public.set_invoice_photo(uuid, text) to authenticated, service_role;
