# `@gerry-engine/runtime`

Isometric Mode A (Dedicated Worker + `OffscreenCanvas` + `SharedArrayBuffer`) and Mode B (Main-Thread & mobile WebView fallback) runtime host and browser bootstrapper for Gerry Engine `v0.6.6` (ABI `0x0004_0000`).

## Exports

- **`@gerry-engine/runtime`**: `EngineRuntimeCore`, `detectEngineHostCapabilities`, `bootstrapEngine`, `attachEngineWorkerSession`, `dispatchNavCommand`, `loadSimWasmModule` (`dim: 2 | 3` + `relaxed-simd` -> `simd128` fallback), `hasPolishWasmExports`, `parseEngineUrlFlags`, `resolveWasmBaseUrl`, `resolveSceneUrl`, `aiQualityTierToEnum`, `resolveAiBudgetPreset`, `resolveAiQualityTier`, and `createWorkerSoundUploader`.
- **`@gerry-engine/runtime/flags`**: Lightweight URL flag & base-path helpers (`parseEngineUrlFlags`, `resolveWasmBaseUrl`, `resolveSceneUrl`, including `?polish=`, `?governor=`, `?lockCull=`) designed to keep Mode A main-thread entry bundles minimal.
- **`@gerry-engine/runtime/look`**: Zero-Three, zero-DOM Look-Dev preset metadata (`LOOK_PRESET_NAMES`, `LOOK_DEV_PRESETS`, `resolveLookDev`, `clampSunElevationDeg`, `serializeLookDevToGSceneEnvironment`) re-exported from `@gerry-engine/renderer-webgpu/look`.
- **`@gerry-engine/runtime/bootstrap`**: `bootstrapEngine()` — automatically chooses Mode A or Mode B, lazy-loads `./runtime-core` only in Mode B, unpacks `.gscnb` containers via `./scene-bundle` (with prototype-pollution & `align16` hardening), auto-selects `gerry_audio_dsp.lite.wasm` (`profile: 'lite'`) when `quality === 'mobile-balanced'` (falling back to `gerry_audio_dsp.wasm`), ratchets `ge_vram_canary` on boot OOM, and lazy-loads `./inspector` only when `?inspector=1` / `inspector: true`.
- **`@gerry-engine/runtime/inspector`**: Opt-in `EngineInspectorController` (`window.__GERRY_INSPECTOR__` + `BroadcastChannel('gerry-inspector')`) exposing live `snapshot()`, `subscribe()`, `requestMetrics()` (`frameP50Ms`/`P95`/`P99`, `gpuP95Ms`, `hitchCount`, `totalDrawCalls`, `polish*`), `requestNavSnapshot()`, `requestAiSnapshot()`, `requestWorldStateHash()`, Look-Dev (`setLook()`, `applyLookPreset()`, `getLook()`), `setGtaoEnabled()`, `setNavDebug()`, `setDebugDraw()`, `setCollisionDebug()`, `setBusGain()`, `setPaused()`, `toggleHud()`, and `executeInspectQuery()`.
- **`@gerry-engine/runtime/bugreport`**: `buildBugReportV1()`, `redactBugReportString()`, and `redactPayloadValue()` producing schema-valid `gerry.bugreport/1` diagnostic bundles (capturing ABI v4 handshake/layout hash, Wasm SHA-256, `SimDiagnosticsSnapshot`, Polish telemetry, GPU device-lost & CSP events, and replayable `gerry.trace/1` ticks including paused `stepTicks()`).
- **`@gerry-engine/runtime/errors`**: ABI v4 handshake guards (`assertSimAbiCompatible`, `assertSimInitStatus`, `assertTraceAbiCompatible`, `decodeSimDiagnostics`, `formatAbiLayoutHashHex`) and structured `GerrySdkError` diagnostics.

## Determinism & State Hashing

- `readWorldStateHash(timeoutMs?)` on `EngineRuntimeCore` and `EngineBootstrapHandle` returns the deterministic 64-bit simulation state digest (`sim_state_hash_hi` / `sim_state_hash_lo`) consistently across both Mode A worker IPC and Mode B main thread.

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
