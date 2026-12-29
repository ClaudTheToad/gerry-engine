//! Time-Sliced Cost-Aware Octile Bucketed Dijkstra + Sliced Double-Buffered `i32x4` Flow Fields.

use super::grid::NavGrid;
use crate::simd_kernels::{nav_flowgen_row_simd_i32x4, nav_flowgen_row_simd_u16x8};
use gerry_abi::{
    NAV_AT_GOAL, NAV_GOAL_FLAG_REGION_LIMIT, NAV_MAX_CELLS, NAV_MAX_SLOTS, NAV_UNREACHED, NAV_WALL,
};

/// Maximum goal seeds supported per slot (`8`).
pub const NAV_MAX_SEEDS: usize = 8;
/// Dijkstra expansions allowed per 60 Hz simulation tick (`4096`).
pub const NAV_SLICE_CELLS: u32 = 4096;
/// Flowgen rows processed per 60 Hz simulation tick (`64` rows -> ~4x spike reduction at 256x256).
pub const NAV_FLOWGEN_ROWS_PER_SLICE: usize = 64;
/// Fixed power-of-two capacity constant retained for caller compatibility (`8192`).
pub const NAV_RING_CAP: usize = 8192;
/// Dial's circular bucket count (`4096 > 14 * 255 = 3570` max octile edge weight).
pub const NAV_DIJKSTRA_BUCKETS: usize = 4096;
const NAV_DIJKSTRA_MASK: usize = NAV_DIJKSTRA_BUCKETS - 1;
/// Total double-buffered flow buffers (`4` active front buffers + `1` back build buffer = `5`).
pub const NAV_FLOW_BUF_COUNT: usize = NAV_MAX_SLOTS + 1;

const CARD_W: i32 = 10;
const DIAG_W: i32 = 14;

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
    pub unreachable_goal: bool,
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
            unreachable_goal: false,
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

/// Time-sliced cost-aware octile Dial's Bucketed Dijkstra + sliced `i32x4` SIMD flow generator
/// across 4 goal slots (zero heap allocations).
pub struct NavFieldSolver {
    pub flow_bufs: [[u8; NAV_MAX_CELLS]; NAV_FLOW_BUF_COUNT],
    pub integ32: [i32; NAV_MAX_CELLS],
    bucket_head: [u16; NAV_DIJKSTRA_BUCKETS],
    bucket_nonempty: [u64; NAV_DIJKSTRA_BUCKETS / 64],
    fast_b_len: [u16; 8],
    fast_b_cursor: u16,
    fast_b_mask: u8,
    fast_uniform_job: bool,
    ll_prev: [u16; NAV_MAX_CELLS],
    ll_next: [u16; NAV_MAX_CELLS],
    cur_dist: i32,
    queued_count: usize,
    max_queue_cap: usize,
    flowgen_row: usize,
    fast_u16_flow_ready: bool,
    pub overflow_dropped: u32,
    pub unreachable_goal_mask: u8,
    pub unreachable_goal_count: u32,
    pub slot_flow_idx: [u8; NAV_MAX_SLOTS],
    pub back_flow_idx: u8,
    pub current_build_slot: Option<usize>,
    pub jobs: [GoalBuildJob; NAV_MAX_SLOTS],
    pub lut_x: [f32; 16],
    pub lut_z: [f32; 16],
}

const FAST_BUCKET_CAP: usize = 2048; // 8 * 2048 * 2 B = 32 KiB inside `ll_next` (fits in L1d)

impl NavFieldSolver {
    /// Initializes an already zeroed `NavFieldSolver` inside `Box<NavWorld>` without stack staging.
    pub fn reset_in_place(&mut self) {
        for buf in &mut self.flow_bufs {
            buf.fill(NAV_UNREACHED);
        }
        self.integ32.fill(i32::MAX);
        self.bucket_head.fill(u16::MAX);
        self.bucket_nonempty.fill(0);
        self.fast_b_len = [0; 8];
        self.fast_b_cursor = 0;
        self.fast_b_mask = 0;
        self.fast_uniform_job = false;
        self.fast_u16_flow_ready = false;
        self.ll_prev.fill(u16::MAX);
        self.ll_next.fill(u16::MAX);
        self.cur_dist = 0;
        self.queued_count = 0;
        self.max_queue_cap = NAV_MAX_CELLS;
        self.flowgen_row = 0;
        self.overflow_dropped = 0;
        self.unreachable_goal_mask = 0;
        self.unreachable_goal_count = 0;
        self.slot_flow_idx = [0, 1, 2, 3];
        self.back_flow_idx = 4;
        self.current_build_slot = None;
        self.jobs.fill(GoalBuildJob::default());
        let (lx, lz) = default_dir_luts();
        self.lut_x = lx;
        self.lut_z = lz;
    }

