# `@gerry-engine/abi`

Auto-generated zero-drift binary ABI definitions shared between Gerry Engine Rust Wasm crates (`crates/gerry-abi`, verified by `offset_of!` and `xtask codegen-abi --check`) and TypeScript packages (`v0.6.1`).

## Highlights

- `GERRY_ABI_VERSION` & `DSP_ABI_VERSION` (`0x0003_0000`), `SimFeatureId` discovery table, `InputFrameState` (`64 B`), `RenderFrameHeader` (`64 B`), `RenderInstanceRecord` (`32 B`), `PhysicsQueryBuffer` (`36,928 B`), `AudioSpscRingBuffer` (`66,048 B`), `AudioTransferBatchBuffer` (`4,224 B`), `NavInfo`/`NavStats`, `AiInfo`/`AiStats`/`AiFlightRecord`, and `DebugDrawBuffer`.
- Runtime SIMD capability probes: `supportsWasmSimd128()` and `supportsWasmRelaxedSimd()`.
- Monorepo Wasm output directory (`wasm/`): `gerry_sim_simd128.wasm`, `gerry_sim_relaxed.wasm`, `gerry_sim_2d_simd128.wasm`, `gerry_sim_2d_relaxed.wasm`, `gerry_audio_dsp.wasm`, and `gerry_audio_dsp.lite.wasm`.

Licensed under `CC-BY-4.0` ([Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/)). See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
