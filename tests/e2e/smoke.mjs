// Browser smoke test: real interactions at phone and desktop widths.
// Run: npm run e2e   (uses an installed Playwright + Chromium)
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../../scripts/serve.mjs';

const OUT = mkdtempSync(join(tmpdir(), 'wakawax-e2e-'));

// require() resolves a local or globally installed Playwright; bare ESM import only sees local.
const { chromium } = createRequire(import.meta.url)('playwright');

const TZ = 'Australia/Sydney';
const key = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const addDays = (k, n) => { const [y, m, d] = k.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const TODAY = key(new Date());
const wd = (k) => (new Date(`${k}T00:00:00Z`).getUTCDay() + 6) % 7;
const LAST_MON = addDays(TODAY, -wd(TODAY) - 7); // Monday of last full week
const NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const dm = (k) => `${+k.slice(8)}/${+k.slice(5, 7)}`;
// A full, reconciling week in Zeeshan's own format: Wed off, 175 WW, 2 MF.
const WEEK = [[30, 0, 600, 160], [20, 2, 400, 130], null, [25, 0, 500, 125], [40, 0, 800, 220], [45, 0, 900, 250], [15, 0, 300, 75]]
  .map((v, i) => {
    const k = addDays(LAST_MON, i);
    if (!v) return `${NAMES[i]} ${dm(k)} off`;
    const [ww, mf, cc, cash] = v;
    return `${NAMES[i]} ${dm(k)} / Total: ${ww}ww/${mf}MF / Cc: ${cc} / Cash: ${cash} / Total retail: ${cc + cash} / Extra: ${cc + cash - ww * 25 - mf * 15}`;
  }).join('\n');

const server = await start(0);
const url = `http://localhost:${server.address().port}/`;
const browser = await chromium.launch();
const results = [];
const errors = [];

async function step(name, fn) {
  try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message.split('\n')[0]]); }
}
const waitText = (page, sel, re) => page.waitForFunction(([s, src]) => new RegExp(src, 's').test(document.querySelector(s)?.textContent || ''), [sel, re.source], { timeout: 3000 });

async function noHorizontalScroll(page) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert.ok(sw <= cw, `page scrolls horizontally: ${sw} > ${cw}`);
}
const loggedCount = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('wakawax:data') || '{"days":[]}').days.length);

