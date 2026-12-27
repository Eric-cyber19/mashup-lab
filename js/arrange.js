// The "DJ brain": which songs fit, where to start them, and who plays when.
// Pure data in, pure data out. Times are in bars on the mix timeline.
import { suggestShift } from './dsp.js';

export const STEMS = ['drums', 'bass', 'other', 'vocals'];

export const STYLES = {
  beatA: { label: 'Beat of 1, vocals of 2', hint: 'The singer from song 2 over the groove of song 1' },
  beatB: { label: 'Beat of 2, vocals of 1', hint: 'The same idea, flipped' },
  trade: { label: 'Trade vocals', hint: 'One beat, and the singers swap every 8 bars' },
  blend: { label: 'DJ transition', hint: 'Play song 1, then mix into song 2' },
};

export const TRANSITIONS = {
  bassSwap: 'Bass swap',
  smooth: 'Smooth fade',
  filter: 'Filter sweep',
  tease: 'Vocal tease',
  echo: 'Echo out',
  drop: 'Build and drop',
};

export const LENGTHS = { 24: 'Short', 48: 'Medium', 80: 'Long' };

/** Treat 70 bpm as 140 (and so on) when that lands nearer the target. */
export function effectiveBpm(bpm, target) {
  return [bpm, bpm * 2, bpm / 2].reduce((a, b) =>
    Math.abs(Math.log2(b / target)) < Math.abs(Math.log2(a / target)) ? b : a);
}

/** How well two songs should mix, 0..100, using tempo and key. */
export function matchScore(a, b) {
  const gap = Math.abs(Math.log2(effectiveBpm(b.bpm, a.bpm) / a.bpm));
  const tempo = Math.max(0, 1 - gap / 0.2);
  const key = suggestShift(a.key, b.key).score;
  return Math.round(100 * (0.45 * tempo + 0.55 * Math.max(0, key)));
}

/** Start bar whose window has the most going on; ties go to the earliest. */
export function bestWindow(energy, len, { step = 8, skip = 0 } = {}) {
  let best = 0, top = -1;
  for (let s = 0; s === 0 || s + len <= energy.length; s += step) {
    let sum = 0;
    for (let i = s + skip; i < s + len; i++) sum += energy[i] || 0;
    const mean = sum / Math.max(1, len - skip) + 0.15 * (energy[s + skip] || 0);
    if (mean > top + 0.01) { top = mean; best = s; }
  }
  return best;
}

const mix = (...lists) => lists[0].map((_, i) => lists.reduce((s, l) => s + (l[i] || 0), 0) / lists.length);

/** A complete starting point for two songs. Everything in it can be tweaked. */
export function makeRecipe(a, b, style = 'beatA', opts = {}) {
  const lead = style === 'beatB' ? b : a;
  const other = lead === a ? b : a;
  const shift = suggestShift(lead.key, other.key).semis;
  const r = {
    style,
    bars: opts.bars || 48,
    bpm: Math.round(effectiveBpm(lead.bpm, 122) * 10) / 10,
    transition: opts.transition || 'bassSwap',
    transitionBars: opts.transitionBars || 8,
    breakdown: true,
    a: { start: 0, nudge: 0, shift: lead === a ? 0 : shift },
    b: { start: 0, nudge: 0, shift: lead === b ? 0 : shift },
    levels: { a: { drums: 1, bass: 1, other: 1, vocals: 1 }, b: { drums: 1, bass: 1, other: 1, vocals: 1 } },
  };
  Object.assign(r, chooseStarts(r, a, b));
  if (style === 'blend') return r;

  // Sit the borrowed vocal just above the groove, whatever level it was recorded at.
  const loud = (s, k) => (s.stemLevel?.[k] || 0) * (s.gain || 1);
  const groove = Math.hypot(loud(lead, 'drums'), loud(lead, 'bass'));
  const voice = loud(other, 'vocals');
  const od = lead === a ? 'b' : 'a', ld = lead === a ? 'a' : 'b';
  if (voice > 0.005 && groove) r.levels[od].vocals = Math.round(Math.min(2, Math.max(0.6, (0.8 * groove) / voice)) * 20) / 20;
  // If the groove already has its own breakdown in this section, don't add another.
  const e = lead.stemEnergy?.drums;
  if (e) {
    const part = e.slice(r[ld].start + 8, r[ld].start + r.bars - 4);
    let run = 0;
    r.breakdown = !part.some((v) => (run = v < 0.3 ? run + 1 : 0) >= 3);
  }
  return r;
}

/** Fill in start bars from each song's per-stem energy. */
export function chooseStarts(r, a, b) {
  const pick = (song, role, len, skip = 0) => {
    const e = song.stemEnergy;
    const curve = !e ? song.energy : role === 'vocals' ? e.vocals : role === 'beat' ? mix(e.drums, e.bass) : song.energy;
    return bestWindow(curve, len, { step: role === 'vocals' ? 4 : 8, skip });
  };
  const enter = entries(r);
  const roles = { beatA: ['beat', 'vocals'], beatB: ['vocals', 'beat'], trade: ['beat', 'vocals'], blend: ['full', 'full'] }[r.style];
  return {
    a: { ...r.a, start: pick(a, roles[0], r.bars - enter.a) },
    b: { ...r.b, start: pick(b, roles[1], r.bars - enter.b, r.style === 'blend' ? r.transitionBars : 0) },
  };
}

export const transitionStart = (r) => Math.max(4, Math.round((r.bars - r.transitionBars) / 2 / 4) * 4);

