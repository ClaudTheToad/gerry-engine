//! 16-Slot Context Steering, ORCA-Lite Avoidance, Congestion Sampling & Wall Sliding
//! (`ai/locomotion.rs`).
//!
//! - 16 uniform context-map slots (`interest` & `danger`) using deterministic `det_cos_sin`.
//! - ORCA-lite velocity-aware reciprocal avoidance with starboard head-on tie-breaker,
//!   NavGrid wall repulsion, and doorway relaxation fallback for rich agents.
//! - Zero-alloc `64x64` congestion sampling inside [`FrameBumpArena`].

use super::archetype::AgentDefTable;
use super::blackboard::{
    HotAgentArrays, RichAgentData, RichAgentPool, AI_STATE_ATTACK, AI_STATE_CHASE, AI_STATE_COVER,
    AI_STATE_DEAD, AI_STATE_FLANK, AI_STATE_FLEE, AI_STATE_IDLE, AI_STATE_INVESTIGATE,
    AI_STATE_PATROL, AI_STATE_RETURN_HOME, ASTAR_STATUS_READY, NO_RICH_SLOT, RICH_MEM_HOME_VALID,
    RICH_MEM_LKP_VALID, RICH_MEM_NOISE_VALID, RICH_MEM_TACTICAL_VALID,
};
use super::factions::FactionRegistry;
use super::perception::{agent_known_target_pos, resolve_live_idx};
use super::tactical::TacticalInfluenceMaps;
use crate::aosoa::{AoSoAWorld, NavChunk4, WORLD_MAX_CHUNKS4, WORLD_MAX_ENTITIES};
use crate::arena::FrameBumpArena;
use crate::entities::EntityRegistry;
use crate::nav::field::NavFieldSolver;
use crate::nav::grid::NavGrid;
use crate::nav::NavWorld;
use crate::physics::det_cos_sin;
use gerry_abi::{
    AiBudgetConfig, AI_BRAIN_CROWD_FSM, AI_LOD_CROWD, AI_LOD_DORMANT, AI_LOD_REDUCED,
    GAME_NONE_ENTITY, NAV_AT_GOAL, NAV_MAX_SLOTS, NAV_UNREACHED, NAV_WALL,
};

/// Number of directional slots in the Context Steering map (`22.5 deg` spacing).
pub const NUM_CONTEXT_SLOTS: usize = 16;

/// Coarse congestion hash dimension (`64 x 64 = 4096` bytes inside `FrameBumpArena`).
const CONGESTION_SIDE: usize = 64;
const CONGESTION_CELLS: usize = CONGESTION_SIDE * CONGESTION_SIDE;

/// Precomputed unit directions `[cos, sin]` for all 16 context slots.
fn context_slot_dirs() -> [[f32; 2]; NUM_CONTEXT_SLOTS] {
    let mut dirs = [[0.0f32; 2]; NUM_CONTEXT_SLOTS];
    for (i, d) in dirs.iter_mut().enumerate() {
        let ang = (i as f32) * (core::f32::consts::TAU / (NUM_CONTEXT_SLOTS as f32));
        let (c, s) = det_cos_sin(ang);
        *d = [c, s];
    }
    dirs
}

/// Strict IEEE-754 4-wide SIMD helpers (no `relaxed-simd`, no FMA) for Chunk4 crowd locomotion.
#[cfg(target_arch = "wasm32")]
mod ieee_simd4 {
    use core::arch::wasm32::*;
    pub type F32x4 = v128;

    #[inline(always)]
    pub fn load(arr: &[f32; 4]) -> F32x4 {
        unsafe { v128_load(arr.as_ptr() as *const v128) }
    }
    #[inline(always)]
    pub fn store(arr: &mut [f32; 4], v: F32x4) {
        unsafe { v128_store(arr.as_mut_ptr() as *mut v128, v) }
    }
    #[inline(always)]
    pub fn splat(x: f32) -> F32x4 {
        f32x4_splat(x)
    }
    #[inline(always)]
    pub fn add(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_add(a, b)
    }
    #[inline(always)]
    pub fn mul(a: F32x4, b: F32x4) -> F32x4 {
        f32x4_mul(a, b)
    }
    #[inline(always)]
    pub fn nonzero_mask_2d(vx: F32x4, vz: F32x4) -> u8 {
        let z = f32x4_splat(0.0);
        let m = v128_or(f32x4_ne(vx, z), f32x4_ne(vz, z));
        (i32x4_bitmask(m) & 0xF) as u8
    }
}

#[cfg(all(target_arch = "x86_64", not(target_arch = "wasm32")))]
mod ieee_simd4 {
    use core::arch::x86_64::*;
    pub type F32x4 = __m128;

    #[inline(always)]
    pub fn load(arr: &[f32; 4]) -> F32x4 {
        unsafe { _mm_loadu_ps(arr.as_ptr()) }
    }
    #[inline(always)]
    pub fn store(arr: &mut [f32; 4], v: F32x4) {
        unsafe { _mm_storeu_ps(arr.as_mut_ptr(), v) }
    }
    #[inline(always)]
    pub fn splat(x: f32) -> F32x4 {
        unsafe { _mm_set1_ps(x) }
    }
    #[inline(always)]
    pub fn add(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_add_ps(a, b) }
    }
    #[inline(always)]
    pub fn mul(a: F32x4, b: F32x4) -> F32x4 {
        unsafe { _mm_mul_ps(a, b) }
    }
    #[inline(always)]
    pub fn nonzero_mask_2d(vx: F32x4, vz: F32x4) -> u8 {
        unsafe {
            let z = _mm_set1_ps(0.0);
            let m = _mm_or_ps(_mm_cmpneq_ps(vx, z), _mm_cmpneq_ps(vz, z));
            (_mm_movemask_ps(m) & 0xF) as u8
        }
    }
}

#[cfg(not(any(target_arch = "wasm32", target_arch = "x86_64")))]
mod ieee_simd4 {
    #[derive(Copy, Clone)]
    pub struct F32x4(pub [f32; 4]);

    #[inline(always)]
    pub fn load(arr: &[f32; 4]) -> F32x4 {
        F32x4(*arr)
    }
    #[inline(always)]
    pub fn store(arr: &mut [f32; 4], v: F32x4) {
        *arr = v.0;
    }
    #[inline(always)]
    pub fn splat(x: f32) -> F32x4 {
        F32x4([x; 4])
    }
    #[inline(always)]
    pub fn add(a: F32x4, b: F32x4) -> F32x4 {
        F32x4([
            a.0[0] + b.0[0],
            a.0[1] + b.0[1],
            a.0[2] + b.0[2],
            a.0[3] + b.0[3],
        ])
    }
    #[inline(always)]
    pub fn mul(a: F32x4, b: F32x4) -> F32x4 {
        F32x4([
            a.0[0] * b.0[0],
            a.0[1] * b.0[1],
            a.0[2] * b.0[2],
            a.0[3] * b.0[3],
        ])
    }
    #[inline(always)]
    pub fn nonzero_mask_2d(vx: F32x4, vz: F32x4) -> u8 {
        let mut m = 0u8;
        for i in 0..4 {
            if vx.0[i] != 0.0 || vz.0[i] != 0.0 {
                m |= 1u8 << i;
            }
        }
        m
    }
}

/// Fast read-only NavGrid/flow-field view pre-extracted once per `step_locomotion`.
struct NavFastView<'a> {
    cost: &'a [u8],
    flow: [&'a [u8]; NAV_MAX_SLOTS],
    goal_center: [[f32; 2]; NAV_MAX_SLOTS],
    slot_ready: [bool; NAV_MAX_SLOTS],
    lut_x: &'a [f32; 16],
    lut_z: &'a [f32; 16],
    ox: f32,
    oz: f32,
    inv_cell: f32,
    w: usize,
    wf: f32,
    hf: f32,
    max_x_f: f32,
    max_z_f: f32,
    max_x_i: i32,
    max_z_i: i32,
}

impl<'a> NavFastView<'a> {
    #[inline]
    fn from_parts(grid: &'a NavGrid, solver: &'a NavFieldSolver) -> Option<Self> {
        let w = grid.desc.w as usize;
        let h = grid.desc.h as usize;
        let cells = w * h;
        if w < 3 || h < 3 || cells == 0 {
            return None;
        }
        Some(Self {
            cost: &grid.cost[..cells],
            flow: [
                &solver.front_flow(0)[..cells],
                &solver.front_flow(1)[..cells],
                &solver.front_flow(2)[..cells],
                &solver.front_flow(3)[..cells],
            ],
            goal_center: [
                solver.jobs[0].goal_center,
                solver.jobs[1].goal_center,
                solver.jobs[2].goal_center,
                solver.jobs[3].goal_center,
            ],
            slot_ready: [
                solver.jobs[0].active && solver.jobs[0].ready,
                solver.jobs[1].active && solver.jobs[1].ready,
                solver.jobs[2].active && solver.jobs[2].ready,
                solver.jobs[3].active && solver.jobs[3].ready,
            ],
            lut_x: &solver.lut_x,
            lut_z: &solver.lut_z,
            ox: grid.desc.origin[0],
            oz: grid.desc.origin[1],
            inv_cell: grid.inv_cell,
            w,
            wf: w as f32,
            hf: h as f32,
            max_x_f: (w - 2) as f32,
            max_z_f: (h - 2) as f32,
            max_x_i: (w - 2) as i32,
            max_z_i: (h - 2) as i32,
        })
    }

    #[inline(always)]
    fn is_passable(&self, tx: f32, tz: f32) -> bool {
        let fx = (tx - self.ox) * self.inv_cell;
        let fz = (tz - self.oz) * self.inv_cell;
        if !(fx >= 0.0 && fz >= 0.0 && fx < self.wf && fz < self.hf) {
            return false;
        }
        let ix = fx as usize;
        let iz = fz as usize;
        self.cost[iz * self.w + ix] != NAV_WALL
    }

    #[inline(always)]
    fn is_in_wall(&self, tx: f32, tz: f32) -> bool {
        let fx = (tx - self.ox) * self.inv_cell;
        let fz = (tz - self.oz) * self.inv_cell;
        if !(fx >= 0.0 && fz >= 0.0 && fx < self.wf && fz < self.hf) {
            return false;
        }
        let ix = fx as usize;
        let iz = fz as usize;
        self.cost[iz * self.w + ix] == NAV_WALL
    }

