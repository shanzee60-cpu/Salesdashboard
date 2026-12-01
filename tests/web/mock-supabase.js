// In-memory stand-in for @supabase/supabase-js used by the browser tests.
// It records every RPC the app makes and returns realistic shapes, so the tests
// check the app's wiring and screens. The real business rules are tested in the
// database suite (supabase/tests).
const T = (window.__mock = window.__mock || {});
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
T.calls = T.calls || [];
T.offline = false;
const ORG = 'org-1', ME = 'emp-1', WW = 'p-ww', MF = 'p-mf', ST = 'st-1';
T.db = T.db || {
  employees: [{ id: ME, org_id: ORG, user_id: 'user-1', invite_email: 'rep@test.invalid', full_name: 'Test Rep', role: 'admin', active: true }],
  organizations: [{ id: ORG, name: 'Test', week_start_dow: 1, week_length_days: 7, variance_to_commission: 'all', variance_alert_cents: 2000, inventory_enabled: false, leaderboard_enabled: false }],
  products: [{ id: WW, org_id: ORG, code: 'WW', name: 'WakaWax', sort_order: 1, active: true }, { id: MF, org_id: ORG, code: 'MF', name: 'Microfibre', sort_order: 2, active: true }],
  product_prices: [{ product_id: WW, station_id: null, price_cents: 2500, effective_from: '2026-01-01', created_at: '2026-01-01' }, { product_id: MF, station_id: null, price_cents: 1000, effective_from: '2026-01-01', created_at: '2026-01-01' }],
  commission_rules: [], stations: [{ id: ST, org_id: ORG, name: 'Shell Schofields', region: 'NSW', lat: -33.6965, lng: 150.8708, active: true }, { id: 'st-far', org_id: ORG, name: 'Pearl Energy Mackay', region: 'QLD', lat: -21.1478, lng: 149.1897, active: true }], employee_stations: [],
  shifts: [], sales: [], sale_lines: [], notifications: [], receipts: [], payments: [], cash_movements: [], submission_jobs: [],
  reconciliation_snapshots: [], interactions: [], invoices: [], invoice_lines: [], invoice_profiles: [], weekly_adjustments: [], correction_requests: [], form_configs: [], audit_log: [],
};
const db = T.db;
const id = () => crypto.randomUUID();

function recon(shiftId) {
  const shift = db.shifts.find((s) => s.id === shiftId);
  const sales = db.sales.filter((s) => s.shift_id === shiftId && !s.voided_at);
  let expected = 0; let commission = 0; const units = {};
  for (const s of sales) for (const l of db.sale_lines.filter((x) => x.sale_id === s.id)) {
    const sign = s.kind === 'refund' ? -1 : 1;
    expected += sign * (l.qty * l.unit_price_cents - l.discount_cents);
    commission += sign * l.qty * (l.product_id === WW ? 800 : 200);
    const code = l.product_id === WW ? 'WW' : 'MF'; units[code] = (units[code] || 0) + sign * l.qty;
  }
  const card = db.payments.filter((p) => p.shift_id === shiftId && !p.voided_at).reduce((t, p) => t + p.amount_cents, 0);
  const cash = shift.closing_cash_count_cents === null ? null : shift.closing_cash_count_cents - shift.opening_float_cents;
  const actual = cash === null ? null : card + cash;
  return { shift_id: shiftId, expected_cents: expected, card_cents: card, other_cents: 0, cash_sales_cents: cash, actual_cents: actual,
    variance_cents: actual === null ? null : actual - expected, commission_cents: commission, units,
    lines: Object.entries(units).map(([code, n]) => ({ code, units: n, rate_cents: code === 'WW' ? 800 : 200 })),
    flags: cash === null ? [{ level: 'block', message: 'Enter your closing cash count (0 if none).' }] : [] };
}

