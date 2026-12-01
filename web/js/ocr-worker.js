// Receipt reader worker (free, on the phone): PaddleOCR PP-OCRv4 via ONNX Runtime Web + OpenCV.js.
// OpenCV.js generates small functions at start-up, so this worker alone is served with a policy that
// allows it (see vercel.json). The worker has no access to the page, the login or stored data:
// it only receives receipt images and returns the text it read.
/* eslint-env worker */
const CDN = 'https://cdn.jsdelivr.net/npm/';
const MODELS = `${CDN}@gutenye/ocr-models@1.4.2/assets/`;
// the OCR library draws on canvases via document.createElement; give it offscreen ones
self.document = { createElement: () => new OffscreenCanvas(1, 1) };
let ready = null;
let stage = 'starting';

async function init() {
  stage = 'checking this phone';
  if (typeof OffscreenCanvas === 'undefined') throw new Error('this browser has no OffscreenCanvas (update iOS / the browser)');
  if (typeof WebAssembly === 'undefined') throw new Error('this browser has no WebAssembly');
  stage = 'downloading OpenCV';
  importScripts(`${CDN}@techstark/opencv-js@4.9.0-release.3/dist/opencv.js`);
  const cv = self.cv;
  // The OpenCV module is "thenable" and resolves to itself, so awaiting it never settles: wait for its ready flag.
  stage = 'starting OpenCV';
  if (!cv.Mat) {
    await new Promise((resolve) => {
      const prev = cv.onRuntimeInitialized;
      cv.onRuntimeInitialized = () => { prev?.(); resolve(); };
      const t = setInterval(() => { if (cv.Mat) { clearInterval(t); resolve(); } }, 50);
    });
  }
  delete cv.then;
  stage = 'downloading ONNX Runtime';
  const ort = await import(`${CDN}onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs`);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  stage = 'loading the reader';
  const { Ocr } = await import('../vendor/paddle-core.mjs');
  stage = 'downloading the reading models';
  const ocr = await Ocr.create({ models: {
    detectionPath: `${MODELS}ch_PP-OCRv4_det_infer.onnx`,
    recognitionPath: `${MODELS}ch_PP-OCRv4_rec_infer.onnx`,
    dictionaryPath: `${MODELS}ppocr_keys_v1.txt`,
  } });
  stage = 'ready';
  return ocr;
}

const why = (err) => `${stage}: ${String(err?.message || err || 'unknown error').slice(0, 300)}`;

self.onmessage = async (e) => {
  const { id, images, warm } = e.data;
  try {
    ready = ready || init();
    const ocr = await ready;
    if (warm) { self.postMessage({ id, ready: true }); return; }
    stage = 'reading';
    const lines = [];
    for (const im of images) {
      const res = await ocr.detect({ data: new Uint8ClampedArray(im.data), width: im.width, height: im.height });
      lines.push((res.texts || []).map((t) => String(t.text || '').trim()).filter(Boolean));
    }
    stage = 'ready';
    self.postMessage({ id, lines });
  } catch (err) {
    const msg = why(err);
    if (stage !== 'reading') ready = null;
    stage = 'ready';
    self.postMessage({ id, error: msg });
  }
};
// errors outside a message (e.g. a failed importScripts) still say where it stopped
self.addEventListener('error', (e) => { self.postMessage({ id: 0, error: why(e.message || e) }); });
