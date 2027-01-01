//! Tiled Flow Fields, Sector Portals, O(1) Island Reachability & Multi-Goal LRU Cache
//! (Ref: Emerson, *Game AI Pro 360: Guide to Movement and Pathfinding*, Ch. 7).
//!
//! Zero steady-state heap allocations; all arrays live inline inside `Box<NavWorld>` and
//! initialize in place via `reset_in_place()` without staging large structs on the stack.

use super::grid::NavGrid;
use gerry_abi::{NAV_AT_GOAL, NAV_MAX_CELLS, NAV_UNREACHED, NAV_WALL};

/// Sector side length in grid cells (`16x16 = 256` cells per sector tile).
pub const NAV_SECTOR_SIZE: usize = 16;
/// Maximum sectors supported (`256` sectors covers up to `256x256` grids at `16x16`/sector).
pub const NAV_MAX_SECTORS: usize = 256;
/// Maximum distinct local connected components tracked per sector.
pub const NAV_MAX_REGIONS_PER_SECTOR: usize = 32;
/// Total `(sector, local_region)` graph nodes (`256 * 32 = 8192`).
pub const NAV_MAX_REGION_NODES: usize = NAV_MAX_SECTORS * NAV_MAX_REGIONS_PER_SECTOR;
/// Maximum sector-to-sector shared edges (`2 * 15 * 16 = 480`, padded to `512`).
pub const NAV_MAX_SECTOR_EDGES: usize = 512;
/// Maximum distinct portals along any single 16-cell edge (`4`).
pub const NAV_MAX_PORTALS_PER_EDGE: usize = 4;
/// Total portal slots (`512 * 4 = 2048`).
pub const NAV_MAX_PORTALS: usize = NAV_MAX_SECTOR_EDGES * NAV_MAX_PORTALS_PER_EDGE;
/// Maximum portals per sector for cached intra-sector pairwise Dijkstra matrix (`16`).
pub const NAV_MAX_SECTOR_PORTALS: usize = 16;

/// Fixed-capacity dynamic goal LRU table (`32` concurrent squad/agent goals).
pub const NAV_GOAL_CACHE_CAP: usize = 32;
/// Fixed-capacity portal-graph distance LRU cache (`16` hot building goals).
pub const NAV_PORTAL_GRAPH_CACHE_CAP: usize = 16;
/// Fixed-capacity `16x16` flow tile LRU pool (`512 * 256 B = 128 KiB`).
pub const NAV_TILE_POOL_CAP: usize = 512;
/// Open-bucket chained hash capacity for O(1) `(goal_slot, sector)` tile lookup.
pub const NAV_TILE_HASH_CAP: usize = 1024;

const CARD_W: i32 = 10;
const DIAG_W: i32 = 14;
const HALO_SIDE: usize = 18;
const HALO_CELLS: usize = HALO_SIDE * HALO_SIDE;

const OCTILE_DIRS: [(isize, isize); 8] = [
    (1, 0),
    (1, 1),
    (0, 1),
    (-1, 1),
    (-1, 0),
    (-1, -1),
    (0, -1),
    (1, -1),
];

/// Dynamic squad/agent goal key identifying a cached tiled flow field.
#[derive(Copy, Clone, Debug, Eq, PartialEq, Hash, Default)]
pub struct GoalKey {
    pub id: u64,
    pub cell_x: u16,
    pub cell_z: u16,
}

impl GoalKey {
    #[inline]
    pub const fn from_cell(id: u64, cell_x: u16, cell_z: u16) -> Self {
        Self { id, cell_x, cell_z }
    }

    /// Quantizes world `(x, z)` onto the nearest passable grid cell in `grid`.
    #[inline]
    pub fn from_world(id: u64, x: f32, z: f32, grid: &NavGrid) -> Option<Self> {
        let (ix, iz) = grid.world_to_cell_interior(x, z);
        let (px, pz) = grid.snap_seed_to_passable(ix, iz)?;
        Some(Self {
            id,
            cell_x: px,
            cell_z: pz,
        })
    }
}

/// 16-byte portal descriptor spanning contiguous passable cells along a sector boundary.
#[repr(C)]
#[derive(Copy, Clone, Debug, Default)]
pub struct NavPortal {
    pub sector_a: u16,
    pub sector_b: u16,
    pub local_a: u8,
    pub local_b: u8,
    pub edge_start: u8,
    pub edge_len: u8,
    /// `0` = East-West crossing (`sector_a` West -> `sector_b` East), `1` = North-South crossing.
    pub dir: u8,
    pub active: u8,
    pub cell_a: u16,
    pub cell_b: u16,
    pub island_id: u16,
}

#[derive(Copy, Clone, Debug, Default)]
pub struct GoalCacheEntry {
    pub active: bool,
    pub dirty_portals: bool,
    pub key: GoalKey,
    pub goal_sector: u16,
    pub goal_island: u16,
    pub goal_local_reg: u8,
    pub portal_graph_slot: u8,
    pub lru_prev: u8,
    pub lru_next: u8,
    pub lru_seq: u32,
    pub goal_world: [f32; 2],
}

#[derive(Copy, Clone, Debug, Default)]
pub struct TileCacheEntry {
    pub active: bool,
    pub dirty: bool,
    pub goal_slot: u8,
    pub sector: u16,
    pub lru_prev: u16,
    pub lru_next: u16,
    pub hash_next: u16,
    pub last_used_seq: u32,
}

pub struct PortalGraphSlot {
    pub active: bool,
    pub goal_slot: u8,
    pub lru_seq: u32,
    pub portal_dist: [u32; NAV_MAX_PORTALS],
    /// `0` = unreached, `1` = settled from `side_a`, `2` = settled from `side_b`.
    pub portal_closer_side: [u8; NAV_MAX_PORTALS],
}

/// Complete tiled flow-field topology + island union-find + fixed-capacity LRU goal/tile cache.
pub type NavGoalCache = NavTileCache;

pub struct NavTileCache {
    pub sectors_w: usize,
    pub sectors_h: usize,
    pub sector_count: usize,
    pub seen_grid_hash: u64,
    pub step_seq: u32,
    pub dirty_sectors: [u64; 4],

    // Per-cell & per-sector topological region/island maps (`O(1)` reachability!)
    pub cell_local_region: [u8; NAV_MAX_CELLS],
    pub sector_region_count: [u8; NAV_MAX_SECTORS],
    pub region_island: [u16; NAV_MAX_REGION_NODES],
    uf_parent: [u16; NAV_MAX_REGION_NODES],

    // Portal graph
    pub portals: [NavPortal; NAV_MAX_PORTALS],
    pub edge_portal_count: [u8; NAV_MAX_SECTOR_EDGES],
    pub sector_portals: [[u16; NAV_MAX_SECTOR_PORTALS]; NAV_MAX_SECTORS],
    pub sector_portal_count: [u8; NAV_MAX_SECTORS],
    pub sector_portal_dist:
        [[[u16; NAV_MAX_SECTOR_PORTALS]; NAV_MAX_SECTOR_PORTALS]; NAV_MAX_SECTORS],

    // Multi-goal LRU + tile pool
    pub goals: [GoalCacheEntry; NAV_GOAL_CACHE_CAP],
    goal_lru_head: u8,
    goal_lru_tail: u8,
    portal_graphs: [PortalGraphSlot; NAV_PORTAL_GRAPH_CACHE_CAP],

    pub tile_flows: [[u8; 256]; NAV_TILE_POOL_CAP],
    pub tile_meta: [TileCacheEntry; NAV_TILE_POOL_CAP],
    tile_hash_head: [u16; NAV_TILE_HASH_CAP],
    tile_lru_head: u16,
    tile_lru_tail: u16,
    tile_free_head: u16,

    // Pre-allocated scratch for zero-alloc portal Dijkstra, 18x18 solves & dirty tile queue
    heap_scratch: [(u32, u16); NAV_MAX_PORTALS],
    halo_integ: [i32; HALO_CELLS],
    halo_cost: [u8; HALO_CELLS],
    dirty_tile_queue: [(u8, u16); NAV_TILE_POOL_CAP],
    dirty_tile_head: usize,
    dirty_tile_tail: usize,
    dirty_wave_budget: usize,
    pub total_portal_solves: u32,
    pub total_tile_solves: u32,
    pub total_tile_hits: u32,
    pub island_count: u32,
}

