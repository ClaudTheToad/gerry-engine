//! Flow-Field Navigation, Multi-Slot Time-Sliced BFS, Arena Counting-Sort Hash & Avoidance.
//!
//! Heap-allocated on demand (`Option<Box<NavWorld>>` on `WorldSimulation`) so legacy Stress mode
//! pays `0 B` `.bss` and `0 B` heap, preserving the fixed `32 MiB` Wasm linear memory budget.

pub mod avoid;
pub mod field;
pub mod grid;
pub mod hash;
pub mod steer;

#[cfg(test)]
mod tests;

use crate::aosoa::{AoSoAWorld, NavChunk4, WORLD_MAX_CHUNKS4, WORLD_MAX_ENTITIES};
use crate::arena::FrameBumpArena;
use crate::static_scene::StaticScene;
use avoid::nav_separation;
use field::NavFieldSolver;
use gerry_abi::{
    NavInfo, NavStats, GERRY_ABI_VERSION, NAV_AT_GOAL, NAV_DEBUG_LAYER_COST, NAV_DEBUG_LAYER_FLOW,
    NAV_DEBUG_LAYER_INTEG, NAV_DEBUG_LAYER_OVERLAY, NAV_INFO_MAGIC, NAV_MAX_CELLS, NAV_MAX_SLOTS,
    NAV_SAMPLE_AT_GOAL, NAV_SAMPLE_DIR, NAV_SAMPLE_UNREACHED, NAV_SAMPLE_WALL, NAV_UNREACHED,
    NAV_WALL,
};
use grid::{NavGrid, NavGridDesc};
use hash::{alloc_avoid_scratch, build_spatial_hash_in};
use steer::{
    nav_sample_steer, nav_select_near, NAV_DEFAULT_AVOID_RADIUS, NAV_MAX_NEAR_AGENTS,
    NAV_STEER_GAIN,
};

/// Decoupled read-only flow-field sampling contract (`Sim -> Gameplay/Nav Queries`).
pub trait FlowQuery {
    /// Samples flow code (`0..=7`, `NAV_AT_GOAL`, `NAV_UNREACHED`, `NAV_WALL`) and direction `(dx, dz)`.
    fn sample_flow(&self, slot: usize, x: f32, z: f32) -> (u8, [f32; 2]);
    /// Returns `true` when `slot` is active and has completed at least one flow build.
    fn slot_is_ready(&self, slot: usize) -> bool;
}

/// Deferred navigation setup / runtime commands buffered when `NavWorld` is configured via C-ABI.
#[derive(Copy, Clone, Debug)]
pub enum NavCommand {
    Configure(NavGridDesc),
    SetGoal {
        slot: u8,
        x: f32,
        z: f32,
        flags: u32,
    },
    GoalAdd {
        slot: u8,
        x: f32,
        z: f32,
    },
    Release {
        slot: u8,
    },
    Assign {
        entity_id: u32,
        slot: u8,
        speed: f32,
    },
    AssignBucket {
        bucket_id: u8,
        slot: u8,
        speed: f32,
    },
    StampCircle {
        stamp_id: u32,
        x: f32,
        z: f32,
        radius: f32,
        cost: u8,
    },
    Unstamp {
        stamp_id: u32,
    },
    SetAvoidance {
        enabled: bool,
        focus_x: f32,
        focus_z: f32,
        radius: f32,
        max_near: u32,
    },
}

/// Fixed 64-entry command ring (`<= 2.5 KiB`) queued via C-ABI exports before `sim_init()`.
pub struct NavCmdQueue {
    buf: [Option<NavCommand>; 64],
    len: usize,
}

impl Default for NavCmdQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl NavCmdQueue {
    pub const fn new() -> Self {
        Self {
            buf: [None; 64],
            len: 0,
        }
    }

    #[inline]
    pub fn clear(&mut self) {
        self.buf = [None; 64];
        self.len = 0;
    }

