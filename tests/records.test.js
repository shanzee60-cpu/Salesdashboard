import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRecord, mergeRecords, parseTimestamp, findSuspectedDuplicates } from '../src/records.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const base = { customer: 'Acme', rep: 'Amy', source: 'Web', status: 'won', value: '100', createdAt: '2026-11-01T10:00:00Z', closedAt: '2026-11-02T10:00:00Z' };
const norm = (o, opts) => normalizeRecord({ ...base, ...o }, { now: NOW, ...opts });

test('valid record normalises to minor units and UTC ISO', () => {
  const { ok, record } = norm({ rep: '  Amy   Lee ' });
  assert.ok(ok);
  assert.equal(record.value, 10000);
  assert.equal(record.rep, 'Amy Lee');
  assert.match(record.id, /^fp_/);
});

test('integrity rules', () => {
  assert.equal(norm({ closedAt: '' }).ok, false, 'won needs closedAt');
  assert.equal(norm({ closedAt: '2026-10-01T00:00:00Z' }).ok, false, 'closed before created');
  assert.equal(norm({ createdAt: '2027-01-01T00:00:00Z', closedAt: '2027-01-02T00:00:00Z' }).ok, false, 'future');
  assert.equal(norm({ value: '-5' }).ok, false);
  assert.equal(norm({ value: 12.5 }).ok, false, 'non-integer number is not valid minor units');
  assert.equal(norm({ status: 'maybe' }).ok, false);
  assert.equal(norm({ createdAt: '03/04/2026' }).ok, false, 'ambiguous date format rejected');
  const open = norm({ status: 'Open' });
  assert.equal(open.record.closedAt, null, 'open deals drop a stray closedAt');
  assert.equal(norm({ status: 'Closed Won' }).record.status, 'won');
});

test('naive timestamps are read in the reporting zone, not the machine zone', () => {
  assert.equal(new Date(parseTimestamp('2026-07-01 09:00', 'Europe/London')).toISOString(), '2026-07-01T08:00:00.000Z');
  assert.equal(new Date(parseTimestamp('2026-07-01', 'America/New_York')).toISOString(), '2026-07-01T04:00:00.000Z');
  assert.equal(new Date(parseTimestamp('2026-07-01T09:00:00+02:00', 'UTC')).toISOString(), '2026-07-01T07:00:00.000Z');
});

test('re-importing the same file creates no duplicates', () => {
  const rows = [base, { ...base, customer: 'Beta' }];
  const first = mergeRecords([], rows, { now: NOW });
  assert.equal(first.added, 2);
  const second = mergeRecords(first.records, rows, { now: NOW });
  assert.equal(second.added, 0);
  assert.equal(second.duplicates, 2);
  assert.equal(second.records.length, 2);
});

test('duplicate rows within one batch are collapsed', () => {
  const res = mergeRecords([], [base, base, { ...base, rep: 'amy ' }], { now: NOW });
  // "amy " fingerprints the same as "Amy" (case/space-insensitive key)
  assert.equal(res.records.length, 1);
  assert.equal(res.added, 1);
});

test('updates by id only when newer; stale versions never overwrite', () => {
  const a = mergeRecords([], [{ ...base, id: 'x', updatedAt: '2026-11-10T00:00:00Z' }], { now: NOW });
  const newer = mergeRecords(a.records, [{ ...base, id: 'x', value: '200', updatedAt: '2026-11-11T00:00:00Z' }], { now: NOW });
  assert.equal(newer.updated, 1);
  assert.equal(newer.records[0].value, 20000);
  const stale = mergeRecords(newer.records, [{ ...base, id: 'x', value: '50', updatedAt: '2026-11-01T00:00:00Z' }], { now: NOW });
  assert.equal(stale.stale, 1);
  assert.equal(stale.records[0].value, 20000);
});

test('errors carry CSV row numbers', () => {
  const res = mergeRecords([], [{ ...base, status: '', _row: 7 }], { now: NOW });
  assert.deepEqual(res.errors.map((e) => e.row), [7]);
});

test('flags probable double-entry with different ids', () => {
  const a = norm({ id: 'a' }).record;
  const b = norm({ id: 'b', createdAt: '2026-11-01T10:05:00Z' }).record;
  const c = norm({ id: 'c', createdAt: '2026-11-01T12:00:00Z' }).record;
  assert.equal(findSuspectedDuplicates([a, b, c]).length, 1);
});
