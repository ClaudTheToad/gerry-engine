//! Time-Sliced 4-Neighbour Deterministic Integer BFS + Double-Buffered `u16x8` Flow Fields.

use super::grid::NavGrid;
use crate::simd_kernels::nav_flowgen_row_simd_u16x8;
use gerry_abi::{
    NAV_AT_GOAL, NAV_GOAL_FLAG_REGION_LIMIT, NAV_MAX_CELLS, NAV_MAX_SLOTS, NAV_UNREACHED, NAV_WALL,
};

/// Maximum goal seeds supported per slot (`8`).
pub const NAV_MAX_SEEDS: usize = 8;
/// BFS expansions allowed per 60 Hz simulation tick (`4096`).
pub const NAV_SLICE_CELLS: u32 = 4096;
/// Fixed power-of-two BFS circular queue capacity (`8192` cells, zero allocation).
pub const NAV_RING_CAP: usize = 8192;
const NAV_RING_MASK: usize = NAV_RING_CAP - 1;
/// Total double-buffered flow buffers (`4` active front buffers + `1` back build buffer = `5`).
pub const NAV_FLOW_BUF_COUNT: usize = NAV_MAX_SLOTS + 1;

/// Canonical 8-direction movement lookup vectors `(x, z)` matching `NAV_DIR_E..NAV_DIR_NE`.
pub const fn default_dir_luts() -> ([f32; 16], [f32; 16]) {
    let d = core::f32::consts::FRAC_1_SQRT_2;
    let lx = [
        1.0, d, 0.0, -d, -1.0, -d, 0.0, d, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
    ];
    let lz = [
        0.0, d, 1.0, d, 0.0, -d, -1.0, -d, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
    ];
    (lx, lz)
}

#[derive(Copy, Clone, Debug)]
pub struct GoalBuildJob {
    pub active: bool,
    pub ready: bool,
    pub pending_reset: bool,
    pub building: bool,
    pub seeds: [(u16, u16); NAV_MAX_SEEDS],
    pub seed_world: [[f32; 2]; NAV_MAX_SEEDS],
    pub seed_count: u8,
    pub flags: u32,
    pub region_limit: u32,
    pub goal_center: [f32; 2],
    pub expanded_so_far: u32,
    pub slices_remaining: u32,
    pub built_grid_hash: u64,
}

impl Default for GoalBuildJob {
    fn default() -> Self {
        Self {
            active: false,
            ready: false,
            pending_reset: false,
            building: false,
            seeds: [(0, 0); NAV_MAX_SEEDS],
            seed_world: [[0.0; 2]; NAV_MAX_SEEDS],
            seed_count: 0,
            flags: 0,
            region_limit: 0,
            goal_center: [0.0; 2],
            expanded_so_far: 0,
            slices_remaining: 0,
            built_grid_hash: 0,
        }
    }
}

/// Time-sliced 4-neighbor integer BFS + `u16x8` SIMD flow generator across 4 goal slots.
pub struct NavFieldSolver {
    pub flow_bufs: [[u8; NAV_MAX_CELLS]; NAV_FLOW_BUF_COUNT],
    pub integ: [u16; NAV_MAX_CELLS],
    pub ring: [u16; NAV_RING_CAP],
    pub ring_head: usize,
    pub ring_tail: usize,
    pub slot_flow_idx: [u8; NAV_MAX_SLOTS],
    pub back_flow_idx: u8,
    pub current_build_slot: Option<usize>,
    pub jobs: [GoalBuildJob; NAV_MAX_SLOTS],
    pub lut_x: [f32; 16],
    pub lut_z: [f32; 16],
}

impl NavFieldSolver {
    pub fn reset_in_place(&mut self) {
        for buf in &mut self.flow_bufs {
            buf.fill(NAV_UNREACHED);
        }
        self.integ.fill(u16::MAX);
        self.ring.fill(0);
        self.ring_head = 0;
        self.ring_tail = 0;
        self.slot_flow_idx = [0, 1, 2, 3];
        self.back_flow_idx = 4;
        self.current_build_slot = None;
        self.jobs.fill(GoalBuildJob::default());
        let (lx, lz) = default_dir_luts();
        self.lut_x = lx;
        self.lut_z = lz;
    }

