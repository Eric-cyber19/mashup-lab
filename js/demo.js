// Four built-in house tracks, synthesised in the browser so there is
// something to mix before you add your own music. No samples used.
const SR = 44100;
const hz = (m) => 440 * 2 ** ((m - 69) / 12);

export const DEMOS = [
  { id: 'demo-1', title: 'Warehouse Lights', bpm: 124, root: 57, mode: 'minor', chords: [[0, 3, 7, 10], [-4, 0, 3, 7], [-7, -4, 0, 3], [-2, 2, 5, 10]], bass: [0, 0, 12, 0, 0, 7, 12, 10], stab: 'stab', tune: [12, null, 10, 7, null, 7, 10, null, 12, null, 15, 12, 10, null, null, null], vowel: 'ah' },
  { id: 'demo-2', title: 'Sunday Organ', bpm: 122, root: 60, mode: 'major', chords: [[0, 4, 7, 11], [-3, 0, 4, 7], [-7, -3, 0, 4], [-5, -1, 2, 5]], bass: [0, null, 0, 7, null, 0, 12, 7], stab: 'organ', tune: [7, null, 9, 12, null, null, 9, 7, 4, null, 7, null, 9, null, null, null], vowel: 'oh' },
  { id: 'demo-3', title: 'Late Train', bpm: 126, root: 52, mode: 'minor', chords: [[0, 3, 7, 10], [0, 3, 7, 10], [-4, 0, 3, 7], [-2, 2, 5, 9]], bass: [null, 0, 0, null, 0, 0, null, 3], stab: 'pad', tune: [19, null, null, 17, 15, null, 12, null, null, null, 15, null, 17, null, 15, null], vowel: 'ee' },
  { id: 'demo-4', title: 'Rooftop', bpm: 120, root: 62, mode: 'minor', chords: [[0, 3, 7, 10], [-7, -4, 0, 3], [-2, 2, 5, 8], [-9, -5, -2, 2]], bass: [0, 0, null, 12, null, 0, 10, 12], stab: 'stab', tune: [null, 7, 10, 12, null, 10, 7, null, 5, 7, null, 3, null, null, null, null], vowel: 'oh' },
];

const VOWELS = { ah: [730, 1150, 2500], oh: [500, 850, 2400], ee: [320, 2200, 2900] };

function noise(ctx) {
  const b = new AudioBuffer({ length: SR, sampleRate: SR });
  const d = b.getChannelData(0);
  let s = 1234567;
  for (let i = 0; i < SR; i++) { s = (s * 16807) % 2147483647; d[i] = (s / 2147483647) * 2 - 1; }
  return b;
}

function env(ctx, t, peak, attack, hold, release) {
  const g = new GainNode(ctx, { gain: 0 });
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + attack);
  g.gain.setValueAtTime(peak, t + attack + hold);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + hold + release);
  return g;
}

