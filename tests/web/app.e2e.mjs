// Browser tests for the employee app (web/), at phone size, against the stand-in
// Supabase client in mock-supabase.js. Run: node scripts/build-web.mjs && node tests/web/app.e2e.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = fileURLToPath(new URL('../../dist/web/', import.meta.url));
const MOCK = readFileSync(fileURLToPath(new URL('./mock-supabase.js', import.meta.url)));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };
// Serve with the production headers (from /vercel.json) so CSP problems fail here, not in production.
const RULES = JSON.parse(readFileSync(fileURLToPath(new URL('../../vercel.json', import.meta.url)), 'utf8')).headers;
const headersFor = (p) => Object.assign({}, ...RULES.filter((r) => new RegExp(`^${r.source}$`).test(p)).map((r) => Object.fromEntries(r.headers.map((h) => [h.key, h.value]))));
const server = createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  try { const body = readFileSync(join(ROOT, p === '/' ? 'index.html' : p)); res.writeHead(200, { ...headersFor(p), 'content-type': TYPES[extname(p)] || 'text/html' }).end(body); }
  catch { res.writeHead(404).end(); }
}).listen(0);
await new Promise((r) => server.on('listening', r));

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, timezoneId: 'Australia/Sydney', serviceWorkers: 'block',
  geolocation: { latitude: -33.6970, longitude: 150.8712 }, permissions: ['geolocation'] });
const page = await ctx.newPage();
page.setDefaultTimeout(5000);
await page.route('https://cdn.jsdelivr.net/npm/@supabase/**', (r) => r.fulfill({ body: MOCK, contentType: 'text/javascript' }));
// OpenStreetMap (Photon) stand-in: one servo that isn't saved yet, in Riverstone.
await page.route('https://photon.komoot.io/**', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ features: [
  { geometry: { coordinates: [150.8634736, -33.6780831] }, properties: { name: '7-Eleven', district: 'Riverstone', city: 'Sydney', state: 'New South Wales', street: 'Garfield Road East', osm_key: 'amenity', osm_value: 'fuel' } },
  { geometry: { coordinates: [150.8667611, -33.6762058] }, properties: { name: 'Riverstone Petroleum', district: 'Riverstone', state: 'New South Wales', street: 'Piccadilly Street' } }] }) }));
// Stand-in for the PaddleOCR worker: the first photo reads as two receipts (one per strip), later photos fail
// so the backup reader path is exercised too.
await page.route('**/js/ocr-worker.js', (r) => r.fulfill({ contentType: 'text/javascript', body: `let n = 0; self.onmessage = (e) => { if (e.data.warm) return self.postMessage({ id: e.data.id, ready: true }); n++;
  if (n > 1) return self.postMessage({ id: e.data.id, error: 'reading: stub unavailable' });
  self.postMessage({ id: e.data.id, lines: [['SMARTPAY', 'PURCHASE $25.00', 'TOTAL AUD $25.00', 'APPROVED', 'TXN REF: 001001', 'CUSTOMER COPY'],
    ['PURCHASE $50.00', 'SURCHARGE $0.75', 'TOTAL AUD $50.75', 'APPROVED', 'TXN REF: 001002', 'CUSTOMER COPY']].slice(0, Math.max(2, e.data.images.length)) }); };` }));
await page.route('https://cdn.jsdelivr.net/npm/tesseract.js**', (r) => r.fulfill({ body: '', contentType: 'text/javascript' }));
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) errors.push(`CSP: ${m.text()}`); });
page.on('dialog', (d) => { errors.push(`native dialog: ${d.message()}`); d.dismiss(); });
const results = [];
const step = async (name, fn) => { try { await fn(); results.push(`PASS  ${name}`); } catch (e) { results.push(`FAIL  ${name}  ${e.message.split('\n').slice(0,4).join(' | ')}`); } };
const calls = (fn) => page.evaluate((f) => window.__mock.calls.filter((c) => c.fn === f), fn);
const text = (sel) => page.locator(sel).first().textContent();
const noHScroll = async () => { const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })); assert.ok(sw <= cw, `horizontal scroll ${sw}>${cw}`); };

await page.goto(`http://localhost:${server.address().port}/`);

