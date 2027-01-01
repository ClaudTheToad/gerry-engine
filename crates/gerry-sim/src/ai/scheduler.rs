//! Prime-Frequency + Phase-Offset Scheduler, Criticality LOD Trader & Telemetry
//! (`ai/scheduler.rs`).
//!
//! - Uses deterministic integer work-unit ceilings from [`AiBudgetConfig`].
//! - Priority/criticality LOD trader schedules `FULL`/`REDUCED` combat agents ahead of distant
//!   `CROWD`/`DORMANT` agents while rotating a fair `think_rover` on budget saturation.
//! - Maintains `AiStats`, `AiFlightRecord` ring (`1024`), and `DebugDrawBuffer` emitters.

use super::blackboard::{
    HotAgentArrays, RichAgentPool, AI_STATE_ATTACK, AI_STATE_COVER, AI_STATE_DEAD, AI_STATE_FLEE,
    NO_RICH_SLOT, RICH_MEM_HAS_LOS, RICH_MEM_LKP_VALID, RICH_MEM_NOISE_VALID,
    RICH_MEM_TACTICAL_VALID,
};
use super::factions::FactionRegistry;
use super::perception::resolve_live_idx;
use super::tactical::{TacticalInfluenceMaps, TACTICAL_MAP_CELLS, TACTICAL_MAP_SIDE};
use crate::acoustics::{AcousticScheduler, MAX_VIS_RAYS};
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::entities::EntityRegistry;
use crate::nav::tiles::{NAV_MAX_PORTALS_PER_EDGE, NAV_MAX_SECTOR_EDGES, NAV_SECTOR_SIZE};
use crate::nav::NavWorld;
use crate::static_scene::StaticScene;
use core::mem::MaybeUninit;
use gerry_abi::{
    AiBudgetConfig, AiFlightRecord, AiStats, DebugDrawBuffer, DebugDrawPrimitive,
    AI_BRAIN_CROWD_FSM, AI_FLIGHT_BUDGET_DEFERRED, AI_FLIGHT_RECORD_CAPACITY, AI_LOD_AUTO,
    AI_LOD_CROWD, AI_LOD_FULL, AI_LOD_REDUCED, AI_LOD_TIER_COUNT, DEBUG_MASK_ATTACK_TOKENS,
    DEBUG_MASK_AVOIDANCE, DEBUG_MASK_BRAIN_STATE, DEBUG_MASK_FLOW_FIELD, DEBUG_MASK_LOD,
    DEBUG_MASK_LOS, DEBUG_MASK_NAV_PATH, DEBUG_MASK_NOISE, DEBUG_MASK_PERCEPTION,
    DEBUG_MASK_TACTICAL, DEBUG_MASK_TARGETS, DEBUG_PRIM_ARROW, DEBUG_PRIM_CIRCLE, DEBUG_PRIM_LINE,
    DEBUG_PRIM_POINT, GAME_NONE_ENTITY,
};

/// Prime multiplier used to desynchronize phase offsets across consecutive entity indices.
const PRIME_PHASE_STRIDE: u32 = 2654435761;

/// Scheduler, telemetry, flight recorder, and debug-draw filter state.
pub struct AiScheduler {
    pub think_rover: u32,
    pub stats: AiStats,
    pub flight_records: [AiFlightRecord; AI_FLIGHT_RECORD_CAPACITY],
    pub flight_cursor: u32,
    pub debug_agent_filter: u32,
}

impl AiScheduler {
    pub fn reset_in_place(&mut self) {
        self.think_rover = 0;
        self.stats = AiStats::zeroed();
        self.flight_records.fill(AiFlightRecord::zeroed());
        self.flight_cursor = 0;
        self.debug_agent_filter = GAME_NONE_ENTITY;
    }

    #[inline]
    pub fn push_flight(&mut self, rec: AiFlightRecord) {
        let slot = (self.flight_cursor as usize) % AI_FLIGHT_RECORD_CAPACITY;
        self.flight_records[slot] = rec;
        self.flight_cursor = self.flight_cursor.wrapping_add(1);
        self.stats.flight_record_cursor = self.flight_cursor;
    }
}

/// Output slice backed by [`FrameBumpArena`](crate::arena::FrameBumpArena) containing scheduled agent indices (`u16`).
pub struct ScheduledAgents<'a> {
    pub think_batch: &'a [u16],
    pub lod_counts: [u32; AI_LOD_TIER_COUNT],
    pub deferred_count: u32,
    pub has_context_orca: bool,
}

/// Computes `u16` scratch length needed for `schedule_agents_in_slice`.
#[inline]
pub fn required_sched_scratch_u16(factions: &FactionRegistry, budget: &AiBudgetConfig) -> usize {
    let active_total = factions.mask_ai_active.len() as usize;
    if active_total == 0 {
        return 0;
    }
    (budget.ai_think_per_tick as usize).min(active_total).max(1)
}

#[inline(always)]
fn fast_phase(eid: u32, period: u32) -> u32 {
    let h = eid.wrapping_mul(PRIME_PHASE_STRIDE);
    ((h as u64 * period as u64) >> 32) as u32
}

