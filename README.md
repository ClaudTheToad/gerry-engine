<p align="center">
  <img src="docs/branding/gerry-engine-banner.png" alt="Gerry Engine v0.6.6 — High-Throughput 3D/2D WebGPU & Rust/Wasm Game Engine for Desktop & Mobile" width="100%" />
</p>

<h1 align="center">Gerry Engine</h1>

<p align="center">
  <strong>Data-Oriented 3D &amp; 2D WebGPU + Rust/Wasm SIMD128 Game Engine — Built for Desktop, Web, PWA &amp; Mobile Games</strong>
</p>

<p align="center">
  <a href="https://github.com/ClaudTheToad/gerry-engine/actions/workflows/ci.yml"><img src="https://github.com/ClaudTheToad/gerry-engine/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/ClaudTheToad/gerry-engine/releases"><img src="https://img.shields.io/github/v/release/ClaudTheToad/gerry-engine?include_prereleases&amp;sort=semver" alt="Release v0.6.6" /></a>
  <a href="#built-for-mobile-games--cross-platform-web"><img src="https://img.shields.io/badge/platform-Desktop%20%26%20Mobile%20WebGPU%20%7C%20WebGL%202-F59E0B.svg" alt="Desktop and Mobile WebGPU / WebGL 2 Ready" /></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="./rust-toolchain.toml"><img src="https://img.shields.io/badge/rust-1.90%2B-orange.svg" alt="Rust MSRV: 1.90+" /></a>
  <a href="./.nvmrc"><img src="https://img.shields.io/badge/node-%5E22.22.2%20%7C%20%5E24.15.0%20%7C%20%3E%3D26-brightgreen.svg" alt="Node: ^22.22.2 | ^24.15.0 | >=26" /></a>
</p>

<p align="center">
  <a href="#quickstart-in-30-lines">Quickstart</a> ·
  <a href="#whats-new-in-v06--v066">What's New (v0.6.6)</a> ·
  <a href="#capabilities--possibilities">Capabilities</a> ·
  <a href="#built-for-mobile-games--cross-platform-web">Mobile &amp; PWAs</a> ·
  <a href="#crates--packages">Rust &amp; npm Packages</a> ·
  <a href="#content-pipeline-cli--mcp">CLI &amp; MCP</a> ·
  <a href="#verified-footprint--performance">Benchmarks</a> ·
  <a href="#documentation--governance">Docs</a>
</p>

Welcome to **Gerry Engine (`v0.6.6`)** — a high-throughput 3D and 2D game engine pairing a fixed-memory **Rust (`>= 1.90` MSRV, `wasm32-unknown-unknown` `simd128` + call-graph-verified presentation-only `relaxed-simd`)** simulation & AI core, **Three.js `r188` (`WebGPURenderer` + TSL + automatic WebGL 2 `RGBA32F DataTexture` fallback)**, and a **`#![no_std]` `AudioWorklet` 3D Psychoacoustic DSP (`8–192 kHz`)** over lock-free cache-aligned shared-memory ABIs.

Whether you are shipping an **installable mobile PWA**, a **50,000-entity action arena**, a **deterministic 2D platformer**, or embedding standalone **3D occluded spatial audio** in Three.js or Babylon.js, Gerry Engine keeps runtime overhead, eager bundle startup (`<= 160 KiB` Mode A gate with `0` eager Three.js imports), and garbage collection out of your frame budget.

- **Try the Local Showcase (`pnpm dev`)**: Launch the refreshed `v0.6.6` *The Foundry Breach* (3D) and *Sector 2D* interactive showcases at `http://127.0.0.1:5173/`, featuring the sleek `v0.6.6` `#ge-boot-curtain` launch card, zero-reflow `#ge-welcome-card` quick actions (*Tour 3D*, *Free FPS*, *Sector 2D*, *Look-Dev*, *VFX Demo*, *Inspector*, *Mobile Mode*), and 4-tab Live Inspector *(a hosted playable link is planned separately after retiring GitHub Pages)*.
- **Quick Showcase URL Presets**: `?tour=0` (Start in Free FPS) · `?dim=2` (*Sector 2D* Showcase) · `?dim=2&bundle=0` (Loose `.gscene.json` Source) · `?inspector=0` (Hide Live Inspector) · `?preset=mobile` (Mobile-Balanced) · `?forceWebGL=1` (WebGL 2 Fallback) · `?forceModeB=1` (Main-Thread Fallback) · `?noPost=1` (Direct Swapchain) · `?nav=1` (Flow-Field Overlay) · `?noHud=1` (Hide Telemetry HUD)

---

## Quickstart in 30 lines

