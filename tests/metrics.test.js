import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, compare, dashboard, rate } from '../src/metrics.js';

let n = 0;
const rec = (status, created, closed, value = 10000, extra = {}) => ({
  id: `r${++n}`, customer: 'C', rep: 'Amy', source: 'Web', status, value,
  createdAt: created, closedAt: closed, updatedAt: created, ...extra,
});
const Q = { from: '2026-03-01', to: '2026-03-31', tz: 'UTC' };

test('revenue counts won deals by CLOSE date; conversion uses the CREATED cohort', () => {
  const records = [
    rec('won', '2026-02-10T10:00:00Z', '2026-03-05T10:00:00Z', 50000), // Feb lead, March revenue
    rec('won', '2026-03-02T10:00:00Z', '2026-03-03T10:00:00Z', 20000),
    rec('lost', '2026-03-04T10:00:00Z', '2026-03-06T10:00:00Z'),
    rec('open', '2026-03-20T10:00:00Z', null),
    rec('won', '2026-03-28T10:00:00Z', '2026-04-02T10:00:00Z', 99900), // March lead, April revenue
  ];
  const s = summarize(records, Q);
  assert.equal(s.revenue, 70000);
  assert.equal(s.wonDeals, 2);
  assert.equal(s.avgDealSize, 35000);
  assert.equal(s.leads, 4);
  assert.equal(s.cohortWon, 2);
  assert.equal(s.leadConversion.value, 0.5);
  assert.equal(s.winRate.value, 2 / 3);
  assert.equal(s.cohortOpen, 1);
  assert.ok(s.leadConversion.value <= 1, 'cohort conversion can never exceed 100%');
});

test('the naive "won this period / leads this period" would exceed 100% here — ours does not', () => {
  const records = [
    rec('won', '2026-01-05T00:00:00Z', '2026-03-05T00:00:00Z'),
    rec('won', '2026-01-06T00:00:00Z', '2026-03-06T00:00:00Z'),
    rec('open', '2026-03-10T00:00:00Z', null),
  ];
  const s = summarize(records, Q);
  assert.equal(s.wonDeals, 2);
  assert.equal(s.leads, 1);
  assert.equal(s.leadConversion.value, 0); // naive 2/1 = 200%
});

test('zero denominators yield null, not 0% or NaN', () => {
  const s = summarize([], Q);
  assert.equal(s.leadConversion.value, null);
  assert.equal(s.winRate.value, null);
  assert.equal(s.avgDealSize, null);
  assert.equal(s.daily.length, 31);
  assert.ok(s.daily.every((d) => d.revenue === 0));
});

test('small samples are flagged', () => {
  assert.equal(rate(1, 3).lowSample, true);
  assert.equal(rate(10, 40).lowSample, false);
  assert.equal(rate(0, 0).lowSample, false);
});

test('time zone decides which day (and period) a sale lands in', () => {
  // 23:30 UTC on 31 March is 1 April in London (BST) -> outside March in London
  const r = [rec('won', '2026-03-31T20:00:00Z', '2026-03-31T23:30:00Z', 12300)];
  assert.equal(summarize(r, { ...Q, tz: 'UTC' }).revenue, 12300);
  assert.equal(summarize(r, { ...Q, tz: 'Europe/London' }).revenue, 0);
  const april = summarize(r, { from: '2026-04-01', to: '2026-04-30', tz: 'Europe/London' });
  assert.equal(april.revenue, 12300);
  assert.equal(april.daily[0].revenue, 12300);
});

test('rep grouping is case/whitespace-insensitive and filters apply', () => {
  const records = [
    rec('won', '2026-03-02T10:00:00Z', '2026-03-02T11:00:00Z', 100, { rep: 'Amy' }),
    rec('won', '2026-03-02T10:00:00Z', '2026-03-02T11:00:00Z', 200, { rep: 'amy' }),
    rec('won', '2026-03-02T10:00:00Z', '2026-03-02T11:00:00Z', 400, { rep: 'Ben' }),
  ];
  const s = summarize(records, Q);
  assert.equal(s.byRep.length, 2);
  assert.equal(s.byRep.find((b) => b.label === 'Amy').revenue, 300);
  assert.equal(summarize(records, { ...Q, rep: 'AMY' }).revenue, 300);
});

test('rates compare in percentage points, money in percent; zero baseline -> null', () => {
  const cur = { revenue: 150, wonDeals: 3, leads: 10, avgDealSize: 50, leadConversion: rate(3, 10), winRate: rate(3, 6) };
  const prev = { revenue: 100, wonDeals: 0, leads: 10, avgDealSize: null, leadConversion: rate(2, 10), winRate: rate(0, 0) };
  const d = compare(cur, prev);
  assert.equal(d.revenue, 0.5);
  assert.equal(d.wonDeals, null);
  assert.ok(Math.abs(d.leadConversion - 0.1) < 1e-12); // +10 pts, not +50%
  assert.equal(d.winRate, null);
  assert.equal(d.avgDealSize, null);
});

test('dashboard compares against the equal-length previous period', () => {
  const d = dashboard([rec('won', '2026-02-10T00:00:00Z', '2026-02-10T01:00:00Z', 500)], Q);
  assert.deepEqual(d.previousRange, { from: '2026-01-29', to: '2026-02-28' });
  assert.equal(d.previous.revenue, 500);
  assert.equal(d.current.revenue, 0);
});

test('flags immature-cohort comparisons', () => {
  const mk = (leads, open) => ({ revenue: 0, wonDeals: 0, leads, cohortOpen: open, avgDealSize: null, leadConversion: rate(0, leads), winRate: rate(0, 0) });
  assert.equal(compare(mk(100, 30), mk(100, 2)).cohortImmature, true);
  assert.equal(compare(mk(100, 5), mk(100, 2)).cohortImmature, false);
  assert.equal(compare(mk(0, 0), mk(0, 0)).cohortImmature, false);
});
