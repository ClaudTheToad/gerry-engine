# 3.engine — WebGPU + Zero-Glue Wasm SIMD128 Game Engine

[![License: Apache-2.0 OR MIT](https://img.shields.io/badge/license-Apache--2.0%20OR%20MIT-blue.svg)](#license)
[![Rust MSRV: 1.90+](https://img.shields.io/badge/rust-1.90%2B-orange.svg)](./rust-toolchain.toml)
[![Node: >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](./.nvmrc)

High-throughput, data-oriented 3D/2D Web Game Engine built on **Rust (`>= 1.90` MSRV, `wasm32-unknown-unknown` `simd128` + scoped presentation `relaxed-simd`)**, **Three.js `r188` (`WebGPURenderer` + TSL + WebGL 2 `RGBA32F DataTexture` fallback)**, **`#![no_std]` `AudioWorklet` 3D Psychoacoustic DSP**, and **Lock-Free Cache-Aligned Shared Memory ABIs**.

> **Maintainer Note:** Replace the `OWNER/3.engine` placeholder in `Cargo.toml`, `package.json`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, and `.github/` with your GitHub organization or username before publishing.

---

## Visual Showcase

| WebGPU 50,000-Entity Stress Arena | WebGL 2 `RGBA32F DataTexture` Fallback | Tier-1 `contain: strict` Pause UI |
| :---: | :---: | :---: |
| ![WebGPU 50k Active Arena](docs/screenshots/sandbox-webgpu-50k-active.png) | ![WebGL 2 Fallback 50k Arena](docs/screenshots/sandbox-webgl2-fallback-50k.png) | ![Tier-1 Pause UI Overlay](docs/screenshots/sandbox-webgpu-pause-ui.png) |

---

## Architecture Overview

| Domain | Crate / Package | Key Mechanisms |
| :--- | :--- | :--- |
| **Cross-Layer ABI** | `crates/engine-abi` (`#![no_std]`)<br>`@3engine/abi` (auto-generated) | Byte-exact `#[repr(C)]` contracts verified by `offset_of!` & `xtask codegen-abi --check`: `InputFrameState` (`64 B`), `RenderFrameHeader` (`64 B`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B` TRS+Quat), `AudioSpscRingBuffer` (`65,792 B`), `AudioTransferBatchBuffer` (`4,160 B`), `AudioCommandPacket` (`32 B`). Canonical Wasm output: `packages/abi/wasm/`. |
| **Simulation & Physics** | `crates/engine-sim` (`cdylib`, fixed `32 MiB` Wasm memory) | `50,000`-entity 2-stream `Chunk4` (`64 B` hot bounds + `192 B` lazy transforms) `.bss` AoSoA world, 3-level `HiBitSet64`, `1.0 MiB` `FrameBumpArena` (`0` steady-state heap allocs), `rapier3d`/`rapier2d 0.36.1` (`10,000` bodies, island sleeping) + `40,000` `simd128` crowd/ballistic entities, 6-plane Gribb-Hartmann SIMD culling, and Wright-phased 5-ray `parry::Bvh` acoustic obstruction/occlusion. |
| **Rendering & Shaders** | `@3engine/renderer-webgpu`<br>`tools/asset-cooker` | `three@0.188.0` `WebGPURenderer` (`reversedDepthBuffer: true`, `HalfFloatType` HDR/IBL, `CSMShadowNode`, `RenderPipeline` Bloom -> AgX -> FXAA), `THREE.Mesh` + `InstancedBufferGeometry` + 15-ALU TSL `quatRotate` pulling from `StorageBufferAttribute(..., 4)` SSBO (WebGPU) or `2048 × 64` `RGBA32F DataTexture` (WebGL 2, bypassing `getPBO()`), triplanar `BatchedMesh` static arena, `AssetStreamer` LRU VRAM manager, `ZeroGcTelemetryHud`. |
| **3D Audio DSP** | `crates/engine-audio-dsp` (`#![no_std]`, fixed `64 MiB` Wasm)<br>`@3engine/audio-host` | Zero-glue synchronous `WebAssembly.Instance(mod, {})` inside a CSP-safe bundled ES `AudioWorkletProcessor` (zero `blob:` URLs), `64` active + `8` click-free steal-fade SIMD voices, Cytomic Trapezoidal SVF (Obstruction `800–1500 Hz` vs Occlusion `<= 500 Hz`), 16-sample subnormal/NaN flush, Woodworth ITD + ILD + Top-8 32-tap MagLS HRTF, 8-line Householder FDN reverb, 5-bus priority ducking/notch, `1.5 ms` lookahead brickwall limiter. |
| **Platform, Input & UI** | `@3engine/platform-input`<br>`@3engine/ui-layer`<br>`@3engine/engine-runtime` | Isometric `EngineRuntimeCore` running in Dedicated Worker + `OffscreenCanvas` + SABs (**Mode A**) or Main Thread + `4 × 4,160 B` Transferable `MessagePort` pool (**Mode B**). Coalesced `PointerEvent` + `unadjustedMovement` + physical `KeyboardEvent.code` + `Gamepad` radial deadzone + opt-in `WebHID` DualSense; Tier-1 `contain: strict` HTML/CSS Pause UI (`0` `backdrop-filter`, ARIA focus trap, `0` active-gameplay DOM reflows). |

---

## Verified Footprint & Performance

Measured empirically on `rustc 1.98.1`, `Node v24.14.1`, `pnpm 10.22.0`, `Vite 8.4.6`, and `Playwright 1.66.1` (Chromium):

| Artifact / Gate | Verified Measurement |
| :--- | :--- |
| `packages/abi/wasm/engine_sim_simd128.wasm` | **`1,837,786 B` (`1.84 MB`)** raw \| `694.5 KB` gzip-9 \| **`519.5 KB`** brotli-11 \| **`33`** data segments \| `0` imports \| fixed `512` pages (`32 MiB`) |
| `packages/abi/wasm/engine_sim_relaxed.wasm` | **`1,837,697 B` (`1.84 MB`)** raw \| `694.4 KB` gzip-9 \| **`519.8 KB`** brotli-11 \| **`33`** data segments \| presentation-only `relaxed-simd` (`0` in Rapier/Parry/acoustics) |
| `packages/abi/wasm/engine_audio_dsp.wasm` | **`50,352 B` (`50.4 KB`)** raw \| `18.1 KB` gzip-9 \| **`15.5 KB`** brotli-11 \| **`1`** data segment \| `0` imports \| fixed `1,024` pages (`64 MiB`) |
| **50,000-Entity Sim Single Tick** (`10k` Rapier + `40k` AoSoA + Cull) | **`p50 = 2.61–2.79 ms`**, **`p95 = 4.14–4.16 ms`** (`1,995` awake bodies, `22,825` visible instances) |
| **Gate 0.4 — 64-Voice Occluded 3D Audio DSP** (`22,500` quanta / 60s @ 48 kHz) | Active **`p50 = 0.220 ms`**, **`p99 = 0.343–0.345 ms`** (`<= 0.45 ms` gate); silence-decay ratio **`0.026×`** (`0` subnormals, `0` underruns) |
| **Automated Verification Suites** | **`25`** Rust workspace tests (+ `dim2` `8`, `deterministic` `9`, `dim2+deterministic` `8`) \| **`46`** Vitest tests (6 suites) \| **`4`** Playwright E2E gates × 2 profiles (`hardware-gpu` & `ci-software`) |

---

## Prerequisites

- **Rust `>= 1.90`** (tested on `1.98.1`; [`rust-toolchain.toml`](./rust-toolchain.toml) configures `stable` with `wasm32-unknown-unknown`, `rustfmt`, and `clippy`):
  ```bash
  rustup target add wasm32-unknown-unknown
  rustup component add rustfmt clippy
  ```
- **Node.js `>= 22.0.0`** (see [`.nvmrc`](./.nvmrc))
- **pnpm `10.22.0`** (`packageManager` in [`package.json`](./package.json))
- **Playwright Chromium** (for browser E2E gates):
  ```bash
  pnpm exec playwright install chromium
  ```
- **Optional — Native `binaryen` (`wasm-opt` on `PATH`)**: speeds up `pnpm build:wasm` from `~5 min` (fallback JS `binaryen` package) to `< 15 s` when `wasm-opt` is invoked natively (used automatically in GitHub Actions CI).

---

## Workspace Commands

> **Windows PowerShell 5.1 Note:** Chain separate shell commands with `;` rather than `&&`.

```powershell
# 0. Install JS/TS workspace dependencies (required before Wasm opt, tests, or builds)
pnpm install

# 1. Regenerate & verify TypeScript ABI bindings from Rust `offset_of!`
pnpm codegen:abi
pnpm codegen:abi:check

# 2. Build & wasm-opt -O4 optimize all Wasm binaries into `packages/abi/wasm/`
#    (Required on a fresh clone before running TypeScript tests, Vite builds, or dev server)
pnpm build:wasm

# 3. Rust formatting, strict Clippy, and full feature-matrix tests
pnpm fmt:rust:check
pnpm lint:rust
pnpm test:rust                                                    # dim3 default (25 tests)
cargo test -p engine-sim --no-default-features --features dim2    # 2D Rapier/Parry backend
cargo test -p engine-sim --features deterministic                 # enhanced-determinism (dim3)
cargo test -p engine-sim --no-default-features --features dim2,deterministic

# 4. Full TypeScript typecheck (all 6 packages + 2 apps) & Vitest suites (46 tests)
pnpm typecheck
pnpm test:ts

# 5. Offline asset cooker meshoptimizer self-test (see tools/asset-cooker/README.md)
pnpm cook:asset -- --self-test

# 6. Build production Vite 8 bundles (`apps/sandbox/dist` & `apps/bench-harness/dist`)
pnpm build

# 7. Run Playwright E2E Gates (0.1 - 0.5)
pnpm test:e2e -- --project=hardware-gpu   # Local hardware WebGPU + WebGL 2 + AudioWorklet + CDP Reflow
pnpm test:e2e:ci                          # CI SwiftShader profile against production `vite preview`

# 8. Native Criterion 50k simulation micro-benchmark (optional)
cargo bench -p engine-sim

# 9. Launch interactive 50,000-entity 3D Stress Arena (http://127.0.0.1:5173)
pnpm dev
```

---

## Sandbox URL Query Flags (`apps/sandbox`)

- `?preset=120hz` *(default)*, `?preset=high` (`high-60hz`), or `?preset=mobile` (`mobile-balanced`): Selects CSM shadow cascade & post-process quality tier.
- `?forceWebGL=1`: Forces `WebGLBackend` + `2048 × 64` `RGBA32F DataTexture` vertex-texture-fetch fallback.
- `?forceModeB=1`: Forces Mode B Main-Thread + `LocalBufferInputTransport` + `4 × 4,160 B` `TransferablePoolAudioTransport` (simulating non-COOP/COEP embedded portals without `SharedArrayBuffer`).
- `?forceSimd128=1`: Forces strict IEEE-754 `engine_sim_simd128.wasm` even when `relaxed-simd` is supported.
- `?noPost=1`: Disables the `RenderPipeline` post-processing stack (Bloom -> AgX -> FXAA).
- `?noHud=1`: Disables the `ZeroGcTelemetryHud` overlay.

---

## Static Hosting, Subpaths & Cross-Origin Isolation

- **Canonical Wasm directory**: `pnpm build:wasm` outputs all three binaries to `packages/abi/wasm/`. Both Vite apps copy them automatically into `dist/wasm/` during `pnpm build` (and serve them at `wasm/` in `vite dev`), avoiding duplicated committed binaries.
- **Subpath deployment (GitHub Pages)**: Both `apps/sandbox` and `apps/bench-harness` read `VITE_BASE_PATH` (default `./`). [`.github/workflows/pages.yml`](./.github/workflows/pages.yml) builds `apps/sandbox` with `VITE_BASE_PATH="/${{ github.event.repository.name }}/"` and deploys via official GitHub Pages Actions.
- **Mode A (`SharedArrayBuffer`) vs Mode B (Graceful Fallback)**:
  - Cloudflare Pages and Netlify automatically pick up [`apps/sandbox/public/_headers`](./apps/sandbox/public/_headers) (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`) to enable **Mode A** (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`).
  - Static hosts that do not permit custom COOP/COEP headers (such as standard GitHub Pages) automatically degrade to **Mode B** (isometric Main-Thread `EngineRuntimeCore` + `4 × 4,160 B` Transferable `MessagePort` pool) with zero configuration.

---

## Community & Governance

- [Contributing Guide](./CONTRIBUTING.md)
- [Security Policy](./SECURITY.md)
- [Code of Conduct](./CODE_OF_CONDUCT.md)
- [Changelog](./CHANGELOG.md)
- [Offline Asset Cooker Documentation](./tools/asset-cooker/README.md)

## License

Dual-licensed under either:

- [Apache License, Version 2.0](./LICENSE-APACHE)
- [MIT License](./LICENSE-MIT)

at your option.
