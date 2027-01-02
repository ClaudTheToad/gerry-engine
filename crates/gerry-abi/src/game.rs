//! Gameplay Command/Event Ring, World Configuration, and UI Snapshot Boundary ABI (`crates/gerry-abi`).
//!
//! Shared across TypeScript `@gerry-engine/gameplay` / `@gerry-engine/runtime` and
//! `gerry-sim.wasm` linear memory (`.bss`-resident buffers, zero steady-state allocations).

use crate::polish::{PolishBucketLodSpec, PolishCullPolicyPayload, PolishGovernorCfgPayload};
use bytemuck::{Pod, Zeroable};

/// Magic identifier `"GCMD"` little-endian (`0x444D_4347`) for `GameCommandBufferHeader`.
pub const GAME_CMD_MAGIC: u32 = 0x444D_4347;
/// Magic identifier `"GEVT"` little-endian (`0x5456_4547`) for `GameEventBufferHeader`.
pub const GAME_EVENT_MAGIC: u32 = 0x5456_4547;
/// Magic identifier `"GUIS"` little-endian (`0x5349_5547`) for `GameUiStateBuffer`.
pub const GAME_UI_STATE_MAGIC: u32 = 0x5349_5547;

/// Capacity of the `GameCommandBuffer` ring (`1024 * 32 B = 32,768 B` payload).
pub const GAME_CMD_CAPACITY: usize = 1024;
/// Capacity of the `GameEventBuffer` ring (`512 * 32 B = 16,384 B` payload).
pub const GAME_EVENT_CAPACITY: usize = 512;
/// Maximum dynamic physics/spawn shape specs in `WorldBuildTables`.
pub const GAME_MAX_DYNAMIC_SHAPES: usize = 64;
/// Maximum render cohort archetype entries in `WorldBuildTables`.
pub const GAME_MAX_COHORTS: usize = 64;
/// Magic word for [`WorldConfig`] (`"GWCF"` little-endian).
pub const WORLD_CONFIG_MAGIC: u32 = u32::from_le_bytes(*b"GWCF");
/// Number of `f32` slots in `GameUiStateBuffer` (`64 * 4 = 256 B`).
pub const GAME_UI_SLOTS: usize = 64;
/// Sentinel generational entity handle representing "no entity / allocation exhausted".
pub const GAME_NONE_ENTITY: u32 = 0xFFFF_FFFF;

// `WorldConfig::mode` constants (`0..=3`).
pub const GAME_WORLD_MODE_STRESS: u32 = 0;
pub const GAME_WORLD_MODE_EMPTY: u32 = 1;
pub const GAME_WORLD_MODE_SLICE: u32 = 2;
pub const GAME_WORLD_MODE_HORDE: u32 = 3;

// `WorldConfig::flags` bitmasks.
pub const WORLD_FLAG_STRESS_DEMO: u32 = 1 << 0;
pub const WORLD_FLAG_BUILTIN_PLAYER: u32 = 1 << 1;
pub const WORLD_FLAG_BUILTIN_FIRE: u32 = 1 << 2;
pub const WORLD_FLAG_BUILTIN_SLICE: u32 = 1 << 3;
pub const WORLD_FLAG_BUILTIN_HORDE: u32 = 1 << 4;
pub const WORLD_FLAG_NAV_ENABLED: u32 = 1 << 5;
/// Enables the heap-allocated AI director (`AiWorld`, `FEATURE_AI`) on `sim_init_configured()`.
pub const WORLD_FLAG_AI_ENABLED: u32 = 1 << 6;
/// Enables the on-demand parent-child transform hierarchy (`TransformHierarchy`, `FEATURE_HIERARCHY`).
pub const WORLD_FLAG_HIERARCHY_ENABLED: u32 = 1 << 7;
/// Enables the on-demand `gerry-polish` optimization subsystem (`PolishWorld`, `FEATURE_POLISH`).
pub const WORLD_FLAG_POLISH_ENABLED: u32 = 1 << 8;
/// Enables lazy heap allocation of [`crate::ai::DebugDrawBuffer`] (`FEATURE_DEBUG_DRAW`) even without `AiWorld`.
pub const WORLD_FLAG_DEBUG_DRAW_ENABLED: u32 = 1 << 9;
/// Enforces exact `GERRY_ABI_LAYOUT_HASH` match during `sim_init_configured()`.
pub const WORLD_FLAG_STRICT_ABI_HASH: u32 = 1 << 10;
/// Requests deterministic execution/replay flags where compiled capabilities support it.
pub const WORLD_FLAG_DETERMINISTIC: u32 = 1 << 11;

// `SpawnPayload::spawn_flags` bitmasks.
pub const SPAWN_FLAG_RENDERABLE: u16 = 1 << 0;
pub const SPAWN_FLAG_COLLISION_EVENTS: u16 = 1 << 1;
pub const SPAWN_FLAG_SLEEPING: u16 = 1 << 2;
pub const SPAWN_FLAG_TIER_B: u16 = 1 << 3;

// `DynamicShapeSpec::kind` constants.
pub const DYNAMIC_SHAPE_SPHERE: u8 = 0;
pub const DYNAMIC_SHAPE_BOX: u8 = 1;
pub const DYNAMIC_SHAPE_CAPSULE: u8 = 2;
pub const DYNAMIC_SHAPE_CYLINDER: u8 = 3;

// `DynamicShapeSpec::flags` bitmasks (`u8`).
pub const SHAPE_FLAG_CCD: u8 = 1 << 0;
pub const SHAPE_FLAG_SENSOR: u8 = 1 << 1;
pub const SHAPE_FLAG_KINEMATIC_POS: u8 = 1 << 2;
pub const SHAPE_FLAG_KINEMATIC_VEL: u8 = 1 << 3;
pub const SHAPE_FLAG_LOCK_ROT_X: u8 = 1 << 4;
pub const SHAPE_FLAG_LOCK_ROT_Y: u8 = 1 << 5;
pub const SHAPE_FLAG_LOCK_ROT_Z: u8 = 1 << 6;
pub const SHAPE_FLAG_LOCK_TRANS_Y: u8 = 1 << 7;

// `GAME_OP_SET_BODY_CONFIG` `aux16` bitmasks (`u16`; bits `0..=7` mirror `SHAPE_FLAG_*`).
pub const BODY_CONFIG_FLAG_CCD: u16 = SHAPE_FLAG_CCD as u16;
pub const BODY_CONFIG_FLAG_SENSOR: u16 = SHAPE_FLAG_SENSOR as u16;
pub const BODY_CONFIG_FLAG_KINEMATIC_POS: u16 = SHAPE_FLAG_KINEMATIC_POS as u16;
pub const BODY_CONFIG_FLAG_KINEMATIC_VEL: u16 = SHAPE_FLAG_KINEMATIC_VEL as u16;
pub const BODY_CONFIG_FLAG_LOCK_ROT_X: u16 = SHAPE_FLAG_LOCK_ROT_X as u16;
pub const BODY_CONFIG_FLAG_LOCK_ROT_Y: u16 = SHAPE_FLAG_LOCK_ROT_Y as u16;
pub const BODY_CONFIG_FLAG_LOCK_ROT_Z: u16 = SHAPE_FLAG_LOCK_ROT_Z as u16;
pub const BODY_CONFIG_FLAG_LOCK_TRANS_Y: u16 = SHAPE_FLAG_LOCK_TRANS_Y as u16;
pub const BODY_CONFIG_FLAG_DYNAMIC: u16 = 1 << 8;
pub const BODY_CONFIG_FLAG_APPLY_DAMPING: u16 = 1 << 9;
pub const BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE: u16 = 1 << 10;
pub const BODY_CONFIG_FLAG_APPLY_GROUPS: u16 = 1 << 11;
pub const BODY_CONFIG_FLAG_WAKE: u16 = 1 << 12;

