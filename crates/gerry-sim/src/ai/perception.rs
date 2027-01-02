//! 3-Stage AI Perception Pipeline, Memory (LKP/TLS/TTL) & Occluded Noise Ring
//! (`ai/perception.rs`).
//!
//! Stages:
//! 1. Distance^2 culling against `sight_range^2` (using [`TargetIndex`] dense/spatial hash).
//! 2. Horizontal FOV cone check (`dot(fwd, dir) >= sight_fov_cos`), bypassed inside `peripheral_radius`.
//! 3. Budgeted `StaticScene::segment_blocked` raycasts (`los_rays_per_tick`) with round-robin rover.

use super::archetype::{AgentDefTable, ARCHETYPE_FLAG_PERIPHERAL_SENSE};
use super::blackboard::{
    HotAgentArrays, RichAgentData, RichAgentPool, AI_STATE_DEAD, AI_STATE_IDLE,
    AI_STATE_INVESTIGATE, AI_STATE_PATROL, NO_RICH_SLOT, RICH_MEM_BT_INTERRUPTED, RICH_MEM_HAS_LOS,
    RICH_MEM_LKP_VALID, RICH_MEM_NOISE_VALID, RICH_MEM_TLS_VALID,
};
use super::factions::{FactionRegistry, TargetIndex};
use crate::anim::push_game_event_opt;
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::entities::EntityRegistry;
use crate::static_scene::StaticScene;
use gerry_abi::{
    AiBudgetConfig, AiFlightRecord, GameEvent, GameEventBuffer, AI_BRAIN_CROWD_FSM,
    AI_FLIGHT_NOISE, AI_FLIGHT_TARGET_ACQUIRED, AI_FLIGHT_TARGET_LOST, AI_LOD_DORMANT,
    GAME_EVENT_AI_NOISE_HEARD, GAME_EVENT_AI_TARGET_ACQUIRED, GAME_EVENT_AI_TARGET_LOST,
    GAME_NONE_ENTITY, GCOL_SHAPE_FLAG_ACOUSTIC, GCOL_SHAPE_FLAG_PHYS,
};

/// Fixed capacity of the per-tick noise/alert ring (`128` slots).
pub const AI_NOISE_RING_CAPACITY: usize = 128;

/// Special noise kind indicating an allied squad alert callout.
pub const AI_NOISE_KIND_SQUAD_ALERT: u32 = 1;

/// Single acoustic/alert stimulus stored in [`NoiseRing`].
#[derive(Copy, Clone, Debug, Default)]
pub struct NoiseEvent {
    pub source_handle: u32,
    pub source_idx: u32,
    pub faction: u8,
    pub origin: [f32; 3],
    pub radius_m: f32,
    pub kind: u32,
    pub tick: u32,
}

/// Fixed-capacity ring buffer for per-tick AI acoustic stimuli (`0` heap allocations).
pub struct NoiseRing {
    pub events: [NoiseEvent; AI_NOISE_RING_CAPACITY],
    pub len: usize,
    pub dropped: u32,
}

impl NoiseRing {
    pub fn reset_in_place(&mut self) {
        self.events.fill(NoiseEvent::default());
        self.len = 0;
        self.dropped = 0;
    }

    pub fn push(&mut self, ev: NoiseEvent) -> bool {
        if !ev.origin.iter().all(|v| v.is_finite())
            || !ev.radius_m.is_finite()
            || ev.radius_m <= 0.0
        {
            return false;
        }
        if self.len < AI_NOISE_RING_CAPACITY {
            self.events[self.len] = ev;
            self.len += 1;
            true
        } else {
            self.dropped = self.dropped.saturating_add(1);
            false
        }
    }
}

/// Perception subsystem state owned by `AiWorld`.
pub struct PerceptionState {
    pub noise_ring: NoiseRing,
    pub los_rover: u32,
    pub last_los_rays_cast: u32,
    pub last_noise_events_processed: u32,
}

impl PerceptionState {
    pub fn reset_in_place(&mut self) {
        self.noise_ring.reset_in_place();
        self.los_rover = 0;
        self.last_los_rays_cast = 0;
        self.last_noise_events_processed = 0;
    }
}

