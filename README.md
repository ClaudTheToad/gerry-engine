# 3.engine — WebGPU + Zero-Glue Wasm SIMD128 Game Engine

[![CI](https://github.com/OWNER/3.engine/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/3.engine/actions/workflows/ci.yml)
[![GitHub Pages](https://github.com/OWNER/3.engine/actions/workflows/pages.yml/badge.svg)](https://github.com/OWNER/3.engine/actions/workflows/pages.yml)
[![Release](https://img.shields.io/github/v/release/OWNER/3.engine?include_prereleases&sort=semver)](https://github.com/OWNER/3.engine/releases)
[![License: Apache-2.0 OR MIT](https://img.shields.io/badge/license-Apache--2.0%20OR%20MIT-blue.svg)](#license)
[![Rust MSRV: 1.90+](https://img.shields.io/badge/rust-1.90%2B-orange.svg)](./rust-toolchain.toml)
[![Node: >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](./.nvmrc)

High-throughput, data-oriented 3D/2D Web Game Engine built on **Rust (`>= 1.90` MSRV, `wasm32-unknown-unknown` `simd128` + verified presentation-only `relaxed-simd`)**, **Three.js `r188` (`WebGPURenderer` + TSL + WebGL 2 `RGBA32F DataTexture` fallback)**, **`#![no_std]` `AudioWorklet` 3D Psychoacoustic DSP (`8–192 kHz`)**, and **Lock-Free Cache-Aligned Shared Memory ABIs**.

> **Maintainer Note:** Before publishing your repository or fork, run `pnpm configure:repo -- --owner <owner> --repo 3.engine --email <email>` (preview first with `--dry-run`, verify afterwards with `--check`) to atomically replace all repository, badge, `CODEOWNERS`, and private security/conduct contact placeholders across the entire workspace.

---

## Visual Showcase

| WebGPU 50,000-Entity Stress Arena | WebGL 2 `RGBA32F DataTexture` Fallback | Tier-1 `contain: strict` Pause UI |
| :---: | :---: | :---: |
| ![WebGPU 50k Active Arena](docs/screenshots/sandbox-webgpu-50k-active.png) | ![WebGL 2 Fallback 50k Arena](docs/screenshots/sandbox-webgl2-fallback-50k.png) | ![Tier-1 Pause UI Overlay](docs/screenshots/sandbox-webgpu-pause-ui.png) |

---

## Architecture Overview

| Domain | Crate / Package | Key Mechanisms |
| :--- | :--- | :--- |
| **Cross-Layer ABI** | `crates/engine-abi` (`#![no_std]`)<br>`@3engine/abi` (auto-generated)<br>`crates/xtask` | Byte-exact `#[repr(C)]` contracts verified by `offset_of!` & `xtask codegen-abi --check`: `InputFrameState` (`64 B`, 64B-aligned), `RenderFrameHeader` (`64 B`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B` TRS+Quat), `StaticBoxColliderDesc` (`32 B`, `24` unified static boxes), `AudioSpscRingBuffer` (`65,792 B` with true `128 B` Apple Silicon / L2 prefetcher separation between producer and consumer lines), `AudioTransferBatchBuffer` (`4,160 B`), `AudioCommandPacket` (`32 B`), and `AudioBusId.Master = 5`. `xtask` verifies fixed memory pages, `0` imports, `<= 255` data segments, case-insensitive path scrubbing, and Code-section `relaxed-simd` opcode isolation. |
| **Simulation & Physics** | `crates/engine-sim` (`cdylib`, fixed `32 MiB` Wasm memory) | `50,000`-entity 2-stream `Chunk4` (`64 B` hot bounds + `192 B` lazy transforms) `.bss` AoSoA world, 3-level `HiBitSet64`, `1.0 MiB` `FrameBumpArena` (`0` steady-state heap allocs), `rapier3d`/`rapier2d 0.36.1` (`10,000` bodies, island sleeping, unified `StaticBoxColliderDesc` geometry) + `40,000` `simd128` crowd/ballistic entities, 6-plane Gribb-Hartmann SIMD culling (validated near/far/NaN bounds), Wright-phased 5-ray `parry::Bvh` acoustic obstruction/occlusion, and verified **`0`** `relaxed-simd` ops in `sim_step_frame`. |
| **Rendering & Shaders** | `@3engine/renderer-webgpu`<br>`tools/asset-cooker` | `three@0.188.0` `WebGPURenderer` (`reversedDepthBuffer: true`, `HalfFloatType` HDR/IBL, `CSMShadowNode`, `RenderPipeline` Bloom -> AgX -> FXAA, `?noPost=1` fallback HUD + `F3` HUD toggle), `THREE.Mesh` + `InstancedBufferGeometry` + 15-ALU TSL `quatRotate` pulling from `StorageBufferAttribute(..., 4)` SSBO (WebGPU) or `2048 × 64` `RGBA32F DataTexture` (WebGL 2, bypassing `getPBO()`), Mikkelsen triplanar normal-mapped `BatchedMesh` static arena, `AssetStreamer` LRU VRAM manager, `ZeroGcTelemetryHud`, and strict CSP (`script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'`). |
| **3D Audio DSP** | `crates/engine-audio-dsp` (`#![no_std]`, fixed `64 MiB` Wasm)<br>`@3engine/audio-host` | Zero-glue synchronous `WebAssembly.Instance(mod, {})` inside a CSP-safe bundled ES `AudioWorkletProcessor` (zero `blob:` URLs), full **`8–192 kHz`** sample-rate support, `64` active + `8` click-free steal-fade SIMD voices, 2-slot IMA-ADPCM block cache, Cytomic Trapezoidal SVF (Obstruction `800–1500 Hz` with `0.00 dB` reverb HF error vs Occlusion `<= 500 Hz`), `0` internal/output subnormals, Thiran all-pass fractional-delay Woodworth ITD + ILD + Top-8 32-tap MagLS HRTF, Jot proportional-damping 8-line Householder FDN reverb, 5-bus priority ducking/notch + `AudioBusId.Master = 5` (`0.00000` mute), and ITU-R BS.1770-4 48-tap 4× oversampled true-peak `1.5 ms` lookahead brickwall limiter (`<= -0.30 dBTP`). |
| **Platform, Input & UI** | `@3engine/platform-input`<br>`@3engine/ui-layer`<br>`@3engine/engine-runtime` | Isometric `EngineRuntimeCore` running in Dedicated Worker + `OffscreenCanvas` + SABs (**Mode A**, sole-producer SAB ownership) or Main Thread + `4 × 4,160 B` Transferable `MessagePort` pool (**Mode B**). Coalesced `PointerEvent` + `unadjustedMovement` + physical `KeyboardEvent.code` (`F3` HUD toggle, `Escape` pause) + `Gamepad` radial deadzone + opt-in `WebHID` DualSense; Tier-1 `contain: strict` HTML/CSS Pause UI (`0` `backdrop-filter`, ARIA focus trap, `0` active-gameplay DOM reflows, instant swapchain handback on resume). |

---

## Verified Footprint & Performance

Measured empirically on `rustc 1.98.1`, `Node v24.14.1`, `pnpm 10.22.0`, `Vite 8.4.6`, `Vitest 5.1.2`, and `Playwright 1.66.1` (Chromium, idle local workstation):

| Artifact / Gate | Verified Measurement |
| :--- | :--- |
| `packages/abi/wasm/engine_sim_simd128.wasm` | **`1,833,382 B` (`1.83 MB`)** raw \| `693.7 KB` gzip-9 \| **`519.6 KB`** brotli-11 \| **`33`** data segments \| `0` imports \| fixed `512` pages (`32 MiB`) \| **`0`** `relaxed_*` opcodes |
| `packages/abi/wasm/engine_sim_relaxed.wasm` | **`1,833,293 B` (`1.83 MB`)** raw \| `693.7 KB` gzip-9 \| **`519.3 KB`** brotli-11 \| **`33`** data segments \| **`25`** presentation-only `relaxed_madd` ops (**`0`** in `sim_step_frame` / Rapier / Parry / acoustics) |
| `packages/abi/wasm/engine_audio_dsp.wasm` | **`75,753 B` (`75.8 KB`)** raw \| `23.4 KB` gzip-9 \| **`19.8 KB`** brotli-11 \| **`1`** data segment \| `0` imports \| fixed `1,024` pages (`64 MiB`) \| **`0`** `relaxed_*` opcodes |
| **50,000-Entity Sim Single Tick** (`10k` Rapier + `40k` AoSoA + Cull) | **`p50 = 2.69 ms`**, **`p95 = 3.56–3.61 ms`** (`1,610` awake bodies, `25,193` visible instances, `31` buckets, `51,200 B` frame arena) |
| **Gate 0.4 — 64-Voice Occluded 3D Audio DSP** (`22,500` quanta / 60s @ 48 kHz) | Active **`p50 = 0.221–0.224 ms`**, **`p99 = 0.273–0.331 ms`** (`<= 0.45 ms` strict `bench:dsp` gate); silence-decay ratio **`0.035–0.036×`** (**`0`** internal/output subnormals across `38,728` engine float words, `0` underruns) |
| **DSP Psychoacoustic, Limiter & Codec Probes (`8–192 kHz`)** | ITU-R BS.1770-4 true-peak **`<= -0.30 dBTP`** (`0.954–0.965` at 2× overdrive) \| Obstruction reverb 4 kHz HF error **`0.00 dB`** \| `Master` mute **`0.00000`** \| 64-voice fractional-pitch IMA-ADPCM **`p50 = 0.297 ms`** (`3.18×` speedup via 2-slot block cache) |
| **Automated Verification Suites** | **`46`** Rust workspace tests (`engine-abi` 4, `engine-audio-dsp` 18, `engine-sim` 16, `xtask` 8) + `dim2` (`15`) + `deterministic` (`16`) + `dim2,deterministic` (`15`) \| **`62`** Vitest tests (7 suites) \| **`5`** Playwright E2E gates × 2 profiles (`hardware-gpu` `10.7s` & `ci-software` `vite preview` `2m22s`) |

---

## Prerequisites

- **Rust `>= 1.90`** (MSRV `1.90.0` verified in CI; tested on `1.98.1`; [`rust-toolchain.toml`](./rust-toolchain.toml) configures `stable` with `wasm32-unknown-unknown`, `rustfmt`, and `clippy`):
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
- **Optional — Native `binaryen` (`wasm-opt` on `PATH` or `WASM_OPT` env var)**: `xtask` resolves `WASM_OPT` first, then native `wasm-opt` on `PATH`, then falls back to the local JS `binaryen` package in `node_modules` (`< 15 s` native vs `~5–6 min` JS fallback). GitHub Actions CI downloads and SHA-256-verifies pinned native Binaryen `version_134.a` automatically.

---

## Workspace Commands

> **Windows PowerShell 5.1 Note:** Chain separate shell commands with `;` rather than `&&`. Cross-platform scripts (`pnpm test:e2e:ci`, `pnpm bench:dsp`) work identically across Windows PowerShell 5.1, macOS, and Linux via [`scripts/run-env.mjs`](./scripts/run-env.mjs).

```powershell
# 0. Install JS/TS workspace dependencies (required before Wasm opt, tests, or builds)
pnpm install

# 1. Regenerate & verify TypeScript ABI bindings from Rust `offset_of!`
pnpm codegen:abi
pnpm codegen:abi:check

# 2. Build & wasm-opt -O4 optimize all Wasm binaries into `packages/abi/wasm/`
#    (Required on a fresh clone before running TypeScript tests, Vite builds, or dev server)
pnpm build:wasm

# 3. Rust formatting, strict Clippy (host + wasm32 + feature matrix), tests, bench & docs
pnpm fmt:rust:check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p engine-sim --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p engine-sim --target wasm32-unknown-unknown --features relaxed-simd -- -D warnings
cargo clippy --locked -p engine-audio-dsp --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p engine-sim --no-default-features --features dim2 --all-targets -- -D warnings
cargo clippy --locked -p engine-sim --features deterministic --all-targets -- -D warnings
cargo test --locked --workspace                                             # dim3 default (46 tests)
cargo test --locked -p engine-sim --no-default-features --features dim2     # 2D Rapier/Parry (15 tests)
cargo test --locked -p engine-sim --features deterministic                  # enhanced-determinism (16 tests)
cargo test --locked -p engine-sim --no-default-features --features dim2,deterministic
cargo bench --locked -p engine-sim --no-run                                 # verify Criterion bench builds
$env:RUSTDOCFLAGS="-D warnings"; cargo doc --locked --workspace --no-deps   # Linux/macOS: RUSTDOCFLAGS="-D warnings" cargo doc ...

# 4. Full TypeScript typecheck (all 6 packages + 2 apps), Vitest suites (62 tests) & audit
pnpm typecheck
pnpm test:ts
pnpm bench:dsp                       # Strict Gate 0.4 wall-clock p99 <= 0.45 ms DSP benchmark (run on idle CPU)
pnpm audit --audit-level=high

# 5. Offline asset cooker meshoptimizer self-test (see tools/asset-cooker/README.md)
pnpm cook:asset -- --self-test

# 6. Build production Vite 8 bundles (`apps/sandbox/dist` & `apps/bench-harness/dist`)
pnpm build

# 7. Run Playwright E2E Gates (0.1 - 0.5: WebGPU, WebGL 2, ?noPost=1 HUD + F3, Mode B, AudioWorklet)
pnpm test:e2e -- --project=hardware-gpu   # Local hardware WebGPU + WebGL 2 + AudioWorklet + CDP Reflow
pnpm test:e2e:ci                          # Cross-platform CI SwiftShader profile against production `vite preview`

# 8. Configure repository owner/repo/contact placeholders before public release
pnpm configure:repo -- --dry-run --owner <owner> --repo 3.engine --email <email>
pnpm configure:repo -- --owner <owner> --repo 3.engine --email <email>
pnpm configure:repo -- --check

# 9. Native Criterion 50k simulation micro-benchmark (optional)
cargo bench -p engine-sim

# 10. Launch interactive 50,000-entity 3D Stress Arena (http://127.0.0.1:5173)
pnpm dev
```

---

## Sandbox URL Query Flags (`apps/sandbox`)

- `?preset=120hz` *(default)*, `?preset=high` (`high-60hz`), or `?preset=mobile` (`mobile-balanced`): Selects CSM shadow cascade & post-process quality tier.
- `?forceWebGL=1`: Forces `WebGLBackend` + `2048 × 64` `RGBA32F DataTexture` vertex-texture-fetch fallback.
- `?forceModeB=1`: Forces Mode B Main-Thread + `LocalBufferInputTransport` + `4 × 4,160 B` `TransferablePoolAudioTransport` (simulating non-COOP/COEP embedded portals without `SharedArrayBuffer`).
- `?forceSimd128=1`: Forces strict IEEE-754 `engine_sim_simd128.wasm` even when `relaxed-simd` is supported.
- `?noPost=1`: Disables the `RenderPipeline` post-processing stack (Bloom -> AgX -> FXAA) and renders the direct fallback HUD overlay.
- `?noHud=1`: Disables the `ZeroGcTelemetryHud` overlay (`F3` toggles HUD visibility live during gameplay).

---

## Static Hosting, Subpaths & Cross-Origin Isolation

- **Canonical Wasm directory**: `pnpm build:wasm` outputs all three binaries to `packages/abi/wasm/`. Both Vite apps copy them automatically into `dist/wasm/` during `pnpm build` (and serve them at `wasm/` in `vite dev`), avoiding duplicated committed binaries.
- **Strict CSP & Mode A (`SharedArrayBuffer`) vs Mode B (Graceful Fallback)**:
  - Cloudflare Pages and Netlify automatically pick up [`apps/sandbox/public/_headers`](./apps/sandbox/public/_headers) and [`apps/bench-harness/public/_headers`](./apps/bench-harness/public/_headers) (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, strict `Content-Security-Policy` without `blob:`/`eval`, and immutable `/assets/*` caching) to enable **Mode A** (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`).
  - Static hosts that do not permit custom COOP/COEP headers (such as standard GitHub Pages) automatically degrade to **Mode B** (isometric Main-Thread `EngineRuntimeCore` + `4 × 4,160 B` Transferable `MessagePort` pool) with zero configuration.

---

## GitHub Release & Publishing

- **One-Command Repository Configuration**: Run `pnpm configure:repo -- --owner <owner> --repo 3.engine --email <email>` (followed by `pnpm configure:repo -- --check`) to atomically configure all repository URLs, badges, `CODEOWNERS`, and private security/conduct contacts with zero residual placeholders.
- **SHA-Pinned CI & GitHub Pages**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) pins all Actions to 40-char commit SHAs, downloads SHA-256-verified Binaryen `version_134.a`, verifies Rust MSRV `1.90.0`, full `wasm32`/feature Clippy + tests + benches + rustdoc, Windows & macOS smoke matrices, `pnpm audit`, and Playwright E2E against production `vite preview`.
  - [`.github/workflows/pages.yml`](./.github/workflows/pages.yml) deploys `apps/sandbox` to GitHub Pages only after `CI` succeeds on `main`, using `actions/configure-pages` `base_path` normalization for project subpaths, org roots, and custom domains.
- **Signed Tag Releases (`v*.*.*`)**:
  - Pushing a semver tag (`git tag v0.1.0 && git push origin v0.1.0`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml), which verifies ABI parity, Rust/TS tests, builds standalone Wasm + sandbox bundles, packages `3engine-wasm-<ver>.tar.gz` and `3engine-sandbox-<ver>.tar.gz` alongside raw `.wasm` binaries and `SHA256SUMS.txt`, signs all release checksums via GitHub Artifact Attestations (`actions/attest-build-provenance`, Sigstore OIDC), and publishes the GitHub Release.
  - Downstream verification:
    ```bash
    sha256sum --check SHA256SUMS.txt
    gh attestation verify 3engine-wasm-v0.1.0.tar.gz --repo OWNER/3.engine
    ```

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