impl NavTileCache {
    /// Initializes an already zeroed `NavTileCache` inside `Box<NavWorld>` without stack staging.
    pub fn reset_in_place(&mut self) {
        self.sectors_w = 0;
        self.sectors_h = 0;
        self.sector_count = 0;
        self.seen_grid_hash = 0;
        self.step_seq = 0;
        self.island_count = 0;
        self.dirty_sectors = [u64::MAX; 4];

        self.cell_local_region.fill(255);
        self.sector_region_count.fill(0);
        self.region_island.fill(0);
        for (i, p) in self.uf_parent.iter_mut().enumerate() {
            *p = i as u16;
        }

        self.portals.fill(NavPortal::default());
        self.edge_portal_count.fill(0);
        for row in &mut self.sector_portals {
            row.fill(u16::MAX);
        }
        self.sector_portal_count.fill(0);
        for mat in &mut self.sector_portal_dist {
            for r in mat {
                r.fill(u16::MAX);
            }
        }

        self.goals.fill(GoalCacheEntry::default());
        for g in &mut self.goals {
            g.portal_graph_slot = u8::MAX;
            g.lru_prev = u8::MAX;
            g.lru_next = u8::MAX;
        }
        self.goal_lru_head = u8::MAX;
        self.goal_lru_tail = u8::MAX;

        for pg in &mut self.portal_graphs {
            pg.active = false;
            pg.goal_slot = u8::MAX;
            pg.lru_seq = 0;
            pg.portal_dist.fill(u32::MAX);
            pg.portal_closer_side.fill(0);
        }

        for tile in &mut self.tile_flows {
            tile.fill(NAV_UNREACHED);
        }
        for (i, m) in self.tile_meta.iter_mut().enumerate() {
            *m = TileCacheEntry {
                active: false,
                dirty: false,
                goal_slot: u8::MAX,
                sector: 0,
                lru_prev: u16::MAX,
                lru_next: if i + 1 < NAV_TILE_POOL_CAP {
                    (i + 1) as u16
                } else {
                    u16::MAX
                },
                hash_next: u16::MAX,
                last_used_seq: 0,
            };
        }
        self.tile_hash_head.fill(u16::MAX);
        self.tile_lru_head = u16::MAX;
        self.tile_lru_tail = u16::MAX;
        self.tile_free_head = 0;

        self.heap_scratch.fill((0, 0));
        self.halo_integ.fill(i32::MAX);
        self.halo_cost.fill(NAV_WALL);
        self.dirty_tile_queue.fill((0, 0));
        self.dirty_tile_head = 0;
        self.dirty_tile_tail = 0;
        self.dirty_wave_budget = 0;
        self.total_portal_solves = 0;
        self.total_tile_solves = 0;
        self.total_tile_hits = 0;
    }

    #[inline(always)]
    pub const fn sector_bounds(
        &self,
        sector: usize,
        w: usize,
        h: usize,
    ) -> (usize, usize, usize, usize) {
        let sx = sector % self.sectors_w;
        let sz = sector / self.sectors_w;
        let x0 = sx * NAV_SECTOR_SIZE;
        let z0 = sz * NAV_SECTOR_SIZE;
        let x1 = if x0 + NAV_SECTOR_SIZE < w {
            x0 + NAV_SECTOR_SIZE
        } else {
            w
        };
        let z1 = if z0 + NAV_SECTOR_SIZE < h {
            z0 + NAV_SECTOR_SIZE
        } else {
            h
        };
        (x0, x1, z0, z1)
    }

    #[inline(always)]
    pub const fn sector_of_cell(&self, ix: usize, iz: usize) -> usize {
        (iz >> 4) * self.sectors_w + (ix >> 4)
    }

    #[inline(always)]
    fn ew_edge_idx(&self, sx: usize, sz: usize) -> usize {
        sz * (self.sectors_w - 1) + sx
    }

    #[inline(always)]
    fn ns_edge_idx(&self, sx: usize, sz: usize) -> usize {
        let ew_total = self.sectors_h * self.sectors_w.saturating_sub(1);
        ew_total + sz * self.sectors_w + sx
    }

    /// Returns `true` iff `(x0, z0)` and `(x1, z1)` are passable and lie on the same connected
    /// topological island (`O(1)` lookup, zero graph search!).
    #[inline]
    pub fn are_points_connected(&self, grid: &NavGrid, x0: f32, z0: f32, x1: f32, z1: f32) -> bool {
        if self.sector_count == 0 {
            return false;
        }
        let Some((ix0, iz0)) = grid.world_to_cell_raw(x0, z0) else {
            return false;
        };
        let Some((ix1, iz1)) = grid.world_to_cell_raw(x1, z1) else {
            return false;
        };
        let w = grid.desc.w as usize;
        let c0 = iz0 * w + ix0;
        let c1 = iz1 * w + ix1;
        if grid.cost[c0] == NAV_WALL || grid.cost[c1] == NAV_WALL {
            return false;
        }
        let s0 = self.sector_of_cell(ix0, iz0);
        let s1 = self.sector_of_cell(ix1, iz1);
        if s0 >= self.sector_count || s1 >= self.sector_count {
            return false;
        }
        let r0 = self.cell_local_region[c0];
        let r1 = self.cell_local_region[c1];
        if r0 >= NAV_MAX_REGIONS_PER_SECTOR as u8 || r1 >= NAV_MAX_REGIONS_PER_SECTOR as u8 {
            return false;
        }
        let id0 = self.region_island[(s0 << 5) + (r0 as usize)];
        let id1 = self.region_island[(s1 << 5) + (r1 as usize)];
        id0 != 0 && id0 == id1
    }

    /// Returns the Island ID of world `(x, z)` (`0` if wall/OOB).
    #[inline]
    pub fn island_id_at(&self, grid: &NavGrid, x: f32, z: f32) -> u16 {
        if self.sector_count == 0 {
            return 0;
        }
        let Some((ix, iz)) = grid.world_to_cell_raw(x, z) else {
            return 0;
        };
        let w = grid.desc.w as usize;
        let c = iz * w + ix;
        if grid.cost[c] == NAV_WALL {
            return 0;
        }
        let s = self.sector_of_cell(ix, iz);
        if s >= self.sector_count {
            return 0;
        }
        let r = self.cell_local_region[c];
        if r >= NAV_MAX_REGIONS_PER_SECTOR as u8 {
            return 0;
        }
        self.region_island[(s << 5) + (r as usize)]
    }

    /// Marks sectors intersecting inclusive cell rectangle `[x0..=x1, z0..=z1]` dirty.
    pub fn mark_dirty_rect(&mut self, x0: usize, z0: usize, x1: usize, z1: usize) {
        if self.sectors_w == 0 || self.sectors_h == 0 || x0 > x1 || z0 > z1 {
            return;
        }
        let sx0 = (x0 >> 4).min(self.sectors_w - 1);
        let sx1 = (x1 >> 4).min(self.sectors_w - 1);
        let sz0 = (z0 >> 4).min(self.sectors_h - 1);
        let sz1 = (z1 >> 4).min(self.sectors_h - 1);
        for sz in sz0..=sz1 {
            for sx in sx0..=sx1 {
                let sid = sz * self.sectors_w + sx;
                if sid < NAV_MAX_SECTORS {
                    self.dirty_sectors[sid >> 6] |= 1u64 << (sid & 63);
                }
            }
        }
    }

    /// Invalidates all sectors on grid reconfigure/bake.
    pub fn invalidate_all(&mut self) {
        self.seen_grid_hash = 0;
        self.dirty_sectors = [u64::MAX; 4];
        self.dirty_tile_head = 0;
        self.dirty_tile_tail = 0;
        self.dirty_wave_budget = 0;
        for g in &mut self.goals {
            if g.active {
                g.dirty_portals = true;
            }
        }
        for pg in &mut self.portal_graphs {
            pg.active = false;
        }
    }

