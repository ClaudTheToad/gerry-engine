//! AI Director, Perception Budget, Telemetry, Debug-Draw Ring \u0026 Flight Recorder ABI (`crates/gerry-abi`).
//!
//! All structures are `#[repr(C)]`, `Pod + Zeroable`, strictly all-zero `zeroed()` constructible
//! (so `.bss`-resident instances never spill into Wasm `.data`), and verified at compile time via
//! `size_of` / `align_of` / `offset_of!` asserts.
//!
//! Exposed through the `SimFeatureTableEntry` table under [`crate::FEATURE_AI`] (`AiInfo`) and
//! [`crate::FEATURE_DEBUG_DRAW`] (`DebugDrawBuffer`).
//!
//! # Determinism Contract
//! Every budget in [`AiBudgetConfig`] is an **integer work-unit ceiling** (rays, thinks, node
//! expansions, cells) — never a wall-clock duration — so a Pixel 6 (`AI_QUALITY_MOBILE`) and a
//! Ryzen 7950X3D (`AI_QUALITY_ULTRA`) running the same preset replay bit-identically.
//!
//! # AI Command Payload Contract (`GameCommand`, opcodes `136..=159`, arm `GameCommandPayload::ai`)
//! | Opcode | `target` | `aux16` | `AiPayload` |
//! |---|---|---|---|
//! | `GAME_OP_AI_CONFIGURE` (136) | `0` | budget word index (`AI_BUDGET_WORD_*`) or `AI_CONFIGURE_APPLY_PRESET` | `arg0` = value bits (or preset tier) |
//! | `GAME_OP_AI_AGENT_SET` (137) | agent handle | archetype id (`0..64`) | `arg0` = [`pack_ai_agent_word`], `pos` = home anchor, `scalar` = leash radius m |
//! | `GAME_OP_AI_AGENT_REMOVE` (138) | agent handle | `0` | unused |
//! | `GAME_OP_AI_FACTION_RELATION` (139) | `0` | faction A | `arg0` = faction B, `arg1` = `AI_RELATION_*`; `flags` bit 0 = symmetric |
//! | `GAME_OP_AI_SET_TARGET` (140) | agent handle | priority | `arg0` = target handle (`GAME_NONE_ENTITY` clears), `pos` = fallback point |
//! | `GAME_OP_AI_MARK_TARGETABLE` (141) | entity handle | faction | `arg0` = `1` targetable / `0` not, `scalar` = threat weight |
//! | `GAME_OP_AI_EMIT_NOISE` (142) | source handle or `GAME_NONE_ENTITY` | faction | `pos` = origin, `scalar` = loudness radius m, `arg0` = noise kind |
//! | `GAME_OP_AI_TACTICAL_QUERY` (143) | agent handle | `AI_TACTICAL_QUERY_*` | `pos` = threat point, `scalar` = search radius m, `arg0` = request id |
//! | `GAME_OP_AI_SET_DEBUG_MASK` (144) | `0` | `0` | `arg0` = `DEBUG_MASK_*`, `arg1` = agent filter (`GAME_NONE_ENTITY` = all) |
//! | `GAME_OP_AI_DEF_SET` (145) | `0` | archetype id (`0..64`) | `arg0` = `AI_DEF_FIELD_*`, `arg1` = value bits (`f32::to_bits` for real fields) |
//! | `GAME_OP_AI_SET_LOD_TIER` (146) | agent handle | `AI_LOD_*` or `AI_LOD_AUTO` | unused |
//! | `GAME_OP_AI_TUNE_AGENT` (147) | agent handle | `AI_TUNE_FLAG_*` bitmask (`0` = apply non-zero packed fields) | `arg0` = [`pack_ai_agent_ext_word`] (optional `navSlotPlus1 << 16`), `scalar` = ORCA horizon s |
//! | `GAME_OP_AI_INFLUENCE_STAMP` (148) | `0` | `AI_INFLUENCE_LAYER_*` (`0` = danger, `1` = threat, `2` = ally) | `pos` = center, `scalar` = radius m, `arg0` = strength `f32::to_bits` |

use crate::game::WorldConfig;
use bytemuck::{Pod, Zeroable};

/// AI sub-ABI major version (`v1`).
pub const AI_ABI_VERSION_MAJOR: u32 = 1;
/// AI sub-ABI minor version (`v1.0`).
pub const AI_ABI_VERSION_MINOR: u32 = 0;
/// Packed AI sub-ABI version `(major << 16) | minor` (`0x0001_0000`), stored in `SimFeatureTableEntry::version`.
pub const AI_ABI_VERSION: u32 = (AI_ABI_VERSION_MAJOR << 16) | AI_ABI_VERSION_MINOR;

/// Magic identifier `"AII1"` little-endian (`0x3149_4941`) for [`AiInfo`].
pub const AI_INFO_MAGIC: u32 = 0x3149_4941;
/// Magic identifier `"DBG1"` little-endian (`0x3147_4244`) for [`DebugDrawBufferHeader`].
pub const AI_DEBUG_MAGIC: u32 = 0x3147_4244;

// Deterministic device quality tiers (`AiBudgetConfig::quality_tier`, `WorldConfig` AI override word 0).
/// Auto: resolve to [`AI_QUALITY_BALANCED`] inside the simulation (host may pick a tier explicitly).
pub const AI_QUALITY_AUTO: u32 = 0;
/// Mobile baseline (Pixel 6 class, 4 big-core budget).
pub const AI_QUALITY_MOBILE: u32 = 1;
/// Balanced (mid-range laptop / Steam Deck class).
pub const AI_QUALITY_BALANCED: u32 = 2;
/// Desktop (modern 8-core desktop class).
pub const AI_QUALITY_DESKTOP: u32 = 3;
/// Ultra (Ryzen 9 7950X3D class).
pub const AI_QUALITY_ULTRA: u32 = 4;
/// Number of quality tiers including `AI_QUALITY_AUTO` (`5`).
pub const AI_QUALITY_TIER_COUNT: u32 = 5;

