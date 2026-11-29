import { dashboard, distinctValues, LOW_SAMPLE } from './metrics.js';
import { mergeRecords, normalizeRecord, findSuspectedDuplicates, newId } from './records.js';
import { parseCSV, rowsToObjects, toCSV } from './csv.js';
import { formatMoney, minorToDecimalString, CURRENCIES } from './money.js';
import {
  PRESETS, COMMON_ZONES, presetRange, normalizeRange, browserTimeZone, isValidTimeZone,
  dateKeyInZone, timeInZone, zonedTimeToUtc, daysBetweenInclusive,
} from './time.js';
import { loadRecords, saveRecords, loadSettings, saveSettings, DATA_STORAGE_KEY } from './storage.js';
import { demoRecords } from './demo.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE = 50;

// ---------------------------------------------------------------- state

const saved = loadSettings();
const state = {
  records: [],
  tz: isValidTimeZone(saved.tz) ? saved.tz : browserTimeZone(),
  currency: CURRENCIES.includes(saved.currency) ? saved.currency : 'GBP',
  period: saved.period in PRESETS ? saved.period : '30d',
  custom: normalizeRange(saved.from, saved.to),
  rep: '',
  source: '',
  group: saved.group === 'bySource' ? 'bySource' : 'byRep',
  search: '',
  status: '',
  shown: PAGE,
  selectedDay: null,
  dismissedDupes: new Set(),
};

function persistSettings() {
  saveSettings({
    tz: state.tz, currency: state.currency, period: state.period, group: state.group,
    from: state.custom?.from, to: state.custom?.to,
  });
}

function range() {
  if (state.period === 'custom' && state.custom) return state.custom;
  return presetRange(state.period === 'custom' ? '30d' : state.period, state.tz);
}

const money = (m, compact) => formatMoney(m, state.currency, { compact });
const pctFmt = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const intFmt = new Intl.NumberFormat();
const dayFmtCache = new Map();
function fmtDay(key, opts = { day: 'numeric', month: 'short' }) {
  // Format a calendar key without re-interpreting it in any zone.
  const k = JSON.stringify(opts);
  let f = dayFmtCache.get(k);
  if (!f) { f = new Intl.DateTimeFormat(undefined, { ...opts, timeZone: 'UTC' }); dayFmtCache.set(k, f); }
  return f.format(new Date(`${key}T00:00:00Z`));
}

// ---------------------------------------------------------------- persistence

function commit(records, message) {
  state.records = records;
  const res = saveRecords(records);
  if (!res.ok) showBanner(res.error);
  if (message) toast(message);
  // Render now, not next frame: a confirmation must never appear beside stale numbers.
  if (raf) { cancelAnimationFrame(raf); raf = 0; }
  render();
}

function initData() {
  const { records, dropped, error } = loadRecords();
  state.records = records;
  if (error) showBanner(error);
  else if (dropped) showBanner(`${dropped} saved record(s) were invalid or duplicated and were ignored.`);
}

// Keep multiple open tabs consistent instead of last-writer-wins clobbering.
window.addEventListener('storage', (e) => {
  if (e.key !== DATA_STORAGE_KEY) return;
  state.records = loadRecords().records;
  toast('Updated from another tab');
  scheduleRender();
});

// ---------------------------------------------------------------- derived data

// Recomputed only when the records array changes (every mutation replaces it),
// not on every keystroke in search.
let derivedFor = null;
let derived = null;
function getDerived() {
  if (derivedFor !== state.records) {
    derivedFor = state.records;
    derived = {
      reps: distinctValues(state.records, 'rep'),
      sources: distinctValues(state.records, 'source'),
      dupes: findSuspectedDuplicates(state.records),
    };
  }
  return derived;
}

// ---------------------------------------------------------------- render

let raf = 0;
function scheduleRender() {
  if (raf) return;
  raf = requestAnimationFrame(() => { raf = 0; render(); });
}

