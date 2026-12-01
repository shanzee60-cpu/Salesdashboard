import { parsePrefilledLink } from './formlink.js';
import { supabase, rpc, select, write, flushOutbox, outboxItems, onOutboxChange, uuid,
  uploadReceipt, queueUpload, dropUpload, pendingUploads, signedUrl, signedUrls, uploadImage, uploadInvoicePdf,
  storeReceiptPhoto, registerReceipt } from './api.js';
import { money, moneyShort, signedMoney, parseMoney, todayKey, addDays, periodEnd, periodStart, dayLabel, longDate,
  invoiceDate, timeOf, esc, isoDow } from './util.js';
import { sha256Hex, compressImage, readReceipt, readReceiptPaddle, lastReaderError } from './receipts.js';
import { invoicePdf } from './invoice-pdf.js';
import { loadDays, summarise, insights, streak, worked } from './perf.js';
import { ring, miniRing, areaChart, bars, heatmap, funnel, capsules, spark } from './charts.js';

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');

const S = {
  user: null, me: null, org: null, products: [], prices: [], stations: [], myStations: [], inter: [],
  shift: null, sales: [], recon: null, notifications: [], cart: {}, pay: 'cash', splitCard: '',
  mode: 'sale', ocr: true,
};

// ---------------------------------------------------------------- UI helpers
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg; t.className = `toast ${kind}`; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 3500);
}
function fail(e) { toast(e?.message || String(e), 'bad'); }

function ask(message, { ok = 'Continue', danger = false, input = null } = {}) {
  return new Promise((resolve) => {
    const d = $('#ask');
    $('#askText').textContent = message;
    const field = $('#askInput');
    field.hidden = !input; field.value = ''; field.placeholder = input || '';
    $('#askOk').textContent = ok;
    $('#askOk').className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    const done = (v) => { d.close(); resolve(v); };
    $('#askOk').onclick = () => {
      if (input && !field.value.trim()) { field.focus(); return; }
      done(input ? field.value.trim() : true);
    };
    $('#askCancel').onclick = () => done(input ? null : false);
    // Enter in the text box = OK (no inline handlers: the CSP forbids them).
    $('#askForm').onsubmit = (ev) => { ev.preventDefault(); $('#askOk').click(); };
    d.oncancel = () => done(input ? null : false);
    d.showModal();
    (input ? field : $('#askOk')).focus();
  });
}

function busy(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  if (on) { btn.dataset.label = btn.textContent; btn.textContent = 'Working…'; } else if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

const isManager = () => ['manager', 'admin'].includes(S.me?.role);
const isAdmin = () => S.me?.role === 'admin';

// ---------------------------------------------------------------- data
function currentPrice(productId, stationId, date = todayKey()) {
  return S.prices.filter((p) => p.product_id === productId && p.effective_from <= date && (p.station_id === stationId || p.station_id === null))
    .sort((a, b) => (b.station_id ? 1 : 0) - (a.station_id ? 1 : 0) || b.effective_from.localeCompare(a.effective_from) || b.created_at.localeCompare(a.created_at))[0]?.price_cents ?? null;
}

// What you take home for a day: commission plus your extras (sold above price = over, discounts = under),
// following the organisation's rule for overs and shortages on invoices.
function earnings(commission, extras) {
  const x = extras ?? 0; const mode = S.org?.variance_to_commission || 'all';
  return (commission || 0) + (mode === 'all' ? x : mode === 'overs_only' ? Math.max(0, x) : 0);
}
const signedShort = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${moneyShort(Math.abs(v))}`;

async function loadBase() {
  const [me] = await select('employees', (q) => q.eq('user_id', S.user.id).eq('active', true));
  S.me = me || null;
  if (!S.me) return;
  const [org] = await select('organizations');
  S.org = org;
  [S.products, S.prices, S.stations] = await Promise.all([
    select('products', (q) => q.eq('active', true).order('sort_order')),
    select('product_prices'),
    select('stations', (q) => q.eq('active', true).order('name')),
  ]);
  const assigned = await select('employee_stations', (q) => q.eq('employee_id', S.me.id));
  S.myStations = assigned.length ? S.stations.filter((s) => assigned.some((a) => a.station_id === s.id)) : S.stations;
  await loadAvatar();
}

async function loadAvatar() {
  S.avatarUrl = S.me?.avatar_path ? await signedUrl('avatars', S.me.avatar_path, 3600).catch(() => null) : null;
  renderAvatar();
}
const initials = (name = '') => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
function avatarHtml(cls = 'avatar') {
  return S.avatarUrl ? `<img class="${cls}" src="${esc(S.avatarUrl)}" alt="">` : `<span class="${cls}">${esc(initials(S.me?.full_name))}</span>`;
}
function renderAvatar() {
  const el = $('#meAvatar');
  if (!el || !S.me) return;
  el.outerHTML = S.avatarUrl ? `<img id="meAvatar" class="avatar" src="${esc(S.avatarUrl)}" alt="">` : `<span id="meAvatar" class="avatar" aria-hidden="true">${esc(initials(S.me.full_name))}</span>`;
}

/** The day the shift screens work on: today, or a past day picked on Home to fill in late. */
const workDay = () => (S.dayKey && S.dayKey < todayKey() ? S.dayKey : todayKey());
async function setWorkDay(date) {
  const want = date && date < todayKey() ? date : null;
  if ((S.dayKey || null) === want && S.shift !== undefined) return;
  S.dayKey = want; S.eod = null; await loadShift();
}

async function loadShift() {
  const rows = await select('shifts', (q) => q.eq('employee_id', S.me.id).eq('business_date', workDay()).neq('status', 'cancelled'));
  S.shift = rows[0] || null;
  if (S.shift && S.shift.status !== 'day_off') {
    const [sales, recon] = await Promise.all([
      select('sales', (q) => q.eq('shift_id', S.shift.id).order('created_at', { ascending: false })),
      rpc('compute_reconciliation', { p_shift: S.shift.id }),
    ]);
    const ids = sales.map((s) => s.id);
    const lines = ids.length ? await select('sale_lines', (q) => q.in('sale_id', ids)) : [];
    S.sales = sales.map((s) => ({ ...s, lines: lines.filter((l) => l.sale_id === s.id) }));
    S.recon = recon;
    S.inter = await select('interactions', (q) => q.eq('shift_id', S.shift.id).is('voided_at', null).order('created_at', { ascending: false })).catch(() => []);
  } else { S.sales = []; S.recon = null; S.inter = []; }
}

async function loadNotifications() {
  S.notifications = await select('notifications', (q) => q.is('read_at', null).order('created_at', { ascending: false }).limit(20));
  const b = $('#notifBadge');
  b.textContent = S.notifications.length; b.hidden = !S.notifications.length;
}

// ---------------------------------------------------------------- shell
function setNav(route) {
  const r = { sell: 'log', close: 'home', invoices: 'profile', history: 'profile', receipts: 'profile', settings: 'profile', team: 'profile', admin: 'profile' }[route] || route;
  document.querySelectorAll('.tabbar a').forEach((a) => a.setAttribute('aria-current', a.dataset.route === r ? 'page' : 'false'));
  requestAnimationFrame(moveLens);
}
/** Slide the glass lens under the current tab. */
function moveLens() {
  const bar = document.querySelector('.tabbar'); const lens = bar?.querySelector('.lens'); const cur = bar?.querySelector('a[aria-current="page"]');
  if (!lens) return;
  if (!cur || !cur.offsetWidth) { lens.style.opacity = '0'; return; }
  lens.style.opacity = '1'; lens.style.width = `${cur.offsetWidth}px`; lens.style.transform = `translateX(${cur.offsetLeft}px)`;
}
window.addEventListener('resize', () => requestAnimationFrame(moveLens));

// Header hides while scrolling down and slides back on the way up; the tab bar tucks in slightly.
{
  let lastY = window.scrollY; let ticking = false;
  const bar = document.querySelector('.topbar'); const tabs = document.querySelector('.tabbar');
  window.addEventListener('scroll', () => {
    if (ticking) return; ticking = true;
    requestAnimationFrame(() => {
      const y = Math.max(0, window.scrollY); const dy = y - lastY;
      bar.classList.toggle('scrolled', y > 4);
      if (dy > 6 && y > 90) { bar.classList.add('hide'); tabs.classList.add('compact'); }
      else if (dy < -6 || y < 40) { bar.classList.remove('hide'); tabs.classList.remove('compact'); }
      if (Math.abs(dy) > 6) lastY = y;
      ticking = false;
    });
  }, { passive: true });
}
function showHeader() { document.querySelector('.topbar').classList.remove('hide'); document.querySelector('.tabbar').classList.remove('compact'); }

// Items fade up as they scroll into view.
const revealer = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const en of entries) if (en.isIntersecting) { en.target.classList.add('in'); revealer.unobserve(en.target); }
}, { rootMargin: '0px 0px -24px 0px' }) : null;
function reveal(root = view) {
  if (!revealer) return;
  root.querySelectorAll('.reveal-list > li').forEach((li, i) => { li.classList.add('reveal'); li.style.setProperty('--d', String(i % 8)); revealer.observe(li); });
}

// Bottom sheet: slides up, swipe down (or tap outside / Close / Esc) to dismiss.
function openSheet(html) {
  const d = $('#sheet');
  $('#sheetBody').innerHTML = `<div class="sheet-grip" aria-hidden="true"></div>${html}`;
  d.classList.remove('closing'); d.style.transform = '';
  if (!d.open) d.showModal();
  d.scrollTop = 0;
}
function closeSheet() {
  const d = $('#sheet');
  if (!d.open || d.classList.contains('closing')) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { d.close(); return; }
  d.style.transform = ''; d.classList.add('closing');
  setTimeout(() => { d.close(); d.classList.remove('closing'); }, 250);
}
{
  const d = $('#sheet');
  d.addEventListener('cancel', (e) => { e.preventDefault(); closeSheet(); });
  $('#sheetClose').addEventListener('submit', (e) => { e.preventDefault(); closeSheet(); });
  let y0 = null; let dy = 0;
  d.addEventListener('touchstart', (e) => { y0 = d.scrollTop <= 0 || e.target.closest('.sheet-grip') ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  d.addEventListener('touchmove', (e) => {
    if (y0 === null) return; dy = e.touches[0].clientY - y0;
    if (dy > 0) { d.style.transition = 'none'; d.style.transform = `translateY(${dy}px)`; }
  }, { passive: true });
  d.addEventListener('touchend', () => {
    if (y0 === null) return; d.style.transition = '';
    if (dy > 110) closeSheet(); else d.style.transform = '';
    y0 = null;
  });
}

function renderSyncState() {
  const pending = outboxItems().length;
  const el = $('#sync');
  if (!navigator.onLine) { el.textContent = pending ? `Offline · ${pending} waiting` : 'Offline'; el.className = 'sync warn'; }
  else if (pending) { el.textContent = `Syncing ${pending}…`; el.className = 'sync warn'; }
  else { el.textContent = 'Synced'; el.className = 'sync good'; }
}

async function syncNow() {
  const res = await flushOutbox();
  if (res.rejected.length) toast(`${res.rejected.length} queued change(s) were refused: ${res.rejected[0].error}`, 'bad');
  const uploads = await pendingUploads().catch(() => []);
  for (const u of uploads) {
    try { await uploadReceipt(u); await dropUpload(u.sha256); } catch (e) { if (!e.offline) { await dropUpload(u.sha256); toast(e.message, 'bad'); } break; }
  }
  renderSyncState();
  if (!res.remaining && S.me) { await loadShift().catch(() => {}); route(); }
}
window.addEventListener('online', syncNow);
window.addEventListener('offline', renderSyncState);
onOutboxChange(renderSyncState);
setInterval(() => { if (navigator.onLine && outboxItems().length) syncNow(); }, 30000);

// ---------------------------------------------------------------- auth
function renderAuth(mode = 'signin', note = '') {
  document.body.classList.add('signed-out');
  view.innerHTML = `
  <section class="auth">
    <img class="brandmark" src="icons/logo.png" alt="" width="96" height="53">
    <h1>WakaWax</h1>
    <p class="muted">${mode === 'signup' ? 'Create your account with the email your manager invited.' : mode === 'reset' ? 'We will email you a link to set a new password.' : 'Sign in to start your shift.'}</p>
    ${note ? `<p class="notice">${esc(note)}</p>` : ''}
    <form id="authForm" class="stack" novalidate>
      <label class="field">Email<input name="email" type="email" autocomplete="email" required inputmode="email"></label>
      ${mode !== 'reset' ? `<label class="field">Password<input name="password" type="password" autocomplete="${mode === 'signup' ? 'new-password' : 'current-password'}" minlength="8" required></label>` : ''}
      <button class="btn btn-primary btn-lg" type="submit">${mode === 'signup' ? 'Create account' : mode === 'reset' ? 'Send reset link' : 'Sign in'}</button>
    </form>
    <div class="auth-links">
      ${mode !== 'signin' ? '<button class="link" data-auth="signin">Sign in instead</button>' : '<button class="link" data-auth="signup">First time? Create your account</button>'}
      ${mode === 'signin' ? '<button class="link" data-auth="reset">Forgot password</button>' : ''}
    </div>
  </section>`;
  view.querySelectorAll('[data-auth]').forEach((b) => { b.onclick = () => renderAuth(b.dataset.auth); });
  $('#authForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target; const btn = f.querySelector('button');
    const email = f.email.value.trim(); const password = f.password?.value;
    if (!email || (mode !== 'reset' && (!password || password.length < 8))) return toast('Enter your email and a password of at least 8 characters', 'bad');
    busy(btn, true);
    try {
      if (mode === 'signin') {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      } else if (mode === 'signup') {
        const { data, error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: location.origin } });
        if (error) throw error;
        if (!data.session) return renderAuth('signin', 'Check your email and tap the confirmation link, then sign in here.');
      } else {
        const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${location.origin}/#set-password` });
        if (error) throw error;
        return renderAuth('signin', 'If that email has an account, a reset link is on its way.');
      }
    } catch (err) { fail(err); } finally { busy(btn, false); }
  };
}

function renderSetPassword() {
  view.innerHTML = `<section class="auth"><h1>Set a new password</h1>
    <form id="pwForm" class="stack"><label class="field">New password<input name="password" type="password" minlength="8" autocomplete="new-password" required></label>
    <button class="btn btn-primary btn-lg">Save password</button></form></section>`;
  $('#pwForm').onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await supabase.auth.updateUser({ password: e.target.password.value });
    if (error) return fail(error);
    toast('Password saved'); location.hash = '#home';
  };
}