/// Maximum distinct factions (`64`, hostility matrix stored as `[u64; 64]`).
pub const AI_MAX_FACTIONS: usize = 64;
/// Maximum distinct AI archetype definitions (`64`).
pub const AI_MAX_ARCHETYPES: usize = 64;
/// Maximum simultaneous AI agents / targets (`51_200`, matching the `AoSoAWorld` entity cap).
pub const AI_MAX_AGENTS: u32 = 51_200;
/// Hard cap on near-field avoidance agents per tick (`4096`, matching `nav::NAV_MAX_NEAR_AGENTS`).
pub const AI_AVOID_MAX_NEAR_CAP: u32 = 4096;
/// Hard cap on separation neighbour candidates per agent (`24`, matching `nav::NAV_K_CAND`).
pub const AI_AVOID_K_CAND_CAP: u32 = 24;
/// Minimum / maximum flow-field BFS/Dijkstra cells expanded per tick.
pub const AI_NAV_SLICE_CELLS_MIN: u32 = 256;
pub const AI_NAV_SLICE_CELLS_MAX: u32 = 65_536;

// Brain kinds (`u8`, raw discriminants — no Rust enums across the Wasm boundary).
pub const AI_BRAIN_NONE: u8 = 0;
pub const AI_BRAIN_CROWD_FSM: u8 = 1;
pub const AI_BRAIN_FSM: u8 = 2;
pub const AI_BRAIN_UTILITY: u8 = 3;
pub const AI_BRAIN_BEHAVIOR_TREE: u8 = 4;

// LOD tiers (`u8`).
pub const AI_LOD_FULL: u8 = 0;
pub const AI_LOD_REDUCED: u8 = 1;
pub const AI_LOD_CROWD: u8 = 2;
pub const AI_LOD_DORMANT: u8 = 3;
/// Number of LOD tiers (`4`).
pub const AI_LOD_TIER_COUNT: usize = 4;
/// `GAME_OP_AI_SET_LOD_TIER` `aux16` sentinel restoring automatic distance-based LOD.
pub const AI_LOD_AUTO: u16 = 0x00FF;

// Faction relations (`GAME_OP_AI_FACTION_RELATION` `arg1`).
pub const AI_RELATION_NEUTRAL: u32 = 0;
pub const AI_RELATION_HOSTILE: u32 = 1;
pub const AI_RELATION_FRIENDLY: u32 = 2;

// Tactical query kinds (`GAME_OP_AI_TACTICAL_QUERY` `aux16`).
pub const AI_TACTICAL_QUERY_COVER: u16 = 1;
pub const AI_TACTICAL_QUERY_FLANK: u16 = 2;
pub const AI_TACTICAL_QUERY_RETREAT: u16 = 3;
pub const AI_TACTICAL_QUERY_AMBUSH: u16 = 4;

// Tactical agent roles (`HotAgentArrays::goal_role` bits `5..=7`).
pub const AI_ROLE_AUTO: u8 = 0;
pub const AI_ROLE_VANGUARD: u8 = 1;
pub const AI_ROLE_FLANKER: u8 = 2;
pub const AI_ROLE_SUPPRESSOR: u8 = 3;
pub const AI_ROLE_SCOUT: u8 = 4;
pub const AI_ROLE_GUARD: u8 = 5;
/// Number of defined tactical roles (`6`; `6..=7` behave as `AI_ROLE_AUTO`).
pub const AI_ROLE_COUNT: u8 = 6;
/// Sentinel indicating no explicit `NavTileCache` goal ID (`0..30` valid, `31` = none).
pub const AI_NO_TILED_GOAL: u8 = 31;

// Archetype definition fields (`GAME_OP_AI_DEF_SET` `arg0`).
pub const AI_DEF_FIELD_BRAIN_KIND: u32 = 0;
pub const AI_DEF_FIELD_MOVE_SPEED: u32 = 1;
pub const AI_DEF_FIELD_SIGHT_RANGE: u32 = 2;
pub const AI_DEF_FIELD_SIGHT_FOV_COS: u32 = 3;
pub const AI_DEF_FIELD_HEARING_RANGE: u32 = 4;
pub const AI_DEF_FIELD_ATTACK_RANGE: u32 = 5;
pub const AI_DEF_FIELD_ATTACK_COOLDOWN_TICKS: u32 = 6;
pub const AI_DEF_FIELD_MAX_HP: u32 = 7;
pub const AI_DEF_FIELD_PREFERRED_RANGE: u32 = 8;
pub const AI_DEF_FIELD_FLAGS: u32 = 9;
pub const AI_DEF_FIELD_ATTACK_TOKEN_COST: u32 = 10;
pub const AI_DEF_FIELD_STRAFE_WEIGHT: u32 = 11;
pub const AI_DEF_FIELD_SEPARATION_RADIUS: u32 = 12;
pub const AI_DEF_FIELD_TACTICAL_COOLDOWN_TICKS: u32 = 13;
pub const AI_DEF_FIELD_FORGET_TTL_TICKS: u32 = 14;
/// Number of archetype definition fields (`15`).
pub const AI_DEF_FIELD_COUNT: u32 = 15;

// `AiBudgetConfig` 32-bit word indices targeted by `GAME_OP_AI_CONFIGURE` (`aux16`).
pub const AI_BUDGET_WORD_QUALITY_TIER: u16 = 0;
pub const AI_BUDGET_WORD_LOS_RAYS_PER_TICK: u16 = 1;
pub const AI_BUDGET_WORD_AI_THINK_PER_TICK: u16 = 2;
pub const AI_BUDGET_WORD_ASTAR_EXPANSIONS_PER_TICK: u16 = 3;
pub const AI_BUDGET_WORD_NAV_SLICE_CELLS: u16 = 4;
pub const AI_BUDGET_WORD_AVOID_MAX_NEAR: u16 = 5;
pub const AI_BUDGET_WORD_AVOID_K_CAND: u16 = 6;
pub const AI_BUDGET_WORD_MAX_AGENTS: u16 = 7;
pub const AI_BUDGET_WORD_NOISE_EVENTS_PER_TICK: u16 = 8;
pub const AI_BUDGET_WORD_ATTACK_TOKENS: u16 = 9;
pub const AI_BUDGET_WORD_LOD_FULL_RADIUS_M: u16 = 10;
pub const AI_BUDGET_WORD_LOD_REDUCED_RADIUS_M: u16 = 11;
pub const AI_BUDGET_WORD_LOD_CROWD_RADIUS_M: u16 = 12;
pub const AI_BUDGET_WORD_LOD_PERIOD_TICKS: u16 = 13;
pub const AI_BUDGET_WORD_DEBUG_MASK: u16 = 14;
/// Number of writable `AiBudgetConfig` words (`15`; word `15` is reserved).
pub const AI_BUDGET_WORD_COUNT: u16 = 15;
/// `GAME_OP_AI_CONFIGURE` `aux16` sentinel: replace the whole budget with preset tier `arg0`.
pub const AI_CONFIGURE_APPLY_PRESET: u16 = 0xFFFF;