    #[inline(always)]
    pub fn front_flow(&self, slot: usize) -> &[u8] {
        let idx = self.slot_flow_idx[slot.min(NAV_MAX_SLOTS - 1)] as usize;
        &self.flow_bufs[idx]
    }

    #[inline]
    pub fn slots_live_mask(&self) -> u32 {
        let mut mask = 0u32;
        for (i, j) in self.jobs.iter().enumerate() {
            if j.active {
                mask |= 1u32 << i;
            }
        }
        mask
    }

    #[inline]
    pub fn has_pending_work(&self) -> bool {
        self.current_build_slot.is_some() || self.jobs.iter().any(|j| j.active && j.pending_reset)
    }

    /// Marks every active goal job dirty so it rebuilds on updated obstacles without dropping
    /// the double-buffered readable front flow field during rebuild slices.
    pub fn invalidate_active_slots(&mut self) {
        self.current_build_slot = None;
        self.ring_head = 0;
        self.ring_tail = 0;
        for job in &mut self.jobs {
            if job.active {
                job.pending_reset = true;
                job.building = false;
                job.expanded_so_far = 0;
                job.slices_remaining = 1;
            }
        }
    }

    fn snap_seed_to_passable(grid: &NavGrid, ix: usize, iz: usize) -> Option<(u16, u16)> {
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        if ix > 0 && ix + 1 < w && iz > 0 && iz + 1 < h && grid.cost[iz * w + ix] != NAV_WALL {
            return Some((ix as u16, iz as u16));
        }
        for r in 1isize..=3 {
            for dz in -r..=r {
                for dx in -r..=r {
                    let nx = ix as isize + dx;
                    let nz = iz as isize + dz;
                    if nx >= 1 && nx < (w as isize - 1) && nz >= 1 && nz < (h as isize - 1) {
                        let ux = nx as usize;
                        let uz = nz as usize;
                        if grid.cost[uz * w + ux] != NAV_WALL {
                            return Some((ux as u16, uz as u16));
                        }
                    }
                }
            }
        }
        None
    }

    pub fn set_goal(&mut self, slot: usize, x: f32, z: f32, flags: u32, grid: &NavGrid) -> bool {
        if slot >= NAV_MAX_SLOTS || !x.is_finite() || !z.is_finite() {
            return false;
        }
        if self.current_build_slot == Some(slot) {
            self.current_build_slot = None;
            self.ring_head = 0;
            self.ring_tail = 0;
        }
        let (ix, iz) = grid.world_to_cell_interior(x, z);
        let seed_cell = Self::snap_seed_to_passable(grid, ix, iz);
        let mut job = GoalBuildJob {
            active: true,
            ready: self.jobs[slot].ready,
            pending_reset: true,
            building: false,
            seeds: [(0, 0); NAV_MAX_SEEDS],
            seed_world: [[0.0; 2]; NAV_MAX_SEEDS],
            seed_count: 0,
            flags,
            region_limit: if (flags & NAV_GOAL_FLAG_REGION_LIMIT) != 0 {
                64
            } else {
                0
            },
            goal_center: [x, z],
            expanded_so_far: 0,
            slices_remaining: 1,
            built_grid_hash: 0,
        };
        if let Some((sx, sz)) = seed_cell {
            job.seeds[0] = (sx, sz);
            job.seed_world[0] = [x, z];
            job.seed_count = 1;
        }
        self.jobs[slot] = job;
        true
    }

