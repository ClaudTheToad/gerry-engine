//! Generic Scalable AI Core (`crates/gerry-sim/src/ai/*`).
//!
//! Heap-allocated on demand (`Box<AiWorld>` via `alloc_zeroed`, `0 B` `.bss`, `<= 2.6 MiB`)
//! combining Hot/Cold SoA blackboards (`51,200` hot entities + `2048` rich agents), 64-faction
//! O(1) relations, zero-alloc target spatial hash, Kung-Fu Circle attack tokens, 3-stage BVH
//! perception, Crowd/Rich FSM + Event-Driven BT + IAUS Utility brains, `64x64` tactical influence
//! maps, resumable Grid A*/Theta*, 16-slot Context Steering + ORCA-lite, and deterministic
//! integer-budget LOD scheduling.

pub mod archetype;
pub mod blackboard;
pub mod brain;
pub mod factions;
pub mod locomotion;
pub mod perception;
pub mod scheduler;
pub mod tactical;

#[cfg(test)]
mod tests;

use archetype::AgentDefTable;
use blackboard::{
    HotAgentArrays, RichAgentPool, AI_STATE_DEAD, AI_STATE_IDLE, NO_RICH_SLOT,
    RICH_MEM_BT_INTERRUPTED,
};
use factions::{FactionRegistry, TargetIndex};
use locomotion::step_locomotion_with_hint;
use perception::{
    resolve_handle_for_idx, resolve_live_idx, step_noise_events, step_vision_and_memory,
    NoiseEvent, PerceptionState,
};
use scheduler::{
    emit_debug_draw, record_budget_deferral, required_sched_scratch_u16,
    schedule_agents_single_pass, AiScheduler,
};
use tactical::{TacticalQueryRequest, TacticalWorld};

use crate::anim::push_game_event_opt;
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::arena::FrameBumpArena;
use crate::entities::EntityRegistry;
use crate::nav::NavWorld;
use crate::static_scene::StaticScene;
use gerry_abi::{
    unpack_ai_agent_ext_word, unpack_ai_agent_word, AiBudgetConfig, AiFlightRecord, AiInfo,
    AiStats, DebugDrawBuffer, GameCommand, GameEvent, GameEventBuffer, AI_ABI_VERSION,
    AI_AGENT_EXT_NAV_SLOT_SHIFT, AI_AGENT_FLAG_NAV, AI_AGENT_FLAG_TARGETABLE, AI_BRAIN_CROWD_FSM,
    AI_BRAIN_NONE, AI_BUDGET_WORD_COUNT, AI_CONFIGURE_APPLY_PRESET, AI_FLIGHT_DAMAGED,
    AI_FLIGHT_RECORD_CAPACITY, AI_INFLUENCE_LAYER_ALLY, AI_INFLUENCE_LAYER_DANGER,
    AI_INFLUENCE_LAYER_THREAT, AI_INFO_FLAG_BUDGET_SATURATED, AI_INFO_FLAG_DEBUG_DRAW,
    AI_INFO_FLAG_ENABLED, AI_INFO_FLAG_FLIGHT_RECORDER, AI_INFO_MAGIC, AI_LOD_AUTO, AI_LOD_CROWD,
    AI_LOD_FULL, AI_LOD_REDUCED, AI_MAX_AGENTS, AI_MAX_ARCHETYPES, AI_NO_TILED_GOAL, AI_ROLE_AUTO,
    AI_TUNE_FLAG_BT_TREE, AI_TUNE_FLAG_NAV_SLOT, AI_TUNE_FLAG_ORCA_HORIZON,
    AI_TUNE_FLAG_PERSONALITY, AI_TUNE_FLAG_ROLE, AI_TUNE_FLAG_TILED_GOAL, GAME_EVENT_AI_DAMAGED,
    GAME_EVENT_AI_KILLED, GAME_NONE_ENTITY, GAME_OP_AI_AGENT_REMOVE, GAME_OP_AI_AGENT_SET,
    GAME_OP_AI_CONFIGURE, GAME_OP_AI_DEF_SET, GAME_OP_AI_EMIT_NOISE, GAME_OP_AI_FACTION_RELATION,
    GAME_OP_AI_INFLUENCE_STAMP, GAME_OP_AI_MARK_TARGETABLE, GAME_OP_AI_SET_DEBUG_MASK,
    GAME_OP_AI_SET_LOD_TIER, GAME_OP_AI_SET_TARGET, GAME_OP_AI_TACTICAL_QUERY,
    GAME_OP_AI_TUNE_AGENT,
};

/// Maximum `Box<AiWorld>` footprint (`2,595,000 B`, leaving `DebugDrawBuffer` lazily hosted on `WorldSimulation`).
pub const AI_WORLD_MAX_BYTES: usize = 2_595_000;

/// Deterministic splitmix64 PRNG mixing `(seed, entity_idx, tick)`.
#[inline(always)]
pub const fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

/// Deterministic `[0.0, 1.0)` float PRNG from `(seed, entity_idx, tick)`.
#[inline(always)]
pub fn ai_rng_f32(seed: u32, entity_idx: u32, tick: u32) -> f32 {
    let s = ((seed as u64) << 32) ^ ((entity_idx as u64) << 16) ^ (tick as u64);
    let r = splitmix64(s);
    ((r >> 40) as u32) as f32 * (1.0 / 16_777_216.0)
}