// Joint kind discriminants (`GAME_OP_JOINT_CREATE` `GameCommand::flags`).
pub const JOINT_KIND_FIXED: u8 = 0;
pub const JOINT_KIND_REVOLUTE: u8 = 1;
pub const JOINT_KIND_SPHERICAL: u8 = 2;
pub const JOINT_KIND_PRISMATIC: u8 = 3;
pub const JOINT_KIND_SPRING: u8 = 4;

// Joint flags (`JointPayload::joint_flags`).
pub const JOINT_FLAG_WORLD_ANCHOR: u16 = 1 << 0;
pub const JOINT_FLAG_CONTACTS_ENABLED: u16 = 1 << 1;
pub const JOINT_FLAG_MOTOR_ENABLED: u16 = 1 << 2;
pub const JOINT_FLAG_LIMITS_ENABLED: u16 = 1 << 3;
pub const JOINT_FLAG_WAKE_BODIES: u16 = 1 << 4;
pub const JOINT_FLAG_BREAKABLE: u16 = 1 << 5;

// Hierarchy parenting flags (`GAME_OP_SET_PARENT` `GameCommand::aux16`).
pub const PARENT_FLAG_KEEP_WORLD_POSE: u16 = 1 << 0;
pub const PARENT_FLAG_INHERIT_ROT: u16 = 1 << 1;
pub const PARENT_FLAG_INHERIT_SCALE: u16 = 1 << 2;

/// Packs 16-bit Rapier collision membership and filter bitmasks into `groups_u32`.
#[inline]
pub const fn pack_collision_groups(membership: u16, filter: u16) -> u32 {
    ((membership as u32) << 16) | (filter as u32)
}

/// Unpacks `(membership, filter)` from a packed `groups_u32` word.
#[inline]
pub const fn unpack_collision_groups(groups_u32: u32) -> (u16, u16) {
    ((groups_u32 >> 16) as u16, (groups_u32 & 0xFFFF) as u16)
}

// `CohortArchetype::flags` bitmasks.
pub const COHORT_FLAG_ANIMATED: u32 = 1 << 0;
pub const COHORT_FLAG_NO_SHADOW: u32 = 1 << 1;

// `CohortArchetype::_reserved` AI word layout (default AI binding for every entity spawned into
// the cohort bucket). `0` = no AI binding (fully backwards compatible).
/// Bit 0: cohort entities are auto-registered as AI agents.
pub const COHORT_AI_FLAG_ENABLED: u32 = 1 << 0;
/// Bit 1: cohort entities are auto-registered as targetable for hostile factions.
pub const COHORT_AI_FLAG_TARGETABLE: u32 = 1 << 1;
/// Bit 2: cohort entities steer via `NavWorld`.
pub const COHORT_AI_FLAG_NAV: u32 = 1 << 2;
/// Bits `8..16`: default `AI_BRAIN_*` kind.
pub const COHORT_AI_BRAIN_SHIFT: u32 = 8;
pub const COHORT_AI_BRAIN_MASK: u32 = 0xFF << COHORT_AI_BRAIN_SHIFT;
/// Bits `16..22`: default faction (`0..64`).
pub const COHORT_AI_FACTION_SHIFT: u32 = 16;
pub const COHORT_AI_FACTION_MASK: u32 = 0x3F << COHORT_AI_FACTION_SHIFT;
/// Bits `24..30`: default AI archetype id (`0..64`).
pub const COHORT_AI_ARCHETYPE_SHIFT: u32 = 24;
pub const COHORT_AI_ARCHETYPE_MASK: u32 = 0x3F << COHORT_AI_ARCHETYPE_SHIFT;
/// Bits `30..32`: default `AI_LOD_*` tier.
pub const COHORT_AI_LOD_SHIFT: u32 = 30;
pub const COHORT_AI_LOD_MASK: u32 = 0x3 << COHORT_AI_LOD_SHIFT;

/// Packs a `CohortArchetype::_reserved` AI word.
#[inline]
pub const fn pack_cohort_ai_word(
    flags: u32,
    brain: u8,
    faction: u8,
    archetype: u8,
    lod: u8,
) -> u32 {
    (flags & 0xFF)
        | (((brain as u32) << COHORT_AI_BRAIN_SHIFT) & COHORT_AI_BRAIN_MASK)
        | (((faction as u32) << COHORT_AI_FACTION_SHIFT) & COHORT_AI_FACTION_MASK)
        | (((archetype as u32) << COHORT_AI_ARCHETYPE_SHIFT) & COHORT_AI_ARCHETYPE_MASK)
        | (((lod as u32) << COHORT_AI_LOD_SHIFT) & COHORT_AI_LOD_MASK)
}

// `GameCommand::opcode` domain ranges (`0..=239`).
pub const GAME_OP_RANGE_API_MIN: u8 = 0;
pub const GAME_OP_RANGE_API_MAX: u8 = 63;
pub const GAME_OP_RANGE_SLICE_MIN: u8 = 64;
pub const GAME_OP_RANGE_SLICE_MAX: u8 = 127;
/// Navigation + AI domain block (`128..=191`, unchanged for backwards compatibility):
/// nav core opcodes `128..=135`, AI sub-range `136..=159`, `160..=191` reserved.
pub const GAME_OP_RANGE_NAV_MIN: u8 = 128;
pub const GAME_OP_RANGE_NAV_MAX: u8 = 191;
/// AI director command sub-range (`136..=159`, nested inside the nav domain block).
pub const GAME_OP_RANGE_AI_MIN: u8 = 136;
pub const GAME_OP_RANGE_AI_MAX: u8 = 159;
pub const GAME_OP_RANGE_SCENE_MIN: u8 = 192;
pub const GAME_OP_RANGE_SCENE_MAX: u8 = 223;
/// Additive `gerry-polish` command domain block (`224..=239`).
pub const GAME_OP_RANGE_POLISH_MIN: u8 = 224;
pub const GAME_OP_RANGE_POLISH_MAX: u8 = 239;

