//! Unit tests for `crates/gerry-sim/src/ai/*` (`ai/tests.rs`).

use super::archetype::{AgentDef, ARCHETYPE_FLAG_CAN_FLEE};
use super::blackboard::{
    AI_STATE_ATTACK, AI_STATE_CHASE, AI_STATE_COVER, AI_STATE_DEAD, AI_STATE_FLANK, AI_STATE_FLEE,
    AI_STATE_INVESTIGATE, AI_STATE_PATROL, AI_STATE_RETURN_HOME, ASTAR_STATUS_NONE,
    ASTAR_STATUS_READY, NO_RICH_SLOT, RICH_MEM_BT_INTERRUPTED, RICH_MEM_HAS_LOS,
    RICH_MEM_NOISE_VALID, RICH_MEM_TACTICAL_VALID,
};
use super::brain::{iaus_compensate, ResponseCurve};
use super::{ai_rng_f32, AiWorld, AI_WORLD_MAX_BYTES};
use crate::aosoa::AoSoAWorld;
use crate::arena::FrameBumpArena;
use crate::hibitset::HiBitSet64;
use crate::nav::grid::{NavGridDesc, NAV_DEFAULT_INFLATE_M, NAV_MASK_DEFAULT};
use crate::nav::NavWorld;
use crate::physics::build_static_scene_boxes;
use crate::simd_kernels::step_tier_b_nav_entities_filtered_simd;
use crate::static_scene::StaticScene;
use gerry_abi::{
    pack_ai_agent_ext_word, pack_ai_agent_word, AiBudgetConfig, AiPayload, GameCommand,
    GameCommandPayload, GameEventBuffer, StaticBoxColliderDesc, AI_AGENT_FLAG_NAV,
    AI_AGENT_FLAG_TARGETABLE, AI_AGENT_FLAG_USES_ATTACK_TOKENS, AI_BRAIN_BEHAVIOR_TREE,
    AI_BRAIN_CROWD_FSM, AI_BRAIN_FSM, AI_BRAIN_UTILITY, AI_BUDGET_WORD_LOS_RAYS_PER_TICK,
    AI_CONFIGURE_APPLY_PRESET, AI_DEF_FIELD_MAX_HP, AI_DEF_FIELD_MOVE_SPEED,
    AI_INFLUENCE_LAYER_DANGER, AI_INFO_MAGIC, AI_LOD_AUTO, AI_LOD_FULL, AI_QUALITY_MOBILE,
    AI_RELATION_FRIENDLY, AI_RELATION_HOSTILE, AI_RELATION_NEUTRAL, AI_ROLE_FLANKER,
    AI_ROLE_SUPPRESSOR, AI_ROLE_VANGUARD, AI_TACTICAL_QUERY_RETREAT, AI_TUNE_FLAG_BT_TREE,
    DEBUG_MASK_ALL, DEBUG_MASK_BRAIN_STATE, DEBUG_MASK_LOS, GAME_EVENT_AI_NOISE_HEARD,
    GAME_NONE_ENTITY, GAME_OP_AI_AGENT_REMOVE, GAME_OP_AI_AGENT_SET, GAME_OP_AI_CONFIGURE,
    GAME_OP_AI_DEF_SET, GAME_OP_AI_FACTION_RELATION, GAME_OP_AI_INFLUENCE_STAMP,
    GAME_OP_AI_SET_DEBUG_MASK, GAME_OP_AI_SET_LOD_TIER, GAME_OP_AI_TUNE_AGENT, NAV_WALL,
    STATIC_MAT_OCCLUSION_WALL, STATIC_SCENE_BOX_COUNT,
};

