import { analyse, barAndKey, barEnergy, peaks, stretch, toMono } from './dsp.js';

const ops = {
  analyse: ({ left, right, sr }) => ({ ...analyse(left, right, sr), peaks: peaks(toMono(left, right), 600) }),
  refine: ({ bass, other, drums, sr, bpm, firstBar }) => {
    const harmony = bass.map((v, i) => v + other[i]);
    const beat = 60 / bpm;
    return barAndKey(harmony, drums, sr, bpm, firstBar - Math.floor(firstBar / beat) * beat);
  },
  stretch: ({ channels, factor, lock }) => stretch(channels, factor, { lock }),
  energy: ({ left, right, sr, firstBar, barLen }) => barEnergy(toMono(left, right), sr, firstBar, barLen),
};

onmessage = ({ data: { id, op, args } }) => {
  try {
    const result = ops[op](args);
    const transfer = op === 'stretch' ? result.map((c) => c.buffer) : [];
    postMessage({ id, result }, transfer);
  } catch (e) {
    postMessage({ id, error: e.message });
  }
};
