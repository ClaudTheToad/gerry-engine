<p align="center">
  <img src="docs/branding/gerry-engine-banner.png" alt="Gerry Engine — High-Throughput 3D/2D WebGPU & Rust/Wasm Game Engine for Desktop & Mobile" width="100%" />
</p>

<h1 align="center">Gerry Engine</h1>

<p align="center">
  <strong>High-Throughput 3D &amp; 2D WebGPU + Rust/Wasm SIMD128 Game Engine — Built for Desktop, Web, PWA &amp; Mobile Games</strong>
</p>

<p align="center">
  <a href="https://github.com/ClaudTheToad/gerry-engine/actions/workflows/ci.yml"><img src="https://github.com/ClaudTheToad/gerry-engine/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/ClaudTheToad/gerry-engine/releases"><img src="https://img.shields.io/github/v/release/ClaudTheToad/gerry-engine?include_prereleases&amp;sort=semver" alt="Release" /></a>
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

- **Playable Showcase Link (Coming Soon):** The standalone GitHub Pages demo has been retired; a direct link to a playable game built with Gerry Engine will be placed here later. You can run *The Foundry Breach* (3D) and *Sector 2D* showcases locally at `http://127.0.0.1:5173/` via `pnpm dev`.
- **Local Showcase Presets & Flags (`pnpm dev`, default `.gscnb` `?bundle=1` + Guided Tour `?tour=1` + Live Inspector `?inspector=1`):** `?tour=0` (Start in Free FPS) · `?dim=2` (*Sector 2D* Showcase) · `?dim=2&bundle=0` (Loose `.gscene.json` Source) · `?inspector=0` (Hide Live Inspector) · `?preset=mobile` (Mobile-Balanced) · `?forceWebGL=1` (WebGL 2 Fallback) · `?forceModeB=1` (Main-Thread Fallback) · `?noPost=1` (Direct Swapchain) · `?nav=1` (Flow-Field Overlay) · `?noHud=1` (Hide HUD)

---

## Capabilities & Possibilities

Gerry Engine combines native-grade Rust data-oriented simulation and audio DSP with modern browser GPU pipelines, enabling studios and indie developers to build ambitious **2D, 2.5D, and 3D games** across desktop and mobile without sacrificing frame pacing or security:

- **50,000-Entity 3D & 2D Simulation Core**: Fixed-memory Rust `.bss` AoSoA ECS (`10,000` `rapier3d` or `rapier2d` rigid bodies + `40,000` `simd128` crowd/ballistic entities) with `0` steady-state heap allocations, batched `PhysicsQueryBuffer` (`ray`/`sphere`/`capsule`/`box` casts & overlaps), `KinematicCharacterController`, `ImpulseJointSet`, lazy `TransformHierarchy`, 6-plane Gribb-Hartmann SIMD frustum culling, and `263.88 µs` (`223.8 µs` legacy stress) full 60 Hz simulation + culling on native Criterion benchmarks.
- **Scalable AI, Tiled Flow Fields & Tactical Locomotion (`g.ai`)**: On-demand zero-alloc `NavWorld` (`1.678 MiB` / `1,759,360 B`) & `AiWorld` (`2.60 MiB` / `2,724,992 B`) supporting up to `51,200` crowd entities + `2,048` rich tactical agents, `64` factions (`O(1)` bitmask hostility), `51,200`-cap target spatial hash, Kung-Fu Circle attack tokens, 8-bucket fast uniform + weighted Octile Dijkstra, bilinear/DDA smooth flow fields with Listing 13.1 congestion penalty + `4`-slot `NavFieldSolver` + `16×16` tiled LRU multi-goal cache (`NavTileCache`), `HotAgentArrays::goal_role` tactical roles (`Vanguard`/`Flanker`/`Suppressor`/`Scout`/`Guard`), 3-stage BVH perception (`TLS`/`LKP` memory + vision-first `NoiseEvent` hearing), Crowd/Rich FSM + `3` static Event-Driven Behavior Trees (`TacticalStandard`, `AggressiveFlanker`, `OverwatchSuppressor`) + IAUS Utility AI (seeded `personality_weights`, role curves, top-25% weighted roulette), `64×64` sliced influence maps, resumable A\*/Theta\*, Context Steering + ORCA-lite (`inv_c` normalized + `NavGrid`-clamped), deterministic Pixel 6 (`mobile`) to Ryzen 9 7950X3D (`ultra`) integer work-unit budgets (`175.81 µs` 10k Mobile / `1.067 ms` 50k Ultra), flight recorder, and 1-draw-call WebGPU `DebugDrawOverlay`.
- **Next-Gen WebGPU + Seamless WebGL 2 Rendering**: Three.js `r188` `WebGPURenderer` with TSL node shaders, `reversedDepthBuffer`, `HalfFloatType` HDR/IBL, **Clustered Forward+** lighting & `.once()` `DecalEvalStruct` projected decals (`256` lights + `256` decals in `70 KiB` GPU buffers, GLSL deduplication), pooled lazy **`2048×2048` 4-tap PCF local spot shadow atlas** (WebGL 2 UBO shadow matrices/rects staying `<= 14` fragment samplers + WebGL 2 `high-60hz` 2-cascade cap + WebGL 2 GTAO default off), half-resolution toroidal Blue-Noise **GTAO**, `CSMShadowNode` cascaded shadows, Bloom -> AgX/ACES/Neutral -> FXAA `RenderPipeline`, `warmupScenePipelinesAsync()`, `StaticWorldChunkBuilder`, `HeroSkinningManager`, `CohortIndirectCuller` WebGPU compute indirect culling (+ Wasm fallback) with 15-ALU TSL `quatRotate` SSBO instancing, and an automatic `2048 × 64` `RGBA32F DataTexture` WebGL 2 fallback.
- **v0.6 Look-Dev, Procedural Atmosphere & Zero-Sampler Surface Quality**: Unified Look-Dev system (`LookPresetName`: `foundry-breach`, `golden-hour`, `alpine-daylight`, `overcast-noir`, `neon-cyber`, `studio-clean`) via zero-Three/zero-DOM `@gerry-engine/runtime/look`, `g.scene.applyLookPreset()` / `g.scene.setLook()`, `GameHandle` & `.gscene.json` `environment`, procedural atmospheric sky (`clampSunElevationDeg` `[-5, 85]` deg), branchless height/inscatter fog (`none | linear | exp2 | height`), white balance + Lift/Gamma/Gain + 3D LUT grading, zero-recompile live Look updates, plus zero-sampler surface quality (`PROCEDURAL_MATERIAL_PRESETS`: `concrete`, `wet-asphalt`, `brushed-metal`, `industrial-grate`, `painted-steel`, `matte-ceramic`; Kaplanyan/Vlachos geometric Specular AA `specularAa`; Desktop-WebGPU Mikkelsen 3-tap hex anti-tiling `antiTiling: 'hex'`; and VAT per-instance `variation`/`fx` pulses). See [`examples/lookdev-showcase/`](./examples/lookdev-showcase/README.md).
- **True 2D & 3D Physics + Optional Determinism**: Compile with `dim3` (`rapier3d`/`parry3d`) or `dim2` (`rapier2d`/`parry2d`, `gerry_sim_2d_*.wasm`) with Tick-0 spawn parity and XY navigation avoidance focus tracking, and enable the `deterministic` feature (`glam/libm` + `glam/scalar-math` + Rapier/Parry `enhanced-determinism` + verified `0` `relaxed-simd` ops in simulation/physics/acoustics) for lockstep multiplayer, replays, and killcams.
- **Studio-Grade 3D Psychoacoustic Audio (`8–192 kHz`)**: `#![no_std]` zero-glue `AudioWorklet` Wasm DSP (`25.5 KB` brotli-11 `full` / `23.1 KB` `lite`) with standalone `worklet-entry.js` + lazy `./uploader` & `./gate` host splitting, `64` active + `8` click-free steal-fade SIMD voices, per-bus Cytomic LPF, SPSC `32`-entry voice-ended ring, BVH-accelerated `BoxOccluders` + 5-ray `parry::Bvh` acoustic obstruction & occlusion, cubic Lagrange FIR Woodworth ITD + Cytomic MagLS HRTF, Jot 8-line Householder FDN reverb, `MixSnapshotManager`, `.gab` & WebCodecs **Opus** `AudioStream` (`32` slots), coalescing `PcmBankUploader` slab, 5-bus priority ducking + `Master` mute, and an adaptive ITU-R BS.1770-4 true-peak brickwall limiter (`p99 = 0.356 ms`, `13.3%` of the `2.667 ms` audio budget).
- **Declarative Scenes, Single-Fetch `.gscnb` Bundles, Live Inspector & Lazy Mode A SDK**: Author worlds via `gerry.scene/1` (`.gscene.json`) + `g.scene.emitterVoice(id)` + `defineGame()` / `createGame()` / `hostGameWorker()` (`6,944 B` eager Mode A entry in `apps/sandbox`; `1,696 B` `index-*.js` / `3,365 B` total eager JS in `create-gerry-game` `src` scaffolds and `1,648 B` / `3,359 B` in `dist`, targeting `< 100 KB` E2E / `<= 160 KiB` via `gerry doctor --bundle --max-entry-bytes`), cook single-fetch `gerry.gscene.bin/1` (`.gscnb`) containers via `gerry cook bundle` with multi-bundle digest collision keying + multi-prefix `SceneBundleAssetResolver`, inspect scenes live with the zero-reload `EngineInspectorController` (`@gerry-engine/runtime/inspector` + lazy `@gerry-engine/ui-layer`), cook `.gcol` / `.vat` / `--cook-mesh` 3-tier LODs, `KTX2` Basis `UASTC`/4 bpp `BC1` `ETC1S`, zero-`blob:` GLB `createImageBitmap` decoding, and LRU VRAM budgeting via `AssetStreamer`.
- **Multi-Modal Input & Zero-Reflow UI**: Coalesced `PointerEvent` (touch, stylus, mouse) with unlocked drag capture, physical `KeyboardEvent.code`, W3C Gamepad with shortest-angle 120/240 Hz look interpolation, opt-in `WebHID` DualSense, and a WCAG 2.1 AA `contain: strict` HUD/Pause overlay (`0` active-gameplay DOM reflows, `0` `backdrop-filter`, `0` inline `<style>` tags).
- **Hardened Strict-CSP & Zero-Glue Wasm Isolation**: `0` Wasm JS imports, `0` custom metadata sections, non-shared fixed 32-bit linear memory (`32 MiB` sim / `64 MiB` DSP), and layered strict Content-Security-Policy separating the Basis transcoder worker from the document and engine worker.