// `AI_AGENT_SET` packed agent word (`AiPayload::arg0`): brain | faction << 8 | lod << 16 | flags << 24.
pub const AI_AGENT_WORD_BRAIN_SHIFT: u32 = 0;
pub const AI_AGENT_WORD_FACTION_SHIFT: u32 = 8;
pub const AI_AGENT_WORD_LOD_SHIFT: u32 = 16;
pub const AI_AGENT_WORD_FLAGS_SHIFT: u32 = 24;
/// Agent flag: entity is also registered as a targetable for opposing factions.
pub const AI_AGENT_FLAG_TARGETABLE: u8 = 1 << 0;
/// Agent flag: entity steers via `NavWorld` flow fields / tiles.
pub const AI_AGENT_FLAG_NAV: u8 = 1 << 1;
/// Agent flag: agent participates in attack-token arbitration.
pub const AI_AGENT_FLAG_USES_ATTACK_TOKENS: u8 = 1 << 2;
/// Agent flag: agent may emit noise / alert neighbours.
pub const AI_AGENT_FLAG_ALERTS_SQUAD: u8 = 1 << 3;

/// Packs the `GAME_OP_AI_AGENT_SET` `arg0` agent word.
#[inline]
pub const fn pack_ai_agent_word(brain: u8, faction: u8, lod: u8, flags: u8) -> u32 {
    ((brain as u32) << AI_AGENT_WORD_BRAIN_SHIFT)
        | (((faction as u32) & 0x3F) << AI_AGENT_WORD_FACTION_SHIFT)
        | (((lod as u32) & 0xFF) << AI_AGENT_WORD_LOD_SHIFT)
        | ((flags as u32) << AI_AGENT_WORD_FLAGS_SHIFT)
}

/// Unpacks `(brain, faction, lod, flags)` from a `GAME_OP_AI_AGENT_SET` agent word.
#[inline]
pub const fn unpack_ai_agent_word(word: u32) -> (u8, u8, u8, u8) {
    (
        (word >> AI_AGENT_WORD_BRAIN_SHIFT) as u8,
        ((word >> AI_AGENT_WORD_FACTION_SHIFT) & 0x3F) as u8,
        (word >> AI_AGENT_WORD_LOD_SHIFT) as u8,
        (word >> AI_AGENT_WORD_FLAGS_SHIFT) as u8,
    )
}

// `AI_AGENT_SET` optional `arg1` / `AI_TUNE_AGENT` `arg0` extended packing:
// tiledGoalPlus1 (0..6) | role << 6 (6..9) | btTreeId << 9 (9..12) | personalityBias << 12 (12..16) | navSlotPlus1 << 16 (16..19).
pub const AI_AGENT_EXT_TILED_GOAL_SHIFT: u32 = 0;
pub const AI_AGENT_EXT_ROLE_SHIFT: u32 = 6;
pub const AI_AGENT_EXT_BT_TREE_SHIFT: u32 = 9;
pub const AI_AGENT_EXT_BIAS_SHIFT: u32 = 12;
pub const AI_AGENT_EXT_NAV_SLOT_SHIFT: u32 = 16;

// `GAME_OP_AI_TUNE_AGENT` `aux16` update mask bits (`0` = apply non-zero fields automatically).
pub const AI_TUNE_FLAG_TILED_GOAL: u16 = 1 << 0;
pub const AI_TUNE_FLAG_ROLE: u16 = 1 << 1;
pub const AI_TUNE_FLAG_BT_TREE: u16 = 1 << 2;
pub const AI_TUNE_FLAG_NAV_SLOT: u16 = 1 << 3;
pub const AI_TUNE_FLAG_PERSONALITY: u16 = 1 << 4;
pub const AI_TUNE_FLAG_ORCA_HORIZON: u16 = 1 << 5;

// `GAME_OP_AI_INFLUENCE_STAMP` `aux16` layer discriminants.
pub const AI_INFLUENCE_LAYER_DANGER: u16 = 0;
pub const AI_INFLUENCE_LAYER_THREAT: u16 = 1;
pub const AI_INFLUENCE_LAYER_ALLY: u16 = 2;

/// Packs the optional `GAME_OP_AI_AGENT_SET` `arg1` extended word (`0` = auto-seeded backward compatible).
#[inline]
pub const fn pack_ai_agent_ext_word(
    tiled_goal_plus_1: u8,
    role: u8,
    bt_tree_id: u8,
    personality_bias: u8,
) -> u32 {
    (((tiled_goal_plus_1 as u32) & 0x3F) << AI_AGENT_EXT_TILED_GOAL_SHIFT)
        | (((role as u32) & 0x07) << AI_AGENT_EXT_ROLE_SHIFT)
        | (((bt_tree_id as u32) & 0x07) << AI_AGENT_EXT_BT_TREE_SHIFT)
        | (((personality_bias as u32) & 0x0F) << AI_AGENT_EXT_BIAS_SHIFT)
}

/// Unpacks `(tiled_goal_plus_1, role, bt_tree_id, personality_bias)` from `arg1`.
#[inline]
pub const fn unpack_ai_agent_ext_word(word: u32) -> (u8, u8, u8, u8) {
    (
        ((word >> AI_AGENT_EXT_TILED_GOAL_SHIFT) & 0x3F) as u8,
        ((word >> AI_AGENT_EXT_ROLE_SHIFT) & 0x07) as u8,
        ((word >> AI_AGENT_EXT_BT_TREE_SHIFT) & 0x07) as u8,
        ((word >> AI_AGENT_EXT_BIAS_SHIFT) & 0x0F) as u8,
    )
}

