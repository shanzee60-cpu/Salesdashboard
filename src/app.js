import {
  DEFAULT_RATES, DEFAULT_EXTRAS_ALERT, normalizeDay, calcDay, mergeDays, weekReport, invoiceFor,
  invoiceDate, weekdayAverages, weeklySeries, parseSummaries, dayLabel, weekEnd, weekStart, pctChange, WEEKDAYS,
} from './wakawax.js';
import { parseCSV, rowsToObjects, toCSV } from './csv.js';
import { formatMoney, minorToDecimalString, parseMoney, parseMoneyExpression } from './money.js';
import { COMMON_ZONES, addDays, browserTimeZone, dateKeyInZone, isValidTimeZone } from './time.js';
import { loadData, saveData, loadSettings, saveSettings, cleanWeeks, DATA_KEY } from './storage.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (c, compact) => formatMoney(c, 'AUD', { compact });
/** "$420" for whole dollars, "$420.50" otherwise: saves width in tight rows on a phone. */
const moneyShort = (c) => (c % 100 === 0 ? `$${intFmt.format(c / 100)}` : money(c));
const intFmt = new Intl.NumberFormat('en-AU');
const pctFmt = new Intl.NumberFormat('en-AU', { style: 'percent', maximumFractionDigits: 0 });

// ---------------------------------------------------------------- state

function readSettings(s = loadSettings()) {
  s = s && typeof s === 'object' ? s : {};
  const rates = {};
  for (const k of Object.keys(DEFAULT_RATES)) rates[k] = Number.isSafeInteger(s.rates?.[k]) && s.rates[k] >= 0 ? s.rates[k] : DEFAULT_RATES[k];
  return {
    tz: isValidTimeZone(s.tz) ? s.tz : 'Australia/Sydney',
    rates,
    extrasAlert: Number.isSafeInteger(s.extrasAlert) && s.extrasAlert > 0 ? s.extrasAlert : DEFAULT_EXTRAS_ALERT,
    lastInvoice: Number.isSafeInteger(s.lastInvoice) && s.lastInvoice > 0 ? s.lastInvoice : null,
    measure: ['commission', 'total', 'ww'].includes(s.measure) ? s.measure : 'commission',
    fromName: s.fromName || '', fromAbn: s.fromAbn || '',
    billName: s.billName || '', billAbn: s.billAbn || '', billAddress: s.billAddress || '',
  };
}

const state = {
  days: [],
  weeks: {},
  settings: readSettings(),
  week: null, // Sunday that ends the selected week
  selectedBar: null,
};
const today = () => dateKeyInZone(Date.now(), state.settings.tz);
const calcOpts = () => ({ extrasAlert: state.settings.extrasAlert });
state.week = weekEnd(today());
let weekChosen = false; // true once the person picks a week or logs a day

/**
 * Open on this week, unless nothing is logged in it yet (e.g. first thing on a
 * Monday): then open on the latest week that has data, so the app never looks
 * empty when it isn't. "Back to this week" is one tap away.
 */
function pickStartWeek() {
  if (weekChosen) return;
  const current = weekEnd(today());
  const latest = state.days.reduce((m, d) => (d.date > m ? d.date : m), '');
  const hasCurrent = state.days.some((d) => weekEnd(d.date) === current);
  state.week = !hasCurrent && latest && weekEnd(latest) < current ? weekEnd(latest) : current;
}

// ---------------------------------------------------------------- persistence

function commit(message) {
  if (cloud) syncCloud();
  else {
    const res = saveData(state);
    if (!res.ok) showBanner(res.error);
  }
  if (message) toast(message);
  render(); // synchronous: a confirmation must never sit beside stale numbers
}

function initData() {
  const { days, weeks, dropped, error } = loadData();
  state.days = days;
  state.weeks = weeks;
  if (error) showBanner(error);
  else if (dropped) showBanner(`${dropped} saved day(s) were invalid or duplicated and were ignored.`);
}

window.addEventListener('storage', (e) => {
  if (cloud || e.key !== DATA_KEY) return;
  const { days, weeks } = loadData();
  state.days = days; state.weeks = weeks;
  toast('Updated from another tab');
  render();
});

const weekMeta = (we) => state.weeks[we] || { incentive: null, invoiceNumber: null, invoicedAt: null };
function setWeekMeta(we, patch) {
  state.weeks = { ...state.weeks, [we]: { ...weekMeta(we), ...patch } };
}

// ---------------------------------------------------------------- render

let raf = 0;
function scheduleRender() {
  if (raf) return;
  raf = requestAnimationFrame(() => { raf = 0; render(); });
}