---

## Built for Mobile Games & Cross-Platform Web

**Yes — Gerry Engine is architected to build and ship mobile games** across **iOS Safari, Android Chrome, installable PWAs, embedded mobile WebViews, instant-game portals, and hybrid App Store / Google Play wrappers (Capacitor, Cordova, and Android TWA)**:

| Mobile Challenge | How Gerry Engine Solves It |
| :--- | :--- |
| **No COOP/COEP in Mobile WebViews & Portals** | **Dual-Mode Execution (Mode A & Mode B)**: Automatically runs on a Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer` (**Mode A**) when COOP/COEP headers are present, and seamlessly falls back with zero configuration to **Mode B** (lazily loaded Main-Thread `EngineRuntimeCore` + zero-alloc `4 × 4,224 B` Transferable `MessagePort` pool) inside iOS/Android WebViews, Capacitor/Cordova/TWA shells, instant-game portals, and standard static hosts. |
| **Fragmented Mobile GPUs (iOS & Android)** | **WebGPU + Automatic WebGL 2 Fallback + Mobile Quality Tier**: Harnesses WebGPU on flagship mobile devices and automatically falls back to `WebGLBackend` + `RGBA32F DataTexture` instancing on older GPUs, paired with the `?preset=mobile` (`mobile-balanced`) shadow & post-processing preset and optional `?noPost=1` direct swapchain path. |
| **Cellular Downloads & Tight Mobile VRAM** | **Mobile-Scale Network & VRAM Footprint**: `641.1 KB` (`528.5 KB` `dim2`) brotli-11 simulation Wasm + `25.5 KB` (`23.1 KB` `lite`) brotli-11 3D audio DSP + `6,944 B` (`2.5 KB` brotli-11) eager Mode A main-thread entry in `apps/sandbox` (`1,696 B` `index-*.js` / `3,365 B` total eager JS w/ Vite preload helper in `create-gerry-game` `src` builds, `1,648 B` / `3,359 B` in `dist` builds, `< 100 KB` E2E / `<= 160 KiB` default `gerry doctor --bundle` gate) for fast cold boot over 4G/5G. `gerry cook` compiles KTX2 Basis Universal textures (`ETC1S`/`UASTC`) that transcode directly to mobile-native **ASTC / ETC2** GPU blocks (or single-fetch `.gscnb` bundles), paired with `meshoptimizer` quantized LOD geometry and `AssetStreamer` LRU VRAM eviction. |
| **GC Stutter, Battery Drain & Thermal Throttling** | **Zero-GC Frame Pacing**: Fixed-memory Rust `.bss` AoSoA ECS (`0` steady-state heap allocations, `0` `memory.grow`), zero-allocation TypeScript render/audio loops, and `contain: strict` zero-reflow HUD/Pause UI eliminate JavaScript garbage-collection hitches and layout thrashing on mobile CPUs. |
| **Touch, Mobile Controllers & Responsive Viewport** | **Mobile-Ready Input & PWA Shell**: Coalesced `PointerEvent` handling (touch, drag look, stylus, mouse) works seamlessly alongside Bluetooth W3C Gamepads (Backbone, Xbox, PlayStation), paired with mobile `viewport-fit=cover`, `100dvw`/`100dvh`, `touch-action: none`, `overscroll-behavior: none`, `theme-color`, an installable CSP-safe [`manifest.webmanifest`](./apps/sandbox/public/manifest.webmanifest), and coarse-pointer touch targets in the Pause UI. |

---

## Game Genres & Use Cases

| Target Genre / Use Case | Engine Strengths Leveraged |
| :--- | :--- |
| **Mobile Web, PWA & Hybrid App-Store Games** | Mode B WebView auto-fallback, `?preset=mobile`, `AI_QUALITY_MOBILE` Pixel 6 budget tier, KTX2 Basis ASTC/ETC2 VRAM budgets, `~667 KB` brotli Wasm core (`~552 KB` `dim2` + `lite` audio), zero-GC pacing, Capacitor/Cordova/TWA ready |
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
| **Cross-Layer ABI** | `crates/gerry-abi` (`#![no_std]`)<br>`@gerry-engine/abi` (auto-generated)<br>`crates/xtask` | Byte-exact `#[repr(C)]` contracts (`GERRY_ABI_VERSION = 0x0003_0000`, `DSP_ABI_VERSION = 0x0003_0000`) verified by `offset_of!` & `xtask codegen-abi --check`: `InputFrameState` (`64 B`, 64B-aligned), `RenderFrameHeader` (`64 B`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B` TRS+Quat), `PhysicsQueryBuffer` (`36,928 B`, `256` requests / `512` hits), `StaticBoxColliderDesc` (`32 B`), `AudioSpscRingBuffer` (`66,048 B`, `128 B`-aligned with `32`-slot `voice_ended_ring_packed` and isolated `SpscHostControlLine` `host_flags`), `AudioTransferBatchBuffer` (`4,224 B`), `bytemuck::Pod` `AudioCommandPacket` (`32 B`), `AudioBusId.Master = 5`, generated bitfield unpack helpers, and `supportsWasmSimd128()` / `supportsWasmRelaxedSimd()`. `xtask build-wasm` emits **6 zero-glue Wasm targets** (`dim3`, `dim2`, `audio-dsp`, `audio-dsp.lite`, plus `--deterministic` / `--include-slice`) with two-pass `wasm-opt -O3` (`max_fn = 77.7 KB`), post-opt `name`-verified Section 3/8/9 call-graph `relaxed-simd` isolation, metadata stripping, non-shared 32-bit memory, `.data` caps, and path scrubbing. |
| **Simulation, Physics & AI** | `crates/gerry-sim` (`cdylib`, fixed `32 MiB` Wasm memory) | `50,000`-entity 2-stream `Chunk4` (`64 B` hot bounds + `192 B` lazy transforms) `.bss` AoSoA world, 3-level `HiBitSet64`, `256 KiB` `FrameBumpArena` (`0` steady-state heap allocs), `rapier3d`/`rapier2d 0.36.1` (`10,000` bodies, `PhysicsQueryBuffer` ray/shape casts & overlaps, `KinematicCharacterController` `64` slots, `ImpulseJointSet` `256` slots, runtime `BODY_CONFIG_FLAG_*`, `glam/libm`+`det_{expf,logf,powf}` in `deterministic`) + `40,000` `simd128` crowd/ballistic entities, lazy `TransformHierarchy` (`~570 KiB` heap, `8,192` edges, `16`-depth topological propagation), lazy `NavWorld` (`1.678 MiB` / `1,759,360 B`: 8-bucket fast + weighted Octile Dijkstra, bilinear/DDA smooth flow w/ congestion penalty, `NavTileCache` `16×16` tiled portals/islands/LRU cache, fair rotated avoidance with `dim2` XY focus tracking & `NavChunk4` speed scaling) + lazy `AiWorld` (`2.60 MiB` / `2,724,992 B`: `HotAgentArrays::goal_role`, `64`-faction/`51.2k`-target spatial hash, attack tokens, BVH `segment_blocked` LOS + `TLS`/`LKP` memory + vision-first `NoiseEvent` hearing, Crowd/Rich FSM + `3` static Event-Driven BTs + Utility AI w/ seeded `personality_weights` & top-25% weighted roulette, `64×64` influence maps, resumable A\*/Theta\* w/ door-toggle hash invalidation, Context Steering + `NavGrid`-clamped ORCA-lite, `dim2`/`dim3` Rapier velocity sync, deterministic integer LOD budgets, `AiFlightRecord`, `DebugDrawBuffer`), Lengyel 6-plane SIMD culling, interpolated 60 Hz gamepad look, `leaf_id`-filtered 5-ray `parry::Bvh` acoustics, and **`0`** `relaxed-simd` ops in physics/acoustics/AI/nav/simulation. |
| **Rendering & Shaders** | `@gerry-engine/renderer-webgpu`<br>`tools/asset-cooker` | `three@0.188.0` `WebGPURenderer` (`reversedDepthBuffer: true`, `HalfFloatType` HDR/IBL, **Clustered Forward+** `256` lights + `256` decals with `.once()` `DecalEvalStruct` + GLSL deduplication in `70 KiB` GPU buffers, pooled lazy `2048×2048` 4-tap PCF local spot shadow atlas with WebGL 2 UBO shadow matrices/rects staying `<= 14` fragment samplers, half-res toroidal `64×64` Blue-Noise **GTAO** default-on WebGPU / default-off WebGL 2 + bilateral blur, `CSMShadowNode` with WebGL 2 `high-60hz` 2-cascade cap, `RenderPipeline` Bloom -> AgX/ACES/Neutral + white balance + Lift/Gamma/Gain/LUT -> FXAA over depthless `rtt` target, `?noPost=1` direct swapchain, `warmupScenePipelinesAsync()`, `onDeviceLost`/`onContextRestored` recovery), `tsl-atmosphere.ts` procedural sky & branchless height/inscatter fog + `look.ts` (`6` `LOOK_PRESET_NAMES`), `tsl-surface-quality.ts` (`applyGeometricSpecularAA`, Desktop-WebGPU `sampleHexTiledTexture`/`Normal`, `applyAnimVariationAndFxToMaterial`) + `6` `PROCEDURAL_MATERIAL_PRESETS`, `StaticWorldChunkBuilder` (`dynamicNodes`, material overrides, animation clips, `<= 12` draws/chunk), `HeroSkinningManager`, `CohortIndirectCuller` WebGPU compute indirect culling + Wasm fallback with 15-ALU TSL `quatRotate` SSBO / `RGBA32F DataTexture`, `CspSafeKTX2Loader` + zero-`blob:` GLB `createImageBitmap` decoder + `AssetStreamer`, native `--cook-mesh` (`--specular-aa`) 3-tier LODs (`1.0, 0.5, 0.25`), single-fetch `.gscnb` (`gerry.gscene.bin/1`) bundle cooker (`gerry cook bundle`), and layered strict CSP. |
| **3D Audio DSP** | `crates/gerry-audio-dsp` (`#![no_std]`, fixed `64 MiB` / `20 MiB` lite Wasm)<br>`@gerry-engine/audio-host`<br>`@gerry-engine/audio` | Zero-glue synchronous `WebAssembly.Instance(mod, {})` inside a CSP-safe bundled ES `AudioWorkletProcessor` (`worklet-entry.js`, zero `blob:` URLs, authoritative `sampleRate` priority, full `SHUTDOWN` port teardown) with lazy `./uploader` & `./gate` host code-splitting, **`8–192 kHz`** sample-rate scaling, `64` active + `8` click-free steal-fade SIMD voices with occluded 3D EOF tail drain, 2-slot IMA-ADPCM block cache, Cytomic Trapezoidal SVF occlusion + per-bus Cytomic LPF (`40..20,000 Hz`), SPSC `32`-entry `voice_ended_ring_packed`, `0` subnormals, cubic Lagrange FIR Woodworth ITD + ILD + continuous 3-biquad Cytomic MagLS HRTF, Jot 8-line Householder FDN reverb, 5-bus priority ducking + `AudioBusId.Master = 5` (`10 ms` exponential faders), adaptive BS.1770-4 Annex 2 true-peak brickwall limiter, coalescing slab `PcmBankUploader`, BVH `BoxOccluders`, `MixSnapshotManager`, and `.gab` / WebCodecs **Opus** `AudioStream` (`32` slots, `256 KiB` ping-pong halves, standalone `opus-decoder.worker.js`). |
| **Platform, Input, SDK & UI** | `@gerry-engine/platform-input`<br>`@gerry-engine/ui-layer`<br>`@gerry-engine/runtime`<br>`@gerry-engine/gameplay` | Isometric `EngineRuntimeCore` in Dedicated Worker + `OffscreenCanvas` + SABs (**Mode A**) or Main Thread + `4 × 4,224 B` Transferable `MessagePort` pool (**Mode B**), paired with `GerrySceneV1` (`gerry.scene/1` `.gscene.json`), single-fetch `.gscnb` (`gerry.gscene.bin/1`) loader with multi-bundle digest collision keying + multi-prefix `SceneBundleAssetResolver`, `g.scene.emitterVoice(id)`, `g.scene.applyLookPreset()` / `setLook()` / `getLook()`, `flushInitCommands()` deduplication, lazy `@gerry-engine/ui-layer`, zero-reload `EngineInspectorController` (`@gerry-engine/runtime/inspector` — default on in showcase unless `?inspector=0`, opt-in `?inspector=1` in standalone `createGame()`, companion pop-out `?noBoot=1&companion=1`), and `@gerry-engine/runtime/{flags,bootstrap,look}` lazy SDK (`6,944 B` eager Mode A entry in `apps/sandbox`; `~3.4 KB` in `create-gerry-game`, `<= 160 KiB` verified via sorted per-chunk `gerry doctor --bundle --max-entry-bytes`). Multi-device ref-counted input masks + `ActionSpec` mouse/pad bindings + `> 0.45` L2/R2 gating + pointer-captured `TouchControls` (`>= 48px` targets) + `WebHID` DualSense; WCAG 2.1 AA Tier-1 `contain: strict` Pause UI with constructable `CSSStyleSheet` (`adoptedStyleSheets`), `Master` + 5-bus mixer, `prefers-reduced-motion`, `0` `backdrop-filter`, and `0` active-gameplay DOM reflows. |
| **AI Tooling, MCP & Plugin** | `@gerry-engine/mcp` (`gerry-mcp`)<br>`@gerry-engine/cli` (`gerry`)<br>`plugins/gerry-engine/`<br>`@gerry-engine/gameplay/headless` | Local MCP server (`<= 16 KiB` across `12` core model tools + `3` Antigravity App UI tools, `gerry://` schema/recipe/error resources, stdio + HTTP session transports, interactive HTML inspector UI, atomic PID lockfiles, process-tree reaper, compositor & Playwright visual/audio proof gates), portable multi-harness plugin (`Antigravity`, `Claude Code`, `Claude Desktop`, `Cursor`, `VS Code`, `Codex`) with staged schemas/cooker/`release-manifest.json`/agent docs + lifecycle safety hooks, deterministic headless runtime (`createHeadlessGame` + `SpatialOracle` + `gerry.trace/1`), and `T1–T10` agent evals ([`docs/agent/EVAL_PROTOCOL.md`](./docs/agent/EVAL_PROTOCOL.md)). |