Scaffold a standalone WebGPU + Rust/Wasm game in seconds and author gameplay on the simulation thread without touching raw ABI offsets:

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
    shapes: { crate: shapes.box(0.5, 0.5, 0.5, { material: { materialPreset: 'painted-steel', specularAa: true } }) },
  },
  (g) => {
    g.scene.applyLookPreset('golden-hour');
    g.world.addStaticBox({ x: 8, y: 2, z: -6, hx: 0.5, hy: 2, hz: 6 });
    g.behavior('toss', {
      update() {
        if (!g.input.pressed(g.actions.toss)) return;
        const { x, y, z, fx, fy, fz } = g.camera.pose;
        const px = x + fx * 2;
        const py = y + fy * 2;
        const pz = z + fz * 2;
        const crate = g.world.spawnBody({
          shape: g.shapes.crate,
          x: px, y: py, z: pz,
          vx: fx * 18, vy: fy * 18 + 4, vz: fz * 18,
        });
        g.vfx.burst({ preset: 'spark', position: [px, py, pz], count: 24 });
        g.audio.play3d(g.audio.builtin.explosion, px, py, pz, { attach: crate });
      },
    });
  },
);
```

---

## What's New in v0.6 & v0.6.6

- **ABI v4 (`0x0004_0000`), Engine Optimization Pillars & `gerry.bugreport/1` (`v0.6.6`)**: Upgraded `GERRY_ABI_VERSION` and `DSP_ABI_VERSION` to `0x0004_0000` with 64-bit layout-hash (`GERRY_ABI_LAYOUT_HASH` / `DSP_ABI_LAYOUT_HASH`) validation, `128-byte` (`2`-cache-line) `"GNE4"` `RenderFrameHeader` + `16-byte` `RenderBucketDescriptor` + `RenderEntityMeta`/`AnimWorld` SoA sync, `SimDiagnostics` (`FEATURE_DIAGNOSTICS = 13`) telemetry, `49,216 B` `PhysicsQueryBuffer`, Audio ABI v4 (`Q2.14` gain, `Q4.12` pitch, `AUDIO_OP_SET_VOICE_EXT` Doppler/cones/reverb presets, `128 B` `SpscHostControlLine`, FDN silence fast-path, `dsp_query_caps()`, `@gerry-engine/audio-host/host`), Wave 2 staged warmup & lazy 3D render passes + strict-CSP `@gerry-engine/ui-layer/error-banner`, browser `Export Bug Bundle` & redacted `gerry.bugreport/1` replay (`gerry bugreport`, `gerry sim --trace <bundle.json>`), unified `attachEngineWorkerSession`, `.gscnb` cooker/runtime `align16` + prototype-pollution hardening, multi-host `public/_headers` (Cloudflare Pages & Netlify), and capture-phase mobile boot robustness.

- **Polish, Boot Warmup, 256-Bucket SSE LOD, `2Q-SIEVE!` Streaming & Adaptive Governor (`v0.6.5`)**: Added pure-Rust `#![no_std]` `#![forbid(unsafe_code)]` `crates/gerry-polish` (`PolishWorld <= 128 KiB`), zero-break `FEATURE_POLISH = 12` ABI (`PolishSnapshot` + `PolishCmdRingBuffer`), staged `BootWarmupDag` + WebGPU `compileAsync` / WebGL 2 warmup + `@gerry-engine/ui-layer/loading-curtain` (`< 1.5 KiB` strict-CSP `adoptedStyleSheets`), 256-bucket SSE LOD with `20%` hysteresis + `16`-frame staggered eval + sub-pixel cull, unified `2Q-SIEVE!` residency with 3-frame deferred retirement + `gltfCache` cap + lazy secondary `chunk.lodUrls`, Three.js `r188` `GPUTimer` + `P50/P95/P99`/hitch telemetry + presentation-only adaptive governor, `localStorage` `ge_vram_canary`, `?lockCull=1` / `setLockCull()`, and cooker `simplifyScale`/`boundRadius`.
- **Track B & F2a WebGPU Rendering Upgrades (`v0.6.4`)**: Added half-res `EngineGtaoSsilvbNode` (`tsl-gtao-ssilvb.ts`) indirect lighting & horizon visibility bitmasks with unjittered `PrevHdrPyramidNode` temporal reprojection, Cascade-0 ortho-angular PCSS (`EngineCsmShadowNode` in `tsl-pcss-shadow.ts`, `textureLoad` + `textureGatherCompare`), Static-Occluder-First Dual Core `r32float` SPD Hi-Z pyramid & `CohortIndirectCuller` sphere occlusion culling (`tsl-hiz-pyramid.ts`), Hi-Z Screen-Space Reflections (`EngineHiZSsrNode` + `EngineOpaquePrePassNode`), and `FEATURE_RENDER_ENTITY_META` (`11`) + `CohortEntityHistorySystem` + `EngineTaaNode` (`'taa'` / `'taau'` with `RGBA16F` history, `taauReconWeightCpu`, Thin-Feature Lock, `flickerReduction`, VFX `'reactive'` MRT, Specular AA macro curvature fix, and runtime `EngineRuntimeCore` Feature 11 wiring).
- **Unified Look-Dev & Procedural Atmosphere (`@gerry-engine/runtime/look`, `tsl-atmosphere.ts`)**: Six canonical presets (`foundry-breach`, `golden-hour`, `alpine-daylight`, `overcast-noir`, `neon-cyber`, `studio-clean`), live zero-recompile `g.scene.applyLookPreset()` / `g.scene.setLook()`, `SkyAtmosphereController` (PMREM sky IBL + `clampSunElevationDeg` `[-5, 85]` deg), branchless fog (`none | linear | exp2 | height` with directional inscattering), `agx | aces | neutral` tone mapping, white balance, Lift/Gamma/Gain + `.cube` 3D LUT color grading, and a live 4-tab Inspector (`Render & Bundle`, `AI & Nav`, `Audio & Hash`, `Look-Dev`).
- **Surface Quality, Specular AA & Hex Anti-Tiling (`tsl-surface-quality.ts`)**: Kaplanyan/Vlachos screen-space geometric Specular AA (`specularAa: true` and `gerry cook mesh --specular-aa` with `0.08` roughness floor), Desktop-WebGPU Mikkelsen 3-tap simplex hex anti-tiling (`antiTiling: 'hex'`), VAT per-instance `variation`/`fx` pulses, and **`9` deterministic zero-fetch `PROCEDURAL_MATERIAL_PRESETS`** (`concrete`, `wet-asphalt`, `brushed-metal`, `industrial-grate`, `painted-steel`, `matte-ceramic`, `terracotta`, `anodized-metal`, `weathered-concrete`).
- **SOTA Post-Processing, Godrays, SH9 Probes & LOD Fade**: Pure-TS `EngineSmaaNode` (`64×32` SearchTex & `160×560` AreaTex), `WebGlSsaoNode` (8-sample Vogel disk + 4-tap depth-aware upsample), `ContactShadowsNode`, `DualKawaseBloomNode` (13-tap Karis-weighted), `DepthAwareAoBlurNode` (`R8` ping-pong + directional sky bent factor), `EngineGodraysNode` (`0.25×` raymarch/radial shafts), `MacklinLocalVolumetricNode` (`<= 4` nearest lights), `EngineRcasNode` (5-tap FidelityFX RCAS), `Sh9ProbeVolumeSet` (`<= 8` Sloan SH9 UBO irradiance probes with `0` extra samplers), and `applyIgnLodCrossFadeNode` (Jimenez IGN LOD cross-fade).
- **Hybrid GPU/CPU VFX & Ribbons (`g.vfx`)**: Simulation-thread `g.vfx` facade (`burst`, `spawnEmitter`, `attachTrail`, `spawnTrail`, presets `spark | smoke | flame | shockwave | muzzle | debris`) backed by `VfxParticlesGpu` (WebGPU compute `vec4` SoA + Indirect Instancing up to `16,384` particles), `VfxParticlesCpu` (`2,048`-particle SoA fallback), and `VfxRibbons` (`64` trails × `32` points with camera-aligned strips and soft depth fade).
- **New `gerry-engine` Rust Facade Crate (`crates/gerry-engine`)**: Unified `0.6.6` Cargo crate re-exporting `abi`, `polish`, `sim`, `audio` (`gerry-audio-dsp` linked cleanly without `c-abi` collisions), non-`wasm32` `AudioDsp`, `EngineFeatureFlags`, `active_features()`, and `prelude` — `#![no_std]` when `sim` is disabled.
- **Refreshed Studio Homepage, Offline SDK & Permissive `MIT` License**: Upgraded `apps/sandbox` launch card and zero-reflow `#ge-welcome-card` quick actions, offline self-contained SDK bundle (`pnpm build:bundle` / `scripts/sdk-bootstrap/`), cross-OS CLI hardening, and full repository migration to the permissive **MIT License** ([`LICENSE`](./LICENSE)).

---

## Capabilities & Possibilities

