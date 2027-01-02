//! Coarse `64x64` Influence Maps, Budgeted Tactical Queries & Resumable Grid A* + Theta*
//! (`ai/tactical.rs`).

use super::blackboard::{
    HotAgentArrays, RichAgentPool, ASTAR_STATUS_FAILED, ASTAR_STATUS_NONE, ASTAR_STATUS_PENDING,
    ASTAR_STATUS_READY, NO_RICH_SLOT, RICH_ASTAR_MAX_WAYPOINTS, RICH_MEM_BT_INTERRUPTED,
    RICH_MEM_TACTICAL_VALID,
};
use super::factions::FactionRegistry;
use super::perception::{agent_ground_forward, resolve_handle_for_idx};
use crate::anim::push_game_event_opt;
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::entities::EntityRegistry;
use crate::nav::grid::NavGrid;
use crate::static_scene::StaticScene;
use gerry_abi::{
    AiBudgetConfig, AiFlightRecord, GameEvent, GameEventBuffer, AI_FLIGHT_TACTICAL,
    AI_INFLUENCE_LAYER_ALLY, AI_INFLUENCE_LAYER_THREAT, AI_TACTICAL_QUERY_AMBUSH,
    AI_TACTICAL_QUERY_COVER, AI_TACTICAL_QUERY_FLANK, AI_TACTICAL_QUERY_RETREAT,
    GAME_EVENT_AI_TACTICAL_RESULT, GCOL_SHAPE_FLAG_PHYS, NAV_MAX_CELLS, NAV_WALL,
};

/// Coarse tactical influence grid dimension (`64 x 64 = 4096` cells).
pub const TACTICAL_MAP_SIDE: usize = 64;
pub const TACTICAL_MAP_CELLS: usize = TACTICAL_MAP_SIDE * TACTICAL_MAP_SIDE;
const INFLUENCE_ROWS_PER_TICK: usize = 16;

/// Maximum pending tactical queries buffered per tick.
pub const MAX_TACTICAL_QUERIES: usize = 64;
/// Maximum pending resumable A* path requests in the FIFO queue.
pub const MAX_ASTAR_QUEUE: usize = 32;
/// Binary min-heap capacity for resumable A* (`4096` open frontier nodes).
pub const ASTAR_HEAP_CAP: usize = 4096;

/// Coarse `64x64` multi-layer influence maps (`threat`, `ally`, `danger`) with sliced
/// row propagation and exponential decay.
pub struct TacticalInfluenceMaps {
    pub origin: [f32; 2],
    pub cell_m: f32,
    pub inv_cell: f32,
    pub threat: [f32; TACTICAL_MAP_CELLS],
    pub ally: [f32; TACTICAL_MAP_CELLS],
    pub danger: [f32; TACTICAL_MAP_CELLS],
    prev_row_buf: [f32; TACTICAL_MAP_SIDE * 3],
    pub slice_row: usize,
    pub active_stamp_ticks: u16,
}

impl TacticalInfluenceMaps {
    pub fn reset_in_place(&mut self) {
        self.origin = [-128.0, -128.0];
        self.cell_m = 4.0;
        self.inv_cell = 0.25;
        self.threat.fill(0.0);
        self.ally.fill(0.0);
        self.danger.fill(0.0);
        self.prev_row_buf.fill(0.0);
        self.slice_row = 0;
        self.active_stamp_ticks = 0;
    }

    pub fn sync_bounds(&mut self, origin: [f32; 2], span_m: f32) {
        if !origin[0].is_finite() || !origin[1].is_finite() || !span_m.is_finite() || span_m <= 1.0
        {
            return;
        }
        let cell_m = (span_m / (TACTICAL_MAP_SIDE as f32)).max(0.5);
        self.origin = origin;
        self.cell_m = cell_m;
        self.inv_cell = 1.0 / cell_m;
    }

    #[inline(always)]
    fn world_to_cell(&self, x: f32, z: f32) -> Option<(usize, usize)> {
        if !x.is_finite() || !z.is_finite() {
            return None;
        }
        let ix = ((x - self.origin[0]) * self.inv_cell).floor() as isize;
        let iz = ((z - self.origin[1]) * self.inv_cell).floor() as isize;
        if ix < 0
            || iz < 0
            || (ix as usize) >= TACTICAL_MAP_SIDE
            || (iz as usize) >= TACTICAL_MAP_SIDE
        {
            return None;
        }
        Some((ix as usize, iz as usize))
    }

    #[inline]
    pub fn stamp_layer(layer: &mut [f32; TACTICAL_MAP_CELLS], cx: usize, cz: usize, value: f32) {
        if !value.is_finite() || value <= 0.0 {
            return;
        }
        for dz in -1isize..=1 {
            for dx in -1isize..=1 {
                let nx = cx as isize + dx;
                let nz = cz as isize + dz;
                if nx >= 0
                    && nz >= 0
                    && (nx as usize) < TACTICAL_MAP_SIDE
                    && (nz as usize) < TACTICAL_MAP_SIDE
                {
                    let w = match dx.abs() + dz.abs() {
                        0 => 1.0,
                        1 => 0.5,
                        _ => 0.25,
                    };
                    let idx = (nz as usize) * TACTICAL_MAP_SIDE + (nx as usize);
                    layer[idx] = (layer[idx] + value * w).min(1000.0);
                }
            }
        }
    }