const RPC = {
  register_receipt: (a) => { const e = db.receipts.find((x) => x.file_sha256 === a.p_file_sha256); if (e) return { id: e.id, duplicate: true };
    const r = { id: id(), shift_id: a.p_shift, storage_path: a.p_storage_path, file_sha256: a.p_file_sha256, status: 'needs_review', extraction: a.p_extraction, created_at: new Date().toISOString() }; db.receipts.push(r); return { id: r.id, duplicate: false }; },
  confirm_receipt: (a) => { const r = db.receipts.find((x) => x.id === a.p_receipt); Object.assign(r, { status: 'confirmed', kind: a.p_kind, amount_cents: a.p_amount_cents });
    if (a.p_kind === 'transaction') db.payments.push({ id: id(), shift_id: r.shift_id, receipt_id: r.id, method: 'card', amount_cents: a.p_is_refund ? -a.p_amount_cents : a.p_amount_cents, source: 'receipt', note: null, voided_at: null }); return {}; },
  void_payment: (a) => { db.payments.find((x) => x.id === a.p_payment).voided_at = new Date().toISOString(); },
  log_interaction: (a) => { const e = db.interactions.find((x) => x.client_id === a.p_client_id); if (e) return e.id;
    const it = { id: id(), shift_id: a.p_shift, employee_id: ME, kind: a.p_kind, client_id: a.p_client_id, created_at: new Date().toISOString(), voided_at: null }; db.interactions.push(it); return it.id; },
  undo_interaction: (a) => { db.interactions.find((x) => x.id === a.p_id).voided_at = new Date().toISOString(); },
  set_my_targets: (a) => { Object.assign(db.employees[0], { target_day: a.p_day, target_week: a.p_week, target_month: a.p_month }); },
  add_station: (a) => { const s = { id: id(), org_id: ORG, name: a.p_name, region: a.p_region, address: a.p_address, lat: a.p_lat, lng: a.p_lng, active: true }; db.stations.push(s); return s.id; },
  start_shift: (a) => { const s = { id: id(), org_id: ORG, employee_id: ME, station_id: a.p_station, business_date: a.p_business_date || today, status: 'open', entry_mode: null,
    opened_at: new Date().toISOString(), closed_at: null, opening_float_cents: a.p_opening_float_cents || 0, closing_cash_count_cents: null, notes: null }; db.shifts.push(s); return s.id; },
  record_sale: (a) => {
    const existing = db.sales.find((s) => s.client_id === a.p_client_id); if (existing) return existing.id;
    const s = { id: id(), shift_id: a.p_shift, client_id: a.p_client_id, kind: a.p_kind, claimed_card_cents: a.p_card_cents, claimed_cash_cents: a.p_cash_cents, created_at: new Date().toISOString(), voided_at: null };
    db.sales.push(s);
    for (const l of a.p_lines) db.sale_lines.push({ id: id(), sale_id: s.id, product_id: l.product_id, qty: l.qty, unit_price_cents: l.product_id === WW ? 2500 : 1000, discount_cents: l.discount_cents || 0 });
    return s.id;
  },
  void_sale: (a) => { const s = db.sales.find((x) => x.id === a.p_sale); s.voided_at = new Date().toISOString(); s.void_reason = a.p_reason; },
  compute_reconciliation: (a) => recon(a.p_shift),
  set_cash_count: (a) => { const s = db.shifts.find((x) => x.id === a.p_shift); s.closing_cash_count_cents = a.p_closing_cash_cents; s.opening_float_cents = a.p_opening_float_cents ?? s.opening_float_cents; },
  add_payment: (a) => { db.payments.push({ id: id(), shift_id: a.p_shift, client_id: a.p_client_id, method: a.p_method, amount_cents: a.p_amount_cents, source: 'manual', note: a.p_note, voided_at: null }); },
  add_cash_movement: (a) => { db.cash_movements.push({ id: id(), shift_id: a.p_shift, kind: a.p_kind, amount_cents: a.p_amount_cents, note: a.p_note, voided_at: null, created_at: new Date().toISOString() }); },
  close_shift: (a) => { const r = recon(a.p_shift); if (r.flags.length) throw { message: r.flags[0].message }; const s = db.shifts.find((x) => x.id === a.p_shift);
    s.status = 'closed'; s.closed_at = new Date().toISOString(); db.submission_jobs.push({ id: id(), shift_id: s.id, status: 'draft', last_error: 'No verified Google Form mapping is set up yet.', prefill_url: null }); return r; },
  prepare_submission: () => ({ status: 'draft', message: 'The Google Form has not been set up yet.' }),
  dashboard_summary: () => ({ totals: { expected_cents: 0, commission_cents: 0, card_cents: 0, cash_cents: 0, variance_cents: 0, hours: 0, shifts: 0 }, units: {}, by_day: [], by_employee: [], by_station: [], paperwork: {}, pending_invoices: 0 }),
  generate_invoice: (a) => { const inv = { id: id(), employee_id: ME, period_start: a.p_period_end, period_end: a.p_period_end, status: 'draft', total_cents: 0, gst_cents: 0, flags: [{ level: 'block', message: 'Enter this week\'s incentive ($0 if none).' }] };
    db.invoices.push(inv); return inv.id; },
  end_of_day: (a) => {
    const sh = db.shifts.find((x) => x.id === a.p_shift); if (sh.status !== 'open') throw { message: 'This shift is closed' };
    if (a.p_station) sh.station_id = a.p_station;
    if (a.p_units) {
      db.sales.filter((x) => x.shift_id === sh.id && x.kind === 'aggregate' && !x.voided_at).forEach((x) => { x.voided_at = new Date().toISOString(); });
      const lines = Object.entries(a.p_units).filter(([, n]) => n > 0).map(([code, qty]) => ({ product_id: code === 'WW' ? WW : MF, qty }));
      RPC.record_sale({ p_shift: sh.id, p_client_id: id(), p_lines: lines, p_card_cents: a.p_card_cents, p_cash_cents: a.p_cash_cents, p_kind: 'aggregate' });
    }
    db.payments.filter((x) => x.shift_id === sh.id && x.note === 'End-of-day card total').forEach((x) => { x.voided_at = new Date().toISOString(); });
    const other = db.payments.filter((x) => x.shift_id === sh.id && !x.voided_at).reduce((t, x) => t + x.amount_cents, 0);
    if (a.p_card_cents > other) db.payments.push({ id: id(), shift_id: sh.id, method: 'card', amount_cents: a.p_card_cents - other, source: 'manual', note: 'End-of-day card total', voided_at: null });
    sh.closing_cash_count_cents = a.p_cash_cents + sh.opening_float_cents;
    return a.p_close ? RPC.close_shift({ p_shift: sh.id }) : recon(sh.id);
  },
  cancel_shift: (a) => { const sh = db.shifts.find((x) => x.id === a.p_shift); sh.status = 'cancelled'; db.sales.filter((x) => x.shift_id === sh.id).forEach((x) => { x.voided_at = new Date().toISOString(); }); },
  mark_day_off: (a) => { db.shifts.push({ id: id(), employee_id: ME, business_date: a.p_business_date, status: 'day_off' }); },
};

