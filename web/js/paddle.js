// Free, on-device receipt reading with PaddleOCR, run in a separate worker (js/ocr-worker.js).
// First use downloads the reader (~25 MB) from the jsDelivr CDN; the browser caches it after that.
let worker = null; let seq = 0; const waiting = new Map();

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./ocr-worker.js', import.meta.url));
    worker.onmessage = (e) => { const p = waiting.get(e.data.id); if (!p) return; waiting.delete(e.data.id); if (e.data.error) p.reject(new Error(e.data.error)); else p.resolve(e.data.lines); };
    worker.onerror = (e) => { for (const p of waiting.values()) p.reject(new Error(e.message || 'OCR worker failed')); waiting.clear(); worker.terminate(); worker = null; };
  }
  return worker;
}

/** Read canvases (one per receipt strip); resolves to an array of text-line arrays. */
export function paddleRead(canvases, { timeoutMs = 120000 } = {}) {
  const images = canvases.map((c) => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height); return { data: d.data.buffer, width: d.width, height: d.height }; });
  const id = ++seq; const w = getWorker();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { waiting.delete(id); reject(new Error('Reading took too long')); }, timeoutMs);
    waiting.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    w.postMessage({ id, images }, images.map((i) => i.data));
  });
}
