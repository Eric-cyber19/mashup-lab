// Turns a recipe into sound. The same graph drives live playback and WAV export.
import { STEMS, automation, entries, valueAt, effectiveBpm } from './arrange.js';

const SR = 44100;
const pool = Array.from({ length: Math.min(4, navigator.hardwareConcurrency || 2) }, () =>
  new Worker(new URL('./dsp.worker.js', import.meta.url), { type: 'module' }));
const waiting = new Map();
let nextId = 0;
for (const w of pool) {
  w.onmessage = ({ data }) => {
    const p = waiting.get(data.id);
    waiting.delete(data.id);
    data.error ? p.reject(new Error(data.error)) : p.resolve(data.result);
  };
  w.onerror = (e) => { for (const p of waiting.values()) p.reject(new Error(e.message || 'Audio worker failed')); waiting.clear(); };
}
export function dsp(op, args, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    pool[id % pool.length].postMessage({ id, op, args }, transfer);
  });
}

const cache = new Map(); // deck|stem -> { key, buffer }

/** Cut, time-stretch and pitch each stem so bar lines line up at the mix tempo. */
export async function prepare(recipe, songs) {
  const jobs = [];
  const enter = entries(recipe);
  for (const d of ['a', 'b']) {
    const song = songs[d], opt = recipe[d];
    const bpm = effectiveBpm(song.bpm, recipe.bpm);
    const bar = 240 / bpm;
    const rate = 2 ** (opt.shift / 12);
    const from = Math.round((song.firstBar + opt.start * bar + (opt.nudge * bar) / 4) * SR);
    const len = Math.round((recipe.bars - enter[d] + 0.25) * bar * SR);
    const factor = (bpm / recipe.bpm) * rate;
    // Pin drums and bass to every half beat (allowing for a nudged start).
    const half = (30 / recipe.bpm) * rate * SR;
    const lock = { every: half, phase: -2 * opt.nudge * half };
    for (const stem of STEMS) {
      const slot = `${d}|${stem}`;
      const key = [song.id, from, len, factor.toFixed(6)].join('|');
      if (cache.get(slot)?.key === key) continue;
      jobs.push((async () => {
        const cut = song.stems[stem].map((ch) => slice(ch, from, len));
        const out = await dsp('stretch', { channels: cut, factor, lock: stem === 'drums' || stem === 'bass' ? lock : null }, cut.map((c) => c.buffer));
        const buffer = new AudioBuffer({ length: out[0].length, numberOfChannels: 2, sampleRate: SR });
        out.forEach((c, i) => buffer.copyToChannel(c, i));
        return [slot, { key, buffer }];
      })());
    }
  }
  for (const [slot, v] of await Promise.all(jobs)) cache.set(slot, v);
  return Object.fromEntries([...cache].map(([k, v]) => [k, v.buffer]));
}

function slice(int16, from, len) {
  const out = new Float32Array(len);
  for (let i = Math.max(0, -from); i < len && from + i < int16.length; i++) out[i] = int16[from + i] / 32768;
  return out;
}

function lane(param, points, bar0, t0, barSec, scale = 1) {
  param.cancelScheduledValues(0);
  param.setValueAtTime(valueAt(points, bar0) * scale, t0);
  let prevBar = bar0;
  for (const [bar, v] of points) {
    if (bar <= bar0) continue;
    const t = t0 + (bar - bar0) * barSec;
    // A 4 ms ramp on jumps avoids clicks.
    if (bar === prevBar) param.linearRampToValueAtTime(v * scale, t + 0.004);
    else param.linearRampToValueAtTime(v * scale, t);
    prevBar = bar;
  }
}