/** Timeline bar where each song's audio begins. */
export function entries(r) {
  if (r.style === 'beatA') return { a: 0, b: 8 };
  if (r.style === 'beatB') return { a: 8, b: 0 };
  if (r.style === 'blend') return { a: 0, b: transitionStart(r) };
  return { a: 0, b: 0 };
}

const flat = (v) => [[0, v]];
const silent = () => ({ drums: flat(0), bass: flat(0), other: flat(0), vocals: flat(0), lowpass: flat(20000), highpass: flat(10), echo: flat(0) });

/**
 * Automation lanes per deck: [bar, value] points with straight lines between.
 * Two points on one bar make a jump.
 */
export function automation(r) {
  const out = { a: silent(), b: silent() };
  const N = r.bars;
  if (r.style === 'blend') return blend(r, out);

  const beat = r.style === 'beatB' ? out.b : out.a;
  const voice = r.style === 'beatB' ? out.a : out.b;
  const brk = Math.round((N * 0.62) / 8) * 8; // breakdown on a phrase boundary
  const end = N - 4, dip = r.breakdown ? 0 : 1;
  beat.drums = [[0, 1], [brk, 1], [brk, dip], [brk + 4, dip], [brk + 4, 1], [N, 1]];
  beat.bass = [[0, 0], [4, 0], [4, 1], [brk, 1], [brk, dip], [brk + 4, dip], [brk + 4, 1], [end, 1], [N, 0]];
  beat.other = [[0, 0], [8, 0.8], [brk, 0.65], [brk + 4, 0.8], [end, 0.8], [N, 0]];
  beat.lowpass = [[0, 500], [4, 20000]];
  if (r.style === 'trade') {
    const lane = (mine) => {
      const p = [[0, 0]];
      for (let s = 8, i = 0; s < N; s += 8, i++) {
        const on = (i % 2 === 0) === mine ? 1 : 0;
        p.push([s, p[p.length - 1][1]], [s, on]);
      }
      return [...p, [N, p[p.length - 1][1]]];
    };
    beat.vocals = lane(true);
    voice.vocals = lane(false);
    beat.echo = voice.echo = flat(0.12);
  } else {
    voice.vocals = [[0, 0], [8, 0], [8, 1], [end, 1], [N, 0]];
    voice.echo = [[0, 0.08], [brk - 1, 0.08], [brk, 0.4], [brk + 4, 0.4], [brk + 4, 0.08], [end, 0.08], [N, 0.5]];
  }
  return out;
}

function blend(r, { a, b }) {
  const L = r.transitionBars, T = transitionStart(r), E = T + L, M = T + L / 2, N = r.bars;
  const ramp = (from, to, v0, v1) => [[0, v0], [from, v0], [to, v1], [N, v1]];
  const jump = (at, v0, v1) => [[0, v0], [at, v0], [at, v1], [N, v1]];
  const all = (deck, pts) => { for (const s of STEMS) deck[s] = pts; };
  all(a, ramp(T, E, 1, 0));
  all(b, ramp(T, E, 0, 1));
  switch (r.transition) {
    case 'smooth':
      // Quarter-power curves keep the loudness level through the middle.
      all(a, [[0, 1], [T, 1], [M, 0.71], [E, 0], [N, 0]]);
      all(b, [[0, 0], [T, 0], [M, 0.71], [E, 1], [N, 1]]);
      break;
    case 'filter':
      all(a, [[0, 1], [E - 1, 1], [E, 0], [N, 0]]);
      all(b, ramp(T, M, 0, 1));
      a.highpass = [[0, 10], [T, 20], [E, 3000]];
      b.lowpass = [[0, 250], [T, 250], [E, 20000]];
      a.bass = jump(M, 1, 0);
      b.bass = jump(M, 0, 1);
      break;
    case 'tease':
      all(a, jump(E, 1, 0));
      a.vocals = ramp(T, T + 1, 1, 0);
      all(b, jump(E, 0, 1));
      b.vocals = ramp(T, T + 1, 0, 1);
      b.echo = [[0, 0.3], [E, 0.3], [E, 0]];
      break;
    case 'echo':
      all(a, jump(M, 1, 0));
      a.echo = [[0, 0], [M - 1, 0], [M - 0.5, 0.9], [M, 0.9], [N, 0.9]];
      all(b, jump(M, 0, 1));
      b.drums = ramp(T, M, 0, 1);
      break;
    case 'drop':
      all(a, jump(E - 0.25, 1, 0)); // one beat of silence before the drop
      a.bass = jump(T, 1, 0);
      a.highpass = [[0, 10], [T, 20], [E - 0.25, 1800]];
      a.echo = [[0, 0], [E - 1, 0], [E - 0.25, 0.5], [N, 0.5]];
      all(b, jump(E, 0, 1));
      break;
    default: // bassSwap: never two basslines at once
      a.drums = ramp(M, E, 1, 0);
      a.other = a.vocals = ramp(T, E, 1, 0);
      a.bass = jump(M, 1, 0);
      b.drums = ramp(T, M, 0, 1);
      b.other = ramp(T, E, 0, 1);
      b.vocals = ramp(M, E, 0, 1);
      b.bass = jump(M, 0, 1);
  }
  return { a, b };
}

/** Value of a lane at a bar. At a jump, gives the value after it. */
export function valueAt(points, bar) {
  let prev = points[0];
  for (const p of points) {
    if (p[0] > bar) {
      if (prev[0] > bar || p[0] === prev[0]) return prev[1];
      return prev[1] + ((p[1] - prev[1]) * (bar - prev[0])) / (p[0] - prev[0]);
    }
    prev = p;
  }
  return prev[1];
}
