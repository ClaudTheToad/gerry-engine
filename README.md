<p align="center">
  <img src="docs/branding/gerry-engine-banner.png" alt="Gerry Engine — High-Throughput 3D/2D WebGPU & Rust/Wasm Game Engine for Desktop & Mobile" width="100%" />
</p>

<h1 align="center">Gerry Engine</h1>

<p align="center">
  <strong>High-Throughput 3D &amp; 2D WebGPU + Rust/Wasm SIMD128 Game Engine — Built for Desktop, Web, PWA &amp; Mobile Games</strong>
</p>

<p align="center">
  <a href="https://github.com/alexandrecoutu82-source/gerry-engine/actions/workflows/ci.yml"><img src="https://github.com/alexandrecoutu82-source/gerry-engine/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/alexandrecoutu82-source/gerry-engine/actions/workflows/pages.yml"><img src="https://github.com/alexandrecoutu82-source/gerry-engine/actions/workflows/pages.yml/badge.svg" alt="GitHub Pages" /></a>
  <a href="https://alexandrecoutu82-source.github.io/gerry-engine/"><img src="https://img.shields.io/badge/demo-Live%20on%20GitHub%20Pages-06B6D4.svg" alt="Live Demo" /></a>
  <a href="https://github.com/alexandrecoutu82-source/gerry-engine/releases"><img src="https://img.shields.io/github/v/release/alexandrecoutu82-source/gerry-engine?include_prereleases&amp;sort=semver" alt="Release" /></a>
  <a href="#built-for-mobile-games--cross-platform-web"><img src="https://img.shields.io/badge/platform-Desktop%20%26%20Mobile%20WebGPU%20%7C%20WebGL%202-F59E0B.svg" alt="Desktop and Mobile WebGPU / WebGL 2 Ready" /></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-Apache--2.0%20OR%20MIT-blue.svg" alt="License: Apache-2.0 OR MIT" /></a>
  <a href="./rust-toolchain.toml"><img src="https://img.shields.io/badge/rust-1.90%2B-orange.svg" alt="Rust MSRV: 1.90+" /></a>
  <a href="./.nvmrc"><img src="https://img.shields.io/badge/node-%5E22.22.2%20%7C%20%5E24.15.0%20%7C%20%3E%3D26-brightgreen.svg" alt="Node: ^22.22.2 | ^24.15.0 | >=26" /></a>
</p>

## Quickstart in 30 lines

Scaffold a standalone WebGPU + Rust/Wasm project (`npm create gerry-game@latest my-game`) and author gameplay on the simulation thread without raw ABI offsets:

```bash
npm create gerry-game@latest my-game
cd my-game && pnpm install && pnpm dev
```

```ts
// src/game.ts — runs on the simulation thread (Worker in Mode A). Zero ABI offsets required.
import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    actions: { toss: { keys: ['KeyG'] } },
    shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
  },
  (g) => {
    g.world.addStaticBox({ x: 8, y: 2, z: -6, hx: 0.5, hy: 2, hz: 6 });
    g.behavior('toss', {
      update() {
        if (!g.input.pressed(g.actions.toss)) return;
        const { x, y, z, fx, fy, fz } = g.camera.pose;
        const crate = g.world.spawnBody({
          shape: g.shapes.crate,
          x: x + fx * 2,
          y: y + fy * 2,
          z: z + fz * 2,
          vx: fx * 18,
          vy: fy * 18 + 4,
          vz: fz * 18,
        });
        g.audio.play3d(g.audio.builtin.explosion, x, y, z, { attach: crate });
      },
    });
  },
);
```

---

**Gerry Engine** is a data-oriented 3D and 2D game engine engineered in **Rust (`>= 1.90` MSRV, `wasm32-unknown-unknown` `simd128` + call-graph-verified presentation-only `relaxed-simd`)**, **Three.js `r188` (`WebGPURenderer` + TSL + automatic WebGL 2 `RGBA32F DataTexture` fallback)**, a **`#![no_std]` `AudioWorklet` 3D Psychoacoustic DSP (`8–192 kHz`)**, and **lock-free cache-aligned Shared Memory ABIs** — built to ship high-frame-rate **mobile games**, installable PWAs, instant web games, and desktop 3D/2D experiences from a single zero-GC core.

