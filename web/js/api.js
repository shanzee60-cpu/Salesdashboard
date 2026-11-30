// Data layer: Supabase client, RPC calls and the offline outbox.
//
// Every write is an RPC (database function) carrying a client-generated id, so a
// call that is sent twice — after a dropped connection, a double tap, or an app
// restart — is applied once. Writes made offline are queued on the device and
// replayed in order when the connection returns. Until the server confirms them
// they are shown as "not synced", never as saved.

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { CONFIG } from './config.js';

export const supabase = createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'wakawax-auth' },
});

export class ApiError extends Error {
  constructor(message, { code, offline = false } = {}) { super(message); this.code = code; this.offline = offline; }
}

function friendly(error) {
  const msg = error?.message || String(error);
  if (/Failed to fetch|NetworkError|Load failed|network/i.test(msg)) return new ApiError('No connection', { offline: true });
  return new ApiError(msg.replace(/^.*?ERROR:\s*/, ''), { code: error?.code });
}

export async function rpc(fn, args = {}) {
  let res;
  try { res = await supabase.rpc(fn, args); } catch (e) { throw friendly(e); }
  if (res.error) throw friendly(res.error);
  return res.data;
}

export async function select(table, build = (q) => q) {
  let res;
  try { res = await build(supabase.from(table).select('*')); } catch (e) { throw friendly(e); }
  if (res.error) throw friendly(res.error);
  return res.data;
}

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15);
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  }));

// ---------------------------------------------------------------- outbox
const OUTBOX_KEY = 'wakawax-outbox-v1';
// Only idempotent calls (they carry p_client_id) may be queued.
export const QUEUEABLE = new Set(['log_interaction', 'record_sale', 'add_payment', 'add_cash_movement']);

function readOutbox() {
  try { return JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]'); } catch { return []; }
}
function writeOutbox(items) {
  try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(items)); return true; } catch { return false; }
}

const listeners = new Set();
export function onOutboxChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit() { const items = readOutbox(); listeners.forEach((fn) => fn(items)); }
export const outboxItems = () => readOutbox();

/**
 * Send an idempotent write now; if the device is offline, keep it in the outbox.
 * Returns {status: 'saved', data} or {status: 'queued'}. Server-side rejections
 * (validation, permissions) are thrown — they would fail again on replay.
 */
export async function write(fn, args) {
  if (!QUEUEABLE.has(fn) || !args.p_client_id) throw new Error(`${fn} is not queueable`);
  if (navigator.onLine !== false) {
    try { return { status: 'saved', data: await rpc(fn, args) }; } catch (e) { if (!e.offline) throw e; }
  }
  const items = readOutbox();
  if (!items.some((i) => i.args.p_client_id === args.p_client_id)) {
    items.push({ fn, args, queuedAt: new Date().toISOString(), attempts: 0 });
    if (!writeOutbox(items)) throw new ApiError('Phone storage is full; this sale could not be kept offline.');
  }
  emit();
  return { status: 'queued' };
}

let flushing = null;
/** Replay queued writes in order. Stops at the first network failure; drops items the server rejects (reported). */
export function flushOutbox() {
  if (flushing) return flushing;
  flushing = (async () => {
    const rejected = [];
    let items = readOutbox();
    while (items.length) {
      const item = items[0];
      try {
        await rpc(item.fn, item.args);
      } catch (e) {
        if (e.offline) break;
        rejected.push({ ...item, error: e.message });
      }
      items = readOutbox().filter((i) => i.args.p_client_id !== item.args.p_client_id);
      writeOutbox(items);
      emit();
    }
    flushing = null;
    return { remaining: readOutbox().length, rejected };
  })();
  return flushing;
}