- **50,000-Entity 3D & 2D Simulation Core**: Fixed-memory Rust `.bss` AoSoA ECS (`10,000` `rapier3d` or `rapier2d` rigid bodies + `40,000` `simd128` crowd/ballistic entities) with `0` steady-state heap allocations, batched `PhysicsQueryBuffer` (`ray`/`sphere`/`capsule`/`box` casts & overlaps), `KinematicCharacterController`, `ImpulseJointSet`, lazy `TransformHierarchy`, 6-plane Gribb-Hartmann SIMD culling, and `263.88 µs` (`223.8 µs` legacy stress) full 60 Hz sim + cull in native Criterion benchmarks.
- **Scalable AI, Tiled Flow Fields & Tactical Locomotion (`g.ai`)**: On-demand zero-alloc `NavWorld` (`1.678 MiB` / `1,759,360 B`) & `AiWorld` (`2.47 MiB` / `2,593,856 B`) for up to `51,200` crowd entities + `2,048` rich agents, `64` factions (`O(1)` bitmask hostility), Kung-Fu Circle attack tokens, 8-bucket fast + weighted Octile Dijkstra, bilinear/DDA smooth flow fields with congestion penalty + `4`-slot `NavFieldSolver` + `16×16` tiled LRU cache, `HotAgentArrays::goal_role` roles, 3-stage BVH perception (`TLS`/`LKP` + vision-first `NoiseEvent`), Crowd/Rich FSM + `3` static BTs + IAUS Utility AI, `64×64` influence maps, resumable A\*/Theta\*, Context Steering + ORCA-lite, Pixel 6 (`mobile`) to Ryzen 9 7950X3D (`ultra`) integer budgets, and 1-draw-call WebGPU `DebugDrawOverlay`.
- **Next-Gen WebGPU + Seamless WebGL 2 Rendering**: Three.js `r188` `WebGPURenderer` with TSL node shaders, `reversedDepthBuffer`, `HalfFloatType` HDR/IBL, **Clustered Forward+** (`256` lights + `256` decals in `70 KiB`), pooled lazy `2048×2048` 4-tap PCF local spot shadow atlas, `CSMShadowNode`, **GTAO** + **WebGL SSAO**, **ContactShadows**, **SMAA**, **Dual Kawase Bloom** -> `AgX`/`ACES`/`Neutral` + 3D `.cube` LUT -> **RCAS** / FXAA, `EngineGodraysNode` + `MacklinLocalVolumetricNode`, `Sh9ProbeVolumeSet`, `VfxSystem` GPU/CPU particles + ribbons, `StaticWorldChunkBuilder`, `HeroSkinningManager`, `CohortIndirectCuller` compute indirect culling, and automatic `2048 × 64` `RGBA32F DataTexture` WebGL 2 fallback.
- **True 2D & 3D Physics + Optional Determinism**: Compile with `dim3` (`rapier3d`/`parry3d`) or `dim2` (`rapier2d`/`parry2d`, `gerry_sim_2d_*.wasm`) with Tick-0 spawn parity and XY avoidance focus tracking, and enable `deterministic` (`glam/libm` + `glam/scalar-math` + Rapier `enhanced-determinism` + `0` `relaxed-simd` ops in simulation/physics/acoustics) for lockstep multiplayer and replays.
- **Studio-Grade 3D Psychoacoustic Audio (`8–192 kHz`)**: `#![no_std]` zero-glue `AudioWorklet` Wasm DSP (`26.9 KB` brotli-11 `full` / `24.4 KB` `lite`) with `worklet-entry.js` + lazy `./uploader` & `./gate`, `64` active + `8` steal-fade SIMD voices, per-bus Cytomic LPF, `32`-entry SPSC voice-ended ring, BVH `BoxOccluders` + 5-ray occlusion, cubic Lagrange FIR Woodworth ITD + Cytomic MagLS HRTF, Jot 8-line Householder FDN reverb, `MixSnapshotManager`, `.gab` & WebCodecs **Opus** `AudioStream`, 5-bus priority ducking + `Master` mute, and adaptive BS.1770-4 true-peak brickwall limiter (`p99 = 0.356 ms`, `13.3%` of `2.667 ms`).
- **Declarative Scenes, Single-Fetch `.gscnb` Bundles & Lazy Mode A SDK**: Author worlds via `gerry.scene/1` (`.gscene.json`) + `g.scene.emitterVoice(id)` + `defineGame()` / `createGame()` / `hostGameWorker()` (`<= 160 KiB` / `163,840 B` Mode A cap verified via `gerry doctor --bundle --max-entry-bytes`), cook single-fetch `gerry.gscene.bin/1` (`.gscnb`) containers via `gerry cook bundle`, inspect live with the 4-tab `EngineInspectorController` (`@gerry-engine/runtime/inspector`), cook `.gcol` / `.vat` / `--cook-mesh --specular-aa` 3-tier LODs, `KTX2` Basis `UASTC`/`ETC1S`, zero-`blob:` GLB decoding, and LRU VRAM budgeting via `AssetStreamer`.
- **Multi-Modal Input & Zero-Reflow UI**: Coalesced `PointerEvent` look/touch, physical `KeyboardEvent.code`, W3C Gamepad with 120/240 Hz look slerp, opt-in `WebHID` DualSense, and a WCAG 2.1 AA `contain: strict` Pause UI (`0` active-gameplay DOM reflows, `0` `backdrop-filter`, `0` inline `<style>` tags).
- **Hardened Strict-CSP & Zero-Glue Wasm Isolation**: `0` Wasm JS imports, `0` custom metadata sections, non-shared fixed 32-bit linear memory (`32 MiB` sim / `64 MiB` DSP), and layered strict Content-Security-Policy isolating the Basis transcoder worker.

---

## Crates & Packages

### Rust Workspace (`crates/`)

| Crate | Kind | Purpose |
| :--- | :--- | :--- |
| [`gerry-engine`](./crates/gerry-engine/README.md) | Facade library *(crates.io `0.6.1`; `0.6.6` pending Trusted Publishing)* | Unified Rust entry point (`abi`, `polish`, `sim`, `audio`, non-`wasm32` `AudioDsp`, `EngineFeatureFlags`, `prelude`); `#![no_std]` without `sim` |
| [`gerry-abi`](./crates/gerry-abi/README.md) | `#![no_std]` ABI contract | `#[repr(C)]` POD buffers (`InputFrameState`, `RenderFrameHeader`, `PhysicsQueryBuffer`, `SimDiagnostics`, `PolishSnapshot`, `AudioSpscRingBuffer`), bitfields, and TS codegen source |
| [`gerry-polish`](./crates/gerry-polish/README.md) | `#![no_std]` `#![forbid(unsafe_code)]` core | Zero-alloc generational handles, `BootWarmupDag`, 256-bucket SSE LOD, `2Q-SIEVE!` streaming residency, `P50/P95/P99` telemetry, & adaptive governor |
| [`gerry-sim`](./crates/gerry-sim/README.md) | Library & `cdylib` Wasm | 50k AoSoA ECS, `rapier3d`/`rapier2d` physics, `NavWorld`, `AiWorld`, Lengyel SIMD culling, `TransformHierarchy`, and `parry::Bvh` acoustics |
| [`gerry-audio-dsp`](./crates/gerry-audio-dsp/README.md) | `#![no_std]` library & `cdylib` | Zero-glue 64-voice `8–192 kHz` 3D psychoacoustic AudioWorklet DSP, IMA-ADPCM/Opus streaming, Cytomic SVF/MagLS HRTF, Jot FDN, BS.1770-4 limiter |
| `xtask` | Workspace tool *(private)* | `codegen-abi`, two-pass `wasm-opt` + Section 3/8/9 `relaxed-simd` call-graph verification (`build-wasm`) |

### npm Workspace (`packages/*`)

| Layer | Packages |
| :--- | :--- |
| **Game & Runtime SDK** | [`@gerry-engine/gameplay`](./packages/gameplay/README.md) (`defineGame`, `g.vfx`, `g.scene`, `./worker`, `./headless`, `./scene`) · [`@gerry-engine/runtime`](./packages/runtime/README.md) (`EngineRuntimeCore`, `./flags`, `./bootstrap`, `./look`, `./inspector`, `./bugreport`, `./errors`) · [`@gerry-engine/abi`](./packages/abi/README.md) (generated TS ABI + `.wasm` assets) |
| **Rendering, Input & UI** | [`@gerry-engine/renderer-webgpu`](./packages/renderer-webgpu/README.md) (WebGPU/TSL/WebGL 2 renderer, `./look`, SOTA post, `VfxSystem`, `.cube`/`.gscnb`/`.vat`/`.gcol`) · [`@gerry-engine/platform-input`](./packages/platform-input/README.md) · [`@gerry-engine/ui-layer`](./packages/ui-layer/README.md) (`PauseOverlay`, `./loading-curtain`, `./error-banner`, `SoundRadar`, `CaptionBox`) |
| **Standalone 3D Audio** | [`@gerry-engine/audio`](./packages/audio/README.md) · [`@gerry-engine/audio-host`](./packages/audio-host/README.md) (`./host`, `./uploader`, `./gate`, `worklet-entry.js`) · [`@gerry-engine/audio-three`](./packages/audio-three/README.md) · [`@gerry-engine/audio-babylon`](./packages/audio-babylon/README.md) · [`@gerry-engine/audio-pack`](./packages/audio-pack/README.md) |
| **CLI, MCP, Vite & Scaffolder** | [`@gerry-engine/cli`](./packages/cli/README.md) (`gerry`) · [`@gerry-engine/mcp`](./packages/mcp/README.md) (`gerry-mcp`) · [`@gerry-engine/vite-plugin`](./packages/vite-plugin/README.md) · [`create-gerry-game`](./packages/create-gerry-game/README.md) |

