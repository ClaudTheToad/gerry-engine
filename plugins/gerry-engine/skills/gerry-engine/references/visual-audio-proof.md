# Reference: Visual Proof & Audio DSP Proof

## Visual Proof Architecture

- **Enable debug view**: boot with `?visualProof=1` (activates `VisualDebugMode` `'collider-mismatch'`, configurable via `visualProofMode: VisualDebugMode` in runtime/bootstrap) so `uDebugViewMode` compiles with zero overhead in production builds.
- **Camera override & frustum recull**: `setCameraProjection('perspective' | 'orthographic')` and `setCameraPoseOverride` trigger `sim_step_frame(0)` Wasm frustum recull and cleanly restore gameplay camera state afterward.
- **Debug overlay modes** (`VisualProofDebugController` in 1 `LineSegments` draw call, preserving cohort `positionNode`):
  - `'pbr'`, `'wireframe'`, `'collider-mismatch'` (`GE_E009` heatmap), `'spatial-oracle'`, `'nav-ai'`, `'frustum-lod-cull'`, `'gbuffer-isolation'`, `'audio-spheres'`.
- **GPU synchronization & telemetry**:
  - Call `flushGpuWork()` before reading back proof frames.
  - Read per-frame `renderer.info.render.drawCalls` (Three.js r188 WebGPU — NEVER cumulative `.calls`).
  - Check `getRecentGpuErrors()` (32-entry ring buffer; assert `0` shader/device errors).
  - Declare backend fidelity explicitly: hardware WebGPU vs `ci-software` WebGL2/SwiftShader (`pnpm test:e2e:ci`).
  - `setOverlaysVisible({ debug: false })` preserves prior debug toggle state when re-enabled.

## Audio DSP Proof (`gerry_audio_dsp.wasm`)

- Enable in headless sim: `createHeadlessGame({ audioDsp: true, recordAudioPcm: true })` or CLI `gerry sim <entry> --audio-dsp --json`.
- Inspect `session.audioProof({ captureWav: true })`:
  - Assert `nonFiniteSamples === 0` and `clippedSamples === 0`.
  - Verify active audible output (`rmsL > 0` / `rmsR > 0`) and spatial stereo separation (`stereoDiffEnergy > 0`).
  - `captureWav: true` returns a valid PCM16 RIFF/WAVE base64 payload for deterministic inspection.
