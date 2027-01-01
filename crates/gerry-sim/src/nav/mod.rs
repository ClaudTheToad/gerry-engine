//! Flow-Field Navigation, Multi-Slot Time-Sliced BFS, Arena Counting-Sort Hash & Avoidance.
//!
//! Heap-allocated on demand (`Option<Box<NavWorld>>` on `WorldSimulation`) so legacy Stress mode
//! pays `0 B` `.bss` and `0 B` heap, preserving the fixed `32 MiB` Wasm linear memory budget.

pub mod avoid;
pub mod field;
pub mod grid;
pub mod hash;
pub mod steer;
pub mod tiles;

#[cfg(test)]
mod tests;

use crate::aosoa::{AoSoAWorld, NavChunk4, WORLD_MAX_CHUNKS4, WORLD_MAX_ENTITIES};
use crate::arena::FrameBumpArena;
use crate::static_scene::StaticScene;
use avoid::nav_separation_with_k;
use field::{NavFieldSolver, NAV_FLOWGEN_ROWS_PER_SLICE, NAV_SLICE_CELLS};
use gerry_abi::{
    NavInfo, NavStats, GERRY_ABI_VERSION, NAV_AT_GOAL, NAV_DEBUG_LAYER_COST, NAV_DEBUG_LAYER_FLOW,
    NAV_DEBUG_LAYER_INTEG, NAV_DEBUG_LAYER_OVERLAY, NAV_INFO_FLAG_TILED_CACHE, NAV_INFO_MAGIC,
    NAV_MAX_CELLS, NAV_MAX_SLOTS, NAV_SAMPLE_AT_GOAL, NAV_SAMPLE_DIR, NAV_SAMPLE_UNREACHED,
    NAV_SAMPLE_WALL, NAV_UNREACHED, NAV_WALL,
};
use grid::{NavGrid, NavGridDesc};
use hash::{alloc_avoid_scratch, build_spatial_hash_in};
use steer::{
    nav_sample_steer, nav_select_near, NAV_DEFAULT_AVOID_RADIUS, NAV_MAX_NEAR_AGENTS,
    NAV_STEER_GAIN,
};
pub use tiles::GoalKey;
use tiles::NavTileCache;

/// Maximum avoidance radius clamped to the 64x64 spatial hash window (`62 * 1.5 / 2 = 46.5 m`).
pub const NAV_MAX_AVOID_RADIUS: f32 = 46.0;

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
    SetTiledGoal {
        goal_id: u32,
        x: f32,
        z: f32,
    },
}