    #[inline]
    pub fn stamp_threat(&mut self, x: f32, z: f32, value: f32) {
        if let Some((cx, cz)) = self.world_to_cell(x, z) {
            Self::stamp_layer(&mut self.threat, cx, cz, value);
        }
    }

    #[inline]
    pub fn stamp_ally(&mut self, x: f32, z: f32, value: f32) {
        if let Some((cx, cz)) = self.world_to_cell(x, z) {
            Self::stamp_layer(&mut self.ally, cx, cz, value);
        }
    }

    #[inline]
    pub fn stamp_danger(&mut self, x: f32, z: f32, value: f32) {
        if let Some((cx, cz)) = self.world_to_cell(x, z) {
            Self::stamp_layer(&mut self.danger, cx, cz, value);
            self.active_stamp_ticks = self.active_stamp_ticks.max(240);
        }
    }

    /// Stamps a radial disc on `layer_id` (`0` = Danger, `1` = Threat, `2` = Ally) with linear falloff.
    pub fn stamp_disc(&mut self, layer_id: u16, x: f32, z: f32, radius_m: f32, value: f32) {
        if !x.is_finite() || !z.is_finite() || !value.is_finite() || value <= 0.0 {
            return;
        }
        let r = if radius_m.is_finite() && radius_m > 0.0 {
            radius_m.min(48.0)
        } else {
            0.0
        };
        if r <= self.cell_m {
            if let Some((cx, cz)) = self.world_to_cell(x, z) {
                let layer = match layer_id {
                    AI_INFLUENCE_LAYER_THREAT => &mut self.threat,
                    AI_INFLUENCE_LAYER_ALLY => &mut self.ally,
                    _ => &mut self.danger,
                };
                Self::stamp_layer(layer, cx, cz, value);
                self.active_stamp_ticks = self.active_stamp_ticks.max(240);
            }
            return;
        }
        let min_cx = (((x - r - self.origin[0]) * self.inv_cell).floor() as isize)
            .clamp(0, (TACTICAL_MAP_SIDE - 1) as isize) as usize;
        let max_cx = (((x + r - self.origin[0]) * self.inv_cell).ceil() as isize)
            .clamp(0, (TACTICAL_MAP_SIDE - 1) as isize) as usize;
        let min_cz = (((z - r - self.origin[1]) * self.inv_cell).floor() as isize)
            .clamp(0, (TACTICAL_MAP_SIDE - 1) as isize) as usize;
        let max_cz = (((z + r - self.origin[1]) * self.inv_cell).ceil() as isize)
            .clamp(0, (TACTICAL_MAP_SIDE - 1) as isize) as usize;
        let origin_x = self.origin[0];
        let origin_z = self.origin[1];
        let cell_m = self.cell_m;
        let layer = match layer_id {
            AI_INFLUENCE_LAYER_THREAT => &mut self.threat,
            AI_INFLUENCE_LAYER_ALLY => &mut self.ally,
            _ => &mut self.danger,
        };
        let r2 = r * r;
        let inv_r = 1.0 / r;
        for cz in min_cz..=max_cz {
            let wz = origin_z + ((cz as f32) + 0.5) * cell_m;
            let dz = wz - z;
            for cx in min_cx..=max_cx {
                let wx = origin_x + ((cx as f32) + 0.5) * cell_m;
                let dx = wx - x;
                let d2 = dx * dx + dz * dz;
                if d2 <= r2 {
                    let w = (1.0 - 0.75 * d2.sqrt() * inv_r).clamp(0.15, 1.0);
                    let idx = cz * TACTICAL_MAP_SIDE + cx;
                    layer[idx] = (layer[idx] + value * w).min(1000.0);
                }
            }
        }
        self.active_stamp_ticks = self.active_stamp_ticks.max(240);
    }

    #[inline]
    pub fn sample_layer(&self, layer: &[f32; TACTICAL_MAP_CELLS], x: f32, z: f32) -> f32 {
        let Some((cx, cz)) = self.world_to_cell(x, z) else {
            return 0.0;
        };
        layer[cz * TACTICAL_MAP_SIDE + cx]
    }

    #[inline]
    pub fn sample_threat(&self, x: f32, z: f32) -> f32 {
        self.sample_layer(&self.threat, x, z)
    }

    #[inline]
    pub fn sample_ally(&self, x: f32, z: f32) -> f32 {
        self.sample_layer(&self.ally, x, z)
    }

    #[inline]
    pub fn sample_danger(&self, x: f32, z: f32) -> f32 {
        self.sample_layer(&self.danger, x, z)
    }

