//! Unit tests for `crates/gerry-sim/src/ai/*` (`ai/tests.rs`).

use super::archetype::AgentDef;
use super::blackboard::{
    AI_STATE_ATTACK, AI_STATE_DEAD, AI_STATE_INVESTIGATE, NO_RICH_SLOT, RICH_MEM_NOISE_VALID,
};
use super::brain::{iaus_compensate, ResponseCurve};
use super::{ai_rng_f32, AiWorld, AI_WORLD_MAX_BYTES};
use crate::aosoa::AoSoAWorld;
use crate::arena::FrameBumpArena;
use crate::physics::build_static_scene_boxes;
use crate::static_scene::StaticScene;
use gerry_abi::{
    pack_ai_agent_word, AiBudgetConfig, AiPayload, GameCommand, GameCommandPayload,
    GameEventBuffer, AI_AGENT_FLAG_TARGETABLE, AI_AGENT_FLAG_USES_ATTACK_TOKENS,
    AI_BRAIN_BEHAVIOR_TREE, AI_BRAIN_CROWD_FSM, AI_BRAIN_FSM, AI_BRAIN_UTILITY,
    AI_BUDGET_WORD_LOS_RAYS_PER_TICK, AI_CONFIGURE_APPLY_PRESET, AI_DEF_FIELD_MAX_HP,
    AI_DEF_FIELD_MOVE_SPEED, AI_INFO_MAGIC, AI_LOD_AUTO, AI_LOD_FULL, AI_QUALITY_MOBILE,
    AI_RELATION_FRIENDLY, AI_RELATION_HOSTILE, AI_RELATION_NEUTRAL, DEBUG_MASK_ALL,
    DEBUG_MASK_BRAIN_STATE, DEBUG_MASK_LOS, GAME_NONE_ENTITY, GAME_OP_AI_AGENT_REMOVE,
    GAME_OP_AI_AGENT_SET, GAME_OP_AI_CONFIGURE, GAME_OP_AI_DEF_SET, GAME_OP_AI_FACTION_RELATION,
    GAME_OP_AI_SET_DEBUG_MASK, GAME_OP_AI_SET_LOD_TIER,
};

#[test]
fn ai_world_footprint_within_2_6_mib_budget() {
    let sz = core::mem::size_of::<AiWorld>();
    assert!(
        sz <= 2_726_297,
        "AiWorld size {sz} bytes exceeds 2.6 MiB (2,726,297 B)!"
    );
    assert!(sz <= AI_WORLD_MAX_BYTES);
    let ai = AiWorld::boxed_new();
    assert_eq!(ai.info().magic, AI_INFO_MAGIC);
    assert!(ai.rich.used_count() == 0);
    println!(
        "Box<AiWorld> size_of = {sz} bytes ({:.2} MiB)",
        sz as f64 / (1024.0 * 1024.0)
    );
}

#[test]
fn deterministic_rng_and_archetype_table() {
    let a = ai_rng_f32(42, 7, 100);
    let b = ai_rng_f32(42, 7, 100);
    let c = ai_rng_f32(42, 8, 100);
    assert_eq!(a.to_bits(), b.to_bits());
    assert_ne!(a.to_bits(), c.to_bits());
    assert!((0.0..1.0).contains(&a));

    let mut ai = AiWorld::boxed_new();
    assert!(ai.archetypes.set_def(10, AgentDef::ranged_skirmisher()));
    assert!(ai
        .archetypes
        .set_field(10, AI_DEF_FIELD_MOVE_SPEED, 9.25f32.to_bits()));
    assert!(ai
        .archetypes
        .set_field(10, AI_DEF_FIELD_MAX_HP, 320.0f32.to_bits()));
    let def = ai.archetypes.get(10);
    assert!((def.move_speed - 9.25).abs() < 1e-5);
    assert!((def.max_hp - 320.0).abs() < 1e-5);
}

