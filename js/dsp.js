// Pure DSP: tempo + beat grid detection, key detection, time-stretching.
// No Web Audio or DOM in here, so it runs in workers and in Node tests.
import { fft } from '../vendor/demucs/fft.js';

const NOTES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

export function toMono(left, right) {
  if (!right || right === left) return left;
  const out = new Float32Array(left.length);
  for (let i = 0; i < out.length; i++) out[i] = (left[i] + right[i]) * 0.5;
  return out;
}

/** Positive energy change per hop, in a low (kick) band and across the full band. */
function onsetEnvelope(mono, sr) {
  const hop = Math.round(sr / 200); // 5 ms frames
  const n = Math.floor(mono.length / hop);
  const low = new Float32Array(n);
  const full = new Float32Array(n);
  const a = 1 - Math.exp((-2 * Math.PI * 150) / sr);
  let lp1 = 0, lp2 = 0;
  for (let f = 0; f < n; f++) {
    let el = 0, ef = 0;
    for (let i = f * hop, e = i + hop; i < e; i++) {
      lp1 += a * (mono[i] - lp1);
      lp2 += a * (lp1 - lp2);
      el += lp2 * lp2;
      ef += mono[i] * mono[i];
    }
    low[f] = Math.log1p(1000 * (el / hop));
    full[f] = Math.log1p(1000 * (ef / hop));
  }
  const env = new Float32Array(n);
  for (let f = 2; f < n; f++) {
    env[f] = Math.max(0, low[f] - low[f - 2]) + 0.35 * Math.max(0, full[f] - full[f - 2]);
  }
  // Remove the local average so loud sections don't dominate.
  const w = 100;
  let sum = 0;
  const out = new Float32Array(n);
  for (let f = 0; f < n + w; f++) {
    if (f < n) sum += env[f];
    if (f >= 2 * w) sum -= env[f - 2 * w];
    if (f >= w) out[f - w] = Math.max(0, env[f - w] - sum / (2 * w));
  }
  return { env: out, rate: sr / hop };
}

function combScore(env, period, phase) {
  let s = 0, c = 0;
  for (let t = phase; t < env.length - 1; t += period) {
    const i = t | 0, fr = t - i;
    s += env[i] * (1 - fr) + env[i + 1] * fr;
    c++;
  }
  return c ? s / c : 0;
}

/** Constant-tempo beat grid. Good for house/techno; not meant for live drummers. */
export function detectBeats(mono, sr, { min = 85, max = 175 } = {}) {
  const { env, rate } = onsetEnvelope(mono, sr);
  const minLag = Math.floor((60 * rate) / max), maxLag = Math.ceil((60 * rate) / min);
  let best = 0, bestLag = minLag;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (const m of [1, 2, 4]) {
      let a = 0;
      const L = lag * m, N = env.length - L;
      for (let i = 0; i < N; i++) a += env[i] * env[i + L];
      s += N > 0 ? a / N : 0;
    }
    const bpm = (60 * rate) / lag;
    s *= Math.exp(-0.5 * (Math.log2(bpm / 123) / 0.55) ** 2); // gentle dance-tempo prior
    if (s > best) { best = s; bestLag = lag; }
  }

  // Coarse to fine: widen the analysed span as the tempo estimate tightens.
  let bpm = (60 * rate) / bestLag, phase = 0;
  const mid = env.length / 2;
  for (const [secs, range, step] of [[20, 3, 0.1], [80, 0.25, 0.02], [1e9, 0.06, 0.004]]) {
    const half = Math.min(mid, (secs * rate) / 2);
    const from = Math.floor(mid - half);
    const seg = env.subarray(from, Math.floor(mid + half));
    let top = -1, tb = bpm, tp = 0;
    for (let b = bpm - range; b <= bpm + range; b += step) {
      const period = (60 * rate) / b;
      for (let p = 0; p < period; p += 1) {
        const s = combScore(seg, period, p);
        if (s > top) { top = s; tb = b; tp = p; }
      }
    }
    bpm = tb;
    phase = from + tp;
  }
  // Produced dance music nearly always sits on a whole-number tempo.
  const whole = Math.round(bpm);
  if (Math.abs(bpm - whole) < 0.035) {
    const period = (60 * rate) / whole;
    let top = -1, tp = 0;
    for (let p = 0; p < period; p += 0.5) {
      const s = combScore(env, period, p);
      if (s > top) { top = s; tp = p; }
    }
    bpm = whole;
    phase = tp;
  }
  const beat = 60 / bpm;
  // env[f] looks at frames f-2..f, so the attack lands about one frame earlier.
  let first = (phase - 1) / rate;
  first -= Math.floor(first / beat) * beat;
  const mean = env.reduce((a, b) => a + b, 0) / env.length || 1;
  const confidence = Math.min(1, combScore(env, (60 * rate) / bpm, first * rate + 1) / (mean * 8));
  return { bpm, firstBeat: first, confidence };
}

