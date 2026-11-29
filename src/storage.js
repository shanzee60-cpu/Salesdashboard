// Persistence in localStorage, versioned and defensive:
//  * never throws (private mode / quota / blocked storage degrade to memory)
//  * a corrupt payload is backed up, not wiped
//  * every stored day is re-validated on load, so hand-edited or older data
//    can't feed bad numbers into the totals
//
// Payload: { version, days: Day[], weeks: { [weekEnd]: { incentive, invoiceNumber, invoicedAt } } }

import { normalizeDay } from './wakawax.js';
import { isDateKey } from './time.js';

export const SCHEMA_VERSION = 1;
export const DATA_KEY = 'wakawax:data';
const SETTINGS_KEY = 'wakawax:settings';

function ls() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function cleanWeeks(weeks) {
  const out = {};
  if (!weeks || typeof weeks !== 'object') return out;
  for (const [k, w] of Object.entries(weeks)) {
    if (!isDateKey(k) || !w || typeof w !== 'object') continue;
    out[k] = {
      incentive: Number.isSafeInteger(w.incentive) && w.incentive >= 0 ? w.incentive : null,
      invoiceNumber: Number.isSafeInteger(w.invoiceNumber) && w.invoiceNumber > 0 ? w.invoiceNumber : null,
      invoicedAt: typeof w.invoicedAt === 'string' ? w.invoicedAt : null,
    };
  }
  return out;
}

export function loadData() {
  const empty = { days: [], weeks: {}, dropped: 0 };
  const store = ls();
  if (!store) return { ...empty, error: 'Storage unavailable: data will not be saved on this device' };
  let raw;
  try { raw = store.getItem(DATA_KEY); } catch { return { ...empty, error: 'Storage unavailable' }; }
  if (!raw) return { ...empty, error: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.days)) throw new Error('bad shape');
    const days = [];
    const seen = new Set();
    let dropped = 0;
    for (const d of parsed.days) {
      const n = normalizeDay(d); // no "today" bound: a wrong device clock must not delete real data
      if (n.ok && !seen.has(n.day.date)) { seen.add(n.day.date); days.push(n.day); } else dropped++;
    }
    days.sort((a, b) => (a.date < b.date ? -1 : 1));
    return { days, weeks: cleanWeeks(parsed.weeks), dropped, error: null };
  } catch {
    try { store.setItem(`${DATA_KEY}:corrupt:${Date.now()}`, raw); } catch { /* ignore */ }
    return { ...empty, error: 'Saved data was unreadable. A backup copy was kept.' };
  }
}

export function saveData({ days, weeks }) {
  const store = ls();
  if (!store) return { ok: false, error: 'Storage unavailable: changes are not saved' };
  try {
    store.setItem(DATA_KEY, JSON.stringify({ version: SCHEMA_VERSION, savedAt: new Date().toISOString(), days, weeks }));
    return { ok: true };
  } catch (e) {
    const quota = e && (e.name === 'QuotaExceededError' || e.code === 22);
    return { ok: false, error: quota ? 'Storage is full. Export your data to keep a copy.' : 'Could not save' };
  }
}

export function loadSettings() {
  try { return JSON.parse(ls()?.getItem(SETTINGS_KEY) || '{}') || {}; } catch { return {}; }
}

export function saveSettings(s) {
  try { ls()?.setItem(SETTINGS_KEY, JSON.stringify(s)); return true; } catch { return false; }
}