/// Single-pass `Chunk4`-linear LOD classification + zero-division phase scheduling into
/// `sched_raw` (output) and optional `temp_raw` scratch (`1x` or `3x` `think_cap` `u16`s).
#[allow(clippy::too_many_arguments)]
pub fn schedule_agents_single_pass<'a>(
    sched_raw: &'a mut [MaybeUninit<u16>],
    temp_raw: &mut [MaybeUninit<u16>],
    factions: &FactionRegistry,
    aosoa: &AoSoAWorld,
    hot: &mut HotAgentArrays,
    rich: &RichAgentPool,
    budget: &AiBudgetConfig,
    focus_pos: [f32; 3],
    tick: u32,
    use_xy: bool,
    think_rover: &mut u32,
) -> ScheduledAgents<'a> {
    let active_total = factions.mask_ai_active.len() as usize;
    let think_cap = sched_raw
        .len()
        .min((budget.ai_think_per_tick as usize).min(active_total));
    if active_total == 0 || think_cap == 0 {
        return ScheduledAgents {
            think_batch: &[],
            lod_counts: [0; AI_LOD_TIER_COUNT],
            deferred_count: 0,
            has_context_orca: false,
        };
    }

    let full_r2 = budget.lod_full_radius_m * budget.lod_full_radius_m;
    let red_r2 = budget.lod_reduced_radius_m * budget.lod_reduced_radius_m;
    let crowd_r2 = budget.lod_crowd_radius_m * budget.lod_crowd_radius_m;

    let mut periods = [1u32; AI_LOD_TIER_COUNT];
    let mut tick_mod = [0u32; AI_LOD_TIER_COUNT];
    for (l, p_dst) in periods.iter_mut().enumerate() {
        let raw_period = budget.lod_period_ticks[l].max(1) as u32;
        let p = match l as u8 {
            AI_LOD_FULL => raw_period,
            AI_LOD_REDUCED => raw_period.max(2),
            AI_LOD_CROWD => raw_period.max(5),
            _ => raw_period.max(13),
        };
        *p_dst = p;
        tick_mod[l] = tick % p;
    }

    let fx = focus_pos[0];
    let fz = if use_xy { focus_pos[1] } else { focus_pos[2] };
    let rover_eid = (*think_rover) % (WORLD_MAX_ENTITIES as u32);
    let can_single_pass =
        (rover_eid == 0 && temp_raw.len() >= think_cap) || temp_raw.len() >= think_cap * 3;

    let mut lod_counts = [0u32; AI_LOD_TIER_COUNT];
    let mut high_due_total = 0usize;
    let mut low_due_total = 0usize;
    let mut has_context_orca = false;

    if can_single_pass {
        let (high_before, low_after, low_before) = if rover_eid == 0 {
            let (hb, rest) = temp_raw.split_at_mut(0);
            let (la, lb) = rest.split_at_mut(think_cap);
            (hb, la, &mut lb[..0])
        } else {
            let (hb, rest) = temp_raw.split_at_mut(think_cap);
            let (la, lb_full) = rest.split_at_mut(think_cap);
            (hb, la, &mut lb_full[..think_cap])
        };

        let mut ha_len = 0usize;
        let mut hb_len = 0usize;
        let mut la_len = 0usize;
        let mut lb_len = 0usize;

        factions
            .mask_ai_active
            .for_each_chunk4(|chunk_idx, lane_mask| {
                if chunk_idx >= crate::aosoa::WORLD_MAX_CHUNKS4 {
                    return;
                }
                let base_eid = (chunk_idx << 2) as u32;
                let b = &aosoa.bounds[chunk_idx];
                let pz_arr = if use_xy { &b.curr_py } else { &b.curr_pz };
                let dx0 = b.curr_px[0] - fx;
                let dz0 = pz_arr[0] - fz;
                let dx1 = b.curr_px[1] - fx;
                let dz1 = pz_arr[1] - fz;
                let dx2 = b.curr_px[2] - fx;
                let dz2 = pz_arr[2] - fz;
                let dx3 = b.curr_px[3] - fx;
                let dz3 = pz_arr[3] - fz;
                let d2s = [
                    dx0 * dx0 + dz0 * dz0,
                    dx1 * dx1 + dz1 * dz1,
                    dx2 * dx2 + dz2 * dz2,
                    dx3 * dx3 + dz3 * dz3,
                ];

                let mut m = lane_mask;
                while m != 0 {
                    let l = m.trailing_zeros() as usize;
                    m &= m - 1;
                    let eid = base_eid | (l as u32);
                    let idx = eid as usize;

                    let ovr = hot.lod_override(idx);
                    let mut lod = if ovr != AI_LOD_AUTO && (ovr as usize) < AI_LOD_TIER_COUNT {
                        ovr as u8
                    } else {
                        let d2 = d2s[l];
                        if !d2.is_finite() {
                            gerry_abi::AI_LOD_DORMANT
                        } else if d2 < full_r2 {
                            AI_LOD_FULL
                        } else if d2 < red_r2 {
                            AI_LOD_REDUCED
                        } else if d2 < crowd_r2 {
                            AI_LOD_CROWD
                        } else {
                            gerry_abi::AI_LOD_DORMANT
                        }
                    };

                    let state = hot.state[idx];
                    let rslot = hot.rich_slot[idx];
                    let is_critical =
                        matches!(state, AI_STATE_ATTACK | AI_STATE_FLEE | AI_STATE_COVER)
                            || (rslot != NO_RICH_SLOT
                                && rich
                                    .get(rslot)
                                    .is_some_and(|r| (r.mem_flags & RICH_MEM_HAS_LOS) != 0));
                    if ovr == AI_LOD_AUTO && is_critical && lod > AI_LOD_FULL {
                        lod -= 1;
                    }

                    hot.set_lod_tier(idx, lod);
                    let lod_u = lod as usize;
                    lod_counts[lod_u] += 1;

                    if state == AI_STATE_DEAD {
                        continue;
                    }

                    if !has_context_orca
                        && lod <= AI_LOD_REDUCED
                        && (rslot != NO_RICH_SLOT || hot.brain_kind(idx) != AI_BRAIN_CROWD_FSM)
                    {
                        has_context_orca = true;
                    }

                    let p = periods[lod_u];
                    let due = (fast_phase(eid, p) == tick_mod[lod_u])
                        || (state == AI_STATE_ATTACK && hot.attack_cd[idx] == 0);
                    if !due {
                        continue;
                    }

                    if lod <= AI_LOD_REDUCED {
                        high_due_total += 1;
                        if eid >= rover_eid {
                            if ha_len < think_cap {
                                sched_raw[ha_len].write(eid as u16);
                                ha_len += 1;
                            }
                        } else if hb_len < high_before.len() {
                            high_before[hb_len].write(eid as u16);
                            hb_len += 1;
                        }
                    } else {
                        low_due_total += 1;
                        if ha_len + hb_len < think_cap {
                            if eid >= rover_eid {
                                if la_len < low_after.len() {
                                    low_after[la_len].write(eid as u16);
                                    la_len += 1;
                                }
                            } else if lb_len < low_before.len() {
                                low_before[lb_len].write(eid as u16);
                                lb_len += 1;
                            }
                        }
                    }
                }
            });

        let mut think_len = ha_len;
        if think_len < think_cap && hb_len > 0 {
            let take = (think_cap - think_len).min(hb_len);
            // SAFETY: `high_before[..take]` initialized above; `sched_raw[think_len..think_len+take]` in bounds.
            unsafe {
                core::ptr::copy_nonoverlapping(
                    high_before.as_ptr(),
                    sched_raw.as_mut_ptr().add(think_len),
                    take,
                );
            }
            think_len += take;
        }
        if think_len < think_cap && la_len > 0 {
            let take = (think_cap - think_len).min(la_len);
            unsafe {
                core::ptr::copy_nonoverlapping(
                    low_after.as_ptr(),
                    sched_raw.as_mut_ptr().add(think_len),
                    take,
                );
            }
            think_len += take;
        }
        if think_len < think_cap && lb_len > 0 {
            let take = (think_cap - think_len).min(lb_len);
            unsafe {
                core::ptr::copy_nonoverlapping(
                    low_before.as_ptr(),
                    sched_raw.as_mut_ptr().add(think_len),
                    take,
                );
            }
            think_len += take;
        }

        let total_due = high_due_total + low_due_total;
        let deferred = total_due.saturating_sub(think_len) as u32;
        // SAFETY: `sched_raw[..think_len]` was written above.
        let think_batch =
            unsafe { core::slice::from_raw_parts(sched_raw.as_ptr() as *const u16, think_len) };
        if deferred > 0 && think_len > 0 {
            *think_rover = (think_batch[think_len - 1] as u32 + 1) % (WORLD_MAX_ENTITIES as u32);
        }

        return ScheduledAgents {
            think_batch,
            lod_counts,
            deferred_count: deferred,
            has_context_orca,
        };
    }

    // Fallback path when caller passed tiny scratch without `temp_raw`
    factions
        .mask_ai_active
        .for_each_chunk4(|chunk_idx, lane_mask| {
            if chunk_idx >= crate::aosoa::WORLD_MAX_CHUNKS4 {
                return;
            }
            let base_eid = (chunk_idx << 2) as u32;
            let b = &aosoa.bounds[chunk_idx];
            let pz_arr = if use_xy { &b.curr_py } else { &b.curr_pz };
            let mut m = lane_mask;
            while m != 0 {
                let l = m.trailing_zeros() as usize;
                m &= m - 1;
                let eid = base_eid | (l as u32);
                let idx = eid as usize;
                let ovr = hot.lod_override(idx);
                let mut lod = if ovr != AI_LOD_AUTO && (ovr as usize) < AI_LOD_TIER_COUNT {
                    ovr as u8
                } else {
                    let dx = b.curr_px[l] - fx;
                    let dz = pz_arr[l] - fz;
                    let d2 = dx * dx + dz * dz;
                    if !d2.is_finite() {
                        gerry_abi::AI_LOD_DORMANT
                    } else if d2 < full_r2 {
                        AI_LOD_FULL
                    } else if d2 < red_r2 {
                        AI_LOD_REDUCED
                    } else if d2 < crowd_r2 {
                        AI_LOD_CROWD
                    } else {
                        gerry_abi::AI_LOD_DORMANT
                    }
                };
                let state = hot.state[idx];
                let rslot = hot.rich_slot[idx];
                let is_critical = matches!(state, AI_STATE_ATTACK | AI_STATE_FLEE | AI_STATE_COVER)
                    || (rslot != NO_RICH_SLOT
                        && rich
                            .get(rslot)
                            .is_some_and(|r| (r.mem_flags & RICH_MEM_HAS_LOS) != 0));
                if ovr == AI_LOD_AUTO && is_critical && lod > AI_LOD_FULL {
                    lod -= 1;
                }
                hot.set_lod_tier(idx, lod);
                let lod_u = lod as usize;
                lod_counts[lod_u] += 1;
                if state == AI_STATE_DEAD {
                    continue;
                }
                if !has_context_orca
                    && lod <= AI_LOD_REDUCED
                    && (rslot != NO_RICH_SLOT || hot.brain_kind(idx) != AI_BRAIN_CROWD_FSM)
                {
                    has_context_orca = true;
                }
                let p = periods[lod_u];
                let due = (fast_phase(eid, p) == tick_mod[lod_u])
                    || (state == AI_STATE_ATTACK && hot.attack_cd[idx] == 0);
                if due {
                    if lod <= AI_LOD_REDUCED {
                        high_due_total += 1;
                    } else {
                        low_due_total += 1;
                    }
                }
            }
        });

    let mut think_len = 0usize;
    let total_due = high_due_total + low_due_total;
    if high_due_total > 0 {
        let start = (*think_rover as usize) % high_due_total;
        let take = high_due_total.min(think_cap);
        let mut seen = 0usize;
        factions.mask_ai_active.for_each_entity(|eid| {
            let idx = eid as usize;
            if idx >= WORLD_MAX_ENTITIES || hot.state[idx] == AI_STATE_DEAD {
                return;
            }
            let lod = hot.lod_tier(idx);
            if lod > AI_LOD_REDUCED {
                return;
            }
            let lod_u = lod as usize;
            let p = periods[lod_u];
            let due = (fast_phase(eid, p) == tick_mod[lod_u])
                || (hot.state[idx] == AI_STATE_ATTACK && hot.attack_cd[idx] == 0);
            if !due {
                return;
            }
            let rel = (seen + high_due_total - start) % high_due_total;
            seen += 1;
            if rel < take {
                sched_raw[rel].write(eid as u16);
            }
        });
        think_len = take;
    }
    if think_len < think_cap && low_due_total > 0 {
        let rem = think_cap - think_len;
        let start = (*think_rover as usize) % low_due_total;
        let take = low_due_total.min(rem);
        let mut seen = 0usize;
        factions.mask_ai_active.for_each_entity(|eid| {
            let idx = eid as usize;
            if idx >= WORLD_MAX_ENTITIES || hot.state[idx] == AI_STATE_DEAD {
                return;
            }
            let lod = hot.lod_tier(idx);
            if lod <= AI_LOD_REDUCED {
                return;
            }
            let lod_u = lod as usize;
            let p = periods[lod_u];
            let due = (fast_phase(eid, p) == tick_mod[lod_u])
                || (hot.state[idx] == AI_STATE_ATTACK && hot.attack_cd[idx] == 0);
            if !due {
                return;
            }
            let rel = (seen + low_due_total - start) % low_due_total;
            seen += 1;
            if rel < take {
                sched_raw[think_len + rel].write(eid as u16);
            }
        });
        think_len += take;
    }

    let deferred = total_due.saturating_sub(think_len) as u32;
    if deferred > 0 {
        *think_rover = think_rover.wrapping_add(think_len as u32);
    }
    let think_batch =
        unsafe { core::slice::from_raw_parts(sched_raw.as_ptr() as *const u16, think_len) };

    ScheduledAgents {
        think_batch,
        lod_counts,
        deferred_count: deferred,
        has_context_orca,
    }
}