---

## Verified Footprint & Performance

Measured empirically on `rustc 1.98.1`, `pnpm 10.22.0` (targeting `Node ^22.22.2 || ^24.15.0 || >=26.0.0`, [`.nvmrc`](./.nvmrc) `22.22.2`), `Vite 8.4.6`, `Vitest 5.1.2`, and `Playwright 1.66.1` (Chromium, local AMD Ryzen 9 7950X3D workstation):

<!-- claims:start -->
<!-- Generated from release-manifest.json (v0.5.0) — do not edit by hand -->

| Artifact | Raw | Gzip-9 | Brotli-11 | SHA-256 (prefix) |
| :--- | ---: | ---: | ---: | :--- |
| `gerry_sim_simd128.wasm` | 2296.7 KB | 857.4 KB | 641.8 KB | `a64ce5ed4a12...` |
| `gerry_sim_relaxed.wasm` | 2360.9 KB | 865.2 KB | 642.3 KB | `7ebff7a8dea1...` |
| `gerry_sim_2d_simd128.wasm` | 1730.0 KB | 691.6 KB | 528.7 KB | `333a9e6eeb83...` |
| `gerry_sim_2d_relaxed.wasm` | 1772.3 KB | 696.9 KB | 530.5 KB | `d2f743c77444...` |
| `gerry_audio_dsp.wasm` | 90.2 KB | 30.9 KB | 25.5 KB | `9de069c4003c...` |
| `gerry_audio_dsp.lite.wasm` | 70.4 KB | 27.8 KB | 23.1 KB | `4aa67930f583...` |

