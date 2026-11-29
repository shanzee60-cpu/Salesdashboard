// Persistence in localStorage, versioned, defensive:
//  * never throws (private mode / quota / blocked storage all degrade to memory)
//  * a corrupt payload is backed up, not wiped
//  * each stored record is re-validated on load, so a hand-edited or
//    older-schema payload cannot inject bad data into the metrics

import { normalizeRecord } from './records.js';

export const SCHEMA_VERSION = 1;
const DATA_KEY = 'salesdash:data';
const SETTINGS_KEY = 'salesdash:settings';

function ls() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function loadRecords() {
  const store = ls();
  if (!store) return { records: [], dropped: 0, error: 'Storage unavailable — data will not persist' };
  let raw;
  try { raw = store.getItem(DATA_KEY); } catch { return { records: [], dropped: 0, error: 'Storage unavailable' }; }
  if (!raw) return { records: [], dropped: 0, error: null };
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed?.records;
    if (!Array.isArray(list)) throw new Error('bad shape');
    const records = [];
    const seen = new Set();
    let dropped = 0;
    for (const r of list) {
      // Stored timestamps are absolute ISO; validate with an unbounded "now"
      // so device clock changes can't delete legitimate data.
      const n = normalizeRecord(r, { tz: 'UTC', now: Number.MAX_SAFE_INTEGER / 2 });
      if (n.ok && !seen.has(n.record.id)) { seen.add(n.record.id); records.push(n.record); } else dropped++;
    }
    return { records, dropped, error: null };
  } catch {
    try { store.setItem(`${DATA_KEY}:corrupt:${Date.now()}`, raw); } catch { /* ignore */ }
    return { records: [], dropped: 0, error: 'Saved data was unreadable. A backup copy was kept.' };
  }
}

export function saveRecords(records) {
  const store = ls();
  if (!store) return { ok: false, error: 'Storage unavailable — changes are not saved' };
  try {
    store.setItem(DATA_KEY, JSON.stringify({ version: SCHEMA_VERSION, savedAt: new Date().toISOString(), records }));
    return { ok: true };
  } catch (e) {
    const quota = e && (e.name === 'QuotaExceededError' || e.code === 22);
    return { ok: false, error: quota ? 'Storage is full — export your data and clear old records' : 'Could not save' };
  }
}

export function loadSettings() {
  try { return JSON.parse(ls()?.getItem(SETTINGS_KEY) || '{}') || {}; } catch { return {}; }
}

export function saveSettings(s) {
  try { ls()?.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* non-critical */ }
}

export const DATA_STORAGE_KEY = DATA_KEY;