/// Updates agent LOD tiers via distance^2 + criticality promotion and fills `think_batch`
/// up to `budget.ai_think_per_tick` using prime-frequency phase-offset scheduling inside
/// caller-provided `scratch: &mut [u16]`.
#[allow(clippy::too_many_arguments)]
pub fn schedule_agents_in_slice<'a>(
    scratch: &'a mut [u16],
    factions: &FactionRegistry,
    aosoa: &AoSoAWorld,
    hot: &mut HotAgentArrays,
    rich: &RichAgentPool,
    budget: &AiBudgetConfig,
    focus_pos: [f32; 3],
    tick: u32,
    use_xy: bool,
    think_rover: &mut u32,
) -> ScheduledAgents<'a> {
    // SAFETY: `MaybeUninit<u16>` has identical layout to `u16`.
    let raw_out = unsafe {
        core::slice::from_raw_parts_mut(
            scratch.as_mut_ptr() as *mut MaybeUninit<u16>,
            scratch.len(),
        )
    };
    schedule_agents_single_pass(
        raw_out,
        &mut [],
        factions,
        aosoa,
        hot,
        rich,
        budget,
        focus_pos,
        tick,
        use_xy,
        think_rover,
    )
}

/// Logs deferred think budget notifications into `AiFlightRecord` when saturated.
#[inline]
pub fn record_budget_deferral(scheduler: &mut AiScheduler, tick: u32, deferred: u32) {
    if deferred == 0 {
        return;
    }
    scheduler.push_flight(AiFlightRecord {
        tick,
        entity: GAME_NONE_ENTITY,
        kind: AI_FLIGHT_BUDGET_DEFERRED,
        brain_kind: 0,
        from_state: 0,
        to_state: 0,
        target: deferred,
        pos: [0.0; 3],
        value: deferred as f32,
    });
}