    #[inline]
    pub fn push(&mut self, cmd: NavCommand) -> bool {
        if self.len >= self.buf.len() {
            return false;
        }
        self.buf[self.len] = Some(cmd);
        self.len += 1;
        true
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
}

/// On-demand heap-allocated navigation engine (`0 B` in `.bss`!).
pub struct NavWorld {
    pub grid: NavGrid,
    pub solver: NavFieldSolver,
    pub agents: [NavChunk4; WORLD_MAX_CHUNKS4],
    pub active_assigned_count: u32,
    pub avoidance_enabled: bool,
    pub avoid_focus: [f32; 2],
    pub avoid_radius: f32,
    pub avoid_max_near: u32,
    pub steer_gain: f32,
    pub configured_flags: u32,
    pub stats: NavStats,
    pub debug_scratch: [u8; NAV_MAX_CELLS],
}

#[inline(always)]
fn speed_to_q(speed: f32) -> u8 {
    if !speed.is_finite() {
        return 0;
    }
    (speed.clamp(0.0, 25.5) * 10.0 + 0.5) as u8
}

impl NavWorld {
    /// Allocates and initializes a boxed [`NavWorld`] directly on the heap via `alloc_zeroed`
    /// without staging ~820 KiB on 1 MiB Wasm/Windows stacks.
    pub fn boxed_new() -> Box<Self> {
        let layout = std::alloc::Layout::new::<Self>();
        // SAFETY: `NavWorld` contains only plain integers, floats, arrays, and enums with valid zero
        // representation (all fields are re-initialized immediately via `reset_in_place`).
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut Self };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        let mut world = unsafe { Box::from_raw(ptr) };
        world.reset_in_place();
        world
    }

    pub fn reset_in_place(&mut self) {
        self.grid.reset_in_place();
        self.solver.reset_in_place();
        self.agents.fill(NavChunk4::zeroed());
        self.active_assigned_count = 0;
        self.avoidance_enabled = true;
        self.avoid_focus = [0.0, 0.0];
        self.avoid_radius = NAV_DEFAULT_AVOID_RADIUS;
        self.avoid_max_near = NAV_MAX_NEAR_AGENTS as u32;
        self.steer_gain = NAV_STEER_GAIN;
        self.configured_flags = 1;
        self.stats = NavStats::zeroed();
        self.debug_scratch.fill(0);
    }

    #[inline(always)]
    pub fn has_active_agents(&self) -> bool {
        self.active_assigned_count > 0
    }

    pub fn apply_command(&mut self, cmd: NavCommand, scene: &mut StaticScene, world: &AoSoAWorld) {
        match cmd {
            NavCommand::Configure(desc) => {
                if self.grid.configure(desc) {
                    self.grid.bake_static(scene);
                    self.solver.invalidate_active_slots();
                }
            }
            NavCommand::SetGoal { slot, x, z, flags } => {
                self.solver.set_goal(slot as usize, x, z, flags, &self.grid);
            }
            NavCommand::GoalAdd { slot, x, z } => {
                self.solver.goal_add(slot as usize, x, z, &self.grid);
            }
            NavCommand::Release { slot } => {
                self.solver.release(slot as usize);
                for ch in &mut self.agents {
                    for l in 0..4 {
                        if ch.is_enabled(l) && ch.slot(l) == slot as usize {
                            ch.clear_lane(l);
                            self.active_assigned_count =
                                self.active_assigned_count.saturating_sub(1);
                        }
                    }
                }
            }
            NavCommand::Assign {
                entity_id,
                slot,
                speed,
            } => {
                self.assign_entity(entity_id, slot, speed);
            }
            NavCommand::AssignBucket {
                bucket_id,
                slot,
                speed,
            } => {
                self.assign_bucket(world, bucket_id, slot, speed);
            }
            NavCommand::StampCircle {
                stamp_id,
                x,
                z,
                radius,
                cost,
            } => {
                if self.grid.stamp_circle(stamp_id, x, z, radius, cost) {
                    self.solver.invalidate_active_slots();
                }
            }
            NavCommand::Unstamp { stamp_id } => {
                if self.grid.unstamp(stamp_id) {
                    self.solver.invalidate_active_slots();
                }
            }
            NavCommand::SetAvoidance {
                enabled,
                focus_x,
                focus_z,
                radius,
                max_near,
            } => {
                self.avoidance_enabled = enabled;
                if focus_x.is_finite() && focus_z.is_finite() {
                    self.avoid_focus = [focus_x, focus_z];
                }
                if radius.is_finite() && radius >= 0.0 {
                    self.avoid_radius = radius;
                }
                self.avoid_max_near = max_near.min(NAV_MAX_NEAR_AGENTS as u32);
            }
        }
    }

