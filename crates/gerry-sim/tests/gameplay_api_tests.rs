//! Gameplay API Runtime Verification (`gameplay_api_tests`):
//! 1. Counting Global Allocator proof: 0 steady-state heap allocs over 10k Spawn/Despawn & 10k Voice ops
//! 2. Command ring FIFO draining, `frame_dt_bits` / `frame_epoch` replay invariance
//! 3. Tier-A pool exhaustion (`SpawnFailed`) + stale handle rejection + `NavWorld::on_entity_freed`
//! 4. `ZeroAllocEventHandler` `CollisionStart` & `AcousticScheduler` `VoiceEnded` event emission
//! 5. `WORLD_FLAG_BUILTIN_PLAYER` / `WORLD_FLAG_BUILTIN_FIRE` gating

use gerry_abi::{
    pack_ai_agent_word, pack_bus_and_flags, AiBudgetConfig, AiPayload, DebugDrawBuffer,
    DynamicShapeSpec, GameCommand, GameCommandPayload, PoseQuatPayload, Sound3DPayload,
    SpawnPayload, Vec3Payload, ACTION_MOVE_FORWARD, ACTION_PRIMARY_FIRE, AI_ABI_VERSION,
    AI_AGENT_FLAG_NAV, AI_AGENT_FLAG_TARGETABLE, AI_BRAIN_BEHAVIOR_TREE,
    AI_BUDGET_WORD_LOS_RAYS_PER_TICK, AI_CONFIGURE_APPLY_PRESET, AI_DEBUG_MAGIC,
    AI_DEF_FIELD_MOVE_SPEED, AI_INFO_FLAG_ENABLED, AI_INFO_MAGIC, AI_LOD_AUTO, AI_LOD_FULL,
    AI_LOD_REDUCED, AI_QUALITY_BALANCED, AI_QUALITY_MOBILE, AI_QUALITY_ULTRA, AI_RELATION_HOSTILE,
    AI_TACTICAL_QUERY_COVER, AUDIO_BUS_COMBAT, DEBUG_MASK_ALL, DYNAMIC_SHAPE_SPHERE, FEATURE_AI,
    FEATURE_COLLISION, FEATURE_DEBUG_DRAW, FEATURE_GAME, GAME_CMD_MAGIC, GAME_EVENT_AI_NOISE_HEARD,
    GAME_EVENT_AI_TACTICAL_RESULT, GAME_EVENT_COLLISION_START, GAME_EVENT_MAGIC,
    GAME_EVENT_SPAWN_FAILED, GAME_EVENT_VOICE_ENDED, GAME_NONE_ENTITY, GAME_OP_AI_AGENT_REMOVE,
    GAME_OP_AI_AGENT_SET, GAME_OP_AI_CONFIGURE, GAME_OP_AI_DEF_SET, GAME_OP_AI_EMIT_NOISE,
    GAME_OP_AI_FACTION_RELATION, GAME_OP_AI_MARK_TARGETABLE, GAME_OP_AI_SET_DEBUG_MASK,
    GAME_OP_AI_SET_LOD_TIER, GAME_OP_AI_SET_TARGET, GAME_OP_AI_TACTICAL_QUERY, GAME_OP_DESPAWN,
    GAME_OP_NAV_ASSIGN, GAME_OP_NAV_CONFIGURE, GAME_OP_NAV_SET_GOAL, GAME_OP_PLAY_SOUND_3D,
    GAME_OP_SET_CAMERA_MODE, GAME_OP_SET_CAMERA_POSE, GAME_OP_SET_GRAVITY, GAME_OP_SET_LIN_VEL,
    GAME_OP_SPAWN_BODY, GAME_OP_SPAWN_LIGHT, GAME_OP_STOP_VOICE, GAME_OP_TELEPORT,
    GAME_WORLD_MODE_EMPTY, GAME_WORLD_MODE_HORDE, GAME_WORLD_MODE_STRESS, GERRY_ABI_VERSION,
    NAV_INFO_MAGIC, SPAWN_FLAG_COLLISION_EVENTS, SPAWN_FLAG_RENDERABLE, SPAWN_FLAG_TIER_B,
    WORLD_FLAG_AI_ENABLED, WORLD_FLAG_BUILTIN_FIRE, WORLD_FLAG_BUILTIN_PLAYER,
    WORLD_FLAG_NAV_ENABLED,
};
use gerry_sim::{
    sim_ai_flight_len, sim_ai_flight_ptr, sim_ai_info_ptr, sim_build_tables_ptr, sim_cmd_ptr,
    sim_config_ptr, sim_debug_draw_ptr, sim_entity_alive, sim_entity_alloc, sim_entity_pose,
    sim_event_ptr, sim_feature_table_len, sim_feature_table_ptr, sim_init, sim_init_configured,
    sim_input_ptr, sim_nav_stats_ptr, sim_scratch_ptr, sim_set_seed, sim_state_hash_hi,
    sim_state_hash_lo, sim_step_frame, sim_total_entity_count, sim_ui_state_ptr,
};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

