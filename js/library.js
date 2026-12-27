// Songs and saved mixes, kept in this browser with IndexedDB.
const open = new Promise((resolve, reject) => {
  const r = indexedDB.open('mashup-lab', 1);
  r.onupgradeneeded = () => ['songs', 'stems', 'mixes'].forEach((s) => r.result.createObjectStore(s, { keyPath: 'id' }));
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

async function run(store, mode, fn) {
  const tx = (await open).transaction(store, mode);
  const req = fn(tx.objectStore(store));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('Storage failed'));
  });
}
export const all = (store) => run(store, 'readonly', (s) => s.getAll());
export const get = (store, id) => run(store, 'readonly', (s) => s.get(id));
export const put = (store, v) => run(store, 'readwrite', (s) => s.put(v));
export const remove = (store, id) => run(store, 'readwrite', (s) => s.delete(id));

export async function decode(blob) {
  const buf = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await blob.arrayBuffer());
  const left = buf.getChannelData(0);
  return { left, right: buf.numberOfChannels > 1 ? buf.getChannelData(1) : left.slice(), duration: buf.duration };
}

/** Title and artist from ID3v2 tags, else from an "Artist - Title" file name. */
export async function readTags(file) {
  const out = {};
  const b = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33 && b[3] >= 3) {
    const sync = (o) => (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3];
    const end = Math.min(b.length, 10 + sync(6));
    for (let o = 10; o + 10 < end && b[o];) {
      const id = String.fromCharCode(...b.subarray(o, o + 4));
      const size = b[3] === 4 ? sync(o + 4) : ((b[o + 4] << 24) | (b[o + 5] << 16) | (b[o + 6] << 8) | b[o + 7]) >>> 0;
      if (id === 'TIT2' || id === 'TPE1') {
        const enc = ['iso-8859-1', 'utf-16', 'utf-16be', 'utf-8'][b[o + 10]] || 'utf-8';
        const text = new TextDecoder(enc).decode(b.subarray(o + 11, Math.min(end, o + 10 + size))).replace(/\0+$/, '').replace(/\0/g, ', ').trim();
        if (text) out[id === 'TIT2' ? 'title' : 'artist'] = text;
      }
      o += 10 + size;
    }
  }
  const base = file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/^\d+[\s.-]+/, '');
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  return { title: out.title || (m ? m[2] : base), artist: out.artist || (m ? m[1] : '') };
}