    /// Propagates and decays `INFLUENCE_ROWS_PER_TICK` (`16`) rows per tick across all 3 layers.
    pub fn step_sliced_propagation(&mut self) {
        self.active_stamp_ticks = self.active_stamp_ticks.saturating_sub(1);
        for _ in 0..INFLUENCE_ROWS_PER_TICK {
            let r = self.slice_row;
            Self::propagate_single_row(
                &mut self.threat,
                &mut self.prev_row_buf[0..TACTICAL_MAP_SIDE],
                r,
                0.93,
                0.16,
            );
            Self::propagate_single_row(
                &mut self.ally,
                &mut self.prev_row_buf[TACTICAL_MAP_SIDE..TACTICAL_MAP_SIDE * 2],
                r,
                0.92,
                0.16,
            );
            Self::propagate_single_row(
                &mut self.danger,
                &mut self.prev_row_buf[TACTICAL_MAP_SIDE * 2..TACTICAL_MAP_SIDE * 3],
                r,
                0.90,
                0.20,
            );
            self.slice_row = (r + 1) & (TACTICAL_MAP_SIDE - 1);
        }
    }

    fn propagate_single_row(
        grid: &mut [f32; TACTICAL_MAP_CELLS],
        prev_row: &mut [f32],
        r: usize,
        decay: f32,
        diffuse: f32,
    ) {
        let base = r * TACTICAL_MAP_SIDE;
        if r == 0 {
            prev_row.fill(0.0);
        }
        let mut cur_copy = [0.0f32; TACTICAL_MAP_SIDE];
        cur_copy.copy_from_slice(&grid[base..base + TACTICAL_MAP_SIDE]);

        for c in 0..TACTICAL_MAP_SIDE {
            let center = cur_copy[c];
            let left = if c > 0 { cur_copy[c - 1] } else { 0.0 };
            let right = if c + 1 < TACTICAL_MAP_SIDE {
                cur_copy[c + 1]
            } else {
                0.0
            };
            let up = prev_row[c];
            let down = if r + 1 < TACTICAL_MAP_SIDE {
                grid[(r + 1) * TACTICAL_MAP_SIDE + c]
            } else {
                0.0
            };
            let avg_nb = (left + right + up + down) * 0.25;
            let next = (center * (1.0 - diffuse) + avg_nb * diffuse) * decay;
            grid[base + c] = if next > 1.0e-4 { next } else { 0.0 };
        }
        prev_row.copy_from_slice(&cur_copy);
    }

    /// Refreshes active target threat & ally influence stamps for up to 256 sampled entities/tick.
    pub fn stamp_entities_sample(
        &mut self,
        factions: &FactionRegistry,
        hot: &HotAgentArrays,
        aosoa: &AoSoAWorld,
        use_xy: bool,
    ) {
        let mut stamped = 0usize;
        factions.mask_targetable.for_each_entity(|eid| {
            if stamped >= 256 {
                return;
            }
            let p = aosoa.entity_position(eid);
            let z = if use_xy { p[1] } else { p[2] };
            let w = factions.threat_weight(eid);
            self.stamp_threat(p[0], z, w * 0.35);
            stamped += 1;
        });
        let mut ally_stamped = 0usize;
        factions.mask_ai_active.for_each_entity(|eid| {
            if ally_stamped >= 256 || hot.state[eid as usize] == super::blackboard::AI_STATE_DEAD {
                return;
            }
            let p = aosoa.entity_position(eid);
            let z = if use_xy { p[1] } else { p[2] };
            self.stamp_ally(p[0], z, 0.25);
            ally_stamped += 1;
        });
    }
}

/// Pending tactical query request (`Cover`, `Flank`, `Retreat`, `Ambush`).
#[derive(Copy, Clone, Debug, Default)]
pub struct TacticalQueryRequest {
    pub active: bool,
    pub agent_idx: u32,
    pub kind: u16,
    pub req_id: u32,
    pub threat_pos: [f32; 3],
    pub search_radius_m: f32,
}

/// Queued resumable A* / Theta* request for a rich agent.
#[derive(Copy, Clone, Debug, Default)]
pub struct AStarRequest {
    pub agent_idx: u32,
    pub rich_slot: u16,
    pub goal: [f32; 2],
}

/// Resumable Grid A* + Theta* Any-Angle Pathfinder (`<= 256x256` `NavGrid`).
pub struct TacticalAStar {
    g_score: [u16; NAV_MAX_CELLS],
    parent: [u16; NAV_MAX_CELLS],
    /// Bit 15: closed flag; bits `0..15`: generation id (`1..32767`).
    meta: [u16; NAV_MAX_CELLS],
    heap: [(u32, u16); ASTAR_HEAP_CAP],
    heap_len: usize,
    cur_gen: u16,
    active_job: bool,
    active_agent_idx: u32,
    active_rich_slot: u16,
    start_cell: u16,
    goal_cell: u16,
    goal_world: [f32; 2],
    grid_w: usize,
    grid_h: usize,
    queue: [AStarRequest; MAX_ASTAR_QUEUE],
    queue_head: usize,
    queue_tail: usize,
    queue_len: usize,
    pub last_grid_hash: u64,
    pub last_expansions: u32,
    pub paths_completed: u32,
}

impl TacticalAStar {
    pub fn reset_in_place(&mut self) {
        self.g_score.fill(u16::MAX);
        self.parent.fill(u16::MAX);
        self.meta.fill(0);
        self.heap.fill((0, 0));
        self.heap_len = 0;
        self.cur_gen = 1;
        self.active_job = false;
        self.active_agent_idx = u32::MAX;
        self.active_rich_slot = NO_RICH_SLOT;
        self.start_cell = 0;
        self.goal_cell = 0;
        self.goal_world = [0.0; 2];
        self.grid_w = 0;
        self.grid_h = 0;
        self.queue.fill(AStarRequest::default());
        self.queue_head = 0;
        self.queue_tail = 0;
        self.queue_len = 0;
        self.last_grid_hash = 0;
        self.last_expansions = 0;
        self.paths_completed = 0;
    }

