// Fast driver for the Demucs model. Same maths as vendor/demucs, but left and
// right share one FFT, and each chunk is finished while the GPU runs the next.
import { getHannWindow, reflectPad } from '../vendor/demucs/fft.js';

export const SEG = 343980;
const N = 4096, HOP = 1024, BINS = 2048, FRAMES = 336, PAD = 1536, NAMES = ['drums', 'bass', 'other', 'vocals'];
const REV = new Uint16Array(N), COS = new Float32Array(N / 2), SIN = new Float32Array(N / 2);
for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < 12; b++) if (i & (1 << b)) r |= 1 << (11 - b); REV[i] = r; }
for (let i = 0; i < N / 2; i++) { COS[i] = Math.cos((2 * Math.PI * i) / N); SIN[i] = Math.sin((2 * Math.PI * i) / N); }

/** In-place complex FFT of size N on bit-reversed input. dir -1 forward, +1 inverse (unscaled). */
function fftInPlace(re, im, dir) {
  for (let size = 2; size <= N; size *= 2) {
    const half = size / 2, step = N / size;
    for (let j = 0; j < half; j++) {
      const wr = COS[j * step], wi = dir * SIN[j * step];
      for (let a = j; a < N; a += size) {
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
}

export function toModel(left, right) {
  const padR = PAD + Math.ceil(SEG / HOP) * HOP - SEG;
  const prep = (x) => reflectPad(reflectPad(x, PAD, padR), N / 2, N / 2);
  const L = prep(left), R = prep(right), win = getHannWindow(N), scale = 1 / 64;
  const spec = new Float32Array(4 * BINS * FRAMES), P = BINS * FRAMES;
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let f = 0; f < FRAMES; f++) {
    const s = (f + 2) * HOP;
    for (let i = 0; i < N; i++) { const j = REV[i], w = win[j] * scale; re[i] = L[s + j] * w; im[i] = R[s + j] * w; }
    fftInPlace(re, im, -1);
    for (let k = 0; k < BINS; k++) {
      const m = (N - k) % N, o = k * FRAMES + f;
      spec[o] = (re[k] + re[m]) / 2;
      spec[P + o] = (im[k] - im[m]) / 2;
      spec[2 * P + o] = (im[k] + im[m]) / 2;
      spec[3 * P + o] = (re[m] - re[k]) / 2;
    }
  }
  const wave = new Float32Array(2 * SEG);
  wave.set(left); wave.set(right, SEG);
  return { wave, spec };
}

let norm;
/** Inverse of toModel for one part of the model's spectrogram output. */
export function fromSpec(spec, part) {
  const P = BINS * FRAMES, base = part * 4 * P, win = getHannWindow(N), off = N / 2 + PAD;
  const len = (FRAMES + 3) * HOP + N;
  if (!norm) {
    norm = new Float32Array(len);
    for (let f = 0; f < FRAMES + 4; f++) for (let i = 0; i < N; i++) norm[f * HOP + i] += win[i] * win[i];
  }
  const outL = new Float32Array(len), outR = new Float32Array(len);
  const xr = new Float32Array(N), xi = new Float32Array(N), re = new Float32Array(N), im = new Float32Array(N);
  for (let f = 0; f < FRAMES; f++) {
    xr[N / 2] = xi[N / 2] = 0;
    for (let k = 0; k < BINS; k++) {
      const o = base + k * FRAMES + f;
      const lr = spec[o], li = k ? spec[P + o] : 0, rr = spec[2 * P + o], ri = k ? spec[3 * P + o] : 0;
      xr[k] = lr - ri; xi[k] = li + rr;
      if (k) { xr[N - k] = lr + ri; xi[N - k] = rr - li; }
    }
    for (let i = 0; i < N; i++) { re[i] = xr[REV[i]]; im[i] = xi[REV[i]]; }
    fftInPlace(re, im, 1);
    const s = (f + 2) * HOP;
    for (let i = 0; i < N; i++) { const w = win[i] / 64; outL[s + i] += re[i] * w; outR[s + i] += im[i] * w; }
  }
  const fin = (x) => { const y = new Float32Array(SEG); for (let i = 0; i < SEG; i++) y[i] = x[i + off] / (norm[i + off] || 1); return y; };
  return [fin(outL), fin(outR)];
}

export async function separate(ort, session, left, right, onProgress) {
  const total = left.length, stride = Math.floor(SEG * 0.75), fade = SEG - stride;
  const out = NAMES.map(() => [new Float32Array(total), new Float32Array(total)]);
  const weight = new Float32Array(total);
  const starts = [0];
  while (starts.at(-1) + SEG < total) starts.push(starts.at(-1) + stride);

  const infer = (start) => {
    const cut = (x) => { const y = new Float32Array(SEG); y.set(x.subarray(start, start + SEG)); return y; };
    const { wave, spec } = toModel(cut(left), cut(right));
    const [w, s] = session.inputNames;
    return session.run({ [w]: new ort.Tensor('float32', wave, [1, 2, SEG]), [s]: new ort.Tensor('float32', spec, [1, 4, BINS, FRAMES]) });
  };
  const finish = (start, res) => {
    const t = Object.values(res), time = t.find((x) => x.dims.length === 4).data, freq = t.find((x) => x.dims.length === 5).data;
    const n = Math.min(SEG, total - start);
    const win = new Float32Array(n);
    for (let i = 0; i < n; i++) win[i] = Math.min(1, start ? (i + 1) / fade : 1, start + SEG < total ? (SEG - i) / fade : 1);
    for (let i = 0; i < n; i++) weight[start + i] += win[i];
    for (let p = 0; p < 4; p++) {
      const f = fromSpec(freq, p);
      for (let c = 0; c < 2; c++) {
        const o = (p * 2 + c) * SEG, dst = out[p][c], src = f[c];
        for (let i = 0; i < n; i++) dst[start + i] += (time[o + i] + src[i]) * win[i];
      }
    }
  };

  let run = infer(starts[0]);
  for (let i = 0; i < starts.length; i++) {
    const res = await run;
    if (i + 1 < starts.length) {
      run = infer(starts[i + 1]);
      run.catch(() => {}); // reported by the await above on the next turn
      await new Promise((r) => setTimeout(r)); // let the GPU work get submitted
    }
    finish(starts[i], res);
    onProgress((i + 1) / starts.length);
  }
  for (const part of out) for (const ch of part) for (let i = 0; i < total; i++) ch[i] /= weight[i];
  return Object.fromEntries(NAMES.map((n, i) => [n, { left: out[i][0], right: out[i][1] }]));
}