#[inline(always)]
const fn cat_bit_index(mask: u32) -> u16 {
    mask.trailing_zeros() as u16
}

fn emit_nav_flow_debug(buf: &mut DebugDrawBuffer, nav: &NavWorld, use_xy: bool) {
    const MAX_FLOW_DEBUG_PRIMS: usize = 256;
    const COLOR_SECTOR_GRID: u32 = 0xFF66_6622; // muted dark teal (`0xAABBGGRR`)
    const COLOR_PORTAL: u32 = 0xFFFF_FF00; // bright cyan (`0xAABBGGRR`)

    let desc = nav.grid.desc;
    let w = desc.w as usize;
    let h = desc.h as usize;
    let cm = desc.cell_m;
    let ox = desc.origin[0];
    let oz = desc.origin[1];
    if w < 3 || h < 3 || !cm.is_finite() || cm <= 0.0 || !ox.is_finite() || !oz.is_finite() {
        return;
    }

    let cat = cat_bit_index(DEBUG_MASK_FLOW_FIELD);
    let grid_elev = if use_xy {
        0.12
    } else {
        (desc.y_lo + 0.12).max(0.16)
    };
    let portal_elev = if use_xy {
        0.16
    } else {
        (desc.y_lo + 0.18).max(0.22)
    };
    let to_world = |wx: f32, wz: f32, elev: f32| -> [f32; 3] {
        if use_xy {
            [wx, wz, elev]
        } else {
            [wx, elev, wz]
        }
    };

    let sectors_w = if nav.tiles.sectors_w > 0 {
        nav.tiles.sectors_w
    } else {
        w.div_ceil(NAV_SECTOR_SIZE)
    };
    let sectors_h = if nav.tiles.sectors_h > 0 {
        nav.tiles.sectors_h
    } else {
        h.div_ceil(NAV_SECTOR_SIZE)
    };
    let x_min = ox;
    let x_max = ox + (w as f32) * cm;
    let z_min = oz;
    let z_max = oz + (h as f32) * cm;

    let mut emitted = 0usize;
    for sx in 0..=sectors_w {
        if emitted >= MAX_FLOW_DEBUG_PRIMS {
            return;
        }
        let gx = (sx * NAV_SECTOR_SIZE).min(w);
        let wx = ox + (gx as f32) * cm;
        if !buf.push(DebugDrawPrimitive::line(
            cat,
            COLOR_SECTOR_GRID,
            to_world(wx, z_min, grid_elev),
            to_world(wx, z_max, grid_elev),
        )) {
            return;
        }
        emitted += 1;
    }
    for sz in 0..=sectors_h {
        if emitted >= MAX_FLOW_DEBUG_PRIMS {
            return;
        }
        let gz = (sz * NAV_SECTOR_SIZE).min(h);
        let wz = oz + (gz as f32) * cm;
        if !buf.push(DebugDrawPrimitive::line(
            cat,
            COLOR_SECTOR_GRID,
            to_world(x_min, wz, grid_elev),
            to_world(x_max, wz, grid_elev),
        )) {
            return;
        }
        emitted += 1;
    }

    let tiles = &nav.tiles;
    if tiles.sector_count == 0 || tiles.sectors_w == 0 || tiles.sectors_h == 0 {
        return;
    }
    let rem = MAX_FLOW_DEBUG_PRIMS.saturating_sub(emitted);
    if rem == 0 {
        return;
    }
    let sw = tiles.sectors_w;
    let sh = tiles.sectors_h;
    let total_edges =
        (sh * sw.saturating_sub(1) + sw * sh.saturating_sub(1)).min(NAV_MAX_SECTOR_EDGES);

    let mut active_portals = 0usize;
    for edge_idx in 0..total_edges {
        let n = (tiles.edge_portal_count[edge_idx] as usize).min(NAV_MAX_PORTALS_PER_EDGE);
        let base = edge_idx * NAV_MAX_PORTALS_PER_EDGE;
        for k in 0..n {
            if tiles.portals[base + k].active != 0 {
                active_portals += 1;
            }
        }
    }
    if active_portals == 0 {
        return;
    }

    let stride = active_portals.div_ceil(rem).max(1);
    let mut seen = 0usize;

    for edge_idx in 0..total_edges {
        let n = (tiles.edge_portal_count[edge_idx] as usize).min(NAV_MAX_PORTALS_PER_EDGE);
        let base = edge_idx * NAV_MAX_PORTALS_PER_EDGE;
        for k in 0..n {
            let p = tiles.portals[base + k];
            if p.active == 0 {
                continue;
            }
            let take = seen.is_multiple_of(stride);
            seen += 1;
            if !take {
                continue;
            }
            let sa = p.sector_a as usize;
            let sx = sa % sw;
            let sz = sa / sw;
            let (p0, p1) = if p.dir == 0 {
                let bx = ((sx + 1) * NAV_SECTOR_SIZE).min(w);
                let z0 = (sz * NAV_SECTOR_SIZE + (p.edge_start as usize)).min(h);
                let z1 = (z0 + (p.edge_len as usize)).min(h);
                let wx = ox + (bx as f32) * cm;
                (
                    to_world(wx, oz + (z0 as f32) * cm, portal_elev),
                    to_world(wx, oz + (z1 as f32) * cm, portal_elev),
                )
            } else {
                let bz = ((sz + 1) * NAV_SECTOR_SIZE).min(h);
                let x0 = (sx * NAV_SECTOR_SIZE + (p.edge_start as usize)).min(w);
                let x1 = (x0 + (p.edge_len as usize)).min(w);
                let wz = oz + (bz as f32) * cm;
                (
                    to_world(ox + (x0 as f32) * cm, wz, portal_elev),
                    to_world(ox + (x1 as f32) * cm, wz, portal_elev),
                )
            };
            if !buf.push(DebugDrawPrimitive::line(cat, COLOR_PORTAL, p0, p1)) {
                return;
            }
            emitted += 1;
            if emitted >= MAX_FLOW_DEBUG_PRIMS {
                return;
            }
        }
    }
}