    /// Invalidates any in-flight or cached rich paths computed against an older `NavGrid::grid_hash`
    /// (e.g., when `GAME_OP_SCENE_GROUP_SET` toggles a door or a nav circle stamp changes walls).
    pub fn invalidate_for_grid_change(&mut self, new_grid_hash: u64, rich: &mut RichAgentPool) {
        if self.last_grid_hash == new_grid_hash {
            return;
        }
        self.last_grid_hash = new_grid_hash;
        if self.active_job {
            if let Some(r) = rich.get_mut(self.active_rich_slot) {
                if r.entity_idx == self.active_agent_idx {
                    r.astar_state = ASTAR_STATUS_NONE;
                    r.astar_wp_count = 0;
                    r.astar_wp_cursor = 0;
                    r.cached_grid_hash = 0;
                    r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
                }
            }
            self.active_job = false;
            self.heap_len = 0;
        }
        for r in &mut rich.entries {
            if r.entity_idx != u32::MAX
                && r.cached_grid_hash != new_grid_hash
                && matches!(r.astar_state, ASTAR_STATUS_READY | ASTAR_STATUS_FAILED)
            {
                r.astar_state = ASTAR_STATUS_NONE;
                r.astar_wp_count = 0;
                r.astar_wp_cursor = 0;
                r.cached_grid_hash = 0;
                r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
            }
        }
    }

    pub fn enqueue(
        &mut self,
        agent_idx: u32,
        rich_slot: u16,
        goal: [f32; 2],
        rich: &mut RichAgentPool,
    ) -> bool {
        if rich_slot == NO_RICH_SLOT || !goal[0].is_finite() || !goal[1].is_finite() {
            return false;
        }
        if self.active_job && self.active_agent_idx == agent_idx {
            if let Some(r) = rich.get_mut(rich_slot) {
                r.astar_goal = goal;
                r.astar_state = ASTAR_STATUS_PENDING;
            }
            return true;
        }
        // Update existing queued entry for this agent if present
        for i in 0..self.queue_len {
            let idx = (self.queue_head + i) % MAX_ASTAR_QUEUE;
            if self.queue[idx].agent_idx == agent_idx {
                self.queue[idx].goal = goal;
                self.queue[idx].rich_slot = rich_slot;
                if let Some(r) = rich.get_mut(rich_slot) {
                    r.astar_goal = goal;
                    r.astar_state = ASTAR_STATUS_PENDING;
                }
                return true;
            }
        }
        if self.queue_len >= MAX_ASTAR_QUEUE {
            return false;
        }
        self.queue[self.queue_tail] = AStarRequest {
            agent_idx,
            rich_slot,
            goal,
        };
        self.queue_tail = (self.queue_tail + 1) % MAX_ASTAR_QUEUE;
        self.queue_len += 1;
        if let Some(r) = rich.get_mut(rich_slot) {
            r.astar_goal = goal;
            r.astar_state = ASTAR_STATUS_PENDING;
        }
        true
    }

    pub fn cancel_agent(&mut self, agent_idx: u32) {
        if self.active_job && self.active_agent_idx == agent_idx {
            self.active_job = false;
            self.heap_len = 0;
        }
        for i in 0..self.queue_len {
            let idx = (self.queue_head + i) % MAX_ASTAR_QUEUE;
            if self.queue[idx].agent_idx == agent_idx {
                self.queue[idx].agent_idx = u32::MAX;
            }
        }
    }

    #[inline(always)]
    fn is_seen(&self, cell: usize) -> bool {
        (self.meta[cell] & 0x7FFF) == self.cur_gen
    }

    #[inline(always)]
    fn is_closed(&self, cell: usize) -> bool {
        self.meta[cell] == (0x8000 | self.cur_gen)
    }

    #[inline(always)]
    fn set_open(&mut self, cell: usize, g: u16, parent: u16) {
        self.g_score[cell] = g;
        self.parent[cell] = parent;
        self.meta[cell] = self.cur_gen;
    }

    #[inline(always)]
    fn set_closed(&mut self, cell: usize) {
        self.meta[cell] = 0x8000 | self.cur_gen;
    }

    #[inline]
    fn heap_push(&mut self, f: u32, cell: u16) {
        if self.heap_len >= ASTAR_HEAP_CAP {
            return;
        }
        let mut i = self.heap_len;
        self.heap[i] = (f, cell);
        self.heap_len += 1;
        while i > 0 {
            let p = (i - 1) >> 1;
            if self.heap[i].0 < self.heap[p].0 {
                self.heap.swap(i, p);
                i = p;
            } else {
                break;
            }
        }
    }

