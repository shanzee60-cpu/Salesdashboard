// Service worker: keeps the app shell available offline so a rep can open the app
// and record sales with no signal (sales queue on the device until it reconnects).
// Data requests (Supabase) are never cached here.
const CACHE = 'wakawax-shell-v6';
const SHELL = ['./', './index.html', './styles.css', './manifest.webmanifest', './js/app.js', './js/api.js', './js/util.js',
  './js/receipts.js', './js/invoice-pdf.js', './js/perf.js', './js/charts.js', './js/paddle.js', './js/formlink.js', './js/ocr-worker.js', './vendor/paddle-core.mjs', './fonts/Geist-Variable.woff2', './js/config.js', './icons/logo.png', './icons/favicon-64.png', './icons/icon-192.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const sameOrigin = url.origin === self.location.origin;
  const cdn = url.hostname === 'cdn.jsdelivr.net';
  if (!sameOrigin && !cdn) return; // Supabase API etc.: always network
  // Network first (fresh deploys win), cache as fallback when offline.
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request).then((r) => r || (e.request.mode === 'navigate' ? caches.match('./index.html') : Response.error()))));
});