---

## Built for Mobile Games & Cross-Platform Web

**Gerry Engine is built from day one to ship mobile games** across **iOS Safari, Android Chrome, installable PWAs, embedded WebViews, instant-game portals, and App Store / Google Play shells (Capacitor, Cordova, and Android TWA)**:

| Mobile Challenge | How Gerry Engine Solves It |
| :--- | :--- |
| **No COOP/COEP in WebViews & Portals** | **Dual-Mode Execution (Mode A & Mode B)**: Uses Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer` (**Mode A**) when cross-origin isolated, and falls back seamlessly to **Mode B** (lazy Main-Thread `EngineRuntimeCore` + `4 × 4,224 B` Transferable `MessagePort` pool) inside iOS/Android WebViews and standard static hosts. |
| **Fragmented Mobile GPUs** | **WebGPU + Automatic WebGL 2 Fallback + Mobile Quality Tier**: Harnesses WebGPU on flagship devices and falls back cleanly to `WebGLBackend` + `RGBA32F DataTexture` instancing + `WebGlSsaoNode` on older GPUs, paired with `?preset=mobile` (`mobile-balanced`) and `?noPost=1`. |
| **Cellular Payloads & Tight VRAM** | **Compact Cold-Boot Footprint**: `651.5 KB` (`538.7 KB` `dim2`) brotli-11 sim Wasm + `26.9 KB` (`24.4 KB` `lite`) brotli-11 audio DSP + `<= 160 KiB` Mode A eager entry (`1,696 B` `index-*.js` in `create-gerry-game`, `0` eager `three` imports), KTX2 Basis **ASTC / ETC2** transcoding, single-fetch `.gscnb` bundles, quantized 3-tier LODs, and `AssetStreamer` LRU VRAM eviction. |
| **GC Stutter & Thermal Throttling** | **Zero-GC Frame Pacing**: Fixed `.bss` AoSoA ECS (`0` steady-state heap allocs, `0` `memory.grow`), zero-alloc render/audio loops, and `contain: strict` HUD/Pause overlays eliminate GC hitches and layout thrashing. |
| **Touch, Gamepads & PWA Shell** | **Responsive Input & PWA Packaging**: Coalesced `PointerEvent` drag look & `TouchControls` (`>= 48px` hit targets), Bluetooth W3C Gamepads, `viewport-fit=cover` + `100dvw`/`100dvh`, `touch-action: none`, and CSP-safe [`manifest.webmanifest`](./apps/sandbox/public/manifest.webmanifest). |

---

## Game Genres & Use Cases

| Target Genre / Use Case | Engine Strengths Leveraged |
| :--- | :--- |
| **Mobile Web, PWA & Hybrid App-Store Games** | Mode B WebView auto-fallback, `?preset=mobile`, `AI_QUALITY_MOBILE` Pixel 6 tier, KTX2 Basis ASTC/ETC2 VRAM budgets, zero-GC pacing |
| **3D Action, FPS & Arena Combat** | `dim3` (`rapier3d`/`parry3d`), CSM + Contact Shadows, DualBloom + Godrays + AgX/ACES/RCAS, `g.vfx` + ribbons, BVH perception, attack tokens, 5-ray occluded 3D HRTF audio |
| **2D & 2.5D Physics, Platformers & Arcade Games** | `dim2` (`rapier2d`/`parry2d`) feature with Tick-0, BVH LOS & projectile parity, deterministic physics, 64-voice spatial/bus-mixed audio |
| **Massive Crowd, Horde, RTS & Bullet-Hell Sims** | `50,000`-entity `.bss` AoSoA + SIMD128 (`263.88 µs` sim+cull, `1.067 ms` 50k AI crowd tick) with tiled flow fields & single-draw GPU instancing |
| **Deterministic Lockstep & Replay Systems** | `deterministic` feature (`glam/libm` + `glam/scalar-math` + Rapier `enhanced-determinism`) + call-graph-verified `0` `relaxed-simd` ops in sim & physics |
| **Instant-Play Portals & Interactive Experiences** | Compact brotli payload, strict CSP (`0` `blob:` workers, `0` inline styles), zero-config Mode B fallback, BFCache recovery |

---

## Visual Showcase

| WebGPU *The Foundry Breach* Showcase | WebGL 2 `RGBA32F DataTexture` Fallback | Tier-1 `contain: strict` Pause & Mobile UI |
| :---: | :---: | :---: |
| ![The Foundry Breach WebGPU Showcase](docs/screenshots/foundry-webgpu-showcase.png) | ![The Foundry Breach WebGL 2 Fallback](docs/screenshots/foundry-webgl2-fallback.png) | ![The Foundry Breach Pause and Mobile UI](docs/screenshots/foundry-pause-mobile-ui.png) |

---

## AI, Navigation & Tactical Systems (`g.ai`)

Gerry Engine provides a zero-steady-state-allocation AI and pathfinding stack scaling deterministically from mobile (**Pixel 6** `mobile`) to desktop (**Ryzen 9 7950X3D** `ultra`) — see [`docs/ai/ARCHITECTURE.md`](./docs/ai/ARCHITECTURE.md), [`docs/ai/BASELINE.md`](./docs/ai/BASELINE.md), and [`docs/ai/RESULTS.md`](./docs/ai/RESULTS.md):

- **Tiled Flow Fields & Multi-Goal Cache**: 8-bucket fast + weighted Octile Dijkstra (`10`/`14` × terrain stamp cost), bilinear + DDA smooth flow sampling with Listing 13.1 congestion penalty, `4` primary `NavFieldSolver` slots, `16×16` sector portals, `O(1)` island reachability, dirty-tile rebuilds, and LRU `NavTileCache` inside `1.678 MiB` (`1,759,360 B`).
- **Flexible Targets & 64 Factions**: `64`-faction `[u64; 64]` hostility matrix and `51,200`-entity target registry paired with Kung-Fu Circle `AttackTokenPool` arbitration.
- **Perception, Brains, Tactics & Dual-Path Locomotion**: 3-stage BVH perception (`TLS`/`LKP` memory + `NoiseEvent` hearing), Crowd/Rich FSM + `3` static event-driven BTs + IAUS Utility AI (`personality_weights`, top-25% weighted roulette), sliced `64×64` influence maps, resumable A\*/Theta\*, `Chunk4` SIMD crowd steering (`15 Hz`), Context Steering + `NavGrid`-clamped ORCA-lite, `AiFlightRecord`, and single-draw `DebugDrawOverlay`.

```ts
// Inside defineGame(..., (g) => { ... })
g.ai.budget.applyPreset('desktop'); // 'mobile' | 'balanced' | 'desktop' | 'ultra'
g.ai.factions.hostile(1, 2, true);
g.ai.targets.mark(player, 1, true, 1.0);
g.ai.agents.set(bot, { faction: 2, brain: 3, flags: 3 }); // Utility + Nav
```

---

### *The Foundry Breach* & *Sector 2D* Showcases (`apps/sandbox`)

- **Refreshed Studio Launch & Single-Fetch `.gscnb` Container**: Boots cleanly through the redesigned `v0.6.6` `#ge-boot-curtain` launch card into either `?tour=1` (4-stop guided tour), `?tour=0` (Free FPS), or `?dim=2` (*Sector 2D — Tiled Breach*), paired with a zero-reflow `#ge-welcome-card` quick-action panel (*Tour 3D*, *Free FPS*, *Sector 2D*, *Look-Dev* live tab, *VFX Demo*, *Inspector*, *Mobile Mode*), zero-reload 4-tab Live Inspector (`Render & Bundle`, `AI & Nav`, `Audio & Hash`, `Look-Dev`, with `?noBoot=1&companion=1` `BroadcastChannel` pop-out), `SoundRadar`, and `CaptionBox`.
- **3-Zone Architectural Scene, 47-Shape GCOL & Clustered Forward+**: Driven by [`foundry-breach.gscnb`](./apps/sandbox/public/assets/foundry-breach.gscnb) (`5,939,424 B` / `5.66 MiB`, 18 entries, cooked from [`foundry-breach.gscene.json`](./assets/foundry/foundry-breach.gscene.json)) and [`sector-2d.gscnb`](./apps/sandbox/public/assets/sector-2d.gscnb) (`4,608 B`), **`21` Clustered Forward+ lights** (`15` mobile) + live **`128`-Light Surge** (`[L]`), **`18` OBB PBR decals** (`[X]` runtime stamp), **GTAO** (`[O]`) / **WebGL SSAO**, **SMAA**, **DualBloom**, **Godrays**, **SH9 probes**, **RCAS**, and **VFX bursts/ribbons**.
- **Toggleable Vault Door, 4 `.gab` Banks & Spatial Audio (`g.scene.emitterVoice`)**: Armored Vault Door updates `sim_scene_group_set` simultaneously across Rapier3D physics, `NavWorld` (`[H]` hazard), and 5-ray `parry::Bvh` acoustic occlusion (`>= 0.85` sealed -> `<= 0.1` open), paired with `4` 48 kHz IMA-ADPCM `.gab` banks, `3` Jot FDN reverb zones, `[P]` Doppler drone, `[M]` Mix Presets (`Normal` / `Combat Breach` / `Helmet Muffle`), and `[U]` 80-voice cascade.
- **Multi-Goal VAT Squads, `SkinnedMesh` Heroes & Sector 2D**: Spawns `4,096` mobile / `12,288` desktop `gerry.vat/1` drones partitioned across `4` `NavFieldSolver` slots + `NavTileCache` squads, `5` tactical roles, `3` static BTs, Free FPS `KinematicCharacterController`, `overlapSphere` shockwave (`[B]`/`Space`), `raycast` laser (`[R]`/RMB), 5-joint rig (`[J]`), Depth-3 turret (`[T]`), and Tiled `.tmj`-driven *Sector 2D*.

