# `gerry-abi`

Byte-exact `#![no_std]` cross-layer binary ABI contracts for **Gerry Engine** (`v0.6.1`, ABI `0x0003_0000`).

Every struct is `#[repr(C)]` with explicit cache-line or SIMD alignment, verified at compile time and unit-test time via `core::mem::size_of`, `align_of`, and `offset_of!`. `crates/xtask` uses these definitions to auto-generate `@gerry-engine/abi` (`packages/abi/src/index.ts`) and `packages/audio-host/src/abi.generated.ts` with zero byte drift between Rust and TypeScript.

## Included Contracts

- **Feature Discovery**: `SimFeatureTableEntry` (`16 B`) & `FEATURE_*` IDs (`Game`, `Collision`, `Anim`, `Nav`, `Slice`, `Hero`, `Ai`, `DebugDraw`, `PhysicsQuery`, `Hierarchy`).
- **Input (`64 B`, 64B-aligned)**: `InputFrameState`, `InputAction`, `GamepadAxis`, and bitfield flags.
- **Render (`64 B` header + `32 B` instances)**: `RenderFrameHeader`, `RenderBucketDescriptor` (`16 B`), `RenderInstanceRecord` (`32 B`), `RenderAnimHeader`, `RenderAnimRecord`, and `RenderHeroTable`.
- **Physics Queries & Hierarchy**: `PhysicsQueryBuffer` (`36,928 B`, `256` requests / `512` hits), `StaticBoxColliderDesc`, `JointPayload`, `BODY_CONFIG_FLAG_*`, and `PARENT_FLAG_*`.
- **Navigation & AI**: `NavInfo`, `NavStats`, `AiBudgetConfig`, `AiInfo`, `AiStats`, `AiFlightRecord`, `DebugDrawBuffer`, and `GAME_OP_AI_*` / `GAME_EVENT_AI_*`.
- **Audio DSP SPSC (`66,048 B` / `4,224 B`)**: `AudioSpscRingBuffer` (128B-isolated `SpscHostControlLine` + `32`-slot `voice_ended_ring_packed`), `AudioTransferBatchBuffer`, `AudioCommandPacket` (`32 B`), `AudioBusId` (`Master = 5`), and `AUDIO_OP_*`.

## License

Licensed under `CC-BY-4.0` ([Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/)). See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