function render() {
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  const t = today();
  const report = weekReport(state.days, state.week, { today: t, ...calcOpts() });
  renderWeekNav(report, t);
  renderKpis(report);
  renderAlerts(report);
  renderDays(report);
  renderInvoice(report);
  renderChart(t);
  renderInsights(t);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtRange(start, end) {
  const f = (k, withYear) => {
    const [y, m, d] = k.split('-').map(Number);
    return `${d} ${MONTHS[m - 1]}${withYear ? ` ${y}` : ''}`;
  };
  return `Mon ${f(start)} – Sun ${f(end, true)}`;
}

function renderWeekNav(report, t) {
  $('#weekLabel').textContent = fmtRange(report.start, report.end);
  const meta = weekMeta(report.end);
  const chip = $('#weekStatus');
  if (meta.invoicedAt) { chip.textContent = `Invoiced #${meta.invoiceNumber}`; chip.className = 'chip good'; }
  else if (report.inProgress) {
    chip.textContent = report.missing.length ? `In progress · ${report.missing.length} day(s) not logged` : 'This week · in progress';
    chip.className = report.missing.length ? 'chip warn' : 'chip';
  }
  else if (report.missing.length) { chip.textContent = `${report.missing.length} day(s) not logged`; chip.className = 'chip warn'; }
  else { chip.textContent = 'Ready to invoice'; chip.className = 'chip warn'; }
  $('#nextWeek').disabled = report.end >= weekEnd(t);
  $('#thisWeekBtn').hidden = state.week === weekEnd(t);
}

function deltaHtml(cur, prev, hasPrev) {
  const v = hasPrev ? pctChange(cur, prev) : null;
  if (v === null) return '<span class="delta">no comparison</span>';
  if (Math.abs(v) < 0.0005) return '<span class="delta">no change</span>';
  return `<span class="delta ${v > 0 ? 'up' : 'down'}">${v > 0 ? '+' : '−'}${pctFmt.format(Math.abs(v))}</span>`;
}

/** Unit counts change by absolute amounts: "+2", not "+200%" from 1 to 3. */
function unitDeltaHtml(cur, prev, hasPrev) {
  if (!hasPrev) return '<span class="delta">no comparison</span>';
  const d = cur - prev;
  if (d === 0) return '<span class="delta">no change</span>';
  return `<span class="delta ${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${intFmt.format(Math.abs(d))}</span>`;
}

function renderKpis(r) {
  const t = r.totals, p = r.previous, has = r.previousHasData;
  const c = r.comparable ?? t; // like-for-like window for % changes
  const meta = weekMeta(r.end);
  const inc = Number.isSafeInteger(meta.incentive) ? meta.incentive : null;
  const tiles = [
    { label: 'Commission', value: money(t.commission + (inc ?? 0)),
      // Delta is on commission excl. incentive both sides, so the incentive can't fake a trend.
      meta: `${deltaHtml(c.commission, p.commission, has)}<span>${inc === null ? 'excl. incentive' : `incl. ${money(inc)} incentive`}</span>` },
    { label: 'Total retail', value: money(t.total), meta: `${deltaHtml(c.total, p.total, has)}<span>card + cash</span>` },
    { label: 'Wakawax', value: intFmt.format(t.ww), meta: `${unitDeltaHtml(c.ww, p.ww, has)}<span>units vs ${intFmt.format(p.ww)}</span>` },
    { label: 'Microfibre', value: intFmt.format(t.mf), meta: `${unitDeltaHtml(c.mf, p.mf, has)}<span>units vs ${intFmt.format(p.mf)}</span>` },
    { label: 'Extras', value: money(t.extras), meta: `<span class="${t.extras < 0 ? 'delta down' : ''}">${t.extras < 0 ? 'short overall' : 'total − units × price'}</span>` },
    { label: 'Card / cash', value: t.cardShare === null ? '—' : `${pctFmt.format(t.cardShare)} / ${pctFmt.format(1 - t.cardShare)}`,
      meta: `<span>${money(t.card, true)} card · ${money(t.cash, true)} cash</span>` },
  ];
  $('#kpis').innerHTML = tiles.map((x) => `
    <article class="kpi">
      <div class="kpi-label">${x.label}</div>
      <div class="kpi-value">${x.value}</div>
      <div class="kpi-meta">${x.meta}</div>
    </article>`).join('');
  const span = r.comparedDays === 1 ? 'Monday' : `Mon–${WEEKDAYS[r.comparedDays - 1]?.slice(0, 3)}`;
  $('#compareCaption').textContent = r.comparedDays === 0 ? 'Changes appear once the first day of the week is logged.'
    : !has ? 'Nothing logged in the matching days of last week, so there is no comparison.'
      : r.inProgress
        ? `Changes compare ${span} with ${span} last week (logged days only), not a part week against a full one.`
        : 'Changes compare with the previous full week.';
}

function renderAlerts(r) {
  const out = [];
  if (r.missing.length) out.push(`<div class="alert">Not logged: ${r.missing.map(dayLabel).join(', ')}. Day off, or not entered yet?</div>`);
  for (const row of r.flagged) {
    for (const f of row.calc.flags) out.push(`<div class="alert ${f.level === 'bad' ? 'bad' : ''}"><strong>${esc(dayLabel(row.date))}:</strong> ${esc(f.text)}</div>`);
  }
  $('#weekAlerts').innerHTML = out.join('');
}

function renderDays(r) {
  $('#days').innerHTML = r.rows.map((row) => {
    const [dn, dd] = dayLabel(row.date).split(' ');
    const name = `<span class="day-name">${dn}<span class="day-date">${dd}</span></span>`;
    if (row.status === 'future') {
      return `<li><button type="button" class="day" disabled>${name}<span class="day-units muted">—</span></button></li>`;
    }
    if (row.status === 'pending') {
      return `<li><button type="button" class="day pending" data-date="${row.date}">${name}<span class="day-units">Today · tap to log</span></button></li>`;
    }
    if (row.status === 'missing') {
      return `<li><button type="button" class="day missing" data-date="${row.date}">${name}<span class="day-units">Not logged · tap to add</span></button></li>`;
    }
    const e = row.entry, c = row.calc;
    if (e.off) {
      return `<li><button type="button" class="day" data-date="${row.date}">${name}<span class="day-units muted">Day off</span><span class="day-total muted">—</span><span class="day-sub">${esc(e.note)}</span></button></li>`;
    }
    const level = c.flags.find((f) => f.level === 'bad') ? 'bad' : c.flags.length ? 'warn' : '';
    return `<li><button type="button" class="day" data-date="${row.date}">
      ${name}
      <span class="day-units">${e.ww} WW · ${e.mf} MF</span>
      <span class="day-total">${money(c.total)}</span>
      <span class="day-sub">Card ${moneyShort(e.card)} · Cash ${moneyShort(e.cash)}${e.note ? ` · ${esc(e.note)}` : ''}</span>
      <span class="day-extras ${level}">extras ${money(c.extras)}</span>
    </button></li>`;
  }).join('');
}

function suggestedInvoiceNumber(we) {
  const used = Object.entries(state.weeks).filter(([k, w]) => k !== we && w.invoicedAt && w.invoiceNumber).map(([, w]) => w.invoiceNumber);
  const last = Math.max(state.settings.lastInvoice ?? 0, ...used, 0);
  return last > 0 ? last + 1 : null;
}

let currentInvoice = null;
function renderInvoice(r) {
  const meta = weekMeta(r.end);
  const inv = invoiceFor(r, meta.incentive);
  currentInvoice = { report: r, inv, meta };
  const number = meta.invoiceNumber ?? suggestedInvoiceNumber(r.end);
  const numEl = $('#invNumber'), incEl = $('#incentive');
  if (document.activeElement !== numEl) numEl.value = number ?? '';
  if (document.activeElement !== incEl) incEl.value = meta.incentive === null ? '' : minorToDecimalString(meta.incentive);
  const locked = Boolean(meta.invoicedAt);
  numEl.disabled = incEl.disabled = locked;
  $('#invDate').textContent = `Dated ${invoiceDate(r.end)} (the Sunday ending the week).`;
  $('#invStatus').textContent = locked ? `Invoiced ${new Date(meta.invoicedAt).toLocaleDateString('en-AU')}` : '';
  $('#invStatus').className = locked ? 'chip good' : 'chip';

  $('#invLines').innerHTML = `<table>
    <thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Rate</th><th scope="col">Amount</th></tr></thead>
    <tbody>${inv.lines.map((l) => `<tr><th scope="row">${l.item}</th><td>${l.qty}</td><td>${money(l.rate)}</td><td class="${l.amount < 0 ? 'neg' : ''}">${money(l.amount)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><th scope="row">Balance due</th><td></td><td></td><td>${money(inv.total)}</td></tr></tfoot></table>`;

  const msgs = [];
  if (!locked) {
    if (r.inProgress) msgs.push('<div class="alert">Week still in progress. You can invoice once Sunday is logged.</div>');
    if (number === null) msgs.push('<div class="alert">Enter the invoice number. Set "Last invoice #" in Settings and it fills in automatically each week.</div>');
    for (const p of inv.problems) msgs.push(`<div class="alert">${esc(p)}</div>`);
    for (const w of inv.warnings) msgs.push(`<div class="alert bad">${esc(w)}</div>`);
    if (!state.settings.fromName || !state.settings.billName) msgs.push('<div class="alert">Add your invoice details in Settings to print.</div>');
  }
  $('#invProblems').innerHTML = msgs.join('');
  $('#markInvoicedBtn').textContent = locked ? 'Undo invoiced' : 'Mark invoiced';
  $('#markInvoicedBtn').disabled = !locked && (!inv.ready || r.inProgress || number === null);
  $('#printBtn').disabled = !inv.ready || number === null || !state.settings.fromName || !state.settings.billName;
}

const MEASURES = {
  commission: { label: 'Commission (excl. incentive)', fmt: (v) => money(v), compact: (v) => money(v, true) },
  total: { label: 'Total retail', fmt: (v) => money(v), compact: (v) => money(v, true) },
  ww: { label: 'Wakawax units', fmt: (v) => `${intFmt.format(v)} WW`, compact: (v) => intFmt.format(v) },
};

let chartSeries = [];
function renderChart(t) {
  const m = state.settings.measure;
  document.querySelectorAll('[data-measure]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.measure === m)));
  const series = weeklySeries(state.days, state.week, 12, calcOpts());
  chartSeries = series;
  const el = $('#chart'), readout = $('#chartReadout');
  if (!series.some((w) => w.logged)) { el.innerHTML = '<div class="empty">Nothing logged in these 12 weeks yet.</div>'; readout.textContent = ''; return; }
  const vals = series.map((w) => w[m]);
  const max = Math.max(0, ...vals);
  const min = Math.min(0, ...vals);
  const W = 1000, H = 200, span = (max - min) || 1, zeroY = H * (max / span);
  const slot = W / series.length, gap = slot * 0.25;
  const currentWe = weekEnd(t);
  el.innerHTML = `<span class="chart-ymax">${MEASURES[m].compact(max)}</span>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${MEASURES[m].label} by week">
      <line class="grid" x1="0" x2="${W}" y1="${zeroY}" y2="${zeroY}"/>
      ${series.map((w, i) => {
        const v = w[m], h = Math.max(Math.abs(v) / span * H, v === 0 ? 2 : 3);
        const y = v >= 0 ? zeroY - h : zeroY;
        const cls = ['bar', v === 0 ? 'zero' : '', w.weekEnd === currentWe ? 'partial' : '', w.weekEnd === state.week ? 'current' : ''].filter(Boolean).join(' ');
        return `<rect class="${cls}" x="${i * slot + gap / 2}" y="${y}" width="${slot - gap}" height="${h}" aria-pressed="${state.selectedBar === i}"/>`;
      }).join('')}
    </svg>
    <div class="chart-axis"><span>w/e ${dayLabel(series[0].weekEnd).slice(4)}</span><span>w/e ${dayLabel(series.at(-1).weekEnd).slice(4)}</span></div>`;
  const sel = series[state.selectedBar];
  readout.textContent = sel
    ? `Week ending ${dayLabel(sel.weekEnd)}: ${MEASURES[m].fmt(sel[m])} · ${sel.daysWorked} day(s) worked${sel.weekEnd === currentWe ? ' · week in progress' : ''}`
    : `${MEASURES[m].label}. Tap or drag across the bars. A faded bar is the week in progress.`;
}

function renderInsights(t) {
  // Complete weeks only, so a part week can't drag the averages down.
  const curStart = weekStart(t);
  const from = addDays(curStart, -56);
  const days = state.days.filter((d) => d.date >= from && d.date < curStart);
  $('#insRange').textContent = 'last 8 full weeks';
  if (!days.some((d) => !d.off)) { $('#insights').innerHTML = '<div class="empty">Patterns appear once full weeks are logged.</div>'; return; }
  const avgs = weekdayAverages(days, calcOpts());
  const reliable = avgs.filter((a) => a.n >= 3);
  const best = reliable.length > 1 ? reliable.reduce((a, b) => (b.avg > a.avg ? b : a)) : null;
  const worst = reliable.length > 1 ? reliable.reduce((a, b) => (b.avg < a.avg ? b : a)) : null;
  const tot = { total: 0, ww: 0, extras: 0, card: 0, n: 0 };
  for (const d of days) {
    if (d.off) continue;
    const c = calcDay(d, calcOpts());
    tot.total += c.total; tot.ww += d.ww; tot.extras += c.extras; tot.card += d.card; tot.n++;
  }
  const lines = [
    `<li>Average working day: <strong>${money(Math.round(tot.total / tot.n))}</strong> retail (${tot.n} days).</li>`,
    tot.ww ? `<li>Extras average <strong>${money(Math.round(tot.extras / tot.ww))}</strong> per Wakawax sold.</li>` : '',
    tot.total ? `<li>Card is <strong>${pctFmt.format(tot.card / tot.total)}</strong> of takings.</li>` : '',
    best && worst && best.name !== worst.name ? `<li>Strongest day: <strong>${best.name}</strong> (avg ${money(best.avg)}, ${best.n} days). Weakest: <strong>${worst.name}</strong> (avg ${money(worst.avg)}, ${worst.n} days).</li>` : '',
  ].join('');
  $('#insights').innerHTML = `<ul class="insights">${lines}</ul>
    <div class="table-wrap"><table>
      <thead><tr><th scope="col">Day</th><th scope="col">Avg retail</th><th scope="col">Days</th></tr></thead>
      <tbody>${avgs.map((a) => `<tr><th scope="row">${a.name}</th><td>${a.avg === null ? '—' : money(a.avg)}${a.n && a.n < 3 ? '*' : ''}</td><td>${a.n}</td></tr>`).join('')}</tbody>
    </table></div>
    ${avgs.some((a) => a.n && a.n < 3) ? '<p class="small muted">* fewer than 3 days: too few to compare.</p>' : ''}`;
}

// ---------------------------------------------------------------- day form

const dialog = $('#dialog');
const form = $('#form');
const fe = form.elements; // never form.<name>: form.id etc. are the element's own properties
let editingDate = null;

function openDialog(d) { if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', ''); }
function closeDialog(d) { if (typeof d.close === 'function') d.close(); else d.removeAttribute('open'); }
document.querySelectorAll('dialog').forEach((d) => {
  d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) closeDialog(d); });
});

function openDayForm(date) {
  const existing = date ? state.days.find((d) => d.date === date) : null;
  editingDate = existing ? existing.date : null;
  form.reset();
  $('#formError').hidden = true;
  fe.date.value = date || today();
  fe.date.max = today();
  if (existing) {
    fe.off.checked = existing.off;
    fe.ww.value = existing.ww;
    fe.mf.value = existing.mf;
    fe.card.value = existing.card ? minorToDecimalString(existing.card) : '';
    fe.cash.value = existing.cash ? minorToDecimalString(existing.cash) : '';
    fe.note.value = existing.note;
  }
  $('#dialogTitle').textContent = existing ? `Edit ${dayLabel(existing.date)}` : 'Log day';
  $('#deleteBtn').hidden = !existing;
  syncOff();
  openDialog(dialog);
  if (!existing) fe.ww.select();
}

function formRaw() {
  const existing = editingDate ? state.days.find((d) => d.date === editingDate) : null;
  return {
    date: fe.date.value, off: fe.off.checked,
    ww: fe.ww.value, mf: fe.mf.value, card: fe.card.value, cash: fe.cash.value, note: fe.note.value,
    // An edit keeps the rates the day was logged with; new days use current settings.
    rates: existing?.rates,
  };
}

function syncOff() {
  $('#salesFields').hidden = fe.off.checked;
  if (fe.off.checked) { fe.ww.value = '0'; fe.mf.value = '0'; fe.card.value = ''; fe.cash.value = ''; }
  updatePreview();
}

function updatePreview() {
  const card = parseMoneyExpression(fe.card.value);
  $('#cardHint').textContent = card && card.parts.length > 1
    ? `${card.parts.length} receipts = ${money(card.total)}`
    : fe.card.value.trim() && !card ? 'Not understood: use amounts like 45 + 60.50' : 'Type each receipt total; they are added up for you.';
  const raw = formRaw();
  if (raw.off) { $('#preview').innerHTML = ''; return; }
  const n = normalizeDay(raw, { rates: state.settings.rates, today: today() });
  if (!n.ok) { $('#preview').innerHTML = ''; return; }
  const c = calcDay(n.day, calcOpts());
  $('#preview').innerHTML = `
    <dt>Product value</dt><dd>${money(c.product)}</dd>
    <dt>Total (card + cash)</dt><dd>${money(c.total)}</dd>
    <dt>Extras</dt><dd class="${c.extras < 0 ? 'neg' : ''}">${money(c.extras)}</dd>
    <dt>Commission</dt><dd>${money(c.commission)}</dd>
    ${c.flags.map((f) => `<div class="alert ${f.level === 'bad' ? 'bad' : ''}">${esc(f.text)}</div>`).join('')}`;
}

form.addEventListener('input', updatePreview);
fe.off.addEventListener('change', syncOff);
form.addEventListener('click', (e) => {
  const b = e.target.closest('[data-step]');
  if (!b) return;
  const input = fe[b.dataset.step];
  const v = /^\d+$/.test(input.value) ? Number(input.value) : 0;
  input.value = Math.max(0, v + Number(b.dataset.delta));
  updatePreview();
});
$('#addReceipt').addEventListener('click', () => {
  // The phone's decimal keypad has no "+", so this button supplies it.
  const v = fe.card.value.trim().replace(/\+\s*$/, '').trim();
  fe.card.value = v ? `${v} + ` : '';
  fe.card.focus();
});

function formError(msg, field) {
  const el = $('#formError');
  el.textContent = msg;
  el.hidden = false;
  field?.focus();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = formRaw();
  const n = normalizeDay(raw, { rates: state.settings.rates, today: today() });
  if (!n.ok) {
    const f = /wakawax/i.test(n.error) ? fe.ww : /microfibre/i.test(n.error) ? fe.mf : /card/i.test(n.error) ? fe.card : /cash/i.test(n.error) ? fe.cash : /date/i.test(n.error) ? fe.date : null;
    return formError(n.error, f);
  }
  const day = n.day;
  // One entry per date: moving an edit onto another logged date would silently merge two days.
  const clash = state.days.find((d) => d.date === day.date && d.date !== editingDate);
  if (clash) return formError(`${dayLabel(day.date)} is already logged. Edit that day instead.`, fe.date);
  const invoiced = [day.date, editingDate].filter(Boolean).map((d) => weekMeta(weekEnd(d))).find((m) => m.invoicedAt);
  if (invoiced && !(await ask(`This week was already invoiced as #${invoiced.invoiceNumber}. Changing it means the invoice no longer matches. Continue?`))) return;
  const c = calcDay(day, calcOpts());
  if (c.flags.some((f) => f.level === 'bad') && !(await ask(`${c.flags.map((f) => f.text).join('\n')}\n\nSave anyway?`))) return;
  state.days = state.days.filter((d) => d.date !== editingDate && d.date !== day.date).concat(day)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  state.week = weekEnd(day.date);
  weekChosen = true;
  closeDialog(dialog);
  commit(`${dayLabel(day.date)} saved: ${day.off ? 'day off' : `${money(c.total)}, extras ${money(c.extras)}`}`);
});

$('#deleteBtn').addEventListener('click', async () => {
  const d = state.days.find((x) => x.date === editingDate);
  if (!d) return;
  if (weekMeta(weekEnd(d.date)).invoicedAt && !(await ask('This week was already invoiced. Delete anyway?'))) return;
  if (!(await ask(`Delete ${dayLabel(d.date)}? This cannot be undone.`))) return;
  state.days = state.days.filter((x) => x.date !== d.date);
  closeDialog(dialog);
  commit(`${dayLabel(d.date)} deleted`);
});

// ---------------------------------------------------------------- invoice actions

$('#incentive').addEventListener('change', (e) => {
  const v = e.target.value.trim();
  if (v === '') { setWeekMeta(state.week, { incentive: null }); commit(); return; }
  const c = parseMoney(v);
  if (c === null) { showBanner(`Incentive "${v}" isn't a valid amount.`); return; }
  setWeekMeta(state.week, { incentive: c });
  commit();
});
$('#invNumber').addEventListener('change', (e) => {
  const v = e.target.value.trim();
  if (v === '') { setWeekMeta(state.week, { invoiceNumber: null }); commit(); return; }
  if (!/^\d+$/.test(v) || Number(v) < 1) { showBanner('Invoice number must be a whole number.'); return; }
  setWeekMeta(state.week, { invoiceNumber: Number(v) });
  commit();
});

$('#markInvoicedBtn').addEventListener('click', async () => {
  const { report, inv, meta } = currentInvoice;
  if (meta.invoicedAt) {
    if (!(await ask(`Undo "invoiced" for invoice #${meta.invoiceNumber}?`))) return;
    setWeekMeta(report.end, { invoicedAt: null });
    commit('Marked as not invoiced');
    return;
  }
  const number = Number($('#invNumber').value);
  if (!Number.isSafeInteger(number) || number < 1) return showBanner('Enter an invoice number first.');
  const dupe = Object.entries(state.weeks).find(([k, w]) => k !== report.end && w.invoicedAt && w.invoiceNumber === number);
  if (dupe) return showBanner(`Invoice #${number} was already used for the week ending ${dayLabel(dupe[0])}.`);
  if (!inv.ready) return;
  if (inv.warnings.length && !(await ask(`${inv.warnings.join('\n')}\n\nMark as invoiced anyway?`))) return;
  setWeekMeta(report.end, { invoiceNumber: number, invoicedAt: new Date().toISOString() });
  if (!state.settings.lastInvoice || number > state.settings.lastInvoice) {
    state.settings.lastInvoice = number;
    persistSettings();
  }
  commit(`Invoice #${number} recorded: ${money(inv.total)}`);
});

$('#printBtn').addEventListener('click', async () => {
  const { report, inv } = currentInvoice;
  const number = $('#invNumber').value.trim();
  if (!inv.ready || !number) return showBanner('Fix the items listed under the invoice first.');
  if (inv.warnings.length && !(await ask(`${inv.warnings.join('\n')}\n\nDownload the invoice anyway?`))) return;
  if (!window.jspdf?.jsPDF) return showBanner('The PDF maker did not load. Check your connection and reload the page.');
  const blob = invoicePdf(number, invoiceDate(report.end), inv);
  saveFile(`Invoice-${number}.pdf`, blob);
});

/** The fixed invoice layout (US Letter, points from the top), drawn as a real PDF. */
function invoicePdf(number, date, inv) {
  const s = state.settings;
  const doc = new window.jspdf.jsPDF({ unit: 'pt', format: 'letter' });
  const DARK = '#333333', GREY = '#777777', BODY = 9.75;
  const m = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const R = { align: 'right' };
  doc.setProperties({ title: `Invoice ${number}`, author: s.fromName });

  doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.setFontSize(BODY);
  doc.text(s.fromName, 46, 34.5);
  doc.setFont('helvetica', 'normal'); doc.text(`ABN: ${s.fromAbn}`, 46, 46.5);
  doc.setFontSize(27.5); doc.text('INVOICE', 573, 50, R);
  doc.setTextColor(GREY); doc.setFontSize(12); doc.text(`# ${number}`, 570, 68, R);

  doc.setFontSize(BODY); doc.text('Date:', 461, 118.5, R);
  doc.setTextColor(DARK); doc.text(date, 566, 118.5, R);

  doc.setFillColor('#f4f4f4'); doc.roundedRect(316, 127.5, 269, 25, 4, 4, 'F');
  doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.setFontSize(11);
  doc.text('Balance Due:', 461, 142, R); doc.text(m(inv.total), 566, 142, R);

  doc.setTextColor(GREY); doc.setFont('helvetica', 'normal'); doc.setFontSize(BODY); doc.text('Bill To:', 46, 131.5);
  doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.text(s.billName, 46, 147.5);
  doc.setFont('helvetica', 'normal');
  doc.text(`ABN: ${s.billAbn}`, 46, 160);
  doc.text(s.billAddress, 46, 172);

  doc.setFillColor('#3a3a3a'); doc.roundedRect(27.5, 209.5, 554, 20.5, 4, 4, 'F');
  doc.setDrawColor('#555555'); doc.setLineWidth(0.6);
  for (const sx of [356, 431.5, 506.5]) doc.line(sx, 209.5, sx, 230);
  doc.setTextColor('#ffffff');
  doc.text('Item', 42.5, 222.5); doc.text('Quantity', 371.5, 222.5);
  doc.text('Rate', 491.5, 222.5, R); doc.text('Amount', 566, 222.5, R);

  let top = 247.5;
  for (const l of inv.lines) {
    doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.text(l.item, 42.5, top);
    doc.setFont('helvetica', 'normal'); doc.text(String(l.qty), 371.5, top);
    doc.text(m(l.rate), 491.5, top, R); doc.text(m(l.amount), 566, top, R);
    top += 17;
  }
  for (const [label, value, t] of [['Subtotal:', m(inv.total), 364], ['Tax (0%):', m(0), 385.5], ['Total:', m(inv.total), 407.5]]) {
    doc.setTextColor(GREY); doc.text(label, 461, t, R);
    doc.setTextColor(DARK); doc.text(value, 566, t, R);
  }
  return doc.output('blob');
}

// ---------------------------------------------------------------- paste summaries

const pasteDialog = $('#pasteDialog');
let pasteParsed = [];

function renderPastePreview() {
  pasteParsed = parseSummaries($('#pasteText').value, { today: today(), rates: state.settings.rates });
  const existing = new Map(state.days.map((d) => [d.date, d]));
  let conflicts = 0;
  const rows = pasteParsed.map((p) => {
    if (p.error) return `<tr class="paste-row"><td>Line ${p.line}</td><td colspan="3" class="neg">${esc(p.error)}</td></tr>`;
    const prev = existing.get(p.day.date);
    let status = 'new';
    if (prev) {
      const same = prev.ww === p.day.ww && prev.mf === p.day.mf && prev.card === p.day.card && prev.cash === p.day.cash && prev.off === p.day.off;
      status = same ? 'already logged' : 'differs from logged';
      if (!same) conflicts++;
    }
    const issues = [...p.issues, ...p.calc.flags.map((f) => f.text)];
    return `<tr class="paste-row"><td>${esc(dayLabel(p.day.date))}</td><td>${p.day.off ? 'off' : `${p.day.ww} WW · ${p.day.mf} MF`}</td><td>${money(p.calc.total)}</td><td>${status}</td></tr>
      ${issues.length ? `<tr class="paste-row"><td colspan="4"><div class="alert bad">${issues.map(esc).join('<br>')}</div></td></tr>` : ''}`;
  }).join('');
  $('#pastePreview').innerHTML = pasteParsed.length ? `<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>` : '';
  $('#replaceWrap').hidden = conflicts === 0;
  $('#pasteImport').disabled = !pasteParsed.some((p) => p.day);
}
$('#pasteText').addEventListener('input', renderPastePreview);
$('#pasteBtn').addEventListener('click', () => {
  closeMenu();
  $('#pasteText').value = '';
  $('#pasteReplace').checked = false;
  renderPastePreview();
  openDialog(pasteDialog);
  $('#pasteText').focus();
});
$('#pasteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const good = pasteParsed.filter((p) => p.day);
  const withIssues = good.filter((p) => p.issues.length);
  if (withIssues.length && !(await ask(`${withIssues.length} line(s) don't reconcile (see the red notes). The app takes Cc + Cash as the truth and recalculates extras. Import anyway?`))) return;
  const res = mergeDays(state.days, good.map((p) => p.raw), { replace: $('#pasteReplace').checked, rates: state.settings.rates, today: today() });
  state.days = res.days;
  if (good.length) { state.week = weekEnd(good.at(-1).day.date); weekChosen = true; }
  closeDialog(pasteDialog);
  commit(importSummary(res));
});

