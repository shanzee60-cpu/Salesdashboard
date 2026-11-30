-- Any active employee can add a servo they're working at (any brand), with its location,
-- so it is picked automatically next time. Existing names are reused, never duplicated.
create or replace function public.add_station(p_name text, p_region text default null, p_address text default null,
  p_lat double precision default null, p_lng double precision default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_me public.employees; v_id uuid; v_name text := regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g');
begin
  v_me := app.require_me();
  if length(v_name) < 3 or length(v_name) > 80 then raise exception 'Give the servo a name (3 to 80 characters)'; end if;
  if (p_lat is null) <> (p_lng is null) then raise exception 'Location is incomplete'; end if;
  if p_lat is not null and not (p_lat between -44 and -9 and p_lng between 112 and 154) then raise exception 'That location is outside Australia'; end if;
  select id into v_id from public.stations where org_id = v_me.org_id and lower(name) = lower(v_name);
  if v_id is null then
    insert into public.stations (org_id, name, region, address, lat, lng, active)
    values (v_me.org_id, v_name, nullif(trim(p_region), ''), nullif(trim(p_address), ''), p_lat, p_lng, true) returning id into v_id;
  else
    -- Fill in what was missing; never overwrite an existing location or reactivate silently-retired details.
    update public.stations set lat = coalesce(lat, p_lat), lng = coalesce(lng, p_lng),
      region = coalesce(region, nullif(trim(p_region), '')), address = coalesce(address, nullif(trim(p_address), '')), active = true
    where id = v_id;
  end if;
  -- People limited to assigned stations get the one they just added.
  if exists (select 1 from public.employee_stations where employee_id = v_me.id) then
    insert into public.employee_stations values (v_me.id, v_id) on conflict do nothing;
  end if;
  return v_id;
end $$;
revoke execute on function public.add_station(text, text, text, double precision, double precision) from anon, public;
grant execute on function public.add_station(text, text, text, double precision, double precision) to authenticated, service_role;