    pub fn apply_queue(
        &mut self,
        queue: &mut NavCmdQueue,
        scene: &mut StaticScene,
        world: &AoSoAWorld,
    ) {
        for i in 0..queue.len {
            if let Some(cmd) = queue.buf[i].take() {
                self.apply_command(cmd, scene, world);
            }
        }
        queue.len = 0;
    }

    /// Assigns an individual entity to follow `slot` (`0..NAV_MAX_SLOTS`) at `speed` m/s.
    pub fn assign_entity(&mut self, entity_id: u32, slot: u8, speed: f32) -> bool {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES || (slot as usize) >= NAV_MAX_SLOTS {
            return false;
        }
        let c = idx >> 2;
        let l = idx & 3;
        let was_en = self.agents[c].is_enabled(l);
        self.agents[c].assign_lane(l, slot, speed_to_q(speed));
        if !was_en {
            self.active_assigned_count = self.active_assigned_count.saturating_add(1);
        }
        true
    }

    /// Assigns every active `crowd` entity whose `entity_bucket == bucket_id` to `slot`.
    pub fn assign_bucket(
        &mut self,
        world: &AoSoAWorld,
        bucket_id: u8,
        slot: u8,
        speed: f32,
    ) -> u32 {
        if (slot as usize) >= NAV_MAX_SLOTS {
            return 0;
        }
        let mut assigned = 0u32;
        world
            .mask_tier_b_crowd
            .for_each_chunk4(|chunk_idx, lane_mask| {
                if chunk_idx >= WORLD_MAX_CHUNKS4 {
                    return;
                }
                let base = chunk_idx << 2;
                let mut m = lane_mask;
                while m != 0 {
                    let l = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let eid = base + l;
                    if world.entity_bucket[eid] == bucket_id {
                        let was_en = self.agents[chunk_idx].is_enabled(l);
                        self.agents[chunk_idx].assign_lane(l, slot, speed_to_q(speed));
                        if !was_en {
                            self.active_assigned_count =
                                self.active_assigned_count.saturating_add(1);
                        }
                        assigned += 1;
                    }
                }
            });
        assigned
    }

    /// Clears nav assignment when an entity handle is freed / despawned (`entities::on_entity_freed`).
    pub fn on_entity_freed(&mut self, entity_index: u32) {
        let idx = entity_index as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let c = idx >> 2;
        let l = idx & 3;
        if self.agents[c].is_enabled(l) {
            self.agents[c].clear_lane(l);
            self.active_assigned_count = self.active_assigned_count.saturating_sub(1);
        }
    }

    /// Updates nav obstacles from `scene` on group toggle (`epoch`/`take_dirty_aabb`),
    /// queueing async time-sliced flow rebuilds for affected active goal slots.
    pub fn on_group_set(&mut self, scene: &mut StaticScene) -> bool {
        let changed = self.grid.sync_from_scene(scene);
        if changed {
            self.solver.invalidate_active_slots();
        }
        changed
    }