/// Fixed 64-entry command ring (`<= 2.5 KiB`) queued via C-ABI exports before `sim_init()`.
pub struct NavCmdQueue {
    buf: [Option<NavCommand>; 64],
    len: usize,
    dropped: u32,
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
            dropped: 0,
        }
    }

    #[inline]
    pub fn clear(&mut self) {
        self.buf = [None; 64];
        self.len = 0;
        self.dropped = 0;
    }

    #[inline]
    pub fn push(&mut self, cmd: NavCommand) -> bool {
        if self.len >= self.buf.len() {
            self.dropped = self.dropped.saturating_add(1);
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

    #[inline]
    pub fn len(&self) -> usize {
        self.len
    }

    #[inline]
    pub fn dropped(&self) -> u32 {
        self.dropped
    }

    #[inline]
    pub fn take_dropped(&mut self) -> u32 {
        let d = self.dropped;
        self.dropped = 0;
        d
    }
}

/// On-demand heap-allocated navigation engine (`0 B` in `.bss`!).
pub struct NavWorld {
    pub grid: NavGrid,
    pub solver: NavFieldSolver,
    pub tiles: NavTileCache,
    pub agents: [NavChunk4; WORLD_MAX_CHUNKS4],
    pub active_assigned_count: u32,
    pub avoidance_enabled: bool,
    pub avoid_focus: [f32; 2],
    pub avoid_radius: f32,
    pub avoid_max_near: u32,
    pub avoid_step_seq: u32,
    pub cmd_queue_dropped: u32,
    pub steer_gain: f32,
    pub configured_flags: u32,
    pub tiled_enabled: bool,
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
        self.tiles.reset_in_place();
        self.agents.fill(NavChunk4::zeroed());
        self.active_assigned_count = 0;
        self.avoidance_enabled = true;
        self.avoid_focus = [0.0, 0.0];
        self.avoid_radius = NAV_DEFAULT_AVOID_RADIUS.min(NAV_MAX_AVOID_RADIUS);
        self.avoid_max_near = NAV_MAX_NEAR_AGENTS as u32;
        self.avoid_step_seq = 0;
        self.cmd_queue_dropped = 0;
        self.steer_gain = NAV_STEER_GAIN;
        self.configured_flags = 1;
        self.tiled_enabled = false;
        self.stats = NavStats::zeroed();
        self.debug_scratch.fill(0);
    }

    #[inline(always)]
    pub fn has_active_agents(&self) -> bool {
        self.active_assigned_count > 0
    }

    /// Updates local avoidance focus center `(x, z)` if finite.
    #[inline]
    pub fn set_avoid_focus(&mut self, focus: [f32; 2]) {
        if focus[0].is_finite() && focus[1].is_finite() {
            self.avoid_focus = focus;
        }
    }

    pub fn apply_command(&mut self, cmd: NavCommand, scene: &mut StaticScene, world: &AoSoAWorld) {
        match cmd {
            NavCommand::Configure(desc) => {
                if self.grid.configure(desc) {
                    self.grid.bake_static(scene);
                    self.solver.invalidate_for_reconfigure();
                    self.tiles.invalidate_all();
                    if self.tiled_enabled {
                        self.tiles.sync_with_grid(&mut self.grid);
                    }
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
                    if self.tiled_enabled {
                        self.tiles.sync_with_grid(&mut self.grid);
                    }
                }
            }
            NavCommand::Unstamp { stamp_id } => {
                if self.grid.unstamp(stamp_id) {
                    self.solver.invalidate_active_slots();
                    if self.tiled_enabled {
                        self.tiles.sync_with_grid(&mut self.grid);
                    }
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
                    self.avoid_radius = radius.min(NAV_MAX_AVOID_RADIUS);
                }
                self.avoid_max_near = max_near.min(NAV_MAX_NEAR_AGENTS as u32);
            }
            NavCommand::SetTiledGoal { goal_id, x, z } => {
                self.tiled_enabled = true;
                if self.tiles.sector_count == 0 || self.tiles.seen_grid_hash != self.grid.grid_hash
                {
                    self.tiles.sync_with_grid(&mut self.grid);
                }
                if let Some(key) = GoalKey::from_world(goal_id as u64, x, z, &self.grid) {
                    self.tiles.invalidate_goal_id(goal_id as u64);
                    let _ = self.tiles.sample_goal_flow_synced(
                        key,
                        x,
                        z,
                        &self.grid,
                        &self.solver.lut_x,
                        &self.solver.lut_z,
                    );
                }
            }
        }
    }

    pub fn apply_queue(
        &mut self,
        queue: &mut NavCmdQueue,
        scene: &mut StaticScene,
        world: &AoSoAWorld,
    ) {
        self.cmd_queue_dropped = self.cmd_queue_dropped.saturating_add(queue.take_dropped());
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
            if self.tiled_enabled {
                self.tiles.sync_with_grid(&mut self.grid);
            }
        }
        changed
    }

    /// Advances one fixed 60 Hz nav tick with default configured budgets.
    pub fn step_tick(
        &mut self,
        scene: &mut StaticScene,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        tick: u32,
        dt_step: f32,
        run_avoidance: bool,
    ) {
        self.step_tick_with_budget(
            scene,
            aosoa,
            arena,
            tick,
            dt_step,
            run_avoidance,
            None,
            0,
            0,
            0,
        );
    }

    /// Advances one fixed 60 Hz nav tick with optional per-call budget & focus overrides:
    /// 1. Dirty-AABB grid sync, pending slot invalidation & tiled portal/LRU sync
    /// 2. Time-sliced Cost-Aware Octile Dijkstra + sliced `i32x4` flowgen (`64` rows/tick)
    /// 3. Arena `mark()` -> near-field `nav_select_near` + counting-sort hash + `nav_separation` -> `rewind(mark)`
    ///    (uses monotonic `avoid_step_seq` decoupled from raw `tick` catch-up!)
    /// 4. Lane-staggered `nav_sample_steer` (`1` lane per tick @ 15 Hz/agent)
    #[allow(clippy::too_many_arguments)]
    pub fn step_tick_with_budget(
        &mut self,
        scene: &mut StaticScene,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        tick: u32,
        dt_step: f32,
        run_avoidance: bool,
        focus: Option<[f32; 2]>,
        slice_cells_override: u32,
        max_near_override: u32,
        k_cand_override: u32,
    ) {
        if self.grid.sync_from_scene(scene) {
            self.solver.invalidate_active_slots();
        }
        if self.tiled_enabled {
            if self.tiles.seen_grid_hash != self.grid.grid_hash {
                self.tiles.sync_with_grid(&mut self.grid);
            }
            let _ = self.tiles.step_dirty_tiles(&mut self.grid, 0);
        }

        let slice_budget = if slice_cells_override > 0 {
            slice_cells_override
        } else {
            NAV_SLICE_CELLS
        };
        let (expanded, flow_cells) = self.solver.step_build_slice_with_budget(
            &self.grid,
            slice_budget,
            NAV_FLOWGEN_ROWS_PER_SLICE,
        );
        let mut near_agents = 0u32;
        let mut hash_candidates = 0u32;
        let mut arena_peak_bytes = 0u32;
        let mut last_avoid_us_q8 = 0u32;

        let eff_focus = match focus {
            Some(f) if f[0].is_finite() && f[1].is_finite() => f,
            _ => self.avoid_focus,
        };
        let eff_max_near = if max_near_override > 0 {
            (max_near_override as usize).min(NAV_MAX_NEAR_AGENTS)
        } else {
            (self.avoid_max_near as usize).min(NAV_MAX_NEAR_AGENTS)
        };
        let eff_k_cand = if k_cand_override > 0 {
            k_cand_override as usize
        } else {
            avoid::NAV_K_CAND
        };
        let eff_radius = self.avoid_radius.clamp(0.0, NAV_MAX_AVOID_RADIUS);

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

            if run_avoidance && self.avoidance_enabled && eff_max_near > 0 && eff_k_cand > 0 {
                let mark = arena.mark();
                let used_before = arena.used_bytes();
                if let Some(mut scratch) = alloc_avoid_scratch(arena, eff_max_near) {
                    let (chunk_cnt, n_agents) = nav_select_near(
                        aosoa,
                        &self.agents,
                        eff_focus,
                        eff_radius,
                        self.grid.ground_axes,
                        eff_max_near,
                        scratch.near,
                    );
                    near_agents = n_agents;
                    if let Some((near_slice, hash)) = build_spatial_hash_in(
                        &mut scratch,
                        chunk_cnt,
                        n_agents,
                        aosoa,
                        eff_focus,
                        self.grid.ground_axes,
                    ) {
                        #[cfg(not(target_arch = "wasm32"))]
                        let avoid_t0 = std::time::Instant::now();
                        hash_candidates = nav_separation_with_k(
                            aosoa,
                            near_slice,
                            &hash,
                            self.avoid_step_seq,
                            dt_step,
                            self.grid.ground_axes,
                            eff_k_cand,
                        );
                        #[cfg(not(target_arch = "wasm32"))]
                        {
                            let ns = avoid_t0.elapsed().as_nanos();
                            last_avoid_us_q8 = ((ns * 256) / 1000).min(u32::MAX as u128) as u32;
                        }
                        #[cfg(target_arch = "wasm32")]
                        {
                            last_avoid_us_q8 = near_agents.saturating_mul(8);
                        }
                        self.avoid_step_seq = self.avoid_step_seq.wrapping_add(1);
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

        let tiled_dirty_tiles = self.tiles.pending_dirty_tile_count().min(u32::MAX as usize) as u32;
        let tiled_active_goals = self.tiles.active_goal_count().min(u32::MAX as usize) as u32;

        self.stats = NavStats {
            cells_expanded: expanded,
            flow_cells,
            slices_pending,
            near_agents,
            hash_candidates,
            arena_peak_bytes,
            tick,
            ring_overflow_dropped: self.solver.overflow_dropped,
            cmd_queue_dropped: self.cmd_queue_dropped,
            tiled_portal_solves: self.tiles.total_portal_solves,
            tiled_tile_solves: self.tiles.total_tile_solves,
            tiled_cache_hits: self.tiles.total_tile_hits,
            tiled_dirty_tiles,
            tiled_active_goals,
            island_count: self.tiles.island_count,
            avoidance_pairs_checked: hash_candidates,
            last_avoid_us_q8,
            _reserved: [0; 12],
        };
    }

    pub fn info(&self) -> NavInfo {
        let ready_bits = self.solver.slots_ready_mask() & 0xF;
        let building_bits = (self.solver.slots_building_mask() & 0xF) << 4;
        let overflow_bit = u32::from(self.solver.overflow_dropped > 0) << 8;
        let unreachable_bit =
            u32::from(self.solver.unreachable_goal_mask != 0 || self.grid.unreachable_snaps > 0)
                << 9;
        let cmd_drop_bit = u32::from(self.cmd_queue_dropped > 0) << 10;
        let tiled_bit = if self.tiled_enabled {
            NAV_INFO_FLAG_TILED_CACHE
        } else {
            0
        };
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
            flags: ready_bits
                | building_bits
                | overflow_bit
                | unreachable_bit
                | cmd_drop_bit
                | tiled_bit,
            tile_size: if self.tiled_enabled {
                tiles::NAV_SECTOR_SIZE as u32
            } else {
                0
            },
            max_slots: NAV_MAX_SLOTS as u32,
            _reserved: [0; 3],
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
                    .zip(self.solver.integ32[..cells].iter())
                {
                    *dst = if v == i32::MAX {
                        NAV_WALL
                    } else {
                        (v / 10).min(254) as u8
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

    /// Deterministic integer grid DDA line-of-sight query (`true` iff no `NAV_WALL` blocks `(x0, z0) -> (x1, z1)`).
    #[inline]
    pub fn grid_line_of_sight(&self, x0: f32, z0: f32, x1: f32, z1: f32) -> bool {
        self.grid.grid_line_of_sight(x0, z0, x1, z1)
    }

    /// O(1) topological island reachability check between `(x0, z0)` and `(x1, z1)`.
    #[inline]
    pub fn are_points_connected(&self, x0: f32, z0: f32, x1: f32, z1: f32) -> bool {
        self.tiles.are_points_connected(&self.grid, x0, z0, x1, z1)
    }

    /// Synchronizes tiled sector portals and island IDs with `self.grid`.
    #[inline]
    pub fn sync_tiles(&mut self) -> u32 {
        self.tiled_enabled = true;
        self.tiles.sync_with_grid(&mut self.grid)
    }

    /// Queries cached/on-demand `16x16` flow tile for dynamic `GoalKey` at world `(x, z)`.
    #[inline]
    pub fn sample_cached_goal_flow(&mut self, key: GoalKey, x: f32, z: f32) -> (u8, [f32; 2]) {
        self.tiled_enabled = true;
        self.tiles.sample_goal_flow(
            key,
            x,
            z,
            &mut self.grid,
            &self.solver.lut_x,
            &self.solver.lut_z,
        )
    }

    #[inline]
    fn nearest_octant(dx: f32, dz: f32) -> u8 {
        // Canonical 8 directions starting at East (+X) clockwise: E, SE, S, SW, W, NW, N, NE
        let mut best_k = 0u8;
        let mut best_dot = -2.0f32;
        let d = core::f32::consts::FRAC_1_SQRT_2;
        let dirs = [
            (1.0f32, 0.0f32),
            (d, d),
            (0.0, 1.0),
            (-d, d),
            (-1.0, 0.0),
            (-d, -d),
            (0.0, -1.0),
            (d, -d),
        ];
        for (k, &(ux, uz)) in dirs.iter().enumerate() {
            let dot = dx * ux + dz * uz;
            if dot > best_dot {
                best_dot = dot;
                best_k = k as u8;
            }
        }
        best_k
    }

    #[inline]
    fn step_wall_safe(&self, x: f32, z: f32, ux: f32, uz: f32) -> bool {
        let cm = self.grid.desc.cell_m;
        let w = self.grid.desc.w as usize;
        for scale in [0.10f32, 0.25f32, 0.45f32, 0.65f32] {
            let px = x + ux * (scale * cm);
            let pz = z + uz * (scale * cm);
            let Some((ix, iz)) = self.grid.world_to_cell_raw(px, pz) else {
                return false;
            };
            if self.grid.cost[iz * w + ix] == NAV_WALL {
                return false;
            }
        }
        self.grid
            .grid_line_of_sight(x, z, x + ux * (0.65 * cm), z + uz * (0.65 * cm))
    }

    /// Wall-masked bilinear flow interpolation (Pentheny §8.3) with corner-wall clipping guard.
    pub fn sample_flow_bilinear(&self, slot: usize, x: f32, z: f32) -> (u8, [f32; 2]) {
        if slot >= NAV_MAX_SLOTS || !self.solver.jobs[slot].active {
            return (NAV_UNREACHED, [0.0, 0.0]);
        }
        let Some((raw_ix, raw_iz)) = self.grid.world_to_cell_raw(x, z) else {
            return (NAV_WALL, [0.0, 0.0]);
        };
        let w = self.grid.desc.w as usize;
        let h = self.grid.desc.h as usize;
        let raw_cell = raw_iz * w + raw_ix;
        if self.grid.cost[raw_cell] == NAV_WALL {
            return (NAV_WALL, [0.0, 0.0]);
        }
        let flow = self.solver.front_flow(slot);
        let raw_code = flow[raw_cell];
        if raw_code == NAV_UNREACHED {
            return (NAV_UNREACHED, [0.0, 0.0]);
        }
        if raw_code == NAV_AT_GOAL {
            let gc = self.solver.jobs[slot].goal_center;
            let gx = gc[0] - x;
            let gz = gc[1] - z;
            let d2 = gx * gx + gz * gz;
            if d2 > 1.0e-6 {
                let inv = 1.0 / d2.sqrt();
                return (NAV_AT_GOAL, [gx * inv, gz * inv]);
            }
            return (NAV_AT_GOAL, [0.0, 0.0]);
        }
        if raw_code >= 8 {
            return (raw_code, [0.0, 0.0]);
        }

        let raw_dir = [
            self.solver.lut_x[raw_code as usize],
            self.solver.lut_z[raw_code as usize],
        ];
        let ox = self.grid.desc.origin[0];
        let oz = self.grid.desc.origin[1];
        let cm = self.grid.desc.cell_m;
        let fx = (x - ox) * self.grid.inv_cell - 0.5;
        let fz = (z - oz) * self.grid.inv_cell - 0.5;
        let x0 = fx.floor() as isize;
        let z0 = fz.floor() as isize;
        let tx = (fx - (x0 as f32)).clamp(0.0, 1.0);
        let tz = (fz - (z0 as f32)).clamp(0.0, 1.0);

        let corners = [
            (x0, z0, (1.0 - tx) * (1.0 - tz)),
            (x0 + 1, z0, tx * (1.0 - tz)),
            (x0, z0 + 1, (1.0 - tx) * tz),
            (x0 + 1, z0 + 1, tx * tz),
        ];

        let gc = self.solver.jobs[slot].goal_center;
        let mut sx = 0.0f32;
        let mut sz = 0.0f32;
        let mut wsum = 0.0f32;

        for (cx, cz, bw) in corners {
            if bw <= 0.0 || cx < 0 || cz < 0 || (cx as usize) >= w || (cz as usize) >= h {
                continue;
            }
            let ucx = cx as usize;
            let ucz = cz as usize;
            let c_idx = ucz * w + ucx;
            if self.grid.cost[c_idx] == NAV_WALL {
                continue;
            }
            // Do not blend across blocked orthogonal wall corners relative to `(raw_ix, raw_iz)`.
            if ucx != raw_ix && ucz != raw_iz {
                let adj1 = self.grid.cost[raw_iz * w + ucx];
                let adj2 = self.grid.cost[ucz * w + raw_ix];
                if adj1 == NAV_WALL || adj2 == NAV_WALL {
                    continue;
                }
            }
            let code = flow[c_idx];
            if code < 8 {
                sx += bw * self.solver.lut_x[code as usize];
                sz += bw * self.solver.lut_z[code as usize];
                wsum += bw;
            } else if code == NAV_AT_GOAL {
                let ccx = ox + ((ucx as f32) + 0.5) * cm;
                let ccz = oz + ((ucz as f32) + 0.5) * cm;
                let gx = gc[0] - ccx;
                let gz = gc[1] - ccz;
                let d2 = gx * gx + gz * gz;
                if d2 > 1.0e-6 {
                    let inv = 1.0 / d2.sqrt();
                    sx += bw * (gx * inv);
                    sz += bw * (gz * inv);
                    wsum += bw;
                }
            }
        }

        if wsum <= 1.0e-6 {
            return (raw_code, raw_dir);
        }
        let len2 = sx * sx + sz * sz;
        if len2 <= 1.0e-6 {
            return (raw_code, raw_dir);
        }
        let inv = 1.0 / len2.sqrt();
        let ux = sx * inv;
        let uz = sz * inv;

        // Guard against corner clipping and 180-degree saddle reversals
        if ux * raw_dir[0] + uz * raw_dir[1] < -0.25 {
            return (raw_code, raw_dir);
        }
        if !self.step_wall_safe(x, z, ux, uz) {
            return (raw_code, raw_dir);
        }
        (Self::nearest_octant(ux, uz), [ux, uz])
    }

    /// Steers smoothly using wall-masked bilinear flow interpolation + deterministic integer
    /// grid DDA LOS shortcut (to goal when visible, or multi-hop lookahead target along flow).
    pub fn sample_flow_smooth(&self, slot: usize, x: f32, z: f32) -> (u8, [f32; 2]) {
        if slot >= NAV_MAX_SLOTS || !self.solver.jobs[slot].active {
            return (NAV_UNREACHED, [0.0, 0.0]);
        }
        let Some((raw_ix, raw_iz)) = self.grid.world_to_cell_raw(x, z) else {
            return (NAV_WALL, [0.0, 0.0]);
        };
        let w = self.grid.desc.w as usize;
        let raw_cell = raw_iz * w + raw_ix;
        let start_cost = self.grid.cost[raw_cell];
        if start_cost == NAV_WALL {
            return (NAV_WALL, [0.0, 0.0]);
        }
        let flow = self.solver.front_flow(slot);
        let raw_code = flow[raw_cell];
        if raw_code == NAV_UNREACHED {
            return (NAV_UNREACHED, [0.0, 0.0]);
        }
        let gc = self.solver.jobs[slot].goal_center;
        if raw_code == NAV_AT_GOAL {
            let gx = gc[0] - x;
            let gz = gc[1] - z;
            let d2 = gx * gx + gz * gz;
            if d2 > 1.0e-6 {
                let inv = 1.0 / d2.sqrt();
                return (NAV_AT_GOAL, [gx * inv, gz * inv]);
            }
            return (NAV_AT_GOAL, [0.0, 0.0]);
        }

        // 1. Direct LOS shortcut to single goal center (equal-or-lower terrain cost only)
        if self.solver.jobs[slot].seed_count == 1
            && self
                .grid
                .grid_line_of_sight_max_cost(x, z, gc[0], gc[1], start_cost)
        {
            let dx = gc[0] - x;
            let dz = gc[1] - z;
            let d2 = dx * dx + dz * dz;
            if d2 > 1.0e-6 {
                let inv = 1.0 / d2.sqrt();
                let ux = dx * inv;
                let uz = dz * inv;
                if self.step_wall_safe(x, z, ux, uz) {
                    return (Self::nearest_octant(ux, uz), [ux, uz]);
                }
            }
        }

        // 2. Multi-hop flow-field lookahead + binary-searched deterministic DDA LOS string-pulling
        const MAX_HOPS: usize = 24;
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
        let mut pts = [[0.0f32; 2]; MAX_HOPS];
        let mut cnt = 0usize;
        let mut cx = raw_ix;
        let mut cz = raw_iz;
        let ox = self.grid.desc.origin[0];
        let oz = self.grid.desc.origin[1];
        let cm = self.grid.desc.cell_m;

        for _ in 0..MAX_HOPS {
            let code = flow[cz * w + cx];
            if code == NAV_AT_GOAL {
                if self.solver.jobs[slot].seed_count == 1 {
                    pts[cnt] = gc;
                } else {
                    pts[cnt] = [ox + ((cx as f32) + 0.5) * cm, oz + ((cz as f32) + 0.5) * cm];
                }
                cnt += 1;
                break;
            }
            if code >= 8 {
                break;
            }
            let (dx, dz) = DIRS[code as usize];
            let nx = (cx as isize + dx) as usize;
            let nz = (cz as isize + dz) as usize;
            if self.grid.cost[nz * w + nx] > start_cost {
                break;
            }
            cx = nx;
            cz = nz;
            // Nudge waypoint slightly away from immediately adjacent walls to reduce corner grazing
            let mut wx = ox + ((cx as f32) + 0.5) * cm;
            let mut wz = oz + ((cz as f32) + 0.5) * cm;
            let wall_l = self.grid.cost[cz * w + (cx - 1)] == NAV_WALL;
            let wall_r = self.grid.cost[cz * w + (cx + 1)] == NAV_WALL;
            let wall_u = self.grid.cost[(cz - 1) * w + cx] == NAV_WALL;
            let wall_d = self.grid.cost[(cz + 1) * w + cx] == NAV_WALL;
            if wall_l != wall_r {
                wx += if wall_l { 0.25 * cm } else { -0.25 * cm };
            }
            if wall_u != wall_d {
                wz += if wall_u { 0.25 * cm } else { -0.25 * cm };
            }
            pts[cnt] = [wx, wz];
            cnt += 1;
        }

        if cnt >= 2 {
            let mut lo = 1usize;
            let mut hi = cnt - 1;
            let mut best: Option<[f32; 2]> = None;
            while lo <= hi {
                let mid = (lo + hi) >> 1;
                let tgt = pts[mid];
                if self
                    .grid
                    .grid_line_of_sight_max_cost(x, z, tgt[0], tgt[1], start_cost)
                {
                    let dx = tgt[0] - x;
                    let dz = tgt[1] - z;
                    let d2 = dx * dx + dz * dz;
                    if d2 > 1.0e-6 {
                        let inv = 1.0 / d2.sqrt();
                        let ux = dx * inv;
                        let uz = dz * inv;
                        if self.step_wall_safe(x, z, ux, uz) {
                            best = Some([ux, uz]);
                            lo = mid + 1;
                            continue;
                        }
                    }
                }
                if mid == 0 {
                    break;
                }
                hi = mid - 1;
            }
            if let Some([ux, uz]) = best {
                return (Self::nearest_octant(ux, uz), [ux, uz]);
            }
        }

        self.sample_flow_bilinear(slot, x, z)
    }

    /// Steers directly toward dynamic `(target_x, target_z)` when deterministic grid DDA LOS
    /// is unobstructed and wall-safe, otherwise delegates to [`Self::sample_flow_smooth`].
    pub fn sample_flow_toward(
        &self,
        slot: usize,
        x: f32,
        z: f32,
        target_x: f32,
        target_z: f32,
    ) -> (u8, [f32; 2]) {
        if let Some((ix, iz)) = self.grid.world_to_cell_raw(x, z) {
            let w = self.grid.desc.w as usize;
            let start_cost = self.grid.cost[iz * w + ix];
            if start_cost != NAV_WALL
                && self
                    .grid
                    .grid_line_of_sight_max_cost(x, z, target_x, target_z, start_cost)
            {
                let dx = target_x - x;
                let dz = target_z - z;
                let d2 = dx * dx + dz * dz;
                if d2 > 1.0e-6 {
                    let inv = 1.0 / d2.sqrt();
                    let ux = dx * inv;
                    let uz = dz * inv;
                    if self.step_wall_safe(x, z, ux, uz) {
                        return (Self::nearest_octant(ux, uz), [ux, uz]);
                    }
                }
            }
        }
        self.sample_flow_smooth(slot, x, z)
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
