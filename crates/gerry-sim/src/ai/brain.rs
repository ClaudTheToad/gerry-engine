//! AI Brains: 50k Crowd FSM, Rich FSM, Event-Driven Tiny Behavior Tree & IAUS Utility AI
//! (`ai/brain.rs`).
//!
//! - `AI_BRAIN_CROWD_FSM`: ultra-compact `u8` state machine operating on `HotAgentArrays`.
//! - `AI_BRAIN_FSM`: rich state machine with memory (LKP/TLS/noise), leash, cover & attack tokens.
//! - `AI_BRAIN_BEHAVIOR_TREE`: flat indexed node array with active cursor (`bt_active_node` +
//!   stack) avoiding full root-traversal every frame, plus event-driven interrupts.
//! - `AI_BRAIN_UTILITY`: IAUS response curves (linear/quadratic/logistic/logit) + Dave Mark
//!   multiplicative compensation + decision momentum / perseverance.

use super::archetype::{
    AgentDef, AgentDefTable, ARCHETYPE_FLAG_CAN_COVER, ARCHETYPE_FLAG_CAN_FLANK,
    ARCHETYPE_FLAG_CAN_FLEE,
};
use super::blackboard::{
    HotAgentArrays, RichAgentData, RichAgentPool, AI_STATE_ATTACK, AI_STATE_CHASE, AI_STATE_COVER,
    AI_STATE_DEAD, AI_STATE_FLANK, AI_STATE_FLEE, AI_STATE_IDLE, AI_STATE_INVESTIGATE,
    AI_STATE_PATROL, AI_STATE_RETURN_HOME, ASTAR_STATUS_NONE, NO_RICH_SLOT,
    RICH_MEM_BT_INTERRUPTED, RICH_MEM_HAS_LOS, RICH_MEM_HOME_VALID, RICH_MEM_LKP_VALID,
    RICH_MEM_NOISE_VALID, RICH_MEM_TACTICAL_VALID,
};
use super::factions::{FactionRegistry, DEFAULT_ATTACK_TOKEN_TTL_TICKS};
use super::perception::{agent_known_target_pos, resolve_handle_for_idx, resolve_live_idx};
use super::tactical::{TacticalQueryRequest, TacticalWorld};
use crate::anim::push_game_event;
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::entities::EntityRegistry;
use crate::nav::NavWorld;
use gerry_abi::{
    AiBudgetConfig, AiFlightRecord, GameEvent, GameEventBuffer, AI_AGENT_FLAG_USES_ATTACK_TOKENS,
    AI_BRAIN_BEHAVIOR_TREE, AI_BRAIN_CROWD_FSM, AI_BRAIN_FSM, AI_BRAIN_NONE, AI_BRAIN_UTILITY,
    AI_FLIGHT_ATTACK, AI_FLIGHT_STATE_CHANGE, AI_TACTICAL_QUERY_COVER, AI_TACTICAL_QUERY_FLANK,
    GAME_EVENT_AI_ATTACK_STARTED, GAME_EVENT_AI_STATE_CHANGED, GAME_NONE_ENTITY,
};

/// Behavior Tree node execution status (`u8`).
pub const BT_SUCCESS: u8 = 0;
pub const BT_FAILURE: u8 = 1;
pub const BT_RUNNING: u8 = 2;

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum BtCond {
    IsAlive,
    LowHp,
    HasTarget,
    HasLos,
    InAttackRange,
    HasLkpOrNoise,
    HasCoverPos,
    OutsideLeash,
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum BtAction {
    Idle,
    Patrol,
    Flee,
    TakeCover,
    RequestCover,
    Attack,
    Chase,
    Flank,
    Investigate,
    ReturnHome,
}

/// Flat indexed Behavior Tree node stored in static `const` tables (zero heap allocations).
#[derive(Copy, Clone, Debug)]
pub enum BtNode {
    Selector {
        first_child: u16,
        child_count: u8,
        parent: u16,
    },
    Sequence {
        first_child: u16,
        child_count: u8,
        parent: u16,
    },
    Cond {
        cond: BtCond,
        parent: u16,
    },
    Action {
        action: BtAction,
        wait_ticks: u16,
        parent: u16,
    },
}

const NO_PARENT: u16 = u16::MAX;

/// Built-in default tactical Behavior Tree (`18` flat indexed nodes, root = `0`).
///
/// ```text
/// [0] Selector (root)
///  ├─ [1] Sequence (Emergency flee if low HP & flag allows)
///  │   ├─ [6] Cond(LowHp)
///  │   └─ [7] Action(TakeCover / Flee)
///  ├─ [2] Sequence (Combat Attack)
///  │   ├─ [8] Cond(HasTarget)
///  │   ├─ [9] Cond(HasLos)
///  │   ├─ [10] Cond(InAttackRange)
///  │   └─ [11] Action(Attack, wait=6)
///  ├─ [3] Sequence (Pursue Visible / LKP)
///  │   ├─ [12] Cond(HasTarget)
///  │   └─ [13] Action(Chase, wait=4)
///  ├─ [4] Sequence (Investigate Noise / LKP)
///  │   ├─ [14] Cond(HasLkpOrNoise)
///  │   └─ [15] Action(Investigate, wait=8)
///  └─ [5] Action(Patrol, wait=12)
/// ```
pub static DEFAULT_TACTICAL_BT: [BtNode; 16] = [
    BtNode::Selector {
        first_child: 1,
        child_count: 5,
        parent: NO_PARENT,
    },
    BtNode::Sequence {
        first_child: 6,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 8,
        child_count: 4,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 12,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 14,
        child_count: 2,
        parent: 0,
    },
    BtNode::Action {
        action: BtAction::Patrol,
        wait_ticks: 12,
        parent: 0,
    },
    // [6..8] Sequence 1
    BtNode::Cond {
        cond: BtCond::LowHp,
        parent: 1,
    },
    BtNode::Action {
        action: BtAction::Flee,
        wait_ticks: 10,
        parent: 1,
    },
    // [8..12] Sequence 2
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 2,
    },
    BtNode::Cond {
        cond: BtCond::HasLos,
        parent: 2,
    },
    BtNode::Cond {
        cond: BtCond::InAttackRange,
        parent: 2,
    },
    BtNode::Action {
        action: BtAction::Attack,
        wait_ticks: 6,
        parent: 2,
    },
    // [12..14] Sequence 3
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 3,
    },
    BtNode::Action {
        action: BtAction::Chase,
        wait_ticks: 4,
        parent: 3,
    },
    // [14..16] Sequence 4
    BtNode::Cond {
        cond: BtCond::HasLkpOrNoise,
        parent: 4,
    },
    BtNode::Action {
        action: BtAction::Investigate,
        wait_ticks: 8,
        parent: 4,
    },
];

