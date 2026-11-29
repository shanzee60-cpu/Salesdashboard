import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeDay, calcDay, mergeDays, weekReport, invoiceFor, parseSummaries, weekdayIndex,
  weekStart, weekEnd, dayLabel, invoiceDate, sumDays, weeklySeries, weekdayAverages, DEFAULT_RATES,
} from '../src/wakawax.js';

const TODAY = '2026-11-29'; // a Sunday
const day = (o) => {
  const n = normalizeDay({ ww: '0', mf: '0', card: '0', cash: '0', ...o }, { today: TODAY });
  assert.ok(n.ok, n.error);
  return n.day;
};

test('the worked example from the daily format reconciles', () => {
  // Monday 26/10 / Total: 35ww/0MF / Cc: 605 / Cash: 300 / Total retail: 905 / Extra: 30
  const c = calcDay(day({ date: '2026-10-26', ww: '35', card: '605', cash: '300' }));
  assert.equal(c.product, 87500);
  assert.equal(c.total, 90500);
  assert.equal(c.extras, 3000);
  assert.equal(c.commission, 35 * 700 + 3000); // $275.00
  assert.deepEqual(c.flags, []);
});

test('microfibre counts at $15 retail / $3 commission', () => {
  const c = calcDay(day({ date: '2026-11-02', ww: '10', mf: '2', card: '280' }));
  assert.equal(c.product, 28000);
  assert.equal(c.extras, 0);
  assert.equal(c.commission, 7000 + 600);
});

test('card receipts can be entered as a sum', () => {
  assert.equal(day({ date: '2026-11-02', card: '45 + 60.50 + 25' }).card, 13050);
});

test('flags shortfalls, unusually high extras, and money/unit mismatches', () => {
  const short = calcDay(day({ date: '2026-11-02', ww: '10', card: '240' }));
  assert.equal(short.extras, -1000);
  assert.equal(short.flags[0].level, 'bad');
  assert.match(short.flags[0].text, /Short by \$10\.00/);
  const high = calcDay(day({ date: '2026-11-02', ww: '1', card: '200' }));
  assert.equal(high.flags[0].level, 'warn');
  assert.equal(calcDay(day({ date: '2026-11-02', ww: '1', card: '200' }), { extrasAlert: 20000 }).flags.length, 0);
  assert.ok(calcDay(day({ date: '2026-11-02', card: '50' })).flags.some((f) => /no units/.test(f.text)));
  assert.ok(calcDay(day({ date: '2026-11-02', ww: '3' })).flags.some((f) => /no money/.test(f.text)));
});

test('validation', () => {
  const bad = (o) => normalizeDay({ date: '2026-11-02', ...o }, { today: TODAY });
  assert.equal(bad({ ww: '3.5' }).ok, false);
  assert.equal(bad({ ww: '-1' }).ok, false);
  assert.equal(bad({ cash: 'abc' }).ok, false);
  assert.equal(bad({ date: '2026-11-30' }).ok, false, 'future');
  assert.equal(bad({ date: '2026-02-30' }).ok, false);
  assert.equal(bad({ off: true, ww: '3' }).ok, false, 'a day off cannot have sales');
  assert.equal(bad({ off: true }).ok, true);
});

test('rates are snapshotted: a later price change does not rewrite past days', () => {
  const old = day({ date: '2026-11-02', ww: '10', card: '250' });
  const newRates = { ...DEFAULT_RATES, priceWW: 3000, commWW: 800 };
  const fresh = normalizeDay({ date: '2026-11-03', ww: '10', card: '300' }, { rates: newRates, today: TODAY }).day;
  assert.equal(calcDay(old).extras, 0);
  assert.equal(calcDay(old).commission, 7000);
  assert.equal(calcDay(fresh).extras, 0);
  assert.equal(calcDay(fresh).commission, 8000);
  // Re-validating the stored day (e.g. on reload) keeps its own rates
  assert.deepEqual(normalizeDay(old, { rates: newRates }).day.rates, DEFAULT_RATES);
});

test('one entry per date: duplicates skipped, conflicts surfaced, never double-counted', () => {
  const a = { date: '2026-11-02', ww: '10', card: '250' };
  const first = mergeDays([], [a, a], { today: TODAY });
  assert.equal(first.added, 1);
  assert.equal(first.duplicates, 1);
  const again = mergeDays(first.days, [a], { today: TODAY });
  assert.equal(again.days.length, 1);
  assert.equal(again.duplicates, 1);
  const changed = mergeDays(first.days, [{ ...a, ww: '12', card: '300' }], { today: TODAY });
  assert.equal(changed.conflicts.length, 1);
  assert.equal(changed.days[0].ww, 10, 'conflict does not overwrite without replace');
  const replaced = mergeDays(first.days, [{ ...a, ww: '12', card: '300' }], { today: TODAY, replace: true });
  assert.equal(replaced.replaced, 1);
  assert.equal(replaced.days[0].ww, 12);
  const clash = mergeDays([], [a, { ...a, ww: '99' }], { today: TODAY });
  assert.equal(clash.errors.length, 1, 'same date twice in one batch with different numbers');
});