- **Live Showcase — *The Foundry Breach* (Desktop & Mobile — GitHub Pages):** [https://alexandrecoutu82-source.github.io/gerry-engine/](https://alexandrecoutu82-source.github.io/gerry-engine/)
- **Showcase Presets & Flags:** [`?tour=1` (Guided Camera Tour)](https://alexandrecoutu82-source.github.io/gerry-engine/?tour=1) · [`?preset=mobile` (Mobile-Balanced)](https://alexandrecoutu82-source.github.io/gerry-engine/?preset=mobile) · [`?forceWebGL=1` (WebGL 2 Fallback)](https://alexandrecoutu82-source.github.io/gerry-engine/?forceWebGL=1) · [`?forceModeB=1` (Main-Thread Fallback)](https://alexandrecoutu82-source.github.io/gerry-engine/?forceModeB=1) · [`?noPost=1` (Direct Swapchain)](https://alexandrecoutu82-source.github.io/gerry-engine/?noPost=1)

---

## Capabilities & Possibilities

Gerry Engine combines native-grade Rust data-oriented simulation and audio DSP with modern browser GPU pipelines, enabling studios and indie developers to build ambitious **2D, 2.5D, and 3D games** across desktop and mobile without sacrificing frame pacing or security:

- **50,000-Entity 3D & 2D Simulation Core**: Fixed-memory Rust `.bss` AoSoA ECS (`10,000` `rapier3d` or `rapier2d` rigid bodies + `40,000` `simd128` crowd/ballistic entities) with `0` steady-state heap allocations, 6-plane Gribb-Hartmann SIMD frustum culling, and `263.88 µs` (`223.8 µs` legacy stress) full 60 Hz simulation + culling on native Criterion bench benchmarks.
- **Scalable AI, Tiled Flow Fields & Tactical Locomotion (`g.ai`)**: On-demand zero-alloc `NavWorld` (`2.281 MiB`) & `AiWorld` (`2.53 MiB`) supporting up to `51,200` crowd entities + `2,048` rich tactical agents, `64` factions (`O(1)` bitmask hostility), `51,200`-cap target spatial hash, Kung-Fu Circle attack tokens, weighted Octile Dijkstra + bilinear/DDA smooth flow fields + `16×16` tiled LRU multi-goal cache, 3-stage BVH perception (`TLS`/`LKP` memory + `NoiseEvent` hearing), Crowd/Rich FSM + Event-Driven BT + Utility AI, `64×64` sliced influence maps, resumable A\*/Theta\*, Context Steering + ORCA-lite, deterministic Pixel 6 (`mobile`) to Ryzen 9 9950X3D (`ultra`) integer work-unit budgets (`175.81 µs` 10k Mobile / `1.067 ms` 50k Ultra), flight recorder, and 1-draw-call WebGPU `DebugDrawOverlay`.
- **Next-Gen WebGPU + Seamless WebGL 2 Rendering**: Three.js `r188` `WebGPURenderer` with TSL node shaders, `reversedDepthBuffer`, `HalfFloatType` HDR/IBL, `CSMShadowNode` cascaded shadows, Bloom -> AgX -> FXAA `RenderPipeline`, 15-ALU TSL `quatRotate` SSBO instancing, and an automatic `2048 × 64` `RGBA32F DataTexture` WebGL 2 fallback.
- **True 2D & 3D Physics + Optional Determinism**: Compile with `dim3` (`rapier3d`/`parry3d`) or `dim2` (`rapier2d`/`parry2d`) with Tick-0 spawn parity, and enable the `deterministic` feature (`glam/libm` + `glam/scalar-math` + Rapier/Parry `enhanced-determinism` + verified `0` `relaxed-simd` ops in simulation/physics/acoustics) for lockstep multiplayer, replays, and killcams.
- **Studio-Grade 3D Psychoacoustic Audio (`8–192 kHz`)**: `#![no_std]` zero-glue `AudioWorklet` Wasm DSP (`25.0 KB` brotli-11) supporting `64` active + `8` click-free steal-fade SIMD voices, 5-ray `parry::Bvh` acoustic obstruction & occlusion, cubic Lagrange FIR Woodworth ITD + Cytomic MagLS HRTF, Jot 8-line Householder FDN reverb, 5-bus priority ducking + `Master` mute, and an adaptive ITU-R BS.1770-4 true-peak brickwall limiter (`p99 = 0.356 ms`, `13.3%` of the `2.667 ms` audio budget).
- **GPU-Native Asset Pipeline & VRAM Streaming**: Offline `tools/asset-cooker` (`KTX2` Basis Universal `ETC1S`/`UASTC` + `meshoptimizer` 16-byte quantized `.glb`), strict-CSP `CspSafeKTX2Loader`, zero-`blob:` GLB `createImageBitmap` decoding, and LRU VRAM budget enforcement via `AssetStreamer`.
- **Multi-Modal Input & Zero-Reflow UI**: Coalesced `PointerEvent` (touch, stylus, mouse) with unlocked drag capture, physical `KeyboardEvent.code`, W3C Gamepad with shortest-angle 120/240 Hz look interpolation, opt-in `WebHID` DualSense, and a WCAG 2.1 AA `contain: strict` HUD/Pause overlay (`0` active-gameplay DOM reflows, `0` `backdrop-filter`, `0` inline `<style>` tags).
- **Hardened Strict-CSP & Zero-Glue Wasm Isolation**: `0` Wasm JS imports, `0` custom metadata sections, non-shared fixed 32-bit linear memory (`32 MiB` sim / `64 MiB` DSP), and layered strict Content-Security-Policy separating the Basis transcoder worker from the document and engine worker.

---

## Built for Mobile Games & Cross-Platform Web

**Yes — Gerry Engine is architected to build and ship mobile games** across **iOS Safari, Android Chrome, installable PWAs, embedded mobile WebViews, instant-game portals, and hybrid App Store / Google Play wrappers (Capacitor, Cordova, and Android TWA)**:

| Mobile Challenge | How Gerry Engine Solves It |
| :--- | :--- |
| **No COOP/COEP in Mobile WebViews & Portals** | **Dual-Mode Execution (Mode A & Mode B)**: Automatically runs on a Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer` (**Mode A**) when COOP/COEP headers are present, and seamlessly falls back with zero configuration to **Mode B** (lazily loaded Main-Thread `EngineRuntimeCore` + zero-alloc `4 × 4,160 B` Transferable `MessagePort` pool) inside iOS/Android WebViews, Capacitor/Cordova/TWA shells, instant-game portals, and GitHub Pages. |
| **Fragmented Mobile GPUs (iOS & Android)** | **WebGPU + Automatic WebGL 2 Fallback + Mobile Quality Tier**: Harnesses WebGPU on flagship mobile devices and automatically falls back to `WebGLBackend` + `RGBA32F DataTexture` instancing on older GPUs, paired with the `?preset=mobile` (`mobile-balanced`) shadow & post-processing preset and optional `?noPost=1` direct swapchain path. |
| **Cellular Downloads & Tight Mobile VRAM** | **Mobile-Scale Network & VRAM Footprint**: `~612 KB` brotli-11 simulation Wasm + `~25.0 KB` brotli-11 3D audio DSP + `151.6 kB` (`41.3 kB` gzip-9 / `36.0 kB` brotli-11) main-thread bundle for fast cold boot over 4G/5G. Offline `asset-cooker` compiles KTX2 Basis Universal textures (`ETC1S`/`UASTC`) that transcode directly to mobile-native **ASTC / ETC2** GPU blocks, paired with `meshoptimizer` quantized geometry and `AssetStreamer` LRU VRAM eviction. |
| **GC Stutter, Battery Drain & Thermal Throttling** | **Zero-GC Frame Pacing**: Fixed-memory Rust `.bss` AoSoA ECS (`0` steady-state heap allocations, `0` `memory.grow`), zero-allocation TypeScript render/audio loops, and `contain: strict` zero-reflow HUD/Pause UI eliminate JavaScript garbage-collection hitches and layout thrashing on mobile CPUs. |
| **Touch, Mobile Controllers & Responsive Viewport** | **Mobile-Ready Input & PWA Shell**: Coalesced `PointerEvent` handling (touch, drag look, stylus, mouse) works seamlessly alongside Bluetooth W3C Gamepads (Backbone, Xbox, PlayStation), paired with mobile `viewport-fit=cover`, `100dvw`/`100dvh`, `touch-action: none`, `overscroll-behavior: none`, `theme-color`, an installable CSP-safe [`manifest.webmanifest`](./apps/sandbox/public/manifest.webmanifest), and coarse-pointer touch targets in the Pause UI. |

---

## Game Genres & Use Cases

| Target Genre / Use Case | Engine Strengths Leveraged |
| :--- | :--- |
| **Mobile Web, PWA & Hybrid App-Store Games** | Mode B WebView auto-fallback, `?preset=mobile`, `AI_QUALITY_MOBILE` Pixel 6 budget tier, KTX2 Basis ASTC/ETC2 VRAM budgets, `~637 KB` brotli Wasm core, zero-GC pacing, Capacitor/Cordova/TWA ready |
| **3D Action, FPS & Arena Combat** | `dim3` (`rapier3d`/`parry3d`), CSM shadows, HDR/Bloom/AgX pipeline, BVH LOS + `NoiseEvent` perception, attack-token combat, 5-ray BVH occluded 3D HRTF spatial audio, coalesced look & 120/240 Hz gamepad slerp |
| **2D & 2.5D Physics, Platformers & Arcade Games** | `dim2` (`rapier2d`/`parry2d`) feature with full Tick-0, BVH LOS & projectile parity, crisp deterministic physics, lightweight 64-voice spatial/bus-mixed audio |
| **Massive Crowd, Horde, RTS & Bullet-Hell Sims** | `50,000`-entity `.bss` AoSoA + SIMD128 update/cull loop (`263.88 µs` sim+cull, `1.067 ms` 50k AI crowd tick) with tiled multi-goal flow fields & single-draw SSBO / `RGBA32F DataTexture` GPU instancing |
| **Deterministic Lockstep & Replay Systems** | `deterministic` feature (`glam/libm` + `glam/scalar-math` + Rapier `enhanced-determinism`) + call-graph-verified `0` `relaxed-simd` ops in simulation & physics |
| **Instant-Play Portals & 3D Interactive Experiences** | Sub-second brotli payload, strict CSP (`0` `blob:` workers, `0` inline styles), automatic non-COOP/COEP Mode B degradation, BFCache recovery |

---

## Visual Showcase

| WebGPU *The Foundry Breach* Showcase | WebGL 2 `RGBA32F DataTexture` Fallback | Tier-1 `contain: strict` Pause & Mobile UI |
| :---: | :---: | :---: |
| ![The Foundry Breach WebGPU Showcase](docs/screenshots/foundry-webgpu-showcase.png) | ![The Foundry Breach WebGL 2 Fallback](docs/screenshots/foundry-webgl2-fallback.png) | ![The Foundry Breach Pause and Mobile UI](docs/screenshots/foundry-pause-mobile-ui.png) |

---

## Architecture Overview

| Domain | Crate / Package | Key Mechanisms |
| :--- | :--- | :--- |
| **Cross-Layer ABI** | `crates/gerry-abi` (`#![no_std]`)<br>`@gerry-engine/abi` (auto-generated)<br>`crates/xtask` | Byte-exact `#[repr(C)]` contracts verified by `offset_of!` & `xtask codegen-abi --check`: `InputFrameState` (`64 B`, 64B-aligned), `RenderFrameHeader` (`64 B`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B` TRS+Quat), `StaticBoxColliderDesc` (`32 B`, `24` unified static boxes), `AudioSpscRingBuffer` (`65,920 B`, `128 B`-aligned with Apple Silicon / L2 prefetcher isolation and a dedicated `128 B`-isolated `SpscHostControlLine` placing atomic `host_flags` / `AUDIO_HOST_FLAG_SUSPENDED` at offset `256`), `AudioTransferBatchBuffer` (`4,160 B`), `bytemuck::Pod` `AudioCommandPacket` (`32 B`), `AudioBusId.Master = 5`, generated bitfield unpack helpers, and `supportsWasmSimd128()` / `supportsWasmRelaxedSimd()` runtime probes. `xtask` runs two-pass `wasm-opt -O3` (bounded inline caps → `max_fn = 78.6 KB` (`78,605 B`)) + post-opt `name`-verified Section 3/8/9 (`Start`/`Element`/`call_indirect`) call-graph `relaxed-simd` isolation + zero-optimization metadata stripping (`0` `name`/`producers`/`target_features` custom sections), non-shared 32-bit memory & `0`-import checks, `.data` caps (`<= 128 KiB` sim / `<= 64 KiB` DSP) + `<= 255` segments, and case-insensitive path scrubbing. |
| **Simulation, Physics & AI** | `crates/gerry-sim` (`cdylib`, fixed `32 MiB` Wasm memory) | `50,000`-entity 2-stream `Chunk4` (`64 B` hot bounds + `192 B` lazy transforms) `.bss` AoSoA world, 3-level `HiBitSet64`, `256 KiB` `FrameBumpArena` (`0` steady-state heap allocs), `rapier3d`/`rapier2d 0.36.1` (`10,000` bodies, zero tick-0 pillar/target interpenetration in both `dim3` & `dim2`, `just_slept` post-sleep zero-jitter interpolation, single-allocation `init_stress_world()`, `dim2` projectile parity, `glam/libm`+`glam/scalar-math` in `deterministic`) + `40,000` `simd128` crowd/ballistic entities, lazy `NavWorld` (`2.281 MiB`: weighted Octile Dijkstra, bilinear/DDA smooth flow, `16×16` tiled portals/islands/LRU cache, fair rotated avoidance) + lazy `AiWorld` (`2.53 MiB`: `64`-faction/`51.2k`-target spatial hash, attack tokens, BVH `segment_blocked` LOS + `TLS`/`LKP` memory + `NoiseEvent` hearing, Crowd/Rich FSM + Event BT + Utility AI, `64×64` influence maps, resumable A\*/Theta\*, Context Steering + ORCA-lite, deterministic integer LOD budgets, `AiFlightRecord`, `DebugDrawBuffer`), Lengyel orthonormal rigid-inverse 6-plane Gribb-Hartmann SIMD culling, interpolated 60 Hz gamepad look, `leaf_id`-filtered 5-ray `parry::Bvh` acoustics, and verified **`0`** `relaxed-simd` ops in physics/acoustics/AI/nav/simulation. |
| **Rendering & Shaders** | `@gerry-engine/renderer-webgpu`<br>`tools/asset-cooker` | `three@0.188.0` `WebGPURenderer` (`reversedDepthBuffer: true`, `HalfFloatType` HDR/IBL, `CSMShadowNode` with bidirectional resize `far` + `-0.0001` bias + cascade `fade`, `RenderPipeline` Bloom -> AgX -> FXAA over depthless `rtt` target, genuine `?noPost=1` direct swapchain + MSAA fallback HUD + `F3` toggle, `onDeviceLost`/`onContextRestored` recovery hooks), `THREE.Mesh` + `InstancedBufferGeometry` + 15-ALU TSL `quatRotate` over `StorageBufferAttribute(..., 4)` SSBO (WebGPU) or `2048 × 64` `RGBA32F DataTexture` (WebGL 2, with `isDefaultTexture` + PBO-unbind guards), Mikkelsen triplanar normal-mapped `BatchedMesh` static arena, 1-draw-call `DebugDrawOverlay` + `grid_hash`-cached `NavDebugOverlay`, standalone `CspSafeKTX2Loader` (`basis-transcoder.worker.ts`, zero `blob:` workers, zero dead `basis_transcoder-*.js` emission) + zero-`blob:` GLB `createImageBitmap` image decoder (`registerCspSafeGlbImagePlugin`) + `AssetStreamer` LRU VRAM manager, `ZeroGcTelemetryHud`, and strict document/engine-worker CSP (`script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self'; worker-src 'self'`) paired with an isolated Basis worker CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`). |
| **3D Audio DSP** | `crates/gerry-audio-dsp` (`#![no_std]`, fixed `64 MiB` Wasm)<br>`@gerry-engine/audio-host` | Zero-glue synchronous `WebAssembly.Instance(mod, {})` inside a CSP-safe bundled ES `AudioWorkletProcessor` (zero `blob:` URLs, authoritative `sampleRate` priority, full `SHUTDOWN` port teardown), full **`8–192 kHz`** sample-rate support with Hann-weighted multi-tap pre-decimation anti-aliasing, `64` active + `8` click-free steal-fade SIMD voices with occluded 3D EOF tail drain (`0` zombie tail), 2-slot IMA-ADPCM block cache, Cytomic Trapezoidal SVF (Obstruction `800–1500 Hz` with `0.00 dB` reverb HF error vs Occlusion `<= 500 Hz`), `0` internal/output subnormals, zero-state 4-point centered cubic Lagrange FIR Woodworth ITD + ILD + continuous elevation-smooth O(1) 3-biquad minimum-phase Cytomic MagLS HRTF (`<= 0.02 dB` LF spread across `8–192 kHz`, azimuth-neutral zenith), Jot proportional-damping 8-line Householder FDN reverb with cubic Lagrange modulated lines & sample-interpolated per-bus sends, 5-bus priority ducking/notch + `AudioBusId.Master = 5` (`0.00000` mute) with SR-invariant `10 ms` exponential faders, adaptive ITU-R BS.1770-4 Annex 2 true-peak `1.5 ms` lookahead brickwall limiter (`4×`/`2×`/`1×` oversampling, `<= -0.30 dBTP`), strict single-writer Mode A `AUDIO_HOST_FLAG_SUSPENDED` + `StopVoice`-coalescing `SuspendedStateCoalescer`, zero-alloc 512-packet Mode B burst queue, `32`-slot latched `stream_refill_mask`, `onProcessorError`, and ping-pong guarded `PcmBankUploader` streaming refills. |
| **Platform, Input & UI** | `@gerry-engine/platform-input`<br>`@gerry-engine/ui-layer`<br>`@gerry-engine/runtime` | Isometric `EngineRuntimeCore` running in Dedicated Worker + `OffscreenCanvas` + SABs (**Mode A**, `151.6 kB` Main-Thread bundle via lazy Mode B `runtime-core` dynamic import, `initTimeoutMs`, post-READY crash teardown & idempotent `dispose()`, `pageshow` BFCache recovery, sole-producer SAB ownership) or Main Thread + `4 × 4,160 B` Transferable `MessagePort` pool (**Mode B**). `supportsWasmSimd128()` fail-fast + single-fetch `instantiateSimWasm()`, multi-device ref-counted input masks + canonical `> 0.45` L2/R2 trigger gating + unlocked drag pointer capture + `focus`/`blur` gamepad gating, coalesced `PointerEvent` (touch/mouse/stylus) + `unadjustedMovement` + configurable mouse sensitivity / invert-Y + physical `KeyboardEvent.code` (`F3` HUD toggle, `Escape` pause) + opt-in `WebHID` DualSense; WCAG 2.1 AA Tier-1 `contain: strict` 2-column 720p Pause UI with constructable `CSSStyleSheet` (`adoptedStyleSheets`, zero `<style>` tags), `Master` + 5-bus mixer sliders, `prefers-reduced-motion`, Chromium 130+ ARIA focus restoration, `0` `backdrop-filter`, and `0` active-gameplay DOM reflows. |

---

## Verified Footprint & Performance

Measured empirically on `rustc 1.98.1`, `pnpm 10.22.0` (targeting `Node ^22.22.2 || ^24.15.0 || >=26.0.0`, [`.nvmrc`](./.nvmrc) `22.22.2`), `Vite 8.4.6`, `Vitest 5.1.2`, and `Playwright 1.66.1` (Chromium, idle local workstation):

| Artifact / Gate | Verified Measurement |
| :--- | :--- |
| `packages/abi/wasm/gerry_sim_simd128.wasm` | **`2,206,889 B` (`2.21 MB`)** raw \| `818.1 KB` (`798.9 KiB`) gzip-9 \| **`612.1 KB` (`597.8 KiB`)** brotli-11 \| `data = 74,786 B` \| **`max_fn = 78.6 KB`** (`78,605 B`) \| `0` imports \| `0` custom metadata sections \| fixed `512` pages (`32 MiB`) \| **`0`** `relaxed_*` ops |
| `packages/abi/wasm/gerry_sim_relaxed.wasm` | **`2,213,543 B` (`2.21 MB`)** raw \| `818.2 KB` (`799.0 KiB`) gzip-9 \| **`612.3 KB` (`597.9 KiB`)** brotli-11 \| `data = 74,786 B` \| **`max_fn = 78.6 KB`** (`78,605 B`) \| `0` custom metadata sections \| **`2`** post-opt `name`-verified presentation-culling functions (**`331`** FMA ops; **`0`** in physics/acoustics/AI/nav/simulation/table via Section 3/8/9 call-graph verifier) |
| `packages/abi/wasm/gerry_audio_dsp.wasm` | **`123,105 B` (`123.1 KB`)** raw \| `31.5 KB` (`30.8 KiB`) gzip-9 \| **`25.0 KB` (`24.4 KiB`)** brotli-11 \| `0` imports \| `0` custom metadata sections \| fixed `1,024` pages (`64 MiB`) \| **`0`** `relaxed_*` ops |
| **Production Main-Thread Bundle (`apps/sandbox`)** | `assets/index-*.js` = **`151.6 kB` (`41.3 kB` gzip-9 / `36.0 kB` brotli-11)** in Mode A (via lazy Mode B `runtime-core` split, **`0`** dead `basis_transcoder-*.js` duplicates, static `favicon.svg`) \| strict document/engine-worker CSP + isolated Basis worker CSP + zero-`blob:` GLB `createImageBitmap` decoder |
| **Native Criterion 50k Simulation (`sim_gate_02`)** | `full_60hz_sim_tick_and_cull_50k` = **`263.88 µs`** (`[261.82, 265.96 µs]`), `even_120hz_cull_and_nlerp_only_50k` = **`203.71 µs`** (`[202.78, 204.85 µs]`), `256 KiB` `FrameBumpArena` |
| **AI & Navigation Benchmarks (`nav_gate_03` / `ai_gate_04` / `nav_zigzag_baseline`)** | `ai_step_10k_crowd_mobile` = **`175.81 µs`**, `ai_step_10k_crowd_ultra` = **`484.20 µs`**, `ai_step_50k_crowd_ultra` = **`1.0666 ms`**, `ai_step_200_rich_full_perception_astar_orca` = **`113.02 µs`**, `full_60hz_sim_tick_and_cull_50k_nav` = **`471.51 µs`**, `slice_world_plus_nav_step_tick_combat` = **`68.162 µs`**, `10/10` maps `cell/oct = 1.0000`, `open` smooth `cont/euc = 1.0000`, `0` steady-state heap allocs ([`docs/ai/RESULTS.md`](./docs/ai/RESULTS.md)) |
| **Gate 0.4 — 64-Voice Occluded 3D Audio DSP** (`22,500` quanta / 60s @ 48 kHz, strict `bench:dsp`) | Active **`median = 0.237 ms`**, **`p95 = 0.332 ms`**, **`p99 = 0.356 ms`** (`13.3%` of `2.667 ms` budget, `<= 0.45 ms` strict gate); silence-decay ratio **`0.036×`** (**`0`** internal/output subnormals, **`0`** underruns/drops, `peak = 0.48340`) |
| **DSP Psychoacoustic, Limiter & Codec Probes (`8–192 kHz`)** | Continuous 3-biquad Cytomic HRTF **`<= 0.02 dB`** LF spread & azimuth-neutral zenith \| 4-point cubic Lagrange FIR ITD \| Hann-weighted pre-decimation anti-aliasing \| adaptive BS.1770-4 Annex 2 true-peak (`4×`/`2×`/`1×`, **`<= -0.30 dBTP`**) \| SR-invariant `10 ms` exponential faders \| Obstruction reverb 4 kHz HF error **`0.00 dB`** \| `Master` mute **`0.00000`** \| `32`-slot latched streaming refills |
| **Automated Verification Suites** | **`140`** Rust workspace tests (`gerry-abi` 9, `gerry-audio-dsp` 40, `gerry-sim` 77, `xtask` 14) + `dim2` (`74`) + `deterministic` (`77`) + `dim2,deterministic` (`74`) \| **`192`** Vitest tests across **`29`** suites \| **`13`** Playwright E2E tests across `3` specs (`audio-standalone`, `foundry`, `gates`) verified on `ci-software` `vite preview` (`0` console/page/CSP/404 errors) |

---

## AI, Navigation & Tactical Systems (`g.ai`)

Gerry Engine provides a data-oriented, zero-steady-state-allocation AI and pathfinding stack designed to scale deterministically from mobile WebViews (**Pixel 6** `mobile` preset) to desktop WebGPU (**Ryzen 9 9950X3D** `ultra` preset) — see [`docs/ai/ARCHITECTURE.md`](./docs/ai/ARCHITECTURE.md), [`docs/ai/BASELINE.md`](./docs/ai/BASELINE.md), and [`docs/ai/RESULTS.md`](./docs/ai/RESULTS.md):

- **Tiled Flow Fields & Multi-Goal Cache**: Weighted Octile Dijkstra (`10`/`14` × terrain stamp cost), wall-masked bilinear + DDA smooth flow sampling, `16×16` sector portals, `O(1)` island reachability, dirty-tile incremental rebuilds, and a `NavGoalCache` LRU supporting many concurrent squad/entity destinations inside `2.281 MiB`.
- **Flexible Targets & 64 Factions**: `64`-faction `[u64; 64]` hostility matrix and `51,200`-entity target registry (switching automatically between dense scans and a `64×64` arena spatial hash) paired with per-target Kung-Fu Circle `AttackTokenPool` arbitration.
- **Perception, Brains, Tactics & Dual-Path Locomotion**: 3-stage BVH perception (`StaticScene::segment_blocked` + `TLS`/`LKP` memory + `NoiseEvent` hearing), Crowd FSM (`u8`) / Rich FSM / flat event-driven Behavior Trees / IAUS Utility AI with decision momentum, sliced `64×64` influence maps, tactical `Cover`/`Flank`/`Retreat`/`Ambush` queries, resumable A\*/Theta\*, `Chunk4` SIMD crowd steering (`15 Hz`), Context Steering + ORCA-lite for rich agents, `AiFlightRecord` post-mortems, and a single-draw-call `DebugDrawOverlay`.

```ts
// Inside defineGame(..., (g) => { ... })
g.ai.budget.applyPreset('desktop'); // 'mobile' | 'balanced' | 'desktop' | 'ultra'
g.ai.factions.hostile(1, 2, true);
g.ai.targets.mark(player, 1, true, 1.0);
g.ai.agents.set(bot, { faction: 2, brain: 3, flags: 3 }); // Utility + Nav
```

---

### *The Foundry Breach* Showcase (`apps/sandbox`)

- **3-Zone Architectural Storytelling & PBR Lighting**: Framed as a three-zone Prospect & Refuge sequence — **Zone 1 (Entry Airlock Refuge)** with warm practical sconces, diegetic `CORE BREACH` CRT telemetry, and Mikkelsen surface-gradient breach decals; **Zone 2 (60×60 m Foundry Hall Prospect)** with wet/dry floor roughness contrast, `CSMShadowNode` cascades, `AgX` + selective `Bloom`, and a focal Teleporter Dais; and **Zone 3 (Elevated Catwalk & Alcove)** showcasing height-separated silhouettes and `512×256` HDRI IBL (`PMREMGenerator`).
- **Toggleable Vault Door & Psychoacoustic Contrast**: Opening the armored Vault Door updates `sim_scene_group_set` across Rapier3D physics, `NavWorld`, and 5-ray `parry::Bvh` acoustic occlusion (`>= 0.85` sealed -> `<= 0.1` open), paired with live Jot FDN room-contrast reverb and HRTF elevation cues.
- **Cooked VAT Drone Ribbons, `SkinnedMesh` Heroes & Rapier3D Props**: Combines `gerry.vat/1` zstd-compressed KTX2 vertex animation textures (`Military Drone Low-Poly`) navigating structured Flow-Field ribbons around GCOL pillars, `HeroSkinningManager` (`P.U.C. security bot #7`, `Sci-fi Turret 3`, `Buster Drone`), interactive `Rapier3D` physics crates/barrels, `?tour=1` guided camera tour, and `?preset=mobile` `TouchControls`.

---

## Standalone 3D Audio Engine (`@gerry-engine/audio*`)

Use the `#![no_std]` `AudioWorklet` 3D psychoacoustic DSP standalone in any **Three.js** or **Babylon.js** app (automatic Mode A SAB + Mode B `TransferablePoolAudioTransport` fallback when COOP/COEP headers are absent; see [`docs/audio/README.md`](./docs/audio/README.md)):

```ts
// Three.js integration (`@gerry-engine/audio-three`)
import { BuiltinProceduralAssetId } from '@gerry-engine/audio';
import { createThreeAudio } from '@gerry-engine/audio-three';

const audio = await createThreeAudio({ camera, raycaster, occluders: [wall] });
audio.attach(emitterMesh, BuiltinProceduralAssetId.CombatMusicStem, {
  autoplay: true,
  loop: true,
  bus: 'combat',
});
// In render loop: audio.update(dt);
```

```ts
// Babylon.js integration (`@gerry-engine/audio-babylon` — auto right-handed/left-handed Z-mirroring)
import { BuiltinProceduralAssetId } from '@gerry-engine/audio';
import { createBabylonAudio } from '@gerry-engine/audio-babylon';

const audio = await createBabylonAudio({ scene, camera });
audio.attach(emitterNode, BuiltinProceduralAssetId.DecorrelatedWindAmbience, {
  autoplay: true,
  loop: true,
  bus: 'ambience',
});
// In render loop: audio.update(engine.getDeltaTime() / 1000);
```

- Pack custom WAV assets (`8/16/24/32-bit PCM` & `IEEE float`) into 4:1 IMA-ADPCM `.gab` banks with [`@gerry-engine/audio-pack`](./packages/audio-pack/README.md).
- Standalone audio package payload telemetry is tracked in [`docs/audio/README.md`](./docs/audio/README.md): the `gerry_audio_dsp.wasm` DSP module alone is **`117.4 KB` raw / `23.4 KB` brotli-11** (host JS + `@gerry-engine/audio` + adapter + Wasm combined is **`~48–51 KiB` brotli-11**, distinct from the raw `.wasm` size alone).

---

## Content Pipeline (`tools/asset-cooker`)

Condition 3D/2D assets cleanly before shipping (see [`tools/asset-cooker/README.md`](./tools/asset-cooker/README.md)):

- **GCOL Static Collision (`--cook-collision`)**: Compiles Blender `.glb` (`COL_BOX_*`, `COL_HULL_*`, `COL_TRI_*`, `COL_ACU_*`, `COL_PHYS_*`, `COL_SENS_*`, `toggleable` doors) and 2D **Tiled `.tmj` / LDtk `.ldtk`** maps (`--dim 2 --ppm 32`) into deterministic binary `.gcol` collision blobs staged before `sim_init_configured()`.
- **Soft-Body Vertex Animation Textures (`--cook-vat`)**: Bakes skinned indexed `.glb` animations (`--clips idle:loop,walk:loop,... --supercompression zstd`) into meshopt-compressed `.mesh.glb`, `R16G16B16A16_SFLOAT` `.vat.pos.ktx2`, `R8G8B8A8_UNORM` `.vat.nrm.ktx2`, and `gerry.vat/1` `.vat.json` manifests validated against TSL `vertexIndex`.

---

## Honest Performance & Memory Disclosures

- **Native Criterion vs. Wasm Browser/Node Full-Tick Benchmarks**: Native Criterion benchmarks (`cargo bench -p gerry-sim`, e.g. `223.8 µs` full 60 Hz sim + cull on settled ticks) measure native machine instructions on a settled scene and are faster than in-browser WebAssembly execution. Measure actual WebAssembly `sim_step` cost via **`pnpm bench:wasm`** (`scripts/bench-sim-wasm.mjs`) and Chromium `requestMetrics().p95SimStepMs`.
- **Flow-Field Scalar Integration + SIMD Steering**: Weighted Octile Dijkstra wavefronts, tiled portal/island updates, and resumable A\*/Theta\* in `crates/gerry-sim` run as deterministic scalar kernels, while 65k flowgen row generation, spatial-hash avoidance, Context Steering/ORCA-lite, and 15 Hz crowd locomotion execute via IEEE-754 strict `wasm32` `simd128` vector loops (with `0` `relaxed-simd` ops).
- **Standalone Audio Wasm vs. Full Stack Footprint**: The `23.4 KB` brotli-11 (`117.4 KB` raw) measurement covers `gerry_audio_dsp.wasm` alone; including `@gerry-engine/audio-host`, `@gerry-engine/audio`, and a Three/Babylon adapter totals `~48–51 KiB` brotli-11 (`docs/audio/README.md`).
- **Zero-Alloc Scope**: "Zero steady-state heap allocations" applies strictly to the hot fixed-timestep Rust `sim_step` loop (`256 KiB` bump arena), AudioWorklet DSP `process()`, and steady-state JS render/audio frame loops — **not** one-time startup initialization (`init_stress_world`, asset cooking/decoding, GCOL staging) or discrete Pause/Card DOM state updates.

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
cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown --features relaxed-simd -- -D warnings
cargo clippy --locked -p gerry-audio-dsp --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p gerry-sim --no-default-features --features dim2 --all-targets -- -D warnings
cargo clippy --locked -p gerry-sim --features deterministic --all-targets -- -D warnings
cargo clippy --locked -p gerry-sim --no-default-features --features dim2,deterministic --all-targets -- -D warnings
cargo test --locked --workspace                                             # dim3 default (140 tests)
cargo test --locked -p gerry-sim --no-default-features --features dim2     # 2D Rapier/Parry (74 tests)
cargo test --locked -p gerry-sim --features deterministic                  # enhanced-determinism (77 tests)
cargo test --locked -p gerry-sim --no-default-features --features dim2,deterministic # (74 tests)
cargo bench --locked -p gerry-sim --no-run                                 # verify Criterion bench builds
$env:RUSTDOCFLAGS="-D warnings"; cargo doc --locked --workspace --no-deps   # Linux/macOS: RUSTDOCFLAGS="-D warnings" cargo doc ...

# 4. Full TypeScript typecheck (packages + .d.mts + apps + tsconfig.test.json), package builds, Vitest & audit
pnpm typecheck
pnpm build:packages
pnpm verify:packages
pnpm test:ts
pnpm bench:dsp                       # Strict Gate 0.4 wall-clock p99 <= 0.45 ms DSP benchmark (run on idle CPU)
pnpm bench:wasm                      # Measure compiled .wasm footprint & steady-state Wasm step timings
pnpm audit --audit-level=high

# 5. Offline asset cooker meshoptimizer self-test (see tools/asset-cooker/README.md)
pnpm cook:asset --self-test

# 6. Build production Vite 8 bundles (`apps/sandbox/dist` & `apps/bench-harness/dist`)
pnpm build

# 7. Run Playwright E2E Gates (9/9: WebGPU, WebGL 2, ?noPost=1 HUD + F3, KTX2/GLB CSP, Mode B, non-COOP/COEP, /gerry-engine/ subpath, AudioWorklet, Resize)
pnpm test:e2e --project=hardware-gpu      # Local hardware WebGPU + WebGL 2 + AudioWorklet + CDP Reflow
pnpm test:e2e:ci                          # Cross-platform CI SwiftShader profile against production `vite preview`

# 8. Verify canonical naming & zero unresolved publication placeholders (or reconfigure a fork)
pnpm check:names
pnpm configure:repo --check

# 9. Native Criterion 50k simulation micro-benchmark (optional)
cargo bench -p gerry-sim

# 10. Launch The Foundry Breach 3D Showcase (http://127.0.0.1:5173)
pnpm dev
```

---

## Sandbox URL Query Flags (`apps/sandbox`)

- `?tour=1`: Starts *The Foundry Breach* in guided cinematic camera tour mode across the Airlock, Breach Threshold, Foundry Overview, and Catwalk vantage points (toggles cleanly with Free Play).
- `?preset=120hz` *(default)*, `?preset=high` (`high-60hz`), or `?preset=mobile` (`mobile-balanced`): Selects CSM shadow cascade & post-process quality tier, mobile VAT/VRAM budgets, and `TouchControls` (use `?preset=mobile` on phones, tablets, and low-power GPUs).
- `?forceWebGL=1`: Forces `WebGLBackend` + `2048 × 64` `RGBA32F DataTexture` vertex-texture-fetch fallback.
- `?forceModeB=1`: Forces Mode B Main-Thread + `LocalBufferInputTransport` + `4 × 4,160 B` `TransferablePoolAudioTransport` (simulating mobile WebViews and non-COOP/COEP embedded portals without `SharedArrayBuffer`).
- `?noPost=1`: Skips `EnginePostPipeline` (Bloom & FXAA) and renders directly to the swapchain with MSAA and the fallback `ZeroGcTelemetryHud` pass.
- `?forceSimd128=1`: Forces strict IEEE-754 `gerry_sim_simd128.wasm` even when `relaxed-simd` is supported.
- `?nav=1` / `?navdebug=1`: Enables the Flow-Field navigation grid & vector debug overlay.
- `?debug=collision`: Renders live GCOL static collision physics/acoustic wireframes.
- `?noHud=1`: Disables the `ZeroGcTelemetryHud` overlay (`F3` toggles HUD visibility live during gameplay).
- `?noBoot=1`: Skips automatic showcase boot while exposing `window.__RUN_AUDIO_GATE_04__` for isolated Chromium AudioWorklet Gate 0.4 verification.

---

## Static Hosting, Subpaths & Cross-Origin Isolation

- **Canonical Wasm directory**: `pnpm build:wasm` outputs all three binaries to `packages/abi/wasm/`. Both Vite apps copy them automatically into `dist/wasm/` during `pnpm build` (and fail the build with an error if any expected `.wasm` binary is missing unless `ENGINE_ALLOW_MISSING_WASM=1`), avoiding duplicated committed binaries.
- **Strict CSP & Mode A (`SharedArrayBuffer`) vs Mode B (Graceful Fallback)**:
  - Cloudflare Pages and Netlify automatically pick up [`apps/sandbox/public/_headers`](./apps/sandbox/public/_headers) and [`apps/bench-harness/public/_headers`](./apps/bench-harness/public/_headers) (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, immutable `/assets/*` & `/:subpath/assets/*` caching, `/wasm/*` & `/:subpath/wasm/*` Wasm headers, and static `favicon.svg`) to enable **Mode A** (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`).
  - **Layered Strict CSP**:
    - Document, AudioWorklet, and Engine Simulation/Render Worker enforce strict `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'` (zero `blob:` workers, zero `'unsafe-inline'` styles, zero `'unsafe-eval'`, and zero-`blob:` GLB image decoding via `createImageBitmap(blob)`).
    - The Basis Universal transcoder worker (`/assets/basis-transcoder.worker*` and `/:subpath/assets/basis-transcoder.worker*`) runs inside an isolated per-worker CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`), strictly confining Emscripten `embind` dynamic function creation away from the document and engine worker.
  - Static hosts and mobile wrappers that do not permit custom COOP/COEP headers (such as standard GitHub Pages, iOS/Android WebViews, Capacitor/Cordova shells, or instant-game portals) automatically degrade to **Mode B** (lazily loaded isometric Main-Thread `EngineRuntimeCore` + `4 × 4,160 B` Transferable `MessagePort` pool) with zero configuration.

---

## GitHub Release & Publishing

- **Node 24 SHA-Pinned CI & GitHub Pages**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) pins 100% of Actions to live-verified Node 24 / shell-composite 40-char commit SHAs with `persist-credentials: false`, uses PR-only `cancel-in-progress`, downloads SHA-256-verified Binaryen `version_134.a`, verifies Rust MSRV `1.90.0` via explicit `RUSTUP_TOOLCHAIN=1.90.0` + `rustc --version` assertion across all host/feature/`wasm32` targets (including `dim2,deterministic`), runs full 7-target Clippy + tests + post-build `XTASK_REQUIRE_WASM_BINARIES=1` Wasm binary verification + benches + rustdoc, audits Rust (`cargo audit` via `rustsec/actions/cargo-audit-install`) & JS/TS (`pnpm audit --audit-level=high`), runs Windows & macOS smoke matrices, uploads both `sandbox-dist` & `bench-harness-dist` (verifying `dist/wasm/` & `favicon.svg`), and executes all 9 Playwright E2E gates against production `vite preview`.
  - [`.github/workflows/pages.yml`](./.github/workflows/pages.yml) deploys `apps/sandbox` to GitHub Pages (`https://alexandrecoutu82-source.github.io/gerry-engine/`) only after a `push` run of `CI` succeeds on `main` in the same repository (blocking fork-PR `workflow_run` triggers), with `pages: read` on `build`, `actions/configure-pages` `base_path` normalization, and pre-upload verification of `dist/index.html` asset paths, `favicon.svg`, and `dist/wasm/*.wasm`.
- **Two-Job Isolated Signed Draft Tag Releases (`v*.*.*`)**:
  - Pushing a semver tag (`git tag v0.2.0 && git push origin v0.2.0`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml):
    1. **`build`** (`permissions: { contents: read }`, `persist-credentials: false`): validates strict semver & parity across `Cargo.toml`, all 9 workspace `package.json` manifests, and `CHANGELOG.md`, enforces `pnpm check:names` and `node scripts/configure-repo.mjs --check`, runs `pnpm audit`, Rust fmt + 7-target Clippy + full feature tests + Wasm build + `XTASK_REQUIRE_WASM_BINARIES=1` verification, TS typecheck/tests, asset-cooker self-test, and standalone sandbox build, then packages deterministic `-I 'gzip -n'` tarballs (`gerry-engine-wasm-<ver>.tar.gz` and `gerry-engine-sandbox-<ver>.tar.gz`, each bundling `LICENSE-MIT`, `LICENSE-APACHE`, and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)) alongside raw `.wasm` binaries and `SHA256SUMS.txt`.
    2. **`publish`** (`permissions: { contents: write, id-token: write, attestations: write }`, zero repo checkout / zero build-code execution): downloads the release bundle, re-verifies `SHA256SUMS.txt`, generates Sigstore OIDC build provenance via `actions/attest-build-provenance`, synthesizes release notes via `gh api /repos/.../releases/generate-notes` appended to the verification header, and creates a `--draft` GitHub Release titled `Gerry Engine <ver>` ready for maintainer review and one-click publication.
  - Downstream verification:
    ```bash
    sha256sum --check SHA256SUMS.txt
    gh attestation verify gerry-engine-wasm-v0.2.0.tar.gz --repo alexandrecoutu82-source/gerry-engine
    gh attestation verify gerry-engine-sandbox-v0.2.0.tar.gz --repo alexandrecoutu82-source/gerry-engine
    ```
- **Brand Assets & GitHub Social Preview**: Vector and raster brand assets live in `docs/branding/` ([`gerry-engine-logo.svg`](./docs/branding/gerry-engine-logo.svg), [`gerry-engine-banner.png`](./docs/branding/gerry-engine-banner.png) / [`.svg`](./docs/branding/gerry-engine-banner.svg), and the 1280×640 GitHub Social Preview [`gerry-engine-social-preview.png`](./docs/branding/gerry-engine-social-preview.png)).
- **Fork Configuration Utility**: Downstream forks using template placeholders can run `pnpm configure:repo --owner <owner> --repo gerry-engine --email <email>` (followed by `pnpm configure:repo --check`) to configure repository metadata, GitHub Pages Live Demo links, `CODEOWNERS`, and private contacts.

---

## Community & Governance

- [AI & Navigation Architecture](./docs/ai/ARCHITECTURE.md) · [Phase 0 Baseline](./docs/ai/BASELINE.md) · [Empirical Results](./docs/ai/RESULTS.md)
- [Contributing Guide](./CONTRIBUTING.md)
- [Security Policy](./SECURITY.md)
- [Code of Conduct](./CODE_OF_CONDUCT.md)
- [Changelog](./CHANGELOG.md)
- [Third-Party Notices](./THIRD_PARTY_NOTICES.md)
- [Offline Asset Cooker Documentation](./tools/asset-cooker/README.md)

## License

**Gerry Engine** source code is dual-licensed under either:

- [Apache License, Version 2.0](./LICENSE-APACHE)
- [MIT License](./LICENSE-MIT)

at your option. Compiled binary and bundled web release artifacts statically link or minify third-party open-source components governed by their respective Apache-2.0, MIT, BSD-3-Clause, and Zlib licenses; see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
