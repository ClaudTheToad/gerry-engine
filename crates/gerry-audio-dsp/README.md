# `gerry-audio-dsp`

`#![no_std]` zero-glue 3D spatial & psychoacoustic audio DSP engine (`v0.6.1`) for WebAssembly `AudioWorkletProcessor` and native Rust targets (via `AudioDsp` or the raw C-ABI).

## Features

- `c-abi` *(default)*: Exports the raw `#[no_mangle] pub extern "C"` AudioWorklet ABI (`dsp_abi_version`, `dsp_init`, `dsp_process_quantum`, etc.). Disable for multi-crate Rust `rlib` usage via the safe `AudioDsp` struct.
- `procedural-bank` *(default)*: Synthesizes built-in procedural SFX/VO/Music/Ambience assets (`0..=7`) on `init()`. Disable for minimal `.wasm` size when uploading custom PCM/ADPCM banks only.
- `slab-mib-16`: Reduces the static `.bss` sample slab from `56 MiB` to `16 MiB` (`20 MiB` total fixed memory) for memory-constrained mobile `lite` deployments.
- `encoder`: Exposes `encode_ima_adpcm_block_64` for offline or browser-side 4:1 IMA-ADPCM `.gab` bank compression (`@gerry-engine/audio-pack`).

## Capabilities

- `64` primary active voices + `8` `8.0 ms` click-free steal-fade lanes (`16 + 2` `F32x4` SIMD batches).
- `8_000..=192_000 Hz` sample-rate invariant processing (`128`-frame quanta).
- Woodworth spherical-head ITD (4-point cubic Lagrange FIR), Duplex-Theory ILD + cranial head-shadow shelf, and continuous $C^1$ 3-biquad minimum-phase Cytomic HRIR on the Top-8 voices.
- Cytomic trapezoidal SVF obstruction (`800–1500 Hz`) vs enclosure occlusion (`<= 500 Hz`), 5-bus + Master priority mixer with broadband ducking and `2.4 kHz` spectral carving, 8-line Jot Householder FDN stereo reverb, and BS.1770-4 Annex 2 true-peak brickwall limiter.
- Runtime `AUDIO_OP_SET_PARAM` modulation for reverb RT60 DC/HF, damping, return gain, pre-delay, ducking depth/attack/release/carve, per-bus Cytomic LPF (`40..20,000 Hz`), and distance rolloff models.

## License

Licensed under `CC-BY-4.0` ([Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/)). See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
