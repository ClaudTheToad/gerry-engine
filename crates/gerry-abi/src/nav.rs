//! Navigation Flow-Field & Local Avoidance Introspection ABI (`crates/gerry-abi`).
//!
//! Covers fixed-grid flow-field metadata (`NavInfo`), per-tick telemetry (`NavStats`),
//! and direction/cell constants (`NAV_DIR_*`, `NAV_AT_GOAL`, `NAV_UNREACHED`, `NAV_WALL`).

use bytemuck::{Pod, Zeroable};

/// Magic identifier `"NAV1"` little-endian (`0x3156_414E`).
pub const NAV_INFO_MAGIC: u32 = 0x3156_414E;

/// Maximum grid cells in `.bss` (`256 * 256 = 65_536` `u16` cell IDs).
pub const NAV_MAX_CELLS: usize = 65_536;
/// Maximum concurrent navigation goal slots (`4`).
pub const NAV_MAX_SLOTS: usize = 4;
/// Maximum cached dynamic squad/agent goals in the tiled flow-field LRU cache (`32`).
pub const NAV_MAX_DYNAMIC_GOALS: usize = 32;

// `NavInfo::flags` bit layout (additive; struct size unchanged at 48 B).
/// Bits `0..4`: per-slot "flow field ready" mask (bit `s` = slot `s` has a completed flow build).
pub const NAV_INFO_FLAG_SLOT_READY_MASK: u32 = 0x0000_000F;
/// Shift of the per-slot "rebuild in progress" mask.
pub const NAV_INFO_FLAG_SLOT_BUILDING_SHIFT: u32 = 4;
/// Bits `4..8`: per-slot "rebuild in progress" mask.
pub const NAV_INFO_FLAG_SLOT_BUILDING_MASK: u32 = 0x0000_00F0;
/// Bit 8: the BFS/Dijkstra frontier ring overflowed at least once (see `NavStats` ext word 0).
pub const NAV_INFO_FLAG_RING_OVERFLOW: u32 = 1 << 8;
/// Bit 9: at least one active goal could not be snapped to a passable cell.
pub const NAV_INFO_FLAG_UNREACHABLE_GOAL: u32 = 1 << 9;
/// Bit 10: at least one queued nav command was dropped (see `NavStats` ext word 1).
pub const NAV_INFO_FLAG_QUEUE_DROPPED: u32 = 1 << 10;
/// Bit 11: tiled sector flow-field cache (`nav::tiles`) is active.
pub const NAV_INFO_FLAG_TILED_CACHE: u32 = 1 << 11;

// Flow direction cell values (`0..=7` clockwise from +X East, plus sentinel states).
pub const NAV_DIR_E: u8 = 0;
pub const NAV_DIR_SE: u8 = 1;
pub const NAV_DIR_S: u8 = 2;
pub const NAV_DIR_SW: u8 = 3;
pub const NAV_DIR_W: u8 = 4;
pub const NAV_DIR_NW: u8 = 5;
pub const NAV_DIR_N: u8 = 6;
pub const NAV_DIR_NE: u8 = 7;
pub const NAV_AT_GOAL: u8 = 8;
pub const NAV_UNREACHED: u8 = 254;
pub const NAV_WALL: u8 = 255;

// `sim_nav_set_goal` flags.
pub const NAV_GOAL_FLAG_MULTI: u32 = 1 << 0;
pub const NAV_GOAL_FLAG_REGION_LIMIT: u32 = 1 << 1;
pub const NAV_GOAL_FLAG_STATIC: u32 = 1 << 2;

// `sim_nav_sample` return status codes.
pub const NAV_SAMPLE_DIR: u32 = 0;
pub const NAV_SAMPLE_AT_GOAL: u32 = 1;
pub const NAV_SAMPLE_UNREACHED: u32 = 2;
pub const NAV_SAMPLE_WALL: u32 = 3;