// `AiInfo::flags` bitmasks.
pub const AI_INFO_FLAG_ENABLED: u32 = 1 << 0;
pub const AI_INFO_FLAG_DEBUG_DRAW: u32 = 1 << 1;
pub const AI_INFO_FLAG_FLIGHT_RECORDER: u32 = 1 << 2;
pub const AI_INFO_FLAG_BUDGET_SATURATED: u32 = 1 << 3;

// Debug-draw category bitmasks (`DEBUG_MASK_*`, `AiBudgetConfig::debug_mask`, `DebugDrawPrimitive::category`).
pub const DEBUG_MASK_NONE: u32 = 0;
pub const DEBUG_MASK_PERCEPTION: u32 = 1 << 0;
pub const DEBUG_MASK_LOS: u32 = 1 << 1;
pub const DEBUG_MASK_NAV_PATH: u32 = 1 << 2;
pub const DEBUG_MASK_FLOW_FIELD: u32 = 1 << 3;
pub const DEBUG_MASK_AVOIDANCE: u32 = 1 << 4;
pub const DEBUG_MASK_TARGETS: u32 = 1 << 5;
pub const DEBUG_MASK_BRAIN_STATE: u32 = 1 << 6;
pub const DEBUG_MASK_NOISE: u32 = 1 << 7;
pub const DEBUG_MASK_TACTICAL: u32 = 1 << 8;
pub const DEBUG_MASK_LOD: u32 = 1 << 9;
pub const DEBUG_MASK_ATTACK_TOKENS: u32 = 1 << 10;
/// Every defined debug category (`0x7FF`).
pub const DEBUG_MASK_ALL: u32 = (1 << 11) - 1;

// Debug primitive kinds (`DebugDrawPrimitive::kind`).
pub const DEBUG_PRIM_NONE: u8 = 0;
/// Line segment `p0 -> p1`.
pub const DEBUG_PRIM_LINE: u8 = 1;
/// Sphere centered at `p0`, radius `p1[0]`.
pub const DEBUG_PRIM_SPHERE: u8 = 2;
/// Axis-aligned box `[p0 .. p1]` (min, max).
pub const DEBUG_PRIM_AABB: u8 = 3;
/// Arrow `p0 -> p1`.
pub const DEBUG_PRIM_ARROW: u8 = 4;
/// Point marker at `p0`, size `p1[0]`.
pub const DEBUG_PRIM_POINT: u8 = 5;
/// Ground circle centered at `p0`, radius `p1[0]`.
pub const DEBUG_PRIM_CIRCLE: u8 = 6;

/// Debug primitive flag: depth test disabled (always on top).
pub const DEBUG_PRIM_FLAG_NO_DEPTH: u8 = 1 << 0;
/// Debug primitive flag: persists until cleared (otherwise per-frame).
pub const DEBUG_PRIM_FLAG_PERSIST: u8 = 1 << 1;

/// Fixed debug primitive ring capacity (`4096 * 32 B = 128 KiB`).
pub const DEBUG_DRAW_MAX_PRIMITIVES: usize = 4096;

// Flight recorder entry kinds (`AiFlightRecord::kind`).
pub const AI_FLIGHT_NONE: u8 = 0;
pub const AI_FLIGHT_STATE_CHANGE: u8 = 1;
pub const AI_FLIGHT_TARGET_ACQUIRED: u8 = 2;
pub const AI_FLIGHT_TARGET_LOST: u8 = 3;
pub const AI_FLIGHT_ATTACK: u8 = 4;
pub const AI_FLIGHT_DAMAGED: u8 = 5;
pub const AI_FLIGHT_NOISE: u8 = 6;
pub const AI_FLIGHT_BUDGET_DEFERRED: u8 = 7;
pub const AI_FLIGHT_TACTICAL: u8 = 8;

/// Fixed flight-recorder ring capacity (`1024 * 32 B = 32 KiB`).
pub const AI_FLIGHT_RECORD_CAPACITY: usize = 1024;

/// 64-byte (`align(16)`) deterministic integer work-unit budget for the AI director.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct AiBudgetConfig {
    /// Offset `0..4`: Resolved quality tier (`AI_QUALITY_*`).
    pub quality_tier: u32,
    /// Offset `4..8`: Boolean line-of-sight raycasts per 60 Hz tick (`StaticScene::segment_blocked`).
    pub los_rays_per_tick: u32,
    /// Offset `8..12`: Agent brain evaluations (thinks) per tick across all LOD tiers.
    pub ai_think_per_tick: u32,
    /// Offset `12..16`: Local A* / tile-portal node expansions per tick.
    pub astar_expansions_per_tick: u32,
    /// Offset `16..20`: Flow-field BFS/Dijkstra cells expanded per tick.
    pub nav_slice_cells: u32,
    /// Offset `20..24`: Near-field avoidance agents per tick (`<= AI_AVOID_MAX_NEAR_CAP`).
    pub avoid_max_near: u32,
    /// Offset `24..28`: Separation neighbour candidates per agent (`1..=AI_AVOID_K_CAND_CAP`).
    pub avoid_k_cand: u32,
    /// Offset `28..32`: Maximum simultaneously active AI agents (`<= AI_MAX_AGENTS`).
    pub max_agents: u32,
    /// Offset `32..36`: Noise / alert propagation events processed per tick.
    pub noise_events_per_tick: u32,
    /// Offset `36..40`: Global simultaneous attack tokens (melee/ranged arbitration).
    pub attack_tokens: u32,
    /// Offset `40..44`: Camera/player distance (m) below which agents use `AI_LOD_FULL`.
    pub lod_full_radius_m: f32,
    /// Offset `44..48`: Distance (m) below which agents use `AI_LOD_REDUCED`.
    pub lod_reduced_radius_m: f32,
    /// Offset `48..52`: Distance (m) below which agents use `AI_LOD_CROWD` (beyond: `AI_LOD_DORMANT`).
    pub lod_crowd_radius_m: f32,
    /// Offset `52..56`: Think period in ticks per LOD tier `[full, reduced, crowd, dormant]` (`>= 1`).
    pub lod_period_ticks: [u8; AI_LOD_TIER_COUNT],
    /// Offset `56..60`: Active `DEBUG_MASK_*` categories (`0` = debug draw disabled).
    pub debug_mask: u32,
    /// Offset `60..64`: Reserved (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<AiBudgetConfig>() == 64);
