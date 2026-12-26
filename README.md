# 3.engine — WebGPU + Zero-Glue Wasm SIMD128 Game Engine

[![CI](https://github.com/OWNER/3.engine/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/3.engine/actions/workflows/ci.yml)
[![GitHub Pages](https://github.com/OWNER/3.engine/actions/workflows/pages.yml/badge.svg)](https://github.com/OWNER/3.engine/actions/workflows/pages.yml)
[![Live Demo](https://img.shields.io/badge/demo-GitHub%20Pages-0ea5e9.svg)](https://OWNER.github.io/3.engine/)
[![Release](https://img.shields.io/github/v/release/OWNER/3.engine?include_prereleases&sort=semver)](https://github.com/OWNER/3.engine/releases)
[![License: Apache-2.0 OR MIT](https://img.shields.io/badge/license-Apache--2.0%20OR%20MIT-blue.svg)](#license)
[![Rust MSRV: 1.90+](https://img.shields.io/badge/rust-1.90%2B-orange.svg)](./rust-toolchain.toml)
[![Node: ^22.22.2 | ^24.15.0 | >=26](https://img.shields.io/badge/node-%5E22.22.2%20%7C%20%5E24.15.0%20%7C%20%3E%3D26-brightgreen.svg)](./.nvmrc)

High-throughput, data-oriented 3D/2D Web Game Engine built on **Rust (`>= 1.90` MSRV, `wasm32-unknown-unknown` `simd128` + call-graph-verified presentation-only `relaxed-simd`)**, **Three.js `r188` (`WebGPURenderer` + TSL + WebGL 2 `RGBA32F DataTexture` fallback)**, **`#![no_std]` `AudioWorklet` 3D Psychoacoustic DSP (`8–192 kHz`)**, and **Lock-Free Cache-Aligned Shared Memory ABIs**.

**Live Demo (GitHub Pages — Mode B):** [https://OWNER.github.io/3.engine/](https://OWNER.github.io/3.engine/)

> **Maintainer Note:** Before publishing your repository or fork, run `pnpm configure:repo --owner <owner> --repo 3.engine --email <email>` (preview first with `--dry-run`, verify afterwards with `--check`, and optionally pass `--codeowners @<org>/<team>`, `--security-email`, or `--conduct-email`) to atomically replace all repository, Live Demo, badge, `CODEOWNERS`, and private security/conduct contact placeholders across the entire workspace.

---

## Visual Showcase

| WebGPU 50,000-Entity Stress Arena | WebGL 2 `RGBA32F DataTexture` Fallback | Tier-1 `contain: strict` Pause UI |
| :---: | :---: | :---: |
| ![WebGPU 50k Active Arena](docs/screenshots/sandbox-webgpu-50k-active.png) | ![WebGL 2 Fallback 50k Arena](docs/screenshots/sandbox-webgl2-fallback-50k.png) | ![Tier-1 Pause UI Overlay](docs/screenshots/sandbox-webgpu-pause-ui.png) |

---

## Architecture Overview

| Domain | Crate / Package | Key Mechanisms |
| :--- | :--- | :--- |
| **Cross-Layer ABI** | `crates/engine-abi` (`#![no_std]`)<br>`@3engine/abi` (auto-generated)<br>`crates/xtask` | Byte-exact `#[repr(C)]` contracts verified by `offset_of!` & `xtask codegen-abi --check`: `InputFrameState` (`64 B`, 64B-aligned), `RenderFrameHeader` (`64 B`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B` TRS+Quat), `StaticBoxColliderDesc` (`32 B`, `24` unified static boxes), `AudioSpscRingBuffer` (`65,920 B`, `128 B`-aligned with Apple Silicon / L2 prefetcher isolation and a dedicated `128 B`-isolated `SpscHostControlLine` placing atomic `host_flags` / `AUDIO_HOST_FLAG_SUSPENDED` at offset `256`), `AudioTransferBatchBuffer` (`4,160 B`), `bytemuck::Pod` `AudioCommandPacket` (`32 B`), `AudioBusId.Master = 5`, generated bitfield unpack helpers, and `supportsWasmSimd128()` / `supportsWasmRelaxedSimd()` runtime probes. `xtask` runs two-pass `wasm-opt -O3` (bounded inline caps → `max_fn = 78.6 KiB`, down `4.64×`) + post-opt `name`-verified Section 3/8/9 (`Start`/`Element`/`call_indirect`) call-graph `relaxed-simd` isolation + zero-optimization metadata stripping (`0` `name`/`producers`/`target_features` custom sections), non-shared 32-bit memory & `0`-import checks, `.data` caps (`<= 128 KiB` sim / `<= 64 KiB` DSP) + `<= 255` segments, and case-insensitive path scrubbing. All workspace crates set `publish = false` for `0.1.0`. |
| **Simulation & Physics** | `crates/engine-sim` (`cdylib`, fixed `32 MiB` Wasm memory) | `50,000`-entity 2-stream `Chunk4` (`64 B` hot bounds + `192 B` lazy transforms) `.bss` AoSoA world, 3-level `HiBitSet64`, `256 KiB` `FrameBumpArena` (`0` steady-state heap allocs), `rapier3d`/`rapier2d 0.36.1` (`10,000` bodies, zero tick-0 pillar/target interpenetration in both `dim3` & `dim2`, `just_slept` post-sleep zero-jitter interpolation, single-allocation `init_stress_world()`, `dim2` projectile parity, `glam/libm`+`glam/scalar-math` in `deterministic`) + `40,000` `simd128` crowd/ballistic entities, Lengyel orthonormal rigid-inverse 6-plane Gribb-Hartmann SIMD culling, interpolated 60 Hz gamepad look (`prev_yaw_rad`/`prev_pitch_rad` shortest-angle slerp on 120/240 Hz displays), `leaf_id`-filtered 5-ray `parry::Bvh` acoustics with `reserve_listener_slots()` ordering, `NaN`/`Inf` API guards, and verified **`0`** `relaxed-simd` ops in physics/acoustics/simulation. |
| **Rendering & Shaders** | `@3engine/renderer-webgpu`<br>`tools/asset-cooker` | `three@0.188.0` `WebGPURenderer` (`reversedDepthBuffer: true`, `HalfFloatType` HDR/IBL, `CSMShadowNode` with bidirectional resize `far` + `-0.0001` bias + cascade `fade`, `RenderPipeline` Bloom -> AgX -> FXAA over depthless `rtt` target, genuine `?noPost=1` direct swapchain + MSAA fallback HUD + `F3` toggle, `onDeviceLost`/`onContextRestored` recovery hooks), `THREE.Mesh` + `InstancedBufferGeometry` + 15-ALU TSL `quatRotate` over `StorageBufferAttribute(..., 4)` SSBO (WebGPU) or `2048 × 64` `RGBA32F DataTexture` (WebGL 2, with `isDefaultTexture` + PBO-unbind guards), Mikkelsen triplanar normal-mapped `BatchedMesh` static arena, standalone `CspSafeKTX2Loader` (`basis-transcoder.worker.ts`, zero `blob:` workers, zero dead `basis_transcoder-*.js` emission) + zero-`blob:` GLB `createImageBitmap` image decoder (`registerCspSafeGlbImagePlugin`) + `AssetStreamer` LRU VRAM manager, `ZeroGcTelemetryHud`, and strict document/engine-worker CSP (`script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self'; worker-src 'self'`) paired with an isolated Basis worker CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`). |
| **3D Audio DSP** | `crates/engine-audio-dsp` (`#![no_std]`, fixed `64 MiB` Wasm)<br>`@3engine/audio-host` | Zero-glue synchronous `WebAssembly.Instance(mod, {})` inside a CSP-safe bundled ES `AudioWorkletProcessor` (zero `blob:` URLs, authoritative `sampleRate` priority, full `SHUTDOWN` port teardown), full **`8–192 kHz`** sample-rate support with Hann-weighted multi-tap pre-decimation anti-aliasing, `64` active + `8` click-free steal-fade SIMD voices with occluded 3D EOF tail drain (`0` zombie tail), 2-slot IMA-ADPCM block cache, Cytomic Trapezoidal SVF (Obstruction `800–1500 Hz` with `0.00 dB` reverb HF error vs Occlusion `<= 500 Hz`), `0` internal/output subnormals, zero-state 4-point centered cubic Lagrange FIR Woodworth ITD + ILD + continuous elevation-smooth O(1) 3-biquad minimum-phase Cytomic MagLS HRTF (`<= 0.02 dB` LF spread across `8–192 kHz`, azimuth-neutral zenith), Jot proportional-damping 8-line Householder FDN reverb with cubic Lagrange modulated lines & sample-interpolated per-bus sends, 5-bus priority ducking/notch + `AudioBusId.Master = 5` (`0.00000` mute) with SR-invariant `10 ms` exponential faders, adaptive ITU-R BS.1770-4 Annex 2 true-peak `1.5 ms` lookahead brickwall limiter (`4×`/`2×`/`1×` oversampling, `<= -0.30 dBTP`), strict single-writer Mode A `AUDIO_HOST_FLAG_SUSPENDED` + `StopVoice`-coalescing `SuspendedStateCoalescer`, zero-alloc 512-packet Mode B burst queue, `32`-slot latched `stream_refill_mask`, `onProcessorError`, and ping-pong guarded `PcmBankUploader` streaming refills. |
| **Platform, Input & UI** | `@3engine/platform-input`<br>`@3engine/ui-layer`<br>`@3engine/engine-runtime` | Isometric `EngineRuntimeCore` running in Dedicated Worker + `OffscreenCanvas` + SABs (**Mode A**, `105.8 kB` Main-Thread bundle via lazy Mode B `runtime-core` dynamic import, `initTimeoutMs`, post-READY crash teardown & idempotent `dispose()`, `pageshow` BFCache recovery, sole-producer SAB ownership) or Main Thread + `4 × 4,160 B` Transferable `MessagePort` pool (**Mode B**). `supportsWasmSimd128()` fail-fast + single-fetch `instantiateSimWasm()`, multi-device ref-counted input masks + canonical `> 0.45` L2/R2 trigger gating + unlocked drag pointer capture + `focus`/`blur` gamepad gating, coalesced `PointerEvent` + `unadjustedMovement` + configurable mouse sensitivity / invert-Y + physical `KeyboardEvent.code` (`F3` HUD toggle, `Escape` pause) + opt-in `WebHID` DualSense; WCAG 2.1 AA Tier-1 `contain: strict` 2-column 720p Pause UI with constructable `CSSStyleSheet` (`adoptedStyleSheets`, zero `<style>` tags), `Master` + 5-bus mixer sliders, `prefers-reduced-motion`, Chromium 130+ ARIA focus restoration, `0` `backdrop-filter`, and `0` active-gameplay DOM reflows. |

---

## Verified Footprint & Performance

Measured empirically on `rustc 1.98.1`, `pnpm 10.22.0` (targeting `Node ^22.22.2 || ^24.15.0 || >=26.0.0`, [`.nvmrc`](./.nvmrc) `22.22.2`), `Vite 8.4.6`, `Vitest 5.1.2`, and `Playwright 1.66.1` (Chromium, idle local workstation):

| Artifact / Gate | Verified Measurement |
| :--- | :--- |
| `packages/abi/wasm/engine_sim_simd128.wasm` | **`1,820,581 B` (`1.82 MB`)** raw \| `680.5 KB` (`664.5 KiB`) gzip-9 \| **`509.2 KB` (`497.3 KiB`)** brotli-11 \| **`37`** data segments (`66,007 B`) \| **`max_fn = 78.6 KiB`** (`78,602 B`, down `4.64×`) \| `0` imports \| `0` custom metadata sections \| fixed `512` pages (`32 MiB`) \| **`0`** `relaxed_*` ops |
| `packages/abi/wasm/engine_sim_relaxed.wasm` | **`1,825,381 B` (`1.83 MB`)** raw \| `680.6 KB` (`664.6 KiB`) gzip-9 \| **`509.1 KB` (`497.1 KiB`)** brotli-11 \| **`37`** data segments (`66,007 B`) \| **`max_fn = 78.6 KiB`** \| `0` custom metadata sections \| **`1`** post-opt `name`-verified presentation-culling function (**`313`** FMA ops; **`0`** in physics/acoustics/simulation/table via Section 3/8/9 call-graph verifier) |
| `packages/abi/wasm/engine_audio_dsp.wasm` | **`117,444 B` (`117.4 KB`)** raw \| `29.2 KB` (`28.5 KiB`) gzip-9 \| **`23.4 KB` (`22.9 KiB`)** brotli-11 \| **`1`** data segment (`1,802 B`) \| `0` imports \| `0` custom metadata sections \| fixed `1,024` pages (`64 MiB`) \| **`0`** `relaxed_*` ops |
| **Production Main-Thread Bundle (`apps/sandbox`)** | `assets/index-*.js` = **`105.8 kB` (`29.2 kB` gzip-9)** in Mode A (down **92%** via lazy Mode B `runtime-core` split, **`0`** dead `basis_transcoder-*.js` duplicates, static `favicon.svg`) \| strict document/engine-worker CSP (`script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self'; worker-src 'self'`) + isolated Basis worker CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`) + zero-`blob:` GLB `createImageBitmap` decoder |
| **Native Criterion 50k Release Bench (`sim_gate_02`)** | `full_60hz_sim_tick_and_cull_50k` = **`223.8 µs`** (`[220.7, 226.7 µs]`), `even_120hz_cull_and_nlerp_only_50k` = **`168.6 µs`** (`[166.4, 171.1 µs]`), `256 KiB` `FrameBumpArena` |
| **Gate 0.4 — 64-Voice Occluded 3D Audio DSP** (`22,500` quanta / 60s @ 48 kHz, strict `bench:dsp`) | Active **`median = 0.237 ms`**, **`p95 = 0.332 ms`**, **`p99 = 0.356 ms`** (`13.3%` of `2.667 ms` budget, `<= 0.45 ms` strict gate); silence-decay ratio **`0.036×`** (**`0`** internal/output subnormals, **`0`** underruns/drops, `peak = 0.48340`) |
| **DSP Psychoacoustic, Limiter & Codec Probes (`8–192 kHz`)** | Continuous 3-biquad Cytomic HRTF **`<= 0.02 dB`** LF spread & azimuth-neutral zenith \| 4-point cubic Lagrange FIR ITD \| Hann-weighted pre-decimation anti-aliasing \| adaptive BS.1770-4 Annex 2 true-peak (`4×`/`2×`/`1×`, **`<= -0.30 dBTP`**) \| SR-invariant `10 ms` exponential faders \| Obstruction reverb 4 kHz HF error **`0.00 dB`** \| `Master` mute **`0.00000`** \| `32`-slot latched streaming refills |
| **Automated Verification Suites** | **`69`** Rust workspace tests (`engine-abi` 4, `engine-audio-dsp` 34, `engine-sim` 20, `xtask` 11) + `dim2` (`20`) + `deterministic` (`20`) + `dim2,deterministic` (`20`) \| **`105`** Vitest tests across **`10`** suites (incl. `tools/tests/asset-cooker-vite-plugin.test.ts`, `packages/audio-host/tests/audio-host-lifecycle.test.ts`, `scripts/tests/repo-scripts.test.ts` + `tsconfig.test.json` covering `playwright.config.ts` & `vitest.config.ts`) \| **`9`** Playwright E2E gates × 2 profiles (`hardware-gpu` `16.4 s` & `ci-software` `vite preview` `3m37s`, incl. strict-CSP KTX2/GLB, true `crossOriginIsolated === false` Mode B, `/3.engine/` subpath & `@3engine/bench-harness`, `0` console/page/CSP/404 errors) |

---

## Prerequisites

- **Rust `>= 1.90`** (MSRV `1.90.0` verified in CI with explicit `RUSTUP_TOOLCHAIN=1.90.0`; tested on `1.98.1`; [`rust-toolchain.toml`](./rust-toolchain.toml) configures `stable` with `wasm32-unknown-unknown`, `rustfmt`, and `clippy`):
  ```bash
  rustup target add wasm32-unknown-unknown
  rustup component add rustfmt clippy
  ```
- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (see [`.nvmrc`](./.nvmrc) = `22.22.2` and `engines.node` in [`package.json`](./package.json))
- **pnpm `10.22.0`** (`packageManager` in [`package.json`](./package.json); [`pnpm-workspace.yaml`](./pnpm-workspace.yaml) sets `onlyBuiltDependencies: []`)
- **Playwright Chromium** (for browser E2E gates):
  ```bash
  pnpm exec playwright install chromium
  ```
- **Optional — Native `binaryen` (`wasm-opt` on `PATH` or `WASM_OPT` env var)**: `xtask` resolves `WASM_OPT` first, then native `wasm-opt` on `PATH`, then falls back to the local JS `binaryen` package in `node_modules` (`< 15 s` native vs `~6–7 min` JS fallback). GitHub Actions CI downloads and SHA-256-verifies pinned native Binaryen `version_134.a` automatically.

---

## Workspace Commands

> **Windows PowerShell 5.1 Note:** Chain separate shell commands with `;` rather than `&&`. Cross-platform scripts (`pnpm test:e2e:ci`, `pnpm bench:dsp`) work identically across Windows PowerShell 5.1, cmd.exe, macOS, and Linux via [`scripts/run-env.mjs`](./scripts/run-env.mjs). With pnpm 10, pass script flags directly after the script name without an npm-style `--` separator.

```powershell
# 0. Install JS/TS workspace dependencies (required before Wasm opt, tests, or builds)
pnpm install

# 1. Regenerate & verify TypeScript ABI bindings from Rust `offset_of!`
pnpm codegen:abi
pnpm codegen:abi:check

# 2. Build & two-pass wasm-opt -O3 optimize + metadata-strip all Wasm binaries into `packages/abi/wasm/`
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
cargo clippy --locked -p engine-sim --no-default-features --features dim2,deterministic --all-targets -- -D warnings
cargo test --locked --workspace                                             # dim3 default (69 tests)
cargo test --locked -p engine-sim --no-default-features --features dim2     # 2D Rapier/Parry (20 tests)
cargo test --locked -p engine-sim --features deterministic                  # enhanced-determinism (20 tests)
cargo test --locked -p engine-sim --no-default-features --features dim2,deterministic
cargo bench --locked -p engine-sim --no-run                                 # verify Criterion bench builds
$env:RUSTDOCFLAGS="-D warnings"; cargo doc --locked --workspace --no-deps   # Linux/macOS: RUSTDOCFLAGS="-D warnings" cargo doc ...

# 4. Full TypeScript typecheck (6 packages + 2 apps + tsconfig.test.json), Vitest suites (105 tests) & audit
pnpm typecheck
pnpm test:ts
pnpm bench:dsp                       # Strict Gate 0.4 wall-clock p99 <= 0.45 ms DSP benchmark (run on idle CPU)
pnpm audit --audit-level=high

# 5. Offline asset cooker meshoptimizer self-test (see tools/asset-cooker/README.md)
pnpm cook:asset --self-test

# 6. Build production Vite 8 bundles (`apps/sandbox/dist` & `apps/bench-harness/dist`)
pnpm build

# 7. Run Playwright E2E Gates (9/9: WebGPU, WebGL 2, ?noPost=1 HUD + F3, KTX2/GLB CSP, Mode B, non-COOP/COEP, /3.engine/ subpath, AudioWorklet, Resize)
pnpm test:e2e --project=hardware-gpu      # Local hardware WebGPU + WebGL 2 + AudioWorklet + CDP Reflow
pnpm test:e2e:ci                          # Cross-platform CI SwiftShader profile against production `vite preview`

# 8. Configure repository owner/repo/contact placeholders before public release
pnpm configure:repo --dry-run --owner <owner> --repo 3.engine --email <email>
pnpm configure:repo --owner <owner> --repo 3.engine --email <email>
pnpm configure:repo --check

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
- `?noPost=1`: Skips `EnginePostPipeline` (Bloom & FXAA) and renders directly to the swapchain with MSAA and the fallback `ZeroGcTelemetryHud` pass.
- `?noHud=1`: Disables the `ZeroGcTelemetryHud` overlay (`F3` toggles HUD visibility live during gameplay).
- `?noBoot=1`: Skips automatic 50k engine boot while exposing `window.__RUN_AUDIO_GATE_04__` for isolated Chromium AudioWorklet Gate 0.4 verification.

---

## Static Hosting, Subpaths & Cross-Origin Isolation

- **Canonical Wasm directory**: `pnpm build:wasm` outputs all three binaries to `packages/abi/wasm/`. Both Vite apps copy them automatically into `dist/wasm/` during `pnpm build` (and fail the build with an error if any expected `.wasm` binary is missing unless `ENGINE_ALLOW_MISSING_WASM=1`), avoiding duplicated committed binaries.
- **Strict CSP & Mode A (`SharedArrayBuffer`) vs Mode B (Graceful Fallback)**:
  - Cloudflare Pages and Netlify automatically pick up [`apps/sandbox/public/_headers`](./apps/sandbox/public/_headers) and [`apps/bench-harness/public/_headers`](./apps/bench-harness/public/_headers) (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, immutable `/assets/*` & `/:subpath/assets/*` caching, `/wasm/*` & `/:subpath/wasm/*` Wasm headers, and static `favicon.svg`) to enable **Mode A** (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`).
  - **Layered Strict CSP**:
    - Document, AudioWorklet, and Engine Simulation/Render Worker enforce strict `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'` (zero `blob:` workers, zero `'unsafe-inline'` styles, zero `'unsafe-eval'`, and zero-`blob:` GLB image decoding via `createImageBitmap(blob)`).
    - The Basis Universal transcoder worker (`/assets/basis-transcoder.worker*` and `/:subpath/assets/basis-transcoder.worker*`) runs inside an isolated per-worker CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`), strictly confining Emscripten `embind` dynamic function creation away from the document and engine worker.
  - Static hosts that do not permit custom COOP/COEP headers (such as standard GitHub Pages) automatically degrade to **Mode B** (lazily loaded isometric Main-Thread `EngineRuntimeCore` + `4 × 4,160 B` Transferable `MessagePort` pool) with zero configuration.

---

## GitHub Release & Publishing

- **One-Command Repository Configuration**: Run `pnpm configure:repo --owner <owner> --repo 3.engine --email <email>` (optionally passing `--codeowners @<org>/<team>`, `--security-email`, `--conduct-email`, or `--allow-noop`, followed by `pnpm configure:repo --check`) to atomically configure all repository URLs, GitHub Pages Live Demo URL (`<owner>.github.io/<repo>`), badges, `CODEOWNERS`, and private security/conduct contacts with zero residual placeholders. Create the custom GitHub labels `triage`, `dependencies`, `rust`, `typescript`, and `ci` in **Settings -> Labels** for `.github/dependabot.yml` and issue forms.
- **Node 24 SHA-Pinned CI & GitHub Pages**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) pins 100% of Actions to live-verified Node 24 / shell-composite 40-char commit SHAs with `persist-credentials: false`, uses PR-only `cancel-in-progress`, downloads SHA-256-verified Binaryen `version_134.a`, verifies Rust MSRV `1.90.0` via explicit `RUSTUP_TOOLCHAIN=1.90.0` + `rustc --version` assertion across all host/feature/`wasm32` targets (including `dim2,deterministic`), runs full 7-target Clippy + tests + post-build `XTASK_REQUIRE_WASM_BINARIES=1` Wasm binary verification + benches + rustdoc, audits Rust (`cargo audit` via `rustsec/actions/cargo-audit-install`) & JS/TS (`pnpm audit --audit-level=high`), runs Windows & macOS smoke matrices, uploads both `sandbox-dist` & `bench-harness-dist` (verifying `dist/wasm/` & `favicon.svg`), and executes all 9 Playwright E2E gates against production `vite preview`.
  - [`.github/workflows/pages.yml`](./.github/workflows/pages.yml) deploys `apps/sandbox` to GitHub Pages only after a `push` run of `CI` succeeds on `main` in the same repository (blocking fork-PR `workflow_run` triggers), with `pages: read` on `build`, `actions/configure-pages` `base_path` normalization, and pre-upload verification of `dist/index.html` asset paths, `favicon.svg`, and `dist/wasm/*.wasm`.
- **Two-Job Isolated Signed Draft Tag Releases (`v*.*.*`)**:
  - Pushing a semver tag (`git tag v0.1.0 && git push origin v0.1.0`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml):
    1. **`build`** (`permissions: { contents: read }`, `persist-credentials: false`): validates strict semver & parity across `Cargo.toml`, all 9 workspace `package.json` manifests, and `CHANGELOG.md`, enforces `node scripts/configure-repo.mjs --check`, runs `pnpm audit`, Rust fmt + 7-target Clippy + full feature tests + Wasm build + `XTASK_REQUIRE_WASM_BINARIES=1` verification, TS typecheck/tests, asset-cooker self-test, and standalone sandbox build, then packages deterministic `-I 'gzip -n'` tarballs (`3engine-wasm-<ver>.tar.gz` and `3engine-sandbox-<ver>.tar.gz`, each bundling `LICENSE-MIT`, `LICENSE-APACHE`, and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)) alongside raw `.wasm` binaries and `SHA256SUMS.txt`.
    2. **`publish`** (`permissions: { contents: write, id-token: write, attestations: write }`, zero repo checkout / zero build-code execution): downloads the release bundle, re-verifies `SHA256SUMS.txt`, generates Sigstore OIDC build provenance via `actions/attest-build-provenance`, synthesizes release notes via `gh api /repos/.../releases/generate-notes` appended to the verification header, and creates a `--draft` GitHub Release ready for maintainer review and one-click publication.
  - All Rust workspace crates specify `publish = false` for `0.1.0`.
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
- [Third-Party Notices](./THIRD_PARTY_NOTICES.md)
- [Offline Asset Cooker Documentation](./tools/asset-cooker/README.md)

## License

**3.engine** source code is dual-licensed under either:

- [Apache License, Version 2.0](./LICENSE-APACHE)
- [MIT License](./LICENSE-MIT)

at your option. Compiled binary and bundled web release artifacts statically link or minify third-party open-source components governed by their respective Apache-2.0, MIT, BSD-3-Clause, and Zlib licenses; see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
