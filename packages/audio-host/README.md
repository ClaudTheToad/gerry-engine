# `@gerry-engine/audio-host`

Low-level browser & worker WebAudio/Wasm host for the `#![no_std]` `gerry-audio-dsp` 3D psychoacoustic synthesizer & mixer.

## Features

- Zero-glue raw C-ABI Wasm DSP engine (`0` JS imports, fixed `64 MiB` `full` / `20 MiB` `lite` linear memory)
- **Mode A** (`crossOriginIsolated === true`): Lock-free `66,048 B` `SharedArrayBuffer` SPSC ring buffer (`0` allocations on render thread)
- **Mode B** (`crossOriginIsolated === false`): Zero-GC `4 × 4,224 B` transferable `ArrayBuffer` ping-pong pool with quiet-frame telemetry heartbeats
- Standard multi-entry ESM build (`dist/index.js` + `dist/worklet-entry.js` + `.wasm` resolved via `import.meta.url`) — works directly in Vite, Webpack, Rollup, esbuild, and zero-build CDNs
- Accepts caller-owned `AudioContext` and `AudioNode` destination without ever closing foreign contexts on `dispose()`

## License

Dual-licensed under Apache-2.0 OR MIT. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