    /// Advances one fixed 60 Hz nav tick:
    /// 1. Dirty-AABB grid sync & pending slot invalidation
    /// 2. Time-sliced 4-neighbor BFS + `u16x8` flow swap (`<= 4096` cells/tick)
    /// 3. Arena `mark()` -> near-field `nav_select_near` + counting-sort hash + `nav_separation` -> `rewind(mark)`
    ///    (skipped when `run_avoidance == false`, e.g. accumulator catch-up substeps `1..=2`!)
    /// 4. Lane-staggered `nav_sample_steer` (`1` lane per tick @ 15 Hz/agent)
    pub fn step_tick(
        &mut self,
        scene: &mut StaticScene,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        tick: u32,
        dt_step: f32,
        run_avoidance: bool,
    ) {
        if self.grid.sync_from_scene(scene) {
            self.solver.invalidate_active_slots();
        }

        let (expanded, flow_cells) = self.solver.step_build_slice(&self.grid);
        let mut near_agents = 0u32;
        let mut hash_candidates = 0u32;
        let mut arena_peak_bytes = 0u32;

        if self.active_assigned_count > 0 {
            nav_sample_steer(
                aosoa,
                &self.agents,
                &self.grid,
                &self.solver,
                tick,
                dt_step,
                self.steer_gain,
            );

            if run_avoidance && self.avoidance_enabled && self.avoid_max_near > 0 {
                let mark = arena.mark();
                let used_before = arena.used_bytes();
                let max_near = (self.avoid_max_near as usize).min(NAV_MAX_NEAR_AGENTS);
                if let Some(mut scratch) = alloc_avoid_scratch(arena, max_near) {
                    let (chunk_cnt, n_agents) = nav_select_near(
                        aosoa,
                        &self.agents,
                        self.avoid_focus,
                        self.avoid_radius,
                        self.grid.ground_axes,
                        max_near,
                        scratch.near,
                    );
                    near_agents = n_agents;
                    if let Some((near_slice, hash)) = build_spatial_hash_in(
                        &mut scratch,
                        chunk_cnt,
                        n_agents,
                        aosoa,
                        self.avoid_focus,
                        self.grid.ground_axes,
                    ) {
                        hash_candidates = nav_separation(
                            aosoa,
                            near_slice,
                            &hash,
                            tick,
                            dt_step,
                            self.grid.ground_axes,
                        );
                    }
                }
                let used_after = arena.used_bytes();
                arena_peak_bytes = used_after.saturating_sub(used_before) as u32;
                arena.rewind(mark);
            }
        }

        let mut slices_pending = [0u32; NAV_MAX_SLOTS];
        for (i, j) in self.solver.jobs.iter().enumerate() {
            slices_pending[i] = j.slices_remaining;
        }

        self.stats = NavStats {
            cells_expanded: expanded,
            flow_cells,
            slices_pending,
            near_agents,
            hash_candidates,
            arena_peak_bytes,
            tick,
            _reserved: [0; 2],
        };
    }

    pub fn info(&self) -> NavInfo {
        NavInfo {
            magic: NAV_INFO_MAGIC,
            version: GERRY_ABI_VERSION,
            origin_x: self.grid.desc.origin[0],
            origin_z: self.grid.desc.origin[1],
            cell_m: self.grid.desc.cell_m,
            w: self.grid.desc.w as u32,
            h: self.grid.desc.h as u32,
            slots_live: self.solver.slots_live_mask(),
            grid_hash_lo: self.grid.grid_hash as u32,
            grid_hash_hi: (self.grid.grid_hash >> 32) as u32,
            flags: self.configured_flags,
            _reserved: 0,
        }
    }

    #[inline]
    pub fn stats(&self) -> NavStats {
        self.stats
    }

    /// Returns pointer to `NAV_MAX_CELLS`-bounded debug layer for C-ABI (`COST`, `FLOW`, `INTEG`, `OVERLAY`).
    pub fn debug_layer_ptr(&mut self, slot: usize, layer: u32) -> *const u8 {
        if slot >= NAV_MAX_SLOTS {
            return core::ptr::null();
        }
        let cells = self.grid.cell_count();
        match layer {
            NAV_DEBUG_LAYER_COST => self.grid.cost.as_ptr(),
            NAV_DEBUG_LAYER_FLOW => self.solver.front_flow(slot).as_ptr(),
            NAV_DEBUG_LAYER_INTEG => {
                for (dst, &v) in self.debug_scratch[..cells]
                    .iter_mut()
                    .zip(self.solver.integ[..cells].iter())
                {
                    *dst = if v == u16::MAX {
                        NAV_WALL
                    } else {
                        v.min(254) as u8
                    };
                }
                self.debug_scratch.as_ptr()
            }
            NAV_DEBUG_LAYER_OVERLAY => {
                let flow = self.solver.front_flow(slot);
                for (i, dst) in self.debug_scratch[..cells].iter_mut().enumerate() {
                    *dst = if self.grid.cost[i] == NAV_WALL {
                        NAV_WALL
                    } else {
                        flow[i]
                    };
                }
                self.debug_scratch.as_ptr()
            }
            _ => core::ptr::null(),
        }
    }

