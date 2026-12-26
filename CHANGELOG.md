# Changelog

All notable changes to **3.engine** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-26

### Added
- **Cross-Layer ABI (`crates/engine-abi`, `@3engine/abi`, `crates/xtask`)**:
  - Byte-exact `#![no_std]` `#[repr(C)]` contracts verified via `offset_of!` and automated TypeScript codegen (`xtask codegen-abi` + `--check`): `InputFrameState` (`64 B`), `RenderFrameHeader` (`64 B`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B`), `AudioSpscRingBuffer` (`65,792 B`), `AudioTransferBatchBuffer` (`4,160 B`), and `AudioCommandPacket` (`32 B`).
  - Canonical shared Wasm output directory (`packages/abi/wasm/`) with automated post-build verification of fixed memory page counts, data-segment ceiling (`<= 255`), and scrubbed host build paths (`--remap-path-prefix`).
- **Simulation & Physics (`crates/engine-sim`)**:
  - 50,000-entity 2-stream cache-aligned `Chunk4` AoSoA world (`10,000` `rapier3d`/`rapier2d` rigid bodies + `40,000` `simd128` crowd/ballistic entities), 3-level `HiBitSet64`, `1.0 MiB` `FrameBumpArena`, 6-plane Gribb-Hartmann SIMD frustum culling, and Wright-phased 5-ray `parry::Bvh` acoustic obstruction/occlusion (`p50 = 2.61–2.79 ms`, `p95 = 4.14–4.16 ms` single-tick 50k step).
  - Feature matrix supporting `dim3` (default), `dim2`, `deterministic`, and function-scoped presentation `relaxed-simd` (explicit `compile_error!` when both `dim3` and `dim2` are disabled).
- **WebGPU / WebGL 2 Renderer & Asset Pipeline (`@3engine/renderer-webgpu`, `tools/asset-cooker`)**:
  - `three@0.188.0` `WebGPURenderer` with `reversedDepthBuffer`, `HalfFloatType` HDR/IBL, `CSMShadowNode`, `RenderPipeline` (Bloom -> AgX -> FXAA), 15-ALU TSL `quatRotate` over `StorageBufferAttribute` SSBO (WebGPU) and `2048 × 64` `RGBA32F DataTexture` fallback (WebGL 2), triplanar `BatchedMesh` static architecture, `AssetStreamer` LRU VRAM manager, `ZeroGcTelemetryHud`, and offline `meshoptimizer`/`toktx`/`gltfpack` asset cooker CLI (`pnpm cook:asset`).
- **3D Audio DSP (`crates/engine-audio-dsp`, `@3engine/audio-host`)**:
  - Zero-glue `#![no_std]` `AudioWorklet` Wasm DSP (`64` active + `8` click-free steal-fade SIMD voices), Cytomic Trapezoidal SVF occlusion/obstruction filters, subnormal/NaN flushing (`0.026×` silence-decay ratio), Woodworth ITD + head-shadow ILD + Top-8 32-tap MagLS HRTF, 8-line Householder FDN reverb, 5-bus priority ducking/notch, and `1.5 ms` lookahead brickwall limiter (Gate 0.4 active `p50 = 0.220 ms`, `p99 = 0.343–0.345 ms` <= `0.45 ms`).
  - CSP-safe Vite ES bundled AudioWorklet (`AUDIO_WORKLET_MODULE_URL`, zero runtime `blob:` URLs).
- **Platform, Input, UI & Runtime (`@3engine/platform-input`, `@3engine/ui-layer`, `@3engine/engine-runtime`)**:
  - Isometric `EngineRuntimeCore` supporting Mode A (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`) and Mode B (Main Thread + `4 × 4,160 B` Transferable `MessagePort` pool).
  - Coalesced pointer/keyboard controller, Gamepad radial deadzone poller, opt-in WebHID DualSense support, and Tier-1 `contain: strict` Pause UI with ARIA focus trap and zero active-gameplay DOM reflows.
- **Verification Gates & Open-Source Distribution**:
  - Interactive 50,000-entity Stress Arena (`apps/sandbox`) and dual-profile Playwright E2E gates (`hardware-gpu` and `ci-software` over production `vite preview`, 4/4 passing in both profiles; 25 Rust workspace unit/ABI tests + 46 Vitest tests).
  - Dual `Apache-2.0 OR MIT` licensing, GitHub Actions CI & GitHub Pages workflows, Dependabot, Cloudflare/Netlify COOP/COEP `_headers`, issue/PR templates, and community governance documentation.

### Fixed (Pre-Release Deep Audit Remediations)
- **Wasm `.bss` Static-Arena Bloat**: Moved `AOSOA_WORLD`, `RENDER_INSTANCES`, and `DSP_ENGINE` into genuine zero-initialized `.bss`, shrinking `engine_sim_simd128.wasm` by **`-63.1%`** (`4,973,764 B -> 1,837,786 B`; data segments **`100,000 -> 33`**), `engine_sim_relaxed.wasm` by **`-63.0%`** (`4,972,135 B -> 1,837,697 B`), and `engine_audio_dsp.wasm` by **`-58.2%`** (`120,458 B -> 50,352 B`; data segments **`612 -> 1`**).
- **Rust Soundness, Determinism & Hygiene**: Fixed `WORLD_SIM` aliasing UB, `FrameBumpArena` pointer alignment, native `SyncArena` thread safety, strict `relaxed-simd` determinism boundary (`0` relaxed ops in Rapier/Parry/acoustics), MSRV alignment (`1.90`), `glam` deduplication, all `clippy -D warnings` diagnostics, and `rustfmt` compliance.
- **Renderer, Audio, Runtime & Tooling**: Fixed WebGPU/WebGL 2 disposal leaks, `HalfFloatType` procedural IBL filterability, `ZeroGcTelemetryHud` non-finite loop safety, `AssetStreamer` abort/dedup races, Mode A graceful worker disposal, UI focus trap/rebind handling, `AudioWorklet` CSP/ABI alignment, subpath deployment (`VITE_BASE_PATH`), Playwright `docs/screenshots/` immutability, and POSIX URL resolution (`pathToFileURL`) in `tools/asset-cooker/cli.mjs`.

[0.1.0]: https://github.com/OWNER/3.engine/releases/tag/v0.1.0
