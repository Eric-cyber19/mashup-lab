import * as lib from './library.js';
import { DEMOS, makeDemo } from './demo.js';
import { makeKey, shiftKey } from './dsp.js';
import { STEMS, STYLES, TRANSITIONS, LENGTHS, automation, entries, valueAt, effectiveBpm, makeRecipe, matchScore } from './arrange.js';
import { Player, dsp, prepare, renderMix, toWav } from './engine.js';
import { findEntry, loadPlaylist, parsePlaylist, savePlaylist } from './playlist.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const STEM_LABEL = { drums: 'Drums', bass: 'Bass', other: 'Melody', vocals: 'Vocals' };
const SR = 44100;

const EXAMPLES = [
  { name: 'Night bus', note: 'Warehouse Lights sung over Late Train', a: 'demo-3', b: 'demo-1', style: 'beatA' },
  { name: 'Organ lift', note: 'Sunday Organ into Warehouse Lights, swapping basslines', a: 'demo-2', b: 'demo-1', style: 'blend', opts: { transition: 'bassSwap', transitionBars: 8 } },
  { name: 'Hold for the drop', note: 'Rooftop builds, Late Train lands', a: 'demo-4', b: 'demo-3', style: 'blend', opts: { transition: 'drop', transitionBars: 8 } },
  { name: 'Duet', note: 'Two singers trading lines on one beat', a: 'demo-1', b: 'demo-4', style: 'trade' },
];

const state = { songs: [], mixes: [], a: null, b: null, recipe: null, buffers: null, busy: false, playlist: loadPlaylist() };
const player = new Player();
const loaded = new Map(); // id -> song with stems in memory (only the two on deck)
let job = 0; // increases whenever the current mix is superseded

const label = (s) => (s.artist ? `${s.artist} – ${s.title}` : s.title);
const byId = (id) => state.songs.find((s) => s.id === id);
const say = (text, progress = null) => {
  $('status').textContent = text;
  $('progress').hidden = progress === null;
  if (progress !== null) $('progress').firstElementChild.style.width = `${Math.round(progress * 100)}%`;
};

/* ---------- library ---------- */

async function init() {
  const stored = await lib.all('songs').catch(() => []);
  state.mixes = await lib.all('mixes').catch(() => []);
  const demos = DEMOS.map((d) => ({ id: d.id, title: d.title, artist: 'Built-in track', demo: d, bpm: d.bpm, firstBar: 0, key: makeKey(d.root, d.mode), energy: Array(72).fill(0.5) }));
  state.songs = [...stored.sort((x, y) => x.added - y.added), ...demos];
  buildControls();
  draw();
}

/** Playlist entries that still have no file. */
const missing = () => {
  const got = new Set(state.songs.map((s) => s.wish));
  return (state.playlist?.songs || []).filter((e) => !got.has(e.id));
};

async function openPlaylist(file) {
  try {
    state.playlist = parsePlaylist(await file.text());
    savePlaylist(state.playlist);
  } catch (e) {
    console.error(e);
    return say(`Couldn't open ${file.name} as a playlist.`);
  }
  // Songs added before the playlist may already be on it.
  for (const s of state.songs.filter((x) => !x.demo && !x.pending)) {
    delete s.wish;
    const entry = findEntry(s, missing());
    if (entry) s.wish = entry.id;
    await lib.put('songs', s);
  }
  drawSongs();
  say(`${state.playlist.name} is in your library.`);
}