/// IAUS response curve kinds (`Dave Mark, Game AI Pro`).
#[derive(Copy, Clone, Debug)]
pub enum ResponseCurve {
    Linear { m: f32, b: f32 },
    Quadratic { m: f32, k: f32, c: f32 },
    Logistic { k: f32, mid: f32 },
    Logit { c: f32 },
}

#[allow(clippy::excessive_precision)]
const LN2_HI: f32 = 0.693145751953125;
#[allow(clippy::excessive_precision)]
const LN2_LO: f32 = 1.428606765330187e-6;

/// Pure IEEE-754 deterministic `exp(x)` matching `wasm32` & `x86_64` bit-for-bit.
#[inline]
pub fn det_expf(x: f32) -> f32 {
    if x.is_nan() {
        return f32::NAN;
    }
    if x <= -87.336_55 {
        return 0.0;
    }
    if x >= 88.722_84 {
        return f32::INFINITY;
    }
    let scaled = x * core::f32::consts::LOG2_E;
    let kf = if scaled >= 0.0 {
        scaled + 0.5
    } else {
        scaled - 0.5
    };
    let k = (kf as i32).clamp(-126, 127);
    let kf_f = k as f32;
    let r = (x - kf_f * LN2_HI) - kf_f * LN2_LO;
    let poly = 1.0
        + r * (1.0
            + r * (0.5
                + r * ((1.0 / 6.0)
                    + r * ((1.0 / 24.0)
                        + r * ((1.0 / 120.0) + r * ((1.0 / 720.0) + r * (1.0 / 5040.0)))))));
    let scale = f32::from_bits(((k + 127) as u32) << 23);
    poly * scale
}

/// Pure IEEE-754 deterministic `ln(x)` matching `wasm32` & `x86_64` bit-for-bit.
#[inline]
pub fn det_logf(x: f32) -> f32 {
    if x.is_nan() || x < 0.0 {
        return f32::NAN;
    }
    if x == 0.0 {
        return f32::NEG_INFINITY;
    }
    if x.is_infinite() {
        return f32::INFINITY;
    }
    let mut e = 0i32;
    let mut xn = x;
    if xn < f32::MIN_POSITIVE {
        xn *= 16_777_216.0;
        e -= 24;
    }
    let bits = xn.to_bits();
    e += ((bits >> 23) as i32) - 127;
    let mut m = f32::from_bits((bits & 0x007F_FFFF) | 0x3F80_0000);
    if m > core::f32::consts::SQRT_2 {
        m *= 0.5;
        e += 1;
    }
    let u = (m - 1.0) / (m + 1.0);
    let u2 = u * u;
    let ln_m =
        2.0 * u * (1.0 + u2 * ((1.0 / 3.0) + u2 * (0.2 + u2 * ((1.0 / 7.0) + u2 * (1.0 / 9.0)))));
    let ef = e as f32;
    ef * LN2_HI + (ef * LN2_LO + ln_m)
}

/// Pure IEEE-754 deterministic `base.powf(exp)` matching `wasm32` & `x86_64` bit-for-bit.
#[inline]
pub fn det_powf(base: f32, exp: f32) -> f32 {
    if exp == 0.0 {
        return 1.0;
    }
    if base.is_nan() || exp.is_nan() {
        return f32::NAN;
    }
    if base == 1.0 {
        return 1.0;
    }
    if exp == 1.0 {
        return base;
    }
    if base == 0.0 {
        return if exp > 0.0 { 0.0 } else { f32::INFINITY };
    }
    if base < 0.0 {
        let trunc = (exp as i64) as f32;
        if exp.abs() < 8_388_608.0 && trunc == exp {
            let mag = det_expf(exp * det_logf(-base));
            return if ((exp as i64) & 1) != 0 { -mag } else { mag };
        }
        return f32::NAN;
    }
    det_expf(exp * det_logf(base))
}

