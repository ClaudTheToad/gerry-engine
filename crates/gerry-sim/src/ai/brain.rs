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
    RICH_MEM_BT_INTERRUPTED, RICH_MEM_BT_PREV_HAD_TARGET, RICH_MEM_BT_PREV_HAS_LOS,
    RICH_MEM_BT_PREV_IN_RANGE, RICH_MEM_BT_PREV_OUTSIDE_LEASH, RICH_MEM_HAS_LOS,
    RICH_MEM_HOME_VALID, RICH_MEM_LKP_VALID, RICH_MEM_NOISE_VALID, RICH_MEM_TACTICAL_VALID,
};
use super::factions::{FactionRegistry, DEFAULT_ATTACK_TOKEN_TTL_TICKS};
use super::perception::{agent_known_target_pos, resolve_handle_for_idx, resolve_live_idx};
use super::splitmix64;
use super::tactical::{TacticalQueryRequest, TacticalWorld};
use crate::anim::push_game_event_opt;
use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
use crate::entities::EntityRegistry;
use crate::nav::NavWorld;
use gerry_abi::{
    AiBudgetConfig, AiFlightRecord, GameEvent, GameEventBuffer, AI_AGENT_FLAG_USES_ATTACK_TOKENS,
    AI_BRAIN_BEHAVIOR_TREE, AI_BRAIN_CROWD_FSM, AI_BRAIN_FSM, AI_BRAIN_NONE, AI_BRAIN_UTILITY,
    AI_FLIGHT_ATTACK, AI_FLIGHT_STATE_CHANGE, AI_ROLE_FLANKER, AI_ROLE_GUARD, AI_ROLE_SCOUT,
    AI_ROLE_SUPPRESSOR, AI_ROLE_VANGUARD, AI_TACTICAL_QUERY_AMBUSH, AI_TACTICAL_QUERY_COVER,
    AI_TACTICAL_QUERY_FLANK, AI_TACTICAL_QUERY_RETREAT, GAME_EVENT_AI_ATTACK_STARTED,
    GAME_EVENT_AI_STATE_CHANGED, GAME_NONE_ENTITY,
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
    EnemyTooClose,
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

/// Built-in default tactical Behavior Tree (`bt_tree_id = 0`: `TacticalStandard`, `19` nodes).
pub static DEFAULT_TACTICAL_BT: [BtNode; 19] = [
    BtNode::Selector {
        first_child: 1,
        child_count: 6,
        parent: NO_PARENT,
    },
    BtNode::Sequence {
        first_child: 7,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 9,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 11,
        child_count: 4,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 15,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 17,
        child_count: 2,
        parent: 0,
    },
    BtNode::Action {
        action: BtAction::Patrol,
        wait_ticks: 12,
        parent: 0,
    },
    // [7..9] Sequence 1: Return home when outside leash
    BtNode::Cond {
        cond: BtCond::OutsideLeash,
        parent: 1,
    },
    BtNode::Action {
        action: BtAction::ReturnHome,
        wait_ticks: 8,
        parent: 1,
    },
    // [9..11] Sequence 2: Take cover when hurt
    BtNode::Cond {
        cond: BtCond::LowHp,
        parent: 2,
    },
    BtNode::Action {
        action: BtAction::TakeCover,
        wait_ticks: 8,
        parent: 2,
    },
    // [11..15] Sequence 3: Combat attack
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 3,
    },
    BtNode::Cond {
        cond: BtCond::HasLos,
        parent: 3,
    },
    BtNode::Cond {
        cond: BtCond::InAttackRange,
        parent: 3,
    },
    BtNode::Action {
        action: BtAction::Attack,
        wait_ticks: 6,
        parent: 3,
    },
    // [15..17] Sequence 4: Pursue visible / LKP
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 4,
    },
    BtNode::Action {
        action: BtAction::Chase,
        wait_ticks: 4,
        parent: 4,
    },
    // [17..19] Sequence 5: Investigate LKP / noise
    BtNode::Cond {
        cond: BtCond::HasLkpOrNoise,
        parent: 5,
    },
    BtNode::Action {
        action: BtAction::Investigate,
        wait_ticks: 8,
        parent: 5,
    },
];

