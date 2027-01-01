import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIO_BUS_COUNT,
  AUDIO_BUS_MASTER,
  AUDIO_CAP_ABI_LAYOUT_HASH,
  AUDIO_CAP_FDN_REVERB8,
  AUDIO_CAP_FDN_SILENCE_FASTPATH,
  AUDIO_CAP_GAIN_Q2_14,
  AUDIO_CAP_PITCH_Q4_12,
  AUDIO_CAP_SIMD128,
  AUDIO_CAP_TELEMETRY_V4,
  AUDIO_CAP_VOICE_EXT,
  AUDIO_COMMAND_PACKET_BYTES,
  AUDIO_FMT_IMA_ADPCM,
  AUDIO_FMT_PCM_F32,
  AUDIO_FMT_PCM_I16,
  AUDIO_GAIN_Q2_14_ONE,
  AUDIO_HOST_FLAG_SUSPENDED,
  AUDIO_OP_SET_VOICE_EXT,
  AUDIO_PACKET_BYTE_OFFSETS,
  AUDIO_PARAM_DIST_MAX_M,
  AUDIO_PARAM_DIST_MODEL,
  AUDIO_PARAM_DIST_REF_M,
  AUDIO_PARAM_DIST_ROLLOFF,
  AUDIO_PARAM_DUCK_ATTACK_MS,
  AUDIO_PARAM_DUCK_CARVE_DB,
  AUDIO_PARAM_DUCK_DEPTH_DB,
  AUDIO_PARAM_DUCK_RELEASE_MS,
  AUDIO_PARAM_REVERB_DAMPING,
  AUDIO_PARAM_REVERB_PRE_DELAY_MS,
  AUDIO_PARAM_REVERB_RETURN_GAIN,
  AUDIO_PARAM_REVERB_RT60_DC,
  AUDIO_PARAM_REVERB_RT60_HF,
  AUDIO_PITCH_Q4_12_ONE,
  AUDIO_SPSC_ALIGN,
  AUDIO_SPSC_BYTE_OFFSETS,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_HEADER_BYTES,
  AUDIO_SPSC_HOST_FLAGS_OFFSET,
  AUDIO_SPSC_HOST_FLAGS_U32_INDEX,
  AUDIO_SPSC_MAGIC,
  AUDIO_SPSC_MASK,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_SPSC_U32_INDEX,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_HEADER_BYTES,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_TRANSFER_POOL_BUFFERS,
  AUDIO_WASM_MEMORY_BYTES,
  AUDIO_WASM_MEMORY_PAGES,
  AudioBusId,
  AudioOpcode,
  AudioParamId,
  AudioReverbPreset,
  AudioSampleFormat,
  COHORT_ARCHETYPE_ALIGN,
  COHORT_ARCHETYPE_BYTES,
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  COHORT_FLAG_ANIMATED,
  COHORT_FLAG_NO_SHADOW,
  DSP_ABI_LAYOUT_HASH,
  DSP_ABI_LAYOUT_HASH_HI,
  DSP_ABI_LAYOUT_HASH_LO,
  DSP_ABI_VERSION,
  DSP_ABI_VERSION_MAJOR,
  DSP_ABI_VERSION_MINOR,
  DYNAMIC_SHAPE_SPEC_ALIGN,
  DYNAMIC_SHAPE_SPEC_BYTES,
  DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS,
  DynamicShapeKind,
  GAME_CMD_CAPACITY,
  GAME_CMD_MAGIC,
  GAME_COMMAND_ALIGN,
  GAME_COMMAND_BUFFER_ALIGN,
  GAME_COMMAND_BUFFER_BYTES,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BUFFER_HEADER_ALIGN,
  GAME_COMMAND_BUFFER_HEADER_BYTES,
  GAME_COMMAND_BYTES,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_COMMAND_U32_WORDS,
  GAME_EVENT_BUFFER_ALIGN,
  GAME_EVENT_BUFFER_BYTES,
  GAME_EVENT_BUFFER_BYTE_OFFSETS,
  GAME_EVENT_BUFFER_HEADER_ALIGN,
  GAME_EVENT_BUFFER_HEADER_BYTES,
  GAME_EVENT_ALIGN,
  GAME_EVENT_BYTES,
  GAME_EVENT_BYTE_OFFSETS,
  GAME_EVENT_CAPACITY,
  GAME_EVENT_MAGIC,
  GAME_EVENT_RANGE_ANIM_MAX,
  GAME_EVENT_RANGE_ANIM_MIN,
  GAME_EVENT_RANGE_API_MAX,
  GAME_EVENT_RANGE_API_MIN,
  GAME_EVENT_RANGE_SLICE_MAX,
  GAME_EVENT_RANGE_SLICE_MIN,
  GAME_EVENT_U32_WORDS,
  GAME_MAX_COHORTS,
  GAME_MAX_DYNAMIC_SHAPES,
  GAME_NONE_ENTITY,
  GAME_OP_RANGE_API_MAX,
  GAME_OP_RANGE_API_MIN,
  GAME_OP_RANGE_NAV_MAX,
  GAME_OP_RANGE_NAV_MIN,
  GAME_OP_RANGE_SCENE_MAX,
  GAME_OP_RANGE_SCENE_MIN,
  GAME_OP_RANGE_SLICE_MAX,
  GAME_OP_RANGE_SLICE_MIN,
  GAME_UI_SLOTS,
  GAME_UI_STATE_BUFFER_ALIGN,
  GAME_UI_STATE_BUFFER_BYTES,
  GAME_UI_STATE_BUFFER_BYTE_OFFSETS,
  GAME_UI_STATE_MAGIC,
  GCOL_BOX_ALIGN,
  GCOL_BOX_BYTES,
  GCOL_BOX_BYTE_OFFSETS,
  GCOL_FLAG_DETERMINISTIC_COOK,
  GCOL_FLAG_DIM2,
  GCOL_FLAG_HAS_GRID_RESERVED,
  GCOL_FLAG_QUANT_POS_RESERVED,
  GCOL_HEADER_ALIGN,
  GCOL_HEADER_BYTES,
  GCOL_HEADER_BYTE_OFFSETS,
  GCOL_HEADER_STRUCT_BYTES,
  GCOL_MAGIC,
  GCOL_MATERIAL_ALIGN,
  GCOL_MATERIAL_BYTES,
  GCOL_MATERIAL_BYTE_OFFSETS,
  GCOL_MAT_FLAG_ENCLOSURE_WALL,
  GCOL_MAX_BLOB_BYTES,
  GCOL_MAX_HULL_VERTS,
  GCOL_MAX_MATERIALS,
  GCOL_MAX_SECTIONS,
  GCOL_MAX_SHAPES,
  GCOL_MAX_TRIS,
  GCOL_MAX_TRIS_MOBILE,
  GCOL_NO_BOX_REF,
  GCOL_SECTION_ENTRY_ALIGN,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SECTION_ENTRY_BYTE_OFFSETS,
  GCOL_SHAPE_ALIGN,
  GCOL_SHAPE_BYTES,
  GCOL_SHAPE_BYTE_OFFSETS,
  GCOL_SHAPE_FLAG_ACOUSTIC,
  GCOL_SHAPE_FLAG_AXIS_ALIGNED,
  GCOL_SHAPE_FLAG_CLOSED,
  GCOL_SHAPE_FLAG_ONE_WAY,
  GCOL_SHAPE_FLAG_PHYS,
  GCOL_SHAPE_FLAG_SENSOR,
  GCOL_SHAPE_FLAG_SMOOTH,
  GCOL_SHAPE_FLAG_START_DISABLED,
  GCOL_SHAPE_FLAG_THIN_SHELL,
  GCOL_SHAPE_FLAG_TOGGLEABLE,
  GCOL_VERSION_MAJOR,
  GCOL_VERSION_MINOR,
  GERRY_ABI_LAYOUT_HASH,
  GERRY_ABI_LAYOUT_HASH_HEX,
  GERRY_ABI_LAYOUT_HASH_HI,
  GERRY_ABI_LAYOUT_HASH_LO,
  GERRY_ABI_VERSION,
  GERRY_ABI_VERSION_MAJOR,
  GERRY_ABI_VERSION_MINOR,
  HIERARCHY_ABI_VERSION,
  HIERARCHY_INFO_ALIGN,
  HIERARCHY_INFO_BYTES,
  HIERARCHY_INFO_BYTE_OFFSETS,
  HIERARCHY_INFO_MAGIC,
  GameEventKind,
  GameOpcode,
  GameWorldMode,
  GcolSectionTag,
  GcolShapeKind,
  GcolStatus,
  INPUT_BYTE_OFFSETS,
  INPUT_FRAME_STATE_ALIGN,
  INPUT_FRAME_STATE_BYTES,
  INPUT_I32_INDEX,
  INPUT_U64_INDEX,
  NAV_AT_GOAL,
  NAV_DIR_E,
  NAV_DIR_N,
  NAV_DIR_NE,
  NAV_DIR_NW,
  NAV_DIR_S,
  NAV_DIR_SE,
  NAV_DIR_SW,
  NAV_DIR_W,
  NAV_GOAL_FLAG_MULTI,
  NAV_GOAL_FLAG_REGION_LIMIT,
  NAV_GOAL_FLAG_STATIC,
  NAV_INFO_ALIGN,
  NAV_INFO_BYTES,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_MAGIC,
  NAV_MAX_CELLS,
  NAV_MAX_SLOTS,
  NAV_STATS_ALIGN,
  NAV_STATS_BYTES,
  NAV_STATS_BYTE_OFFSETS,
  NAV_UNREACHED,
  NAV_WALL,
  NavDebugLayer,
  NavSampleStatus,
  RENDER_ANIM_HEADER_ALIGN,
  RENDER_ANIM_HEADER_BYTES,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_MAGIC,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_ALIGN,
  RENDER_ANIM_RECORD_BYTES,
  RENDER_ANIM_RECORD_BYTE_OFFSETS,
  RENDER_ANIM_RECORD_FLOATS,
  RENDER_BUCKET_BYTE_OFFSETS,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_ENTITY_META_EPOCH_SHIFT,
  RENDER_ENTITY_META_INDEX_MASK,
  RENDER_ENTITY_META_MAX_ENTRIES,
  RENDER_FRAME_FLAG_CULL_LOCKED,
  RENDER_FRAME_FLAG_DETERMINISTIC,
  RENDER_FRAME_FLAG_DIM2,
  RENDER_FRAME_FLAG_HASH_VALID,
  RENDER_FRAME_FLAG_POLISH_ACTIVE,
  RENDER_FRAME_FLAG_RELAXED_SIMD,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_HERO_MAX_COUNT,
  RENDER_HERO_RECORD_ALIGN,
  RENDER_HERO_RECORD_BYTES,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_TABLE_ALIGN,
  RENDER_HERO_TABLE_BYTES,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_MAGIC,
  RENDER_INSTANCE_BYTE_OFFSETS,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_INSTANCES,
  RENDER_META_ABI_VERSION,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
  SCENE_INFO_ALIGN,
  SCENE_INFO_BYTES,
  SCENE_INFO_BYTE_OFFSETS,
  SIM_CAP_AUDIO_OCCLUSION,
  SIM_CAP_DETERMINISTIC,
  SIM_CAP_POLISH,
  SIM_CAP_RELAXED_SIMD,
  SIM_CAP_SIMD128,
  SIM_CAP_SLICE,
  SIM_CAP_WASM32,
  SIM_DIAGNOSTICS_ABI_VERSION,
  SIM_DIAGNOSTICS_ALIGN,
  SIM_DIAGNOSTICS_BYTES,
  SIM_DIAGNOSTICS_BYTE_OFFSETS,
  SIM_DIAGNOSTICS_MAGIC,
  SIM_ERR_ABI_VERSION,
  SIM_ERR_BAD_MAGIC,
  SIM_ERR_INVALID_CAPACITY,
  SIM_ERR_INVALID_PTR,
  SIM_ERR_LAYOUT_HASH,
  SIM_ERR_OOM,
  SIM_ERR_STRUCT_BYTES,
  SIM_FEATURE_FLAG_ACTIVE,
  SIM_FEATURE_FLAG_ON_DEMAND,
  SIM_FEATURE_FLAG_READ_ONLY,
  SIM_FEATURE_TABLE_ENTRY_ALIGN,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_MAX_ENTRIES,
  SIM_STATUS_OK,
  SIM_WASM_MEMORY_BYTES,
  SIM_WASM_MEMORY_PAGES,
  SLICE_FLAG_BOSS_ENRAGED,
  SLICE_FLAG_BOSS_VULNERABLE,
  SLICE_FLAG_DOOR_OPEN,
  SLICE_FLAG_DOOR_OPENING,
  SLICE_FLAG_PLAYER_INVULN,
  SLICE_STATE_HEADER_ALIGN,
  SLICE_STATE_HEADER_BYTES,
  SLICE_STATE_HEADER_BYTE_OFFSETS,
  SLICE_STATE_MAGIC,
  SPAWN_FLAG_COLLISION_EVENTS,
  SPAWN_FLAG_RENDERABLE,
  SPAWN_FLAG_SLEEPING,
  SPAWN_FLAG_TIER_B,
  STATIC_BOX_CAPACITY,
  STATIC_BOX_COLLIDER_BYTE_OFFSETS,
  STATIC_BOX_COLLIDER_DESC_ALIGN,
  STATIC_BOX_COLLIDER_DESC_FLOATS,
  STATIC_BOX_COLLIDER_DESC_SIZE,
  STATIC_MAT_COVER,
  STATIC_MAT_DOOR,
  STATIC_MAT_FLOOR,
  STATIC_MAT_HALL,
  STATIC_MAT_OCCLUSION_WALL,
  STATIC_MAT_PILLAR,
  STATIC_SCENE_BOX_COUNT,
  SlicePhase,
  SimFeatureId,
  WASM_SIMD128_PROBE_BYTES,
  WORLD_BUILD_TABLES_ALIGN,
  WORLD_BUILD_TABLES_BYTES,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_ALIGN,
  WORLD_CONFIG_BYTES,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_MAGIC,
  WORLD_FLAG_BUILTIN_FIRE,
  WORLD_FLAG_BUILTIN_HORDE,
  WORLD_FLAG_BUILTIN_PLAYER,
  WORLD_FLAG_BUILTIN_SLICE,
  WORLD_FLAG_DEBUG_DRAW_ENABLED,
  WORLD_FLAG_DETERMINISTIC,
  WORLD_FLAG_NAV_ENABLED,
  WORLD_FLAG_POLISH_ENABLED,
  WORLD_FLAG_STRESS_DEMO,
  WORLD_FLAG_STRICT_ABI_HASH,
  POLISH_ABI_VERSION,
  POLISH_BUCKET_LOD_SPEC_BYTES,
  POLISH_CMD_RING_BUFFER_ALIGN,
  POLISH_CMD_RING_BUFFER_BYTE_OFFSETS,
  POLISH_CMD_RING_BUFFER_BYTES,
  POLISH_CMD_RING_HEADER_BYTES,
  POLISH_CMD_RING_MAGIC,
  POLISH_CULL_POLICY_PAYLOAD_BYTES,
  POLISH_GOVERNOR_CFG_PAYLOAD_BYTES,
  POLISH_MAGIC,
  POLISH_MAX_BUCKET_SPECS,
  POLISH_MAX_RESIDENCY_CMDS,
  POLISH_MAX_TELEMETRY_FRAMES,
  POLISH_Q8_ONE,
  POLISH_RESIDENCY_CMD_ALIGN,
  POLISH_RESIDENCY_CMD_BYTE_OFFSETS,
  POLISH_RESIDENCY_CMD_BYTES,
  POLISH_SNAPSHOT_ALIGN,
  POLISH_SNAPSHOT_BYTE_OFFSETS,
  POLISH_SNAPSHOT_BYTES,
  PolishBootPhase,
  PolishBoundKind,
  PolishCompileStage,
  PolishGovernorMode,
  PolishResidencyOp,
  GAME_OP_RANGE_POLISH_MAX,
  GAME_OP_RANGE_POLISH_MIN,
  createInputBufferViews,
  decodeQ24_8,
  decodeSnorm16,
  encodeQ24_8,
  encodeSnorm16,
  isAudioFlagLooping,
  isAudioFlagSpatial3d,
  packAudioBusAndFlags,
  packAudioGainQ2_14,
  packAudioPitchQ4_12,
  packI16PairLE,
  supportsWasmRelaxedSimd,
  supportsWasmSimd128,
  unpackAudioBusId,
  unpackAudioGainQ2_14,
  unpackAudioPitchQ4_12,
  unpackAudioPriorityTier,
  AI_ABI_VERSION,
  AI_BUDGET_CONFIG_ALIGN,
  AI_BUDGET_CONFIG_BYTES,
  AI_BUDGET_CONFIG_BYTE_OFFSETS,
  AI_BUDGET_PRESETS,
  AI_COMMAND_BYTE_OFFSETS,
  AI_DEBUG_MAGIC,
  AI_FLIGHT_RECORD_BYTES,
  AI_FLIGHT_RECORD_BYTE_OFFSETS,
  AI_INFO_BYTES,
  AI_INFO_BYTE_OFFSETS,
  AI_INFO_MAGIC,
  AI_MAX_ARCHETYPES,
  AI_MAX_FACTIONS,
  AI_STATS_BYTES,
  AI_STATS_BYTE_OFFSETS,
  AiBrainKind,
  AiLodTier,
  AiQualityTier,
  COHORT_AI_FACTION_MASK,
  COHORT_ARCHETYPE_AI_WORD_BYTE_OFFSET,
  DEBUG_DRAW_BUFFER_BYTES,
  DEBUG_DRAW_BUFFER_HEADER_BYTES,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_MAX_PRIMITIVES,
  DEBUG_DRAW_PRIMITIVE_ALIGN,
  DEBUG_DRAW_PRIMITIVE_BYTES,
  DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS,
  DEBUG_MASK_ALL,
  GAME_EVENT_RANGE_AI_MAX,
  GAME_EVENT_RANGE_AI_MIN,
  GAME_OP_RANGE_AI_MAX,
  GAME_OP_RANGE_AI_MIN,
  NAV_INFO_FLAG_QUEUE_DROPPED,
  NAV_INFO_FLAG_RING_OVERFLOW,
  NAV_INFO_FLAG_SLOT_BUILDING_MASK,
  NAV_INFO_FLAG_SLOT_READY_MASK,
  NAV_INFO_FLAG_TILED_CACHE,
  NAV_INFO_FLAG_UNREACHABLE_GOAL,
  NAV_MAX_DYNAMIC_GOALS,
  NAV_STATS_EXT_BYTE_OFFSETS,
  WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS,
  WORLD_FLAG_AI_ENABLED,
  WORLD_FLAG_HIERARCHY_ENABLED,
  packAiAgentWord,
  packCohortAiWord,
  packCollisionGroups,
  AUDIO_PARAM_BUS_LPF_AMBIENCE,
  AUDIO_PARAM_BUS_LPF_COMBAT,
  AUDIO_PARAM_BUS_LPF_CRITICAL,
  AUDIO_PARAM_BUS_LPF_DIALOGUE,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_BUS_LPF_MUSIC,
  AUDIO_VOICE_ENDED_RING_CAPACITY,
  AUDIO_VOICE_ENDED_RING_MASK,
  BODY_CONFIG_FLAG_APPLY_DAMPING,
  BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE,
  BODY_CONFIG_FLAG_APPLY_GROUPS,
  BODY_CONFIG_FLAG_CCD,
  BODY_CONFIG_FLAG_DYNAMIC,
  BODY_CONFIG_FLAG_KINEMATIC_POS,
  BODY_CONFIG_FLAG_KINEMATIC_VEL,
  BODY_CONFIG_FLAG_LOCK_ROT_X,
  BODY_CONFIG_FLAG_LOCK_ROT_Y,
  BODY_CONFIG_FLAG_LOCK_ROT_Z,
  BODY_CONFIG_FLAG_LOCK_TRANS_Y,
  BODY_CONFIG_FLAG_SENSOR,
  BODY_CONFIG_FLAG_WAKE,
  JOINT_FLAG_BREAKABLE,
  JOINT_FLAG_CONTACTS_ENABLED,
  JOINT_FLAG_LIMITS_ENABLED,
  JOINT_FLAG_MOTOR_ENABLED,
  JOINT_FLAG_WAKE_BODIES,
  JOINT_FLAG_WORLD_ANCHOR,
  JointKind,
  PARENT_FLAG_INHERIT_ROT,
  PARENT_FLAG_INHERIT_SCALE,
  PARENT_FLAG_KEEP_WORLD_POSE,
  PHYSICS_QUERY_BUFFER_ALIGN,
  PHYSICS_QUERY_BUFFER_BYTES,
  PHYSICS_QUERY_BUFFER_BYTE_OFFSETS,
  PHYSICS_QUERY_HEADER_ALIGN,
  PHYSICS_QUERY_HEADER_BYTES,
  PHYSICS_QUERY_HEADER_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_ALIGN,
  PHYSICS_QUERY_HIT_BYTES,
  PHYSICS_QUERY_HIT_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_CAP,
  PHYSICS_QUERY_MAGIC,
  PHYSICS_QUERY_REQ_CAP,
  PHYSICS_QUERY_REQUEST_ALIGN,
  PHYSICS_QUERY_REQUEST_BYTES,
  PHYSICS_QUERY_REQUEST_BYTE_OFFSETS,
  PQ_FLAG_DYNAMIC_ONLY,
  PQ_FLAG_INCLUDE_SENSORS,
  PQ_FLAG_SOLID,
  PQ_FLAG_STATIC_ONLY,
  PQ_HIT_DYNAMIC,
  PQ_HIT_SENSOR,
  PQ_HIT_STARTED_INSIDE,
  PQ_HIT_STATIC,
  PQ_HIT_VALID,
  PhysicsQueryKind,
  SHAPE_FLAG_CCD,
  SHAPE_FLAG_KINEMATIC_POS,
  SHAPE_FLAG_KINEMATIC_VEL,
  SHAPE_FLAG_LOCK_ROT_X,
  SHAPE_FLAG_LOCK_ROT_Y,
  SHAPE_FLAG_LOCK_ROT_Z,
  SHAPE_FLAG_LOCK_TRANS_Y,
  SHAPE_FLAG_SENSOR,
} from '../src/index';