// API command opcodes (`0..=63`).
pub const GAME_OP_NOP: u8 = 0;
pub const GAME_OP_SPAWN_BODY: u8 = 1;
pub const GAME_OP_SPAWN_LIGHT: u8 = 2;
pub const GAME_OP_DESPAWN: u8 = 3;
pub const GAME_OP_TELEPORT: u8 = 4;
pub const GAME_OP_SET_LIN_VEL: u8 = 5;
pub const GAME_OP_SET_ANG_VEL: u8 = 6;
pub const GAME_OP_APPLY_IMPULSE: u8 = 7;
pub const GAME_OP_PLAY_SOUND_3D: u8 = 8;
pub const GAME_OP_STOP_VOICE: u8 = 9;
pub const GAME_OP_SET_CAMERA_POSE: u8 = 10;
pub const GAME_OP_SET_CAMERA_MODE: u8 = 11;
pub const GAME_OP_SET_ENTITY_FLAGS: u8 = 12;
pub const GAME_OP_SET_GRAVITY: u8 = 13;
/// Sets an entity's VAT animation clip: `aux16 = clip_a | clip_b << 8`, `flags` = `ANIM_FLAG_*`
/// (bit 7 = payload word 1 is blend instead of phase), `raw_words = [rate_f32, phase_or_blend_f32,
/// variation_u32, archetype_u32, 0, 0]`.
pub const GAME_OP_SET_ANIM_CLIP: u8 = 14;
/// Updates runtime rigid-body / collider config: `target = entity`, `aux16 = BODY_CONFIG_FLAG_*`,
/// `raw_words = [lin_damp_f32, ang_damp_f32, grav_scale_f32, collision_groups_u32, 0, 0]`.
pub const GAME_OP_SET_BODY_CONFIG: u8 = 15;
/// Attaches a `KinematicCharacterController` to `target`: `aux16 = shape_id`,
/// `raw_words = [autostep_max_h, autostep_min_w, max_slope_rad, snap_dist, offset_m, flags]`.
pub const GAME_OP_CHAR_CREATE: u8 = 16;
/// Moves a character controller `target` by `vec3.v = [dx, dy, dz]` this simulation step.
pub const GAME_OP_CHAR_MOVE: u8 = 17;
/// Detaches a `KinematicCharacterController` from `target`.
pub const GAME_OP_CHAR_REMOVE: u8 = 18;
/// Creates an impulse joint: `target = entity_a`, `aux16 = joint_slot_id`, `flags = JOINT_KIND_*`,
/// payload = `GameCommandPayload::joint` (`JointPayload`).
pub const GAME_OP_JOINT_CREATE: u8 = 19;
/// Configures joint motor/spring/limits on `target = joint_slot_id`,
/// `raw_words = [target_pos, target_vel, stiffness, damping, max_force, motor_flags]`.
pub const GAME_OP_JOINT_SET_MOTOR: u8 = 20;
/// Removes the joint bound to `target = joint_slot_id`.
pub const GAME_OP_JOINT_REMOVE: u8 = 21;
/// Attaches `target = child` to `raw_words[0] = parent` (`GAME_NONE_ENTITY` detaches), `aux16 = PARENT_FLAG_*`.
pub const GAME_OP_SET_PARENT: u8 = 22;
/// Sets `target = child` local pose via `PoseQuatPayload` (`_reserved = local_scale_f32::to_bits`, `0` => `1.0`).
pub const GAME_OP_SET_LOCAL_POSE: u8 = 23;
/// Registers/updates a dynamic tiled nav goal: `target = goal_id`, `nav.coords = [x, z, 0, 0]`.
pub const GAME_OP_NAV_SET_TILED_GOAL: u8 = 24;

// Slice command opcodes (`64..=127`).
pub const GAME_OP_SLICE_BREACH_DOOR: u8 = 64;
pub const GAME_OP_SLICE_RESTART: u8 = 65;

// Navigation command opcodes (`128..=191`).
pub const GAME_OP_NAV_CONFIGURE: u8 = 128;
pub const GAME_OP_NAV_SET_GOAL: u8 = 129;
pub const GAME_OP_NAV_GOAL_ADD: u8 = 130;
pub const GAME_OP_NAV_RELEASE: u8 = 131;
pub const GAME_OP_NAV_ASSIGN: u8 = 132;
pub const GAME_OP_NAV_STAMP_CIRCLE: u8 = 133;
pub const GAME_OP_NAV_UNSTAMP: u8 = 134;
pub const GAME_OP_NAV_SET_AVOIDANCE: u8 = 135;

// AI director command opcodes (`136..=159`, payload arm `GameCommandPayload::ai`; see `ai.rs`).
pub const GAME_OP_AI_CONFIGURE: u8 = 136;
pub const GAME_OP_AI_AGENT_SET: u8 = 137;
pub const GAME_OP_AI_AGENT_REMOVE: u8 = 138;
pub const GAME_OP_AI_FACTION_RELATION: u8 = 139;
pub const GAME_OP_AI_SET_TARGET: u8 = 140;
pub const GAME_OP_AI_MARK_TARGETABLE: u8 = 141;
pub const GAME_OP_AI_EMIT_NOISE: u8 = 142;
pub const GAME_OP_AI_TACTICAL_QUERY: u8 = 143;
pub const GAME_OP_AI_SET_DEBUG_MASK: u8 = 144;
pub const GAME_OP_AI_DEF_SET: u8 = 145;
pub const GAME_OP_AI_SET_LOD_TIER: u8 = 146;
pub const GAME_OP_AI_TUNE_AGENT: u8 = 147;
pub const GAME_OP_AI_INFLUENCE_STAMP: u8 = 148;

const _: () = assert!(GAME_OP_NAV_SET_AVOIDANCE < GAME_OP_RANGE_AI_MIN);
const _: () = assert!(GAME_OP_RANGE_AI_MIN >= GAME_OP_RANGE_NAV_MIN);
const _: () = assert!(GAME_OP_RANGE_AI_MAX <= GAME_OP_RANGE_NAV_MAX);
const _: () = assert!(GAME_OP_AI_INFLUENCE_STAMP <= GAME_OP_RANGE_AI_MAX);
const _: () = assert!(GAME_OP_NAV_SET_TILED_GOAL <= GAME_OP_RANGE_API_MAX);

// Scene command opcodes (`192..=223`).
pub const GAME_OP_SCENE_GROUP_SET: u8 = 192;

// `gerry-polish` command opcodes (`224..=239`).
/// Sets per-bucket SSE LOD and sub-pixel culling parameters (`target` = base bucket `0..=255`,
/// `aux16` = optional hysteresis bps, payload = `GameCommandPayload::polish_lod`).
pub const GAME_OP_POLISH_SET_BUCKET_LOD_SPEC: u8 = 224;
/// Configures adaptive quality governor and residency budget (`GameCommandPayload::polish_gov`).
pub const GAME_OP_POLISH_SET_GOVERNOR_CFG: u8 = 225;
/// Configures viewport projection and global LOD/cull policy (`GameCommandPayload::polish_cull`).
pub const GAME_OP_POLISH_SET_CULL_POLICY: u8 = 226;
/// Locks or unlocks the culling camera (`aux16 != 0` locks; `flags` bit 0 uses `pose` payload).
pub const GAME_OP_POLISH_LOCK_CULL: u8 = 227;

const _: () = assert!(GAME_OP_RANGE_POLISH_MIN > GAME_OP_RANGE_SCENE_MAX);
const _: () = assert!(GAME_OP_RANGE_POLISH_MIN <= GAME_OP_RANGE_POLISH_MAX);
const _: () = assert!(GAME_OP_POLISH_SET_BUCKET_LOD_SPEC >= GAME_OP_RANGE_POLISH_MIN);
const _: () = assert!(GAME_OP_POLISH_LOCK_CULL <= GAME_OP_RANGE_POLISH_MAX);

// `GameEvent::kind` domain ranges (`1..159`).
pub const GAME_EVENT_RANGE_API_MIN: u8 = 1;
pub const GAME_EVENT_RANGE_API_MAX: u8 = 63;
pub const GAME_EVENT_RANGE_SLICE_MIN: u8 = 64;
pub const GAME_EVENT_RANGE_SLICE_MAX: u8 = 127;
pub const GAME_EVENT_RANGE_ANIM_MIN: u8 = 128;
pub const GAME_EVENT_RANGE_ANIM_MAX: u8 = 159;
pub const GAME_EVENT_RANGE_AI_MIN: u8 = 160;
pub const GAME_EVENT_RANGE_AI_MAX: u8 = 191;

// API event kinds (`0..=63`).
pub const GAME_EVENT_NONE: u8 = 0;
pub const GAME_EVENT_COLLISION_START: u8 = 1;
pub const GAME_EVENT_COLLISION_STOP: u8 = 2;
pub const GAME_EVENT_VOICE_ENDED: u8 = 3;
pub const GAME_EVENT_SPAWN_FAILED: u8 = 4;
pub const GAME_EVENT_COMMAND_DROPPED: u8 = 5;

// Slice event kinds (`64..=127`).
pub const GAME_EVENT_SLICE_DOOR_OPEN: u8 = 64;
pub const GAME_EVENT_SLICE_PLAYER_HIT: u8 = 65;
pub const GAME_EVENT_SLICE_ENEMY_KILLED: u8 = 66;
pub const GAME_EVENT_SLICE_PICKUP: u8 = 67;
pub const GAME_EVENT_SLICE_PHASE_CHANGE: u8 = 68;
pub const GAME_EVENT_SLICE_WIN: u8 = 69;
pub const GAME_EVENT_SLICE_LOSE: u8 = 70;
pub const GAME_EVENT_SLICE_SOUND_CAPTION: u8 = 71;

