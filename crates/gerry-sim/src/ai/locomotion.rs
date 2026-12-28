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
    AI_STATE_PATROL, AI_STATE_RETURN_HOME, ASTAR_STATUS_READY, NO_RICH_SLOT,
    RICH_MEM_HOME_VALID, RICH_MEM_LKP_VALID, RICH_MEM_NOISE_VALID, RICH_MEM_TACTICAL_VALID,
};
use super::factions::FactionRegistry;
use super::perception::{agent_known_target_pos, resolve_live_idx};
use super::tactical::TacticalInfluenceMaps;
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::arena::FrameBumpArena;
use crate::entities::EntityRegistry;
use crate::nav::grid::NavGrid;
use crate::nav::{FlowQuery, NavWorld};
use crate::physics::det_cos_sin;
use gerry_abi::{AiBudgetConfig, AI_LOD_CROWD, AI_LOD_DORMANT, NAV_AT_GOAL, NAV_UNREACHED, NAV_WALL};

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

        let cong_u16 = CONGESTION_CELLS.div_ceil(2);
        let n_u16 = CONGESTION_CELLS + (CONGESTION_CELLS + 2) + total + cong_u16;
        let raw = arena.alloc_uninit_slice::<u16>(n_u16)?;
        for s in raw.iter_mut() {
            s.write(0);
        }
        // SAFETY: All `n_u16` slots initialized via `write(0)`.
        let buf = unsafe { core::slice::from_raw_parts_mut(raw.as_mut_ptr() as *mut u16, n_u16) };
        let (counts, rest) = buf.split_at_mut(CONGESTION_CELLS);
        let (cell_start, rest) = rest.split_at_mut(CONGESTION_CELLS + 2);
        let (sorted_ids_full, cong_words) = rest.split_at_mut(total);
        let sorted_ids = &mut sorted_ids_full[..total];
        let congestion = unsafe {
            core::slice::from_raw_parts_mut(cong_words.as_mut_ptr() as *mut u8, CONGESTION_CELLS)
        };

        let max_c = (hw as i32) - 1;
        let max_f = max_c as f32;

        factions.mask_ai_active.for_each_entity(|eid| {
            let p = aosoa.entity_position(eid);
            let x = p[0];
            let z = if use_xy { p[1] } else { p[2] };
            if !x.is_finite() || !z.is_finite() {
                return;
            }
            let cx = (((x - win_ox) * inv_cell + 1.0).clamp(0.0, max_f) as i32).clamp(0, max_c)
                as usize;
            let cz = (((z - win_oz) * inv_cell + 1.0).clamp(0.0, max_f) as i32).clamp(0, max_c)
                as usize;
            let cell = cz * hw + cx;
            counts[cell] = counts[cell].saturating_add(1);
            congestion[cell] = congestion[cell].saturating_add(1);
        });

        let mut running = 0u16;
        for c in 0..CONGESTION_CELLS {
            cell_start[c] = running;
            running = running.saturating_add(counts[c]);
            counts[c] = cell_start[c];
        }
        cell_start[CONGESTION_CELLS] = running;
        cell_start[CONGESTION_CELLS + 1] = running;

        factions.mask_ai_active.for_each_entity(|eid| {
            let p = aosoa.entity_position(eid);
            let x = p[0];
            let z = if use_xy { p[1] } else { p[2] };
            if !x.is_finite() || !z.is_finite() {
                return;
            }
            let cx = (((x - win_ox) * inv_cell + 1.0).clamp(0.0, max_f) as i32).clamp(0, max_c)
                as usize;
            let cz = (((z - win_oz) * inv_cell + 1.0).clamp(0.0, max_f) as i32).clamp(0, max_c)
                as usize;
            let cell = cz * hw + cx;
            let dst = counts[cell] as usize;
            if dst < total {
                sorted_ids[dst] = eid as u16;
                counts[cell] = counts[cell].saturating_add(1);
            }
        });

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
        let cx = (((x - self.win_ox) * self.inv_cell + 1.0).clamp(0.0, max_f) as i32)
            .clamp(0, max_c);
        let cz = (((z - self.win_oz) * self.inv_cell + 1.0).clamp(0.0, max_f) as i32)
            .clamp(0, max_c);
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