function importSummary(res) {
  const parts = [`${res.added} added`];
  if (res.replaced) parts.push(`${res.replaced} replaced`);
  if (res.duplicates) parts.push(`${res.duplicates} already logged`);
  if (res.conflicts.length) parts.push(`${res.conflicts.length} skipped because they differ from what's logged (${res.conflicts.map((c) => dayLabel(c.existing.date)).join(', ')})`);
  if (res.errors.length) parts.push(`${res.errors.length} rejected`);
  return parts.join(', ');
}

// ---------------------------------------------------------------- CSV, demo, clear

function closeMenu() { $('#menu').open = false; }
document.addEventListener('click', (e) => { const m = $('#menu'); if (m.open && !m.contains(e.target)) closeMenu(); });
$('.menu-item[tabindex]').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#importInput').click(); } });

const CSV_ALIASES = {
  date: ['date'],
  ww: ['wakawax', 'ww'],
  mf: ['microfibre', 'microfiber', 'mf'],
  card: ['card', 'cc'],
  cash: ['cash'],
  off: ['day off', 'off'],
  note: ['note', 'notes'],
};

$('#exportBtn').addEventListener('click', () => {
  closeMenu();
  // Column names match the Notion "Wakawax Daily Sales" database.
  const header = ['Day', 'Date', 'Wakawax', 'Microfibre', 'Card', 'Cash', 'Total', 'Extras', 'Commission', 'Day off', 'Note'];
  const rows = state.days.map((d) => {
    const c = calcDay(d);
    return [dayLabel(d.date), d.date, d.ww, d.mf, minorToDecimalString(d.card), minorToDecimalString(d.cash),
      minorToDecimalString(c.total), minorToDecimalString(c.extras), minorToDecimalString(c.commission), d.off ? 'yes' : '', d.note];
  });
  const blob = new Blob(['﻿' + toCSV([header, ...rows])], { type: 'text/csv;charset=utf-8' });
  saveFile(`wakawax-sales-${today()}.csv`, blob);
});

