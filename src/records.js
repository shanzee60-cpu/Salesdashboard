// Record model, validation, de-duplication and merge.
//
// A record is one lead/opportunity:
//   { id, customer, rep, source, status: 'open'|'won'|'lost',
//     value (int minor units), createdAt (UTC ISO), closedAt (UTC ISO|null), updatedAt (UTC ISO) }
//
// Integrity rules enforced here (not in the UI) so every entry path — form,
// CSV import, stored data — obeys them:
//   * won/lost require closedAt; open must not have one
//   * closedAt >= createdAt
//   * no timestamps more than 24h in the future (clock-skew allowance)
//   * value is a non-negative safe integer
//   * names are whitespace-normalised so "Alice " and "Alice" are one rep

import { parseMoney } from './money.js';
import { isValidTimeZone, zonedTimeToUtc } from './time.js';

export const STATUSES = ['open', 'won', 'lost'];
const STATUS_ALIASES = {
  open: 'open', new: 'open', pending: 'open', 'in progress': 'open', qualified: 'open',
  won: 'won', 'closed won': 'won', 'closed-won': 'won', sold: 'won', paid: 'won',
  lost: 'lost', 'closed lost': 'lost', 'closed-lost': 'lost', dead: 'lost',
};
const FUTURE_TOLERANCE_MS = 24 * 3600 * 1000;
const MAX_TEXT = 120;

export function cleanText(v, fallback = '') {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  return s || fallback;
}

/** Case-insensitive grouping key so "alice" and "Alice" aggregate together. */
export const groupKey = (s) => s.toLocaleLowerCase();

/**
 * Parse a timestamp. Strings with an explicit offset/Z are absolute.
 * Naive strings ("2026-03-01 14:00", "2026-03-01") are wall-clock times in
 * `tz` — NOT the browser's zone, which is what Date.parse would silently use.
 */
export function parseTimestamp(input, tz) {
  if (input === null || input === undefined || input === '') return null;
  if (input instanceof Date) return Number.isFinite(input.getTime()) ? input.getTime() : null;
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  const s = String(input).trim();
  if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) {
    const ts = Date.parse(s);
    return Number.isFinite(ts) ? ts : null;
  }
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?)?$/.exec(s);
  if (m) return zonedTimeToUtc(m[1], m[2] || '00:00', isValidTimeZone(tz) ? tz : 'UTC');
  // Deliberately reject ambiguous formats like 03/04/2026 (3 April or 4 March?).
  return null;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Content fingerprint: the same deal re-imported without an id gets the same id. */
export function fingerprint(r) {
  return 'fp_' + fnv1a([r.createdAt, groupKey(r.customer), groupKey(r.rep), groupKey(r.source), r.value].join('|'));
}

export function newId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'id_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

/**
 * Validate & normalise any raw input into a record.
 * @returns {{ok:true, record:object} | {ok:false, error:string}}
 */
export function normalizeRecord(raw, { tz = 'UTC', now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Not a record' };

  const status = STATUS_ALIASES[String(raw.status ?? '').trim().toLowerCase()];
  if (!status) return { ok: false, error: `Unknown status "${raw.status ?? ''}"` };

  const created = parseTimestamp(raw.createdAt, tz);
  if (created === null) return { ok: false, error: 'Missing or unreadable created date (use YYYY-MM-DD or ISO 8601)' };
  if (created > now + FUTURE_TOLERANCE_MS) return { ok: false, error: 'Created date is in the future' };

  let closed = parseTimestamp(raw.closedAt, tz);
  if (raw.closedAt && closed === null) return { ok: false, error: 'Unreadable closed date' };
  if (status === 'open') closed = null;
  else {
    if (closed === null) return { ok: false, error: `A ${status} deal needs a closed date` };
    if (closed < created) return { ok: false, error: 'Closed date is before created date' };
    if (closed > now + FUTURE_TOLERANCE_MS) return { ok: false, error: 'Closed date is in the future' };
  }

  // Contract: a number is already integer minor units (stored data); a string is
  // human/CSV decimal input ("1,250.50"). Mixing these up is a 100x error.
  const value = typeof raw.value === 'number'
    ? (Number.isSafeInteger(raw.value) ? raw.value : null)
    : parseMoney(raw.value === '' || raw.value == null ? '0' : raw.value);
  if (value === null || value < 0) return { ok: false, error: `Invalid value "${raw.value}"` };

  const updated = parseTimestamp(raw.updatedAt, tz);
  const record = {
    id: cleanText(raw.id),
    customer: cleanText(raw.customer, 'Unknown customer'),
    rep: cleanText(raw.rep, 'Unassigned'),
    source: cleanText(raw.source, 'Unknown'),
    status,
    value,
    createdAt: new Date(created).toISOString(),
    closedAt: closed === null ? null : new Date(closed).toISOString(),
    updatedAt: new Date(updated ?? now).toISOString(),
  };
  if (!record.id) record.id = fingerprint(record);
  return { ok: true, record };
}

/** Fields that define whether two versions of a record differ in substance. */
function sameContent(a, b) {
  return a.customer === b.customer && a.rep === b.rep && a.source === b.source &&
    a.status === b.status && a.value === b.value && a.createdAt === b.createdAt && a.closedAt === b.closedAt;
}

/**
 * Merge incoming raw rows into existing records.
 * - same id, same content     -> duplicate (skipped)
 * - same id, newer updatedAt  -> update
 * - same id, older/equal      -> stale (skipped; never silently overwrite newer data)
 * - repeated id inside batch  -> later row wins only if newer; counted as duplicate
 * @returns {{records, added, updated, duplicates, stale, errors:[{row,error}]}}
 */
export function mergeRecords(existing, incoming, opts = {}) {
  const byId = new Map(existing.map((r) => [r.id, r]));
  const result = { added: 0, updated: 0, duplicates: 0, stale: 0, errors: [] };
  const addedIds = new Set();

  incoming.forEach((raw, i) => {
    const n = normalizeRecord(raw, opts);
    if (!n.ok) {
      result.errors.push({ row: raw?._row ?? i + 1, error: n.error });
      return;
    }
    const rec = n.record;
    const prev = byId.get(rec.id);
    if (!prev) {
      byId.set(rec.id, rec);
      addedIds.add(rec.id);
      result.added++;
    } else if (sameContent(prev, rec)) {
      result.duplicates++;
    } else if (rec.updatedAt > prev.updatedAt) {
      byId.set(rec.id, rec);
      if (!addedIds.has(rec.id)) result.updated++;
    } else if (addedIds.has(rec.id)) {
      result.duplicates++;
    } else {
      result.stale++;
    }
  });
  return { ...result, records: [...byId.values()] };
}

/**
 * Detect probable duplicates that carry *different* ids (e.g. the same sale
 * typed twice). Not auto-deleted — surfaced to the user to decide.
 */
export function findSuspectedDuplicates(records, windowMs = 10 * 60 * 1000) {
  const groups = new Map();
  for (const r of records) {
    const k = [groupKey(r.customer), groupKey(r.rep), r.value, r.status].join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const pairs = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    for (let i = 1; i < list.length; i++) {
      if (Date.parse(list[i].createdAt) - Date.parse(list[i - 1].createdAt) <= windowMs) {
        pairs.push([list[i - 1], list[i]]);
      }
    }
  }
  return pairs;
}