// `sim_nav_debug_layer_ptr` layer selectors.
pub const NAV_DEBUG_LAYER_COST: u32 = 0;
pub const NAV_DEBUG_LAYER_FLOW: u32 = 1;
pub const NAV_DEBUG_LAYER_INTEG: u32 = 2;
pub const NAV_DEBUG_LAYER_OVERLAY: u32 = 3;

/// 64-byte (`align(64)`) navigation grid configuration & state summary (`sim_nav_info_ptr()`).
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
pub struct NavInfo {
    /// Offset `0..4`: Must equal `NAV_INFO_MAGIC` (`0x3156_414E`).
    pub magic: u32,
    /// Offset `4..8`: ABI version word (`GERRY_ABI_VERSION`).
    pub version: u32,
    /// Offset `8..12`: World-space grid X origin in meters.
    pub origin_x: f32,
    /// Offset `12..16`: World-space grid Z (or Y in DIM2) origin in meters.
    pub origin_z: f32,
    /// Offset `16..20`: Cell size in meters (`1.0` typical).
    pub cell_m: f32,
    /// Offset `20..24`: Grid width in cells (`w * h <= NAV_MAX_CELLS`).
    pub w: u32,
    /// Offset `24..28`: Grid height in cells.
    pub h: u32,
    /// Offset `28..32`: Bitmask of active goal slots (`0..NAV_MAX_SLOTS`).
    pub slots_live: u32,
    /// Offset `32..36`: Cost grid hash low 32 bits.
    pub grid_hash_lo: u32,
    /// Offset `36..40`: Cost grid hash high 32 bits.
    pub grid_hash_hi: u32,
    /// Offset `40..44`: Configuration / readiness flags.
    pub flags: u32,
    /// Offset `44..48`: Tiled sector dimension in cells (`0` if tiled cache inactive).
    pub tile_size: u32,
    /// Offset `48..52`: Configured maximum goal slots (`<= NAV_MAX_SLOTS`).
    pub max_slots: u32,
    /// Offset `52..64`: Reserved padding (must be `0`).
    pub _reserved: [u32; 3],
}

const _: () = assert!(core::mem::size_of::<NavInfo>() == 64);
const _: () = assert!(core::mem::align_of::<NavInfo>() == 64);

impl NavInfo {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            magic: 0,
            version: 0,
            origin_x: 0.0,
            origin_z: 0.0,
            cell_m: 0.0,
            w: 0,
            h: 0,
            slots_live: 0,
            grid_hash_lo: 0,
            grid_hash_hi: 0,
            flags: 0,
            tile_size: 0,
            max_slots: 0,
            _reserved: [0; 3],
        }
    }
}

impl NavInfo {
    /// Per-slot ready mask (`flags & NAV_INFO_FLAG_SLOT_READY_MASK`).
    #[inline]
    pub const fn slot_ready_mask(&self) -> u32 {
        self.flags & NAV_INFO_FLAG_SLOT_READY_MASK
    }

    /// Per-slot building mask (`(flags & NAV_INFO_FLAG_SLOT_BUILDING_MASK) >> 4`).
    #[inline]
    pub const fn slot_building_mask(&self) -> u32 {
        (self.flags & NAV_INFO_FLAG_SLOT_BUILDING_MASK) >> NAV_INFO_FLAG_SLOT_BUILDING_SHIFT
    }

    /// Packs per-slot ready/building masks and status bits into a `NavInfo::flags` word.
    #[inline]
    pub const fn pack_flags(ready_mask: u32, building_mask: u32, status_bits: u32) -> u32 {
        (ready_mask & NAV_INFO_FLAG_SLOT_READY_MASK)
            | ((building_mask << NAV_INFO_FLAG_SLOT_BUILDING_SHIFT)
                & NAV_INFO_FLAG_SLOT_BUILDING_MASK)
            | (status_bits & !(NAV_INFO_FLAG_SLOT_READY_MASK | NAV_INFO_FLAG_SLOT_BUILDING_MASK))
    }
}