---

## Standalone 3D Audio Engine (`@gerry-engine/audio*`)

Drop the `#![no_std]` `AudioWorklet` 3D psychoacoustic DSP directly into any **Three.js** or **Babylon.js** app (automatic Mode A SAB + Mode B `TransferablePoolAudioTransport` fallback; see [`docs/audio/README.md`](./docs/audio/README.md)):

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

- Pack WAV assets into 4:1 IMA-ADPCM `.gab` banks via [`@gerry-engine/audio-pack`](./packages/audio-pack/README.md), stream long `.gab` or WebCodecs **Opus** tracks via `AudioStream`, and drive dynamic mixes with `MixSnapshotManager`.
- See [`docs/audio/README.md`](./docs/audio/README.md) for the standalone payload breakdown (`gerry_audio_dsp.wasm`: `96.8 KB` raw / `26.9 KB` brotli-11, `77.0 KB` / `24.4 KB` `lite`; `~60.0 KB` brotli-11 entry+chunks stack with `@gerry-engine/audio`, `@gerry-engine/audio-host`, and `@gerry-engine/audio-three`).

---

## Content Pipeline, CLI & MCP

Condition 3D/2D assets, inspect scenes, execute headless games, and drive AI agent workflows ([`tools/asset-cooker/README.md`](./tools/asset-cooker/README.md), [`packages/cli/README.md`](./packages/cli/README.md), [`packages/mcp/README.md`](./packages/mcp/README.md)):

- **`gerry cook {collision, vat, mesh, scene, bundle}`**: Compiles `.gcol` static collision (`--dim 2 --ppm 32` for `.tmj`/`.ldtk`), Zstd KTX2 `.vat` animated crowds, deterministic 3-tier `meshoptimizer` LODs (`--specular-aa` enforcing a `0.08` roughness floor + `extras.gerrySpecularAa: true`), declarative `gerry.scene/1` `.gscene.json` scenes (with v0.6.1 `environment`, `lut`, `materialPreset`, `antiTiling`, `specularAa`), and single-fetch `.gscnb` bundles (with optional `.cube` LUT embedding).
- **`gerry inspect`, `gerry sim`, `gerry bugreport`, `gerry scene patch`, `gerry trace diff`, `gerry doctor --bundle`, `gerry doc`**: Passive Draft 2020-12 + 15-axis OBB SAT checks (`--strict --json`), headless `defineGame()` simulation + `SpatialOracle` + deterministic replay verification (`@gerry-engine/gameplay/headless`), redacted `gerry.bugreport/1` diagnostic bundle export & 1-command `gerry sim --trace <bundle.json>` reproduction, Mode A eager bundle size/zero-`three` gating (`<= 160 KiB` / `163,840 B`), structured `GE_E001..GE_E012` diagnostics, and typed Mode A RPC (`cmd()`, `g.commands.on()`, `game.send()`, `game.call()`).
- **`@gerry-engine/mcp` (`gerry-mcp`) & [`plugins/gerry-engine/`](./plugins/gerry-engine/README.md)**: Local MCP server (`<= 16 KiB` across `12` core tools + `3` Antigravity App UI tools, stdio + HTTP transports, live `gerry_live_control` Look-Dev presets, `gerry_visual_proof`, `audio_prove`, interactive inspector App UI) and portable multi-harness plugin for Antigravity, Claude Code, Claude Desktop, Cursor, VS Code, and Codex.
- **Standalone Examples (`examples/`)**: Explore [`examples/lookdev-showcase/`](./examples/lookdev-showcase/README.md) (all `6` Look presets + procedural PBR in `< 30` lines), [`examples/audio-three-minimal/`](./examples/audio-three-minimal/README.md), [`examples/audio-babylon-minimal/`](./examples/audio-babylon-minimal/README.md), and [`examples/audio-cdn-codepen/`](./examples/audio-cdn-codepen/README.md).

---

## Architecture Overview