    #[inline]
    fn depenetrate(&self, px: f32, pz: f32) -> [f32; 2] {
        let h_len = self.hf as usize;
        let fx = (px - self.ox) * self.inv_cell;
        let fz = (pz - self.oz) * self.inv_cell;
        let ix = (fx.floor() as isize).clamp(0, (self.w as isize) - 1);
        let iz = (fz.floor() as isize).clamp(0, (h_len as isize) - 1);
        let cell_w = 1.0 / self.inv_cell;
        let mut best_d2 = f32::INFINITY;
        let mut best = [px, pz];
        for r in 1..=2isize {
            for dz in -r..=r {
                let nz = iz + dz;
                if nz < 0 || nz >= h_len as isize {
                    continue;
                }
                for dx in -r..=r {
                    let nx = ix + dx;
                    if nx < 0 || nx >= self.w as isize {
                        continue;
                    }
                    if self.cost[(nz as usize) * self.w + (nx as usize)] != NAV_WALL {
                        let cx = self.ox + ((nx as f32) + 0.5) * cell_w;
                        let cz = self.oz + ((nz as f32) + 0.5) * cell_w;
                        let ddx = cx - px;
                        let ddz = cz - pz;
                        let d2 = ddx * ddx + ddz * ddz;
                        if d2 < best_d2 {
                            best_d2 = d2;
                            best = [cx, cz];
                        }
                    }
                }
            }
            if best_d2.is_finite() {
                break;
            }
        }
        best
    }

    #[inline(always)]
    fn sample_fast_dir(&self, slot: usize, ax: f32, az: f32) -> Option<(u8, [f32; 2])> {
        if slot >= NAV_MAX_SLOTS || !self.slot_ready[slot] {
            return None;
        }
        let fx = ((ax - self.ox) * self.inv_cell).clamp(1.0, self.max_x_f);
        let fz = ((az - self.oz) * self.inv_cell).clamp(1.0, self.max_z_f);
        let ix = (fx as i32).clamp(1, self.max_x_i) as usize;
        let iz = (fz as i32).clamp(1, self.max_z_i) as usize;
        let cell = iz * self.w + ix;
        if self.cost[cell] == NAV_WALL {
            return None;
        }
        let code = self.flow[slot][cell];
        if code < 8 {
            Some((code, [self.lut_x[code as usize], self.lut_z[code as usize]]))
        } else if code == NAV_AT_GOAL {
            let gc = self.goal_center[slot];
            let gx = gc[0] - ax;
            let gz = gc[1] - az;
            let d2 = gx * gx + gz * gz;
            if d2 > 0.0625 {
                let inv = 1.0 / d2.sqrt();
                Some((code, [gx * inv, gz * inv]))
            } else {
                Some((code, [0.0, 0.0]))
            }
        } else {
            None
        }
    }

    /// Wall-masked bilinear flow interpolation with Listing 13.1 congestion penalty for smoother
    /// corridor turns and natural lane spreading across parallel paths.
    #[inline]
    fn sample_bilinear_dir(
        &self,
        slot: usize,
        ax: f32,
        az: f32,
        congestion_idx: Option<&LocomotionNeighborIndex<'_>>,
    ) -> Option<(u8, [f32; 2])> {
        let (base_code, base_dir) = self.sample_fast_dir(slot, ax, az)?;
        if base_code == NAV_AT_GOAL {
            return Some((base_code, base_dir));
        }
        let h_len = self.hf as usize;
        let gx = (ax - self.ox) * self.inv_cell - 0.5;
        let gz = (az - self.oz) * self.inv_cell - 0.5;
        let ix0 = (gx.floor() as i32).clamp(0, (self.w as i32) - 1) as usize;
        let iz0 = (gz.floor() as i32).clamp(0, (h_len as i32) - 1) as usize;
        let ix1 = (ix0 + 1).min(self.w - 1);
        let iz1 = (iz0 + 1).min(h_len - 1);
        let tx = (gx - ix0 as f32).clamp(0.0, 1.0);
        let tz = (gz - iz0 as f32).clamp(0.0, 1.0);
        let corners = [
            (ix0, iz0, (1.0 - tx) * (1.0 - tz)),
            (ix1, iz0, tx * (1.0 - tz)),
            (ix0, iz1, (1.0 - tx) * tz),
            (ix1, iz1, tx * tz),
        ];
        let cell_w = 1.0 / self.inv_cell;
        let gc = self.goal_center[slot];
        let mut sx = 0.0f32;
        let mut sz = 0.0f32;
        let mut w_sum = 0.0f32;
        for (cx, cz, w) in corners {
            if w <= 1.0e-4 {
                continue;
            }
            let cidx = cz * self.w + cx;
            if self.cost[cidx] == NAV_WALL {
                continue;
            }
            let code = self.flow[slot][cidx];
            let (dx, dz) = if code < 8 {
                (self.lut_x[code as usize], self.lut_z[code as usize])
            } else if code == NAV_AT_GOAL {
                let wx = self.ox + ((cx as f32) + 0.5) * cell_w;
                let wz = self.oz + ((cz as f32) + 0.5) * cell_w;
                let ddx = gc[0] - wx;
                let ddz = gc[1] - wz;
                let d2 = ddx * ddx + ddz * ddz;
                if d2 > 1.0e-4 {
                    let inv = 1.0 / d2.sqrt();
                    (ddx * inv, ddz * inv)
                } else {
                    continue;
                }
            } else {
                continue;
            };
            let cong_pen = if let Some(nidx) = congestion_idx {
                let wx = self.ox + ((cx as f32) + 0.5) * cell_w;
                let wz = self.oz + ((cz as f32) + 0.5) * cell_w;
                1.0 / (1.0 + 0.35 * nidx.sample_congestion(wx, wz))
            } else {
                1.0
            };
            let eff_w = w * cong_pen;
            sx += dx * eff_w;
            sz += dz * eff_w;
            w_sum += eff_w;
        }
        if w_sum > 1.0e-4 {
            let d2 = sx * sx + sz * sz;
            if d2 > 1.0e-5 {
                let inv = 1.0 / d2.sqrt();
                let bx = sx * inv;
                let bz = sz * inv;
                let look = 0.55 * cell_w;
                if self.is_passable(ax + bx * look, az + bz * look) {
                    return Some((base_code, [bx, bz]));
                }
            }
        }
        Some((base_code, base_dir))
    }
}

