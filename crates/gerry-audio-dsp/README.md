# `gerry-audio-dsp`

`#![no_std]` zero-glue 3D spatial & psychoacoustic audio DSP engine for WebAssembly `AudioWorkletProcessor` and native Rust targets.

## Features

- `c-abi` *(default)*: Exports the raw `#[no_mangle] pub extern "C"` AudioWorklet ABI (`dsp_abi_version`, `dsp_init`, `dsp_process_quantum`, etc.). Disable for multi-crate Rust `rlib` usage via the safe `AudioDsp` struct.
- `procedural-bank` *(default)*: Synthesizes built-in procedural SFX/VO/Music/Ambience assets (`0..=7`) on `init()`. Disable for minimal `.wasm` size when uploading custom PCM/ADPCM banks only.
- `slab-mib-16`: Reduces the static `.bss` sample slab from `56 MiB` to `16 MiB` for memory-constrained mobile `lite` deployments.
- `encoder`: Exposes `encode_ima_adpcm_block_64` for offline or browser-side 4:1 IMA-ADPCM `.gab` bank compression (`@gerry-engine/audio-pack`).

## Capabilities

- `64` primary active voices + `8` `8.0 ms` click-free steal-fade lanes (`16 + 2` `F32x4` SIMD batches).
- `8_000..=192_000 Hz` sample-rate invariant processing (`128`-frame quanta).
- Woodworth spherical-head ITD (4-point cubic Lagrange FIR), Duplex-Theory ILD + cranial head-shadow shelf, and continuous $C^1$ 3-biquad minimum-phase Cytomic HRIR on the Top-8 voices.
- Cytomic trapezoidal SVF obstruction (`800–1500 Hz`) vs enclosure occlusion (`<= 500 Hz`), 5-bus + Master priority mixer with broadband ducking and `2.4 kHz` spectral carving, 8-line Jot Householder FDN stereo reverb, and BS.1770-4 Annex 2 true-peak brickwall limiter.
- Runtime `AUDIO_OP_SET_PARAM` modulation for reverb RT60 DC/HF, damping, return gain, pre-delay, ducking depth/attack/release/carve, and distance rolloff models.

## License

Dual-licensed under Apache-2.0 or MIT (`LICENSE-APACHE` / `LICENSE-MIT`).
