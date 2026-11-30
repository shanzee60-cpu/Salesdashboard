// Performance data built only from what the app actually recorded:
// closed shifts -> their reconciliation snapshot; today's open shift -> live sales + reconciliation;
// hourly detail -> sales recorded one by one and logged approaches/demos. Nothing is estimated or invented.
import { select } from './api.js';
import { addDays, isoDow, TZ } from './util.js';

const hourFmt = new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' });
const hourOf = (iso) => Number(hourFmt.format(new Date(iso)));

async function inChunks(table, col, ids, build = (q) => q) {
  const out = [];
  for (let i = 0; i < ids.length; i += 80) out.push(...await select(table, (q) => build(q.in(col, ids.slice(i, i + 80)))));
  return out;
}

/**
 * Days between from..to (inclusive) for one employee.
 * @returns {Promise<Map<string, Day>>} keyed by YYYY-MM-DD, only days that have a shift or day off.
 */
export async function loadDays({ employeeId, from, to, products, live = null }) {
  const shifts = await select('shifts', (q) => q.eq('employee_id', employeeId).gte('business_date', from).lte('business_date', to).neq('status', 'cancelled').order('business_date'));
  const ids = shifts.map((s) => s.id);
  const [snaps, sales, inter] = ids.length ? await Promise.all([
    inChunks('reconciliation_snapshots', 'shift_id', ids, (q) => q.order('created_at', { ascending: false })),
    inChunks('sales', 'shift_id', ids, (q) => q.is('voided_at', null)),
    inChunks('interactions', 'shift_id', ids, (q) => q.is('voided_at', null)).catch(() => []),
  ]) : [[], [], []];
  const lines = sales.length ? await inChunks('sale_lines', 'sale_id', sales.map((s) => s.id)) : [];
  const codeOf = Object.fromEntries(products.map((p) => [p.id, p.code]));
  const days = new Map();
  for (const sh of shifts) {
    const d = { date: sh.business_date, shift: sh, status: sh.status, station_id: sh.station_id, legacy: sh.legacy,
      units: {}, bottles: 0, value: 0, taken: null, commission: 0, extras: null, hours: null,
      sales: null, approaches: 0, demos: 0, hourly: Array.from({ length: 24 }, () => ({ bottles: 0, approaches: 0, sales: 0 })), timed: false };
    const mySales = sales.filter((s) => s.shift_id === sh.id);
    const ledger = mySales.filter((s) => s.kind !== 'aggregate');
    for (const s of mySales) for (const l of lines.filter((x) => x.sale_id === s.id)) {
      const sign = s.kind === 'refund' ? -1 : 1; const code = codeOf[l.product_id] || '?';
      d.units[code] = (d.units[code] || 0) + sign * l.qty;
      d.value += sign * (l.qty * l.unit_price_cents - l.discount_cents);
      if (s.kind !== 'aggregate') { d.hourly[hourOf(s.created_at)].bottles += sign * l.qty; d.timed = true; }
    }
    for (const s of ledger) if (s.kind === 'sale') d.hourly[hourOf(s.created_at)].sales += 1;
    d.sales = ledger.length ? ledger.filter((s) => s.kind === 'sale').length : null;
    for (const it of inter.filter((x) => x.shift_id === sh.id)) {
      if (it.kind === 'approach') { d.approaches += 1; d.hourly[hourOf(it.created_at)].approaches += 1; d.timed = true; } else d.demos += 1;
    }
    const snap = snaps.find((x) => x.shift_id === sh.id);
    if (sh.status === 'closed' && snap) {
      d.units = { ...snap.units }; d.value = snap.expected_cents; d.commission = snap.commission_cents;
      d.taken = snap.actual_cents ?? (snap.card_cents + (snap.cash_sales_cents ?? 0)); d.extras = snap.variance_cents;
    } else if (live && live.shift_id === sh.id) {
      d.units = { ...(live.units || {}) }; d.value = live.expected_cents; d.commission = live.commission_cents;
      d.taken = live.actual_cents; d.extras = live.variance_cents;
    }
    d.bottles = Object.values(d.units).reduce((t, n) => t + (n || 0), 0);
    if (!sh.legacy && sh.status !== 'day_off') {
      const end = sh.closed_at ? new Date(sh.closed_at) : sh.status === 'open' ? new Date() : null;
      if (end) { const h = (end - new Date(sh.opened_at)) / 3.6e6; if (h > 0.05 && h < 16) d.hours = h; }
    }
    days.set(d.date, d);
  }
  return days;
}