    #[inline]
    fn heap_pop(&mut self) -> Option<(u32, u16)> {
        if self.heap_len == 0 {
            return None;
        }
        let top = self.heap[0];
        self.heap_len -= 1;
        if self.heap_len > 0 {
            self.heap[0] = self.heap[self.heap_len];
            let mut i = 0;
            loop {
                let l = (i << 1) + 1;
                if l >= self.heap_len {
                    break;
                }
                let r = l + 1;
                let mut best = l;
                if r < self.heap_len && self.heap[r].0 < self.heap[l].0 {
                    best = r;
                }
                if self.heap[best].0 < self.heap[i].0 {
                    self.heap.swap(i, best);
                    i = best;
                } else {
                    break;
                }
            }
        }
        Some(top)
    }

    #[inline(always)]
    fn octile_h(ix: usize, iz: usize, gx: usize, gz: usize) -> u32 {
        let dx = ix.abs_diff(gx) as u32;
        let dz = iz.abs_diff(gz) as u32;
        let (min_d, max_d) = if dx < dz { (dx, dz) } else { (dz, dx) };
        min_d * 7 + (max_d - min_d) * 5
    }

    fn begin_next_job(
        &mut self,
        grid: &NavGrid,
        aosoa: &AoSoAWorld,
        rich: &mut RichAgentPool,
        use_xy: bool,
    ) -> bool {
        while self.queue_len > 0 {
            let req = self.queue[self.queue_head];
            self.queue_head = (self.queue_head + 1) % MAX_ASTAR_QUEUE;
            self.queue_len -= 1;
            if req.agent_idx == u32::MAX {
                continue;
            }
            let Some(r) = rich.get_mut(req.rich_slot) else {
                continue;
            };
            if r.entity_idx != req.agent_idx {
                continue;
            }
            let pos = aosoa.entity_position(req.agent_idx);
            let sx_f = pos[0];
            let sz_f = if use_xy { pos[1] } else { pos[2] };

            let (six, siz) = grid.world_to_cell_interior(sx_f, sz_f);
            let Some((spx, spz)) = grid.snap_seed_to_passable(six, siz) else {
                r.astar_state = ASTAR_STATUS_FAILED;
                continue;
            };
            let (gix, giz) = grid.world_to_cell_interior(req.goal[0], req.goal[1]);
            let Some((gpx, gpz)) = grid.snap_seed_to_passable(gix, giz) else {
                r.astar_state = ASTAR_STATUS_FAILED;
                continue;
            };

            let w = grid.desc.w as usize;
            let h = grid.desc.h as usize;
            let sc = spz as usize * w + spx as usize;
            let gc = gpz as usize * w + gpx as usize;

            // Direct Theta* line-of-sight fast path when unobstructed!
            if grid.grid_line_of_sight(sx_f, sz_f, req.goal[0], req.goal[1]) {
                r.astar_waypoints[0] = req.goal;
                r.astar_wp_count = 1;
                r.astar_wp_cursor = 0;
                r.astar_state = ASTAR_STATUS_READY;
                r.cached_grid_hash = grid.grid_hash;
                self.paths_completed += 1;
                continue;
            }

            self.cur_gen = self.cur_gen.wrapping_add(1);
            if self.cur_gen >= 0x7FFF || self.cur_gen == 0 {
                self.meta.fill(0);
                self.cur_gen = 1;
            }
            self.heap_len = 0;
            self.grid_w = w;
            self.grid_h = h;
            self.start_cell = sc as u16;
            self.goal_cell = gc as u16;
            self.goal_world = req.goal;
            self.active_agent_idx = req.agent_idx;
            self.active_rich_slot = req.rich_slot;
            self.active_job = true;

            self.set_open(sc, 0, u16::MAX);
            let h0 = Self::octile_h(spx as usize, spz as usize, gpx as usize, gpz as usize);
            self.heap_push(h0, sc as u16);
            return true;
        }
        false
    }