impl Default for NavInfo {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 128-byte (`align(64)`) navigation per-tick telemetry (`sim_nav_stats_ptr()`).
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct NavStats {
    /// Offset `0..4`: BFS cells expanded during the latest tick.
    pub cells_expanded: u32,
    /// Offset `4..8`: Flow cells generated during the latest tick.
    pub flow_cells: u32,
    /// Offset `8..24`: Remaining build slices per goal slot `[slot0..slot3]`.
    pub slices_pending: [u32; NAV_MAX_SLOTS],
    /// Offset `24..28`: Count of near-field agents selected for local avoidance.
    pub near_agents: u32,
    /// Offset `28..32`: Candidate neighbor pairs evaluated in separation.
    pub hash_candidates: u32,
    /// Offset `32..36`: Peak `FrameBumpArena` scratch bytes consumed by nav this tick.
    pub arena_peak_bytes: u32,
    /// Offset `36..40`: Simulation tick of the latest nav update.
    pub tick: u32,
    /// Offset `40..44`: Cumulative frontier cells dropped due to ring overflow.
    pub ring_overflow_dropped: u32,
    /// Offset `44..48`: Cumulative nav commands dropped by ingress queue.
    pub cmd_queue_dropped: u32,
    /// Offset `48..52`: Cumulative tiled sector portal graph solves (`NavTileCache`).
    pub tiled_portal_solves: u32,
    /// Offset `52..56`: Cumulative tiled sector local flow-field solves (`NavTileCache`).
    pub tiled_tile_solves: u32,
    /// Offset `56..60`: Cumulative tiled flow-field cache hits (`NavTileCache`).
    pub tiled_cache_hits: u32,
    /// Offset `60..64`: Number of dirty tiles currently pending incremental rebuild.
    pub tiled_dirty_tiles: u32,
    /// Offset `64..68`: Number of live tiled navigation goals currently tracked.
    pub tiled_active_goals: u32,
    /// Offset `68..72`: Connected traversable island count on current grid.
    pub island_count: u32,
    /// Offset `72..76`: Total avoidance pairs checked during local separation pass.
    pub avoidance_pairs_checked: u32,
    /// Offset `76..80`: Duration of the last local avoidance pass in Q24.8 microseconds.
    pub last_avoid_us_q8: u32,
    /// Offset `80..128`: Reserved padding (must be `0`).
    pub _reserved: [u32; 12],
}

const _: () = assert!(core::mem::size_of::<NavStats>() == 128);
const _: () = assert!(core::mem::align_of::<NavStats>() == 64);

impl NavStats {
    pub const SIZE: usize = 128;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            cells_expanded: 0,
            flow_cells: 0,
            slices_pending: [0; NAV_MAX_SLOTS],
            near_agents: 0,
            hash_candidates: 0,
            arena_peak_bytes: 0,
            tick: 0,
            ring_overflow_dropped: 0,
            cmd_queue_dropped: 0,
            tiled_portal_solves: 0,
            tiled_tile_solves: 0,
            tiled_cache_hits: 0,
            tiled_dirty_tiles: 0,
            tiled_active_goals: 0,
            island_count: 0,
            avoidance_pairs_checked: 0,
            last_avoid_us_q8: 0,
            _reserved: [0; 12],
        }
    }
}

/// Typed accessors preserving helper compatibility over direct ABI v4 `NavStats` fields.
impl NavStats {
    /// Cumulative frontier cells dropped due to ring overflow.
    #[inline]
    pub const fn ring_overflow_dropped(&self) -> u32 {
        self.ring_overflow_dropped
    }
    #[inline]
    pub fn set_ring_overflow_dropped(&mut self, v: u32) {
        self.ring_overflow_dropped = v;
    }

    /// Cumulative nav commands dropped by the command queue.
    #[inline]
    pub const fn cmd_queue_dropped(&self) -> u32 {
        self.cmd_queue_dropped
    }
    #[inline]
    pub fn set_cmd_queue_dropped(&mut self, v: u32) {
        self.cmd_queue_dropped = v;
    }
}

impl Default for NavStats {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