/// Aggressive Flanker Behavior Tree (`bt_tree_id = 1`: aggressive close + flank pressure, `23` nodes).
pub static FLANKER_TACTICAL_BT: [BtNode; 23] = [
    BtNode::Selector {
        first_child: 1,
        child_count: 7,
        parent: NO_PARENT,
    },
    BtNode::Sequence {
        first_child: 8,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 10,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 12,
        child_count: 4,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 16,
        child_count: 3,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 19,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 21,
        child_count: 2,
        parent: 0,
    },
    BtNode::Action {
        action: BtAction::Patrol,
        wait_ticks: 10,
        parent: 0,
    },
    // [8..10] Leash
    BtNode::Cond {
        cond: BtCond::OutsideLeash,
        parent: 1,
    },
    BtNode::Action {
        action: BtAction::ReturnHome,
        wait_ticks: 6,
        parent: 1,
    },
    // [10..12] Emergency flee on critical HP
    BtNode::Cond {
        cond: BtCond::LowHp,
        parent: 2,
    },
    BtNode::Action {
        action: BtAction::Flee,
        wait_ticks: 8,
        parent: 2,
    },
    // [12..16] Direct close-quarters strike
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 3,
    },
    BtNode::Cond {
        cond: BtCond::HasLos,
        parent: 3,
    },
    BtNode::Cond {
        cond: BtCond::InAttackRange,
        parent: 3,
    },
    BtNode::Action {
        action: BtAction::Attack,
        wait_ticks: 4,
        parent: 3,
    },
    // [16..19] High-tempo lateral flank when outside melee/attack sweet spot
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 4,
    },
    BtNode::Cond {
        cond: BtCond::HasLos,
        parent: 4,
    },
    BtNode::Action {
        action: BtAction::Flank,
        wait_ticks: 6,
        parent: 4,
    },
    // [19..21] Chase
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 5,
    },
    BtNode::Action {
        action: BtAction::Chase,
        wait_ticks: 4,
        parent: 5,
    },
    // [21..23] Investigate
    BtNode::Cond {
        cond: BtCond::HasLkpOrNoise,
        parent: 6,
    },
    BtNode::Action {
        action: BtAction::Investigate,
        wait_ticks: 6,
        parent: 6,
    },
];

/// Overwatch Suppressor Behavior Tree (`bt_tree_id = 2`: cover discipline & spacing, `22` nodes).
pub static OVERWATCH_TACTICAL_BT: [BtNode; 22] = [
    BtNode::Selector {
        first_child: 1,
        child_count: 7,
        parent: NO_PARENT,
    },
    BtNode::Sequence {
        first_child: 8,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 10,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 12,
        child_count: 3,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 15,
        child_count: 3,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 18,
        child_count: 2,
        parent: 0,
    },
    BtNode::Sequence {
        first_child: 20,
        child_count: 2,
        parent: 0,
    },
    BtNode::Action {
        action: BtAction::Patrol,
        wait_ticks: 12,
        parent: 0,
    },
    // [8..10] Leash
    BtNode::Cond {
        cond: BtCond::OutsideLeash,
        parent: 1,
    },
    BtNode::Action {
        action: BtAction::ReturnHome,
        wait_ticks: 8,
        parent: 1,
    },
    // [10..12] Take cover on low HP
    BtNode::Cond {
        cond: BtCond::LowHp,
        parent: 2,
    },
    BtNode::Action {
        action: BtAction::TakeCover,
        wait_ticks: 10,
        parent: 2,
    },
    // [12..15] Displace to cover when enemy pushes too close
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 3,
    },
    BtNode::Cond {
        cond: BtCond::EnemyTooClose,
        parent: 3,
    },
    BtNode::Action {
        action: BtAction::TakeCover,
        wait_ticks: 8,
        parent: 3,
    },
    // [15..18] Suppressing fire whenever LOS holds
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 4,
    },
    BtNode::Cond {
        cond: BtCond::HasLos,
        parent: 4,
    },
    BtNode::Action {
        action: BtAction::Attack,
        wait_ticks: 8,
        parent: 4,
    },
    // [18..20] Advance to re-establish LOS
    BtNode::Cond {
        cond: BtCond::HasTarget,
        parent: 5,
    },
    BtNode::Action {
        action: BtAction::Chase,
        wait_ticks: 6,
        parent: 5,
    },
    // [20..22] Investigate
    BtNode::Cond {
        cond: BtCond::HasLkpOrNoise,
        parent: 6,
    },
    BtNode::Action {
        action: BtAction::Investigate,
        wait_ticks: 8,
        parent: 6,
    },
];