/// Evaluates 16-slot Context Steering + ORCA-lite avoidance + NavGrid wall repulsion
/// for active agents, updating `desired_vel`, `AoSoAWorld::motion`, and optionally integrating
/// kinematic positions cleanly with wall sliding.
#[allow(clippy::too_many_arguments)]
pub fn step_locomotion(
    factions: &FactionRegistry,
    aosoa: &mut AoSoAWorld,
    arena: &mut FrameBumpArena,
    entities: Option<&EntityRegistry>,
    hot: &mut HotAgentArrays,
    rich: &mut RichAgentPool,
    defs: &AgentDefTable,
    nav: Option<&NavWorld>,
    influence: &TacticalInfluenceMaps,
    budget: &AiBudgetConfig,
    focus_pos: [f32; 3],
    dt_step: f32,
    tick: u32,
    use_xy: bool,
    auto_integrate_positions: bool,
) {
    if factions.mask_ai_active.is_empty() || !dt_step.is_finite() || dt_step <= 0.0 {
        return;
    }

    let mark = arena.mark();
    let focus_2d = if use_xy {
        [focus_pos[0], focus_pos[1]]
    } else {
        [focus_pos[0], focus_pos[2]]
    };
    let neighbor_idx = LocomotionNeighborIndex::build(arena, factions, aosoa, focus_2d, use_xy);
    let slot_dirs = context_slot_dirs();
    let nav_grid = nav.map(|n| &n.grid);

    let mut near_orca_evals = 0u32;
    let orca_cap = budget.avoid_max_near;

    factions.mask_ai_active.for_each_entity(|agent_idx| {
        let a_idx = agent_idx as usize;
        if a_idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let state = hot.state[a_idx];
        if state == AI_STATE_DEAD {
            hot.set_desired_vel(a_idx, 0.0, 0.0);
            aosoa.set_entity_velocity(agent_idx, [0.0; 3]);
            return;
        }

        let def = defs.get(hot.archetype[a_idx]);
        let apos = aosoa.entity_position(agent_idx);
        let ax = apos[0];
        let az = if use_xy { apos[1] } else { apos[2] };
        let rslot = hot.rich_slot[a_idx];

        let (goal_dir, desired_speed) = compute_goal_direction(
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
            nav,
            use_xy,
        );

        let lod = hot.lod_tier(a_idx);
        let do_context_orca =
            (rslot != NO_RICH_SLOT || lod <= AI_LOD_CROWD) && near_orca_evals < orca_cap;

        let (mut vx, mut vz) = if desired_speed <= 1.0e-4 {
            (0.0f32, 0.0f32)
        } else if !do_context_orca || lod == AI_LOD_DORMANT {
            (goal_dir[0] * desired_speed, goal_dir[1] * desired_speed)
        } else {
            near_orca_evals += 1;
            compute_context_and_orca_vel(
                agent_idx,
                a_idx,
                ax,
                az,
                goal_dir,
                desired_speed,
                def.separation_radius,
                &slot_dirs,
                aosoa,
                neighbor_idx.as_ref(),
                nav_grid,
                influence,
                rich.get(rslot),
                use_xy,
                tick,
            )
        };

        if rslot != NO_RICH_SLOT && desired_speed > 0.1 {
            let speed_sq = vx * vx + vz * vz;
            if let Some(r) = rich.get_mut(rslot) {
                if speed_sq < (desired_speed * 0.22) * (desired_speed * 0.22) {
                    r.stuck_ticks = r.stuck_ticks.saturating_add(1);
                    if r.stuck_ticks >= 4 {
                        let sign = if (agent_idx & 1) == 0 { 1.0f32 } else { -1.0f32 };
                        let perp_x = -goal_dir[1] * sign;
                        let perp_z = goal_dir[0] * sign;
                        vx = (goal_dir[0] * 0.7 + perp_x * 0.65) * desired_speed * 0.85;
                        vz = (goal_dir[1] * 0.7 + perp_z * 0.65) * desired_speed * 0.85;
                    }
                } else {
                    r.stuck_ticks = 0;
                }
            }
        }

        hot.set_desired_vel(a_idx, vx, vz);

        let c = a_idx >> 2;
        let l = a_idx & 3;
        aosoa.motion[c].vel_x[l] = vx;
        if use_xy {
            aosoa.motion[c].vel_y[l] = vz;
        } else {
            aosoa.motion[c].vel_z[l] = vz;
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
            aosoa.transforms[c].curr_qx[l] = q[0];
            aosoa.transforms[c].curr_qy[l] = q[1];
            aosoa.transforms[c].curr_qz[l] = q[2];
            aosoa.transforms[c].curr_qw[l] = q[3];
        }

        if auto_integrate_positions {
            integrate_agent_with_wall_slide(aosoa, agent_idx, vx, vz, dt_step, nav_grid, use_xy);
        }
    });

    arena.rewind(mark);
}