    /// Synchronizes local regions, sector portals, Island IDs, and impacted goal/tile dirty marks
    /// for ONLY the dirty sectors recorded on `grid` / `self`. Returns count of dirty sectors updated.
    pub fn sync_with_grid(&mut self, grid: &mut NavGrid) -> u32 {
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        if w < 3 || h < 3 {
            return 0;
        }
        let sw = w.div_ceil(NAV_SECTOR_SIZE);
        let sh = h.div_ceil(NAV_SECTOR_SIZE);
        let sc = sw * sh;
        if sc > NAV_MAX_SECTORS {
            return 0;
        }

        // Merge any dirty sector bits pushed directly into `grid.dirty_sector_mask`
        let mut any_grid_dirty = false;
        for i in 0..4 {
            let m = grid.dirty_sector_mask[i];
            if m != 0 {
                self.dirty_sectors[i] |= m;
                grid.dirty_sector_mask[i] = 0;
                any_grid_dirty = true;
            }
        }

        let dims_changed = self.sectors_w != sw || self.sectors_h != sh || self.sector_count != sc;
        let hash_changed = self.seen_grid_hash != grid.grid_hash;
        if dims_changed {
            self.sectors_w = sw;
            self.sectors_h = sh;
            self.sector_count = sc;
            self.dirty_sectors = [u64::MAX; 4];
            self.edge_portal_count.fill(0);
            for p in &mut self.portals {
                p.active = 0;
            }
            for g in &mut self.goals {
                if g.active {
                    g.dirty_portals = true;
                }
            }
            for pg in &mut self.portal_graphs {
                pg.active = false;
            }
        } else if !hash_changed && !any_grid_dirty && self.dirty_sectors == [0; 4] {
            return 0;
        } else if hash_changed && self.dirty_sectors == [0; 4] {
            self.dirty_sectors = [u64::MAX; 4];
        }

        // Clamp dirty mask to `0..sc`
        let mut work_mask = [0u64; 4];
        for (i, w_slot) in work_mask.iter_mut().enumerate() {
            let valid_bits = if sc <= i * 64 {
                0
            } else if sc >= (i + 1) * 64 {
                u64::MAX
            } else {
                (1u64 << (sc - i * 64)) - 1
            };
            *w_slot = self.dirty_sectors[i] & valid_bits;
            self.dirty_sectors[i] = 0;
        }

        if work_mask == [0; 4] {
            self.seen_grid_hash = grid.grid_hash;
            return 0;
        }

        // Track islands touched BEFORE topology update so we know which cached goals are affected.
        let mut pre_dirty_islands = [0u16; 64];
        let mut pre_island_cnt = 0usize;
        let mut dirty_sector_list = [0u16; NAV_MAX_SECTORS];
        let mut dirty_count = 0usize;

        for (word_idx, &word) in work_mask.iter().enumerate() {
            let mut m = word;
            while m != 0 {
                let b = m.trailing_zeros() as usize;
                m &= m - 1;
                let s = word_idx * 64 + b;
                dirty_sector_list[dirty_count] = s as u16;
                dirty_count += 1;

                if !dims_changed {
                    let r_cnt = self.sector_region_count[s] as usize;
                    for r in 0..r_cnt {
                        let isl = self.region_island[(s << 5) + r];
                        if isl != 0
                            && pre_island_cnt < pre_dirty_islands.len()
                            && !pre_dirty_islands[..pre_island_cnt].contains(&isl)
                        {
                            pre_dirty_islands[pre_island_cnt] = isl;
                            pre_island_cnt += 1;
                        }
                    }
                }
            }
        }

        // 1. Recompute local regions ONLY inside dirty sectors
        for &s_u16 in &dirty_sector_list[..dirty_count] {
            self.rebuild_sector_local_regions(s_u16 as usize, grid);
        }

        // 2. Re-extract portals ONLY on edges touching dirty sectors
        for &s_u16 in &dirty_sector_list[..dirty_count] {
            let s = s_u16 as usize;
            let sx = s % sw;
            let sz = s / sw;
            if sx > 0 {
                self.rebuild_ew_edge(sx - 1, sz, grid);
            }
            if sx + 1 < sw {
                self.rebuild_ew_edge(sx, sz, grid);
            }
            if sz > 0 {
                self.rebuild_ns_edge(sx, sz - 1, grid);
            }
            if sz + 1 < sh {
                self.rebuild_ns_edge(sx, sz, grid);
            }
        }

        // 3. Recompute intra-sector portal-to-portal distances ONLY for dirty sectors
        for &s_u16 in &dirty_sector_list[..dirty_count] {
            self.rebuild_sector_portal_matrix(s_u16 as usize, grid);
        }

        // 4. Recompute global Island IDs across the compact portal graph via Union-Find
        self.recompute_islands();

        // Collect islands touching dirty sectors AFTER update as well (handles island merges!)
        let mut post_dirty_islands = [0u16; 64];
        let mut post_island_cnt = 0usize;
        for &s_u16 in &dirty_sector_list[..dirty_count] {
            let s = s_u16 as usize;
            let r_cnt = self.sector_region_count[s] as usize;
            for r in 0..r_cnt {
                let isl = self.region_island[(s << 5) + r];
                if isl != 0
                    && post_island_cnt < post_dirty_islands.len()
                    && !post_dirty_islands[..post_island_cnt].contains(&isl)
                {
                    post_dirty_islands[post_island_cnt] = isl;
                    post_island_cnt += 1;
                }
            }
        }

        // 5. Mark impacted goals & cached tiles dirty and enqueue for <= 2-tick re-solve
        let all_impacted = dims_changed || dirty_count == sc;
        for g_idx in 0..NAV_GOAL_CACHE_CAP {
            if !self.goals[g_idx].active {
                continue;
            }
            let gs = self.goals[g_idx].goal_sector as usize;
            let cur_isl = self.island_id_for_cell(
                self.goals[g_idx].key.cell_x as usize,
                self.goals[g_idx].key.cell_z as usize,
                w,
            );
            let old_isl = self.goals[g_idx].goal_island;
            self.goals[g_idx].goal_island = cur_isl;

            let is_dirty_sec = gs < NAV_MAX_SECTORS && ((work_mask[gs >> 6] >> (gs & 63)) & 1) != 0;
            let touched_island = (old_isl != 0
                && pre_dirty_islands[..pre_island_cnt].contains(&old_isl))
                || (cur_isl != 0 && post_dirty_islands[..post_island_cnt].contains(&cur_isl));

            if all_impacted || is_dirty_sec || touched_island || old_isl != cur_isl {
                self.goals[g_idx].dirty_portals = true;
                if (self.goals[g_idx].portal_graph_slot as usize) < NAV_PORTAL_GRAPH_CACHE_CAP {
                    self.portal_graphs[self.goals[g_idx].portal_graph_slot as usize].active = false;
                    self.goals[g_idx].portal_graph_slot = u8::MAX;
                }
            }
        }

        // Enqueue impacted active tiles (`dirty` sector or `dirty_portals` goal or still-dirty)
        self.dirty_tile_head = 0;
        self.dirty_tile_tail = 0;
        for ti in 0..NAV_TILE_POOL_CAP {
            if !self.tile_meta[ti].active {
                continue;
            }
            let gs = self.tile_meta[ti].goal_slot as usize;
            let sec = self.tile_meta[ti].sector as usize;
            let sec_dirty = sec < NAV_MAX_SECTORS && ((work_mask[sec >> 6] >> (sec & 63)) & 1) != 0;
            let goal_dirty =
                gs < NAV_GOAL_CACHE_CAP && self.goals[gs].active && self.goals[gs].dirty_portals;
            if self.tile_meta[ti].dirty || sec_dirty || goal_dirty {
                self.tile_meta[ti].dirty = true;
                if self.dirty_tile_tail < NAV_TILE_POOL_CAP {
                    self.dirty_tile_queue[self.dirty_tile_tail] = (gs as u8, sec as u16);
                    self.dirty_tile_tail += 1;
                }
            }
        }
        self.dirty_wave_budget = self.dirty_tile_tail.div_ceil(2).max(16);

        self.seen_grid_hash = grid.grid_hash;
        dirty_count as u32
    }

    /// Re-solves impacted dirty tiles/portals, pacing work so all impacted tiles finish in <= 2 ticks.
    /// Returns number of tiles re-solved during this tick.
    pub fn step_dirty_tiles(&mut self, grid: &mut NavGrid, max_tiles_override: usize) -> u32 {
        let _ = self.sync_with_grid(grid);
        let rem = self.dirty_tile_tail.saturating_sub(self.dirty_tile_head);
        if rem == 0 {
            return 0;
        }
        // Use fixed half-wave budget so any dirty wave clears completely in <= 2 ticks!
        let budget = if max_tiles_override > 0 {
            max_tiles_override
        } else {
            self.dirty_wave_budget.max(rem.div_ceil(2)).max(16)
        };
        let mut solved = 0u32;
        while self.dirty_tile_head < self.dirty_tile_tail && (solved as usize) < budget {
            let (g_slot, sec) = self.dirty_tile_queue[self.dirty_tile_head];
            self.dirty_tile_head += 1;
            let g_idx = g_slot as usize;
            let sector = sec as usize;
            if g_idx >= NAV_GOAL_CACHE_CAP || !self.goals[g_idx].active {
                continue;
            }
            if let Some(ti) = self.find_tile(g_slot, sec) {
                if self.tile_meta[ti].dirty {
                    let pg_idx = self.ensure_goal_portal_graph(g_idx, grid);
                    self.solve_tile_into(ti, g_idx, pg_idx, sector, grid);
                    self.tile_meta[ti].dirty = false;
                    solved += 1;
                }
            }
        }
        if self.dirty_tile_head >= self.dirty_tile_tail {
            self.dirty_tile_head = 0;
            self.dirty_tile_tail = 0;
        }
        solved
    }

    /// Returns number of cached tiles still waiting to be re-solved.
    #[inline]
    pub fn pending_dirty_tile_count(&self) -> usize {
        self.dirty_tile_tail.saturating_sub(self.dirty_tile_head)
    }

    fn rebuild_sector_local_regions(&mut self, sector: usize, grid: &NavGrid) {
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        let (x0, x1, z0, z1) = self.sector_bounds(sector, w, h);
        for iz in z0..z1 {
            for ix in x0..x1 {
                self.cell_local_region[iz * w + ix] = 255;
            }
        }
        let mut stack = [(0u8, 0u8); 256];
        let mut reg_count = 0usize;
        for iz in z0..z1 {
            for ix in x0..x1 {
                let c = iz * w + ix;
                if grid.cost[c] == NAV_WALL || self.cell_local_region[c] != 255 {
                    continue;
                }
                let reg_id = reg_count.min(NAV_MAX_REGIONS_PER_SECTOR - 1) as u8;
                reg_count += 1;
                self.cell_local_region[c] = reg_id;
                let mut sp = 0usize;
                stack[sp] = (ix as u8, iz as u8);
                sp += 1;

                while sp > 0 {
                    sp -= 1;
                    let (cx, cz) = (stack[sp].0 as usize, stack[sp].1 as usize);
                    if cx + 1 < x1 {
                        let nc = cz * w + (cx + 1);
                        if grid.cost[nc] != NAV_WALL && self.cell_local_region[nc] == 255 {
                            self.cell_local_region[nc] = reg_id;
                            stack[sp] = ((cx + 1) as u8, cz as u8);
                            sp += 1;
                        }
                    }
                    if cx > x0 {
                        let nc = cz * w + (cx - 1);
                        if grid.cost[nc] != NAV_WALL && self.cell_local_region[nc] == 255 {
                            self.cell_local_region[nc] = reg_id;
                            stack[sp] = ((cx - 1) as u8, cz as u8);
                            sp += 1;
                        }
                    }
                    if cz + 1 < z1 {
                        let nc = (cz + 1) * w + cx;
                        if grid.cost[nc] != NAV_WALL && self.cell_local_region[nc] == 255 {
                            self.cell_local_region[nc] = reg_id;
                            stack[sp] = (cx as u8, (cz + 1) as u8);
                            sp += 1;
                        }
                    }
                    if cz > z0 {
                        let nc = (cz - 1) * w + cx;
                        if grid.cost[nc] != NAV_WALL && self.cell_local_region[nc] == 255 {
                            self.cell_local_region[nc] = reg_id;
                            stack[sp] = (cx as u8, (cz - 1) as u8);
                            sp += 1;
                        }
                    }
                }
            }
        }
        self.sector_region_count[sector] = reg_count.min(NAV_MAX_REGIONS_PER_SECTOR) as u8;
    }