#[inline]
fn active_bt_slice(bt_tree_id: u8) -> &'static [BtNode] {
    match bt_tree_id {
        1 => &FLANKER_TACTICAL_BT,
        2 => &OVERWATCH_TACTICAL_BT,
        _ => &DEFAULT_TACTICAL_BT,
    }
}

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
    events: Option<&mut GameEventBuffer>,
    tick: u32,
    seed: u32,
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
        seed,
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
    events: Option<&'a mut GameEventBuffer>,
    tick: u32,
    seed: u32,
    use_xy: bool,
    record_flight: &'a mut F,
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
enum AttackOutcome {
    Fired,
    OnCooldown,
    TokenDenied,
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
        push_game_event_opt(
            self.events.as_deref_mut(),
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
    ) -> AttackOutcome {
        let idx = agent_idx as usize;
        if self.hot.attack_cd[idx] > 0 {
            return AttackOutcome::OnCooldown;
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
                return AttackOutcome::TokenDenied;
            }
        }
        self.hot.attack_cd[idx] = def.attack_cooldown_ticks;
        let t_handle = resolve_handle_for_idx(target_idx, self.entities);
        push_game_event_opt(
            self.events.as_deref_mut(),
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
        AttackOutcome::Fired
    }

    #[inline]
    fn redirect_denied_attack(
        &mut self,
        agent_idx: u32,
        rslot: u16,
        t_pos: [f32; 3],
        def: &AgentDef,
    ) {
        if (def.flags & ARCHETYPE_FLAG_CAN_FLANK) != 0 {
            self.request_tactical_if_ready(
                agent_idx,
                rslot,
                AI_TACTICAL_QUERY_FLANK,
                t_pos,
                18.0,
                def.tactical_cooldown_ticks,
            );
            self.transition_state(agent_idx, AI_STATE_FLANK);
        } else if (def.flags & ARCHETYPE_FLAG_CAN_COVER) != 0 {
            self.request_tactical_if_ready(
                agent_idx,
                rslot,
                AI_TACTICAL_QUERY_COVER,
                t_pos,
                20.0,
                def.tactical_cooldown_ticks,
            );
            self.transition_state(agent_idx, AI_STATE_COVER);
        } else {
            self.transition_state(agent_idx, AI_STATE_CHASE);
        }
    }