function render() {
  const r = range();
  const q = { ...r, tz: state.tz, rep: state.rep, source: state.source };
  const d = dashboard(state.records, q);
  renderFilters();
  renderCaption(r, d);
  renderKpis(d);
  renderChart(d.current.daily);
  renderBreakdown(d.current[state.group]);
  renderRecords();
}

function setOptions(select, values, current, allLabel) {
  const html = [`<option value="">${esc(allLabel)}</option>`]
    .concat(values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`)).join('');
  if (select.dataset.sig !== html) { select.innerHTML = html; select.dataset.sig = html; }
  // A filter value that no longer exists (e.g. rep deleted) must not silently filter to nothing.
  if (current && !values.some((v) => v.toLowerCase() === current.toLowerCase())) return '';
  select.value = values.find((v) => v.toLowerCase() === current.toLowerCase()) ?? '';
  return current;
}

function renderFilters() {
  const { reps, sources } = getDerived();
  state.rep = setOptions($('#repFilter'), reps, state.rep, 'All reps');
  state.source = setOptions($('#sourceFilter'), sources, state.source, 'All sources');
  $('#repList').innerHTML = reps.map((v) => `<option value="${esc(v)}">`).join('');
  $('#sourceList').innerHTML = sources.map((v) => `<option value="${esc(v)}">`).join('');
  const custom = state.period === 'custom';
  document.querySelectorAll('.custom-range').forEach((el) => { el.hidden = !custom; });
  if (custom) {
    const r = range();
    $('#fromDate').value = r.from;
    $('#toDate').value = r.to;
  }
  document.querySelectorAll('.tz-note').forEach((el) => { el.textContent = `(${state.tz})`; });
}

function renderCaption(r, d) {
  const days = daysBetweenInclusive(r.from, r.to);
  const p = d.previousRange;
  $('#rangeCaption').textContent =
    `${fmtDay(r.from, { day: 'numeric', month: 'short', year: 'numeric' })} – ${fmtDay(r.to, { day: 'numeric', month: 'short', year: 'numeric' })}` +
    ` · ${days} day${days === 1 ? '' : 's'} · ${state.tz} · compared with ${fmtDay(p.from)} – ${fmtDay(p.to)}`;
}

function deltaHtml(v, kind, caveat) {
  if (v === null || v === undefined) return '<span class="delta">no comparison</span>';
  if (Math.abs(v) < 1e-9) return '<span class="delta">no change</span>';
  const cls = caveat ? 'caveat' : v > 0 ? 'up' : 'down';
  const sign = v > 0 ? '+' : '−';
  const text = kind === 'pts'
    ? `${sign}${(Math.abs(v) * 100).toFixed(1)} pts`
    : `${sign}${pctFmt.format(Math.abs(v))}`;
  return caveat
    ? `<span class="delta ${cls}" title="${esc(caveat)}" tabindex="0">${text}*</span>`
    : `<span class="delta ${cls}">${text}</span>`;
}

function rateHtml(rt) {
  return rt.value === null ? '—' : pctFmt.format(rt.value);
}

function renderKpis({ current: c, delta }) {
  const immature = delta.cohortImmature
    ? 'This period has a larger share of still-open leads than the comparison period, so this change is not like-for-like.'
    : null;
  const sample = (rt) => (rt.lowSample ? ` <span class="badge" title="Fewer than ${LOW_SAMPLE} — treat with caution">small sample</span>` : '');
  const tiles = [
    { label: 'Revenue', value: money(c.revenue), meta: `${deltaHtml(delta.revenue)}<span>won, by close date</span>` },
    { label: 'Deals won', value: intFmt.format(c.wonDeals), meta: `${deltaHtml(delta.wonDeals)}<span>by close date</span>` },
    { label: 'Avg deal size', value: money(c.avgDealSize), meta: `${deltaHtml(delta.avgDealSize)}<span>revenue ÷ deals won</span>` },
    { label: 'New leads', value: intFmt.format(c.leads), meta: `${deltaHtml(delta.leads)}<span>by created date</span>` },
    {
      label: 'Lead conversion', value: rateHtml(c.leadConversion),
      meta: `${deltaHtml(delta.leadConversion, 'pts', immature)}<span>${c.leadConversion.numerator} of ${c.leadConversion.denominator} new leads won</span>${sample(c.leadConversion)}`,
    },
    {
      label: 'Win rate', value: rateHtml(c.winRate),
      meta: `${deltaHtml(delta.winRate, 'pts', immature)}<span>won ÷ (won + lost), new leads</span>${sample(c.winRate)}`,
    },
  ];
  let html = tiles.map((t) => `
    <article class="kpi">
      <div class="kpi-label">${t.label}</div>
      <div class="kpi-value">${t.value}</div>
      <div class="kpi-meta">${t.meta}</div>
    </article>`).join('');
  if (c.cohortOpen > 0) {
    html += `<p class="notice" style="grid-column:1/-1;margin:0">${intFmt.format(c.cohortOpen)} of this period's ${intFmt.format(c.leads)} new leads are still open, so conversion figures may still rise.${immature ? ' Conversion changes marked * compare a younger cohort with a more mature one and are shown without good/bad colouring.' : ''}</p>`;
  }
  $('#kpis').innerHTML = html;
}