test('weeks run Monday to Sunday', () => {
  assert.equal(weekdayIndex('2026-11-23'), 0);
  assert.equal(weekdayIndex('2026-11-29'), 6);
  assert.equal(weekStart('2026-11-29'), '2026-11-23');
  assert.equal(weekEnd('2026-11-23'), '2026-11-29');
  assert.equal(weekEnd('2026-11-30'), '2026-12-06');
  assert.equal(dayLabel('2026-10-26'), 'Mon 26/10');
  assert.equal(invoiceDate('2026-11-08'), 'Nov 8, 2026');
});

const weekOf = (start, perDay) => perDay.map((p, i) => {
  const [y, m, d] = start.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10);
  return p === 'off' ? day({ date, off: true }) : day({ date, ...p });
});

test('week report: totals, missing days, best day', () => {
  const days = weekOf('2026-11-16', [
    { ww: '30', card: '600', cash: '200' }, 'off', { ww: '20', mf: '1', card: '400', cash: '115' },
    { ww: '25', card: '625' }, { ww: '40', card: '800', cash: '260' }, { ww: '45', card: '900', cash: '250' },
  ]); // Sunday missing
  const r = weekReport(days, '2026-11-18', { today: TODAY });
  assert.equal(r.start, '2026-11-16');
  assert.deepEqual(r.missing, ['2026-11-22']);
  assert.equal(r.totals.ww, 160);
  assert.equal(r.totals.mf, 1);
  assert.equal(r.totals.daysWorked, 5);
  assert.equal(r.totals.daysOff, 1);
  assert.equal(r.totals.total, 80000 + 51500 + 62500 + 106000 + 115000);
  assert.equal(r.totals.extras, r.totals.total - (160 * 2500 + 1500));
  assert.equal(r.best.date, '2026-11-21');
  assert.equal(r.inProgress, false);
});

test('an in-progress week compares with the same weekdays of last week', () => {
  const prev = weekOf('2026-11-16', [{ ww: '10', card: '250' }, { ww: '10', card: '250' }, { ww: '10', card: '250' }, { ww: '50', card: '1250' }]);
  const cur = weekOf('2026-11-23', [{ ww: '12', card: '300' }, { ww: '12', card: '300' }]);
  const r = weekReport([...prev, ...cur], '2026-11-25', { today: '2026-11-24' }); // Tuesday
  assert.equal(r.inProgress, true);
  assert.equal(r.comparedDays, 2);
  assert.equal(r.previous.ww, 20, 'only Mon–Tue of last week, not the whole week');
  assert.deepEqual(r.missing, [], 'future days are not "missing"');
});

test('invoice: fixed four lines, blocks on missing days / no incentive, warns on negative extras', () => {
  const full = weekOf('2026-11-16', [
    { ww: '30', card: '760' }, { ww: '20', mf: '2', card: '530' }, 'off', { ww: '25', card: '625' },
    { ww: '40', card: '1000' }, { ww: '45', card: '1150' }, { ww: '15', card: '375' },
  ]);
  const r = weekReport(full, '2026-11-22', { today: TODAY });
  const noInc = invoiceFor(r, null);
  assert.equal(noInc.ready, false);
  assert.match(noInc.problems[0], /incentive/);
  const inv = invoiceFor(r, 10000);
  assert.equal(inv.ready, true);
  assert.deepEqual(inv.lines.map((l) => [l.item, l.qty, l.rate, l.amount]), [
    ['Wakawax', 175, 700, 122500],
    ['Microfiber', 2, 300, 600],
    ['Extras', 1, r.totals.extras, r.totals.extras],
    ['Incentive', 1, 10000, 10000],
  ]);
  assert.equal(inv.total, r.totals.commission + 10000, 'invoice = week commission + incentive');
  assert.equal(invoiceFor(r, 0).ready, true, '$0 incentive is an explicit answer');

  const gap = weekReport(full.filter((d) => d.date !== '2026-11-20'), '2026-11-22', { today: TODAY });
  assert.match(invoiceFor(gap, 0).problems[0], /Fri 20\/11/);

  const short = weekReport([day({ date: '2026-11-16', ww: '10', card: '200' }), ...full.slice(1)], '2026-11-22', { today: TODAY });
  const s = invoiceFor(short, 0);
  assert.equal(s.ready, true);
  assert.ok(s.warnings.some((w) => /flags/.test(w)));
});