describe('Gate 0.1 — Cross-Layer Rust <-> TypeScript ABI Byte-Exact Parity', () => {
  it('matches InputFrameState 64-byte layout byte-for-byte', () => {
    expect(INPUT_FRAME_STATE_BYTES).toBe(64);
    expect(INPUT_FRAME_STATE_ALIGN).toBe(64);
    expect(INPUT_BYTE_OFFSETS).toEqual({
      buttonsHeld: 0,
      buttonsPressedLatch: 8,
      buttonsReleasedLatch: 16,
      timestampUs: 24,
      mouseDxAccum: 32,
      mouseDyAccum: 36,
      wheelAccum: 40,
      statusFlags: 44,
      gamepadAxesSnorm16: 48,
      frameEpoch: 60,
    });
    expect(INPUT_U64_INDEX).toEqual({
      buttonsHeld: 0,
      buttonsPressedLatch: 1,
      buttonsReleasedLatch: 2,
      timestampUs: 3,
    });
    expect(INPUT_I32_INDEX).toEqual({
      mouseDxAccum: 8,
      mouseDyAccum: 9,
      wheelAccum: 10,
      statusFlags: 11,
      gamepadAxesWord0: 12,
      gamepadAxesWord1: 13,
      gamepadAxesWord2: 14,
      frameEpoch: 15,
    });
  });

  it('matches RenderFrameHeader (128B), RenderBucketDescriptor (16B), and RenderInstanceRecord (32B)', () => {
    expect(RENDER_FRAME_MAGIC).toBe(0x34454e47);
    expect([
      RENDER_FRAME_FLAG_DIM2,
      RENDER_FRAME_FLAG_RELAXED_SIMD,
      RENDER_FRAME_FLAG_CULL_LOCKED,
      RENDER_FRAME_FLAG_POLISH_ACTIVE,
      RENDER_FRAME_FLAG_DETERMINISTIC,
      RENDER_FRAME_FLAG_HASH_VALID,
    ]).toEqual([1, 2, 4, 8, 16, 32]);
    expect(RENDER_MAX_INSTANCES).toBe(65_536);
    expect(RENDER_WEBGL2_TEX_WIDTH).toBe(2048);
    expect(RENDER_WEBGL2_TEX_HEIGHT).toBe(64);
    expect(SIM_WASM_MEMORY_PAGES).toBe(512);
    expect(SIM_WASM_MEMORY_BYTES).toBe(33_554_432);

    expect(RENDER_FRAME_HEADER_BYTES).toBe(128);
    expect(RENDER_HEADER_BYTE_OFFSETS).toEqual({
      magic: 0,
      abiVersion: 4,
      frameEpoch: 8,
      simTick: 12,
      visibleInstanceCount: 16,
      activeBucketCount: 20,
      totalEntityCount: 24,
      frameFlags: 28,
      instanceByteOffset: 32,
      bucketByteOffset: 36,
      entityMetaByteOffset: 40,
      interpAlpha: 44,
      cameraOriginAndFar: 48,
      cameraRotQuat: 64,
      stateHashLo: 80,
      stateHashHi: 84,
      cameraFovYRad: 88,
      cameraAspect: 92,
      cameraNear: 96,
      subpixelCulledCount: 100,
      cullDurationUsQ8: 104,
      physicsAwakeCount: 108,
    });

    expect(RENDER_BUCKET_DESCRIPTOR_BYTES).toBe(16);
    expect(RENDER_BUCKET_BYTE_OFFSETS).toEqual({
      bucketId: 0,
      lodTier: 2,
      flags: 3,
      firstInstance: 4,
      instanceCount: 8,
      meshAndMaterial: 12,
    });

    expect(RENDER_INSTANCE_RECORD_BYTES).toBe(32);
    expect(RENDER_INSTANCE_BYTE_OFFSETS).toEqual({
      posScale: 0,
      rotQuat: 16,
    });

    expect(STATIC_SCENE_BOX_COUNT).toBe(24);
    expect(STATIC_BOX_COLLIDER_DESC_SIZE).toBe(32);
    expect(STATIC_BOX_COLLIDER_DESC_ALIGN).toBe(16);
    expect(STATIC_BOX_COLLIDER_DESC_FLOATS).toBe(8);
    expect(STATIC_MAT_FLOOR).toBe(0);
    expect(STATIC_MAT_PILLAR).toBe(1);
    expect(STATIC_MAT_OCCLUSION_WALL).toBe(2);
    expect(STATIC_BOX_COLLIDER_BYTE_OFFSETS).toEqual({
      center: 0,
      halfExtents: 12,
      meta: 24,
    });
  });

  it('matches AudioSpscRingBuffer (66,048B), Mode B Transferable Pool (4 x 4,224B), and AudioCommandPacket (32B)', () => {
    expect(AUDIO_SPSC_MAGIC).toBe(0x41554431);
    expect(AUDIO_SPSC_CAPACITY).toBe(2048);
    expect(AUDIO_SPSC_MASK).toBe(2047);
    expect(AUDIO_VOICE_ENDED_RING_CAPACITY).toBe(32);
    expect(AUDIO_VOICE_ENDED_RING_MASK).toBe(31);
    expect(AUDIO_SPSC_HEADER_BYTES).toBe(512);
    expect(AUDIO_SPSC_TOTAL_BYTES).toBe(66_048);
    expect(AUDIO_SPSC_ALIGN).toBe(128);
    expect(AUDIO_HOST_FLAG_SUSPENDED).toBe(1);
    expect(AUDIO_SPSC_HOST_FLAGS_OFFSET).toBe(384);
    expect(AUDIO_SPSC_HOST_FLAGS_U32_INDEX).toBe(96);
    expect(AUDIO_WASM_MEMORY_PAGES).toBe(1024);
    expect(AUDIO_WASM_MEMORY_BYTES).toBe(67_108_864);

    expect(AUDIO_BUS_COUNT).toBe(5);
    expect(AUDIO_BUS_MASTER).toBe(5);
    expect(AudioBusId.Master).toBe(5);

    expect(DSP_ABI_VERSION_MAJOR).toBe(4);
    expect(DSP_ABI_VERSION_MINOR).toBe(0);
    expect(DSP_ABI_VERSION).toBe(0x0004_0000);
    expect(DSP_ABI_LAYOUT_HASH).toBe(
      (BigInt(DSP_ABI_LAYOUT_HASH_HI) << 32n) | BigInt(DSP_ABI_LAYOUT_HASH_LO),
    );
    expect(AUDIO_GAIN_Q2_14_ONE).toBe(16_384);
    expect(AUDIO_PITCH_Q4_12_ONE).toBe(4_096);
    expect(AUDIO_OP_SET_VOICE_EXT).toBe(9);
    expect([
      AUDIO_CAP_FDN_REVERB8,
      AUDIO_CAP_FDN_SILENCE_FASTPATH,
      AUDIO_CAP_GAIN_Q2_14,
      AUDIO_CAP_PITCH_Q4_12,
      AUDIO_CAP_VOICE_EXT,
      AUDIO_CAP_TELEMETRY_V4,
      AUDIO_CAP_SIMD128,
      AUDIO_CAP_ABI_LAYOUT_HASH,
    ]).toEqual([1, 2, 4, 8, 16, 32, 64, 128]);
    expect(AudioReverbPreset).toEqual({
      Default: 0,
      SmallRoom: 1,
      MediumHall: 2,
      LargeCathedral: 3,
      OutdoorSlap: 4,
    });

    expect(AUDIO_SPSC_BYTE_OFFSETS).toEqual({
      producerLine: 0,
      head: 0,
      capacityMask: 4,
      magic: 8,
      droppedPackets: 12,
      dspAbiVersion: 16,
      layoutHashLo: 20,
      layoutHashHi: 24,
      sampleRateHz: 28,
      appleL2Guard: 64,
      consumerLine: 128,
      tail: 128,
      telemetryLine: 192,
      activeVoices: 192,
      quantumUsQ8: 196,
      peakLBits: 200,
      peakRBits: 204,
      underrunCount: 208,
      streamRefillMask: 212,
      voiceEndedSeq: 216,
      lastEndedVoiceId: 220,
      voiceEndedRingPacked: 224,
      stolenVoicesCount: 288,
      overrunCount: 292,
      limiterGrQ16: 296,
      dspDroppedPackets: 300,
      reverbActiveFlag: 304,
      appleL2GuardConsumer: 320,
      hostControlLine: 384,
      hostFlags: 384,
      slots: 512,
    });
    expect(AUDIO_SPSC_U32_INDEX).toEqual({
      head: 0,
      capacityMask: 1,
      magic: 2,
      droppedPackets: 3,
      dspAbiVersion: 4,
      layoutHashLo: 5,
      layoutHashHi: 6,
      sampleRateHz: 7,
      tail: 32,
      activeVoices: 48,
      quantumUsQ8: 49,
      peakLBits: 50,
      peakRBits: 51,
      underrunCount: 52,
      streamRefillMask: 53,
      voiceEndedSeq: 54,
      lastEndedVoiceId: 55,
      voiceEndedRingPackedBase: 56,
      stolenVoicesCount: 72,
      overrunCount: 73,
      limiterGrQ16: 74,
      dspDroppedPackets: 75,
      reverbActiveFlag: 76,
      hostFlags: 96,
      slotsBase: 128,
    });

    expect(AUDIO_TRANSFER_POOL_BUFFERS).toBe(4);
    expect(AUDIO_TRANSFER_BATCH_CAPACITY).toBe(128);
    expect(AUDIO_TRANSFER_BATCH_HEADER_BYTES).toBe(128);
    expect(AUDIO_TRANSFER_BATCH_TOTAL_BYTES).toBe(4_224);
    expect(AUDIO_TRANSFER_BATCH_BYTE_OFFSETS).toEqual({
      packetCount: 0,
      magic: 4,
      simTick: 8,
      flags: 12,
      activeVoices: 16,
      quantumUsQ8: 20,
      peakLBits: 24,
      peakRBits: 28,
      underrunCount: 32,
      streamRefillMask: 36,
      voiceEndedSeq: 40,
      lastEndedVoiceId: 44,
      voiceEndedRingPacked: 48,
      stolenVoicesCount: 112,
      overrunCount: 116,
      limiterGrQ16: 120,
      dspDroppedPackets: 124,
      packets: 128,
    });

    expect(AUDIO_COMMAND_PACKET_BYTES).toBe(32);
    expect(AudioOpcode.CommitAsset).toBe(7);
    expect(AudioOpcode.SetParam).toBe(8);
    expect(AudioOpcode.SetVoiceExt).toBe(9);
    expect(AUDIO_PARAM_REVERB_RT60_DC).toBe(0);
    expect(AUDIO_PARAM_REVERB_RT60_HF).toBe(1);
    expect(AUDIO_PARAM_REVERB_DAMPING).toBe(2);
    expect(AUDIO_PARAM_REVERB_RETURN_GAIN).toBe(3);
    expect(AUDIO_PARAM_REVERB_PRE_DELAY_MS).toBe(4);
    expect(AUDIO_PARAM_DUCK_DEPTH_DB).toBe(5);
    expect(AUDIO_PARAM_DUCK_ATTACK_MS).toBe(6);
    expect(AUDIO_PARAM_DUCK_RELEASE_MS).toBe(7);
    expect(AUDIO_PARAM_DUCK_CARVE_DB).toBe(8);
    expect(AUDIO_PARAM_DIST_REF_M).toBe(9);
    expect(AUDIO_PARAM_DIST_MAX_M).toBe(10);
    expect(AUDIO_PARAM_DIST_ROLLOFF).toBe(11);
    expect(AUDIO_PARAM_DIST_MODEL).toBe(12);
    expect(AUDIO_PARAM_BUS_LPF_HZ_BASE).toBe(16);
    expect(AUDIO_PARAM_BUS_LPF_DIALOGUE).toBe(16);
    expect(AUDIO_PARAM_BUS_LPF_CRITICAL).toBe(17);
    expect(AUDIO_PARAM_BUS_LPF_COMBAT).toBe(18);
    expect(AUDIO_PARAM_BUS_LPF_MUSIC).toBe(19);
    expect(AUDIO_PARAM_BUS_LPF_AMBIENCE).toBe(20);
    expect(AudioParamId.ReverbRt60Dc).toBe(0);
    expect(AudioParamId.DistModel).toBe(12);
    expect(AudioParamId.BusLpfDialogue).toBe(16);
    expect(AudioParamId.BusLpfAmbience).toBe(20);
    expect(AUDIO_FMT_PCM_F32).toBe(0);
    expect(AUDIO_FMT_PCM_I16).toBe(1);
    expect(AUDIO_FMT_IMA_ADPCM).toBe(2);
    expect(AudioSampleFormat).toEqual({ PcmF32: 0, PcmI16: 1, ImaAdpcm: 2 });
    expect(AUDIO_PACKET_BYTE_OFFSETS.opcode).toBe(0);
    expect(AUDIO_PACKET_BYTE_OFFSETS.payload).toBe(8);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14).toBe(20);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ4_12).toBe(22);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16).toBe(30);
    expect(AUDIO_PACKET_BYTE_OFFSETS.commitEncodingAndChannels).toBe(28);
    expect(AUDIO_PACKET_BYTE_OFFSETS.paramId).toBe(8);
    expect(AUDIO_PACKET_BYTE_OFFSETS.paramFlags).toBe(10);
    expect(AUDIO_PACKET_BYTE_OFFSETS.paramValueF32).toBe(12);
    expect(AUDIO_PACKET_BYTE_OFFSETS.paramSmoothMs).toBe(16);
    expect(AUDIO_PACKET_BYTE_OFFSETS.paramValueU32).toBe(20);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtStartOffsetFrames).toBe(8);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtFlags).toBe(12);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtReverbPreset).toBe(14);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeOuterGainUnorm8).toBe(15);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtVelCmS).toBe(16);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeInnerCosSnorm16).toBe(22);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeDirSnorm16).toBe(24);
    expect(AUDIO_PACKET_BYTE_OFFSETS.voiceExtConeOuterCosSnorm16).toBe(30);
    expect(packAudioGainQ2_14(1.0)).toBe(16_384);
    expect(unpackAudioGainQ2_14(16_384)).toBe(1);
    expect(packAudioPitchQ4_12(1.0)).toBe(4_096);
    expect(unpackAudioPitchQ4_12(4_096)).toBe(1);
    const packed = packAudioBusAndFlags(2, 3, true, true);
    expect(packed).toBe(0xda);
    expect(unpackAudioBusId(packed)).toBe(2);
    expect(unpackAudioPriorityTier(packed)).toBe(3);
    expect(isAudioFlagLooping(packed)).toBe(true);
    expect(isAudioFlagSpatial3d(packed)).toBe(true);
    const packedOneShotNonSpatial = packAudioBusAndFlags(AudioBusId.Master, 5, false, false);
    expect(unpackAudioBusId(packedOneShotNonSpatial)).toBe(AudioBusId.Master);
    expect(unpackAudioPriorityTier(packedOneShotNonSpatial)).toBe(5);
    expect(isAudioFlagLooping(packedOneShotNonSpatial)).toBe(false);
    expect(isAudioFlagSpatial3d(packedOneShotNonSpatial)).toBe(false);
  });

  it('encodes Q24.8 fixed-point (saturated), SNORM16 pairs, rejects invalid offsets, and validates Wasm relaxed-simd probe cleanly', () => {
    expect(decodeQ24_8(encodeQ24_8(1.5))).toBe(1.5);
    expect(decodeQ24_8(encodeQ24_8(-12.25))).toBe(-12.25);
    expect(encodeQ24_8(1e12)).toBe(2147483647);
    expect(encodeQ24_8(-1e12)).toBe(-2147483648);
    expect(encodeQ24_8(Number.NaN)).toBe(0);
    expect(decodeSnorm16(Number.NaN)).toBe(0);
    expect(decodeSnorm16(Number.POSITIVE_INFINITY)).toBe(0);
    expect(decodeSnorm16(Number.NEGATIVE_INFINITY)).toBe(0);

    const buf = new ArrayBuffer(128);
    expect(() => createInputBufferViews(buf, -64)).toThrow(RangeError);
    expect(() => createInputBufferViews(buf, 4)).toThrow(RangeError);
    expect(() => createInputBufferViews(buf, 8)).toThrow(RangeError);
    expect(() => createInputBufferViews(buf, Number.NaN)).toThrow(RangeError);
    const aligned64 = createInputBufferViews(buf, 64);
    expect(aligned64.byteOffset).toBe(64);
    const views = createInputBufferViews(buf);
    views.i32[INPUT_I32_INDEX.gamepadAxesWord0] = packI16PairLE(
      encodeSnorm16(-1.0),
      encodeSnorm16(0.5),
    );
    expect(views.i16[24]).toBe(-32767);
    expect(decodeSnorm16(views.i16[25]!)).toBeCloseTo(0.5, 4);

    expect(WASM_SIMD128_PROBE_BYTES.byteLength).toBe(43);
    expect(supportsWasmSimd128()).toBe(true);
    expect(supportsWasmRelaxedSimd()).toBe(true);
  });

  it('instantiates zero-glue gerry_sim_simd128.wasm (32 MiB) & gerry_audio_dsp.wasm (64 MiB) with {} imports', async (ctx) => {
    const wasmDir = resolve(import.meta.dirname, '../wasm');
    const simPath = resolve(wasmDir, 'gerry_sim_simd128.wasm');
    const dspPath = resolve(wasmDir, 'gerry_audio_dsp.wasm');
    const requireBins =
      process.env.CI === 'true' ||
      process.env.XTASK_REQUIRE_WASM_BINARIES === '1' ||
      process.env.GERRY_REQUIRE_WASM_BINARIES === '1';
    if (!existsSync(simPath) || !existsSync(dspPath)) {
      if (requireBins) {
        throw new Error(
          `Missing Wasm binaries in ${wasmDir}. Run 'pnpm build:wasm' first.`,
        );
      }
      ctx.skip('Wasm binaries not present before build:wasm');
      return;
    }
    const simBytes = readFileSync(simPath);
    const dspBytes = readFileSync(dspPath);

    const simInst = (await WebAssembly.instantiate(simBytes, {})).instance;
    const dspInst = (await WebAssembly.instantiate(dspBytes, {})).instance;

    const simExports = simInst.exports as {
      memory: WebAssembly.Memory;
      sim_abi_version: () => number;
      sim_abi_layout_hash_lo: () => number;
      sim_abi_layout_hash_hi: () => number;
      sim_build_caps: () => number;
      sim_diagnostics_ptr: () => number;
      sim_feature_table_ptr: () => number;
      sim_feature_table_len: () => number;
      sim_init: () => void;
      sim_input_state_ptr: () => number;
      sim_render_header_ptr: () => number;
      sim_step: (dt: number) => number;
    };
    const dspExports = dspInst.exports as {
      memory: WebAssembly.Memory;
      dsp_abi_version: () => number;
      dsp_init: (sr: number) => void;
      dsp_inbox_ptr: () => number;
      dsp_telemetry_ptr: () => number;
      dsp_process_quantum: (count: number) => void;
    };

    expect(simExports.memory.buffer.byteLength).toBe(SIM_WASM_MEMORY_BYTES);
    expect(dspExports.memory.buffer.byteLength).toBe(AUDIO_WASM_MEMORY_BYTES);
    expect(simExports.sim_abi_version() >>> 0).toBe(GERRY_ABI_VERSION);
    expect(simExports.sim_abi_layout_hash_lo() >>> 0).toBe(GERRY_ABI_LAYOUT_HASH_LO);
    expect(simExports.sim_abi_layout_hash_hi() >>> 0).toBe(GERRY_ABI_LAYOUT_HASH_HI);
    const diagPtr = simExports.sim_diagnostics_ptr();
    expect(diagPtr % SIM_DIAGNOSTICS_ALIGN).toBe(0);
    const diagDv = new DataView(simExports.memory.buffer, diagPtr, SIM_DIAGNOSTICS_BYTES);
    expect(diagDv.getUint32(SIM_DIAGNOSTICS_BYTE_OFFSETS.magic, true)).toBe(SIM_DIAGNOSTICS_MAGIC);
    expect(diagDv.getUint32(SIM_DIAGNOSTICS_BYTE_OFFSETS.abiVersion, true)).toBe(GERRY_ABI_VERSION);
    expect(diagDv.getUint32(SIM_DIAGNOSTICS_BYTE_OFFSETS.buildCaps, true)).toBe(
      simExports.sim_build_caps() >>> 0,
    );
    expect(simExports.sim_feature_table_ptr() % 16).toBe(0);
    expect(simExports.sim_feature_table_len()).toBeGreaterThan(0);
    expect(dspExports.dsp_abi_version() >>> 0).toBe(DSP_ABI_VERSION);

    simExports.sim_init();
    const hdrOffset = simExports.sim_render_header_ptr();
    const hdrU32 = new Uint32Array(simExports.memory.buffer, hdrOffset, 32);
    expect(hdrU32[0]).toBe(RENDER_FRAME_MAGIC);
    expect(hdrU32[1]).toBe(GERRY_ABI_VERSION);
    const visCount = (hdrU32[4] ?? 0) >>> 0;
    expect(visCount).toBeGreaterThan(0);

    const ftPtr = simExports.sim_feature_table_ptr();
    const ftLen = simExports.sim_feature_table_len();
    expect(ftLen).toBeGreaterThan(0);
    const ftDv = new DataView(
      simExports.memory.buffer,
      ftPtr,
      ftLen * SIM_FEATURE_TABLE_ENTRY_BYTES,
    );
    let metaEntry: { version: number; ptr: number; len: number } | null = null;
    for (let i = 0; i < ftLen; i += 1) {
      const base = i * SIM_FEATURE_TABLE_ENTRY_BYTES;
      const fid = ftDv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId, true);
      if (fid === SimFeatureId.RenderEntityMeta) {
        metaEntry = {
          version: ftDv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version, true),
          ptr: ftDv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, true),
          len: ftDv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, true),
        };
        break;
      }
    }
    expect(metaEntry).not.toBeNull();
    expect(metaEntry!.version).toBe(RENDER_META_ABI_VERSION);
    expect(metaEntry!.ptr % 64).toBe(0);
    expect(metaEntry!.len).toBe(RENDER_ENTITY_META_MAX_ENTRIES * 4);
    const metaU32 = new Uint32Array(
      simExports.memory.buffer,
      metaEntry!.ptr,
      RENDER_ENTITY_META_MAX_ENTRIES,
    );
    for (let i = 0; i < Math.min(visCount, 64); i += 1) {
      const word = (metaU32[i] ?? 0) >>> 0;
      const entityIdx = word & RENDER_ENTITY_META_INDEX_MASK;
      const poseEpoch = (word >>> RENDER_ENTITY_META_EPOCH_SHIFT) & 0xffff;
      expect(entityIdx).toBeLessThan(51_200);
      expect(poseEpoch).toBeGreaterThanOrEqual(1);
    }

    const inputOffset = simExports.sim_input_state_ptr();
    expect(inputOffset % 64).toBe(0);

    dspExports.dsp_init(48_000);
    expect(dspExports.dsp_inbox_ptr() % 32).toBe(0);
    expect(dspExports.dsp_telemetry_ptr() % 64).toBe(0);
    dspExports.dsp_process_quantum(0);
  });

  it('matches unified v0.4 ABI version, layout hash, SimDiagnostics, HierarchyInfo, and SimFeatureTableEntry layout', () => {
    expect(GERRY_ABI_VERSION_MAJOR).toBe(4);
    expect(GERRY_ABI_VERSION_MINOR).toBe(0);
    expect(GERRY_ABI_VERSION).toBe(0x0004_0000);
    expect(GERRY_ABI_LAYOUT_HASH).toBe(
      ((BigInt(GERRY_ABI_LAYOUT_HASH_HI) << 32n) | BigInt(GERRY_ABI_LAYOUT_HASH_LO)),
    );
    expect(GERRY_ABI_LAYOUT_HASH_HEX).toBe(
      `0x${GERRY_ABI_LAYOUT_HASH.toString(16).padStart(16, '0')}`,
    );
    expect(HIERARCHY_ABI_VERSION).toBe(0x0001_0000);
    expect(SIM_DIAGNOSTICS_ABI_VERSION).toBe(0x0001_0000);
    expect(HIERARCHY_INFO_MAGIC).toBe(0x3145_4948);
    expect(SIM_DIAGNOSTICS_MAGIC).toBe(0x4149_4447);
    expect([
      SIM_STATUS_OK,
      SIM_ERR_BAD_MAGIC,
      SIM_ERR_ABI_VERSION,
      SIM_ERR_STRUCT_BYTES,
      SIM_ERR_LAYOUT_HASH,
      SIM_ERR_INVALID_CAPACITY,
      SIM_ERR_OOM,
      SIM_ERR_INVALID_PTR,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect([
      SIM_CAP_SIMD128,
      SIM_CAP_RELAXED_SIMD,
      SIM_CAP_DETERMINISTIC,
      SIM_CAP_SLICE,
      SIM_CAP_WASM32,
      SIM_CAP_POLISH,
      SIM_CAP_AUDIO_OCCLUSION,
    ]).toEqual([1, 2, 4, 8, 16, 32, 64]);
    expect([SIM_FEATURE_FLAG_ACTIVE, SIM_FEATURE_FLAG_ON_DEMAND, SIM_FEATURE_FLAG_READ_ONLY]).toEqual([
      1, 2, 4,
    ]);
    expect(SimFeatureId).toEqual({
      Game: 1,
      Collision: 2,
      Anim: 3,
      Nav: 4,
      Slice: 5,
      Hero: 6,
      Ai: 7,
      DebugDraw: 8,
      PhysicsQuery: 9,
      Hierarchy: 10,
      RenderEntityMeta: 11,
      Polish: 12,
      Diagnostics: 13,
      AiFlight: 14,
      PolishCmdRing: 15,
    });
    expect(SimFeatureId.Polish).toBe(12);
    expect(POLISH_ABI_VERSION).toBe(0x0001_0000);
    expect(POLISH_MAGIC).toBe(0x504f_4c49);
    expect(POLISH_CMD_RING_MAGIC).toBe(0x5043_4d44);
    expect(POLISH_SNAPSHOT_BYTES).toBe(512);
    expect(POLISH_SNAPSHOT_ALIGN).toBe(64);
    expect(POLISH_RESIDENCY_CMD_BYTES).toBe(16);
    expect(POLISH_RESIDENCY_CMD_ALIGN).toBe(16);
    expect(POLISH_CMD_RING_HEADER_BYTES).toBe(16);
    expect(POLISH_CMD_RING_BUFFER_BYTES).toBe(2064);
    expect(POLISH_CMD_RING_BUFFER_ALIGN).toBe(16);
    expect(POLISH_MAX_RESIDENCY_CMDS).toBe(128);
    expect(POLISH_MAX_TELEMETRY_FRAMES).toBe(256);
    expect(POLISH_MAX_BUCKET_SPECS).toBe(256);
    expect(POLISH_Q8_ONE).toBe(256);
    expect(POLISH_BUCKET_LOD_SPEC_BYTES).toBe(24);
    expect(POLISH_GOVERNOR_CFG_PAYLOAD_BYTES).toBe(24);
    expect(POLISH_CULL_POLICY_PAYLOAD_BYTES).toBe(24);
    expect(POLISH_SNAPSHOT_BYTE_OFFSETS.simP95Us).toBe(100);
    expect(POLISH_SNAPSHOT_BYTE_OFFSETS.encodeP95Us).toBe(104);
    expect(POLISH_SNAPSHOT_BYTE_OFFSETS.postRebuildMissCount).toBe(108);
    expect(POLISH_SNAPSHOT_BYTE_OFFSETS.bucketLodTier).toBe(256);
    expect(POLISH_RESIDENCY_CMD_BYTE_OFFSETS).toEqual({
      assetId: 0,
      op: 4,
      targetTier: 5,
      flags: 6,
      estBytes: 8,
      priorityQ16: 12,
    });
    expect(POLISH_CMD_RING_BUFFER_BYTE_OFFSETS).toEqual({
      header: 0,
      cmds: 16,
    });
    expect(PolishBootPhase).toEqual({
      Idle: 0,
      Bootstrap: 1,
      WasmDevice: 2,
      SceneDecode: 3,
      PreInstantiate: 4,
      PipelineWarmup: 5,
      Ready: 6,
    });
    expect(PolishCompileStage).toEqual({
      Canvas2D: 0,
      MeshLoad: 1,
      SurfaceAdd: 2,
      RuntimeDrawMiss: 3,
      AsyncSpec: 4,
    });
    expect(PolishBoundKind).toEqual({
      Balanced: 0,
      Gpu: 1,
      Cpu: 2,
    });
    expect(PolishResidencyOp).toEqual({
      None: 0,
      Load: 1,
      UpgradeLod: 2,
      DowngradeLod: 3,
      Evict: 4,
      RetireDispose: 5,
    });
    expect(PolishGovernorMode).toEqual({
      Off: 0,
      AutoMobileOnly: 1,
      AutoAll: 2,
    });
    expect(RENDER_META_ABI_VERSION).toBe(0x0001_0000);
    expect(RENDER_ENTITY_META_INDEX_MASK).toBe(0x0000_ffff);
    expect(RENDER_ENTITY_META_EPOCH_SHIFT).toBe(16);
    expect(RENDER_ENTITY_META_MAX_ENTRIES).toBe(RENDER_MAX_INSTANCES);
    expect(SIM_FEATURE_TABLE_MAX_ENTRIES).toBe(32);
    expect(SIM_FEATURE_TABLE_ENTRY_BYTES).toBe(32);
    expect(SIM_FEATURE_TABLE_ENTRY_ALIGN).toBe(16);
    expect(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS).toEqual({
      featureId: 0,
      version: 4,
      ptr: 8,
      len: 12,
      flags: 16,
      stride: 20,
      capacity: 24,
      reserved: 28,
    });
    expect(HIERARCHY_INFO_BYTES).toBe(64);
    expect(HIERARCHY_INFO_ALIGN).toBe(64);
    expect(HIERARCHY_INFO_BYTE_OFFSETS).toEqual({
      magic: 0,
      version: 4,
      flags: 8,
      maxEntities: 12,
      attachedCount: 16,
      maxDepth: 20,
      cycleRejects: 24,
      orphanCleanups: 28,
      lastPropagateUsQ8: 32,
    });
    expect(SIM_DIAGNOSTICS_BYTES).toBe(64);
    expect(SIM_DIAGNOSTICS_ALIGN).toBe(64);
    expect(SIM_DIAGNOSTICS_BYTE_OFFSETS).toEqual({
      magic: 0,
      abiVersion: 4,
      lastStatusCode: 8,
      oomSubsystemMask: 12,
      heapUsedBytes: 16,
      heapLimitBytes: 20,
      droppedCommands: 24,
      invalidFfiCalls: 28,
      buildCaps: 32,
      layoutHashLo: 36,
      layoutHashHi: 40,
    });
  });

  it('matches v0.2 Gameplay ABI (GameCommand, GameEvent, WorldConfig, BuildTables, UI State)', () => {
    expect(GAME_CMD_MAGIC).toBe(0x444d_4347);
    expect(GAME_EVENT_MAGIC).toBe(0x5456_4547);
    expect(GAME_UI_STATE_MAGIC).toBe(0x5349_5547);
    expect(GAME_CMD_CAPACITY).toBe(1024);
    expect(GAME_EVENT_CAPACITY).toBe(512);
    expect(GAME_MAX_DYNAMIC_SHAPES).toBe(64);
    expect(GAME_MAX_COHORTS).toBe(64);
    expect(GAME_UI_SLOTS).toBe(64);
    expect(GAME_NONE_ENTITY).toBe(0xffff_ffff);

    expect(GameWorldMode).toEqual({ Stress: 0, Empty: 1, Slice: 2, Horde: 3 });
    expect(WORLD_FLAG_STRESS_DEMO).toBe(0x0000_0001);
    expect(WORLD_FLAG_BUILTIN_PLAYER).toBe(0x0000_0002);
    expect(WORLD_FLAG_BUILTIN_FIRE).toBe(0x0000_0004);
    expect(WORLD_FLAG_BUILTIN_SLICE).toBe(0x0000_0008);
    expect(WORLD_FLAG_BUILTIN_HORDE).toBe(0x0000_0010);
    expect(WORLD_FLAG_NAV_ENABLED).toBe(0x0000_0020);
    expect(WORLD_FLAG_POLISH_ENABLED).toBe(0x100);
    expect(SPAWN_FLAG_RENDERABLE).toBe(0x0001);
    expect(SPAWN_FLAG_COLLISION_EVENTS).toBe(0x0002);
    expect(SPAWN_FLAG_SLEEPING).toBe(0x0004);
    expect(SPAWN_FLAG_TIER_B).toBe(0x0008);
    expect(DynamicShapeKind).toEqual({ Sphere: 0, Box: 1, Capsule: 2, Cylinder: 3 });
    expect(COHORT_FLAG_ANIMATED).toBe(0x0000_0001);
    expect(COHORT_FLAG_NO_SHADOW).toBe(0x0000_0002);

    expect([GAME_OP_RANGE_API_MIN, GAME_OP_RANGE_API_MAX]).toEqual([0, 63]);
    expect([GAME_OP_RANGE_SLICE_MIN, GAME_OP_RANGE_SLICE_MAX]).toEqual([64, 127]);
    expect([GAME_OP_RANGE_NAV_MIN, GAME_OP_RANGE_NAV_MAX]).toEqual([128, 191]);
    expect([GAME_OP_RANGE_SCENE_MIN, GAME_OP_RANGE_SCENE_MAX]).toEqual([192, 223]);
    expect([GAME_OP_RANGE_POLISH_MIN, GAME_OP_RANGE_POLISH_MAX]).toEqual([224, 239]);
    expect([
      GameOpcode.PolishSetBucketLodSpec,
      GameOpcode.PolishSetGovernorCfg,
      GameOpcode.PolishSetCullPolicy,
      GameOpcode.PolishLockCull,
    ]).toEqual([224, 225, 226, 227]);
    expect(GameOpcode.SpawnBody).toBe(1);
    expect(GameOpcode.SetGravity).toBe(13);
    expect(GameOpcode.SliceBreachDoor).toBe(64);
    expect(GameOpcode.NavConfigure).toBe(128);
    expect(GameOpcode.SceneGroupSet).toBe(192);

    expect([GAME_EVENT_RANGE_API_MIN, GAME_EVENT_RANGE_API_MAX]).toEqual([1, 63]);
    expect([GAME_EVENT_RANGE_SLICE_MIN, GAME_EVENT_RANGE_SLICE_MAX]).toEqual([64, 127]);
    expect([GAME_EVENT_RANGE_ANIM_MIN, GAME_EVENT_RANGE_ANIM_MAX]).toEqual([128, 159]);
    expect(GameEventKind.CollisionStart).toBe(1);
    expect(GameEventKind.SliceDoorOpen).toBe(64);
    expect(GameEventKind.AnimClipMarker).toBe(128);

    expect(GAME_COMMAND_BYTES).toBe(32);
    expect(GAME_COMMAND_ALIGN).toBe(32);
    expect(GAME_COMMAND_U32_WORDS).toBe(8);
    expect(GAME_COMMAND_BYTE_OFFSETS).toEqual({
      opcode: 0,
      flags: 1,
      aux16: 2,
      target: 4,
      payload: 8,
      spawnPos: 8,
      spawnScale: 20,
      spawnTags: 24,
      spawnCohortBucket: 28,
      spawnPhysMaterial: 29,
      spawnFlags: 30,
      vec3V: 8,
      vec3P: 20,
      posePos: 8,
      poseQuatSnorm16: 20,
      soundPos: 8,
      soundGainUnorm16: 20,
      soundPitchQ8_8: 22,
      soundDurationTicks: 24,
      soundFadeMs: 26,
      soundAttachEntity: 28,
      flagsSetMask: 8,
      flagsClearMask: 12,
      navCoords: 8,
      navArg0: 24,
      navArg1: 28,
      jointEntityB: 8,
      jointAnchorA: 12,
      jointAxisSnorm16: 24,
      jointFlags: 30,
    });

    expect(GAME_COMMAND_BUFFER_HEADER_BYTES).toBe(64);
    expect(GAME_COMMAND_BUFFER_HEADER_ALIGN).toBe(64);
    expect(GAME_COMMAND_BUFFER_BYTES).toBe(32_832);
    expect(GAME_COMMAND_BUFFER_ALIGN).toBe(64);
    expect(GAME_COMMAND_BUFFER_BYTE_OFFSETS).toEqual({
      magic: 0,
      abiVersion: 4,
      capacity: 8,
      count: 12,
      dropped: 16,
      appliedTotal: 20,
      frameEpoch: 24,
      frameDtBits: 28,
      slots: 64,
    });

    expect(GAME_EVENT_BYTES).toBe(32);
    expect(GAME_EVENT_ALIGN).toBe(32);
    expect(GAME_EVENT_U32_WORDS).toBe(8);
    expect(GAME_EVENT_BYTE_OFFSETS).toEqual({
      kind: 0,
      flags: 1,
      aux16: 2,
      a: 4,
      b: 8,
      pos: 12,
      magnitude: 24,
      tick: 28,
    });

    expect(GAME_EVENT_BUFFER_HEADER_BYTES).toBe(64);
    expect(GAME_EVENT_BUFFER_HEADER_ALIGN).toBe(64);
    expect(GAME_EVENT_BUFFER_BYTES).toBe(16_448);
    expect(GAME_EVENT_BUFFER_ALIGN).toBe(64);
    expect(GAME_EVENT_BUFFER_BYTE_OFFSETS).toEqual({
      magic: 0,
      abiVersion: 4,
      capacity: 8,
      count: 12,
      dropped: 16,
      frameEpoch: 20,
      slots: 64,
    });

    expect(WORLD_CONFIG_MAGIC).toBe(0x4643_5747);
    expect([
      WORLD_FLAG_DEBUG_DRAW_ENABLED,
      WORLD_FLAG_STRICT_ABI_HASH,
      WORLD_FLAG_DETERMINISTIC,
    ]).toEqual([0x200, 0x400, 0x800]);
    expect(WORLD_CONFIG_BYTES).toBe(256);
    expect(WORLD_CONFIG_ALIGN).toBe(64);
    expect(WORLD_CONFIG_BYTE_OFFSETS).toEqual({
      magic: 0,
      abiVersion: 4,
      structBytes: 8,
      layoutHashLo: 12,
      layoutHashHi: 16,
      mode: 20,
      flags: 24,
      bodyCapacity: 28,
      lightCapacity: 32,
      staticBoxCount: 36,
      dynamicShapeCount: 40,
      cohortCount: 44,
      seed: 48,
      fixedTickHz: 52,
      maxSubsteps: 54,
      solverIterations: 56,
      heapReserveMib: 58,
      debugDrawMask: 60,
      gravity: 64,
      cameraFovYRad: 76,
      cameraPos: 80,
      cameraAspect: 92,
      cameraQuat: 96,
      cameraNear: 112,
      cameraFar: 116,
      cameraFrustumPad: 120,
      worldBoundsHalfExtent: 124,
      aiBudget: 128,
      polishVramBudgetKib: 192,
      polishTargetFrameUs: 196,
      polishMaxInFlight: 200,
      polishGovernorMode: 202,
      polishFlags: 203,
      navCellSizeQ8: 204,
      navMaxGoals: 206,
      navFlags: 207,
      navGridW: 208,
      navGridH: 210,
      navOriginX: 212,
      navOriginZ: 216,
      difficulty: 220,
      animCohortFirst: 224,
      animCohortCount: 228,
      animChunkBase: 232,
      sceneHashLo: 236,
      sceneHashHi: 240,
    });

    expect(DYNAMIC_SHAPE_SPEC_BYTES).toBe(32);
    expect(DYNAMIC_SHAPE_SPEC_ALIGN).toBe(16);
    expect(DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS).toEqual({
      kind: 0,
      physMaterial: 1,
      cohortBucket: 2,
      flags: 3,
      halfExtents: 4,
      density: 16,
      friction: 20,
      restitution: 24,
      collisionGroups: 28,
    });

    expect(COHORT_ARCHETYPE_BYTES).toBe(32);
    expect(COHORT_ARCHETYPE_ALIGN).toBe(16);
    expect(COHORT_ARCHETYPE_BYTE_OFFSETS).toEqual({
      meshId: 0,
      materialId: 4,
      flags: 8,
      aiWord: 12,
      boundRadius: 16,
      lodPolicy: 20,
    });

    expect(WORLD_BUILD_TABLES_BYTES).toBe(4096);
    expect(WORLD_BUILD_TABLES_ALIGN).toBe(64);
    expect(WORLD_BUILD_TABLES_BYTE_OFFSETS).toEqual({
      shapes: 0,
      cohorts: 2048,
    });

    expect(GAME_UI_STATE_BUFFER_BYTES).toBe(256);
    expect(GAME_UI_STATE_BUFFER_ALIGN).toBe(64);
    expect(GAME_UI_STATE_BUFFER_BYTE_OFFSETS).toEqual({ slots: 0 });
  });

  it('matches v0.2 GCOL v1 Collision, Anim, Nav, and Slice State ABIs', () => {
    expect(GCOL_MAGIC).toBe(0x4c4f_4347);
    expect(GCOL_VERSION_MAJOR).toBe(1);
    expect(GCOL_VERSION_MINOR).toBe(0);
    expect(GCOL_HEADER_BYTES).toBe(64);
    expect(GCOL_MAX_BLOB_BYTES).toBe(4_194_304);
    expect(GCOL_MAX_SECTIONS).toBe(16);
    expect(GCOL_MAX_SHAPES).toBe(1024);
    expect(GCOL_MAX_TRIS).toBe(32_768);
    expect(GCOL_MAX_TRIS_MOBILE).toBe(16_384);
    expect(GCOL_MAX_HULL_VERTS).toBe(64);
    expect(GCOL_MAX_MATERIALS).toBe(64);
    expect(STATIC_BOX_CAPACITY).toBe(1024);
    expect(GCOL_NO_BOX_REF).toBe(0xffff_ffff);
    expect(STATIC_MAT_DOOR).toBe(3);
    expect(STATIC_MAT_COVER).toBe(4);
    expect(STATIC_MAT_HALL).toBe(5);
    expect(GcolSectionTag.Matl).toBe(0x4c54_414d);
    expect(GcolSectionTag.Shap).toBe(0x5041_4853);
    expect(GcolSectionTag.Boxs).toBe(0x5358_4f42);
    expect(GcolSectionTag.Vert).toBe(0x5452_4556);
    expect(GcolSectionTag.Indx).toBe(0x5844_4e49);
    expect(GcolSectionTag.Grid).toBe(0x4449_5247);
    expect(GCOL_FLAG_DIM2).toBe(0x0000_0001);
    expect(GCOL_FLAG_QUANT_POS_RESERVED).toBe(0x0000_0002);
    expect(GCOL_FLAG_HAS_GRID_RESERVED).toBe(0x0000_0004);
    expect(GCOL_FLAG_DETERMINISTIC_COOK).toBe(0x0000_0008);
    expect(GCOL_MAT_FLAG_ENCLOSURE_WALL).toBe(0x01);
    expect(GcolShapeKind).toEqual({
      Box: 0,
      Trimesh: 1,
      Hull: 2,
      Polyline2D: 3,
      ConvexPoly2D: 4,
      CylinderReserved: 5,
      SphereReserved: 6,
      CapsuleReserved: 7,
    });
    expect(GCOL_SHAPE_FLAG_PHYS).toBe(0x0001);
    expect(GCOL_SHAPE_FLAG_ACOUSTIC).toBe(0x0002);
    expect(GCOL_SHAPE_FLAG_SENSOR).toBe(0x0004);
    expect(GCOL_SHAPE_FLAG_TOGGLEABLE).toBe(0x0008);
    expect(GCOL_SHAPE_FLAG_START_DISABLED).toBe(0x0010);
    expect(GCOL_SHAPE_FLAG_THIN_SHELL).toBe(0x0020);
    expect(GCOL_SHAPE_FLAG_CLOSED).toBe(0x0040);
    expect(GCOL_SHAPE_FLAG_AXIS_ALIGNED).toBe(0x0080);
    expect(GCOL_SHAPE_FLAG_SMOOTH).toBe(0x0100);
    expect(GCOL_SHAPE_FLAG_ONE_WAY).toBe(0x0200);
    expect(GcolStatus.Ok).toBe(0);
    expect(GcolStatus.Oom).toBe(11);

    expect(GCOL_HEADER_STRUCT_BYTES).toBe(64);
    expect(GCOL_HEADER_ALIGN).toBe(8);
    expect(GCOL_HEADER_BYTE_OFFSETS).toEqual({
      magic: 0,
      versionMajor: 4,
      versionMinor: 6,
      flags: 8,
      sectionCount: 12,
      headerBytes: 14,
      totalBytes: 16,
      shapeCount: 20,
      worldAabbMin: 24,
      worldAabbMax: 36,
      payloadHash: 48,
      cookInfo: 56,
    });
    expect(GCOL_SECTION_ENTRY_BYTES).toBe(16);
    expect(GCOL_SECTION_ENTRY_ALIGN).toBe(4);
    expect(GCOL_SECTION_ENTRY_BYTE_OFFSETS).toEqual({ tag: 0, offset: 4, size: 8, count: 12 });
    expect(GCOL_MATERIAL_BYTES).toBe(16);
    expect(GCOL_MATERIAL_ALIGN).toBe(4);
    expect(GCOL_MATERIAL_BYTE_OFFSETS).toEqual({
      absorptionU16: 0,
      tauMm: 2,
      frictionU8: 4,
      restitutionU8: 5,
      surfaceClass: 6,
      matFlags: 7,
      nameHash: 8,
    });
    expect(GCOL_SHAPE_BYTES).toBe(64);
    expect(GCOL_SHAPE_ALIGN).toBe(4);
    expect(GCOL_SHAPE_BYTE_OFFSETS).toEqual({
      nameHash: 0,
      kind: 4,
      materialId: 5,
      flags: 6,
      groupId: 8,
      thicknessOverrideMm: 10,
      aabbMin: 16,
      aabbMax: 28,
      vertFirst: 40,
      vertCount: 44,
      idxFirst: 48,
      idxCount: 52,
      boxRef: 56,
    });
    expect(GCOL_BOX_BYTES).toBe(48);
    expect(GCOL_BOX_ALIGN).toBe(4);
    expect(GCOL_BOX_BYTE_OFFSETS).toEqual({
      center: 0,
      halfExtents: 12,
      quatXyzw: 24,
      angleRad: 40,
    });
    expect(SCENE_INFO_BYTES).toBe(32);
    expect(SCENE_INFO_ALIGN).toBe(16);
    expect(SCENE_INFO_BYTE_OFFSETS).toEqual({
      status: 0,
      shapeCount: 4,
      triCount: 8,
      hullCount: 12,
      boxCount: 14,
      heapEstBytes: 16,
      hashLo: 20,
      hashHi: 24,
      epoch: 28,
    });

    expect(RENDER_ANIM_MAGIC).toBe(0x4d4e_4133);
    expect(RENDER_HERO_TABLE_MAGIC).toBe(0x4f52_4833);
    expect(RENDER_ANIM_RECORD_FLOATS).toBe(4);
    expect(RENDER_ANIM_MAX_INSTANCES).toBe(40_960);
    expect(RENDER_HERO_MAX_COUNT).toBe(32);
    expect(RENDER_ANIM_RECORD_BYTES).toBe(16);
    expect(RENDER_ANIM_RECORD_ALIGN).toBe(16);
    expect(RENDER_ANIM_RECORD_BYTE_OFFSETS).toEqual({
      clipPhaseA: 0,
      clipBlendB: 4,
      variation: 8,
      fx: 12,
    });
    expect(RENDER_ANIM_HEADER_BYTES).toBe(64);
    expect(RENDER_ANIM_HEADER_ALIGN).toBe(64);
    expect(RENDER_ANIM_HEADER_BYTE_OFFSETS).toEqual({
      magic: 0,
      flags: 4,
      animBufByteOffset: 8,
      animFirstInstance: 12,
      animInstanceCount: 16,
      clipTableHash: 20,
      heroTableByteOffset: 24,
      heroCount: 28,
    });
    expect(RENDER_HERO_RECORD_BYTES).toBe(64);
    expect(RENDER_HERO_RECORD_ALIGN).toBe(16);
    expect(RENDER_HERO_RECORD_BYTE_OFFSETS).toEqual({
      posScale: 0,
      rotQuat: 16,
      anim: 32,
      entityId: 48,
      archetypeId: 52,
      flags: 56,
    });
    expect(RENDER_HERO_TABLE_BYTES).toBe(2112);
    expect(RENDER_HERO_TABLE_ALIGN).toBe(64);
    expect(RENDER_HERO_TABLE_BYTE_OFFSETS).toEqual({
      magic: 0,
      count: 4,
      maxHeroes: 8,
      heroes: 64,
    });

    expect(NAV_INFO_MAGIC).toBe(0x3156_414e);
    expect(NAV_MAX_CELLS).toBe(65_536);
    expect(NAV_MAX_SLOTS).toBe(4);
    expect([
      NAV_DIR_E,
      NAV_DIR_SE,
      NAV_DIR_S,
      NAV_DIR_SW,
      NAV_DIR_W,
      NAV_DIR_NW,
      NAV_DIR_N,
      NAV_DIR_NE,
      NAV_AT_GOAL,
      NAV_UNREACHED,
      NAV_WALL,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 254, 255]);
    expect([NAV_GOAL_FLAG_MULTI, NAV_GOAL_FLAG_REGION_LIMIT, NAV_GOAL_FLAG_STATIC]).toEqual([
      1, 2, 4,
    ]);
    expect(NavSampleStatus).toEqual({ Dir: 0, AtGoal: 1, Unreached: 2, Wall: 3 });
    expect(NavDebugLayer).toEqual({ Cost: 0, Flow: 1, Integ: 2, Overlay: 3 });
    expect(NAV_INFO_BYTES).toBe(64);
    expect(NAV_INFO_ALIGN).toBe(64);
    expect(NAV_INFO_BYTE_OFFSETS).toEqual({
      magic: 0,
      version: 4,
      originX: 8,
      originZ: 12,
      cellM: 16,
      w: 20,
      h: 24,
      slotsLive: 28,
      gridHashLo: 32,
      gridHashHi: 36,
      flags: 40,
      tileSize: 44,
      maxSlots: 48,
    });
    expect(NAV_STATS_BYTES).toBe(128);
    expect(NAV_STATS_ALIGN).toBe(64);
    expect(NAV_STATS_BYTE_OFFSETS).toEqual({
      cellsExpanded: 0,
      flowCells: 4,
      slicesPending: 8,
      nearAgents: 24,
      hashCandidates: 28,
      arenaPeakBytes: 32,
      tick: 36,
      ringOverflowDropped: 40,
      cmdQueueDropped: 44,
      tiledPortalSolves: 48,
      tiledTileSolves: 52,
      tiledCacheHits: 56,
      tiledDirtyTiles: 60,
      tiledActiveGoals: 64,
      islandCount: 68,
      avoidancePairsChecked: 72,
      lastAvoidUsQ8: 76,
    });

    expect(SLICE_STATE_MAGIC).toBe(0x4543_4c53);
    expect(SlicePhase).toEqual({
      Tutorial: 0,
      Corridor: 1,
      DoorBreach: 2,
      Wave1Curtain: 3,
      Wave2Rush: 4,
      BossWarden: 5,
      Win: 6,
      Lose: 7,
    });
    expect([
      SLICE_FLAG_DOOR_OPEN,
      SLICE_FLAG_DOOR_OPENING,
      SLICE_FLAG_PLAYER_INVULN,
      SLICE_FLAG_BOSS_VULNERABLE,
      SLICE_FLAG_BOSS_ENRAGED,
    ]).toEqual([1, 2, 4, 8, 16]);
    expect(SLICE_STATE_HEADER_BYTES).toBe(64);
    expect(SLICE_STATE_HEADER_ALIGN).toBe(64);
    expect(SLICE_STATE_HEADER_BYTE_OFFSETS).toEqual({
      magic: 0,
      tick: 4,
      phase: 8,
      hp: 12,
      hpMax: 16,
      score: 20,
      kills: 24,
      bulletsAlive: 28,
      wave: 32,
      bossHp: 36,
      bossHpMax: 40,
      pulseCdS: 44,
      dashCdS: 48,
      doorProgress: 52,
      flags: 56,
      enemiesAlive: 60,
    });
  });

  it('matches v0.4 AI director / debug-draw / nav telemetry ABI', () => {
    expect(GERRY_ABI_VERSION).toBe(0x0004_0000);
    expect(AI_ABI_VERSION).toBe(0x0001_0000);
    expect(AI_INFO_MAGIC).toBe(0x3149_4941);
    expect(AI_DEBUG_MAGIC).toBe(0x3147_4244);
    expect(WORLD_FLAG_AI_ENABLED).toBe(0x0000_0040);
    expect(AiQualityTier).toEqual({ Auto: 0, Mobile: 1, Balanced: 2, Desktop: 3, Ultra: 4 });
    expect(AiBrainKind).toEqual({ None: 0, CrowdFsm: 1, Fsm: 2, Utility: 3, BehaviorTree: 4 });
    expect(AiLodTier).toEqual({ Full: 0, Reduced: 1, Crowd: 2, Dormant: 3 });
    expect([AI_MAX_FACTIONS, AI_MAX_ARCHETYPES]).toEqual([64, 64]);

    // Domain ranges: NAV block unchanged (128..191) with nested AI sub-range; AI events 160..191.
    expect([GAME_OP_RANGE_NAV_MIN, GAME_OP_RANGE_NAV_MAX]).toEqual([128, 191]);
    expect([GAME_OP_RANGE_AI_MIN, GAME_OP_RANGE_AI_MAX]).toEqual([136, 159]);
    expect([GAME_EVENT_RANGE_AI_MIN, GAME_EVENT_RANGE_AI_MAX]).toEqual([160, 191]);
    expect(GameOpcode.SetAnimClip).toBe(14);
    expect([
      GameOpcode.AiConfigure,
      GameOpcode.AiAgentSet,
      GameOpcode.AiAgentRemove,
      GameOpcode.AiFactionRelation,
      GameOpcode.AiSetTarget,
      GameOpcode.AiMarkTargetable,
      GameOpcode.AiEmitNoise,
      GameOpcode.AiTacticalQuery,
      GameOpcode.AiSetDebugMask,
      GameOpcode.AiDefSet,
      GameOpcode.AiSetLodTier,
    ]).toEqual([136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146]);
    expect([
      GameEventKind.AiTargetAcquired,
      GameEventKind.AiTargetLost,
      GameEventKind.AiStateChanged,
      GameEventKind.AiAttackStarted,
      GameEventKind.AiDamaged,
      GameEventKind.AiKilled,
      GameEventKind.AiNoiseHeard,
      GameEventKind.AiTacticalResult,
    ]).toEqual([160, 161, 162, 163, 164, 165, 166, 167]);
    expect(AI_COMMAND_BYTE_OFFSETS).toEqual({ pos: 8, scalar: 20, arg0: 24, arg1: 28 });

    expect(WORLD_CONFIG_BYTES).toBe(256);
    expect(COHORT_ARCHETYPE_BYTES).toBe(32);
    expect(NAV_INFO_BYTES).toBe(64);
    expect(NAV_STATS_BYTES).toBe(128);
    expect(GAME_COMMAND_BYTES).toBe(32);
    expect(GAME_EVENT_BYTES).toBe(32);
    expect(WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS).toEqual({
      qualityTier: 128,
      aiThinkPerTick: 136,
      losRaysPerTick: 132,
      navSliceCells: 144,
      astarExpansionsPerTick: 140,
      avoidMaxNear: 148,
      avoidKCand: 152,
      aiMaxAgents: 156,
      noiseEventsPerTick: 160,
      attackTokens: 164,
      lodFullRadiusM: 168,
      lodReducedRadiusM: 172,
      lodCrowdRadiusM: 176,
      lodPeriodTicks: 180,
      aiDebugMask: 184,
    });
    expect(COHORT_ARCHETYPE_AI_WORD_BYTE_OFFSET).toBe(12);
    const cohortWord = packCohortAiWord(0x07, AiBrainKind.Utility, 63, 42, AiLodTier.Crowd);
    expect((cohortWord & COHORT_AI_FACTION_MASK) >>> 16).toBe(63);
    expect(cohortWord >>> 30).toBe(AiLodTier.Crowd);
    expect(packAiAgentWord(AiBrainKind.BehaviorTree, 17, AiLodTier.Reduced, 0x02)).toBe(
      (4 | (17 << 8) | (1 << 16) | (2 << 24)) >>> 0,
    );

    expect(AI_BUDGET_CONFIG_BYTES).toBe(64);
    expect(AI_BUDGET_CONFIG_ALIGN).toBe(16);
    expect(AI_BUDGET_CONFIG_BYTE_OFFSETS).toEqual({
      qualityTier: 0,
      losRaysPerTick: 4,
      aiThinkPerTick: 8,
      astarExpansionsPerTick: 12,
      navSliceCells: 16,
      avoidMaxNear: 20,
      avoidKCand: 24,
      maxAgents: 28,
      noiseEventsPerTick: 32,
      attackTokens: 36,
      lodFullRadiusM: 40,
      lodReducedRadiusM: 44,
      lodCrowdRadiusM: 48,
      lodPeriodTicks: 52,
      debugMask: 56,
    });
    expect(AI_BUDGET_PRESETS.Mobile.qualityTier).toBe(AiQualityTier.Mobile);
    expect(AI_BUDGET_PRESETS.Ultra.qualityTier).toBe(AiQualityTier.Ultra);
    expect(AI_BUDGET_PRESETS.Mobile.losRaysPerTick).toBeLessThan(
      AI_BUDGET_PRESETS.Ultra.losRaysPerTick,
    );
    expect(AI_BUDGET_PRESETS.Ultra.maxAgents).toBe(51_200);

    expect(AI_STATS_BYTES).toBe(64);
    expect(AI_STATS_BYTE_OFFSETS.lodCounts).toBe(32);
    expect(AI_STATS_BYTE_OFFSETS.flightRecordCursor).toBe(48);
    expect(AI_INFO_BYTES).toBe(160);
    expect(AI_INFO_BYTE_OFFSETS.budget).toBe(32);
    expect(AI_INFO_BYTE_OFFSETS.stats).toBe(96);

    expect(DEBUG_DRAW_MAX_PRIMITIVES).toBe(4096);
    expect(DEBUG_MASK_ALL).toBe(0x7ff);
    expect(DEBUG_DRAW_PRIMITIVE_BYTES).toBe(32);
    expect(DEBUG_DRAW_PRIMITIVE_ALIGN).toBe(16);
    expect(DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS).toEqual({
      kind: 0,
      flags: 1,
      category: 2,
      colorRgba8: 4,
      p0: 8,
      p1: 20,
    });
    expect(DEBUG_DRAW_BUFFER_HEADER_BYTES).toBe(64);
    expect(DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS).toEqual({
      magic: 0,
      version: 4,
      capacity: 8,
      count: 12,
      dropped: 16,
      categoryMask: 20,
      frameEpoch: 24,
      tick: 28,
    });
    expect(DEBUG_DRAW_BUFFER_BYTES).toBe(64 + 4096 * 32);
    expect(AI_FLIGHT_RECORD_BYTES).toBe(32);
    expect(AI_FLIGHT_RECORD_BYTE_OFFSETS).toEqual({
      tick: 0,
      entity: 4,
      kind: 8,
      brainKind: 9,
      fromState: 10,
      toState: 11,
      target: 12,
      pos: 16,
      value: 28,
    });

    expect(NAV_MAX_DYNAMIC_GOALS).toBe(32);
    expect([
      NAV_INFO_FLAG_SLOT_READY_MASK,
      NAV_INFO_FLAG_SLOT_BUILDING_MASK,
      NAV_INFO_FLAG_RING_OVERFLOW,
      NAV_INFO_FLAG_UNREACHABLE_GOAL,
      NAV_INFO_FLAG_QUEUE_DROPPED,
      NAV_INFO_FLAG_TILED_CACHE,
    ]).toEqual([0x0f, 0xf0, 0x100, 0x200, 0x400, 0x800]);
    expect(NAV_STATS_EXT_BYTE_OFFSETS).toEqual({ ringOverflowDropped: 40, cmdQueueDropped: 44 });
  });

  it('matches v0.3 PhysicsQueryBuffer, JointPayload, Shape/Body/Parent flags, and GameOpcode 15..=24', () => {
    expect(PHYSICS_QUERY_MAGIC).toBe(0x3159_5150);
    expect(PHYSICS_QUERY_REQ_CAP).toBe(256);
    expect(PHYSICS_QUERY_HIT_CAP).toBe(512);
    expect(PhysicsQueryKind).toEqual({
      None: 0,
      RayClosest: 1,
      RayAny: 2,
      SphereCast: 3,
      CapsuleCast: 4,
      BoxCast: 5,
      SphereOverlap: 6,
      PointProject: 7,
    });
    expect([
      PQ_FLAG_SOLID,
      PQ_FLAG_INCLUDE_SENSORS,
      PQ_FLAG_STATIC_ONLY,
      PQ_FLAG_DYNAMIC_ONLY,
    ]).toEqual([1, 2, 4, 8]);
    expect([
      PQ_HIT_VALID,
      PQ_HIT_STATIC,
      PQ_HIT_DYNAMIC,
      PQ_HIT_SENSOR,
      PQ_HIT_STARTED_INSIDE,
    ]).toEqual([1, 2, 4, 8, 16]);

    expect(PHYSICS_QUERY_REQUEST_BYTES).toBe(64);
    expect(PHYSICS_QUERY_REQUEST_ALIGN).toBe(16);
    expect(PHYSICS_QUERY_REQUEST_BYTE_OFFSETS).toEqual({
      kind: 0,
      flags: 1,
      maxHits: 2,
      groupsU32: 4,
      excludeEntity: 8,
      maxToi: 12,
      origin: 16,
      userTag: 28,
      dir: 32,
      shapeExtents: 44,
      quatSnorm16: 56,
    });

    expect(PHYSICS_QUERY_HIT_BYTES).toBe(64);
    expect(PHYSICS_QUERY_HIT_ALIGN).toBe(16);
    expect(PHYSICS_QUERY_HIT_BYTE_OFFSETS).toEqual({
      entityHandle: 0,
      staticShapeIdx: 4,
      toi: 8,
      flags: 12,
      point: 16,
      materialId: 28,
      normal: 32,
      reqIndex: 44,
      triangleIdx: 48,
      colliderGroups: 52,
      userFlags: 56,
    });

    expect(PHYSICS_QUERY_HEADER_BYTES).toBe(64);
    expect(PHYSICS_QUERY_HEADER_ALIGN).toBe(64);
    expect(PHYSICS_QUERY_HEADER_BYTE_OFFSETS).toEqual({
      magic: 0,
      abiVersion: 4,
      reqCap: 8,
      hitCap: 12,
      reqCount: 16,
      hitCount: 20,
      droppedHits: 24,
      tick: 28,
    });

    expect(PHYSICS_QUERY_BUFFER_BYTES).toBe(49_216);
    expect(PHYSICS_QUERY_BUFFER_ALIGN).toBe(64);
    expect(PHYSICS_QUERY_BUFFER_BYTE_OFFSETS).toEqual({
      header: 0,
      requests: 64,
      hits: 16_448,
    });

    expect(WORLD_FLAG_HIERARCHY_ENABLED).toBe(0x0000_0080);
    expect([
      SHAPE_FLAG_CCD,
      SHAPE_FLAG_SENSOR,
      SHAPE_FLAG_KINEMATIC_POS,
      SHAPE_FLAG_KINEMATIC_VEL,
      SHAPE_FLAG_LOCK_ROT_X,
      SHAPE_FLAG_LOCK_ROT_Y,
      SHAPE_FLAG_LOCK_ROT_Z,
      SHAPE_FLAG_LOCK_TRANS_Y,
    ]).toEqual([1, 2, 4, 8, 16, 32, 64, 128]);
    expect([
      BODY_CONFIG_FLAG_CCD,
      BODY_CONFIG_FLAG_SENSOR,
      BODY_CONFIG_FLAG_KINEMATIC_POS,
      BODY_CONFIG_FLAG_KINEMATIC_VEL,
      BODY_CONFIG_FLAG_LOCK_ROT_X,
      BODY_CONFIG_FLAG_LOCK_ROT_Y,
      BODY_CONFIG_FLAG_LOCK_ROT_Z,
      BODY_CONFIG_FLAG_LOCK_TRANS_Y,
      BODY_CONFIG_FLAG_DYNAMIC,
      BODY_CONFIG_FLAG_APPLY_DAMPING,
      BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE,
      BODY_CONFIG_FLAG_APPLY_GROUPS,
      BODY_CONFIG_FLAG_WAKE,
    ]).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096]);
    expect(JointKind).toEqual({
      Fixed: 0,
      Revolute: 1,
      Spherical: 2,
      Prismatic: 3,
      Spring: 4,
    });
    expect([
      JOINT_FLAG_WORLD_ANCHOR,
      JOINT_FLAG_CONTACTS_ENABLED,
      JOINT_FLAG_MOTOR_ENABLED,
      JOINT_FLAG_LIMITS_ENABLED,
      JOINT_FLAG_WAKE_BODIES,
      JOINT_FLAG_BREAKABLE,
    ]).toEqual([1, 2, 4, 8, 16, 32]);
    expect([
      PARENT_FLAG_KEEP_WORLD_POSE,
      PARENT_FLAG_INHERIT_ROT,
      PARENT_FLAG_INHERIT_SCALE,
    ]).toEqual([1, 2, 4]);
    expect(packCollisionGroups(0x00a5, 0x003c)).toBe(0x00a5_003c);
    expect([
      GameOpcode.SetBodyConfig,
      GameOpcode.CharCreate,
      GameOpcode.CharMove,
      GameOpcode.CharRemove,
      GameOpcode.JointCreate,
      GameOpcode.JointSetMotor,
      GameOpcode.JointRemove,
      GameOpcode.SetParent,
      GameOpcode.SetLocalPose,
      GameOpcode.NavSetTiledGoal,
    ]).toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);
  });

  it('enforces ABI v4 layout contracts and permanent rejection of FEATURE_PREV_TRANSFORMS', () => {
    expect(GERRY_ABI_VERSION).toBe(0x0004_0000);
    expect(DSP_ABI_VERSION).toBe(0x0004_0000);
    expect(SimFeatureId.RenderEntityMeta).toBe(11);
    expect(RENDER_META_ABI_VERSION).toBe(0x0001_0000);
    expect(RENDER_FRAME_HEADER_BYTES).toBe(128);
    expect(RENDER_ENTITY_META_MAX_ENTRIES * 4).toBe(262_144);
    expect(WORLD_CONFIG_BYTES).toBe(256);
    expect(NAV_STATS_BYTES).toBe(128);

    // FEATURE_PREV_TRANSFORMS is permanently rejected in favor of Feature 11
    const featureKeys = Object.keys(SimFeatureId);
    expect(featureKeys).not.toContain('PrevTransforms');
    expect(featureKeys).not.toContain('RenderPrevTransforms');
    expect(featureKeys).not.toContain('FEATURE_PREV_TRANSFORMS');
  });
});