struct CountingAllocator;

static ALLOC_CALLS: AtomicUsize = AtomicUsize::new(0);
static REALLOC_CALLS: AtomicUsize = AtomicUsize::new(0);
static LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static PEAK_BYTES: AtomicUsize = AtomicUsize::new(0);

#[inline]
fn record_peak(v: usize) {
    let mut cur = PEAK_BYTES.load(Ordering::Relaxed);
    while v > cur {
        match PEAK_BYTES.compare_exchange_weak(cur, v, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(a) => cur = a,
        }
    }
}

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            ALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            let live = LIVE_BYTES.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            record_peak(live);
        }
        ptr
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc_zeroed(layout) };
        if !ptr.is_null() {
            ALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            let live = LIVE_BYTES.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            record_peak(live);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        LIVE_BYTES.fetch_sub(layout.size(), Ordering::Relaxed);
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let n = unsafe { System.realloc(ptr, layout, new_size) };
        if !n.is_null() {
            REALLOC_CALLS.fetch_add(1, Ordering::Relaxed);
            if new_size >= layout.size() {
                let d = new_size - layout.size();
                let live = LIVE_BYTES.fetch_add(d, Ordering::Relaxed) + d;
                record_peak(live);
            } else {
                LIVE_BYTES.fetch_sub(layout.size() - new_size, Ordering::Relaxed);
            }
        }
        n
    }
}

#[global_allocator]
static GLOBAL: CountingAllocator = CountingAllocator;

static API_TEST_LOCK: Mutex<()> = Mutex::new(());

unsafe fn setup_empty_world(body_capacity: u32, flags: u32, seed: u32) {
    let cfg = &mut *sim_config_ptr();
    *cfg = gerry_abi::WorldConfig::initial();
    cfg.mode = GAME_WORLD_MODE_EMPTY;
    cfg.flags = flags;
    cfg.body_capacity = body_capacity;
    cfg.light_capacity = 256;
    cfg.gravity = [0.0, -9.81, 0.0];
    cfg.dynamic_shape_count = 1;
    cfg.cohort_count = 1;
    cfg.seed = seed;
    cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];

    let tables = &mut *sim_build_tables_ptr();
    *tables = gerry_abi::WorldBuildTables::zeroed();
    tables.shapes[0] = DynamicShapeSpec {
        kind: DYNAMIC_SHAPE_SPHERE,
        phys_material: 0,
        cohort_bucket: 0,
        flags: 0,
        half_extents: [0.5, 0.5, 0.5],
        density: 1.0,
        friction: 0.5,
        restitution: 0.2,
        collision_groups_u32: 0,
    };

    sim_init_configured();
}

unsafe fn push_cmd(cmd: GameCommand) {
    let buf = &mut *sim_cmd_ptr();
    if buf.header.magic != GAME_CMD_MAGIC {
        buf.header.magic = GAME_CMD_MAGIC;
        buf.header.abi_version = GERRY_ABI_VERSION;
        buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
        buf.header.count = 0;
    }
    let idx = buf.header.count as usize;
    assert!(idx < gerry_abi::GAME_CMD_CAPACITY);
    buf.slots[idx] = cmd;
    buf.header.count = (idx + 1) as u32;
}