/// Branchless half-angle unit direction `(fx, fz)` -> quaternion (`0` `atan2`/`sin`/`cos`).
#[inline(always)]
fn unit_dir_to_quat(fx: f32, fz: f32, use_xy: bool) -> [f32; 4] {
    if use_xy {
        let (z_raw, w_raw) = if fx >= 0.0 {
            (fz, 1.0 + fx)
        } else if fz >= 0.0 {
            (1.0 - fx, fz)
        } else {
            (-(1.0 - fx), -fz)
        };
        let n2 = z_raw * z_raw + w_raw * w_raw;
        if n2 > 1.0e-8 {
            let inv = 1.0 / n2.sqrt();
            [0.0, 0.0, z_raw * inv, w_raw * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        }
    } else {
        let (y_raw, w_raw) = if fz <= 0.0 {
            (-fx, 1.0 - fz)
        } else if -fx >= 0.0 {
            (1.0 + fz, -fx)
        } else {
            (-(1.0 + fz), fx)
        };
        let n2 = y_raw * y_raw + w_raw * w_raw;
        if n2 > 1.0e-8 {
            let inv = 1.0 / n2.sqrt();
            [0.0, y_raw * inv, 0.0, w_raw * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        }
    }
}

/// Arena-backed spatial index + congestion grid for zero-alloc ORCA-lite neighbor queries.
struct LocomotionNeighborIndex<'a> {
    sorted_ids: &'a [u16],
    cell_start: &'a [u16],
    congestion: &'a [u8],
    win_ox: f32,
    win_oz: f32,
    inv_cell: f32,
    hw: usize,
}

impl<'a> LocomotionNeighborIndex<'a> {
    fn build(
        arena: &'a mut FrameBumpArena,
        factions: &FactionRegistry,
        aosoa: &AoSoAWorld,
        focus: [f32; 2],
        use_xy: bool,
    ) -> Option<Self> {
        let total = factions.mask_ai_active.len() as usize;
        if total == 0 {
            return None;
        }
        let hw = CONGESTION_SIDE;
        let cell_m = 2.0f32;
        let inv_cell = 1.0 / cell_m;
        let half_span = 0.5 * ((hw - 2) as f32) * cell_m;
        let win_ox = if focus[0].is_finite() {
            focus[0] - half_span
        } else {
            -half_span
        };
        let win_oz = if focus[1].is_finite() {
            focus[1] - half_span
        } else {
            -half_span
        };

        let max_sorted = total.min(16_384);
        let cong_u16 = CONGESTION_CELLS.div_ceil(2);
        let fixed_u16 = CONGESTION_CELLS + (CONGESTION_CELLS + 2) + cong_u16;
        let n_u16 = fixed_u16 + max_sorted;
        let raw = arena.alloc_uninit_slice::<u16>(n_u16)?;
        // SAFETY: Zero only the fixed grid headers (`fixed_u16`); `sorted_ids` is filled in Pass 2.
        let (fixed_raw, sorted_raw) = raw.split_at_mut(fixed_u16);
        for s in fixed_raw.iter_mut() {
            s.write(0);
        }
        let fixed = unsafe {
            core::slice::from_raw_parts_mut(fixed_raw.as_mut_ptr() as *mut u16, fixed_u16)
        };
        let (counts, rest) = fixed.split_at_mut(CONGESTION_CELLS);
        let (cell_start, cong_words) = rest.split_at_mut(CONGESTION_CELLS + 2);
        let congestion = unsafe {
            core::slice::from_raw_parts_mut(cong_words.as_mut_ptr() as *mut u8, CONGESTION_CELLS)
        };

        let hw_f = hw as f32;
        let max_c = hw - 1;
        let mut in_window = 0usize;

        factions
            .mask_ai_active
            .for_each_chunk4(|chunk_idx, lane_mask| {
                if chunk_idx >= WORLD_MAX_CHUNKS4 || in_window >= max_sorted {
                    return;
                }
                let b = &aosoa.bounds[chunk_idx];
                let pz_arr = if use_xy { &b.curr_py } else { &b.curr_pz };
                let mut m = lane_mask;
                while m != 0 && in_window < max_sorted {
                    let l = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let fx = (b.curr_px[l] - win_ox) * inv_cell + 1.0;
                    let fz = (pz_arr[l] - win_oz) * inv_cell + 1.0;
                    if !(fx >= 0.0 && fz >= 0.0 && fx < hw_f && fz < hw_f) {
                        continue;
                    }
                    let cx = (fx as usize).min(max_c);
                    let cz = (fz as usize).min(max_c);
                    let cell = cz * hw + cx;
                    counts[cell] = counts[cell].saturating_add(1);
                    congestion[cell] = congestion[cell].saturating_add(1);
                    in_window += 1;
                }
            });

        let mut running = 0u16;
        for c in 0..CONGESTION_CELLS {
            cell_start[c] = running;
            running = running.saturating_add(counts[c]);
            counts[c] = cell_start[c];
        }
        cell_start[CONGESTION_CELLS] = running;
        cell_start[CONGESTION_CELLS + 1] = running;

        let placed_cap = (running as usize).min(max_sorted);
        let mut placed = 0usize;

        factions
            .mask_ai_active
            .for_each_chunk4(|chunk_idx, lane_mask| {
                if chunk_idx >= WORLD_MAX_CHUNKS4 || placed >= placed_cap {
                    return;
                }
                let base_eid = (chunk_idx << 2) as u32;
                let b = &aosoa.bounds[chunk_idx];
                let pz_arr = if use_xy { &b.curr_py } else { &b.curr_pz };
                let mut m = lane_mask;
                while m != 0 && placed < placed_cap {
                    let l = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let fx = (b.curr_px[l] - win_ox) * inv_cell + 1.0;
                    let fz = (pz_arr[l] - win_oz) * inv_cell + 1.0;
                    if !(fx >= 0.0 && fz >= 0.0 && fx < hw_f && fz < hw_f) {
                        continue;
                    }
                    let cx = (fx as usize).min(max_c);
                    let cz = (fz as usize).min(max_c);
                    let cell = cz * hw + cx;
                    let dst = counts[cell] as usize;
                    if dst < placed_cap {
                        sorted_raw[dst].write((base_eid | (l as u32)) as u16);
                        counts[cell] = counts[cell].saturating_add(1);
                    }
                    placed += 1;
                }
            });

        // SAFETY: All `placed_cap` elements of `sorted_raw` were written above.
        let sorted_ids =
            unsafe { core::slice::from_raw_parts(sorted_raw.as_ptr() as *const u16, placed_cap) };

        Some(Self {
            sorted_ids,
            cell_start,
            congestion,
            win_ox,
            win_oz,
            inv_cell,
            hw,
        })
    }

    #[inline]
    fn sample_congestion(&self, x: f32, z: f32) -> f32 {
        let max_c = (self.hw as i32) - 1;
        let max_f = max_c as f32;
        let cx = (((x - self.win_ox) * self.inv_cell + 1.0).clamp(0.0, max_f) as i32)
            .clamp(0, max_c) as usize;
        let cz = (((z - self.win_oz) * self.inv_cell + 1.0).clamp(0.0, max_f) as i32)
            .clamp(0, max_c) as usize;
        (self.congestion[cz * self.hw + cx] as f32) * 0.25
    }

    #[inline]
    fn for_each_neighbor(&self, x: f32, z: f32, mut f: impl FnMut(u32)) {
        let max_c = (self.hw as i32) - 1;
        let max_f = max_c as f32;
        let cx =
            (((x - self.win_ox) * self.inv_cell + 1.0).clamp(0.0, max_f) as i32).clamp(0, max_c);
        let cz =
            (((z - self.win_oz) * self.inv_cell + 1.0).clamp(0.0, max_f) as i32).clamp(0, max_c);
        let x0 = (cx - 1).max(0) as usize;
        let x1 = (cx + 1).min(max_c) as usize;
        let z0 = (cz - 1).max(0) as usize;
        let z1 = (cz + 1).min(max_c) as usize;

        for gz in z0..=z1 {
            let s = self.cell_start[gz * self.hw + x0] as usize;
            let e = (self.cell_start[gz * self.hw + x1 + 1] as usize).min(self.sorted_ids.len());
            if s < e {
                for &id in &self.sorted_ids[s..e] {
                    f(id as u32);
                }
            }
        }
    }
}

#[inline(always)]
fn chunk_is_fast_crowd(hot: &HotAgentArrays, base: usize) -> bool {
    let r_and = hot.rich_slot[base]
        & hot.rich_slot[base + 1]
        & hot.rich_slot[base + 2]
        & hot.rich_slot[base + 3];
    if r_and != NO_RICH_SLOT {
        return false;
    }
    let ok0 =
        (hot.brain_nav[base] & 0x0F) == AI_BRAIN_CROWD_FSM || (hot.lod_meta[base] & 0x02) != 0;
    let ok1 = (hot.brain_nav[base + 1] & 0x0F) == AI_BRAIN_CROWD_FSM
        || (hot.lod_meta[base + 1] & 0x02) != 0;
    let ok2 = (hot.brain_nav[base + 2] & 0x0F) == AI_BRAIN_CROWD_FSM
        || (hot.lod_meta[base + 2] & 0x02) != 0;
    let ok3 = (hot.brain_nav[base + 3] & 0x0F) == AI_BRAIN_CROWD_FSM
        || (hot.lod_meta[base + 3] & 0x02) != 0;
    ok0 & ok1 & ok2 & ok3
}

#[inline]
fn has_any_context_orca(factions: &FactionRegistry, hot: &HotAgentArrays) -> bool {
    let mut found = false;
    factions
        .mask_ai_active
        .for_each_chunk4(|chunk_idx, lane_mask| {
            if found || chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            let base = chunk_idx << 2;
            if chunk_is_fast_crowd(hot, base) {
                return;
            }
            let mut m = lane_mask;
            while m != 0 {
                let l = m.trailing_zeros() as usize;
                m &= m - 1;
                let idx = base + l;
                if hot.state[idx] != AI_STATE_DEAD
                    && hot.lod_tier(idx) <= AI_LOD_REDUCED
                    && (hot.rich_slot[idx] != NO_RICH_SLOT
                        || hot.brain_kind(idx) != AI_BRAIN_CROWD_FSM)
                {
                    found = true;
                    return;
                }
            }
        });
    found
}

/// Evaluates 16-slot Context Steering + ORCA-lite avoidance + NavGrid wall repulsion
/// for `FULL`/`REDUCED` non-crowd agents while routing `CROWD`/`DORMANT`/`CROWD_FSM`
/// agents through an ultra-fast staggered `Chunk4` SIMD path.
#[allow(clippy::too_many_arguments)]
pub fn step_locomotion(
    factions: &FactionRegistry,
    aosoa: &mut AoSoAWorld,
    arena: &mut FrameBumpArena,
    entities: Option<&EntityRegistry>,
    hot: &mut HotAgentArrays,
    rich: &mut RichAgentPool,
    defs: &AgentDefTable,
    nav: Option<&mut NavWorld>,
    influence: &TacticalInfluenceMaps,
    budget: &AiBudgetConfig,
    focus_pos: [f32; 3],
    dt_step: f32,
    tick: u32,
    use_xy: bool,
    auto_integrate_positions: bool,
) {
    step_locomotion_with_hint(
        factions,
        aosoa,
        arena,
        entities,
        hot,
        rich,
        defs,
        nav,
        influence,
        budget,
        focus_pos,
        dt_step,
        tick,
        use_xy,
        auto_integrate_positions,
        None,
    );
}

/// Hint-accelerated variant of [`step_locomotion`] avoiding redundant `LocomotionNeighborIndex`
/// arena work when the scheduler already verified zero `FULL`/`REDUCED` Context+ORCA agents exist.
#[allow(clippy::too_many_arguments)]
pub fn step_locomotion_with_hint(
    factions: &FactionRegistry,
    aosoa: &mut AoSoAWorld,
    arena: &mut FrameBumpArena,
    entities: Option<&EntityRegistry>,
    hot: &mut HotAgentArrays,
    rich: &mut RichAgentPool,
    defs: &AgentDefTable,
    mut nav: Option<&mut NavWorld>,
    influence: &TacticalInfluenceMaps,
    budget: &AiBudgetConfig,
    focus_pos: [f32; 3],
    dt_step: f32,
    tick: u32,
    use_xy: bool,
    auto_integrate_positions: bool,
    has_context_orca_hint: Option<bool>,
) {
    if factions.mask_ai_active.is_empty() || !dt_step.is_finite() || dt_step <= 0.0 {
        return;
    }

    if let Some(n) = nav.as_deref_mut() {
        if n.tiled_enabled && n.tiles.seen_grid_hash != n.grid.grid_hash {
            n.tiles.sync_with_grid(&mut n.grid);
        } else if !n.tiled_enabled && rich.used_count() > 0 {
            let mut need_tiles = false;
            factions.mask_ai_active.for_each_entity(|eid| {
                if need_tiles {
                    return;
                }
                let idx = eid as usize;
                if hot.state[idx] != AI_STATE_DEAD
                    && hot.state[idx] != AI_STATE_IDLE
                    && hot.nav_slot(idx).is_none()
                    && (hot.rich_slot[idx] != NO_RICH_SLOT
                        || (hot.brain_kind(idx) != AI_BRAIN_CROWD_FSM
                            && hot.lod_tier(idx) < AI_LOD_CROWD))
                {
                    need_tiles = true;
                }
            });
            if need_tiles {
                n.tiled_enabled = true;
                n.tiles.sync_with_grid(&mut n.grid);
            }
        }
    }

    let orca_cap = budget.avoid_max_near;
    let need_neighbor_idx = orca_cap > 0
        && (has_context_orca_hint.unwrap_or_else(|| has_any_context_orca(factions, hot))
            || factions.mask_ai_active.len() <= orca_cap);

    let mark = arena.mark();
    let neighbor_idx = if need_neighbor_idx {
        let focus_2d = if use_xy {
            [focus_pos[0], focus_pos[1]]
        } else {
            [focus_pos[0], focus_pos[2]]
        };
        LocomotionNeighborIndex::build(arena, factions, aosoa, focus_2d, use_xy)
    } else {
        None
    };

    let (nav_view, nav_grid, nav_solver, mut nav_tiles, nav_agents) = match nav {
        Some(n) => {
            let grid = &n.grid;
            let solver = &n.solver;
            let tiles = &mut n.tiles;
            let agents = &n.agents;
            let view = NavFastView::from_parts(grid, solver);
            (view, Some(grid), Some(solver), Some(tiles), Some(agents))
        }
        None => (None, None, None, None, None),
    };
    let slot_dirs = if need_neighbor_idx {
        Some(context_slot_dirs())
    } else {
        None
    };

    let steer_lane = (tick & 3) as usize;
    let prev_steer_lane = (tick.wrapping_sub(1) & 3) as usize;
    let dt_v = ieee_simd4::splat(dt_step);
    let mut near_orca_evals = 0u32;

    factions
        .mask_ai_active
        .for_each_chunk4(|chunk_idx, lane_mask| {
            if chunk_idx >= WORLD_MAX_CHUNKS4 {
                return;
            }
            let base = chunk_idx << 2;

            if chunk_is_fast_crowd(hot, base) {
                step_crowd_chunk4(
                    chunk_idx,
                    base,
                    lane_mask,
                    steer_lane,
                    prev_steer_lane,
                    tick,
                    dt_step,
                    dt_v,
                    use_xy,
                    auto_integrate_positions,
                    aosoa,
                    entities,
                    hot,
                    defs,
                    nav_view.as_ref(),
                    nav_grid,
                    nav_solver,
                    nav_tiles.as_deref_mut(),
                    nav_agents,
                    neighbor_idx.as_ref(),
                );
                return;
            }

            // Mixed or rich/high-LOD chunk: evaluate per active lane cleanly
            let mut m = lane_mask;
            while m != 0 {
                let l = m.trailing_zeros() as usize;
                m &= m - 1;
                let a_idx = base + l;
                let agent_idx = a_idx as u32;
                let state = hot.state[a_idx];
                if state == AI_STATE_DEAD {
                    hot.set_desired_vel(a_idx, 0.0, 0.0);
                    aosoa.set_entity_velocity(agent_idx, [0.0; 3]);
                    continue;
                }

                let rslot = hot.rich_slot[a_idx];
                let lod = hot.lod_tier(a_idx);
                let has_phys_body = entities.is_some_and(|reg| reg.body_slot(agent_idx).is_some());
                let is_crowd_fast = rslot == NO_RICH_SLOT
                    && (hot.brain_kind(a_idx) == AI_BRAIN_CROWD_FSM || lod >= AI_LOD_CROWD);

                if is_crowd_fast {
                    if l == prev_steer_lane && auto_integrate_positions && !has_phys_body {
                        let t_c = &mut aosoa.transforms[chunk_idx];
                        t_c.prev_qx[l] = t_c.curr_qx[l];
                        t_c.prev_qy[l] = t_c.curr_qy[l];
                        t_c.prev_qz[l] = t_c.curr_qz[l];
                        t_c.prev_qw[l] = t_c.curr_qw[l];
                    }
                    if l == steer_lane
                        && (lod != AI_LOD_DORMANT || ((tick >> 2) & 3) as usize == (chunk_idx & 3))
                    {
                        steer_crowd_lane(
                            chunk_idx,
                            l,
                            a_idx,
                            state,
                            dt_step,
                            use_xy,
                            aosoa,
                            entities,
                            hot,
                            defs,
                            nav_view.as_ref(),
                            nav_grid,
                            nav_solver,
                            nav_tiles.as_deref_mut(),
                            nav_agents,
                            neighbor_idx.as_ref(),
                        );
                    }
                    if auto_integrate_positions && !has_phys_body {
                        integrate_crowd_lane(
                            chunk_idx,
                            l,
                            dt_step,
                            use_xy,
                            aosoa,
                            nav_view.as_ref(),
                        );
                    }
                    continue;
                }

                let def = defs.get(hot.archetype[a_idx]);
                let apos = aosoa.entity_position(agent_idx);
                let ax = apos[0];
                let az = if use_xy { apos[1] } else { apos[2] };

                let (goal_dir, raw_speed) = compute_goal_direction(
                    agent_idx,
                    a_idx,
                    state,
                    ax,
                    az,
                    def,
                    hot,
                    rich,
                    entities,
                    aosoa,
                    nav_view.as_ref(),
                    nav_grid,
                    nav_solver,
                    nav_tiles.as_deref_mut(),
                    neighbor_idx.as_ref(),
                    use_xy,
                );
                let desired_speed = raw_speed * nav_speed_scale(nav_agents, a_idx, def.move_speed);

                let (mut vx, mut vz) = if desired_speed <= 1.0e-4 {
                    (0.0f32, 0.0f32)
                } else if let Some(dirs) = slot_dirs
                    .as_ref()
                    .filter(|_| lod <= AI_LOD_REDUCED && near_orca_evals < orca_cap)
                {
                    near_orca_evals += 1;
                    let res = compute_context_and_orca_vel(
                        agent_idx,
                        a_idx,
                        ax,
                        az,
                        goal_dir,
                        desired_speed,
                        def.separation_radius,
                        dirs,
                        aosoa,
                        neighbor_idx.as_ref(),
                        nav_view.as_ref(),
                        influence,
                        rich.get(rslot),
                        use_xy,
                        dt_step,
                        tick,
                    );
                    let r_len2 = res.0 * res.0 + res.1 * res.1;
                    if r_len2 > 1.0e-6 {
                        if let Some(rm) = rich.get_mut(rslot) {
                            let inv = 1.0 / r_len2.sqrt();
                            rm.set_prev_ctx_dir(res.0 * inv, res.1 * inv);
                        }
                    }
                    res
                } else {
                    (goal_dir[0] * desired_speed, goal_dir[1] * desired_speed)
                };

                hot.set_desired_vel(a_idx, vx, vz);

                aosoa.motion[chunk_idx].vel_x[l] = vx;
                if use_xy {
                    aosoa.motion[chunk_idx].vel_y[l] = vz;
                } else {
                    aosoa.motion[chunk_idx].vel_z[l] = vz;
                }

                let face_vec = if state == AI_STATE_ATTACK {
                    if let Some((tp, _)) =
                        agent_known_target_pos(a_idx, hot, rich.get(rslot), entities, aosoa)
                    {
                        let dx = tp[0] - ax;
                        let dz = (if use_xy { tp[1] } else { tp[2] }) - az;
                        let d2 = dx * dx + dz * dz;
                        if d2 > 1.0e-6 {
                            let inv = 1.0 / d2.sqrt();
                            [dx * inv, dz * inv]
                        } else {
                            [vx, vz]
                        }
                    } else {
                        [vx, vz]
                    }
                } else {
                    [vx, vz]
                };

                let f_sq = face_vec[0] * face_vec[0] + face_vec[1] * face_vec[1];
                if f_sq > 1.0e-4 {
                    let inv = 1.0 / f_sq.sqrt();
                    let fx = face_vec[0] * inv;
                    let fz = face_vec[1] * inv;
                    let q = if use_xy {
                        let ang = fz.atan2(fx);
                        let (c_h, s_h) = det_cos_sin(0.5 * ang);
                        [0.0, 0.0, s_h, c_h]
                    } else {
                        let yaw = (-fx).atan2(-fz);
                        let (c_h, s_h) = det_cos_sin(0.5 * yaw);
                        [0.0, s_h, 0.0, c_h]
                    };
                    aosoa.transforms[chunk_idx].curr_qx[l] = q[0];
                    aosoa.transforms[chunk_idx].curr_qy[l] = q[1];
                    aosoa.transforms[chunk_idx].curr_qz[l] = q[2];
                    aosoa.transforms[chunk_idx].curr_qw[l] = q[3];
                }

                let mut disp_sq = vx * vx * dt_step * dt_step + vz * vz * dt_step * dt_step;
                if auto_integrate_positions && !has_phys_body {
                    let pre_x = aosoa.bounds[chunk_idx].curr_px[l];
                    let pre_z = if use_xy {
                        aosoa.bounds[chunk_idx].curr_py[l]
                    } else {
                        aosoa.bounds[chunk_idx].curr_pz[l]
                    };
                    integrate_agent_with_wall_slide(
                        aosoa, agent_idx, vx, vz, dt_step, nav_grid, use_xy,
                    );
                    let post_x = aosoa.bounds[chunk_idx].curr_px[l];
                    let post_z = if use_xy {
                        aosoa.bounds[chunk_idx].curr_py[l]
                    } else {
                        aosoa.bounds[chunk_idx].curr_pz[l]
                    };
                    let ddx = post_x - pre_x;
                    let ddz = post_z - pre_z;
                    disp_sq = ddx * ddx + ddz * ddz;
                } else if has_phys_body {
                    let t_c = &aosoa.transforms[chunk_idx];
                    let b_c = &aosoa.bounds[chunk_idx];
                    let ddx = b_c.curr_px[l] - t_c.prev_px[l];
                    let ddz = if use_xy {
                        b_c.curr_py[l] - t_c.prev_py[l]
                    } else {
                        b_c.curr_pz[l] - t_c.prev_pz[l]
                    };
                    disp_sq = ddx * ddx + ddz * ddz;
                }

                if rslot != NO_RICH_SLOT && desired_speed > 0.1 {
                    let min_step_disp = desired_speed * dt_step * 0.22;
                    if let Some(r) = rich.get_mut(rslot) {
                        if disp_sq < min_step_disp * min_step_disp {
                            r.stuck_ticks = r.stuck_ticks.saturating_add(1);
                            if r.stuck_ticks >= 4 {
                                let sign = if (agent_idx & 1) == 0 {
                                    1.0f32
                                } else {
                                    -1.0f32
                                };
                                let perp_x = -goal_dir[1] * sign;
                                let perp_z = goal_dir[0] * sign;
                                vx = (goal_dir[0] * 0.55 + perp_x * 0.78) * desired_speed * 0.9;
                                vz = (goal_dir[1] * 0.55 + perp_z * 0.78) * desired_speed * 0.9;
                                hot.set_desired_vel(a_idx, vx, vz);
                                aosoa.motion[chunk_idx].vel_x[l] = vx;
                                if use_xy {
                                    aosoa.motion[chunk_idx].vel_y[l] = vz;
                                } else {
                                    aosoa.motion[chunk_idx].vel_z[l] = vz;
                                }
                                r.set_prev_ctx_dir(perp_x, perp_z);
                            }
                        } else {
                            r.stuck_ticks = 0;
                        }
                    }
                }
            }
        });

    arena.rewind(mark);
}

#[inline(always)]
fn nav_speed_scale(
    nav_agents: Option<&[NavChunk4; WORLD_MAX_CHUNKS4]>,
    agent_idx: usize,
    base_speed: f32,
) -> f32 {
    let Some(chunks) = nav_agents else {
        return 1.0;
    };
    let c = chunks[agent_idx >> 2];
    let l = agent_idx & 3;
    if !c.is_enabled(l) || c.speed_q[l] == 0 || base_speed <= 1.0e-4 {
        return 1.0;
    }
    (c.speed(l) / base_speed).clamp(0.70, 1.35)
}

#[allow(clippy::too_many_arguments)]
#[inline]
fn steer_crowd_lane(
    chunk_idx: usize,
    lane: usize,
    a_idx: usize,
    state: u8,
    dt_step: f32,
    use_xy: bool,
    aosoa: &mut AoSoAWorld,
    entities: Option<&EntityRegistry>,
    hot: &mut HotAgentArrays,
    defs: &AgentDefTable,
    nav_view: Option<&NavFastView<'_>>,
    nav_grid: Option<&NavGrid>,
    nav_solver: Option<&NavFieldSolver>,
    nav_tiles: Option<&mut crate::nav::tiles::NavTileCache>,
    nav_agents: Option<&[NavChunk4; WORLD_MAX_CHUNKS4]>,
    neighbor_idx: Option<&LocomotionNeighborIndex<'_>>,
) {
    let b = &aosoa.bounds[chunk_idx];
    let ax = b.curr_px[lane];
    let az = if use_xy {
        b.curr_py[lane]
    } else {
        b.curr_pz[lane]
    };

    let def = *defs.get(hot.archetype[a_idx]);
    let spd_scale = nav_speed_scale(nav_agents, a_idx, def.move_speed);
    let spd = def.move_speed * spd_scale;
    let tiled_goal = hot.tiled_goal(a_idx);
    let nav_slot = hot.nav_slot(a_idx);

    let mut face_override: Option<[f32; 2]> = None;
    let (vx, vz) = match state {
        AI_STATE_IDLE | AI_STATE_DEAD => (0.0f32, 0.0f32),
        AI_STATE_PATROL => {
            let mut got = None;
            if let (Some(gid), Some(g), Some(sol), Some(tiles)) =
                (tiled_goal, nav_grid, nav_solver, nav_tiles)
            {
                if let Some((code, dir)) =
                    tiles.sample_goal_id_flow_synced(gid as u64, ax, az, g, &sol.lut_x, &sol.lut_z)
                {
                    if code != NAV_WALL && code != NAV_UNREACHED && code != NAV_AT_GOAL {
                        got = Some((dir[0] * spd * 0.65, dir[1] * spd * 0.65));
                    }
                }
            }
            if let Some(v) = got {
                v
            } else if let (Some(nv), Some(slot)) = (nav_view, nav_slot) {
                if let Some((_, dir)) = nv.sample_bilinear_dir(slot as usize, ax, az, neighbor_idx)
                {
                    (dir[0] * spd * 0.65, dir[1] * spd * 0.65)
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            }
        }
        AI_STATE_INVESTIGATE => {
            let mut got = None;
            if let (Some(gid), Some(g), Some(sol), Some(tiles)) =
                (tiled_goal, nav_grid, nav_solver, nav_tiles)
            {
                if let Some((code, dir)) =
                    tiles.sample_goal_id_flow_synced(gid as u64, ax, az, g, &sol.lut_x, &sol.lut_z)
                {
                    if code != NAV_WALL && code != NAV_UNREACHED && code != NAV_AT_GOAL {
                        got = Some((dir[0] * spd * 0.55, dir[1] * spd * 0.55));
                    }
                }
            }
            if let Some(v) = got {
                v
            } else if let (Some(nv), Some(slot)) = (nav_view, nav_slot) {
                if let Some((_, dir)) = nv.sample_bilinear_dir(slot as usize, ax, az, neighbor_idx)
                {
                    (dir[0] * spd * 0.55, dir[1] * spd * 0.55)
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            }
        }
        AI_STATE_CHASE => {
            let live_tp = resolve_live_idx(hot.target_handle[a_idx], entities, aosoa).map(|ti| {
                let tc = ti as usize >> 2;
                let tl = ti as usize & 3;
                let tb = &aosoa.bounds[tc];
                let tx = tb.curr_px[tl];
                let tz = if use_xy {
                    tb.curr_py[tl]
                } else {
                    tb.curr_pz[tl]
                };
                [tx, tz]
            });
            let mut got = None;
            if let (Some(gid), Some(g), Some(sol), Some(tiles)) =
                (tiled_goal, nav_grid, nav_solver, nav_tiles)
            {
                let goal_near_target = live_tp.is_none_or(|[tx, tz]| {
                    tiles.find_goal_world(gid as u64).is_some_and(|gw| {
                        let dx = gw[0] - tx;
                        let dz = gw[1] - tz;
                        dx * dx + dz * dz <= 16.0
                    })
                });
                if goal_near_target {
                    if let Some((code, dir)) = tiles
                        .sample_goal_id_flow_synced(gid as u64, ax, az, g, &sol.lut_x, &sol.lut_z)
                    {
                        if code < 8 {
                            got = Some((dir[0] * spd, dir[1] * spd));
                        }
                    }
                }
            }
            if got.is_none() {
                if let (Some(nv), Some(slot)) = (nav_view, nav_slot) {
                    let s = slot as usize;
                    let slot_matches_target = live_tp.is_none_or(|[tx, tz]| {
                        let gc = nv.goal_center[s];
                        let dx = gc[0] - tx;
                        let dz = gc[1] - tz;
                        dx * dx + dz * dz <= 16.0
                    });
                    if slot_matches_target {
                        if let Some((code, dir)) = nv.sample_bilinear_dir(s, ax, az, neighbor_idx) {
                            if code < 8 {
                                got = Some((dir[0] * spd, dir[1] * spd));
                            }
                        }
                    }
                }
            }
            if let Some(v) = got {
                v
            } else if let Some([tx, tz]) = live_tp {
                let dx = tx - ax;
                let dz = tz - az;
                let d2 = dx * dx + dz * dz;
                if d2 > 0.09 {
                    let inv = 1.0 / d2.sqrt();
                    (dx * inv * spd, dz * inv * spd)
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            }
        }
        AI_STATE_ATTACK => {
            if let Some(ti) = resolve_live_idx(hot.target_handle[a_idx], entities, aosoa) {
                let tc = ti as usize >> 2;
                let tl = ti as usize & 3;
                let tb = &aosoa.bounds[tc];
                let tx = tb.curr_px[tl];
                let tz = if use_xy {
                    tb.curr_py[tl]
                } else {
                    tb.curr_pz[tl]
                };
                let dx = tx - ax;
                let dz = tz - az;
                let d2 = dx * dx + dz * dz;
                if d2 > 1.0e-8 {
                    let dist = d2.sqrt();
                    let inv = 1.0 / dist;
                    let nx = dx * inv;
                    let nz = dz * inv;
                    face_override = Some([nx, nz]);
                    if dist > def.preferred_range * 1.15 {
                        (nx * spd * 0.7, nz * spd * 0.7)
                    } else if dist < def.preferred_range * 0.65 && def.preferred_range > 2.5 {
                        (-nx * spd * 0.6, -nz * spd * 0.6)
                    } else if def.strafe_weight > 0.05 {
                        let sign = if (a_idx & 1) == 0 { 1.0 } else { -1.0 };
                        (
                            -nz * sign * spd * 0.4 * def.strafe_weight,
                            nx * sign * spd * 0.4 * def.strafe_weight,
                        )
                    } else {
                        (0.0, 0.0)
                    }
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            }
        }
        AI_STATE_FLEE => {
            if let Some(ti) = resolve_live_idx(hot.target_handle[a_idx], entities, aosoa) {
                let tc = ti as usize >> 2;
                let tl = ti as usize & 3;
                let tb = &aosoa.bounds[tc];
                let tx = tb.curr_px[tl];
                let tz = if use_xy {
                    tb.curr_py[tl]
                } else {
                    tb.curr_pz[tl]
                };
                let dx = ax - tx;
                let dz = az - tz;
                let d2 = dx * dx + dz * dz;
                if d2 > 1.0e-6 {
                    let inv = 1.0 / d2.sqrt();
                    (dx * inv * spd, dz * inv * spd)
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            }
        }
        _ => (0.0, 0.0),
    };

    let prev_des = hot.desired_vel(a_idx);
    hot.set_desired_vel(a_idx, vx, vz);

    let mut out_vx = vx;
    let mut out_vz = vz;
    if state != AI_STATE_DEAD && state != AI_STATE_IDLE {
        if let Some(nidx) = neighbor_idx {
            let sep_r = (def.separation_radius * 1.35).clamp(0.6, 3.0);
            let sep_r2 = sep_r * sep_r;
            let mut rep_x = 0.0f32;
            let mut rep_z = 0.0f32;
            let mut nb_cnt = 0u32;
            let self_id = a_idx as u32;
            nidx.for_each_neighbor(ax, az, |nb_idx| {
                if nb_idx == self_id || nb_cnt >= 8 {
                    return;
                }
                let np = aosoa.entity_position(nb_idx);
                let nx = np[0];
                let nz = if use_xy { np[1] } else { np[2] };
                let dx = ax - nx;
                let dz = az - nz;
                let d2 = dx * dx + dz * dz;
                if d2 > 1.0e-6 && d2 < sep_r2 {
                    let d = d2.sqrt();
                    let w = ((sep_r - d) / sep_r) * spd * 0.55 / d;
                    rep_x += dx * w;
                    rep_z += dz * w;
                    nb_cnt += 1;
                }
            });
            if nb_cnt > 0 {
                let rep_sq = rep_x * rep_x + rep_z * rep_z;
                let max_rep = spd * 0.55;
                if rep_sq > max_rep * max_rep {
                    let s = max_rep / rep_sq.sqrt();
                    rep_x *= s;
                    rep_z *= s;
                }
                let check_t = dt_step.max(0.05);
                if nav_view
                    .is_none_or(|nv| nv.is_passable(ax + rep_x * check_t, az + rep_z * check_t))
                {
                    out_vx += rep_x;
                    out_vz += rep_z;
                }
            }
        } else if nav_agents.is_some_and(|na| na[chunk_idx].is_enabled(lane)) {
            // Preserve wall-safe near-field `nav_separation_simd` impulse instead of wiping it!
            let m_ro = &aosoa.motion[chunk_idx];
            let cur_mvz = if use_xy {
                m_ro.vel_y[lane]
            } else {
                m_ro.vel_z[lane]
            };
            let max_sep = spd * 0.5;
            let sx = (m_ro.vel_x[lane] - prev_des[0]).clamp(-max_sep, max_sep);
            let sz = (cur_mvz - prev_des[1]).clamp(-max_sep, max_sep);
            let check_t = dt_step.max(0.05);
            if (sx * sx + sz * sz) > 1.0e-4
                && nav_view.is_none_or(|nv| nv.is_passable(ax + sx * check_t, az + sz * check_t))
            {
                out_vx += sx;
                out_vz += sz;
            }
        }
        let max_tot = (spd * 1.25).max(spd);
        let tot_sq = out_vx * out_vx + out_vz * out_vz;
        if tot_sq > max_tot * max_tot && tot_sq > 1.0e-6 {
            let s = max_tot / tot_sq.sqrt();
            out_vx *= s;
            out_vz *= s;
        }
    }

    let m = &mut aosoa.motion[chunk_idx];
    m.vel_x[lane] = out_vx;
    if use_xy {
        m.vel_y[lane] = out_vz;
    } else {
        m.vel_z[lane] = out_vz;
    }

    let q_opt = if let Some([fx, fz]) = face_override {
        Some(unit_dir_to_quat(fx, fz, use_xy))
    } else {
        let v_sq = out_vx * out_vx + out_vz * out_vz;
        if v_sq > 1.0e-4 {
            let inv = 1.0 / v_sq.sqrt();
            Some(unit_dir_to_quat(out_vx * inv, out_vz * inv, use_xy))
        } else {
            None
        }
    };
    if let Some(q) = q_opt {
        let t = &mut aosoa.transforms[chunk_idx];
        t.prev_qx[lane] = t.curr_qx[lane];
        t.prev_qy[lane] = t.curr_qy[lane];
        t.prev_qz[lane] = t.curr_qz[lane];
        t.prev_qw[lane] = t.curr_qw[lane];
        t.curr_qx[lane] = q[0];
        t.curr_qy[lane] = q[1];
        t.curr_qz[lane] = q[2];
        t.curr_qw[lane] = q[3];
    }
}

#[inline(always)]
fn integrate_crowd_lane(
    chunk_idx: usize,
    lane: usize,
    dt_step: f32,
    use_xy: bool,
    aosoa: &mut AoSoAWorld,
    nav_view: Option<&NavFastView<'_>>,
) {
    let b = &mut aosoa.bounds[chunk_idx];
    let t = &mut aosoa.transforms[chunk_idx];
    let mut px = b.curr_px[lane];
    let py = b.curr_py[lane];
    let pz = b.curr_pz[lane];
    t.prev_px[lane] = px;
    t.prev_py[lane] = py;
    t.prev_pz[lane] = pz;

    let mut cur_z = if use_xy { py } else { pz };
    if let Some(nv) = nav_view {
        if nv.is_in_wall(px, cur_z) {
            let dep = nv.depenetrate(px, cur_z);
            px = dep[0];
            cur_z = dep[1];
            b.curr_px[lane] = px;
            if use_xy {
                b.curr_py[lane] = cur_z;
            } else {
                b.curr_pz[lane] = cur_z;
            }
        }
    }

    let m = &aosoa.motion[chunk_idx];
    let vx = m.vel_x[lane];
    let vz = if use_xy { m.vel_y[lane] } else { m.vel_z[lane] };
    if vx == 0.0 && vz == 0.0 {
        return;
    }

    let mut nx = px + vx * dt_step;
    let mut nz = cur_z + vz * dt_step;
    if let Some(nv) = nav_view {
        if !nv.is_passable(nx, nz) {
            if nv.is_passable(nx, cur_z) {
                nz = cur_z;
            } else if nv.is_passable(px, nz) {
                nx = px;
            } else {
                nx = px;
                nz = cur_z;
            }
        }
    }
    b.curr_px[lane] = nx;
    if use_xy {
        b.curr_py[lane] = nz;
    } else {
        b.curr_pz[lane] = nz;
    }
}

#[allow(clippy::too_many_arguments)]
#[inline]
fn step_crowd_chunk4(
    chunk_idx: usize,
    base: usize,
    lane_mask: u8,
    steer_lane: usize,
    prev_steer_lane: usize,
    tick: u32,
    dt_step: f32,
    dt_v: ieee_simd4::F32x4,
    use_xy: bool,
    auto_integrate_positions: bool,
    aosoa: &mut AoSoAWorld,
    entities: Option<&EntityRegistry>,
    hot: &mut HotAgentArrays,
    defs: &AgentDefTable,
    nav_view: Option<&NavFastView<'_>>,
    nav_grid: Option<&NavGrid>,
    nav_solver: Option<&NavFieldSolver>,
    nav_tiles: Option<&mut crate::nav::tiles::NavTileCache>,
    nav_agents: Option<&[NavChunk4; WORLD_MAX_CHUNKS4]>,
    neighbor_idx: Option<&LocomotionNeighborIndex<'_>>,
) {
    // 1. Dead-lane velocity clear (4-byte branchless guard)
    let dead0 = hot.state[base] == AI_STATE_DEAD;
    let dead1 = hot.state[base + 1] == AI_STATE_DEAD;
    let dead2 = hot.state[base + 2] == AI_STATE_DEAD;
    let dead3 = hot.state[base + 3] == AI_STATE_DEAD;
    if dead0 | dead1 | dead2 | dead3 {
        let mut m = lane_mask;
        while m != 0 {
            let l = m.trailing_zeros() as usize;
            m &= m - 1;
            if hot.state[base + l] == AI_STATE_DEAD {
                hot.set_desired_vel(base + l, 0.0, 0.0);
                let mc = &mut aosoa.motion[chunk_idx];
                mc.vel_x[l] = 0.0;
                mc.vel_y[l] = 0.0;
                mc.vel_z[l] = 0.0;
            }
        }
    }

    // 2. Sync previous tick's steered quaternion `curr -> prev` before next steer
    let prev_has_body =
        entities.is_some_and(|reg| reg.body_slot((base + prev_steer_lane) as u32).is_some());
    if auto_integrate_positions && !prev_has_body && ((lane_mask >> prev_steer_lane) & 1) != 0 {
        let t = &mut aosoa.transforms[chunk_idx];
        t.prev_qx[prev_steer_lane] = t.curr_qx[prev_steer_lane];
        t.prev_qy[prev_steer_lane] = t.curr_qy[prev_steer_lane];
        t.prev_qz[prev_steer_lane] = t.curr_qz[prev_steer_lane];
        t.prev_qw[prev_steer_lane] = t.curr_qw[prev_steer_lane];
    }

    // 3. Staggered steering: 1 lane / tick (15 Hz for CROWD, 3.75 Hz for DORMANT)
    if ((lane_mask >> steer_lane) & 1) != 0 {
        let a_idx = base + steer_lane;
        let state = hot.state[a_idx];
        if state != AI_STATE_DEAD {
            let lod = hot.lod_tier(a_idx);
            if lod != AI_LOD_DORMANT || ((tick >> 2) & 3) as usize == (chunk_idx & 3) {
                steer_crowd_lane(
                    chunk_idx,
                    steer_lane,
                    a_idx,
                    state,
                    dt_step,
                    use_xy,
                    aosoa,
                    entities,
                    hot,
                    defs,
                    nav_view,
                    nav_grid,
                    nav_solver,
                    nav_tiles,
                    nav_agents,
                    neighbor_idx,
                );
            }
        }
    }

    if !auto_integrate_positions {
        return;
    }

    let any_phys_body = if let Some(reg) = entities {
        let mut bm = lane_mask;
        let mut any = false;
        while bm != 0 {
            let l = bm.trailing_zeros() as usize;
            bm &= bm - 1;
            if reg.body_slot((base + l) as u32).is_some() {
                any = true;
                break;
            }
        }
        any
    } else {
        false
    };

    // 4. Strict IEEE-754 Chunk4 SIMD position integration + NavGrid depenetration & wall-slide guard
    if lane_mask == 0b1111 && !any_phys_body {
        if let Some(nv) = nav_view {
            let b = &mut aosoa.bounds[chunk_idx];
            for l in 0..4 {
                let px = b.curr_px[l];
                let cz = if use_xy { b.curr_py[l] } else { b.curr_pz[l] };
                if nv.is_in_wall(px, cz) {
                    let dep = nv.depenetrate(px, cz);
                    b.curr_px[l] = dep[0];
                    if use_xy {
                        b.curr_py[l] = dep[1];
                    } else {
                        b.curr_pz[l] = dep[1];
                    }
                }
            }
        }
        let b = &mut aosoa.bounds[chunk_idx];
        let t = &mut aosoa.transforms[chunk_idx];
        let m = &aosoa.motion[chunk_idx];

        let px = ieee_simd4::load(&b.curr_px);
        let py = ieee_simd4::load(&b.curr_py);
        let pz = ieee_simd4::load(&b.curr_pz);
        ieee_simd4::store(&mut t.prev_px, px);
        ieee_simd4::store(&mut t.prev_py, py);
        ieee_simd4::store(&mut t.prev_pz, pz);

        let vx = ieee_simd4::load(&m.vel_x);
        let vz = if use_xy {
            ieee_simd4::load(&m.vel_y)
        } else {
            ieee_simd4::load(&m.vel_z)
        };
        let moving_mask = ieee_simd4::nonzero_mask_2d(vx, vz);
        if moving_mask == 0 {
            return;
        }

        let nx_v = ieee_simd4::add(px, ieee_simd4::mul(vx, dt_v));
        let nz_v = ieee_simd4::add(pz, ieee_simd4::mul(vz, dt_v));
        let mut nx_a = [0.0f32; 4];
        let mut nz_a = [0.0f32; 4];
        ieee_simd4::store(&mut nx_a, nx_v);
        ieee_simd4::store(&mut nz_a, nz_v);

        if let Some(nv) = nav_view {
            let cur_z_arr = if use_xy { &b.curr_py } else { &b.curr_pz };
            let mut mm = moving_mask;
            while mm != 0 {
                let l = mm.trailing_zeros() as usize;
                mm &= mm - 1;
                if !nv.is_passable(nx_a[l], nz_a[l]) {
                    let old_x = b.curr_px[l];
                    let old_z = cur_z_arr[l];
                    if nv.is_passable(nx_a[l], old_z) {
                        nz_a[l] = old_z;
                    } else if nv.is_passable(old_x, nz_a[l]) {
                        nx_a[l] = old_x;
                    } else {
                        nx_a[l] = old_x;
                        nz_a[l] = old_z;
                    }
                }
            }
        }

        b.curr_px = nx_a;
        if use_xy {
            b.curr_py = nz_a;
        } else {
            b.curr_pz = nz_a;
        }
    } else {
        let mut m = lane_mask;
        while m != 0 {
            let l = m.trailing_zeros() as usize;
            m &= m - 1;
            if entities.is_none_or(|reg| reg.body_slot((base + l) as u32).is_none()) {
                integrate_crowd_lane(chunk_idx, l, dt_step, use_xy, aosoa, nav_view);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn sample_nav_slot_dir(
    nav_view: Option<&NavFastView<'_>>,
    nav_slot: Option<u8>,
    ax: f32,
    az: f32,
    congestion_idx: Option<&LocomotionNeighborIndex<'_>>,
) -> Option<[f32; 2]> {
    let (v, slot) = (nav_view?, nav_slot?);
    let s = slot as usize;
    if let Some((code, dir)) = v.sample_bilinear_dir(s, ax, az, congestion_idx) {
        if code != NAV_WALL && code != NAV_UNREACHED && code != NAV_AT_GOAL {
            return Some(dir);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn follow_astar_or_direct(
    target_pt: [f32; 3],
    ax: f32,
    az: f32,
    speed: f32,
    rslot: u16,
    rich: &mut RichAgentPool,
    nav_view: Option<&NavFastView<'_>>,
    nav_grid: Option<&crate::nav::grid::NavGrid>,
    nav_solver: Option<&crate::nav::field::NavFieldSolver>,
    mut nav_tiles: Option<&mut crate::nav::tiles::NavTileCache>,
    neighbor_idx: Option<&LocomotionNeighborIndex<'_>>,
    nav_slot: Option<u8>,
    tiled_goal: Option<u8>,
    allow_nav_slot: bool,
    goal_tag: u64,
    use_xy: bool,
) -> ([f32; 2], f32) {
    let tz = if use_xy { target_pt[1] } else { target_pt[2] };
    let tx = target_pt[0];

    if let Some(r) = rich.get_mut(rslot) {
        let hash_matches = nav_grid.is_none_or(|g| r.cached_grid_hash == g.grid_hash);
        if hash_matches
            && r.astar_state == ASTAR_STATUS_READY
            && r.astar_wp_cursor < r.astar_wp_count
        {
            while (r.astar_wp_cursor as usize) < (r.astar_wp_count as usize) {
                let wp = r.astar_waypoints[r.astar_wp_cursor as usize];
                let wdx = wp[0] - ax;
                let wdz = wp[1] - az;
                let d2 = wdx * wdx + wdz * wdz;
                if d2 <= 0.64 && (r.astar_wp_cursor + 1) < r.astar_wp_count {
                    r.astar_wp_cursor += 1;
                    continue;
                }
                if d2 > 1.0e-6 {
                    let inv = 1.0 / d2.sqrt();
                    return ([wdx * inv, wdz * inv], speed);
                }
                break;
            }
        }
    }

    if allow_nav_slot {
        if let (Some(gid), Some(g), Some(sol), Some(tiles)) =
            (tiled_goal, nav_grid, nav_solver, nav_tiles.as_deref_mut())
        {
            let matches_goal = tiles.find_goal_world(gid as u64).is_some_and(|gw| {
                let dx = gw[0] - tx;
                let dz = gw[1] - tz;
                dx * dx + dz * dz <= 12.25
            });
            if matches_goal {
                if let Some((code, dir)) =
                    tiles.sample_goal_id_flow_synced(gid as u64, ax, az, g, &sol.lut_x, &sol.lut_z)
                {
                    if code < 8 && (dir[0] != 0.0 || dir[1] != 0.0) {
                        return (dir, speed);
                    }
                }
            }
        }
        if let (Some(nv), Some(slot)) = (nav_view, nav_slot) {
            let s = slot as usize;
            let gc = nv.goal_center[s];
            let gdx = gc[0] - tx;
            let gdz = gc[1] - tz;
            let astar_pending = rich
                .get(rslot)
                .is_some_and(|r| r.astar_state == super::blackboard::ASTAR_STATUS_PENDING);
            if !astar_pending && (gdx * gdx + gdz * gdz) <= 12.25 {
                if let Some(dir) = sample_nav_slot_dir(nav_view, nav_slot, ax, az, neighbor_idx) {
                    return (dir, speed);
                }
            }
        }
    }

    if let (Some(g), Some(sol), Some(tiles)) = (nav_grid, nav_solver, nav_tiles) {
        if tiles.sector_count > 0 && !g.grid_line_of_sight(ax, az, tx, tz) {
            if let Some(key) = crate::nav::tiles::GoalKey::from_world(goal_tag, tx, tz, g) {
                let (code, dir) =
                    tiles.sample_goal_flow_synced(key, ax, az, g, &sol.lut_x, &sol.lut_z);
                if code == NAV_UNREACHED {
                    return ([0.0, 0.0], 0.0);
                }
                if dir[0] != 0.0 || dir[1] != 0.0 {
                    return (dir, speed);
                }
            }
        }
    }

    let dx = tx - ax;
    let dz = tz - az;
    let d2 = dx * dx + dz * dz;
    if d2 > 0.09 {
        let inv = 1.0 / d2.sqrt();
        ([dx * inv, dz * inv], speed)
    } else {
        ([0.0, 0.0], 0.0)
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_goal_direction(
    agent_idx: u32,
    a_idx: usize,
    state: u8,
    ax: f32,
    az: f32,
    def: &super::archetype::AgentDef,
    hot: &HotAgentArrays,
    rich: &mut RichAgentPool,
    entities: Option<&EntityRegistry>,
    aosoa: &AoSoAWorld,
    nav_view: Option<&NavFastView<'_>>,
    nav_grid: Option<&crate::nav::grid::NavGrid>,
    nav_solver: Option<&crate::nav::field::NavFieldSolver>,
    nav_tiles: Option<&mut crate::nav::tiles::NavTileCache>,
    neighbor_idx: Option<&LocomotionNeighborIndex<'_>>,
    use_xy: bool,
) -> ([f32; 2], f32) {
    let rslot = hot.rich_slot[a_idx];
    let speed = def.move_speed;
    let nav_slot = hot.nav_slot(a_idx);
    let tiled_goal = hot.tiled_goal(a_idx);
    let target_tag = if hot.target_handle[a_idx] != GAME_NONE_ENTITY {
        0x4000_0000_0000_0000u64 | (hot.target_handle[a_idx] as u64)
    } else {
        0x8000_0000_0000_0000u64 | (agent_idx as u64)
    };
    let tactical_tag = 0xC000_0000_0000_0000u64 | (agent_idx as u64);

    match state {
        AI_STATE_IDLE => ([0.0, 0.0], 0.0),
        AI_STATE_PATROL => {
            if let (Some(gid), Some(g), Some(sol), Some(tiles)) =
                (tiled_goal, nav_grid, nav_solver, nav_tiles)
            {
                if let Some((code, dir)) =
                    tiles.sample_goal_id_flow_synced(gid as u64, ax, az, g, &sol.lut_x, &sol.lut_z)
                {
                    if code != NAV_WALL && code != NAV_UNREACHED && code != NAV_AT_GOAL {
                        return (dir, speed * 0.65);
                    }
                }
            }
            if let Some(dir) = sample_nav_slot_dir(nav_view, nav_slot, ax, az, neighbor_idx) {
                (dir, speed * 0.65)
            } else {
                ([0.0, 0.0], 0.0)
            }
        }
        AI_STATE_RETURN_HOME => {
            if let Some(r) = rich.get(rslot) {
                if (r.mem_flags & RICH_MEM_HOME_VALID) != 0 {
                    let hpos = r.home_pos;
                    return follow_astar_or_direct(
                        hpos,
                        ax,
                        az,
                        speed,
                        rslot,
                        rich,
                        nav_view,
                        nav_grid,
                        nav_solver,
                        nav_tiles,
                        neighbor_idx,
                        nav_slot,
                        tiled_goal,
                        false,
                        tactical_tag,
                        use_xy,
                    );
                }
            }
            ([0.0, 0.0], 0.0)
        }
        AI_STATE_INVESTIGATE => {
            let pt = rich.get(rslot).and_then(|r| {
                if (r.mem_flags & RICH_MEM_NOISE_VALID) != 0 {
                    Some(r.noise_pos)
                } else if (r.mem_flags & RICH_MEM_LKP_VALID) != 0 {
                    Some(r.lkp_pos)
                } else {
                    None
                }
            });
            if let Some(tp) = pt {
                follow_astar_or_direct(
                    tp,
                    ax,
                    az,
                    speed,
                    rslot,
                    rich,
                    nav_view,
                    nav_grid,
                    nav_solver,
                    nav_tiles,
                    neighbor_idx,
                    nav_slot,
                    tiled_goal,
                    true,
                    target_tag,
                    use_xy,
                )
            } else {
                ([0.0, 0.0], 0.0)
            }
        }
        AI_STATE_COVER | AI_STATE_FLANK => {
            let tac_pt = rich.get(rslot).and_then(|r| {
                if (r.mem_flags & RICH_MEM_TACTICAL_VALID) != 0 {
                    Some(r.tactical_pos)
                } else {
                    None
                }
            });
            if let Some(tp) = tac_pt {
                return follow_astar_or_direct(
                    tp,
                    ax,
                    az,
                    speed,
                    rslot,
                    rich,
                    nav_view,
                    nav_grid,
                    nav_solver,
                    nav_tiles,
                    neighbor_idx,
                    nav_slot,
                    tiled_goal,
                    false,
                    tactical_tag,
                    use_xy,
                );
            }
            if let Some((tp, _)) =
                agent_known_target_pos(a_idx, hot, rich.get(rslot), entities, aosoa)
            {
                follow_astar_or_direct(
                    tp,
                    ax,
                    az,
                    speed,
                    rslot,
                    rich,
                    nav_view,
                    nav_grid,
                    nav_solver,
                    nav_tiles,
                    neighbor_idx,
                    nav_slot,
                    tiled_goal,
                    false,
                    target_tag,
                    use_xy,
                )
            } else {
                ([0.0, 0.0], 0.0)
            }
        }
        AI_STATE_FLEE => {
            let tac_pt = rich.get(rslot).and_then(|r| {
                if (r.mem_flags & RICH_MEM_TACTICAL_VALID) != 0 {
                    Some(r.tactical_pos)
                } else {
                    None
                }
            });
            if let Some(tp) = tac_pt {
                return follow_astar_or_direct(
                    tp,
                    ax,
                    az,
                    speed,
                    rslot,
                    rich,
                    nav_view,
                    nav_grid,
                    nav_solver,
                    nav_tiles,
                    neighbor_idx,
                    nav_slot,
                    tiled_goal,
                    false,
                    tactical_tag,
                    use_xy,
                );
            }
            if let Some((tp, _)) =
                agent_known_target_pos(a_idx, hot, rich.get(rslot), entities, aosoa)
            {
                let tz = if use_xy { tp[1] } else { tp[2] };
                let dx = ax - tp[0];
                let dz = az - tz;
                let d2 = dx * dx + dz * dz;
                if d2 > 1.0e-6 {
                    let inv = 1.0 / d2.sqrt();
                    return ([dx * inv, dz * inv], speed);
                }
            }
            ([0.0, 0.0], 0.0)
        }
        AI_STATE_ATTACK => {
            if let Some(ti) = resolve_live_idx(hot.target_handle[a_idx], entities, aosoa) {
                let tp = aosoa.entity_position(ti);
                let tz = if use_xy { tp[1] } else { tp[2] };
                let dx = tp[0] - ax;
                let dz = tz - az;
                let dist = (dx * dx + dz * dz).sqrt();
                if dist > 1.0e-4 {
                    let inv = 1.0 / dist;
                    let nx = dx * inv;
                    let nz = dz * inv;
                    if dist > def.preferred_range * 1.15 {
                        return ([nx, nz], speed * 0.7);
                    } else if dist < def.preferred_range * 0.65 && def.preferred_range > 2.5 {
                        return ([-nx, -nz], speed * 0.6);
                    } else if def.strafe_weight > 0.05 {
                        let sign = if (a_idx & 1) == 0 { 1.0 } else { -1.0 };
                        return ([-nz * sign, nx * sign], speed * 0.4 * def.strafe_weight);
                    }
                }
            }
            ([0.0, 0.0], 0.0)
        }
        AI_STATE_CHASE => {
            if let Some((tp, _)) =
                agent_known_target_pos(a_idx, hot, rich.get(rslot), entities, aosoa)
            {
                follow_astar_or_direct(
                    tp,
                    ax,
                    az,
                    speed,
                    rslot,
                    rich,
                    nav_view,
                    nav_grid,
                    nav_solver,
                    nav_tiles,
                    neighbor_idx,
                    nav_slot,
                    tiled_goal,
                    true,
                    target_tag,
                    use_xy,
                )
            } else {
                ([0.0, 0.0], 0.0)
            }
        }
        _ => ([0.0, 0.0], 0.0),
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_context_and_orca_vel(
    agent_idx: u32,
    _a_idx: usize,
    ax: f32,
    az: f32,
    goal_dir: [f32; 2],
    desired_speed: f32,
    sep_radius: f32,
    slot_dirs: &[[f32; 2]; NUM_CONTEXT_SLOTS],
    aosoa: &AoSoAWorld,
    neighbor_idx: Option<&LocomotionNeighborIndex<'_>>,
    nav_view: Option<&NavFastView<'_>>,
    influence: &TacticalInfluenceMaps,
    rich: Option<&RichAgentData>,
    use_xy: bool,
    dt_step: f32,
    _tick: u32,
) -> (f32, f32) {
    let mut interest = [0.0f32; NUM_CONTEXT_SLOTS];
    let mut danger = [0.0f32; NUM_CONTEXT_SLOTS];
    let horizon_s = rich.map_or(1.2, |r| r.orca_horizon_s.clamp(0.4, 2.5));

    // 1. Populate interest map from goal direction
    for i in 0..NUM_CONTEXT_SLOTS {
        let dot = goal_dir[0] * slot_dirs[i][0] + goal_dir[1] * slot_dirs[i][1];
        interest[i] = (dot * 0.8 + 0.2).max(0.0);
    }

    // 2. NavGrid wall repulsion & obstacle danger slots
    if let Some(nv) = nav_view {
        let cm = (1.0 / nv.inv_cell).max(0.8);
        let p0 = 0.65 * cm;
        let p1 = 1.35 * cm;
        for (i, d) in slot_dirs.iter().enumerate() {
            if !nv.is_passable(ax + d[0] * p0, az + d[1] * p0) {
                danger[i] = 0.95;
            } else if !nv.is_passable(ax + d[0] * p1, az + d[1] * p1) {
                danger[i] = 0.50;
            }
        }
    }

    // 3. Influence danger & congestion map sampling
    if let Some(nidx) = neighbor_idx {
        for (i, d) in slot_dirs.iter().enumerate() {
            let sx = ax + d[0] * 1.6;
            let sz = az + d[1] * 1.6;
            let cong = nidx.sample_congestion(sx, sz).min(0.65);
            let inf_d = (influence.sample_danger(sx, sz) * 0.1).min(0.6);
            danger[i] = (danger[i] + cong * 0.35 + inf_d).min(1.0);
        }

        // Neighbor proximity danger + ORCA-lite velocity-aware reciprocal avoidance
        let avoid_r = (sep_radius * 2.2).clamp(1.2, 4.0);
        let avoid_r2 = avoid_r * avoid_r;
        let my_c = (agent_idx as usize) >> 2;
        let my_l = (agent_idx as usize) & 3;
        let my_vx = aosoa.motion[my_c].vel_x[my_l];
        let my_vz = if use_xy {
            aosoa.motion[my_c].vel_y[my_l]
        } else {
            aosoa.motion[my_c].vel_z[my_l]
        };

        let mut orca_dvx = 0.0f32;
        let mut orca_dvz = 0.0f32;
        let mut orca_cnt = 0u32;

        nidx.for_each_neighbor(ax, az, |nb_idx| {
            if nb_idx == agent_idx || orca_cnt >= 16 {
                return;
            }
            let nb_p = aosoa.entity_position(nb_idx);
            let nx = nb_p[0];
            let nz = if use_xy { nb_p[1] } else { nb_p[2] };
            let rx = nx - ax;
            let rz = nz - az;
            let d2 = rx * rx + rz * rz;
            if d2 > avoid_r2 || d2 <= 1.0e-8 {
                return;
            }
            let dist = d2.sqrt();
            let inv_d = 1.0 / dist;
            let dir_x = rx * inv_d;
            let dir_z = rz * inv_d;

            // Context danger falloff toward neighbor
            let prox = (1.0 - dist / avoid_r).clamp(0.0, 1.0);
            for (i, d) in slot_dirs.iter().enumerate() {
                let align = d[0] * dir_x + d[1] * dir_z;
                if align > 0.2 {
                    danger[i] = (danger[i] + prox * align * 0.75).min(1.0);
                }
            }

            // ORCA-lite velocity-obstacle projection over heterogeneous time horizon `horizon_s`
            let nc = (nb_idx as usize) >> 2;
            let nl = (nb_idx as usize) & 3;
            let nvx = aosoa.motion[nc].vel_x[nl];
            let nvz = if use_xy {
                aosoa.motion[nc].vel_y[nl]
            } else {
                aosoa.motion[nc].vel_z[nl]
            };
            let v_rel_x = my_vx - nvx;
            let v_rel_z = my_vz - nvz;
            let approach = v_rel_x * dir_x + v_rel_z * dir_z;

            let min_sep = sep_radius * 1.15;
            if dist < min_sep || (approach > 0.05 && (dist - min_sep) <= approach * horizon_s) {
                // Starboard (right-hand) lateral bias breaks exact head-on deadlocks cleanly!
                let cross = dir_x * goal_dir[1] - dir_z * goal_dir[0];
                let star_x = -dir_z;
                let star_z = dir_x;
                let lat_push = if cross.abs() < 0.22 { 0.85 } else { 0.25 };

                let push = if dist < min_sep {
                    (min_sep - dist) * 2.5 + 0.5
                } else {
                    let ttc = ((dist - min_sep) / approach).max(0.15);
                    let urgency = (horizon_s / ttc).clamp(0.5, 1.6);
                    (approach * prox * 0.65 * urgency).min(desired_speed)
                };
                orca_dvx += (-dir_x * 0.75 + star_x * lat_push) * push;
                orca_dvz += (-dir_z * 0.75 + star_z * lat_push) * push;
                orca_cnt += 1;
            }
        });

        // Pick best context slot + temporal smoothing with previous direction
        let mut best_i = 0usize;
        let mut best_net = f32::NEG_INFINITY;
        for i in 0..NUM_CONTEXT_SLOTS {
            let net = interest[i] - danger[i];
            if net > best_net {
                best_net = net;
                best_i = i;
            }
        }

        let mut cx = slot_dirs[best_i][0];
        let mut cz = slot_dirs[best_i][1];
        if let Some(r) = rich {
            let prev = r.prev_ctx_dir();
            if (prev[0] * prev[0] + prev[1] * prev[1]) > 0.25 {
                let bx = cx * 0.72 + prev[0] * 0.28;
                let bz = cz * 0.72 + prev[1] * 0.28;
                let b2 = bx * bx + bz * bz;
                if b2 > 1.0e-5 {
                    let inv = 1.0 / b2.sqrt();
                    let ux = bx * inv;
                    let uz = bz * inv;
                    if nav_view.is_none_or(|nv| nv.is_passable(ax + ux * 0.5, az + uz * 0.5)) {
                        cx = ux;
                        cz = uz;
                    }
                }
            }
        }

        let mut vx = cx * desired_speed;
        let mut vz = cz * desired_speed;
        if orca_cnt > 0 {
            let inv_c = 1.0 / (orca_cnt as f32).max(1.0);
            vx += orca_dvx * inv_c;
            vz += orca_dvz * inv_c;
            let v2 = vx * vx + vz * vz;
            if v2 > desired_speed * desired_speed {
                let s = desired_speed / v2.sqrt();
                vx *= s;
                vz *= s;
            }
        }
        // Post-ORCA NavGrid passability guard so ORCA push never drives into walls
        if let Some(nv) = nav_view {
            let look = dt_step.max(0.05) * 2.0;
            if !nv.is_passable(ax + vx * look, az + vz * look) {
                if nv.is_passable(ax + vx * look, az) {
                    vz = 0.0;
                } else if nv.is_passable(ax, az + vz * look) {
                    vx = 0.0;
                } else {
                    vx = cx * desired_speed * 0.5;
                    vz = cz * desired_speed * 0.5;
                    if !nv.is_passable(ax + vx * look, az + vz * look) {
                        vx = 0.0;
                        vz = 0.0;
                    }
                }
            }
        }
        return (vx, vz);
    }

    // Fallback when no neighbor index
    let mut best_i = 0usize;
    let mut best_net = f32::NEG_INFINITY;
    for i in 0..NUM_CONTEXT_SLOTS {
        let net = interest[i] - danger[i];
        if net > best_net {
            best_net = net;
            best_i = i;
        }
    }
    (
        slot_dirs[best_i][0] * desired_speed,
        slot_dirs[best_i][1] * desired_speed,
    )
}

/// Pushes a position trapped inside an in-bounds `NAV_WALL` cell back to the nearest passable cell.
#[inline]
pub fn depenetrate_from_nav_wall(grid: &NavGrid, px: f32, pz: f32) -> [f32; 2] {
    let w = grid.desc.w as usize;
    let h = grid.desc.h as usize;
    let Some((ix, iz)) = grid.world_to_cell_raw(px, pz) else {
        return [px, pz];
    };
    if grid.cost[iz * w + ix] != NAV_WALL {
        return [px, pz];
    }
    let cell_w = 1.0 / grid.inv_cell;
    let mut best_d2 = f32::INFINITY;
    let mut best = [px, pz];
    for r in 1..=2isize {
        for dz in -r..=r {
            let nz = iz as isize + dz;
            if nz < 0 || nz >= h as isize {
                continue;
            }
            for dx in -r..=r {
                let nx = ix as isize + dx;
                if nx < 0 || nx >= w as isize {
                    continue;
                }
                if grid.cost[(nz as usize) * w + (nx as usize)] != NAV_WALL {
                    let cx = grid.desc.origin[0] + ((nx as f32) + 0.5) * cell_w;
                    let cz = grid.desc.origin[1] + ((nz as f32) + 0.5) * cell_w;
                    let ddx = cx - px;
                    let ddz = cz - pz;
                    let d2 = ddx * ddx + ddz * ddz;
                    if d2 < best_d2 {
                        best_d2 = d2;
                        best = [cx, cz];
                    }
                }
            }
        }
        if best_d2.is_finite() {
            break;
        }
    }
    best
}

/// Integrates position `pos += vel * dt` with NavGrid `t=0` depenetration & wall-sliding guard so
/// agents never tunnel into or stay trapped inside `NAV_WALL` cells.
#[inline]
pub fn integrate_agent_with_wall_slide(
    aosoa: &mut AoSoAWorld,
    entity_idx: u32,
    vx: f32,
    vz: f32,
    dt: f32,
    nav_grid: Option<&NavGrid>,
    use_xy: bool,
) {
    let idx = entity_idx as usize;
    if idx >= WORLD_MAX_ENTITIES {
        return;
    }
    let c = idx >> 2;
    let l = idx & 3;
    aosoa.snapshot_curr_to_prev_single(entity_idx);

    let mut px = aosoa.bounds[c].curr_px[l];
    let py = aosoa.bounds[c].curr_py[l];
    let pz = aosoa.bounds[c].curr_pz[l];
    let mut cur_z = if use_xy { py } else { pz };

    if let Some(grid) = nav_grid {
        let dep = depenetrate_from_nav_wall(grid, px, cur_z);
        px = dep[0];
        cur_z = dep[1];
    }

    let mut nx = px + vx * dt;
    let mut nz = cur_z + vz * dt;

    if let Some(grid) = nav_grid {
        let w = grid.desc.w as usize;
        let is_passable = |tx: f32, tz: f32| -> bool {
            let Some((ix, iz)) = grid.world_to_cell_raw(tx, tz) else {
                return false;
            };
            grid.cost[iz * w + ix] != NAV_WALL
        };
        if !is_passable(nx, nz) {
            if is_passable(nx, cur_z) {
                nz = cur_z;
            } else if is_passable(px, nz) {
                nx = px;
            } else {
                nx = px;
                nz = cur_z;
            }
        }
    }

    aosoa.bounds[c].curr_px[l] = nx;
    if use_xy {
        aosoa.bounds[c].curr_py[l] = nz;
    } else {
        aosoa.bounds[c].curr_pz[l] = nz;
    }
}
