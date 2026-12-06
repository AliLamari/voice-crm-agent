/**
 * The speech detector ships with the app, not with a CDN: a review must not
 * depend on a third party answering. Only these files exist, so a crafted path
 * cannot climb out of node_modules.
 *
 * One list for both servers: the supervisor serves them to the page, and each
 * demo engine serves them to its own browser. Two lists drifted apart once and
 * the page behind the supervisor lost its VAD.
 */
export const VAD_FILES: Record<string, { file: string; type: string }> = {
  "ort.wasm.min.js": { file: "onnxruntime-web/dist/ort.wasm.min.js", type: "text/javascript" },
  "ort-wasm-simd-threaded.wasm": { file: "onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", type: "application/wasm" },
  "ort-wasm-simd-threaded.mjs": { file: "onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", type: "text/javascript" },
  "bundle.min.js": { file: "@ricky0123/vad-web/dist/bundle.min.js", type: "text/javascript" },
  "vad.worklet.bundle.min.js": { file: "@ricky0123/vad-web/dist/vad.worklet.bundle.min.js", type: "text/javascript" },
  "silero_vad_v6.onnx": { file: "@ricky0123/vad-web/dist/silero_vad_v6.onnx", type: "application/octet-stream" },
};