$('#importInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  closeMenu();
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) return showBanner('File is larger than 5 MB.');
  let text;
  try { text = await file.text(); } catch { return showBanner('Could not read that file.'); }
  const { objects, missing } = rowsToObjects(parseCSV(text), CSV_ALIASES, ['date']);
  if (missing.length) return showBanner('Import failed: the file needs a Date column (YYYY-MM-DD), plus Wakawax, Microfibre, Card and Cash.');
  const res = mergeDays(state.days, objects, { rates: state.settings.rates, today: today() });
  state.days = res.days;
  const msg = importSummary(res);
  commit();
  if (res.errors.length || res.conflicts.length) {
    showBanner(`Import: ${msg}.${res.errors.length ? ` ${res.errors.slice(0, 3).map((x) => `Row ${x.row}: ${x.error}`).join('; ')}` : ''}`);
  } else toast(`Import: ${msg}`);
});

function demoDays() {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const out = [];
  const end = addDays(today(), -1);
  for (let k = addDays(weekStart(end), -63); k <= end; k = addDays(k, 1)) {
    const wd = new Date(`${k}T00:00:00Z`).getUTCDay();
    if (wd === 2 && rnd() < 0.8) { out.push({ date: k, off: true }); continue; }
    const ww = Math.round(18 + rnd() * 22 + (wd === 6 || wd === 0 ? 10 : 0));
    const mf = rnd() < 0.4 ? Math.floor(rnd() * 4) : 0;
    const extras = Math.round((rnd() < 0.08 ? -10 : rnd() * 60) / 5) * 5;
    const total = ww * 25 + mf * 15 + extras;
    const cash = Math.round((total * (0.2 + rnd() * 0.3)) / 5) * 5;
    out.push({ date: k, ww: String(ww), mf: String(mf), card: String(total - cash), cash: String(cash) });
  }
  return out;
}
$('#demoBtn').addEventListener('click', () => {
  closeMenu();
  // Demo data must never mix with real days.
  if (state.days.length) return showBanner('Demo data only loads into an empty app, so it can never mix with your real days.');
  const res = mergeDays([], demoDays(), { rates: state.settings.rates, today: today() });
  state.days = res.days;
  commit(`Loaded ${res.added} demo days. Delete all data before logging real days.`);
});