test('invoice splits a line when the commission rate changed mid-week', () => {
  const d1 = day({ date: '2026-11-16', ww: '10', card: '250' });
  const d2 = normalizeDay({ date: '2026-11-17', ww: '10', card: '250' }, { rates: { ...DEFAULT_RATES, commWW: 800 }, today: TODAY }).day;
  const lines = invoiceFor(weekReport([d1, d2], '2026-11-16', { today: TODAY }), 0).lines.filter((l) => l.item === 'Wakawax');
  assert.deepEqual(lines.map((l) => [l.qty, l.rate]), [[10, 700], [10, 800]]);
});

test('parses the daily summary format and reconciles each line', () => {
  const text = [
    'Monday 26/10 / Total: 35ww/0MF / Cc: 605 / Cash: 300 / Total retail: 905 / Extra: 30',
    'Tuesday 27/10 / Total: 20ww/2MF / Cc: 400 / Cash: 150 / Total retail: 560 / Extra: 30',
    'Friday 28/10 / Total: 10ww/0MF / Cc: 250 / Cash: 0 / Total retail: 250 / Extra: 0',
    'Thursday 29/10 off',
    'garbage line',
  ].join('\n');
  const out = parseSummaries(text, { today: TODAY });
  assert.equal(out[0].day.date, '2026-10-26');
  assert.deepEqual(out[0].issues, []);
  assert.equal(out[0].calc.extras, 3000);
  assert.ok(out[1].issues.some((i) => /Cc \+ Cash = \$550\.00/.test(i)), 'total retail mismatch caught');
  assert.ok(out[1].issues.some((i) => /Extra should be \$20\.00/.test(i)), 'extra mismatch caught');
  assert.ok(out[2].issues.some((i) => /Wednesday/.test(i)), '28/10/2026 is a Wednesday, not Friday');
  assert.equal(out[3].day.off, true);
  assert.match(out[4].error, /No date/);
});

test('summary year inference never lands in the future', () => {
  const [p] = parseSummaries('Wed 30/12 / 10ww / Cc: 250', { today: TODAY });
  assert.equal(p.day.date, '2025-12-30');
});

test('weekly series and weekday averages', () => {
  const days = weekOf('2026-11-16', [{ ww: '10', card: '250' }, 'off', { ww: '20', card: '500' }]);
  const s = weeklySeries(days, '2026-11-29', 3);
  assert.deepEqual(s.map((w) => w.weekEnd), ['2026-11-15', '2026-11-22', '2026-11-29']);
  assert.equal(s[1].ww, 30);
  assert.equal(s[0].ww, 0);
  const avgs = weekdayAverages(days);
  assert.equal(avgs[0].avg, 25000);
  assert.equal(avgs[1].n, 0, 'days off are not averaged in as zeros');
  assert.equal(avgs[1].avg, null);
});

test('ratios are null, not NaN, with no sales', () => {
  const t = sumDays([day({ date: '2026-11-02', off: true })]);
  assert.equal(t.cardShare, null);
  assert.equal(t.perWorkingDay, null);
  assert.equal(t.extrasPerWW, null);
});

test('today unlogged is pending, not missing, and still blocks the invoice', () => {
  const days = weekOf('2026-11-23', Array(6).fill({ ww: '1', card: '25' }));
  const r = weekReport(days, '2026-11-29', { today: '2026-11-29' }); // Sunday, not logged yet
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.pending, ['2026-11-29']);
  assert.equal(r.inProgress, true, 'week is in progress until Sunday is logged');
  assert.match(invoiceFor(r, 0).problems[0], /Sun 29\/11 \(today\)/);
  const done = weekReport([...days, day({ date: '2026-11-29', ww: '1', card: '25' })], '2026-11-29', { today: '2026-11-29' });
  assert.equal(done.inProgress, false);
  assert.equal(invoiceFor(done, 0).ready, true);
});

test('Sunday not yet logged: compare Mon–Sat with Mon–Sat, not 6 days against 7', () => {
  const prev = weekOf('2026-11-16', Array(7).fill({ ww: '10', card: '250' }));
  const cur = weekOf('2026-11-23', Array(6).fill({ ww: '10', card: '250' }));
  const r = weekReport([...prev, ...cur], '2026-11-29', { today: '2026-11-29' });
  assert.equal(r.comparedDays, 6);
  assert.equal(r.previous.ww, 60);
  assert.equal(r.comparable.ww, 60, 'identical weeks so far -> no change, not -14%');
  const monday = weekReport(prev, '2026-11-23', { today: '2026-11-23' });
  assert.equal(monday.comparedDays, 0);
  assert.equal(monday.previousHasData, false, 'nothing to compare before the first day is logged');
});