impl ResponseCurve {
    #[inline]
    pub fn eval(self, x: f32) -> f32 {
        let cx = if x.is_finite() {
            x.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let y = match self {
            ResponseCurve::Linear { m, b } => m * cx + b,
            ResponseCurve::Quadratic { m, k, c } => {
                let d = cx - c;
                m * det_powf(d, k.max(0.1))
            }
            ResponseCurve::Logistic { k, mid } => {
                let e = det_expf((-k * (cx - mid)).clamp(-20.0, 20.0));
                1.0 / (1.0 + e)
            }
            ResponseCurve::Logit { c } => {
                let eps = cx.clamp(0.02, 0.98);
                0.5 + (det_logf(eps / (1.0 - eps)) / (2.0 * c.max(1.0)))
            }
        };
        if y.is_finite() {
            y.clamp(0.0, 1.0)
        } else {
            0.0
        }
    }
}

/// Applies Dave Mark's IAUS multiplicative compensation across `n` factors.
#[inline]
pub fn iaus_compensate(scores: &[f32]) -> f32 {
    if scores.is_empty() {
        return 0.0;
    }
    let mut prod = 1.0f32;
    for &s in scores {
        prod *= s.clamp(0.0, 1.0);
        if prod <= 1.0e-6 {
            return 0.0;
        }
    }
    if scores.len() == 1 {
        return prod;
    }
    let mod_factor = 1.0 - (1.0 / (scores.len() as f32));
    let make_up = (1.0 - prod) * mod_factor;
    (prod + make_up * prod).clamp(0.0, 1.0)
}

/// Evaluates scheduled agents' brains (`CROWD_FSM`, `FSM`, `UTILITY`, `BEHAVIOR_TREE`)
/// and requests A* / tactical queries when needed.
#[allow(clippy::too_many_arguments)]
pub fn step_brains<F: FnMut(AiFlightRecord)>(
    scheduled_agents: &[u16],
    aosoa: &AoSoAWorld,
    entities: Option<&EntityRegistry>,
    hot: &mut HotAgentArrays,
    rich: &mut RichAgentPool,
    defs: &AgentDefTable,
    factions: &mut FactionRegistry,
    tactical: &mut TacticalWorld,
    nav: Option<&NavWorld>,
    budget: &AiBudgetConfig,
    events: &mut GameEventBuffer,
    tick: u32,
    use_xy: bool,
    mut record_flight: F,
) {
    let mut ctx = BrainStepCtx {
        aosoa,
        entities,
        hot,
        rich,
        defs,
        factions,
        tactical,
        nav,
        budget,
        events,
        tick,
        use_xy,
        record_flight: &mut record_flight,
    };

    for &agent_u16 in scheduled_agents {
        let agent_idx = agent_u16 as u32;
        let a_idx = agent_idx as usize;
        if a_idx >= WORLD_MAX_ENTITIES {
            continue;
        }
        let arch_id = ctx.hot.archetype[a_idx];
        let max_hp = ctx.defs.get(arch_id).max_hp;
        if ctx.hot.hp[a_idx] <= 0.0 || ctx.hot.state[a_idx] == AI_STATE_DEAD {
            if ctx.hot.state[a_idx] != AI_STATE_DEAD {
                ctx.transition_state(agent_idx, AI_STATE_DEAD);
                ctx.factions.tokens.release_all_for_agent(agent_idx);
            }
            continue;
        }

        // Tick down attack & tactical cooldowns
        let period = ctx.budget.lod_period_ticks[ctx.hot.lod_tier(a_idx) as usize].max(1) as u16;
        ctx.hot.state_timer[a_idx] = ctx.hot.state_timer[a_idx].saturating_add(period);
        ctx.hot.attack_cd[a_idx] = ctx.hot.attack_cd[a_idx].saturating_sub(period);
        let rslot = ctx.hot.rich_slot[a_idx];
        if rslot != NO_RICH_SLOT {
            if let Some(r) = ctx.rich.get_mut(rslot) {
                r.tactical_cooldown = r.tactical_cooldown.saturating_sub(period);
                r.utility_momentum_ticks = r.utility_momentum_ticks.saturating_sub(period);
            }
        }

        match ctx.hot.brain_kind(a_idx) {
            AI_BRAIN_NONE => {}
            AI_BRAIN_CROWD_FSM => ctx.eval_crowd_fsm(agent_idx, arch_id, max_hp),
            AI_BRAIN_FSM => ctx.eval_rich_fsm(agent_idx, max_hp),
            AI_BRAIN_UTILITY => ctx.eval_utility_ai(agent_idx, max_hp),
            AI_BRAIN_BEHAVIOR_TREE => ctx.eval_behavior_tree(agent_idx, max_hp),
            _ => {}
        }
    }
}

struct BrainStepCtx<'a, F: FnMut(AiFlightRecord)> {
    aosoa: &'a AoSoAWorld,
    entities: Option<&'a EntityRegistry>,
    hot: &'a mut HotAgentArrays,
    rich: &'a mut RichAgentPool,
    defs: &'a AgentDefTable,
    factions: &'a mut FactionRegistry,
    tactical: &'a mut TacticalWorld,
    nav: Option<&'a NavWorld>,
    budget: &'a AiBudgetConfig,
    events: &'a mut GameEventBuffer,
    tick: u32,
    use_xy: bool,
    record_flight: &'a mut F,
}