// Anim event kinds (`128..=159`).
pub const GAME_EVENT_ANIM_CLIP_MARKER: u8 = 128;

// AI event kinds (`160..=191`).
/// `a` = agent, `b` = target, `pos` = target position, `magnitude` = distance, `aux16` = archetype.
pub const GAME_EVENT_AI_TARGET_ACQUIRED: u8 = 160;
/// `a` = agent, `b` = lost target, `pos` = last known position.
pub const GAME_EVENT_AI_TARGET_LOST: u8 = 161;
/// `a` = agent, `aux16` = `from_state << 8 | to_state`, `flags` = `AI_BRAIN_*`.
pub const GAME_EVENT_AI_STATE_CHANGED: u8 = 162;
/// `a` = attacker, `b` = victim, `pos` = attacker position, `magnitude` = expected damage.
pub const GAME_EVENT_AI_ATTACK_STARTED: u8 = 163;
/// `a` = victim, `b` = source, `magnitude` = damage.
pub const GAME_EVENT_AI_DAMAGED: u8 = 164;
/// `a` = victim, `b` = killer.
pub const GAME_EVENT_AI_KILLED: u8 = 165;
/// `a` = listener agent, `b` = source, `pos` = noise origin, `magnitude` = loudness.
pub const GAME_EVENT_AI_NOISE_HEARD: u8 = 166;
/// `a` = agent, `b` = request id, `pos` = result position, `magnitude` = score, `flags` = `1` found.
pub const GAME_EVENT_AI_TACTICAL_RESULT: u8 = 167;

const _: () = assert!(GAME_EVENT_ANIM_CLIP_MARKER <= GAME_EVENT_RANGE_ANIM_MAX);
const _: () = assert!(GAME_EVENT_RANGE_AI_MIN > GAME_EVENT_RANGE_ANIM_MAX);
const _: () = assert!(GAME_EVENT_AI_TACTICAL_RESULT <= GAME_EVENT_RANGE_AI_MAX);

/// Arm A (`24 B`, `GameCommand` offsets `8..32`): Spawn payload for `SPAWN_BODY` / `SPAWN_LIGHT`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct SpawnPayload {
    /// Offset `0..12` (cmd `8..20`): World-space spawn position `[x, y, z]`.
    pub pos: [f32; 3],
    /// Offset `12..16` (cmd `20..24`): Uniform scale factor (`> 0.0`).
    pub scale: f32,
    /// Offset `16..20` (cmd `24..28`): Gameplay tag bitmask.
    pub tags: u32,
    /// Offset `20..21` (cmd `28..29`): Render cohort bucket index (`0..31`).
    pub cohort_bucket: u8,
    /// Offset `21..22` (cmd `29..30`): Physics material slot index.
    pub phys_material: u8,
    /// Offset `22..24` (cmd `30..32`): `SPAWN_FLAG_*` bitmask.
    pub spawn_flags: u16,
}

const _: () = assert!(core::mem::size_of::<SpawnPayload>() == 24);
const _: () = assert!(core::mem::align_of::<SpawnPayload>() == 4);

/// Arm B (`24 B`, `GameCommand` offsets `8..32`): Dual-vec3 payload for velocity, impulse, and gravity.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct Vec3Payload {
    /// Offset `0..12` (cmd `8..20`): Primary vector (linear/angular velocity, impulse, or gravity).
    pub v: [f32; 3],
    /// Offset `12..24` (cmd `20..32`): Secondary point vector (world impulse application point; `[0; 3]` = center).
    pub p: [f32; 3],
}

const _: () = assert!(core::mem::size_of::<Vec3Payload>() == 24);
const _: () = assert!(core::mem::align_of::<Vec3Payload>() == 4);

/// Arm C (`24 B`, `GameCommand` offsets `8..32`): Position + SNORM16 quaternion payload for `TELEPORT` / `SET_CAMERA_POSE`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct PoseQuatPayload {
    /// Offset `0..12` (cmd `8..20`): World-space position `[x, y, z]`.
    pub pos: [f32; 3],
    /// Offset `12..20` (cmd `20..28`): SNORM16 normalized quaternion `[qx, qy, qz, qw]`.
    pub quat_snorm16: [i16; 4],
    /// Offset `20..24` (cmd `28..32`): Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<PoseQuatPayload>() == 24);
const _: () = assert!(core::mem::align_of::<PoseQuatPayload>() == 4);

/// Arm D (`24 B`, `GameCommand` offsets `8..32`): Spatial sound payload for `PLAY_SOUND_3D`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct Sound3DPayload {
    /// Offset `0..12` (cmd `8..20`): World-space position `[x, y, z]`.
    pub pos: [f32; 3],
    /// Offset `12..14` (cmd `20..22`): Linear gain `[0..65535] -> [0.0..1.0]`.
    pub gain_unorm16: u16,
    /// Offset `14..16` (cmd `22..24`): Q8.8 pitch ratio (`0x0100 = 1.0x`).
    pub pitch_q8_8: u16,
    /// Offset `16..18` (cmd `24..26`): Sound duration in 60 Hz ticks (`0` = looping).
    pub duration_ticks: u16,
    /// Offset `18..20` (cmd `26..28`): Micro-fade duration in milliseconds.
    pub fade_ms: u16,
    /// Offset `20..24` (cmd `28..32`): Attached entity handle (`GAME_NONE_ENTITY` = detached static origin).
    pub attach_entity: u32,
}

const _: () = assert!(core::mem::size_of::<Sound3DPayload>() == 24);
const _: () = assert!(core::mem::align_of::<Sound3DPayload>() == 4);

/// Arm E (`24 B`, `GameCommand` offsets `8..32`): Bitmask update payload for `SET_ENTITY_FLAGS` / `SCENE_GROUP_SET`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct FlagsPayload {
    /// Offset `0..4` (cmd `8..12`): Bits to set (or primary scalar parameter).
    pub set_mask: u32,
    /// Offset `4..8` (cmd `12..16`): Bits to clear (or secondary scalar parameter).
    pub clear_mask: u32,
    /// Offset `8..24` (cmd `16..32`): Zero-filled padding.
    pub _reserved: [u32; 4],
}

const _: () = assert!(core::mem::size_of::<FlagsPayload>() == 24);
const _: () = assert!(core::mem::align_of::<FlagsPayload>() == 4);

/// Arm F (`24 B`, `GameCommand` offsets `8..32`): Navigation command payload (`128..191`).
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct NavPayload {
    /// Offset `0..16` (cmd `8..24`): Floating-point coordinates/parameters `[x/ox, z/oz, radius/cell_m, speed]`.
    pub coords: [f32; 4],
    /// Offset `16..20` (cmd `24..28`): Auxiliary `u32` argument 0 (`w`, `count`, `max_agents`, or `cost`).
    pub arg0: u32,
    /// Offset `20..24` (cmd `28..32`): Auxiliary `u32` argument 1 (`h`, `slot`, or `flags`).
    pub arg1: u32,
}

const _: () = assert!(core::mem::size_of::<NavPayload>() == 24);
const _: () = assert!(core::mem::align_of::<NavPayload>() == 4);

/// Arm G (`24 B`, `GameCommand` offsets `8..32`): AI director command payload (`136..=159`).
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct AiPayload {
    /// Offset `0..12` (cmd `8..20`): World-space position / anchor / threat point `[x, y, z]`.
    pub pos: [f32; 3],
    /// Offset `12..16` (cmd `20..24`): Scalar parameter (radius, loudness, threat weight).
    pub scalar: f32,
    /// Offset `16..20` (cmd `24..28`): Auxiliary `u32` argument 0.
    pub arg0: u32,
    /// Offset `20..24` (cmd `28..32`): Auxiliary `u32` argument 1.
    pub arg1: u32,
}