const _: () = assert!(core::mem::align_of::<AiBudgetConfig>() == 16);
const _: () = assert!(core::mem::offset_of!(AiBudgetConfig, los_rays_per_tick) == 4);
const _: () = assert!(core::mem::offset_of!(AiBudgetConfig, lod_full_radius_m) == 40);
const _: () = assert!(core::mem::offset_of!(AiBudgetConfig, lod_period_ticks) == 52);
const _: () = assert!(core::mem::offset_of!(AiBudgetConfig, debug_mask) == 56);
const _: () = assert!(
    core::mem::offset_of!(AiBudgetConfig, debug_mask) == 4 * AI_BUDGET_WORD_DEBUG_MASK as usize
);

impl AiBudgetConfig {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 16;

    /// Strictly all-zero bit pattern so `.bss`-resident budgets never spill into `.data`.
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            quality_tier: 0,
            los_rays_per_tick: 0,
            ai_think_per_tick: 0,
            astar_expansions_per_tick: 0,
            nav_slice_cells: 0,
            avoid_max_near: 0,
            avoid_k_cand: 0,
            max_agents: 0,
            noise_events_per_tick: 0,
            attack_tokens: 0,
            lod_full_radius_m: 0.0,
            lod_reduced_radius_m: 0.0,
            lod_crowd_radius_m: 0.0,
            lod_period_ticks: [0; AI_LOD_TIER_COUNT],
            debug_mask: 0,
            _reserved: 0,
        }
    }

    /// Mobile preset (Pixel 6 class).
    #[inline]
    pub const fn mobile() -> Self {
        Self {
            quality_tier: AI_QUALITY_MOBILE,
            los_rays_per_tick: 48,
            ai_think_per_tick: 256,
            astar_expansions_per_tick: 1024,
            nav_slice_cells: 2048,
            avoid_max_near: 512,
            avoid_k_cand: 12,
            max_agents: 2048,
            noise_events_per_tick: 16,
            attack_tokens: 4,
            lod_full_radius_m: 18.0,
            lod_reduced_radius_m: 40.0,
            lod_crowd_radius_m: 80.0,
            lod_period_ticks: [2, 8, 16, 64],
            debug_mask: 0,
            _reserved: 0,
        }
    }

    /// Balanced preset (Steam Deck / mid-range laptop class; also the `AI_QUALITY_AUTO` default).
    #[inline]
    pub const fn balanced() -> Self {
        Self {
            quality_tier: AI_QUALITY_BALANCED,
            los_rays_per_tick: 128,
            ai_think_per_tick: 1024,
            astar_expansions_per_tick: 4096,
            nav_slice_cells: 4096,
            avoid_max_near: 2048,
            avoid_k_cand: 16,
            max_agents: 8192,
            noise_events_per_tick: 32,
            attack_tokens: 6,
            lod_full_radius_m: 24.0,
            lod_reduced_radius_m: 56.0,
            lod_crowd_radius_m: 110.0,
            lod_period_ticks: [1, 4, 8, 32],
            debug_mask: 0,
            _reserved: 0,
        }
    }

    /// Desktop preset (modern 8-core desktop class).
    #[inline]
    pub const fn desktop() -> Self {
        Self {
            quality_tier: AI_QUALITY_DESKTOP,
            los_rays_per_tick: 256,
            ai_think_per_tick: 4096,
            astar_expansions_per_tick: 8192,
            nav_slice_cells: 4096,
            avoid_max_near: 4096,
            avoid_k_cand: 24,
            max_agents: 32_768,
            noise_events_per_tick: 64,
            attack_tokens: 8,
            lod_full_radius_m: 32.0,
            lod_reduced_radius_m: 72.0,
            lod_crowd_radius_m: 140.0,
            lod_period_ticks: [1, 2, 8, 32],
            debug_mask: 0,
            _reserved: 0,
        }
    }

    /// Ultra preset (Ryzen 9 7950X3D class).
    #[inline]
    pub const fn ultra() -> Self {
        Self {
            quality_tier: AI_QUALITY_ULTRA,
            los_rays_per_tick: 1024,
            ai_think_per_tick: 16_384,
            astar_expansions_per_tick: 32_768,
            nav_slice_cells: 8192,
            avoid_max_near: AI_AVOID_MAX_NEAR_CAP,
            avoid_k_cand: AI_AVOID_K_CAND_CAP,
            max_agents: AI_MAX_AGENTS,
            noise_events_per_tick: 128,
            attack_tokens: 12,
            lod_full_radius_m: 48.0,
            lod_reduced_radius_m: 96.0,
            lod_crowd_radius_m: 180.0,
            lod_period_ticks: [1, 2, 4, 16],
            debug_mask: 0,
            _reserved: 0,
        }
    }

    /// Resolves a deterministic preset from `AI_QUALITY_*` (`AUTO` / unknown -> `BALANCED`).
    #[inline]
    pub const fn preset(tier: u32) -> Self {
        match tier {
            AI_QUALITY_MOBILE => Self::mobile(),
            AI_QUALITY_DESKTOP => Self::desktop(),
            AI_QUALITY_ULTRA => Self::ultra(),
            _ => Self::balanced(),
        }
    }

    /// Builds the effective budget from `WorldConfig`: preset from the AI quality-tier override
    /// word, then every non-zero override word (`think`, `los`, `nav_slice`, `astar`, `avoid`,
    /// `max_agents`, `debug_mask`) replaces the preset value, then [`Self::sanitized`].
    /// Resolves deterministic budgets directly from `WorldConfig::ai_budget` (CL2), falling
    /// back field-by-field to the selected `quality_tier` preset for any zeroed field.
    #[inline]
    pub fn from_world_config(cfg: &WorldConfig) -> Self {
        let mut b = Self::preset(cfg.ai_quality_tier());
        let src = cfg.ai_budget;
        if src.ai_think_per_tick != 0 {
            b.ai_think_per_tick = src.ai_think_per_tick;
        }
        if src.los_rays_per_tick != 0 {
            b.los_rays_per_tick = src.los_rays_per_tick;
        }
        if src.astar_expansions_per_tick != 0 {
            b.astar_expansions_per_tick = src.astar_expansions_per_tick;
        }
        if src.nav_slice_cells != 0 {
            b.nav_slice_cells = src.nav_slice_cells;
        }
        if src.avoid_max_near != 0 {
            b.avoid_max_near = src.avoid_max_near;
        }
        if src.avoid_k_cand != 0 {
            b.avoid_k_cand = src.avoid_k_cand;
        }
        if src.max_agents != 0 {
            b.max_agents = src.max_agents;
        }
        if src.noise_events_per_tick != 0 {
            b.noise_events_per_tick = src.noise_events_per_tick;
        }
        if src.attack_tokens != 0 {
            b.attack_tokens = src.attack_tokens;
        }
        if src.lod_full_radius_m.is_finite() && src.lod_full_radius_m > 0.0 {
            b.lod_full_radius_m = src.lod_full_radius_m;
        }
        if src.lod_reduced_radius_m.is_finite() && src.lod_reduced_radius_m > 0.0 {
            b.lod_reduced_radius_m = src.lod_reduced_radius_m;
        }
        if src.lod_crowd_radius_m.is_finite() && src.lod_crowd_radius_m > 0.0 {
            b.lod_crowd_radius_m = src.lod_crowd_radius_m;
        }
        for i in 0..AI_LOD_TIER_COUNT {
            if src.lod_period_ticks[i] != 0 {
                b.lod_period_ticks[i] = src.lod_period_ticks[i];
            }
        }
        b.debug_mask = cfg.ai_debug_mask();
        b.sanitized()
    }

    /// Clamps every field into its valid deterministic range (never panics, `NaN`-safe).
    #[inline]
    pub fn sanitized(mut self) -> Self {
        if self.quality_tier == AI_QUALITY_AUTO || self.quality_tier >= AI_QUALITY_TIER_COUNT {
            self.quality_tier = AI_QUALITY_BALANCED;
        }
        self.los_rays_per_tick = self.los_rays_per_tick.max(1);
        self.ai_think_per_tick = self.ai_think_per_tick.max(1);
        self.astar_expansions_per_tick = self.astar_expansions_per_tick.max(1);
        self.nav_slice_cells = self
            .nav_slice_cells
            .clamp(AI_NAV_SLICE_CELLS_MIN, AI_NAV_SLICE_CELLS_MAX);
        self.avoid_max_near = self.avoid_max_near.min(AI_AVOID_MAX_NEAR_CAP);
        self.avoid_k_cand = self.avoid_k_cand.clamp(1, AI_AVOID_K_CAND_CAP);
        self.max_agents = self.max_agents.clamp(1, AI_MAX_AGENTS);
        self.noise_events_per_tick = self.noise_events_per_tick.max(1);
        self.attack_tokens = self.attack_tokens.max(1);

        let fallback = Self::preset(self.quality_tier);
        let sane = |v: f32, fb: f32| if v.is_finite() && v > 0.0 { v } else { fb };
        self.lod_full_radius_m = sane(self.lod_full_radius_m, fallback.lod_full_radius_m);
        self.lod_reduced_radius_m = sane(self.lod_reduced_radius_m, fallback.lod_reduced_radius_m)
            .max(self.lod_full_radius_m);
        self.lod_crowd_radius_m = sane(self.lod_crowd_radius_m, fallback.lod_crowd_radius_m)
            .max(self.lod_reduced_radius_m);
        for p in &mut self.lod_period_ticks {
            if *p == 0 {
                *p = 1;
            }
        }
        self.debug_mask &= DEBUG_MASK_ALL;
        self._reserved = 0;
        self
    }

    /// Classifies a squared distance into an `AI_LOD_*` tier using the configured radii.
    #[inline]
    pub fn lod_for_dist_sq(&self, dist_sq: f32) -> u8 {
        let f = self.lod_full_radius_m;
        let r = self.lod_reduced_radius_m;
        let c = self.lod_crowd_radius_m;
        if !dist_sq.is_finite() {
            AI_LOD_DORMANT
        } else if dist_sq < f * f {
            AI_LOD_FULL
        } else if dist_sq < r * r {
            AI_LOD_REDUCED
        } else if dist_sq < c * c {
            AI_LOD_CROWD
        } else {
            AI_LOD_DORMANT
        }
    }

    /// Reads budget word `idx` (`AI_BUDGET_WORD_*`) as raw `u32` bits.
    #[inline]
    pub fn word(&self, idx: u16) -> Option<u32> {
        let words: &[u32; 16] = bytemuck::cast_ref(self);
        words.get(idx as usize).copied()
    }

    /// Writes budget word `idx` (`< AI_BUDGET_WORD_COUNT`) from raw `u32` bits; returns `false`
    /// for reserved/out-of-range indices. Call [`Self::sanitized`] afterwards.
    #[inline]
    pub fn set_word(&mut self, idx: u16, bits: u32) -> bool {
        if idx >= AI_BUDGET_WORD_COUNT {
            return false;
        }
        let words: &mut [u32; 16] = bytemuck::cast_mut(self);
        words[idx as usize] = bits;
        true
    }
}