/// Resolves a generational entity handle or raw index to a live `AoSoAWorld` index.
#[inline]
pub fn resolve_live_idx(
    handle: u32,
    entities: Option<&EntityRegistry>,
    aosoa: &AoSoAWorld,
) -> Option<u32> {
    if handle == GAME_NONE_ENTITY {
        return None;
    }
    if let Some(reg) = entities {
        if let Some(idx) = reg.index_of_live(handle) {
            return Some(idx);
        }
    }
    let idx = handle as usize;
    if idx < WORLD_MAX_ENTITIES && aosoa.mask_active.contains(handle) {
        Some(handle)
    } else {
        None
    }
}

/// Converts a live `AoSoAWorld` index back into a handle (generational if `EntityRegistry` tracks it).
#[inline]
pub fn resolve_handle_for_idx(idx: u32, entities: Option<&EntityRegistry>) -> u32 {
    if idx as usize >= WORLD_MAX_ENTITIES {
        return GAME_NONE_ENTITY;
    }
    if let Some(reg) = entities {
        let h = reg.handle_at(idx);
        if h != GAME_NONE_ENTITY {
            return h;
        }
    }
    idx
}

/// Computes unit ground-plane forward `[fx, fz]` from an entity's quaternion (or velocity fallback).
#[inline]
pub fn agent_ground_forward(
    aosoa: &AoSoAWorld,
    entity_idx: u32,
    ground_axes: [usize; 2],
) -> [f32; 2] {
    let idx = entity_idx as usize;
    if idx >= WORLD_MAX_ENTITIES {
        return if ground_axes[1] == 1 {
            [1.0, 0.0]
        } else {
            [0.0, -1.0]
        };
    }
    let c = idx >> 2;
    let l = idx & 3;
    let t = &aosoa.transforms[c];
    let qx = t.curr_qx[l];
    let qy = t.curr_qy[l];
    let qz = t.curr_qz[l];
    let qw = t.curr_qw[l];

    let rot_non_identity = (qx * qx + qy * qy + qz * qz) > 1.0e-6;
    if rot_non_identity {
        if ground_axes[1] == 1 {
            // Rotate +X (`[1, 0, 0]`) by unit quaternion `(qx, qy, qz, qw)`
            let vx = 1.0 - 2.0 * (qy * qy + qz * qz);
            let vy = 2.0 * (qx * qy + qw * qz);
            let len_sq = vx * vx + vy * vy;
            if len_sq > 1.0e-6 {
                let inv = 1.0 / len_sq.sqrt();
                return [vx * inv, vy * inv];
            }
        } else {
            // Rotate -Z (`[0, 0, -1]`) by unit quaternion `(qx, qy, qz, qw)`
            let vx = -2.0 * (qx * qz + qw * qy);
            let vz = 2.0 * (qx * qx + qy * qy) - 1.0;
            let len_sq = vx * vx + vz * vz;
            if len_sq > 1.0e-6 {
                let inv = 1.0 / len_sq.sqrt();
                return [vx * inv, vz * inv];
            }
        }
    }

    let m = &aosoa.motion[c];
    let vx = m.vel_x[l];
    let vz = if ground_axes[1] == 1 {
        m.vel_y[l]
    } else {
        m.vel_z[l]
    };
    let v_sq = vx * vx + vz * vz;
    if v_sq > 1.0e-4 {
        let inv = 1.0 / v_sq.sqrt();
        return [vx * inv, vz * inv];
    }

    if ground_axes[1] == 1 {
        [1.0, 0.0]
    } else {
        [0.0, -1.0]
    }
}

#[inline(always)]
fn eye_pos(pos: [f32; 3], use_xy: bool) -> [f32; 3] {
    if use_xy {
        pos
    } else {
        [pos[0], pos[1] + 1.2, pos[2]]
    }
}

#[inline(always)]
fn ground_coords(pos: [f32; 3], use_xy: bool) -> [f32; 2] {
    if use_xy {
        [pos[0], pos[1]]
    } else {
        [pos[0], pos[2]]
    }
}