// ---------------------------------------------------------------- receipt upload queue (IndexedDB)
const DB_NAME = 'wakawax-files';
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('uploads', { keyPath: 'sha256' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbTx(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('uploads', mode);
    const out = fn(tx.objectStore('uploads'));
    tx.oncomplete = () => resolve(out?.result ?? out);
    tx.onerror = () => reject(tx.error);
  });
}
export const queueUpload = (item) => idbTx('readwrite', (s) => s.put(item));
export const dropUpload = (sha256) => idbTx('readwrite', (s) => s.delete(sha256));
export async function pendingUploads() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('uploads').objectStore('uploads').getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

/** Upload a receipt photo to private storage and register it. Same file twice is detected by hash. */
/** Store the photo only (no database row yet). Returns its storage path. */
export async function storeReceiptPhoto({ orgId, employeeId, shiftId, blob, sha256 }) {
  const path = `${orgId}/${employeeId}/${shiftId}/${sha256}.jpg`;
  const up = await supabase.storage.from('receipts').upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
  if (up.error && !/exists|Duplicate/i.test(up.error.message)) throw friendly(up.error);
  return path;
}

/** Ask the server to read the receipts in a stored photo (Claude). Resolves null when the reader isn't available. */
export async function readReceiptsOnServer(path) {
  try {
    const { data, error } = await supabase.functions.invoke('read-receipts', { body: { path } });
    if (error || !data?.extraction) return null;
    return data.extraction;
  } catch { return null; }
}

export async function registerReceipt({ shiftId, sha256 }, path, ocr) {
  return rpc('register_receipt', {
    p_shift: shiftId, p_storage_path: path, p_file_sha256: sha256,
    p_ocr_text: ocr?.text ?? null, p_extraction: ocr?.extraction ?? null, p_ocr_confidence: ocr?.confidence ?? null,
  });
}

export async function uploadReceipt({ shiftId, orgId, employeeId, blob, sha256, ocr }) {
  const path = `${orgId}/${employeeId}/${shiftId}/${sha256}.jpg`;
  const up = await supabase.storage.from('receipts').upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
  if (up.error && !/exists|Duplicate/i.test(up.error.message)) throw friendly(up.error);
  return rpc('register_receipt', {
    p_shift: shiftId, p_storage_path: path, p_file_sha256: sha256,
    p_ocr_text: ocr?.text ?? null, p_extraction: ocr?.extraction ?? null, p_ocr_confidence: ocr?.confidence ?? null,
  });
}

export async function signedUrl(bucket, path, seconds = 300) {
  const r = await supabase.storage.from(bucket).createSignedUrl(path, seconds);
  if (r.error) throw friendly(r.error);
  return r.data.signedUrl;
}

export async function signedUrls(bucket, paths, seconds = 3600) {
  if (!paths.length) return {};
  const r = await supabase.storage.from(bucket).createSignedUrls(paths, seconds);
  if (r.error) throw friendly(r.error);
  return Object.fromEntries((r.data || []).filter((x) => x.signedUrl).map((x) => [x.path, x.signedUrl]));
}

/** Upload an image into the signed-in person's own folder: <org>/<employee>/<folder>/<name>-<time>.jpg */
export async function uploadImage({ bucket, orgId, employeeId, folder, name, blob }) {
  const path = `${orgId}/${employeeId}/${folder}/${name}-${Date.now()}.jpg`;
  const up = await supabase.storage.from(bucket).upload(path, blob, { contentType: 'image/jpeg', upsert: false });
  if (up.error) throw friendly(up.error);
  return path;
}

export async function uploadInvoicePdf({ orgId, employeeId, invoiceId, number, blob }) {
  // A new file per export: storage policies allow adding files, never overwriting them.
  const path = `${orgId}/${employeeId}/invoices/${invoiceId}-${number}-${Date.now()}.pdf`;
  const up = await supabase.storage.from('invoices').upload(path, blob, { contentType: 'application/pdf', upsert: false });
  if (up.error) throw friendly(up.error);
  await rpc('set_invoice_pdf', { p_invoice: invoiceId, p_path: path });
  return path;
}