/** Add music files. `entry` is set when a file was chosen for one playlist song. */
async function addFiles(files, entry = null) {
  navigator.storage?.persist?.();
  const failed = [];
  for (const file of files) {
    if (/\.json$/i.test(file.name)) { await openPlaylist(file); continue; }
    if (!/^audio\//.test(file.type) && !/\.(mp3|wav|flac|m4a|ogg|aac|opus|aiff?)$/i.test(file.name)) continue;
    const song = { id: crypto.randomUUID(), ...(await lib.readTags(file)), added: Date.now(), pending: true };
    const wish = entry || findEntry(song, missing());
    if (wish) Object.assign(song, { wish: wish.id, title: wish.title, artist: wish.artist });
    state.songs.splice(state.songs.filter((s) => !s.demo).length, 0, song);
    drawSongs();
    try {
      const { left, right, duration } = await lib.decode(file);
      if (duration < 20) throw new Error('too short');
      Object.assign(song, await dsp('analyse', { left, right, sr: SR }), { duration, file });
      delete song.pending;
      await lib.put('songs', song);
    } catch (e) {
      console.error(e);
      failed.push(`${file.name}${e.message === 'too short' ? ' (under 20 seconds)' : ''}`);
      state.songs = state.songs.filter((s) => s !== song);
    }
    drawSongs();
  }
  if (failed.length) say(`Couldn't add ${failed.join(', ')}. Try an MP3 or WAV version.`);
}

function stemsFromModel(left, right, onProgress) {
  stemsFromModel.worker ||= new Worker(new URL('./stems.worker.js', import.meta.url), { type: 'module' });
  const w = stemsFromModel.worker;
  return new Promise((resolve, reject) => {
    w.onmessage = ({ data }) => {
      if (data.stage === 'done') resolve(data.stems);
      else if (data.stage === 'error') reject(new Error(data.message));
      else onProgress(data);
    };
    w.onerror = (e) => { stemsFromModel.worker = null; reject(new Error(e.message || 'The song splitter could not start.')); };
    w.postMessage({ left, right }, [left.buffer, right.buffer]);
  });
}

let splitting = Promise.resolve(); // one split at a time
/** Load a song with its four parts, splitting it the first time it is used. */
function loadSong(song) {
  if (loaded.has(song.id)) return loaded.get(song.id);
  const p = (async () => {
    let stems = (await lib.get('stems', song.id).catch(() => null))?.stems;
    if (!stems) {
      if (song.demo) {
        say(`Warming up ${song.title}…`);
        stems = await makeDemo(song.demo);
      } else {
        const turn = splitting.then(async () => {
          const { left, right } = await lib.decode(song.file);
          return stemsFromModel(left, right.buffer === left.buffer ? right.slice() : right, ({ stage, progress, gpu }) => {
            if (stage === 'download') say(`Getting the song splitter, first time only… ${Math.round(progress * 100)}%`, progress);
            else say(`Separating vocals and beat in ${song.title}… ${Math.round(progress * 100)}%${gpu ? '' : '. No graphics card access here, so this will be slow.'}`, progress);
          });
        });
        splitting = turn.catch(() => {});
        stems = await turn;
        const mono = (s) => Float32Array.from(stems[s][0], (v, i) => (v + stems[s][1][i]) / 65536);
        Object.assign(song, await dsp('refine', { bass: mono('bass'), other: mono('other'), drums: mono('drums'), sr: SR, bpm: song.bpm, firstBar: song.firstBar }));
        await lib.put('songs', song);
      }
      await lib.put('stems', { id: song.id, stems }).catch(() => say('Your browser is low on space, so this song will be split again next time.'));
    }
    const bar = 240 / song.bpm, energy = {}, level = {};
    let sum = 0, n = 0;
    await Promise.all(STEMS.map(async (s) => {
      const f = stems[s].map((c) => Float32Array.from(c, (v) => v / 32768));
      energy[s] = await dsp('energy', { left: f[0], right: f[1], sr: SR, firstBar: song.firstBar, barLen: bar });
      // Loudness while the part is playing, ignoring its silences.
      let sum = 0, n = 0;
      for (let i = 0; i < f[0].length; i += 20) if (Math.abs(f[0][i]) > 0.01) { sum += f[0][i] ** 2; n++; }
      level[s] = Math.sqrt(sum / (n || 1));
    }));
    for (let i = 0; i < stems.drums[0].length; i += 50) {
      const v = STEMS.reduce((t, s) => t + stems[s][0][i], 0) / 32768;
      if (Math.abs(v) > 0.01) { sum += v * v; n++; }
    }
    const gain = Math.min(2, Math.max(0.4, 0.2 / Math.sqrt(sum / (n || 1))));
    return { ...song, stems, stemEnergy: energy, stemLevel: level, gain };
  })();
  loaded.set(song.id, p);
  p.catch(() => loaded.delete(song.id));
  return p;
}

/* ---------- picking and mixing ---------- */

function pick(id) {
  const d = state.a === id ? 'a' : state.b === id ? 'b' : null;
  if (d) state[d] = null; // tap again to take it off
  else if (!state.a) state.a = id;
  else state.b = id;
  onPick();
}

function onPick() {
  job++;
  player.halt();
  player.bar = 0;
  state.recipe = state.buffers = null;
  for (const id of loaded.keys()) if (id !== state.a && id !== state.b) loaded.delete(id);
  draw();
  if (state.a && state.b) { scrollTo({ top: 0, behavior: 'smooth' }); mixNow(); }
  else say(state.a || state.b ? 'Now pick a song to go with it.' : 'Pick two songs below, or try one of these.');
}

async function decks() {
  const [a, b] = await Promise.all([loadSong(byId(state.a)), loadSong(byId(state.b))]);
  return { a, b };
}

/** Build a fresh mix (or one from a saved recipe) and get it ready to play. */
async function mixNow({ style, opts, recipe } = {}) {
  const mine = ++job;
  const autoplay = player.playing;
  try {
    const songs = await decks();
    if (mine !== job) return;
    state.recipe = recipe || makeRecipe(songs.a, songs.b, style || bestStyle(songs), opts);
    state.auto = structuredClone(state.recipe);
    player.pause();
    player.bar = 0;
    await refresh(autoplay);
  } catch (e) {
    if (mine !== job) return;
    console.error(e);
    say(`That didn't work: ${e.message} Tap a song to try again.`);
  }
}

/** Put the voice of whichever song sings more on top. */
function bestStyle({ a, b }) {
  const top = (s) => [...s.stemEnergy.vocals].sort((x, y) => y - x).slice(0, 32).reduce((x, y) => x + y, 0);
  const level = (s) => { const v = s.stems.vocals[0]; let t = 0; for (let i = 0; i < v.length; i += 100) t += Math.abs(v[i]); return (t / v.length) * (top(s) > 1 ? 1 : 0); };
  return level(a) > level(b) * 1.6 ? 'beatB' : 'beatA';
}

/** Re-render audio after a change, keeping the playhead. */
async function refresh(play = player.playing) {
  const mine = ++job;
  draw();
  say('Lining up the beats…');
  try {
    const songs = await decks();
    const buffers = await prepare(state.recipe, songs);
    if (mine !== job) return;
    state.buffers = buffers;
    draw();
    describe();
    if (play) await start();
  } catch (e) {
    if (mine !== job) return;
    console.error(e);
    say(`That didn't work: ${e.message}`);
  }
}

function describe() {
  const { recipe: r } = state, a = byId(state.a), b = byId(state.b);
  const moved = ['a', 'b'].filter((d) => r[d].shift).map((d) => `${(d === 'a' ? a : b).title} ${r[d].shift > 0 ? 'up' : 'down'} ${Math.abs(r[d].shift)}`);
  say(`${r.bpm} BPM, ${moved.length ? `with ${moved.join(' and ')} to match key` : 'both in their own key'}.`);
}

async function start(bar = player.position) {
  await player.play(state.buffers, state.recipe, await decks(), bar);
  drawPlay();
  tick();
}
player.onend = () => { drawPlay(); drawTimeline(); };

function tick() {
  drawTimeline();
  if (player.playing) requestAnimationFrame(tick);
}

let debounce;
function change(fn) {
  fn(state.recipe);
  drawTweaks();
  drawTimeline();
  clearTimeout(debounce);
  debounce = setTimeout(() => refresh(), 250);
}

/* ---------- drawing ---------- */

function draw() {
  for (const d of ['a', 'b']) {
    const s = state[d] && byId(state[d]), disc = $(`slot-${d}`), n = d === 'a' ? 1 : 2;
    disc.classList.toggle('empty', !s);
    disc.classList.toggle('next', !s && (d === 'a' ? !state.a : !!state.a));
    disc.disabled = !s;
    disc.setAttribute('aria-label', s ? `Song ${n}: ${label(s)}. Remove` : `Song ${n}, empty`);
    disc.firstElementChild.replaceChildren(el('b', { textContent: s ? s.title : `Song ${n}` }), ...(s ? [el('small', { textContent: `${fmt(s.bpm)} BPM, ${s.key.name}` })] : []));
  }
  const ready = !!state.recipe;
  $('examples').hidden = !!(state.a || state.b);
  document.querySelector('.discs').classList.toggle('ready', !!(state.a && state.b));
  $('controls').hidden = !ready;
  drawPlay();
  if (ready) { drawTweaks(); drawTimeline(); }
  drawSongs();
}

const fmt = (bpm) => String(Math.round(bpm * 10) / 10);

function drawPlay() {
  $('play').disabled = !state.buffers;
  $('play').classList.toggle('playing', player.playing);
  $('play').setAttribute('aria-label', player.playing ? 'Pause' : 'Play mix');
  for (const id of ['save', 'export']) $(id).disabled = !state.buffers || state.busy;
}

function drawSongs() {
  const anchor = byId(state.a) || byId(state.b);
  const paired = state.a && state.b;
  const list = state.songs.map((s) => ({ s, fit: anchor && s !== anchor && !s.pending ? matchScore(anchor, s) : null }));
  if (anchor && !paired) list.sort((x, y) => (y.s === anchor) - (x.s === anchor) || (y.fit ?? -1) - (x.fit ?? -1));
  $('songs').replaceChildren(...list.map(({ s, fit }) => {
    const cls = s.id === state.a ? 'is-a' : s.id === state.b ? 'is-b' : '';
    const word = fit === null ? '' : fit >= 80 ? 'Great match' : fit >= 60 ? 'Good match' : fit >= 40 ? 'Could work' : 'A stretch';
    const btn = el('button', { className: 'song', disabled: !!s.pending, onclick: () => pick(s.id) },
      el('span', { className: 'dot' }),
      el('span', {}, el('b', { textContent: s.title }), el('small', { textContent: s.pending ? 'Listening for tempo and key…' : s.artist || 'Unknown artist' })),
      el('span', { className: 'num', textContent: s.bpm ? `${fmt(s.bpm)}` : '' }),
      el('span', { className: 'num', textContent: s.key?.name || '' }),
      el('span', { className: `fit${fit < 60 ? ' low' : ''}`, textContent: word }));
    btn.setAttribute('aria-pressed', String(!!cls));
    const li = el('li', { className: cls }, btn);
    if (!s.demo && !s.pending) {
      const del = el('button', { className: 'del', textContent: '×', onclick: async () => {
        await Promise.all([lib.remove('songs', s.id), lib.remove('stems', s.id)]);
        state.songs = state.songs.filter((x) => x !== s);
        if (state.a === s.id || state.b === s.id) { state[state.a === s.id ? 'a' : 'b'] = null; onPick(); } else drawSongs();
      } });
      del.setAttribute('aria-label', `Remove ${label(s)}`);
      li.append(del);
    }
    return li;
  }));

  drawPlaylist();
  $('mixes-wrap').hidden = !state.mixes.length;
  $('mixes').replaceChildren(...state.mixes.map((m) => {
    const ok = byId(m.a) && byId(m.b);
    const open = el('button', { className: 'song', disabled: !ok, onclick: () => {
      state.a = m.a; state.b = m.b; onPickSaved(structuredClone(m.recipe));
    } }, el('span', {}, el('b', { textContent: m.name }), el('small', { textContent: ok ? STYLES[m.recipe.style].label : 'One of these songs was removed' })));
    const del = el('button', { className: 'del', textContent: '×', onclick: async () => { await lib.remove('mixes', m.id); state.mixes = state.mixes.filter((x) => x !== m); drawSongs(); } });
    del.setAttribute('aria-label', `Delete mix ${m.name}`);
    return el('li', {}, open, del);
  }));
}

function drawPlaylist() {
  const list = state.playlist;
  $('playlist-wrap').hidden = !list;
  if (!list) return;
  const todo = missing(), find = $('find').value.trim().toLowerCase();
  $('playlist-h').textContent = list.name;
  $('playlist-count').textContent = todo.length
    ? `${list.songs.length - todo.length} of ${list.songs.length} ready to mix. Add a file for any song below and it moves up to Your songs.`
    : 'Every song is ready to mix.';
  $('playlist').replaceChildren(...todo.filter((e) => label(e).toLowerCase().includes(find)).map((e) => {
    const input = el('input', { type: 'file', accept: 'audio/*,.mp3,.wav,.flac,.m4a,.ogg,.aac', onchange: () => addFiles([...input.files], e) });
    input.setAttribute('aria-label', `Add file for ${label(e)}`);
    const li = el('li', {}, el('span', { className: 'want' }, el('b', { textContent: e.title }), el('small', { textContent: e.tip ? `${e.artist}. ${e.tip}` : e.artist })));
    if (e.url) {
      const a = el('a', { href: e.url, target: '_blank', rel: 'noopener noreferrer', textContent: e.get || 'Get it', className: e.free ? 'free' : '' });
      a.setAttribute('aria-label', `${e.get || 'Get it'}: ${label(e)}`);
      li.append(a);
    }
    li.append(el('label', { className: 'pickfile' }, input, el('span', { textContent: 'Add file' })));
    return li;
  }));
}

function onPickSaved(recipe) {
  player.halt();
  player.bar = 0;
  state.recipe = state.buffers = null;
  for (const id of loaded.keys()) if (id !== state.a && id !== state.b) loaded.delete(id);
  draw();
  mixNow({ recipe });
  scrollTo({ top: 0, behavior: 'smooth' });
}

function radio(host, items, onpick) {
  host.replaceChildren(...Object.entries(items).map(([id, v]) => {
    const b = el('button', { onclick: () => onpick(id) }, ...(v.label ? [el('b', { textContent: v.label }), el('small', { textContent: v.hint })] : [v]));
    b.dataset.id = id;
    b.setAttribute('role', 'radio');
    return b;
  }));
}

function slider(host, name, props, oninput) {
  const input = el('input', { type: 'range', ...props });
  const out = el('output');
  input.oninput = () => oninput(+input.value);
  host.append(el('label', { className: 'row' }, el('span', { textContent: name }), input, out));
  return { input, out };
}

const ui = { a: {}, b: {} };
function buildControls() {
  radio($('styles'), STYLES, (style) => mixNow({ style, opts: keep() }));
  radio($('transitions'), TRANSITIONS, (t) => change((r) => { r.transition = t; }));
  for (const d of ['a', 'b']) {
    for (const s of STEMS) {
      ui[d][s] = slider($(`faders-${d}`), STEM_LABEL[s], { min: 0, max: 2, step: 0.05 }, (v) => {
        state.recipe.levels[d][s] = v;
        player.setLevel(d, s, v);
        drawTweaks();
        drawTimeline();
      });
    }
    ui[d].shift = slider($(`timing-${d}`), 'Key', { min: -6, max: 6, step: 1 }, (v) => change((r) => { r[d].shift = v; }));
    ui[d].start = slider($(`timing-${d}`), 'Start from', { min: 0, max: 100, step: 1 }, (v) => change((r) => { r[d].start = v; }));
    ui[d].nudge = slider($(`timing-${d}`), 'Nudge beat', { min: -2, max: 2, step: 0.25 }, (v) => change((r) => { r[d].nudge = v; }));
  }
  $('examples').append(...EXAMPLES.map((x) => el('button', { onclick: () => {
    state.a = x.a; state.b = x.b;
    draw();
    mixNow({ style: x.style, opts: x.opts });
  } }, el('b', { textContent: x.name }), el('small', { textContent: x.note }))));
  $('bars').append(...Object.entries(LENGTHS).map(([v, t]) => el('option', { value: v, textContent: `${t} (${v} bars)` })));
  $('bars').onchange = (e) => mixNow({ style: state.recipe.style, opts: { ...keep(), bars: +e.target.value } });
  $('tlen').onchange = (e) => change((r) => { r.transitionBars = +e.target.value; });
  $('bpm').oninput = (e) => change((r) => { r.bpm = +e.target.value; });
  $('reset').onclick = () => { state.recipe = structuredClone(state.auto); refresh(); };
  $('play').onclick = () => { if (player.playing) { player.pause(); draw(); } else start(); };
  $('slot-a').onclick = () => pick(state.a);
  $('slot-b').onclick = () => pick(state.b);
  $('shuffle').onclick = anotherTake;
  $('surprise').onclick = surprise;
  $('save').onclick = save;
  $('export').onclick = exportMix;
  $('files').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };

  $('find').oninput = drawPlaylist;
  $('forget').onclick = () => {
    if (!confirm(`Remove ${state.playlist.name} from this page? Songs you added files for stay.`)) return;
    savePlaylist(state.playlist = null);
    drawSongs();
  };

  const canvas = $('timeline');
  const seek = (bar) => {
    bar = Math.max(0, Math.min(state.recipe.bars - 0.1, bar));
    if (player.playing) start(bar); else { player.bar = bar; drawTimeline(); }
  };
  canvas.onpointerdown = (e) => seek((e.offsetX / canvas.clientWidth) * state.recipe.bars);
  canvas.onkeydown = (e) => {
    const by = { ArrowRight: 4, ArrowLeft: -4 }[e.key];
    if (by) { e.preventDefault(); seek(Math.round(player.position / 4) * 4 + by); }
  };
  addEventListener('keydown', (e) => {
    if (e.code === 'Space' && state.buffers && !e.target.closest('button, input, select, summary, a')) { e.preventDefault(); $('play').click(); }
  });
  addEventListener('resize', () => state.recipe && drawTimeline());
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
  addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; $('drop').hidden = false; } });
  addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; $('drop').hidden = true; } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); depth = 0; $('drop').hidden = true; addFiles([...e.dataTransfer.files]); });
}

