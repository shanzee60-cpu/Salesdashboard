-- Historical invoices issued before the app existed.
-- Their printed numbers were not unique (e.g. #1 was used four times), so they are kept
-- verbatim in printed_number and do not take part in the app's own unique numbering.
alter table public.invoices add column printed_number text;
alter table public.invoices add column imported boolean not null default false;
alter table public.invoices add column source_ref text;
comment on column public.invoices.printed_number is 'Number exactly as printed on an imported invoice (may repeat, may be blank, may read "PO 2").';
alter table public.invoices add constraint imported_has_no_app_number check (not imported or number is null);
