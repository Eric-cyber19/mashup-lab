# Mashup Lab

Pick two songs and hear them mixed: the vocals of one over the beat of the other, singers trading lines, or a DJ-style transition. It matches tempo and key, chooses where to come in, and arranges the mix. Everything can be adjusted afterwards.

It runs entirely in the browser. Your music is never uploaded.

## Use it

1. Tap one of the examples, or add your own music files (MP3, WAV, FLAC, M4A).
2. Tap two songs. Once one is picked, the rest are ranked by how well they should fit.
3. Press play, or **Try another take** for a different idea.
4. Open **Tweak it** for part volumes, key, start point, speed and transition length. Save the mix or download it as a WAV.

The first time you use a song, it is separated into vocals, drums, bass and melody on your device. That needs a one-time 181 MB model download, and is much faster in a browser with WebGPU, such as current Chrome or Edge. Songs you have already used load quickly after that.

Songs on streaming services can't be loaded, because their audio is copy-protected. Use files you own, and check you have the rights before sharing a mix.

### Bring a playlist

Drop a `.json` file on the page to show a playlist under your songs. Files you add are matched to it by title and artist. The list is kept in your browser only.

```json
{ "name": "House", "songs": [{ "title": "Song", "artist": "Artist", "url": "https://…", "get": "Buy, £2", "free": false }] }
```

## Run it locally

No build step and nothing to install beyond Node.

```
npm start    # http://localhost:5173
npm test
```

## How it works

| File | What it does |
| --- | --- |
| `js/dsp.js` | Tempo, beat grid, bar line and key detection; time-stretching locked to the beat |
| `js/arrange.js` | Match scores, section picking, mix styles and transitions |
| `js/engine.js` | Web Audio playback and WAV export from the same graph |
| `js/separate.js`, `js/stems.worker.js` | Vocal and instrument separation with Demucs |
| `js/library.js` | Songs and mixes stored in this browser |
| `js/playlist.js` | Reads a playlist and matches added files to it |
| `js/demo.js` | The built-in tracks, synthesised in code |

Tempo detection assumes a steady beat, which suits house, techno and most pop. For live drummers, use **Nudge beat** to correct the timing.

## Credits

- [Demucs](https://github.com/facebookresearch/demucs) by Meta (MIT), using the [demucs-web](https://github.com/timcsy/demucs-web) ONNX conversion (MIT, see `vendor/demucs/LICENSE`)
- [ONNX Runtime Web](https://onnxruntime.ai) (MIT)
- [Archivo](https://fonts.google.com/specimen/Archivo) typeface (OFL)