| Domain | Crate / Package | Key Mechanisms |
| :--- | :--- | :--- |
| **Rust Facade & Cross-Layer ABI** | `crates/gerry-engine` (`0.6.6`)<br>`crates/gerry-abi` (`#![no_std]`)<br>`crates/gerry-polish` (`#![no_std]`)<br>`@gerry-engine/abi`<br>`crates/xtask` | Unified `gerry-engine` crate (`abi`, `polish`, `sim`, `audio` w/out `c-abi`, non-`wasm32` `AudioDsp`, `EngineFeatureFlags`, `prelude`). Byte-exact `#[repr(C)]` ABI v4 (`0x0004_0000`) contracts + `GERRY_ABI_LAYOUT_HASH` (`128 B` `RenderFrameHeader`, `16 B` `RenderBucketDescriptor`, `49,216 B` `PhysicsQueryBuffer`, `SimDiagnostics`, `PolishSnapshot`, `PolishCmdRingBuffer`) verified by `offset_of!` & `xtask codegen-abi --check`; `xtask build-wasm` emits **6 zero-glue Wasm targets** (`dim3`, `dim2`, `audio-dsp`, `audio-dsp.lite`, `--deterministic`, `--include-slice`) with two-pass `wasm-opt -O3`, full required export checks, post-opt Section 3/8/9 `relaxed-simd` call-graph isolation, metadata stripping, non-shared 32-bit memory, `.data` caps, and path scrubbing. |
| **Simulation, Physics & AI** | `crates/gerry-sim` (`cdylib`, `32 MiB` Wasm memory) | `50,000`-entity 2-stream `Chunk4` `.bss` AoSoA world, 3-level `HiBitSet64`, `256 KiB` `FrameBumpArena` (`0` steady-state heap allocs), `rapier3d`/`rapier2d 0.36.1` (`10,000` bodies, `PhysicsQueryBuffer`, `KinematicCharacterController`, `ImpulseJointSet`, `glam/libm` in `deterministic`) + `40,000` `simd128` crowd entities, lazy `TransformHierarchy`, `NavWorld` (`1.678 MiB`), `AiWorld` (`2.47 MiB`), `PolishWorld` (`70.7 KiB` `<= 128 KiB`), Lengyel 6-plane SIMD culling, `leaf_id`-filtered 5-ray `parry::Bvh` acoustics, and **`0`** `relaxed-simd` ops in physics/acoustics/AI/nav/simulation. |
| **Rendering, Look-Dev & VFX** | `@gerry-engine/renderer-webgpu`<br>`tools/asset-cooker` | `three@0.188.0` `WebGPURenderer` (`reversedDepthBuffer`, `HalfFloatType` HDR/IBL, **Clustered Forward+** `256` lights + `256` decals, `2048×2048` PCF spot shadow atlas, **GTAO/SSILVB** + **WebGL SSAO**, `CSMShadowNode` + Cascade-0 **PCSS**, **Hi-Z Pyramid** & **SSR**, **TAA/TAAU**, **SMAA**, **ContactShadows**, **DualKawaseBloom**, **Godrays** + **Macklin** local volumetrics, `AgX`/`ACES`/`Neutral` + 3D `.cube` LUTs, **RCAS**, **SH9 probes**, **IGN LOD fade**), `tsl-atmosphere.ts` + `./look`, `tsl-surface-quality.ts` (`Specular AA` + hex anti-tiling + `9` procedural PBR presets), `VfxSystem` (GPU SoA compute + CPU fallback + `VfxRibbons`), `2Q-SIEVE!` `AssetStreamer` + 256-bucket SSE LOD + `GPUTimer`, `CohortIndirectCuller` + `RGBA32F DataTexture` WebGL 2 fallback, `--cook-mesh --specular-aa`, and `.gscnb` bundles. |
| **3D Audio DSP** | `crates/gerry-audio-dsp` (`#![no_std]`, `64 MiB` / `20 MiB` lite)<br>`@gerry-engine/audio-host`<br>`@gerry-engine/audio` | Synchronous zero-glue `WebAssembly.Instance(mod, {})` inside CSP-safe bundled ES `AudioWorkletProcessor` (`worklet-entry.js`) with slim `./host` + lazy `./uploader` & `./gate`, Audio ABI v4 (`0x0004_0000` + `DSP_ABI_LAYOUT_HASH`, `Q2.14` gain / `Q4.12` pitch, `AUDIO_OP_SET_VOICE_EXT` Doppler/cones/reverb presets, `dsp_query_caps()`), **`8–192 kHz`** scaling, `64` + `8` steal-fade SIMD voices, Cytomic SVF occlusion + per-bus LPF, cubic Lagrange FIR Woodworth ITD + Cytomic MagLS HRTF, Jot 8-line Householder FDN reverb with silence fast-path, 5-bus priority ducking + `Master`, BS.1770-4 true-peak limiter, BVH `BoxOccluders`, `MixSnapshotManager`, and `.gab` / WebCodecs **Opus** streaming. |
| **Platform, Input, SDK & UI** | `@gerry-engine/platform-input`<br>`@gerry-engine/ui-layer`<br>`@gerry-engine/runtime`<br>`@gerry-engine/gameplay` | Isometric `EngineRuntimeCore` across Mode A (Worker + `OffscreenCanvas` + SAB via `attachEngineWorkerSession`) and Mode B (Main Thread + `MessagePort` pool), `defineGame()`, `g.scene`, `g.vfx`, typed RPC (`cmd()`), lazy `@gerry-engine/runtime/{flags,bootstrap,look,inspector,bugreport,errors}`, 4-tab Live Inspector, WCAG 2.1 AA `contain: strict` Pause UI + `./loading-curtain` + `./error-banner` (`adoptedStyleSheets`, `0` `backdrop-filter`, `0` active-gameplay reflows), coalesced `PointerEvent` + Gamepad + `TouchControls` + `WebHID` DualSense. |
| **AI Tooling, MCP & Plugin** | `@gerry-engine/mcp` (`gerry-mcp`)<br>`@gerry-engine/cli` (`gerry`)<br>`plugins/gerry-engine/`<br>`@gerry-engine/gameplay/headless` | Local MCP server (`12` core + `3` App UI tools, `gerry://` resources, interactive HTML inspector UI), portable 6-harness plugin with safety hooks, `createHeadlessGame` + `SpatialOracle` + `gerry.trace/1`, `gerry inspect`/`sim`/`scene patch`/`doctor`, and `T1–T10` evals ([`docs/agent/EVAL_PROTOCOL.md`](./docs/agent/EVAL_PROTOCOL.md)). |

---

## Verified Footprint & Performance

Artifact size telemetry tracked in `release-manifest.json` (regenerated during release builds via `scripts/gen-claims.mjs`), alongside Criterion native simulation, AI/navigation, Audio DSP Gate 0.4, and suite measurements (`rustc 1.98.1`, `pnpm 10.22.0`, `Vite 8.4.6`, `Vitest 5.1.2`, `Playwright 1.66.1`, AMD Ryzen 9 7950X3D workstation):

<!-- claims:start -->
<!-- Generated from release-manifest.json (v0.6.6) — do not edit by hand -->

| Artifact | Raw | Gzip-9 | Brotli-11 | SHA-256 (prefix) |
| :--- | ---: | ---: | ---: | :--- |
| `gerry_sim_simd128.wasm` | 2327.7 KB | 869.6 KB | 651.5 KB | `f9d481993b86...` |
| `gerry_sim_relaxed.wasm` | 2392.2 KB | 877.2 KB | 652.7 KB | `d4f6f6431370...` |
| `gerry_sim_2d_simd128.wasm` | 1761.7 KB | 705.4 KB | 538.7 KB | `efde47ed78cb...` |
| `gerry_sim_2d_relaxed.wasm` | 1804.1 KB | 709.9 KB | 540.5 KB | `51a29c879988...` |
| `gerry_audio_dsp.wasm` | 96.8 KB | 32.5 KB | 26.9 KB | `9def5867fe14...` |
| `gerry_audio_dsp.lite.wasm` | 77.0 KB | 29.4 KB | 24.4 KB | `56dc4d8eb908...` |

| Package (`dist/`) | Raw | Gzip-9 | Brotli-11 |
| :--- | ---: | ---: | ---: |
| `@gerry-engine/abi` | 39.9 KB | 14.7 KB | 12.7 KB |
| `@gerry-engine/audio` | 75.5 KB | 24.2 KB | 21.7 KB |
| `@gerry-engine/audio-babylon` | 3.4 KB | 1.5 KB | 1.4 KB |
| `@gerry-engine/audio-host` | 268.1 KB | 92.9 KB | 79.3 KB |
| `@gerry-engine/audio-pack` | 8.1 KB | 3.8 KB | 3.4 KB |
| `@gerry-engine/audio-three` | 3.0 KB | 1.4 KB | 1.3 KB |
| `@gerry-engine/gameplay` | 208.4 KB | 67.5 KB | 59.8 KB |
| `@gerry-engine/mcp` | 184.6 KB | 57.4 KB | 50.8 KB |
| `@gerry-engine/platform-input` | 45.3 KB | 10.9 KB | 9.7 KB |
| `@gerry-engine/renderer-webgpu` | 690.4 KB | 192.0 KB | 159.9 KB |
| `@gerry-engine/runtime` | 209.5 KB | 63.5 KB | 55.9 KB |
| `@gerry-engine/ui-layer` | 63.2 KB | 16.6 KB | 14.5 KB |
<!-- claims:end -->

