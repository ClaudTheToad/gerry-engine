# 3.engine — WebGPU + Zero-Glue Wasm SIMD128 Game Engine

[![CI](https://github.com/OWNER/3.engine/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/3.engine/actions/workflows/ci.yml)
[![GitHub Pages](https://github.com/OWNER/3.engine/actions/workflows/pages.yml/badge.svg)](https://github.com/OWNER/3.engine/actions/workflows/pages.yml)
[![Release](https://img.shields.io/github/v/release/OWNER/3.engine?include_prereleases&sort=semver)](https://github.com/OWNER/3.engine/releases)
[![License: Apache-2.0 OR MIT](https://img.shields.io/badge/license-Apache--2.0%20OR%20MIT-blue.svg)](#license)
[![Rust MSRV: 1.90+](https://img.shields.io/badge/rust-1.90%2B-orange.svg)](./rust-toolchain.toml)
[![Node: ^22.22.2 | ^24.15.0 | >=26](https://img.shields.io/badge/node-%5E22.22.2%20%7C%20%5E24.15.0%20%7C%20%3E%3D26-brightgreen.svg)](./.nvmrc)

High-throughput, data-oriented 3D/2D Web Game Engine built on **Rust (`>= 1.90` MSRV, `wasm32-unknown-unknown` `simd128` + call-graph-verified presentation-only `relaxed-simd`)**, **Three.js `r188` (`WebGPURenderer` + TSL + WebGL 2 `RGBA32F DataTexture` fallback)**, **`#![no_std]` `AudioWorklet` 3D Psychoacoustic DSP (`8–192 kHz`)**, and **Lock-Free Cache-Aligned Shared Memory ABIs**.

> **Maintainer Note:** Before publishing your repository or fork, run `pnpm configure:repo --owner <owner> --repo 3.engine --email <email>` (preview first with `--dry-run`, verify afterwards with `--check`, and optionally pass `--codeowners @<org>/<team>`, `--security-email`, or `--conduct-email`) to atomically replace all repository, badge, `CODEOWNERS`, and private security/conduct contact placeholders across the entire workspace.

---

## Visual Showcase

| WebGPU 50,000-Entity Stress Arena | WebGL 2 `RGBA32F DataTexture` Fallback | Tier-1 `contain: strict` Pause UI |
| :---: | :---: | :---: |
| ![WebGPU 50k Active Arena](docs/screenshots/sandbox-webgpu-50k-active.png) | ![WebGL 2 Fallback 50k Arena](docs/screenshots/sandbox-webgl2-fallback-50k.png) | ![Tier-1 Pause UI Overlay](docs/screenshots/sandbox-webgpu-pause-ui.png) |

---

## Architecture Overview

| Domain | Crate / Package | Key Mechanisms |
| :--- | :--- | :--- |
| **Cross-Layer ABI** | `crates/engine-abi` (`#![no_std]`)<br>`@3engine/abi` (auto-generated)<br>`crates/xtask` | Byte-exact `#[repr(C)]` contracts verified by `offset_of!` & `xtask codegen-abi --check`: `InputFrameState` (`64 B`, 64B-aligned), `RenderFrameHeader` (`64 B`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B` TRS+Quat), `StaticBoxColliderDesc` (`32 B`, `24` unified static boxes), `AudioSpscRingBuffer` (`65,792 B`, `128 B`-aligned with Apple Silicon / L2 prefetcher isolation and atomic `host_flags` / `AUDIO_HOST_FLAG_SUSPENDED` at offset `216`), `AudioTransferBatchBuffer` (`4,160 B`), `bytemuck::Pod` `AudioCommandPacket` (`32 B`), `AudioBusId.Master = 5`, and `supportsWasmSimd128()` / `supportsWasmRelaxedSimd()` runtime probes. `xtask` verifies non-shared 32-bit fixed memory export, `0` imports, `.data` byte caps (`<= 128 KiB` sim / `<= 64 KiB` DSP) + `<= 255` segments, case-insensitive path scrubbing (`CARGO_HOME`/`RUSTUP_HOME`/workspace), and full Wasm call-graph `relaxed-simd` isolation. All workspace crates set `publish = false` for `0.1.0`. |
| **Simulation & Physics** | `crates/engine-sim` (`cdylib`, fixed `32 MiB` Wasm memory) | `50,000`-entity 2-stream `Chunk4` (`64 B` hot bounds + `192 B` lazy transforms) `.bss` AoSoA world, 3-level `HiBitSet64`, `256 KiB` `FrameBumpArena` (`0` steady-state heap allocs), `rapier3d`/`rapier2d 0.36.1` (`10,000` bodies, zero tick-0 pillar/target interpenetration, `just_slept` post-sleep zero-jitter interpolation, single-allocation `init_stress_world()`, `dim2` projectile parity, `glam/libm`+`glam/scalar-math` in `deterministic`) + `40,000` `simd128` crowd/ballistic entities, Lengyel orthonormal rigid-inverse 6-plane Gribb-Hartmann SIMD culling, fixed-60 Hz gamepad look, Wright-phased 5-ray `parry::Bvh` acoustics, and verified **`0`** `relaxed-simd` ops in physics/acoustics/simulation. |
| **Rendering & Shaders** | `@3engine/renderer-webgpu`<br>`tools/asset-cooker` | `three@0.188.0` `WebGPURenderer` (`reversedDepthBuffer: true`, `HalfFloatType` HDR/IBL, `CSMShadowNode` with worst-case frustum diagonal `far` + cascade `fade`, `RenderPipeline` Bloom -> AgX -> FXAA, 1-pass `?noPost=1` LDR HUD + `F3` toggle + narrow-viewport clamping), `THREE.Mesh` + `InstancedBufferGeometry` + 15-ALU TSL `quatRotate` over `StorageBufferAttribute(..., 4)` SSBO (WebGPU) or `2048 × 64` `RGBA32F DataTexture` (WebGL 2, bypassing `getPBO()` with `isDefaultTexture` + PBO-unbind guards and `webglcontextrestored` hook), Mikkelsen triplanar normal-mapped `BatchedMesh` static arena, CSP-strict static ES module `CspSafeKTX2Loader` (`basis-transcoder.worker.ts`, zero `blob:` workers) + `AssetStreamer` LRU VRAM manager, `ZeroGcTelemetryHud`, and strict zero-inline-style CSP (`style-src 'self'; worker-src 'self'`). |
| **3D Audio DSP** | `crates/engine-audio-dsp` (`#![no_std]`, fixed `64 MiB` Wasm)<br>`@3engine/audio-host` | Zero-glue synchronous `WebAssembly.Instance(mod, {})` inside a CSP-safe bundled ES `AudioWorkletProcessor` (zero `blob:` URLs), full **`8–192 kHz`** sample-rate support with source-domain pre-decimation anti-aliasing, `64` active + `8` click-free steal-fade SIMD voices with exact-EOF termination (`0` zombie tail), 2-slot IMA-ADPCM block cache, Cytomic Trapezoidal SVF (Obstruction `800–1500 Hz` with `0.00 dB` reverb HF error vs Occlusion `<= 500 Hz`), `0` internal/output subnormals, unified Thiran fractional-delay Woodworth ITD + ILD + O(1) 3-biquad minimum-phase Cytomic MagLS HRTF (`<= 0.02 dB` LF spread across `8–192 kHz`), Jot proportional-damping 8-line Householder FDN reverb with sample-interpolated per-bus sends, 5-bus priority ducking/notch + `AudioBusId.Master = 5` (`0.00000` mute), normative 48-tap 4-phase ITU-R BS.1770-4 Annex 2 FIR `1.5 ms` lookahead true-peak limiter (`<= -0.30 dBTP`), atomic `AUDIO_HOST_FLAG_SUSPENDED` Mode A coalescing, `onProcessorError`, and circular `PcmBankUploader` streaming refills. |
| **Platform, Input & UI** | `@3engine/platform-input`<br>`@3engine/ui-layer`<br>`@3engine/engine-runtime` | Isometric `EngineRuntimeCore` running in Dedicated Worker + `OffscreenCanvas` + SABs (**Mode A**, `93.1 kB` Main-Thread bundle via lazy Mode B `runtime-core` dynamic import, `initTimeoutMs`, sole-producer SAB ownership) or Main Thread + `4 × 4,160 B` Transferable `MessagePort` pool (**Mode B**). `supportsWasmSimd128()` fail-fast + single-fetch `instantiateSimWasm()`, multi-device ref-counted input masks + `focus`/`blur` gamepad gating, coalesced `PointerEvent` + `unadjustedMovement` + physical `KeyboardEvent.code` (`F3` HUD toggle, `Escape` pause) + opt-in `WebHID` DualSense; Tier-1 `contain: strict` Pause UI with constructable `CSSStyleSheet` (`adoptedStyleSheets`, zero `<style>` tags), `Master` + 5-bus mixer sliders, Chromium 130+ ARIA focus restoration, `0` `backdrop-filter`, and `0` active-gameplay DOM reflows. |

---

## Verified Footprint & Performance

Measured empirically on `rustc 1.98.1`, `Node v24.14.1`, `pnpm 10.22.0`, `Vite 8.4.6`, `Vitest 5.1.2`, and `Playwright 1.66.1` (Chromium, idle local workstation):

| Artifact / Gate | Verified Measurement |
| :--- | :--- |
| `packages/abi/wasm/engine_sim_simd128.wasm` | **`1,834,804 B` (`1.83 MB`)** raw \| `693.6 KB` (`677.3 KiB`) gzip-9 \| **`519.3 KB` (`507.2 KiB`)** brotli-11 \| **`37`** data segments (`65,923 B`) \| `0` imports \| fixed `512` pages (`32 MiB`) \| **`0`** `relaxed_*` ops |
| `packages/abi/wasm/engine_sim_relaxed.wasm` | **`1,839,853 B` (`1.84 MB`)** raw \| `693.9 KB` (`677.7 KiB`) gzip-9 \| **`519.3 KB` (`507.2 KiB`)** brotli-11 \| **`37`** data segments (`65,923 B`) \| **`1`** presentation-culling function (**`313`** FMA ops; **`0`** in physics/acoustics/simulation via call-graph verifier) |
| `packages/abi/wasm/engine_audio_dsp.wasm` | **`122,473 B` (`122.5 KB`)** raw \| `28.9 KB` (`28.2 KiB`) gzip-9 \| **`23.3 KB` (`22.7 KiB`)** brotli-11 \| **`1`** data segment (`1,386 B`) \| `0` imports \| fixed `1,024` pages (`64 MiB`) \| **`0`** `relaxed_*` ops |
| **Production Main-Thread Bundle (`apps/sandbox`)** | `assets/index-*.js` = **`93.1 kB` (`26.6 kB` gzip)** in Mode A (down **93%** via lazy Mode B `runtime-core` split) \| strict zero-inline-style CSP (`style-src 'self'; worker-src 'self'`) \| CSP-strict static ES module `CspSafeKTX2Loader` |
| **Native Criterion 50k Release Bench (`sim_gate_02`)** | `full_60hz_sim_tick_and_cull_50k` = **`251.4 µs`** (`[236.7, 266.0 µs]`), `even_120hz_cull_and_nlerp_only_50k` = **`248.7 µs`** (`[235.4, 263.4 µs]`), `256 KiB` `FrameBumpArena` |
| **Gate 0.4 — 64-Voice Occluded 3D Audio DSP** (`22,500` quanta / 60s @ 48 kHz, 3× strict `bench:dsp`) | Active **`p50 = 0.213–0.220 ms`**, **`p99 = 0.335–0.421 ms`** (`<= 0.45 ms` strict gate); silence-decay ratio **`0.039–0.042×`** (**`0`** internal/output subnormals, **`0`** underruns) |
| **DSP Psychoacoustic, Limiter & Codec Probes (`8–192 kHz`)** | O(1) 3-biquad minimum-phase Cytomic HRTF **`<= 0.02 dB`** LF spread across `8–192 kHz` \| unified Thiran ITD \| normative 48-tap 4-phase ITU-R BS.1770-4 true-peak **`<= -0.30 dBTP`** \| Obstruction reverb 4 kHz HF error **`0.00 dB`** \| `Master` mute **`0.00000`** \| per-bus interpolated reverb sends & exact-EOF termination |
| **Automated Verification Suites** | **`60`** Rust workspace tests (`engine-abi` 4, `engine-audio-dsp` 28, `engine-sim` 18, `xtask` 10) + `dim2` (`17`) + `deterministic` (`18`) + `dim2,deterministic` (`17`) \| **`82`** Vitest tests across **`8`** suites (including `scripts/tests/repo-scripts.test.ts` + full `tsconfig.test.json` typechecking) \| **`6`** Playwright E2E gates × 2 profiles (`hardware-gpu` `15.5 s` & `ci-software` `vite preview` `2m58s`, 0 console/page/CSP errors) |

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
cargo clippy --locked -p engine-sim --no-default-features --features dim2,deterministic --all-targets -- -D warnings
cargo test --locked --workspace                                             # dim3 default (60 tests)
cargo test --locked -p engine-sim --no-default-features --features dim2     # 2D Rapier/Parry (17 tests)
cargo test --locked -p engine-sim --features deterministic                  # enhanced-determinism (18 tests)
cargo test --locked -p engine-sim --no-default-features --features dim2,deterministic
cargo bench --locked -p engine-sim --no-run                                 # verify Criterion bench builds
$env:RUSTDOCFLAGS="-D warnings"; cargo doc --locked --workspace --no-deps   # Linux/macOS: RUSTDOCFLAGS="-D warnings" cargo doc ...

# 4. Full TypeScript typecheck (6 packages + 2 apps + tsconfig.test.json), Vitest suites (82 tests) & audit
pnpm typecheck
pnpm test:ts
pnpm bench:dsp                       # Strict Gate 0.4 wall-clock p99 <= 0.45 ms DSP benchmark (run on idle CPU)
pnpm audit --audit-level=high

# 5. Offline asset cooker meshoptimizer self-test (see tools/asset-cooker/README.md)
pnpm cook:asset --self-test

# 6. Build production Vite 8 bundles (`apps/sandbox/dist` & `apps/bench-harness/dist`)
pnpm build

# 7. Run Playwright E2E Gates (0.1 - 0.5: WebGPU, WebGL 2, ?noPost=1 HUD + F3, Mode B, AudioWorklet, Resize/CSP)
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
- `?noPost=1`: Disables Bloom & FXAA and renders a minimal 1-pass LDR `RenderPipeline` with HUD compositing.
- `?noHud=1`: Disables the `ZeroGcTelemetryHud` overlay (`F3` toggles HUD visibility live during gameplay).
- `?noBoot=1`: Skips automatic 50k engine boot while exposing `window.__RUN_AUDIO_GATE_04__` for isolated Chromium AudioWorklet Gate 0.4 verification.

---

## Static Hosting, Subpaths & Cross-Origin Isolation

- **Canonical Wasm directory**: `pnpm build:wasm` outputs all three binaries to `packages/abi/wasm/`. Both Vite apps copy them automatically into `dist/wasm/` during `pnpm build` (and fail the build with an error if any expected `.wasm` binary is missing unless `ENGINE_ALLOW_MISSING_WASM=1`), avoiding duplicated committed binaries.
- **Strict CSP & Mode A (`SharedArrayBuffer`) vs Mode B (Graceful Fallback)**:
  - Cloudflare Pages and Netlify automatically pick up [`apps/sandbox/public/_headers`](./apps/sandbox/public/_headers) and [`apps/bench-harness/public/_headers`](./apps/bench-harness/public/_headers) (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, strict `Content-Security-Policy` with `style-src 'self'`, `worker-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'self'`, zero `blob:` workers / zero `'unsafe-inline'`, and immutable `/assets/*` & `/*/assets/*` caching) to enable **Mode A** (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`).
  - Static hosts that do not permit custom COOP/COEP headers (such as standard GitHub Pages) automatically degrade to **Mode B** (lazily loaded isometric Main-Thread `EngineRuntimeCore` + `4 × 4,160 B` Transferable `MessagePort` pool) with zero configuration.

---

## GitHub Release & Publishing

- **One-Command Repository Configuration**: Run `pnpm configure:repo --owner <owner> --repo 3.engine --email <email>` (optionally passing `--codeowners @<org>/<team>`, `--security-email`, or `--conduct-email`, followed by `pnpm configure:repo --check`) to atomically configure all repository URLs, badges, `CODEOWNERS`, and private security/conduct contacts with zero residual placeholders. Create the custom GitHub labels `triage`, `dependencies`, `rust`, `typescript`, and `ci` in **Settings -> Labels** for `.github/dependabot.yml` and issue forms.
- **SHA-Pinned CI & GitHub Pages**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) pins all Actions to 40-char commit SHAs with `persist-credentials: false`, uses PR-only `cancel-in-progress`, downloads SHA-256-verified Binaryen `version_134.a`, verifies Rust MSRV `1.90.0` via explicit `RUSTUP_TOOLCHAIN=1.90.0` + `rustc --version` assertion across host/feature/`wasm32` targets, runs full Clippy + tests + benches + rustdoc, Windows & macOS smoke matrices, `pnpm audit --audit-level=high --ignore-registry-errors`, verifies `dist/wasm/` in both `sandbox` and `bench-harness`, and executes Playwright E2E against production `vite preview`.
  - [`.github/workflows/pages.yml`](./.github/workflows/pages.yml) deploys `apps/sandbox` to GitHub Pages only after a `push` run of `CI` succeeds on `main` in the same repository (blocking fork-PR `workflow_run` triggers), with `pages: read` on `build` and `actions/configure-pages` `base_path` normalization for project subpaths, org roots, and custom domains.
- **Two-Job Isolated Signed Draft Tag Releases (`v*.*.*`)**:
  - Pushing a semver tag (`git tag v0.1.0 && git push origin v0.1.0`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml):
    1. **`build`** (`permissions: { contents: read }`, `persist-credentials: false`): validates strict semver & manifest version parity (`Cargo.toml` & `package.json`), enforces `node scripts/configure-repo.mjs --check`, runs `pnpm audit`, Rust Clippy/tests, Wasm build/verification, TS typecheck/tests, asset-cooker self-test, and standalone sandbox build, then packages deterministic `-I 'gzip -n'` tarballs (`3engine-wasm-<ver>.tar.gz` and `3engine-sandbox-<ver>.tar.gz`, each bundling `LICENSE-MIT`, `LICENSE-APACHE`, and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)) alongside raw `.wasm` binaries and `SHA256SUMS.txt`.
    2. **`publish`** (`permissions: { contents: write, id-token: write, attestations: write }`, zero repo checkout / zero build-code execution): downloads the release bundle, re-verifies `SHA256SUMS.txt`, generates Sigstore OIDC build provenance via `actions/attest-build-provenance`, and creates a `--draft` GitHub Release ready for maintainer review and one-click publication.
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

at your option. Compiled binary and bundled web release artifacts statically link or minify third-party open-source components governed by their respective Apache-2.0, MIT, and Zlib licenses; see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