const _: () = assert!(core::mem::size_of::<AiPayload>() == 24);
const _: () = assert!(core::mem::align_of::<AiPayload>() == 4);

/// Arm H (`24 B`, `GameCommand` offsets `8..32`): Joint creation payload for `GAME_OP_JOINT_CREATE`.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Pod, Zeroable)]
pub struct JointPayload {
    /// Offset `0..4` (cmd `8..12`): Secondary entity handle (`GAME_NONE_ENTITY` = world anchor).
    pub entity_b: u32,
    /// Offset `4..16` (cmd `12..24`): Anchor point in body A local space (or world space if `JOINT_FLAG_WORLD_ANCHOR`).
    pub anchor_a: [f32; 3],
    /// Offset `16..22` (cmd `24..30`): SNORM16 normalized joint axis `[ax, ay, az]`.
    pub axis_snorm16: [i16; 3],
    /// Offset `22..24` (cmd `30..32`): `JOINT_FLAG_*` bitmask.
    pub joint_flags: u16,
}

const _: () = assert!(core::mem::size_of::<JointPayload>() == 24);
const _: () = assert!(core::mem::align_of::<JointPayload>() == 4);

/// 24-byte aligned payload union at offset `8..32` inside `GameCommand`.
#[repr(C)]
#[derive(Copy, Clone)]
pub union GameCommandPayload {
    pub spawn: SpawnPayload,
    pub vec3: Vec3Payload,
    pub pose: PoseQuatPayload,
    pub sound: Sound3DPayload,
    pub flags: FlagsPayload,
    pub nav: NavPayload,
    pub ai: AiPayload,
    pub joint: JointPayload,
    pub polish_lod: PolishBucketLodSpec,
    pub polish_gov: PolishGovernorCfgPayload,
    pub polish_cull: PolishCullPolicyPayload,
    pub raw_words: [u32; 6],
}

const _: () = assert!(core::mem::size_of::<GameCommandPayload>() == 24);
const _: () = assert!(core::mem::align_of::<GameCommandPayload>() == 4);
const _: () = {
    const fn assert_pod<T: Pod>() {}
    assert_pod::<SpawnPayload>();
    assert_pod::<Vec3Payload>();
    assert_pod::<PoseQuatPayload>();
    assert_pod::<Sound3DPayload>();
    assert_pod::<FlagsPayload>();
    assert_pod::<NavPayload>();
    assert_pod::<AiPayload>();
    assert_pod::<JointPayload>();
    assert_pod::<PolishBucketLodSpec>();
    assert_pod::<PolishGovernorCfgPayload>();
    assert_pod::<PolishCullPolicyPayload>();
    assert_pod::<[u32; 6]>();
};

// SAFETY: `GameCommandPayload` is `#[repr(C)]`, `Copy`, `24 B`, `align(4)`, and every union arm
// is `Pod + Zeroable` and exactly `24 B` with zero implicit padding or interior mutability.
unsafe impl Zeroable for GameCommandPayload {}
// SAFETY: Every union arm is `24 B` of `Pod` primitives with no uninitialized padding bytes.
unsafe impl Pod for GameCommandPayload {}

/// Exact 32-byte gameplay command packet (`2` packets per 64-byte cache line).
#[repr(C, align(32))]
#[derive(Copy, Clone)]
pub struct GameCommand {
    /// Offset `0..1`: Raw `GAME_OP_*` discriminant (`0..=239`).
    pub opcode: u8,
    /// Offset `1..2`: Bits `0..1` tick_offset; bits `2..7` opcode-specific flags.
    pub flags: u8,
    /// Offset `2..4`: `shape_id`, `voice_token`, `camera_mode`, or `enabled` flag.
    pub aux16: u16,
    /// Offset `4..8`: Generational entity handle, asset ID, slot ID, or group ID.
    pub target: u32,
    /// Offset `8..32`: 24-byte command union payload.
    pub payload: GameCommandPayload,
}

const _: () = assert!(core::mem::size_of::<GameCommand>() == 32);
const _: () = assert!(core::mem::align_of::<GameCommand>() == 32);
const _: () = assert!(
    core::mem::size_of::<u8>()
        + core::mem::size_of::<u8>()
        + core::mem::size_of::<u16>()
        + core::mem::size_of::<u32>()
        + core::mem::size_of::<GameCommandPayload>()
        == core::mem::size_of::<GameCommand>()
);

// SAFETY: `GameCommand` is `#[repr(C, align(32))]`, `Copy`, densely packed `1+1+2+4+24 = 32 B`
// of `Pod` fields with zero implicit padding or interior mutability.
unsafe impl Zeroable for GameCommand {}
// SAFETY: Densely packed `32 B` `#[repr(C)]` layout of `Pod` primitives with zero padding.
unsafe impl Pod for GameCommand {}

impl GameCommand {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 32;

    #[inline]
    pub const fn nop() -> Self {
        Self {
            opcode: GAME_OP_NOP,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload { raw_words: [0; 6] },
        }
    }
}

/// 64-byte header at offset `0..64` inside `GameCommandBuffer`.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct GameCommandBufferHeader {
    /// Offset `0..4`: Must equal `GAME_CMD_MAGIC` (`0x444D_4347` `"GCMD"` LE).
    pub magic: u32,
    /// Offset `4..8`: Must equal `GERRY_ABI_VERSION`.
    pub abi_version: u32,
    /// Offset `8..12`: Slot capacity (`GAME_CMD_CAPACITY = 1024`).
    pub capacity: u32,
    /// Offset `12..16`: Valid command count written by host (`sim_step_frame` zeroes after drain).
    pub count: u32,
    /// Offset `16..20`: Cumulative overflow drops incremented by producer.
    pub dropped: u32,
    /// Offset `20..24`: Cumulative commands applied by `gerry-sim`.
    pub applied_total: u32,
    /// Offset `24..28`: Monotonic frame epoch recorded for deterministic replay.
    pub frame_epoch: u32,
    /// Offset `28..32`: IEEE-754 `f32::to_bits` of `dt_seconds` passed to `sim_step_frame`.
    pub frame_dt_bits: u32,
    /// Offset `32..64`: Reserved header words (must be `0`).
    pub _reserved: [u32; 8],
}

const _: () = assert!(core::mem::size_of::<GameCommandBufferHeader>() == 64);
const _: () = assert!(core::mem::align_of::<GameCommandBufferHeader>() == 64);

impl GameCommandBufferHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            abi_version: 0,
            capacity: 0,
            count: 0,
            dropped: 0,
            applied_total: 0,
            frame_epoch: 0,
            frame_dt_bits: 0,
            _reserved: [0; 8],
        }
    }
}

impl Default for GameCommandBufferHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Complete `32,832`-byte (`64 B` header + `1024 * 32 B` slots) `.bss`-resident command ring.
#[repr(C, align(64))]
#[derive(Copy, Clone)]
pub struct GameCommandBuffer {
    /// Bytes `0..64`: Command buffer header.
    pub header: GameCommandBufferHeader,
    /// Bytes `64..32832`: Up to `1024` 32-byte gameplay commands.
    pub slots: [GameCommand; GAME_CMD_CAPACITY],
}

const _: () = assert!(core::mem::size_of::<GameCommandBuffer>() == 32_832);
const _: () = assert!(core::mem::align_of::<GameCommandBuffer>() == 64);

// SAFETY: `GameCommandBuffer` is `#[repr(C, align(64))]`, `Copy`, containing 64B header +
// `1024 * 32 B` `Pod` slots with zero implicit padding.
unsafe impl Zeroable for GameCommandBuffer {}
// SAFETY: Contiguous `Pod` header and command array with compile-time byte-sum assertion.
unsafe impl Pod for GameCommandBuffer {}