impl<'a, F: FnMut(AiFlightRecord)> BrainStepCtx<'a, F> {
    fn transition_state(&mut self, agent_idx: u32, next: u8) {
        let idx = agent_idx as usize;
        let cur = self.hot.state[idx];
        if cur == next {
            return;
        }
        self.hot.prev_state[idx] = cur;
        self.hot.state[idx] = next;
        self.hot.state_timer[idx] = 0;

        let brain = self.hot.brain_kind(idx);
        let pos = self.aosoa.entity_position(agent_idx);
        push_game_event(
            self.events,
            GameEvent {
                kind: GAME_EVENT_AI_STATE_CHANGED,
                flags: brain,
                aux16: ((cur as u16) << 8) | (next as u16),
                a: resolve_handle_for_idx(agent_idx, self.entities),
                b: 0,
                pos,
                magnitude: 0.0,
                tick: self.tick,
            },
        );
        (self.record_flight)(AiFlightRecord {
            tick: self.tick,
            entity: agent_idx,
            kind: AI_FLIGHT_STATE_CHANGE,
            brain_kind: brain,
            from_state: cur,
            to_state: next,
            target: self.hot.target_handle[idx],
            pos,
            value: 0.0,
        });
    }

    #[inline]
    fn dist_to_pos_sq(&self, a_pos: [f32; 3], b_pos: [f32; 3]) -> f32 {
        let dx = b_pos[0] - a_pos[0];
        let dz = if self.use_xy {
            b_pos[1] - a_pos[1]
        } else {
            b_pos[2] - a_pos[2]
        };
        dx * dx + dz * dz
    }

    fn try_fire_attack(
        &mut self,
        agent_idx: u32,
        target_idx: u32,
        a_pos: [f32; 3],
        def: &AgentDef,
    ) -> bool {
        let idx = agent_idx as usize;
        if self.hot.attack_cd[idx] > 0 {
            return false;
        }
        let uses_tokens = (self.hot.flags[idx] & AI_AGENT_FLAG_USES_ATTACK_TOKENS) != 0;
        if uses_tokens {
            let prio = if self.hot.rich_slot[idx] != NO_RICH_SLOT {
                128
            } else {
                64
            };
            if !self.factions.tokens.request_token(
                target_idx,
                agent_idx,
                def.attack_token_cost,
                prio,
                DEFAULT_ATTACK_TOKEN_TTL_TICKS,
                self.budget.attack_tokens,
            ) {
                return false;
            }
        }
        self.hot.attack_cd[idx] = def.attack_cooldown_ticks;
        let t_handle = resolve_handle_for_idx(target_idx, self.entities);
        push_game_event(
            self.events,
            GameEvent {
                kind: GAME_EVENT_AI_ATTACK_STARTED,
                flags: def.attack_pattern,
                aux16: self.hot.archetype[idx] as u16,
                a: resolve_handle_for_idx(agent_idx, self.entities),
                b: t_handle,
                pos: a_pos,
                magnitude: def.attack_damage,
                tick: self.tick,
            },
        );
        (self.record_flight)(AiFlightRecord {
            tick: self.tick,
            entity: agent_idx,
            kind: AI_FLIGHT_ATTACK,
            brain_kind: self.hot.brain_kind(idx),
            from_state: self.hot.state[idx],
            to_state: AI_STATE_ATTACK,
            target: t_handle,
            pos: a_pos,
            value: def.attack_damage,
        });
        true
    }

    fn eval_crowd_fsm(&mut self, agent_idx: u32, arch_id: u8, max_hp: f32) {
        let idx = agent_idx as usize;
        let (flags, attack_range) = {
            let d = self.defs.get(arch_id);
            (d.flags, d.attack_range)
        };
        let low_hp = (flags & ARCHETYPE_FLAG_CAN_FLEE) != 0 && self.hot.hp[idx] < max_hp * 0.2;

        let target_h = self.hot.target_handle[idx];
        if low_hp && target_h != GAME_NONE_ENTITY {
            self.transition_state(agent_idx, AI_STATE_FLEE);
            return;
        }

        if let Some(ti) = resolve_live_idx(target_h, self.entities, self.aosoa) {
            let a_pos = self.aosoa.entity_position(agent_idx);
            let t_pos = self.aosoa.entity_position(ti);
            let d2 = self.dist_to_pos_sq(a_pos, t_pos);
            if d2 <= attack_range * attack_range {
                self.transition_state(agent_idx, AI_STATE_ATTACK);
                let def = *self.defs.get(arch_id);
                let _ = self.try_fire_attack(agent_idx, ti, a_pos, &def);
            } else {
                self.transition_state(agent_idx, AI_STATE_CHASE);
            }
        } else {
            if (self.hot.flags[idx] & AI_AGENT_FLAG_USES_ATTACK_TOKENS) != 0
                && self.factions.tokens.active_target_slots > 0
            {
                self.factions.tokens.release_all_for_agent(agent_idx);
            }
            if self.hot.nav_slot(idx).is_some() {
                self.transition_state(agent_idx, AI_STATE_PATROL);
            } else {
                self.transition_state(agent_idx, AI_STATE_IDLE);
            }
        }
    }