await step('signed-in employee sees Home with a start-shift form', async () => {
  await page.getByRole('heading', { name: "Start today's shift" }).waitFor();
  await noHScroll();
});
await step('location picks the nearest station and lists nearby ones first', async () => {
  await page.locator('#geoNote').getByText(/You're at Shell Schofields/).waitFor();
  assert.equal(await page.locator('select[name=station]').inputValue(), 'st-1');
  assert.match(await page.locator('select[name=station] optgroup').first().getAttribute('label'), /Nearby/);
});
await step('add a servo of another brand where you are; it is then selected', async () => {
  await page.getByRole('button', { name: /Servo not listed/ }).click();
  await page.locator('#stationForm').waitFor();
  await page.locator('[data-brand="BP"]').click();
  await page.locator('#stationForm input[name=name]').pressSequentially('Kellyville');
  await page.getByRole('button', { name: 'Save servo' }).click();
  await page.locator('#toast').getByText('BP Kellyville added').waitFor();
  await page.waitForFunction(() => !document.querySelector('#sheet').open); // the page is inert until the sheet has slid away
  const [c] = await calls('add_station');
  assert.equal(c.args.p_name, 'BP Kellyville');
  assert.equal(c.args.p_region, 'NSW');
  assert.ok(Math.abs(c.args.p_lat - -33.697) < 0.001, 'location saved');
  await page.locator('#geoNote .geo-dot.on').waitFor();
  await page.waitForFunction(() => document.querySelector('select[name=station] option:checked')?.textContent.startsWith('BP Kellyville'));
  // put the original station back for the following steps
  await page.selectOption('select[name=station]', 'st-1');
});
await step('start shift with station and float', async () => {
  await page.fill('input[name=float]', '50');
  await page.getByRole('button', { name: 'Start shift' }).click();
  await page.locator('#paper').getByRole('heading', { name: "Today's paperwork" }).waitFor();
  const [c] = await calls('start_shift');
  assert.equal(c.args.p_opening_float_cents, 5000);
  assert.equal(c.args.p_station, 'st-1');
});
await step('a cash sale takes three taps and sends exact cents', async () => {
  // Selling lives on the Log tab (centre of the navigation)
  assert.equal(await page.locator('a[data-route=sell]').count(), 0);
  await page.click('a[data-route=log]');
  await page.locator('#sellArea').getByRole('button', { name: /Record sale/ }).waitFor();
  await page.locator('.pr-name').first().click(); // WakaWax +1
  await page.locator('.pr-name').first().click(); // +1 = 2
  await page.getByRole('button', { name: /Record sale \$50\.00/ }).click();
  await page.locator('#toast').getByText('Sale saved').waitFor();
  const [c] = await calls('record_sale');
  assert.deepEqual(c.args.p_lines, [{ product_id: 'p-ww', qty: 2 }]);
  assert.equal(c.args.p_cash_cents, 5000);
  assert.equal(c.args.p_card_cents, 0);
  assert.match(c.args.p_client_id, /^[0-9a-f-]{36}$/);
});
await step('split payment sends card and cash parts that add to the total', async () => {
  await page.locator('.product-row').nth(0).locator('[data-action=add]').last().click();
  await page.locator('.product-row').nth(1).locator('[data-action=add]').last().click();
  await page.getByRole('radio', { name: 'Split' }).click();
  await page.fill('#splitCard', '20');
  await page.getByText('Cash part: $15.00').waitFor();
  await page.getByRole('button', { name: /Record sale \$35\.00/ }).click();
  await page.locator('#toast').getByText('Sale saved').waitFor();
  const c = (await calls('record_sale')).at(-1);
  assert.equal(c.args.p_card_cents, 2000);
  assert.equal(c.args.p_cash_cents, 1500);
});
await step('custom quantity for a bulk sale', async () => {
  await page.locator('.product-row').nth(0).locator('.qty').click();
  await page.fill('#askInput', '12');
  await page.click('#askOk');
  await page.getByRole('button', { name: /Record sale \$300\.00/ }).waitFor();
  await page.getByRole('radio', { name: 'Card' }).click();
  await page.getByRole('button', { name: /Record sale \$300\.00/ }).click();
  await page.locator('#toast').getByText('Sale saved').waitFor();
});
await step('undo asks for a reason and voids the sale', async () => {
  await page.locator('[data-action=void]').first().click();
  await page.fill('#askInput', 'tapped twice');
  await page.click('#askOk');
  await page.getByText('undone: tapped twice').waitFor();
  const [c] = await calls('void_sale');
  assert.equal(c.args.p_reason, 'tapped twice');
});
await step('log approaches and demos with one tap each; undo removes one', async () => {
  await page.click('[data-action=log-int][data-kind=approach]');
  await page.click('[data-action=log-int][data-kind=approach]');
  await page.click('[data-action=log-int][data-kind=demo]');
  await page.waitForFunction(() => document.querySelector('#cntApproach').textContent === '2');
  const calls2 = await calls('log_interaction');
  assert.equal(calls2.length, 3);
  assert.deepEqual(calls2.map((c) => c.args.p_kind), ['approach', 'approach', 'demo']);
  assert.notEqual(calls2[0].args.p_client_id, calls2[1].args.p_client_id, 'each tap has its own id');
  await page.locator('[data-action=undo-int]').first().click();
  await page.waitForFunction(() => window.__mock.calls.some((c) => c.fn === 'undo_interaction'));
});
await step('offline sale is kept on the phone and replayed once when back online', async () => {
  await page.evaluate(() => { window.__mock.offline = true; });
  await ctx.setOffline(true);
  await page.locator('.pr-name').nth(1).click();
  await page.getByRole('radio', { name: 'Cash' }).click();
  await page.getByRole('button', { name: /Record sale \$10\.00/ }).click();
  await page.getByText('Not synced').waitFor();
  assert.match(await text('#sync'), /Offline · 1 waiting/);
  const before = (await calls('record_sale')).length;
  await page.evaluate(() => { window.__mock.offline = false; });
  await ctx.setOffline(false);
  await page.waitForFunction(() => /Synced/.test(document.querySelector('#sync').textContent), null, { timeout: 8000 });
  const after = await calls('record_sale');
  assert.equal(after.length, before + 1, 'replayed exactly once');
  assert.equal(after.at(-1).args.p_lines[0].product_id, 'p-mf');
});
await step('end of day: confirm where, enter card and cash, close; recorded sales are used', async () => {
  await page.goto(page.url().split('#')[0] + '#close');
  await page.getByRole('heading', { name: 'End of day' }).waitFor();
  assert.equal(await page.locator('#numbersCard').getAttribute('aria-disabled'), 'true', 'numbers locked until location is confirmed');
  await page.getByRole('button', { name: "Yes, that's right" }).click();
  await page.locator('#numbersCard:not(.locked)').waitFor();
  assert.ok(await page.locator('.counter-val').first().getAttribute('readonly') !== null, 'counts come from recorded sales');
  await page.click('[data-action=eod-close]');
  await page.locator('#toast').getByText(/cash taken/i).waitFor();
  // card total comes from receipts; a card payment without a receipt is added with a reason
  await page.click('[data-action=eod-manual-card]');
  await page.fill('#askInput', '320'); await page.click('#askOk');
  await page.fill('#askInput', 'printer out of paper'); await page.click('#askOk');
  await page.locator('#cardTotal').getByText('$320.00').waitFor();
  await page.fill('#eodCash', '35');
  await page.locator('#eodLive').getByText('$355.00', { exact: true }).waitFor();
  await page.click('[data-action=eod-close]');
  await page.locator('#askText').getByText(/Close today's shift\?/).waitFor();
  await page.click('#askOk');
  await page.getByRole('heading', { name: 'Daily paperwork' }).waitFor();
  const [c] = await calls('end_of_day');
  assert.equal(c.args.p_units, null);
  assert.equal(c.args.p_card_cents, 32000);
  assert.equal(c.args.p_cash_cents, 3500);
  assert.equal(c.args.p_close, true);
  assert.match(await text('.card .chip'), /Closed/);
  await noHScroll();
});
await step('history lists days with no record and offers day off', async () => {
  await page.goto(page.url().split('#')[0] + '#history');
  await page.getByRole('heading', { name: 'Days with no record' }).waitFor();
  await page.locator('[data-action=mark-off]').first().click();
  await page.click('#askOk');
  await page.waitForFunction(() => window.__mock.calls.some((c) => c.fn === 'mark_day_off'));
});
await step('invoices page builds a draft and shows the incentive requirement', async () => {
  await page.goto(page.url().split('#')[0] + '#invoices');
  await page.getByRole('button', { name: 'Build draft' }).click();
  await page.getByText(/Enter this week's incentive/).first().waitFor();
});
await step('imported invoice from months ago is in the week list and shows bottles sold', async () => {
  await page.evaluate(() => {
    const db = window.__mock.db;
    db.invoices.push({ id: 'inv-old', employee_id: db.employees[0].id, status: 'issued', imported: true, printed_number: '8', number: null, revision: 1,
      period_start: '2026-03-03', period_end: '2026-03-09', issue_date: '2026-03-09', total_cents: 50400, gst_cents: 0, subtotal_cents: 50400, flags: [] });
    db.invoice_lines.push({ id: 'l1', invoice_id: 'inv-old', position: 1, item: 'Wakawax', qty: 60, rate_cents: 700, amount_cents: 42000, kind: 'product' },
      { id: 'l2', invoice_id: 'inv-old', position: 2, item: 'Microfibers', qty: 3, rate_cents: 300, amount_cents: 900, kind: 'product' },
      { id: 'l3', invoice_id: 'inv-old', position: 3, item: 'Extras', qty: 1, rate_cents: 7500, amount_cents: 7500, kind: 'extras' });
  });
  await page.goto(page.url().split('#')[0] + '#home');
  await page.goto(page.url().split('#')[0] + '#invoices');
  await page.locator('#weekPick option[value="2026-03-09"]').waitFor({ state: 'attached' });
  assert.ok(await page.locator('#weekPick option').count() > 10, 'more than 10 weeks listed');
  await page.selectOption('#weekPick', '2026-03-09');
  await page.locator('.kpi', { hasText: 'Wakawax sold' }).first().getByText('60').waitFor();
  await page.locator('.kpi', { hasText: 'Microfibre sold' }).first().getByText('3').waitFor();
  await noHScroll();
});
await step('tapping an invoice opens it over the list, without scrolling back up', async () => {
  await page.locator('[data-action=invoice-sheet]').first().scrollIntoViewIfNeeded();
  const y = await page.evaluate(() => window.scrollY);
  await page.locator('[data-action=invoice-sheet]').first().click();
  await page.locator('#sheet[open]').waitFor();
  await page.locator('#sheet').getByText('Wakawax sold').waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), y, 'page did not jump');
  await page.locator('#sheet').getByRole('button', { name: 'Close' }).click();
  await page.waitForFunction(() => !document.querySelector('#sheet').open);
});
await step('header hides when scrolling down and comes back when scrolling up', async () => {
  await page.evaluate(() => { document.body.style.minHeight = '4000px'; });
  await page.mouse.wheel(0, 900); await page.waitForTimeout(250);
  await page.mouse.wheel(0, 900); await page.waitForTimeout(250);
  assert.ok(await page.evaluate(() => document.querySelector('.topbar').classList.contains('hide')), 'hidden on the way down');
  await page.mouse.wheel(0, -300); await page.waitForTimeout(250);
  assert.ok(!(await page.evaluate(() => document.querySelector('.topbar').classList.contains('hide'))), 'back on the way up');
  await page.evaluate(() => { document.body.style.minHeight = ''; window.scrollTo(0, 0); });
});
await step('shift detail sheet scrolls when its content is taller than the screen', async () => {
  const ov = await page.evaluate(() => getComputedStyle(document.querySelector('#sheet')).overflowY);
  assert.equal(ov, 'auto');
});
await step('admin can open the admin screen; tap targets are large enough', async () => {
  await page.goto(page.url().split('#')[0] + '#admin');
  await page.getByRole('heading', { name: 'Google Form paperwork' }).waitFor();
  const small = await page.evaluate(() => [...document.querySelectorAll('.tabbar a, .btn:not(.btn-sm)')].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 44).length);
  assert.equal(small, 0);
  await noHScroll();
  // set up the Google Form from one pre-filled link: field ids and sources are read from it
  await page.fill('#formCfg textarea[name=prefill]', 'https://docs.google.com/forms/d/e/TESTFORM/viewform?usp=pp_url&entry.11=2026-11-30&entry.22=station&entry.33=WW&entry.44=CARD&entry.55=Yes');
  await page.click('[data-action=parse-prefill]');
  assert.equal(await page.inputValue('#formCfg input[name=url]'), 'https://docs.google.com/forms/d/e/TESTFORM/viewform');
  const rows = await page.locator('#mapRows .map-row').evaluateAll((rs) => rs.map((r) => [r.querySelector('[name=entry]').value, r.querySelector('[name=source]').value, r.querySelector('[name=const]').value]));
  assert.deepEqual(rows, [['entry.11', 'business_date', ''], ['entry.22', 'station_name', ''], ['entry.33', 'ww_units', ''], ['entry.44', 'card_total', ''], ['entry.55', 'const', 'Yes']]);
  await page.click('#formCfg button:has-text("Save mapping")');
  const saved = (await calls('admin_save_form_config')).at(-1);
  assert.equal(saved.args.p_field_map.length, 5);
  assert.equal(saved.args.p_field_map[4].source, 'const:Yes');
});