    /// Advances resumable A* + Theta* by up to `budget_expansions` nodes this tick.
    pub fn step(
        &mut self,
        grid: &NavGrid,
        aosoa: &AoSoAWorld,
        rich: &mut RichAgentPool,
        budget_expansions: u32,
        use_xy: bool,
    ) -> u32 {
        if self.last_grid_hash == 0 {
            self.last_grid_hash = grid.grid_hash;
        } else if self.last_grid_hash != grid.grid_hash {
            self.invalidate_for_grid_change(grid.grid_hash, rich);
        }
        let cap = budget_expansions.max(1);
        let mut expanded = 0u32;

        while expanded < cap {
            if !self.active_job && !self.begin_next_job(grid, aosoa, rich, use_xy) {
                break;
            }
            if grid.desc.w as usize != self.grid_w || grid.desc.h as usize != self.grid_h {
                self.active_job = false;
                continue;
            }
            let w = self.grid_w;
            let h = self.grid_h;
            let gx = (self.goal_cell as usize) % w;
            let gz = (self.goal_cell as usize) / w;

            let Some((_, cur_u16)) = self.heap_pop() else {
                if let Some(r) = rich.get_mut(self.active_rich_slot) {
                    if r.entity_idx == self.active_agent_idx {
                        r.astar_state = ASTAR_STATUS_FAILED;
                    }
                }
                self.active_job = false;
                continue;
            };
            let cur = cur_u16 as usize;
            if self.is_closed(cur) {
                continue;
            }
            self.set_closed(cur);
            expanded += 1;

            if cur_u16 == self.goal_cell {
                self.finish_and_smooth_path(grid, rich);
                self.active_job = false;
                self.paths_completed += 1;
                continue;
            }

            let cx = cur % w;
            let cz = cur / w;
            let g_cur = self.g_score[cur];
            let p_cur = self.parent[cur];

            const DIRS: [(isize, isize, u32); 8] = [
                (1, 0, 5),
                (1, 1, 7),
                (0, 1, 5),
                (-1, 1, 7),
                (-1, 0, 5),
                (-1, -1, 7),
                (0, -1, 5),
                (1, -1, 7),
            ];

            for &(dx, dz, base_step) in &DIRS {
                let nx = cx as isize + dx;
                let nz = cz as isize + dz;
                if nx < 1 || nz < 1 || (nx as usize) + 1 >= w || (nz as usize) + 1 >= h {
                    continue;
                }
                let unx = nx as usize;
                let unz = nz as usize;
                let nb = unz * w + unx;
                let nb_cost = grid.cost[nb];
                if nb_cost == NAV_WALL || self.is_closed(nb) {
                    continue;
                }
                // Corner-cutting prevention on diagonals
                if dx != 0
                    && dz != 0
                    && (grid.cost[cz * w + unx] == NAV_WALL || grid.cost[unz * w + cx] == NAV_WALL)
                {
                    continue;
                }

                let cost_mul = (nb_cost as u32).clamp(1, 16);
                let mut cand_parent = cur_u16;
                let mut cand_g = (g_cur as u32).saturating_add(base_step * cost_mul);

                // Theta* Path 2: line-of-sight shortcut from `parent[cur]` directly to `nb`
                if p_cur != u16::MAX && nb_cost == 1 {
                    let px = (p_cur as usize) % w;
                    let pz = (p_cur as usize) / w;
                    let p_wx = grid.desc.origin[0] + ((px as f32) + 0.5) * grid.desc.cell_m;
                    let p_wz = grid.desc.origin[1] + ((pz as f32) + 0.5) * grid.desc.cell_m;
                    let n_wx = grid.desc.origin[0] + ((unx as f32) + 0.5) * grid.desc.cell_m;
                    let n_wz = grid.desc.origin[1] + ((unz as f32) + 0.5) * grid.desc.cell_m;
                    if grid.grid_line_of_sight_max_cost(p_wx, p_wz, n_wx, n_wz, 1) {
                        let ddx = unx as f32 - px as f32;
                        let ddz = unz as f32 - pz as f32;
                        let euclid_5 = ((ddx * ddx + ddz * ddz).sqrt() * 5.0 + 0.5) as u32;
                        let theta_g =
                            (self.g_score[p_cur as usize] as u32).saturating_add(euclid_5);
                        if theta_g < cand_g {
                            cand_g = theta_g;
                            cand_parent = p_cur;
                        }
                    }
                }

                let clamped_g = cand_g.min((u16::MAX - 1) as u32) as u16;
                if !self.is_seen(nb) || clamped_g < self.g_score[nb] {
                    self.set_open(nb, clamped_g, cand_parent);
                    let h_val = Self::octile_h(unx, unz, gx, gz);
                    self.heap_push((clamped_g as u32).saturating_add(h_val), nb as u16);
                }
            }
        }

        self.last_expansions = expanded;
        expanded
    }

    fn finish_and_smooth_path(&self, grid: &NavGrid, rich: &mut RichAgentPool) {
        let Some(r) = rich.get_mut(self.active_rich_slot) else {
            return;
        };
        if r.entity_idx != self.active_agent_idx {
            return;
        }
        let w = self.grid_w;
        let ox = grid.desc.origin[0];
        let oz = grid.desc.origin[1];
        let cm = grid.desc.cell_m;

        // Walk back parent chain on stack buffer (`<= 256` Theta* vertices)
        const MAX_RAW_VERTICES: usize = 256;
        let mut raw = [[0.0f32; 2]; MAX_RAW_VERTICES];
        let mut raw_len = 0usize;
        let mut cur = self.goal_cell;
        while cur != u16::MAX && raw_len < MAX_RAW_VERTICES {
            let cx = (cur as usize) % w;
            let cz = (cur as usize) / w;
            let pt = if cur == self.goal_cell {
                self.goal_world
            } else {
                [ox + ((cx as f32) + 0.5) * cm, oz + ((cz as f32) + 0.5) * cm]
            };
            raw[raw_len] = pt;
            raw_len += 1;
            if cur == self.start_cell {
                break;
            }
            cur = self.parent[cur as usize];
        }
        if raw_len == 0 {
            r.astar_state = ASTAR_STATUS_FAILED;
            return;
        }
        raw[..raw_len].reverse();

        // String-pull Theta* smoothing over `raw` and store forward waypoints (skipping start)
        let mut out_cnt = 0usize;
        let mut anchor = 0usize;
        while anchor + 1 < raw_len && out_cnt < RICH_ASTAR_MAX_WAYPOINTS {
            let mut farthest = anchor + 1;
            let mut j = raw_len - 1;
            while j > anchor + 1 {
                if grid.grid_line_of_sight(raw[anchor][0], raw[anchor][1], raw[j][0], raw[j][1]) {
                    farthest = j;
                    break;
                }
                j -= 1;
            }
            r.astar_waypoints[out_cnt] = raw[farthest];
            out_cnt += 1;
            anchor = farthest;
        }
        if out_cnt == 0 {
            r.astar_waypoints[0] = self.goal_world;
            out_cnt = 1;
        }
        r.astar_wp_count = out_cnt as u8;
        r.astar_wp_cursor = 0;
        r.astar_state = ASTAR_STATUS_READY;
        r.cached_grid_hash = grid.grid_hash;
    }
}