fn collect_top_k_cells<const K: usize>(
    layer: &[f32; TACTICAL_MAP_CELLS],
    heap: &mut [(f32, u16); K],
) -> (usize, f32) {
    let mut len = 0usize;
    let mut max_v = 0.0f32;
    for (idx, &v) in layer.iter().enumerate() {
        if !v.is_finite() || v <= 0.0 {
            continue;
        }
        if v > max_v {
            max_v = v;
        }
        let cell = idx as u16;
        if len < K {
            let mut i = len;
            heap[i] = (v, cell);
            len += 1;
            while i > 0 {
                let p = (i - 1) >> 1;
                if heap[i].0 < heap[p].0 {
                    heap.swap(i, p);
                    i = p;
                } else {
                    break;
                }
            }
        } else if v > heap[0].0 {
            heap[0] = (v, cell);
            let mut i = 0usize;
            loop {
                let l = (i << 1) + 1;
                if l >= len {
                    break;
                }
                let r = l + 1;
                let best = if r < len && heap[r].0 < heap[l].0 {
                    r
                } else {
                    l
                };
                if heap[best].0 < heap[i].0 {
                    heap.swap(i, best);
                    i = best;
                } else {
                    break;
                }
            }
        }
    }
    (len, max_v)
}

fn emit_tactical_influence_debug(
    buf: &mut DebugDrawBuffer,
    inf: &TacticalInfluenceMaps,
    use_xy: bool,
) {
    const LAYER_TOP_K: usize = 85; // 85 * 3 = 255 <= 256 primitives max
    const COLOR_THREAT: u32 = 0xFF22_22FF; // red (`0xAABBGGRR`)
    const COLOR_ALLY: u32 = 0xFFFF_BB22; // blue/cyan (`0xAABBGGRR`)
    const COLOR_DANGER: u32 = 0xFF11_99FF; // amber (`0xAABBGGRR`)

    if !inf.origin[0].is_finite()
        || !inf.origin[1].is_finite()
        || !inf.cell_m.is_finite()
        || inf.cell_m <= 0.0
    {
        return;
    }

    let cat = cat_bit_index(DEBUG_MASK_TACTICAL);
    let kind = if use_xy {
        DEBUG_PRIM_POINT
    } else {
        DEBUG_PRIM_CIRCLE
    };
    let mut heap = [(0.0f32, 0u16); LAYER_TOP_K];

    let layers: [(&[f32; TACTICAL_MAP_CELLS], u32, f32); 3] = [
        (&inf.threat, COLOR_THREAT, if use_xy { 0.18 } else { 0.28 }),
        (&inf.ally, COLOR_ALLY, if use_xy { 0.20 } else { 0.31 }),
        (&inf.danger, COLOR_DANGER, if use_xy { 0.22 } else { 0.34 }),
    ];

    for (layer, color, elev) in layers {
        let (cnt, max_v) = collect_top_k_cells(layer, &mut heap);
        if cnt == 0 {
            continue;
        }
        let inv_max = 1.0 / max_v.max(1.0e-4);
        for &(val, cell) in &heap[..cnt] {
            let c_idx = cell as usize;
            let ix = c_idx % TACTICAL_MAP_SIDE;
            let iz = c_idx / TACTICAL_MAP_SIDE;
            let wx = inf.origin[0] + ((ix as f32) + 0.5) * inf.cell_m;
            let wz = inf.origin[1] + ((iz as f32) + 0.5) * inf.cell_m;
            let norm = (val * inv_max).clamp(0.25, 1.0);
            let radius = (inf.cell_m * 0.42 * (0.40 + 0.60 * norm)).clamp(0.2, 3.0);
            let pos = if use_xy {
                [wx, wz, elev]
            } else {
                [wx, elev, wz]
            };
            if !buf.push(DebugDrawPrimitive {
                kind,
                flags: 0,
                category: cat,
                color_rgba8: color,
                p0: pos,
                p1: [radius, 0.0, 0.0],
            }) {
                return;
            }
        }
    }
}