function renderChart(daily) {
  const el = $('#chart');
  const readout = $('#chartReadout');
  const max = Math.max(0, ...daily.map((d) => d.revenue));
  if (!daily.length || max === 0) {
    el.innerHTML = '<div class="empty">No won revenue in this period.</div>';
    readout.textContent = '';
    return;
  }
  const n = daily.length;
  const W = 1000, H = 200;
  const slot = W / n;
  const gap = n > 60 ? 0 : slot * 0.2;
  const bars = daily.map((d, i) => {
    const h = d.revenue === 0 ? 2 : Math.max(3, (d.revenue / max) * (H - 4));
    const label = `${fmtDay(d.day, { weekday: 'short', day: 'numeric', month: 'short' })}: ${money(d.revenue)}`;
    const pressed = state.selectedDay === d.day;
    // Visible bar + full-height invisible hit area so thin bars are still tappable.
    return `<g data-day="${d.day}">
      <rect class="hit" x="${i * slot}" y="0" width="${slot}" height="${H}"/>
      <rect class="bar${d.revenue === 0 ? ' zero' : ''}" x="${i * slot + gap / 2}" y="${H - h}" width="${Math.max(slot - gap, 1)}" height="${h}"
        tabindex="0" role="button" aria-pressed="${pressed}" aria-label="${esc(label)}"><title>${esc(label)}</title></rect></g>`;
  }).join('');
  el.innerHTML = `
    <span class="chart-ymax">${money(max, true)}</span>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="group" aria-label="Daily revenue bar chart">
      <line class="grid" x1="0" x2="${W}" y1="${H}" y2="${H}"/>
      <line class="grid" x1="0" x2="${W}" y1="${H / 2}" y2="${H / 2}" stroke-dasharray="4 4"/>
      ${bars}
    </svg>
    <div class="chart-axis"><span>${fmtDay(daily[0].day)}</span><span>${fmtDay(daily[n - 1].day)}</span></div>`;
  const sel = daily.find((d) => d.day === state.selectedDay);
  readout.textContent = sel
    ? `${fmtDay(sel.day, { weekday: 'long', day: 'numeric', month: 'long' })}: ${money(sel.revenue)}`
    : 'Tap a bar for details.';
}

