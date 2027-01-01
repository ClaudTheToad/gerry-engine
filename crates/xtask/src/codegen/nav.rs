use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let info_size = size_of::<NavInfo>();
    let info_align = align_of::<NavInfo>();
    let off_ni_magic = offset_of!(NavInfo, magic);
    let off_ni_ver = offset_of!(NavInfo, version);
    let off_ni_ox = offset_of!(NavInfo, origin_x);
    let off_ni_oz = offset_of!(NavInfo, origin_z);
    let off_ni_cell = offset_of!(NavInfo, cell_m);
    let off_ni_w = offset_of!(NavInfo, w);
    let off_ni_h = offset_of!(NavInfo, h);
    let off_ni_slots = offset_of!(NavInfo, slots_live);
    let off_ni_hlo = offset_of!(NavInfo, grid_hash_lo);
    let off_ni_hhi = offset_of!(NavInfo, grid_hash_hi);
    let off_ni_flags = offset_of!(NavInfo, flags);
    let off_ni_tile_size = offset_of!(NavInfo, tile_size);
    let off_ni_max_slots = offset_of!(NavInfo, max_slots);

    let stats_size = size_of::<NavStats>();
    let stats_align = align_of::<NavStats>();
    let off_ns_exp = offset_of!(NavStats, cells_expanded);
    let off_ns_flow = offset_of!(NavStats, flow_cells);
    let off_ns_pend = offset_of!(NavStats, slices_pending);
    let off_ns_near = offset_of!(NavStats, near_agents);
    let off_ns_cand = offset_of!(NavStats, hash_candidates);
    let off_ns_arena = offset_of!(NavStats, arena_peak_bytes);
    let off_ns_tick = offset_of!(NavStats, tick);
    let off_ns_ring_drop = offset_of!(NavStats, ring_overflow_dropped);
    let off_ns_queue_drop = offset_of!(NavStats, cmd_queue_dropped);
    let off_ns_portal = offset_of!(NavStats, tiled_portal_solves);
    let off_ns_tile_solves = offset_of!(NavStats, tiled_tile_solves);
    let off_ns_cache_hits = offset_of!(NavStats, tiled_cache_hits);
    let off_ns_dirty_tiles = offset_of!(NavStats, tiled_dirty_tiles);
    let off_ns_active_goals = offset_of!(NavStats, tiled_active_goals);
    let off_ns_islands = offset_of!(NavStats, island_count);
    let off_ns_avoid_pairs = offset_of!(NavStats, avoidance_pairs_checked);
    let off_ns_avoid_us = offset_of!(NavStats, last_avoid_us_q8);

    format!(
        r#"
// ============================================================================
// 7. NAVIGATION FLOW-FIELD & AVOIDANCE ABI (`NavInfo`, `NavStats`, `NAV_*`)
// ============================================================================
export const NAV_INFO_MAGIC = 0x{NAV_INFO_MAGIC:08x} as const;
export const NAV_MAX_CELLS = {NAV_MAX_CELLS} as const;
export const NAV_MAX_SLOTS = {NAV_MAX_SLOTS} as const;
export const NAV_MAX_DYNAMIC_GOALS = {NAV_MAX_DYNAMIC_GOALS} as const;

/** `NavInfo.flags` bit layout (bits 0..4 slot ready, 4..8 slot building, 8.. status). */
export const NAV_INFO_FLAG_SLOT_READY_MASK = 0x{NAV_INFO_FLAG_SLOT_READY_MASK:08x} as const;
export const NAV_INFO_FLAG_SLOT_BUILDING_SHIFT = {NAV_INFO_FLAG_SLOT_BUILDING_SHIFT} as const;
export const NAV_INFO_FLAG_SLOT_BUILDING_MASK = 0x{NAV_INFO_FLAG_SLOT_BUILDING_MASK:08x} as const;
export const NAV_INFO_FLAG_RING_OVERFLOW = 0x{NAV_INFO_FLAG_RING_OVERFLOW:08x} as const;
export const NAV_INFO_FLAG_UNREACHABLE_GOAL = 0x{NAV_INFO_FLAG_UNREACHABLE_GOAL:08x} as const;
export const NAV_INFO_FLAG_QUEUE_DROPPED = 0x{NAV_INFO_FLAG_QUEUE_DROPPED:08x} as const;
export const NAV_INFO_FLAG_TILED_CACHE = 0x{NAV_INFO_FLAG_TILED_CACHE:08x} as const;

export const NAV_DIR_E = {NAV_DIR_E} as const;
export const NAV_DIR_SE = {NAV_DIR_SE} as const;
export const NAV_DIR_S = {NAV_DIR_S} as const;
export const NAV_DIR_SW = {NAV_DIR_SW} as const;
export const NAV_DIR_W = {NAV_DIR_W} as const;
export const NAV_DIR_NW = {NAV_DIR_NW} as const;
export const NAV_DIR_N = {NAV_DIR_N} as const;
export const NAV_DIR_NE = {NAV_DIR_NE} as const;
export const NAV_AT_GOAL = {NAV_AT_GOAL} as const;
export const NAV_UNREACHED = {NAV_UNREACHED} as const;
export const NAV_WALL = {NAV_WALL} as const;

export const NAV_GOAL_FLAG_MULTI = 0x{NAV_GOAL_FLAG_MULTI:08x} as const;
export const NAV_GOAL_FLAG_REGION_LIMIT = 0x{NAV_GOAL_FLAG_REGION_LIMIT:08x} as const;
export const NAV_GOAL_FLAG_STATIC = 0x{NAV_GOAL_FLAG_STATIC:08x} as const;

export const NavSampleStatus = {{
  Dir: {NAV_SAMPLE_DIR},
  AtGoal: {NAV_SAMPLE_AT_GOAL},
  Unreached: {NAV_SAMPLE_UNREACHED},
  Wall: {NAV_SAMPLE_WALL},
}} as const;

export const NavDebugLayer = {{
  Cost: {NAV_DEBUG_LAYER_COST},
  Flow: {NAV_DEBUG_LAYER_FLOW},
  Integ: {NAV_DEBUG_LAYER_INTEG},
  Overlay: {NAV_DEBUG_LAYER_OVERLAY},
}} as const;

export const NAV_INFO_BYTES = {info_size} as const;
export const NAV_INFO_ALIGN = {info_align} as const;
export const NAV_INFO_BYTE_OFFSETS = {{
  magic: {off_ni_magic},
  version: {off_ni_ver},
  originX: {off_ni_ox},
  originZ: {off_ni_oz},
  cellM: {off_ni_cell},
  w: {off_ni_w},
  h: {off_ni_h},
  slotsLive: {off_ni_slots},
  gridHashLo: {off_ni_hlo},
  gridHashHi: {off_ni_hhi},
  flags: {off_ni_flags},
  tileSize: {off_ni_tile_size},
  maxSlots: {off_ni_max_slots},
}} as const;

export const NAV_STATS_BYTES = {stats_size} as const;
export const NAV_STATS_ALIGN = {stats_align} as const;
export const NAV_STATS_BYTE_OFFSETS = {{
  cellsExpanded: {off_ns_exp},
  flowCells: {off_ns_flow},
  slicesPending: {off_ns_pend},
  nearAgents: {off_ns_near},
  hashCandidates: {off_ns_cand},
  arenaPeakBytes: {off_ns_arena},
  tick: {off_ns_tick},
  ringOverflowDropped: {off_ns_ring_drop},
  cmdQueueDropped: {off_ns_queue_drop},
  tiledPortalSolves: {off_ns_portal},
  tiledTileSolves: {off_ns_tile_solves},
  tiledCacheHits: {off_ns_cache_hits},
  tiledDirtyTiles: {off_ns_dirty_tiles},
  tiledActiveGoals: {off_ns_active_goals},
  islandCount: {off_ns_islands},
  avoidancePairsChecked: {off_ns_avoid_pairs},
  lastAvoidUsQ8: {off_ns_avoid_us},
}} as const;

/** Direct `NavStats` overflow telemetry offsets (alias of `NAV_STATS_BYTE_OFFSETS`). */
export const NAV_STATS_EXT_BYTE_OFFSETS = {{
  ringOverflowDropped: {off_ns_ring_drop},
  cmdQueueDropped: {off_ns_queue_drop},
}} as const;
"#
    )
}