    fn rebuild_ew_edge(&mut self, sx: usize, sz: usize, grid: &NavGrid) {
        let edge_idx = self.ew_edge_idx(sx, sz);
        if edge_idx >= NAV_MAX_SECTOR_EDGES {
            return;
        }
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        let sa = sz * self.sectors_w + sx;
        let sb = sa + 1;
        let (_, ax1, z0, z1) = self.sector_bounds(sa, w, h);
        let ax = ax1 - 1;
        let bx = ax + 1;
        let base_slot = edge_idx * NAV_MAX_PORTALS_PER_EDGE;
        for k in 0..NAV_MAX_PORTALS_PER_EDGE {
            self.portals[base_slot + k].active = 0;
        }

        let mut p_cnt = 0usize;
        let mut iz = z0;
        while iz < z1 {
            let ca = iz * w + ax;
            let cb = iz * w + bx;
            if grid.cost[ca] == NAV_WALL || grid.cost[cb] == NAV_WALL {
                iz += 1;
                continue;
            }
            let la = self.cell_local_region[ca];
            let lb = self.cell_local_region[cb];
            let start = iz;
            iz += 1;
            while iz < z1 {
                let ca2 = iz * w + ax;
                let cb2 = iz * w + bx;
                if grid.cost[ca2] == NAV_WALL
                    || grid.cost[cb2] == NAV_WALL
                    || self.cell_local_region[ca2] != la
                    || self.cell_local_region[cb2] != lb
                {
                    break;
                }
                iz += 1;
            }
            if p_cnt < NAV_MAX_PORTALS_PER_EDGE {
                let len = iz - start;
                let mid = start + len / 2;
                self.portals[base_slot + p_cnt] = NavPortal {
                    sector_a: sa as u16,
                    sector_b: sb as u16,
                    local_a: la,
                    local_b: lb,
                    edge_start: (start - z0) as u8,
                    edge_len: len as u8,
                    dir: 0,
                    active: 1,
                    cell_a: (mid * w + ax) as u16,
                    cell_b: (mid * w + bx) as u16,
                    island_id: 0,
                };
                p_cnt += 1;
            }
        }
        self.edge_portal_count[edge_idx] = p_cnt as u8;
    }

    fn rebuild_ns_edge(&mut self, sx: usize, sz: usize, grid: &NavGrid) {
        let edge_idx = self.ns_edge_idx(sx, sz);
        if edge_idx >= NAV_MAX_SECTOR_EDGES {
            return;
        }
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        let sa = sz * self.sectors_w + sx;
        let sb = sa + self.sectors_w;
        let (x0, x1, _, az1) = self.sector_bounds(sa, w, h);
        let az = az1 - 1;
        let bz = az + 1;
        let base_slot = edge_idx * NAV_MAX_PORTALS_PER_EDGE;
        for k in 0..NAV_MAX_PORTALS_PER_EDGE {
            self.portals[base_slot + k].active = 0;
        }

        let mut p_cnt = 0usize;
        let mut ix = x0;
        while ix < x1 {
            let ca = az * w + ix;
            let cb = bz * w + ix;
            if grid.cost[ca] == NAV_WALL || grid.cost[cb] == NAV_WALL {
                ix += 1;
                continue;
            }
            let la = self.cell_local_region[ca];
            let lb = self.cell_local_region[cb];
            let start = ix;
            ix += 1;
            while ix < x1 {
                let ca2 = az * w + ix;
                let cb2 = bz * w + ix;
                if grid.cost[ca2] == NAV_WALL
                    || grid.cost[cb2] == NAV_WALL
                    || self.cell_local_region[ca2] != la
                    || self.cell_local_region[cb2] != lb
                {
                    break;
                }
                ix += 1;
            }
            if p_cnt < NAV_MAX_PORTALS_PER_EDGE {
                let len = ix - start;
                let mid = start + len / 2;
                self.portals[base_slot + p_cnt] = NavPortal {
                    sector_a: sa as u16,
                    sector_b: sb as u16,
                    local_a: la,
                    local_b: lb,
                    edge_start: (start - x0) as u8,
                    edge_len: len as u8,
                    dir: 1,
                    active: 1,
                    cell_a: (az * w + mid) as u16,
                    cell_b: (bz * w + mid) as u16,
                    island_id: 0,
                };
                p_cnt += 1;
            }
        }
        self.edge_portal_count[edge_idx] = p_cnt as u8;
    }

    /// Gathers all portal slots touching `sector` (West, East, North, South edges).
    fn gather_sector_portals(&self, sector: usize, out: &mut [u16; 32]) -> usize {
        let sx = sector % self.sectors_w;
        let sz = sector / self.sectors_w;
        let mut cnt = 0usize;
        let mut push_edge = |edge_idx: usize| {
            if edge_idx < NAV_MAX_SECTOR_EDGES {
                let n = self.edge_portal_count[edge_idx] as usize;
                let base = edge_idx * NAV_MAX_PORTALS_PER_EDGE;
                for k in 0..n {
                    if cnt < out.len() && self.portals[base + k].active != 0 {
                        out[cnt] = (base + k) as u16;
                        cnt += 1;
                    }
                }
            }
        };
        if sx > 0 {
            push_edge(self.ew_edge_idx(sx - 1, sz));
        }
        if sx + 1 < self.sectors_w {
            push_edge(self.ew_edge_idx(sx, sz));
        }
        if sz > 0 {
            push_edge(self.ns_edge_idx(sx, sz - 1));
        }
        if sz + 1 < self.sectors_h {
            push_edge(self.ns_edge_idx(sx, sz));
        }
        cnt
    }