export const worked = (d) => d && d.status !== 'day_off' && (d.bottles > 0 || d.status === 'open');

/** Sum a list of days into one summary. */
export function summarise(list) {
  const s = { days: 0, bottles: 0, units: {}, value: 0, taken: 0, takenDays: 0, commission: 0, extras: 0, hours: 0, timedBottles: 0,
    sales: 0, salesDays: 0, approaches: 0, demos: 0, best: null };
  for (const d of list) {
    if (!worked(d)) continue;
    s.days += 1; s.bottles += d.bottles; s.value += d.value; s.commission += d.commission;
    for (const [k, v] of Object.entries(d.units)) s.units[k] = (s.units[k] || 0) + v;
    if (d.taken !== null) { s.taken += d.taken; s.takenDays += 1; }
    if (d.extras !== null) s.extras += d.extras;
    if (d.hours) { s.hours += d.hours; s.timedBottles += d.bottles; }
    if (d.sales !== null) { s.sales += d.sales; s.salesDays += 1; }
    s.approaches += d.approaches; s.demos += d.demos;
    if (!s.best || d.bottles > s.best.bottles) s.best = d;
  }
  s.perDay = s.days ? s.bottles / s.days : 0;
  s.perHour = s.hours ? s.timedBottles / s.hours : null;
  s.conversion = s.approaches ? s.sales / s.approaches : null;
  return s;
}

/** Days worked in a row ending at `key` (days off don't break it, missing days do). */
export function streak(days, key) {
  let n = 0; let k = key;
  if (!days.get(k) || days.get(k).status === 'open') k = addDays(k, -1);
  for (let i = 0; i < 400; i++, k = addDays(k, -1)) {
    const d = days.get(k);
    if (!d) break;
    if (d.status === 'day_off') continue;
    if (worked(d)) n += 1; else break;
  }
  return n;
}

const pct = (x) => `${Math.round(x * 100)}%`;
const DAYN = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hourLabel = (h) => `${((h + 11) % 12) + 1} ${h < 12 ? 'AM' : 'PM'}`;

/**
 * Plain-language observations, each backed by numbers the app holds. Returns most important first.
 * Each: { tone: 'up'|'down'|'flat', kicker, title, body }
 */