impl Default for AiBudgetConfig {
    #[inline]
    fn default() -> Self {
        Self::balanced()
    }
}

/// 64-byte (`align(16)`) per-tick AI director telemetry.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct AiStats {
    /// Offset `0..4`: Registered active AI agents.
    pub active_agents: u32,
    /// Offset `4..8`: Entities currently flagged targetable.
    pub targetable_entities: u32,
    /// Offset `8..12`: Brain evaluations executed this tick.
    pub thinks_this_tick: u32,
    /// Offset `12..16`: Line-of-sight raycasts executed this tick.
    pub los_rays_this_tick: u32,
    /// Offset `16..20`: Noise events processed this tick.
    pub noise_events_this_tick: u32,
    /// Offset `20..24`: A* / portal node expansions this tick.
    pub astar_expansions_this_tick: u32,
    /// Offset `24..28`: Attack tokens currently held.
    pub attack_tokens_active: u32,
    /// Offset `28..32`: Simulation tick of this snapshot.
    pub tick: u32,
    /// Offset `32..48`: Agents per LOD tier `[full, reduced, crowd, dormant]`.
    pub lod_counts: [u32; AI_LOD_TIER_COUNT],
    /// Offset `48..52`: Monotonic flight-recorder write cursor (ring index = `cursor % capacity`).
    pub flight_record_cursor: u32,
    /// Offset `52..56`: Debug primitives written this frame.
    pub debug_primitives_written: u32,
    /// Offset `56..60`: Thinks deferred to later ticks because `ai_think_per_tick` was exhausted.
    pub thinks_deferred: u32,
    /// Offset `60..64`: Reserved (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<AiStats>() == 64);