| Package (`dist/`) | Raw | Gzip-9 | Brotli-11 |
| :--- | ---: | ---: | ---: |
| `@gerry-engine/abi` | 28.8 KB | 11.0 KB | 9.4 KB |
| `@gerry-engine/audio` | 75.5 KB | 24.2 KB | 21.6 KB |
| `@gerry-engine/audio-babylon` | 3.4 KB | 1.5 KB | 1.4 KB |
| `@gerry-engine/audio-host` | 240.9 KB | 84.6 KB | 72.1 KB |
| `@gerry-engine/audio-pack` | 8.1 KB | 3.8 KB | 3.4 KB |
| `@gerry-engine/audio-three` | 3.0 KB | 1.4 KB | 1.3 KB |
| `@gerry-engine/gameplay` | 209.1 KB | 67.8 KB | 60.2 KB |
| `@gerry-engine/mcp` | 182.4 KB | 56.6 KB | 50.1 KB |
| `@gerry-engine/platform-input` | 45.3 KB | 10.9 KB | 9.7 KB |
| `@gerry-engine/renderer-webgpu` | 453.0 KB | 127.7 KB | 107.1 KB |
| `@gerry-engine/runtime` | 149.3 KB | 43.8 KB | 39.3 KB |
| `@gerry-engine/ui-layer` | 55.5 KB | 13.3 KB | 11.7 KB |
<!-- claims:end -->

| Artifact / Gate | Verified Measurement |
| :--- | :--- |
| `packages/abi/wasm/gerry_sim_simd128.wasm` | **`2,296,411 B` (`2.30 MB`)** raw \| `data = 75,346 B` (`102` segments) \| **`max_fn = 77.7 KB`** (`77,678 B`) \| `0` imports \| `0` custom metadata sections \| fixed `512` pages (`32 MiB`) \| **`0`** `relaxed_*` ops |
| `packages/abi/wasm/gerry_sim_relaxed.wasm` | **`2,303,037 B` (`2.30 MB`)** raw \| `data = 75,350 B` (`102` segments) \| **`max_fn = 77.7 KB`** (`77,678 B`) \| `0` custom metadata sections \| **`2`** post-opt `name`-verified presentation-culling functions (**`331`** FMA ops; **`0`** in physics/acoustics/AI/nav/simulation/table via Section 3/8/9 call-graph verifier) |
| `packages/abi/wasm/gerry_sim_2d_simd128.wasm` | **`1,729,712 B` (`1.73 MB`)** raw \| `data = 70,247 B` (`86` segments) \| **`max_fn = 54.3 KB`** (`54,307 B`) \| `0` imports \| `0` custom metadata sections \| fixed `512` pages (`32 MiB`) \| **`0`** `relaxed_*` ops |
| `packages/abi/wasm/gerry_sim_2d_relaxed.wasm` | **`1,736,365 B` (`1.74 MB`)** raw \| `data = 70,252 B` (`86` segments) \| **`max_fn = 54.3 KB`** (`54,307 B`) \| `0` custom metadata sections \| **`2`** presentation-culling functions (**`331`** FMA ops) |
| `packages/abi/wasm/gerry_audio_dsp.wasm` / `.lite.wasm` | **`90,210 B` (`90.2 KB`)** (`1,024` pages / `64 MiB`, `data = 1,820 B`) / **`70,425 B` (`70.4 KB`)** (`320` pages / `20 MiB`, `data = 1,700 B`) \| `0` imports \| `0` custom metadata sections \| **`0`** `relaxed_*` ops |
| **Production Mode A Eager Entry (`apps/sandbox` & `create-gerry-game`)** | `apps/sandbox`: `assets/index-*.js` = **`6,944 B` (`6.9 KB` raw / `2.8 KB` gzip-9 / `2.5 KB` brotli-11)** in Mode A; `create-gerry-game`: `index-*.js` = **`1,696 B`** (`src`) / **`1,648 B`** (`dist`), totaling **`3,365 B`** (`src`) / **`3,359 B`** (`dist`) eager startup JS across `index-*.js` + Vite `preload-helper-*.js` in `Foundry 04` E2E (**`< 100 KB`** E2E target; `<= 160 KiB` / `163,840 B` default limit, `--max-entry-bytes` gating, and zero eager `three` imports verified by sorted per-chunk `gerry doctor --bundle`) |
| **Native Criterion 50k Simulation (`sim_gate_02`)** | `full_60hz_sim_tick_and_cull_50k` = **`263.88 µs`** (`[261.82, 265.96 µs]`), `even_120hz_cull_and_nlerp_only_50k` = **`203.71 µs`** (`[202.78, 204.85 µs]`), `256 KiB` `FrameBumpArena` |
| **AI & Navigation Benchmarks (`nav_gate_03` / `ai_gate_04` / `nav_zigzag_baseline`)** | `ai_step_10k_crowd_mobile` = **`175.81 µs`**, `ai_step_10k_crowd_ultra` = **`484.20 µs`**, `ai_step_50k_crowd_ultra` = **`1.0666 ms`**, `ai_step_200_rich_full_perception_astar_orca` = **`113.02 µs`**, `full_60hz_sim_tick_and_cull_50k_nav` = **`471.51 µs`**, `slice_world_plus_nav_step_tick_combat` = **`68.162 µs`**, `10/10` maps `cell/oct = 1.0000`, `open` smooth `cont/euc = 1.0000`, `0` steady-state heap allocs ([`docs/ai/RESULTS.md`](./docs/ai/RESULTS.md)) |
| **Gate 0.4 — 64-Voice Occluded 3D Audio DSP** (`22,500` quanta / 60s @ 48 kHz, strict `bench:dsp`) | Active **`median = 0.237 ms`**, **`p95 = 0.332 ms`**, **`p99 = 0.356 ms`** (`13.3%` of `2.667 ms` budget, `<= 0.45 ms` strict gate); silence-decay ratio **`0.036×`** (**`0`** internal/output subnormals, **`0`** underruns/drops, `peak = 0.48340`) |
| **DSP Psychoacoustic, Limiter & Codec Probes (`8–192 kHz`)** | Continuous 3-biquad Cytomic HRTF **`<= 0.02 dB`** LF spread & azimuth-neutral zenith \| 4-point cubic Lagrange FIR ITD \| Hann-weighted pre-decimation anti-aliasing \| adaptive BS.1770-4 Annex 2 true-peak (`4×`/`2×`/`1×`, **`<= -0.30 dBTP`**) \| SR-invariant `10 ms` exponential faders \| Obstruction reverb 4 kHz HF error **`0.00 dB`** \| `Master` mute **`0.00000`** \| `32`-slot latched streaming refills & SPSC voice-ended ring |
| **Automated Verification Suites** | **`162`** Rust workspace tests (`gerry-abi` 10, `gerry-audio-dsp` 43, `gerry-sim` 94, `xtask` 15) + `dim2` (`91`) + `deterministic` (`94`) + `dim2,deterministic` (`91`) \| **`426`** Vitest tests across **`65`** suites \| **`16`** Playwright E2E tests per browser profile (`32` total across `hardware-gpu` and `ci-software`) across **`3`** specs (`audio-standalone`, `foundry`, `gates`) |