const keep = () => ({ bars: state.recipe.bars, transition: state.recipe.transition, transitionBars: state.recipe.transitionBars });

function drawTweaks() {
  const r = state.recipe;
  for (const b of $('styles').children) b.setAttribute('aria-checked', String(b.dataset.id === r.style));
  for (const b of $('transitions').children) b.setAttribute('aria-checked', String(b.dataset.id === r.transition));
  $('transition-row').hidden = $('tlen-row').hidden = r.style !== 'blend';
  for (const d of ['a', 'b']) {
    const s = byId(state[d]);
    $(`legend-${d}`).textContent = s.title;
    const auto = automation(r)[d];
    for (const st of STEMS) {
      const used = auto[st].some((p) => p[1] > 0);
      ui[d][st].input.value = r.levels[d][st];
      ui[d][st].input.disabled = !used;
      ui[d][st].out.textContent = used ? `${Math.round(r.levels[d][st] * 100)}%` : 'unused';
    }
    ui[d].shift.input.value = r[d].shift;
    ui[d].shift.out.textContent = shiftKey(s.key, r[d].shift).name;
    const bpm = effectiveBpm(s.bpm, r.bpm), secs = Math.max(0, s.firstBar + (r[d].start * 240) / bpm);
    ui[d].start.input.max = Math.max(0, s.energy.length - 8);
    ui[d].start.input.value = r[d].start;
    ui[d].start.out.textContent = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;
    ui[d].nudge.input.value = r[d].nudge;
    ui[d].nudge.out.textContent = r[d].nudge ? `${r[d].nudge > 0 ? '+' : ''}${r[d].nudge}` : 'none';
  }
  $('bpm').value = r.bpm;
  $('bpm-out').textContent = fmt(r.bpm);
  $('bars').value = r.bars;
  $('tlen').value = r.transitionBars;
}