    pub fn goal_add(&mut self, slot: usize, x: f32, z: f32, grid: &NavGrid) -> bool {
        if slot >= NAV_MAX_SLOTS || !x.is_finite() || !z.is_finite() {
            return false;
        }
        if !self.jobs[slot].active {
            return self.set_goal(slot, x, z, gerry_abi::NAV_GOAL_FLAG_MULTI, grid);
        }
        let count = self.jobs[slot].seed_count as usize;
        if count >= NAV_MAX_SEEDS {
            return false;
        }
        let (ix, iz) = grid.world_to_cell_interior(x, z);
        let Some((sx, sz)) = Self::snap_seed_to_passable(grid, ix, iz) else {
            return false;
        };
        if self.current_build_slot == Some(slot) {
            self.current_build_slot = None;
            self.ring_head = 0;
            self.ring_tail = 0;
        }
        let job = &mut self.jobs[slot];
        job.seeds[count] = (sx, sz);
        job.seed_world[count] = [x, z];
        job.seed_count = (count + 1) as u8;
        job.pending_reset = true;
        job.building = false;
        job.expanded_so_far = 0;
        job.slices_remaining = 1;

        // Recompute mean goal_center across multi-seeds
        let mut cx = 0.0f32;
        let mut cz = 0.0f32;
        let n = job.seed_count as usize;
        for &[sx, sz] in &job.seed_world[..n] {
            cx += sx;
            cz += sz;
        }
        job.goal_center = [cx / (n as f32), cz / (n as f32)];
        true
    }

    pub fn release(&mut self, slot: usize) -> bool {
        if slot >= NAV_MAX_SLOTS {
            return false;
        }
        if self.current_build_slot == Some(slot) {
            self.current_build_slot = None;
            self.ring_head = 0;
            self.ring_tail = 0;
        }
        self.jobs[slot] = GoalBuildJob::default();
        let fidx = self.slot_flow_idx[slot] as usize;
        self.flow_bufs[fidx].fill(NAV_UNREACHED);
        true
    }

    fn begin_slot_job(&mut self, slot: usize, grid: &NavGrid) {
        let cells = grid.cell_count();
        let w = grid.desc.w as usize;
        self.integ[..cells].fill(u16::MAX);
        self.ring_head = 0;
        self.ring_tail = 0;

        let job = &mut self.jobs[slot];
        job.pending_reset = false;
        job.building = true;
        job.expanded_so_far = 0;

        let seed_count = job.seed_count as usize;
        for &(sx, sz) in &job.seeds[..seed_count] {
            let Some((px, pz)) = Self::snap_seed_to_passable(grid, sx as usize, sz as usize) else {
                continue;
            };
            let cell = (pz as usize) * w + (px as usize);
            if self.integ[cell] == u16::MAX {
                self.integ[cell] = 0;
                self.ring[self.ring_tail & NAV_RING_MASK] = cell as u16;
                self.ring_tail = self.ring_tail.wrapping_add(1);
            }
        }
        self.current_build_slot = Some(slot);
    }