class Query {
  constructor(table) { this.table = table; this.filters = []; this.limitN = null; this.orderBy = null; }
  select() { return this; }
  eq(c, v) { this.filters.push((r) => r[c] === v); return this; }
  neq(c, v) { this.filters.push((r) => r[c] !== v); return this; }
  is(c, v) { this.filters.push((r) => (r[c] ?? null) === v); return this; }
  in(c, vs) { this.filters.push((r) => vs.includes(r[c])); return this; }
  gte(c, v) { this.filters.push((r) => r[c] >= v); return this; }
  lte(c, v) { this.filters.push((r) => r[c] <= v); return this; }
  order(c, o = {}) { this.orderBy = [c, o.ascending !== false]; return this; }
  limit(n) { this.limitN = n; return this; }
  update(vals) { this.updateVals = vals; return this; }
  then(res, rej) {
    if (T.offline) return Promise.reject(new TypeError('Failed to fetch')).then(res, rej);
    let rows = (db[this.table] || []).filter((r) => this.filters.every((f) => f(r)));
    if (this.updateVals) rows.forEach((r) => Object.assign(r, this.updateVals));
    if (this.orderBy) { const [c, asc] = this.orderBy; rows = [...rows].sort((a, b) => (a[c] > b[c] ? 1 : -1) * (asc ? 1 : -1)); }
    if (this.limitN) rows = rows.slice(0, this.limitN);
    return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(res, rej);
  }
}

export function createClient() {
  const listeners = [];
  const session = { user: { id: 'user-1', email: 'rep@test.invalid' } };
  setTimeout(() => listeners.forEach((fn) => fn('INITIAL_SESSION', session)), 0);
  return {
    auth: { onAuthStateChange: (fn) => { listeners.push(fn); return { data: { subscription: { unsubscribe() {} } } }; },
      signOut: async () => listeners.forEach((fn) => fn('SIGNED_OUT', null)) },
    from: (t) => new Query(t),
    rpc: async (fn, args) => {
      if (T.offline) throw new TypeError('Failed to fetch');
      T.calls.push({ fn, args });
      try { return { data: RPC[fn] ? RPC[fn](args) : null, error: null }; } catch (e) { return { data: null, error: { message: e.message } }; }
    },
    functions: { invoke: async (name, { body }) => { T.calls.push({ fn: `fn:${name}`, args: body }); return T.serverReader ? { data: { extraction: T.serverReader(body) }, error: null } : { data: null, error: { message: 'not_configured' } }; } },
    storage: { from: () => ({ upload: async () => ({ error: null }), createSignedUrl: async () => ({ data: { signedUrl: 'about:blank' } }) }) },
  };
}