---

## AI, Navigation & Tactical Systems (`g.ai`)

Gerry Engine provides a data-oriented, zero-steady-state-allocation AI and pathfinding stack designed to scale deterministically from mobile WebViews (**Pixel 6** `mobile` preset) to desktop WebGPU (**Ryzen 9 7950X3D** `ultra` preset) — see [`docs/ai/ARCHITECTURE.md`](./docs/ai/ARCHITECTURE.md), [`docs/ai/BASELINE.md`](./docs/ai/BASELINE.md), and [`docs/ai/RESULTS.md`](./docs/ai/RESULTS.md):

- **Tiled Flow Fields & Multi-Goal Cache**: 8-bucket fast uniform + weighted Octile Dijkstra (`10`/`14` × terrain stamp cost), wall-masked bilinear + DDA smooth flow sampling with Listing 13.1 congestion penalty, `4` primary `NavFieldSolver` slots + `NavChunk4::speed_q` speed scaling, `16×16` sector portals, `O(1)` island reachability, dirty-tile incremental rebuilds, and a `NavTileCache` (`NavGoalCache`) LRU supporting concurrent squad/entity destinations (`HotAgentArrays::goal_role`) inside `1.678 MiB` (`1,759,360 B`).
- **Flexible Targets & 64 Factions**: `64`-faction `[u64; 64]` hostility matrix and `51,200`-entity target registry (switching automatically between dense scans and a `64×64` arena spatial hash) paired with per-target Kung-Fu Circle `AttackTokenPool` arbitration.
- **Perception, Brains, Tactics & Dual-Path Locomotion**: 3-stage BVH perception (`StaticScene::segment_blocked` + `TLS`/`LKP` memory + vision-first `NoiseEvent` hearing with over-budget occlusion rejection), Crowd FSM (`u8`) / Rich FSM / `3` static event-driven Behavior Trees (`DEFAULT_TACTICAL_BT`, `FLANKER_TACTICAL_BT`, `OVERWATCH_TACTICAL_BT`) / IAUS Utility AI with seeded `personality_weights`, role curves, decision momentum & top-25% weighted roulette, sliced `64×64` influence maps (`g.ai.influence.stampDanger`), tactical `Cover`/`Flank`/`Retreat`/`Ambush` queries, resumable A\*/Theta\* (invalidated across door toggles), `Chunk4` SIMD crowd steering (`15 Hz`), Context Steering + `NavGrid`-clamped ORCA-lite for rich agents, live `g.ai.agents.tune(...)` overrides, `AiFlightRecord` post-mortems, and a single-draw-call `DebugDrawOverlay` (`3D` XZ & `2D` XY).

```ts
// Inside defineGame(..., (g) => { ... })
g.ai.budget.applyPreset('desktop'); // 'mobile' | 'balanced' | 'desktop' | 'ultra'
g.ai.factions.hostile(1, 2, true);
g.ai.targets.mark(player, 1, true, 1.0);
g.ai.agents.set(bot, { faction: 2, brain: 3, flags: 3 }); // Utility + Nav
```

---

### *The Foundry Breach* & *Sector 2D* Showcases (`apps/sandbox`)