// ---------------------------------------------------------------- HOME
const lastFloat = () => { try { return localStorage.getItem('ww.lastFloat') || ''; } catch { return ''; } };
const lastStation = () => { try { return localStorage.getItem('ww.lastStation') || ''; } catch { return ''; } };
/** Station <option>s grouped by state, so a long list (all Pearl Energy sites) stays easy to scan. */
function stationOptions(list, selected = '') {
  const groups = new Map();
  for (const s of list) { const r = s.region || 'Other'; if (!groups.has(r)) groups.set(r, []); groups.get(r).push(s); }
  const opt = (s) => `<option value="${s.id}" ${s.id === selected ? 'selected' : ''}>${esc(s.name)}</option>`;
  if (groups.size < 2) return list.map(opt).join('');
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([r, ss]) => `<optgroup label="${esc(r)}">${ss.map(opt).join('')}</optgroup>`).join('');
}
// ---- nearest station from the phone's location (used only on this device, never stored)
const toRad = (d) => (d * Math.PI) / 180;
function distanceKm(a, b) {
  const h = Math.sin(toRad(b.lat - a.lat) / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(toRad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
const kmLabel = (km) => (km < 1 ? `${Math.round(km * 1000)} m` : km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`);
function getPosition() {
  if (S.pos && Date.now() - S.pos.at < 5 * 60 * 1000) return Promise.resolve(S.pos);
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('unsupported'));
    navigator.geolocation.getCurrentPosition((p) => { S.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, at: Date.now() }; resolve(S.pos); },
      reject, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  });
}
// ---- servos on the map (OpenStreetMap via Photon): finds any brand near you, even ones not saved yet.
// Sends the phone's position to photon.komoot.io (the owner agreed to this).
const STATE_CODES = { 'New South Wales': 'NSW', Queensland: 'QLD', Victoria: 'VIC', 'South Australia': 'SA', 'Australian Capital Territory': 'ACT',
  'Western Australia': 'WA', Tasmania: 'TAS', 'Northern Territory': 'NT' };
async function nearbyServos(here) {
  const key = `${here.lat.toFixed(3)},${here.lng.toFixed(3)}`;
  if (S.osm?.key === key) return S.osm.list;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await fetch(`https://photon.komoot.io/reverse?lat=${here.lat}&lon=${here.lng}&radius=3&osm_tag=amenity:fuel&limit=15`, { signal: ctl.signal });
    if (!res.ok) return [];
    const data = await res.json();
    const seen = new Map();
    const list = (data.features || []).map((f) => {
      const p = f.properties || {}; const [lng, lat] = f.geometry.coordinates;
      const brand = (p.name || 'Servo').trim(); const suburb = p.district || p.locality || p.city || '';
      let name = suburb && !brand.toLowerCase().includes(suburb.toLowerCase()) ? `${brand} ${suburb}` : brand;
      if (seen.has(name.toLowerCase()) && p.street) name = `${name} (${p.street})`;
      seen.set(name.toLowerCase(), true);
      return { name, lat, lng, region: STATE_CODES[p.state] || null, address: [p.housenumber, p.street, suburb].filter(Boolean).join(' ') || null, km: distanceKm(here, { lat, lng }) };
    }).sort((x, y) => x.km - y.km);
    S.osm = { key, list };
    return list;
  } catch { return []; } finally { clearTimeout(t); }
}
/** Map servos that aren't already saved (nothing saved within 150 m of them). */
const unsaved = (list) => list.filter((o) => !S.stations.some((s) => s.lat != null && distanceKm(o, s) < 0.15));
/** Save a map servo as a station (idempotent by name) and return its id. */
async function saveMapServo(o) {
  const id = await rpc('add_station', { p_name: o.name, p_region: o.region, p_address: o.address, p_lat: o.lat, p_lng: o.lng });
  await loadBase();
  return id;
}

/** Put the closest servos at the top of the picker and select the one you're at: saved ones first, otherwise one from the map. */
async function locateStations(form) {
  const note = $('#geoNote'); const sel = form.station;
  if (!note) return;
  note.innerHTML = '<span class="geo-dot"></span>Finding the servo you\'re at…';
  try {
    const here = await getPosition();
    if (!document.body.contains(sel)) return; // screen changed meanwhile
    const near = S.myStations.filter((s) => s.lat != null).map((s) => ({ s, km: distanceKm(here, s) })).sort((a, b) => a.km - b.km);
    let fresh = [];
    if (!near.length || near[0].km > 0.25) fresh = unsaved(await nearbyServos(here)).filter((o) => o.km <= 3).slice(0, 5);
    if (!document.body.contains(sel)) return;
    const pickMap = fresh.length && fresh[0].km <= 0.3 && (!near.length || fresh[0].km < near[0].km);
    const top = near.slice(0, 5); const nearIds = new Set(top.map((x) => x.s.id));
    S.osmChoices = fresh;
    sel.innerHTML = `<optgroup label="Nearby">${top.map((x, i) => `<option value="${x.s.id}" ${i === 0 && !pickMap ? 'selected' : ''}>${esc(x.s.name)} · ${kmLabel(x.km)}</option>`).join('')}</optgroup>
      ${fresh.length ? `<optgroup label="On the map (saved when you start)">${fresh.map((o, i) => `<option value="map:${i}" ${i === 0 && pickMap ? 'selected' : ''}>${esc(o.name)} · ${kmLabel(o.km)}</option>`).join('')}</optgroup>` : ''}
      ${stationOptions(S.myStations.filter((s) => !nearIds.has(s.id)))}`;
    const n = top[0];
    if (pickMap) note.innerHTML = `<span class="geo-dot on"></span>You're at <strong>${esc(fresh[0].name)}</strong> (${kmLabel(fresh[0].km)}). It'll be saved for next time.`;
    else if (n && n.km <= 2) note.innerHTML = `<span class="geo-dot on"></span>You're at <strong>${esc(n.s.name)}</strong> (${kmLabel(n.km)})`;
    else if (n) note.innerHTML = `<span class="geo-dot on"></span>Nearest saved servo: <strong>${esc(n.s.name)}</strong>, ${kmLabel(n.km)} away. Working somewhere else? <button type="button" class="link inline" data-action="add-station">Add this servo</button>`;
    else note.innerHTML = 'No servos found near you. <button type="button" class="link inline" data-action="add-station">Add this servo</button>';
    sel.classList.add('flash');
  } catch (e) {
    if (!document.body.contains(note)) return;
    note.innerHTML = e?.code === 1
      ? 'Location is off for this app, so your last station is selected. <button type="button" class="link inline" data-action="geo-retry">Try again</button>'
      : 'Couldn\'t get your location. <button type="button" class="link inline" data-action="geo-retry">Try again</button>';
  }
}

const STATES = ['NSW', 'QLD', 'VIC', 'SA', 'ACT', 'WA', 'TAS', 'NT'];
const BRANDS = ['Ampol', 'BP', 'Shell', '7-Eleven', 'Mobil', 'Caltex', 'United', 'Metro', 'Liberty', 'Pearl Energy', 'Coles Express', 'EG'];
/** Add any servo (any brand) where you are now, so it's picked automatically next time. */
async function addStationSheet() {
  let here = null;
  try { here = await getPosition(); } catch { /* saved without a location */ }
  const nearest = here ? S.stations.filter((s) => s.lat != null).map((s) => ({ s, km: distanceKm(here, s) })).sort((a, b) => a.km - b.km)[0] : null;
  const region = nearest?.s.region || S.stations.find((s) => s.id === lastStation())?.region || 'NSW';
  const mapNear = here ? unsaved(await nearbyServos(here)).slice(0, 6) : [];
  S.osmChoices = mapNear;
  openSheet(`<h2>Add a servo</h2>
    <p class="muted small" style="margin:-6px 0 0">Any brand. Everyone in your team will see it in their list.</p>
    ${mapNear.length ? `<h3>Near you</h3><ul class="list map-list">${mapNear.map((o, i) => `<li class="sale" role="button" tabindex="0" data-map="${i}"><div><strong>${esc(o.name)}</strong><span class="muted small">${esc(o.address || '')}</span></div><span class="chip">${kmLabel(o.km)}</span></li>`).join('')}</ul>
      <h3>Or type it in</h3>` : ''}
    <form id="stationForm" class="stack" autocomplete="off">
      <div class="brand-chips" role="group" aria-label="Brand">${BRANDS.map((b) => `<button type="button" class="chip-btn" data-brand="${esc(b)}">${esc(b)}</button>`).join('')}</div>
      <label class="field">Servo name<input name="name" required minlength="3" maxlength="80" placeholder="e.g. Ampol Rouse Hill"></label>
      <div class="row-2"><label class="field">State<select name="region">${STATES.map((r) => `<option ${r === region ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
        <label class="field">Suburb or address<input name="address" placeholder="Optional"></label></div>
      <p class="notice small">${here ? `📍 Your current location will be saved with it (accurate to about ${Math.max(5, Math.round(here.acc || 0))} m), so the app picks it automatically when you're here.`
        : 'Location is off, so it will be saved without one. You can still pick it from the list.'}</p>
      <button class="btn btn-primary btn-lg">Save servo</button>
    </form>`);
  const f = $('#stationForm');
  document.querySelectorAll('#sheetBody [data-map]').forEach((li) => { li.onclick = async () => {
    try { const o = mapNear[+li.dataset.map]; const id = await saveMapServo(o); try { localStorage.setItem('ww.lastStation', id); } catch { /* private mode */ }
      if (S.eod && S.shift?.status === 'open') { S.eod.station = id; S.eod.confirmed = true; }
      closeSheet(); toast(`${o.name} added`, 'good'); route(); } catch (err) { fail(err); } }; });
  f.querySelectorAll('[data-brand]').forEach((b) => { b.onclick = () => {
    const cur = f.name.value.replace(new RegExp(`^(${BRANDS.map((x) => x.replace(/[-]/g, '\\-')).join('|')})\\s*`, 'i'), '');
    f.name.value = `${b.dataset.brand} ${cur}`.trimEnd() + (cur ? '' : ' ');
    f.querySelectorAll('[data-brand]').forEach((x) => x.classList.toggle('on', x === b));
    f.name.focus();
  }; });
  f.onsubmit = async (e) => {
    e.preventDefault();
    const name = f.name.value.trim();
    if (name.length < 3 || BRANDS.some((b) => b.toLowerCase() === name.toLowerCase())) { toast('Add the suburb too, e.g. "Ampol Rouse Hill"', 'bad'); f.name.focus(); return; }
    const btn = f.querySelector('.btn-primary'); busy(btn, true);
    try {
      const id = await rpc('add_station', { p_name: name, p_region: f.region.value, p_address: f.address.value || null, p_lat: here?.lat ?? null, p_lng: here?.lng ?? null });
      try { localStorage.setItem('ww.lastStation', id); } catch { /* private mode */ }
      await loadBase(); closeSheet(); toast(`${name} added`, 'good');
      if (!(location.hash.slice(1) || 'home').startsWith('home')) location.hash = '#home'; else renderHome();
    } catch (err) { fail(err); } finally { busy(btn, false); }
  };
}

function kpi(label, value, sub = '') { return `<div class="kpi"><span class="kpi-label">${label}</span><strong class="kpi-value">${value}</strong>${sub ? `<span class="kpi-sub">${sub}</span>` : ''}</div>`; }

// ---------------------------------------------------------------- icons (one stroke family, 24px grid)
const ICON = {
  home: '<svg viewBox="0 0 24 24"><path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z"/></svg>',
  chart: '<svg viewBox="0 0 24 24"><path d="M5 20V11M12 20V5M19 20v-6"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  spark: '<svg viewBox="0 0 24 24"><path d="M12 3.5c.6 4.3 2.2 5.9 6.5 6.5-4.3.6-5.9 2.2-6.5 6.5-.6-4.3-2.2-5.9-6.5-6.5 4.3-.6 5.9-2.2 6.5-6.5Z"/><path d="M18.5 16.5c.2 1.4.8 2 2.2 2.2-1.4.2-2 .8-2.2 2.2-.2-1.4-.8-2-2.2-2.2 1.4-.2 2-.8 2.2-2.2Z"/></svg>',
  user: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c.8-3.4 3.6-5.2 7-5.2s6.2 1.8 7 5.2"/></svg>',
  doc: '<svg viewBox="0 0 24 24"><path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20z"/><path d="M14 3.5V8h4M10 12.5h5M10 16h5"/></svg>',
  clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 8v4.5l3 1.8"/></svg>',
  receipt: '<svg viewBox="0 0 24 24"><path d="M6.5 3.5h11V20l-2.75-1.6L12 20l-2.75-1.6L6.5 20z"/><path d="M9.5 8.5h5M9.5 12h5"/></svg>',
  team: '<svg viewBox="0 0 24 24"><circle cx="9" cy="9" r="3"/><path d="M3.5 19c.6-2.8 2.8-4.3 5.5-4.3s4.9 1.5 5.5 4.3"/><path d="M15.5 6.2a3 3 0 1 1 0 5.6M17.5 14.9c1.6.6 2.7 2 3 4.1"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6 18 18M6 18l1.4-1.4M16.6 7.4 18 6"/></svg>',
  target: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".8"/></svg>',
  pin: '<svg viewBox="0 0 24 24"><path d="M12 20.5s6-5.3 6-10.2A6 6 0 0 0 6 10.3c0 4.9 6 10.2 6 10.2Z"/><circle cx="12" cy="10.3" r="2.2"/></svg>',
  out: '<svg viewBox="0 0 24 24"><path d="M14 4.5h4.5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H14M10 8l-4 4 4 4M6 12h9"/></svg>',
  arrow: '<svg viewBox="0 0 24 24"><path d="M7 17 17 7M9 7h8v8"/></svg>',
  card: '<svg viewBox="0 0 24 24"><rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="M3.5 10h17"/></svg>',
};
const icon = (n) => `<span class="icon" aria-hidden="true">${ICON[n]}</span>`;
const targets = () => ({ day: S.me?.target_day || null, week: S.me?.target_week || null, month: S.me?.target_month || null });
const DOW = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const hourName = (h) => `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}`;
const greeting = () => { const h = Number(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', hour: 'numeric', hourCycle: 'h23' }).format(new Date())); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; };
const pctTxt = (x) => `${Math.round(x * 100)}%`;
function delta(cur, base, unit = '') {
  if (base == null || !Number.isFinite(base) || base === 0) return '';
  const d = (cur - base) / base; if (Math.abs(d) < 0.005) return '<span class="delta">level</span>';
  return `<span class="delta ${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${Math.round(Math.abs(d) * 100)}%${unit}</span>`;
}
async function loadRecentDays(daysBack = 70, from = null) {
  const live = S.shift?.status === 'open' && S.recon ? { ...S.recon, shift_id: S.shift.id } : null;
  const start = addDays(todayKey(), -daysBack);
  S.days = await loadDays({ employeeId: S.me.id, from: from && from < start ? from : start, to: todayKey(), products: S.products, live });
  return S.days;
}

// ---------------------------------------------------------------- HOME (performance cockpit)
async function renderHome(selDate) {
  const today = todayKey();
  if (selDate) S.homeDay = selDate;
  if (!S.homeDay || S.homeDay > today) S.homeDay = today;
  const sel = S.homeDay; const isToday = sel === today;
  await setWorkDay(sel);
  const days = await loadRecentDays(70, addDays(periodStart(periodEnd(sel, S.org.week_start_dow, S.org.week_length_days), S.org.week_start_dow), 0));
  const T = targets();
  const d = days.get(sel) || null;
  const sh = S.shift || null; // the selected day's shift (today or a past day being filled in)
  const recent = [...days.values()].filter((x) => worked(x) && x.date < today && x.date >= addDays(today, -30));
  const avg = summarise(recent);
  const ringMax = T.day || null;
  const bottles = d ? d.bottles : 0;
  const wkStart = periodStart(periodEnd(sel, S.org.week_start_dow, S.org.week_length_days), S.org.week_start_dow);
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(wkStart, i));
  const thisWeek = weekDays.includes(today);
  const scale = T.day || Math.max(1, ...[...days.values()].map((x) => x.bottles));
  const st = S.stations.find((s) => s.id === (sh?.station_id || d?.station_id));
  const first = (S.me.full_name || '').split(' ')[0];
  const str = streak(days, today);

  // hero ring
  const ringPct = ringMax ? bottles / ringMax : (avg.perDay ? bottles / (avg.perDay * 1.25) : 0);
  const ringVal = ringMax ? `${bottles}<small>/${ringMax}</small>` : String(bottles);
  const ringSub = ringMax ? (bottles >= ringMax ? `Target reached · +${bottles - ringMax}` : `${pctTxt(bottles / ringMax)} of daily target`) : (avg.days ? `${avg.perDay.toFixed(1)} is your daily average` : 'bottles sold');
  const revenue = d ? (d.taken ?? d.value) : 0;
  const ringFoot = `<span class="ring-sub faint">${moneyShort(revenue)} ${d?.taken != null ? 'taken' : 'in product value'}</span>`;
  let heroBody = '';
  if (isToday && !sh) {
    heroBody = `<h2 class="sr">Start today's shift</h2>
      <form id="startForm" class="stack">
        <label class="field">Servo<select name="station" required>
          ${S.myStations.length ? stationOptions(S.myStations, lastStation()) : '<option value="">No stations set up yet</option>'}
        </select></label>
        <p id="geoNote" class="geo-note" aria-live="polite"></p>
        <div class="row-2"><label class="field">Float<input name="float" inputmode="decimal" placeholder="0.00" autocomplete="off" value="${esc(lastFloat())}"></label>
          <div style="display:grid;align-items:end"><button class="btn btn-primary btn-lg">Start shift</button></div></div>
      </form>
      <div class="row-between"><button type="button" class="link add-servo" data-action="add-station">Servo not listed?</button><button class="link" data-action="day-off">Day off today</button></div>`;
  } else if (sh?.status === 'day_off') {
    heroBody = `<p class="target-set">Day off</p><button class="btn" data-action="delete-shift" data-id="${sh.id}" data-what="day off">${isToday ? 'Working after all? Undo day off' : 'I worked this day: undo day off'}</button>`;
  } else if (sh) {
    heroBody = `<div class="hero-meta">
        <div class="meta"><span>${sh.status === 'open' ? 'Started' : 'Worked'}</span><strong>${sh.legacy ? longDate(sel).slice(0, 10) : timeOf(sh.opened_at)}${sh.status === 'closed' && !sh.legacy && sh.closed_at ? ` – ${timeOf(sh.closed_at)}` : ''}</strong></div>
        <a class="meta-link" href="#${sh.status === 'open' ? 'close' : 'history'}" aria-label="Details">${ICON.arrow}</a>
        <div class="meta right"><span>Servo</span><strong>${esc(st?.name || (sh.legacy ? 'Imported day' : 'Not set'))}</strong></div>
      </div>
      ${sh.status === 'open' ? `<button class="link" style="justify-self:center" data-action="delete-shift" data-id="${sh.id}" data-what="shift">${isToday ? 'Started by mistake? Delete this shift' : 'Delete this day'}</button>`
        : sh.status === 'closed' && isToday ? '<a class="btn btn-xl" href="#close">Day summary &amp; paperwork</a>'
        : sh.status === 'closed' && !sh.legacy && isManager() ? `<button class="link" style="justify-self:center" data-action="reopen-day" data-id="${sh.id}">Something wrong? Reopen to edit</button>` : ''}`;
  } else {
    heroBody = `<h2 class="sr">Fill in ${longDate(sel)}</h2>
      <p class="target-set">Nothing recorded for ${dayLabel(sel)}</p>
      <form id="pastForm" class="stack">
        <label class="field">Where did you work?<select name="station" required>
          ${S.myStations.length ? stationOptions(S.myStations, lastStation()) : '<option value="">No stations set up yet</option>'}</select></label>
        <button class="btn btn-primary btn-lg">Fill in this day</button>
      </form>
      <div class="row-between"><button type="button" class="link add-servo" data-action="add-station">Servo not listed?</button><button class="link" data-action="day-off" data-date="${sel}">It was a day off</button></div>`;
  }
  if (!T.day && sh) heroBody += '<button class="link" style="justify-self:center" data-action="set-targets">Set a daily target</button>';

  // day summary (closed or past days); the open day shows its paperwork instead
  const m = d && worked(d) ? d : null;
  const summary = m && sh?.status !== 'open' ? `<section class="card"><div class="row-between"><h2>Day summary</h2><span class="faint small">${isToday ? 'Today' : dayLabel(sel)}</span></div>
      <div class="compare"><div><span class="c-label">Taken</span><span class="c-value">${m.taken != null ? moneyShort(m.taken) : '—'}</span></div>
        <div><span class="c-label">Extras</span><span class="c-value ${m.extras > 0 ? 'up' : m.extras < 0 ? 'down' : ''}">${m.extras != null ? signedShort(m.extras) : '—'}</span></div>
        <div><span class="c-label">You earned</span><span class="c-value up">${moneyShort(earnings(m.commission, m.extras))}</span></div></div>
      <p class="faint small">Commission ${moneyShort(m.commission)}${m.extras ? ` ${m.extras > 0 ? '+' : '−'} extras ${moneyShort(Math.abs(m.extras))}` : ''}</p>
      <p class="faint small">${S.products.map((p) => `${m.units[p.code] || 0} ${esc(p.name)}`).join(' · ')} · product value ${moneyShort(m.value)}${avg.takenDays && m.taken != null ? ` · ${delta(m.taken, avg.taken / avg.takenDays)} vs 30-day avg` : ''}</p>
      ${isToday && sh?.status === 'closed' ? '<a class="btn" href="#close">Paperwork &amp; Google Form</a>' : ''}</section>` : '';

  const top = insights({ days, today, targets: T, stationName: (id) => S.stations.find((s) => s.id === id)?.name || 'Unknown' })[0];
  const notes = S.notifications.map((n) => `<li class="notif"><div><strong>${esc(n.title)}</strong>${n.body ? `<span class="muted small">${esc(n.body)}</span>` : ''}</div>
    <div class="notif-actions">${n.link ? `<a class="btn btn-sm" href="${esc(n.link)}">Open</a>` : ''}<button class="btn btn-sm btn-ghost" data-action="read-notif" data-id="${n.id}">Dismiss</button></div></li>`).join('');

  view.innerHTML = `
    <div class="hello"><div><h1>${greeting()}, ${esc(first)}</h1><p>${isToday ? longDate(today) : `Viewing ${longDate(sel)}`}</p></div>
      ${str >= 2 ? `<span class="chip good">${str}-day streak</span>` : ''}</div>
    <div class="date-bar">
      <button class="round" data-action="home-week" data-step="-7" aria-label="Previous week">‹</button>
      <label class="date-pick"><span class="sr">Go to a date</span><input type="date" id="homeDate" value="${sel}" max="${today}"></label>
      ${thisWeek ? '<span class="round ghost" aria-hidden="true"></span>' : '<button class="round" data-action="home-week" data-step="7" aria-label="Next week">›</button>'}
      ${isToday ? '' : '<button class="btn btn-sm" data-action="home-day" data-date="' + today + '">Today</button>'}
    </div>
    <nav class="week" aria-label="Week of ${longDate(wkStart)}">${weekDays.map((k, i) => { const x = days.get(k); const p = x && worked(x) ? x.bottles / scale : 0;
      return `<button class="wd ${k === sel ? 'sel' : ''} ${k === today ? 'today' : ''} ${k > today ? 'future' : ''}" data-action="home-day" data-date="${k}" aria-label="${longDate(k)}${x ? `, ${x.bottles} bottles` : ''}" ${k === sel ? 'aria-current="date"' : ''}>
        <span>${DOW[i]}</span><span class="wd-ring">${miniRing(x?.status === 'day_off' ? 0 : p)}<span class="wd-num">${Number(k.slice(8))}</span></span></button>`; }).join('')}</nav>
    <section class="card hero hero-card" aria-label="Today's progress">
      ${ring({ pct: ringPct, label: ringMax ? 'Bottles vs target' : 'Bottles sold', value: ringVal, sub: ringSub, foot: ringFoot })}
      ${!ringMax && bottles && avg.days ? '' : ''}
      ${heroBody}
    </section>
    ${top && isToday ? `<a class="insight-hero ${top.tone}" href="#insights" style="text-decoration:none;color:inherit"><span class="ih-mark"></span><div><strong>${esc(top.title)}</strong><p>${esc(top.body)}</p></div></a>` : ''}
    ${notes ? `<section class="card"><h2>Needs attention</h2><ul class="list">${notes}</ul></section>` : ''}
    ${sh?.status === 'open' ? '<div id="paper" class="paper"></div>' : summary}
    <div class="shortcuts"><a class="shortcut" href="#invoices">${icon('doc')}<span>Invoices</span></a><a class="shortcut" href="#history">${icon('clock')}<span>History</span></a><a class="shortcut" href="#receipts">${icon('receipt')}<span>Receipts</span></a></div>`;

  if (sh?.status === 'open') await renderClose();
  const hd = $('#homeDate'); if (hd) hd.onchange = () => { if (hd.value) renderHome(hd.value > today ? today : hd.value); };
  const pf = $('#pastForm');
  if (pf) pf.onsubmit = async (e) => {
    e.preventDefault(); const btn = pf.querySelector('button.btn-primary'); busy(btn, true);
    try {
      await rpc('start_shift', { p_station: pf.station.value || null, p_business_date: sel, p_opening_float_cents: 0 });
      S.eod = null; await loadShift(); await renderHome(sel); $('#paper')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) { fail(err); } finally { busy(btn, false); }
  };
  const f = $('#startForm');
  if (f) locateStations(f);
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button.btn-primary');
    const flt = f.float.value.trim() ? parseMoney(f.float.value) : 0;
    if (flt === null) return toast('Float must be an amount like 50 or 50.00', 'bad');
    busy(btn, true);
    try {
      if (f.station.value.startsWith('map:')) { const o = S.osmChoices[+f.station.value.slice(4)]; const sid = await saveMapServo(o); f.station.innerHTML = `<option value="${sid}" selected>${esc(o.name)}</option>`; }
      try { localStorage.setItem('ww.lastStation', f.station.value); localStorage.setItem('ww.lastFloat', f.float.value.trim()); } catch { /* private mode */ }
      await rpc('start_shift', { p_station: f.station.value || null, p_opening_float_cents: flt }); await loadShift(); toast('Shift started. Log as you go; End of day when you finish.', 'good'); route();
    } catch (err) { fail(err); } finally { busy(btn, false); }
  };
}

// ---------------------------------------------------------------- LOG (fast capture while working)
async function renderLog() {
  if (!S.shift || S.shift.status !== 'open') {
    view.innerHTML = `<div class="hello"><div><h1>Log</h1><p>Record approaches, demos and sales as they happen.</p></div></div>
      <section class="card feature"><h2>${S.shift?.status === 'closed' ? 'Today is closed' : 'No shift running'}</h2>
      <p class="muted">${S.shift?.status === 'closed' ? 'Your shift is closed. Ask a manager to reopen it if something is missing.' : 'Start your shift on Home first; the servo is picked from your location.'}</p>
      <a class="btn btn-primary btn-lg" href="#home">Go to Home</a></section>`;
    return;
  }
  const st = S.stations.find((s) => s.id === S.shift.station_id);
  const live = (k) => S.inter.filter((i) => i.kind === k && !i.voided_at).length + outboxItems().filter((i) => i.fn === 'log_interaction' && i.args.p_shift === S.shift.id && i.args.p_kind === k).length;
  view.innerHTML = `
    <div class="hello"><div><h1>Log</h1><p>${esc(st?.name || 'On shift')} · since ${timeOf(S.shift.opened_at)}</p></div><a class="btn btn-sm" href="#close">End of day</a></div>
    <div class="log-actions">
      <button class="log-btn" data-action="log-int" data-kind="approach"><span>Approached</span><span class="lb-count" id="cntApproach">${live('approach')}</span><span class="lb-hint">Tap for every person you talk to</span></button>
      <button class="log-btn" data-action="log-int" data-kind="demo"><span>Demo given</span><span class="lb-count" id="cntDemo">${live('demo')}</span><span class="lb-hint">Showed the product working</span></button>
    </div>
    <div class="section-head"><h2>Sale</h2><span class="faint small">${S.sales.filter((s) => !s.voided_at && s.kind === 'sale').length} today</span></div>
    <div id="sellArea" class="sell-area"></div>`;
  renderSell();
}

async function logInteraction(kind, btn) {
  const args = { p_shift: S.shift.id, p_client_id: uuid(), p_kind: kind };
  btn.classList.remove('flash'); void btn.offsetWidth; btn.classList.add('flash');
  if (navigator.vibrate) navigator.vibrate(8);
  const el = $(kind === 'approach' ? '#cntApproach' : '#cntDemo'); if (el) { el.textContent = String(+el.textContent + 1); el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
  try {
    const res = await write('log_interaction', args);
    if (res.status === 'saved') S.inter.unshift({ id: res.data, kind, created_at: new Date().toISOString(), voided_at: null });
    toast(`${kind === 'approach' ? 'Approach' : 'Demo'} logged`, 'good');
    renderSell();
  } catch (err) { fail(err); if (el) el.textContent = String(Math.max(0, +el.textContent - 1)); }
}

function shiftStatsHtml() {
  const r = S.recon;
  return `${S.products.map((p) => kpi(esc(p.name), r?.units?.[p.code] ?? 0)).join('')}${kpi('Sales today', money(r?.expected_cents ?? 0))}${kpi('Earned today', money(earnings(r?.commission_cents ?? 0, r?.variance_cents)), 'commission + extras')}`;
}

function reconSummary(r) {
  if (!r) return '';
  const v = r.variance_cents;
  return `<dl class="recon">
    <dt>Sales (expected)</dt><dd>${money(r.expected_cents)}</dd>
    <dt>Card (verified)</dt><dd>${money(r.card_cents)}</dd>
    ${r.other_cents ? `<dt>Other payments</dt><dd>${money(r.other_cents)}</dd>` : ''}
    <dt>Cash taken</dt><dd>${r.cash_sales_cents === null ? '<span class="muted">count needed</span>' : money(r.cash_sales_cents)}</dd>
    <dt>Extras (over / under)</dt><dd class="${v > 0 ? 'up' : v < 0 ? 'down' : ''}">${v === null ? '—' : v === 0 ? 'None' : signedMoney(v)}</dd>
    <dt>Commission</dt><dd>${money(r.commission_cents)}</dd>
    <dt class="strong">You earned</dt><dd class="strong">${money(earnings(r.commission_cents, v))}</dd>
  </dl>
  ${(r.flags || []).filter((f) => f.code !== 'large_variance').map((f) => `<p class="flag ${f.level}">${esc(f.message)}</p>`).join('')}`;
}

// ---------------------------------------------------------------- SELL
function cartTotal() {
  return S.products.reduce((t, p) => t + (S.cart[p.id] || 0) * (currentPrice(p.id, S.shift?.station_id) || 0), 0);
}

/** The sale panel on the Log tab. Re-renders only its own area. */
function renderSell() {
  const area = $('#sellArea');
  if (!area) return;
  if (!S.shift || S.shift.status !== 'open') { area.innerHTML = ''; return; }
  const aggregate = S.shift.entry_mode === 'aggregate';
  const pending = outboxItems().filter((i) => i.args.p_shift === S.shift.id && i.fn === 'record_sale');
  const total = cartTotal();
  const rows = S.products.map((p) => {
    const price = currentPrice(p.id, S.shift.station_id); const q = S.cart[p.id] || 0;
    return `<div class="product-row ${q ? 'on' : ''}">
      <button class="pr-name" data-action="add" data-id="${p.id}" ${price === null ? 'disabled' : ''} style="all:unset;display:grid;gap:2px;cursor:pointer;flex:1">
        <strong>${esc(p.name)}</strong><span>${price === null ? 'No price set' : money(price)}</span></button>
      <div class="counter-ctl"><button class="round" data-action="dec" data-id="${p.id}" aria-label="One less ${esc(p.name)}">−</button>
        <button class="counter-val qty" data-action="qty" data-id="${p.id}" aria-label="Type a quantity for ${esc(p.name)}">${q}</button>
        <button class="round" data-action="add" data-id="${p.id}" aria-label="One more ${esc(p.name)}">+</button></div></div>`;
  }).join('');
  const nameOf = (l) => S.products.find((p) => p.id === l.product_id || p.code === l.code)?.name || '?';
  const items = [
    ...pending.map((i) => ({ t: 'sale', pending: true, created_at: i.queuedAt, kind: i.args.p_kind, lines: i.args.p_lines, total: null })),
    ...S.sales.slice(0, 30).map((s) => ({ t: 'sale', ...s, total: s.lines.reduce((a, l) => a + l.qty * l.unit_price_cents - l.discount_cents, 0) * (s.kind === 'refund' ? -1 : 1) })),
    ...S.inter.filter((i) => !i.voided_at).slice(0, 30).map((i) => ({ t: 'int', ...i })),
  ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 30);
  area.innerHTML = `
    ${aggregate ? `<p class="notice">Today's totals were saved at End of day. Undo that total below to record individual sales.</p>` : ''}
    <section class="card sell">
      <div class="seg" role="radiogroup" aria-label="Type">
        <button role="radio" aria-checked="${S.mode === 'sale'}" data-action="mode" data-mode="sale">Sale</button>
        <button role="radio" aria-checked="${S.mode === 'refund'}" data-action="mode" data-mode="refund">Refund</button>
      </div>
      <div class="counters">${rows}</div>
      ${S.mode === 'sale' ? `
      <div class="seg pay" role="radiogroup" aria-label="Payment">
        <button role="radio" aria-checked="${S.pay === 'cash'}" data-action="pay" data-pay="cash">Cash</button>
        <button role="radio" aria-checked="${S.pay === 'card'}" data-action="pay" data-pay="card">Card</button>
        <button role="radio" aria-checked="${S.pay === 'split'}" data-action="pay" data-pay="split">Split</button>
      </div>
      ${S.pay === 'split' ? `<label class="field">Card part<input id="splitCard" inputmode="decimal" value="${esc(S.splitCard)}" placeholder="0.00"></label><p class="muted small" id="splitHint"></p>` : ''}
      <details class="discount"><summary>Discount</summary>
        <div class="row-2"><label class="field">Amount off<input id="discAmt" inputmode="decimal" placeholder="0.00"></label>
        <label class="field">Reason<input id="discWhy" placeholder="e.g. bundle deal"></label></div></details>` : ''}
      <button class="btn btn-accent btn-xl" data-action="record" ${total ? '' : 'disabled'}>${S.mode === 'refund' ? 'Refund' : 'Record sale'} ${total ? money(total) : ''}</button>
    </section>
    <section class="card"><div class="row-between"><h2>Today</h2><span class="faint small">${S.sales.filter((s) => !s.voided_at).length} sales · ${S.inter.filter((i) => !i.voided_at).length} interactions</span></div>
      <ul class="list">${items.map((s) => s.t === 'int' ? `<li class="sale"><div><strong>${s.kind === 'approach' ? 'Approached' : 'Demo given'}</strong><span class="faint small">${timeOf(s.created_at)}</span></div>
          <div class="sale-right"><button class="btn btn-sm btn-ghost" data-action="undo-int" data-id="${s.id}">Undo</button></div></li>`
        : `<li class="sale ${s.voided_at ? 'void' : ''}">
        <div><strong>${(s.lines || []).map((l) => `${l.qty} × ${esc(nameOf(l))}`).join(', ')}</strong>
        <span class="faint small">${timeOf(s.created_at)}${s.kind !== 'sale' ? ` · ${s.kind === 'refund' ? 'Refund' : 'Day total'}` : ''}${s.claimed_card_cents ? ' · card' : s.claimed_cash_cents ? ' · cash' : ''}${s.voided_at ? ` · undone: ${esc(s.void_reason)}` : ''}</span></div>
        <div class="sale-right">${s.pending ? '<span class="chip warn">Not synced</span>' : `<span>${money(s.total)}</span>`}
        ${!s.pending && !s.voided_at ? `<button class="btn btn-sm btn-ghost" data-action="void" data-id="${s.id}">Undo</button>` : ''}</div></li>`).join('') || '<li class="empty">Nothing logged yet today.</li>'}</ul></section>`;
  const split = $('#splitCard');
  if (split) {
    const hint = () => { const c = parseMoney(split.value); $('#splitHint').textContent = c === null ? 'Enter the amount paid by card' : c > total ? 'Card part is more than the total' : `Cash part: ${money(total - c)}`; S.splitCard = split.value; };
    split.oninput = hint; hint();
  }
}

async function recordSale(btn) {
  const lines = S.products.filter((p) => S.cart[p.id] > 0).map((p) => ({ product_id: p.id, qty: S.cart[p.id] }));
  if (!lines.length) return;
  const total = cartTotal();
  let card = 0, cash = 0, discount = 0, reason = null;
  if (S.mode === 'sale') {
    const dAmt = $('#discAmt')?.value.trim();
    if (dAmt) {
      discount = parseMoney(dAmt); reason = $('#discWhy').value.trim();
      if (discount === null || discount > total) return toast('Discount must be an amount up to the sale total', 'bad');
      if (!reason) return toast('A discount needs a reason', 'bad');
      lines[0].discount_cents = Math.min(discount, lines[0].qty * currentPrice(lines[0].product_id, S.shift.station_id));
      if (lines[0].discount_cents < discount) return toast('Put the discount on a single product line', 'bad');
    }
    const net = total - discount;
    if (S.pay === 'cash') cash = net; else if (S.pay === 'card') card = net;
    else { card = parseMoney($('#splitCard').value); if (card === null || card > net) return toast('Enter a valid card part', 'bad'); cash = net - card; }
  }
  if (S.mode === 'aggregate' && !(await ask(`Save a day total of ${lines.map((l) => `${l.qty} ${S.products.find((p) => p.id === l.product_id).name}`).join(' and ')}? Only do this if you did not record sales one by one.`))) return;
  busy(btn, true);
  try {
    const res = await write('record_sale', { p_shift: S.shift.id, p_client_id: uuid(), p_lines: lines, p_card_cents: card, p_cash_cents: cash, p_kind: S.mode, p_discount_reason: reason });
    S.cart = {}; S.splitCard = '';
    if (navigator.vibrate) navigator.vibrate(30);
    toast(res.status === 'saved' ? `${S.mode === 'refund' ? 'Refund' : 'Sale'} saved` : 'No signal: saved on this phone, will sync automatically', res.status === 'saved' ? 'good' : 'warn');
    if (S.mode !== 'sale') S.mode = 'sale';
    if (res.status === 'saved') await loadShift();
    renderSell();
  } catch (e) { fail(e); busy(btn, false); }
}

// ---------------------------------------------------------------- RECEIPTS
async function renderReceipts() {
  if (!S.shift || S.shift.status === 'day_off') { view.innerHTML = `<section class="card"><h2>No shift today</h2><a class="btn btn-primary btn-lg" href="#home">Go to Home</a></section>`; return; }
  const open = S.shift.status === 'open';
  const [receipts, payments, queued] = await Promise.all([
    select('receipts', (q) => q.eq('shift_id', S.shift.id).order('created_at', { ascending: false })),
    select('payments', (q) => q.eq('shift_id', S.shift.id).is('voided_at', null).eq('source', 'manual')),
    pendingUploads().catch(() => []),
  ]);
  const review = receipts.filter((r) => r.status === 'needs_review' || r.status === 'uploaded');
  view.innerHTML = `
    ${open ? `<section class="card"><h2>Add receipt photos</h2>
      <p class="muted small">Take a photo of each EFTPOS receipt, or a settlement report. Amounts are read automatically, then you check them.</p>
      <label class="btn btn-primary btn-xl file-btn">Take or choose photos<input id="receiptFiles" type="file" accept="image/*" capture="environment" multiple hidden></label>
      <label class="check"><input type="checkbox" id="ocrToggle" ${S.ocr ? 'checked' : ''}> Read amounts automatically</label>
      <div id="uploadProgress" class="stack"></div>
      ${queued.length ? `<p class="flag warn">${queued.length} photo(s) waiting for signal to upload.</p>` : ''}
    </section>` : ''}
    ${review.length ? `<section class="card"><h2>Check these (${review.length})</h2><div class="stack">${review.map(receiptReview).join('')}</div></section>` : ''}
    <section class="card"><h2>Confirmed</h2><ul class="list">
      ${receipts.filter((r) => r.status === 'confirmed').map((r) => `<li class="sale"><div><strong>${money(r.is_refund ? -r.amount_cents : r.amount_cents)}</strong>
        <span class="muted small">${r.kind === 'settlement' ? 'Settlement total (cross-check only)' : 'Card payment'}${r.provider ? ` · ${esc(r.provider)}` : ''}${r.txn_ref ? ` · ref ${esc(r.txn_ref)}` : ''}</span></div>
        <button class="btn btn-sm btn-ghost" data-action="view-receipt" data-path="${esc(r.storage_path)}">Photo</button></li>`).join('')}
      ${payments.map((p) => `<li class="sale"><div><strong>${money(p.amount_cents)}</strong><span class="muted small">Entered by hand · ${esc(p.note)}</span></div>
        ${open ? `<button class="btn btn-sm btn-ghost" data-action="void-payment" data-id="${p.id}">Remove</button>` : ''}</li>`).join('')}
      ${!receipts.some((r) => r.status === 'confirmed') && !payments.length ? '<li class="empty">Nothing confirmed yet.</li>' : ''}</ul></section>
    ${open ? `<section class="card"><h2>Card payment without a receipt</h2>
      <form id="manualPay" class="stack"><div class="row-2"><label class="field">Amount<input name="amount" inputmode="decimal" placeholder="0.00"></label>
      <label class="field">Refund?<select name="refund"><option value="">No</option><option value="1">Yes</option></select></label></div>
      <label class="field">Why there is no receipt<input name="note" placeholder="e.g. receipt printer out of paper"></label>
      <button class="btn">Add payment</button></form></section>` : ''}`;
  const files = $('#receiptFiles');
  if (files) files.onchange = () => handleReceiptFiles([...files.files]);
  view.querySelectorAll('form.receipt.multi').forEach(syncMulti);
  const t = $('#ocrToggle'); if (t) t.onchange = () => { S.ocr = t.checked; };
  const mp = $('#manualPay');
  if (mp) mp.onsubmit = async (e) => {
    e.preventDefault();
    const amt = parseMoney(mp.amount.value);
    if (!amt) return toast('Enter the amount', 'bad');
    if (!mp.note.value.trim()) return toast('Explain why there is no receipt', 'bad');
    try {
      await write('add_payment', { p_shift: S.shift.id, p_client_id: uuid(), p_method: 'card', p_amount_cents: mp.refund.value ? -amt : amt, p_note: mp.note.value.trim() });
      toast('Payment added', 'good'); await loadShift(); renderReceipts();
    } catch (err) { fail(err); }
  };
}

function readerNote(r) {
  const x = r.extraction || {};
  if (x.reader === 'paddle') return '';
  return `<div class="reader-note"><p class="muted small">${x.reader_error ? `The free reader couldn't run (${esc(x.reader_error)}), so a less accurate backup read this. ` : 'Read by the backup reader. '}Check every amount, or read it again.</p>
    <button type="button" class="btn btn-sm" data-action="reread-receipt" data-id="${r.id}" data-path="${esc(r.storage_path)}">Read again</button></div>`;
}

function receiptReview(r) {
  const x = r.extraction || {};
  if (x.multi) {
    const found = (x.receipts || []).filter((y) => !y.declined);
    const rows = (found.length ? found : [{ amount_cents: null }]).map((y) => `<div class="amt-row ${y.clear ? '' : 'unclear'}"><input class="amt" inputmode="decimal" value="${y.amount_cents ? (y.amount_cents / 100).toFixed(2) : ''}" placeholder="0.00" aria-label="Receipt amount">
      <span class="faint small">${y.clear ? 'read clearly' : y.amount_cents ? 'check this one' : 'type the amount'}</span><button type="button" class="btn btn-sm btn-ghost" data-action="amt-del" aria-label="Remove this amount">Remove</button></div>`).join('');
    return `<form class="receipt multi" data-receipt="${r.id}">
      <div class="row-between"><strong>${found.length || 'No'} receipt${found.length === 1 ? '' : 's'} found in the photo</strong><button type="button" class="btn btn-sm btn-ghost" data-action="view-receipt" data-path="${esc(r.storage_path)}">Photo</button></div>
      ${readerNote(r)}
      ${x.notes?.length ? x.notes.map((n) => `<p class="flag warn">${esc(n)}</p>`).join('') : ''}
      <div class="amts">${rows}</div>
      <button type="button" class="link" data-action="amt-add">+ Add a receipt it missed</button>
      <input type="hidden" name="amount"><input type="hidden" name="kind" value="transaction"><input type="hidden" name="ref" value=""><input type="hidden" name="provider" value=""><input type="checkbox" name="refund" hidden>
      <div class="row-between"><span class="muted">Total of this photo</span><strong class="amt-total">$0.00</strong></div>
      <div class="btn-row"><button class="btn btn-primary" data-action="confirm-receipt">Add to card total</button><button type="button" class="btn btn-ghost" data-action="reject-receipt" data-id="${r.id}">Not receipts</button></div>
    </form>`;
  }
  const amount = r.amount_cents ?? x.amount_cents;
  return `<form class="receipt" data-receipt="${r.id}">
    <button type="button" class="thumb" data-action="view-receipt" data-path="${esc(r.storage_path)}">View photo</button>
    ${readerNote(r)}
    ${x.notes?.length ? x.notes.map((n) => `<p class="flag warn">${esc(n)}</p>`).join('') : ''}
    <div class="row-2">
      <label class="field ${x.uncertain ? 'uncertain' : ''}">Amount${x.uncertain ? ' (check)' : ''}<input name="amount" inputmode="decimal" value="${amount ? (amount / 100).toFixed(2) : ''}" placeholder="Type the total"></label>
      <label class="field">This is<select name="kind">
        <option value="transaction" ${x.kind !== 'settlement' ? 'selected' : ''}>One card payment</option>
        <option value="settlement" ${x.kind === 'settlement' ? 'selected' : ''}>Settlement report (check only, not added)</option></select></label>
    </div>
    ${x.candidates?.length > 1 ? `<p class="muted small">Amounts seen: ${x.candidates.map((c) => money(c)).join(', ')}</p>` : ''}
    <div class="row-2"><label class="field">Reference (optional)<input name="ref" value="${esc(x.txn_ref || '')}"></label>
    <label class="field">Provider<input name="provider" value="${esc(x.provider || '')}" placeholder="e.g. Square"></label></div>
    <label class="check"><input type="checkbox" name="refund" ${x.is_refund ? 'checked' : ''}> This is a refund</label>
    <div class="btn-row"><button class="btn btn-primary" data-action="confirm-receipt">Confirm</button><button type="button" class="btn btn-ghost" data-action="reject-receipt" data-id="${r.id}">Not a receipt</button></div>
  </form>`;
}

/** Multi-receipt check form: total = sum of the amounts listed. */
function syncMulti(f) {
  if (!f) return;
  const vals = [...f.querySelectorAll('.amt')].map((i) => (i.value.trim() ? parseMoney(i.value) : 0));
  const bad = vals.some((v) => v === null);
  const total = vals.reduce((t, v) => t + (v || 0), 0);
  f.amount.value = bad || !total ? '' : (total / 100).toFixed(2);
  f.querySelector('.amt-total').textContent = bad ? 'check amounts' : money(total);
}
document.addEventListener('input', (e) => { if (e.target.classList?.contains('amt')) syncMulti(e.target.closest('form')); });

/** Read a receipts photo on the phone: the free PaddleOCR reader, or the backup reader (always checked by a person). */
async function readPhoto(file, say = () => {}) {
  say('Reading the receipts…');
  let ocr = await readReceiptPaddle(file);
  if (ocr) return ocr;
  const why = lastReaderError || 'unknown'; // live binding: set by readReceiptPaddle
  say('Reading the receipts (backup reader)…');
  ocr = await readReceipt(file);
  if (ocr?.extraction) {
    ocr.extraction.uncertain = true;
    ocr.extraction.reader = 'backup';
    ocr.extraction.reader_error = why;
    // the backup reader often misses digits: never let it decide this is a settlement report
    if (ocr.extraction.kind === 'settlement') ocr.extraction.kind = 'transaction';
  }
  return ocr || { text: null, confidence: null, extraction: { reader: 'none', reader_error: why, uncertain: true, notes: ['The phone could not read this photo. Type the amounts.'] } };
}

/** Count a clearly read photo straight away (it can still be removed). Returns a status line. */
async function autoConfirm(receiptId, x) {
  if (!x?.amount_cents || x.uncertain || x.kind === 'settlement' || x.reader !== 'paddle') return 'Check the amounts below';
  const c = await rpc('confirm_receipt', { p_receipt: receiptId, p_kind: 'transaction', p_amount_cents: x.amount_cents, p_is_refund: !!x.is_refund, p_provider: x.provider || null, p_txn_ref: x.txn_ref || null }).catch(() => null);
  return c && !c.duplicate ? `${x.multi ? `${x.receipts.filter((y) => !y.declined).length} receipts read, ` : ''}${money(x.amount_cents)} added` : 'Uploaded, check the amounts';
}

/** Start the free reader while the paperwork is open, and say how it's going. */
async function prepareReader() {
  try {
    const P = await import('./paddle.js');
    const show = (st) => { const el = $('#readerState'); if (!el) return;
      el.className = `reader-state small ${st.status === 'failed' ? 'flag warn' : 'faint'}`;
      el.innerHTML = st.status === 'ready' ? '<span class="geo-dot dark on"></span>Receipt reader ready'
        : st.status === 'loading' ? '<span class="geo-dot dark"></span>Getting the receipt reader ready (first time it downloads about 40 MB; Wi-Fi helps)…'
        : st.status === 'failed' ? `The free receipt reader couldn't start: ${esc(st.error || 'unknown')}. Photos still upload; you'll type the amounts. <button class="link inline" data-action="retry-reader">Try again</button>` : ''; };
    if (!prepareReader.sub) prepareReader.sub = P.onReaderState(show);
    show(P.readerState());
    if (P.readerState().status === 'idle') P.warmReader().catch(() => {});
  } catch (e) { const el = $('#readerState'); if (el) el.textContent = `Receipt reader unavailable: ${e.message}`; }
}

async function handleReceiptFiles(files) {
  const box = $('#uploadProgress');
  for (const file of files) {
    const row = document.createElement('p'); row.className = 'muted small'; row.textContent = `${file.name}: preparing…`; box.append(row);
    try {
      const sha256 = await sha256Hex(file);
      const blob = await compressImage(file, { maxSide: 2400, quality: 0.9 });
      const item = { shiftId: S.shift.id, orgId: S.org.id, employeeId: S.me.id, blob, sha256, ocr: null };
      let path;
      row.textContent = `${file.name}: uploading…`;
      try { path = await storeReceiptPhoto(item); } catch (e) {
        if (!e.offline) throw e;
        await queueUpload(item); row.textContent = `${file.name}: no signal, it will upload and wait for a check`; continue;
      }
      const ocr = S.ocr ? await readPhoto(file, (t) => { row.textContent = t; }) : null;
      const x = ocr?.extraction || null;
      const res = await registerReceipt(item, path, ocr);
      row.textContent = res.duplicate ? 'That photo was already added (ignored)' : await autoConfirm(res.id, x);
    } catch (e) { row.textContent = `${file.name}: ${e.message}`; row.className = 'flag bad'; }
  }
  await refreshReceipts();
}

const onHome = () => (location.hash.slice(1) || 'home').split('?')[0] === 'home';
/** After a receipt/payment change, refresh whichever screen shows receipts. */
async function refreshReceipts() {
  await loadShift();
  if ((location.hash.slice(1) || 'home').startsWith('receipts')) return renderReceipts();
  return renderClose();
}

// ---------------------------------------------------------------- CLOSE
/** End-of-day paperwork. On Home it renders inside #paper; on #close it fills the screen. */
async function renderClose() {
  const root = onHome() && $('#paper') ? $('#paper') : view;
  const inHome = root !== view;
  if (!S.shift || S.shift.status === 'day_off') { root.innerHTML = inHome ? '' : `<section class="card"><h2>No shift today</h2><a class="btn btn-primary btn-lg" href="#home">Go to Home</a></section>`; return; }
  const sh = S.shift; const r = S.recon; const open = sh.status === 'open';
  if (!open) {
    if (inHome) { renderHome(); return; }
    const [job] = await select('submission_jobs', (q) => q.eq('shift_id', sh.id));
    root.innerHTML = `<section class="card"><div class="row-between"><h2>Shift summary</h2><span class="chip good">Closed</span></div>${reconSummary(r)}
      ${isManager() ? `<button class="btn btn-ghost" data-action="delete-shift" data-id="${sh.id}" data-what="closed shift">Delete this shift</button>` : ''}</section>
      ${paperworkCard(job)}`;
    return;
  }
  const [moves, receipts, pays] = await Promise.all([
    select('cash_movements', (q) => q.eq('shift_id', sh.id).is('voided_at', null).order('created_at')),
    select('receipts', (q) => q.eq('shift_id', sh.id).order('created_at', { ascending: false })),
    select('payments', (q) => q.eq('shift_id', sh.id).is('voided_at', null)),
  ]);
  const cardPays = pays.filter((p) => p.method === 'card' && p.note !== 'End-of-day card total');
  const cardTotal = cardPays.reduce((t, p) => t + p.amount_cents, 0);
  const toCheck = receipts.filter((x) => x.status === 'needs_review' || x.status === 'uploaded');
  const queued = (await pendingUploads().catch(() => [])).filter((u) => u.shiftId === sh.id);
  const ledger = S.sales.some((x) => !x.voided_at && x.kind !== 'aggregate');
  const agg = S.sales.find((x) => !x.voided_at && x.kind === 'aggregate');
  const E = S.eod && S.eod.shift === sh.id ? S.eod : (S.eod = {
    shift: sh.id, station: sh.station_id, confirmed: false,
    units: Object.fromEntries(S.products.map((p) => [p.code, r?.units?.[p.code] ?? 0])),
    card: 0, cash: agg || ledger ? (r?.cash_sales_cents ?? null) : null,
  });
  E.card = cardTotal; E.toCheck = toCheck.length + queued.length;
  if (ledger || agg) E.units = Object.fromEntries(S.products.map((p) => [p.code, r?.units?.[p.code] ?? 0])); // recorded sales: always the live counts
  const st = S.stations.find((x) => x.id === E.station);
  const rcptRow = (p) => { const rc = receipts.find((x) => x.id === p.receipt_id);
    return `<li class="sale"><div><strong>${money(p.amount_cents)}</strong><span class="faint small">${rc ? (rc.extraction?.multi ? `${(rc.extraction.receipts || []).filter((y) => !y.declined).length} receipts in one photo${(rc.extraction.receipts || []).length ? `: ${rc.extraction.receipts.filter((y) => !y.declined && y.amount_cents).map((y) => moneyShort(y.amount_cents)).join(' + ')}` : ''}` : `Receipt${rc.provider ? ` · ${esc(rc.provider)}` : ''}${rc.txn_ref ? ` · ref ${esc(rc.txn_ref)}` : ''}`) : `No receipt · ${esc(p.note || '')}`}</span></div>
      <div class="sale-right">${rc ? `<button class="btn btn-sm btn-ghost" data-action="view-receipt" data-path="${esc(rc.storage_path)}">Photo</button>` : ''}<button class="btn btn-sm btn-ghost" data-action="void-payment" data-id="${p.id}" aria-label="Remove ${money(p.amount_cents)}">Remove</button></div></li>`; };
  const cardBox = `<div class="cardbox">
      <div class="row-between"><span class="field" style="margin:0">Card total</span><span class="faint small">${cardPays.length ? `${cardPays.length} photo${cardPays.length === 1 ? '' : 's'}` : 'one photo of all your EFTPOS receipts'}</span></div>
      <strong class="cb-total" id="cardTotal">${money(cardTotal)}</strong>
      ${cardPays.length ? `<ul class="list">${cardPays.map(rcptRow).join('')}</ul>` : ''}
      ${toCheck.length ? `<div class="stack">${toCheck.map(receiptReview).join('')}</div>` : ''}
      ${queued.length ? `<p class="flag warn">${queued.length} photo(s) waiting for signal to upload.</p>` : ''}
      <p id="readerState" class="reader-state faint small" aria-live="polite"></p>
      <div id="uploadProgress" class="stack"></div>
      <div class="btn-row"><label class="btn btn-accent file-btn">Photo of receipts<input id="eodReceipts" type="file" accept="image/*" multiple hidden></label>
        <button type="button" class="btn btn-ghost" data-action="eod-manual-card">No receipt?</button></div>
    </div>`;
  root.innerHTML = `
    <section class="card eod-head"><div class="row-between"><h2>${sh.business_date !== todayKey() ? `Paperwork for ${dayLabel(sh.business_date)}` : inHome ? "Today's paperwork" : 'End of day'}</h2><span class="chip">${longDate(sh.business_date)}</span></div>
      <ol class="steps"><li class="${E.confirmed ? 'done' : 'now'}">Where</li><li class="${E.confirmed ? 'now' : ''}">Numbers</li><li>Close</li></ol></section>

    <section class="card step-card ${E.confirmed ? 'collapsed' : ''}" id="whereCard">
      <div class="row-between"><h2><span class="step-no">1</span>Where were you ${sh.business_date !== todayKey() ? 'that day' : 'today'}?</h2>${E.confirmed ? '<button class="link" data-action="eod-where">Change</button>' : ''}</div>
      <p class="where-name">${esc(st?.name || 'No station picked')}</p>
      <p id="whereGeo" class="muted small"></p>
      ${E.confirmed ? '' : `<div id="wherePick" hidden><select id="whereSel" aria-label="Station">${stationOptions(S.myStations, E.station)}</select>
        <button type="button" class="link" data-action="add-station">+ Not listed? Add this servo</button></div>
      <div class="btn-row"><button class="btn btn-primary btn-lg" data-action="eod-confirm">Yes, that's right</button><button class="btn btn-lg" data-action="eod-change">Change</button></div>`}
    </section>

    <section class="card step-card ${E.confirmed ? '' : 'locked'}" id="numbersCard" ${E.confirmed ? '' : 'aria-disabled="true"'}>
      <h2><span class="step-no">2</span>Your numbers</h2>
      ${ledger ? `<p class="notice small">You recorded ${S.sales.filter((x) => !x.voided_at).length} sale(s) in the app today, so those bottle counts are used.</p>` : ''}
      <div class="counters">${S.products.map((p) => `<div class="counter">
        <span class="counter-name">${esc(p.name)}</span>
        <div class="counter-ctl"><button type="button" class="round" data-action="eod-dec" data-code="${p.code}" aria-label="One less ${esc(p.name)}" ${ledger ? 'disabled' : ''}>−</button>
        <input class="counter-val" inputmode="numeric" data-code="${p.code}" value="${E.units[p.code] || 0}" aria-label="${esc(p.name)} sold" ${ledger ? 'readonly' : ''}>
        <button type="button" class="round" data-action="eod-inc" data-code="${p.code}" aria-label="One more ${esc(p.name)}" ${ledger ? 'disabled' : ''}>+</button></div></div>`).join('')}</div>
      ${cardBox}
      <label class="field">Cash taken<input id="eodCash" inputmode="decimal" placeholder="0.00" value="${E.cash === null ? '' : (E.cash / 100).toFixed(2)}"></label>
      <p class="muted small" style="margin:-6px 0 0">Cash taken = cash from sales only, not your float${sh.opening_float_cents ? ` (${money(sh.opening_float_cents)})` : ''}.</p>
      <div class="live" id="eodLive"></div>
      <details class="more"><summary>Float, handovers &amp; expenses</summary>
        <form id="floatForm" class="row-2 inline-form"><label class="field">Float at start<input name="float" inputmode="decimal" value="${(sh.opening_float_cents / 100).toFixed(2)}"></label><button class="btn">Save float</button></form>
        <ul class="list">${moves.map((m) => `<li class="sale"><div><strong>${money(m.amount_cents)}</strong><span class="muted small">${({ handover: 'Handed to manager', expense: 'Paid out', other_out: 'Taken out', other_in: 'Put in (not a sale)', float_in: 'Extra float' })[m.kind]}${m.note ? ` · ${esc(m.note)}` : ''}</span></div>
          <button class="btn btn-sm btn-ghost" data-action="void-cash" data-id="${m.id}">Remove</button></li>`).join('')}</ul>
        <form id="moveForm" class="stack"><div class="row-2"><label class="field">Type<select name="kind">
          <option value="handover">Handed to manager</option><option value="expense">Paid out (expense)</option>
          <option value="float_in">Extra float added</option><option value="other_in">Cash put in (not a sale)</option><option value="other_out">Cash taken out</option></select></label>
          <label class="field">Amount<input name="amount" inputmode="decimal" placeholder="0.00"></label></div>
          <label class="field">Note<input name="note" placeholder="Who / why"></label><button class="btn">Add</button></form>
      </details>
    </section>

    <section class="card step-card ${E.confirmed ? '' : 'locked'}">
      <h2><span class="step-no">3</span>Close</h2>
      <label class="field">Notes (optional)<textarea id="shiftNotes" rows="2" placeholder="Anything unusual today">${esc(sh.notes || '')}</textarea></label>
      <button class="btn btn-primary btn-xl" data-action="eod-close">Close shift</button>
      <div class="btn-row"><button class="btn" data-action="eod-save">Save, close later</button>
        <button class="btn btn-ghost danger-text" data-action="delete-shift" data-id="${sh.id}" data-what="shift">Delete shift</button></div>
    </section>`;

  const readNumbers = () => {
    root.querySelectorAll('.counter-val').forEach((i) => { const n = parseInt(i.value, 10); E.units[i.dataset.code] = Number.isFinite(n) && n >= 0 ? Math.min(n, 1000) : 0; });
    const k = $('#eodCash').value.trim(); E.cash = k ? parseMoney(k) : null;
  };
  const paint = () => {
    readNumbers();
    const value = S.products.reduce((t, p) => t + (E.units[p.code] || 0) * (currentPrice(p.id, E.station, sh.business_date) || 0), 0);
    const taken = (E.card || 0) + (E.cash || 0);
    const extras = taken - value;
    const bottles = S.products.map((p) => `${E.units[p.code] || 0} ${esc(p.code)}`).join(' · ');
    const rates = Object.fromEntries((S.recon?.lines || []).map((l) => [l.code, l.rate_cents]));
    const known = S.products.every((p) => !(E.units[p.code] > 0) || rates[p.code] != null);
    const comm = S.products.reduce((t, p) => t + (E.units[p.code] || 0) * (rates[p.code] || 0), 0);
    $('#eodLive').innerHTML = `<div><span>Product value</span><strong>${money(value)}</strong></div><div><span>Taken (card + cash)</span><strong>${money(taken)}</strong></div>
      <div class="${extras < 0 ? 'down' : extras > 0 ? 'up' : ''}"><span>Extras</span><strong>${extras < 0 ? '−' : extras > 0 ? '+' : ''}${money(Math.abs(extras))}</strong></div>
      ${known && comm ? `<div><span>You earn (commission ${money(comm)} ${extras < 0 ? '−' : '+'} extras)</span><strong>${money(earnings(comm, extras))}</strong></div>` : ''}
      <p class="muted small">${bottles}${extras < 0 ? ' · under: check the numbers if you gave no discount' : ''}</p>`;
  };
  E.paint = paint;
  root.querySelectorAll('.counter-val, #eodCash').forEach((i) => { i.oninput = paint; i.onfocus = () => i.select(); });
  const rf = $('#eodReceipts'); if (rf) rf.onchange = () => handleReceiptFiles([...rf.files]);
  if (S.ocr) prepareReader();
  root.querySelectorAll('form.receipt.multi').forEach(syncMulti);
  paint();
  if (!E.confirmed) checkWhere();
  const ff = $('#floatForm');
  ff.onsubmit = async (e) => {
    e.preventDefault(); const flt = parseMoney(ff.float.value || '0');
    if (flt === null) return toast('Enter the float like 50 or 50.00', 'bad');
    try { await rpc('set_cash_count', { p_shift: sh.id, p_closing_cash_cents: sh.closing_cash_count_cents ?? 0, p_opening_float_cents: flt }); await loadShift(); renderClose(); toast('Float saved', 'good'); } catch (err) { fail(err); }
  };
  const mf = $('#moveForm');
  mf.onsubmit = async (e) => {
    e.preventDefault();
    const amt = parseMoney(mf.amount.value);
    if (!amt) return toast('Enter the amount', 'bad');
    try { await write('add_cash_movement', { p_shift: sh.id, p_client_id: uuid(), p_kind: mf.kind.value, p_amount_cents: amt, p_note: mf.note.value.trim() || null }); await loadShift(); renderClose(); } catch (err) { fail(err); }
  };
}

/** Step 1: compare where the phone is with the shift's station and suggest a switch if they differ. */
async function checkWhere() {
  const E = S.eod; const out = $('#whereGeo'); if (!out) return;
  if (S.shift?.business_date !== todayKey()) { out.textContent = 'Pick the servo you worked at that day.'; return; }
  const cur = S.stations.find((x) => x.id === E.station);
  out.innerHTML = '<span class="geo-dot dark"></span>Checking your location…';
  try {
    const here = await getPosition();
    if (!document.body.contains(out)) return;
    const near = S.myStations.filter((x) => x.lat != null).map((x) => ({ s: x, km: distanceKm(here, x) })).sort((a, b) => a.km - b.km)[0];
    const curKm = cur?.lat != null ? distanceKm(here, cur) : null;
    const map = (!near || near.km > 0.25) && !(curKm !== null && curKm <= 0.25) ? unsaved(await nearbyServos(here)).filter((o) => o.km <= 0.3)[0] : null;
    if (!document.body.contains(out)) return;
    if (curKm !== null && curKm <= 0.25) out.innerHTML = `<span class="geo-dot dark on"></span>Your phone is ${kmLabel(curKm)} from here.`;
    else if (map) { S.osmChoices = [map]; out.innerHTML = `<span class="geo-dot dark on"></span>Your phone says you're at <strong>${esc(map.name)}</strong> (${kmLabel(map.km)}). <button class="link inline" data-action="eod-use-map">Use that</button>`; }
    else if (curKm !== null && curKm <= 2) out.innerHTML = `<span class="geo-dot dark on"></span>Your phone is ${kmLabel(curKm)} from here.`;
    else if (near && near.km <= 2 && near.s.id !== E.station) {
      out.innerHTML = `<span class="geo-dot dark on"></span>Your phone says you're at <strong>${esc(near.s.name)}</strong> (${kmLabel(near.km)}). <button class="link inline" data-action="eod-use" data-id="${near.s.id}">Use that</button>`;
    } else out.textContent = curKm !== null ? `Your phone is ${kmLabel(curKm)} from this servo. Use Change if you worked somewhere else.` : '';
  } catch { if (document.body.contains(out)) out.textContent = ''; }
}

async function submitEod(close) {
  const E = S.eod; const sh = S.shift;
  E.paint?.();
  if (!E.confirmed) { toast('Confirm where you worked first', 'bad'); $('#whereCard')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  if (E.toCheck) { toast(`Check ${E.toCheck} receipt(s) first so the card total is right`, 'bad'); $('.cardbox')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  if (E.cash === null) { toast('Enter the cash taken ($0 if none)', 'bad'); $('#eodCash').focus(); return; }
  const ledger = S.sales.some((x) => !x.voided_at && x.kind !== 'aggregate');
  const units = ledger ? null : E.units;
  if (units && !Object.values(units).some((n) => n > 0)) { toast('Enter how many you sold (or delete the shift / mark a day off)', 'bad'); return; }
  if (close) {
    const value = S.products.reduce((t, p) => t + (E.units[p.code] || 0) * (currentPrice(p.id, E.station, sh.business_date) || 0), 0);
    const extras = E.card + E.cash - value;
    const st = S.stations.find((x) => x.id === E.station);
    const msg = `${sh.business_date !== todayKey() ? `Close ${longDate(sh.business_date)}?` : "Close today's shift?"}\n\n${st?.name || ''}\n${S.products.map((p) => `${p.name}: ${E.units[p.code] || 0}`).join('\n')}\nCard ${money(E.card)} · Cash ${money(E.cash)}\nExtras ${extras < 0 ? '−' : '+'}${money(Math.abs(extras))}`;
    if (!(await ask(msg, { ok: 'Close shift' }))) return;
  }
  if (outboxItems().length) { toast('Some sales have not synced yet. Wait for signal, then try again.', 'bad'); return; }
  try {
    await rpc('end_of_day', { p_shift: sh.id, p_station: E.station, p_units: units, p_card_cents: E.card, p_cash_cents: E.cash, p_notes: $('#shiftNotes')?.value || null, p_close: close });
    S.eod = null; await loadShift(); if (onHome()) await renderHome(); else await renderClose();
    toast(close ? 'Shift closed. Nice work!' : 'Saved. Close it when you are ready.', 'good');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) { fail(err); }
}

async function deleteShift(id, what = 'shift') {
  const why = await ask(`Delete this ${what}? Everything recorded on it is removed from your totals and invoices.`, { ok: 'Delete', danger: true, input: 'Why? e.g. started by mistake' });
  if (!why) return false;
  const [s] = await select('shifts', (q) => q.eq('id', id));
  await rpc('cancel_shift', { p_shift: id, p_reason: why });
  S.eod = null;
  if (s?.business_date === workDay()) await loadShift();
  toast(what === 'day off' ? 'Day off removed' : 'Shift deleted', 'good');
  return true;
}

function paperworkCard(job) {
  if (!job) return '';
  const label = { draft: 'Not set up yet', ready: 'Ready to submit', queued: 'Queued', submitting: 'Submitting', submitted: 'Submitted', uncertain: 'Check needed', failed: 'Failed', attention: 'Needs attention' }[job.status];
  return `<section class="card"><div class="row-between"><h2>Daily paperwork</h2><span class="chip ${job.status === 'submitted' ? 'good' : 'warn'}">${label}</span></div>
    ${job.status === 'submitted' ? `<p class="muted">Submitted ${new Date(job.submitted_at).toLocaleString('en-AU')}${job.external_ref === 'person-confirmed' ? ', confirmed by you' : ''}.</p>` : ''}
    ${job.last_error ? `<p class="flag warn">${esc(job.last_error)}</p>` : ''}
    ${['ready', 'draft', 'failed'].includes(job.status) ? `<p class="muted small">This opens the official Google Form already filled in from today's numbers. Check it, press Submit, and come back.</p>
      <button class="btn btn-primary btn-lg" data-action="open-form">Open the filled-in form</button>
      <button class="btn btn-lg" data-action="confirm-form" ${job.prefill_url ? '' : 'disabled'}>I submitted it and saw "response recorded"</button>` : ''}
    ${['failed', 'attention', 'uncertain'].includes(job.status) ? '<button class="btn" data-action="retry-form">Retry</button>' : ''}
  </section>`;
}

// ---------------------------------------------------------------- ANALYTICS
const MONTHS3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHSL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYSL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';
const dm = (k) => `${Number(k.slice(8))} ${MONTHS3[+k.slice(5, 7) - 1]}`;

/**
 * Week buckets for the whole history: weeks with recorded shifts use the shifts (daily detail);
 * older weeks fall back to that week's invoice (weekly total only). A week belongs to the month/year it starts in.
 */
async function loadTimeline(days) {
  const invs = (await select('invoices', (q) => q.eq('employee_id', S.me.id))).filter((i) => !['void', 'draft'].includes(i.status) && i.period_start);
  const lines = invs.length ? await select('invoice_lines', (q) => q.in('invoice_id', invs.map((i) => i.id))) : [];
  const dow = S.org.week_start_dow; const len = S.org.week_length_days;
  const wkOf = (k) => periodStart(periodEnd(k, dow, len), dow);
  const weeks = new Map();
  const W = (s) => { if (!weeks.has(s)) weeks.set(s, { start: s, shiftDays: [], invoices: [], invBottles: 0, invoiced: 0 }); return weeks.get(s); };
  for (const d of days.values()) if (worked(d) || d.status === 'day_off') W(wkOf(d.date)).shiftDays.push(d);
  for (const inv of invs) {
    const w = W(wkOf(addDays(inv.period_start, 3)));
    w.invoices.push(inv); w.invoiced += inv.total_cents;
    w.invBottles += lines.filter((l) => l.invoice_id === inv.id && /waka|micro/i.test(l.item)).reduce((t, l) => t + l.qty, 0);
  }
  for (const w of weeks.values()) {
    const s = summarise(w.shiftDays);
    w.thu = addDays(w.start, 3);
    if (s.days) { w.source = 'shifts'; w.bottles = s.bottles; w.revenue = s.takenDays ? s.taken : s.value; w.days = s.days; w.sum = s; }
    else { w.source = w.invoices.length ? 'invoice' : 'none'; w.bottles = w.invBottles; w.revenue = null; w.days = null; w.sum = s; }
  }
  return weeks;
}
function rollup(weeks) {
  const r = { bottles: 0, revenue: 0, revWeeks: 0, invoiced: 0, days: 0, weeks: 0, shiftDays: [] };
  for (const w of weeks) {
    if (!w.bottles && !w.invoiced && !w.days) continue;
    r.weeks += 1; r.bottles += w.bottles; r.invoiced += w.invoiced;
    if (w.revenue != null) { r.revenue += w.revenue; r.revWeeks += 1; }
    if (w.days) r.days += w.days;
    r.shiftDays.push(...w.shiftDays);
  }
  return r;
}

async function renderAnalytics(_range, tab = S.anTab || 'overview') {
  S.anTab = tab;
  const today = todayKey(); const T = targets();
  const days = await loadRecentDays(420);
  const all = [...days.values()];
  const wkStart = periodStart(periodEnd(today, S.org.week_start_dow, S.org.week_length_days), S.org.week_start_dow);
  const head = `<div class="hello"><div><h1>Analytics</h1><p>Built from your recorded shifts and invoices</p></div></div>
    <div class="seg" role="radiogroup" aria-label="View">${[['overview', 'Overview'], ['locations', 'Locations'], ['goals', 'Goals']].map(([k, v]) => `<button role="radio" aria-checked="${k === tab}" data-action="an-tab" data-tab="${k}">${v}</button>`).join('')}</div>`;
  if (tab === 'goals') return renderGoals(head, days, T, today, wkStart);
  if (tab === 'locations') return renderLocations(head, all, null, null, today);

  S.timeline = await loadTimeline(days);
  // heatmap: 12 weeks to this week; weekday averages over 90 days
  const hmStart = addDays(wkStart, -7 * 11); const cells = [];
  for (let i = 0; i < 84; i++) { const k = addDays(hmStart, i); const d = days.get(k); cells.push({ date: k, value: k > today ? null : d && worked(d) ? d.bottles : d?.status === 'day_off' ? 0 : null, tip: `${longDate(k)}${d && worked(d) ? `: ${d.bottles} bottles` : d?.status === 'day_off' ? ': day off' : ''}` }); }
  const wd = Array.from({ length: 7 }, () => ({ b: 0, n: 0 }));
  for (const d of all.filter((x) => x.status === 'closed' && x.date >= addDays(today, -90))) { const w = wd[isoDow(d.date) - 1]; w.b += d.bottles; w.n += 1; }
  const wdAvg = wd.map((w) => (w.n ? w.b / w.n : 0)); const wdBest = wdAvg.indexOf(Math.max(...wdAvg));
  view.innerHTML = `${head}
    <section class="card feature" id="explorer"></section>
    <section class="card" id="funnelCard"></section>
    <section class="card"><div class="row-between"><h2>Rhythm</h2><span class="faint small">last 12 weeks</span></div>${heatmap(cells, {})}
      <div class="heat-legend"><span>less</span><span class="hc l1"></span><span class="hc l2"></span><span class="hc l3"></span><span class="hc l4"></span><span>more</span></div></section>
    <section class="card"><div class="row-between"><h2>Best days of the week</h2><span class="faint small">avg bottles, 90 days</span></div><div id="anWd"></div></section>`;
  bars($('#anWd'), wdAvg.map((v, i) => ({ label: DOW[i], value: Math.round(v * 10) / 10, hi: i === wdBest && v > 0, tip: `<b>${v.toFixed(1)} bottles</b><br>average ${DAYSL[i]} · ${wd[i].n} days` })), { height: 110, showValues: true, fmt: (v) => v.toFixed(1) });
  renderExplorer();
}

/** Years → months → weeks → days. Tapping a bar opens the level below; the breadcrumb goes back up. */
function renderExplorer(dir = '') {
  const el = $('#explorer'); if (!el) return;
  const today = todayKey(); const weeks = [...S.timeline.values()].sort((a, b) => a.start.localeCompare(b.start));
  const D = S.drill || (S.drill = { level: 'all' });
  const yOf = (w) => +w.start.slice(0, 4); const mOf = (w) => +w.start.slice(5, 7); // a week belongs to the month it starts in
  let title; let items = []; let node; let prev = null; let prevLabel = ''; let unit = 'week'; let pick = null; let extra = '';
  const crumbs = [['all', 'All years']];
  if (D.level !== 'all') crumbs.push(['year', String(D.y)]);
  if (D.level === 'month' || D.level === 'week') crumbs.push(['month', MONTHSL[D.m - 1]]);
  if (D.level === 'week') crumbs.push(['week', `Week of ${dm(D.w)}`]);

  if (D.level === 'all') {
    const years = [...new Set(weeks.map(yOf).concat(+today.slice(0, 4)))].sort();
    node = rollup(weeks); title = 'All time';
    items = years.map((y) => { const r = rollup(weeks.filter((w) => yOf(w) === y)); return { label: String(y), aria: String(y), value: r.bottles, r, y, tip: `<b>${r.bottles} bottles</b><br>${y}` }; });
    pick = (i) => { S.drill = { level: 'year', y: items[i].y }; renderExplorer('in'); };
    unit = 'year';
  } else if (D.level === 'year') {
    node = rollup(weeks.filter((w) => yOf(w) === D.y)); title = String(D.y);
    const p = rollup(weeks.filter((w) => yOf(w) === D.y - 1)); if (p.weeks) { prev = p; prevLabel = String(D.y - 1); }
    items = MONTHSL.map((name, i) => { const r = rollup(weeks.filter((w) => yOf(w) === D.y && mOf(w) === i + 1)); const future = `${D.y}-${String(i + 1).padStart(2, '0')}` > today.slice(0, 7);
      return { label: MONTHS3[i][0] + MONTHS3[i].slice(1, 3), aria: `${name} ${D.y}`, value: r.bottles, r, m: i + 1, disabled: future || !r.weeks, tip: `<b>${r.bottles} bottles</b><br>${name}` }; });
    pick = (i) => { S.drill = { level: 'month', y: D.y, m: items[i].m }; renderExplorer('in'); };
    unit = 'month';
  } else if (D.level === 'month') {
    const ws = weeks.filter((w) => yOf(w) === D.y && mOf(w) === D.m);
    node = rollup(ws); title = `${MONTHSL[D.m - 1]} ${D.y}`;
    const pm = D.m === 1 ? { y: D.y - 1, m: 12 } : { y: D.y, m: D.m - 1 };
    const p = rollup(weeks.filter((w) => yOf(w) === pm.y && mOf(w) === pm.m)); if (p.weeks) { prev = p; prevLabel = MONTHSL[pm.m - 1]; }
    items = ws.map((w) => ({ label: dm(w.start).replace(' ', ' '), aria: `Week of ${dm(w.start)}`, value: w.bottles, w, disabled: w.start > today,
      tip: `<b>${w.bottles} bottles</b><br>Week of ${dm(w.start)}${w.source === 'invoice' ? ' · invoice' : w.days ? ` · ${w.days} days` : ''}` }));
    pick = (i) => { S.drill = { level: 'week', y: D.y, m: D.m, w: items[i].w.start }; renderExplorer('in'); };
  } else {
    const w = S.timeline.get(D.w); title = `${dm(D.w)} – ${dm(addDays(D.w, 6))}`;
    node = rollup(w ? [w] : []); unit = 'day';
    const pw = S.timeline.get(addDays(D.w, -7)); if (pw && (pw.bottles || pw.invoiced)) { prev = rollup([pw]); prevLabel = 'the week before'; }
    if (w?.source === 'shifts') {
      items = Array.from({ length: 7 }, (_, i) => { const k = addDays(D.w, i); const d = S.days.get(k);
        return { label: DOW[i], aria: longDate(k), value: d && worked(d) ? d.bottles : 0, d, k, disabled: !d || k > today,
          tip: `<b>${d && worked(d) ? `${d.bottles} bottles` : d?.status === 'day_off' ? 'Day off' : 'No record'}</b><br>${longDate(k)}` }; });
      pick = (i) => { const d = items[i].d; if (d?.shift) shiftDetail(d.shift.id); };
    } else if (w?.invoices.length) {
      extra = `<div class="stack">${w.invoices.map((inv) => `<div class="sale" role="button" tabindex="0" data-action="invoice-sheet" data-id="${inv.id}"><div><strong>${invLabel(inv)}</strong>
        <span class="faint small">${dm(inv.period_start)} – ${dm(inv.period_end)} · ${w.invBottles} bottles</span></div><span class="sale-right">${money(inv.total_cents)}</span></div>`).join('')}
        <p class="src-note"><i></i>Daily figures weren't recorded this week, only the weekly invoice. Tap it to see the photo and lines.</p></div>`;
    } else extra = '<p class="muted small">Nothing recorded this week.</p>';
  }
  const best = items.reduce((a, b) => (!b.disabled && b.value > (a?.value ?? 0) ? b : a), null);
  items.forEach((it) => { it.hi = it === best; });
  const perLabel = D.level === 'week' ? 'Per day' : 'Per week';
  const perVal = D.level === 'week' ? (node.days ? (node.bottles / node.days).toFixed(1) : '—') : (node.weeks ? Math.round(node.bottles / node.weeks) : '—');
  el.className = `card feature ${dir === 'in' ? 'drill-in' : dir === 'out' ? 'drill-out' : ''}`;
  el.innerHTML = `
    <div class="explore-head">
      <nav class="crumbs" aria-label="Breadcrumb">${crumbs.map(([lvl, lab], i) => (i === crumbs.length - 1 ? `<span class="here" aria-current="page">${esc(lab)}</span>` : `<button data-action="drill-to" data-level="${lvl}">${esc(lab)}</button><span class="sep">›</span>`)).join('')}</nav>
      ${D.level !== 'all' ? `<button class="back" data-action="drill-up" aria-label="Up one level">${BACK}</button>` : ''}
    </div>
    <div class="row-between"><span class="faint small">${esc(title)}</span>${prev ? `<span class="row-between" style="gap:6px">${delta(node.bottles, prev.bottles)}<span class="faint small">vs ${esc(prevLabel)}</span></span>` : ''}</div>
    <div class="big-stat"><strong>${node.bottles.toLocaleString('en-AU')}</strong><span>bottles</span></div>
    <div class="compare"><div><span class="c-label">Revenue</span><span class="c-value">${node.revWeeks ? moneyShort(node.revenue) : '—'}</span></div>
      <div><span class="c-label">Invoiced</span><span class="c-value">${node.invoiced ? moneyShort(node.invoiced) : '—'}</span></div>
      <div><span class="c-label">${perLabel}</span><span class="c-value">${perVal}</span></div></div>
    ${items.length ? `<div id="drillBars"></div><p class="hint">${unit === 'day' ? 'Tap a day to open that shift' : `Tap a ${unit} to see its ${unit === 'year' ? 'months' : unit === 'month' ? 'weeks' : 'days'}`}</p>` : ''}
    ${extra}
    ${node.revWeeks && node.revWeeks < node.weeks ? `<p class="src-note"><i></i>Revenue covers ${node.revWeeks} of ${node.weeks} weeks: the app records it from 26 Oct. Earlier weeks come from your invoices.</p>` : ''}`;
  if (items.length) bars($('#drillBars'), items, { height: 150, onPick: pick, showValues: true, fmt: (v) => String(v) });
  // funnel follows the selected period (logged approaches only)
  const s = summarise(node.shiftDays);
  $('#funnelCard').innerHTML = `<div class="row-between"><h2>Funnel</h2><span class="faint small">${esc(title)}</span></div>${s.approaches ? funnel([{ label: 'Approached', value: s.approaches }, { label: 'Demos', value: s.demos }, { label: 'Sales', value: s.sales }, { label: 'Bottles', value: s.bottles }])
    : '<p class="muted small">No approaches logged in this period. Use the Log tab during a shift and the funnel fills in.</p>'}`;
}

function renderLocations(head, all, range, R, today) {
  const from = addDays(today, -89);
  const by = new Map();
  for (const d of all.filter((x) => worked(x) && x.date >= from)) {
    const k = d.station_id || 'none'; const s = by.get(k) || []; s.push(d); by.set(k, s);
  }
  const rows = [...by].map(([id, list]) => ({ id, s: summarise(list) })).sort((a, b) => b.s.perDay - a.s.perDay);
  const topPer = Math.max(1, ...rows.map((r) => r.s.perDay));
  const avgAll = summarise(all.filter((x) => worked(x) && x.date >= from));
  view.innerHTML = `${head}
    <p class="muted small" style="padding:0 2px">Last 90 days, ranked by bottles per working day. Days imported from your old log have no servo, so they're grouped separately.</p>
    ${rows.map((r, i) => { const name = r.id === 'none' ? 'Imported days (no servo)' : S.stations.find((s) => s.id === r.id)?.name || 'Unknown servo';
      const conv = r.s.conversion; const vs = avgAll.perDay ? r.s.perDay / avgAll.perDay - 1 : 0;
      return `<article class="loc-card">
        <div class="lc-head"><div><div class="lc-name">${esc(name)}</div><div class="lc-sub">${r.s.days} day${r.s.days === 1 ? '' : 's'}${i === 0 && rows.length > 1 ? ' · best' : ''}</div></div>
          ${rows.length > 1 && r.id !== 'none' ? `<span class="delta ${vs > 0.02 ? 'up' : vs < -0.02 ? 'down' : ''}">${Math.abs(vs) < 0.005 ? 'level with avg' : `${vs > 0 ? '+' : '−'}${Math.round(Math.abs(vs) * 100)}% vs avg`}</span>` : ''}</div>
        <div class="loc-bar"><span style="--w:${r.s.perDay / topPer}"></span></div>
        <div class="lc-stats"><div><strong>${r.s.bottles}</strong>bottles</div><div><strong>${moneyShort(r.s.takenDays ? r.s.taken : r.s.value)}</strong>revenue</div>
          <div><strong>${conv !== null ? pctTxt(conv) : r.s.perDay.toFixed(1)}</strong>${conv !== null ? 'conversion' : 'per day'}</div></div></article>`; }).join('') || '<section class="card"><p class="muted">No shifts in the last 90 days.</p></section>'}`;
}

function renderGoals(head, days, T, today, wkStart) {
  const all = [...days.values()];
  const d0 = days.get(today); const wk = summarise(all.filter((d) => d.date >= wkStart && d.date <= today));
  const mo = summarise(all.filter((d) => d.date >= `${today.slice(0, 8)}01` && d.date <= today));
  const g = (lbl, val, tgt) => `<div class="goal">${ring({ pct: tgt ? val / tgt : 0, size: 78, stroke: 6, label: '', value: String(val), sub: tgt ? `of ${tgt}` : 'no target' }).replace('<g class="ticks">', '<g class="ticks" style="display:none">')}<span class="g-label">${lbl}</span></div>`;
  // records
  const list = all.filter(worked);
  const bestDay = list.reduce((a, b) => (b.bottles > (a?.bottles ?? -1) ? b : a), null);
  const weeks = new Map(); for (const d of list) { const k = periodStart(periodEnd(d.date, S.org.week_start_dow, S.org.week_length_days), S.org.week_start_dow); weeks.set(k, (weeks.get(k) || 0) + d.bottles); }
  const bestWeek = [...weeks].sort((a, b) => b[1] - a[1])[0];
  let longest = 0; let run = 0; for (const d of [...days.values()].sort((a, b) => a.date.localeCompare(b.date))) { if (d.status === 'day_off') continue; if (worked(d)) { run += 1; longest = Math.max(longest, run); } else run = 0; }
  const last14 = Array.from({ length: 14 }, (_, i) => { const d = days.get(addDays(today, i - 13)); return d && worked(d) ? (T.day ? d.bottles / T.day : 1) : 0; });
  const hit = T.day ? last14.filter((v) => v >= 1).length : null;
  view.innerHTML = `${head}
    <section class="card feature"><div class="row-between"><h2>Targets</h2><button class="link" data-action="set-targets">${T.day || T.week || T.month ? 'Edit' : 'Set targets'}</button></div>
      <div class="goals">${g('Today', d0 ? d0.bottles : 0, T.day)}${g('This week', wk.bottles, T.week)}${g('This month', mo.bottles, T.month)}</div>
      ${!(T.day || T.week || T.month) ? '<p class="muted small">Set daily, weekly and monthly bottle targets to track progress here and on Home.</p>' : ''}</section>
    <section class="card"><div class="row-between"><h2>Consistency</h2><span class="faint small">last 14 days</span></div>
      ${capsules(last14)}
      <p class="muted small">${T.day ? `Target hit on ${hit} of the last 14 days.` : `${last14.filter((v) => v > 0).length} working days in the last 14.`} Current streak: ${streak(days, today)} day${streak(days, today) === 1 ? '' : 's'}.</p></section>
    <section class="section"><div class="section-head"><h2>Personal records</h2><span class="faint small">since ${list[0] ? dayLabel(list[0].date) : '—'}</span></div>
      <div class="records">${kpi('Best day', bestDay ? bestDay.bottles : '—', bestDay ? longDate(bestDay.date) : '')}${kpi('Best week', bestWeek ? bestWeek[1] : '—', bestWeek ? `week of ${dayLabel(bestWeek[0])}` : '')}
        ${kpi('Longest streak', `${longest} days`, 'days off don\'t break it')}${kpi('Days worked', list.length, 'in the app')}</div></section>`;
}

// ---------------------------------------------------------------- INSIGHTS (editorial briefing)
async function renderInsights() {
  const today = todayKey();
  const days = await loadRecentDays(120);
  const items = insights({ days, today, targets: targets(), stationName: (id) => S.stations.find((s) => s.id === id)?.name || 'Unknown' });
  const trend = Array.from({ length: 14 }, (_, i) => { const d = days.get(addDays(today, i - 13)); return d && worked(d) ? d.bottles : 0; });
  const [lead, ...rest] = items;
  view.innerHTML = `
    <div class="brief-head"><h1>Briefing</h1><p>${longDate(today)} · drawn only from what you've recorded</p></div>
    ${lead ? `<section class="card feature lead-story"><span class="k">${esc(lead.kicker)}</span><h2>${esc(lead.title)}</h2><p>${esc(lead.body)}</p>
      <div style="margin-top:16px">${spark(trend, { w: 300, h: 46 }).replace('width="300"', 'width="100%"').replace('<svg', '<svg preserveAspectRatio="none"')}</div>
      <p class="faint small" style="margin-top:6px">Bottles per day, last 14 days</p></section>`
    : '<section class="card"><h2>Not enough data yet</h2><p class="muted">Insights appear once there are a few recorded days. Nothing here is estimated.</p></section>'}
    ${rest.length ? `<section class="card"><div class="brief">${rest.map((x) => `<article class="brief-item ${x.tone}"><span class="k"><i></i>${esc(x.kicker)}</span><h3>${esc(x.title)}</h3><p>${esc(x.body)}</p></article>`).join('')}</div></section>` : ''}
    <p class="faint small" style="text-align:center;padding:4px 16px">Each line is calculated from your shifts, sales and logged approaches. When the data isn't there, the insight isn't shown.</p>`;
}

// ---------------------------------------------------------------- PROFILE
async function renderProfile() {
  const T = targets();
  view.innerHTML = `
    <section class="card"><div class="profile">
        <label class="photo-btn" aria-label="Change profile photo">${avatarHtml('avatar lg')}<input id="avatarInput" type="file" accept="image/*" hidden></label>
        <div><h2>${esc(S.me.full_name)}</h2><span class="muted small">${esc(S.me.invite_email)}</span><span class="chip good" style="justify-self:start">${S.me.role}</span></div></div></section>
    <section class="card tight"><div class="row-between"><h2>Targets</h2><button class="link" data-action="set-targets">Edit</button></div>
      <div class="compare"><div><span class="c-label">Day</span><span class="c-value">${T.day ?? '—'}</span></div><div><span class="c-label">Week</span><span class="c-value">${T.week ?? '—'}</span></div><div><span class="c-label">Month</span><span class="c-value">${T.month ?? '—'}</span></div></div></section>
    <section class="card tight"><ul class="menu">
      <li><a href="#invoices">${icon('doc')}Invoices<span class="m-meta"></span></a></li>
      <li><a href="#history">${icon('clock')}Shift history<span class="m-meta"></span></a></li>
      <li><a href="#receipts">${icon('receipt')}Receipts<span class="m-meta"></span></a></li>
      <li><a href="#settings">${icon('card')}Invoice details<span class="m-meta"></span></a></li>
      ${isManager() ? `<li><a href="#team">${icon('team')}Team<span class="m-meta"></span></a></li>` : ''}
      ${isAdmin() ? `<li><a href="#admin">${icon('gear')}Admin<span class="m-meta"></span></a></li>` : ''}
    </ul></section>
    <button class="btn btn-ghost" data-action="sign-out">${ICON.out.replace('<svg', '<svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8"')}Sign out</button>`;
  $('#avatarInput').onchange = async (e) => {
    const file = e.target.files?.[0]; if (!file) return;
    try {
      toast('Uploading photo…');
      const blob = await squareImage(file, 512);
      const path = await uploadImage({ bucket: 'avatars', orgId: S.org.id, employeeId: S.me.id, folder: 'avatar', name: 'me', blob });
      await rpc('set_my_avatar', { p_path: path });
      S.me.avatar_path = path; await loadAvatar(); renderProfile(); toast('Profile photo updated', 'good');
    } catch (err) { fail(err); }
  };
}

function targetsSheet() {
  const T = targets();
  const days = S.days ? [...S.days.values()].filter((d) => worked(d) && d.status === 'closed') : [];
  const avg = days.length ? summarise(days.slice(-30)).perDay : null;
  openSheet(`<h2>Targets</h2><p class="muted small">Bottles of all products together.${avg ? ` Your recent average is ${avg.toFixed(1)} a day.` : ''}</p>
    <form id="tgForm" class="stack">
      <div class="row-2"><label class="field">Daily<input name="day" inputmode="numeric" value="${T.day ?? ''}" placeholder="${avg ? Math.ceil(avg * 1.15) : 'e.g. 30'}"></label>
        <label class="field">Weekly<input name="week" inputmode="numeric" value="${T.week ?? ''}" placeholder="optional"></label></div>
      <label class="field">Monthly<input name="month" inputmode="numeric" value="${T.month ?? ''}" placeholder="optional"></label>
      <button class="btn btn-primary btn-lg">Save targets</button></form>`);
  const f = $('#tgForm');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const n = (v) => (v.trim() ? parseInt(v, 10) : null);
    const vals = [n(f.day.value), n(f.week.value), n(f.month.value)];
    if (vals.some((v) => v !== null && !(v > 0))) return toast('Targets are whole numbers above 0', 'bad');
    try { await rpc('set_my_targets', { p_day: vals[0], p_week: vals[1], p_month: vals[2] }); [S.me.target_day, S.me.target_week, S.me.target_month] = vals; closeSheet(); toast('Targets saved', 'good'); route(); } catch (err) { fail(err); }
  };
}

// ---------------------------------------------------------------- HISTORY
async function renderHistory() {
  const from = addDays(todayKey(), -62);
  const shifts = await select('shifts', (q) => q.eq('employee_id', S.me.id).gte('business_date', from).neq('status', 'cancelled').order('business_date', { ascending: false }));
  const ids = shifts.map((s) => s.id);
  const [snaps, jobs] = ids.length ? await Promise.all([
    select('reconciliation_snapshots', (q) => q.in('shift_id', ids).order('created_at', { ascending: false })),
    select('submission_jobs', (q) => q.in('shift_id', ids)),
  ]) : [[], []];
  const byDate = new Map(shifts.map((s) => [s.business_date, s]));
  const missing = [];
  for (let k = addDays(todayKey(), -1); k >= addDays(todayKey(), -14); k = addDays(k, -1)) if (!byDate.has(k)) missing.push(k);
  view.innerHTML = `
    ${missing.length ? `<section class="card"><h2>Days with no record</h2><p class="muted small">Every day needs a shift or a day off before the week can be invoiced.</p>
      <ul class="list">${missing.map((k) => `<li class="sale"><span>${longDate(k)}</span><button class="btn btn-sm" data-action="mark-off" data-date="${k}">Day off</button></li>`).join('')}</ul></section>` : ''}
    <section class="card"><h2>History</h2><ul class="list reveal-list">${shifts.map((s) => {
      const snap = snaps.find((x) => x.shift_id === s.id); const job = jobs.find((j) => j.shift_id === s.id);
      return `<li class="sale" data-action="shift-detail" data-id="${s.id}" tabindex="0" role="button">
        <div><strong>${dayLabel(s.business_date)}</strong><span class="muted small">${s.status === 'day_off' ? 'Day off' : s.status === 'open' ? 'Open' : `${Object.entries(snap?.units || {}).map(([k, v]) => `${v} ${k}`).join(' · ')}${s.legacy ? ' · imported' : ''}`}</span></div>
        <div class="sale-right">${snap ? `<span>${money(snap.expected_cents)}</span><span class="small ${snap.variance_cents > 0 ? 'up' : snap.variance_cents < 0 ? 'down' : 'muted'}">${snap.variance_cents ? signedMoney(snap.variance_cents) : 'balanced'}</span>` : ''}
        ${job && job.status !== 'submitted' ? '<span class="chip warn">Paperwork</span>' : ''}</div></li>`;
    }).join('') || '<li class="empty">Nothing yet.</li>'}</ul></section>`;
}

async function shiftDetail(id) {
  const [s] = await select('shifts', (q) => q.eq('id', id));
  const r = s.status === 'day_off' ? null : await rpc('compute_reconciliation', { p_shift: id });
  const corr = await select('correction_requests', (q) => q.eq('shift_id', id).order('created_at', { ascending: false }));
  openSheet(`<h2>${longDate(s.business_date)}</h2>${reconSummary(r)}
    ${corr.map((c) => `<p class="flag ${c.status === 'open' ? 'warn' : 'info'}">Correction ${c.status}: ${esc(c.message)}</p>`).join('')}
    ${s.legacy ? '<p class="muted small">Imported from the earlier sales log.</p>' : `
    <form id="corrForm" class="stack"><label class="field">Something wrong? Ask for a correction<textarea name="msg" rows="2" placeholder="What needs changing"></textarea></label><button class="btn">Send request</button></form>
    ${isManager() && s.status === 'closed' ? `<button class="btn btn-ghost" data-action="reopen" data-id="${s.id}">Reopen shift (manager)</button>` : ''}
    ${s.status !== 'closed' || isManager() ? `<button class="btn btn-ghost danger-text" data-action="delete-shift" data-id="${s.id}" data-what="${s.status === 'day_off' ? 'day off' : 'shift'}">Delete ${s.status === 'day_off' ? 'day off' : 'this shift'}</button>` : ''}`}`);
  const f = $('#corrForm');
  if (f) f.onsubmit = async (e) => { e.preventDefault(); try { await rpc('request_correction', { p_shift: id, p_message: f.msg.value }); toast('Request sent to your manager', 'good'); closeSheet(); } catch (err) { fail(err); } };
}

// ---------------------------------------------------------------- INVOICES
/** Imported invoices keep the number exactly as printed (it may repeat or be blank). */
const invLabel = (i) => (i.number ? `#${i.number}` : i.imported ? (i.printed_number ? `#${i.printed_number} (imported)` : 'Imported, no number') : 'Draft');
/** Bottles on an invoice, read from its lines (imported invoices spell the items a few ways). */
function invBottles(lines) {
  const t = { ww: 0, mf: 0, extras: 0, incentive: 0 };
  for (const l of lines) {
    if (/waka/i.test(l.item)) t.ww += l.qty;
    else if (/micro/i.test(l.item)) t.mf += l.qty;
    else if (l.kind === 'extras' || /extra/i.test(l.item)) t.extras += l.amount_cents;
    else t.incentive += l.amount_cents;
  }
  return t;
}

async function renderInvoices(selectedEnd) {
  const W = [S.org.week_start_dow, S.org.week_length_days];
  const end = selectedEnd || periodEnd(addDays(todayKey(), -1), ...W);
  const [invs, profile] = await Promise.all([
    select('invoices', (q) => q.eq('employee_id', S.me.id).order('period_end', { ascending: false })),
    select('invoice_profiles', (q) => q.eq('employee_id', S.me.id)),
  ]);
  const live = invs.filter((i) => i.status !== 'void');
  const allLines = live.length ? await select('invoice_lines', (q) => q.in('invoice_id', live.map((i) => i.id)).order('position')) : [];
  const linesOf = (id) => allLines.filter((l) => l.invoice_id === id);
  // Every week back to the first invoice, plus each invoice's own end date (imported ones may end on a Monday).
  const earliest = live.reduce((m, i) => (i.period_start < m ? i.period_start : m), addDays(todayKey(), -70));
  const set = new Set(live.map((i) => i.period_end));
  for (let k = periodEnd(todayKey(), ...W); k >= earliest; k = addDays(k, -7)) set.add(k);
  set.add(end);
  const ends = [...set].sort().reverse();
  const invFor = (k) => live.find((i) => i.period_end === k);
  const inv = invFor(end);
  const lines = inv ? linesOf(inv.id) : [];
  const from = inv?.period_start || addDays(end, -(S.org.week_length_days - 1));
  const [inc, shifts] = await Promise.all([
    select('weekly_adjustments', (q) => q.eq('employee_id', S.me.id).eq('period_end', end).eq('kind', 'incentive')),
    select('shifts', (q) => q.eq('employee_id', S.me.id).gte('business_date', from).lte('business_date', end).neq('status', 'cancelled').order('business_date')),
  ]);
  const snaps = shifts.length ? await select('reconciliation_snapshots', (q) => q.in('shift_id', shifts.map((x) => x.id)).order('created_at', { ascending: false })) : [];
  const b = invBottles(lines);
  const issued = live.filter((i) => i.status !== 'draft');
  const thumbs = await signedUrls('invoices', issued.map((i) => i.photo_path).filter(Boolean)).catch(() => ({}));
  const all = issued.reduce((t, i) => { const x = invBottles(linesOf(i.id)); t.ww += x.ww; t.mf += x.mf; t.total += i.total_cents; return t; }, { ww: 0, mf: 0, total: 0 });
  const days = shifts.map((sh) => {
    const sn = snaps.find((x) => x.shift_id === sh.id);
    const u = sn?.units || {};
    return `<tr><th>${dayLabel(sh.business_date)}</th>${sh.status === 'day_off' ? '<td colspan="5" class="muted">Day off</td>' : `<td>${u.WW ?? u.ww ?? 0}</td><td>${u.MF ?? u.mf ?? 0}</td><td>${sn ? money(sn.card_cents) : '—'}</td><td>${sn ? money(sn.cash_sales_cents) : '—'}</td><td>${sn ? money(sn.card_cents + sn.cash_sales_cents) : '—'}</td>`}</tr>`;
  }).join('');
  view.innerHTML = `
    <section class="card"><div class="row-between"><h2>Invoice</h2>
      <select id="weekPick" aria-label="Week">${ends.map((k) => { const i = invFor(k); return `<option value="${k}" ${k === end ? 'selected' : ''}>w/e ${dayLabel(k)}${k.slice(0, 4) !== todayKey().slice(0, 4) ? `/${k.slice(2, 4)}` : ''}${i && i.status !== 'draft' ? ` · ${invLabel(i).replace(' (imported)', '')} · ${moneyShort(i.total_cents)}` : ''}</option>`; }).join('')}</select></div>
      ${!profile.length ? '<p class="flag block">Add your invoice details in Settings first.</p>' : ''}
      ${inv ? `<div class="row-between"><span class="chip ${inv.status === 'paid' ? 'good' : inv.status === 'draft' ? '' : 'warn'}">${inv.status === 'draft' ? 'Draft' : `${invLabel(inv)} · ${inv.status}`}</span>
        <span class="muted small">${dayLabel(inv.period_start)} – ${dayLabel(inv.period_end)}${inv.issue_date ? ` · dated ${invoiceDate(inv.issue_date)}` : ''}</span></div>` : ''}
      ${!inv || inv.status === 'draft' ? `<form id="incForm" class="row-2 inline-form"><label class="field">This week's incentive<input name="inc" inputmode="decimal" value="${inc[0] ? (inc[0].amount_cents / 100).toFixed(2) : ''}" placeholder="0.00"></label><button class="btn">Save</button></form>` : ''}
      ${inv ? `<div class="kpis">${kpi('Wakawax sold', b.ww, 'bottles')}${kpi('Microfibre sold', b.mf, 'cloths')}${kpi('Extras', money(b.extras))}${kpi('Incentives', money(b.incentive))}</div>
        <div class="table-wrap"><table><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>
        ${lines.map((l) => `<tr><th>${esc(l.item)}</th><td>${l.qty}</td><td>${money(l.rate_cents)}</td><td class="${l.amount_cents < 0 ? 'down' : ''}">${money(l.amount_cents)}</td></tr>`).join('')}</tbody>
        <tfoot>${inv.gst_cents ? `<tr><th>GST</th><td></td><td></td><td>${money(inv.gst_cents)}</td></tr>` : ''}<tr><th>Total</th><td></td><td></td><td>${money(inv.total_cents)}</td></tr></tfoot></table></div>
        ${(inv.flags || []).map((f) => `<p class="flag ${f.level}">${esc(f.message)}</p>`).join('')}` : '<p class="muted">No invoice for this week yet.</p>'}
      ${days ? `<h3>Day by day</h3><div class="table-wrap"><table><thead><tr><th>Day</th><th>WW</th><th>MF</th><th>Card</th><th>Cash</th><th>Taken</th></tr></thead><tbody>${days}</tbody></table></div>`
        : inv?.imported ? '<p class="muted small">Imported invoice: no daily sales were logged in the app for this week.</p>' : ''}
      <div class="btn-row">
        ${!inv || inv.status === 'draft' ? `<button class="btn" data-action="build-invoice" data-end="${end}">${inv ? 'Refresh' : 'Build draft'}</button>` : ''}
        ${inv?.status === 'draft' ? `<button class="btn btn-primary" data-action="issue-invoice" data-id="${inv.id}">Issue invoice</button>` : ''}
        ${inv && inv.status !== 'draft' ? `<button class="btn btn-primary" data-action="pdf-invoice" data-id="${inv.id}">Download PDF</button>` : ''}
        ${inv && ['issued', 'overdue'].includes(inv.status) ? `<button class="btn" data-action="paid-invoice" data-id="${inv.id}">Mark paid</button><button class="btn btn-ghost" data-action="revise-invoice" data-id="${inv.id}">Correct it</button>` : ''}
      </div></section>
    <section class="card"><h2>All invoices</h2>
      ${issued.length ? `<div class="kpis">${kpi('Invoices', issued.length)}${kpi('Total billed', money(all.total))}${kpi('Wakawax sold', all.ww, 'bottles')}${kpi('Microfibre sold', all.mf, 'cloths')}</div>` : ''}
      <ul class="list reveal-list">${issued.map((i) => { const x = invBottles(linesOf(i.id)); return `<li class="sale" data-action="invoice-sheet" data-id="${i.id}" role="button" tabindex="0">
      <div class="inv-row">${i.photo_path && thumbs[i.photo_path] ? `<img class="inv-thumb" src="${esc(thumbs[i.photo_path])}" alt="" loading="lazy">` : ''}
      <div><strong>${invLabel(i)}${i.revision > 1 ? ` (rev ${i.revision})` : ''}</strong><span class="muted small">${i.imported ? longDate(i.issue_date) : `w/e ${dayLabel(i.period_end)}`} · ${x.ww} WW · ${x.mf} MF · ${i.status}</span></div></div><span class="sale-right">${money(i.total_cents)}</span></li>`; }).join('') || '<li class="empty">None issued yet.</li>'}</ul></section>`;
  reveal();
  $('#weekPick').onchange = (e) => renderInvoices(e.target.value);
  const f = $('#incForm');
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    const c = parseMoney(f.inc.value || '');
    if (c === null) return toast('Enter the incentive ($0 if none)', 'bad');
    try { await rpc('add_weekly_adjustment', { p_period_end: end, p_kind: 'incentive', p_amount_cents: c }); await rpc('generate_invoice', { p_period_end: end }); renderInvoices(end); toast('Incentive saved', 'good'); } catch (err) { fail(err); }
  };
}

/** Tap an invoice: it opens over the list (no scrolling back up) with the original photo and its numbers. */
async function invoiceSheet(id) {
  const [[inv], lines] = await Promise.all([select('invoices', (q) => q.eq('id', id)), select('invoice_lines', (q) => q.eq('invoice_id', id).order('position'))]);
  if (!inv) return;
  const photo = inv.photo_path ? await signedUrl('invoices', inv.photo_path, 900).catch(() => null) : null;
  const b = invBottles(lines);
  openSheet(`
    <div class="row-between"><h2>${invLabel(inv)}${inv.revision > 1 ? ` · rev ${inv.revision}` : ''}</h2>
      <span class="chip ${inv.status === 'paid' ? 'good' : inv.status === 'draft' ? '' : 'warn'}">${inv.status}</span></div>
    <p class="muted small" style="margin:-6px 0 0">${inv.issue_date ? invoiceDate(inv.issue_date) : ''} · ${dayLabel(inv.period_start)} – ${dayLabel(inv.period_end)}</p>
    ${photo ? `<div class="photo-wrap"><img class="inv-photo" src="${esc(photo)}" alt="Photo of invoice ${esc(invLabel(inv))}" data-action="zoom-photo"></div>
      <a class="link small" href="${esc(photo)}" target="_blank" rel="noopener">Open full size</a>`
      : `<p class="notice">No photo on this invoice yet.</p>`}
    <div class="kpis">${kpi('Wakawax sold', b.ww, 'bottles')}${kpi('Microfibre sold', b.mf, 'cloths')}${kpi('Extras', money(b.extras))}${kpi('Incentives', money(b.incentive))}</div>
    <div class="table-wrap"><table><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>
      ${lines.map((l) => `<tr><th>${esc(l.item)}</th><td>${l.qty}</td><td>${money(l.rate_cents)}</td><td class="${l.amount_cents < 0 ? 'down' : ''}">${money(l.amount_cents)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><th>Total</th><td></td><td></td><td>${money(inv.total_cents)}</td></tr></tfoot></table></div>
    <div class="btn-row">
      ${inv.status !== 'draft' ? `<button class="btn btn-primary" data-action="pdf-invoice" data-id="${inv.id}">Download PDF</button>` : ''}
      <label class="btn file-btn">${photo ? 'Replace photo' : 'Add photo'}<input type="file" accept="image/*" data-action="invoice-photo" data-id="${inv.id}" hidden></label>
    </div>`);
}

async function downloadInvoice(id) {
  const [inv] = await select('invoices', (q) => q.eq('id', id));
  if (!inv?.snapshot) return toast('Issue the invoice first', 'bad');
  const number = inv.number ?? inv.printed_number ?? '';
  const blob = await invoicePdf({ number, date: invoiceDate(inv.issue_date), profile: inv.snapshot.profile, lines: inv.snapshot.lines,
    subtotal_cents: inv.subtotal_cents, gst_cents: inv.gst_cents, total_cents: inv.total_cents });
  const name = `Invoice-${number || inv.issue_date}.pdf`;
  const file = new File([blob], name, { type: 'application/pdf' });
  if (!inv.imported) uploadInvoicePdf({ orgId: S.org.id, employeeId: inv.employee_id, invoiceId: inv.id, number: inv.number, blob }).catch(() => {});
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); return; } catch { /* fall back to download */ } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------------------------------------------------------------- TEAM (managers)
async function renderTeam(range = 'week', employee = '', station = '') {
  if (!isManager()) { location.hash = '#home'; return; }
  const t = todayKey();
  const we = periodEnd(t, S.org.week_start_dow, S.org.week_length_days);
  const ranges = { today: [t, t], week: [periodStart(we, S.org.week_start_dow), t], last: [addDays(periodStart(we, S.org.week_start_dow), -7), addDays(periodStart(we, S.org.week_start_dow), -1)], month: [`${t.slice(0, 8)}01`, t], '90': [addDays(t, -89), t] };
  const [from, to] = ranges[range];
  const [d, emps, corr] = await Promise.all([
    rpc('dashboard_summary', { p_from: from, p_to: to, p_employee: employee || null, p_station: station || null }),
    select('employees', (q) => q.eq('active', true).order('full_name')),
    select('correction_requests', (q) => q.eq('status', 'open').order('created_at')),
  ]);
  const tt = d.totals; const max = Math.max(1, ...d.by_day.map((x) => x.revenue_cents));
  view.innerHTML = `
    <section class="card filters">
      <div class="seg" role="radiogroup">${Object.entries({ today: 'Today', week: 'This week', last: 'Last week', month: 'Month', 90: '90 days' }).map(([k, v]) => `<button role="radio" aria-checked="${k === range}" data-action="team-range" data-range="${k}">${v}</button>`).join('')}</div>
      <div class="row-2"><select id="fEmp"><option value="">All staff</option>${emps.map((e) => `<option value="${e.id}" ${e.id === employee ? 'selected' : ''}>${esc(e.full_name)}</option>`).join('')}</select>
      <select id="fSt"><option value="">All stations</option>${stationOptions(S.stations, station)}</select></div>
      <p class="muted small">${longDate(from)} – ${longDate(to)} · actual recorded figures only</p></section>
    <section class="kpis wide">${kpi('Sales', money(tt.expected_cents))}${kpi('Commission', money(tt.commission_cents))}
      ${S.products.map((p) => kpi(esc(p.name), d.units?.[p.code] ?? 0)).join('')}${kpi('Card', money(tt.card_cents))}${kpi('Cash', money(tt.cash_cents))}
      ${kpi('Over / short', signedMoney(tt.variance_cents))}${kpi('Sales / hour', tt.hours ? money(Math.round(tt.expected_cents / tt.hours)) : '—', tt.hours ? `${tt.hours} h logged in app` : 'no timed shifts')}</section>
    ${corr.length ? `<section class="card"><h2>Correction requests</h2><ul class="list">${corr.map((c) => `<li class="sale"><div><strong>${esc(emps.find((e) => e.id === c.requested_by)?.full_name || '')}</strong><span class="muted small">${esc(c.message)}</span></div>
      <div class="btn-row"><button class="btn btn-sm" data-action="corr" data-id="${c.id}" data-ok="1">Approve &amp; reopen</button><button class="btn btn-sm btn-ghost" data-action="corr" data-id="${c.id}" data-ok="">Reject</button></div></li>`).join('')}</ul></section>` : ''}
    <section class="card"><h2>Sales by day</h2><div class="bars">${d.by_day.map((x) => `<div class="bar" style="--h:${Math.round((x.revenue_cents / max) * 100)}%" title="${dayLabel(x.date)}: ${money(x.revenue_cents)}"><span>${dayLabel(x.date).split(' ')[1]}</span></div>`).join('') || '<p class="empty">No sales in this range.</p>'}</div></section>
    ${d.by_employee ? `<section class="card"><h2>${S.org.leaderboard_enabled ? 'Leaderboard' : 'By person'}</h2><div class="table-wrap"><table><thead><tr><th>Name</th><th>Sales</th><th>Units</th><th>Commission</th></tr></thead><tbody>
      ${d.by_employee.map((e) => `<tr><th>${esc(e.name)}</th><td>${money(e.revenue_cents)}</td><td>${e.units}</td><td>${money(e.commission_cents)}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
    <section class="card"><h2>By station</h2><div class="table-wrap"><table><thead><tr><th>Station</th><th>Sales</th><th>Units</th></tr></thead><tbody>
      ${d.by_station.map((s) => `<tr><th>${esc(s.name)}</th><td>${money(s.revenue_cents)}</td><td>${s.units}</td></tr>`).join('')}</tbody></table></div>
      <p class="muted small">Paperwork: ${Object.entries(d.paperwork).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'} · Invoices pending: ${d.pending_invoices}</p></section>`;
  $('#fEmp').onchange = (e) => renderTeam(range, e.target.value, station);
  $('#fSt').onchange = (e) => renderTeam(range, employee, e.target.value);
  view.dataset.team = JSON.stringify({ employee, station });
}

// ---------------------------------------------------------------- SETTINGS & ADMIN
/** Centre-crop a photo to a square JPEG (profile photos). */
async function squareImage(file, size) {
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas'); c.width = size; c.height = size;
  c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('Could not read that photo'))), 'image/jpeg', 0.86));
}

