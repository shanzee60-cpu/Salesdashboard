// Sales metrics. Every number states its basis, because the most common way a
// sales dashboard misleads is by quietly mixing bases.
//
// Two lenses, deliberately kept separate:
//
//  * ACTIVITY (by close date): what got closed in the period.
//      revenue, wonDeals, avgDealSize
//    A deal created in January and won in March is March revenue.
//
//  * COHORT (by created date): of the leads that *arrived* in the period,
//    what happened to them?
//      leads, leadConversion = won / all leads in cohort
//      winRate               = won / (won + lost) in cohort  (decided leads only)
//      open                  = still undecided -> cohort is immature
//
// Dividing "deals won this period" by "leads created this period" (a common
// shortcut) is wrong: numerator and denominator are different populations and
// the ratio can exceed 100%.

import { dateKeyInZone, eachDay, previousPeriod } from './time.js';
import { groupKey } from './records.js';

export const LOW_SAMPLE = 20;
/** Open-lead share gap (current minus previous) beyond which cohort comparisons are flagged. */
export const IMMATURE_GAP = 0.1;

/** A ratio that carries its own evidence. value is null when undefined (0/0). */
export function rate(numerator, denominator) {
  return {
    value: denominator > 0 ? numerator / denominator : null,
    numerator,
    denominator,
    lowSample: denominator > 0 && denominator < LOW_SAMPLE,
  };
}

// Per-record date keys are cached per time zone: Intl formatting is the hot
// path, and records are immutable (edits replace the object), so a WeakMap is safe.
const keyCache = new WeakMap();
export function keysFor(r, tz) {
  let byTz = keyCache.get(r);
  if (!byTz) { byTz = new Map(); keyCache.set(r, byTz); }
  let k = byTz.get(tz);
  if (!k) {
    k = { created: dateKeyInZone(r.createdAt, tz), closed: r.closedAt ? dateKeyInZone(r.closedAt, tz) : null };
    byTz.set(tz, k);
  }
  return k;
}

const inRange = (key, from, to) => key !== null && key >= from && key <= to;

function emptyBucket(label) {
  return { label, leads: 0, cohortWon: 0, cohortLost: 0, cohortOpen: 0, revenue: 0, wonDeals: 0 };
}

function finalize(b) {
  return {
    ...b,
    avgDealSize: b.wonDeals > 0 ? Math.round(b.revenue / b.wonDeals) : null,
    leadConversion: rate(b.cohortWon, b.leads),
    winRate: rate(b.cohortWon, b.cohortWon + b.cohortLost),
  };
}

/**
 * Core aggregation over one period.
 * @param {object[]} records
 * @param {{from:string,to:string,tz:string,rep?:string,source?:string}} q
 */
export function summarize(records, { from, to, tz, rep = '', source = '' }) {
  const total = emptyBucket('All');
  const byRep = new Map();
  const bySource = new Map();
  const daily = new Map();
  const repKey = rep ? groupKey(rep) : '';
  const srcKey = source ? groupKey(source) : '';

  const bucket = (map, label) => {
    const k = groupKey(label);
    let b = map.get(k);
    if (!b) { b = emptyBucket(label); map.set(k, b); }
    return b;
  };

  for (const r of records) {
    if (repKey && groupKey(r.rep) !== repKey) continue;
    if (srcKey && groupKey(r.source) !== srcKey) continue;
    const k = keysFor(r, tz);
    const targets = [total, bucket(byRep, r.rep), bucket(bySource, r.source)];

    if (inRange(k.created, from, to)) {
      for (const b of targets) {
        b.leads++;
        if (r.status === 'won') b.cohortWon++;
        else if (r.status === 'lost') b.cohortLost++;
        else b.cohortOpen++;
      }
    }
    if (r.status === 'won' && inRange(k.closed, from, to)) {
      for (const b of targets) { b.revenue += r.value; b.wonDeals++; }
      daily.set(k.closed, (daily.get(k.closed) || 0) + r.value);
    }
  }

  // Drop groups with no activity at all in this period (they'd be all-zero noise).
  const rows = (m) => [...m.values()].filter((b) => b.leads || b.wonDeals).map(finalize)
    .sort((a, b) => b.revenue - a.revenue || b.leads - a.leads || a.label.localeCompare(b.label));

  return {
    from, to, tz,
    ...finalize(total),
    byRep: rows(byRep),
    bySource: rows(bySource),
    // Zero-filled so a quiet day is visibly a zero, not silently skipped.
    daily: eachDay(from, to).map((day) => ({ day, revenue: daily.get(day) || 0 })),
  };
}

/**
 * Change vs previous period. Absolute counts/money get % change; rates get
 * percentage-POINT change (30% -> 33% is +3 pts, not "+10%").
 * Returns null where comparison is meaningless (previous was 0 / undefined).
 */
export function compare(cur, prev) {
  const pct = (a, b) => (b > 0 ? (a - b) / b : null);
  const pts = (a, b) => (a.value === null || b.value === null ? null : a.value - b.value);
  const openShare = (x) => (x.leads > 0 ? x.cohortOpen / x.leads : 0);
  return {
    // A younger cohort has had less time to convert, so comparing it against a
    // matured one manufactures an apparent decline. Flag it so the UI won't
    // colour that delta as good/bad news.
    cohortImmature: openShare(cur) - openShare(prev) > IMMATURE_GAP,
    revenue: pct(cur.revenue, prev.revenue),
    wonDeals: pct(cur.wonDeals, prev.wonDeals),
    leads: pct(cur.leads, prev.leads),
    avgDealSize: cur.avgDealSize !== null && prev.avgDealSize ? pct(cur.avgDealSize, prev.avgDealSize) : null,
    leadConversion: pts(cur.leadConversion, prev.leadConversion),
    winRate: pts(cur.winRate, prev.winRate),
  };
}

export function dashboard(records, query) {
  const current = summarize(records, query);
  const p = previousPeriod(query.from, query.to);
  const previous = summarize(records, { ...query, ...p });
  return { current, previous, delta: compare(current, previous), previousRange: p };
}

/** Distinct reps/sources for filter dropdowns, first-seen casing, sorted. */
export function distinctValues(records, field) {
  const m = new Map();
  for (const r of records) { const k = groupKey(r[field]); if (!m.has(k)) m.set(k, r[field]); }
  return [...m.values()].sort((a, b) => a.localeCompare(b));
}