    /// Advances up to `NAV_SLICE_CELLS` (4096) BFS expansions across the active job; generates
    /// the flow field via `nav_flowgen_row_simd_u16x8` upon BFS completion and swaps O(1).
    /// Returns `(cells_expanded, flow_cells_generated)`.
    pub fn step_build_slice(&mut self, grid: &NavGrid) -> (u32, u32) {
        let cells = grid.cell_count();
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        if w < 3 || h < 3 || cells == 0 {
            return (0, 0);
        }

        if self.current_build_slot.is_none() {
            if let Some(next_slot) =
                (0..NAV_MAX_SLOTS).find(|&s| self.jobs[s].active && self.jobs[s].pending_reset)
            {
                self.begin_slot_job(next_slot, grid);
            } else {
                return (0, 0);
            }
        }

        let Some(slot) = self.current_build_slot else {
            return (0, 0);
        };

        let cost = &grid.cost[..cells];
        let region_limit = if (self.jobs[slot].flags & NAV_GOAL_FLAG_REGION_LIMIT) != 0 {
            self.jobs[slot].region_limit
        } else {
            0
        };

        let mut expanded = 0u32;
        while self.ring_head != self.ring_tail && expanded < NAV_SLICE_CELLS {
            let c = self.ring[self.ring_head & NAV_RING_MASK] as usize;
            self.ring_head = self.ring_head.wrapping_add(1);
            expanded += 1;

            let d = self.integ[c];
            if region_limit > 0 && (d as u32) >= region_limit {
                continue;
            }
            let nd = d.saturating_add(1).min(u16::MAX - 1);

            // Deterministic 4-neighbor order matching canonical N/E/S/W checks: (+1, +w, -1, -w).
            // All reachable cells strictly lie in `[1..w-1] x [1..h-1]` due to border NAV_WALL.
            let nbs = [c + 1, c + w, c - 1, c - w];
            for nb in nbs {
                if cost[nb] != NAV_WALL && self.integ[nb] == u16::MAX {
                    self.integ[nb] = nd;
                    if self.ring_tail.wrapping_sub(self.ring_head) < NAV_RING_CAP {
                        self.ring[self.ring_tail & NAV_RING_MASK] = nb as u16;
                        self.ring_tail = self.ring_tail.wrapping_add(1);
                    }
                }
            }
        }

        self.jobs[slot].expanded_so_far = self.jobs[slot].expanded_so_far.saturating_add(expanded);

        if self.ring_head == self.ring_tail {
            // BFS complete -> generate flow field into back buffer with `u16x8` SIMD and O(1) swap!
            let back_idx = self.back_flow_idx as usize;
            {
                let back_flow = &mut self.flow_bufs[back_idx][..cells];
                back_flow[..w].fill(NAV_WALL);
                back_flow[(h - 1) * w..h * w].fill(NAV_WALL);
                for iz in 1..(h - 1) {
                    nav_flowgen_row_simd_u16x8(cost, &self.integ[..cells], back_flow, w, iz);
                    back_flow[iz * w] = NAV_WALL;
                    back_flow[iz * w + (w - 1)] = NAV_WALL;
                }
            }

            core::mem::swap(&mut self.slot_flow_idx[slot], &mut self.back_flow_idx);

            self.jobs[slot].building = false;
            self.jobs[slot].ready = true;
            self.jobs[slot].slices_remaining = 0;
            self.jobs[slot].built_grid_hash = grid.grid_hash;
            self.current_build_slot = None;

            (expanded, ((w - 2) * (h - 2)) as u32)
        } else {
            let rem_est = (cells as u32).saturating_sub(self.jobs[slot].expanded_so_far);
            self.jobs[slot].slices_remaining = rem_est.div_ceil(NAV_SLICE_CELLS).max(1);
            (expanded, 0)
        }
    }

    /// Synchronously finishes rebuilding any active/pending slots until `has_pending_work() == false`.
    pub fn build_all_sync(&mut self, grid: &NavGrid) {
        let mut safety = (NAV_MAX_SLOTS * 32) + 8;
        while self.has_pending_work() && safety > 0 {
            self.step_build_slice(grid);
            safety -= 1;
        }
    }

    /// Scalar flow field reference matching `nav_flowgen_row_simd_u16x8` bit-for-bit (tests).
    pub fn generate_flow_scalar_ref(
        cost: &[u8],
        integ: &[u16],
        flow_out: &mut [u8],
        w: usize,
        h: usize,
    ) {
        const DIRS: [(isize, isize); 8] = [
            (1, 0),
            (1, 1),
            (0, 1),
            (-1, 1),
            (-1, 0),
            (-1, -1),
            (0, -1),
            (1, -1),
        ];
        if w < 3 || h < 3 {
            return;
        }
        flow_out[..w].fill(NAV_WALL);
        flow_out[(h - 1) * w..h * w].fill(NAV_WALL);
        let wi = w as isize;
        for iz in 1..(h - 1) {
            flow_out[iz * w] = NAV_WALL;
            flow_out[iz * w + (w - 1)] = NAV_WALL;
            for ix in 1..(w - 1) {
                let c = iz * w + ix;
                if cost[c] == NAV_WALL {
                    flow_out[c] = NAV_WALL;
                } else if integ[c] == u16::MAX {
                    flow_out[c] = NAV_UNREACHED;
                } else {
                    let mut best = integ[c];
                    let mut bd = NAV_AT_GOAL;
                    for (k, &(dx, dz)) in DIRS.iter().enumerate() {
                        if dx != 0 && dz != 0 {
                            let a = (c as isize + dx) as usize;
                            let b = (c as isize + dz * wi) as usize;
                            if cost[a] == NAV_WALL || cost[b] == NAV_WALL {
                                continue;
                            }
                        }
                        let nb = (c as isize + dz * wi + dx) as usize;
                        if integ[nb] < best {
                            best = integ[nb];
                            bd = k as u8;
                        }
                    }
                    flow_out[c] = bd;
                }
            }
        }
    }
}