function renderBreakdown(rows) {
  const el = $('#breakdown');
  document.querySelectorAll('.segmented [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.group === state.group)));
  if (!rows.length) { el.innerHTML = '<div class="empty">No activity in this period.</div>'; return; }
  const label = state.group === 'byRep' ? 'Rep' : 'Source';
  const cell = (rt) => rt.value === null ? '—' : `${pctFmt.format(rt.value)}${rt.lowSample ? '*' : ''}`;
  const anyLow = rows.some((r) => r.leadConversion.lowSample || r.winRate.lowSample);
  el.innerHTML = `<table>
    <thead><tr><th scope="col">${label}</th><th scope="col">Revenue</th><th scope="col">Won</th><th scope="col">Leads</th><th scope="col">Conv.</th><th scope="col">Win rate</th></tr></thead>
    <tbody>${rows.map((r) => `<tr>
      <th scope="row" title="${esc(r.label)}">${esc(r.label)}</th>
      <td>${money(r.revenue)}</td><td>${r.wonDeals}</td><td>${r.leads}</td>
      <td>${cell(r.leadConversion)}</td><td>${cell(r.winRate)}</td></tr>`).join('')}
    </tbody></table>
    ${anyLow ? `<p class="small muted">* fewer than ${LOW_SAMPLE} leads — differences between groups may be noise.</p>` : ''}`;
}

function filteredRecords() {
  const s = state.search.trim().toLowerCase();
  const rep = state.rep.toLowerCase(), src = state.source.toLowerCase();
  return state.records.filter((r) =>
    (!state.status || r.status === state.status) &&
    (!rep || r.rep.toLowerCase() === rep) &&
    (!src || r.source.toLowerCase() === src) &&
    (!s || `${r.customer} ${r.rep} ${r.source}`.toLowerCase().includes(s)),
  ).sort((a, b) => ((b.closedAt || b.createdAt) > (a.closedAt || a.createdAt) ? 1 : -1));
}

function renderRecords() {
  const list = filteredRecords();
  const shown = list.slice(0, state.shown);
  // The list ignores the period filter (it's a lookup tool) — say so, or counts look inconsistent with the KPIs.
  $('#recordsCount').textContent = `${intFmt.format(list.length)} of ${intFmt.format(state.records.length)} · all dates`;
  $('#records').innerHTML = shown.length ? shown.map((r) => {
    const when = r.closedAt || r.createdAt;
    const day = dateKeyInZone(when, state.tz);
    return `<li><button type="button" class="record" data-id="${esc(r.id)}">
      <span class="record-title">${esc(r.customer)}</span>
      <span class="record-value">${money(r.value)}</span>
      <span class="record-sub">${esc(r.rep)} · ${esc(r.source)} · ${fmtDay(day)} ${timeInZone(when, state.tz)}</span>
      <span class="pill ${r.status}">${r.status}</span></button></li>`;
  }).join('') : `<li class="empty">${state.records.length ? 'No records match.' : 'No records yet. Add a sale, import a CSV, or load demo data from the ⋯ menu.'}</li>`;
  $('#moreBtn').hidden = list.length <= state.shown;
  $('#moreBtn').textContent = `Show more (${intFmt.format(list.length - shown.length)} left)`;

  const dupes = getDerived().dupes.filter(([a, b]) => !state.dismissedDupes.has(`${a.id}|${b.id}`));
  const notice = $('#dupeNotice');
  notice.hidden = dupes.length === 0;
  if (dupes.length) {
    const [a] = dupes[0];
    notice.innerHTML = `${dupes.length} possible duplicate${dupes.length > 1 ? 's' : ''}: same customer, rep, value and status within 10 minutes (e.g. ${esc(a.customer)}, ${money(a.value)}).
      <button type="button" class="btn btn-ghost" data-dupe="review">Review</button>
      <button type="button" class="btn btn-ghost" data-dupe="dismiss">Not duplicates</button>`;
    notice.dataset.ids = JSON.stringify(dupes.map(([x, y]) => `${x.id}|${y.id}`));
  }
}

// ---------------------------------------------------------------- dialog / form

const dialog = $('#dialog');
const form = $('#form');
const fe = form.elements; // never form.<name>: form.id is the element's own id attribute

function openForm(record) {
  form.reset();
  $('#formError').hidden = true;
  form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  const now = Date.now();
  const r = record || { status: 'won', value: '', createdAt: new Date(now).toISOString(), closedAt: new Date(now).toISOString() };
  fe.recordId.value = record?.id || '';
  fe.customer.value = record?.customer || '';
  fe.rep.value = record?.rep || state.rep || '';
  fe.source.value = record?.source || state.source || '';
  fe.status.value = r.status;
  fe.value.value = record ? minorToDecimalString(record.value) : '';
  fe.createdDate.value = dateKeyInZone(r.createdAt, state.tz);
  fe.createdTime.value = timeInZone(r.createdAt, state.tz);
  const closed = r.closedAt || new Date(now).toISOString();
  fe.closedDate.value = dateKeyInZone(closed, state.tz);
  fe.closedTime.value = timeInZone(closed, state.tz);
  fe.createdDate.max = fe.closedDate.max = dateKeyInZone(now, state.tz);
  $('#dialogTitle').textContent = record ? 'Edit record' : 'Add sale';
  $('#deleteBtn').hidden = !record;
  syncClosedFields();
  if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
  fe.customer.focus();
}

function closeForm() {
  if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open');
}

function syncClosedFields() {
  const open = fe.status.value === 'open';
  $('#closedFields').hidden = open;
  fe.closedDate.required = fe.closedTime.required = !open;
}

function formError(msg, field) {
  const el = $('#formError');
  el.textContent = msg;
  el.hidden = false;
  if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
}

let saving = false;
form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (saving) return; // guard double-tap -> duplicate record
  form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  if (!fe.customer.value.trim()) return formError('Customer is required.', fe.customer);
  if (!fe.value.value.trim()) return formError('Value is required.', fe.value);

  const created = zonedTimeToUtc(fe.createdDate.value, fe.createdTime.value, state.tz);
  if (created === null) return formError('Enter a valid created date and time.', fe.createdDate);
  let closed = null;
  if (fe.status.value !== 'open') {
    closed = zonedTimeToUtc(fe.closedDate.value, fe.closedTime.value, state.tz);
    if (closed === null) return formError('Enter a valid closed date and time.', fe.closedDate);
  }
  const existing = state.records.find((r) => r.id === fe.recordId.value);
  const n = normalizeRecord({
    id: existing?.id || newId(),
    customer: fe.customer.value,
    rep: fe.rep.value,
    source: fe.source.value,
    status: fe.status.value,
    value: fe.value.value, // decimal string -> parsed to minor units
    createdAt: new Date(created).toISOString(),
    closedAt: closed === null ? null : new Date(closed).toISOString(),
  }, { tz: state.tz });
  if (!n.ok) {
    const field = /value/i.test(n.error) ? fe.value : /closed/i.test(n.error) ? fe.closedDate : /created/i.test(n.error) ? fe.createdDate : null;
    return formError(n.error, field);
  }
  saving = true;
  const next = existing ? state.records.map((r) => (r.id === existing.id ? n.record : r)) : [...state.records, n.record];
  commit(next, existing ? 'Record updated' : 'Sale added');
  closeForm();
  saving = false;
});