    #[inline]
    pub fn set_max_queue_cap(&mut self, cap: usize) {
        self.max_queue_cap = cap.min(NAV_MAX_CELLS);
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
    pub fn slots_ready_mask(&self) -> u32 {
        let mut mask = 0u32;
        for (i, j) in self.jobs.iter().enumerate() {
            if j.active && j.ready {
                mask |= 1u32 << i;
            }
        }
        mask
    }

    #[inline]
    pub fn slots_building_mask(&self) -> u32 {
        let mut mask = 0u32;
        for (i, j) in self.jobs.iter().enumerate() {
            if j.active && (j.building || j.pending_reset) {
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
        self.queued_count = 0;
        self.flowgen_row = 0;
        self.cur_dist = 0;
        self.bucket_nonempty.fill(0);
        self.fast_b_mask = 0;
        self.fast_u16_flow_ready = false;
        for job in &mut self.jobs {
            if job.active {
                job.pending_reset = true;
                job.building = false;
                job.expanded_so_far = 0;
                job.slices_remaining = 1;
            }
        }
    }

    /// Invalidates active slots after grid dimension/origin reconfiguration (clears `ready`).
    pub fn invalidate_for_reconfigure(&mut self) {
        self.invalidate_active_slots();
        for job in &mut self.jobs {
            job.ready = false;
        }
    }

    #[inline]
    fn snap_seed_to_passable(grid: &NavGrid, ix: usize, iz: usize) -> Option<(u16, u16)> {
        grid.snap_seed_to_passable(ix, iz)
    }

    pub fn set_goal(&mut self, slot: usize, x: f32, z: f32, flags: u32, grid: &NavGrid) -> bool {
        if slot >= NAV_MAX_SLOTS || !x.is_finite() || !z.is_finite() {
            return false;
        }
        if self.current_build_slot == Some(slot) {
            self.current_build_slot = None;
            self.queued_count = 0;
            self.flowgen_row = 0;
            self.cur_dist = 0;
            self.bucket_nonempty.fill(0);
        }
        let (ix, iz) = grid.world_to_cell_interior(x, z);
        let seed_cell = Self::snap_seed_to_passable(grid, ix, iz);
        let mut job = GoalBuildJob {
            active: true,
            ready: self.jobs[slot].ready,
            pending_reset: true,
            building: false,
            unreachable_goal: seed_cell.is_none(),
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
            self.unreachable_goal_mask &= !(1u8 << slot);
        } else {
            self.unreachable_goal_mask |= 1u8 << slot;
            self.unreachable_goal_count = self.unreachable_goal_count.saturating_add(1);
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
            self.jobs[slot].unreachable_goal = true;
            self.unreachable_goal_mask |= 1u8 << slot;
            self.unreachable_goal_count = self.unreachable_goal_count.saturating_add(1);
            return false;
        };
        if self.current_build_slot == Some(slot) {
            self.current_build_slot = None;
            self.queued_count = 0;
            self.flowgen_row = 0;
            self.cur_dist = 0;
            self.bucket_nonempty.fill(0);
        }
        let job = &mut self.jobs[slot];
        job.seeds[count] = (sx, sz);
        job.seed_world[count] = [x, z];
        job.seed_count = (count + 1) as u8;
        job.unreachable_goal = false;
        self.unreachable_goal_mask &= !(1u8 << slot);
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
            self.queued_count = 0;
            self.flowgen_row = 0;
            self.cur_dist = 0;
            self.bucket_nonempty.fill(0);
        }
        self.unreachable_goal_mask &= !(1u8 << slot);
        self.jobs[slot] = GoalBuildJob::default();
        let fidx = self.slot_flow_idx[slot] as usize;
        self.flow_bufs[fidx].fill(NAV_UNREACHED);
        true
    }

    #[inline(always)]
    fn bucket_insert(&mut self, cell: usize, dist: i32) {
        let b = (dist as usize) & NAV_DIJKSTRA_MASK;
        let head = self.bucket_head[b];
        self.ll_prev[cell] = u16::MAX;
        self.ll_next[cell] = head;
        if head != u16::MAX {
            self.ll_prev[head as usize] = cell as u16;
        } else {
            self.bucket_nonempty[b >> 6] |= 1u64 << (b & 63);
        }
        self.bucket_head[b] = cell as u16;
        self.queued_count += 1;
    }

    #[inline(always)]
    fn bucket_remove(&mut self, cell: usize, old_dist: i32) {
        let b = (old_dist as usize) & NAV_DIJKSTRA_MASK;
        let prev = self.ll_prev[cell];
        let next = self.ll_next[cell];
        if prev != u16::MAX {
            self.ll_next[prev as usize] = next;
        } else {
            self.bucket_head[b] = next;
            if next == u16::MAX {
                self.bucket_nonempty[b >> 6] &= !(1u64 << (b & 63));
            }
        }
        if next != u16::MAX {
            self.ll_prev[next as usize] = prev;
        }
        self.ll_prev[cell] = u16::MAX;
        self.ll_next[cell] = u16::MAX;
        self.queued_count -= 1;
    }

    /// Checks queue capacity BEFORE writing `integ32[nb]` so overflow never
    /// leaves unexpanded holes in the distance field.
    #[inline(always)]
    fn bucket_try_enqueue_new(&mut self, nb: usize, nd: i32) -> bool {
        if self.queued_count >= self.max_queue_cap || nb >= u16::MAX as usize {
            self.overflow_dropped = self.overflow_dropped.saturating_add(1);
            return false;
        }
        self.integ32[nb] = nd;
        self.bucket_insert(nb, nd);
        true
    }

    #[inline(always)]
    fn bucket_decrease_key(&mut self, nb: usize, old_dist: i32, new_dist: i32) {
        self.bucket_remove(nb, old_dist);
        self.integ32[nb] = new_dist;
        self.bucket_insert(nb, new_dist);
    }

    #[inline(always)]
    fn fast_try_enqueue8(&mut self, nb: usize, nd_shifted: u16) -> bool {
        if self.queued_count >= self.max_queue_cap || nb >= NAV_MAX_CELLS {
            self.overflow_dropped = self.overflow_dropped.saturating_add(1);
            return false;
        }
        let b = (nd_shifted & 7) as usize;
        let blen = self.fast_b_len[b] as usize;
        if blen >= FAST_BUCKET_CAP {
            self.overflow_dropped = self.overflow_dropped.saturating_add(1);
            return false;
        }
        self.ll_prev[nb] = nd_shifted;
        self.ll_next[b * FAST_BUCKET_CAP + blen] = nb as u16;
        self.fast_b_len[b] = (blen + 1) as u16;
        self.fast_b_mask |= 1u8 << b;
        self.queued_count += 1;
        true
    }

    #[inline(always)]
    fn bucket_pop_min(&mut self) -> Option<(usize, i32)> {
        if self.queued_count == 0 {
            return None;
        }
        let start_b = (self.cur_dist as usize) & NAV_DIJKSTRA_MASK;
        let w0 = start_b >> 6;
        let bit0 = start_b & 63;
        let masked0 = self.bucket_nonempty[w0] & (!0u64 << bit0);
        let found_b = if masked0 != 0 {
            (w0 << 6) | (masked0.trailing_zeros() as usize)
        } else {
            let mut found = None;
            for step in 1..64usize {
                let wi = (w0 + step) & 63;
                let word = self.bucket_nonempty[wi];
                if word != 0 {
                    found = Some((wi << 6) | (word.trailing_zeros() as usize));
                    break;
                }
            }
            if let Some(fb) = found {
                fb
            } else {
                let low_mask = (1u64 << bit0).wrapping_sub(1);
                let low_w0 = self.bucket_nonempty[w0] & low_mask;
                if low_w0 != 0 {
                    (w0 << 6) | (low_w0.trailing_zeros() as usize)
                } else {
                    return None;
                }
            }
        };
        let offset = found_b.wrapping_sub(start_b) & NAV_DIJKSTRA_MASK;
        self.cur_dist += offset as i32;
        let cell = self.bucket_head[found_b] as usize;
        let next = self.ll_next[cell];
        self.bucket_head[found_b] = next;
        if next != u16::MAX {
            self.ll_prev[next as usize] = u16::MAX;
        } else {
            self.bucket_nonempty[found_b >> 6] &= !(1u64 << (found_b & 63));
        }
        self.ll_prev[cell] = u16::MAX;
        self.ll_next[cell] = u16::MAX;
        self.queued_count -= 1;
        Some((cell, self.cur_dist))
    }

    fn begin_slot_job(&mut self, slot: usize, grid: &NavGrid) {
        self.begin_slot_job_with_mode(slot, grid, !grid.has_weighted_stamps);
    }

    fn begin_slot_job_with_mode(&mut self, slot: usize, grid: &NavGrid, allow_fast: bool) {
        let cells = grid.cell_count();
        let w = grid.desc.w as usize;
        self.fast_uniform_job = allow_fast && cells <= NAV_MAX_CELLS;
        self.fast_u16_flow_ready = false;
        if self.fast_uniform_job {
            // `ll_prev` stores `0` for walls, `0xFFFF` for unreached, `d_half + 1` for settled cells.
            for (dst, &c) in self.ll_prev[..cells].iter_mut().zip(&grid.cost[..cells]) {
                *dst = if c == NAV_WALL { 0 } else { u16::MAX };
            }
            self.fast_b_len = [0; 8];
            self.fast_b_cursor = 0;
            self.fast_b_mask = 0;
            self.cur_dist = 1;
        } else {
            self.integ32[..cells].fill(i32::MAX);
            self.bucket_head.fill(u16::MAX);
            self.bucket_nonempty.fill(0);
            self.cur_dist = 0;
        }
        self.queued_count = 0;
        self.flowgen_row = 0;

        let seeds_copy = self.jobs[slot].seeds;
        let seed_count = self.jobs[slot].seed_count as usize;
        self.jobs[slot].pending_reset = false;
        self.jobs[slot].building = true;
        self.jobs[slot].expanded_so_far = 0;

        let mut pushed_any = false;
        for &(sx, sz) in &seeds_copy[..seed_count] {
            let Some((px, pz)) = Self::snap_seed_to_passable(grid, sx as usize, sz as usize) else {
                continue;
            };
            let cell = (pz as usize) * w + (px as usize);
            if self.fast_uniform_job {
                if self.ll_prev[cell] == u16::MAX && self.fast_try_enqueue8(cell, 1) {
                    pushed_any = true;
                }
            } else if self.integ32[cell] == i32::MAX && self.bucket_try_enqueue_new(cell, 0) {
                pushed_any = true;
            }
        }
        if !pushed_any {
            self.jobs[slot].unreachable_goal = true;
            self.unreachable_goal_mask |= 1u8 << slot;
            self.unreachable_goal_count = self.unreachable_goal_count.saturating_add(1);
        } else {
            self.jobs[slot].unreachable_goal = false;
            self.unreachable_goal_mask &= !(1u8 << slot);
        }
        self.current_build_slot = Some(slot);
    }

    /// Advances up to `NAV_SLICE_CELLS` (4096) Cost-Aware Octile Dijkstra expansions, then
    /// slices `nav_flowgen_row_simd_i32x4` across ticks (`64` rows/tick) before swapping O(1).
    /// Returns `(cells_expanded, flow_cells_generated)`.
    pub fn step_build_slice(&mut self, grid: &NavGrid) -> (u32, u32) {
        self.step_build_slice_with_budget(grid, NAV_SLICE_CELLS, NAV_FLOWGEN_ROWS_PER_SLICE)
    }

    /// Budget-parameterized variant of [`Self::step_build_slice`].
    pub fn step_build_slice_with_budget(
        &mut self,
        grid: &NavGrid,
        slice_cells_budget: u32,
        flowgen_rows_budget: usize,
    ) -> (u32, u32) {
        let cells = grid.cell_count();
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        if w < 3 || h < 3 || cells == 0 {
            return (0, 0);
        }

        let slice_cells = if slice_cells_budget > 0 {
            slice_cells_budget
        } else {
            NAV_SLICE_CELLS
        };
        let flowgen_rows = if flowgen_rows_budget > 0 {
            flowgen_rows_budget
        } else {
            NAV_FLOWGEN_ROWS_PER_SLICE
        };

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
        let region_limit_cost: i32 = if (self.jobs[slot].flags & NAV_GOAL_FLAG_REGION_LIMIT) != 0 {
            (self.jobs[slot].region_limit as i32).saturating_mul(CARD_W)
        } else {
            0
        };

        let mut expanded = 0u32;
        if self.flowgen_row == 0 {
            let wi = w as isize;
            if self.fast_uniform_job {
                const CARD_HALF: u16 = 5;
                const DIAG_HALF: u16 = 7;
                let region_limit_half: u16 = if region_limit_cost > 0 {
                    ((region_limit_cost / 2) + 1).min(0xFFDF) as u16
                } else {
                    0
                };

                let mut b_len = self.fast_b_len;
                let mut b_cursor = self.fast_b_cursor as usize;
                let mut b_mask = self.fast_b_mask;
                let mut cur_dist = self.cur_dist as u32;
                let mut queued = self.queued_count;
                let mut overflow = self.overflow_dropped;
                let max_cap = self.max_queue_cap;
                let mut overflowed_u16 = false;
                let min_interior = w + 1;
                let max_interior = cells.saturating_sub(w + 1);

                {
                    let integ16 = &mut self.ll_prev[..cells];
                    let buckets = &mut self.ll_next;
                    assert!(integ16.len() >= cells && buckets.len() >= 8 * FAST_BUCKET_CAP);

                    'wave: while b_mask != 0 && expanded < slice_cells && queued > 0 {
                        if b_cursor == 0 {
                            let rot = cur_dist & 7;
                            let off = b_mask.rotate_right(rot).trailing_zeros();
                            cur_dist += off;
                        }
                        if cur_dist >= 0xFFE0 {
                            overflowed_u16 = true;
                            break 'wave;
                        }
                        let d = cur_dist as u16;
                        let cur_b = (d & 7) as usize;
                        let len = b_len[cur_b] as usize;
                        let base = cur_b * FAST_BUCKET_CAP;

                        if region_limit_half > 0 && d >= region_limit_half {
                            b_len[cur_b] = 0;
                            b_cursor = 0;
                            b_mask &= !(1u8 << cur_b);
                            continue;
                        }

                        let b_card = ((d + CARD_HALF) & 7) as usize;
                        let b_diag = ((d + DIAG_HALF) & 7) as usize;
                        let nd_card = d + CARD_HALF;
                        let nd_diag = d + DIAG_HALF;
                        let card_base = b_card * FAST_BUCKET_CAP;
                        let diag_base = b_diag * FAST_BUCKET_CAP;

                        let mut card_len = b_len[b_card] as usize;
                        let mut diag_len = b_len[b_diag] as usize;

                        while b_cursor < len {
                            if expanded >= slice_cells || queued == 0 {
                                b_len[b_card] = card_len as u16;
                                b_len[b_diag] = diag_len as u16;
                                if card_len > 0 {
                                    b_mask |= 1u8 << b_card;
                                }
                                if diag_len > 0 {
                                    b_mask |= 1u8 << b_diag;
                                }
                                break 'wave;
                            }
                            let c = unsafe { *buckets.get_unchecked(base + b_cursor) } as usize;
                            b_cursor += 1;

                            let cur_best = unsafe { *integ16.get_unchecked(c) };
                            if d != cur_best {
                                continue;
                            }
                            queued -= 1;
                            expanded += 1;

                            if c < min_interior || c >= max_interior {
                                continue;
                            }

                            let row_s = c + w;
                            let row_n = c - w;
                            unsafe {
                                let p_e = *integ16.get_unchecked(c + 1);
                                let p_w = *integ16.get_unchecked(c - 1);
                                let p_s = *integ16.get_unchecked(row_s);
                                let p_n = *integ16.get_unchecked(row_n);

                                if queued + 8 <= max_cap
                                    && card_len + 4 <= FAST_BUCKET_CAP
                                    && diag_len + 4 <= FAST_BUCKET_CAP
                                {
                                    macro_rules! push_fast {
                                        ($nb:expr, $nd:expr, $bbase:expr, $blen:expr) => {{
                                            let nb = $nb;
                                            let prev_d = *integ16.get_unchecked(nb);
                                            if $nd < prev_d {
                                                *integ16.get_unchecked_mut(nb) = $nd;
                                                queued += (prev_d == u16::MAX) as usize;
                                                *buckets.get_unchecked_mut($bbase + $blen) =
                                                    nb as u16;
                                                $blen += 1;
                                            }
                                        }};
                                    }

                                    if p_e != 0 && p_w != 0 && p_s != 0 && p_n != 0 {
                                        if nd_card < p_e {
                                            *integ16.get_unchecked_mut(c + 1) = nd_card;
                                            queued += (p_e == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                (c + 1) as u16;
                                            card_len += 1;
                                        }
                                        if nd_card < p_s {
                                            *integ16.get_unchecked_mut(row_s) = nd_card;
                                            queued += (p_s == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                row_s as u16;
                                            card_len += 1;
                                        }
                                        if nd_card < p_w {
                                            *integ16.get_unchecked_mut(c - 1) = nd_card;
                                            queued += (p_w == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                (c - 1) as u16;
                                            card_len += 1;
                                        }
                                        if nd_card < p_n {
                                            *integ16.get_unchecked_mut(row_n) = nd_card;
                                            queued += (p_n == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                row_n as u16;
                                            card_len += 1;
                                        }
                                        push_fast!(row_s + 1, nd_diag, diag_base, diag_len);
                                        push_fast!(row_s - 1, nd_diag, diag_base, diag_len);
                                        push_fast!(row_n - 1, nd_diag, diag_base, diag_len);
                                        push_fast!(row_n + 1, nd_diag, diag_base, diag_len);
                                    } else {
                                        if nd_card < p_e {
                                            *integ16.get_unchecked_mut(c + 1) = nd_card;
                                            queued += (p_e == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                (c + 1) as u16;
                                            card_len += 1;
                                        }
                                        if nd_card < p_s {
                                            *integ16.get_unchecked_mut(row_s) = nd_card;
                                            queued += (p_s == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                row_s as u16;
                                            card_len += 1;
                                        }
                                        if nd_card < p_w {
                                            *integ16.get_unchecked_mut(c - 1) = nd_card;
                                            queued += (p_w == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                (c - 1) as u16;
                                            card_len += 1;
                                        }
                                        if nd_card < p_n {
                                            *integ16.get_unchecked_mut(row_n) = nd_card;
                                            queued += (p_n == u16::MAX) as usize;
                                            *buckets.get_unchecked_mut(card_base + card_len) =
                                                row_n as u16;
                                            card_len += 1;
                                        }
                                        if p_s != 0 {
                                            if p_e != 0 {
                                                push_fast!(row_s + 1, nd_diag, diag_base, diag_len);
                                            }
                                            if p_w != 0 {
                                                push_fast!(row_s - 1, nd_diag, diag_base, diag_len);
                                            }
                                        }
                                        if p_n != 0 {
                                            if p_w != 0 {
                                                push_fast!(row_n - 1, nd_diag, diag_base, diag_len);
                                            }
                                            if p_e != 0 {
                                                push_fast!(row_n + 1, nd_diag, diag_base, diag_len);
                                            }
                                        }
                                    }
                                } else if card_len + 4 > FAST_BUCKET_CAP
                                    || diag_len + 4 > FAST_BUCKET_CAP
                                {
                                    overflowed_u16 = true;
                                    break 'wave;
                                } else {
                                    macro_rules! push_checked {
                                        ($nb:expr, $nd:expr, $bbase:expr, $blen:expr) => {{
                                            let nb = $nb;
                                            let prev_d = *integ16.get_unchecked(nb);
                                            if $nd < prev_d {
                                                if prev_d == u16::MAX {
                                                    if queued >= max_cap || $blen >= FAST_BUCKET_CAP
                                                    {
                                                        overflow = overflow.saturating_add(1);
                                                    } else {
                                                        *integ16.get_unchecked_mut(nb) = $nd;
                                                        *buckets
                                                            .get_unchecked_mut($bbase + $blen) =
                                                            nb as u16;
                                                        $blen += 1;
                                                        queued += 1;
                                                    }
                                                } else if $blen < FAST_BUCKET_CAP {
                                                    *integ16.get_unchecked_mut(nb) = $nd;
                                                    *buckets.get_unchecked_mut($bbase + $blen) =
                                                        nb as u16;
                                                    $blen += 1;
                                                }
                                            }
                                        }};
                                    }
                                    push_checked!(c + 1, nd_card, card_base, card_len);
                                    push_checked!(row_s, nd_card, card_base, card_len);
                                    push_checked!(c - 1, nd_card, card_base, card_len);
                                    push_checked!(row_n, nd_card, card_base, card_len);
                                    if p_s != 0 {
                                        if p_e != 0 {
                                            push_checked!(row_s + 1, nd_diag, diag_base, diag_len);
                                        }
                                        if p_w != 0 {
                                            push_checked!(row_s - 1, nd_diag, diag_base, diag_len);
                                        }
                                    }
                                    if p_n != 0 {
                                        if p_w != 0 {
                                            push_checked!(row_n - 1, nd_diag, diag_base, diag_len);
                                        }
                                        if p_e != 0 {
                                            push_checked!(row_n + 1, nd_diag, diag_base, diag_len);
                                        }
                                    }
                                }
                            }
                        }

                        b_len[cur_b] = 0;
                        b_cursor = 0;
                        b_mask &= !(1u8 << cur_b);
                        b_len[b_card] = card_len as u16;
                        b_len[b_diag] = diag_len as u16;
                        if card_len > 0 {
                            b_mask |= 1u8 << b_card;
                        }
                        if diag_len > 0 {
                            b_mask |= 1u8 << b_diag;
                        }
                    }
                }

                if overflowed_u16 {
                    // Long paths (>13,100 cells) or >2048 bucket spike promote seamlessly to 32-bit exact solver.
                    self.begin_slot_job_with_mode(slot, grid, false);
                    return self.step_build_slice_with_budget(
                        grid,
                        slice_cells_budget,
                        flowgen_rows_budget,
                    );
                }

                if queued == 0 || b_mask == 0 {
                    queued = 0;
                    b_len = [0; 8];
                    b_cursor = 0;
                    b_mask = 0;
                    self.fast_uniform_job = false;
                    self.fast_u16_flow_ready = true;
                    for (dst32, slot16) in self.integ32[..cells]
                        .iter_mut()
                        .zip(&mut self.ll_prev[..cells])
                    {
                        let v = *slot16;
                        if v == 0 || v == u16::MAX {
                            *slot16 = u16::MAX;
                            *dst32 = i32::MAX;
                        } else {
                            *dst32 = ((v as i32) - 1) * 2;
                        }
                    }
                }
                self.fast_b_len = b_len;
                self.fast_b_cursor = b_cursor as u16;
                self.fast_b_mask = b_mask;
                self.cur_dist = cur_dist as i32;
                self.queued_count = queued;
                self.overflow_dropped = overflow;
            } else {
                const CARD_OFFS: [isize; 4] = [1, 0, -1, 0];
                while self.queued_count > 0 && expanded < slice_cells {
                    let Some((c, d)) = self.bucket_pop_min() else {
                        break;
                    };
                    expanded += 1;

                    if region_limit_cost > 0 && d >= region_limit_cost {
                        continue;
                    }

                    // 4 Cardinal neighbors (cost = 10 * cell_cost)
                    let card_nbs = [c + 1, c + w, c - 1, c - w];
                    for nb in card_nbs {
                        let cv = cost[nb];
                        if cv == NAV_WALL {
                            continue;
                        }
                        let nd = d + CARD_W * (cv as i32).max(1);
                        let prev_d = self.integ32[nb];
                        if nd < prev_d {
                            if prev_d == i32::MAX {
                                let _ = self.bucket_try_enqueue_new(nb, nd);
                            } else {
                                self.bucket_decrease_key(nb, prev_d, nd);
                            }
                        }
                    }

                    // 4 Diagonal neighbors (cost = 14 * cell_cost) with strict corner-cutting guard
                    let diag_specs: [(isize, isize); 4] = [(1, 1), (-1, 1), (-1, -1), (1, -1)];
                    let _ = CARD_OFFS;
                    for (dx, dz) in diag_specs {
                        let adj_x = (c as isize + dx) as usize;
                        let adj_z = (c as isize + dz * wi) as usize;
                        if cost[adj_x] == NAV_WALL || cost[adj_z] == NAV_WALL {
                            continue;
                        }
                        let nb = (c as isize + dz * wi + dx) as usize;
                        let cv = cost[nb];
                        if cv == NAV_WALL {
                            continue;
                        }
                        let nd = d + DIAG_W * (cv as i32).max(1);
                        let prev_d = self.integ32[nb];
                        if nd < prev_d {
                            if prev_d == i32::MAX {
                                let _ = self.bucket_try_enqueue_new(nb, nd);
                            } else {
                                self.bucket_decrease_key(nb, prev_d, nd);
                            }
                        }
                    }
                }
            }

            self.jobs[slot].expanded_so_far =
                self.jobs[slot].expanded_so_far.saturating_add(expanded);
        }

        let mut flow_generated = 0u32;
        if self.queued_count == 0 {
            if self.flowgen_row == 0 {
                self.flowgen_row = 1;
                let back_idx = self.back_flow_idx as usize;
                let back_flow = &mut self.flow_bufs[back_idx][..cells];
                back_flow[..w].fill(NAV_WALL);
                back_flow[(h - 1) * w..h * w].fill(NAV_WALL);
            }

            // Slice flowgen (`64` rows/tick) on dedicated flowgen ticks (`expanded == 0`) so
            // no single tick pays both a full Dijkstra wave and a full 65k flowgen pass.
            if expanded == 0 {
                let end_row = (self.flowgen_row + flowgen_rows).min(h - 1);
                let back_idx = self.back_flow_idx as usize;
                let back_flow = &mut self.flow_bufs[back_idx][..cells];
                if self.fast_u16_flow_ready {
                    let integ16 = &self.ll_prev[..cells];
                    for iz in self.flowgen_row..end_row {
                        nav_flowgen_row_simd_u16x8(cost, integ16, back_flow, w, iz);
                        back_flow[iz * w] = NAV_WALL;
                        back_flow[iz * w + (w - 1)] = NAV_WALL;
                    }
                } else {
                    for iz in self.flowgen_row..end_row {
                        nav_flowgen_row_simd_i32x4(cost, &self.integ32[..cells], back_flow, w, iz);
                        back_flow[iz * w] = NAV_WALL;
                        back_flow[iz * w + (w - 1)] = NAV_WALL;
                    }
                }
                let rows_done = end_row.saturating_sub(self.flowgen_row);
                flow_generated = (rows_done * (w - 2)) as u32;
                self.flowgen_row = end_row;
            }

            if self.flowgen_row >= h - 1 {
                core::mem::swap(&mut self.slot_flow_idx[slot], &mut self.back_flow_idx);

                self.jobs[slot].building = false;
                self.jobs[slot].ready = !self.jobs[slot].unreachable_goal;
                self.jobs[slot].slices_remaining = 0;
                self.jobs[slot].built_grid_hash = grid.grid_hash;
                self.current_build_slot = None;
                self.flowgen_row = 0;
                self.fast_u16_flow_ready = false;
                return (expanded, flow_generated);
            }
        }

        let rem_cells = (cells as u32).saturating_sub(self.jobs[slot].expanded_so_far);
        let dijk_slices = if self.queued_count > 0 {
            rem_cells.div_ceil(slice_cells).max(1)
        } else {
            0
        };
        let rem_rows = if self.flowgen_row == 0 {
            h - 2
        } else {
            (h - 1).saturating_sub(self.flowgen_row)
        };
        let flow_slices = rem_rows.div_ceil(flowgen_rows).max(1) as u32;
        self.jobs[slot].slices_remaining = dijk_slices + flow_slices;
        (expanded, flow_generated)
    }

    /// Synchronously finishes rebuilding any active/pending slots until `has_pending_work() == false`.
    pub fn build_all_sync(&mut self, grid: &NavGrid) {
        let cells = grid.cell_count().max(1) as u32;
        let rows = grid.desc.h as usize;
        let mut safety = (NAV_MAX_SLOTS * 8) + 16;
        while self.has_pending_work() && safety > 0 {
            self.step_build_slice_with_budget(grid, cells, rows);
            safety -= 1;
        }
    }

    /// Scalar flow field reference matching `nav_flowgen_row_simd_i32x4` bit-for-bit.
    pub fn generate_flow_scalar_ref_i32(
        cost: &[u8],
        integ: &[i32],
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
                } else if integ[c] == i32::MAX {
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
