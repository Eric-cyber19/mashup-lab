import test from 'node:test';
import assert from 'node:assert/strict';
import { findEntry, parsePlaylist } from '../js/playlist.js';

const { songs } = parsePlaylist(JSON.stringify({ songs: [
  { artist: 'Artist One, Second Act', title: 'Yosemite' },
  { artist: 'Artist One', title: 'Better Days - Forever Mix' },
  { artist: 'Harper', title: 'Fade' },
  { artist: 'Solo Music, Kim', title: 'Fade - Big Room Remix' },
  { artist: 'Noise', title: 'Summer 91' },
  { artist: 'Noise', title: 'Summer 91 (Looking Back)' },
  { artist: 'Big Name, Clem', title: 'Blessings' },
  { artist: 'Big Name, Clem, Artist One', title: 'Blessings - Artist One Remix' },
  { artist: 'KUČKA', title: "Don't Go (feat. Someone)", url: 'javascript:alert(1)' },
] }));
const find = (artist, title) => findEntry({ artist, title }, songs)?.title ?? null;

test('files match the right playlist song', () => {
  assert.equal(find('Artist One & Second Act', 'Yosemite (Extended Mix)'), 'Yosemite');
  assert.equal(find('Artist One', 'Artist One - Better Days'), 'Better Days - Forever Mix');
  assert.equal(find('Solo Music', 'Fade (Big Room Remix)'), 'Fade - Big Room Remix');
  assert.equal(find('Harper', 'Fade (Extended)'), 'Fade');
  assert.equal(find('Noise', 'Summer 91 (Looking Back)'), 'Summer 91 (Looking Back)');
  assert.equal(find('Noise', 'Summer 91'), 'Summer 91');
  assert.equal(find('Big Name', 'Blessings'), 'Blessings');
  assert.equal(find('Big Name', 'Blessings (Artist One Remix)'), 'Blessings - Artist One Remix');
  assert.equal(find('Kucka', 'Don’t Go'), "Don't Go (feat. Someone)");
});

test('other songs and other versions are left alone', () => {
  assert.equal(find('Someone Else', 'Fade'), null);
  assert.equal(find('Artist One', 'Yosemite (Other Remix)'), null);
  assert.equal(find('', 'Fade'), 'Fade');
  assert.equal(find('Harper', 'Fade Away Forever'), null);
});

test('only https links are kept, and junk files are refused', () => {
  assert.equal(songs.at(-1).url, '');
  assert.throws(() => parsePlaylist('{}'));
});
