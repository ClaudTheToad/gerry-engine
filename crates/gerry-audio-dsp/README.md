# `gerry-audio-dsp`

`#![no_std]` zero-glue 3D spatial & psychoacoustic audio DSP engine (`v0.6.6`, Audio ABI `0x0004_0000`) for WebAssembly `AudioWorkletProcessor` and native Rust targets (via `AudioDsp` or the raw C-ABI).

## Features

- `c-abi` *(default)*: Exports the raw `#[no_mangle] pub extern "C"` AudioWorklet ABI (`dsp_abi_version`, `dsp_query_caps`, `dsp_init`, `dsp_process_quantum`, etc.). Disable for multi-crate Rust `rlib` usage via the safe `AudioDsp` struct.
- `procedural-bank` *(default)*: Synthesizes built-in procedural SFX/VO/Music assets (`0..=7`) on `init()`. Disable for minimal `.wasm` size when uploading custom PCM/ADPCM banks only.
- `slab-mib-16`: Reduces the static `.bss` sample slab from `56 MiB` to `16 MiB` (`20 MiB` total fixed memory) for memory-constrained mobile `lite` deployments.
- `encoder`: Exposes `encode_ima_adpcm_block_64` for offline or browser-side 4:1 IMA-ADPCM `.gab` bank compression (`@gerry-engine/audio-pack`).

## Capabilities

- ABI v4 (`0x0004_0000`) with `DSP_ABI_LAYOUT_HASH`, `dsp_query_caps()`, `Q2.14` gain (`+12 dB` headroom), `Q4.12` pitch (`0.42`-cent precision), and `AUDIO_OP_SET_VOICE_EXT` (`9`: start frame offset, Doppler velocity `vel_cm_s`, directional cones, and `5` FDN room presets).
- `64` primary active voices + `8` `8.0 ms` click-free steal-fade lanes (`16 + 2` `F32x4` SIMD batches).
- `8_000..=192_000 Hz` sample-rate invariant processing (`128`-frame quanta).
- Woodworth spherical-head ITD (4-point cubic Lagrange FIR), Duplex-Theory ILD + cranial head-shadow shelf, and continuous $C^1$ 3-biquad minimum-phase Cytomic HRIR on the Top-8 voices.
- Cytomic trapezoidal SVF obstruction (`800–1500 Hz`) vs enclosure occlusion (`<= 500 Hz`), 5-bus + Master priority mixer with broadband ducking and `2.4 kHz` spectral carving, 8-line Jot Householder FDN stereo reverb with automatic silence fast-path (`reverb_active_flag`), and BS.1770-4 Annex 2 true-peak brickwall limiter.
- Runtime `AUDIO_OP_SET_PARAM` modulation for reverb RT60 DC/HF, damping, return gain, pre-delay, ducking depth/attack/release/carve, per-bus Cytomic LPF (`40..20,000 Hz`), and distance rolloff models.

## License

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