$('#clearBtn').addEventListener('click', async () => {
  closeMenu();
  if (!state.days.length && !Object.keys(state.weeks).length) return toast('Nothing to delete');
  if (!(await ask(`Delete all ${state.days.length} logged days and invoice records${cloud ? '' : ' from this device'}? Export first if you need a copy.`, 'Delete all'))) return;
  state.days = []; state.weeks = {};
  commit('All data deleted');
});

// ---------------------------------------------------------------- settings

const sDialog = $('#settingsDialog');
const sf = $('#settingsForm').elements;
$('#settingsBtn').addEventListener('click', () => {
  closeMenu();
  const s = state.settings;
  for (const k of Object.keys(DEFAULT_RATES)) sf[k].value = minorToDecimalString(s.rates[k]);
  sf.extrasAlert.value = minorToDecimalString(s.extrasAlert);
  sf.lastInvoice.value = s.lastInvoice ?? '';
  const zones = [...new Set([s.tz, 'Australia/Sydney', browserTimeZone(), ...COMMON_ZONES])].filter(isValidTimeZone);
  sf.tz.innerHTML = zones.map((z) => `<option value="${esc(z)}">${esc(z.replace(/_/g, ' '))}</option>`).join('');
  sf.tz.value = s.tz;
  for (const k of ['fromName', 'fromAbn', 'billName', 'billAbn', 'billAddress']) sf[k].value = s[k];
  $('#settingsError').hidden = true;
  openDialog(sDialog);
});
$('#settingsForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const err = (m) => { $('#settingsError').textContent = m; $('#settingsError').hidden = false; };
  const rates = {};
  for (const k of Object.keys(DEFAULT_RATES)) {
    const v = parseMoney(sf[k].value);
    if (v === null) return err('Prices and commission rates must be amounts like 25 or 7.50.');
    rates[k] = v;
  }
  const alertAt = parseMoney(sf.extrasAlert.value);
  if (alertAt === null || alertAt === 0) return err('"Flag extras above" must be an amount above 0.');
  const li = sf.lastInvoice.value.trim();
  if (li && !/^\d+$/.test(li)) return err('Last invoice # must be a whole number.');
  Object.assign(state.settings, {
    rates, extrasAlert: alertAt, lastInvoice: li ? Number(li) : null, tz: sf.tz.value,
    fromName: sf.fromName.value.trim(), fromAbn: sf.fromAbn.value.trim(),
    billName: sf.billName.value.trim(), billAbn: sf.billAbn.value.trim(), billAddress: sf.billAddress.value.trim(),
  });
  persistSettings();
  closeDialog(sDialog);
  render();
  toast('Settings saved');
});