/// Processes queued [`NoiseEvent`]s up to `budget.noise_events_per_tick`, applying optional BVH
/// occlusion attenuation within the tick's raycast ceiling.
#[allow(clippy::too_many_arguments)]
pub fn step_noise_events<F: FnMut(AiFlightRecord)>(
    perception: &mut PerceptionState,
    scene: &StaticScene,
    aosoa: &AoSoAWorld,
    hot: &mut HotAgentArrays,
    rich: &mut RichAgentPool,
    defs: &AgentDefTable,
    factions: &FactionRegistry,
    budget: &AiBudgetConfig,
    mut events: Option<&mut GameEventBuffer>,
    tick: u32,
    los_rays_used: &mut u32,
    mut record_flight: F,
) {
    let process_cnt = perception
        .noise_ring
        .len
        .min(budget.noise_events_per_tick as usize);
    perception.last_noise_events_processed = process_cnt as u32;
    if process_cnt == 0 {
        return;
    }

    let use_xy = scene.ground_axes()[1] == 1;
    let los_cap = budget.los_rays_per_tick;

    for &ev in &perception.noise_ring.events[..process_cnt] {
        let src_eye = eye_pos(ev.origin, use_xy);
        let ev_g = ground_coords(ev.origin, use_xy);

        factions.mask_ai_active.for_each_entity(|agent_idx| {
            let a_idx = agent_idx as usize;
            if a_idx >= WORLD_MAX_ENTITIES || agent_idx == ev.source_idx {
                return;
            }
            if hot.state[a_idx] == AI_STATE_DEAD || hot.lod_tier(a_idx) == AI_LOD_DORMANT {
                return;
            }
            let a_fac = hot.faction[a_idx];
            let is_squad_alert =
                ev.kind == AI_NOISE_KIND_SQUAD_ALERT && factions.is_friendly(a_fac, ev.faction);
            let is_non_friendly = !factions.is_friendly(a_fac, ev.faction);
            if !is_squad_alert && !is_non_friendly {
                return;
            }

            let def = defs.get(hot.archetype[a_idx]);
            if def.hearing_range <= 0.0 {
                return;
            }
            let hearing_scale = def.hearing_range * (1.0 / 18.0);
            let eff_radius = ev.radius_m * hearing_scale;
            if eff_radius <= 0.0 {
                return;
            }

            let apos = aosoa.entity_position(agent_idx);
            let a_g = ground_coords(apos, use_xy);
            let dx = ev_g[0] - a_g[0];
            let dz = ev_g[1] - a_g[1];
            let dist_sq = dx * dx + dz * dz;
            let full_r2 = eff_radius * eff_radius;
            if dist_sq > full_r2 {
                return;
            }

            let mut perceived_loudness = (1.0 - (dist_sq / full_r2).sqrt()).clamp(0.05, 1.0);
            if *los_rays_used >= los_cap {
                return;
            }
            let a_eye = eye_pos(apos, use_xy);
            let occluded = scene.segment_blocked(
                src_eye,
                a_eye,
                GCOL_SHAPE_FLAG_ACOUSTIC | GCOL_SHAPE_FLAG_PHYS,
                0,
            );
            *los_rays_used += 1;
            if occluded {
                let muffled_r2 = full_r2 * 0.25; // 0.5x radius when wall blocks sound
                if dist_sq > muffled_r2 {
                    return;
                }
                perceived_loudness *= 0.5;
            }

            let rslot = hot.rich_slot[a_idx];
            if let Some(r) = rich.get_mut(rslot) {
                r.noise_pos = ev.origin;
                r.noise_tick = tick;
                r.noise_kind = ev.kind as u16;
                r.mem_flags |= RICH_MEM_NOISE_VALID | RICH_MEM_BT_INTERRUPTED;
            }
            if hot.target_handle[a_idx] == GAME_NONE_ENTITY
                && (hot.state[a_idx] == AI_STATE_IDLE || hot.state[a_idx] == AI_STATE_PATROL)
            {
                hot.prev_state[a_idx] = hot.state[a_idx];
                hot.state[a_idx] = AI_STATE_INVESTIGATE;
                hot.state_timer[a_idx] = 0;
            }

            push_game_event_opt(
                events.as_deref_mut(),
                GameEvent {
                    kind: GAME_EVENT_AI_NOISE_HEARD,
                    flags: (ev.kind & 0xFF) as u8,
                    aux16: hot.archetype[a_idx] as u16,
                    a: agent_idx,
                    b: ev.source_handle,
                    pos: ev.origin,
                    magnitude: perceived_loudness,
                    tick,
                },
            );
            record_flight(AiFlightRecord {
                tick,
                entity: agent_idx,
                kind: AI_FLIGHT_NOISE,
                brain_kind: hot.brain_kind(a_idx),
                from_state: hot.prev_state[a_idx],
                to_state: hot.state[a_idx],
                target: ev.source_handle,
                pos: ev.origin,
                value: perceived_loudness,
            });
        });
    }

    // Shift any remaining queued noise events cleanly without allocation
    let remaining = perception.noise_ring.len - process_cnt;
    if remaining > 0 {
        perception
            .noise_ring
            .events
            .copy_within(process_cnt..perception.noise_ring.len, 0);
    }
    perception.noise_ring.len = remaining;
}