| Artifact / Gate | Verified Measurement |
| :--- | :--- |
| **Mode A Eager Entry (`apps/sandbox` & `create-gerry-game`)** | `apps/sandbox` eager JS verified `<= 160 KiB` (`163,840 B`) with `0` eager `three` imports (`gerry doctor --bundle apps/sandbox/dist --json`); `create-gerry-game` scaffold E2E target `< 100 KB` |
| **Native Criterion 50k Simulation (`sim_gate_02`)** | `full_60hz_sim_tick_and_cull_50k` = **`263.88 µs`** (`[261.82, 265.96 µs]`), `even_120hz_cull_and_nlerp_only_50k` = **`203.71 µs`**, `256 KiB` `FrameBumpArena` |
| **AI & Navigation (`nav_gate_03` / `ai_gate_04`)** | `ai_step_10k_crowd_mobile` = **`175.81 µs`**, `ai_step_10k_crowd_ultra` = **`484.20 µs`**, `ai_step_50k_crowd_ultra` = **`1.0666 ms`**, `ai_step_200_rich_full_perception_astar_orca` = **`113.02 µs`**, `full_60hz_sim_tick_and_cull_50k_nav` = **`471.51 µs`**, `0` steady-state heap allocs ([`docs/ai/RESULTS.md`](./docs/ai/RESULTS.md)) |
| **Gate 0.4 — 64-Voice Occluded 3D Audio DSP** (`22,500` quanta @ 48 kHz) | **`median = 0.237 ms`**, **`p95 = 0.332 ms`**, **`p99 = 0.356 ms`** (`13.3%` of `2.667 ms` budget, `<= 0.45 ms` strict gate); silence-decay ratio **`0.036×`** (`0` subnormals, `0` underruns/drops) |

### Honest Performance & Memory Disclosures

- **Native Criterion vs. Wasm Browser/Node Full-Tick Benchmarks**: Native Criterion benchmarks (`cargo bench -p gerry-sim`) measure native machine instructions on settled scenes and are faster than WebAssembly execution. Measure browser/Node Wasm `sim_step` cost via **`pnpm bench:wasm`** and Chromium `requestMetrics().p95SimStepMs`.
- **Flow-Field Scalar Integration + SIMD Steering**: Weighted Octile Dijkstra wavefronts, tiled portal/island updates, and resumable A\*/Theta\* run as deterministic scalar kernels, while flowgen row generation, avoidance, Context Steering/ORCA-lite, and 15 Hz crowd locomotion run via strict IEEE-754 `simd128` loops (`0` `relaxed-simd` ops).
- **Standalone Audio Wasm vs. Full Stack**: `gerry_audio_dsp.wasm` alone measures `26.9 KB` brotli-11 (`96.8 KB` raw; `24.4 KB` / `77.0 KB` `lite`); adding `@gerry-engine/audio-host` + `@gerry-engine/audio` + `@gerry-engine/audio-three` totals **`~60.0 KB` brotli-11** for entry+chunks (`docs/audio/README.md`).
- **Zero-Alloc Scope**: "Zero steady-state heap allocations" applies to the hot fixed-timestep Rust `sim_step` loop, AudioWorklet DSP `process()`, and steady-state render/audio loops — not one-time startup init, cooking/decoding, or discrete UI state updates.

---

## Prerequisites

- **Rust `>= 1.90`** (MSRV `1.90.0` verified in CI with `RUSTUP_TOOLCHAIN=1.90.0`; [`rust-toolchain.toml`](./rust-toolchain.toml) configures `stable` with `wasm32-unknown-unknown`, `rustfmt`, and `clippy`):
  ```bash
  rustup target add wasm32-unknown-unknown
  rustup component add rustfmt clippy
  ```
- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (see [`.nvmrc`](./.nvmrc) and `engines.node` in [`package.json`](./package.json))
- **pnpm `10.22.0`** ([`pnpm-workspace.yaml`](./pnpm-workspace.yaml) sets `onlyBuiltDependencies: []`)
- **Playwright Chromium**: `pnpm exec playwright install chromium`
- **Optional — Native `binaryen` (`wasm-opt` on `PATH` or `WASM_OPT` env var)**: `xtask` uses `WASM_OPT` -> `PATH` (`< 15 s`) -> local JS `binaryen` fallback (`~6–7 min`). CI installs SHA-256-verified Binaryen `version_134.a`.

---

## Workspace Commands

> **Windows PowerShell 5.1 & pnpm 10 Note:** Chain commands with `;` instead of `&&`. Cross-platform scripts work identically across Windows PowerShell 5.1, cmd.exe, macOS, and Linux via [`scripts/run-env.mjs`](./scripts/run-env.mjs). Pass `pnpm` flags directly without `--`.

```powershell
# Unified contributor preflight (schedules affected checks, or --fast / --full / --e2e)
pnpm preflight --changed --json
pnpm preflight --fast
pnpm preflight --full
pnpm gen:schemas --check
pnpm gen:agent-context --check

# 0. Install workspace dependencies & build zero-glue Wasm binaries
pnpm install
pnpm codegen:abi:check
pnpm build:wasm

# 1. Rust formatting, strict Clippy (host + wasm32 + feature matrix), tests & docs
pnpm fmt:rust:check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p gerry-polish --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p gerry-polish --features std --all-targets -- -D warnings
cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown --features relaxed-simd -- -D warnings
cargo clippy --locked -p gerry-audio-dsp --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p gerry-engine --target wasm32-unknown-unknown --no-default-features --features abi,sim,dim3 -- -D warnings
cargo test --locked --workspace
cargo test --locked -p gerry-polish --features std
cargo test --locked -p gerry-sim --no-default-features --features dim2
cargo test --locked -p gerry-sim --features deterministic
cargo test --locked -p gerry-sim --no-default-features --features dim2,deterministic
cargo test --locked -p gerry-engine
$env:RUSTDOCFLAGS="-D warnings"; cargo doc --locked --workspace --no-deps   # POSIX: RUSTDOCFLAGS="-D warnings" cargo doc ...

# 2. Typecheck, package builds/verification, Vitest, benchmarks & audit
pnpm typecheck
pnpm build:packages
pnpm verify:packages
pnpm test:ts
pnpm bench:dsp
pnpm bench:wasm
pnpm audit --audit-level=high

# 3. Asset cooker self-test, production builds & Mode A bundle doctor
pnpm cook:asset --self-test
pnpm build
node packages/cli/bin/gerry.mjs doctor --bundle apps/sandbox/dist --json
node packages/cli/bin/gerry.mjs doctor --bundle apps/bench-harness/dist --json
node scripts/bump-version.mjs --check 0.6.6
# node scripts/gen-claims.mjs --sizes <size-report.json> --check --require-markers

# 4. Playwright E2E, naming & repo configuration guards, or launch local dev server
pnpm test:e2e --project=hardware-gpu
pnpm test:e2e:ci
pnpm check:names
pnpm configure:repo --check
pnpm dev
```

---

## Sandbox URL Query Flags (`apps/sandbox`)

Parsed across [`apps/sandbox/src/main.ts`](./apps/sandbox/src/main.ts), [`foundry.ts`](./apps/sandbox/src/showcase/foundry.ts), [`sector2d.ts`](./apps/sandbox/src/showcase/sector2d.ts), and [`packages/runtime/src/flags.ts`](./packages/runtime/src/flags.ts):