fe.status.addEventListener('change', syncClosedFields);
$('#cancelBtn').addEventListener('click', closeForm);
$('#closeDialog').addEventListener('click', closeForm);
dialog.addEventListener('click', (e) => { if (e.target === dialog) closeForm(); }); // tap backdrop
$('#deleteBtn').addEventListener('click', () => {
  const id = fe.recordId.value;
  const rec = state.records.find((r) => r.id === id);
  if (!rec || !confirm(`Delete ${rec.customer} (${money(rec.value)})? This cannot be undone.`)) return;
  commit(state.records.filter((r) => r.id !== id), 'Record deleted');
  closeForm();
});

// ---------------------------------------------------------------- import / export / menu

function closeMenu() { $('#menu').open = false; }

$('#importInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = ''; // allow re-importing the same file
  closeMenu();
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) return showBanner('File is larger than 10 MB — split it and import in parts.');
  let text;
  try { text = await file.text(); } catch { return showBanner('Could not read that file.'); }
  const { objects, missing } = rowsToObjects(parseCSV(text));
  if (missing.length) return showBanner(`Import failed: missing required column(s): ${missing.join(', ')}. Expected headers like created_at, status, value, closed_at.`);
  const res = mergeRecords(state.records, objects, { tz: state.tz });
  commit(res.records);
  const parts = [`${res.added} added`, `${res.updated} updated`];
  if (res.duplicates) parts.push(`${res.duplicates} duplicate${res.duplicates > 1 ? 's' : ''} skipped`);
  if (res.stale) parts.push(`${res.stale} older version${res.stale > 1 ? 's' : ''} ignored`);
  if (res.errors.length) {
    const sample = res.errors.slice(0, 3).map((x) => `row ${x.row}: ${x.error}`).join('; ');
    showBanner(`Imported: ${parts.join(', ')}. ${res.errors.length} row(s) rejected — ${sample}${res.errors.length > 3 ? '…' : ''}. Dates without a time zone were read as ${state.tz}.`);
  } else toast(`Imported: ${parts.join(', ')}`);
});