const envelopes = new WeakMap();
function envelope(buffer) {
  if (envelopes.has(buffer)) return envelopes.get(buffer);
  const n = 700, d = buffer.getChannelData(0), out = new Float32Array(n), step = d.length / n;
  for (let i = 0; i < n; i++) for (let j = Math.floor(i * step), e = (i + 1) * step; j < e; j += 16) out[i] = Math.max(out[i], Math.abs(d[j]));
  envelopes.set(buffer, out);
  return out;
}

/** The two songs overprinted: what you see is what each one adds to the mix. */
function drawTimeline() {
  const c = $('timeline'), r = state.recipe;
  if (!r || !c.clientWidth) return;
  const dpr = devicePixelRatio || 1, W = c.clientWidth, H = 150;
  if (c.width !== Math.round(W * dpr)) { c.width = W * dpr; c.height = H * dpr; }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  g.fillStyle = '#bcc5be';
  for (let b = 8; b < r.bars; b += 8) g.fillRect((b / r.bars) * W, 0, 1, H);
  if (state.buffers) {
    const auto = automation(r), enter = entries(r);
    g.globalCompositeOperation = 'multiply';
    for (const [d, color, off] of [['a', '#ff5a36', -14], ['b', '#2b59ff', 14]]) {
      const envs = STEMS.map((s) => envelope(state.buffers[`${d}|${s}`]));
      g.fillStyle = color;
      const span = r.bars - enter[d] + 0.25;
      for (let x = 0; x < W; x += 3) {
        const bar = (x / W) * r.bars;
        if (bar < enter[d]) continue;
        const i = Math.min(699, Math.floor(((bar - enter[d]) / span) * 700));
        let p = 0;
        STEMS.forEach((s, k) => { p += (envs[k][i] * valueAt(auto[d][s], bar) * r.levels[d][s]) ** 2; });
        const h = Math.min(1, Math.sqrt(p) * 0.95) * (H / 2 - 16);
        if (h > 0.5) g.fillRect(x, H / 2 + off - h, 2.4, h * 2);
      }
    }
    g.globalCompositeOperation = 'source-over';
  }
  const pos = player.position;
  g.fillStyle = '#17191c';
  g.fillRect(Math.min(W - 3, (pos / r.bars) * W), 0, 3, H);
  c.setAttribute('aria-valuemax', r.bars);
  c.setAttribute('aria-valuenow', Math.floor(pos));
  c.setAttribute('aria-valuetext', `Bar ${Math.floor(pos) + 1} of ${r.bars}`);
}