#[test]
fn ai_world_footprint_within_2_6_mib_budget() {
    let sz = core::mem::size_of::<AiWorld>();
    assert!(
        sz <= 2_595_000,
        "AiWorld size {sz} bytes exceeds 2,595,000 B!"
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

    let mut events = GameEventBuffer::zeroed();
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
    assert!(ai.apply_command(&cmd_cfg, None, &aosoa, Some(&mut events), 0));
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
    assert!(ai.apply_command(&cmd_word, None, &aosoa, Some(&mut events), 0));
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
    assert!(ai.apply_command(&cmd_def, None, &aosoa, Some(&mut events), 0));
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
    assert!(ai.apply_command(&cmd_rel, None, &aosoa, Some(&mut events), 0));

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
    assert!(ai.apply_command(&cmd_bt, None, &aosoa, Some(&mut events), 0));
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
    assert!(ai.apply_command(&cmd_ut, None, &aosoa, Some(&mut events), 0));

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
    assert!(ai.apply_command(&cmd_dbg, None, &aosoa, Some(&mut events), 0));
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
            Some(&mut events),
            None,
            [0.0, 0.5, 0.0],
            1.0 / 60.0,
            tick,
            tick,
        );
    }
    assert!(ai.hot.target_handle[0] == 1);
    let mut dbg_buf: Box<gerry_abi::DebugDrawBuffer> =
        Box::new(gerry_abi::DebugDrawBuffer::zeroed());
    ai.refresh_debug_draw(&mut dbg_buf, &aosoa, None, None, None, 20, 20, false, true);
    assert!(dbg_buf.header.count > 0);

    // Damage kill check
    ai.apply_damage(1, 0, 500.0, &aosoa, None, Some(&mut events), 21);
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
    assert!(ai.apply_command(&cmd_lod, None, &aosoa, Some(&mut events), 22));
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
    assert!(ai.apply_command(&cmd_rem, None, &aosoa, Some(&mut events), 23));
    assert_eq!(ai.hot.rich_slot[0], NO_RICH_SLOT);
    assert_eq!(ai.rich.used_count(), 0);
}

#[test]
fn crowd_fsm_noise_and_state_hash_consistency() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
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

    let mut events = GameEventBuffer::zeroed();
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
        Some(&mut events),
        None,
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

#[inline]
fn test_pos(x: f32, z: f32, use_xy: bool) -> [f32; 3] {
    if use_xy {
        [x, z, 0.0]
    } else {
        [x, 0.5, z]
    }
}

#[inline]
fn quat_facing(from_x: f32, from_z: f32, to_x: f32, to_z: f32, use_xy: bool) -> [f32; 4] {
    let dx = to_x - from_x;
    let dz = to_z - from_z;
    if use_xy {
        let ang = dz.atan2(dx);
        [0.0, 0.0, (0.5 * ang).sin(), (0.5 * ang).cos()]
    } else {
        let yaw = (-dx).atan2(-dz);
        [0.0, (0.5 * yaw).sin(), 0.0, (0.5 * yaw).cos()]
    }
}

fn make_toggle_wall_scene(wall_half_extent_z: f32) -> StaticScene {
    let mut boxes = [StaticBoxColliderDesc {
        center: [0.0, -50.0, 0.0],
        half_extents: [1.0, 1.0, 1.0],
        meta: [0.0, 0.1],
    }; STATIC_SCENE_BOX_COUNT];
    // Thin vertical barrier at X=0 spanning Z in [-wall_half_extent_z, +wall_half_extent_z]
    boxes[1] = StaticBoxColliderDesc {
        center: [0.0, 1.0, 0.0],
        half_extents: [0.75, 4.0, wall_half_extent_z],
        meta: [STATIC_MAT_OCCLUSION_WALL, 0.9],
    };
    StaticScene::from_default_boxes(&boxes)
}