const _: () = assert!(core::mem::align_of::<AiStats>() == 16);
const _: () = assert!(core::mem::offset_of!(AiStats, lod_counts) == 32);
const _: () = assert!(core::mem::offset_of!(AiStats, flight_record_cursor) == 48);

impl AiStats {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            active_agents: 0,
            targetable_entities: 0,
            thinks_this_tick: 0,
            los_rays_this_tick: 0,
            noise_events_this_tick: 0,
            astar_expansions_this_tick: 0,
            attack_tokens_active: 0,
            tick: 0,
            lod_counts: [0; AI_LOD_TIER_COUNT],
            flight_record_cursor: 0,
            debug_primitives_written: 0,
            thinks_deferred: 0,
            _reserved: 0,
        }
    }
}

impl Default for AiStats {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 160-byte (`align(16)`) AI feature descriptor exposed via `FEATURE_AI` in the feature table.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct AiInfo {
    /// Offset `0..4`: Must equal `AI_INFO_MAGIC` (`0x3149_4941`).
    pub magic: u32,
    /// Offset `4..8`: Must equal `AI_ABI_VERSION`.
    pub version: u32,
    /// Offset `8..12`: `AI_INFO_FLAG_*` bitmask.
    pub flags: u32,
    /// Offset `12..16`: Agent slot capacity (`<= AI_MAX_AGENTS`).
    pub agent_capacity: u32,
    /// Offset `16..20`: Factions with at least one relation defined (`<= AI_MAX_FACTIONS`).
    pub faction_count: u32,
    /// Offset `20..24`: Defined archetypes (`<= AI_MAX_ARCHETYPES`).
    pub archetype_count: u32,
    /// Offset `24..28`: Active `DEBUG_MASK_*` bits.
    pub debug_mask: u32,
    /// Offset `28..32`: Flight-recorder ring capacity (`AI_FLIGHT_RECORD_CAPACITY` or `0`).
    pub flight_record_capacity: u32,
    /// Offset `32..96`: Effective deterministic work-unit budget.
    pub budget: AiBudgetConfig,
    /// Offset `96..160`: Latest tick telemetry.
    pub stats: AiStats,
}

const _: () = assert!(core::mem::size_of::<AiInfo>() == 160);
const _: () = assert!(core::mem::align_of::<AiInfo>() == 16);
const _: () = assert!(core::mem::offset_of!(AiInfo, budget) == 32);
const _: () = assert!(core::mem::offset_of!(AiInfo, stats) == 96);

impl AiInfo {
    pub const SIZE: usize = 160;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            version: 0,
            flags: 0,
            agent_capacity: 0,
            faction_count: 0,
            archetype_count: 0,
            debug_mask: 0,
            flight_record_capacity: 0,
            budget: AiBudgetConfig::zeroed(),
            stats: AiStats::zeroed(),
        }
    }
}

impl Default for AiInfo {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Exact 32-byte (`align(16)`) debug-draw primitive (2 per 64 B cache line).
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct DebugDrawPrimitive {
    /// Offset `0..1`: `DEBUG_PRIM_*` kind.
    pub kind: u8,
    /// Offset `1..2`: `DEBUG_PRIM_FLAG_*` bitmask.
    pub flags: u8,
    /// Offset `2..4`: `DEBUG_MASK_*` category bit index (`0..=15`) for host-side filtering.
    pub category: u16,
    /// Offset `4..8`: Packed `0xAABBGGRR` color (little-endian RGBA8).
    pub color_rgba8: u32,
    /// Offset `8..20`: Primary point `[x, y, z]` (line start, sphere/point/circle center, AABB min).
    pub p0: [f32; 3],
    /// Offset `20..32`: Secondary point / extents (line end, AABB max, or `[radius, 0, 0]`).
    pub p1: [f32; 3],
}

const _: () = assert!(core::mem::size_of::<DebugDrawPrimitive>() == 32);
const _: () = assert!(core::mem::align_of::<DebugDrawPrimitive>() == 16);
const _: () = assert!(core::mem::offset_of!(DebugDrawPrimitive, p0) == 8);
const _: () = assert!(core::mem::offset_of!(DebugDrawPrimitive, p1) == 20);

impl DebugDrawPrimitive {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            kind: DEBUG_PRIM_NONE,
            flags: 0,
            category: 0,
            color_rgba8: 0,
            p0: [0.0; 3],
            p1: [0.0; 3],
        }
    }

    /// Convenience line constructor.
    #[inline]
    pub const fn line(category: u16, color_rgba8: u32, a: [f32; 3], b: [f32; 3]) -> Self {
        Self {
            kind: DEBUG_PRIM_LINE,
            flags: 0,
            category,
            color_rgba8,
            p0: a,
            p1: b,
        }
    }

    /// Convenience sphere constructor.
    #[inline]
    pub const fn sphere(category: u16, color_rgba8: u32, center: [f32; 3], radius: f32) -> Self {
        Self {
            kind: DEBUG_PRIM_SPHERE,
            flags: 0,
            category,
            color_rgba8,
            p0: center,
            p1: [radius, 0.0, 0.0],
        }
    }
}