#[allow(clippy::too_many_arguments)]
fn sample_nav_slot_dir(
    nav: Option<&NavWorld>,
    nav_slot: Option<u8>,
    ax: f32,
    az: f32,
) -> Option<[f32; 2]> {
    let (n, slot) = (nav?, nav_slot?);
    let s = slot as usize;
    if n.slot_is_ready(s) {
        let (code, dir) = n.sample_flow_smooth(s, ax, az);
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
    nav: Option<&NavWorld>,
    nav_slot: Option<u8>,
    use_xy: bool,
) -> ([f32; 2], f32) {
    let tz = if use_xy { target_pt[1] } else { target_pt[2] };
    let tx = target_pt[0];

    if let Some(r) = rich.get_mut(rslot) {
        if r.astar_state == ASTAR_STATUS_READY && r.astar_wp_cursor < r.astar_wp_count {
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

    if let Some(dir) = sample_nav_slot_dir(nav, nav_slot, ax, az) {
        return (dir, speed);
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
    _agent_idx: u32,
    a_idx: usize,
    state: u8,
    ax: f32,
    az: f32,
    def: &super::archetype::AgentDef,
    hot: &HotAgentArrays,
    rich: &mut RichAgentPool,
    entities: Option<&EntityRegistry>,
    aosoa: &AoSoAWorld,
    nav: Option<&NavWorld>,
    use_xy: bool,
) -> ([f32; 2], f32) {
    let rslot = hot.rich_slot[a_idx];
    let speed = def.move_speed;
    let nav_slot = hot.nav_slot(a_idx);

    match state {
        AI_STATE_IDLE => ([0.0, 0.0], 0.0),
        AI_STATE_PATROL => {
            if let Some(dir) = sample_nav_slot_dir(nav, nav_slot, ax, az) {
                (dir, speed * 0.65)
            } else {
                ([0.0, 0.0], 0.0)
            }
        }
        AI_STATE_RETURN_HOME => {
            if let Some(r) = rich.get(rslot) {
                if (r.mem_flags & RICH_MEM_HOME_VALID) != 0 {
                    let hz = if use_xy { r.home_pos[1] } else { r.home_pos[2] };
                    let dx = r.home_pos[0] - ax;
                    let dz = hz - az;
                    let d2 = dx * dx + dz * dz;
                    if d2 > 1.0 {
                        let inv = 1.0 / d2.sqrt();
                        return ([dx * inv, dz * inv], speed);
                    }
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
                follow_astar_or_direct(tp, ax, az, speed, rslot, rich, nav, nav_slot, use_xy)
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
                return follow_astar_or_direct(tp, ax, az, speed, rslot, rich, nav, nav_slot, use_xy);
            }
            if let Some((tp, _)) =
                agent_known_target_pos(a_idx, hot, rich.get(rslot), entities, aosoa)
            {
                follow_astar_or_direct(tp, ax, az, speed, rslot, rich, nav, nav_slot, use_xy)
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
                return follow_astar_or_direct(tp, ax, az, speed, rslot, rich, nav, nav_slot, use_xy);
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
                follow_astar_or_direct(tp, ax, az, speed, rslot, rich, nav, nav_slot, use_xy)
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
    nav_grid: Option<&NavGrid>,
    influence: &TacticalInfluenceMaps,
    _rich: Option<&RichAgentData>,
    use_xy: bool,
    _tick: u32,
) -> (f32, f32) {
    let mut interest = [0.0f32; NUM_CONTEXT_SLOTS];
    let mut danger = [0.0f32; NUM_CONTEXT_SLOTS];

    // 1. Populate interest map from goal direction
    for i in 0..NUM_CONTEXT_SLOTS {
        let dot = goal_dir[0] * slot_dirs[i][0] + goal_dir[1] * slot_dirs[i][1];
        interest[i] = (dot * 0.8 + 0.2).max(0.0);
    }

    // 2. NavGrid wall repulsion & obstacle danger slots
    if let Some(grid) = nav_grid {
        let cm = grid.desc.cell_m;
        let w = grid.desc.w as usize;
        for (i, d) in slot_dirs.iter().enumerate() {
            for &probe in &[0.65f32, 1.35f32] {
                let px = ax + d[0] * (probe * cm.max(0.8));
                let pz = az + d[1] * (probe * cm.max(0.8));
                let blocked = match grid.world_to_cell_raw(px, pz) {
                    Some((ix, iz)) => grid.cost[iz * w + ix] == NAV_WALL,
                    None => true,
                };
                if blocked {
                    danger[i] = danger[i].max(if probe < 1.0 { 0.95 } else { 0.50 });
                }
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

            // ORCA-lite velocity-obstacle projection over time horizon `tau = 1.2 s`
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
            if dist < min_sep || approach > 0.05 {
                // Starboard (right-hand) lateral bias breaks exact head-on deadlocks cleanly!
                let cross = dir_x * goal_dir[1] - dir_z * goal_dir[0];
                let star_x = -dir_z;
                let star_z = dir_x;
                let lat_push = if cross.abs() < 0.22 { 0.85 } else { 0.25 };

                let push = if dist < min_sep {
                    (min_sep - dist) * 2.5 + 0.5
                } else {
                    (approach * prox * 0.7).min(desired_speed)
                };
                orca_dvx += (-dir_x * 0.75 + star_x * lat_push) * push;
                orca_dvz += (-dir_z * 0.75 + star_z * lat_push) * push;
                orca_cnt += 1;
            }
        });

        // Pick best context slot
        let mut best_i = 0usize;
        let mut best_net = f32::NEG_INFINITY;
        for i in 0..NUM_CONTEXT_SLOTS {
            let net = interest[i] - danger[i];
            if net > best_net {
                best_net = net;
                best_i = i;
            }
        }

        let mut vx = slot_dirs[best_i][0] * desired_speed;
        let mut vz = slot_dirs[best_i][1] * desired_speed;
        if orca_cnt > 0 {
            let inv_c = 1.0 / (orca_cnt as f32);
            vx += orca_dvx * inv_c.max(0.5);
            vz += orca_dvz * inv_c.max(0.5);
            let v2 = vx * vx + vz * vz;
            if v2 > desired_speed * desired_speed {
                let s = desired_speed / v2.sqrt();
                vx *= s;
                vz *= s;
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

/// Integrates position `pos += vel * dt` with NavGrid wall-sliding guard so agents never
/// tunnel into `NAV_WALL` cells.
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

    let px = aosoa.bounds[c].curr_px[l];
    let py = aosoa.bounds[c].curr_py[l];
    let pz = aosoa.bounds[c].curr_pz[l];
    let cur_z = if use_xy { py } else { pz };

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
