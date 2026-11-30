# vendor/paddle-core.mjs

PaddleOCR (PP-OCRv4) for the browser, from `@gutenye/ocr-browser@1.4.9` (MIT), bundled with esbuild:

    esbuild entry.js --bundle --format=esm --platform=browser --minify \
      --alias:@techstark/opencv-js=./shim/opencv.js \
      --alias:onnxruntime-web=https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs \
      --external:https://*

`entry.js` is `export { default as Ocr } from '@gutenye/ocr-browser';` and the OpenCV shim forwards to the
`cv` global that `js/paddle.js` loads from the CDN. OpenCV.js (Apache-2.0), ONNX Runtime Web (MIT) and the
PP-OCRv4 models (Apache-2.0, `@gutenye/ocr-models@1.4.2`) are fetched from cdn.jsdelivr.net on first use.
Everything runs on the phone; no photo leaves the device for reading.
