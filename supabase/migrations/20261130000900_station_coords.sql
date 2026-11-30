-- Station coordinates, so the app can suggest the nearest station from the phone's location.
-- (Coordinates for the Pearl Energy sites are in supabase/seed_pearl_energy_stations.json.)
alter table public.stations add column if not exists lat double precision check (lat between -90 and 90);
alter table public.stations add column if not exists lng double precision check (lng between -180 and 180);
