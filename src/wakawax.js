// Wakawax daily sales: data model, validation and every calculation.
//
// A day entry:
//   { date: 'YYYY-MM-DD', ww, mf, card, cash, off, note, rates, updatedAt }
//   - ww / mf: units sold (non-negative integers)
//   - card / cash: integer cents (AUD)
//   - rates: the prices & commission rates IN FORCE WHEN THE DAY WAS LOGGED.
//     Snapshotting them means a future price change can't silently rewrite
//     past extras and commission.
//
// The date is a calendar date, not an instant, so a day can never drift into
// the neighbouring day because of time zones. The date is also the identity:
// one entry per date, so the same day can't be counted twice.
//
// Formulas (match the daily-sales and weekly-invoice skills):
//   product    = ww × priceWW + mf × priceMF
//   total      = card + cash
//   extras     = total − product            (derived, never typed in)
//   commission = ww × commWW + mf × commMF + extras
//   invoice    = Σ commission + incentive    (incentive asked fresh each week)

import { parseMoney, parseMoneyExpression } from './money.js';
import { isDateKey, addDays } from './time.js';

export const DEFAULT_RATES = Object.freeze({ priceWW: 2500, priceMF: 1500, commWW: 700, commMF: 300 });
export const DEFAULT_EXTRAS_ALERT = 10000; // $100 of extras in a day is worth a second look
const MAX_UNITS = 5000;

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** 0 = Monday … 6 = Sunday (calendar maths, no time zone involved). */
export function weekdayIndex(key) {
  const [y, m, d] = key.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}
export const weekStart = (key) => addDays(key, -weekdayIndex(key));
export const weekEnd = (key) => addDays(weekStart(key), 6);

/** "Mon 26/10" — the label format used in the Notion log. */
export function dayLabel(key) {
  const [, m, d] = key.split('-').map(Number);
  return `${WEEKDAYS[weekdayIndex(key)].slice(0, 3)} ${d}/${m}`;
}

function parseUnits(v) {
  if (v === '' || v === null || v === undefined) return 0;
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n <= MAX_UNITS ? n : null;
}

function parseCents(v, { allowExpression = false } = {}) {
  if (v === '' || v === null || v === undefined) return 0;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (allowExpression) {
    const e = parseMoneyExpression(v);
    return e ? e.total : null;
  }
  return parseMoney(v);
}

function validRates(r) {
  if (!r || typeof r !== 'object') return null;
  const out = {};
  for (const k of Object.keys(DEFAULT_RATES)) {
    if (!Number.isSafeInteger(r[k]) || r[k] < 0) return null;
    out[k] = r[k];
  }
  return out;
}

/**
 * Validate & normalise a day.
 * Numbers are cents/units already; strings are user input ("45+60.50" allowed for card).
 * @returns {{ok:true, day} | {ok:false, error}}
 */