- `?tour=1` *(default in Foundry 3D unless `mode=slice`)* / `?tour=0`: Guided 4-stop camera tour vs immediate Free FPS (`?dim=2` sets `tour: false`).
- `?bundle=1` *(default)* / `?bundle=0`: Single-fetch `gerry.gscene.bin/1` container (`foundry-breach.gscnb` / `sector-2d.gscnb`) vs loose `.gscene.json` (`?dim=2&bundle=0`).
- `?inspector=1` *(default in showcase)* / `?inspector=0`: Mounts the zero-reload 4-tab `EngineInspectorController` (`standalone createGame()` defaults `flags.inspector` to `false`).
- `?dim=2`: Launches *Sector 2D — Tiled Breach* (`dim2` Wasm + Tiled `.tmj`-cooked `.gcol`).
- `?preset=120hz` *(default)* / `high` / `mobile`: Sets render quality tier, shadow cascades, VRAM budgets, and `TouchControls`.
- `?aiQuality=auto` *(default)* / `mobile` / `balanced` / `desktop` / `ultra`: Overrides deterministic `AiBudgetConfig` tier.
- `?forceWebGL=1`, `?forceModeB=1`, `?forceSimd128=1`, `?noPost=1`, `?noHud=1`: Forces fallback paths or toggles post-processing / telemetry HUD (`F3`).
- `?polish=1|0` *(default enabled)*, `?governor=mobile|all|off` *(default `mobile`)*, `?lockCull=1`: Controls `gerry-polish` SSE LOD / `2Q-SIEVE!` residency, presentation-only adaptive quality governor, and culling camera lock.
- `?nav=1`, `?navdebug=1`, `?debug=collision|ai`, `?debugDraw=1`, `?debugMask=<uint32>`, `?probe=1`, `?seed=<uint32>`, `?replay=<trace>`, `?mode=stress|slice|horde`, `?difficulty=story|normal|stress|mobile`, `?noBoot=1`, `?companion=1`: Debug overlays, deterministic RNG/replay, and companion pop-out window.

---

## Static Hosting, Subpaths & Cross-Origin Isolation

- **Canonical Wasm directory**: `pnpm build:wasm` writes all 6 Wasm binaries (`dim3`, `dim2`, `audio-dsp`, `audio-dsp.lite`) to `packages/abi/wasm/`. Both Vite apps copy them into `dist/wasm/` during `pnpm build`.
- **Strict CSP & Mode A vs Mode B**:
  - Cloudflare Pages and Netlify load [`apps/sandbox/public/_headers`](./apps/sandbox/public/_headers) (`COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin`, immutable `/assets/*` caching, entry-scoped strict `style-src 'self'` with `0` `'unsafe-inline'`, `0` `blob:` workers, plus `.gscnb`, `/wasm/*`, and `/manifest.webmanifest` MIME rules) to enable **Mode A** (`Worker` + `OffscreenCanvas` + `SharedArrayBuffer`).
  - The Basis Universal transcoder worker (`/assets/basis-transcoder.worker*`) runs under a stricter isolated CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`).
  - Hosts without custom COOP/COEP headers (standard static hosts, iOS/Android WebViews, Capacitor/Cordova/TWA) automatically run in **Mode B** (`EngineRuntimeCore` on Main Thread + `4 × 4,224 B` Transferable `MessagePort` pool).

| Deployment Target | Workflow | Base Path | `_headers` / COOP+COEP | Execution Mode | Compression & Caching |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Static Web Host / WebView** | `pnpm --filter @gerry-engine/sandbox build` | Configured base path | No custom headers | **Mode B** (`MessagePort` pool) | Standard gzip/brotli |
| **Cloudflare Pages** *(Mode A Mirror)* | [`.github/workflows/cloudflare-pages.yml`](./.github/workflows/cloudflare-pages.yml) | `/` | Honored (`crossOriginIsolated === true`) | **Mode A** (Worker + `OffscreenCanvas` + `SAB`) | **Brotli-11** + immutable `/assets/*` |

See [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) for deployment setup and header checks.

---

## GitHub Release & Publishing

- **Node 24 SHA-Pinned CI & Cloudflare Pages**: [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) verifies MSRV `1.90.0` across all host/feature/`wasm32` targets, Binaryen `version_134.a`, Rust & npm security audits, `build-plugin.mjs --check`, Verdaccio `create-gerry-game` E2E scaffolds, and Playwright suites.
- **Two-Job Signed Releases (`v*.*.*`) & Trusted Publishing**:
  - Pushing a semver tag (`git tag v0.6.6 && git push origin v0.6.6`) runs [`.github/workflows/release.yml`](./.github/workflows/release.yml): enforces tag parity (`Cargo.toml`, workspace `package.json`, `CHANGELOG.md` `## [0.6.6]`), builds deterministic `-I 'gzip -n'` tarballs (`gerry-engine-wasm-<ver>.tar.gz`, `gerry-engine-sandbox-<ver>.tar.gz`, `gerry-engine-template-<ver>.tar.gz`, `gerry-engine-plugin-<ver>.tar.gz`, bundling `LICENSE` and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)) plus `.crate` archives (`gerry-abi`, `gerry-polish`, `gerry-audio-dsp`, `gerry-sim`, `gerry-engine`), `release-manifest.json`, `size-report.json`, `SHA256SUMS.txt` + Sigstore OIDC `attestation.sigstore.json`, and creates a draft release.
  - Publishing the GitHub Release triggers [`.github/workflows/publish.yml`](./.github/workflows/publish.yml) to verify Sigstore attestations and publish Rust crates (`gerry-abi` -> `gerry-polish` -> `gerry-audio-dsp` + `gerry-sim` -> `gerry-engine`) and npm ESM packages via OIDC Trusted Publishing ([`docs/PUBLISHING.md`](./docs/PUBLISHING.md)).
  - Verify downloaded release assets:
    ```bash
    sha256sum --check SHA256SUMS.txt
    gh attestation verify gerry-engine-wasm-v0.6.6.tar.gz --repo ClaudTheToad/gerry-engine --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml --bundle attestation.sigstore.json
    gh attestation verify gerry-engine-sandbox-v0.6.6.tar.gz --repo ClaudTheToad/gerry-engine --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml --bundle attestation.sigstore.json
    gh attestation verify gerry-engine-template-v0.6.6.tar.gz --repo ClaudTheToad/gerry-engine --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml --bundle attestation.sigstore.json
    gh attestation verify gerry-engine-plugin-v0.6.6.tar.gz --repo ClaudTheToad/gerry-engine --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml --bundle attestation.sigstore.json
    ```
- **Brand Assets & Fork Utility**: Brand SVGs/PNGs live in [`docs/branding/`](./docs/branding/); downstream forks can run `pnpm configure:repo --owner <owner> --repo gerry-engine --email <email>`.

---

## Documentation & Governance

- [AI & Navigation Architecture](./docs/ai/ARCHITECTURE.md) · [Phase 0 Baseline](./docs/ai/BASELINE.md) · [Empirical Results](./docs/ai/RESULTS.md)
- [Contributor Agent Contract (`AGENTS.md`)](./AGENTS.md) · [Game Builder Index (`llms.txt`)](./llms.txt) · [API Cheatsheet](./docs/agent/api-cheatsheet.md) · [Error Reference](./docs/agent/errors.md) · [Agent Eval Protocol](./docs/agent/EVAL_PROTOCOL.md)
- [Deployment Guide](./docs/DEPLOYMENT.md) · [Standalone 3D Audio Guide](./docs/audio/README.md) · [CLI & Template Guide](./docs/TEMPLATE.md) · [Publishing Guide](./docs/PUBLISHING.md) · [Naming Policy](./docs/NAMING.md)
- [Contributing Guide](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md) · [Code of Conduct](./CODE_OF_CONDUCT.md)
- [Changelog](./CHANGELOG.md) · [Third-Party Notices](./THIRD_PARTY_NOTICES.md) · [Offline Asset Cooker](./tools/asset-cooker/README.md)

## License

**Gerry Engine** is licensed under the [MIT License](./LICENSE).

Third-party crates, JS dependencies, fonts, and runtime components included in compiled binaries and bundled web artifacts remain governed by their respective licenses; see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