#[test]
fn faction_matrix_and_attack_token_preemption_and_ttl() {
    let mut ai = AiWorld::boxed_new();
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);
    assert!(ai.factions.is_hostile(1, 2));
    assert!(ai.factions.is_hostile(2, 1));
    assert!(!ai.factions.is_friendly(1, 2));

    ai.factions.set_relation(1, 2, AI_RELATION_FRIENDLY, false);
    assert_eq!(ai.factions.relation(1, 2), AI_RELATION_FRIENDLY);
    assert_eq!(ai.factions.relation(2, 1), AI_RELATION_HOSTILE);

    ai.factions.set_relation(2, 1, AI_RELATION_NEUTRAL, false);
    assert_eq!(ai.factions.relation(2, 1), AI_RELATION_NEUTRAL);

    // Attack token pool: cap = 2, priority preemption & timeout release
    assert!(ai.factions.tokens.request_token(50, 1, 1, 10, 5, 2));
    assert!(ai.factions.tokens.request_token(50, 2, 1, 20, 5, 2));
    assert_eq!(ai.factions.tokens.target_used_tokens(50), 2);
    // Low priority rejected when full
    assert!(!ai.factions.tokens.request_token(50, 3, 1, 10, 5, 2));
    // Higher priority preempts lowest priority holder (agent 1)
    assert!(ai.factions.tokens.request_token(50, 3, 1, 80, 3, 2));
    assert!(!ai.factions.tokens.holds_token(50, 1));
    assert!(ai.factions.tokens.holds_token(50, 2));
    assert!(ai.factions.tokens.holds_token(50, 3));

    // Step timeouts 3 ticks -> agent 3 expires, agent 2 still held (5 - 3 = 2 left)
    for _ in 0..3 {
        ai.factions.tokens.step_timeouts();
    }
    assert!(!ai.factions.tokens.holds_token(50, 3));
    assert!(ai.factions.tokens.holds_token(50, 2));
    assert_eq!(ai.factions.tokens.target_used_tokens(50), 1);
}

#[test]
fn iaus_response_curves_and_compensation() {
    let lin = ResponseCurve::Linear { m: 1.0, b: 0.0 }.eval(0.5);
    assert!((lin - 0.5).abs() < 1e-6);
    let quad = ResponseCurve::Quadratic {
        m: 1.0,
        k: 2.0,
        c: 0.0,
    }
    .eval(0.5);
    assert!((quad - 0.25).abs() < 1e-6);
    let logi = ResponseCurve::Logistic { k: 10.0, mid: 0.5 }.eval(0.5);
    assert!((logi - 0.5).abs() < 1e-5);
    let logit = ResponseCurve::Logit { c: 4.0 }.eval(0.5);
    assert!((logit - 0.5).abs() < 1e-5);

    let comp = iaus_compensate(&[0.5, 0.5, 0.5]);
    assert!(comp > 0.125 && comp < 0.5);
}