await step('delete a shift, start again, and close with day totals using the counters', async () => {
  await page.goto(page.url().split('#')[0] + '#close');
  await page.getByRole('button', { name: 'Delete this shift' }).click();
  await page.fill('#askInput', 'started by mistake');
  await page.click('#askOk');
  await page.waitForFunction(() => window.__mock.calls.some((c) => c.fn === 'cancel_shift'));
  await page.goto(page.url().split('#')[0] + '#home');
  await page.getByRole('heading', { name: "Start today's shift" }).waitFor();
  assert.equal(await page.locator('input[name=float]').inputValue(), '50', 'float remembered from last time');
  await page.getByRole('button', { name: 'Start shift' }).click();
  // the paperwork sits on Home while the shift is open
  await page.locator('#paper').getByRole('heading', { name: "Today's paperwork" }).waitFor();
  await page.getByRole('button', { name: "Yes, that's right" }).click();
  for (let i = 0; i < 3; i++) await page.click('[data-action=eod-inc][data-code=WW]');
  await page.fill('.counter-val[data-code=MF]', '2');
  // a receipt photo: the amount couldn't be read (no OCR here), so it waits for a check, then counts
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');
  // 1) one photo of all receipts, read on the phone (PaddleOCR) and adding up -> added automatically
  await page.setInputFiles('#eodReceipts', { name: 'all-receipts.jpg', mimeType: 'image/jpeg', buffer: Buffer.concat([jpeg, Buffer.from([1])]) });
  await page.locator('#cardTotal').getByText('$75.75').waitFor({ timeout: 15000 });
  await page.locator('.cardbox').getByText(/2 receipts in one photo/).waitFor();
  // 1b) PaddleOCR unavailable -> backup reader; its amounts always wait for a check
  await page.evaluate(() => { window.Tesseract = { createWorker: async () => ({ setParameters: async () => {}, terminate: async () => {},
    recognize: async () => ({ data: { confidence: 70, text: 'SMARTPAY\nPURCHASE $40.00\nTOTAL AUD $40.00\nAPPROVED\nCUSTOMER COPY\nPURCHASE $20.00\nTOTAL AUD $20.00\nAPPROVED\nTHANK YOU' } }) }) }; });
  await page.setInputFiles('#eodReceipts', { name: 'more.jpg', mimeType: 'image/jpeg', buffer: Buffer.concat([jpeg, Buffer.from([2])]) });
  await page.locator('.cardbox form.receipt.multi').waitFor({ timeout: 15000 });
  assert.deepEqual(await page.locator('.cardbox form.receipt.multi .amt').evaluateAll((els) => els.map((e) => e.value)), ['40.00', '20.00']);
  // it says why the free reader didn't read it, and offers to read it again
  await page.locator('.cardbox form.receipt.multi .reader-note').getByText(/reading: stub unavailable/).waitFor();
  await page.locator('.cardbox form.receipt.multi [data-action=reread-receipt]').waitFor();
  await page.locator('#readerState').getByText('Receipt reader ready').waitFor();
  await page.locator('.cardbox form.receipt.multi .amt-total').getByText('$60.00').waitFor();
  await page.click('.cardbox form.receipt.multi [data-action=confirm-receipt]');
  await page.locator('#cardTotal').getByText('$135.75').waitFor();
  await page.evaluate(() => { delete window.Tesseract; });
  // 2) a photo that can't be read -> waits for a check before it counts
  await page.setInputFiles('#eodReceipts', { name: 'receipt.jpg', mimeType: 'image/jpeg', buffer: jpeg });
  await page.locator('.cardbox form.receipt input[name=amount]').waitFor({ timeout: 15000 });
  await page.click('[data-action=eod-close]');
  await page.locator('#toast').getByText(/Check 1 receipt/).waitFor();
  await page.fill('.cardbox form.receipt input[name=amount]', '60');
  await page.click('.cardbox [data-action=confirm-receipt]');
  await page.locator('#cardTotal').getByText('$195.75').waitFor();
  await page.fill('#eodCash', '40');
  await page.locator('#eodLive').getByText('$95.00', { exact: true }).waitFor(); // product value: 3 x 25 + 2 x 10
  await page.click('[data-action=eod-close]'); await page.click('#askOk');
  await page.getByRole('heading', { name: 'Day summary' }).waitFor();
  // extras (taken 235.75 - value 95 = +140.75) count towards earnings with commission (3 x 8 + 2 x 2 = 28)
  await page.locator('section.card', { has: page.getByRole('heading', { name: 'Day summary' }) }).getByText('You earned').waitFor();
  await page.goto(page.url().split('#')[0] + '#close');
  await page.locator('dl.recon').getByText('You earned').waitFor();
  assert.match(await page.locator('dl.recon').innerText(), /\+\$140\.75[\s\S]*\$28\.00[\s\S]*\$168\.75/);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/day-summary.png`, fullPage: true });
  const c = (await calls('end_of_day')).at(-1);
  assert.deepEqual(c.args.p_units, { WW: 3, MF: 2 });
  assert.equal(c.args.p_card_cents, 19575, 'card total = all confirmed receipts (75.75 read on the phone + 60 checked + 60 typed)');
  const sh = await page.evaluate(() => window.__mock.db.shifts.filter((x) => x.status !== 'cancelled').at(-1));
  assert.equal(c.args.p_station, sh.station_id, 'closes at the station the shift is at');
});

await step('at a servo that is not saved yet, the map finds it, selects it and saves it on start', async () => {
  await ctx.setGeolocation({ latitude: -33.67812, longitude: 150.86350 });
  await page.goto(page.url().split('#')[0] + '#home'); await page.reload();
  await page.locator('#geoNote').getByText(/You're at 7-Eleven Riverstone/).waitFor();
  assert.equal(await page.locator('select[name=station]').inputValue(), 'map:0');
  await page.getByRole('button', { name: 'Start shift' }).click();
  await page.locator('#paper').getByRole('heading', { name: "Today's paperwork" }).waitFor();
  const [add] = await calls('add_station');
  assert.equal(add.args.p_name, '7-Eleven Riverstone');
  assert.equal(add.args.p_region, 'NSW');
  assert.ok(Math.abs(add.args.p_lat - -33.6780831) < 1e-6, "uses the servo's own position");
  const [st] = await calls('start_shift');
  const saved = await page.evaluate(() => window.__mock.db.stations.find((x) => x.name === '7-Eleven Riverstone').id);
  assert.equal(st.args.p_station, saved);
});

await step('pick a past date on Home, fill it in late and close it; selling stays on today', async () => {
  await page.goto(page.url().split('#')[0] + '#home'); await page.locator('#homeDate').waitFor();
  const past = await page.evaluate(() => { const has = new Set(window.__mock.db.shifts.filter((x) => x.status !== 'cancelled').map((x) => x.business_date));
    const d = new Date(); for (let i = 3; i < 40; i++) { const k = new Date(d.getTime() - i * 864e5).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }); if (!has.has(k)) return k; } return null; });
  await page.fill('#homeDate', past); await page.dispatchEvent('#homeDate', 'change');
  await page.locator('#pastForm').waitFor();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/past-day.png` });
  await page.getByRole('button', { name: 'Fill in this day' }).click();
  await page.locator('#paper').getByRole('heading', { name: /Paperwork for/ }).waitFor();
  assert.equal((await calls('start_shift')).at(-1).args.p_business_date, past, 'the shift is for the picked day');
  await page.getByRole('button', { name: "Yes, that's right" }).click();
  for (let i = 0; i < 4; i++) await page.click('[data-action=eod-inc][data-code=WW]');
  await page.click('[data-action=eod-manual-card]'); await page.fill('#askInput', '60'); await page.click('#askOk');
  await page.fill('#askInput', 'receipts lost'); await page.click('#askOk');
  await page.locator('#cardTotal').getByText('$60.00').waitFor();
  await page.fill('#eodCash', '45');
  await page.click('[data-action=eod-close]'); await page.click('#askOk');
  await page.waitForFunction(() => window.__mock.calls.some((c) => c.fn === 'end_of_day' && c.args.p_close && c.args.p_card_cents === 6000));
  const eod = (await calls('end_of_day')).at(-1);
  const sh = await page.evaluate((id) => window.__mock.db.shifts.find((x) => x.id === id), eod.args.p_shift);
  assert.equal(sh.business_date, past); assert.equal(sh.status, 'closed');
  assert.deepEqual(eod.args.p_units, { WW: 4, MF: 0 }); assert.equal(eod.args.p_cash_cents, 4500);
  // the week strip shows the picked week; going to Log switches back to today
  assert.equal(await page.locator('.wd.sel').count(), 1);
  await page.goto(page.url().split('#')[0] + '#log'); await page.locator('h1', { hasText: 'Log' }).waitFor();
  assert.notEqual(await page.evaluate(() => document.querySelector('.hello p')?.textContent || ''), '', 'Log renders');
  await page.goto(page.url().split('#')[0] + '#home'); await page.locator('#homeDate').waitFor();
  assert.equal(await page.inputValue('#homeDate'), past, 'Home remembers the picked day');
  await page.click('[data-action=home-day]:has-text("Today")'); await page.locator('#homeDate').waitFor();
  await noHScroll();
});