fn emit_acoustic_rays_debug(
    buf: &mut DebugDrawBuffer,
    acoustics: &AcousticScheduler,
    use_xy: bool,
) {
    const COLOR_CLEAR: u32 = 0xFF44_FF88; // emerald (`0xAABBGGRR`)
    const COLOR_BLOCKED: u32 = 0xFF33_66FF; // crimson/amber (`0xAABBGGRR`)

    let cat = cat_bit_index(DEBUG_MASK_NOISE);
    let mut emitted = 0usize;
    acoustics.for_each_vis_ray(|ray| {
        if emitted >= MAX_VIS_RAYS {
            return;
        }
        if !ray.start.iter().all(|v| v.is_finite()) || !ray.end.iter().all(|v| v.is_finite()) {
            return;
        }
        let color = if ray.hit { COLOR_BLOCKED } else { COLOR_CLEAR };
        let (p0, p1) = if use_xy {
            (
                [ray.start[0], ray.start[1], 0.14],
                [ray.end[0], ray.end[1], 0.14],
            )
        } else {
            (ray.start, ray.end)
        };
        if buf.push(DebugDrawPrimitive::line(cat, color, p0, p1)) {
            emitted += 1;
        }
    });
}

fn emit_physics_scene_debug(
    buf: &mut DebugDrawBuffer,
    aosoa: &AoSoAWorld,
    scene: Option<&StaticScene>,
    mask: u32,
) {
    if (mask & DEBUG_MASK_TARGETS) != 0 {
        let mut emitted = 0usize;
        let cat = cat_bit_index(DEBUG_MASK_TARGETS);
        aosoa.mask_active.for_each_entity(|eid| {
            if emitted >= 256 {
                return;
            }
            let p = aosoa.entity_position(eid);
            buf.push(DebugDrawPrimitive::sphere(cat, 0xFF44_AAFF, p, 0.5));
            emitted += 1;
        });
    }
    if (mask & DEBUG_MASK_LOS) != 0 {
        if let Some(sc) = scene {
            let cat = cat_bit_index(DEBUG_MASK_LOS);
            for (idx, s) in sc.shapes().iter().enumerate().take(64) {
                if !sc.is_shape_enabled(idx) {
                    continue;
                }
                let mn = s.aabb_min;
                let mx = s.aabb_max;
                let c = 0xFFAA_6600;
                let _ = buf.push(DebugDrawPrimitive::line(
                    cat,
                    c,
                    [mn[0], mn[1], mn[2]],
                    [mx[0], mn[1], mn[2]],
                ));
                let _ = buf.push(DebugDrawPrimitive::line(
                    cat,
                    c,
                    [mx[0], mn[1], mn[2]],
                    [mx[0], mn[1], mx[2]],
                ));
                let _ = buf.push(DebugDrawPrimitive::line(
                    cat,
                    c,
                    [mx[0], mn[1], mx[2]],
                    [mn[0], mn[1], mx[2]],
                ));
                let _ = buf.push(DebugDrawPrimitive::line(
                    cat,
                    c,
                    [mn[0], mn[1], mx[2]],
                    [mn[0], mn[1], mn[2]],
                ));
                let _ = buf.push(DebugDrawPrimitive::line(
                    cat,
                    c,
                    [mn[0], mn[1], mn[2]],
                    [mx[0], mx[1], mx[2]],
                ));
            }
        }
    }
}

