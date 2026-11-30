import { supabase, rpc, select, write, flushOutbox, outboxItems, onOutboxChange, uuid,
  uploadReceipt, queueUpload, dropUpload, pendingUploads, signedUrl, signedUrls, uploadImage, uploadInvoicePdf } from './api.js';
import { money, moneyShort, signedMoney, parseMoney, todayKey, addDays, periodEnd, periodStart, dayLabel, longDate,
  invoiceDate, timeOf, esc } from './util.js';
import { sha256Hex, compressImage, readReceipt } from './receipts.js';
import { invoicePdf } from './invoice-pdf.js';

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');

const S = {
  user: null, me: null, org: null, products: [], prices: [], stations: [], myStations: [],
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

async function loadShift() {
  const rows = await select('shifts', (q) => q.eq('employee_id', S.me.id).eq('business_date', todayKey()).neq('status', 'cancelled'));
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
  } else { S.sales = []; S.recon = null; }
}

async function loadNotifications() {
  S.notifications = await select('notifications', (q) => q.is('read_at', null).order('created_at', { ascending: false }).limit(20));
  const b = $('#notifBadge');
  b.textContent = S.notifications.length; b.hidden = !S.notifications.length;
}

// ---------------------------------------------------------------- shell
function setNav(route) {
  const r = ['sell', 'close'].includes(route) ? 'home' : route === 'admin' ? 'settings' : route;
  document.querySelectorAll('.tabbar a').forEach((a) => a.setAttribute('aria-current', a.dataset.route === r ? 'page' : 'false'));
  $('#teamTab').hidden = !isManager();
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

async function renderHome() {
  const r = S.recon; const sh = S.shift;
  const weekEnd = periodEnd(todayKey(), S.org.week_start_dow, S.org.week_length_days);
  const week = await rpc('dashboard_summary', { p_from: periodStart(weekEnd, S.org.week_start_dow), p_to: todayKey(), p_employee: S.me.id }).catch(() => null);
  let shiftCard;
  if (!sh) {
    shiftCard = `<section class="card hero-card">
      <h2>Start today's shift</h2><p class="muted">${longDate(todayKey())}</p>
      <form id="startForm" class="stack">
        <label class="field">Petrol station<select name="station" required>
          ${S.myStations.length ? stationOptions(S.myStations, lastStation()) : '<option value="">No stations set up yet</option>'}
        </select></label>
        <p id="geoNote" class="geo-note" aria-live="polite"></p>
        <button type="button" class="link add-servo" data-action="add-station">+ Servo not listed? Add it</button>
        <label class="field">Cash float at start<input name="float" inputmode="decimal" placeholder="0.00" autocomplete="off" value="${esc(lastFloat())}"></label>
        <button class="btn btn-primary btn-lg">Start shift</button>
      </form>
      <button class="link" data-action="day-off">Not working today? Mark a day off</button>
    </section>`;
  } else if (sh.status === 'day_off') {
    shiftCard = `<section class="card"><h2>Day off</h2><p class="muted">${longDate(sh.business_date)} is marked as a day off.</p>
      <button class="btn btn-ghost" data-action="delete-shift" data-id="${sh.id}" data-what="day off">Working after all? Undo day off</button></section>`;
  } else if (sh.status === 'closed') {
    shiftCard = `<section class="card"><div class="row-between"><h2>Shift closed</h2><span class="chip good">Closed ${sh.closed_at ? timeOf(sh.closed_at) : ''}</span></div>
      ${reconSummary(r)}<a class="btn btn-lg" href="#close">Paperwork &amp; details</a></section>`;
  } else {
    const st = S.stations.find((s) => s.id === sh.station_id);
    shiftCard = `<section class="card hero-card">
      <div class="row-between"><h2>On shift</h2><span class="chip good">Since ${timeOf(sh.opened_at)}</span></div>
      <p class="muted">${esc(st?.name || 'No station')}</p>
      <div class="kpis" id="shiftStats">${shiftStatsHtml()}</div>
      <a class="btn btn-primary btn-lg" href="#close">End of day</a>
      <button class="link" data-action="delete-shift" data-id="${sh.id}" data-what="shift">Started by mistake? Delete this shift</button>
    </section>`;
  }
  const notes = S.notifications.map((n) => `<li class="notif"><div><strong>${esc(n.title)}</strong>${n.body ? `<span class="muted">${esc(n.body)}</span>` : ''}</div>
    <div class="notif-actions">${n.link ? `<a class="btn btn-sm" href="${esc(n.link)}">Open</a>` : ''}<button class="btn btn-sm btn-ghost" data-action="read-notif" data-id="${n.id}">Dismiss</button></div></li>`).join('');
  const onShift = sh && sh.status === 'open';
  view.innerHTML = `
    ${shiftCard}
    ${onShift ? '<div class="section-title"><h2>Quick sale</h2></div><div id="sellArea" class="sell-area"></div>' : ''}
    ${notes ? `<section class="card"><h2>Needs attention</h2><ul class="list">${notes}</ul></section>` : ''}
    ${week ? `<section class="card"><div class="row-between"><h2>This week</h2><span class="muted small">to ${dayLabel(weekEnd)}</span></div>
      <div class="kpis">${kpi('Commission', money(week.totals.commission_cents), 'before incentive')}${kpi('Sales', money(week.totals.expected_cents))}
      ${S.products.map((p) => kpi(esc(p.name), week.units?.[p.code] ?? 0)).join('')}${kpi('Over / short', signedMoney(week.totals.variance_cents))}</div></section>` : ''}`;
  if (onShift) renderSell();
  const f = $('#startForm');
  if (f) locateStations(f);
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button');
    const flt = f.float.value.trim() ? parseMoney(f.float.value) : 0;
    if (flt === null) return toast('Float must be an amount like 50 or 50.00', 'bad');
    busy(btn, true);
    try {
      if (f.station.value.startsWith('map:')) { const o = S.osmChoices[+f.station.value.slice(4)]; const sid = await saveMapServo(o); f.station.innerHTML = `<option value="${sid}" selected>${esc(o.name)}</option>`; }
      try { localStorage.setItem('ww.lastStation', f.station.value); localStorage.setItem('ww.lastFloat', f.float.value.trim()); } catch { /* private mode */ } await rpc('start_shift', { p_station: f.station.value || null, p_opening_float_cents: flt }); await loadShift(); toast('Shift started. Tap End of day when you finish.', 'good'); route(); } catch (err) { fail(err); } finally { busy(btn, false); }
  };
}