/// Container combining influence maps, budgeted tactical queries, and resumable A*/Theta*.
pub struct TacticalWorld {
    pub influence: TacticalInfluenceMaps,
    pub queries: [TacticalQueryRequest; MAX_TACTICAL_QUERIES],
    pub query_count: usize,
    pub astar: TacticalAStar,
}

impl TacticalWorld {
    pub fn reset_in_place(&mut self) {
        self.influence.reset_in_place();
        self.queries.fill(TacticalQueryRequest::default());
        self.query_count = 0;
        self.astar.reset_in_place();
    }

    pub fn push_query(&mut self, req: TacticalQueryRequest) -> bool {
        if !req.threat_pos.iter().all(|v| v.is_finite()) {
            return false;
        }
        // Replace pending query for same agent if present
        for q in &mut self.queries[..self.query_count] {
            if q.active && q.agent_idx == req.agent_idx {
                *q = req;
                return true;
            }
        }
        if self.query_count >= MAX_TACTICAL_QUERIES {
            return false;
        }
        self.queries[self.query_count] = req;
        self.query_count += 1;
        true
    }

    /// Evaluates queued tactical queries (`Cover`, `Flank`, `Retreat`, `Ambush`) within the
    /// remaining `los_rays_per_tick` budget.
    #[allow(clippy::too_many_arguments)]
    pub fn step_queries<F: FnMut(AiFlightRecord)>(
        &mut self,
        scene: &StaticScene,
        nav_grid: Option<&NavGrid>,
        aosoa: &AoSoAWorld,
        entities: Option<&EntityRegistry>,
        hot: &HotAgentArrays,
        rich: &mut RichAgentPool,
        budget: &AiBudgetConfig,
        mut events: Option<&mut GameEventBuffer>,
        tick: u32,
        los_rays_used: &mut u32,
        mut record_flight: F,
    ) {
        if self.query_count == 0 {
            return;
        }
        let use_xy = scene.ground_axes()[1] == 1;
        let los_cap = budget.los_rays_per_tick;

        for qi in 0..self.query_count {
            let req = self.queries[qi];
            if !req.active {
                continue;
            }
            let a_idx = req.agent_idx as usize;
            if a_idx >= WORLD_MAX_ENTITIES {
                continue;
            }
            let apos = aosoa.entity_position(req.agent_idx);
            let r = req.search_radius_m.clamp(3.0, 40.0);
            let threat = req.threat_pos;
            let t_eye = if use_xy {
                threat
            } else {
                [threat[0], threat[1] + 1.2, threat[2]]
            };

            let (best_pt, best_score, found) = self.evaluate_single_query(
                req.kind,
                apos,
                threat,
                t_eye,
                r,
                scene,
                nav_grid,
                aosoa,
                hot,
                req.agent_idx,
                use_xy,
                los_cap,
                los_rays_used,
            );

            if found {
                if let Some(rich_agent) = rich.get_mut(hot.rich_slot[a_idx]) {
                    rich_agent.tactical_pos = best_pt;
                    rich_agent.tactical_query_kind = req.kind;
                    rich_agent.tactical_req_id = req.req_id;
                    rich_agent.mem_flags |= RICH_MEM_TACTICAL_VALID;
                }
            }

            push_game_event_opt(
                events.as_deref_mut(),
                GameEvent {
                    kind: GAME_EVENT_AI_TACTICAL_RESULT,
                    flags: if found { 1 } else { 0 },
                    aux16: req.kind,
                    a: resolve_handle_for_idx(req.agent_idx, entities),
                    b: req.req_id,
                    pos: best_pt,
                    magnitude: best_score,
                    tick,
                },
            );
            record_flight(AiFlightRecord {
                tick,
                entity: req.agent_idx,
                kind: AI_FLIGHT_TACTICAL,
                brain_kind: hot.brain_kind(a_idx),
                from_state: hot.state[a_idx],
                to_state: hot.state[a_idx],
                target: req.req_id,
                pos: best_pt,
                value: best_score,
            });
        }
        self.query_count = 0;
    }