impl GameCommandBuffer {
    pub const SIZE: usize = 32_832;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            header: GameCommandBufferHeader::zeroed(),
            slots: [GameCommand::nop(); GAME_CMD_CAPACITY],
        }
    }
}

/// Exact 32-byte simulation -> host event record (`512` slots inside `GameEventBuffer`).
#[repr(C, align(32))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct GameEvent {
    /// Offset `0..1`: Raw `GAME_EVENT_*` discriminant (`1..=159`).
    pub kind: u8,
    /// Offset `1..2`: Event-specific flags.
    pub flags: u8,
    /// Offset `2..4`: Voice token, dropped opcode, or event subtype.
    pub aux16: u16,
    /// Offset `4..8`: Primary entity handle or payload A.
    pub a: u32,
    /// Offset `8..12`: Secondary entity handle, clip/marker ID, or `0`.
    pub b: u32,
    /// Offset `12..24`: World-space event position `[x, y, z]`.
    pub pos: [f32; 3],
    /// Offset `24..28`: Scalar magnitude (contact impulse, damage, or normalized phase).
    pub magnitude: f32,
    /// Offset `28..32`: Fixed simulation tick index when the event occurred.
    pub tick: u32,
}

const _: () = assert!(core::mem::size_of::<GameEvent>() == 32);
const _: () = assert!(core::mem::align_of::<GameEvent>() == 32);

impl GameEvent {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 32;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            kind: GAME_EVENT_NONE,
            flags: 0,
            aux16: 0,
            a: 0,
            b: 0,
            pos: [0.0; 3],
            magnitude: 0.0,
            tick: 0,
        }
    }
}

impl Default for GameEvent {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 64-byte header at offset `0..64` inside `GameEventBuffer`.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct GameEventBufferHeader {
    /// Offset `0..4`: Must equal `GAME_EVENT_MAGIC` (`0x5456_4547` `"GEVT"` LE).
    pub magic: u32,
    /// Offset `4..8`: Must equal `GERRY_ABI_VERSION`.
    pub abi_version: u32,
    /// Offset `8..12`: Slot capacity (`GAME_EVENT_CAPACITY = 512`).
    pub capacity: u32,
    /// Offset `12..16`: Valid events emitted during the latest `sim_step_frame`.
    pub count: u32,
    /// Offset `16..20`: Overflow drops during the latest `sim_step_frame`.
    pub dropped: u32,
    /// Offset `20..24`: Frame epoch matching the command batch.
    pub frame_epoch: u32,
    /// Offset `24..64`: Reserved header words (must be `0`).
    pub _reserved: [u32; 10],
}

const _: () = assert!(core::mem::size_of::<GameEventBufferHeader>() == 64);
const _: () = assert!(core::mem::align_of::<GameEventBufferHeader>() == 64);

impl GameEventBufferHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            abi_version: 0,
            capacity: 0,
            count: 0,
            dropped: 0,
            frame_epoch: 0,
            _reserved: [0; 10],
        }
    }
}

impl Default for GameEventBufferHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Complete `16,448`-byte (`64 B` header + `512 * 32 B` slots) `.bss`-resident event ring.
#[repr(C, align(64))]
#[derive(Copy, Clone)]
pub struct GameEventBuffer {
    /// Bytes `0..64`: Event buffer header.
    pub header: GameEventBufferHeader,
    /// Bytes `64..16448`: Up to `512` 32-byte simulation events.
    pub slots: [GameEvent; GAME_EVENT_CAPACITY],
}

const _: () = assert!(core::mem::size_of::<GameEventBuffer>() == 16_448);
const _: () = assert!(core::mem::align_of::<GameEventBuffer>() == 64);

// SAFETY: `GameEventBuffer` is `#[repr(C, align(64))]`, `Copy`, containing 64B header +
// `512 * 32 B` `Pod` slots with zero implicit padding.
unsafe impl Zeroable for GameEventBuffer {}
// SAFETY: Contiguous `Pod` header and event array with compile-time byte-sum assertion.
unsafe impl Pod for GameEventBuffer {}

impl GameEventBuffer {
    pub const SIZE: usize = 16_448;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            header: GameEventBufferHeader::zeroed(),
            slots: [GameEvent::zeroed(); GAME_EVENT_CAPACITY],
        }
    }
}

/// 256-byte (`align(64)`, 4 cache lines) world initialization configuration populated before `sim_init_configured()`.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct WorldConfig {
    // ── Cache line 0 (0..64): ABI handshake & capacities ─────────────────────────────────────
    /// Offset `0..4`: Must equal `WORLD_CONFIG_MAGIC` (`"GWCF"` LE).
    pub magic: u32,
    /// Offset `4..8`: Must equal `GERRY_ABI_VERSION`.
    pub abi_version: u32,
    /// Offset `8..12`: Must equal `WorldConfig::SIZE` (`256`).
    pub struct_bytes: u32,
    /// Offset `12..16`: Low 32 bits of expected `GERRY_ABI_LAYOUT_HASH`.
    pub layout_hash_lo: u32,
    /// Offset `16..20`: High 32 bits of expected `GERRY_ABI_LAYOUT_HASH`.
    pub layout_hash_hi: u32,
    /// Offset `20..24`: World mode (`0=Stress, 1=Empty, 2=Slice, 3=Horde`).
    pub mode: u32,
    /// Offset `24..28`: `WORLD_FLAG_*` bitmask.
    pub flags: u32,
    /// Offset `28..32`: Tier-A Rapier rigid body pool capacity (`<= 16_384`).
    pub body_capacity: u32,
    /// Offset `32..36`: Tier-B light/ballistic/crowd capacity (`<= 65_536`).
    pub light_capacity: u32,
    /// Offset `36..40`: Initial static box collider count (`<= STATIC_BOX_CAPACITY`).
    pub static_box_count: u32,
    /// Offset `40..44`: Valid entry count in `WorldBuildTables::shapes` (`<= 64`).
    pub dynamic_shape_count: u32,
    /// Offset `44..48`: Valid entry count in `WorldBuildTables::cohorts` (`<= 64`).
    pub cohort_count: u32,
    /// Offset `48..52`: Deterministic run RNG seed.
    pub seed: u32,
    /// Offset `52..54`: Fixed simulation tick rate in Hz (`0` -> default `60`).
    pub fixed_tick_hz: u16,
    /// Offset `54..56`: Maximum physics substeps per frame (`0` -> default `4`).
    pub max_substeps: u16,
    /// Offset `56..58`: Rapier solver iterations (`0` -> default `4`).
    pub solver_iterations: u16,
    /// Offset `58..60`: Target heap reserve budget in MiB (`0` -> default linear budget).
    pub heap_reserve_mib: u16,
    /// Offset `60..64`: Active `DEBUG_MASK_*` debug-draw bitmask (`0` = disabled unless `WORLD_FLAG_DEBUG_DRAW_ENABLED`).
    pub debug_draw_mask: u32,

    // ── Cache line 1 (64..128): Physics gravity, camera & world bounds ───────────────────────
    /// Offset `64..76`: Gravity vector `[gx, gy, gz]` in m/s^2.
    pub gravity: [f32; 3],
    /// Offset `76..80`: Initial vertical camera FOV in radians (`0` -> default).
    pub camera_fov_y_rad: f32,
    /// Offset `80..92`: Initial camera position `[x, y, z]`.
    pub camera_pos: [f32; 3],
    /// Offset `92..96`: Initial viewport aspect ratio (`w / h`, `0` -> default).
    pub camera_aspect: f32,
    /// Offset `96..112`: Initial normalized camera quaternion `[qx, qy, qz, qw]`.
    pub camera_quat: [f32; 4],
    /// Offset `112..116`: Camera near clip plane in meters (`0` -> default).
    pub camera_near: f32,
    /// Offset `116..120`: Camera far clip plane in meters (`0` -> default).
    pub camera_far: f32,
    /// Offset `120..124`: Frustum culling radial padding in meters.
    pub camera_frustum_pad: f32,
    /// Offset `124..128`: Half-extent of the active simulation bounds in meters (`0` -> default).
    pub world_bounds_half_extent: f32,

    // ── Cache line 2 (128..192): Embedded deterministic AI budget configuration ──────────────
    /// Offset `128..192`: Embedded 64-byte [`crate::ai::AiBudgetConfig`].
    pub ai_budget: crate::ai::AiBudgetConfig,

    // ── Cache line 3 (192..256): Polish, nav, animation & scene handshake fields ────────────
    /// Offset `192..196`: Polish GPU residency VRAM budget in KiB (`0` -> default).
    pub polish_vram_budget_kib: u32,
    /// Offset `196..200`: Polish target frame budget in microseconds (`0` -> default).
    pub polish_target_frame_us: u32,
    /// Offset `200..202`: Maximum in-flight GPU uploads (`0` -> default).
    pub polish_max_in_flight: u16,
    /// Offset `202..203`: Adaptive quality governor mode (`0` = default).
    pub polish_governor_mode: u8,
    /// Offset `203..204`: Polish configuration bitflags.
    pub polish_flags: u8,
    /// Offset `204..206`: Navigation grid cell size in Q8.8 meters (`0` -> default `1.0m = 256`).
    pub nav_cell_size_q8: u16,
    /// Offset `206..207`: Maximum concurrent nav goal slots (`0` -> default).
    pub nav_max_goals: u8,
    /// Offset `207..208`: Navigation initialization bitflags.
    pub nav_flags: u8,
    /// Offset `208..210`: Requested nav grid width in cells (`0` -> default).
    pub nav_grid_w: u16,
    /// Offset `210..212`: Requested nav grid height in cells (`0` -> default).
    pub nav_grid_h: u16,
    /// Offset `212..216`: Requested nav world origin X in meters.
    pub nav_origin_x: f32,
    /// Offset `216..220`: Requested nav world origin Z in meters.
    pub nav_origin_z: f32,
    /// Offset `220..224`: Mode-specific difficulty preset.
    pub difficulty: u32,
    /// Offset `224..228`: First animated cohort bucket index (`0..63`).
    pub anim_cohort_first: u32,
    /// Offset `228..232`: Number of animated cohort buckets (`0..64`).
    pub anim_cohort_count: u32,
    /// Offset `232..236`: Starting AoSoA chunk index for animated crowd entities.
    pub anim_chunk_base: u32,
    /// Offset `236..240`: Expected committed GCOL scene hash low 32 bits (`0` = ignore).
    pub scene_hash_lo: u32,
    /// Offset `240..244`: Expected committed GCOL scene hash high 32 bits (`0` = ignore).
    pub scene_hash_hi: u32,
    /// Offset `244..256`: Reserved configuration words (must be `0`).
    pub _reserved: [u32; 3],
}