    fn eval_rich_fsm(&mut self, agent_idx: u32, max_hp: f32) {
        let idx = agent_idx as usize;
        let def = *self.defs.get(self.hot.archetype[idx]);
        let a_pos = self.aosoa.entity_position(agent_idx);
        let rslot = self.hot.rich_slot[idx];
        let rich_copy = self.rich.get(rslot).copied();

        // Check leash constraint back to home anchor
        if let Some(ref r) = rich_copy {
            if (r.mem_flags & RICH_MEM_HOME_VALID) != 0 && r.leash_radius > 0.0 {
                let home_d2 = self.dist_to_pos_sq(a_pos, r.home_pos);
                if home_d2 > r.leash_radius * r.leash_radius * 1.44 {
                    self.factions.tokens.release_all_for_agent(agent_idx);
                    self.transition_state(agent_idx, AI_STATE_RETURN_HOME);
                    return;
                }
            }
        }

        // Low HP tactical cover / flee
        let eff_max = rich_copy
            .filter(|r| r.max_hp_override > 0.0)
            .map_or(max_hp, |r| r.max_hp_override);
        if (def.flags & ARCHETYPE_FLAG_CAN_FLEE) != 0 && self.hot.hp[idx] < eff_max * 0.25 {
            if let Some((t_pos, _)) =
                agent_known_target_pos(idx, self.hot, rich_copy.as_ref(), self.entities, self.aosoa)
            {
                self.request_tactical_if_ready(
                    agent_idx,
                    rslot,
                    AI_TACTICAL_QUERY_COVER,
                    t_pos,
                    20.0,
                    def.tactical_cooldown_ticks,
                );
            }
            self.factions.tokens.release_all_for_agent(agent_idx);
            self.transition_state(agent_idx, AI_STATE_FLEE);
            return;
        }

        // Target engagement
        if let Some((t_pos, has_los)) =
            agent_known_target_pos(idx, self.hot, rich_copy.as_ref(), self.entities, self.aosoa)
        {
            let d2 = self.dist_to_pos_sq(a_pos, t_pos);
            let t_idx_opt =
                resolve_live_idx(self.hot.target_handle[idx], self.entities, self.aosoa);
            if has_los && d2 <= def.attack_range * def.attack_range {
                if let Some(ti) = t_idx_opt {
                    let attacked = self.try_fire_attack(agent_idx, ti, a_pos, &def);
                    if attacked || self.factions.tokens.holds_token(ti, agent_idx) {
                        self.transition_state(agent_idx, AI_STATE_ATTACK);
                    } else if (def.flags & ARCHETYPE_FLAG_CAN_FLANK) != 0 {
                        self.request_tactical_if_ready(
                            agent_idx,
                            rslot,
                            AI_TACTICAL_QUERY_FLANK,
                            t_pos,
                            18.0,
                            def.tactical_cooldown_ticks,
                        );
                        self.transition_state(agent_idx, AI_STATE_FLANK);
                    } else {
                        self.transition_state(agent_idx, AI_STATE_CHASE);
                    }
                    return;
                }
            }
            if has_los
                || (self.hot.target_handle[idx] != GAME_NONE_ENTITY
                    && rich_copy.is_some_and(|r| (r.mem_flags & RICH_MEM_LKP_VALID) != 0))
            {
                self.request_astar_if_needed(agent_idx, rslot, t_pos);
                self.transition_state(agent_idx, AI_STATE_CHASE);
                return;
            }
            if rich_copy.is_some_and(|r| (r.mem_flags & RICH_MEM_NOISE_VALID) != 0) {
                self.request_astar_if_needed(agent_idx, rslot, t_pos);
                self.transition_state(agent_idx, AI_STATE_INVESTIGATE);
                return;
            }
        }

        self.factions.tokens.release_all_for_agent(agent_idx);
        if self.hot.nav_slot(idx).is_some() {
            self.transition_state(agent_idx, AI_STATE_PATROL);
        } else {
            self.transition_state(agent_idx, AI_STATE_IDLE);
        }
    }