export function insights({ days, today, targets, stationName }) {
  const out = [];
  const list = [...days.values()].filter(worked);
  const d0 = days.get(today);
  const last30 = list.filter((d) => d.date >= addDays(today, -30) && d.date < today);
  const avg30 = summarise(last30);
  // 1. target pace today
  if (d0 && worked(d0) && targets.day) {
    const left = targets.day - d0.bottles;
    out.push(left > 0
      ? { tone: 'flat', kicker: 'Today', title: `${left} more bottle${left === 1 ? '' : 's'} to reach today's target`, body: `${d0.bottles} of ${targets.day} sold so far.` }
      : { tone: 'up', kicker: 'Today', title: `Target reached: ${d0.bottles} bottles`, body: `${d0.bottles - targets.day} over your daily target of ${targets.day}.` });
  }
  // 2. today vs 30-day average
  if (d0 && d0.status === 'closed' && avg30.days >= 5) {
    const diff = d0.bottles - avg30.perDay;
    if (Math.abs(diff) >= 1) out.push({ tone: diff > 0 ? 'up' : 'down', kicker: 'Today vs usual',
      title: `${Math.round(Math.abs(diff))} bottles ${diff > 0 ? 'above' : 'below'} your 30-day average`, body: `Average is ${avg30.perDay.toFixed(1)} a day over ${avg30.days} working days.` });
  }
  // 3. this week vs last week (same number of days so far)
  const dow = isoDow(today); const wkStart = addDays(today, -(dow - 1));
  const thisWeek = summarise(list.filter((d) => d.date >= wkStart && d.date <= today));
  const lastWeek = summarise(list.filter((d) => d.date >= addDays(wkStart, -7) && d.date <= addDays(today, -7)));
  if (thisWeek.days && lastWeek.days) {
    const diff = thisWeek.bottles - lastWeek.bottles;
    out.push({ tone: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat', kicker: 'This week',
      title: diff === 0 ? 'Level with last week so far' : `${Math.abs(diff)} bottles ${diff > 0 ? 'ahead of' : 'behind'} last week`,
      body: `${thisWeek.bottles} so far vs ${lastWeek.bottles} by the same day last week.` });
  }
  // 4. conversion vs average (needs logged approaches)
  const conv7 = summarise(list.filter((d) => d.date >= addDays(today, -7) && d.date < today));
  if (d0 && d0.approaches >= 5 && d0.sales !== null && conv7.conversion !== null) {
    const c = d0.sales / d0.approaches;
    out.push({ tone: c >= conv7.conversion ? 'up' : 'down', kicker: 'Conversion',
      title: `Conversion ${pct(c)} today, ${c >= conv7.conversion ? 'above' : 'below'} your weekly ${pct(conv7.conversion)}`,
      body: `${d0.sales} sales from ${d0.approaches} approaches.` });
  }
  // 5. best hours (needs timed sales)
  const hours = Array.from({ length: 24 }, () => 0);
  for (const d of list) if (d.timed) d.hourly.forEach((h, i) => { hours[i] += h.bottles; });
  const total = hours.reduce((a, b) => a + b, 0);
  if (total >= 10) {
    let best = 0; let at = 0;
    for (let i = 0; i < 23; i++) { const w = hours[i] + hours[i + 1]; if (w > best) { best = w; at = i; } }
    out.push({ tone: 'flat', kicker: 'Timing', title: `Your strongest window is ${hourLabel(at)}–${hourLabel(at + 2)}`, body: `${pct(best / total)} of bottles logged during the day sell then.` });
  }
  // 6. best weekday (needs 4+ weeks)
  const byDow = Array.from({ length: 7 }, () => ({ b: 0, n: 0 }));
  for (const d of list.filter((x) => x.status === 'closed')) { const w = byDow[isoDow(d.date) - 1]; w.b += d.bottles; w.n += 1; }
  const ranked = byDow.map((w, i) => ({ i, avg: w.n >= 3 ? w.b / w.n : null, n: w.n })).filter((w) => w.avg !== null).sort((a, b) => b.avg - a.avg);
  if (ranked.length >= 3) {
    const top = ranked[0]; const low = ranked.at(-1);
    out.push({ tone: 'flat', kicker: 'Pattern', title: `${DAYN[top.i]}s are your strongest day`, body: `${top.avg.toFixed(1)} bottles on average (${top.n} days) vs ${low.avg.toFixed(1)} on ${DAYN[low.i]}s.` });
  }
  // 7. best servo by bottles per day (needs 2+ servos with 2+ days)
  const bySt = new Map();
  for (const d of list.filter((x) => x.station_id && x.status === 'closed')) { const s = bySt.get(d.station_id) || { b: 0, n: 0 }; s.b += d.bottles; s.n += 1; bySt.set(d.station_id, s); }
  const st = [...bySt].filter(([, s]) => s.n >= 2).map(([id, s]) => ({ id, avg: s.b / s.n, n: s.n })).sort((a, b) => b.avg - a.avg);
  if (st.length >= 2) out.push({ tone: 'up', kicker: 'Locations', title: `${stationName(st[0].id)} is your best servo`, body: `${st[0].avg.toFixed(1)} bottles a day over ${st[0].n} days, vs ${st.at(-1).avg.toFixed(1)} at ${stationName(st.at(-1).id)}.` });
  // 8. extras share (taken above product value)
  const s30 = summarise(list.filter((d) => d.date >= addDays(today, -30)));
  if (s30.takenDays >= 5 && s30.value > 0) {
    out.push({ tone: s30.extras >= 0 ? 'up' : 'down', kicker: 'Extras', title: `${s30.extras >= 0 ? '+' : '−'}$${Math.abs(Math.round(s30.extras / 100)).toLocaleString('en-AU')} in extras over 30 days`,
      body: `That's ${pct(Math.abs(s30.extras) / s30.value)} on top of product value across ${s30.takenDays} days.` });
  }
  // 9. streak
  const str = streak(days, today);
  if (str >= 3) out.push({ tone: 'up', kicker: 'Consistency', title: `${str} working days in a row`, body: 'Days off don\'t break the streak; a day with no record does.' });
  return out;
}