/** Chroma per beat plus an averaged chroma, from an 8192-point FFT. */
function chromaByBeat(mono, sr, bpm, firstBeat) {
  const N = 8192, beat = 60 / bpm;
  const re = new Float32Array(N), im = new Float32Array(N), fr = new Float32Array(N);
  const mag = new Float32Array(N / 2);
  const rows = [];
  const total = new Float64Array(12);
  for (let t = firstBeat; ; t += beat) {
    const s = Math.floor((t + 0.1 * beat) * sr);
    if (s + N >= mono.length) break;
    if (s < 0) { rows.push(new Float64Array(12)); continue; }
    for (let i = 0; i < N; i++) fr[i] = mono[s + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
    fft(re, im, fr, N);
    const c = new Float64Array(12);
    for (let k = 0; k < N / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
    // Only spectral peaks count, at their interpolated pitch. That ignores drums and noise.
    for (let k = Math.ceil((60 * N) / sr); k < (2000 * N) / sr; k++) {
      const l = mag[k - 1], x = mag[k], r = mag[k + 1];
      if (x < l || x <= r) continue;
      const hz = ((k + (l - r) / (2 * (l - 2 * x + r) || 1)) * sr) / N;
      c[(((Math.round(12 * Math.log2(hz / 440)) + 69) % 12) + 12) % 12] += Math.sqrt(x);
    }
    const norm = Math.hypot(...c) || 1;
    for (let i = 0; i < 12; i++) { c[i] /= norm; total[i] += c[i]; }
    rows.push(c);
  }
  return { rows, total };
}

function correlate(x, y) {
  const mx = x.reduce((a, b) => a + b, 0) / 12, my = y.reduce((a, b) => a + b, 0) / 12;
  let n = 0, dx = 0, dy = 0;
  for (let i = 0; i < 12; i++) {
    n += (x[i] - mx) * (y[i] - my);
    dx += (x[i] - mx) ** 2;
    dy += (y[i] - my) ** 2;
  }
  return n / (Math.sqrt(dx * dy) || 1);
}

export function keyFromChroma(chroma) {
  let best = { score: -2 };
  for (let root = 0; root < 12; root++) {
    const rotated = Array.from({ length: 12 }, (_, i) => chroma[(i + root) % 12]);
    for (const [mode, profile] of [['major', MAJOR], ['minor', MINOR]]) {
      const score = correlate(rotated, profile);
      if (score > best.score) best = { root, mode, score };
    }
  }
  return makeKey(best.root, best.mode);
}

export function makeKey(root, mode) {
  root = ((root % 12) + 12) % 12;
  // Camelot wheel: 8B = C major, 8A = A minor, +1 per fifth.
  const majorRoot = mode === 'major' ? root : (root + 3) % 12;
  const num = ((((majorRoot * 7) % 12) + 7) % 12) + 1;
  return { root, mode, name: `${NOTES[root]}${mode === 'minor' ? 'm' : ''}`, camelot: `${num}${mode === 'major' ? 'B' : 'A'}` };
}

export const shiftKey = (key, semis) => makeKey(key.root + Math.round(semis), key.mode);

/** 1 = same or relative key, down to 0 = clashing. */
export function keyMatch(a, b) {
  const na = parseInt(a.camelot), nb = parseInt(b.camelot);
  const d = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
  const same = a.mode === b.mode;
  if (d === 0) return same ? 1 : 0.95;
  if (d === 1) return same ? 0.85 : 0.6;
  if (d === 2) return same ? 0.5 : 0.35;
  return d === 3 ? 0.25 : 0.1;
}

/** Smallest shift of b (in semitones) that sits well with a. */
export function suggestShift(a, b, limit = 3) {
  let best = { semis: 0, score: -1, match: 0 };
  for (let s = -limit; s <= limit; s++) {
    const match = keyMatch(a, shiftKey(b, s));
    const score = match - Math.abs(s) * 0.07;
    if (score > best.score + 1e-9) best = { semis: s, score, match };
  }
  return best;
}

/** Where the bar starts, and the key. Pass separated parts when they exist: they are clearer. */
export function barAndKey(harmony, drums, sr, bpm, firstBeat) {
  const { rows, total } = chromaByBeat(harmony, sr, bpm, firstBeat);
  // Chords and basslines tend to change on the bar line: find the beat with most change.
  const change = [0, 0, 0, 0];
  for (let i = 1; i < rows.length; i++) {
    let d = 0;
    for (let k = 0; k < 12; k++) d += Math.abs(rows[i][k] - rows[i - 1][k]);
    change[i % 4] += d;
  }
  const beat = 60 / bpm, mean = change.reduce((a, b) => a + b, 0) / 4 || 1;
  const claps = clapEnergy(drums, sr, firstBeat, beat);
  const even = claps[0] + claps[2], odd = claps[1] + claps[3];
  // Claps and snares sit on beats 2 and 4, so the bar starts on the quieter pair.
  const lean = (odd - even) / (odd + even || 1);
  const score = change.map((c, i) => c / mean + (i % 2 ? -4 : 4) * lean);
  const firstBar = firstBeat + score.indexOf(Math.max(...score)) * beat;
  return { firstBar, key: keyFromChroma(total) };
}

/** Energy between about 1 and 4 kHz just after each beat, summed by position in the bar. */
function clapEnergy(mono, sr, firstBeat, beat) {
  const out = [0, 0, 0, 0], len = Math.round(0.06 * sr);
  const hi = 1 - Math.exp((-2 * Math.PI * 4000) / sr), lo = 1 - Math.exp((-2 * Math.PI * 1000) / sr);
  for (let b = 0, t = firstBeat; (t + beat) * sr < mono.length; b++, t += beat) {
    let x = 0, y = 0, z = 0, e = 0;
    const s = Math.max(0, Math.round((t - 0.01) * sr));
    for (let i = s; i < s + len; i++) {
      x += hi * (mono[i] - x);
      y += lo * (x - y);
      z += lo * (x - y - z);
      e += (x - y - z) ** 2;
    }
    out[b % 4] += Math.sqrt(e / len);
  }
  return out;
}

export function analyse(left, right, sr) {
  const mono = toMono(left, right);
  const { bpm, firstBeat, confidence } = detectBeats(mono, sr);
  const { firstBar, key } = barAndKey(mono, mono, sr, bpm, firstBeat);
  return { bpm, confidence, firstBar, key, energy: barEnergy(mono, sr, firstBar, 240 / bpm) };
}

/** RMS per bar, scaled 0..1. Bar 0 starts at firstBar. */
export function barEnergy(mono, sr, firstBar, barLen) {
  const out = [];
  let peak = 1e-9;
  for (let t = firstBar; (t + barLen) * sr <= mono.length; t += barLen) {
    let s = 0, c = 0;
    for (let i = Math.max(0, Math.floor(t * sr)), e = Math.floor((t + barLen) * sr); i < e; i += 4) { s += mono[i] * mono[i]; c++; }
    const r = Math.sqrt(s / (c || 1));
    out.push(r);
    peak = Math.max(peak, r);
  }
  return out.map((r) => r / peak);
}

/**
 * WSOLA time-stretch. factor > 1 makes audio longer; pitch is unchanged.
 * Long-term position is exact, so stems stretched separately stay in sync.
 * lock = { every, phase } in output samples pins hits at those points to the grid,
 * which keeps kicks tight instead of drifting by a few milliseconds.
 */
export function stretch(channels, factor, { sr = 44100, lock = null } = {}) {
  if (Math.abs(factor - 1) < 1e-4) return channels.map((c) => c.slice());
  const win = 2 * Math.round(sr * 0.023), hop = win / 2;
  const seek = Math.round(sr * 0.009);
  const inLen = channels[0].length, outLen = Math.round(inLen * factor);
  const window = new Float32Array(win);
  for (let i = 0; i < win; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win);
  const mono = channels.length > 1 ? toMono(channels[0], channels[1]) : channels[0];
  const outs = channels.map(() => new Float32Array(outLen + win));
  const at = (i) => (i >= 0 && i < inLen ? mono[i] : 0);

  const similarity = (cand, ref, step) => {
    let dot = 0, e = 1e-9;
    for (let i = 0; i < hop; i += step) {
      const x = at(cand + i);
      dot += x * at(ref + i);
      e += x * x;
    }
    return dot / Math.sqrt(e);
  };

  let prev = null;
  for (let o = -hop; o < outLen; o += hop) {
    const target = Math.round((o + hop) / factor) - hop;
    let pos = target;
    const pinned = lock && (((lock.phase - o) % lock.every) + lock.every) % lock.every < win;
    if (prev !== null && !pinned) {
      const ref = prev + hop; // natural continuation of the last frame
      let best = -Infinity;
      for (let d = -seek; d <= seek; d += 6) {
        const s = similarity(target + d, ref, 6);
        if (s > best) { best = s; pos = target + d; }
      }
      const c = pos;
      best = -Infinity;
      for (let d = -5; d <= 5; d++) {
        const s = similarity(c + d, ref, 3);
        if (s > best) { best = s; pos = c + d; }
      }
    }
    for (let ch = 0; ch < channels.length; ch++) {
      const src = channels[ch], dst = outs[ch];
      for (let i = 0; i < win; i++) {
        const di = o + i, si = pos + i;
        if (di >= 0 && si >= 0 && si < inLen) dst[di] += src[si] * window[i];
      }
    }
    prev = pos;
  }
  return outs.map((x) => x.slice(0, outLen));
}

/** Min/max-ish peaks for drawing. */
export function peaks(channel, count) {
  const out = new Float32Array(count), step = channel.length / count;
  for (let i = 0; i < count; i++) {
    let m = 0;
    for (let j = Math.floor(i * step), e = Math.min(channel.length, Math.floor((i + 1) * step)); j < e; j += 8) {
      const v = Math.abs(channel[j]);
      if (v > m) m = v;
    }
    out[i] = m;
  }
  return out;
}