async function renderSettings() {
  const [profile] = await select('invoice_profiles', (q) => q.eq('employee_id', S.me.id));
  const p = profile || {};
  const stock = S.org.inventory_enabled ? await rpc('stock_levels', {}).catch(() => []) : null;
  view.innerHTML = `
    <section class="card"><div class="profile">
        <label class="photo-btn" aria-label="Change profile photo">${avatarHtml('avatar lg')}<input id="avatarInput" type="file" accept="image/*" hidden></label>
        <div><h2>${esc(S.me.full_name)}</h2><span class="muted small">${esc(S.me.invite_email)}</span><span class="chip good" style="justify-self:start">${S.me.role}</span></div></div>
      <div class="btn-row"><button class="btn" data-action="sign-out">Sign out</button>${isAdmin() ? '<a class="btn" href="#admin">Admin</a>' : ''}</div></section>
    ${stock ? `<section class="card"><h2>My stock</h2><ul class="list">${stock.map((s) => `<li class="sale"><span>${esc(s.product_name)}</span><strong>${s.on_hand}</strong></li>`).join('')}</ul>
      <form id="stockForm" class="stack"><div class="row-2"><select name="product">${S.products.map((p2) => `<option value="${p2.code}">${esc(p2.name)}</option>`).join('')}</select>
      <select name="kind"><option value="received">Received</option><option value="opening">Opening stock</option><option value="damaged">Damaged</option><option value="demo">Used for demo</option><option value="transfer_out">Transferred out</option><option value="transfer_in">Transferred in</option><option value="count_adjust">Count correction (+/-)</option></select></div>
      <div class="row-2"><input name="qty" inputmode="numeric" placeholder="Qty"><input name="note" placeholder="Note"></div><button class="btn">Record</button></form></section>` : ''}
    <section class="card"><h2>Invoice details</h2><p class="muted small">Printed on your weekly invoices. Only you and administrators can see these.</p>
      <form id="profileForm" class="stack">
        <label class="field">Your legal or business name<input name="legal_name" value="${esc(p.legal_name || S.me.full_name)}" required></label>
        <label class="field">Your ABN<input name="abn" inputmode="numeric" value="${esc(p.abn || '')}"></label>
        <label class="field">Bill to<input name="bill_to_name" value="${esc(p.bill_to_name || '')}" required></label>
        <label class="field">Bill-to ABN<input name="bill_to_abn" inputmode="numeric" value="${esc(p.bill_to_abn || '')}"></label>
        <label class="field">Bill-to address<input name="bill_to_address" value="${esc(p.bill_to_address || '')}"></label>
        <div class="row-2"><label class="field">Next invoice #<input name="next" inputmode="numeric" value="${esc(p.next_invoice_number || 1)}"></label>
        <label class="field">Payment terms (days)<input name="terms" inputmode="numeric" value="${esc(p.payment_terms_days || 7)}"></label></div>
        <label class="check"><input type="checkbox" name="gst" ${p.gst_registered ? 'checked' : ''}> Registered for GST (adds 10%)</label>
        <button class="btn btn-primary">Save details</button></form></section>`;
  $('#avatarInput').onchange = async (e) => {
    const file = e.target.files?.[0]; if (!file) return;
    try {
      toast('Uploading photo…');
      const blob = await squareImage(file, 512);
      const path = await uploadImage({ bucket: 'avatars', orgId: S.org.id, employeeId: S.me.id, folder: 'avatar', name: 'me', blob });
      await rpc('set_my_avatar', { p_path: path });
      S.me.avatar_path = path; await loadAvatar(); renderSettings(); toast('Profile photo updated', 'good');
    } catch (err) { fail(err); }
  };
  $('#profileForm').onsubmit = async (e) => {
    e.preventDefault(); const f = e.target;
    try {
      await rpc('upsert_invoice_profile', { p_profile: { legal_name: f.legal_name.value, abn: f.abn.value.replace(/\s/g, '') || null, bill_to_name: f.bill_to_name.value,
        bill_to_abn: f.bill_to_abn.value || null, bill_to_address: f.bill_to_address.value || null, next_invoice_number: +f.next.value || 1,
        payment_terms_days: +f.terms.value || 7, gst_registered: f.gst.checked } });
      toast('Saved', 'good');
    } catch (err) { fail(err); }
  };
  const sf = $('#stockForm');
  if (sf) sf.onsubmit = async (e) => {
    e.preventDefault();
    try { await rpc('record_inventory', { p_product_code: sf.product.value, p_kind: sf.kind.value, p_qty: parseInt(sf.qty.value, 10), p_note: sf.note.value || null }); toast('Recorded', 'good'); renderSettings(); } catch (err) { fail(err); }
  };
}