function shiftStatsHtml() {
  const r = S.recon;
  return `${S.products.map((p) => kpi(esc(p.name), r?.units?.[p.code] ?? 0)).join('')}${kpi('Sales today', money(r?.expected_cents ?? 0))}${kpi('Commission today', money(r?.commission_cents ?? 0))}`;
}

function reconSummary(r) {
  if (!r) return '';
  const v = r.variance_cents;
  return `<dl class="recon">
    <dt>Sales (expected)</dt><dd>${money(r.expected_cents)}</dd>
    <dt>Card (verified)</dt><dd>${money(r.card_cents)}</dd>
    ${r.other_cents ? `<dt>Other payments</dt><dd>${money(r.other_cents)}</dd>` : ''}
    <dt>Cash taken</dt><dd>${r.cash_sales_cents === null ? '<span class="muted">count needed</span>' : money(r.cash_sales_cents)}</dd>
    <dt class="strong">Over / short</dt><dd class="strong ${v > 0 ? 'up' : v < 0 ? 'down' : ''}">${v === null ? '—' : v === 0 ? 'Balanced' : signedMoney(v)}</dd>
    <dt>Commission</dt><dd>${money(r.commission_cents)}</dd>
  </dl>
  ${(r.flags || []).map((f) => `<p class="flag ${f.level}">${esc(f.message)}</p>`).join('')}`;
}

// ---------------------------------------------------------------- SELL
function cartTotal() {
  return S.products.reduce((t, p) => t + (S.cart[p.id] || 0) * (currentPrice(p.id, S.shift?.station_id) || 0), 0);
}