// ---------------------------------------------------------------- navigation & chart

$('#addBtn').addEventListener('click', () => {
  // Default to the first unlogged day of the selected week, else today.
  const r = weekReport(state.days, state.week, { today: today() });
  openDayForm(r.missing[0] ?? r.pending[0] ?? today());
});
$('#days').addEventListener('click', (e) => {
  const b = e.target.closest('.day[data-date]');
  if (b) openDayForm(b.dataset.date);
});
$('#prevWeek').addEventListener('click', () => { state.week = addDays(state.week, -7); weekChosen = true; state.selectedBar = null; render(); });
$('#nextWeek').addEventListener('click', () => {
  const next = addDays(state.week, 7);
  if (next <= weekEnd(today())) { state.week = next; weekChosen = true; state.selectedBar = null; render(); }
});
$('#thisWeekBtn').addEventListener('click', () => { state.week = weekEnd(today()); weekChosen = true; state.selectedBar = null; render(); });

document.querySelector('.segmented').addEventListener('click', (e) => {
  const b = e.target.closest('[data-measure]');
  if (!b) return;
  state.settings.measure = b.dataset.measure;
  persistSettings();
  render();
});

// Pick the bar from the pointer's x position: thin bars are hard to hit on a phone,
// and dragging a finger across the chart scrubs through weeks.
let scrubbing = false;
function barAt(e) {
  const svg = $('#chart svg');
  if (!svg || !chartSeries.length) return null;
  const rect = svg.getBoundingClientRect();
  return Math.min(Math.max(Math.floor(((e.clientX - rect.left) / rect.width) * chartSeries.length), 0), chartSeries.length - 1);
}
$('#chart').addEventListener('pointerdown', (e) => {
  const i = barAt(e);
  if (i === null) return;
  scrubbing = e.pointerType !== 'mouse';
  state.selectedBar = state.selectedBar === i && !scrubbing ? null : i;
  scheduleRender();
});
$('#chart').addEventListener('pointermove', (e) => {
  if (!scrubbing) return;
  const i = barAt(e);
  if (i !== null && i !== state.selectedBar) { state.selectedBar = i; scheduleRender(); }
});
['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => $('#chart').addEventListener(t, () => { scrubbing = false; }));

// ---------------------------------------------------------------- confirm, files, settings

const askDialog = $('#askDialog');
/** In-page confirmation (window.confirm is blocked inside claude.ai pages). */
function ask(message, okLabel = 'Continue') {
  return new Promise((resolve) => {
    $('#askText').textContent = message;
    $('#askOk').textContent = okLabel;
    const done = (v) => { askDialog.removeEventListener('close', onClose); closeDialog(askDialog); resolve(v); };
    const onClose = () => done(false);
    $('#askOk').onclick = () => done(true);
    $('#askCancel').onclick = () => done(false);
    askDialog.addEventListener('close', onClose);
    openDialog(askDialog);
    $('#askOk').focus();
  });
}

let downloadsApi; // undefined = not looked up yet, null = unavailable
async function saveFile(filename, blob) {
  if (downloadsApi === undefined) downloadsApi = typeof window.claude?.use === 'function' ? await window.claude.use('downloads').catch(() => null) : null;
  if (downloadsApi) {
    try { await downloadsApi.save({ filename, data: blob }); toast(`Saved ${filename}`); } catch (e) {
      if (e?.code !== 'declined') showBanner(e?.code === 'host_unavailable' ? 'This app cannot save files. Open the page in a browser to download.' : `Could not save ${filename}.`);
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function persistSettings() {
  saveSettings(state.settings);
  if (cloud) cloud.doc('config/settings').set({ ...state.settings }).catch(() => showBanner('Settings could not be saved online.'));
}

// ---------------------------------------------------------------- cloud database (claude.ai page)
//
// Inside a claude.ai page the data lives in the page's private database, so it
// is the same on every device and Claude can add each day's figures directly:
//   days/<YYYY-MM-DD>  { date, ww, mf, card, cash, off, note, rates, updatedAt }  (money in cents)
//   weeks/<Sunday>     { incentive, invoiceNumber, invoicedAt }
//   config/settings    { rates, tz, extrasAlert, lastInvoice, ... }
// Outside claude.ai (opened from the repo) the app keeps using this device's storage.

let cloud = null;
const synced = { days: new Map(), weeks: new Map() };
let syncChain = Promise.resolve();

function syncCloud() {
  const ops = [];
  const days = new Map(state.days.map((d) => [d.date, JSON.stringify(d)]));
  for (const [k, v] of days) if (synced.days.get(k) !== v) ops.push(['set', `days/${k}`, v]);
  for (const k of synced.days.keys()) if (!days.has(k)) ops.push(['del', `days/${k}`]);
  const weeks = new Map(Object.entries(state.weeks).map(([k, w]) => [k, JSON.stringify(w)]));
  for (const [k, v] of weeks) if (synced.weeks.get(k) !== v) ops.push(['set', `weeks/${k}`, v]);
  for (const k of synced.weeks.keys()) if (!weeks.has(k)) ops.push(['del', `weeks/${k}`]);
  synced.days = days; synced.weeks = weeks; // optimistic; snapshots confirm
  if (!ops.length) return;
  syncChain = syncChain.then(async () => {
    let failed = 0;
    for (const [op, path, body] of ops) {
      try { if (op === 'set') await cloud.doc(path).set(JSON.parse(body)); else await cloud.doc(path).delete(); } catch (e) {
        failed++;
        if (e?.code === 'quota_exceeded') { showBanner('The online database is full. Export your data and delete old days.'); break; }
      }
    }
    if (failed) showBanner(`${failed} change(s) could not be saved online. Check your connection, then make the change again.`);
  });
}

function setSync(text, cls = '') {
  const el = $('#syncStatus');
  el.textContent = text;
  el.className = `chip ${cls}`.trim();
}

async function connectCloud() {
  // Opened outside claude.ai (e.g. from the repo): data lives on this device only. Say so.
  if (typeof window.claude?.use !== 'function') { setSync('This device only'); return; }
  setSync('Connecting…');
  const db = await window.claude.use('db').catch(() => null);
  if (!db) {
    setSync('Not synced', 'warn');
    showBanner('Your saved sales cannot load in this view. Open the app link in a web browser while signed in to claude.ai. Anything you add here stays on this device only.');
    return;
  }
  cloud = db;
  state.days = []; state.weeks = {};
  document.body.classList.add('cloud');
  const loading = setTimeout(() => showBanner('Your saved sales could not be reached yet. Check your connection.'), 10000);
  let loaded = false;
  db.collection('days').onSnapshot((snap) => {
    let bad = 0;
    const days = [];
    for (const doc of snap.docs) {
      const n = normalizeDay({ ...doc.data(), date: doc.id });
      if (n.ok) days.push(n.day); else bad++;
    }
    days.sort((a, b) => (a.date < b.date ? -1 : 1));
    state.days = days;
    synced.days = new Map(days.map((d) => [d.date, JSON.stringify(d)]));
    if (!snap.metadata.fromCache) { clearTimeout(loading); loaded = true; }
    if (bad) showBanner(`${bad} saved day(s) in the database are unreadable and were skipped.`);
    pickStartWeek();
    $('#loading').hidden = loaded || days.length > 0;
    if (loaded || days.length) setSync(`Synced · ${days.length} day${days.length === 1 ? '' : 's'}`, 'good');
    scheduleRender();
  }, (e) => { clearTimeout(loading); setSync('Not synced', 'warn'); showBanner(`Lost the connection to your saved sales (${e?.code || 'error'}). Reload the page.`); });
  db.collection('weeks').onSnapshot((snap) => {
    const raw = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
    state.weeks = cleanWeeks(raw);
    synced.weeks = new Map(Object.entries(state.weeks).map(([k, w]) => [k, JSON.stringify(w)]));
    scheduleRender();
  }, () => {});
  db.doc('config/settings').onSnapshot((snap) => {
    if (!snap.exists) return;
    const measure = state.settings.measure;
    state.settings = readSettings(snap.data());
    state.settings.measure = measure;
    scheduleRender();
  }, () => {});
}

// ---------------------------------------------------------------- banner / toast

function showBanner(msg) {
  const b = $('#banner');
  b.innerHTML = `${esc(msg)} <button type="button" class="btn btn-ghost">Dismiss</button>`;
  b.hidden = false;
  b.querySelector('button').onclick = () => { b.hidden = true; };
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

// ---------------------------------------------------------------- boot

// "Today" rolls over at midnight in the chosen zone; keep "this week" current.
let lastToday = today();
setInterval(() => {
  const t = today();
  if (t !== lastToday) {
    if (state.week === weekEnd(lastToday)) state.week = weekEnd(t);
    lastToday = t;
    scheduleRender();
  }
}, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleRender(); });

initData();
pickStartWeek();
render();
connectCloud();
loadPublishedSales();

/**
 * Hosted outside claude.ai (e.g. Vercel), the app can ship a data/sales.json
 * snapshot. Its days are merged into this browser's log on open: new days are
 * added, days already logged here are left as they are (never overwritten).
 */
async function loadPublishedSales() {
  if (typeof window.claude?.use === 'function') return; // claude.ai page: its database is the source
  let rows;
  try {
    const r = await fetch('data/sales.json', { cache: 'no-cache' });
    if (!r.ok) return;
    rows = await r.json();
  } catch { return; }
  if (!Array.isArray(rows)) return;
  const res = mergeDays(state.days, rows, {});
  if (!res.added) return;
  state.days = res.days;
  pickStartWeek();
  commit(`Loaded ${res.added} day(s) of sales`);
}