/// On-demand heap-allocated Generic Scalable AI World (`<= 2.6 MiB`, `0 B` in `.bss`).
pub struct AiWorld {
    pub budget: AiBudgetConfig,
    pub seed: u32,
    pub auto_integrate_positions: bool,
    pub use_xy: bool,
    pub archetypes: AgentDefTable,
    pub factions: FactionRegistry,
    pub hot: HotAgentArrays,
    pub rich: RichAgentPool,
    pub perception: PerceptionState,
    pub tactical: TacticalWorld,
    pub scheduler: AiScheduler,
}

const _: () = assert!(core::mem::size_of::<AiWorld>() <= AI_WORLD_MAX_BYTES);

impl AiWorld {
    /// Allocates and initializes an [`AiWorld`] directly on the heap via `alloc_zeroed`
    /// without staging `~2.5 MiB` on 1 MiB Windows/Wasm call stacks.
    pub fn boxed_new() -> Box<Self> {
        Self::boxed_with_budget(AiBudgetConfig::balanced(), 1)
    }

    /// Allocates an [`AiWorld`] with explicit initial deterministic budget and RNG seed.
    pub fn boxed_with_budget(budget: AiBudgetConfig, seed: u32) -> Box<Self> {
        let layout = std::alloc::Layout::new::<Self>();
        // SAFETY: All fields are plain integers, floats, POD arrays, or bitsets with valid zero bit patterns,
        // and all sentinels are explicitly initialized in `reset_in_place`.
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut Self };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        // SAFETY: `ptr` belongs to the global allocator with `Layout::new::<Self>()`.
        let mut world = unsafe { Box::from_raw(ptr) };
        world.reset_in_place(budget, seed);
        world
    }

    /// Resets every AI subsystem in-place with zero heap allocations.
    pub fn reset_in_place(&mut self, budget: AiBudgetConfig, seed: u32) {
        self.budget = budget.sanitized();
        self.seed = seed;
        self.auto_integrate_positions = true;
        self.use_xy = false;
        self.archetypes.reset_in_place();
        self.factions.reset_in_place();
        self.hot.reset_in_place();
        self.rich.reset_in_place();
        self.perception.reset_in_place();
        self.tactical.reset_in_place();
        self.scheduler.reset_in_place();
    }

    /// Registers or updates an AI agent on `entity_idx` (`0..51,200`).
    #[allow(clippy::too_many_arguments)]
    pub fn set_agent(
        &mut self,
        entity_idx: u32,
        archetype_id: u8,
        brain_kind_override: Option<u8>,
        faction: u8,
        lod_or_auto: u16,
        flags: u8,
        home_pos: [f32; 3],
        leash_radius: f32,
    ) -> bool {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES || (archetype_id as usize) >= AI_MAX_ARCHETYPES {
            return false;
        }
        let is_new = !self.factions.mask_ai_active.contains(entity_idx);
        if is_new && self.factions.mask_ai_active.len() >= self.budget.max_agents.min(AI_MAX_AGENTS)
        {
            return false;
        }

        let def = *self.archetypes.get(archetype_id);
        let brain = match brain_kind_override {
            Some(b) if b != AI_BRAIN_NONE => b,
            _ => def.brain_kind,
        };
        let fac = faction & 0x3F;

        self.factions.mask_ai_active.insert(entity_idx);
        self.factions.defined_faction_mask |= 1u64 << fac;
        self.hot.archetype[idx] = archetype_id;
        self.hot.set_brain_kind(idx, brain);
        self.hot.faction[idx] = fac;
        self.hot.flags[idx] = flags;
        self.hot.set_lod_override(idx, lod_or_auto);
        if lod_or_auto < 4 {
            self.hot.set_lod_tier(idx, lod_or_auto as u8);
        } else {
            self.hot.set_lod_tier(idx, AI_LOD_CROWD);
        }
        if is_new {
            self.hot.state[idx] = AI_STATE_IDLE;
            self.hot.prev_state[idx] = AI_STATE_IDLE;
            self.hot.state_timer[idx] = 0;
            self.hot.attack_cd[idx] = 0;
            self.hot.target_handle[idx] = GAME_NONE_ENTITY;
            self.hot.hp[idx] = def.max_hp;
            self.hot.set_desired_vel(idx, 0.0, 0.0);
            self.hot.set_tiled_goal(idx, None);
            self.hot.set_role(idx, AI_ROLE_AUTO);
        }

        let needs_rich = brain != AI_BRAIN_CROWD_FSM
            || lod_or_auto == AI_LOD_FULL as u16
            || lod_or_auto == AI_LOD_REDUCED as u16
            || leash_radius > 0.0;
        let role_cur = self.hot.role(idx);
        if needs_rich && self.hot.rich_slot[idx] == NO_RICH_SLOT {
            if let Some(slot) = self.rich.alloc(entity_idx, home_pos, leash_radius) {
                self.hot.rich_slot[idx] = slot;
                if let Some(r) = self.rich.get_mut(slot) {
                    r.init_personality(self.seed, entity_idx, role_cur, 0);
                }
            }
        } else if let Some(r) = self.rich.get_mut(self.hot.rich_slot[idx]) {
            r.reset_for(entity_idx, home_pos, leash_radius);
            r.init_personality(self.seed, entity_idx, role_cur, 0);
        }

        if (flags & AI_AGENT_FLAG_TARGETABLE) != 0 {
            self.factions.mark_targetable(entity_idx, fac, true, 1.0);
        }
        if (flags & AI_AGENT_FLAG_NAV) != 0 && self.hot.nav_slot(idx).is_none() {
            self.hot.set_nav_slot(idx, Some(0));
        }

        true
    }

    /// Applies the optional packed extension word (`tiledGoalPlus1 | role | btTreeId | bias | navSlotPlus1`)
    /// to an already-registered agent (`ext_word == 0` is a backward-compatible no-op).
    pub fn apply_agent_ext(&mut self, entity_idx: u32, ext_word: u32) {
        if ext_word == 0 {
            return;
        }
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES || !self.factions.mask_ai_active.contains(entity_idx) {
            return;
        }
        let (tiled_plus_1, role, bt_tree_id, bias) = unpack_ai_agent_ext_word(ext_word);
        if tiled_plus_1 > 0 {
            let goal = tiled_plus_1 - 1;
            self.hot.set_tiled_goal(
                idx,
                if goal < AI_NO_TILED_GOAL {
                    Some(goal)
                } else {
                    None
                },
            );
        }
        let nav_slot_plus_1 = ((ext_word >> AI_AGENT_EXT_NAV_SLOT_SHIFT) & 0x07) as u8;
        if nav_slot_plus_1 > 0 && nav_slot_plus_1 <= 4 {
            self.hot.set_nav_slot(idx, Some(nav_slot_plus_1 - 1));
        }
        self.hot.set_role(idx, role);
        if let Some(r) = self.rich.get_mut(self.hot.rich_slot[idx]) {
            r.bt_tree_id = bt_tree_id & 0x07;
            r.init_personality(self.seed, entity_idx, role, bias);
        }
    }

    /// Invalidates any in-flight or cached tactical A* paths when navigation walls/doors change.
    #[inline]
    pub fn on_nav_grid_changed(&mut self, new_grid_hash: u64) {
        self.tactical
            .astar
            .invalidate_for_grid_change(new_grid_hash, &mut self.rich);
    }

    /// Removes an agent from AI tracking (releasing rich slots & attack tokens).
    pub fn remove_agent(&mut self, entity_idx: u32) {
        let idx = entity_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        self.factions.mask_ai_active.remove(entity_idx);
        self.factions.tokens.release_all_for_agent(entity_idx);
        self.tactical.astar.cancel_agent(entity_idx);
        let rslot = self.hot.rich_slot[idx];
        if rslot != NO_RICH_SLOT {
            self.rich.free(rslot);
        }
        self.hot.clear_entity(idx);
    }

    /// Cleans up all AI, targetability, token, and A* state when an entity is freed.
    pub fn on_entity_freed(&mut self, entity_index: u32) {
        let idx = entity_index as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        self.remove_agent(entity_index);
        self.factions.mask_targetable.remove(entity_index);
        self.factions.tokens.release_all_for_target(entity_index);
    }

    /// Applies direct HP damage to an AI agent, triggering `DAMAGED`/`KILLED` events & BT interrupt.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_damage(
        &mut self,
        victim_idx: u32,
        attacker_handle: u32,
        damage: f32,
        aosoa: &AoSoAWorld,
        entities: Option<&EntityRegistry>,
        mut events: Option<&mut GameEventBuffer>,
        tick: u32,
    ) {
        let idx = victim_idx as usize;
        if idx >= WORLD_MAX_ENTITIES || !self.factions.mask_ai_active.contains(victim_idx) {
            return;
        }
        if !damage.is_finite() || damage <= 0.0 || self.hot.state[idx] == AI_STATE_DEAD {
            return;
        }
        self.hot.hp[idx] = (self.hot.hp[idx] - damage).max(0.0);
        let pos = aosoa.entity_position(victim_idx);
        let v_handle = resolve_handle_for_idx(victim_idx, entities);

        if let Some(r) = self.rich.get_mut(self.hot.rich_slot[idx]) {
            r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
        }

        push_game_event_opt(
            events.as_deref_mut(),
            GameEvent {
                kind: GAME_EVENT_AI_DAMAGED,
                flags: 0,
                aux16: self.hot.archetype[idx] as u16,
                a: v_handle,
                b: attacker_handle,
                pos,
                magnitude: damage,
                tick,
            },
        );
        self.scheduler.push_flight(AiFlightRecord {
            tick,
            entity: victim_idx,
            kind: AI_FLIGHT_DAMAGED,
            brain_kind: self.hot.brain_kind(idx),
            from_state: self.hot.state[idx],
            to_state: self.hot.state[idx],
            target: attacker_handle,
            pos,
            value: damage,
        });

        if self.hot.hp[idx] <= 0.0 {
            self.hot.prev_state[idx] = self.hot.state[idx];
            self.hot.state[idx] = AI_STATE_DEAD;
            self.factions.tokens.release_all_for_agent(victim_idx);
            self.factions.tokens.release_all_for_target(victim_idx);
            self.factions.mask_targetable.remove(victim_idx);
            self.tactical.astar.cancel_agent(victim_idx);
            let rslot = self.hot.rich_slot[idx];
            if rslot != NO_RICH_SLOT {
                self.rich.free(rslot);
                self.hot.rich_slot[idx] = NO_RICH_SLOT;
            }
            push_game_event_opt(
                events,
                GameEvent {
                    kind: GAME_EVENT_AI_KILLED,
                    flags: 0,
                    aux16: self.hot.archetype[idx] as u16,
                    a: v_handle,
                    b: attacker_handle,
                    pos,
                    magnitude: 0.0,
                    tick,
                },
            );
        }
    }

    /// Queues a noise/alert stimulus into the fixed per-tick ring.
    #[inline]
    #[allow(clippy::too_many_arguments)]
    pub fn emit_noise(
        &mut self,
        source_handle: u32,
        faction: u8,
        origin: [f32; 3],
        radius_m: f32,
        kind: u32,
        tick: u32,
        entities: Option<&EntityRegistry>,
        aosoa: &AoSoAWorld,
    ) -> bool {
        let src_idx = resolve_live_idx(source_handle, entities, aosoa).unwrap_or(u32::MAX);
        self.perception.noise_ring.push(NoiseEvent {
            source_handle,
            source_idx: src_idx,
            faction: faction & 0x3F,
            origin,
            radius_m,
            kind,
            tick,
        })
    }

    /// Queues a budgeted tactical query (`Cover`, `Flank`, `Retreat`, `Ambush`).
    #[inline]
    pub fn request_tactical_query(
        &mut self,
        agent_idx: u32,
        kind: u16,
        threat_pos: [f32; 3],
        search_radius_m: f32,
        req_id: u32,
    ) -> bool {
        self.tactical.push_query(TacticalQueryRequest {
            active: true,
            agent_idx,
            kind,
            req_id,
            threat_pos,
            search_radius_m,
        })
    }

    /// Queues a resumable A* + Theta* path request for a rich agent.
    pub fn request_astar_path(&mut self, agent_idx: u32, goal_2d: [f32; 2]) -> bool {
        let idx = agent_idx as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return false;
        }
        if self.hot.rich_slot[idx] == NO_RICH_SLOT {
            if let Some(slot) = self.rich.alloc(agent_idx, [0.0; 3], 0.0) {
                self.hot.rich_slot[idx] = slot;
            }
        }
        let rslot = self.hot.rich_slot[idx];
        self.tactical
            .astar
            .enqueue(agent_idx, rslot, goal_2d, &mut self.rich)
    }

    /// Applies one `GAME_OP_AI_*` (`136..=146`) command packet from `GameCommandBuffer`.
    pub fn apply_command(
        &mut self,
        cmd: &GameCommand,
        entities: Option<&EntityRegistry>,
        aosoa: &AoSoAWorld,
        _events: Option<&mut GameEventBuffer>,
        tick: u32,
    ) -> bool {
        // SAFETY: `AiPayload` is `Pod` union arm covering bytes `8..32`.
        let ap = unsafe { cmd.payload.ai };
        let resolve = |raw: u32| -> Option<u32> { resolve_live_idx(raw, entities, aosoa) };

        match cmd.opcode {
            GAME_OP_AI_CONFIGURE => {
                if cmd.aux16 == AI_CONFIGURE_APPLY_PRESET {
                    self.budget = AiBudgetConfig::preset(ap.arg0).sanitized();
                } else if cmd.aux16 < AI_BUDGET_WORD_COUNT {
                    self.budget.set_word(cmd.aux16, ap.arg0);
                    self.budget = self.budget.sanitized();
                }
                true
            }
            GAME_OP_AI_AGENT_SET => {
                let Some(idx) = resolve(cmd.target) else {
                    return false;
                };
                let (brain, fac, lod, flags) = unpack_ai_agent_word(ap.arg0);
                let lod_or_auto = if lod < 4 { lod as u16 } else { AI_LOD_AUTO };
                let ok = self.set_agent(
                    idx,
                    (cmd.aux16 & 0xFF) as u8,
                    if brain == AI_BRAIN_NONE {
                        None
                    } else {
                        Some(brain)
                    },
                    fac,
                    lod_or_auto,
                    flags,
                    ap.pos,
                    ap.scalar,
                );
                if ok && ap.arg1 != 0 {
                    self.apply_agent_ext(idx, ap.arg1);
                }
                ok
            }
            GAME_OP_AI_AGENT_REMOVE => {
                if let Some(idx) = resolve(cmd.target) {
                    self.remove_agent(idx);
                    true
                } else {
                    false
                }
            }
            GAME_OP_AI_FACTION_RELATION => {
                let sym = (cmd.flags & 1) != 0;
                self.factions.set_relation(
                    (cmd.aux16 & 0x3F) as u8,
                    (ap.arg0 & 0x3F) as u8,
                    ap.arg1,
                    sym,
                );
                true
            }
            GAME_OP_AI_SET_TARGET => {
                let Some(idx) = resolve(cmd.target) else {
                    return false;
                };
                self.hot.target_handle[idx as usize] = ap.arg0;
                if let Some(r) = self.rich.get_mut(self.hot.rich_slot[idx as usize]) {
                    if ap.arg0 == GAME_NONE_ENTITY {
                        r.mem_flags &= !blackboard::RICH_MEM_TLS_VALID;
                        r.forget_ttl_ticks = 0;
                    } else {
                        r.forget_ttl_ticks = self
                            .archetypes
                            .get(self.hot.archetype[idx as usize])
                            .forget_ttl_ticks;
                        if ap.pos.iter().all(|v| v.is_finite()) {
                            r.lkp_pos = ap.pos;
                            r.lkp_tick = tick;
                            r.mem_flags |= blackboard::RICH_MEM_LKP_VALID | RICH_MEM_BT_INTERRUPTED;
                        }
                    }
                }
                true
            }
            GAME_OP_AI_MARK_TARGETABLE => {
                let Some(idx) = resolve(cmd.target) else {
                    return false;
                };
                self.factions.mark_targetable(
                    idx,
                    (cmd.aux16 & 0x3F) as u8,
                    ap.arg0 != 0,
                    ap.scalar,
                );
                true
            }
            GAME_OP_AI_EMIT_NOISE => self.emit_noise(
                cmd.target,
                (cmd.aux16 & 0x3F) as u8,
                ap.pos,
                ap.scalar,
                ap.arg0,
                tick,
                entities,
                aosoa,
            ),
            GAME_OP_AI_TACTICAL_QUERY => {
                let Some(idx) = resolve(cmd.target) else {
                    return false;
                };
                self.request_tactical_query(idx, cmd.aux16, ap.pos, ap.scalar, ap.arg0)
            }
            GAME_OP_AI_SET_DEBUG_MASK => {
                self.budget.debug_mask = ap.arg0 & gerry_abi::DEBUG_MASK_ALL;
                self.scheduler.debug_agent_filter = ap.arg1;
                true
            }
            GAME_OP_AI_DEF_SET => {
                self.archetypes
                    .set_field((cmd.aux16 & 0x3F) as u8, ap.arg0, ap.arg1)
            }
            GAME_OP_AI_SET_LOD_TIER => {
                let Some(idx) = resolve(cmd.target) else {
                    return false;
                };
                self.hot.set_lod_override(idx as usize, cmd.aux16);
                if cmd.aux16 < 4 {
                    self.hot.set_lod_tier(idx as usize, cmd.aux16 as u8);
                }
                true
            }
            GAME_OP_AI_TUNE_AGENT => {
                let Some(idx) = resolve(cmd.target) else {
                    return false;
                };
                if !self.factions.mask_ai_active.contains(idx) {
                    return false;
                }
                let ui = idx as usize;
                let mask = cmd.aux16;
                let auto = mask == 0;
                let (tiled_plus_1, role, bt_tree_id, bias) = unpack_ai_agent_ext_word(ap.arg0);
                let nav_slot_plus_1 = ((ap.arg0 >> AI_AGENT_EXT_NAV_SLOT_SHIFT) & 0x07) as u8;
                if (mask & AI_TUNE_FLAG_TILED_GOAL) != 0 || (auto && tiled_plus_1 > 0) {
                    if tiled_plus_1 == 0 {
                        self.hot.set_tiled_goal(ui, None);
                    } else {
                        let g = tiled_plus_1 - 1;
                        self.hot
                            .set_tiled_goal(ui, if g < AI_NO_TILED_GOAL { Some(g) } else { None });
                    }
                }
                let mut role_or_bias_changed = false;
                if (mask & AI_TUNE_FLAG_ROLE) != 0 || (auto && role != 0) {
                    self.hot.set_role(ui, role);
                    role_or_bias_changed = true;
                }
                if (mask & AI_TUNE_FLAG_NAV_SLOT) != 0 || (auto && nav_slot_plus_1 > 0) {
                    let s = if nav_slot_plus_1 > 0 && nav_slot_plus_1 <= 4 {
                        Some(nav_slot_plus_1 - 1)
                    } else {
                        None
                    };
                    self.hot.set_nav_slot(ui, s);
                }
                let cur_role = self.hot.role(ui);
                if let Some(r) = self.rich.get_mut(self.hot.rich_slot[ui]) {
                    if (mask & AI_TUNE_FLAG_BT_TREE) != 0 || (auto && bt_tree_id != 0) {
                        r.bt_tree_id = bt_tree_id & 0x07;
                        r.bt_active_node = 0;
                        r.bt_sp = 0;
                        r.bt_wait_ticks = 0;
                        r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
                    }
                    if (mask & AI_TUNE_FLAG_PERSONALITY) != 0
                        || role_or_bias_changed
                        || (auto && bias != 0)
                    {
                        r.init_personality(self.seed, idx, cur_role, bias);
                    }
                    if ((mask & AI_TUNE_FLAG_ORCA_HORIZON) != 0 || (auto && ap.scalar > 0.0))
                        && ap.scalar.is_finite()
                        && ap.scalar > 0.0
                    {
                        r.orca_horizon_s = ap.scalar.clamp(0.25, 3.0);
                    }
                }
                true
            }
            GAME_OP_AI_INFLUENCE_STAMP => {
                let z = if self.use_xy { ap.pos[1] } else { ap.pos[2] };
                let radius = if ap.scalar.is_finite() && ap.scalar > 0.0 {
                    ap.scalar
                } else if ap.arg1 > 0 {
                    (ap.arg1 as f32) * 0.01
                } else {
                    4.0
                };
                let value = if ap.arg0 == 0 {
                    if ap.arg1 > 0 {
                        (ap.arg1 as f32) * 0.01
                    } else {
                        10.0
                    }
                } else {
                    let bits_f = f32::from_bits(ap.arg0);
                    if bits_f.is_finite() && (1.0e-3..=10_000.0).contains(&bits_f) {
                        bits_f
                    } else {
                        (ap.arg0 as f32) * 0.01
                    }
                };
                let layer = match cmd.aux16 {
                    AI_INFLUENCE_LAYER_THREAT => AI_INFLUENCE_LAYER_THREAT,
                    AI_INFLUENCE_LAYER_ALLY => AI_INFLUENCE_LAYER_ALLY,
                    _ => AI_INFLUENCE_LAYER_DANGER,
                };
                self.tactical
                    .influence
                    .stamp_disc(layer, ap.pos[0], z, radius, value);
                true
            }
            _ => false,
        }
    }

    /// Advances the complete AI director by one fixed simulation tick (`60 Hz`).
    #[allow(clippy::too_many_arguments)]
    pub fn step_tick(
        &mut self,
        scene: &StaticScene,
        mut nav: Option<&mut NavWorld>,
        aosoa: &mut AoSoAWorld,
        arena: &mut FrameBumpArena,
        entities: Option<&EntityRegistry>,
        mut events: Option<&mut GameEventBuffer>,
        mut debug_draw: Option<&mut DebugDrawBuffer>,
        focus_pos: [f32; 3],
        dt_step: f32,
        tick: u32,
        frame_epoch: u32,
    ) {
        let entry_mark = arena.mark();
        let use_xy = scene.ground_axes()[1] == 1;
        self.use_xy = use_xy;

        // 1. Token TTL expiration + tactical influence propagation & bounds sync
        self.factions.tokens.step_timeouts();
        if self.rich.used_count() > 0
            || self.tactical.query_count > 0
            || self.tactical.influence.active_stamp_ticks > 0
        {
            if let Some(ref n) = nav {
                let span = (n.grid.desc.w as f32 * n.grid.desc.cell_m)
                    .max(n.grid.desc.h as f32 * n.grid.desc.cell_m);
                self.tactical
                    .influence
                    .sync_bounds(n.grid.desc.origin, span);
            }
            self.tactical
                .influence
                .stamp_entities_sample(&self.factions, &self.hot, aosoa, use_xy);
            self.tactical.influence.step_sliced_propagation();
        }

        // 2. Resumable A* / Theta* pathfinding up to `astar_expansions_per_tick`
        let astar_expanded = if let Some(ref n) = nav {
            self.tactical.astar.step(
                &n.grid,
                aosoa,
                &mut self.rich,
                self.budget.astar_expansions_per_tick,
                use_xy,
            )
        } else {
            0
        };

        // 3. Zero-alloc LOD & phase scheduling + Target Index inside disjoint arena slices
        let sched_u16 = required_sched_scratch_u16(&self.factions, &self.budget);
        let think_count: u32;
        let lod_counts: [u32; 4];
        let deferred_count: u32;
        let mut has_context_orca = false;
        let mut los_rays_used = 0u32;

        if sched_u16 > 0 {
            let think_mark = arena.mark();
            let target_u16 = if !self.factions.mask_targetable.is_empty() {
                TargetIndex::required_scratch_u16(&self.factions)
            } else {
                0
            };
            let need_before = !self
                .scheduler
                .think_rover
                .is_multiple_of(WORLD_MAX_ENTITIES as u32);
            let temp_cap = if need_before {
                sched_u16 * 3
            } else {
                sched_u16
            };
            let total_u16 = sched_u16 + temp_cap.max(target_u16);
            let avail_u16 = arena
                .capacity_bytes()
                .saturating_sub(arena.used_bytes() + 64)
                / 2;
            let alloc_u16 = if total_u16 <= avail_u16 {
                total_u16
            } else {
                sched_u16 + target_u16
            };
            let scratch_opt = arena.alloc_uninit_slice::<u16>(alloc_u16);

            let (thinks, lods, def_cnt, ctx_orca) = if let Some(scratch_raw) = scratch_opt {
                let (sched_raw, tail_raw) = scratch_raw.split_at_mut(sched_u16);
                let sched = schedule_agents_single_pass(
                    sched_raw,
                    tail_raw,
                    &self.factions,
                    aosoa,
                    &mut self.hot,
                    &self.rich,
                    &self.budget,
                    focus_pos,
                    tick,
                    use_xy,
                    &mut self.scheduler.think_rover,
                );
                let think_batch = sched.think_batch;
                let lods = sched.lod_counts;
                let def_cnt = sched.deferred_count;
                let ctx_orca = sched.has_context_orca;

                let target_index =
                    if target_u16 > 0 && !think_batch.is_empty() && tail_raw.len() >= target_u16 {
                        // SAFETY: `TargetIndex::build_in_slice` initializes `counts`/`cell_start` or `ids`.
                        let target_buf = unsafe {
                            core::slice::from_raw_parts_mut(
                                tail_raw.as_mut_ptr() as *mut u16,
                                target_u16,
                            )
                        };
                        TargetIndex::build_in_slice(
                            target_buf,
                            &self.factions,
                            aosoa,
                            scene.ground_axes(),
                        )
                    } else {
                        TargetIndex::Empty
                    };

                let flight_ring = &mut self.scheduler;

                // 4. 3-stage sight perception + memory decay BEFORE noise occlusion (reserving LOS ray budget)
                step_vision_and_memory(
                    &mut self.perception,
                    think_batch,
                    scene,
                    aosoa,
                    entities,
                    &mut self.hot,
                    &mut self.rich,
                    &self.archetypes,
                    &mut self.factions,
                    &target_index,
                    &self.budget,
                    events.as_deref_mut(),
                    tick,
                    &mut los_rays_used,
                    |rec| flight_ring.push_flight(rec),
                );

                step_noise_events(
                    &mut self.perception,
                    scene,
                    aosoa,
                    &mut self.hot,
                    &mut self.rich,
                    &self.archetypes,
                    &self.factions,
                    &self.budget,
                    events.as_deref_mut(),
                    tick,
                    &mut los_rays_used,
                    |rec| flight_ring.push_flight(rec),
                );

                // 5. Budgeted tactical queries (`Cover`, `Flank`, `Retreat`, `Ambush`)
                self.tactical.step_queries(
                    scene,
                    nav.as_deref().map(|n| &n.grid),
                    aosoa,
                    entities,
                    &self.hot,
                    &mut self.rich,
                    &self.budget,
                    events.as_deref_mut(),
                    tick,
                    &mut los_rays_used,
                    |rec| flight_ring.push_flight(rec),
                );

                // 6. Brain evaluation (`CROWD_FSM`, `FSM`, `UTILITY`, `BEHAVIOR_TREE`)
                brain::step_brains(
                    think_batch,
                    aosoa,
                    entities,
                    &mut self.hot,
                    &mut self.rich,
                    &self.archetypes,
                    &mut self.factions,
                    &mut self.tactical,
                    nav.as_deref(),
                    &self.budget,
                    events,
                    tick,
                    self.seed,
                    use_xy,
                    |rec| flight_ring.push_flight(rec),
                );

                (think_batch.len() as u32, lods, def_cnt, ctx_orca)
            } else {
                (0, [0; 4], 0, false)
            };
            arena.rewind(think_mark);
            think_count = thinks;
            lod_counts = lods;
            deferred_count = def_cnt;
            has_context_orca = ctx_orca;
        } else {
            self.perception.last_noise_events_processed = 0;
            think_count = 0;
            lod_counts = [0; 4];
            deferred_count = 0;
        }
        self.perception.last_los_rays_cast = los_rays_used;

        // 7. Locomotion (Context Steering + ORCA-lite for FULL/REDUCED, SIMD Chunk4 for CROWD)
        step_locomotion_with_hint(
            &self.factions,
            aosoa,
            arena,
            entities,
            &mut self.hot,
            &mut self.rich,
            &self.archetypes,
            nav.as_deref_mut(),
            &self.tactical.influence,
            &self.budget,
            focus_pos,
            dt_step,
            tick,
            use_xy,
            self.auto_integrate_positions,
            Some(has_context_orca),
        );

        // 8. Telemetry, flight-record deferral log & debug draw emission
        record_budget_deferral(&mut self.scheduler, tick, deferred_count);
        if let Some(dbg) = debug_draw.as_deref_mut() {
            if (self.budget.debug_mask & gerry_abi::DEBUG_MASK_FLOW_FIELD) != 0 {
                if let Some(n) = nav.as_deref_mut() {
                    if n.tiles.sector_count == 0 || n.tiles.seen_grid_hash != n.grid.grid_hash {
                        let _ = n.tiles.sync_with_grid(&mut n.grid);
                    }
                }
            }
            emit_debug_draw(
                dbg,
                aosoa,
                entities,
                Some((&self.hot, &self.rich, &self.factions)),
                self.budget.debug_mask,
                self.scheduler.debug_agent_filter,
                nav.as_deref(),
                Some(&self.tactical.influence),
                None,
                None,
                frame_epoch,
                tick,
                use_xy,
            );
        }

        let debug_primitives_written = debug_draw.as_deref().map_or(0, |b| b.header.count);
        self.scheduler.stats = AiStats {
            active_agents: self.factions.mask_ai_active.len(),
            targetable_entities: self.factions.mask_targetable.len(),
            thinks_this_tick: think_count,
            los_rays_this_tick: los_rays_used,
            noise_events_this_tick: self.perception.last_noise_events_processed,
            astar_expansions_this_tick: astar_expanded,
            attack_tokens_active: self.factions.tokens.total_active_tokens,
            tick,
            lod_counts,
            flight_record_cursor: self.scheduler.flight_cursor,
            debug_primitives_written,
            thinks_deferred: deferred_count,
            _reserved: 0,
        };

        arena.rewind(entry_mark);
    }

    /// Computes a deterministic 64-bit state hash across all active AI blackboards, targets,
    /// tokens, rich memory, and scheduler telemetry.
    pub fn compute_state_hash(&self) -> u64 {
        let mut h = 0xCBF2_9CE4_8422_2325u64;
        #[inline(always)]
        fn mix(h: &mut u64, v: u64) {
            *h ^= v;
            *h = h.wrapping_mul(0x0100_0000_01B3);
        }
        mix(&mut h, self.factions.mask_ai_active.len() as u64);
        mix(&mut h, self.factions.mask_targetable.len() as u64);
        mix(&mut h, self.factions.tokens.total_active_tokens as u64);
        mix(&mut h, self.scheduler.stats.tick as u64);
        mix(&mut h, self.scheduler.stats.thinks_this_tick as u64);
        mix(&mut h, self.scheduler.stats.los_rays_this_tick as u64);
        mix(
            &mut h,
            self.scheduler.stats.astar_expansions_this_tick as u64,
        );

        self.factions.mask_ai_active.for_each_entity(|eid| {
            let i = eid as usize;
            mix(&mut h, eid as u64);
            mix(&mut h, self.hot.state[i] as u64);
            mix(&mut h, self.hot.lod_meta[i] as u64);
            mix(&mut h, self.hot.brain_nav[i] as u64);
            mix(&mut h, self.hot.goal_role[i] as u64);
            mix(&mut h, self.hot.attack_cd[i] as u64);
            mix(&mut h, self.hot.target_handle[i] as u64);
            mix(&mut h, self.hot.hp[i].to_bits() as u64);
            mix(&mut h, self.hot.desired_vel_q[i][0] as i64 as u64);
            mix(&mut h, self.hot.desired_vel_q[i][1] as i64 as u64);
            if let Some(r) = self.rich.get(self.hot.rich_slot[i]) {
                mix(&mut h, r.mem_flags as u64);
                mix(&mut h, r.lkp_pos[0].to_bits() as u64);
                mix(&mut h, r.lkp_pos[2].to_bits() as u64);
                mix(&mut h, r.bt_tree_id as u64);
                mix(&mut h, r.bt_active_node as u64);
                mix(&mut h, r.utility_last_action as u64);
                mix(&mut h, r.orca_horizon_s.to_bits() as u64);
                mix(&mut h, r.cached_grid_hash);
                mix(&mut h, r.astar_wp_count as u64);
                mix(&mut h, r.astar_wp_cursor as u64);
            }
        });
        h
    }

    #[inline]
    pub fn info(&self) -> AiInfo {
        let mut flags = AI_INFO_FLAG_ENABLED | AI_INFO_FLAG_FLIGHT_RECORDER;
        if self.budget.debug_mask != 0 {
            flags |= AI_INFO_FLAG_DEBUG_DRAW;
        }
        if self.scheduler.stats.thinks_deferred > 0 {
            flags |= AI_INFO_FLAG_BUDGET_SATURATED;
        }
        AiInfo {
            magic: AI_INFO_MAGIC,
            version: AI_ABI_VERSION,
            flags,
            agent_capacity: self.budget.max_agents.min(AI_MAX_AGENTS),
            faction_count: self.factions.defined_faction_count(),
            archetype_count: self.archetypes.defined_count(),
            debug_mask: self.budget.debug_mask,
            flight_record_capacity: AI_FLIGHT_RECORD_CAPACITY as u32,
            budget: self.budget,
            stats: self.scheduler.stats,
        }
    }

    #[inline]
    pub const fn stats(&self) -> AiStats {
        self.scheduler.stats
    }

    /// Refreshes [`DebugDrawBuffer`] with optional external subsystems (`nav`, `acoustics`),
    /// syncing `stats.debug_primitives_written` when `sync_stats` is true.
    #[allow(clippy::too_many_arguments)]
    pub fn refresh_debug_draw(
        &mut self,
        buf: &mut DebugDrawBuffer,
        aosoa: &AoSoAWorld,
        entities: Option<&EntityRegistry>,
        nav: Option<&NavWorld>,
        acoustics: Option<&crate::acoustics::AcousticScheduler>,
        frame_epoch: u32,
        tick: u32,
        use_xy: bool,
        sync_stats: bool,
    ) {
        emit_debug_draw(
            buf,
            aosoa,
            entities,
            Some((&self.hot, &self.rich, &self.factions)),
            self.budget.debug_mask,
            self.scheduler.debug_agent_filter,
            nav,
            Some(&self.tactical.influence),
            acoustics,
            None,
            frame_epoch,
            tick,
            use_xy,
        );
        if sync_stats {
            self.scheduler.stats.debug_primitives_written = buf.header.count;
        }
    }

    #[inline]
    pub const fn flight_records(&self) -> &[AiFlightRecord; AI_FLIGHT_RECORD_CAPACITY] {
        &self.scheduler.flight_records
    }

    #[inline]
    pub const fn flight_record_cursor(&self) -> u32 {
        self.scheduler.flight_cursor
    }
}
