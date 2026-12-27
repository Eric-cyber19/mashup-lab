import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse, detectBeats, stretch, makeKey, shiftKey, suggestShift, keyMatch } from '../js/dsp.js';
import { STYLES, TRANSITIONS, STEMS, automation, entries, valueAt, effectiveBpm, makeRecipe, bestWindow, matchScore, transitionStart } from '../js/arrange.js';

const SR = 44100;
function track(bpm, offset, secs, rootHz = 220) {
  const x = new Float32Array(SR * secs), beat = 60 / bpm;
  const chords = [[1, 1.189, 1.498], [0.794, 1, 1.189], [0.667, 0.794, 1], [0.891, 1.122, 1.335]];
  for (let i = 0; i < x.length; i++) {
    const t = i / SR - offset;
    if (t < 0) continue;
    const b = t / beat, k = (b % 1) * beat, h = ((b + 0.5) % 1) * beat;
    x[i] = 0.7 * Math.sin(2 * Math.PI * (50 * k + 4 * (1 - Math.exp(-k * 30)))) * Math.exp(-k * 14)
      + 0.08 * Math.sin(i * i * 0.37) * Math.exp(-h * 40);
    for (const r of chords[Math.floor(b / 4) % 4]) x[i] += 0.07 * Math.sin(2 * Math.PI * rootHz * r * t);
  }
  return x;
}

for (const [bpm, offset] of [[120, 0.31], [124, 0.05], [126.5, 0.2], [128, 0.4]]) {
  test(`finds tempo and beat position at ${bpm} bpm`, () => {
    const r = detectBeats(track(bpm, offset, 90), SR);
    assert.ok(Math.abs(r.bpm - bpm) < 0.03, `bpm ${r.bpm}`);
    const beat = 60 / bpm;
    let err = Math.abs(r.firstBeat - (offset % beat));
    err = Math.min(err, beat - err);
    assert.ok(err < 0.015, `beat off by ${err}`);
  });
}

test('finds the bar line and the key', () => {
  const x = track(124, 0.1, 60);
  const r = analyse(x, x, SR), bar = 240 / 124;
  const off = Math.abs((((r.firstBar - 0.1) % bar) + bar) % bar);
  assert.ok(Math.min(off, bar - off) < 0.03, `bar off by ${off}`);
  assert.ok(['8A', '8B'].includes(r.key.camelot), r.key.name);
});

test('camelot codes and shifting', () => {
  assert.equal(makeKey(0, 'major').camelot, '8B');
  assert.equal(makeKey(9, 'minor').camelot, '8A');
  assert.equal(makeKey(7, 'major').camelot, '9B');
  assert.equal(makeKey(4, 'major').camelot, '12B');
  const s = suggestShift(makeKey(9, 'minor'), makeKey(10, 'minor'));
  assert.equal(s.semis, -1);
  assert.equal(keyMatch(makeKey(9, 'minor'), shiftKey(makeKey(10, 'minor'), -1)), 1);
});

for (const f of [0.94, 1.05, 1.2]) {
  test(`stretch x${f} keeps pitch and timing`, () => {
    const x = new Float32Array(SR * 8);
    for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR);
    const [y] = stretch([x], f);
    assert.equal(y.length, Math.round(x.length * f));
    let z = 0;
    for (let i = SR; i < SR * 5; i++) if (y[i - 1] < 0 && y[i] >= 0) z++;
    assert.ok(Math.abs(z / 4 - 440) < 4, `pitch ${z / 4}`);
    const k = track(120, 0, 20);
    const r = detectBeats(stretch([k], f)[0], SR);
    assert.ok(Math.abs(r.bpm - 120 / f) < 0.15, `bpm ${r.bpm}`);
  });
}

test('locked stretch keeps kicks within 1.5 ms of the grid', () => {
  const f = 126 / 124, every = (30 / 124) * SR;
  const src = track(126, 0, 20);
  const [y] = stretch([src], f, { lock: { every, phase: 0 } });
  const first = (x, c) => { for (let i = c - 900; i < c + 900; i++) if (Math.abs(x[i]) > 0.3) return i - c; return null; };
  const ref = first(src, Math.round((60 / 126) * SR * 4));
  for (let k = 4; k < 36; k++) {
    const d = first(y, Math.round(k * 2 * every));
    assert.ok(d !== null && Math.abs(d - ref) < 0.0015 * SR, `kick ${k}: ${((d - ref) / 44.1).toFixed(1)} ms`);
  }
});

test('half and double time count as the same groove', () => {
  assert.equal(effectiveBpm(62, 124), 124);
  assert.equal(effectiveBpm(126, 124), 126);
});

test('starts where the energy is', () => {
  const e = Array(80).fill(0.1).fill(1, 32, 64);
  assert.equal(bestWindow(e, 24), 32);
  assert.equal(bestWindow([1, 1], 24), 0);
});

const song = (root) => ({ bpm: 124, key: makeKey(root, 'minor'), energy: Array(90).fill(0.5) });
test('every style and transition gives valid automation', () => {
  for (const bars of [24, 48, 80]) for (const style of Object.keys(STYLES)) for (const transition of Object.keys(TRANSITIONS)) for (const transitionBars of [4, 8, 16]) {
    const r = makeRecipe(song(9), song(4), style, { bars, transition, transitionBars });
    const auto = automation(r), enter = entries(r);
    for (const d of ['a', 'b']) {
      for (const [name, pts] of Object.entries(auto[d])) pts.forEach((p, i) => {
        assert.ok(Number.isFinite(p[1]) && (i === 0 || p[0] >= pts[i - 1][0]), `${style}/${transition}/${d}.${name}`);
      });
      for (const s of STEMS) for (let x = 0; x < enter[d]; x += 0.5) assert.equal(valueAt(auto[d][s], x), 0, `${style} ${d}.${s} audible before entry`);
    }
  }
});

test('transitions start with only song 1 and end with only song 2', () => {
  for (const transition of Object.keys(TRANSITIONS)) {
    const r = makeRecipe(song(9), song(4), 'blend', { transition });
    const auto = automation(r);
    for (const s of STEMS) {
      assert.equal(valueAt(auto.a[s], 1), 1);
      assert.equal(valueAt(auto.b[s], 1), 0);
      assert.equal(valueAt(auto.a[s], r.bars - 1), 0);
      assert.equal(valueAt(auto.b[s], r.bars - 1), 1);
    }
  }
});

test('bass swap never doubles the bassline', () => {
  const r = makeRecipe(song(9), song(4), 'blend');
  const auto = automation(r), T = transitionStart(r);
  for (let x = T; x < T + 8; x += 0.1) assert.equal(valueAt(auto.a.bass, x) + valueAt(auto.b.bass, x), 1);
});

test('closer songs score higher', () => {
  assert.ok(matchScore(song(9), song(9)) > matchScore(song(9), { ...song(2), bpm: 140 }));
});