    fn eval_utility_ai(&mut self, agent_idx: u32, max_hp: f32) {
        let idx = agent_idx as usize;
        let def = *self.defs.get(self.hot.archetype[idx]);
        let a_pos = self.aosoa.entity_position(agent_idx);
        let rslot = self.hot.rich_slot[idx];
        let Some(rich_copy) = self.rich.get(rslot).copied() else {
            self.eval_crowd_fsm(agent_idx, self.hot.archetype[idx], max_hp);
            return;
        };

        let eff_max = if rich_copy.max_hp_override > 0.0 {
            rich_copy.max_hp_override
        } else {
            max_hp
        };
        let hp_ratio = (self.hot.hp[idx] / eff_max).clamp(0.0, 1.0);
        let known =
            agent_known_target_pos(idx, self.hot, Some(&rich_copy), self.entities, self.aosoa);
        let (has_target, has_los, dist) = match known {
            Some((tp, los)) => (true, los, self.dist_to_pos_sq(a_pos, tp).sqrt()),
            None => (false, false, def.sight_range * 2.0),
        };
        let has_noise = (rich_copy.mem_flags & RICH_MEM_NOISE_VALID) != 0;

        // 0: Idle/Patrol, 1: Attack, 2: Chase, 3: TakeCover, 4: Flank, 5: Investigate
        let mut scores = [0.0f32; 6];
        scores[0] = if !has_target && !has_noise {
            0.35
        } else {
            0.05
        };

        if has_target {
            let norm_d = (dist / def.attack_range.max(1.0)).clamp(0.0, 1.0);
            let close_curve = ResponseCurve::Linear { m: -0.65, b: 1.0 }.eval(norm_d);
            let los_bonus = if has_los { 1.0 } else { 0.1 };
            let cd_ready = if self.hot.attack_cd[idx] == 0 {
                1.0
            } else {
                0.65
            };
            scores[1] = if dist <= def.attack_range * 1.1 && has_los {
                iaus_compensate(&[close_curve, los_bonus, cd_ready])
            } else {
                0.0
            };

            let chase_dist = ResponseCurve::Logistic { k: 6.0, mid: 0.4 }
                .eval((dist / def.sight_range.max(1.0)).clamp(0.0, 1.0));
            scores[2] = iaus_compensate(&[chase_dist, 0.85]);

            if (def.flags & ARCHETYPE_FLAG_CAN_COVER) != 0 {
                let hurt = ResponseCurve::Quadratic {
                    m: 1.0,
                    k: 2.0,
                    c: 0.0,
                }
                .eval(1.0 - hp_ratio);
                let threat_inf = self
                    .tactical
                    .influence
                    .sample_threat(a_pos[0], if self.use_xy { a_pos[1] } else { a_pos[2] });
                let threat_norm = ResponseCurve::Linear { m: 0.25, b: 0.3 }.eval(threat_inf);
                scores[3] = iaus_compensate(&[hurt, threat_norm]);
            }

            if (def.flags & ARCHETYPE_FLAG_CAN_FLANK) != 0 && has_los {
                let flank_range = ResponseCurve::Linear { m: 0.7, b: 0.2 }
                    .eval((dist / def.attack_range.max(1.0)).clamp(0.0, 1.0));
                scores[4] = iaus_compensate(&[flank_range, 0.60]);
            }
        }
        if has_noise && !has_los {
            scores[5] = 0.62;
        }

        // Decision momentum / perseverance (avoid action flip-flopping)
        let last_act = rich_copy.utility_last_action as usize;
        if last_act < scores.len() && rich_copy.utility_momentum_ticks > 0 {
            scores[last_act] *= 1.22;
        }

        let mut best_act = 0usize;
        let mut best_score = scores[0];
        for (i, &s) in scores.iter().enumerate().skip(1) {
            if s > best_score {
                best_score = s;
                best_act = i;
            }
        }

        if let Some(r) = self.rich.get_mut(rslot) {
            r.utility_scores = scores;
            if r.utility_last_action != best_act as u8 {
                r.utility_last_action = best_act as u8;
                r.utility_momentum_ticks = 30;
            }
        }

        match best_act {
            1 => {
                if let Some(ti) =
                    resolve_live_idx(self.hot.target_handle[idx], self.entities, self.aosoa)
                {
                    let _ = self.try_fire_attack(agent_idx, ti, a_pos, &def);
                }
                self.transition_state(agent_idx, AI_STATE_ATTACK);
            }
            2 => {
                if let Some((tp, _)) = known {
                    self.request_astar_if_needed(agent_idx, rslot, tp);
                }
                self.transition_state(agent_idx, AI_STATE_CHASE);
            }
            3 => {
                if let Some((tp, _)) = known {
                    self.request_tactical_if_ready(
                        agent_idx,
                        rslot,
                        AI_TACTICAL_QUERY_COVER,
                        tp,
                        20.0,
                        def.tactical_cooldown_ticks,
                    );
                }
                self.transition_state(agent_idx, AI_STATE_COVER);
            }
            4 => {
                if let Some((tp, _)) = known {
                    self.request_tactical_if_ready(
                        agent_idx,
                        rslot,
                        AI_TACTICAL_QUERY_FLANK,
                        tp,
                        18.0,
                        def.tactical_cooldown_ticks,
                    );
                }
                self.transition_state(agent_idx, AI_STATE_FLANK);
            }
            5 => {
                self.request_astar_if_needed(agent_idx, rslot, rich_copy.noise_pos);
                self.transition_state(agent_idx, AI_STATE_INVESTIGATE);
            }
            _ => {
                if self.hot.nav_slot(idx).is_some() {
                    self.transition_state(agent_idx, AI_STATE_PATROL);
                } else {
                    self.transition_state(agent_idx, AI_STATE_IDLE);
                }
            }
        }
    }

