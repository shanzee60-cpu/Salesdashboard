// Browser smoke test: real interactions at phone and desktop widths.
// Run: npm run e2e   (uses the pre-installed Playwright/Chromium)
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { start } from '../../scripts/serve.mjs';

// require() resolves a local or globally installed Playwright; bare ESM import only sees local.
const { chromium } = createRequire(import.meta.url)('playwright');

const server = await start(0);
const url = `http://localhost:${server.address().port}/`;
const browser = await chromium.launch();
const results = [];
const errors = [];

async function step(name, fn) {
  try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message.split('\n')[0]]); }
}

async function noHorizontalScroll(page) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert.ok(sw <= cw, `page scrolls horizontally: ${sw} > ${cw}`);
}

for (const vp of [{ name: 'phone', width: 360, height: 740 }, { name: 'desktop', width: 1280, height: 900 }]) {
  const ctx = await browser.newContext({ viewport: vp, timezoneId: 'Europe/London', hasTouch: vp.name === 'phone' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`[${vp.name}] ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${vp.name}] console: ${m.text()}`); });
  page.on('dialog', (d) => d.accept());
  await page.goto(url);

  await step(`${vp.name}: empty state renders`, async () => {
    await page.getByText('No records yet').waitFor();
    assert.equal(await page.locator('.kpi').count(), 6);
    await noHorizontalScroll(page);
  });

  await step(`${vp.name}: load demo data`, async () => {
    await page.locator('#menu summary').click();
    await page.locator('#demoBtn').click();
    await page.waitForFunction(() => document.querySelectorAll('.record').length > 0);
    const rev = await page.locator('.kpi').first().locator('.kpi-value').textContent();
    assert.match(rev, /£[\d,]+\.\d\d/);
    await noHorizontalScroll(page);
  });

  await step(`${vp.name}: loading demo twice adds no duplicates`, async () => {
    const before = await page.locator('#recordsCount').textContent();
    await page.locator('#menu summary').click();
    await page.locator('#demoBtn').click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('#recordsCount').textContent(), before);
  });

  await step(`${vp.name}: add a sale updates revenue`, async () => {
    await page.selectOption('#period', 'today');
    await page.waitForTimeout(50);
    const before = await page.evaluate(() => document.querySelector('.kpi .kpi-value').textContent);
    await page.locator('#addBtn').click();
    await page.fill('#fCustomer', 'E2E Test Co');
    await page.fill('#fValue', '123.45');
    await page.locator('#saveBtn').click();
    await page.waitForFunction((b) => document.querySelector('.kpi .kpi-value').textContent !== b, before);
    assert.equal(await page.locator('#dialog').evaluate((d) => d.open), false);
  });

  await step(`${vp.name}: editing a record updates in place (no duplicate)`, async () => {
    const countBefore = await page.locator('#recordsCount').textContent();
    await page.fill('#search', 'E2E Test Co');
    await page.waitForTimeout(200);
    await page.locator('.record').first().click();
    await page.fill('#fValue', '200');
    await page.locator('#saveBtn').click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('#recordsCount').textContent().then((t) => t.split(' of ')[1].split(' ')[0]), countBefore.split(' of ')[1].split(' ')[0]);
    assert.match(await page.locator('.record .record-value').first().textContent(), /200\.00/);
  });

  await step(`${vp.name}: validation blocks bad input`, async () => {
    await page.locator('#addBtn').click();
    await page.fill('#fCustomer', 'Bad');
    await page.fill('#fValue', '-4');
    await page.locator('#saveBtn').click();
    await page.locator('#formError').waitFor();
    assert.equal(await page.locator('#dialog').evaluate((d) => d.open), true);
    await page.locator('#cancelBtn').click();
  });

  await step(`${vp.name}: delete record`, async () => {
    await page.locator('.record').first().click();
    await page.locator('#deleteBtn').click();
    await page.fill('#search', 'E2E Test Co');
    await page.waitForTimeout(200);
    await page.getByText('No records match').waitFor();
    await page.fill('#search', '');
  });

  await step(`${vp.name}: chart bar tap shows readout`, async () => {
    await page.selectOption('#period', '30d');
    await page.waitForTimeout(50);
    const bar = page.locator('.chart .bar:not(.zero)').first();
    await page.locator('#chart').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const box = await bar.boundingBox();
    const chart = await page.locator('#chart').boundingBox();
    // Tap above the bar (empty chart area): x-position targeting must still pick it.
    await page.mouse.click(box.x + box.width / 2, chart.y + 10);
    // Rendering is batched to the next animation frame; wait, don't race it.
    await page.waitForFunction(() => /£/.test(document.querySelector('#chartReadout').textContent), null, { timeout: 2000 });
  });

  await step(`${vp.name}: custom range and breakdown tabs`, async () => {
    await page.selectOption('#period', 'custom');
    await page.locator('#fromDate').waitFor({ state: 'visible' });
    await page.locator('#tabSource').click();
    await page.waitForFunction(() => document.querySelector('#tabSource').getAttribute('aria-selected') === 'true', null, { timeout: 2000 });
    assert.match(await page.locator('#breakdown th').first().textContent(), /Source/);
    await noHorizontalScroll(page);
  });

  await step(`${vp.name}: CSV import with duplicates and bad rows`, async () => {
    const csv = 'id,customer,rep,source,status,value,created_at,closed_at\n' +
      'imp-1,"Smith, J",Amy,Web,won,10.00,2026-01-02 10:00,2026-01-03 10:00\n' +
      'imp-1,"Smith, J",Amy,Web,won,10.00,2026-01-02 10:00,2026-01-03 10:00\n' +
      'imp-2,Nope,Amy,Web,won,abc,2026-01-02,2026-01-03\n';
    await page.locator('#importInput').setInputFiles({ name: 'x.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#banner').waitFor();
    const text = await page.locator('#banner').textContent();
    assert.match(text, /1 added/);
    assert.match(text, /1 duplicate skipped/);
    assert.match(text, /row 4/);
  });

  await step(`${vp.name}: data persists across reload`, async () => {
    const c = await page.locator('#recordsCount').textContent();
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('.record').length > 0);
    const after = await page.locator('#recordsCount').textContent();
    assert.equal(after, c, `before ${c} after ${after}`);
  });

  await step(`${vp.name}: tap targets >= 44px`, async () => {
    const small = await page.evaluate(() => [...document.querySelectorAll('.topbar button, .topbar summary, .filters select, .record, #moreBtn:not([hidden])')]
      .filter((el) => el.offsetParent).map((el) => [el.id || el.className, el.getBoundingClientRect().height]).filter(([, h]) => h < 44));
    assert.deepEqual(small, []);
  });

  if (vp.name === 'phone') await page.screenshot({ path: process.env.SHOT || 'test-results/phone.png', fullPage: true }).catch(() => {});
  await ctx.close();
}

await browser.close();
server.close();
for (const r of results) console.log(r.join('  '));
if (errors.length) console.log('\nJS errors:\n' + errors.join('\n'));
const failed = results.filter((r) => r[0] === 'FAIL').length + errors.length;
console.log(`\n${results.length - results.filter((r) => r[0] === 'FAIL').length}/${results.length} passed, ${errors.length} JS error(s)`);
process.exit(failed ? 1 : 0);