    fn rebuild_sector_portal_matrix(&mut self, sector: usize, grid: &NavGrid) {
        let mut all_p = [u16::MAX; 32];
        let total = self.gather_sector_portals(sector, &mut all_p);
        let cnt = total.min(NAV_MAX_SECTOR_PORTALS);
        self.sector_portal_count[sector] = cnt as u8;
        self.sector_portals[sector].fill(u16::MAX);
        self.sector_portals[sector][..cnt].copy_from_slice(&all_p[..cnt]);
        for row in &mut self.sector_portal_dist[sector] {
            row.fill(u16::MAX);
        }
        if cnt == 0 {
            return;
        }

        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        let (x0, x1, z0, z1) = self.sector_bounds(sector, w, h);
        let lw = x1 - x0;
        let lh = z1 - z0;

        let mut dist = [i32::MAX; 256];
        let mut heap = [(0i32, 0u8); 256];

        for i in 0..cnt {
            let p_slot = self.sector_portals[sector][i] as usize;
            let p = self.portals[p_slot];
            let c_in_s = if p.sector_a as usize == sector {
                p.cell_a as usize
            } else {
                p.cell_b as usize
            };
            let px = c_in_s % w;
            let pz = c_in_s / w;
            if px < x0 || px >= x1 || pz < z0 || pz >= z1 {
                continue;
            }
            let start_l = (pz - z0) * lw + (px - x0);
            dist.fill(i32::MAX);
            dist[start_l] = 0;
            let mut hlen = 0usize;
            heap[hlen] = (0, start_l as u8);
            hlen += 1;

            while hlen > 0 {
                let (d, ul) = heap[0];
                hlen -= 1;
                if hlen > 0 {
                    heap[0] = heap[hlen];
                    let mut idx = 0usize;
                    loop {
                        let l = idx * 2 + 1;
                        let r = l + 1;
                        let mut sm = idx;
                        if l < hlen && heap[l].0 < heap[sm].0 {
                            sm = l;
                        }
                        if r < hlen && heap[r].0 < heap[sm].0 {
                            sm = r;
                        }
                        if sm == idx {
                            break;
                        }
                        heap.swap(idx, sm);
                        idx = sm;
                    }
                }
                let u = ul as usize;
                if d > dist[u] {
                    continue;
                }
                let ux = (u % lw) as isize;
                let uz = (u / lw) as isize;
                for &(dx, dz) in &OCTILE_DIRS {
                    let nx = ux + dx;
                    let nz = uz + dz;
                    if nx < 0 || nx >= (lw as isize) || nz < 0 || nz >= (lh as isize) {
                        continue;
                    }
                    let gx = x0 + (nx as usize);
                    let gz = z0 + (nz as usize);
                    let nc = gz * w + gx;
                    let cv = grid.cost[nc];
                    if cv == NAV_WALL {
                        continue;
                    }
                    if dx != 0 && dz != 0 {
                        let ax = grid.cost[(z0 + uz as usize) * w + gx];
                        let az = grid.cost[gz * w + (x0 + ux as usize)];
                        if ax == NAV_WALL || az == NAV_WALL {
                            continue;
                        }
                    }
                    let step = if dx != 0 && dz != 0 { DIAG_W } else { CARD_W };
                    let nd = d + step * (cv as i32).max(1);
                    let v = (nz as usize) * lw + (nx as usize);
                    if nd < dist[v] {
                        dist[v] = nd;
                        if hlen < 256 {
                            let mut idx = hlen;
                            heap[idx] = (nd, v as u8);
                            hlen += 1;
                            while idx > 0 {
                                let par = (idx - 1) >> 1;
                                if heap[idx].0 < heap[par].0 {
                                    heap.swap(idx, par);
                                    idx = par;
                                } else {
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            for j in 0..cnt {
                if i == j {
                    self.sector_portal_dist[sector][i][j] = 0;
                    continue;
                }
                let q_slot = self.sector_portals[sector][j] as usize;
                let q = self.portals[q_slot];
                let q_in_s = if q.sector_a as usize == sector {
                    q.cell_a as usize
                } else {
                    q.cell_b as usize
                };
                let qx = q_in_s % w;
                let qz = q_in_s / w;
                if qx >= x0 && qx < x1 && qz >= z0 && qz < z1 {
                    let ql = (qz - z0) * lw + (qx - x0);
                    let dv = dist[ql];
                    if dv != i32::MAX {
                        let cross = CARD_W * (grid.cost[q_in_s] as i32).max(1);
                        self.sector_portal_dist[sector][i][j] =
                            (dv.saturating_add(cross) as u32).min((u16::MAX as u32) - 1) as u16;
                    }
                }
            }
        }
    }

    #[inline]
    fn uf_find(&mut self, mut x: u16) -> u16 {
        while self.uf_parent[x as usize] != x {
            let p = self.uf_parent[x as usize];
            self.uf_parent[x as usize] = self.uf_parent[p as usize];
            x = p;
        }
        x
    }

    #[inline]
    fn uf_union(&mut self, a: u16, b: u16) {
        let ra = self.uf_find(a);
        let rb = self.uf_find(b);
        if ra != rb {
            if ra < rb {
                self.uf_parent[rb as usize] = ra;
            } else {
                self.uf_parent[ra as usize] = rb;
            }
        }
    }

    fn recompute_islands(&mut self) {
        let total_nodes = self.sector_count * NAV_MAX_REGIONS_PER_SECTOR;
        for i in 0..total_nodes {
            self.uf_parent[i] = i as u16;
            self.region_island[i] = 0;
        }

        let total_edges = self.sectors_h * self.sectors_w.saturating_sub(1)
            + self.sectors_w * self.sectors_h.saturating_sub(1);
        for edge_idx in 0..total_edges.min(NAV_MAX_SECTOR_EDGES) {
            let p_cnt = self.edge_portal_count[edge_idx] as usize;
            let base = edge_idx * NAV_MAX_PORTALS_PER_EDGE;
            for k in 0..p_cnt {
                let p = self.portals[base + k];
                if p.active == 0 {
                    continue;
                }
                if (p.local_a as usize) < NAV_MAX_REGIONS_PER_SECTOR
                    && (p.local_b as usize) < NAV_MAX_REGIONS_PER_SECTOR
                {
                    let na = ((p.sector_a as usize) << 5) + (p.local_a as usize);
                    let nb = ((p.sector_b as usize) << 5) + (p.local_b as usize);
                    self.uf_union(na as u16, nb as u16);
                }
            }
        }

        // Reuse `heap_scratch` temporarily? No, use a tiny inline root->island map in `uf_parent`?
        // Actually we can assign canonical IDs in two clean passes using `region_island` on roots!
        let mut next_island = 1u16;
        for s in 0..self.sector_count {
            let r_cnt = self.sector_region_count[s] as usize;
            for r in 0..r_cnt {
                let node = (s << 5) + r;
                let root = self.uf_find(node as u16) as usize;
                let mut isl = self.region_island[root];
                if isl == 0 {
                    isl = next_island;
                    next_island = next_island.saturating_add(1).max(1);
                    self.region_island[root] = isl;
                }
                self.region_island[node] = isl;
            }
        }
        self.island_count = next_island.saturating_sub(1) as u32;

        for edge_idx in 0..total_edges.min(NAV_MAX_SECTOR_EDGES) {
            let p_cnt = self.edge_portal_count[edge_idx] as usize;
            let base = edge_idx * NAV_MAX_PORTALS_PER_EDGE;
            for k in 0..p_cnt {
                let p = &mut self.portals[base + k];
                if p.active != 0 && (p.local_a as usize) < NAV_MAX_REGIONS_PER_SECTOR {
                    let node = ((p.sector_a as usize) << 5) + (p.local_a as usize);
                    p.island_id = self.region_island[node];
                }
            }
        }
    }

    #[inline]
    fn island_id_for_cell(&self, ix: usize, iz: usize, w: usize) -> u16 {
        let c = iz * w + ix;
        if c >= NAV_MAX_CELLS {
            return 0;
        }
        let r = self.cell_local_region[c];
        if r >= NAV_MAX_REGIONS_PER_SECTOR as u8 {
            return 0;
        }
        let s = self.sector_of_cell(ix, iz);
        if s >= self.sector_count {
            return 0;
        }
        self.region_island[(s << 5) + (r as usize)]
    }

    // ------------------------------------------------------------------------
    // Multi-Goal & Tile LRU Cache Management
    // ------------------------------------------------------------------------

    fn goal_lru_touch(&mut self, slot: usize) {
        self.step_seq = self.step_seq.wrapping_add(1);
        self.goals[slot].lru_seq = self.step_seq;
        let s_u8 = slot as u8;
        if self.goal_lru_head == s_u8 {
            return;
        }
        self.goal_lru_unlink(slot);
        let old_head = self.goal_lru_head;
        self.goals[slot].lru_prev = u8::MAX;
        self.goals[slot].lru_next = old_head;
        if old_head != u8::MAX {
            self.goals[old_head as usize].lru_prev = s_u8;
        } else {
            self.goal_lru_tail = s_u8;
        }
        self.goal_lru_head = s_u8;
    }

    fn goal_lru_unlink(&mut self, slot: usize) {
        let prev = self.goals[slot].lru_prev;
        let next = self.goals[slot].lru_next;
        if prev != u8::MAX {
            self.goals[prev as usize].lru_next = next;
        } else if self.goal_lru_head == slot as u8 {
            self.goal_lru_head = next;
        }
        if next != u8::MAX {
            self.goals[next as usize].lru_prev = prev;
        } else if self.goal_lru_tail == slot as u8 {
            self.goal_lru_tail = prev;
        }
        self.goals[slot].lru_prev = u8::MAX;
        self.goals[slot].lru_next = u8::MAX;
    }

    #[inline(always)]
    fn tile_hash_bucket(goal_slot: u8, sector: u16) -> usize {
        let h = ((goal_slot as usize).wrapping_mul(2654435761))
            ^ ((sector as usize).wrapping_mul(2246822519));
        h & (NAV_TILE_HASH_CAP - 1)
    }

    fn tile_hash_insert(&mut self, ti: usize) {
        let b = Self::tile_hash_bucket(self.tile_meta[ti].goal_slot, self.tile_meta[ti].sector);
        self.tile_meta[ti].hash_next = self.tile_hash_head[b];
        self.tile_hash_head[b] = ti as u16;
    }

    fn tile_hash_remove(&mut self, ti: usize) {
        let b = Self::tile_hash_bucket(self.tile_meta[ti].goal_slot, self.tile_meta[ti].sector);
        let mut prev = u16::MAX;
        let mut cur = self.tile_hash_head[b];
        while cur != u16::MAX {
            if cur as usize == ti {
                let next = self.tile_meta[ti].hash_next;
                if prev == u16::MAX {
                    self.tile_hash_head[b] = next;
                } else {
                    self.tile_meta[prev as usize].hash_next = next;
                }
                self.tile_meta[ti].hash_next = u16::MAX;
                return;
            }
            prev = cur;
            cur = self.tile_meta[cur as usize].hash_next;
        }
    }

    fn find_tile(&self, goal_slot: u8, sector: u16) -> Option<usize> {
        let b = Self::tile_hash_bucket(goal_slot, sector);
        let mut cur = self.tile_hash_head[b];
        while cur != u16::MAX {
            let ti = cur as usize;
            let m = &self.tile_meta[ti];
            if m.active && m.goal_slot == goal_slot && m.sector == sector {
                return Some(ti);
            }
            cur = m.hash_next;
        }
        None
    }

    fn tile_lru_touch(&mut self, ti: usize) {
        self.step_seq = self.step_seq.wrapping_add(1);
        self.tile_meta[ti].last_used_seq = self.step_seq;
        let t_u16 = ti as u16;
        if self.tile_lru_head == t_u16 {
            return;
        }
        self.tile_lru_unlink(ti);
        let old_head = self.tile_lru_head;
        self.tile_meta[ti].lru_prev = u16::MAX;
        self.tile_meta[ti].lru_next = old_head;
        if old_head != u16::MAX {
            self.tile_meta[old_head as usize].lru_prev = t_u16;
        } else {
            self.tile_lru_tail = t_u16;
        }
        self.tile_lru_head = t_u16;
    }

    fn tile_lru_unlink(&mut self, ti: usize) {
        let prev = self.tile_meta[ti].lru_prev;
        let next = self.tile_meta[ti].lru_next;
        if prev != u16::MAX {
            self.tile_meta[prev as usize].lru_next = next;
        } else if self.tile_lru_head == ti as u16 {
            self.tile_lru_head = next;
        }
        if next != u16::MAX {
            self.tile_meta[next as usize].lru_prev = prev;
        } else if self.tile_lru_tail == ti as u16 {
            self.tile_lru_tail = prev;
        }
        self.tile_meta[ti].lru_prev = u16::MAX;
        self.tile_meta[ti].lru_next = u16::MAX;
    }

    fn free_tiles_for_goal(&mut self, goal_slot: u8) {
        for ti in 0..NAV_TILE_POOL_CAP {
            if self.tile_meta[ti].active && self.tile_meta[ti].goal_slot == goal_slot {
                self.tile_hash_remove(ti);
                self.tile_lru_unlink(ti);
                self.tile_meta[ti].active = false;
                self.tile_meta[ti].dirty = false;
                self.tile_meta[ti].goal_slot = u8::MAX;
                self.tile_meta[ti].lru_next = self.tile_free_head;
                self.tile_free_head = ti as u16;
            }
        }
    }

    fn alloc_tile_slot(&mut self) -> usize {
        if self.tile_free_head != u16::MAX {
            let ti = self.tile_free_head as usize;
            self.tile_free_head = self.tile_meta[ti].lru_next;
            self.tile_meta[ti].lru_next = u16::MAX;
            return ti;
        }
        let evict = self.tile_lru_tail as usize;
        self.tile_hash_remove(evict);
        self.tile_lru_unlink(evict);
        self.tile_meta[evict].active = false;
        self.tile_meta[evict].dirty = false;
        evict
    }

    /// Acquires or LRU-allocates a goal slot for `key` inside `NavGoalCache` (supports 32 concurrent goals).
    pub fn acquire_goal(&mut self, key: GoalKey, grid: &mut NavGrid) -> Option<usize> {
        let _ = self.sync_with_grid(grid);
        self.acquire_goal_read_grid(key, grid)
    }

    fn acquire_goal_read_grid(&mut self, key: GoalKey, grid: &NavGrid) -> Option<usize> {
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        if (key.cell_x as usize) >= w || (key.cell_z as usize) >= h {
            return None;
        }

        if let Some(idx) =
            (0..NAV_GOAL_CACHE_CAP).find(|&i| self.goals[i].active && self.goals[i].key == key)
        {
            self.goal_lru_touch(idx);
            return Some(idx);
        }

        let slot = if let Some(free) = (0..NAV_GOAL_CACHE_CAP).find(|&i| !self.goals[i].active) {
            free
        } else {
            let evict = self.goal_lru_tail as usize;
            self.free_tiles_for_goal(evict as u8);
            if (self.goals[evict].portal_graph_slot as usize) < NAV_PORTAL_GRAPH_CACHE_CAP {
                self.portal_graphs[self.goals[evict].portal_graph_slot as usize].active = false;
            }
            self.goal_lru_unlink(evict);
            self.goals[evict].active = false;
            evict
        };

        let gx = key.cell_x as usize;
        let gz = key.cell_z as usize;
        let g_sec = self.sector_of_cell(gx, gz);
        let g_reg = self.cell_local_region[gz * w + gx];
        let g_isl = self.island_id_for_cell(gx, gz, w);
        let world_x = grid.desc.origin[0] + ((gx as f32) + 0.5) * grid.desc.cell_m;
        let world_z = grid.desc.origin[1] + ((gz as f32) + 0.5) * grid.desc.cell_m;

        self.goals[slot] = GoalCacheEntry {
            active: true,
            dirty_portals: true,
            key,
            goal_sector: g_sec as u16,
            goal_island: g_isl,
            goal_local_reg: g_reg,
            portal_graph_slot: u8::MAX,
            lru_prev: u8::MAX,
            lru_next: u8::MAX,
            lru_seq: 0,
            goal_world: [world_x, world_z],
        };
        self.goal_lru_touch(slot);
        Some(slot)
    }

    /// Invalidates any cached goal slot matching `goal_id`.
    pub fn invalidate_goal_id(&mut self, goal_id: u64) {
        for i in 0..NAV_GOAL_CACHE_CAP {
            if self.goals[i].active && self.goals[i].key.id == goal_id {
                self.free_tiles_for_goal(i as u8);
                if (self.goals[i].portal_graph_slot as usize) < NAV_PORTAL_GRAPH_CACHE_CAP {
                    self.portal_graphs[self.goals[i].portal_graph_slot as usize].active = false;
                }
                self.goal_lru_unlink(i);
                self.goals[i].active = false;
            }
        }
    }

    /// Returns count of currently active goal slots in `NavGoalCache`.
    #[inline]
    pub fn active_goal_count(&self) -> usize {
        self.goals.iter().filter(|g| g.active).count()
    }

    /// Returns count of currently cached `16x16` flow tiles in the LRU pool.
    #[inline]
    pub fn active_tile_count(&self) -> usize {
        self.tile_meta.iter().filter(|t| t.active).count()
    }

    fn ensure_goal_portal_graph(&mut self, goal_slot: usize, grid: &NavGrid) -> usize {
        let cur_pg = self.goals[goal_slot].portal_graph_slot as usize;
        if cur_pg < NAV_PORTAL_GRAPH_CACHE_CAP
            && self.portal_graphs[cur_pg].active
            && self.portal_graphs[cur_pg].goal_slot as usize == goal_slot
            && !self.goals[goal_slot].dirty_portals
        {
            self.step_seq = self.step_seq.wrapping_add(1);
            self.portal_graphs[cur_pg].lru_seq = self.step_seq;
            return cur_pg;
        }

        let pg_idx = if cur_pg < NAV_PORTAL_GRAPH_CACHE_CAP
            && (!self.portal_graphs[cur_pg].active
                || self.portal_graphs[cur_pg].goal_slot as usize == goal_slot)
        {
            cur_pg
        } else if let Some(free) =
            (0..NAV_PORTAL_GRAPH_CACHE_CAP).find(|&i| !self.portal_graphs[i].active)
        {
            free
        } else {
            let mut oldest_idx = 0usize;
            let mut oldest_seq = u32::MAX;
            for (i, pg) in self.portal_graphs.iter().enumerate() {
                if pg.lru_seq < oldest_seq {
                    oldest_seq = pg.lru_seq;
                    oldest_idx = i;
                }
            }
            let prev_goal = self.portal_graphs[oldest_idx].goal_slot as usize;
            if prev_goal < NAV_GOAL_CACHE_CAP {
                self.goals[prev_goal].portal_graph_slot = u8::MAX;
            }
            oldest_idx
        };

        self.solve_portal_graph_into(goal_slot, pg_idx, grid);
        self.goals[goal_slot].portal_graph_slot = pg_idx as u8;
        self.goals[goal_slot].dirty_portals = false;
        pg_idx
    }

    fn solve_portal_graph_into(&mut self, goal_slot: usize, pg_idx: usize, grid: &NavGrid) {
        self.total_portal_solves = self.total_portal_solves.saturating_add(1);
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        let goal = self.goals[goal_slot];
        let g_sec = goal.goal_sector as usize;
        let gx = goal.key.cell_x as usize;
        let gz = goal.key.cell_z as usize;
        let g_reg = self.cell_local_region[gz * w + gx];

        self.portal_graphs[pg_idx].active = true;
        self.portal_graphs[pg_idx].goal_slot = goal_slot as u8;
        self.step_seq = self.step_seq.wrapping_add(1);
        self.portal_graphs[pg_idx].lru_seq = self.step_seq;
        self.portal_graphs[pg_idx].portal_dist.fill(u32::MAX);
        self.portal_graphs[pg_idx].portal_closer_side.fill(0);

        if g_sec >= self.sector_count || g_reg == 255 {
            return;
        }

        // Seed all portals touching `(goal_sector, g_reg)` using exact 16x16 intra-sector Dijkstra
        let (x0, x1, z0, z1) = self.sector_bounds(g_sec, w, h);
        let lw = x1 - x0;
        let lh = z1 - z0;
        let mut local_dist = [i32::MAX; 256];
        let mut mini_heap = [(0i32, 0u8); 256];
        let start_l = (gz - z0) * lw + (gx - x0);
        local_dist[start_l] = 0;
        mini_heap[0] = (0, start_l as u8);
        let mut m_len = 1usize;

        while m_len > 0 {
            let (d, ul) = mini_heap[0];
            m_len -= 1;
            if m_len > 0 {
                mini_heap[0] = mini_heap[m_len];
                let mut idx = 0usize;
                loop {
                    let l = idx * 2 + 1;
                    let r = l + 1;
                    let mut sm = idx;
                    if l < m_len && mini_heap[l].0 < mini_heap[sm].0 {
                        sm = l;
                    }
                    if r < m_len && mini_heap[r].0 < mini_heap[sm].0 {
                        sm = r;
                    }
                    if sm == idx {
                        break;
                    }
                    mini_heap.swap(idx, sm);
                    idx = sm;
                }
            }
            let u = ul as usize;
            if d > local_dist[u] {
                continue;
            }
            let ux = (u % lw) as isize;
            let uz = (u / lw) as isize;
            for &(dx, dz) in &OCTILE_DIRS {
                let nx = ux + dx;
                let nz = uz + dz;
                if nx < 0 || nx >= (lw as isize) || nz < 0 || nz >= (lh as isize) {
                    continue;
                }
                let cx = x0 + (nx as usize);
                let cz = z0 + (nz as usize);
                let cv = grid.cost[cz * w + cx];
                if cv == NAV_WALL {
                    continue;
                }
                if dx != 0 && dz != 0 {
                    let ax = grid.cost[(z0 + uz as usize) * w + cx];
                    let az = grid.cost[cz * w + (x0 + ux as usize)];
                    if ax == NAV_WALL || az == NAV_WALL {
                        continue;
                    }
                }
                let step = if dx != 0 && dz != 0 { DIAG_W } else { CARD_W };
                let nd = d + step * (cv as i32).max(1);
                let v = (nz as usize) * lw + (nx as usize);
                if nd < local_dist[v] {
                    local_dist[v] = nd;
                    if m_len < 256 {
                        let mut idx = m_len;
                        mini_heap[idx] = (nd, v as u8);
                        m_len += 1;
                        while idx > 0 {
                            let par = (idx - 1) >> 1;
                            if mini_heap[idx].0 < mini_heap[par].0 {
                                mini_heap.swap(idx, par);
                                idx = par;
                            } else {
                                break;
                            }
                        }
                    }
                }
            }
        }

        let mut heap_len = 0usize;
        let mut g_portals = [u16::MAX; 32];
        let g_pcnt = self.gather_sector_portals(g_sec, &mut g_portals);
        for &p_u16 in &g_portals[..g_pcnt] {
            let p_slot = p_u16 as usize;
            let p = self.portals[p_slot];
            let (is_a, local_in_g, c_in_g) = if p.sector_a as usize == g_sec {
                (true, p.local_a, p.cell_a as usize)
            } else {
                (false, p.local_b, p.cell_b as usize)
            };
            if local_in_g != g_reg {
                continue;
            }
            let px = c_in_g % w;
            let pz = c_in_g / w;
            let pl = (pz - z0) * lw + (px - x0);
            let dv = local_dist[pl];
            if dv != i32::MAX {
                let d_cross = (dv + CARD_W * (grid.cost[c_in_g] as i32).max(1)) as u32;
                self.portal_graphs[pg_idx].portal_dist[p_slot] = d_cross;
                self.portal_graphs[pg_idx].portal_closer_side[p_slot] = if is_a { 1 } else { 2 };
                if heap_len < NAV_MAX_PORTALS {
                    let mut idx = heap_len;
                    self.heap_scratch[idx] = (d_cross, p_u16);
                    heap_len += 1;
                    while idx > 0 {
                        let par = (idx - 1) >> 1;
                        if self.heap_scratch[idx].0 < self.heap_scratch[par].0 {
                            self.heap_scratch.swap(idx, par);
                            idx = par;
                        } else {
                            break;
                        }
                    }
                }
            }
        }

        // Propagate Dijkstra across portal graph
        while heap_len > 0 {
            let (d_p, p_u16) = self.heap_scratch[0];
            heap_len -= 1;
            if heap_len > 0 {
                self.heap_scratch[0] = self.heap_scratch[heap_len];
                let mut idx = 0usize;
                loop {
                    let l = idx * 2 + 1;
                    let r = l + 1;
                    let mut sm = idx;
                    if l < heap_len && self.heap_scratch[l].0 < self.heap_scratch[sm].0 {
                        sm = l;
                    }
                    if r < heap_len && self.heap_scratch[r].0 < self.heap_scratch[sm].0 {
                        sm = r;
                    }
                    if sm == idx {
                        break;
                    }
                    self.heap_scratch.swap(idx, sm);
                    idx = sm;
                }
            }
            let p_slot = p_u16 as usize;
            if d_p > self.portal_graphs[pg_idx].portal_dist[p_slot] {
                continue;
            }
            let p = self.portals[p_slot];
            let closer_side = self.portal_graphs[pg_idx].portal_closer_side[p_slot];
            // Expand into the OTHER sector across portal `p`
            let (next_sec, next_reg) = if closer_side == 1 {
                (p.sector_b as usize, p.local_b)
            } else {
                (p.sector_a as usize, p.local_a)
            };
            if next_sec >= self.sector_count {
                continue;
            }

            let sp_cnt = self.sector_portal_count[next_sec] as usize;
            let p_idx_in_sec = (0..sp_cnt).find(|&i| self.sector_portals[next_sec][i] == p_u16);

            let mut next_portals = [u16::MAX; 32];
            let np_cnt = if p_idx_in_sec.is_some() {
                next_portals[..sp_cnt].copy_from_slice(&self.sector_portals[next_sec][..sp_cnt]);
                sp_cnt
            } else {
                self.gather_sector_portals(next_sec, &mut next_portals)
            };

            for (j, &q_u16) in next_portals[..np_cnt].iter().enumerate() {
                if q_u16 == p_u16 {
                    continue;
                }
                let q_slot = q_u16 as usize;
                let q = self.portals[q_slot];
                let (q_is_a, q_reg, q_cell_in_s) = if q.sector_a as usize == next_sec {
                    (true, q.local_a, q.cell_a as usize)
                } else {
                    (false, q.local_b, q.cell_b as usize)
                };
                if q_reg != next_reg {
                    continue;
                }
                let intra = if let Some(pi) = p_idx_in_sec {
                    if j < sp_cnt {
                        let d16 = self.sector_portal_dist[next_sec][pi][j];
                        if d16 == u16::MAX {
                            continue;
                        }
                        d16 as u32
                    } else {
                        Self::fallback_portal_octile(
                            if p.sector_a as usize == next_sec {
                                p.cell_a as usize
                            } else {
                                p.cell_b as usize
                            },
                            q_cell_in_s,
                            w,
                            grid.cost[q_cell_in_s],
                        )
                    }
                } else {
                    Self::fallback_portal_octile(
                        if p.sector_a as usize == next_sec {
                            p.cell_a as usize
                        } else {
                            p.cell_b as usize
                        },
                        q_cell_in_s,
                        w,
                        grid.cost[q_cell_in_s],
                    )
                };
                let nd = d_p.saturating_add(intra);
                if nd < self.portal_graphs[pg_idx].portal_dist[q_slot] {
                    self.portal_graphs[pg_idx].portal_dist[q_slot] = nd;
                    self.portal_graphs[pg_idx].portal_closer_side[q_slot] =
                        if q_is_a { 1 } else { 2 };
                    if heap_len < NAV_MAX_PORTALS {
                        let mut idx = heap_len;
                        self.heap_scratch[idx] = (nd, q_u16);
                        heap_len += 1;
                        while idx > 0 {
                            let par = (idx - 1) >> 1;
                            if self.heap_scratch[idx].0 < self.heap_scratch[par].0 {
                                self.heap_scratch.swap(idx, par);
                                idx = par;
                            } else {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    #[inline]
    fn fallback_portal_octile(c1: usize, c2: usize, w: usize, end_cost: u8) -> u32 {
        let dx = (c1 % w).abs_diff(c2 % w) as u32;
        let dz = (c1 / w).abs_diff(c2 / w) as u32;
        let (mn, mx) = if dx < dz { (dx, dz) } else { (dz, dx) };
        (mn * 14 + (mx - mn) * 10 + 10) * (end_cost as u32).max(1)
    }

    /// Solves the 16x16 flow tile for `(goal_slot, sector)` inside an `18x18` halo grid.
    fn solve_tile_into(
        &mut self,
        tile_idx: usize,
        goal_slot: usize,
        pg_idx: usize,
        sector: usize,
        grid: &NavGrid,
    ) {
        self.total_tile_solves = self.total_tile_solves.saturating_add(1);
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        let (x0, x1, z0, z1) = self.sector_bounds(sector, w, h);
        let lw = x1 - x0;
        let lh = z1 - z0;
        let hw_l = lw + 2;
        let hh_l = lh + 2;

        self.halo_integ.fill(i32::MAX);
        self.halo_cost.fill(NAV_WALL);
        let mut is_halo_seed = [false; HALO_CELLS];

        for lz in 0..hh_l {
            let gz = (z0 as isize) - 1 + (lz as isize);
            if gz < 0 || gz >= (h as isize) {
                continue;
            }
            for lx in 0..hw_l {
                let gx = (x0 as isize) - 1 + (lx as isize);
                if gx < 0 || gx >= (w as isize) {
                    continue;
                }
                self.halo_cost[lz * HALO_SIDE + lx] = grid.cost[(gz as usize) * w + (gx as usize)];
            }
        }

        let mut heap = [(0i32, 0u16); HALO_CELLS];
        let mut hlen = 0usize;
        let push_heap = |heap: &mut [(i32, u16); HALO_CELLS], hlen: &mut usize, d: i32, c: u16| {
            if *hlen >= HALO_CELLS {
                return;
            }
            let mut idx = *hlen;
            heap[idx] = (d, c);
            *hlen += 1;
            while idx > 0 {
                let par = (idx - 1) >> 1;
                if heap[idx].0 < heap[par].0 {
                    heap.swap(idx, par);
                    idx = par;
                } else {
                    break;
                }
            }
        };

        let goal = self.goals[goal_slot];
        if sector == goal.goal_sector as usize {
            let glx = (goal.key.cell_x as usize) - x0 + 1;
            let glz = (goal.key.cell_z as usize) - z0 + 1;
            let gc = glz * HALO_SIDE + glx;
            if self.halo_cost[gc] != NAV_WALL {
                self.halo_integ[gc] = 0;
                push_heap(&mut heap, &mut hlen, 0, gc as u16);
            }
        }

        // Seed halo cells across every exit portal of `sector`
        let mut sec_portals = [u16::MAX; 32];
        let sp_cnt = self.gather_sector_portals(sector, &mut sec_portals);
        for &p_u16 in &sec_portals[..sp_cnt] {
            let p_slot = p_u16 as usize;
            let closer = self.portal_graphs[pg_idx].portal_closer_side[p_slot];
            if closer == 0 {
                continue;
            }
            let p = self.portals[p_slot];
            let is_a = p.sector_a as usize == sector;
            let is_exit = if is_a { closer != 1 } else { closer != 2 };
            if !is_exit {
                continue;
            }
            let p_dist = self.portal_graphs[pg_idx].portal_dist[p_slot] as i32;
            let edge_start = p.edge_start as usize;
            let edge_len = p.edge_len as usize;

            for off in 0..edge_len {
                let (hlx, hlz) = if p.dir == 0 {
                    // EW portal: `sector_a` is West (`lx = hw_l - 1`), `sector_b` is East (`lx = 0`)
                    let lx = if is_a { lw + 1 } else { 0 };
                    let lz = edge_start + off + 1;
                    (lx, lz)
                } else {
                    // NS portal: `sector_a` is North (`lz = hh_l - 1`), `sector_b` is South (`lz = 0`)
                    let lx = edge_start + off + 1;
                    let lz = if is_a { lh + 1 } else { 0 };
                    (lx, lz)
                };
                let hc = hlz * HALO_SIDE + hlx;
                if self.halo_cost[hc] != NAV_WALL && p_dist < self.halo_integ[hc] {
                    self.halo_integ[hc] = p_dist;
                    is_halo_seed[hc] = true;
                    push_heap(&mut heap, &mut hlen, p_dist, hc as u16);
                }
            }
        }

        // Run cost-aware octile Dijkstra inside `[1..=lw] x [1..=lh]`
        while hlen > 0 {
            let (d, u16_c) = heap[0];
            hlen -= 1;
            if hlen > 0 {
                heap[0] = heap[hlen];
                let mut idx = 0usize;
                loop {
                    let l = idx * 2 + 1;
                    let r = l + 1;
                    let mut sm = idx;
                    if l < hlen && heap[l].0 < heap[sm].0 {
                        sm = l;
                    }
                    if r < hlen && heap[r].0 < heap[sm].0 {
                        sm = r;
                    }
                    if sm == idx {
                        break;
                    }
                    heap.swap(idx, sm);
                    idx = sm;
                }
            }
            let uc = u16_c as usize;
            if d > self.halo_integ[uc] {
                continue;
            }
            let ux = (uc % HALO_SIDE) as isize;
            let uz = (uc / HALO_SIDE) as isize;

            for &(dx, dz) in &OCTILE_DIRS {
                let nx = ux + dx;
                let nz = uz + dz;
                // Only relax INTO interior cells (`1..=lw`, `1..=lh`)!
                if nx < 1 || nx > (lw as isize) || nz < 1 || nz > (lh as isize) {
                    continue;
                }
                let nc = (nz as usize) * HALO_SIDE + (nx as usize);
                let cv = self.halo_cost[nc];
                if cv == NAV_WALL {
                    continue;
                }
                if dx != 0 && dz != 0 {
                    let ax = self.halo_cost[(uz as usize) * HALO_SIDE + (nx as usize)];
                    let az = self.halo_cost[(nz as usize) * HALO_SIDE + (ux as usize)];
                    if ax == NAV_WALL || az == NAV_WALL {
                        continue;
                    }
                }
                let step = if dx != 0 && dz != 0 { DIAG_W } else { CARD_W };
                let nd = d + step * (cv as i32).max(1);
                if nd < self.halo_integ[nc] {
                    self.halo_integ[nc] = nd;
                    push_heap(&mut heap, &mut hlen, nd, nc as u16);
                }
            }
        }

        // Generate 16x16 flow codes for interior cells `[1..=lw] x [1..=lh]`
        let out_tile = &mut self.tile_flows[tile_idx];
        out_tile.fill(NAV_WALL);
        let hs = HALO_SIDE as isize;
        for lz in 0..lh {
            let hlz = lz + 1;
            for lx in 0..lw {
                let hlx = lx + 1;
                let c = hlz * HALO_SIDE + hlx;
                let out_idx = lz * NAV_SECTOR_SIZE + lx;
                if self.halo_cost[c] == NAV_WALL {
                    out_tile[out_idx] = NAV_WALL;
                    continue;
                }
                let ic = self.halo_integ[c];
                if ic == i32::MAX {
                    out_tile[out_idx] = NAV_UNREACHED;
                    continue;
                }
                let mut best = ic;
                let mut bd = NAV_AT_GOAL;
                for (k, &(dx, dz)) in OCTILE_DIRS.iter().enumerate() {
                    if dx != 0 && dz != 0 {
                        let a = (c as isize + dx) as usize;
                        let b = (c as isize + dz * hs) as usize;
                        if self.halo_cost[a] == NAV_WALL || self.halo_cost[b] == NAV_WALL {
                            continue;
                        }
                    }
                    let nb = (c as isize + dz * hs + dx) as usize;
                    let nv = self.halo_integ[nb];
                    if nv < best {
                        best = nv;
                        bd = k as u8;
                    }
                }
                out_tile[out_idx] = bd;
            }
        }
        let _ = is_halo_seed;
    }

    /// Looks up or solves on demand the `16x16` flow tile `(goal_key, sector)` and returns
    /// `(flow_code, dir_xz)` at world `(x, z)`. Zero heap allocations!
    pub fn sample_goal_flow(
        &mut self,
        key: GoalKey,
        x: f32,
        z: f32,
        grid: &mut NavGrid,
        lut_x: &[f32; 16],
        lut_z: &[f32; 16],
    ) -> (u8, [f32; 2]) {
        let _ = self.sync_with_grid(grid);
        self.sample_goal_flow_synced(key, x, z, grid, lut_x, lut_z)
    }

    /// Looks up the active `GoalKey` registered for `goal_id`, if any.
    #[inline]
    pub fn find_goal_key(&self, goal_id: u64) -> Option<GoalKey> {
        for g in &self.goals {
            if g.active && g.key.id == goal_id {
                return Some(g.key);
            }
        }
        None
    }

    /// Looks up the world-space `(x, z)` coordinate of active `goal_id`, if registered.
    #[inline]
    pub fn find_goal_world(&self, goal_id: u64) -> Option<[f32; 2]> {
        for g in &self.goals {
            if g.active && g.key.id == goal_id {
                return Some(g.goal_world);
            }
        }
        None
    }

    /// Samples the cached flow tile for an already-registered `goal_id` (`GAME_OP_NAV_SET_TILED_GOAL`).
    #[inline]
    pub fn sample_goal_id_flow_synced(
        &mut self,
        goal_id: u64,
        x: f32,
        z: f32,
        grid: &NavGrid,
        lut_x: &[f32; 16],
        lut_z: &[f32; 16],
    ) -> Option<(u8, [f32; 2])> {
        let key = self.find_goal_key(goal_id)?;
        Some(self.sample_goal_flow_synced(key, x, z, grid, lut_x, lut_z))
    }

    /// Already-synced variant accepting `&NavGrid` (allows split-borrow alongside `&NavFastView`).
    pub fn sample_goal_flow_synced(
        &mut self,
        key: GoalKey,
        x: f32,
        z: f32,
        grid: &NavGrid,
        lut_x: &[f32; 16],
        lut_z: &[f32; 16],
    ) -> (u8, [f32; 2]) {
        let Some(goal_slot) = self.acquire_goal_read_grid(key, grid) else {
            return (NAV_UNREACHED, [0.0, 0.0]);
        };
        let Some((ix, iz)) = grid.world_to_cell_raw(x, z) else {
            return (NAV_WALL, [0.0, 0.0]);
        };
        let w = grid.desc.w as usize;
        let cell = iz * w + ix;
        if grid.cost[cell] == NAV_WALL {
            return (NAV_WALL, [0.0, 0.0]);
        }

        // O(1) Island connectivity short-circuit!
        let g_isl = self.goals[goal_slot].goal_island;
        let p_isl = self.island_id_for_cell(ix, iz, w);
        if g_isl == 0 || p_isl == 0 || g_isl != p_isl {
            return (NAV_UNREACHED, [0.0, 0.0]);
        }

        let sector = self.sector_of_cell(ix, iz);
        let tile_idx = if let Some(ti) = self.find_tile(goal_slot as u8, sector as u16) {
            if self.tile_meta[ti].dirty {
                let pg_idx = self.ensure_goal_portal_graph(goal_slot, grid);
                self.solve_tile_into(ti, goal_slot, pg_idx, sector, grid);
                self.tile_meta[ti].dirty = false;
            } else {
                self.total_tile_hits = self.total_tile_hits.saturating_add(1);
            }
            self.tile_lru_touch(ti);
            ti
        } else {
            let pg_idx = self.ensure_goal_portal_graph(goal_slot, grid);
            let ti = self.alloc_tile_slot();
            self.tile_meta[ti] = TileCacheEntry {
                active: true,
                dirty: false,
                goal_slot: goal_slot as u8,
                sector: sector as u16,
                lru_prev: u16::MAX,
                lru_next: u16::MAX,
                hash_next: u16::MAX,
                last_used_seq: 0,
            };
            self.tile_hash_insert(ti);
            self.tile_lru_touch(ti);
            self.solve_tile_into(ti, goal_slot, pg_idx, sector, grid);
            ti
        };

        let lx = ix & (NAV_SECTOR_SIZE - 1);
        let lz = iz & (NAV_SECTOR_SIZE - 1);
        let code = self.tile_flows[tile_idx][lz * NAV_SECTOR_SIZE + lx];
        let dir = if code < 8 {
            [lut_x[code as usize], lut_z[code as usize]]
        } else if code == NAV_AT_GOAL {
            let gw = self.goals[goal_slot].goal_world;
            let dx = gw[0] - x;
            let dz = gw[1] - z;
            let d2 = dx * dx + dz * dz;
            if d2 > 1.0e-6 {
                let inv = 1.0 / d2.sqrt();
                [dx * inv, dz * inv]
            } else {
                [0.0, 0.0]
            }
        } else {
            [0.0, 0.0]
        };
        (code, dir)
    }
}
