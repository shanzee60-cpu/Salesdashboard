// Time-zone handling.
//
// Rule: every instant is stored as a UTC ISO string. Every *calendar* question
// ("which day did this happen?", "is it in this month?") is answered in the
// reporting time zone the user selected, never in UTC and never in whatever
// zone the browser happens to be in. Calendar days are represented as
// 'YYYY-MM-DD' keys, which compare correctly as strings and are immune to DST.

const fmtCache = new Map();

function formatter(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function zonedParts(ts, tz) {
  const o = {};
  for (const p of formatter(tz).formatToParts(new Date(ts))) {
    if (p.type !== 'literal') o[p.type] = p.value;
  }
  if (o.hour === '24') o.hour = '00'; // some engines emit 24 at midnight
  return o;
}

function toTs(input) {
  if (input instanceof Date) return input.getTime();
  if (typeof input === 'number') return input;
  return Date.parse(input);
}

/** Calendar date ('YYYY-MM-DD') of an instant as seen in `tz`. */
export function dateKeyInZone(input, tz) {
  const ts = toTs(input);
  if (!Number.isFinite(ts)) return null;
  const p = zonedParts(ts, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Wall-clock 'HH:MM' of an instant as seen in `tz`. */
export function timeInZone(input, tz) {
  const ts = toTs(input);
  if (!Number.isFinite(ts)) return null;
  const p = zonedParts(ts, tz);
  return `${p.hour}:${p.minute}`;
}

/** Offset of `tz` from UTC at instant `ts`, in ms (e.g. +3600000 for BST). */
export function zoneOffsetMs(ts, tz) {
  const p = zonedParts(ts, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/**
 * Convert a wall-clock date+time in `tz` to a UTC timestamp.
 * DST: a non-existent local time (spring-forward gap) resolves forward;
 * an ambiguous one (fall-back overlap) resolves to the earlier instant.
 */
export function zonedTimeToUtc(dateKey, time, tz) {
  if (!isDateKey(dateKey)) return null;
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(time || '00:00');
  if (!m) return null;
  const [y, mo, d] = dateKey.split('-').map(Number);
  const wall = Date.UTC(y, mo - 1, d, +m[1], +m[2], +(m[3] || 0));
  // Offsets either side of any transition near this wall time.
  const offBefore = zoneOffsetMs(wall - 86400000, tz);
  const offAfter = zoneOffsetMs(wall + 86400000, tz);
  const valid = [...new Set([offBefore, offAfter])]
    .map((off) => wall - off)
    .filter((ts) => zoneOffsetMs(ts, tz) === wall - ts);
  if (valid.length) return Math.min(...valid); // ambiguous -> earlier instant
  return wall - offBefore; // gap -> same elapsed time past the jump (01:30 -> 02:30)
}

export function isDateKey(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Pure calendar arithmetic — no time zone involved, so no DST surprises. */
export function addDays(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function daysBetweenInclusive(from, to) {
  const a = Date.UTC(...from.split('-').map((v, i) => (i === 1 ? v - 1 : +v)));
  const b = Date.UTC(...to.split('-').map((v, i) => (i === 1 ? v - 1 : +v)));
  return Math.round((b - a) / 86400000) + 1;
}

export function eachDay(from, to) {
  const out = [];
  for (let k = from; k <= to; k = addDays(k, 1)) out.push(k);
  return out;
}

export const MAX_RANGE_DAYS = 731;

/** Normalise a user-supplied range: valid keys, ordered, bounded. */
export function normalizeRange(from, to) {
  if (!isDateKey(from) || !isDateKey(to)) return null;
  if (from > to) [from, to] = [to, from];
  if (daysBetweenInclusive(from, to) > MAX_RANGE_DAYS) from = addDays(to, -(MAX_RANGE_DAYS - 1));
  return { from, to };
}

export const PRESETS = {
  today: 'Today',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  mtd: 'Month to date',
  custom: 'Custom',
};

export function presetRange(preset, tz, now = Date.now()) {
  const today = dateKeyInZone(now, tz);
  switch (preset) {
    case 'today': return { from: today, to: today };
    case '7d': return { from: addDays(today, -6), to: today };
    case '30d': return { from: addDays(today, -29), to: today };
    case '90d': return { from: addDays(today, -89), to: today };
    case 'mtd': return { from: `${today.slice(0, 8)}01`, to: today };
    default: return null;
  }
}

/** The immediately preceding period of identical length. */
export function previousPeriod(from, to) {
  const n = daysBetweenInclusive(from, to);
  return { from: addDays(from, -n), to: addDays(from, -1) };
}

/** Common IANA zones for the picker; the user's own zone is always added. */
export const COMMON_ZONES = [
  'UTC', 'Europe/London', 'Europe/Dublin', 'Europe/Paris', 'Europe/Berlin',
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo',
  'Australia/Sydney', 'Pacific/Auckland',
];