    fn eval_behavior_tree(&mut self, agent_idx: u32, max_hp: f32) {
        let idx = agent_idx as usize;
        let def = *self.defs.get(self.hot.archetype[idx]);
        let a_pos = self.aosoa.entity_position(agent_idx);
        let rslot = self.hot.rich_slot[idx];
        let Some(mut r) = self.rich.get(rslot).copied() else {
            self.eval_crowd_fsm(agent_idx, self.hot.archetype[idx], max_hp);
            return;
        };

        // Event-driven interrupt resets active cursor to root only on significant event
        if (r.mem_flags & RICH_MEM_BT_INTERRUPTED) != 0 {
            r.mem_flags &= !RICH_MEM_BT_INTERRUPTED;
            r.bt_active_node = 0;
            r.bt_sp = 0;
            r.bt_wait_ticks = 0;
        }

        // If an action node is running and waiting, resume directly WITHOUT traversing root!
        let period =
            self.budget.lod_period_ticks[(self.hot.lod_tier(idx) as usize).min(3)].max(1) as u16;
        if r.bt_wait_ticks > 0 && (r.bt_active_node as usize) < DEFAULT_TACTICAL_BT.len() {
            r.bt_wait_ticks = r.bt_wait_ticks.saturating_sub(period);
            if r.bt_wait_ticks > 0 {
                if let BtNode::Action { action, .. } =
                    DEFAULT_TACTICAL_BT[r.bt_active_node as usize]
                {
                    if let Some(rm) = self.rich.get_mut(rslot) {
                        *rm = r;
                    }
                    self.apply_bt_action(agent_idx, rslot, a_pos, &def, action);
                    return;
                }
            }
        }

        // Resume traversal from active cursor (bounded loop, zero allocations)
        let mut cur = r.bt_active_node;
        let mut child_res: Option<u8> = None;
        for _ in 0..32 {
            let Some(&node) = DEFAULT_TACTICAL_BT.get(cur as usize) else {
                r.bt_active_node = 0;
                r.bt_sp = 0;
                break;
            };
            match node {
                BtNode::Cond { cond, parent } => {
                    let ok = self.eval_bt_cond(idx, a_pos, &r, &def, max_hp, cond);
                    child_res = Some(if ok { BT_SUCCESS } else { BT_FAILURE });
                    cur = parent;
                    if cur == NO_PARENT {
                        break;
                    }
                }
                BtNode::Action {
                    action,
                    wait_ticks,
                    parent,
                } => {
                    self.apply_bt_action(agent_idx, rslot, a_pos, &def, action);
                    if wait_ticks > 0 {
                        r.bt_active_node = cur;
                        r.bt_wait_ticks = wait_ticks;
                        r.bt_status = BT_RUNNING;
                        break;
                    }
                    child_res = Some(BT_SUCCESS);
                    cur = parent;
                    if cur == NO_PARENT {
                        break;
                    }
                }
                BtNode::Selector {
                    first_child,
                    child_count,
                    parent,
                } => {
                    let progress = if r.bt_sp > 0 {
                        r.bt_stack[(r.bt_sp - 1) as usize]
                    } else {
                        0
                    };
                    if let Some(res) = child_res.take() {
                        if res == BT_SUCCESS {
                            if r.bt_sp > 0 {
                                r.bt_sp -= 1;
                            }
                            if parent == NO_PARENT {
                                r.bt_active_node = 0;
                                break;
                            }
                            child_res = Some(BT_SUCCESS);
                            cur = parent;
                            continue;
                        }
                        let next_c = progress + 1;
                        if next_c < child_count as u16 {
                            r.bt_stack[(r.bt_sp - 1) as usize] = next_c;
                            cur = first_child + next_c;
                        } else {
                            if r.bt_sp > 0 {
                                r.bt_sp -= 1;
                            }
                            if parent == NO_PARENT {
                                r.bt_active_node = 0;
                                break;
                            }
                            child_res = Some(BT_FAILURE);
                            cur = parent;
                        }
                    } else {
                        if (r.bt_sp as usize) < r.bt_stack.len() {
                            r.bt_stack[r.bt_sp as usize] = 0;
                            r.bt_sp += 1;
                        }
                        cur = first_child;
                    }
                }
                BtNode::Sequence {
                    first_child,
                    child_count,
                    parent,
                } => {
                    let progress = if r.bt_sp > 0 {
                        r.bt_stack[(r.bt_sp - 1) as usize]
                    } else {
                        0
                    };
                    if let Some(res) = child_res.take() {
                        if res == BT_FAILURE {
                            if r.bt_sp > 0 {
                                r.bt_sp -= 1;
                            }
                            if parent == NO_PARENT {
                                r.bt_active_node = 0;
                                break;
                            }
                            child_res = Some(BT_FAILURE);
                            cur = parent;
                            continue;
                        }
                        let next_c = progress + 1;
                        if next_c < child_count as u16 {
                            r.bt_stack[(r.bt_sp - 1) as usize] = next_c;
                            cur = first_child + next_c;
                        } else {
                            if r.bt_sp > 0 {
                                r.bt_sp -= 1;
                            }
                            if parent == NO_PARENT {
                                r.bt_active_node = 0;
                                break;
                            }
                            child_res = Some(BT_SUCCESS);
                            cur = parent;
                        }
                    } else {
                        if (r.bt_sp as usize) < r.bt_stack.len() {
                            r.bt_stack[r.bt_sp as usize] = 0;
                            r.bt_sp += 1;
                        }
                        cur = first_child;
                    }
                }
            }
        }

        if let Some(rm) = self.rich.get_mut(rslot) {
            rm.bt_active_node = r.bt_active_node;
            rm.bt_stack = r.bt_stack;
            rm.bt_sp = r.bt_sp;
            rm.bt_wait_ticks = r.bt_wait_ticks;
            rm.bt_status = r.bt_status;
            rm.mem_flags = r.mem_flags;
        }
    }

    fn eval_bt_cond(
        &self,
        idx: usize,
        a_pos: [f32; 3],
        r: &RichAgentData,
        def: &AgentDef,
        max_hp: f32,
        cond: BtCond,
    ) -> bool {
        let eff_max = if r.max_hp_override > 0.0 {
            r.max_hp_override
        } else {
            max_hp
        };
        match cond {
            BtCond::IsAlive => self.hot.hp[idx] > 0.0,
            BtCond::LowHp => {
                (def.flags & ARCHETYPE_FLAG_CAN_FLEE) != 0 && self.hot.hp[idx] < eff_max * 0.25
            }
            BtCond::HasTarget => self.hot.target_handle[idx] != GAME_NONE_ENTITY,
            BtCond::HasLos => (r.mem_flags & RICH_MEM_HAS_LOS) != 0,
            BtCond::InAttackRange => {
                if let Some(ti) =
                    resolve_live_idx(self.hot.target_handle[idx], self.entities, self.aosoa)
                {
                    let tp = self.aosoa.entity_position(ti);
                    self.dist_to_pos_sq(a_pos, tp) <= def.attack_range * def.attack_range
                } else {
                    false
                }
            }
            BtCond::HasLkpOrNoise => {
                (r.mem_flags & (RICH_MEM_LKP_VALID | RICH_MEM_NOISE_VALID)) != 0
            }
            BtCond::HasCoverPos => (r.mem_flags & RICH_MEM_TACTICAL_VALID) != 0,
            BtCond::OutsideLeash => {
                (r.mem_flags & RICH_MEM_HOME_VALID) != 0
                    && r.leash_radius > 0.0
                    && self.dist_to_pos_sq(a_pos, r.home_pos) > r.leash_radius * r.leash_radius
            }
        }
    }

