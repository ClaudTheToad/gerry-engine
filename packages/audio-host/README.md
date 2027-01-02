# `@gerry-engine/audio-host`

Low-level browser & worker WebAudio/Wasm host for the `#![no_std]` `gerry-audio-dsp` 3D psychoacoustic synthesizer & mixer (`v0.6.6`, Audio ABI `0x0004_0000`).

## Exports

- **`@gerry-engine/audio-host`**: Full host barrel (`AudioEngineHost`, `EngineAudioWorkletKernel`, `SabSpscAudioTransport` `66,048 B` SAB SPSC with `128 B`-isolated `SpscHostControlLine` + `32`-entry `voice_ended_ring_packed`, `TransferablePoolAudioTransport` `4 × 4,224 B`, `AudioPacketScratchEncoder` with `Q2.14` gain / `Q4.12` pitch / `setVoiceExt`, `AudioBusId` including `Master`, `BuiltinProceduralAssetId`, and `AUDIO_WORKLET_MODULE_URL`).
- **`@gerry-engine/audio-host/host`**: Slim host entry (`AudioEngineHost` + default worklet/Wasm URL configuration) without bundling browser Gate 0.4 test harness helpers.
- **`@gerry-engine/audio-host/uploader`**: `PcmBankUploader` — lazy-loaded automatically on first PCM/IMA-ADPCM upload or `host.ensureUploader()`, streaming decoded PCM (`Float32Array` / `Int16Array`) or `IMA-ADPCM` banks via a pooled `4 × 65,600 B` transferable uploader with coalescing `freeSlab()` management.
- **`@gerry-engine/audio-host/gate`**: `runBrowserAudioWorkletGate04()` shared `OfflineAudioContext` 64-voice AudioWorklet verification harness.
- **`@gerry-engine/audio-host/worklet-entry`**: Standalone CSP-safe ESM `AudioWorkletProcessor` (`worklet-entry.js`, zero `blob:` URLs, zero chunk imports).
- **`./wasm/gerry_audio_dsp.wasm` & `./wasm/gerry_audio_dsp.lite.wasm`**: Raw C-ABI Wasm DSP binaries (`0` JS imports; `full` `64 MiB` / `56 MiB` sample slab + procedural bank, `lite` `20 MiB` / `16 MiB` mobile sample slab, FDN silence fast-path).

## Features

- Automatically selects **Mode A** (`SharedArrayBuffer` SPSC) when `crossOriginIsolated === true` or **Mode B** transferable `MessagePort` pool otherwise
- Accepts caller-owned `AudioContext` and `AudioNode` destination without ever closing foreign contexts on `dispose()`

## License

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
