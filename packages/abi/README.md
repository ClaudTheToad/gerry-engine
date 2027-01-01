# `@gerry-engine/abi`

Auto-generated zero-drift binary ABI definitions shared between Gerry Engine Rust Wasm crates (`crates/gerry-abi`, verified by `offset_of!` and `xtask codegen-abi --check`) and TypeScript packages (`v0.6.6`, ABI `0x0004_0000`).

## Highlights

- `GERRY_ABI_VERSION` & `DSP_ABI_VERSION` (`0x0004_0000`), `GERRY_ABI_LAYOUT_HASH` (`0x3d14821f1eb9d17c`), `SimFeatureId` discovery table (`1..15`, incl. `RenderEntityMeta`, `Polish`, `Diagnostics`, `AiFlight`, `PolishCmdRing`), `InputFrameState` (`64 B`), `RenderFrameHeader` (`128 B` `"GNE4"`), `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B`), `PhysicsQueryBuffer` (`49,216 B`), `HierarchyInfo` (`64 B`), `SimDiagnostics` (`64 B`), `PolishSnapshot` (`512 B`), `PolishCmdRingBuffer` (`2,064 B`), `AudioSpscRingBuffer` (`66,048 B` w/ `128 B` `SpscHostControlLine` + `Q2.14` / `Q4.12` fixed-point helpers `packAudioGainQ2_14` / `packAudioPitchQ4_12`), `AudioTransferBatchBuffer` (`4,224 B`), `NavInfo`/`NavStats`, `AiInfo`/`AiStats`/`AiFlightRecord`, and `DebugDrawBuffer`.
- Runtime SIMD capability probes: `supportsWasmSimd128()` and `supportsWasmRelaxedSimd()`.
- Monorepo Wasm output directory (`wasm/`): `gerry_sim_simd128.wasm`, `gerry_sim_relaxed.wasm`, `gerry_sim_2d_simd128.wasm`, `gerry_sim_2d_relaxed.wasm`, `gerry_audio_dsp.wasm`, and `gerry_audio_dsp.lite.wasm`.

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
