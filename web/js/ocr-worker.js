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

async function init() {
  importScripts(`${CDN}@techstark/opencv-js@4.9.0-release.3/dist/opencv.js`);
  const cv = self.cv;
  // The OpenCV module is "thenable" and resolves to itself, so awaiting it never settles: wait for its ready flag.
  if (!cv.Mat) {
    await new Promise((resolve) => {
      const prev = cv.onRuntimeInitialized;
      cv.onRuntimeInitialized = () => { prev?.(); resolve(); };
      const t = setInterval(() => { if (cv.Mat) { clearInterval(t); resolve(); } }, 50);
    });
  }
  delete cv.then;
  const ort = await import(`${CDN}onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs`);
  ort.env.wasm.numThreads = 1;
  const { Ocr } = await import('../vendor/paddle-core.mjs');
  return Ocr.create({ models: {
    detectionPath: `${MODELS}ch_PP-OCRv4_det_infer.onnx`,
    recognitionPath: `${MODELS}ch_PP-OCRv4_rec_infer.onnx`,
    dictionaryPath: `${MODELS}ppocr_keys_v1.txt`,
  } });
}

self.onmessage = async (e) => {
  const { id, images } = e.data;
  try {
    ready = ready || init();
    const ocr = await ready;
    const lines = [];
    for (const im of images) {
      const res = await ocr.detect({ data: new Uint8ClampedArray(im.data), width: im.width, height: im.height });
      lines.push((res.texts || []).map((t) => String(t.text || '').trim()).filter(Boolean));
    }
    self.postMessage({ id, lines });
  } catch (err) {
    ready = null;
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
