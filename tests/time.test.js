import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dateKeyInZone, zonedTimeToUtc, addDays, daysBetweenInclusive, eachDay,
  previousPeriod, presetRange, normalizeRange, isDateKey, MAX_RANGE_DAYS,
} from '../src/time.js';

test('same instant falls on different calendar days by zone', () => {
  const iso = '2026-06-30T23:30:00Z';
  assert.equal(dateKeyInZone(iso, 'UTC'), '2026-06-30');
  assert.equal(dateKeyInZone(iso, 'Europe/London'), '2026-07-01'); // BST
  assert.equal(dateKeyInZone(iso, 'America/Los_Angeles'), '2026-06-30');
  assert.equal(dateKeyInZone(iso, 'Pacific/Auckland'), '2026-07-01');
});

test('wall time -> UTC across DST (London)', () => {
  // Winter (GMT, +0) and summer (BST, +1)
  assert.equal(new Date(zonedTimeToUtc('2026-01-15', '09:00', 'Europe/London')).toISOString(), '2026-01-15T09:00:00.000Z');
  assert.equal(new Date(zonedTimeToUtc('2026-07-15', '09:00', 'Europe/London')).toISOString(), '2026-07-15T08:00:00.000Z');
  // Spring-forward gap: 01:30 does not exist on 2026-03-29; resolves forward to 02:30 BST
  assert.equal(new Date(zonedTimeToUtc('2026-03-29', '01:30', 'Europe/London')).toISOString(), '2026-03-29T01:30:00.000Z');
  // Fall-back overlap: 01:30 occurs twice on 2026-10-25; earlier (BST) instant chosen
  assert.equal(new Date(zonedTimeToUtc('2026-10-25', '01:30', 'Europe/London')).toISOString(), '2026-10-25T00:30:00.000Z');
});

test('wall time round-trips in a far-east and negative-offset zone', () => {
  for (const tz of ['Pacific/Auckland', 'America/New_York', 'Asia/Kolkata']) {
    const ts = zonedTimeToUtc('2026-11-01', '23:45', tz);
    assert.equal(dateKeyInZone(ts, tz), '2026-11-01', tz);
  }
});

test('calendar arithmetic is DST-proof', () => {
  assert.equal(addDays('2026-03-28', 1), '2026-03-29');
  assert.equal(addDays('2026-03-29', 1), '2026-03-30');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(daysBetweenInclusive('2026-03-01', '2026-03-31'), 31);
  assert.equal(eachDay('2026-10-24', '2026-10-27').length, 4);
});

test('previous period has identical length and no overlap', () => {
  assert.deepEqual(previousPeriod('2026-03-01', '2026-03-31'), { from: '2026-01-29', to: '2026-02-28' });
  assert.deepEqual(previousPeriod('2026-05-10', '2026-05-10'), { from: '2026-05-09', to: '2026-05-09' });
});

test('presets use "today" in the reporting zone, not UTC', () => {
  const now = Date.parse('2026-07-01T05:00:00Z'); // still June 30 in LA
  assert.deepEqual(presetRange('today', 'America/Los_Angeles', now), { from: '2026-06-30', to: '2026-06-30' });
  assert.deepEqual(presetRange('7d', 'UTC', now), { from: '2026-06-25', to: '2026-07-01' });
  assert.deepEqual(presetRange('mtd', 'Europe/London', now), { from: '2026-07-01', to: '2026-07-01' });
});

test('range normalisation swaps, validates and caps', () => {
  assert.deepEqual(normalizeRange('2026-05-10', '2026-05-01'), { from: '2026-05-01', to: '2026-05-10' });
  assert.equal(normalizeRange('2026-02-30', '2026-03-01'), null);
  assert.equal(isDateKey('2026-13-01'), false);
  const r = normalizeRange('2000-01-01', '2026-01-01');
  assert.equal(daysBetweenInclusive(r.from, r.to), MAX_RANGE_DAYS);
});
