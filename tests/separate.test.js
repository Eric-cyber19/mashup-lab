import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareModelInput, standaloneMask, standaloneIspec } from '../vendor/demucs/processor.js';
import { SEG, toModel, fromSpec, separate } from '../js/separate.js';

const noise = (n, seed) => { let s = seed; return new Float32Array(n).map(() => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; }); };
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const L = noise(SEG, 11), R = noise(SEG, 77);

test('fast transforms match the reference library', () => {
  const fast = toModel(L, R), ref = prepareModelInput(L, R);
  assert.ok(maxDiff(fast.spec, ref.magSpec) < 1e-4);
  const spec = new Float32Array(4 * ref.magSpec.length);
  for (let p = 0; p < 4; p++) spec.set(ref.magSpec.map((v) => v * (p + 1)), p * ref.magSpec.length);
  const masks = standaloneMask(spec);
  for (const p of [0, 3]) {
    const a = fromSpec(spec, p), b = standaloneIspec(masks[p], SEG);
    assert.ok(Math.max(maxDiff(a[0], b.left), maxDiff(a[1], b.right)) < 2e-3);
  }
});

test('chunks are joined without seams or gaps', async () => {
  // A stand-in model that returns the input as every part's time signal.
  const session = { inputNames: ['w', 's'], run: async ({ w }) => {
    const t = new Float32Array(8 * SEG);
    for (let p = 0; p < 4; p++) t.set(w.data, p * 2 * SEG);
    return { t: { dims: [1, 4, 2, SEG], data: t }, f: { dims: [1, 4, 4, 2048, 336], data: new Float32Array(16 * 2048 * 336) } };
  } };
  const ort = { Tensor: class { constructor(type, data) { this.data = data; } } };
  const a = noise(Math.round(SEG * 1.9), 5), b = noise(Math.round(SEG * 1.9), 6);
  const r = await separate(ort, session, a, b, () => {});
  assert.ok(maxDiff(r.vocals.left, a) < 1e-5 && maxDiff(r.drums.right, b) < 1e-5);
});