#[test]
fn bt_wait_tick_loop_exit_interrupts_and_three_trees_distinct() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    // Enemy target (entity 9) outside attack range initially -> Chase -> wait_ticks arming
    let p_target = test_pos(12.0, 0.0, use_xy);
    aosoa.spawn_entity_at(
        9,
        p_target,
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(9, 2, true, 1.0);

    // Agent 0: bt_tree_id=0 (TacticalStandard) using archetype 2 (ranged_skirmisher: CAN_FLEE | CAN_COVER)
    let p0 = test_pos(-16.0, 0.0, use_xy);
    aosoa.spawn_entity_at(
        0,
        p0,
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
        2,
        Some(AI_BRAIN_BEHAVIOR_TREE),
        1,
        AI_LOD_FULL as u16,
        0,
        p0,
        25.0,
    );
    let set_tgt_0 = GameCommand {
        opcode: gerry_abi::GAME_OP_AI_SET_TARGET,
        flags: 0,
        aux16: 0,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: p_target,
                scalar: 0.0,
                arg0: 9,
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&set_tgt_0, None, &aosoa, Some(&mut events), 1));
    {
        let r0 = ai.rich.get_mut(ai.hot.rich_slot[0]).unwrap();
        r0.mem_flags |= RICH_MEM_HAS_LOS;
    }

    // Tick 1: enters CHASE (`bt_wait_ticks = 4`)
    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );
    assert_eq!(ai.hot.state[0], AI_STATE_CHASE);

    // Now drop HP below 25% WITHOUT manual interrupt flag: once wait expires, BT MUST emit BT_SUCCESS
    // to parent cleanly instead of looping forever in Chase, and pick TakeCover -> AI_STATE_COVER!
    ai.hot.hp[0] = ai.archetypes.get(2).max_hp * 0.15;
    ai.auto_integrate_positions = false;
    for t in 2..=8 {
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            t,
            t,
        );
    }
    let r0_diag = ai.rich.get(ai.hot.rich_slot[0]).unwrap();
    assert_eq!(
        ai.hot.state[0], AI_STATE_COVER,
        "bt_tree_id=0 LowHp TakeCover failed: state={} hp={} lod={} bt_active={} bt_wait={} bt_sp={} stack={:?} mem=0x{:x} tgt={}",
        ai.hot.state[0],
        ai.hot.hp[0],
        ai.hot.lod_tier(0),
        r0_diag.bt_active_node,
        r0_diag.bt_wait_ticks,
        r0_diag.bt_sp,
        r0_diag.bt_stack,
        r0_diag.mem_flags,
        ai.hot.target_handle[0],
    );

    // Restore HP, teleport outside leash (> 25m from p0): OutsideLeash transition fires ReturnHome!
    ai.hot.hp[0] = ai.archetypes.get(2).max_hp;
    aosoa.spawn_entity_at(
        0,
        test_pos(32.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    for t in 9..=20 {
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            t,
            t,
        );
    }
    assert_eq!(ai.hot.state[0], AI_STATE_RETURN_HOME);

    // Put target 9 close to agent 2 (< preferred_range * 0.55) while agent 1 sees it beyond attack_range
    aosoa.spawn_entity_at(
        9,
        test_pos(-2.5, -2.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    // Agent 1 at (25, -2) facing (-2.5, -2) (dist 27.5m > attack_range 22m, < sight_range 34m)
    let p1 = test_pos(25.0, -2.0, use_xy);
    aosoa.spawn_entity_at(
        1,
        p1,
        quat_facing(25.0, -2.0, -2.5, -2.0, use_xy),
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.set_agent(
        1,
        2,
        Some(AI_BRAIN_BEHAVIOR_TREE),
        1,
        AI_LOD_FULL as u16,
        0,
        p1,
        40.0,
    );
    ai.apply_agent_ext(1, pack_ai_agent_ext_word(0, AI_ROLE_FLANKER, 1, 0));
    ai.hot.target_handle[1] = 9;
    {
        let r1 = ai.rich.get_mut(ai.hot.rich_slot[1]).unwrap();
        r1.mem_flags |= RICH_MEM_HAS_LOS;
        r1.forget_ttl_ticks = 300;
    }

    aosoa.spawn_entity_at(
        2,
        test_pos(-4.0, -2.0, use_xy),
        quat_facing(-4.0, -2.0, -2.5, -2.0, use_xy),
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.set_agent(
        2,
        2, // Shooter archetype (`preferred_range = 10.0m`, `CAN_COVER`)
        Some(AI_BRAIN_BEHAVIOR_TREE),
        1,
        AI_LOD_FULL as u16,
        0,
        test_pos(-4.0, -2.0, use_xy),
        40.0,
    );
    let tune_cmd = GameCommand {
        opcode: GAME_OP_AI_TUNE_AGENT,
        flags: 0,
        aux16: AI_TUNE_FLAG_BT_TREE,
        target: 2,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: [0.0; 3],
                scalar: 0.0,
                arg0: pack_ai_agent_ext_word(0, AI_ROLE_SUPPRESSOR, 2, 0),
                arg1: 0,
            },
        },
    };
    assert!(ai.apply_command(&tune_cmd, None, &aosoa, Some(&mut events), 21));
    ai.hot.target_handle[2] = 9;
    {
        let r2 = ai.rich.get_mut(ai.hot.rich_slot[2]).unwrap();
        r2.mem_flags |= RICH_MEM_HAS_LOS;
        r2.forget_ttl_ticks = 300;
    }

    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        21,
        21,
    );
    assert_eq!(
        ai.hot.state[1], AI_STATE_FLANK,
        "AggressiveFlanker (bt_tree_id=1) should flank when target has LOS beyond attack range"
    );
    assert_eq!(
        ai.hot.state[2], AI_STATE_COVER,
        "OverwatchSuppressor (bt_tree_id=2) should reposition to cover when enemy is too close"
    );
}

#[test]
fn utility_personality_finish_him_tokens_and_tactical_retreat_ambush() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.budget.attack_tokens = 1;
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);
    ai.auto_integrate_positions = false;

    let p_target = test_pos(0.0, 0.0, use_xy);
    aosoa.spawn_entity_at(
        10,
        p_target,
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(10, 2, true, 1.0);

    // Spawn 2 utility agents facing target 10 within attack range using attack tokens
    for id in 0..=1u32 {
        let p = test_pos(1.2, (id as f32) * 0.5, use_xy);
        aosoa.spawn_entity_at(
            id,
            p,
            quat_facing(1.2, (id as f32) * 0.5, 0.0, 0.0, use_xy),
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        let cmd = GameCommand {
            opcode: GAME_OP_AI_AGENT_SET,
            flags: 0,
            aux16: 2, // ranged_skirmisher with CAN_FLEE | CAN_FLANK | CAN_COVER
            target: id,
            payload: GameCommandPayload {
                ai: AiPayload {
                    pos: p,
                    scalar: 25.0,
                    arg0: pack_ai_agent_word(
                        AI_BRAIN_UTILITY,
                        1,
                        AI_LOD_FULL,
                        AI_AGENT_FLAG_USES_ATTACK_TOKENS,
                    ),
                    arg1: pack_ai_agent_ext_word(
                        0,
                        if id == 0 {
                            AI_ROLE_VANGUARD
                        } else {
                            AI_ROLE_FLANKER
                        },
                        0,
                        if id == 0 { 2 } else { 12 },
                    ),
                },
            },
        };
        assert!(ai.apply_command(&cmd, None, &aosoa, Some(&mut events), 1));
        ai.hot.target_handle[id as usize] = 10;
        let rs = ai.hot.rich_slot[id as usize];
        let rm = ai.rich.get_mut(rs).unwrap();
        rm.mem_flags |= RICH_MEM_HAS_LOS;
        rm.forget_ttl_ticks = 300;
    }

    let r0 = ai.rich.get(ai.hot.rich_slot[0]).unwrap();
    let r1 = ai.rich.get(ai.hot.rich_slot[1]).unwrap();
    assert_ne!(r0.personality_weights, r1.personality_weights);
    assert_ne!(r0.orca_horizon_s.to_bits(), r1.orca_horizon_s.to_bits());

    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );
    // Strict token enforcement: at most 1 agent holds AI_STATE_ATTACK; denied agent redirects!
    let atk_cnt = (0..=1)
        .filter(|&i| ai.hot.state[i] == AI_STATE_ATTACK)
        .count();
    assert_eq!(
        atk_cnt, 1,
        "Attack token must strictly limit attackers to 1"
    );
    assert_ne!(
        ai.hot.state[1], AI_STATE_ATTACK,
        "Denied agent must redirect to Flank/Cover instead of entering AI_STATE_ATTACK"
    );

    // Stamp heavy danger near hurt agent 0 -> triggers Cover/Retreat
    let stamp = GameCommand {
        opcode: GAME_OP_AI_INFLUENCE_STAMP,
        flags: 0,
        aux16: AI_INFLUENCE_LAYER_DANGER,
        target: 0,
        payload: GameCommandPayload {
            ai: AiPayload {
                pos: test_pos(1.2, 0.0, use_xy),
                scalar: 6.0,
                arg0: 40.0f32.to_bits(),
                arg1: 0,
            },
        },
    };
    ai.use_xy = use_xy;
    assert!(ai.apply_command(&stamp, None, &aosoa, Some(&mut events), 2));
    ai.hot.hp[0] = ai.archetypes.get(2).max_hp * 0.12;
    for t in 2..=6 {
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            t,
            t,
        );
    }
    let r0_u = ai.rich.get(ai.hot.rich_slot[0]).unwrap();
    assert!(
        matches!(ai.hot.state[0], AI_STATE_COVER | AI_STATE_FLEE),
        "Critically hurt agent should retreat/take cover: got state={}, hp={}, lod={}, danger={}, scores={:?}, pers={:?}",
        ai.hot.state[0],
        ai.hot.hp[0],
        ai.hot.lod_tier(0),
        ai.tactical.influence.sample_danger(1.2, 0.0),
        r0_u.load_utility_scores(),
        r0_u.personality_weights,
    );
    assert_eq!(
        ai.rich
            .get(ai.hot.rich_slot[0])
            .unwrap()
            .tactical_query_kind,
        AI_TACTICAL_QUERY_RETREAT
    );
}

