// A playlist is a list of songs you want; files get matched to it as you add them.
// It is kept in this browser only.
const KEY = 'mashup-lab-playlist';

const plain = (s) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const FILLER = new Set(['mix', 'edit', 'version', 'radio', 'extended', 'original', 'club', 'feat', 'ft', 'featuring', 'the', 'and', 'with', 'x']);
const words = (s) => plain(s).split(' ').filter((w) => w && !FILLER.has(w));
/** The " - " separated parts of a title, without brackets or words like "extended mix". */
const parts = (title) => title.replace(/[([][^)\]]*[)\]]/g, ' ').split(/\s[-–]\s/).map((p) => words(p).join(' ') || plain(p));
const has = (text, phrase) => !!phrase && ` ${text} `.includes(` ${phrase} `);
// A remix or live take is a different recording, so it must be named on both sides.
const VERSION = ['remix', 'rework', 'mashup', 'bootleg', 'instrumental', 'acapella', 'live', 'dub'];

/** How well a file's title and artist fit a playlist entry; 0 means it is another song. */
export function matchEntry(song, entry) {
  const full = plain(`${song.artist} ${song.title}`), want = plain(entry.title);
  const [c] = parts(entry.title), mineParts = parts(song.title);
  // The name can follow the artist, as in "Artist - Name".
  if (!mineParts.includes(c)) return 0;
  const artists = entry.artist.split(/,\s*|\s+&\s+/).map(plain).filter(Boolean);
  const known = artists.filter((a) => has(full, a)).length;
  if (song.artist && !known) return 0;
  // Without an artist only a full title is safe: plenty of songs are called "Fade".
  if (!song.artist && !known && mineParts[0] !== c) return 0;
  const mine = plain(song.title);
  if (VERSION.some((v) => has(mine, v) !== has(want, v))) return 0;
  const share = (list, text) => list.filter((w) => has(text, w)).length / (list.length || 1);
  return 1 + known + share(words(entry.title), full) + share(words(song.title), plain(`${entry.artist} ${entry.title}`));
}

/** The best open entry for a file, or null when nothing fits or two fit equally well. */
export function findEntry(song, entries) {
  const ranked = entries.map((entry) => ({ entry, score: matchEntry(song, entry) })).filter((x) => x.score > 0).sort((x, y) => y.score - x.score);
  if (!ranked.length || (ranked[1] && ranked[1].score === ranked[0].score)) return null;
  return ranked[0].entry;
}

const web = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : '');

/** Check a playlist file and keep only what the page uses. */
export function parsePlaylist(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.songs) || !data.songs.length) throw new Error('No songs in that file');
  const songs = data.songs.filter((s) => s && typeof s.title === 'string' && s.title).slice(0, 2000).map((s) => ({
    title: s.title, artist: String(s.artist || ''), url: web(s.url), get: String(s.get || ''), free: !!s.free, tip: String(s.tip || ''),
  }));
  songs.forEach((s) => { s.id = plain(`${s.artist} ${s.title}`); });
  return { name: String(data.name || 'My playlist'), songs };
}

export function loadPlaylist() {
  try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; }
}
export const savePlaylist = (p) => (p ? localStorage.setItem(KEY, JSON.stringify(p)) : localStorage.removeItem(KEY));