const _: () = assert!(core::mem::size_of::<WorldConfig>() == 256);
const _: () = assert!(core::mem::align_of::<WorldConfig>() == 64);

impl WorldConfig {
    pub const SIZE: usize = 256;
    pub const ALIGN: usize = 64;

    /// Strictly all-zero bit pattern so static config instances reside in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            abi_version: 0,
            struct_bytes: 0,
            layout_hash_lo: 0,
            layout_hash_hi: 0,
            mode: 0,
            flags: 0,
            body_capacity: 0,
            light_capacity: 0,
            static_box_count: 0,
            dynamic_shape_count: 0,
            cohort_count: 0,
            seed: 0,
            fixed_tick_hz: 0,
            max_substeps: 0,
            solver_iterations: 0,
            heap_reserve_mib: 0,
            debug_draw_mask: 0,
            gravity: [0.0; 3],
            camera_fov_y_rad: 0.0,
            camera_pos: [0.0; 3],
            camera_aspect: 0.0,
            camera_quat: [0.0; 4],
            camera_near: 0.0,
            camera_far: 0.0,
            camera_frustum_pad: 0.0,
            world_bounds_half_extent: 0.0,
            ai_budget: crate::ai::AiBudgetConfig::zeroed(),
            polish_vram_budget_kib: 0,
            polish_target_frame_us: 0,
            polish_max_in_flight: 0,
            polish_governor_mode: 0,
            polish_flags: 0,
            nav_cell_size_q8: 0,
            nav_max_goals: 0,
            nav_flags: 0,
            nav_grid_w: 0,
            nav_grid_h: 0,
            nav_origin_x: 0.0,
            nav_origin_z: 0.0,
            difficulty: 0,
            anim_cohort_first: 0,
            anim_cohort_count: 0,
            anim_chunk_base: 0,
            scene_hash_lo: 0,
            scene_hash_hi: 0,
            _reserved: [0; 3],
        }
    }

    /// Valid ABI v4 configuration with `WORLD_CONFIG_MAGIC`, `GERRY_ABI_VERSION`, `struct_bytes = 256`,
    /// `GERRY_ABI_LAYOUT_HASH`, and `WORLD_FLAG_STRICT_ABI_HASH`.
    #[inline]
    pub const fn initial() -> Self {
        let mut cfg = Self::zeroed();
        cfg.magic = WORLD_CONFIG_MAGIC;
        cfg.abi_version = crate::GERRY_ABI_VERSION;
        cfg.struct_bytes = Self::SIZE as u32;
        cfg.layout_hash_lo = crate::GERRY_ABI_LAYOUT_HASH_LO;
        cfg.layout_hash_hi = crate::GERRY_ABI_LAYOUT_HASH_HI;
        cfg.flags = WORLD_FLAG_STRICT_ABI_HASH;
        cfg.fixed_tick_hz = 60;
        cfg.max_substeps = 4;
        cfg.solver_iterations = 4;
        cfg
    }
}

impl WorldConfig {
    /// AI quality tier override (`AI_QUALITY_*`, `0` = auto).
    #[inline]
    pub const fn ai_quality_tier(&self) -> u32 {
        self.ai_budget.quality_tier
    }
    #[inline]
    pub fn set_ai_quality_tier(&mut self, tier: u32) {
        self.ai_budget.quality_tier = tier;
    }

    /// Brain evaluations per tick override (`0` = preset).
    #[inline]
    pub const fn ai_think_per_tick(&self) -> u32 {
        self.ai_budget.ai_think_per_tick
    }
    #[inline]
    pub fn set_ai_think_per_tick(&mut self, v: u32) {
        self.ai_budget.ai_think_per_tick = v;
    }

    /// Line-of-sight rays per tick override (`0` = preset).
    #[inline]
    pub const fn los_rays_per_tick(&self) -> u32 {
        self.ai_budget.los_rays_per_tick
    }
    #[inline]
    pub fn set_los_rays_per_tick(&mut self, v: u32) {
        self.ai_budget.los_rays_per_tick = v;
    }

    /// Flow-field cells expanded per tick override (`0` = preset).
    #[inline]
    pub const fn nav_slice_cells(&self) -> u32 {
        self.ai_budget.nav_slice_cells
    }
    #[inline]
    pub fn set_nav_slice_cells(&mut self, v: u32) {
        self.ai_budget.nav_slice_cells = v;
    }

    /// A* / portal node expansions per tick override (`0` = preset).
    #[inline]
    pub const fn astar_expansions_per_tick(&self) -> u32 {
        self.ai_budget.astar_expansions_per_tick
    }
    #[inline]
    pub fn set_astar_expansions_per_tick(&mut self, v: u32) {
        self.ai_budget.astar_expansions_per_tick = v;
    }