/* ---------- actions ---------- */

const any = (list) => list[Math.floor(Math.random() * list.length)];

/** Same two songs, different idea: new style, transition or section. */
async function anotherTake() {
  const last = state.recipe;
  const style = any(Object.keys(STYLES).filter((s) => s !== last.style));
  const opts = { bars: last.bars, transition: any(Object.keys(TRANSITIONS)), transitionBars: any([4, 8, 16]) };
  const songs = await decks();
  const recipe = makeRecipe(songs.a, songs.b, style, opts);
  const d = any(['a', 'b']), room = songs[d].energy.length - recipe.bars;
  if (room >= 8) recipe[d].start = 8 * Math.floor((Math.random() * room) / 8);
  mixNow({ recipe });
}

function surprise() {
  const pool = state.songs.filter((s) => !s.pending);
  const own = pool.filter((s) => !s.demo);
  const from = own.length > 1 ? own : pool;
  const pairs = from.flatMap((a, i) => from.slice(i + 1).map((b) => ({ a, b, fit: matchScore(a, b) })))
    .filter((p) => !(p.a.id === state.a && p.b.id === state.b)).sort((x, y) => y.fit - x.fit);
  if (!pairs.length) return say('Add one more song and I can surprise you.');
  const p = any(pairs.slice(0, Math.max(3, Math.ceil(pairs.length / 4))));
  state.a = p.a.id;
  state.b = p.b.id;
  onPick();
  scrollTo({ top: 0, behavior: 'smooth' });
}

async function save() {
  const m = { id: crypto.randomUUID(), name: `${byId(state.a).title} × ${byId(state.b).title}`, a: state.a, b: state.b, recipe: structuredClone(state.recipe) };
  await lib.put('mixes', m);
  state.mixes.push(m);
  drawSongs();
  say('Saved. It’s at the bottom of the page.');
}

async function exportMix() {
  state.busy = true;
  drawPlay();
  say('Making your WAV…');
  try {
    const wav = toWav(await renderMix(state.buffers, state.recipe, await decks()));
    const url = URL.createObjectURL(wav);
    el('a', { href: url, download: `${byId(state.a).title} x ${byId(state.b).title}.wav`.replace(/[\\/:*?"<>|]/g, '') }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say('Your WAV is ready.');
  } catch (e) {
    console.error(e);
    say(`Couldn't make the WAV: ${e.message}`);
  }
  state.busy = false;
  drawPlay();
}

init();
