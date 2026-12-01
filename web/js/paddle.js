// Free, on-device receipt reading with PaddleOCR, run in a separate worker (js/ocr-worker.js).
// First use downloads the reader (~40 MB) from the jsDelivr CDN; the browser caches it after that.
let worker = null; let seq = 0; const waiting = new Map();
let state = { status: 'idle', error: null };  // idle | loading | ready | failed
const listeners = new Set();
const setState = (s) => { state = { ...state, ...s }; listeners.forEach((f) => { try { f(state); } catch { /* ignore */ } }); };

export const readerState = () => state;
export function onReaderState(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function failAll(msg) { for (const p of waiting.values()) p.reject(new Error(msg)); waiting.clear(); }

function getWorker() {
  if (!worker) {
    try { worker = new Worker(new URL('./ocr-worker.js', import.meta.url)); } catch (e) { setState({ status: 'failed', error: `starting: ${e.message}` }); throw e; }
    worker.onmessage = (e) => {
      const { id, error, lines, ready } = e.data || {};
      if (!id) { if (error) { setState({ status: 'failed', error }); failAll(error); } return; }
      const p = waiting.get(id); if (!p) return; waiting.delete(id);
      if (error) { if (!/^reading:/.test(error)) setState({ status: 'failed', error }); p.reject(new Error(error)); return; }
      setState({ status: 'ready', error: null });
      p.resolve(ready ? true : lines);
    };
    worker.onerror = (e) => {
      const msg = `worker: ${e.message || 'the reader stopped (the phone may be low on memory)'}`;
      setState({ status: 'failed', error: msg }); failAll(msg); worker.terminate(); worker = null;
    };
  }
  return worker;
}

function send(msg, transfer, timeoutMs, timeoutText) {
  const id = ++seq; const w = getWorker();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { waiting.delete(id); if (state.status === 'loading') setState({ status: 'failed', error: timeoutText }); reject(new Error(timeoutText)); }, timeoutMs);
    waiting.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    w.postMessage({ id, ...msg }, transfer);
  });
}

let warming = null;
/** Download and start the reader ahead of time (first use ~40 MB), so a photo is read straight away. */
export function warmReader({ timeoutMs = 300000 } = {}) {
  if (state.status === 'ready') return Promise.resolve(true);
  if (warming) return warming;
  setState({ status: 'loading', error: null });
  warming = send({ warm: true }, [], timeoutMs, 'getting the reader took more than 5 minutes (slow connection?)')
    .finally(() => { warming = null; });
  return warming;
}

/** Read canvases (one per receipt strip); resolves to an array of text-line arrays. */
export async function paddleRead(canvases, { timeoutMs = 120000 } = {}) {
  await warmReader();
  const images = canvases.map((c) => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height); return { data: d.data.buffer, width: d.width, height: d.height }; });
  return send({ images }, images.map((i) => i.data), timeoutMs, 'reading: took more than 2 minutes');
}
