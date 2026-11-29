// Checks the built claude.ai page (dist/wakawax.html) against an in-memory
// stand-in for the page database: loads existing days, writes new ones,
// deletes, and picks up changes made elsewhere (e.g. by Claude).
// Run: node scripts/build-artifact.mjs && node tests/e2e/cloud.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const page_html = readFileSync(fileURLToPath(new URL('../../dist/wakawax.html', import.meta.url)), 'utf8');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"></head><body>${page_html}</body></html>`;

// Minimal fake of claude.use('db'): collections of docs, live onSnapshot.
const FAKE = `(() => {
  const store = new Map(); const subs = [];
  const snapDoc = (id, data) => ({ id, exists: data !== undefined, data: () => data, metadata: { fromCache: false, hasPendingWrites: false } });
  const emit = () => { for (const s of subs) s(); };
  window.__db = { store, emit, writes: [] };
  const coll = (c) => ({
    onSnapshot(next) {
      const fire = () => { const docs = [...store].filter(([k]) => k.startsWith(c + '/')).map(([k, v]) => snapDoc(k.slice(c.length + 1), v)); next({ docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [] }); };
      subs.push(fire); setTimeout(fire, 20); return () => {};
    },
  });
  const doc = (p) => ({
    async set(d) { window.__db.writes.push(['set', p]); store.set(p, JSON.parse(JSON.stringify(d))); setTimeout(emit, 5); },
    async delete() { window.__db.writes.push(['del', p]); store.delete(p); setTimeout(emit, 5); },
    onSnapshot(next) { const fire = () => next(snapDoc(p.split('/')[1], store.get(p))); subs.push(fire); setTimeout(fire, 20); return () => {}; },
  });
  const day = (date, ww, card) => ({ date, ww, mf: 0, card, cash: 0, off: false, note: '', rates: { priceWW: 2500, priceMF: 1500, commWW: 700, commMF: 300 }, updatedAt: '2026-11-29T00:00:00.000Z' });
  store.set('days/2026-11-23', day('2026-11-23', 4, 10500));
  store.set('days/2026-11-25', day('2026-11-25', 36, 92500));
  store.set('days/bad-id', { nonsense: true });
  window.claude = { use: async (name) => (name === 'db' ? { collection: coll, doc } : null) };
})();`;

const server = createServer((req, res) => {
  if (req.url.startsWith('/cdn/')) { res.writeHead(200, { 'content-type': 'text/javascript' }).end(process.env.JSPDF_FILE ? readFileSync(process.env.JSPDF_FILE) : ''); return; }
  res.writeHead(200, { 'content-type': 'text/html' }).end(html);
}).listen(0);
await new Promise((r) => server.on('listening', r));
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Australia/Sydney' });
const page = await ctx.newPage();
page.setDefaultTimeout(5000);
await page.route('https://cdnjs.cloudflare.com/**', (r) => r.fulfill({ body: '', contentType: 'text/javascript' }));
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(FAKE);
await page.goto(`http://localhost:${server.address().port}/`);
const results = [];
const step = async (name, fn) => { try { await fn(); results.push(`PASS  ${name}`); } catch (e) { results.push(`FAIL  ${name}  ${e.message.split('\n')[0]}`); } };
const waitText = (sel, re) => page.waitForFunction(([s, src]) => new RegExp(src, 's').test(document.querySelector(s)?.textContent || ''), [sel, re.source]);

await step('loads existing days from the database', async () => {
  await waitText('#days', /36 WW/);
  await waitText('#days', /4 WW/);
  await waitText('#syncStatus', /Synced · 2 days/);
});
await step('skips and reports unreadable rows', async () => { await waitText('#banner', /1 saved day\(s\) in the database are unreadable/); });
await step('a new day is written to the database', async () => {
  await page.evaluate(() => { window.__db.writes.length = 0; });
  await page.locator('.day[data-date="2026-11-24"]').click();
  await page.fill('#fWW', '10');
  await page.fill('#fCard', '250');
  await page.locator('#saveBtn').click();
  await page.waitForFunction(() => window.__db.store.has('days/2026-11-24'));
  const d = await page.evaluate(() => window.__db.store.get('days/2026-11-24'));
  assert.equal(d.ww, 10);
  assert.equal(d.card, 25000);
  const writes = await page.evaluate(() => window.__db.writes);
  assert.deepEqual(writes, [['set', 'days/2026-11-24']], 'only the changed day is written');
});
await step('a change made elsewhere (e.g. by Claude) appears live', async () => {
  await page.evaluate(() => {
    window.__db.store.set('days/2026-11-26', { date: '2026-11-26', ww: 47, mf: 1, card: 107000, cash: 17500, off: false, note: '', rates: { priceWW: 2500, priceMF: 1500, commWW: 700, commMF: 300 }, updatedAt: '2026-11-29T00:00:00.000Z' });
    window.__db.emit();
  });
  await waitText('#days', /47 WW · 1 MF/);
});
await step('deleting a day deletes it from the database', async () => {
  await page.locator('.day[data-date="2026-11-24"]').click();
  await page.locator('#deleteBtn').click();
  await page.locator('#askOk').click();
  await page.waitForFunction(() => !window.__db.store.has('days/2026-11-24'));
});
await step('incentive is stored per week', async () => {
  await page.locator('#prevWeek').click();
  await page.locator('#nextWeek').click();
  await page.fill('#incentive', '50');
  await page.locator('#incentive').press('Tab');
  await page.waitForFunction(() => window.__db.store.get('weeks/2026-11-29')?.incentive === 5000);
});
await step('no horizontal scroll at phone width', async () => {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert.ok(sw <= cw, `${sw} > ${cw}`);
});

await browser.close();
server.close();
console.log(results.join('\n'));
if (errors.length) console.log('JS errors:\n' + errors.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(`\n${results.length - failed}/${results.length} passed, ${errors.length} JS error(s)`);
process.exit(failed || errors.length ? 1 : 0);