    #[allow(clippy::too_many_arguments)]
    fn evaluate_single_query(
        &self,
        kind: u16,
        apos: [f32; 3],
        threat: [f32; 3],
        t_eye: [f32; 3],
        radius: f32,
        scene: &StaticScene,
        nav_grid: Option<&NavGrid>,
        aosoa: &AoSoAWorld,
        hot: &HotAgentArrays,
        agent_idx: u32,
        use_xy: bool,
        los_cap: u32,
        los_rays_used: &mut u32,
    ) -> ([f32; 3], f32, bool) {
        let mut best_pos = apos;
        let mut best_score = f32::NEG_INFINITY;
        let mut found = false;

        let az_agent = if use_xy { apos[1] } else { apos[2] };
        let tz = if use_xy { threat[1] } else { threat[2] };
        let to_agent_x = apos[0] - threat[0];
        let to_agent_z = az_agent - tz;
        let ta_len = (to_agent_x * to_agent_x + to_agent_z * to_agent_z)
            .sqrt()
            .max(1.0e-4);
        let ta_nx = to_agent_x / ta_len;
        let ta_nz = to_agent_z / ta_len;
        let fwd_hint = agent_ground_forward(aosoa, agent_idx, scene.ground_axes());
        let _ = (hot, fwd_hint);

        let radii = [radius * 0.35, radius * 0.65, radius * 0.95];
        const ANGLES: usize = 12;
        let angle_offset = (agent_idx as usize) % ANGLES;

        for &rad in &radii {
            for step_i in 0..ANGLES {
                let ai = (step_i + angle_offset) % ANGLES;
                let ang = (ai as f32) * (core::f32::consts::TAU / (ANGLES as f32));
                let (c, s) = crate::physics::det_cos_sin(ang);
                let cx = apos[0] + c * rad;
                let cz = az_agent + s * rad;

                // Reject wall cells on NavGrid when available
                if let Some(grid) = nav_grid {
                    let Some((gx, gz)) = grid.world_to_cell_raw(cx, cz) else {
                        continue;
                    };
                    let w = grid.desc.w as usize;
                    if grid.cost[gz * w + gx] == NAV_WALL {
                        continue;
                    }
                }

                let cand = if use_xy {
                    [cx, cz, apos[2]]
                } else {
                    [cx, apos[1], cz]
                };
                let cand_eye = if use_xy {
                    cand
                } else {
                    [cand[0], cand[1] + 1.2, cand[2]]
                };

                let inf_threat = self.influence.sample_threat(cx, cz);
                let inf_danger = self.influence.sample_danger(cx, cz);
                let inf_ally = self.influence.sample_ally(cx, cz);

                let dx_t = cx - threat[0];
                let dz_t = cz - tz;
                let dist_t = (dx_t * dx_t + dz_t * dz_t).sqrt();
                let dc_x = cx - apos[0];
                let dc_z = cz - az_agent;
                let dc_len = (dc_x * dc_x + dc_z * dc_z).sqrt().max(1.0e-4);
                // TPS directness: +1 moving directly toward threat, -1 directly away from threat
                let directness = (dc_x / dc_len) * (-ta_nx) + (dc_z / dc_len) * (-ta_nz);

                let score = match kind {
                    AI_TACTICAL_QUERY_COVER => {
                        let occluded = if *los_rays_used < los_cap {
                            *los_rays_used += 1;
                            scene.segment_blocked(cand_eye, t_eye, GCOL_SHAPE_FLAG_PHYS, 0)
                        } else {
                            false
                        };
                        if !occluded {
                            continue;
                        }
                        100.0 - rad * 0.6 - (inf_threat + inf_danger) * 8.0 + dist_t * 0.5
                    }
                    AI_TACTICAL_QUERY_FLANK => {
                        let len_c = dist_t.max(1.0e-4);
                        let dot = (dx_t / len_c) * ta_nx + (dz_t / len_c) * ta_nz;
                        let flank_align = 1.0 - dot; // 1.0 perpendicular, 2.0 behind threat
                        let has_los = if *los_rays_used < los_cap {
                            *los_rays_used += 1;
                            !scene.segment_blocked(cand_eye, t_eye, GCOL_SHAPE_FLAG_PHYS, 0)
                        } else {
                            nav_grid.is_some_and(|g| g.grid_line_of_sight(cx, cz, threat[0], tz))
                        };
                        if !has_los {
                            continue;
                        }
                        flank_align * 40.0
                            - (dist_t - ta_len * 0.85).abs() * 0.8
                            - (inf_danger * 6.0)
                    }
                    AI_TACTICAL_QUERY_RETREAT => {
                        if directness > -0.5 {
                            continue;
                        }
                        dist_t * 2.5 + inf_ally * 6.0
                            - (inf_threat + inf_danger) * 10.0
                            - directness * 15.0
                            - rad * 0.25
                    }
                    AI_TACTICAL_QUERY_AMBUSH => {
                        let occluded = if *los_rays_used < los_cap {
                            *los_rays_used += 1;
                            scene.segment_blocked(cand_eye, t_eye, GCOL_SHAPE_FLAG_PHYS, 0)
                        } else {
                            nav_grid.is_some_and(|g| !g.grid_line_of_sight(cx, cz, threat[0], tz))
                        };
                        let cover_bonus = if occluded { 35.0 } else { 0.0 };
                        cover_bonus + (25.0 - (dist_t - 12.0).abs())
                            - (inf_danger + inf_threat) * 6.0
                            + inf_ally * 2.0
                    }
                    _ => -rad,
                };

                if score > best_score {
                    best_score = score;
                    best_pos = cand;
                    found = true;
                }
            }
        }
        (best_pos, if found { best_score } else { 0.0 }, found)
    }
}