    fn apply_bt_action(
        &mut self,
        agent_idx: u32,
        rslot: u16,
        a_pos: [f32; 3],
        def: &AgentDef,
        action: BtAction,
    ) {
        let idx = agent_idx as usize;
        match action {
            BtAction::Idle => self.transition_state(agent_idx, AI_STATE_IDLE),
            BtAction::Patrol => {
                if self.hot.nav_slot(idx).is_some() {
                    self.transition_state(agent_idx, AI_STATE_PATROL);
                } else {
                    self.transition_state(agent_idx, AI_STATE_IDLE);
                }
            }
            BtAction::Flee | BtAction::TakeCover | BtAction::RequestCover => {
                if let Some((tp, _)) = agent_known_target_pos(
                    idx,
                    self.hot,
                    self.rich.get(rslot),
                    self.entities,
                    self.aosoa,
                ) {
                    self.request_tactical_if_ready(
                        agent_idx,
                        rslot,
                        AI_TACTICAL_QUERY_COVER,
                        tp,
                        20.0,
                        def.tactical_cooldown_ticks,
                    );
                }
                self.transition_state(agent_idx, AI_STATE_FLEE);
            }
            BtAction::Attack => {
                if let Some(ti) =
                    resolve_live_idx(self.hot.target_handle[idx], self.entities, self.aosoa)
                {
                    let _ = self.try_fire_attack(agent_idx, ti, a_pos, def);
                }
                self.transition_state(agent_idx, AI_STATE_ATTACK);
            }
            BtAction::Chase => {
                if let Some((tp, _)) = agent_known_target_pos(
                    idx,
                    self.hot,
                    self.rich.get(rslot),
                    self.entities,
                    self.aosoa,
                ) {
                    self.request_astar_if_needed(agent_idx, rslot, tp);
                }
                self.transition_state(agent_idx, AI_STATE_CHASE);
            }
            BtAction::Flank => {
                if let Some((tp, _)) = agent_known_target_pos(
                    idx,
                    self.hot,
                    self.rich.get(rslot),
                    self.entities,
                    self.aosoa,
                ) {
                    self.request_tactical_if_ready(
                        agent_idx,
                        rslot,
                        AI_TACTICAL_QUERY_FLANK,
                        tp,
                        18.0,
                        def.tactical_cooldown_ticks,
                    );
                }
                self.transition_state(agent_idx, AI_STATE_FLANK);
            }
            BtAction::Investigate => {
                if let Some(r) = self.rich.get(rslot) {
                    let tgt = if (r.mem_flags & RICH_MEM_LKP_VALID) != 0 {
                        r.lkp_pos
                    } else {
                        r.noise_pos
                    };
                    self.request_astar_if_needed(agent_idx, rslot, tgt);
                }
                self.transition_state(agent_idx, AI_STATE_INVESTIGATE);
            }
            BtAction::ReturnHome => self.transition_state(agent_idx, AI_STATE_RETURN_HOME),
        }
    }

    fn request_tactical_if_ready(
        &mut self,
        agent_idx: u32,
        rslot: u16,
        kind: u16,
        threat_pos: [f32; 3],
        radius: f32,
        cooldown: u16,
    ) {
        if let Some(r) = self.rich.get_mut(rslot) {
            if r.tactical_cooldown > 0 {
                return;
            }
            r.tactical_cooldown = cooldown;
        }
        self.tactical.push_query(TacticalQueryRequest {
            active: true,
            agent_idx,
            kind,
            req_id: self.tick,
            threat_pos,
            search_radius_m: radius,
        });
    }

    fn request_astar_if_needed(&mut self, agent_idx: u32, rslot: u16, goal_pos: [f32; 3]) {
        let Some(nav) = self.nav else {
            return;
        };
        if rslot == NO_RICH_SLOT {
            return;
        }
        let gz = if self.use_xy {
            goal_pos[1]
        } else {
            goal_pos[2]
        };
        let goal_2d = [goal_pos[0], gz];
        // O(1) topological island connectivity short-circuit when NavTileCache is built:
        // unreachable targets fail immediately without spending A* heap budget!
        if nav.tiles.sector_count > 0 {
            let apos = self.aosoa.entity_position(agent_idx);
            let az = if self.use_xy { apos[1] } else { apos[2] };
            if !nav.are_points_connected(apos[0], az, goal_2d[0], goal_2d[1]) {
                if let Some(r) = self.rich.get_mut(rslot) {
                    r.astar_goal = goal_2d;
                    r.astar_wp_count = 0;
                    r.astar_wp_cursor = 0;
                    r.astar_state = super::blackboard::ASTAR_STATUS_FAILED;
                }
                return;
            }
        }
        let need_req = if let Some(r) = self.rich.get(rslot) {
            let dx = r.astar_goal[0] - goal_2d[0];
            let dz = r.astar_goal[1] - goal_2d[1];
            r.astar_state == ASTAR_STATUS_NONE || (dx * dx + dz * dz) > 4.0
        } else {
            false
        };
        if need_req {
            self.tactical
                .astar
                .enqueue(agent_idx, rslot, goal_2d, self.rich);
        }
    }
}