/** Quick sale lives on Home, under the shift card. Re-renders only its own area (and the shift stats). */
function renderSell() {
  const area = $('#sellArea');
  if (!area) return; // not on Home
  if (!S.shift || S.shift.status !== 'open') { area.innerHTML = ''; return; }
  const stats = $('#shiftStats'); if (stats) stats.innerHTML = shiftStatsHtml();
  const aggregate = S.shift.entry_mode === 'aggregate';
  const pending = outboxItems().filter((i) => i.args.p_shift === S.shift.id && i.fn === 'record_sale');
  const total = cartTotal();
  const tiles = S.products.map((p) => {
    const price = currentPrice(p.id, S.shift.station_id);
    const q = S.cart[p.id] || 0;
    return `<div class="tile ${q ? 'on' : ''}">
      <button class="tile-main" data-action="add" data-id="${p.id}" ${price === null ? 'disabled' : ''}>
        <span class="tile-name">${esc(p.name)}</span><span class="tile-price">${price === null ? 'No price set' : money(price)}</span></button>
      <div class="stepper">
        <button class="step" data-action="dec" data-id="${p.id}" aria-label="One less ${esc(p.name)}">−</button>
        <button class="qty" data-action="qty" data-id="${p.id}" aria-label="Type a quantity for ${esc(p.name)}">${q}</button>
        <button class="step" data-action="add" data-id="${p.id}" aria-label="One more ${esc(p.name)}">+</button>
      </div></div>`;
  }).join('');
  const recent = [
    ...pending.map((i) => ({ pending: true, created_at: i.queuedAt, kind: i.args.p_kind, lines: i.args.p_lines, total: null })),
    ...S.sales.slice(0, 25).map((s) => ({ ...s, total: s.lines.reduce((t, l) => t + l.qty * l.unit_price_cents - l.discount_cents, 0) * (s.kind === 'refund' ? -1 : 1) })),
  ];
  const nameOf = (l) => S.products.find((p) => p.id === l.product_id || p.code === l.code)?.name || '?';
  area.innerHTML = `
    ${aggregate ? `<p class="notice">Today's totals were saved at End of day. Undo that total below to record individual sales.</p>` : ''}
    <section class="card sell">
      <div class="seg" role="radiogroup" aria-label="Type">
        <button role="radio" aria-checked="${S.mode === 'sale'}" data-action="mode" data-mode="sale">Sale</button>
        <button role="radio" aria-checked="${S.mode === 'refund'}" data-action="mode" data-mode="refund">Refund</button>
      </div>
      <div class="tiles">${tiles}</div>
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
      ${S.mode === 'aggregate' ? '<p class="muted small">Use this only if you did not record sales one by one. Enter the whole day\'s units.</p>' : ''}
      <button class="btn btn-primary btn-xl" data-action="record" ${total ? '' : 'disabled'}>
        ${S.mode === 'refund' ? 'Refund' : S.mode === 'aggregate' ? 'Save day total' : 'Record sale'} ${total ? money(total) : ''}</button>
    </section>
    <section class="card"><div class="row-between"><h2>Today's sales</h2><span class="muted small">${S.sales.filter((s) => !s.voided_at).length} recorded</span></div>
      <ul class="list">${recent.map((s) => `<li class="sale ${s.voided_at ? 'void' : ''}">
        <div><strong>${(s.lines || []).map((l) => `${l.qty} × ${esc(nameOf(l))}`).join(', ')}</strong>
        <span class="muted small">${timeOf(s.created_at)}${s.kind !== 'sale' ? ` · ${s.kind === 'refund' ? 'Refund' : 'Day total'}` : ''}${s.claimed_card_cents ? ' · card' : s.claimed_cash_cents ? ' · cash' : ''}${s.voided_at ? ` · undone: ${esc(s.void_reason)}` : ''}</span></div>
        <div class="sale-right">${s.pending ? '<span class="chip warn">Not synced</span>' : `<span>${money(s.total)}</span>`}
        ${!s.pending && !s.voided_at ? `<button class="btn btn-sm btn-ghost" data-action="void" data-id="${s.id}">Undo</button>` : ''}</div></li>`).join('') || '<li class="empty">No sales yet.</li>'}</ul></section>`;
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

function receiptReview(r) {
  const x = r.extraction || {};
  const amount = r.amount_cents ?? x.amount_cents;
  return `<form class="receipt" data-receipt="${r.id}">
    <button type="button" class="thumb" data-action="view-receipt" data-path="${esc(r.storage_path)}">View photo</button>
    ${x.notes?.length ? x.notes.map((n) => `<p class="flag warn">${esc(n)}</p>`).join('') : ''}
    <div class="row-2">
      <label class="field ${x.uncertain ? 'uncertain' : ''}">Amount${x.uncertain ? ' (check)' : ''}<input name="amount" inputmode="decimal" value="${amount ? (amount / 100).toFixed(2) : ''}" placeholder="Type the total"></label>
      <label class="field">This is<select name="kind">
        <option value="transaction" ${x.kind !== 'settlement' ? 'selected' : ''}>One card payment</option>
        <option value="settlement" ${x.kind === 'settlement' ? 'selected' : ''}>Settlement / day total</option></select></label>
    </div>
    ${x.candidates?.length > 1 ? `<p class="muted small">Amounts seen: ${x.candidates.map((c) => money(c)).join(', ')}</p>` : ''}
    <div class="row-2"><label class="field">Reference (optional)<input name="ref" value="${esc(x.txn_ref || '')}"></label>
    <label class="field">Provider<input name="provider" value="${esc(x.provider || '')}" placeholder="e.g. Square"></label></div>
    <label class="check"><input type="checkbox" name="refund" ${x.is_refund ? 'checked' : ''}> This is a refund</label>
    <div class="btn-row"><button class="btn btn-primary" data-action="confirm-receipt">Confirm</button><button type="button" class="btn btn-ghost" data-action="reject-receipt" data-id="${r.id}">Not a receipt</button></div>
  </form>`;
}

async function handleReceiptFiles(files) {
  const box = $('#uploadProgress');
  for (const file of files) {
    const row = document.createElement('p'); row.className = 'muted small'; row.textContent = `${file.name}: preparing…`; box.append(row);
    try {
      const sha256 = await sha256Hex(file);
      const blob = await compressImage(file);
      let ocr = null;
      if (S.ocr) { row.textContent = `${file.name}: reading amounts…`; ocr = await readReceipt(blob); if (!ocr) row.textContent = `${file.name}: could not read automatically; check by hand`; }
      row.textContent = `${file.name}: uploading…`;
      const item = { shiftId: S.shift.id, orgId: S.org.id, employeeId: S.me.id, blob, sha256, ocr };
      try {
        const res = await uploadReceipt(item);
        row.textContent = res.duplicate ? `${file.name}: already uploaded before (duplicate ignored)` : `${file.name}: uploaded`;
      } catch (e) {
        if (!e.offline) throw e;
        await queueUpload(item);
        row.textContent = `${file.name}: no signal, will upload automatically`;
      }
    } catch (e) { row.textContent = `${file.name}: ${e.message}`; row.className = 'flag bad'; }
  }
  renderReceipts();
}

// ---------------------------------------------------------------- CLOSE
async function renderClose() {
  if (!S.shift || S.shift.status === 'day_off') { view.innerHTML = `<section class="card"><h2>No shift today</h2><a class="btn btn-primary btn-lg" href="#home">Go to Home</a></section>`; return; }
  const sh = S.shift; const r = S.recon; const open = sh.status === 'open';
  if (!open) {
    const [job] = await select('submission_jobs', (q) => q.eq('shift_id', sh.id));
    view.innerHTML = `<section class="card"><div class="row-between"><h2>Shift summary</h2><span class="chip good">Closed</span></div>${reconSummary(r)}
      ${isManager() ? `<button class="btn btn-ghost" data-action="delete-shift" data-id="${sh.id}" data-what="closed shift">Delete this shift</button>` : ''}</section>
      ${paperworkCard(job)}`;
    return;
  }
  const moves = await select('cash_movements', (q) => q.eq('shift_id', sh.id).is('voided_at', null).order('created_at'));
  const ledger = S.sales.some((x) => !x.voided_at && x.kind !== 'aggregate');
  const agg = S.sales.find((x) => !x.voided_at && x.kind === 'aggregate');
  const E = S.eod && S.eod.shift === sh.id ? S.eod : (S.eod = {
    shift: sh.id, station: sh.station_id, confirmed: false,
    units: Object.fromEntries(S.products.map((p) => [p.code, r?.units?.[p.code] ?? 0])),
    card: agg || ledger ? (r?.card_cents ?? 0) : null, cash: agg || ledger ? (r?.cash_sales_cents ?? null) : null,
  });
  const st = S.stations.find((x) => x.id === E.station);
  view.innerHTML = `
    <section class="card eod-head"><div class="row-between"><h2>End of day</h2><span class="chip">${longDate(sh.business_date)}</span></div>
      <ol class="steps"><li class="${E.confirmed ? 'done' : 'now'}">Where</li><li class="${E.confirmed ? 'now' : ''}">Numbers</li><li>Close</li></ol></section>

    <section class="card step-card ${E.confirmed ? 'collapsed' : ''}" id="whereCard">
      <div class="row-between"><h2><span class="step-no">1</span>Where were you today?</h2>${E.confirmed ? '<button class="link" data-action="eod-where">Change</button>' : ''}</div>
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
      <div class="row-2"><label class="field">Card total<input id="eodCard" inputmode="decimal" placeholder="0.00" value="${E.card === null ? '' : (E.card / 100).toFixed(2)}"></label>
        <label class="field">Cash taken<input id="eodCash" inputmode="decimal" placeholder="0.00" value="${E.cash === null ? '' : (E.cash / 100).toFixed(2)}"></label></div>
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
    view.querySelectorAll('.counter-val').forEach((i) => { const n = parseInt(i.value, 10); E.units[i.dataset.code] = Number.isFinite(n) && n >= 0 ? Math.min(n, 1000) : 0; });
    const c = $('#eodCard').value.trim(); const k = $('#eodCash').value.trim();
    E.card = c ? parseMoney(c) : null; E.cash = k ? parseMoney(k) : null;
  };
  const paint = () => {
    readNumbers();
    const value = S.products.reduce((t, p) => t + (E.units[p.code] || 0) * (currentPrice(p.id, E.station) || 0), 0);
    const taken = (E.card || 0) + (E.cash || 0);
    const extras = taken - value;
    const bottles = S.products.map((p) => `${E.units[p.code] || 0} ${esc(p.code)}`).join(' · ');
    $('#eodLive').innerHTML = `<div><span>Product value</span><strong>${money(value)}</strong></div><div><span>Taken (card + cash)</span><strong>${money(taken)}</strong></div>
      <div class="${extras < 0 ? 'down' : extras > 0 ? 'up' : ''}"><span>Extras</span><strong>${extras < 0 ? '−' : extras > 0 ? '+' : ''}${money(Math.abs(extras))}</strong></div>
      <p class="muted small">${bottles}${extras < 0 ? ' · short: check the numbers' : ''}</p>`;
  };
  E.paint = paint;
  view.querySelectorAll('.counter-val, #eodCard, #eodCash').forEach((i) => { i.oninput = paint; i.onfocus = () => i.select(); });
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
  if (E.card === null || E.cash === null) { toast('Enter the card total and cash taken ($0 if none)', 'bad'); (E.card === null ? $('#eodCard') : $('#eodCash')).focus(); return; }
  const ledger = S.sales.some((x) => !x.voided_at && x.kind !== 'aggregate');
  const units = ledger ? null : E.units;
  if (units && !Object.values(units).some((n) => n > 0)) { toast('Enter how many you sold (or delete the shift / mark a day off)', 'bad'); return; }
  if (close) {
    const value = S.products.reduce((t, p) => t + (E.units[p.code] || 0) * (currentPrice(p.id, E.station) || 0), 0);
    const extras = E.card + E.cash - value;
    const st = S.stations.find((x) => x.id === E.station);
    const msg = `Close today's shift?\n\n${st?.name || ''}\n${S.products.map((p) => `${p.name}: ${E.units[p.code] || 0}`).join('\n')}\nCard ${money(E.card)} · Cash ${money(E.cash)}\nExtras ${extras < 0 ? '−' : '+'}${money(Math.abs(extras))}`;
    if (!(await ask(msg, { ok: 'Close shift' }))) return;
  }
  if (outboxItems().length) { toast('Some sales have not synced yet. Wait for signal, then try again.', 'bad'); return; }
  try {
    await rpc('end_of_day', { p_shift: sh.id, p_station: E.station, p_units: units, p_card_cents: E.card, p_cash_cents: E.cash, p_notes: $('#shiftNotes')?.value || null, p_close: close });
    S.eod = null; await loadShift(); renderClose();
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
  if (s?.business_date === todayKey()) await loadShift();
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
        <p class="muted small">For each question: its field id (entry.123…, from the form's "Get pre-filled link"), its label, and where the answer comes from.</p>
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
      case 'void': { const why = await ask('Undo this sale? Say why.', { ok: 'Undo sale', danger: true, input: 'e.g. tapped twice' }); if (!why) break;
        await rpc('void_sale', { p_sale: id, p_reason: why }); await loadShift(); renderSell(); toast('Sale undone'); break; }
      case 'confirm-receipt': { e.preventDefault(); const f = el.closest('form'); const amt = parseMoney(f.amount.value);
        if (!amt) { toast('Type the amount shown on the receipt', 'bad'); break; }
        const res = await rpc('confirm_receipt', { p_receipt: f.dataset.receipt, p_kind: f.kind.value, p_amount_cents: amt, p_is_refund: f.refund.checked, p_provider: f.provider.value || null, p_txn_ref: f.ref.value || null });
        if (res.duplicate) { toast(res.message, 'bad'); break; }
        await loadShift(); renderReceipts(); toast('Receipt confirmed', 'good'); break; }
      case 'reject-receipt': { const why = await ask('Not a receipt? Say what it is.', { ok: 'Remove', input: 'e.g. blurry duplicate' }); if (!why) break;
        await rpc('reject_receipt', { p_receipt: id, p_reason: why }); renderReceipts(); break; }
      case 'view-receipt': window.open(await signedUrl('receipts', el.dataset.path, 120), '_blank', 'noopener'); break;
      case 'void-payment': { const why = await ask('Remove this payment?', { ok: 'Remove', danger: true, input: 'Reason' }); if (!why) break;
        await rpc('void_payment', { p_payment: id, p_reason: why }); await loadShift(); renderReceipts(); break; }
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
      case 'day-off': if (!(await ask(`Mark ${longDate(todayKey())} as a day off?`))) break; await rpc('mark_day_off', { p_business_date: todayKey() }); await loadShift(); renderHome(); break;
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
      case 'add-station': await addStationSheet(); break;
      case 'eod-confirm': { const sel = $('#whereSel'); if (sel && !$('#wherePick').hidden) S.eod.station = sel.value; S.eod.confirmed = true; renderClose(); setTimeout(() => $('#numbersCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60); break; }
      case 'eod-change': { $('#wherePick').hidden = false; el.hidden = true; const sel = $('#whereSel'); sel.focus(); sel.onchange = () => { S.eod.station = sel.value; $('.where-name').textContent = S.stations.find((x) => x.id === sel.value)?.name || ''; checkWhere(); }; break; }
      case 'eod-where': S.eod.confirmed = false; renderClose(); break;
      case 'eod-use': S.eod.station = id; S.eod.confirmed = true; renderClose(); toast('Station updated', 'good'); break;
      case 'eod-use-map': { const sid = await saveMapServo(S.osmChoices[0]); S.eod.station = sid; S.eod.confirmed = true; renderClose(); toast('Station saved and updated', 'good'); break; }
      case 'eod-inc': case 'eod-dec': { const i = view.querySelector(`.counter-val[data-code="${el.dataset.code}"]`); i.value = Math.max(0, Math.min(1000, (parseInt(i.value, 10) || 0) + (a === 'eod-inc' ? 1 : -1))); S.eod.paint(); i.classList.remove('bump'); void i.offsetWidth; i.classList.add('bump'); break; }
      case 'eod-close': await submitEod(true); break;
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
const ROUTES = { home: renderHome, sell: async () => { await renderHome(); $('#sellArea')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, receipts: renderReceipts, close: renderClose, history: renderHistory, invoices: renderInvoices, team: renderTeam, settings: renderSettings, admin: renderAdmin };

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