/// Evaluates 3-stage sight perception (`range^2 -> FOV cone -> budgeted segment_blocked`)
/// and memory TTL decay across `scheduled_agents` using round-robin LOS rover fairness.
#[allow(clippy::too_many_arguments)]
pub fn step_vision_and_memory<F: FnMut(AiFlightRecord)>(
    perception: &mut PerceptionState,
    scheduled_agents: &[u16],
    scene: &StaticScene,
    aosoa: &AoSoAWorld,
    entities: Option<&EntityRegistry>,
    hot: &mut HotAgentArrays,
    rich: &mut RichAgentPool,
    defs: &AgentDefTable,
    factions: &mut FactionRegistry,
    target_index: &TargetIndex<'_>,
    budget: &AiBudgetConfig,
    mut events: Option<&mut GameEventBuffer>,
    tick: u32,
    los_rays_used: &mut u32,
    mut record_flight: F,
) {
    let n = scheduled_agents.len();
    if n == 0 {
        return;
    }
    let use_xy = scene.ground_axes()[1] == 1;
    let noise_reserve = if perception.noise_ring.len > 0 {
        (budget.los_rays_per_tick / 4)
            .max(4)
            .min(budget.los_rays_per_tick)
    } else {
        0
    };
    let los_cap = budget.los_rays_per_tick.saturating_sub(noise_reserve);
    let start_pos = (perception.los_rover as usize) % n;
    let mut next_rover = start_pos;
    let mut rover_advanced = false;

    let has_targets = !matches!(target_index, TargetIndex::Empty);

    for offset in 0..n {
        let sched_idx = (start_pos + offset) % n;
        let agent_idx = scheduled_agents[sched_idx] as u32;
        let a_idx = agent_idx as usize;
        if a_idx >= WORLD_MAX_ENTITIES || hot.state[a_idx] == AI_STATE_DEAD {
            continue;
        }
        let rslot = hot.rich_slot[a_idx];
        let prev_has_los = rich
            .get(rslot)
            .is_some_and(|r| (r.mem_flags & RICH_MEM_HAS_LOS) != 0);
        let prev_target_handle = hot.target_handle[a_idx];
        let can_acquire = has_targets && (*los_rays_used < los_cap || !rover_advanced);

        // Fast skip when LOS ray budget is already exhausted (rover already captured) and
        // agent has neither an active target to validate nor rich memory to decay.
        if !can_acquire && prev_target_handle == GAME_NONE_ENTITY && rslot == NO_RICH_SLOT {
            continue;
        }

        // Validate existing target handle first
        let prev_target_idx = resolve_live_idx(prev_target_handle, entities, aosoa).filter(|&ti| {
            factions.mask_targetable.contains(ti)
                && factions.is_hostile(hot.faction[a_idx], factions.target_faction[ti as usize])
        });
        if prev_target_handle != GAME_NONE_ENTITY && prev_target_idx.is_none() {
            let a_pos = aosoa.entity_position(agent_idx);
            hot.target_handle[a_idx] = GAME_NONE_ENTITY;
            factions.tokens.release_all_for_agent(agent_idx);
            if let Some(r) = rich.get_mut(rslot) {
                r.mem_flags &= !(RICH_MEM_HAS_LOS | RICH_MEM_TLS_VALID | RICH_MEM_LKP_VALID);
                r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
            }
            push_game_event_opt(
                events.as_deref_mut(),
                GameEvent {
                    kind: GAME_EVENT_AI_TARGET_LOST,
                    flags: 1,
                    aux16: hot.archetype[a_idx] as u16,
                    a: resolve_handle_for_idx(agent_idx, entities),
                    b: prev_target_handle,
                    pos: a_pos,
                    magnitude: 0.0,
                    tick,
                },
            );
        }

        let def = defs.get(hot.archetype[a_idx]);
        let mut saw_target = false;

        if can_acquire {
            let a_pos = aosoa.entity_position(agent_idx);
            let a_g = ground_coords(a_pos, use_xy);
            let a_fac = hot.faction[a_idx];
            let mut fwd_cache: Option<[f32; 2]> = None;

            // Stage 1 + Stage 2: find highest-scoring in-range, in-FOV candidate
            let sight_r2 = def.sight_range * def.sight_range;
            let periph_r2 = if (def.flags & ARCHETYPE_FLAG_PERIPHERAL_SENSE) != 0 {
                def.peripheral_radius * def.peripheral_radius
            } else {
                0.0
            };
            let mut best_cand: Option<(u32, f32, [f32; 3], f32)> = None; // (idx, score, pos, dist)

            target_index.for_each_in_radius(a_g[0], a_g[1], def.sight_range, |t_idx| {
                let ti = t_idx as usize;
                if t_idx == agent_idx || ti >= WORLD_MAX_ENTITIES {
                    return;
                }
                if !factions.is_hostile(a_fac, factions.target_faction[ti]) {
                    return;
                }
                let t_pos = aosoa.entity_position(t_idx);
                let t_g = ground_coords(t_pos, use_xy);
                let dx = t_g[0] - a_g[0];
                let dz = t_g[1] - a_g[1];
                let d2 = dx * dx + dz * dz;
                if d2 > sight_r2 {
                    return;
                }
                let in_fov = if d2 <= periph_r2 || d2 <= 1.0e-6 {
                    true
                } else {
                    let fwd = *fwd_cache.get_or_insert_with(|| {
                        agent_ground_forward(aosoa, agent_idx, scene.ground_axes())
                    });
                    let inv_d = 1.0 / d2.sqrt();
                    let dot = (dx * inv_d) * fwd[0] + (dz * inv_d) * fwd[1];
                    dot >= def.sight_fov_cos
                };
                if !in_fov {
                    return;
                }
                let weight = factions.threat_weight(t_idx);
                let bonus = if Some(t_idx) == prev_target_idx {
                    1.25
                } else {
                    1.0
                };
                let score = (weight * bonus) / (d2 + 1.0);
                if best_cand.is_none_or(|(_, bs, _, _)| score > bs) {
                    best_cand = Some((t_idx, score, t_pos, d2.sqrt()));
                }
            });

            // Stage 3: Budgeted BVH occlusion raycast
            if let Some((cand_idx, _, cand_pos, cand_dist)) = best_cand {
                let cand_handle = resolve_handle_for_idx(cand_idx, entities);
                let is_crowd_fast =
                    hot.brain_kind(a_idx) == AI_BRAIN_CROWD_FSM && rslot == NO_RICH_SLOT;
                if *los_rays_used < los_cap {
                    let a_eye = eye_pos(a_pos, use_xy);
                    let cand_eye = eye_pos(cand_pos, use_xy);
                    let blocked = scene.segment_blocked(a_eye, cand_eye, GCOL_SHAPE_FLAG_PHYS, 0);
                    *los_rays_used += 1;
                    if !blocked {
                        saw_target = true;
                        let acquired_new = hot.target_handle[a_idx] != cand_handle;
                        if acquired_new && prev_target_idx.is_some() {
                            factions.tokens.release_all_for_agent(agent_idx);
                        }
                        hot.target_handle[a_idx] = cand_handle;
                        if let Some(r) = rich.get_mut(rslot) {
                            r.mem_flags |=
                                RICH_MEM_HAS_LOS | RICH_MEM_TLS_VALID | RICH_MEM_LKP_VALID;
                            if acquired_new || !prev_has_los {
                                r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
                            }
                            r.tls_pos = cand_pos;
                            r.tls_tick = tick;
                            r.lkp_pos = cand_pos;
                            r.lkp_tick = tick;
                            r.last_los_tick = tick;
                            r.forget_ttl_ticks = def.forget_ttl_ticks;
                        }
                        if acquired_new {
                            push_game_event_opt(
                                events.as_deref_mut(),
                                GameEvent {
                                    kind: GAME_EVENT_AI_TARGET_ACQUIRED,
                                    flags: 0,
                                    aux16: hot.archetype[a_idx] as u16,
                                    a: resolve_handle_for_idx(agent_idx, entities),
                                    b: cand_handle,
                                    pos: cand_pos,
                                    magnitude: cand_dist,
                                    tick,
                                },
                            );
                            record_flight(AiFlightRecord {
                                tick,
                                entity: agent_idx,
                                kind: AI_FLIGHT_TARGET_ACQUIRED,
                                brain_kind: hot.brain_kind(a_idx),
                                from_state: hot.state[a_idx],
                                to_state: hot.state[a_idx],
                                target: cand_handle,
                                pos: cand_pos,
                                value: cand_dist,
                            });
                        }
                    }
                } else if !rover_advanced {
                    // First agent deferred by LOS ray budget becomes next tick's starting rover
                    next_rover = sched_idx;
                    rover_advanced = true;
                } else if is_crowd_fast && hot.target_handle[a_idx] == GAME_NONE_ENTITY {
                    // Crowd fallback does not bypass LOS when rays are exhausted; waits fairly for rover
                }
            }
        }

        // Handle memory decay when target is currently unseen
        if !saw_target {
            if let Some(r) = rich.get_mut(rslot) {
                if (r.mem_flags & RICH_MEM_HAS_LOS) != 0 {
                    r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
                }
                r.mem_flags &= !RICH_MEM_HAS_LOS;
                if hot.target_handle[a_idx] != GAME_NONE_ENTITY {
                    let period = budget.lod_period_ticks[(hot.lod_tier(a_idx) as usize).min(3)]
                        .max(1) as u16;
                    r.forget_ttl_ticks = r.forget_ttl_ticks.saturating_sub(period);
                    if r.forget_ttl_ticks == 0 {
                        let lost_h = hot.target_handle[a_idx];
                        let lkp = r.lkp_pos;
                        hot.target_handle[a_idx] = GAME_NONE_ENTITY;
                        r.mem_flags &= !(RICH_MEM_TLS_VALID | RICH_MEM_LKP_VALID);
                        r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
                        factions.tokens.release_all_for_agent(agent_idx);
                        push_game_event_opt(
                            events.as_deref_mut(),
                            GameEvent {
                                kind: GAME_EVENT_AI_TARGET_LOST,
                                flags: 0,
                                aux16: hot.archetype[a_idx] as u16,
                                a: resolve_handle_for_idx(agent_idx, entities),
                                b: lost_h,
                                pos: lkp,
                                magnitude: 0.0,
                                tick,
                            },
                        );
                        record_flight(AiFlightRecord {
                            tick,
                            entity: agent_idx,
                            kind: AI_FLIGHT_TARGET_LOST,
                            brain_kind: hot.brain_kind(a_idx),
                            from_state: hot.state[a_idx],
                            to_state: hot.state[a_idx],
                            target: lost_h,
                            pos: lkp,
                            value: 0.0,
                        });
                    }
                }
            }
        }
    }

    if !rover_advanced {
        perception.los_rover = ((start_pos + n) % n.max(1)) as u32;
    } else {
        perception.los_rover = next_rover as u32;
    }
}

/// Helper reading the best available world-space position for an agent's current target/LKP/noise.
#[inline]
pub fn agent_known_target_pos(
    agent_idx: usize,
    hot: &HotAgentArrays,
    rich: Option<&RichAgentData>,
    entities: Option<&EntityRegistry>,
    aosoa: &AoSoAWorld,
) -> Option<([f32; 3], bool)> {
    if let Some(r) = rich {
        if (r.mem_flags & RICH_MEM_HAS_LOS) != 0 {
            if let Some(ti) = resolve_live_idx(hot.target_handle[agent_idx], entities, aosoa) {
                return Some((aosoa.entity_position(ti), true));
            }
        }
        if (r.mem_flags & RICH_MEM_LKP_VALID) != 0 {
            return Some((r.lkp_pos, false));
        }
        if (r.mem_flags & RICH_MEM_NOISE_VALID) != 0 {
            return Some((r.noise_pos, false));
        }
    } else if let Some(ti) = resolve_live_idx(hot.target_handle[agent_idx], entities, aosoa) {
        return Some((aosoa.entity_position(ti), true));
    }
    None
}