- **Single-Fetch `.gscnb` (`gerry.gscene.bin/1`) Default / Declarative `.gscene.json` (`?bundle=0`) + Tri-Modal UI**: Driven end-to-end by single-fetch [`foundry-breach.gscnb`](./apps/sandbox/public/assets/foundry-breach.gscnb) (`5,937,968 B` / `5.66 MiB`, 18 entries, cooked from [`foundry-breach.gscene.json`](./assets/foundry/foundry-breach.gscene.json)) and [`sector-2d.gscnb`](./apps/sandbox/public/assets/sector-2d.gscnb) (`4,608 B`, 2 entries, cooked from [`sector-2d.gscene.json`](./apps/sandbox/public/assets/sector-2d.gscene.json) & [`sector-2d.tmj`](./assets/sector-2d/sector-2d.tmj); pass `?dim=2&bundle=0` to load the staged loose `.gscene.json` source), [`foundry.game.ts`](./apps/sandbox/src/showcase/foundry.game.ts) (`defineGame`), and a 3-line [`foundry.worker.ts`](./apps/sandbox/src/showcase/foundry.worker.ts) (`hostGameWorker(() => import('./foundry.game'))`), keeping the Mode A main-thread entry at `6,944 B` (`assets/index-*.js`), featuring a zero-JS `#ge-boot-curtain`, tri-modal flow (`?tour=1` default 4-stop camera tour / `?tour=0` Free FPS / `?dim=2` *Sector 2D — Tiled Breach*), a zero-reload 3-Tab Live Inspector (`Render & Bundle`, `AI & Nav`, `Audio & Hash`, enabled by default in the showcase unless `?inspector=0`, with `?noBoot=1&companion=1` `BroadcastChannel` pop-out, live `1..8` token slider & AI state distribution), `SoundRadar` + `CaptionBox` + opportunistic audio unlock, and automatic **Mode B** (static web host) / **Mode A** (Cloudflare Pages mirror) hosting ([`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md)).
- **3-Zone Architectural Storytelling, 47-Shape GCOL & Clustered Forward+ Lights/Decals**: Framed via `StaticWorldChunkBuilder` (`excludePrefixes: ["Decal_"]` keeping diegetic CRT screens intact, `dynamicNodes`, material overrides, ring animations) with `Hall_Pillar_Side_W/E` relocated symmetrically to `X = ±25.5, Z = 4.0` clear of `Catwalk_Ramp_0/1` and a **`47`-shape GCOL** (`44` boxes + `3` hulls, `6,400 B` covering `COL_BOX_Dais_Step_S` for KCC autostep, `COL_HULL_Teleporter_Pad`, `COL_BOX_Airlock_Generator`, `COL_BOX_Pillar_Plinth_0..7`, and `6` catwalk guardrails), **`21` baseline Clustered Forward+ lights** (`15` mobile) including **`3` shadowed `512px` spots** (`1` mobile) + live **`128`-Light Surge (`64` mobile)** (`[L]`), **`18` Clustered OBB PBR projected decals** (`foundry-decal-albedo.png` + `foundry-decal-orm.png`) + runtime decal stamping (`[X]`), half-res Blue-Noise **GTAO** (WebGPU, live toggle `[O]`), `CSMShadowNode`, `AgX` + selective `Bloom`, and `512×256` HDRI IBL (`PMREMGenerator`).
- **Toggleable Vault Door (`DOOR_SLIDE_DISTANCE_M = 2.65`), 4 `.gab` Banks & Spatial Audio Contrast (`g.scene.emitterVoice`)**: Opening the armored Vault Door updates `sim_scene_group_set` across Rapier3D physics, `NavWorld` / `NavTileCache` (`[H]` hazard stamp + `O(1)` `areConnected`), and 5-ray `parry::Bvh` acoustic occlusion (`>= 0.85` sealed -> `<= 0.1` open), backed by `4` single-entry 48 kHz IMA-ADPCM `.gab` banks (`reactor_turbine`, `beacon_pulse`, `vault_hydraulic`, `anvil_clap`), `g.scene.emitterVoice('reactorCore')`, `3` Jot FDN reverb zones (`dry`/`wet`/`shaft`), an orbiting Helical Telemetry Drone with Doppler (`[P]`), `[C]` anvil impulse, `[M]` 3-state Mix Preset (`Normal`, `Combat Breach` with `builtin.dialogue` vocal ducking, `Helmet Muffle` 500 Hz `setBusLpf`), and staggered `[U]` 80-voice cascade.
- **Multi-Goal VAT Squads, `SkinnedMesh` Heroes, 3 BTs + Utility Personality, 5-Joint Rig & Sector 2D**: Spawns `4,096` mobile / `12,288` desktop `gerry.vat/1` drones with `0` exterior-void and `0` `NAV_WALL` spawns (`hash01() >>> 0` + floor/aisle/pillar validation), partitioned across **`4` `NavFieldSolver` slots + `NavTileCache` multi-goal squads** with `5` tactical roles (`vanguard`, `flanker`, `suppressor`, `scout`, `guard`), `3` archetypes (`AssaultSwarm`, `FlankerDrone`, `ReconScout`), `3` static BTs (`btTreeId` `0..2`), Utility seeded personality/weighted roulette, and per-drone VAT transitions (`clipA: 0` <-> `clipB: 1`); anchors `turretW`/`turretE` on catwalks, bounds `buster` patrol, relocates `secBot` (`[-1.0, 0.0, 7.6]`), aligns `crate` half-extents (`[0.54, 0.415, 0.54]`), and pairs with Free FPS `KinematicCharacterController`, `overlapSphere` shockwave (`[B]`/`Space`), `raycast` laser (`[R]`/RMB), a **5-joint Kinetic Rig** (`[J]`), a **Depth-3 `TransformHierarchy` Turret** (`[T]`), and `?preset=mobile` `TouchControls` — while *Sector 2D* (`?dim=2`) separates opposing `Faction 1` Breachers (slots `0`/`1`) from `Faction 0` Defenders (slot `2`), synchronizes `AiWorld` velocities into Rapier2D, clears turret muzzle self-hits (`r = 1.25 m`), and positions `boomArm` (`X = 12.0`) clear of `Divider_North`.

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

- Pack custom WAV assets (`8/16/24/32-bit PCM` & `IEEE float`) into 4:1 IMA-ADPCM `.gab` banks with [`@gerry-engine/audio-pack`](./packages/audio-pack/README.md), stream long `.gab` or WebCodecs **Opus** tracks via `AudioStream`, and transition dynamic mixes with `MixSnapshotManager`.
- Standalone audio package payload telemetry is tracked in [`docs/audio/README.md`](./docs/audio/README.md): in v0.5.0, `gerry_audio_dsp.wasm` alone is **`90.2 KB` raw / `25.5 KB` brotli-11** (`70.4 KB` / `23.1 KB` `lite`), while `@gerry-engine/audio` (`15.4 KB` `index.js` / `21.6 KB` `dist/` br) + `@gerry-engine/audio-host` (`6.9 KB` `index.js` / `13.8 KB` entry+chunks / `23.4 KB` JS `dist/` br, with lazy `./uploader` & `./gate` and standalone `worklet-entry.js`) + `@gerry-engine/audio-three` (`1.3 KB` br) + `gerry_audio_dsp.wasm` (`25.5 KB` br) totals **`~56.0 KB` brotli-11** for the entry+chunks stack (`~49.1 KB` for `index.js` entries + Wasm; `~53.6 KB` with `lite`; `~71.8 KB` across full JS `dist/` + Wasm).

---

## Content Pipeline & CLI (`gerry cook`, `gerry doctor`, `tools/asset-cooker`)

Condition 3D/2D assets and verify production bundles before shipping (see [`tools/asset-cooker/README.md`](./tools/asset-cooker/README.md) and [`packages/cli/README.md`](./packages/cli/README.md)):

- **GCOL Static Collision (`gerry cook collision` / `--cook-collision`)**: Compiles Blender `.glb` (`COL_BOX_*`, `COL_HULL_*`, `COL_TRI_*`, `COL_ACU_*`, `COL_PHYS_*`, `COL_SENS_*`, `toggleable` doors) and 2D **Tiled `.tmj` / LDtk `.ldtk`** maps (`--dim 2 --ppm 32`) into deterministic binary `.gcol` collision blobs staged before `sim_init_configured()`.
- **Soft-Body Vertex Animation Textures (`gerry cook vat` / `--cook-vat`)**: Bakes skinned indexed `.glb` animations (`--clips idle:loop,walk:loop,... --supercompression zstd`) into meshopt-compressed `.mesh.glb`, `R16G16B16A16_SFLOAT` `.vat.pos.ktx2`, `R8G8B8A8_UNORM` `.vat.nrm.ktx2`, and `gerry.vat/1` `.vat.json` manifests validated against TSL `vertexIndex`.
- **Native 3-Tier Mesh LODs & Specular AA (`gerry cook mesh` / `--cook-mesh`)**: Quantizes and simplifies multi-material `.glb` props into deterministic `1.0, 0.5, 0.25` LOD chains (`extras.gerryLods`, `EXT_meshopt_compression` + `KHR_mesh_quantization`) without external `gltfpack`. Pass `--specular-aa` (`gerry cook mesh <in.glb> <out.glb> --specular-aa --check`) to stamp `extras.gerrySpecularAa: true` and enforce a `0.08` minimum `roughnessFactor` floor on normal-mapped PBR materials.
- **Declarative Scenes, Single-Fetch `.gscnb` Bundles & Mode A Bundle Doctor (`gerry cook scene`, `gerry cook bundle`, `gerry doctor --bundle`)**: Validates `gerry.scene/1` (`.gscene.json`) schema (including v0.6 `environment.preset` / `sky` / `fog` / `post` and `materialPreset` / `antiTiling` / `specularAa`), entity topological parenting, `.gcol` groups, `.vat.json` trees, and audio emitters; compiles single-fetch `gerry.gscene.bin/1` (`.gscnb`) containers via `gerry cook bundle`; and traverses the eager startup JS graph of `dist/` with sorted per-chunk sizes and `--max-entry-bytes` enforcement (default `<= 160 KiB` / `163,840 B`, zero eager `three` imports).
- **Passive Spatial/Schema Inspection & Active Headless Simulation (`gerry inspect`, `gerry sim`, Mode A Typed RPC)**: `gerry inspect <scene|gscnb|glb|gcol> --strict --json` runs passive Draft 2020-12 schema and 15-axis OBB SAT spatial diagnostics (`ot`, uncovered meshes, ghost colliders, static overlaps) with zero user JS execution; `gerry sim <entry.ts|mjs> --ticks 300 --spatial-check --assert-determinism --json` executes `defineGame()` headlessly via `@gerry-engine/gameplay/headless` (`SpatialOracle` + `gerry.trace/1` replay verification), paired with typed `cmd()` / `g.commands.on()` / `game.send()` / `game.call()` Mode A Worker RPC and structured `GE_E001..GE_E012` diagnostics (see [`llms.txt`](./llms.txt) and [`docs/agent/api-cheatsheet.md`](./docs/agent/api-cheatsheet.md)).
- **MCP Server, Multi-Harness Plugin & Agent Evals (`@gerry-engine/mcp`, `plugins/gerry-engine/`)**: Run `gerry-mcp` over stdio or HTTP (`gerry-mcp init --harness <...>` for Antigravity, Claude Code, Claude Desktop, Cursor, VS Code, or Codex) or install directly from [`plugins/gerry-engine/`](./plugins/gerry-engine/README.md) with live Playwright `gerry_visual_proof`, live Look-Dev `gerry_live_control` (`op: "set_look"` / `"apply_preset"`) + `gerry_live_inspect` telemetry, DSP `audio_prove`, `gerry_scene_patch`, `gerry_docs`, interactive App UI inspector, and `node scripts/eval/run-agent-eval.mjs --self-test --json`.
- **Examples (`examples/`)**: Explore standalone integrations in [`examples/lookdev-showcase/`](./examples/lookdev-showcase/README.md) (all 6 `LOOK_PRESET_NAMES` + procedural PBR + live `setLook()` in `< 30` lines), [`examples/audio-three-minimal/`](./examples/audio-three-minimal/README.md), [`examples/audio-babylon-minimal/`](./examples/audio-babylon-minimal/README.md), and [`examples/audio-cdn-codepen/`](./examples/audio-cdn-codepen/README.md).

---

## Honest Performance & Memory Disclosures

- **Native Criterion vs. Wasm Browser/Node Full-Tick Benchmarks**: Native Criterion benchmarks (`cargo bench -p gerry-sim`, e.g. `223.8 µs` full 60 Hz sim + cull on settled ticks) measure native machine instructions on a settled scene and are faster than in-browser WebAssembly execution. Measure actual WebAssembly `sim_step` cost via **`pnpm bench:wasm`** (`scripts/bench-sim-wasm.mjs`) and Chromium `requestMetrics().p95SimStepMs`.
- **Flow-Field Scalar Integration + SIMD Steering**: Weighted Octile Dijkstra wavefronts, tiled portal/island updates, and resumable A\*/Theta\* in `crates/gerry-sim` run as deterministic scalar kernels, while 65k flowgen row generation, spatial-hash avoidance, Context Steering/ORCA-lite, and 15 Hz crowd locomotion execute via IEEE-754 strict `wasm32` `simd128` vector loops (with `0` `relaxed-simd` ops).
- **Standalone Audio Wasm vs. Full Stack Footprint**: The `25.5 KB` brotli-11 (`90.2 KB` raw) measurement covers `gerry_audio_dsp.wasm` alone (`23.1 KB` / `70.4 KB` `lite`); including `@gerry-engine/audio-host` (`6.9 KB` `index.js` br / `13.8 KB` w/ shared runtime chunks), `@gerry-engine/audio` (`15.4 KB` `index.js` br), and `@gerry-engine/audio-three` (`1.3 KB` br) totals **`~56.0 KB` brotli-11** for the entry+chunks stack (`~49.1 KB` for `index.js` entries + Wasm; `~53.6 KB` with `lite`; `~71.8 KB` across full JS `dist/` + `gerry_audio_dsp.wasm`, see [`docs/audio/README.md`](./docs/audio/README.md)).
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

> **Windows PowerShell 5.1 & pnpm 10 Note:** Chain separate shell commands with `;` rather than `&&`. Cross-platform scripts (`pnpm test:e2e:ci`, `pnpm bench:dsp`) work identically across Windows PowerShell 5.1, cmd.exe, macOS, and Linux via [`scripts/run-env.mjs`](./scripts/run-env.mjs). Under `pnpm 10` (`10.22.0`), pass flags directly to workspace scripts without a `--` separator (e.g. `pnpm preflight --changed --json`, `pnpm gen:agent-context --check`).

```powershell
# Unified contributor preflight (schedules affected checks from git diff, or run --fast / --full / --e2e)
pnpm preflight --changed --json
pnpm preflight --fast
pnpm preflight --full
pnpm gen:schemas --check
pnpm gen:agent-context --check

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
cargo test --locked --workspace                                             # dim3 default (162 tests)
cargo test --locked -p gerry-sim --no-default-features --features dim2     # 2D Rapier/Parry (91 tests)
cargo test --locked -p gerry-sim --features deterministic                  # enhanced-determinism (94 tests)
cargo test --locked -p gerry-sim --no-default-features --features dim2,deterministic # (91 tests)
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

# 5. Offline asset cooker self-test & build production Vite 8 bundles (`apps/sandbox/dist` & `apps/bench-harness/dist`)
pnpm cook:asset --self-test
pnpm build

# 6. Verify Mode A sandbox bundle footprint (<= 160 KiB, 0 eager Three.js imports) after `pnpm build`
node packages/cli/bin/gerry.mjs doctor --bundle apps/sandbox/dist --json
# Optional strict entry budget & release-claim verification:
# node packages/cli/bin/gerry.mjs doctor --bundle apps/sandbox/dist --max-entry-bytes 8192 --json
# node scripts/bump-version.mjs --check 0.5.0 ; node scripts/gen-claims.mjs --sizes <size-report.json> --check --require-markers

# 7. Run Playwright E2E Suites (16 tests per profile across 3 specs: audio-standalone, foundry, gates)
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

Parsed across [`apps/sandbox/src/main.ts`](./apps/sandbox/src/main.ts), [`foundry.ts`](./apps/sandbox/src/showcase/foundry.ts), [`sector2d.ts`](./apps/sandbox/src/showcase/sector2d.ts), and [`packages/runtime/src/flags.ts`](./packages/runtime/src/flags.ts) (`parseEngineUrlFlags`):

- `?tour=1` *(default in Foundry 3D unless `mode=slice`)* / `?tour=0` (or `false`): Starts *The Foundry Breach* in guided 4-stop cinematic camera tour mode (`?tour=0` enters Free FPS immediately; `?dim=2` always sets `tour: false`).
- `?bundle=1` *(default)* / `?bundle=0` (or `false`): Loads the single-fetch `gerry.gscene.bin/1` binary container (`foundry-breach.gscnb` / `sector-2d.gscnb`) by default (`?bundle=0` requests loose `.gscene.json` source where staged, e.g. `?dim=2&bundle=0`).
- `?inspector=1` *(default in Foundry 3D & Sector 2D showcases)* / `?inspector=0` (or `false`): Mounts the zero-reload `EngineInspectorController` (`@gerry-engine/runtime/inspector`) and lazy `@gerry-engine/ui-layer` panel (`?inspector=0` disables it; standalone `createGame()` defaults `flags.inspector` to `false` unless `?inspector=1` / `?inspector=true` is passed).
- `?dim=2`: Launches the interactive *Sector 2D — Tiled Breach* 2D showcase (`dim2` Wasm + Tiled `.tmj`-cooked `.gcol` collision/navigation).
- `?preset=120hz` *(default)*, `?preset=high` (`high-60hz` / `ultra`), or `?preset=mobile` (`mobile-balanced`): Selects `EngineFlagsQualityPreset` shadow cascade & post-process quality tier, mobile VAT/VRAM budgets, and `TouchControls` (use `?preset=mobile` on phones, tablets, and low-power GPUs; also sets `aiQuality` when `?aiQuality` is omitted, including `balanced` -> `balanced` / `ultra` -> `ultra`).
- `?aiQuality=auto` *(default)*, `mobile`, `balanced`, `desktop`, or `ultra` (alias `?ai_quality=`): Overrides the deterministic integer `AiBudgetConfig` tier independently of render `?preset`.
- `?forceWebGL=1` (or `true`): Forces `WebGLBackend` + `2048 × 64` `RGBA32F DataTexture` vertex-texture-fetch fallback.
- `?forceModeB=1` (or `true`): Forces Mode B Main-Thread + `LocalBufferInputTransport` + `4 × 4,224 B` `TransferablePoolAudioTransport` (simulating mobile WebViews and non-COOP/COEP embedded portals without `SharedArrayBuffer`).
- `?forceSimd128=1` (or `true`): Forces strict IEEE-754 `gerry_sim_simd128.wasm` (or `gerry_sim_2d_simd128.wasm`) even when `relaxed-simd` is supported.
- `?noPost=1` (or `true`): Skips `EnginePostPipeline` (Bloom & FXAA) and renders directly to the swapchain with MSAA and the fallback `ZeroGcTelemetryHud` pass.
- `?noHud=1` (or `true`): Disables the `ZeroGcTelemetryHud` overlay (`F3` toggles HUD visibility live during gameplay).
- `?nav=1` / `?navdebug=1` (or `true`): Enables the Flow-Field navigation grid & vector debug overlay.
- `?debug=collision`, `?debug=ai`, `?debugDraw=1` (or `true`), `?debugMask=<uint32>`: Renders live GCOL static collision physics/acoustic wireframes (`?debug=collision`) or Rust `DebugDraw` AI/nav/acoustic primitives (`?debugDraw=1` or comma-separated `ai` in `?debug=...`, filtered by `?debugMask`, default `0x7FF`).
- `?probe=1` (or `true`): Enables `window.__GERRY_STATE_PROBE__` (`EngineStateProbe` diagnostics).
- `?seed=<uint32>`: Overrides the deterministic simulation RNG seed (`uint32 >= 0`).
- `?mode=stress|slice|horde` *(default `stress`)*, `?difficulty=story|normal|stress|mobile` *(default `normal`)*, `?replay=<id>`, `?e2e=1`: Additional `parseEngineUrlFlags` options (`mode=slice` disables Foundry 3D's initial tour unless `?tour` is explicit).
- `?noBoot=1` (or `true`) & `?companion=1`: Skips automatic showcase boot while exposing `window.__RUN_AUDIO_GATE_04__` (`?noBoot=1`), or mounts the `BroadcastChannel('gerry-inspector')` live inspector companion window (`?noBoot=1&companion=1`).

---

## Static Hosting, Subpaths & Cross-Origin Isolation

- **Canonical Wasm directory**: `pnpm build:wasm` outputs all 6 Wasm binaries (`dim3`, `dim2`, `audio-dsp`, plus `audio-dsp.lite`) to `packages/abi/wasm/`. Both Vite apps copy them automatically into `dist/wasm/` during `pnpm build` (and fail the build with an error if any expected `.wasm` binary is missing unless `ENGINE_ALLOW_MISSING_WASM=1`), avoiding duplicated committed binaries.
- **Strict CSP & Mode A (`SharedArrayBuffer`) vs Mode B (Graceful Fallback)**:
  - Cloudflare Pages and Netlify automatically pick up [`apps/sandbox/public/_headers`](./apps/sandbox/public/_headers) and [`apps/bench-harness/public/_headers`](./apps/bench-harness/public/_headers) (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, immutable `/assets/*` & `/:subpath/assets/*` caching, `/wasm/*` & `/:subpath/wasm/*` Wasm headers, and static `favicon.svg`) to enable **Mode A** (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`).
  - **Layered Strict CSP**:
    - Document, AudioWorklet, and Engine Simulation/Render Worker enforce strict `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'` (zero `blob:` workers, zero `'unsafe-inline'` styles, zero `'unsafe-eval'`, and zero-`blob:` GLB image decoding via `createImageBitmap(blob)`).
    - The Basis Universal transcoder worker (`/assets/basis-transcoder.worker*` and `/:subpath/assets/basis-transcoder.worker*`) runs inside an isolated per-worker CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`), strictly confining Emscripten `embind` dynamic function creation away from the document and engine worker.
  - Static hosts and mobile wrappers that do not permit custom COOP/COEP headers (such as standard static web hosts without custom headers, iOS/Android WebViews, Capacitor/Cordova shells, or instant-game portals) automatically degrade to **Mode B** (lazily loaded isometric Main-Thread `EngineRuntimeCore` + `4 × 4,224 B` Transferable `MessagePort` pool) with zero configuration.

| Deployment Target | Workflow | Base Path | `_headers` / COOP+COEP | Execution Mode | Compression & Caching |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Static Web Host / WebView** | `pnpm --filter @gerry-engine/sandbox build` | Configured base path | No custom COOP/COEP headers | **Mode B** (`MessagePort` pool) | Standard gzip/brotli |
| **Cloudflare Pages** *(Mode A Mirror)* | [`.github/workflows/cloudflare-pages.yml`](./.github/workflows/cloudflare-pages.yml) | `/` | Honored (`crossOriginIsolated === true` + Strict CSP) | **Mode A** (Worker + `OffscreenCanvas` + `SAB`) | **Brotli-11** + immutable `/assets/*` |

See [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) for Cloudflare Pages setup, Wrangler manual deploy commands, and response-header verification.

---

## GitHub Release & Publishing

- **Node 24 SHA-Pinned CI & Cloudflare Pages**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) pins 100% of Actions to live-verified Node 24 / shell-composite 40-char commit SHAs with `persist-credentials: false`, uses PR-only `cancel-in-progress`, downloads SHA-256-verified Binaryen `version_134.a`, verifies Rust MSRV `1.90.0` via explicit `RUSTUP_TOOLCHAIN=1.90.0` + `rustc --version` assertion across all host/feature/`wasm32` targets (including `dim2,deterministic`), runs full 7-target Clippy + tests + post-build `XTASK_REQUIRE_WASM_BINARIES=1` Wasm binary verification + benches + rustdoc, enforces `node scripts/build-plugin.mjs --check --json` and `scripts/gen-claims.mjs --check --require-markers --allow-wasm-drift` against `measure-sizes.mjs`, audits Rust (`cargo audit` via `rustsec/actions/cargo-audit-install`) & JS/TS (`pnpm audit --audit-level=high`), runs Windows & macOS smoke matrices, uploads both `sandbox-dist` & `bench-harness-dist` (verifying `dist/wasm/` & `favicon.svg`), runs Verdaccio `template-e2e` across both `3d` and `2d` scaffolds (`gerry doctor --bundle dist`), and executes Playwright E2E gates against production `vite preview`.
  - [`.github/workflows/cloudflare-pages.yml`](./.github/workflows/cloudflare-pages.yml) builds `@gerry-engine/sandbox` with `VITE_BASE_PATH=/` and preserves `public/_headers` for optional manual `workflow_dispatch` deployment to Cloudflare Pages (Mode A + Brotli-11 + Strict CSP) when `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` secrets are configured.
- **Two-Job Isolated Signed Draft Tag Releases (`v*.*.*`)**:
  - Pushing a semver tag (`git tag v0.5.0 && git push origin v0.5.0`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml):
    1. **`build`** (`permissions: { contents: read }`, `persist-credentials: false`): validates strict semver & parity across `Cargo.toml`, all workspace `package.json` manifests, and `CHANGELOG.md`, enforces `pnpm check:names`, `node scripts/configure-repo.mjs --check`, and `scripts/gen-claims.mjs --check --require-markers`, runs `pnpm audit`, Rust fmt + 7-target Clippy + full feature tests + Wasm build + `XTASK_REQUIRE_WASM_BINARIES=1` verification, TS typecheck/tests, asset-cooker self-test, and standalone sandbox build, then packages deterministic `-I 'gzip -n'` tarballs (`gerry-engine-wasm-<ver>.tar.gz`, `gerry-engine-sandbox-<ver>.tar.gz`, and `gerry-engine-template-<ver>.tar.gz`, each bundling `LICENSE-MIT`, `LICENSE-APACHE`, and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)) alongside raw `.wasm` binaries, `release-manifest.json`, `size-report.json`, and `SHA256SUMS.txt`.
    2. **`publish`** (`permissions: { contents: write, id-token: write, attestations: write }`, zero repo checkout / zero build-code execution): downloads the release bundle, re-verifies `SHA256SUMS.txt`, generates Sigstore OIDC build provenance via `actions/attest-build-provenance` (including offline `attestation.sigstore.json`), synthesizes release notes via `gh api /repos/.../releases/generate-notes` appended to the verification header, and creates a `--draft` GitHub Release titled `Gerry Engine <ver>` ready for maintainer review and one-click publication.
  - Downstream verification:
    ```bash
    sha256sum --check SHA256SUMS.txt
    gh attestation verify gerry-engine-wasm-v0.5.0.tar.gz --repo ClaudTheToad/gerry-engine --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml --bundle attestation.sigstore.json
    gh attestation verify gerry-engine-sandbox-v0.5.0.tar.gz --repo ClaudTheToad/gerry-engine --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml --bundle attestation.sigstore.json
    gh attestation verify gerry-engine-template-v0.5.0.tar.gz --repo ClaudTheToad/gerry-engine --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml --bundle attestation.sigstore.json
    ```
- **Brand Assets & GitHub Social Preview**: Vector and raster brand assets live in `docs/branding/` ([`gerry-engine-logo.svg`](./docs/branding/gerry-engine-logo.svg), [`gerry-engine-banner.png`](./docs/branding/gerry-engine-banner.png) / [`.svg`](./docs/branding/gerry-engine-banner.svg), and the 1280×640 GitHub Social Preview [`gerry-engine-social-preview.png`](./docs/branding/gerry-engine-social-preview.png)).
- **Fork Configuration Utility**: Downstream forks using template placeholders can run `pnpm configure:repo --owner <owner> --repo gerry-engine --email <email>` (followed by `pnpm configure:repo --check`) to configure repository metadata, `CODEOWNERS`, and private contacts.

---

## Community & Governance

- [AI & Navigation Architecture](./docs/ai/ARCHITECTURE.md) · [Phase 0 Baseline](./docs/ai/BASELINE.md) · [Empirical Results](./docs/ai/RESULTS.md)
- [Contributor Agent Contract (`AGENTS.md`)](./AGENTS.md) · [Game Builder Index (`llms.txt`)](./llms.txt) · [Agent Eval Protocol](./docs/agent/EVAL_PROTOCOL.md)
- [Deployment Guide (Static Mode B & Cloudflare Pages Mode A)](./docs/DEPLOYMENT.md) · [Standalone 3D Audio Guide](./docs/audio/README.md) · [CLI & Template Guide](./docs/TEMPLATE.md) · [Publishing Guide](./docs/PUBLISHING.md) · [Naming Policy](./docs/NAMING.md)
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