#[test]
fn command_application_and_bt_utility_lifecycle() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();

    aosoa.spawn_entity_at(
        0,
        [0.0, 0.5, 0.0],
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    aosoa.spawn_entity_at(
        1,
        [0.0, 0.5, -6.0],
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );

    let cmd_cfg = GameCommand {
        opcode: GAME_OP_AI_CONFIGURE,
        flags: 0,
        aux16: AI_CONFIGURE_APPLY_PRESET,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: AI_QUALITY_MOBILE,
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&cmd_cfg, None, &aosoa, &mut events, 0));
    assert_eq!(ai.budget.quality_tier, AI_QUALITY_MOBILE);

    let cmd_word = GameCommand {
        opcode: GAME_OP_AI_CONFIGURE,
        flags: 0,
        aux16: AI_BUDGET_WORD_LOS_RAYS_PER_TICK,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: 96,
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&cmd_word, None, &aosoa, &mut events, 0));
    assert_eq!(ai.budget.los_rays_per_tick, 96);

    let cmd_def = GameCommand {
        opcode: GAME_OP_AI_DEF_SET,
        flags: 0,
        aux16: 5,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: AI_DEF_FIELD_MOVE_SPEED,
                arg1: 7.5f32.to_bits(),
            },
        },
    };
    assert!(ai.apply_command(&cmd_def, None, &aosoa, &mut events, 0));
    assert!((ai.archetypes.get(5).move_speed - 7.5).abs() < 1e-5);

    // Register BT agent and Utility targetable enemy
    let cmd_rel = GameCommand {
        opcode: GAME_OP_AI_FACTION_RELATION,
        flags: 1,
        aux16: 1,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: 2,
                arg1: AI_RELATION_HOSTILE,
            },
        },
    };
    assert!(ai.apply_command(&cmd_rel, None, &aosoa, &mut events, 0));

    let cmd_bt = GameCommand {
        opcode: GAME_OP_AI_AGENT_SET,
        flags: 0,
        aux16: 0,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0, 0.5, 0.0],
                scalar: 25.0,
                arg0: pack_ai_agent_word(
                    AI_BRAIN_BEHAVIOR_TREE,
                    1,
                    AI_LOD_FULL,
                    AI_AGENT_FLAG_USES_ATTACK_TOKENS,
                ),
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&cmd_bt, None, &aosoa, &mut events, 0));
    assert_ne!(ai.hot.rich_slot[0], NO_RICH_SLOT);

    let cmd_ut = GameCommand {
        opcode: GAME_OP_AI_AGENT_SET,
        flags: 0,
        aux16: 2,
        target: 1,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0, 0.5, -6.0],
                scalar: 30.0,
                arg0: pack_ai_agent_word(
                    AI_BRAIN_UTILITY,
                    2,
                    AI_LOD_FULL,
                    AI_AGENT_FLAG_TARGETABLE,
                ),
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&cmd_ut, None, &aosoa, &mut events, 0));

    let cmd_dbg = GameCommand {
        opcode: GAME_OP_AI_SET_DEBUG_MASK,
        flags: 0,
        aux16: 0,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: DEBUG_MASK_LOS | DEBUG_MASK_BRAIN_STATE,
                arg1: GAME_NONE_ENTITY,
            },
        },
    };
    assert!(ai.apply_command(&cmd_dbg, None, &aosoa, &mut events, 0));
    assert_eq!(
        ai.budget.debug_mask,
        (DEBUG_MASK_LOS | DEBUG_MASK_BRAIN_STATE) & DEBUG_MASK_ALL
    );

    // Step ticks until BT agent acquires & attacks target
    for tick in 1..20 {
        arena.reset();
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            &mut events,
            [0.0, 0.5, 0.0],
            1.0 / 60.0,
            tick,
            tick,
        );
    }
    assert!(ai.hot.target_handle[0] == 1);
    assert!(ai.debug_draw().header.count > 0);

    // Damage kill check
    ai.apply_damage(1, 0, 500.0, &aosoa, None, &mut events, 21);
    assert_eq!(ai.hot.state[1], AI_STATE_DEAD);

    // Remove / LOD override check
    let cmd_lod = GameCommand {
        opcode: GAME_OP_AI_SET_LOD_TIER,
        flags: 0,
        aux16: AI_LOD_AUTO,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: 0,
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&cmd_lod, None, &aosoa, &mut events, 22));
    let cmd_rem = GameCommand {
        opcode: GAME_OP_AI_AGENT_REMOVE,
        flags: 0,
        aux16: 0,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: 0,
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&cmd_rem, None, &aosoa, &mut events, 23));
    assert_eq!(ai.hot.rich_slot[0], NO_RICH_SLOT);
    assert_eq!(ai.rich.used_count(), 0);
}

#[test]
fn crowd_fsm_noise_and_state_hash_consistency() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();

    aosoa.spawn_entity_at(
        0,
        [0.0, 0.5, 0.0],
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.set_agent(
        0,
        1,
        Some(AI_BRAIN_FSM),
        1,
        AI_LOD_FULL as u16,
        0,
        [0.0, 0.5, 0.0],
        30.0,
    );
    ai.set_agent(
        1,
        0,
        Some(AI_BRAIN_CROWD_FSM),
        1,
        AI_LOD_AUTO,
        0,
        [0.0; 3],
        0.0,
    );
    aosoa.spawn_entity_at(
        1,
        [2.0, 0.5, 0.0],
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    assert_eq!(ai.hot.state[0], 0);

    assert!(ai.emit_noise(
        GAME_NONE_ENTITY,
        2,
        [6.0, 0.5, 0.0],
        18.0,
        3,
        1,
        None,
        &aosoa
    ));
    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        &mut events,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );
    let rslot = ai.hot.rich_slot[0];
    let r = ai.rich.get(rslot).unwrap();
    assert_ne!(r.mem_flags & RICH_MEM_NOISE_VALID, 0);
    assert_eq!(ai.hot.state[0], AI_STATE_INVESTIGATE);
    assert_ne!(ai.compute_state_hash(), 0);
    assert!(ai.hot.state[1] != AI_STATE_ATTACK);
}