    fn eval_crowd_fsm(&mut self, agent_idx: u32, arch_id: u8, max_hp: f32) {
        let idx = agent_idx as usize;
        let (flags, attack_range) = {
            let d = self.defs.get(arch_id);
            (d.flags, d.attack_range)
        };
        let flee_h =
            splitmix64((self.seed as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (agent_idx as u64));
        let flee_thresh = 0.15 + (((flee_h >> 48) as u32 & 0xFF) as f32) * (0.15 / 255.0);
        let low_hp =
            (flags & ARCHETYPE_FLAG_CAN_FLEE) != 0 && self.hot.hp[idx] < max_hp * flee_thresh;

        let target_h = self.hot.target_handle[idx];
        if low_hp && target_h != GAME_NONE_ENTITY {
            self.factions.tokens.release_all_for_agent(agent_idx);
            self.transition_state(agent_idx, AI_STATE_FLEE);
            return;
        }

        if let Some(ti) = resolve_live_idx(target_h, self.entities, self.aosoa) {
            let a_pos = self.aosoa.entity_position(agent_idx);
            let t_pos = self.aosoa.entity_position(ti);
            let d2 = self.dist_to_pos_sq(a_pos, t_pos);
            if d2 <= attack_range * attack_range {
                let def = *self.defs.get(arch_id);
                let outcome = self.try_fire_attack(agent_idx, ti, a_pos, &def);
                if outcome != AttackOutcome::TokenDenied
                    || self.factions.tokens.holds_token(ti, agent_idx)
                {
                    self.transition_state(agent_idx, AI_STATE_ATTACK);
                } else {
                    self.transition_state(agent_idx, AI_STATE_CHASE);
                }
            } else {
                self.transition_state(agent_idx, AI_STATE_CHASE);
            }
        } else {
            if (self.hot.flags[idx] & AI_AGENT_FLAG_USES_ATTACK_TOKENS) != 0
                && self.factions.tokens.active_target_slots > 0
            {
                self.factions.tokens.release_all_for_agent(agent_idx);
            }
            if self.hot.state[idx] == AI_STATE_INVESTIGATE && self.hot.state_timer[idx] < 180 {
                return;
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
                    let outcome = self.try_fire_attack(agent_idx, ti, a_pos, &def);
                    if outcome != AttackOutcome::TokenDenied
                        || self.factions.tokens.holds_token(ti, agent_idx)
                    {
                        self.transition_state(agent_idx, AI_STATE_ATTACK);
                    } else {
                        self.redirect_denied_attack(agent_idx, rslot, t_pos, &def);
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

        // Leash guard before combat scoring
        if (rich_copy.mem_flags & RICH_MEM_HOME_VALID) != 0 && rich_copy.leash_radius > 0.0 {
            let home_d2 = self.dist_to_pos_sq(a_pos, rich_copy.home_pos);
            if home_d2 > rich_copy.leash_radius * rich_copy.leash_radius * 1.44 {
                self.factions.tokens.release_all_for_agent(agent_idx);
                self.request_astar_if_needed(agent_idx, rslot, rich_copy.home_pos);
                self.transition_state(agent_idx, AI_STATE_RETURN_HOME);
                return;
            }
        }

        let eff_max = if rich_copy.max_hp_override > 0.0 {
            rich_copy.max_hp_override
        } else {
            max_hp
        };
        let hp_ratio = (self.hot.hp[idx] / eff_max).clamp(0.0, 1.0);
        let role = self.hot.role(idx);
        let is_bold = matches!(role, AI_ROLE_VANGUARD | AI_ROLE_FLANKER);
        let is_cautious = matches!(role, AI_ROLE_SUPPRESSOR | AI_ROLE_GUARD);
        let known =
            agent_known_target_pos(idx, self.hot, Some(&rich_copy), self.entities, self.aosoa);
        let (has_target, has_los, dist) = match known {
            Some((tp, los)) => (true, los, self.dist_to_pos_sq(a_pos, tp).sqrt()),
            None => (false, false, def.sight_range * 2.0),
        };
        let has_noise = (rich_copy.mem_flags & RICH_MEM_NOISE_VALID) != 0;
        let t_idx_opt = resolve_live_idx(self.hot.target_handle[idx], self.entities, self.aosoa);

        let target_hp_ratio = if let Some(ti) = t_idx_opt {
            let ti_u = ti as usize;
            if ti_u < WORLD_MAX_ENTITIES
                && self.factions.mask_ai_active.contains(ti)
                && self.hot.hp[ti_u] > 0.0
            {
                let tmax = self.defs.get(self.hot.archetype[ti_u]).max_hp.max(1.0);
                (self.hot.hp[ti_u] / tmax).clamp(0.0, 1.0)
            } else {
                1.0
            }
        } else {
            1.0
        };
        let finish_him = 1.0 + 0.35 * (1.0 - target_hp_ratio) * (1.0 - target_hp_ratio);

        let az = if self.use_xy { a_pos[1] } else { a_pos[2] };
        let inf_threat = self.tactical.influence.sample_threat(a_pos[0], az)
            + self.tactical.influence.sample_danger(a_pos[0], az) * 1.5;
        let inf_ally = self.tactical.influence.sample_ally(a_pos[0], az);

        // 0: Idle/Patrol, 1: Attack, 2: Chase, 3: TakeCover/Retreat, 4: Flank/Ambush, 5: Investigate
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
                iaus_compensate(&[close_curve, los_bonus, cd_ready]) * finish_him
            } else {
                0.0
            };

            let chase_dist = ResponseCurve::Logistic { k: 6.0, mid: 0.4 }
                .eval((dist / def.sight_range.max(1.0)).clamp(0.0, 1.0));
            scores[2] = iaus_compensate(&[chase_dist, 0.85]) * finish_him;

            if (def.flags & (ARCHETYPE_FLAG_CAN_COVER | ARCHETYPE_FLAG_CAN_FLEE)) != 0 {
                // Bold archetypes resist retreat until critical (x^2); cautious roles react early (sqrt(x))
                let hurt_k = if is_bold {
                    2.0
                } else if is_cautious {
                    0.5
                } else {
                    1.25
                };
                let hurt = ResponseCurve::Quadratic {
                    m: 1.0,
                    k: hurt_k,
                    c: 0.0,
                }
                .eval(1.0 - hp_ratio);
                let threat_norm = ResponseCurve::Linear { m: 0.25, b: 0.3 }.eval(inf_threat);
                scores[3] = iaus_compensate(&[hurt, threat_norm]);
            }

            if (def.flags & ARCHETYPE_FLAG_CAN_FLANK) != 0 && has_los {
                let flank_range = ResponseCurve::Linear { m: 0.7, b: 0.2 }
                    .eval((dist / def.attack_range.max(1.0)).clamp(0.0, 1.0));
                scores[4] = iaus_compensate(&[flank_range, 0.62]);
            } else if matches!(role, AI_ROLE_SCOUT | AI_ROLE_GUARD) && !has_los && inf_ally < 1.5 {
                scores[4] = 0.56;
            }
        }
        if has_noise && !has_los {
            scores[5] = 0.62;
        }

        // Apply role multipliers + Q6 personality weights seeded per agent
        for (act, sc) in scores.iter_mut().enumerate() {
            let role_mul = match (role, act) {
                (AI_ROLE_VANGUARD, 1 | 2) => 1.15,
                (AI_ROLE_VANGUARD, 3) => 0.78,
                (AI_ROLE_FLANKER, 4) => 1.25,
                (AI_ROLE_FLANKER, 3) => 0.80,
                (AI_ROLE_SUPPRESSOR, 1 | 3) => 1.18,
                (AI_ROLE_SUPPRESSOR, 2) => 0.82,
                (AI_ROLE_SCOUT, 4 | 5) => 1.20,
                (AI_ROLE_GUARD, 0 | 3) => 1.18,
                _ => 1.0,
            };
            let pers_mul = 1.0 + (rich_copy.personality_weights[act] as f32) * (1.0 / 64.0);
            *sc = (*sc * role_mul * pers_mul).max(0.0);
        }

        // Decision momentum / perseverance (avoid action flip-flopping)
        let last_act = rich_copy.utility_last_action as usize;
        if last_act < scores.len() && rich_copy.utility_momentum_ticks > 0 {
            scores[last_act] *= 1.18;
        }

        // Dual Utility priority buckets (Ch. 6.6)
        let survival_urgent =
            hp_ratio < 0.25 && (def.flags & ARCHETYPE_FLAG_CAN_FLEE) != 0 && scores[3] >= 0.20;
        let bucket: u8 = if survival_urgent {
            3
        } else if has_target && (scores[1] > 0.05 || scores[2] > 0.05 || scores[4] > 0.05) {
            2
        } else if scores[5] > 0.05 {
            1
        } else {
            0
        };
        let in_bucket = |act: usize| -> bool {
            match bucket {
                3 => act == 3,
                2 => matches!(act, 1 | 2 | 4) || (act == 3 && scores[3] > 0.25),
                1 => act == 5,
                _ => act == 0,
            }
        };

        let mut top_act = 0usize;
        let mut top_score = -1.0f32;
        for (i, &s) in scores.iter().enumerate() {
            if in_bucket(i) && s > top_score {
                top_score = s;
                top_act = i;
            }
        }
        if top_score < 0.0 {
            top_act = 0;
            top_score = scores[0];
        }

        // Top-25% weighted roulette when near-tied (< 10% spread among bucket peers)
        let mut near_tie_count = 0usize;
        for (i, &s) in scores.iter().enumerate() {
            if in_bucket(i) && top_score > 1.0e-4 && s >= top_score * 0.90 {
                near_tie_count += 1;
            }
        }
        let best_act = if near_tie_count >= 2 && top_score > 1.0e-4 {
            let floor = top_score * 0.75;
            let mut weight_sum = 0.0f32;
            let mut weights = [0.0f32; 6];
            for (i, &s) in scores.iter().enumerate() {
                if in_bucket(i) && s >= floor {
                    let w = (s - floor) + 0.02;
                    weights[i] = w;
                    weight_sum += w;
                }
            }
            if weight_sum > 1.0e-5 {
                let r_u64 = splitmix64(
                    (self.seed as u64).wrapping_mul(0xD6E8_FEB8_6659_FD93)
                        ^ ((agent_idx as u64) << 16)
                        ^ ((self.tick as u64) >> 4),
                );
                let u = ((r_u64 >> 40) as u32) as f32 * (1.0 / 16_777_216.0);
                let mut target_w = u * weight_sum;
                let mut chosen = top_act;
                for (i, &w) in weights.iter().enumerate() {
                    if w > 0.0 {
                        if target_w <= w {
                            chosen = i;
                            break;
                        }
                        target_w -= w;
                    }
                }
                chosen
            } else {
                top_act
            }
        } else {
            top_act
        };

        if let Some(r) = self.rich.get_mut(rslot) {
            r.store_utility_scores(&scores);
            if r.utility_last_action != best_act as u8 {
                r.utility_last_action = best_act as u8;
                r.utility_momentum_ticks = 30;
            }
        }

        match best_act {
            1 => {
                if let Some(ti) = t_idx_opt {
                    let outcome = self.try_fire_attack(agent_idx, ti, a_pos, &def);
                    if outcome != AttackOutcome::TokenDenied
                        || self.factions.tokens.holds_token(ti, agent_idx)
                    {
                        self.transition_state(agent_idx, AI_STATE_ATTACK);
                    } else if let Some((tp, _)) = known {
                        self.redirect_denied_attack(agent_idx, rslot, tp, &def);
                    } else {
                        self.transition_state(agent_idx, AI_STATE_CHASE);
                    }
                } else {
                    self.transition_state(agent_idx, AI_STATE_CHASE);
                }
            }
            2 => {
                if let Some((tp, _)) = known {
                    self.request_astar_if_needed(agent_idx, rslot, tp);
                }
                self.transition_state(agent_idx, AI_STATE_CHASE);
            }
            3 => {
                if let Some((tp, _)) = known {
                    let qkind = if hp_ratio < 0.30 || inf_threat > 2.5 {
                        AI_TACTICAL_QUERY_RETREAT
                    } else {
                        AI_TACTICAL_QUERY_COVER
                    };
                    self.request_tactical_if_ready(
                        agent_idx,
                        rslot,
                        qkind,
                        tp,
                        20.0,
                        def.tactical_cooldown_ticks,
                    );
                }
                if (rich_copy.mem_flags & RICH_MEM_TACTICAL_VALID) != 0 {
                    self.request_astar_if_needed(agent_idx, rslot, rich_copy.tactical_pos);
                }
                self.transition_state(
                    agent_idx,
                    if hp_ratio < 0.25 && (def.flags & ARCHETYPE_FLAG_CAN_COVER) == 0 {
                        AI_STATE_FLEE
                    } else {
                        AI_STATE_COVER
                    },
                );
            }
            4 => {
                if let Some((tp, _)) = known {
                    let qkind = if matches!(role, AI_ROLE_SCOUT | AI_ROLE_GUARD) && !has_los {
                        AI_TACTICAL_QUERY_AMBUSH
                    } else {
                        AI_TACTICAL_QUERY_FLANK
                    };
                    self.request_tactical_if_ready(
                        agent_idx,
                        rslot,
                        qkind,
                        tp,
                        18.0,
                        def.tactical_cooldown_ticks,
                    );
                }
                if (rich_copy.mem_flags & RICH_MEM_TACTICAL_VALID) != 0 {
                    self.request_astar_if_needed(agent_idx, rslot, rich_copy.tactical_pos);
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

        let tree = active_bt_slice(r.bt_tree_id);

        // Detect key perception / range / leash edge transitions to emit BT interrupt cleanly
        let cur_has_target = self.hot.target_handle[idx] != GAME_NONE_ENTITY;
        let cur_has_los = (r.mem_flags & RICH_MEM_HAS_LOS) != 0;
        let cur_in_range = cur_has_target
            && self.eval_bt_cond(idx, a_pos, &r, &def, max_hp, BtCond::InAttackRange);
        let cur_outside_leash =
            self.eval_bt_cond(idx, a_pos, &r, &def, max_hp, BtCond::OutsideLeash);
        let prev_has_target = (r.mem_flags & RICH_MEM_BT_PREV_HAD_TARGET) != 0;
        let prev_has_los = (r.mem_flags & RICH_MEM_BT_PREV_HAS_LOS) != 0;
        let prev_in_range = (r.mem_flags & RICH_MEM_BT_PREV_IN_RANGE) != 0;
        let prev_outside_leash = (r.mem_flags & RICH_MEM_BT_PREV_OUTSIDE_LEASH) != 0;
        if (r.bt_wait_ticks > 0 || r.bt_active_node != 0)
            && (cur_has_target != prev_has_target
                || cur_has_los != prev_has_los
                || cur_in_range != prev_in_range
                || cur_outside_leash != prev_outside_leash)
        {
            r.mem_flags |= RICH_MEM_BT_INTERRUPTED;
        }
        r.mem_flags &= !(RICH_MEM_BT_PREV_HAD_TARGET
            | RICH_MEM_BT_PREV_HAS_LOS
            | RICH_MEM_BT_PREV_IN_RANGE
            | RICH_MEM_BT_PREV_OUTSIDE_LEASH);
        if cur_has_target {
            r.mem_flags |= RICH_MEM_BT_PREV_HAD_TARGET;
        }
        if cur_has_los {
            r.mem_flags |= RICH_MEM_BT_PREV_HAS_LOS;
        }
        if cur_in_range {
            r.mem_flags |= RICH_MEM_BT_PREV_IN_RANGE;
        }
        if cur_outside_leash {
            r.mem_flags |= RICH_MEM_BT_PREV_OUTSIDE_LEASH;
        }

        // Event-driven interrupt resets active cursor to root only on significant event
        if (r.mem_flags & RICH_MEM_BT_INTERRUPTED) != 0 {
            r.mem_flags &= !RICH_MEM_BT_INTERRUPTED;
            r.bt_active_node = 0;
            r.bt_sp = 0;
            r.bt_wait_ticks = 0;
        }

        let mut cur = r.bt_active_node;
        let mut child_res: Option<u8> = None;

        // If an action node is running and waiting, resume directly; on expiry emit BT_SUCCESS to parent!
        let period =
            self.budget.lod_period_ticks[(self.hot.lod_tier(idx) as usize).min(3)].max(1) as u16;
        if r.bt_wait_ticks > 0 && (r.bt_active_node as usize) < tree.len() {
            r.bt_wait_ticks = r.bt_wait_ticks.saturating_sub(period);
            if r.bt_wait_ticks > 0 {
                if let BtNode::Action { action, .. } = tree[r.bt_active_node as usize] {
                    if let Some(rm) = self.rich.get_mut(rslot) {
                        *rm = r;
                    }
                    self.apply_bt_action(agent_idx, rslot, a_pos, &def, action);
                    return;
                }
            }
            if let BtNode::Action { parent, .. } = tree[r.bt_active_node as usize] {
                if parent == NO_PARENT {
                    r.bt_active_node = 0;
                    r.bt_sp = 0;
                    r.bt_status = BT_SUCCESS;
                    if let Some(rm) = self.rich.get_mut(rslot) {
                        *rm = r;
                    }
                    return;
                }
                cur = parent;
                child_res = Some(BT_SUCCESS);
            } else {
                r.bt_active_node = 0;
                r.bt_sp = 0;
                cur = 0;
            }
        }

        // Resume traversal from active cursor (bounded loop, zero allocations)
        for _ in 0..32 {
            let Some(&node) = tree.get(cur as usize) else {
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
                        r.bt_stack[(r.bt_sp - 1) as usize] as u16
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
                                r.bt_status = BT_SUCCESS;
                                break;
                            }
                            child_res = Some(BT_SUCCESS);
                            cur = parent;
                            continue;
                        }
                        let next_c = progress + 1;
                        if next_c < child_count as u16 {
                            if r.bt_sp > 0 {
                                r.bt_stack[(r.bt_sp - 1) as usize] = next_c as u8;
                            }
                            cur = first_child + next_c;
                        } else {
                            if r.bt_sp > 0 {
                                r.bt_sp -= 1;
                            }
                            if parent == NO_PARENT {
                                r.bt_active_node = 0;
                                r.bt_status = BT_FAILURE;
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
                        r.bt_stack[(r.bt_sp - 1) as usize] as u16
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
                                r.bt_status = BT_FAILURE;
                                break;
                            }
                            child_res = Some(BT_FAILURE);
                            cur = parent;
                            continue;
                        }
                        let next_c = progress + 1;
                        if next_c < child_count as u16 {
                            if r.bt_sp > 0 {
                                r.bt_stack[(r.bt_sp - 1) as usize] = next_c as u8;
                            }
                            cur = first_child + next_c;
                        } else {
                            if r.bt_sp > 0 {
                                r.bt_sp -= 1;
                            }
                            if parent == NO_PARENT {
                                r.bt_active_node = 0;
                                r.bt_status = BT_SUCCESS;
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
            BtCond::EnemyTooClose => {
                if let Some(ti) =
                    resolve_live_idx(self.hot.target_handle[idx], self.entities, self.aosoa)
                {
                    let tp = self.aosoa.entity_position(ti);
                    let close_r = (def.preferred_range * 0.55).max(1.5);
                    self.dist_to_pos_sq(a_pos, tp) < close_r * close_r
                } else {
                    false
                }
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
        let rich_tactical = self.rich.get(rslot).and_then(|r| {
            if (r.mem_flags & RICH_MEM_TACTICAL_VALID) != 0 {
                Some(r.tactical_pos)
            } else {
                None
            }
        });
        match action {
            BtAction::Idle => self.transition_state(agent_idx, AI_STATE_IDLE),
            BtAction::Patrol => {
                if self.hot.nav_slot(idx).is_some() {
                    self.transition_state(agent_idx, AI_STATE_PATROL);
                } else {
                    self.transition_state(agent_idx, AI_STATE_IDLE);
                }
            }
            BtAction::Flee => {
                self.factions.tokens.release_all_for_agent(agent_idx);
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
                        AI_TACTICAL_QUERY_RETREAT,
                        tp,
                        20.0,
                        def.tactical_cooldown_ticks,
                    );
                }
                if let Some(tpos) = rich_tactical {
                    self.request_astar_if_needed(agent_idx, rslot, tpos);
                }
                self.transition_state(agent_idx, AI_STATE_FLEE);
            }
            BtAction::TakeCover | BtAction::RequestCover => {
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
                if let Some(tpos) = rich_tactical {
                    self.request_astar_if_needed(agent_idx, rslot, tpos);
                }
                self.transition_state(agent_idx, AI_STATE_COVER);
            }
            BtAction::Attack => {
                if let Some(ti) =
                    resolve_live_idx(self.hot.target_handle[idx], self.entities, self.aosoa)
                {
                    let outcome = self.try_fire_attack(agent_idx, ti, a_pos, def);
                    if outcome != AttackOutcome::TokenDenied
                        || self.factions.tokens.holds_token(ti, agent_idx)
                    {
                        self.transition_state(agent_idx, AI_STATE_ATTACK);
                    } else {
                        let tp = self.aosoa.entity_position(ti);
                        self.redirect_denied_attack(agent_idx, rslot, tp, def);
                    }
                } else {
                    self.transition_state(agent_idx, AI_STATE_CHASE);
                }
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
                if let Some(tpos) = rich_tactical {
                    self.request_astar_if_needed(agent_idx, rslot, tpos);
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
            BtAction::ReturnHome => {
                self.factions.tokens.release_all_for_agent(agent_idx);
                if let Some(hpos) = self.rich.get(rslot).and_then(|r| {
                    if (r.mem_flags & RICH_MEM_HOME_VALID) != 0 {
                        Some(r.home_pos)
                    } else {
                        None
                    }
                }) {
                    self.request_astar_if_needed(agent_idx, rslot, hpos);
                }
                self.transition_state(agent_idx, AI_STATE_RETURN_HOME);
            }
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
            r.tactical_query_kind = kind;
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
            r.astar_state == ASTAR_STATUS_NONE
                || r.cached_grid_hash != nav.grid.grid_hash
                || (dx * dx + dz * dz) > 4.0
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
