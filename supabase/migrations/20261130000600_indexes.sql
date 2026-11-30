-- Indexes for the app's frequent lookups (per shift, per invoice, per employee/week).
create index if not exists receipts_shift_idx on public.receipts (shift_id);
create index if not exists receipts_employee_idx on public.receipts (employee_id);
create index if not exists invoice_lines_invoice_idx on public.invoice_lines (invoice_id, position);
create index if not exists submission_attempts_job_idx on public.submission_attempts (job_id);
create index if not exists correction_requests_shift_idx on public.correction_requests (shift_id);
create index if not exists correction_requests_open_idx on public.correction_requests (org_id) where status = 'open';
create index if not exists weekly_adjustments_emp_period_idx on public.weekly_adjustments (employee_id, period_end);
create index if not exists shifts_station_idx on public.shifts (station_id);
create index if not exists sale_lines_product_idx on public.sale_lines (product_id);
create index if not exists inventory_movements_shift_idx on public.inventory_movements (shift_id);
create index if not exists employees_manager_idx on public.employees (manager_id);
create index if not exists notifications_unread_idx on public.notifications (employee_id) where read_at is null;