$('#exportBtn').addEventListener('click', () => {
  closeMenu();
  const header = ['id', 'customer', 'rep', 'source', 'status', 'value', 'created_at', 'closed_at', 'updated_at'];
  const rows = [...state.records].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).map((r) => [
    r.id, r.customer, r.rep, r.source, r.status, minorToDecimalString(r.value), r.createdAt, r.closedAt || '', r.updatedAt,
  ]);
  const blob = new Blob(['﻿' + toCSV([header, ...rows])], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `sales-${dateKeyInZone(Date.now(), state.tz)}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('#demoBtn').addEventListener('click', () => {
  closeMenu();
  const res = mergeRecords(state.records, demoRecords(), { tz: 'UTC' });
  commit(res.records, res.added ? `Loaded ${res.added} demo records` : 'Demo data already loaded');
});

$('#clearBtn').addEventListener('click', () => {
  closeMenu();
  if (!state.records.length) return toast('Nothing to delete');
  if (!confirm(`Delete all ${state.records.length} records from this device? Export first if you need a copy.`)) return;
  commit([], 'All records deleted');
});

document.addEventListener('click', (e) => {
  const m = $('#menu');
  if (m.open && !m.contains(e.target)) closeMenu();
});
$('.menu-item[tabindex]').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#importInput').click(); }
});

// ---------------------------------------------------------------- filters / interactions

$('#period').addEventListener('change', (e) => {
  state.period = e.target.value;
  if (state.period === 'custom' && !state.custom) state.custom = presetRange('30d', state.tz);
  state.selectedDay = null;
  persistSettings();
  scheduleRender();
});

function onCustomDate() {
  const r = normalizeRange($('#fromDate').value, $('#toDate').value);
  if (!r) return; // keep last valid range while the user is mid-edit
  state.custom = r;
  state.selectedDay = null;
  persistSettings();
  scheduleRender();
}
$('#fromDate').addEventListener('change', onCustomDate);
$('#toDate').addEventListener('change', onCustomDate);

$('#repFilter').addEventListener('change', (e) => { state.rep = e.target.value; state.shown = PAGE; scheduleRender(); });
$('#sourceFilter').addEventListener('change', (e) => { state.source = e.target.value; state.shown = PAGE; scheduleRender(); });
$('#tz').addEventListener('change', (e) => {
  if (!isValidTimeZone(e.target.value)) return;
  state.tz = e.target.value;
  persistSettings();
  scheduleRender();
});
$('#currency').addEventListener('change', (e) => { state.currency = e.target.value; persistSettings(); scheduleRender(); });

let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.search = e.target.value; state.shown = PAGE; renderRecords(); }, 120);
});
$('#statusFilter').addEventListener('change', (e) => { state.status = e.target.value; state.shown = PAGE; renderRecords(); });
$('#moreBtn').addEventListener('click', () => { state.shown += PAGE; renderRecords(); });
$('#addBtn').addEventListener('click', () => openForm(null));

$('#records').addEventListener('click', (e) => {
  const btn = e.target.closest('.record');
  if (!btn) return;
  const rec = state.records.find((r) => r.id === btn.dataset.id);
  if (rec) openForm(rec);
});

$('.segmented').addEventListener('click', (e) => {
  const b = e.target.closest('[data-group]');
  if (!b) return;
  state.group = b.dataset.group;
  persistSettings();
  scheduleRender();
});

function selectDay(day) {
  state.selectedDay = state.selectedDay === day ? null : day;
  scheduleRender();
}
// Pick the bar from the pointer's x position rather than requiring a hit on an
// ~8px-wide bar: on a phone with 30+ days, precise taps are impossible. Dragging
// a finger across the chart scrubs through days.
let scrubbing = false;
function dayAtPointer(e) {
  const svg = $('#chart svg');
  if (!svg) return null;
  const groups = svg.querySelectorAll('[data-day]');
  const rect = svg.getBoundingClientRect();
  const i = Math.floor(((e.clientX - rect.left) / rect.width) * groups.length);
  return groups[Math.min(Math.max(i, 0), groups.length - 1)]?.dataset.day ?? null;
}
$('#chart').addEventListener('pointerdown', (e) => {
  const day = dayAtPointer(e);
  if (!day) return;
  scrubbing = e.pointerType !== 'mouse';
  selectDay(day);
});
$('#chart').addEventListener('pointermove', (e) => {
  if (!scrubbing) return;
  const day = dayAtPointer(e);
  if (day && day !== state.selectedDay) { state.selectedDay = day; scheduleRender(); }
});
['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => $('#chart').addEventListener(t, () => { scrubbing = false; }));
$('#chart').addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-day]')) {
    e.preventDefault();
    selectDay(e.target.closest('[data-day]').dataset.day);
  }
});

$('#dupeNotice').addEventListener('click', (e) => {
  const action = e.target.dataset.dupe;
  if (!action) return;
  const ids = JSON.parse(e.currentTarget.dataset.ids || '[]');
  if (action === 'dismiss') { ids.forEach((k) => state.dismissedDupes.add(k)); renderRecords(); }
  if (action === 'review') {
    const rec = state.records.find((r) => r.id === ids[0].split('|')[1]);
    if (rec) { $('#search').value = rec.customer; state.search = rec.customer; state.status = ''; $('#statusFilter').value = ''; renderRecords(); }
  }
});

// ---------------------------------------------------------------- banner / toast

function showBanner(msg) {
  const b = $('#banner');
  b.innerHTML = `${esc(msg)} <button type="button" class="btn btn-ghost" aria-label="Dismiss">Dismiss</button>`;
  b.hidden = false;
  b.querySelector('button').onclick = () => { b.hidden = true; };
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3000);
}

// ---------------------------------------------------------------- boot

function initControls() {
  $('#period').innerHTML = Object.entries(PRESETS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  $('#period').value = state.period;
  const zones = [...new Set([state.tz, browserTimeZone(), ...COMMON_ZONES])].filter(isValidTimeZone);
  $('#tz').innerHTML = zones.map((z) => `<option value="${esc(z)}">${esc(z.replace(/_/g, ' '))}${z === browserTimeZone() ? ' (this device)' : ''}</option>`).join('');
  $('#tz').value = state.tz;
  $('#currency').innerHTML = CURRENCIES.map((c) => `<option>${c}</option>`).join('');
  $('#currency').value = state.currency;
}

// "Today" changes at midnight in the reporting zone; refresh relative ranges.
let lastToday = dateKeyInZone(Date.now(), state.tz);
setInterval(() => {
  const t = dateKeyInZone(Date.now(), state.tz);
  if (t !== lastToday) { lastToday = t; scheduleRender(); }
}, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleRender(); });

initControls();
initData();
render();
