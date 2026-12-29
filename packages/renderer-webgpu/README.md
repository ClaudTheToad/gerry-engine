# `@gerry-engine/renderer-webgpu`

Dual-tier `three@0.188.0` WebGPU (`StorageBufferAttribute`) / WebGL 2 (`2048 × 64` `RGBA32F DataTexture`) renderer for Gerry Engine, with `reversedDepthBuffer`, `HalfFloatType` HDR/IBL, TSL instancing, VAT + GPU skinning hero cohorts, CSM shadows, HDR post-processing, CSP-safe KTX2/GLB streaming, and zero-GC telemetry HUD.

## Key Features

- **Clustered Forward+ Lights, Decals & Spot Shadow Atlas (`ClusteredLightingSystem`)**: Supports up to `256` dynamic point/spot lights and `256` OBB projected PBR decals inside `70 KiB` GPU buffers (`applyDecalsToNodeMaterial`), plus a pooled lazy `2048×2048` 4-tap PCF local spot shadow atlas (`allocateShadowAtlasRects`, up to `16` shadowed spots, WebGL 2 UBO packing staying `<= 14` fragment samplers).
- **Half-Res Blue-Noise GTAO & Post Pipeline (`EnginePostPipeline`)**: `64×64` toroidal Blue-Noise LUT + half-resolution `GTAONode` + `BilateralBlurNode` (default ON on WebGPU, default OFF on WebGL 2, live `setGtaoEnabled()` toggle) feeding Bloom -> AgX -> FXAA, plus `warmupScenePipelinesAsync()` for WebGL 2 cold-boot shader pre-compilation.
- **Static World Chunks & Cooked 3-Tier LODs (`StaticWorldChunkBuilder`)**: Groups environment `.glb` primitives into `1 BatchedMesh per material` (`<= 12` draws/chunk, `<= 3` texture taps/fragment on `mobile-balanced`), supports `dynamicNodes`, material overrides, clip animations, and `extractCookedLodGeometries()` for cooked `extras.gerryLods` chains (`cookMeshWithMeshopt` / `generateMeshLodChain`).
- **Debug Overlays, Indirect Culling & Streaming**: Single-draw-call `NavDebugOverlay` (`R8` `DataTexture` skipping uploads on unchanged `grid_hash`, supporting both `dim: 3` XZ and `dim: 2` XY planes across `Cost`/`Flow`/`Integ`/`Overlay` layers), single-draw `DebugDrawOverlay` (`THREE.LineSegments`), `CohortIndirectCuller`, `HeroSkinningManager`, `CspSafeKTX2Loader` + `AssetStreamer` (`basis-transcoder.worker.ts`), and `ZeroGcTelemetryHud`.

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