    /// Near-field avoidance agents per tick override (`0` = preset).
    #[inline]
    pub const fn avoid_max_near(&self) -> u32 {
        self.ai_budget.avoid_max_near
    }
    #[inline]
    pub fn set_avoid_max_near(&mut self, v: u32) {
        self.ai_budget.avoid_max_near = v;
    }

    /// Maximum active AI agents override (`0` = preset).
    #[inline]
    pub const fn ai_max_agents(&self) -> u32 {
        self.ai_budget.max_agents
    }
    #[inline]
    pub fn set_ai_max_agents(&mut self, v: u32) {
        self.ai_budget.max_agents = v;
    }

    /// Initial `DEBUG_MASK_*` categories (`0` = debug draw disabled).
    #[inline]
    pub const fn ai_debug_mask(&self) -> u32 {
        self.debug_draw_mask | self.ai_budget.debug_mask
    }
    #[inline]
    pub fn set_ai_debug_mask(&mut self, v: u32) {
        self.debug_draw_mask = v;
        self.ai_budget.debug_mask = v;
    }

    /// Resets every AI/nav budget override word to `0` (preset defaults).
    #[inline]
    pub fn clear_ai_budget_overrides(&mut self) {
        self.ai_budget = crate::ai::AiBudgetConfig::zeroed();
        self.debug_draw_mask = 0;
    }
}

impl Default for WorldConfig {
    #[inline]
    fn default() -> Self {
        Self::initial()
    }
}

/// 32-byte dynamic spawn collider shape palette entry (`DynamicShapeSpec` avoids GCOL `SHAP` clash).
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct DynamicShapeSpec {
    /// Offset `0..1`: Shape primitive kind (`DYNAMIC_SHAPE_*`).
    pub kind: u8,
    /// Offset `1..2`: Physics material preset index.
    pub phys_material: u8,
    /// Offset `2..3`: Default render cohort bucket (`0..31`).
    pub cohort_bucket: u8,
    /// Offset `3..4`: Shape flags (`SHAPE_FLAG_*`).
    pub flags: u8,
    /// Offset `4..16`: Shape half-extents `[hx, hy, hz]` (sphere radius in `hx`).
    pub half_extents: [f32; 3],
    /// Offset `16..20`: Material density (`kg/m^3` or `kg/m^2`).
    pub density: f32,
    /// Offset `20..24`: Friction coefficient.
    pub friction: f32,
    /// Offset `24..28`: Restitution coefficient.
    pub restitution: f32,
    /// Offset `28..32`: Packed `(membership_u16 << 16) | filter_u16` (`0` = all groups).
    pub collision_groups_u32: u32,
}

const _: () = assert!(core::mem::size_of::<DynamicShapeSpec>() == 32);
const _: () = assert!(core::mem::align_of::<DynamicShapeSpec>() == 16);
const _: () = assert!(core::mem::offset_of!(DynamicShapeSpec, collision_groups_u32) == 28);

impl DynamicShapeSpec {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            kind: 0,
            phys_material: 0,
            cohort_bucket: 0,
            flags: 0,
            half_extents: [0.0; 3],
            density: 0.0,
            friction: 0.0,
            restitution: 0.0,
            collision_groups_u32: 0,
        }
    }
}

impl Default for DynamicShapeSpec {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 32-byte (`align(16)`) cohort archetype descriptor shared between `WorldBuildTables` and renderer buckets.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct CohortArchetype {
    /// Offset `0..4`: Registered mesh handle ID.
    pub mesh_id: u32,
    /// Offset `4..8`: Registered material handle ID.
    pub material_id: u32,
    /// Offset `8..12`: Cohort behavior flags (`COHORT_FLAG_*`).
    pub flags: u32,
    /// Offset `12..16`: Raw AI binding word (`0` = no AI binding).
    pub ai_word: u32,
    /// Offset `16..20`: Default world-space bounding radius in meters (`0` = engine default).
    pub bound_radius: f32,
    /// Offset `20..24`: Packed LOD tier policy / Q8.8 SSE bias (`0` = default).
    pub lod_policy: u32,
    /// Offset `24..32`: Reserved padding (must be `0`).
    pub _reserved: [u32; 2],
}

const _: () = assert!(core::mem::size_of::<CohortArchetype>() == 32);
const _: () = assert!(core::mem::align_of::<CohortArchetype>() == 16);

impl CohortArchetype {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            mesh_id: 0,
            material_id: 0,
            flags: 0,
            ai_word: 0,
            bound_radius: 0.0,
            lod_policy: 0,
            _reserved: [0; 2],
        }
    }
}

impl CohortArchetype {
    /// Raw AI binding word (`0` = no AI binding).
    #[inline]
    pub const fn ai_word(&self) -> u32 {
        self.ai_word
    }
    #[inline]
    pub fn set_ai_word(&mut self, word: u32) {
        self.ai_word = word;
    }
    #[inline]
    pub const fn ai_enabled(&self) -> bool {
        (self.ai_word & COHORT_AI_FLAG_ENABLED) != 0
    }
    #[inline]
    pub const fn ai_targetable(&self) -> bool {
        (self.ai_word & COHORT_AI_FLAG_TARGETABLE) != 0
    }
    #[inline]
    pub const fn ai_nav(&self) -> bool {
        (self.ai_word & COHORT_AI_FLAG_NAV) != 0
    }
    #[inline]
    pub const fn ai_brain(&self) -> u8 {
        ((self.ai_word & COHORT_AI_BRAIN_MASK) >> COHORT_AI_BRAIN_SHIFT) as u8
    }
    #[inline]
    pub const fn ai_faction(&self) -> u8 {
        ((self.ai_word & COHORT_AI_FACTION_MASK) >> COHORT_AI_FACTION_SHIFT) as u8
    }
    #[inline]
    pub const fn ai_archetype(&self) -> u8 {
        ((self.ai_word & COHORT_AI_ARCHETYPE_MASK) >> COHORT_AI_ARCHETYPE_SHIFT) as u8
    }
    #[inline]
    pub const fn ai_lod(&self) -> u8 {
        ((self.ai_word & COHORT_AI_LOD_MASK) >> COHORT_AI_LOD_SHIFT) as u8
    }
}

impl Default for CohortArchetype {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 4,096-byte pre-init shape and cohort lookup tables populated before `sim_init_configured()`.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct WorldBuildTables {
    /// Offset `0..2048`: `64` dynamic spawn shape palette entries.
    pub shapes: [DynamicShapeSpec; GAME_MAX_DYNAMIC_SHAPES],
    /// Offset `2048..4096`: `64` render cohort archetype entries.
    pub cohorts: [CohortArchetype; GAME_MAX_COHORTS],
}

const _: () = assert!(core::mem::size_of::<WorldBuildTables>() == 4096);
const _: () = assert!(core::mem::align_of::<WorldBuildTables>() == 64);

impl WorldBuildTables {
    pub const SIZE: usize = 4096;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            shapes: [DynamicShapeSpec::zeroed(); GAME_MAX_DYNAMIC_SHAPES],
            cohorts: [CohortArchetype::zeroed(); GAME_MAX_COHORTS],
        }
    }
}

impl Default for WorldBuildTables {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 256-byte (`[f32; 64]`, align 64) generic gameplay -> UI state snapshot buffer.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct GameUiStateBuffer {
    /// Offset `0..256`: `64` generic `f32` HUD state slots mapped by the game manifest.
    pub slots: [f32; GAME_UI_SLOTS],
}

const _: () = assert!(core::mem::size_of::<GameUiStateBuffer>() == 256);
const _: () = assert!(core::mem::align_of::<GameUiStateBuffer>() == 64);

impl GameUiStateBuffer {
    pub const SIZE: usize = 256;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            slots: [0.0; GAME_UI_SLOTS],
        }
    }
}

impl Default for GameUiStateBuffer {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