await step('targets, analytics, insights and profile render from recorded data', async () => {
  await page.goto(page.url().split('#')[0] + '#analytics');
  await page.getByRole('heading', { name: 'Analytics' }).waitFor();
  await page.getByRole('radio', { name: 'Goals' }).click();
  await page.getByRole('button', { name: /Set targets|Edit/ }).first().click();
  await page.fill('#tgForm input[name=day]', '40');
  await page.getByRole('button', { name: 'Save targets' }).click();
  await page.waitForFunction(() => window.__mock.calls.some((c) => c.fn === 'set_my_targets' && c.args.p_day === 40));
  await page.getByRole('radio', { name: 'Locations' }).click(); await page.locator('.loc-card, .card').first().waitFor();
  await page.getByRole('radio', { name: 'Overview' }).click();
  // drill down: years -> months -> weeks -> days, then back up with the breadcrumb
  const drill = async () => { await page.locator('#drillBars .b2:not([disabled])').last().click(); await page.waitForTimeout(250); };
  await drill(); await page.locator('.crumbs .here').getByText(/^\d{4}$/).waitFor();
  await drill(); await page.locator('.crumbs .here').getByText(/January|February|March|April|May|June|July|August|September|October|November|December/).waitFor();
  await drill(); await page.locator('.crumbs .here').getByText(/Week of/).waitFor();
  await page.click('[data-action=drill-up]'); await page.locator('.crumbs .here').getByText(/January|February|March|April|May|June|July|August|September|October|November|December/).waitFor();
  await page.click('[data-action=drill-to][data-level=all]'); await page.locator('.crumbs .here').getByText('All years').waitFor();
  await page.goto(page.url().split('#')[0] + '#insights'); await page.getByRole('heading', { name: 'Briefing' }).waitFor();
  await page.goto(page.url().split('#')[0] + '#profile'); await page.getByRole('link', { name: /Invoices/ }).waitFor();
  await page.goto(page.url().split('#')[0] + '#home'); await page.locator('.ring').first().waitFor();
  await noHScroll();
});

if (process.env.SHOTS) {
  await page.goto(page.url().split('#')[0] + '#sell');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${process.env.SHOTS}/sell.png` });
}
await browser.close();
server.close();
console.log(results.join('\n'));
if (errors.length) console.log('JS errors:\n' + errors.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(`\n${results.length - failed}/${results.length} passed, ${errors.length} JS error(s)`);
process.exit(failed || errors.length ? 1 : 0);