function buildGraph(ctx, buffers, recipe, songs, bar0, t0) {
  const barSec = 240 / recipe.bpm;
  const auto = automation(recipe), enter = entries(recipe);
  const sources = [], faders = { a: {}, b: {} };

  const limiter = new DynamicsCompressorNode(ctx, { threshold: -4, knee: 3, ratio: 16, attack: 0.002, release: 0.12 });
  const master = new GainNode(ctx, { gain: 0.68 });
  master.connect(limiter);

  for (const d of ['a', 'b']) {
    const hp = new BiquadFilterNode(ctx, { type: 'highpass', Q: 0.8 });
    const lp = new BiquadFilterNode(ctx, { type: 'lowpass', Q: 0.8 });
    lane(hp.frequency, auto[d].highpass, bar0, t0, barSec);
    lane(lp.frequency, auto[d].lowpass, bar0, t0, barSec);
    hp.connect(lp).connect(master);

    // Dotted-eighth echo, fed by its own automated send.
    const send = new GainNode(ctx, { gain: 0 });
    lane(send.gain, auto[d].echo, bar0, t0, barSec);
    const delay = new DelayNode(ctx, { maxDelayTime: 2, delayTime: (barSec * 3) / 16 });
    const tone = new BiquadFilterNode(ctx, { type: 'highpass', frequency: 350 });
    const fb = new GainNode(ctx, { gain: 0.5 });
    lp.connect(send).connect(tone).connect(delay).connect(master);
    delay.connect(fb).connect(delay);

    const rate = 2 ** (recipe[d].shift / 12);
    for (const stem of STEMS) {
      const src = new AudioBufferSourceNode(ctx, { buffer: buffers[`${d}|${stem}`], playbackRate: rate });
      const g = new GainNode(ctx), fader = new GainNode(ctx, { gain: recipe.levels[d][stem] });
      lane(g.gain, auto[d][stem], bar0, t0, barSec, songs[d].gain || 1);
      src.connect(g).connect(fader).connect(hp);
      const wait = (enter[d] - bar0) * barSec;
      if (wait >= 0) src.start(t0 + wait);
      else src.start(t0, -wait * rate);
      src.stop(t0 + (recipe.bars - bar0) * barSec);
      sources.push(src);
      faders[d][stem] = fader;
    }
  }
  return { out: limiter, sources, faders, barSec };
}

export class Player {
  constructor() { this.ctx = null; this.graph = null; this.bar = 0; this.onend = () => {}; }
  get playing() { return !!this.graph; }
  get position() {
    if (!this.graph) return this.bar;
    return Math.max(this.bar, this.bar + (this.ctx.currentTime - this.t0) / this.graph.barSec);
  }
  async play(buffers, recipe, songs, bar = this.bar) {
    this.ctx ||= new AudioContext({ sampleRate: SR, latencyHint: 'playback' });
    await this.ctx.resume();
    this.halt();
    if (bar >= recipe.bars - 0.05) bar = 0;
    this.bar = bar;
    this.t0 = this.ctx.currentTime + 0.06;
    this.graph = buildGraph(this.ctx, buffers, recipe, songs, bar, this.t0);
    this.meter ||= new AnalyserNode(this.ctx, { fftSize: 1024 });
    this.graph.out.connect(this.meter);
    this.graph.out.connect(this.ctx.destination);
    const g = this.graph;
    this.timer = setTimeout(() => { if (this.graph === g) { this.halt(); this.bar = 0; this.onend(); } },
      ((recipe.bars - bar) * g.barSec + 1.5) * 1000);
  }
  setLevel(d, stem, v) { this.graph?.faders[d][stem].gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }
  pause() { const p = this.position; this.halt(); this.bar = p; }
  halt() {
    clearTimeout(this.timer);
    if (!this.graph) return;
    for (const s of this.graph.sources) { try { s.stop(); } catch { /* not started */ } }
    this.graph.out.disconnect();
    this.graph = null;
  }
  level() {
    if (!this.graph || !this.meter) return 0;
    const d = new Float32Array(1024);
    this.meter.getFloatTimeDomainData(d);
    return Math.sqrt(d.reduce((s, x) => s + x * x, 0) / d.length);
  }
}

export async function renderMix(buffers, recipe, songs) {
  const secs = (recipe.bars * 240) / recipe.bpm + 2;
  const ctx = new OfflineAudioContext(2, Math.ceil(secs * SR), SR);
  buildGraph(ctx, buffers, recipe, songs, 0, 0).out.connect(ctx.destination);
  return ctx.startRendering();
}

export function toWav(buffer) {
  const n = buffer.length, ch = [buffer.getChannelData(0), buffer.getChannelData(1)];
  const v = new DataView(new ArrayBuffer(44 + n * 4));
  const text = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  text(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, buffer.sampleRate, true); v.setUint32(28, buffer.sampleRate * 4, true);
  v.setUint16(32, 4, true); v.setUint16(34, 16, true); text(36, 'data'); v.setUint32(40, n * 4, true);
  for (let i = 0, o = 44; i < n; i++) for (const c of ch) { v.setInt16(o, Math.max(-1, Math.min(1, c[i])) * 32767, true); o += 2; }
  return new Blob([v.buffer], { type: 'audio/wav' });
}
