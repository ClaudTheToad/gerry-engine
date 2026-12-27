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

/// 48-byte (`align(16)`) navigation grid configuration & state summary (`sim_nav_info_ptr()`).
#[repr(C, align(16))]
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
    /// Offset `44..48`: Reserved padding (must be `0`).
    pub _reserved: u32,
}

const _: () = assert!(core::mem::size_of::<NavInfo>() == 48);
const _: () = assert!(core::mem::align_of::<NavInfo>() == 16);

impl NavInfo {
    pub const SIZE: usize = 48;
    pub const ALIGN: usize = 16;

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
            _reserved: 0,
        }
    }
}

impl Default for NavInfo {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}

/// 48-byte (`align(16)`) navigation per-tick telemetry (`sim_nav_stats_ptr()`).
#[repr(C, align(16))]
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
    /// Offset `40..48`: Reserved padding (must be `0`).
    pub _reserved: [u32; 2],
}

const _: () = assert!(core::mem::size_of::<NavStats>() == 48);
const _: () = assert!(core::mem::align_of::<NavStats>() == 16);

impl NavStats {
    pub const SIZE: usize = 48;
    pub const ALIGN: usize = 16;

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
            _reserved: [0; 2],
        }
    }
}

impl Default for NavStats {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