#[test]
fn crowd_fsm_investigate_dwell_timer_and_seeded_flee_jitter() {
    let boxes = build_static_scene_boxes();
    let scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.archetypes
        .set_field(0, gerry_abi::AI_DEF_FIELD_FLAGS, ARCHETYPE_FLAG_CAN_FLEE);
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);
    ai.auto_integrate_positions = false;

    // Agent 0: Crowd agent alerted by noise -> stays INVESTIGATE for ~180 ticks, then exits!
    aosoa.spawn_entity_at(
        0,
        test_pos(0.0, 0.0, use_xy),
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
        0,
        Some(AI_BRAIN_CROWD_FSM),
        1,
        AI_LOD_FULL as u16,
        0,
        [0.0; 3],
        0.0,
    );
    assert!(ai.emit_noise(
        GAME_NONE_ENTITY,
        2,
        test_pos(4.0, 0.0, use_xy),
        12.0,
        1,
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
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );
    assert_eq!(ai.hot.state[0], AI_STATE_INVESTIGATE);
    for t in 2..=60 {
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            t,
            t,
        );
    }
    assert_eq!(
        ai.hot.state[0], AI_STATE_INVESTIGATE,
        "Crowd FSM must dwell in INVESTIGATE until state_timer reaches 180 ticks"
    );
    for t in 61..=190 {
        ai.step_tick(
            &scene,
            None,
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            t,
            t,
        );
    }
    assert_ne!(
        ai.hot.state[0], AI_STATE_INVESTIGATE,
        "Crowd FSM must exit INVESTIGATE after dwell timer expires"
    );

    // Seeded flee jitter (15..30%): across 16 agents at 22% HP with a target, expect mix of FLEE & CHASE/ATTACK
    let pt99 = test_pos(20.0, 0.0, use_xy);
    aosoa.spawn_entity_at(
        99,
        pt99,
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(99, 2, true, 1.0);
    let max_hp = ai.archetypes.get(0).max_hp;
    for id in 10..26u32 {
        aosoa.spawn_entity_at(
            id,
            test_pos(0.0, (id as f32) * 0.5, use_xy),
            quat_facing(0.0, (id as f32) * 0.5, 20.0, 0.0, use_xy),
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(
            id,
            0,
            Some(AI_BRAIN_CROWD_FSM),
            1,
            AI_LOD_FULL as u16,
            0,
            [0.0; 3],
            0.0,
        );
        ai.hot.hp[id as usize] = max_hp * 0.22;
        ai.hot.target_handle[id as usize] = 99;
        if let Some(rm) = ai.rich.get_mut(ai.hot.rich_slot[id as usize]) {
            rm.forget_ttl_ticks = 300;
        }
    }
    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        191,
        191,
    );
    let fleeing = (10..26)
        .filter(|&id| ai.hot.state[id] == AI_STATE_FLEE)
        .count();
    assert!(
        fleeing > 0 && fleeing < 16,
        "Expected seeded 15..30% flee threshold mix at 22% HP, got {fleeing}/16"
    );
}