impl Default for DebugDrawPrimitive {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 64-byte (`align(64)`) header of the `.bss`-resident debug-draw ring.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct DebugDrawBufferHeader {
    /// Offset `0..4`: Must equal `AI_DEBUG_MAGIC` (`0x3147_4244`).
    pub magic: u32,
    /// Offset `4..8`: Must equal `AI_ABI_VERSION`.
    pub version: u32,
    /// Offset `8..12`: Primitive capacity (`DEBUG_DRAW_MAX_PRIMITIVES = 4096`).
    pub capacity: u32,
    /// Offset `12..16`: Valid primitives written this frame.
    pub count: u32,
    /// Offset `16..20`: Primitives dropped this frame due to capacity.
    pub dropped: u32,
    /// Offset `20..24`: Active `DEBUG_MASK_*` categories when written.
    pub category_mask: u32,
    /// Offset `24..28`: Render frame counter when written.
    pub frame_epoch: u32,
    /// Offset `28..32`: Simulation tick when written.
    pub tick: u32,
    /// Offset `32..64`: Reserved (must be `0`).
    pub _reserved: [u32; 8],
}

const _: () = assert!(core::mem::size_of::<DebugDrawBufferHeader>() == 64);
const _: () = assert!(core::mem::align_of::<DebugDrawBufferHeader>() == 64);

impl DebugDrawBufferHeader {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            version: 0,
            capacity: 0,
            count: 0,
            dropped: 0,
            category_mask: 0,
            frame_epoch: 0,
            tick: 0,
            _reserved: [0; 8],
        }
    }
}

impl Default for DebugDrawBufferHeader {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Complete `131,136`-byte (`64 B` header + `4096 * 32 B` primitives) debug-draw ring.
#[repr(C, align(64))]
#[derive(Clone, Copy)]
pub struct DebugDrawBuffer {
    /// Bytes `0..64`: Ring header.
    pub header: DebugDrawBufferHeader,
    /// Bytes `64..131136`: Up to `4096` debug primitives.
    pub prims: [DebugDrawPrimitive; DEBUG_DRAW_MAX_PRIMITIVES],
}

const _: () = assert!(core::mem::size_of::<DebugDrawBuffer>() == 131_136);
const _: () = assert!(core::mem::align_of::<DebugDrawBuffer>() == 64);
const _: () = assert!(core::mem::offset_of!(DebugDrawBuffer, prims) == 64);

// SAFETY: `DebugDrawBuffer` is `#[repr(C, align(64))]`, `Copy`, a 64 B `Pod` header followed by
// `4096 * 32 B` `Pod` primitives (`131_136 B`, a multiple of 64) with zero implicit padding.
unsafe impl Zeroable for DebugDrawBuffer {}
// SAFETY: Same invariants as `Zeroable` above; every primitive/header byte pattern is valid.
unsafe impl Pod for DebugDrawBuffer {}

impl DebugDrawBuffer {
    pub const SIZE: usize = 131_136;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            header: DebugDrawBufferHeader::zeroed(),
            prims: [DebugDrawPrimitive::zeroed(); DEBUG_DRAW_MAX_PRIMITIVES],
        }
    }

    /// Resets the ring for a new frame (zero allocations).
    #[inline]
    pub fn begin_frame(&mut self, category_mask: u32, frame_epoch: u32, tick: u32) {
        self.header.magic = AI_DEBUG_MAGIC;
        self.header.version = AI_ABI_VERSION;
        self.header.capacity = DEBUG_DRAW_MAX_PRIMITIVES as u32;
        self.header.count = 0;
        self.header.dropped = 0;
        self.header.category_mask = category_mask & DEBUG_MASK_ALL;
        self.header.frame_epoch = frame_epoch;
        self.header.tick = tick;
    }

    /// Pushes a primitive if its category is enabled and capacity remains; returns `true` on write.
    #[inline]
    pub fn push(&mut self, prim: DebugDrawPrimitive) -> bool {
        let cat_bit = 1u32.checked_shl(prim.category as u32).unwrap_or(0);
        if (self.header.category_mask & cat_bit) == 0 {
            return false;
        }
        let idx = self.header.count as usize;
        if idx < DEBUG_DRAW_MAX_PRIMITIVES {
            self.prims[idx] = prim;
            self.header.count = (idx + 1) as u32;
            true
        } else {
            self.header.dropped = self.header.dropped.saturating_add(1);
            false
        }
    }
}

/// Exact 32-byte (`align(16)`) flight-recorder ring entry for deterministic AI post-mortems.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct AiFlightRecord {
    /// Offset `0..4`: Simulation tick.
    pub tick: u32,
    /// Offset `4..8`: Agent entity handle.
    pub entity: u32,
    /// Offset `8..9`: `AI_FLIGHT_*` kind.
    pub kind: u8,
    /// Offset `9..10`: `AI_BRAIN_*` kind of the agent.
    pub brain_kind: u8,
    /// Offset `10..11`: Previous brain state id.
    pub from_state: u8,
    /// Offset `11..12`: New brain state id.
    pub to_state: u8,
    /// Offset `12..16`: Related entity handle (target, attacker, noise source) or `GAME_NONE_ENTITY`.
    pub target: u32,
    /// Offset `16..28`: Agent world position `[x, y, z]`.
    pub pos: [f32; 3],
    /// Offset `28..32`: Scalar payload (utility score, damage, distance, loudness).
    pub value: f32,
}

const _: () = assert!(core::mem::size_of::<AiFlightRecord>() == 32);
const _: () = assert!(core::mem::align_of::<AiFlightRecord>() == 16);
const _: () = assert!(core::mem::offset_of!(AiFlightRecord, target) == 12);
const _: () = assert!(core::mem::offset_of!(AiFlightRecord, pos) == 16);

impl AiFlightRecord {
    pub const SIZE: usize = 32;
    pub const ALIGN: usize = 16;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            tick: 0,
            entity: 0,
            kind: AI_FLIGHT_NONE,
            brain_kind: 0,
            from_state: 0,
            to_state: 0,
            target: 0,
            pos: [0.0; 3],
            value: 0.0,
        }
    }
}

impl Default for AiFlightRecord {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