export function normalizeDay(raw, { rates = DEFAULT_RATES, today = null, now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Not a day entry' };
  const date = String(raw.date ?? '').trim();
  if (!isDateKey(date)) return { ok: false, error: `Invalid date "${raw.date ?? ''}"` };
  if (today && date > today) return { ok: false, error: 'Date is in the future' };

  const off = raw.off === true || raw.off === 'true' || raw.off === 'yes' || raw.off === '1';
  const ww = parseUnits(raw.ww);
  const mf = parseUnits(raw.mf);
  if (ww === null) return { ok: false, error: `Wakawax must be a whole number, got "${raw.ww}"` };
  if (mf === null) return { ok: false, error: `Microfibre must be a whole number, got "${raw.mf}"` };
  const card = parseCents(raw.card, { allowExpression: true });
  const cash = parseCents(raw.cash);
  if (card === null) return { ok: false, error: `Card amount not understood: "${raw.card}"` };
  if (cash === null) return { ok: false, error: `Cash amount not understood: "${raw.cash}"` };
  if (off && (ww || mf || card || cash)) return { ok: false, error: 'A day off cannot have sales' };

  const snap = validRates(raw.rates) ?? validRates(rates) ?? { ...DEFAULT_RATES };
  return {
    ok: true,
    day: {
      date, ww, mf, card, cash, off,
      note: String(raw.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
      rates: snap,
      updatedAt: typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
        ? new Date(raw.updatedAt).toISOString() : new Date(now).toISOString(),
    },
  };
}

/** All derived numbers for one day, plus anything worth flagging. */
export function calcDay(d, { extrasAlert = DEFAULT_EXTRAS_ALERT } = {}) {
  const r = d.rates;
  const product = d.ww * r.priceWW + d.mf * r.priceMF;
  const total = d.card + d.cash;
  const extras = total - product;
  const commission = d.ww * r.commWW + d.mf * r.commMF + extras;
  const flags = [];
  if (!d.off) {
    if (extras < 0) flags.push({ level: 'bad', text: `Short by ${fmt(-extras)}: money taken is less than the units sold are worth (discount, miscount or missed payment?)` });
    else if (extras > extrasAlert) flags.push({ level: 'warn', text: `Extras of ${fmt(extras)} is unusually high: more money than the unit count explains. Check the counts.` });
    if (total > 0 && d.ww === 0 && d.mf === 0) flags.push({ level: 'warn', text: 'Money recorded but no units sold' });
    if (total === 0 && (d.ww || d.mf)) flags.push({ level: 'bad', text: 'Units sold but no money recorded' });
  }
  return { product, total, extras, commission, flags };
}
const fmt = (c) => `$${(c / 100).toFixed(2)}`;

function sameContent(a, b) {
  return a.ww === b.ww && a.mf === b.mf && a.card === b.card && a.cash === b.cash &&
    a.off === b.off && a.note === b.note && JSON.stringify(a.rates) === JSON.stringify(b.rates);
}

/**
 * Merge incoming days into existing ones, keyed by date.
 * Same date + same numbers -> duplicate (skipped). Same date + different numbers
 * -> replaced only if `replace` is true; otherwise reported as a conflict so the
 * user decides. Nothing is ever silently double-counted.
 */
export function mergeDays(existing, incoming, { replace = false, ...opts } = {}) {
  const byDate = new Map(existing.map((d) => [d.date, d]));
  const res = { added: 0, replaced: 0, duplicates: 0, conflicts: [], errors: [] };
  const seenInBatch = new Set();
  incoming.forEach((raw, i) => {
    const n = normalizeDay(raw, opts);
    if (!n.ok) { res.errors.push({ row: raw?._row ?? i + 1, error: n.error }); return; }
    const day = n.day;
    const prev = byDate.get(day.date);
    if (!prev) { byDate.set(day.date, day); res.added++; seenInBatch.add(day.date); return; }
    if (sameContent(prev, day)) { res.duplicates++; return; }
    if (seenInBatch.has(day.date)) {
      res.errors.push({ row: raw?._row ?? i + 1, error: `${day.date} appears twice with different numbers` });
      return;
    }
    if (replace) { byDate.set(day.date, day); res.replaced++; seenInBatch.add(day.date); } else res.conflicts.push({ existing: prev, incoming: day });
  });
  res.days = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  return res;
}

function emptyTotals() {
  return { ww: 0, mf: 0, card: 0, cash: 0, total: 0, product: 0, extras: 0, commission: 0, daysWorked: 0, daysOff: 0 };
}

/** Sum a list of day entries. Ratios are null when undefined (never NaN or 0%). */
export function sumDays(days, opts) {
  const t = emptyTotals();
  for (const d of days) {
    if (d.off) { t.daysOff++; continue; }
    const c = calcDay(d, opts);
    t.ww += d.ww; t.mf += d.mf; t.card += d.card; t.cash += d.cash;
    t.total += c.total; t.product += c.product; t.extras += c.extras; t.commission += c.commission;
    t.daysWorked++;
  }
  t.cardShare = t.total > 0 ? t.card / t.total : null;
  t.perWorkingDay = t.daysWorked > 0 ? Math.round(t.total / t.daysWorked) : null;
  t.extrasPerWW = t.ww > 0 ? Math.round(t.extras / t.ww) : null;
  return t;
}

/**
 * Report for the Mon–Sun week containing `anyDate`.
 * Comparison: if the week is still in progress, it's compared with the SAME
 * weekdays of last week (Mon–Wed vs Mon–Wed), never a partial week against a full one.
 */
export function weekReport(allDays, anyDate, { today, ...opts } = {}) {
  const start = weekStart(anyDate);
  const end = addDays(start, 6);
  const byDate = new Map(allDays.map((d) => [d.date, d]));
  const rows = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(start, i);
    const entry = byDate.get(date) ?? null;
    // Today without an entry is "pending" (may still be trading), not "missing".
    const status = entry ? (entry.off ? 'off' : 'logged')
      : today && date > today ? 'future' : today && date === today ? 'pending' : 'missing';
    rows.push({ date, entry, status, calc: entry ? calcDay(entry, opts) : null });
  }
  const entries = rows.filter((r) => r.entry).map((r) => r.entry);
  const totals = sumDays(entries, opts);
  // In progress until Sunday is logged (not merely until Sunday arrives).
  const inProgress = Boolean(today && today >= start && today <= end && !byDate.has(end));
  // Compare only the days that have happened AND are logged. Today counts only
  // once logged, otherwise six days this week get measured against seven last week.
  let lastIdx = 6;
  if (inProgress) lastIdx = byDate.has(today) ? weekdayIndex(today) : weekdayIndex(today) - 1;
  const prevStart = addDays(start, -7);
  const prevEntries = [];
  for (let i = 0; i <= lastIdx; i++) { const e = byDate.get(addDays(prevStart, i)); if (e) prevEntries.push(e); }
  const previous = sumDays(prevEntries, opts);
  // Same window on the current side (guards against stray future-dated entries).
  const curWindow = entries.filter((e) => weekdayIndex(e.date) <= lastIdx);

  const worked = rows.filter((r) => r.status === 'logged');
  const best = worked.length ? worked.reduce((a, b) => (b.calc.total > a.calc.total ? b : a)) : null;
  const worst = worked.length > 1 ? worked.reduce((a, b) => (b.calc.total < a.calc.total ? b : a)) : null;

  return {
    start, end, rows, totals, previous, inProgress,
    comparable: lastIdx >= 0 ? sumDays(curWindow, opts) : null,
    comparedDays: lastIdx + 1,
    previousHasData: lastIdx >= 0 && prevEntries.length > 0,
    missing: rows.filter((r) => r.status === 'missing').map((r) => r.date),
    pending: rows.filter((r) => r.status === 'pending').map((r) => r.date),
    flagged: rows.filter((r) => r.calc?.flags.length),
    best, worst: worst && worst.date !== best?.date ? worst : null,
  };
}

export function pctChange(cur, prev) {
  return prev > 0 ? (cur - prev) / prev : null;
}

/**
 * Invoice lines in the fixed order: Wakawax, Microfiber, Extras, Incentive.
 * If commission rates changed mid-week, a line per rate (one rate per line
 * keeps qty × rate = amount honest). `problems` block invoicing; `warnings` need a confirm.
 */
export function invoiceFor(report, incentive) {
  const problems = [];
  if (report.pending?.length) problems.push(`${report.pending.map(dayLabel).join(', ')} (today) isn't logged yet.`);
  if (report.missing.length) problems.push(`No entry for ${report.missing.map(dayLabel).join(', ')}. Log it or mark it as a day off.`);
  if (incentive === null || incentive === undefined || !Number.isSafeInteger(incentive) || incentive < 0) {
    problems.push("Enter this week's incentive ($0 if none). It changes weekly and is never carried over.");
  }
  const group = (field, rateKey) => {
    const m = new Map();
    for (const r of report.rows) {
      if (!r.entry || r.entry.off || !r.entry[field]) continue;
      const rate = r.entry.rates[rateKey];
      m.set(rate, (m.get(rate) || 0) + r.entry[field]);
    }
    return [...m.entries()];
  };
  // Fixed layout: all four lines always appear, in this order.
  const fallback = report.rows.find((r) => r.entry && !r.entry.off)?.entry.rates ?? DEFAULT_RATES;
  const lines = [];
  const add = (item, field, rateKey) => {
    const g = group(field, rateKey);
    if (!g.length) lines.push({ item, qty: 0, rate: fallback[rateKey], amount: 0 });
    for (const [rate, qty] of g) lines.push({ item, qty, rate, amount: qty * rate });
  };
  add('Wakawax', 'ww', 'commWW');
  add('Microfiber', 'mf', 'commMF');
  const extras = report.totals.extras;
  const warnings = [];
  if (extras < 0) warnings.push(`Extras for the week are negative (${fmt(extras)}). That puts a negative line on the invoice. Check the flagged days first.`);
  if (report.flagged.length) warnings.push(`${report.flagged.length} day(s) this week have flags. Worth a look before invoicing.`);
  lines.push({ item: 'Extras', qty: 1, rate: extras, amount: extras });
  const inc = Number.isSafeInteger(incentive) && incentive >= 0 ? incentive : 0;
  lines.push({ item: 'Incentive', qty: 1, rate: inc, amount: inc });
  const total = lines.reduce((s, l) => s + l.amount, 0);
  return { lines, total, problems, warnings, ready: problems.length === 0 };
}

/** "Nov 8, 2026" — the invoice date format. */
export function invoiceDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${d}, ${y}`;
}

/** Average total by weekday over the given days. Includes n so thin samples are visible. */
export function weekdayAverages(days, opts) {
  const acc = WEEKDAYS.map((name) => ({ name, n: 0, total: 0 }));
  for (const d of days) {
    if (d.off) continue;
    const a = acc[weekdayIndex(d.date)];
    a.n++; a.total += calcDay(d, opts).total;
  }
  return acc.map((a) => ({ ...a, avg: a.n ? Math.round(a.total / a.n) : null }));
}

/** Weekly totals for the `count` weeks ending with the week containing `lastDate`. */
export function weeklySeries(days, lastDate, count, opts) {
  const byWeek = new Map();
  for (const d of days) {
    const k = weekEnd(d.date);
    if (!byWeek.has(k)) byWeek.set(k, []);
    byWeek.get(k).push(d);
  }
  const out = [];
  let end = weekEnd(lastDate);
  for (let i = 0; i < count; i++) {
    const list = byWeek.get(end) || [];
    out.unshift({ weekEnd: end, logged: list.length, ...sumDays(list, opts) });
    end = addDays(end, -7);
  }
  return out;
}

// ---------------------------------------------------------------- text summaries

const MONTHS_IN = /(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/;
const num = (re, s) => { const m = re.exec(s); return m ? m[1].replace(/,/g, '') : null; };

/** Pick the year that puts d/m on or before today and closest to it. */
function inferYear(d, m, today) {
  const ty = Number(today.slice(0, 4));
  for (const y of [ty, ty - 1]) {
    const k = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (isDateKey(k) && k <= today) return k;
  }
  return null;
}

/**
 * Parse summaries in the format Zeeshan already sends, one day per line:
 *   Monday 26/10 / Total: 35ww/0MF / Cc: 605 / Cash: 300 / Total retail: 905 / Extra: 30
 * Every line is reconciled: Cc + Cash must equal Total retail, and
 * product value + Extra must equal Total retail. The weekday name must match the date.
 */
export function parseSummaries(text, { today, rates = DEFAULT_RATES } = {}) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach((line, i) => {
    const s = line.trim();
    if (!s) return;
    const lineNo = i + 1;
    const dm = MONTHS_IN.exec(s);
    if (!dm) { out.push({ line: lineNo, text: s, error: 'No date (d/m) found' }); return; }
    let date;
    if (dm[3]) {
      const y = dm[3].length === 2 ? `20${dm[3]}` : dm[3];
      date = `${y}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
    } else date = today ? inferYear(+dm[1], +dm[2], today) : null;
    if (!date || !isDateKey(date)) { out.push({ line: lineNo, text: s, error: `Date ${dm[0]} is not valid` }); return; }

    const issues = [];
    const wd = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*/i.exec(s);
    if (wd && WEEKDAYS[weekdayIndex(date)].slice(0, 3).toLowerCase() !== wd[1].toLowerCase()) {
      issues.push(`Says ${wd[0]} but ${dm[0]} is a ${WEEKDAYS[weekdayIndex(date)]}`);
    }
    const off = /\b(day off|off day|off)\b/i.test(s) && !/\d+\s*ww/i.test(s);
    const raw = {
      date,
      ww: num(/(\d+)\s*ww/i, s) ?? '0',
      mf: num(/(\d+)\s*mf/i, s) ?? '0',
      card: num(/\b(?:cc|card)\s*:?\s*\$?\s*([\d,]+(?:\.\d{1,2})?)/i, s) ?? '0',
      cash: num(/\bcash\s*:?\s*\$?\s*([\d,]+(?:\.\d{1,2})?)/i, s) ?? '0',
      off,
      _row: lineNo,
    };
    const n = normalizeDay(raw, { rates, today });
    if (!n.ok) { out.push({ line: lineNo, text: s, error: n.error }); return; }
    const c = calcDay(n.day);
    const statedTotal = num(/total\s*retail\s*:?\s*\$?\s*([\d,]+(?:\.\d{1,2})?)/i, s);
    const statedExtra = num(/\bextras?\s*:?\s*\$?\s*(-?[\d,]+(?:\.\d{1,2})?)/i, s);
    if (statedTotal !== null && parseMoney(statedTotal) !== c.total) {
      issues.push(`Cc + Cash = ${fmt(c.total)}, but Total retail says $${statedTotal}`);
    }
    if (statedExtra !== null) {
      const se = statedExtra.startsWith('-') ? -parseMoney(statedExtra.slice(1)) : parseMoney(statedExtra);
      if (se !== c.extras) issues.push(`Extra should be ${fmt(c.extras)} (total − units × price), but says $${statedExtra}`);
    }
    out.push({ line: lineNo, text: s, raw, day: n.day, calc: c, issues });
  });
  return out;
}
