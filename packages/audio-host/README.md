# `@gerry-engine/audio-host`

Low-level browser & worker WebAudio/Wasm host for the `#![no_std]` `gerry-audio-dsp` 3D psychoacoustic synthesizer & mixer.

## Exports

- **`@gerry-engine/audio-host`**: `AudioEngineHost`, `EngineAudioWorkletKernel`, `SabSpscAudioTransport` (`66,048 B` SAB SPSC with `32`-entry `voice_ended_ring_packed`), `TransferablePoolAudioTransport` (`4 × 4,224 B`), `AudioPacketScratchEncoder`, `AudioBusId` (including `Master`), `BuiltinProceduralAssetId`, and `AUDIO_WORKLET_MODULE_URL`.
- **`@gerry-engine/audio-host/uploader`**: `PcmBankUploader` — lazy-loaded automatically on first PCM/IMA-ADPCM upload or `host.ensureUploader()`, streaming decoded PCM (`Float32Array` / `Int16Array`) or `IMA-ADPCM` banks via a pooled `4 × 65,600 B` transferable uploader with coalescing `freeSlab()` management.
- **`@gerry-engine/audio-host/gate`**: `runBrowserAudioWorkletGate04()` shared `OfflineAudioContext` 64-voice AudioWorklet verification harness.
- **`@gerry-engine/audio-host/worklet-entry`**: Standalone CSP-safe ESM `AudioWorkletProcessor` (`worklet-entry.js`, zero `blob:` URLs, zero chunk imports).
- **`./wasm/gerry_audio_dsp.wasm` & `./wasm/gerry_audio_dsp.lite.wasm`**: Raw C-ABI Wasm DSP binaries (`0` JS imports; `full` `64 MiB` / `56 MiB` sample slab + procedural bank, `lite` `20 MiB` / `16 MiB` mobile sample slab).

## Features

- Automatically selects **Mode A** (`SharedArrayBuffer` SPSC) when `crossOriginIsolated === true` or **Mode B** transferable `MessagePort` pool otherwise
- Accepts caller-owned `AudioContext` and `AudioNode` destination without ever closing foreign contexts on `dispose()`

## License

Dual-licensed under Apache-2.0 OR MIT. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