/// Emits enabled `DEBUG_MASK_*` visualization primitives into [`DebugDrawBuffer`].
#[allow(clippy::too_many_arguments)]
pub fn emit_debug_draw(
    buf: &mut DebugDrawBuffer,
    aosoa: &AoSoAWorld,
    entities: Option<&EntityRegistry>,
    ai_state: Option<(&HotAgentArrays, &RichAgentPool, &FactionRegistry)>,
    debug_mask: u32,
    agent_filter: u32,
    nav: Option<&NavWorld>,
    tactical: Option<&TacticalInfluenceMaps>,
    acoustics: Option<&AcousticScheduler>,
    static_scene: Option<&StaticScene>,
    frame_epoch: u32,
    tick: u32,
    use_xy: bool,
) {
    let mask = debug_mask & gerry_abi::DEBUG_MASK_ALL;
    buf.begin_frame(mask, frame_epoch, tick);
    if mask == 0 {
        return;
    }
    let filter_idx = if agent_filter == GAME_NONE_ENTITY {
        None
    } else {
        resolve_live_idx(agent_filter, entities, aosoa).or(Some(agent_filter))
    };

    // World-level bounded overlays first so dense crowds never starve them out of the 4096 ring
    if (mask & DEBUG_MASK_FLOW_FIELD) != 0 {
        if let Some(n) = nav {
            emit_nav_flow_debug(buf, n, use_xy);
        }
    }
    if (mask & DEBUG_MASK_TACTICAL) != 0 {
        if let Some(inf) = tactical {
            emit_tactical_influence_debug(buf, inf, use_xy);
        }
    }
    if (mask & DEBUG_MASK_NOISE) != 0 {
        if let Some(ac) = acoustics {
            emit_acoustic_rays_debug(buf, ac, use_xy);
        }
    }

    let Some((hot, rich, factions)) = ai_state else {
        emit_physics_scene_debug(buf, aosoa, static_scene, mask);
        return;
    };

    // Targetables markers
    if (mask & DEBUG_MASK_TARGETS) != 0 {
        let mut emitted = 0usize;
        factions.mask_targetable.for_each_entity(|tid| {
            if emitted >= 256 {
                return;
            }
            let p = aosoa.entity_position(tid);
            buf.push(DebugDrawPrimitive::sphere(
                cat_bit_index(DEBUG_MASK_TARGETS),
                0xFF33_33FF, // red
                p,
                0.65,
            ));
            emitted += 1;
        });
    }

    factions.mask_ai_active.for_each_entity(|eid| {
        if let Some(f) = filter_idx {
            if eid != f {
                return;
            }
        }
        let idx = eid as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let p = aosoa.entity_position(eid);
        let rslot = hot.rich_slot[idx];
        let r_opt = rich.get(rslot);

        if (mask & DEBUG_MASK_LOD) != 0 {
            let color = match hot.lod_tier(idx) {
                AI_LOD_FULL => 0xFF00_FF00,    // green
                AI_LOD_REDUCED => 0xFF00_FFFF, // yellow
                AI_LOD_CROWD => 0xFF00_88FF,   // orange
                _ => 0xFF88_8888,              // grey
            };
            let p0 = if use_xy {
                [p[0], p[1], p[2] + 0.25]
            } else {
                [p[0], p[1] + 2.1, p[2]]
            };
            buf.push(DebugDrawPrimitive {
                kind: DEBUG_PRIM_POINT,
                flags: 0,
                category: cat_bit_index(DEBUG_MASK_LOD),
                color_rgba8: color,
                p0,
                p1: [0.35, 0.0, 0.0],
            });
        }

        if (mask & DEBUG_MASK_BRAIN_STATE) != 0 {
            let color = match hot.state[idx] {
                AI_STATE_ATTACK => 0xFF00_00FF,
                AI_STATE_FLEE => 0xFFFF_00FF,
                AI_STATE_COVER => 0xFFFF_FF00,
                _ => 0xFFAA_FFAA,
            };
            buf.push(DebugDrawPrimitive {
                kind: DEBUG_PRIM_CIRCLE,
                flags: 0,
                category: cat_bit_index(DEBUG_MASK_BRAIN_STATE),
                color_rgba8: color,
                p0: p,
                p1: [0.8, 0.0, 0.0],
            });
        }

        if (mask & DEBUG_MASK_AVOIDANCE) != 0 {
            let dv = hot.desired_vel(idx);
            let p1 = if use_xy {
                [p[0] + dv[0] * 0.4, p[1] + dv[1] * 0.4, p[2]]
            } else {
                [p[0] + dv[0] * 0.4, p[1], p[2] + dv[1] * 0.4]
            };
            buf.push(DebugDrawPrimitive {
                kind: DEBUG_PRIM_ARROW,
                flags: 0,
                category: cat_bit_index(DEBUG_MASK_AVOIDANCE),
                color_rgba8: 0xFFFF_8800,
                p0: p,
                p1,
            });
        }

        if (mask & (DEBUG_MASK_LOS | DEBUG_MASK_PERCEPTION)) != 0 {
            if let Some(ti) = resolve_live_idx(hot.target_handle[idx], entities, aosoa) {
                let tp = aosoa.entity_position(ti);
                let has_los = r_opt.is_some_and(|r| (r.mem_flags & RICH_MEM_HAS_LOS) != 0);
                let col = if has_los { 0xFF00_FF00 } else { 0xFF00_88FF };
                let (a0, b0) = if use_xy {
                    ([p[0], p[1], p[2] + 0.2], [tp[0], tp[1], tp[2] + 0.2])
                } else {
                    ([p[0], p[1] + 1.2, p[2]], [tp[0], tp[1] + 1.2, tp[2]])
                };
                buf.push(DebugDrawPrimitive::line(
                    cat_bit_index(DEBUG_MASK_LOS),
                    col,
                    a0,
                    b0,
                ));
            }
        }

        if let Some(r) = r_opt {
            if (mask & DEBUG_MASK_PERCEPTION) != 0 && (r.mem_flags & RICH_MEM_LKP_VALID) != 0 {
                buf.push(DebugDrawPrimitive::sphere(
                    cat_bit_index(DEBUG_MASK_PERCEPTION),
                    0xFF00_CCFF,
                    r.lkp_pos,
                    0.4,
                ));
            }
            if (mask & DEBUG_MASK_NOISE) != 0 && (r.mem_flags & RICH_MEM_NOISE_VALID) != 0 {
                buf.push(DebugDrawPrimitive {
                    kind: DEBUG_PRIM_CIRCLE,
                    flags: 0,
                    category: cat_bit_index(DEBUG_MASK_NOISE),
                    color_rgba8: 0xFFFF_FF44,
                    p0: r.noise_pos,
                    p1: [1.5, 0.0, 0.0],
                });
            }
            if (mask & DEBUG_MASK_TACTICAL) != 0 && (r.mem_flags & RICH_MEM_TACTICAL_VALID) != 0 {
                buf.push(DebugDrawPrimitive::line(
                    cat_bit_index(DEBUG_MASK_TACTICAL),
                    0xFFFF_00AA,
                    p,
                    r.tactical_pos,
                ));
            }
            if (mask & DEBUG_MASK_NAV_PATH) != 0 && r.astar_wp_count > 0 {
                let mut prev = p;
                let end = (r.astar_wp_count as usize).min(r.astar_waypoints.len());
                let start = (r.astar_wp_cursor as usize).min(end);
                for &wp in &r.astar_waypoints[start..end] {
                    let nxt = if use_xy {
                        [wp[0], wp[1], p[2]]
                    } else {
                        [wp[0], p[1], wp[1]]
                    };
                    buf.push(DebugDrawPrimitive {
                        kind: DEBUG_PRIM_LINE,
                        flags: 0,
                        category: cat_bit_index(DEBUG_MASK_NAV_PATH),
                        color_rgba8: 0xFF00_FF88,
                        p0: prev,
                        p1: nxt,
                    });
                    prev = nxt;
                }
            }
            if (mask & DEBUG_MASK_ATTACK_TOKENS) != 0 {
                if let Some(ti) = resolve_live_idx(hot.target_handle[idx], entities, aosoa) {
                    if factions.tokens.holds_token(ti, eid) {
                        let tp = aosoa.entity_position(ti);
                        let (a0, b0) = if use_xy {
                            ([p[0], p[1], p[2] + 0.3], [tp[0], tp[1], tp[2] + 0.3])
                        } else {
                            ([p[0], p[1] + 1.8, p[2]], [tp[0], tp[1] + 1.8, tp[2]])
                        };
                        buf.push(DebugDrawPrimitive::line(
                            cat_bit_index(DEBUG_MASK_ATTACK_TOKENS),
                            0xFF00_44FF,
                            a0,
                            b0,
                        ));
                    }
                }
            }
        }
    });
}