for (const vp of [{ name: 'phone', width: 360, height: 740 }, { name: 'desktop', width: 1280, height: 900 }]) {
  const ctx = await browser.newContext({ viewport: vp, timezoneId: TZ, hasTouch: vp.name === 'phone', acceptDownloads: true });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', (e) => errors.push(`[${vp.name}] ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${vp.name}] console: ${m.text()}`); });
  // Where cdnjs is unreachable (sandboxed CI), serve the same pinned jsPDF build from a local copy.
  if (process.env.JSPDF_FILE) {
    await page.route('https://cdnjs.cloudflare.com/**', (r) => r.fulfill({ path: process.env.JSPDF_FILE, contentType: 'text/javascript' }));
  }
  page.on('dialog', (d) => { errors.push(`[${vp.name}] native dialog used: ${d.message()}`); d.dismiss(); });
  await page.goto(url);

  await step(`${vp.name}: empty state renders`, async () => {
    assert.equal(await page.locator('.kpi').count(), 6);
    assert.equal(await page.locator('.day').count(), 7);
    await noHorizontalScroll(page);
  });

  await step(`${vp.name}: log a day with steppers and summed receipts`, async () => {
    await page.locator('#addBtn').click();
    await page.fill('#fDate', TODAY);
    await page.fill('#fWW', '9');
    await page.locator('[data-step="ww"][data-delta="1"]').click(); // 10
    await page.fill('#fCard', '100');
    await page.locator('#addReceipt').click();
    await page.keyboard.type('150.50');
    await waitText(page, '#cardHint', /2 receipts = \$250\.50/);
    await page.fill('#fCash', '20');
    await waitText(page, '#preview', /Extras\$20\.50/);
    await page.locator('#saveBtn').click();
    await waitText(page, '#days', /10 WW · 0 MF/);
    assert.equal(await loggedCount(page), 1);
  });

  await step(`${vp.name}: editing a day updates it (no duplicate)`, async () => {
    await page.locator('.day[data-date="' + TODAY + '"]').click();
    await page.fill('#fWW', '11');
    await page.locator('#saveBtn').click();
    // 11 × $25 = $275 against $270.50 taken: a $4.50 shortfall must be confirmed in-page.
    await waitText(page, '#askText', /Short by \$4\.50.*Save anyway/);
    await page.locator('#askOk').click();
    await waitText(page, '#days', /11 WW/);
    assert.equal(await loggedCount(page), 1);
  });

  await step(`${vp.name}: cannot log the same date twice`, async () => {
    // Open an unlogged day in last week (always exists here, whatever weekday today is),
    // then try to save it under today's date, which is already logged.
    await page.locator('#prevWeek').click();
    await page.locator('.day.missing').first().click();
    await page.fill('#fDate', TODAY);
    await page.fill('#fWW', '3');
    await page.fill('#fCard', '75');
    await page.locator('#saveBtn').click();
    await waitText(page, '#formError', /already logged/);
    await page.locator('#dialog [data-close]').last().click();
    assert.equal(await loggedCount(page), 1);
    await page.locator('#thisWeekBtn').click();
  });

  await step(`${vp.name}: validation blocks bad counts`, async () => {
    await page.locator('#addBtn').click();
    await page.fill('#fWW', '3.5');
    await page.locator('#saveBtn').click();
    await waitText(page, '#formError', /whole number/);
    await page.locator('#dialog [data-close]').last().click();
  });

  await step(`${vp.name}: paste a week of summaries`, async () => {
    await page.locator('#menu summary').click();
    await page.locator('#pasteBtn').click();
    await page.fill('#pasteText', WEEK);
    await waitText(page, '#pastePreview', /Mon/);
    assert.equal(await page.locator('#pastePreview .alert').count(), 0, 'a reconciling week shows no issues');
    await page.locator('#pasteImport').click();
    await waitText(page, '#toast', /7 added/);
    assert.equal(await loggedCount(page), 8);
  });

  await step(`${vp.name}: re-pasting is a no-op; mismatches are caught`, async () => {
    await page.locator('#menu summary').click();
    await page.locator('#pasteBtn').click();
    await page.fill('#pasteText', `${WEEK.split('\n')[0]}\n${WEEK.split('\n')[1].replace(/Extra: \d+/, 'Extra: 999')}`);
    await waitText(page, '#pastePreview', /already logged/);
    await waitText(page, '#pastePreview', /Extra should be/);
    await page.locator('#pasteImport').click();
    // Mismatched lines trigger the in-page confirmation (window.confirm is blocked in claude.ai)
    await page.locator('#askOk').click();
    await waitText(page, '#toast', /0 added/);
    assert.equal(await loggedCount(page), 8);
  });

  await step(`${vp.name}: week view shows last week's totals`, async () => {
    if (await page.locator('#thisWeekBtn').isHidden()) await page.locator('#prevWeek').click();
    await waitText(page, '#kpis', /175/);
    await waitText(page, '#weekStatus', /Ready to invoice/);
    await noHorizontalScroll(page);
  });

  await step(`${vp.name}: invoice needs incentive, then numbers and marks it`, async () => {
    await waitText(page, '#invProblems', /incentive/);
    assert.equal(await page.locator('#markInvoicedBtn').isDisabled(), true);
    await page.locator('#menu summary').click();
    await page.locator('#settingsBtn').click();
    await page.fill('#sLastInv', '23');
    await page.fill('#sName', 'Test Seller');
    await page.fill('#sAbn', '000');
    await page.fill('#sBillName', 'Test Buyer');
    await page.locator('#settingsForm button[type=submit]').click();
    assert.equal(await page.inputValue('#invNumber'), '24');
    await page.fill('#incentive', '100');
    await page.locator('#incentive').press('Tab');
    // Hand-checked: 175×$7 + 2×$3 + extras $55 (Mon 10, Fri 20, Sat 25) + $100 incentive
    await waitText(page, '#invLines', /Extras1\$55\.00\$55\.00.*Balance due\$1,386\.00/);
    const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#printBtn').click()]);
    assert.equal(dl.suggestedFilename(), 'Invoice-24.pdf');
    const pdfPath = `${OUT}/Invoice-24-${vp.name}.pdf`;
    await dl.saveAs(pdfPath);
    const text = execFileSync('pdftotext', ['-layout', pdfPath, '-']).toString();
    assert.match(text, /INVOICE/);
    assert.match(text, /# 24/);
    assert.match(text, /Balance Due:\s+\$1,386\.00/);
    assert.match(text, /Wakawax\s+175\s+\$7\.00\s+\$1,225\.00/);
    assert.match(text, /Incentive\s+1\s+\$100\.00\s+\$100\.00/);
    await page.locator('#markInvoicedBtn').click();
    await waitText(page, '#weekStatus', /Invoiced #24/);
  });

  await step(`${vp.name}: demo data refuses to mix with real days`, async () => {
    await page.locator('#menu summary').click();
    await page.locator('#demoBtn').click();
    await waitText(page, '#banner', /only loads into an empty app/);
    assert.equal(await loggedCount(page), 8);
  });

  await step(`${vp.name}: chart tap shows readout`, async () => {
    await page.locator('#chart').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const box = await page.locator('#chart svg').boundingBox();
    await page.mouse.click(box.x + box.width - 5, box.y + 10);
    await waitText(page, '#chartReadout', /Week ending/);
  });

  await step(`${vp.name}: data and invoice persist across reload`, async () => {
    await page.reload();
    if (await page.locator('#thisWeekBtn').isHidden()) await page.locator('#prevWeek').click();
    await waitText(page, '#weekStatus', /Invoiced #24/);
    assert.equal(await loggedCount(page), 8);
  });

  await step(`${vp.name}: tap targets >= 44px`, async () => {
    const small = await page.evaluate(() => [...document.querySelectorAll('.topbar button, .topbar summary, .week-nav button, .day, .btn-row .btn')]
      .filter((el) => el.offsetParent).map((el) => [el.id || el.className, Math.round(el.getBoundingClientRect().height)]).filter(([, h]) => h < 44));
    assert.deepEqual(small, []);
    await noHorizontalScroll(page);
  });

  if (vp.name === 'phone' && process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
  await ctx.close();
}

await browser.close();
server.close();
for (const r of results) console.log(r.join('  '));
if (errors.length) console.log('\nJS errors:\n' + errors.join('\n'));
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed, ${errors.length} JS error(s)`);
process.exit(failed || errors.length ? 1 : 0);