    /// Evaluates navigation sample `(status_code, dx, dz)` at `(x, z)` for C-ABI / Rust callers.
    pub fn sample_status(&self, slot: usize, x: f32, z: f32) -> (u32, [f32; 2]) {
        if slot >= NAV_MAX_SLOTS || !self.solver.jobs[slot].active {
            return (NAV_SAMPLE_UNREACHED, [0.0, 0.0]);
        }
        let Some((ix, iz)) = self.grid.world_to_cell_raw(x, z) else {
            return (NAV_SAMPLE_WALL, [0.0, 0.0]);
        };
        let cell = iz * (self.grid.desc.w as usize) + ix;
        if self.grid.cost[cell] == NAV_WALL {
            return (NAV_SAMPLE_WALL, [0.0, 0.0]);
        }
        let code = self.solver.front_flow(slot)[cell];
        if code < 8 {
            (
                NAV_SAMPLE_DIR,
                [
                    self.solver.lut_x[code as usize],
                    self.solver.lut_z[code as usize],
                ],
            )
        } else if code == NAV_AT_GOAL {
            let gc = self.solver.jobs[slot].goal_center;
            let gx = gc[0] - x;
            let gz = gc[1] - z;
            let d2 = gx * gx + gz * gz;
            if d2 > 1.0e-6 {
                let inv = 1.0 / d2.sqrt();
                (NAV_SAMPLE_AT_GOAL, [gx * inv, gz * inv])
            } else {
                (NAV_SAMPLE_AT_GOAL, [0.0, 0.0])
            }
        } else if code == NAV_WALL {
            (NAV_SAMPLE_WALL, [0.0, 0.0])
        } else {
            (NAV_SAMPLE_UNREACHED, [0.0, 0.0])
        }
    }
}

impl FlowQuery for NavWorld {
    #[inline]
    fn sample_flow(&self, slot: usize, x: f32, z: f32) -> (u8, [f32; 2]) {
        if slot >= NAV_MAX_SLOTS || !self.solver.jobs[slot].active {
            return (NAV_UNREACHED, [0.0, 0.0]);
        }
        let Some((ix, iz)) = self.grid.world_to_cell_raw(x, z) else {
            return (NAV_WALL, [0.0, 0.0]);
        };
        let cell = iz * (self.grid.desc.w as usize) + ix;
        if self.grid.cost[cell] == NAV_WALL {
            return (NAV_WALL, [0.0, 0.0]);
        }
        let code = self.solver.front_flow(slot)[cell];
        let dir = if code < 8 {
            [
                self.solver.lut_x[code as usize],
                self.solver.lut_z[code as usize],
            ]
        } else if code == NAV_AT_GOAL {
            let gc = self.solver.jobs[slot].goal_center;
            let gx = gc[0] - x;
            let gz = gc[1] - z;
            let d2 = gx * gx + gz * gz;
            if d2 > 1.0e-6 {
                let inv = 1.0 / d2.sqrt();
                [gx * inv, gz * inv]
            } else {
                [0.0, 0.0]
            }
        } else {
            [0.0, 0.0]
        };
        (code, dir)
    }

    #[inline]
    fn slot_is_ready(&self, slot: usize) -> bool {
        slot < NAV_MAX_SLOTS && self.solver.jobs[slot].active && self.solver.jobs[slot].ready
    }
}