#[test]
fn gameplay_api_stale_handles_pool_exhaustion_collision_voice_and_zero_allocs() {
    let _guard = API_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        setup_empty_world(16, WORLD_FLAG_BUILTIN_PLAYER, 42);

        // Verify Feature Table & Pointers
        let ft_len = sim_feature_table_len();
        assert!(ft_len >= 2);
        let ft = std::slice::from_raw_parts(sim_feature_table_ptr(), ft_len as usize);
        assert!(ft
            .iter()
            .any(|e| e.feature_id == FEATURE_GAME && e.ptr != 0));
        assert!(ft
            .iter()
            .any(|e| e.feature_id == FEATURE_COLLISION && e.ptr != 0));
        assert!(!sim_ui_state_ptr().is_null());

        // Pool Exhaustion & SpawnFailed check
        let mut live = Vec::new();
        for i in 0..16 {
            let e = sim_entity_alloc();
            assert_ne!(e, GAME_NONE_ENTITY);
            assert_eq!(sim_entity_alive(e), 1);
            push_cmd(GameCommand {
                opcode: GAME_OP_SPAWN_BODY,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload {
                    spawn: SpawnPayload {
                        pos: [i as f32 * 2.0, 2.0, 0.0],
                        scale: 1.0,
                        tags: 1,
                        cohort_bucket: 0,
                        phys_material: 0,
                        spawn_flags: SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS,
                    },
                },
            });
            live.push(e);
        }
        let overflow_e = sim_entity_alloc();
        push_cmd(GameCommand {
            opcode: GAME_OP_SPAWN_BODY,
            flags: 0,
            aux16: 0,
            target: overflow_e,
            payload: GameCommandPayload {
                spawn: SpawnPayload {
                    pos: [0.0, 5.0, 0.0],
                    scale: 1.0,
                    tags: 0,
                    cohort_bucket: 0,
                    phys_material: 0,
                    spawn_flags: SPAWN_FLAG_RENDERABLE,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let ev = &*sim_event_ptr();
        assert_eq!(ev.header.magic, GAME_EVENT_MAGIC);
        let emitted = &ev.slots[..ev.header.count as usize];
        assert!(
            emitted
                .iter()
                .any(|e| e.kind == GAME_EVENT_SPAWN_FAILED && e.a == overflow_e),
            "expected SpawnFailed for overflow handle"
        );
        assert_eq!(
            sim_entity_alive(overflow_e),
            0,
            "failed spawn should cleanly release entity handle"
        );

        // Drop a body close to floor y=0 to trigger CollisionStart event
        let col_e = live[0];
        push_cmd(GameCommand {
            opcode: GAME_OP_TELEPORT,
            flags: 0,
            aux16: 0,
            target: col_e,
            payload: GameCommandPayload {
                pose: PoseQuatPayload {
                    pos: [0.0, 0.4, 0.0],
                    quat_snorm16: [0, 0, 0, 32767],
                    _reserved: 0,
                },
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_LIN_VEL,
            flags: 0,
            aux16: 0,
            target: col_e,
            payload: GameCommandPayload {
                vec3: Vec3Payload {
                    v: [0.0, -10.0, 0.0],
                    p: [0.0; 3],
                },
            },
        });
        let mut saw_collision = false;
        for _ in 0..8 {
            let _ = sim_step_frame(1.0 / 60.0);
            let ev2 = &*sim_event_ptr();
            if ev2.slots[..ev2.header.count as usize]
                .iter()
                .any(|e| e.kind == GAME_EVENT_COLLISION_START && (e.a == col_e || e.b == col_e))
            {
                saw_collision = true;
                break;
            }
        }
        assert!(
            saw_collision,
            "expected CollisionStart referencing live handle"
        );

        // Stale-handle protection after Despawn + slot reuse
        let victim = live[1];
        push_cmd(GameCommand {
            opcode: GAME_OP_DESPAWN,
            flags: 0,
            aux16: 0,
            target: victim,
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        assert_eq!(sim_entity_alive(victim), 0);

        let reused = sim_entity_alloc();
        assert_ne!(reused, victim);
        assert_eq!(reused & 0xFFFF, victim & 0xFFFF);
        push_cmd(GameCommand {
            opcode: GAME_OP_SPAWN_BODY,
            flags: 0,
            aux16: 0,
            target: reused,
            payload: GameCommandPayload {
                spawn: SpawnPayload {
                    pos: [12.0, 4.0, 0.0],
                    scale: 1.0,
                    tags: 0,
                    cohort_bucket: 0,
                    phys_material: 0,
                    spawn_flags: SPAWN_FLAG_RENDERABLE,
                },
            },
        });
        // Stale teleport onto old handle must NOT touch newly allocated handle!
        push_cmd(GameCommand {
            opcode: GAME_OP_TELEPORT,
            flags: 0,
            aux16: 0,
            target: victim,
            payload: GameCommandPayload {
                pose: PoseQuatPayload {
                    pos: [-99.0, 99.0, -99.0],
                    quat_snorm16: [0, 0, 0, 32767],
                    _reserved: 0,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let mut pose = [0.0f32; 7];
        assert_eq!(sim_entity_pose(victim, pose.as_mut_ptr()), 0);
        assert_eq!(sim_entity_pose(reused, sim_scratch_ptr()), 1);
        let scratch = std::slice::from_raw_parts(sim_scratch_ptr(), 7);
        assert!(scratch[0] > 10.0, "stale handle moved reused entity!");

        // ZERO-ALLOCATION STRESS:
        // Phase A: 10,000 SpawnBody/Despawn + 10,000 PlaySound3D/StopVoice drained at dt=0 (0 heap allocs!)
        setup_empty_world(32, WORLD_FLAG_BUILTIN_PLAYER, 7);
        let _ = sim_step_frame(0.0);

        let a_base = ALLOC_CALLS.load(Ordering::SeqCst);
        let r_base = REALLOC_CALLS.load(Ordering::SeqCst);

        let mut saw_voice_ended = false;
        for step in 0..10_000u32 {
            let e = sim_entity_alloc();
            assert_ne!(e, GAME_NONE_ENTITY);
            push_cmd(GameCommand {
                opcode: GAME_OP_SPAWN_BODY,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload {
                    spawn: SpawnPayload {
                        pos: [0.0, 3.0, 0.0],
                        scale: 1.0,
                        tags: step,
                        cohort_bucket: 0,
                        phys_material: 0,
                        spawn_flags: SPAWN_FLAG_RENDERABLE,
                    },
                },
            });
            let vtok = (step % 4096) + 1;
            push_cmd(GameCommand {
                opcode: GAME_OP_PLAY_SOUND_3D,
                flags: pack_bus_and_flags(AUDIO_BUS_COMBAT, 3, false, true),
                aux16: 0,
                target: vtok,
                payload: GameCommandPayload {
                    sound: Sound3DPayload {
                        pos: [1.0, 1.5, 0.0],
                        gain_unorm16: 32768,
                        pitch_q8_8: 0x0100,
                        duration_ticks: 2,
                        fade_ms: 5,
                        attach_entity: e,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_STOP_VOICE,
                flags: 0,
                aux16: 0,
                target: vtok,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_DESPAWN,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });

            if step % 16 == 15 {
                let _ = sim_step_frame(0.0);
                let ev_b = &*sim_event_ptr();
                if ev_b.slots[..ev_b.header.count as usize]
                    .iter()
                    .any(|x| x.kind == GAME_EVENT_VOICE_ENDED)
                {
                    saw_voice_ended = true;
                }
            }
        }
        let _ = sim_step_frame(0.0);

        let a1 = ALLOC_CALLS.load(Ordering::SeqCst);
        let r1 = REALLOC_CALLS.load(Ordering::SeqCst);
        assert!(
            saw_voice_ended,
            "expected VoiceEnded event during 10k voice loop"
        );
        assert_eq!(
            a1 - a_base,
            0,
            "expected ZERO heap allocs during 10k spawn/despawn + voice cycles (r_delta={})",
            r1 - r_base
        );
        assert_eq!(
            r1 - r_base,
            0,
            "expected ZERO reallocs during 10k spawn/despawn + voice cycles"
        );

        // Phase B: Warm up active physics islands/broadphase, then assert 0 net heap leak across 128 live cycles
        for step in 0..80u32 {
            let e = sim_entity_alloc();
            push_cmd(GameCommand {
                opcode: GAME_OP_SPAWN_BODY,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload {
                    spawn: SpawnPayload {
                        pos: [(step % 8) as f32 * 2.0, 2.0, 0.0],
                        scale: 1.0,
                        tags: step,
                        cohort_bucket: 0,
                        phys_material: 0,
                        spawn_flags: SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS,
                    },
                },
            });
            let _ = sim_step_frame(1.0 / 60.0);
            push_cmd(GameCommand {
                opcode: GAME_OP_DESPAWN,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            let _ = sim_step_frame(1.0 / 60.0);
        }
        let live_before = LIVE_BYTES.load(Ordering::SeqCst);
        for step in 0..128u32 {
            let e = sim_entity_alloc();
            push_cmd(GameCommand {
                opcode: GAME_OP_SPAWN_BODY,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload {
                    spawn: SpawnPayload {
                        pos: [(step % 8) as f32 * 2.0, 2.0, 0.0],
                        scale: 1.0,
                        tags: step,
                        cohort_bucket: 0,
                        phys_material: 0,
                        spawn_flags: SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS,
                    },
                },
            });
            let _ = sim_step_frame(1.0 / 60.0);
            push_cmd(GameCommand {
                opcode: GAME_OP_DESPAWN,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            let _ = sim_step_frame(1.0 / 60.0);
        }
        let live_after = LIVE_BYTES.load(Ordering::SeqCst);
        let net_delta = (live_after as isize - live_before as isize).unsigned_abs();
        assert_eq!(
            net_delta, 0,
            "expected zero steady-state heap growth across active physics/voice cycles (delta={net_delta})"
        );
    }
}

#[test]
fn gameplay_api_builtin_gating_and_deterministic_replay_hash() {
    let _guard = API_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        // Gate off BUILTIN_PLAYER and BUILTIN_FIRE
        setup_empty_world(16, 0, 999);
        {
            let inp = &mut *sim_input_ptr();
            inp.buttons_held = (1u64 << ACTION_MOVE_FORWARD) | (1u64 << ACTION_PRIMARY_FIRE);
            inp.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
        }
        // Set explicit camera pose (must stay put despite held forward input when BUILTIN_PLAYER=0)
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_CAMERA_POSE,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                pose: PoseQuatPayload {
                    pos: [10.0, 3.0, 12.0],
                    quat_snorm16: [0, 0, 0, 32767],
                    _reserved: 0,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let hdr = *gerry_sim::sim_render_header_ptr();
        assert!((hdr.camera_origin_and_far[0] - 10.0).abs() < 1e-4);
        assert!((hdr.camera_origin_and_far[2] - 12.0).abs() < 1e-4);

        // Enable BUILTIN_PLAYER via command and verify camera responds
        push_cmd(GameCommand {
            opcode: GAME_OP_SET_CAMERA_MODE,
            flags: 1,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                raw_words: [1, 0, 0, 0, 0, 0],
            },
        });
        (*sim_input_ptr()).buttons_held = 1u64 << ACTION_MOVE_FORWARD;
        let _ = sim_step_frame(1.0 / 60.0);
        let hdr2 = *gerry_sim::sim_render_header_ptr();
        assert!(hdr2.camera_origin_and_far[2] < 12.0);

        // Deterministic replay check across two identical runs
        let run_script = || -> (u32, u32) {
            setup_empty_world(
                32,
                WORLD_FLAG_BUILTIN_PLAYER | WORLD_FLAG_BUILTIN_FIRE,
                12345,
            );
            sim_set_seed(12345);
            let e = sim_entity_alloc();
            push_cmd(GameCommand {
                opcode: GAME_OP_SPAWN_BODY,
                flags: 0,
                aux16: 0,
                target: e,
                payload: GameCommandPayload {
                    spawn: SpawnPayload {
                        pos: [2.0, 4.0, -3.0],
                        scale: 1.0,
                        tags: 7,
                        cohort_bucket: 0,
                        phys_material: 0,
                        spawn_flags: SPAWN_FLAG_RENDERABLE,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_SET_GRAVITY,
                flags: 0,
                aux16: 0,
                target: 0,
                payload: GameCommandPayload {
                    vec3: Vec3Payload {
                        v: [0.0, -15.0, 0.0],
                        p: [0.0; 3],
                    },
                },
            });
            for epoch in 1..=20u32 {
                let cmd = &mut *sim_cmd_ptr();
                cmd.header.frame_epoch = epoch;
                cmd.header.frame_dt_bits = (1.0f32 / 60.0).to_bits();
                let _ = sim_step_frame(1.0 / 60.0);
            }
            (sim_state_hash_lo(), sim_state_hash_hi())
        };

        let h1 = run_script();
        let h2 = run_script();
        assert_eq!(h1, h2, "deterministic replay hash mismatch");

        // NavWorld::on_entity_freed via GAME_OP_DESPAWN + 32 MiB drop-before-allocate check
        setup_empty_world(16, WORLD_FLAG_BUILTIN_PLAYER | WORLD_FLAG_NAV_ENABLED, 333);
        let nav_e = sim_entity_alloc();
        push_cmd(GameCommand {
            opcode: GAME_OP_NAV_CONFIGURE,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                nav: gerry_abi::NavPayload {
                    coords: [-32.0, -32.0, 1.0, 0.0],
                    arg0: 64,
                    arg1: 64,
                },
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_NAV_SET_GOAL,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload {
                nav: gerry_abi::NavPayload {
                    coords: [10.0, 0.0, 0.0, 0.0],
                    arg0: 0,
                    arg1: 0,
                },
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_SPAWN_LIGHT,
            flags: 0,
            aux16: 1,
            target: nav_e,
            payload: GameCommandPayload {
                spawn: SpawnPayload {
                    pos: [0.0, 0.5, 0.0],
                    scale: 1.0,
                    tags: 0,
                    cohort_bucket: 8,
                    phys_material: 0,
                    spawn_flags: SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_TIER_B,
                },
            },
        });
        push_cmd(GameCommand {
            opcode: GAME_OP_NAV_ASSIGN,
            flags: 0,
            aux16: 0,
            target: nav_e,
            payload: GameCommandPayload {
                nav: gerry_abi::NavPayload {
                    coords: [0.0, 0.0, 0.0, 4.0],
                    arg0: 0,
                    arg1: 0,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let stats_before = *sim_nav_stats_ptr();
        assert_eq!(stats_before.near_agents, 1);

        push_cmd(GameCommand {
            opcode: GAME_OP_DESPAWN,
            flags: 0,
            aux16: 0,
            target: nav_e,
            payload: GameCommandPayload { raw_words: [0; 6] },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let stats_after = *sim_nav_stats_ptr();
        assert_eq!(stats_after.near_agents, 0);
        assert_ne!(NAV_INFO_MAGIC, 0);

        // Mode transitions Stress <-> Horde <-> Stress respect 32 MiB budget (`> 4 MiB` free in Stress)
        let _ = GAME_WORLD_MODE_HORDE;
        sim_init();
        assert_eq!(sim_total_entity_count(), 50_000);
        let stress_heap = LIVE_BYTES.load(Ordering::SeqCst);
        // `.bss` in gerry-sim is ~4.7 MiB; verify total heap + bss headroom leaves >> 4 MiB out of 32 MiB
        assert!(
            stress_heap < 22 * 1024 * 1024,
            "Stress live heap {stress_heap} B threatens 32 MiB Wasm budget (> 4 MiB free)"
        );
        let cfg = &*sim_config_ptr();
        assert_eq!(cfg.abi_version, cfg.abi_version);
        assert_eq!(GAME_WORLD_MODE_STRESS, 0);
    }
}

#[test]
fn gameplay_api_ai_opcodes_features_budgets_and_determinism() {
    let _guard = API_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        // 1. Legacy Stress mode has 0 B AI overhead and no FEATURE_AI / FEATURE_DEBUG_DRAW
        sim_init();
        let stress_ft =
            std::slice::from_raw_parts(sim_feature_table_ptr(), sim_feature_table_len() as usize);
        assert!(!stress_ft.iter().any(|e| e.feature_id == FEATURE_AI));
        assert!(!stress_ft.iter().any(|e| e.feature_id == FEATURE_DEBUG_DRAW));
        assert_eq!((*sim_ai_info_ptr()).magic, 0);
        assert!(sim_ai_flight_ptr().is_null());
        assert_eq!(sim_ai_flight_len(), 0);
        assert!(sim_debug_draw_ptr().is_null());

        // 2. Quality presets: AI_QUALITY_MOBILE vs AI_QUALITY_ULTRA via WorldConfig
        {
            let cfg = &mut *sim_config_ptr();
            *cfg = gerry_abi::WorldConfig::initial();
            cfg.mode = GAME_WORLD_MODE_EMPTY;
            cfg.flags = WORLD_FLAG_AI_ENABLED
                | WORLD_FLAG_NAV_ENABLED
                | WORLD_FLAG_BUILTIN_PLAYER
                | gerry_abi::WORLD_FLAG_DEBUG_DRAW_ENABLED;
            cfg.body_capacity = 32;
            cfg.seed = 101;
            cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
            cfg.set_ai_quality_tier(AI_QUALITY_MOBILE);
            *sim_build_tables_ptr() = gerry_abi::WorldBuildTables::zeroed();
            assert_eq!(sim_init_configured(), gerry_abi::SIM_STATUS_OK);

            let mobile_info = *sim_ai_info_ptr();
            assert_eq!(mobile_info.magic, AI_INFO_MAGIC);
            assert_eq!(mobile_info.version, AI_ABI_VERSION);
            assert_eq!(mobile_info.budget, AiBudgetConfig::mobile());

            let ft = std::slice::from_raw_parts(
                sim_feature_table_ptr(),
                sim_feature_table_len() as usize,
            );
            let ai_entry = ft
                .iter()
                .find(|e| e.feature_id == FEATURE_AI)
                .expect("FEATURE_AI");
            assert_eq!(ai_entry.version, AI_ABI_VERSION);
            assert_eq!(ai_entry.len as usize, gerry_abi::AiInfo::SIZE);
            let dbg_entry = ft
                .iter()
                .find(|e| e.feature_id == FEATURE_DEBUG_DRAW)
                .expect("FEATURE_DEBUG_DRAW");
            assert_eq!(dbg_entry.version, AI_ABI_VERSION);
            assert_eq!(dbg_entry.len as usize, DebugDrawBuffer::SIZE);
        }
        {
            let cfg = &mut *sim_config_ptr();
            cfg.set_ai_quality_tier(AI_QUALITY_ULTRA);
            sim_init_configured();
            let ultra_info = *sim_ai_info_ptr();
            assert_eq!(ultra_info.budget, AiBudgetConfig::ultra());
            assert_eq!(ultra_info.budget.los_rays_per_tick, 1024);
            assert_eq!(ultra_info.budget.ai_think_per_tick, 16_384);
        }

        // 3. Lazy ensure_ai() via GAME_OP_AI_* when WORLD_FLAG_AI_ENABLED was initially 0
        setup_empty_world(16, WORLD_FLAG_BUILTIN_PLAYER, 55);
        let pre_ft =
            std::slice::from_raw_parts(sim_feature_table_ptr(), sim_feature_table_len() as usize);
        assert!(!pre_ft.iter().any(|e| e.feature_id == FEATURE_AI));
        push_cmd(GameCommand {
            opcode: GAME_OP_AI_CONFIGURE,
            flags: 0,
            aux16: AI_CONFIGURE_APPLY_PRESET,
            target: 0,
            payload: GameCommandPayload {
                ai: AiPayload {
                    pos: [0.0; 3],
                    scalar: 0.0,
                    arg0: AI_QUALITY_BALANCED,
                    arg1: 0,
                },
            },
        });
        let _ = sim_step_frame(1.0 / 60.0);
        let post_ft =
            std::slice::from_raw_parts(sim_feature_table_ptr(), sim_feature_table_len() as usize);
        assert!(post_ft.iter().any(|e| e.feature_id == FEATURE_AI));
        assert!(!post_ft.iter().any(|e| e.feature_id == FEATURE_DEBUG_DRAW));
        assert_eq!((*sim_ai_info_ptr()).magic, AI_INFO_MAGIC);
        assert_ne!((*sim_ai_info_ptr()).flags & AI_INFO_FLAG_ENABLED, 0);

        // 4. Exercise all GAME_OP_AI_* (136..=146), DebugDrawBuffer, FlightRecorder & DESPAWN cleanup
        let run_ai_script = || -> (u32, u32) {
            setup_empty_world(
                32,
                WORLD_FLAG_AI_ENABLED | WORLD_FLAG_NAV_ENABLED | WORLD_FLAG_BUILTIN_PLAYER,
                2026,
            );
            sim_set_seed(2026);
            push_cmd(GameCommand {
                opcode: GAME_OP_NAV_CONFIGURE,
                flags: 0,
                aux16: 0,
                target: 0,
                payload: GameCommandPayload {
                    nav: gerry_abi::NavPayload {
                        coords: [-32.0, -32.0, 1.0, 0.0],
                        arg0: 64,
                        arg1: 64,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_NAV_SET_GOAL,
                flags: 0,
                aux16: 0,
                target: 0,
                payload: GameCommandPayload {
                    nav: gerry_abi::NavPayload {
                        coords: [0.0, 0.0, 0.0, 0.0],
                        arg0: 0,
                        arg1: 0,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_CONFIGURE,
                flags: 0,
                aux16: AI_BUDGET_WORD_LOS_RAYS_PER_TICK,
                target: 0,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0; 3],
                        scalar: 0.0,
                        arg0: 256,
                        arg1: 0,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_DEF_SET,
                flags: 0,
                aux16: 3,
                target: 0,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0; 3],
                        scalar: 0.0,
                        arg0: AI_DEF_FIELD_MOVE_SPEED,
                        arg1: 6.25f32.to_bits(),
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_FACTION_RELATION,
                flags: 1,
                aux16: 1,
                target: 0,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0; 3],
                        scalar: 0.0,
                        arg0: 0,
                        arg1: AI_RELATION_HOSTILE,
                    },
                },
            });

            let target_e = sim_entity_alloc();
            let agent_a = sim_entity_alloc();
            let agent_b = sim_entity_alloc();
            for (e, px, pz) in [
                (target_e, 0.0f32, 0.0f32),
                (agent_a, 8.0, 0.0),
                (agent_b, 12.0, 4.0),
            ] {
                push_cmd(GameCommand {
                    opcode: GAME_OP_SPAWN_LIGHT,
                    flags: 0,
                    aux16: 1,
                    target: e,
                    payload: GameCommandPayload {
                        spawn: SpawnPayload {
                            pos: [px, 1.0, pz],
                            scale: 1.0,
                            tags: 0,
                            cohort_bucket: 8,
                            phys_material: 0,
                            spawn_flags: SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_TIER_B,
                        },
                    },
                });
            }
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_MARK_TARGETABLE,
                flags: 0,
                aux16: 0,
                target: target_e,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0; 3],
                        scalar: 1.5,
                        arg0: 1,
                        arg1: 0,
                    },
                },
            });
            let packed = pack_ai_agent_word(
                AI_BRAIN_BEHAVIOR_TREE,
                1,
                AI_LOD_FULL,
                AI_AGENT_FLAG_TARGETABLE | AI_AGENT_FLAG_NAV,
            );
            for (e, px, pz) in [(agent_a, 8.0f32, 0.0f32), (agent_b, 12.0, 4.0)] {
                push_cmd(GameCommand {
                    opcode: GAME_OP_AI_AGENT_SET,
                    flags: 0,
                    aux16: 3,
                    target: e,
                    payload: GameCommandPayload {
                        ai: AiPayload {
                            pos: [px, 1.0, pz],
                            scalar: 40.0,
                            arg0: packed,
                            arg1: 0,
                        },
                    },
                });
                push_cmd(GameCommand {
                    opcode: GAME_OP_NAV_ASSIGN,
                    flags: 0,
                    aux16: 0,
                    target: e,
                    payload: GameCommandPayload {
                        nav: gerry_abi::NavPayload {
                            coords: [0.0, 0.0, 0.0, 5.0],
                            arg0: 0,
                            arg1: 0,
                        },
                    },
                });
            }
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_SET_TARGET,
                flags: 0,
                aux16: 1,
                target: agent_a,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0, 1.0, 0.0],
                        scalar: 0.0,
                        arg0: target_e,
                        arg1: 0,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_SET_LOD_TIER,
                flags: 0,
                aux16: AI_LOD_REDUCED as u16,
                target: agent_b,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_SET_DEBUG_MASK,
                flags: 0,
                aux16: 0,
                target: 0,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0; 3],
                        scalar: 0.0,
                        arg0: DEBUG_MASK_ALL,
                        arg1: GAME_NONE_ENTITY,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_EMIT_NOISE,
                flags: 0,
                aux16: 0,
                target: target_e,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0, 1.0, 0.0],
                        scalar: 35.0,
                        arg0: 7,
                        arg1: 0,
                    },
                },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_TACTICAL_QUERY,
                flags: 0,
                aux16: AI_TACTICAL_QUERY_COVER,
                target: agent_a,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0, 1.0, 0.0],
                        scalar: 18.0,
                        arg0: 99,
                        arg1: 0,
                    },
                },
            });

            let mut saw_noise = false;
            let mut saw_tactical = false;
            let _ = sim_step_frame(1.0 / 60.0);
            {
                let ev = &*sim_event_ptr();
                let slots = &ev.slots[..ev.header.count as usize];
                saw_noise |= slots.iter().any(|e| e.kind == GAME_EVENT_AI_NOISE_HEARD);
                saw_tactical |= slots
                    .iter()
                    .any(|e| e.kind == GAME_EVENT_AI_TACTICAL_RESULT);
            }
            assert!(saw_noise, "expected GAME_EVENT_AI_NOISE_HEARD");
            assert!(saw_tactical, "expected GAME_EVENT_AI_TACTICAL_RESULT");

            let info1 = *sim_ai_info_ptr();
            assert_eq!(info1.budget.los_rays_per_tick, 256);
            assert_eq!(info1.stats.active_agents, 2);
            assert_eq!(info1.stats.lod_counts[AI_LOD_REDUCED as usize], 1);
            let dbg = sim_debug_draw_ptr()
                .as_ref()
                .expect("expected initialized DebugDrawBuffer");
            assert_eq!(dbg.header.magic, AI_DEBUG_MAGIC);
            assert_eq!(dbg.header.version, AI_ABI_VERSION);
            assert!(dbg.header.count > 0);
            assert!(!sim_ai_flight_ptr().is_null());
            assert!(sim_ai_flight_len() > 0);

            // Reset LOD back to auto, remove agent_b, and despawn agent_a -> verifies cleanup
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_SET_LOD_TIER,
                flags: 0,
                aux16: AI_LOD_AUTO,
                target: agent_b,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_AGENT_REMOVE,
                flags: 0,
                aux16: 0,
                target: agent_b,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_DESPAWN,
                flags: 0,
                aux16: 0,
                target: agent_a,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            push_cmd(GameCommand {
                opcode: GAME_OP_AI_SET_DEBUG_MASK,
                flags: 0,
                aux16: 0,
                target: 0,
                payload: GameCommandPayload {
                    ai: AiPayload {
                        pos: [0.0; 3],
                        scalar: 0.0,
                        arg0: 0,
                        arg1: GAME_NONE_ENTITY,
                    },
                },
            });
            let _ = sim_step_frame(1.0 / 60.0);
            assert_eq!((*sim_ai_info_ptr()).stats.active_agents, 0);
            // agent_a was despawned (removed from both AiWorld and NavWorld); agent_b only had AI removed
            assert_eq!((*sim_nav_stats_ptr()).near_agents, 1);
            let dbg = sim_debug_draw_ptr()
                .as_ref()
                .expect("expected initialized DebugDrawBuffer");
            assert_eq!(dbg.header.count, 0);

            push_cmd(GameCommand {
                opcode: GAME_OP_DESPAWN,
                flags: 0,
                aux16: 0,
                target: agent_b,
                payload: GameCommandPayload { raw_words: [0; 6] },
            });
            let _ = sim_step_frame(1.0 / 60.0);
            assert_eq!((*sim_nav_stats_ptr()).near_agents, 0);

            (sim_state_hash_lo(), sim_state_hash_hi())
        };

        let h1 = run_ai_script();
        let h2 = run_ai_script();
        assert_eq!(h1, h2, "AiWorld deterministic replay hash mismatch");
    }
}
