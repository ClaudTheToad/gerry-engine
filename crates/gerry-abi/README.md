# `gerry-abi`

Byte-exact `#![no_std]` cross-layer binary ABI contracts for **Gerry Engine** (`v0.6.6`, ABI `0x0004_0000`).

Every struct is `#[repr(C)]` with explicit cache-line or SIMD alignment, verified at compile time and unit-test time via `core::mem::size_of`, `align_of`, and `offset_of!`. `crates/xtask` uses these definitions to auto-generate `@gerry-engine/abi` (`packages/abi/src/index.ts`), `packages/audio-host/src/abi.generated.ts`, and `packages/cli/src/abi-constants.generated.mjs` with zero byte drift between Rust and TypeScript.

## Included Contracts

- **Handshake, Capabilities & Diagnostics**: `GERRY_ABI_VERSION` (`0x0004_0000`), `GERRY_ABI_LAYOUT_HASH` (`FNV-1a-64` validated on `WorldConfig`), `SimDiagnostics` (`64 B`, `FEATURE_DIAGNOSTICS = 13`), `SIM_CAP_*`, `SIM_ERR_*`, and `SimFeatureTableEntry` (`32 B`, `FEATURE_*` IDs `1..=15`: `Game`, `Collision`, `Anim`, `Nav`, `Slice`, `Hero`, `Ai`, `DebugDraw`, `PhysicsQuery`, `Hierarchy`, `RenderEntityMeta`, `Polish`, `Diagnostics`, `AiFlight`, `PolishCmdRing`).
- **Input (`64 B`, 64B-aligned)**: `InputFrameState`, `InputAction`, `GamepadAxis`, and bitfield flags.
- **Render (`128 B` header + `16 B` buckets + `32 B` instances)**: `RenderFrameHeader` (`RENDER_FRAME_MAGIC = "GNE4"`, frame epoch, sim tick, entity/awake counts, state hash, camera FOV/aspect/near, cull stats), `RenderBucketDescriptor` (`bucket_id`, `lod_tier`, packed `mesh_and_material`), `RenderInstanceRecord`, `FEATURE_RENDER_ENTITY_META` (`11`), `RenderAnimHeader` (`64 B`), `RenderAnimRecord` (`16 B`), and `RenderHeroTable` (`2,112 B`).
- **Physics Queries & Hierarchy**: `PhysicsQueryBuffer` (`49,216 B`, `256` × `64 B` requests / `512` × `64 B` hits), `StaticBoxColliderDesc` (`32 B`), `JointPayload` (`24 B`), `HierarchyInfo` (`64 B`), `BODY_CONFIG_FLAG_*`, and `PARENT_FLAG_*`.
- **Polish (`gerry-polish`)**: `PolishSnapshot` (`512 B`, `align(64)`), `PolishCmdRingBuffer` (`2,064 B`, `128` × `16 B` `PolishResidencyCmd`), `PolishBucketLodSpec`, `PolishGovernorCfgPayload`, and `PolishCullPolicyPayload`.
- **Navigation & AI**: `NavInfo` (`64 B`), `NavStats`, `AiBudgetConfig`, `AiInfo`, `AiStats`, `AiFlightRecord`, `DebugDrawBuffer`, and `GAME_OP_AI_*` / `GAME_EVENT_AI_*`.
- **Audio DSP SPSC (`66,048 B` / `4,224 B`)**: `DSP_ABI_VERSION` (`0x0004_0000`), `DSP_ABI_LAYOUT_HASH`, `AudioSpscRingBuffer` (`128 B`-isolated `SpscHostControlLine` + `32`-slot `voice_ended_ring_packed` + v4 telemetry `stolen_voices_count`, `overrun_count`, `limiter_gr_q16`, `dsp_dropped_packets`, `reverb_active_flag`), `AudioTransferBatchBuffer`, `AudioCommandPacket` (`32 B`, `Q2.14` gain & `Q4.12` pitch), `AudioVoiceExtPayload` (`AUDIO_OP_SET_VOICE_EXT = 9`), `AudioBusId` (`Master = 5`), and `AUDIO_CAP_*`.

## License

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