const parts = {
  drums(ctx, s, beat, n) {
    const hiss = noise(ctx);
    const hit = (t, freq, type, peak, rel) => {
      const src = new AudioBufferSourceNode(ctx, { buffer: hiss, loop: true });
      src.connect(new BiquadFilterNode(ctx, { type, frequency: freq, Q: 0.8 })).connect(env(ctx, t, peak, 0.001, 0, rel)).connect(ctx.destination);
      src.start(t, (t * 7) % 0.9); src.stop(t + rel + 0.05);
    };
    for (let b = 0; b < n; b++) {
      const t = b * beat;
      const o = new OscillatorNode(ctx, { frequency: 150 });
      o.frequency.setValueAtTime(150, t);
      o.frequency.exponentialRampToValueAtTime(47, t + 0.09);
      o.connect(env(ctx, t, 0.85, 0.001, 0.08, 0.22)).connect(ctx.destination);
      o.start(t); o.stop(t + 0.4);
      hit(t + beat / 2, 8500, 'highpass', 0.22, 0.13);
      for (const q of [0.25, 0.75]) hit(t + q * beat, 9500, 'highpass', 0.07, 0.04);
      if (b % 2) for (const d of [0, 0.011, 0.022]) hit(t + d, 1700, 'bandpass', 0.42, d > 0.02 ? 0.16 : 0.02);
      if (b % 8 === 7) hit(t + 0.75 * beat, 1700, 'bandpass', 0.2, 0.08);
    }
  },
  bass(ctx, s, beat, n) {
    for (let i = 0; i < n * 2; i++) {
      const step = s.bass[i % 8];
      if (step === null) continue;
      const chord = s.chords[Math.floor(i / 8) % 4], t = (i * beat) / 2 + (i % 2 ? 0.02 * beat : 0);
      let m = s.root + chord[0] + step;
      while (m > 48) m -= 12;
      const o = new OscillatorNode(ctx, { type: 'sawtooth', frequency: hz(m) });
      const sub = new OscillatorNode(ctx, { type: 'sine', frequency: hz(m) });
      const f = new BiquadFilterNode(ctx, { type: 'lowpass', Q: 6 });
      f.frequency.setValueAtTime(900, t);
      f.frequency.exponentialRampToValueAtTime(160, t + 0.18);
      const g = env(ctx, t, 0.36, 0.005, beat * 0.22, 0.09);
      o.connect(f).connect(g).connect(ctx.destination);
      sub.connect(g);
      for (const x of [o, sub]) { x.start(t); x.stop(t + beat); }
    }
  },
  other(ctx, s, beat, n) {
    const hits = { stab: [0, 1.5, 2.75], organ: [0.5, 1.5, 2.25, 3.5], pad: [0] }[s.stab];
    for (let bar = 0; bar < n / 4; bar++) {
      for (const h of hits) {
        const t = (bar * 4 + h) * beat, hold = s.stab === 'pad' ? beat * 3.4 : beat * 0.12;
        const f = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: s.stab === 'pad' ? 1300 : 2400, Q: 1.5 });
        const g = env(ctx, t, s.stab === 'pad' ? 0.05 : 0.09, s.stab === 'pad' ? 0.25 : 0.004, hold, s.stab === 'pad' ? 0.5 : 0.3);
        f.connect(g).connect(ctx.destination);
        const d = new DelayNode(ctx, { delayTime: beat * 0.75 });
        g.connect(d).connect(new GainNode(ctx, { gain: 0.3 })).connect(ctx.destination);
        s.chords[bar % 4].forEach((c, i) => {
          for (const det of s.stab === 'organ' ? [0] : [-7, 7]) {
            for (const harm of s.stab === 'organ' ? [1, 2, 3] : [1]) {
              const o = new OscillatorNode(ctx, { type: s.stab === 'organ' ? 'sine' : 'sawtooth', frequency: hz(s.root + c) * harm, detune: det + i });
              o.connect(new GainNode(ctx, { gain: 1.2 / harm })).connect(f);
              o.start(t); o.stop(t + hold + 0.9);
            }
          }
        });
      }
    }
  },
  vocals(ctx, s, beat, n) {
    // Buzzy source through three vowel resonances, with vibrato and a glide in.
    const step = beat / 2;
    for (let i = 0; i < n * 2; i++) {
      const v = s.tune[i % 16];
      if (v === null) continue;
      let len = 1;
      while (len < 4 && s.tune[(i + len) % 16] === null && i + len < n * 2) len++;
      const t = i * step, dur = len * step * 0.9;
      let m = s.root + v;
      while (m > 74) m -= 12;
      const o = new OscillatorNode(ctx, { type: 'sawtooth', frequency: hz(m) });
      o.frequency.setValueAtTime(hz(m - 1), t);
      o.frequency.exponentialRampToValueAtTime(hz(m), t + 0.06);
      const vib = new OscillatorNode(ctx, { frequency: 5.4 });
      const depth = new GainNode(ctx, { gain: 0 });
      depth.gain.setValueAtTime(0, t + 0.12);
      depth.gain.linearRampToValueAtTime(22, t + 0.4);
      vib.connect(depth).connect(o.detune);
      const g = env(ctx, t, 0.5, 0.03, Math.max(0.02, dur - 0.1), 0.12);
      const from = VOWELS[i % 4 ? s.vowel : 'oh'], to = VOWELS[s.vowel];
      from.forEach((freq, k) => {
        const f = new BiquadFilterNode(ctx, { type: 'bandpass', Q: [6, 9, 11][k] });
        f.frequency.setValueAtTime(freq * 0.85, t);
        f.frequency.linearRampToValueAtTime(to[k], t + 0.1);
        o.connect(f).connect(new GainNode(ctx, { gain: [1, 0.6, 0.3][k] })).connect(g);
      });
      g.connect(ctx.destination);
      const d = new DelayNode(ctx, { delayTime: beat * 0.75 });
      g.connect(d).connect(new GainNode(ctx, { gain: 0.22 })).connect(ctx.destination);
      for (const x of [o, vib]) { x.start(t); x.stop(t + dur + 0.3); }
    }
  },
};

// Which 8-bar blocks each part plays in.
const FORM = {
  drums: [1, 1, 1, 1, 0, 1, 1, 1, 1],
  bass: [0, 1, 1, 1, 0, 1, 1, 1, 0],
  other: [0, 1, 1, 1, 1, 1, 1, 1, 0],
  vocals: [0, 0, 1, 1, 1, 0, 1, 1, 0],
};

export async function makeDemo(s) {
  const beat = 60 / s.bpm, blocks = FORM.drums.length;
  const loop = Math.round(32 * beat * SR), length = Math.round(blocks * 32 * beat * SR);
  const stems = {};
  for (const [name, fn] of Object.entries(parts)) {
    const ctx = new OfflineAudioContext(1, loop + SR * 2, SR);
    fn(ctx, s, beat, 32);
    const x = (await ctx.startRendering()).getChannelData(0);
    const out = new Float32Array(length);
    FORM[name].forEach((on, i) => {
      if (!on) return;
      const at = Math.round(i * 32 * beat * SR);
      for (let j = 0; j < x.length && at + j < length; j++) out[at + j] += x[j];
    });
    const pcm = new Int16Array(length);
    for (let i = 0; i < length; i++) pcm[i] = Math.max(-1, Math.min(1, out[i])) * 32767;
    stems[name] = [pcm, pcm];
  }
  return stems;
}