const FORM_SOURCES = ['business_date', 'business_date_dmy', 'employee_name', 'employee_email', 'station_name', 'station_region', 'ww_units', 'mf_units',
  'card_total', 'cash_total', 'actual_total', 'expected_total', 'variance', 'commission', 'handed_over', 'notes'];

async function renderAdmin() {
  if (!isAdmin()) { location.hash = '#home'; return; }
  const [emps, assignments, forms, audit, comm] = await Promise.all([
    select('employees', (q) => q.order('full_name')), select('employee_stations'),
    select('form_configs', (q) => q.order('created_at', { ascending: false })),
    select('audit_log', (q) => q.order('at', { ascending: false }).limit(30)),
    select('commission_rules', (q) => q.order('effective_from', { ascending: false })),
  ]);
  const o = S.org; const form = forms[0];
  const curComm = (pid) => comm.filter((c) => c.product_id === pid && !c.employee_id && c.effective_from <= todayKey())[0]?.rate_cents;
  view.innerHTML = `
    <section class="card"><h2>Staff</h2><ul class="list">${emps.map((e) => `<li class="sale"><div><strong>${esc(e.full_name)}</strong><span class="muted small">${esc(e.invite_email)} · ${e.role}${e.user_id ? '' : ' · not signed up yet'}${e.active ? '' : ' · inactive'}</span></div></li>`).join('')}</ul>
      <form id="empForm" class="stack"><h3>Invite or update someone</h3><div class="row-2"><input name="email" type="email" placeholder="Email" required><input name="name" placeholder="Full name" required></div>
      <div class="row-2"><select name="role"><option value="rep">Sales rep</option><option value="manager">Manager</option><option value="admin">Administrator</option></select>
      <select name="manager"><option value="">No manager</option>${emps.filter((e) => e.role !== 'rep').map((e) => `<option value="${e.id}">${esc(e.full_name)}</option>`).join('')}</select></div>
      <label class="check"><input type="checkbox" name="active" checked> Active</label><button class="btn">Save person</button>
      <p class="muted small">They then open the app and choose "Create your account" with this email.</p></form></section>
    <section class="card"><h2>Petrol stations</h2>
      <div class="table-wrap"><table><thead><tr><th>Station</th>${emps.filter((e) => e.role === 'rep' || e.role === 'admin').map((e) => `<th>${esc(e.full_name.split(' ')[0])}</th>`).join('')}</tr></thead><tbody>
      ${S.stations.map((s) => `<tr><th>${esc(s.name)}<span class="muted small"> ${esc(s.region || '')}</span></th>${emps.filter((e) => e.role === 'rep' || e.role === 'admin').map((e) => `<td><input type="checkbox" aria-label="${esc(e.full_name)} at ${esc(s.name)}" data-action="assign" data-emp="${e.id}" data-st="${s.id}" ${assignments.some((a) => a.employee_id === e.id && a.station_id === s.id) ? 'checked' : ''}></td>`).join('')}</tr>`).join('')}
      </tbody></table></div><p class="muted small">Someone with no ticks can work at any station.</p>
      <form id="stForm" class="stack"><div class="row-2"><input name="name" placeholder="Station name" required><input name="region" placeholder="Region"></div><input name="address" placeholder="Address"><button class="btn">Add station</button></form></section>
    <section class="card"><h2>Prices &amp; commission</h2><p class="muted small">New rates apply from the date you choose. Past sales keep the rates they were recorded with.</p>
      <div class="table-wrap"><table><thead><tr><th>Product</th><th>Price now</th><th>Commission now</th></tr></thead><tbody>
      ${S.products.map((p) => `<tr><th>${esc(p.name)}</th><td>${money(currentPrice(p.id, null))}</td><td>${money(curComm(p.id))}</td></tr>`).join('')}</tbody></table></div>
      <form id="rateForm" class="stack"><div class="row-2"><select name="product">${S.products.map((p) => `<option value="${p.code}">${esc(p.name)}</option>`).join('')}</select>
      <select name="what"><option value="price">Retail price</option><option value="commission">Commission per unit</option></select></div>
      <div class="row-2"><input name="amount" inputmode="decimal" placeholder="Amount e.g. 25.00" required><input name="from" type="date" value="${todayKey()}" required></div>
      <select name="employee"><option value="">Everyone</option>${emps.map((e) => `<option value="${e.id}">${esc(e.full_name)} only (commission)</option>`).join('')}</select>
      <button class="btn">Save new rate</button></form>
      <form id="prodForm" class="stack"><h3>Add a product</h3><div class="row-2"><input name="code" placeholder="Code e.g. SP" required><input name="name" placeholder="Name" required></div><button class="btn">Add product</button></form></section>
    <section class="card"><h2>Company settings</h2><form id="orgForm" class="stack">
      <div class="row-2"><label class="field">Week starts<select name="start">${['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((d, i) => `<option value="${i + 1}" ${o.week_start_dow === i + 1 ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
      <label class="field">Working days<select name="len">${[5, 6, 7].map((n) => `<option ${o.week_length_days === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label></div>
      <label class="field">Overs and shortages on invoices<select name="variance">
        <option value="all" ${o.variance_to_commission === 'all' ? 'selected' : ''}>Paid / deducted in full as "Extras" (current practice)</option>
        <option value="overs_only" ${o.variance_to_commission === 'overs_only' ? 'selected' : ''}>Overs paid, shortages not deducted</option>
        <option value="none" ${o.variance_to_commission === 'none' ? 'selected' : ''}>Not on invoices (manager adjustments only)</option></select></label>
      <label class="field">Flag a shift when over/short by at least<input name="alert" inputmode="decimal" value="${(o.variance_alert_cents / 100).toFixed(2)}"></label>
      <label class="check"><input type="checkbox" name="inv" ${o.inventory_enabled ? 'checked' : ''}> Track stock</label>
      <label class="check"><input type="checkbox" name="lb" ${o.leaderboard_enabled ? 'checked' : ''}> Team leaderboard</label>
      <button class="btn">Save settings</button></form></section>
    <section class="card"><h2>Google Form paperwork</h2>
      ${form ? `<p class="muted small">${esc(form.name)} · ${form.is_test ? 'TEST form' : 'LIVE form'} · ${form.verified_at ? 'verified' : 'not verified yet'}</p>` : '<p class="flag warn">Not set up. Until it is, closed shifts wait as "Not set up yet".</p>'}
      <form id="formCfg" class="stack">
        <label class="field">Respondent link (ends in /viewform)<input name="url" value="${esc(form?.form_url || '')}" placeholder="https://docs.google.com/forms/d/e/…/viewform"></label>
        <label class="field">Name<input name="name" value="${esc(form?.name || 'Daily paperwork')}"></label>
        <label class="check"><input type="checkbox" name="test" ${!form || form.is_test ? 'checked' : ''}> This is a test copy of the form</label>
        <details class="prefill-help" ${form?.field_map?.length ? '' : 'open'}><summary><strong>Quick setup from a pre-filled link</strong></summary>
          <ol class="muted small"><li>Open the form in Google Forms (editor) → ⋮ → <em>Get pre-filled link</em>.</li>
            <li>In each question type a keyword: <code>DATE</code>, <code>NAME</code>, <code>EMAIL</code>, <code>STATION</code>, <code>WW</code>, <code>MF</code>, <code>CARD</code>, <code>CASH</code>, <code>TOTAL</code>, <code>EXPECTED</code>, <code>OVER</code>, <code>COMMISSION</code>, <code>HANDOVER</code>, <code>NOTES</code>. For a date question pick any date. For a question that's always the same answer, just pick that answer.</li>
            <li><em>Get link</em> → <em>Copy link</em>, paste it here.</li></ol>
          <label class="field">Pre-filled link<textarea name="prefill" rows="3" placeholder="https://docs.google.com/forms/d/e/…/viewform?usp=pp_url&amp;entry.123=DATE…"></textarea></label>
          <button type="button" class="btn" data-action="parse-prefill">Fill in the questions below</button></details>
        <p class="muted small">Each question: its field id (entry.123…), a label for you, and where the answer comes from.</p>
        <div id="mapRows" class="stack">${(form?.field_map?.length ? form.field_map : [{ entry: '', label: '', source: 'business_date' }]).map(mapRow).join('')}</div>
        <button type="button" class="btn btn-ghost" data-action="add-map-row">Add question</button>
        <div class="btn-row"><button class="btn">Save mapping</button>${form && !form.verified_at ? `<button type="button" class="btn btn-primary" data-action="verify-form" data-id="${form.id}">I checked it: mark verified</button>` : ''}</div>
      </form></section>
    <section class="card"><h2>Recent changes</h2><ul class="list">${audit.map((a) => `<li class="sale"><div><strong>${esc(a.table_name)} ${a.action}</strong><span class="muted small">${new Date(a.at).toLocaleString('en-AU')}</span></div></li>`).join('')}</ul></section>`;

  $('#empForm').onsubmit = async (e) => { e.preventDefault(); const f = e.target;
    try { await rpc('admin_upsert_employee', { p_email: f.email.value, p_full_name: f.name.value, p_role: f.role.value, p_manager: f.manager.value || null, p_active: f.active.checked }); toast('Saved', 'good'); renderAdmin(); } catch (err) { fail(err); } };
  $('#stForm').onsubmit = async (e) => { e.preventDefault(); const f = e.target;
    try { await rpc('admin_upsert_station', { p_name: f.name.value, p_region: f.region.value || null, p_address: f.address.value || null }); await loadBase(); renderAdmin(); } catch (err) { fail(err); } };
  $('#rateForm').onsubmit = async (e) => { e.preventDefault(); const f = e.target; const c = parseMoney(f.amount.value);
    if (c === null) return toast('Enter an amount', 'bad');
    if (!(await ask(`Set ${f.what.value} for ${f.product.value} to ${money(c)} from ${longDate(f.from.value)}? Sales before that date are not affected.`))) return;
    try {
      if (f.what.value === 'price') await rpc('admin_set_price', { p_product_code: f.product.value, p_price_cents: c, p_effective_from: f.from.value });
      else await rpc('admin_set_commission', { p_product_code: f.product.value, p_rate_cents: c, p_effective_from: f.from.value, p_employee: f.employee.value || null });
      await loadBase(); renderAdmin(); toast('Rate saved', 'good');
    } catch (err) { fail(err); } };
  $('#prodForm').onsubmit = async (e) => { e.preventDefault(); const f = e.target;
    try { await rpc('admin_upsert_product', { p_code: f.code.value, p_name: f.name.value, p_sort_order: S.products.length + 1 }); await loadBase(); renderAdmin(); toast('Product added. Set its price and commission.', 'good'); } catch (err) { fail(err); } };
  $('#orgForm').onsubmit = async (e) => { e.preventDefault(); const f = e.target; const a = parseMoney(f.alert.value);
    try { await rpc('admin_update_org', { p_settings: { week_start_dow: +f.start.value, week_length_days: +f.len.value, variance_to_commission: f.variance.value,
      variance_alert_cents: a ?? 2000, inventory_enabled: f.inv.checked, leaderboard_enabled: f.lb.checked } }); await loadBase(); toast('Settings saved', 'good'); } catch (err) { fail(err); } };
  $('#formCfg').onsubmit = async (e) => { e.preventDefault(); const f = e.target;
    const map = [...document.querySelectorAll('.map-row')].map((r) => ({ entry: r.querySelector('[name=entry]').value.trim(), label: r.querySelector('[name=label]').value.trim(),
      source: r.querySelector('[name=source]').value === 'const' ? `const:${r.querySelector('[name=const]').value}` : r.querySelector('[name=source]').value,
      required: r.querySelector('[name=req]').checked })).filter((m) => m.entry);
    try { await rpc('admin_save_form_config', { p_name: f.name.value, p_form_url: f.url.value.trim(), p_field_map: map, p_is_test: f.test.checked, p_id: form?.id || null }); toast('Saved. Test it with a shift, then mark it verified.', 'good'); renderAdmin(); } catch (err) { fail(err); } };
}

function mapRow(m) {
  const isConst = (m.source || '').startsWith('const:');
  return `<div class="map-row row-3"><input name="entry" placeholder="entry.123456" value="${esc(m.entry)}"><input name="label" placeholder="Question" value="${esc(m.label)}">
    <select name="source">${FORM_SOURCES.map((s) => `<option ${s === m.source ? 'selected' : ''}>${s}</option>`).join('')}<option value="const" ${isConst ? 'selected' : ''}>fixed text…</option></select>
    <input name="const" placeholder="Fixed answer" value="${esc(isConst ? m.source.slice(6) : '')}"><label class="check small"><input type="checkbox" name="req" ${m.required ? 'checked' : ''}> required</label></div>`;
}

// ---------------------------------------------------------------- actions (one delegated handler)
view.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action; const id = el.dataset.id;
  try {
    switch (a) {
      case 'add': S.cart[id] = (S.cart[id] || 0) + 1; renderSell(); break;
      case 'dec': S.cart[id] = Math.max(0, (S.cart[id] || 0) - 1); renderSell(); break;
      case 'qty': { const v = await ask('How many?', { ok: 'Set', input: 'Quantity' }); if (v === null) break; const n = parseInt(v, 10);
        if (!(n >= 0 && n <= 1000)) { toast('Enter a whole number up to 1000', 'bad'); break; } S.cart[id] = n; renderSell(); break; }
      case 'mode': S.mode = el.dataset.mode; renderSell(); break;
      case 'pay': S.pay = el.dataset.pay; renderSell(); break;
      case 'record': await recordSale(el); break;
      case 'parse-prefill': { const f = $('#formCfg'); const r = parsePrefilledLink(f.prefill.value);
        if (!r) { toast('That is not a Google Forms pre-filled link (it should contain entry.123…=)', 'bad'); break; }
        f.url.value = r.formUrl; $('#mapRows').innerHTML = r.fields.map(mapRow).join('');
        const fixed = r.fields.filter((x) => x.source.startsWith('const:')).length;
        toast(`${r.fields.length} questions found${fixed ? `, ${fixed} with a fixed answer: check those` : ''}. Review, then Save mapping.`, 'good'); break; }
      case 'void': { const why = await ask('Undo this sale? Say why.', { ok: 'Undo sale', danger: true, input: 'e.g. tapped twice' }); if (!why) break;
        await rpc('void_sale', { p_sale: id, p_reason: why }); await loadShift(); renderSell(); toast('Sale undone'); break; }
      case 'confirm-receipt': { e.preventDefault(); const f = el.closest('form'); const amt = parseMoney(f.amount.value);
        if (!amt) { toast('Type the amount shown on the receipt', 'bad'); break; }
        const res = await rpc('confirm_receipt', { p_receipt: f.dataset.receipt, p_kind: f.kind.value, p_amount_cents: amt, p_is_refund: f.refund.checked, p_provider: f.provider.value || null, p_txn_ref: f.ref.value || null });
        if (res.duplicate) { toast(res.message, 'bad'); break; }
        await refreshReceipts(); toast(f.kind.value === 'settlement' ? 'Saved as a settlement report: it is only a cross-check and does NOT add to the card total' : 'Added to the card total', f.kind.value === 'settlement' ? 'warn' : 'good'); break; }
      case 'retry-reader': { const P = await import('./paddle.js'); P.warmReader().catch(() => {}); break; }
      case 'reread-receipt': { busy(el, true); el.textContent = 'Reading…';
        try {
          const blob = await (await fetch(await signedUrl('receipts', el.dataset.path, 300))).blob();
          const ocr = await readPhoto(blob, (t) => { el.textContent = t.replace('the receipts', ''); });
          await rpc('update_receipt_reading', { p_receipt: id, p_ocr_text: ocr?.text ?? null, p_extraction: ocr?.extraction ?? null });
          const msg = await autoConfirm(id, ocr?.extraction);
          await refreshReceipts(); toast(ocr?.extraction?.reader === 'paddle' ? msg : `Still the backup reader: ${ocr?.extraction?.reader_error || 'unknown'}`, ocr?.extraction?.reader === 'paddle' ? 'good' : 'bad');
        } finally { busy(el, false); } break; }
      case 'reject-receipt': { const why = await ask('Not a receipt? Say what it is.', { ok: 'Remove', input: 'e.g. blurry duplicate' }); if (!why) break;
        await rpc('reject_receipt', { p_receipt: id, p_reason: why }); await refreshReceipts(); break; }
      case 'view-receipt': window.open(await signedUrl('receipts', el.dataset.path, 120), '_blank', 'noopener'); break;
      case 'void-payment': { const why = await ask('Remove this payment?', { ok: 'Remove', danger: true, input: 'Reason' }); if (!why) break;
        await rpc('void_payment', { p_payment: id, p_reason: why }); await refreshReceipts(); break; }
      case 'void-cash': { const why = await ask('Remove this cash entry?', { ok: 'Remove', danger: true, input: 'Reason' }); if (!why) break;
        await rpc('void_cash_movement', { p_id: id, p_reason: why }); await loadShift(); renderClose(); break; }
      case 'close-shift': {
        if (outboxItems().length) { toast('Some sales have not synced yet. Wait for signal before closing.', 'bad'); break; }
        const r = S.recon; const v = r?.variance_cents;
        const msg = r?.cash_sales_cents === null ? 'Enter your cash count first.' : `Close the shift? ${v === 0 ? 'It balances.' : v > 0 ? `You are over by ${money(v)}.` : `You are short by ${money(-v)}.`} After closing, changes need a manager.`;
        if (r?.cash_sales_cents === null) { toast(msg, 'bad'); break; }
        if (!(await ask(msg, { ok: 'Close shift' }))) break;
        await rpc('close_shift', { p_shift: S.shift.id, p_notes: $('#shiftNotes')?.value || null });
        await loadShift(); renderClose(); toast('Shift closed', 'good'); break; }
      case 'open-form': { const res = await rpc('prepare_submission', { p_shift: S.shift.id });
        if (res.status !== 'ready') { toast(res.message, 'bad'); break; }
        if (res.missing?.length) toast(`Fill these in on the form: ${res.missing.join(', ')}`, 'warn');
        if (res.is_test) toast('This is the TEST form', 'warn');
        window.open(res.url, '_blank', 'noopener'); renderClose(); break; }
      case 'confirm-form': if (!(await ask('Did Google show "Your response has been recorded"? Only confirm if it did.', { ok: 'Yes, it did' }))) break;
        await rpc('confirm_submission', { p_shift: S.shift.id }); renderClose(); toast('Paperwork marked as submitted', 'good'); break;
      case 'retry-form': await rpc('retry_submission', { p_shift: S.shift.id }); renderClose(); break;
      case 'day-off': { const dd = el.dataset.date || todayKey(); if (!(await ask(`Mark ${longDate(dd)} as a day off?`))) break; await rpc('mark_day_off', { p_business_date: dd }); await loadShift(); renderHome(dd); break; }
      case 'home-week': { const nd = addDays(S.homeDay || todayKey(), +el.dataset.step); await renderHome(nd > todayKey() ? todayKey() : nd); break; }
      case 'reopen-day': { const why = await ask('Reopen this day to change it? Say why.', { ok: 'Reopen', input: 'e.g. wrong cash count' }); if (!why) break;
        await rpc('reopen_shift', { p_shift: id, p_reason: why }); S.eod = null; await loadShift(); await renderHome(S.homeDay); toast('Reopened. Change it below, then close it again.', 'good'); break; }
      case 'mark-off': if (!(await ask(`Mark ${longDate(el.dataset.date)} as a day off?`))) break; await rpc('mark_day_off', { p_business_date: el.dataset.date }); renderHistory(); break;
      case 'shift-detail': await shiftDetail(id); break;
      case 'read-notif': await supabase.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', id); await loadNotifications(); renderHome(); break;
      case 'build-invoice': await rpc('generate_invoice', { p_period_end: el.dataset.end }); renderInvoices(el.dataset.end); break;
      case 'issue-invoice': { const [inv] = await select('invoices', (q) => q.eq('id', id)); const warns = (inv.flags || []).filter((f) => f.level === 'warn');
        if (!(await ask(`Issue this invoice for ${money(inv.total_cents)}?${warns.length ? `\n\nWarnings:\n${warns.map((w) => `• ${w.message}`).join('\n')}` : ''}\n\nIt gets the next invoice number and can then only be corrected by a new revision.`, { ok: 'Issue' }))) break;
        const res = await rpc('issue_invoice', { p_invoice: id, p_acknowledge_warnings: true }); toast(`Invoice #${res.number} issued`, 'good'); renderInvoices(inv.period_end); break; }
      case 'pdf-invoice': await downloadInvoice(id); break;
      case 'paid-invoice': await rpc('set_invoice_status', { p_invoice: id, p_status: 'paid' }); renderInvoices(); break;
      case 'revise-invoice': { const why = await ask('Correct this invoice? It will be voided and a new revision drafted.', { ok: 'Correct', input: 'What is wrong' }); if (!why) break;
        await rpc('revise_invoice', { p_invoice: id, p_reason: why }); renderInvoices(); break; }
      case 'pick-week': await renderInvoices(el.dataset.end); window.scrollTo({ top: 0, behavior: 'smooth' }); break;
      case 'invoice-sheet': await invoiceSheet(id); break;
      case 'home-day': await renderHome(el.dataset.date); break;
      case 'log-int': await logInteraction(el.dataset.kind, el); break;
      case 'undo-int': await rpc('undo_interaction', { p_id: id }); S.inter = S.inter.filter((i) => i.id !== id); renderLog(); toast('Removed'); break;
      case 'set-targets': targetsSheet(); break;
      case 'an-tab': await renderAnalytics(S.anRange, el.dataset.tab); break;
      case 'an-range': await renderAnalytics(el.dataset.range, 'overview'); break;
      case 'drill-to': { const D = S.drill; S.drill = el.dataset.level === 'all' ? { level: 'all' } : el.dataset.level === 'year' ? { level: 'year', y: D.y } : { level: 'month', y: D.y, m: D.m }; renderExplorer('out'); break; }
      case 'drill-up': { const D = S.drill; S.drill = D.level === 'week' ? { level: 'month', y: D.y, m: D.m } : D.level === 'month' ? { level: 'year', y: D.y } : { level: 'all' }; renderExplorer('out'); break; }
      case 'add-station': await addStationSheet(); break;
      case 'eod-confirm': { const sel = $('#whereSel'); if (sel && !$('#wherePick').hidden) S.eod.station = sel.value; S.eod.confirmed = true; renderClose(); setTimeout(() => $('#numbersCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60); break; }
      case 'eod-change': { $('#wherePick').hidden = false; el.hidden = true; const sel = $('#whereSel'); sel.focus(); sel.onchange = () => { S.eod.station = sel.value; $('.where-name').textContent = S.stations.find((x) => x.id === sel.value)?.name || ''; checkWhere(); }; break; }
      case 'eod-where': S.eod.confirmed = false; renderClose(); break;
      case 'eod-use': S.eod.station = id; S.eod.confirmed = true; renderClose(); toast('Station updated', 'good'); break;
      case 'eod-use-map': { const sid = await saveMapServo(S.osmChoices[0]); S.eod.station = sid; S.eod.confirmed = true; renderClose(); toast('Station saved and updated', 'good'); break; }
      case 'eod-inc': case 'eod-dec': { const i = view.querySelector(`.counter-val[data-code="${el.dataset.code}"]`); i.value = Math.max(0, Math.min(1000, (parseInt(i.value, 10) || 0) + (a === 'eod-inc' ? 1 : -1))); S.eod.paint(); i.classList.remove('bump'); void i.offsetWidth; i.classList.add('bump'); break; }
      case 'eod-close': await submitEod(true); break;
      case 'amt-add': { const box = el.closest('form').querySelector('.amts'); box.insertAdjacentHTML('beforeend', '<div class="amt-row unclear"><input class="amt" inputmode="decimal" placeholder="0.00" aria-label="Receipt amount"><span class="faint small">added by you</span><button type="button" class="btn btn-sm btn-ghost" data-action="amt-del">Remove</button></div>'); box.lastElementChild.querySelector('input').focus(); syncMulti(el.closest('form')); break; }
      case 'amt-del': { const f = el.closest('form'); el.closest('.amt-row').remove(); syncMulti(f); break; }
      case 'eod-manual-card': {
        const amt = await ask('Card payment without a receipt: how much?', { ok: 'Next', input: '0.00' }); if (amt === null) break;
        const c = parseMoney(amt); if (!c) { toast('Enter an amount like 25 or 25.50', 'bad'); break; }
        const why = await ask('Why is there no receipt?', { ok: 'Add', input: 'e.g. printer out of paper' }); if (!why) break;
        await write('add_payment', { p_shift: S.shift.id, p_client_id: uuid(), p_method: 'card', p_amount_cents: c, p_note: why });
        await refreshReceipts(); toast(`${money(c)} added to card total`, 'good'); break; }
      case 'eod-save': await submitEod(false); break;
      case 'delete-shift': if (await deleteShift(id, el.dataset.what)) route(); break;
      case 'geo-retry': S.pos = null; await locateStations($('#startForm')); break;
      case 'team-range': { const t = JSON.parse(view.dataset.team || '{}'); renderTeam(el.dataset.range, t.employee || '', t.station || ''); break; }
      case 'corr': await rpc('resolve_correction', { p_request: id, p_approve: !!el.dataset.ok, p_note: null }); renderTeam(); break;
      case 'assign': await rpc('set_station_assignment', { p_employee: el.dataset.emp, p_station: el.dataset.st, p_assigned: el.checked }); break;
      case 'add-map-row': $('#mapRows').insertAdjacentHTML('beforeend', mapRow({ entry: '', label: '', source: 'business_date' })); break;
      case 'verify-form': if (!(await ask('Only mark verified after a test shift produced the correct answers in the form\'s responses. Continue?'))) break;
        await rpc('admin_verify_form_config', { p_id: id }); renderAdmin(); toast('Form verified and switched on', 'good'); break;
      case 'sign-out': await supabase.auth.signOut(); break;
      case 'reload': location.reload(); break;
      default: break;
    }
  } catch (err) { fail(err); }
});
$('#sheet').addEventListener('click', async (e) => {
  if (e.target === $('#sheet')) { const r = $('#sheet').getBoundingClientRect(); if (e.clientY < r.top || e.clientX < r.left || e.clientX > r.right) closeSheet(); return; }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  try {
    switch (el.dataset.action) {
      case 'zoom-photo': {
        const r = el.getBoundingClientRect();
        el.style.setProperty('--zx', `${((e.clientX - r.left) / r.width) * 100}%`); el.style.setProperty('--zy', `${((e.clientY - r.top) / r.height) * 100}%`);
        el.classList.toggle('zoom'); break; }
      case 'pdf-invoice': await downloadInvoice(el.dataset.id); break;
      case 'delete-shift': if (await deleteShift(el.dataset.id, el.dataset.what)) { closeSheet(); route(); } break;
      case 'reopen': {
        const why = await ask('Reopen this shift so it can be corrected?', { ok: 'Reopen', input: 'Reason' });
        if (!why) break;
        await rpc('reopen_shift', { p_shift: el.dataset.id, p_reason: why }); closeSheet(); toast('Reopened'); await loadShift(); route(); break; }
      default: break;
    }
  } catch (err) { fail(err); }
});
$('#sheet').addEventListener('change', async (e) => {
  const input = e.target.closest('[data-action="invoice-photo"]');
  if (!input?.files?.[0]) return;
  try {
    const [inv] = await select('invoices', (q) => q.eq('id', input.dataset.id));
    toast('Uploading photo…');
    const blob = await compressImage(input.files[0], { maxSide: 1800, quality: 0.82 });
    // Stored in the invoice owner's folder; only they (or an admin acting as them) can add it.
    const path = await uploadImage({ bucket: 'invoices', orgId: S.org.id, employeeId: inv.employee_id, folder: 'photos', name: inv.id, blob });
    await rpc('set_invoice_photo', { p_invoice: inv.id, p_path: path });
    toast('Photo added', 'good'); await invoiceSheet(inv.id);
    if ((location.hash.slice(1) || 'home').startsWith('invoices')) renderInvoices(inv.period_end);
  } catch (err) { fail(err); }
});

// ---------------------------------------------------------------- router & boot
const ROUTES = { home: () => renderHome(), log: renderLog, sell: renderLog, analytics: () => renderAnalytics(), insights: renderInsights, profile: renderProfile, receipts: renderReceipts, close: renderClose, history: renderHistory, invoices: renderInvoices, team: renderTeam, settings: renderSettings, admin: renderAdmin };

async function route() {
  const name = (location.hash.slice(1) || 'home').split('?')[0];
  if (name === 'set-password') return renderSetPassword();
  if (!S.user) return renderAuth();
  if (!S.me) {
    view.innerHTML = `<section class="auth"><h1>Account not set up</h1><p class="muted">You're signed in as ${esc(S.user.email)}, but no administrator has invited this email yet. Ask your manager to add you, then sign in again.</p><button class="btn" data-action="sign-out">Sign out</button></section>`;
    return;
  }
  document.body.classList.remove('signed-out');
  setNav(name);
  // Logging and selling are always for today; only Home (and its paperwork) can work on a past day.
  if (!['home', 'close', 'receipts'].includes(name) && S.dayKey) await setWorkDay(null);
  const fn = ROUTES[name] || renderHome;
  const changed = route.last !== name; route.last = name;
  if (changed) { showHeader(); window.scrollTo(0, 0); }
  const skel = setTimeout(() => { view.innerHTML = '<div class="skel tall"></div><div class="skel"></div><div class="skel short"></div>'; }, 140);
  try { await fn(); } catch (e) { view.innerHTML = `<section class="card"><h2>Something went wrong</h2><p class="flag bad">${esc(e.message)}</p><button class="btn" data-action="reload">Reload</button></section>`; }
  clearTimeout(skel);
  if (changed) {
    [...view.children].forEach((c, i) => c.style.setProperty('--i', String(Math.min(i, 6))));
    view.classList.remove('enter'); void view.offsetWidth; view.classList.add('enter');
    clearTimeout(route.t); route.t = setTimeout(() => view.classList.remove('enter'), 900);
  }
  reveal();
  view.focus({ preventScroll: true });
}
window.addEventListener('hashchange', route);

async function boot(session) {
  S.user = session?.user || null;
  if (S.user) {
    try { await loadBase(); if (S.me) await Promise.all([loadShift(), loadNotifications()]); } catch (e) { fail(e); }
  } else { S.me = null; }
  renderSyncState();
  route();
  if (S.me && outboxItems().length) syncNow();
}

supabase.auth.onAuthStateChange((event, session) => {
  if (event === 'PASSWORD_RECOVERY') { location.hash = '#set-password'; return; }
  if (['SIGNED_IN', 'SIGNED_OUT', 'INITIAL_SESSION'].includes(event)) {
    if ((session?.user?.id || null) !== (S.user?.id || null) || event === 'INITIAL_SESSION') boot(session);
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
