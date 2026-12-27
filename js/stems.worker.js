// Splits a song into drums, bass, other and vocals with Demucs, on this device.
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/ort.webgpu.min.mjs';
import { separate } from './separate.js';

const MODEL_URL = 'https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx';

let engine;

async function fetchModel() {
  const url = MODEL_URL;
  const cache = await caches.open('mashup-lab-model-v1').catch(() => null);
  const hit = await cache?.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`The splitter model could not be downloaded (${res.status}).`);
  const total = +res.headers.get('Content-Length') || 180534758;
  const reader = res.body.getReader(), chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    postMessage({ stage: 'download', progress: got / total });
  }
  const blob = new Blob(chunks);
  await cache?.put(url, new Response(blob)).catch(() => {});
  return blob.arrayBuffer();
}

async function load() {
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency) : 1;
  ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.21.0/dist/';
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  const model = await fetchModel();
  postMessage({ stage: 'start', progress: 0, gpu: !!adapter });
  const session = await ort.InferenceSession.create(model, {
    executionProviders: adapter ? ['webgpu', 'wasm'] : ['wasm'],
    graphOptimizationLevel: 'basic',
  });
  return { session, gpu: !!adapter };
}

const toInt16 = (f) => {
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) o[i] = Math.max(-1, Math.min(1, f[i])) * 32767;
  return o;
};

onmessage = async ({ data: { left, right } }) => {
  try {
    engine ||= load();
    const { session, gpu } = await engine;
    const r = await separate(ort, session, left, right, (progress) => postMessage({ stage: 'split', progress, gpu }));
    const stems = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [toInt16(v.left), toInt16(v.right)]]));
    postMessage({ stage: 'done', stems }, Object.values(stems).flat().map((c) => c.buffer));
  } catch (e) {
    engine = null;
    postMessage({ stage: 'error', message: e.message || String(e) });
  }
};