#[test]
fn multi_slot_tiled_goal_speed_scale_and_no_cover_hijack() {
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();

    let mut nav = NavWorld::boxed_new();
    let desc = NavGridDesc {
        origin: [-32.0, -32.0],
        cell_m: 1.0,
        w: 64,
        h: 64,
        y_lo: 0.05,
        y_hi: 2.2,
        inflate_m: NAV_DEFAULT_INFLATE_M,
        flags_mask: NAV_MASK_DEFAULT,
    };
    nav.grid.configure(desc);
    nav.grid.bake_static(&mut scene);
    nav.solver.set_goal(0, 20.0, 0.0, 0, &nav.grid);
    nav.solver.set_goal(1, -20.0, 0.0, 0, &nav.grid);
    nav.apply_command(
        crate::nav::NavCommand::SetTiledGoal {
            goal_id: 3,
            x: 0.0,
            z: 20.0,
        },
        &mut scene,
        &aosoa,
    );

    // Pre-step nav to bake flow slots 0 and 1
    for t in 1..=80 {
        nav.step_tick(&mut scene, &mut aosoa, &mut arena, t, 1.0 / 60.0, false);
    }

    // Entity 0 (slot 0 -> +X, speed 4.2), Entity 1 (slot 1 -> -X, speed 8.0), Entity 2 (tiled_goal=3 -> +Z)
    for (id, x, z, slot, spd, tgoal) in [
        (0u32, 0.0, 0.0, 0u8, 4.2f32, 0u8),
        (1, 0.0, 4.0, 1, 8.0, 0),
        (2, -4.0, 0.0, 0, 6.0, 4), // tiledGoalPlus1 = 4 -> goal_id = 3!
    ] {
        aosoa.spawn_entity_at(
            id,
            test_pos(x, z, use_xy),
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(
            id,
            0,
            Some(AI_BRAIN_CROWD_FSM),
            1,
            AI_LOD_FULL as u16,
            AI_AGENT_FLAG_NAV,
            [0.0; 3],
            0.0,
        );
        nav.assign_entity(id, slot, spd);
        ai.hot.set_nav_slot(id as usize, Some(slot));
        if tgoal > 0 {
            ai.apply_agent_ext(id, pack_ai_agent_ext_word(tgoal, 0, 0, 0));
        }
        ai.hot.state[id as usize] = AI_STATE_PATROL;
    }

    // Entity 3: Rich agent in AI_STATE_COVER with tactical_pos (0, -15) & nav_slot 0 -> MUST NOT be hijacked to +20 X!
    let p3 = test_pos(0.0, -2.0, use_xy);
    aosoa.spawn_entity_at(
        3,
        p3,
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.set_agent(
        3,
        1,
        Some(AI_BRAIN_FSM),
        1,
        AI_LOD_FULL as u16,
        AI_AGENT_FLAG_NAV,
        p3,
        30.0,
    );
    ai.hot.state[3] = AI_STATE_COVER;
    {
        let r3 = ai.rich.get_mut(ai.hot.rich_slot[3]).unwrap();
        r3.mem_flags |= RICH_MEM_TACTICAL_VALID;
        r3.tactical_pos = test_pos(0.0, -15.0, use_xy);
    }

    // Run 8 ticks so all 4 lanes steer at least twice (`steer_crowd_lane` runs on `tick & 3`)
    for t in 1..=8 {
        // Call step_brains-bypassing locomotion directly via step_tick won't overwrite PATROL since Crowd patrol keeps nav_slot,
        // and re-assert state 3 COVER before locomotion check or check desired_vel via step_locomotion:
        super::locomotion::step_locomotion_with_hint(
            &ai.factions,
            &mut aosoa,
            &mut arena,
            None,
            &mut ai.hot,
            &mut ai.rich,
            &ai.archetypes,
            Some(&mut nav),
            &ai.tactical.influence,
            &ai.budget,
            [0.0; 3],
            1.0 / 60.0,
            t,
            use_xy,
            true,
            Some(true),
        );
    }

    let dv0 = ai.hot.desired_vel(0);
    let dv1 = ai.hot.desired_vel(1);
    let dv2 = ai.hot.desired_vel(2);
    let dv3 = ai.hot.desired_vel(3);
    assert!(dv0[0] > 0.5, "slot 0 agent should move +X, got {:?}", dv0);
    assert!(dv1[0] < -0.5, "slot 1 agent should move -X, got {:?}", dv1);
    assert!(
        dv2[1] > 0.5,
        "tiled_goal=3 agent should move +Z despite nav_slot=0 (+X), got {:?}",
        dv2
    );
    assert!(
        dv3[1] < -0.5,
        "COVER agent must steer toward tactical_pos (Z=-15), not slot 0 (+X), got {:?}",
        dv3
    );

    // Check NavChunk4::speed_q speed ratio (~0.7x vs ~1.33x clamped)
    let spd0 = (dv0[0] * dv0[0] + dv0[1] * dv0[1]).sqrt();
    let spd1 = (dv1[0] * dv1[0] + dv1[1] * dv1[1]).sqrt();
    assert!(
        spd1 > spd0 * 1.4,
        "NavChunk4 speed_q should differentiate patrol speed ({spd0} vs {spd1})"
    );
}

#[test]
fn orca_inv_c_t0_depenetration_and_door_astar_invalidation() {
    let mut scene = make_toggle_wall_scene(10.0);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc {
        origin: [-16.0, -16.0],
        cell_m: 1.0,
        w: 32,
        h: 32,
        y_lo: 0.05,
        y_hi: 2.2,
        inflate_m: NAV_DEFAULT_INFLATE_M,
        flags_mask: NAV_MASK_DEFAULT,
    });
    nav.grid.bake_static(&mut scene);

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();

    // 1. T=0 depenetration: place agent 0 inside wall cell at (0.0, 0.0)
    aosoa.spawn_entity_at(
        0,
        test_pos(0.0, 0.0, use_xy),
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
        test_pos(0.0, 0.0, use_xy),
        20.0,
    );
    ai.hot.state[0] = AI_STATE_CHASE;

    // Converging cluster around (-6, 0) to verify ORCA inv_c doesn't amplify > desired_speed
    for id in 1..=5u32 {
        let ang = (id as f32) * 1.25;
        let p = test_pos(-6.0 + ang.cos() * 0.5, ang.sin() * 0.5, use_xy);
        aosoa.spawn_entity_at(
            id,
            p,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(id, 1, Some(AI_BRAIN_FSM), 1, AI_LOD_FULL as u16, 0, p, 20.0);
        ai.hot.state[id as usize] = AI_STATE_PATROL;
    }

    ai.step_tick(
        &scene,
        Some(&mut nav),
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        test_pos(0.0, 0.0, use_xy),
        1.0 / 60.0,
        1,
        1,
    );

    let p0_after = aosoa.entity_position(0);
    let p0_z = if use_xy { p0_after[1] } else { p0_after[2] };
    let (ix, iz) = nav.grid.world_to_cell_raw(p0_after[0], p0_z).unwrap();
    assert_ne!(
        nav.grid.cost[iz * (nav.grid.desc.w as usize) + ix],
        NAV_WALL,
        "Agent spawned in NAV_WALL must depenetrate onto passable cell on t=0"
    );
    let max_spd = ai.archetypes.get(1).move_speed + 0.05;
    for id in 1..=5 {
        let dv = ai.hot.desired_vel(id);
        let spd = (dv[0] * dv[0] + dv[1] * dv[1]).sqrt();
        assert!(spd <= max_spd, "ORCA velocity exceeded move_speed: {spd}");
    }

    // 2. Door toggle A* invalidation via cached_grid_hash
    aosoa.spawn_entity_at(
        6,
        test_pos(-4.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.set_agent(
        6,
        1,
        Some(AI_BRAIN_FSM),
        1,
        AI_LOD_FULL as u16,
        0,
        test_pos(-4.0, 0.0, use_xy),
        30.0,
    );
    assert!(ai.request_astar_path(6, [4.0, 0.0]));
    for t in 2..=12 {
        ai.step_tick(
            &scene,
            Some(&mut nav),
            &mut aosoa,
            &mut arena,
            None,
            Some(&mut events),
            None,
            [0.0; 3],
            1.0 / 60.0,
            t,
            t,
        );
    }
    let rs6 = ai.hot.rich_slot[6];
    let cached_hash_before = ai.rich.get(rs6).unwrap().cached_grid_hash;
    assert_eq!(cached_hash_before, nav.grid.grid_hash);
    assert_eq!(ai.rich.get(rs6).unwrap().astar_state, ASTAR_STATUS_READY);

    // Toggle barrier off (`group_id = 1`? Our box 1 had group_id 0; stamp a dynamic barrier to mutate grid_hash)
    nav.grid.stamp_circle(77, 0.0, 0.0, 2.0, NAV_WALL);
    ai.on_nav_grid_changed(nav.grid.grid_hash);
    let r6_after = ai.rich.get(rs6).unwrap();
    assert_eq!(r6_after.astar_state, ASTAR_STATUS_NONE);
    assert_eq!(r6_after.cached_grid_hash, 0);
    assert_ne!(r6_after.mem_flags & RICH_MEM_BT_INTERRUPTED, 0);
}

#[test]
fn step_vision_before_noise_rejects_wall_occlusion_over_ray_budget() {
    let scene = make_toggle_wall_scene(25.0);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut events = GameEventBuffer::zeroed();
    let mut ai = AiWorld::boxed_new();
    ai.budget = AiBudgetConfig::ultra();
    ai.budget.los_rays_per_tick = 4; // Very tight LOS budget: 4 rays max!
    ai.factions.set_relation(1, 2, AI_RELATION_HOSTILE, true);

    // 8 targetable enemies + 8 agents with LOS check on +X side; 4 noise listeners behind X=0 wall on -X side
    aosoa.spawn_entity_at(
        100,
        test_pos(12.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    ai.factions.mark_targetable(100, 2, true, 1.0);

    for id in 0..8u32 {
        let p = test_pos(6.0, (id as f32) * 1.5 - 5.0, use_xy);
        aosoa.spawn_entity_at(
            id,
            p,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(id, 1, Some(AI_BRAIN_FSM), 1, AI_LOD_FULL as u16, 0, p, 30.0);
    }
    // Emit loud noise behind wall on +X side while budget only leaves <= 1 ray for noise
    assert!(ai.emit_noise(
        GAME_NONE_ENTITY,
        2,
        test_pos(5.0, 0.0, use_xy),
        40.0,
        3,
        1,
        None,
        &aosoa
    ));
    // Add 4 listeners behind the wall on -X side
    for id in 8..12u32 {
        let p = test_pos(-6.0, ((id - 8) as f32) * 1.5, use_xy);
        aosoa.spawn_entity_at(
            id,
            p,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            0,
            true,
        );
        ai.set_agent(id, 1, Some(AI_BRAIN_FSM), 1, AI_LOD_FULL as u16, 0, p, 30.0);
    }

    ai.step_tick(
        &scene,
        None,
        &mut aosoa,
        &mut arena,
        None,
        Some(&mut events),
        None,
        [0.0; 3],
        1.0 / 60.0,
        1,
        1,
    );

    assert!(
        ai.scheduler.stats.los_rays_this_tick <= ai.budget.los_rays_per_tick,
        "Vision + noise combined must stay within los_rays_per_tick budget"
    );
    // At least some agents behind the solid wall should NOT falsely hear full unattenuated noise!
    let heard_through_wall = (0..events.header.count as usize)
        .filter(|&i| events.slots[i].kind == GAME_EVENT_AI_NOISE_HEARD && events.slots[i].a >= 8)
        .count();
    assert!(
        heard_through_wall < 4,
        "Over-budget noise occlusion must be rejected instead of letting all behind-wall agents hear unattenuated noise (got {heard_through_wall})"
    );
}

#[test]
fn overflow_tier_b_crowd_nav_entities_slide_along_walls() {
    let mut scene = make_toggle_wall_scene(15.0);
    let use_xy = scene.ground_axes()[1] == 1;
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc {
        origin: [-16.0, -16.0],
        cell_m: 1.0,
        w: 32,
        h: 32,
        y_lo: 0.05,
        y_hi: 2.2,
        inflate_m: NAV_DEFAULT_INFLATE_M,
        flags_mask: NAV_MASK_DEFAULT,
    });
    nav.grid.bake_static(&mut scene);

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut skip_mask = HiBitSet64::new();

    // Entity 0 is in skip_mask (AI-owned); Entity 1 is overflow Tier-B crowd heading into wall X=0
    aosoa.spawn_entity_at(
        0,
        test_pos(-5.0, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [4.0, 0.0, 0.0],
        0.0,
        0,
        true,
    );
    aosoa.mask_tier_b_crowd.insert(0);
    skip_mask.insert(0);

    aosoa.spawn_entity_at(
        1,
        test_pos(-2.2, 0.0, use_xy),
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        if use_xy {
            [8.0, 2.0, 0.0]
        } else {
            [8.0, 0.0, 2.0]
        },
        0.0,
        0,
        true,
    );
    aosoa.mask_tier_b_crowd.insert(1);

    for _ in 0..30 {
        step_tier_b_nav_entities_filtered_simd(
            &mut aosoa,
            1.0 / 60.0,
            Some(&skip_mask),
            Some(&nav.grid),
            use_xy,
        );
    }

    // Entity 0 was skipped untouched
    assert!((aosoa.entity_position(0)[0] - (-5.0)).abs() < 1.0e-5);
    // Entity 1 slid along Z/Y instead of tunneling across X=0 wall!
    let p1 = aosoa.entity_position(1);
    let p1z = if use_xy { p1[1] } else { p1[2] };
    assert!(
        p1[0] < 0.0,
        "Overflow Tier-B drone must not tunnel through wall X=0: {:?}",
        p1
    );
    assert!(
        p1z > 0.3,
        "Overflow Tier-B drone must slide tangentially along wall: {:?}",
        p1
    );
}
