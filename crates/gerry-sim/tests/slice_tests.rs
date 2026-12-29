//! Vertical Slice `"THE VAULT DOOR"` Verification Suite (`slice_tests`, `dim3` only):
//! 1. M0 Acoustic Doorway Test (`occ(closed) >= 0.85`, `occ(open) <= 0.15` for `>= 3` reveal emitters, `rays <= 200`/tick)
//! 2. 10,000 Simultaneous Projectile Stress Test (`bullets_alive >= 9_000`) & 6m Pulse bullet cancel
//! 3. 10,800-tick Deterministic Win Replay (`slice_replay_golden`)

#[cfg(all(feature = "dim3", feature = "vertical-slice"))]
mod slice_dim3_tests {
    use gerry_abi::{
        GameCommand, GameCommandPayload, ACTION_ABILITY_1, ACTION_ABILITY_2, ACTION_MOVE_BACKWARD,
        ACTION_MOVE_FORWARD, ACTION_MOVE_LEFT, ACTION_MOVE_RIGHT, ACTION_PRIMARY_FIRE,
        ACTION_SPRINT, GAME_CMD_MAGIC, GAME_EVENT_SLICE_DOOR_OPEN, GAME_EVENT_SLICE_WIN,
        GAME_OP_SLICE_BREACH_DOOR, GAME_WORLD_MODE_SLICE, GERRY_ABI_VERSION, INPUT_FIXED_SCALE,
        SLICE_FLAG_DOOR_OPEN, SLICE_PHASE_WIN, SLICE_STATE_MAGIC, WORLD_FLAG_BUILTIN_PLAYER,
    };
    use gerry_sim::physics::PhysicsBackend;
    use gerry_sim::slice::level::{SLICE_BOSS_DAIS_POS, SLICE_REVEAL_EMITTER_POS};
    use gerry_sim::slice::SLICE_REVEAL_VOICE_TOKENS;
    use gerry_sim::static_scene::StaticScene;
    use gerry_sim::{
        sim_build_tables_ptr, sim_cmd_ptr, sim_config_ptr, sim_event_ptr, sim_init_configured,
        sim_input_ptr, sim_last_acoustic_rays_cast, sim_slice_restart, sim_slice_state_ptr,
        sim_state_hash_hi, sim_state_hash_lo, sim_step_frame, sim_step_ticks,
    };
    use std::sync::Mutex;

    static SLICE_TEST_LOCK: Mutex<()> = Mutex::new(());

    unsafe fn init_slice_with(difficulty: u32, seed: u32) {
        let cfg = &mut *sim_config_ptr();
        *cfg = gerry_abi::WorldConfig::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = GAME_WORLD_MODE_SLICE;
        cfg.flags = WORLD_FLAG_BUILTIN_PLAYER;
        cfg.difficulty = difficulty;
        cfg.seed = seed;
        cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
        *sim_build_tables_ptr() = gerry_abi::WorldBuildTables::zeroed();
        sim_init_configured();
    }

    unsafe fn push_breach_cmd() {
        let cmd = &mut *sim_cmd_ptr();
        cmd.header.magic = GAME_CMD_MAGIC;
        cmd.header.abi_version = GERRY_ABI_VERSION;
        cmd.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
        cmd.slots[0] = GameCommand {
            opcode: GAME_OP_SLICE_BREACH_DOOR,
            flags: 0,
            aux16: 0,
            target: 0,
            payload: GameCommandPayload { raw_words: [0; 6] },
        };
        cmd.header.count = 1;
    }

    #[test]
    fn slice_m0_door_occlusion_and_ray_budget() {
        let _guard = SLICE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        unsafe {
            init_slice_with(1, 777);
            let st0 = *sim_slice_state_ptr();
            assert_eq!(st0.magic, SLICE_STATE_MAGIC);
            assert_eq!(st0.flags & SLICE_FLAG_DOOR_OPEN, 0);

            // Walk player smoothly from Hall A (`[-8, 36]`) into Corridor B facing Door D (`[-2.5, -3.0]`)
            let inp = &mut *sim_input_ptr();
            // First face East (`-PI/2` => +X) and walk 6m (`x: -8 -> -2`)
            let turn_east_px = (std::f32::consts::FRAC_PI_2 / 0.0022) * INPUT_FIXED_SCALE;
            inp.mouse_dx_accum = turn_east_px as i32;
            inp.buttons_held = (1u64 << ACTION_MOVE_FORWARD) | (1u64 << ACTION_SPRINT);
            let _ = sim_step_ticks(40);
            // Turn back North (`-Z`, `yaw = 0`) and walk `39m` down Corridor B to `z ~ -3.0`
            inp.mouse_dx_accum = -(turn_east_px as i32);
            let _ = sim_step_ticks(240);
            // Turn East facing closed Door D directly (`+X`)
            inp.mouse_dx_accum = turn_east_px as i32;
            inp.buttons_held = 0;
            let _ = sim_step_ticks(10);

            let cam = (*gerry_sim::sim_render_header_ptr()).camera_origin_and_far;
            let _ = cam;
            // Verify acoustics occlusion while Door D is CLOSED using the unified Slice StaticScene BVH
            let scene = gerry_sim::slice::level::build_slice_static_scene();
            let mut phys = gerry_sim::physics::DefaultPhysicsBackend::new();
            phys.init_static_scene(&scene);
            let listener = glam::Vec3::new(-3.0, 1.6, -3.0);

            let mut closed_occ_ok = 0u32;
            for &pos in &SLICE_REVEAL_EMITTER_POS {
                let probe = gerry_sim::acoustics::probe_5ray_cross_aperture(
                    &phys,
                    listener,
                    glam::Vec3::from_array(pos),
                );
                if probe.occlusion >= 0.85 {
                    closed_occ_ok += 1;
                }
                assert!(
                    probe.occlusion >= 0.85,
                    "closed door reveal emitter at {pos:?} had occlusion {}, expected >= 0.85",
                    probe.occlusion
                );
            }
            assert_eq!(closed_occ_ok, 4);
            assert!(
                sim_last_acoustic_rays_cast() <= 200,
                "acoustic tick rays {} exceeded 200 cap",
                sim_last_acoustic_rays_cast()
            );

            // Trigger 50-tick Door D breach and verify M0 open drop `occ <= 0.15` + event emission
            push_breach_cmd();
            let _ = sim_step_frame(1.0 / 60.0);
            let _ = sim_step_ticks(60);

            let st_open = *sim_slice_state_ptr();
            assert_ne!(
                st_open.flags & SLICE_FLAG_DOOR_OPEN,
                0,
                "Door D should be open after 50-tick slide"
            );
            assert!((st_open.door_progress - 1.0).abs() < 1e-4);

            // Re-verify live acoustic scheduler + StaticScene doorway opening `occ(open) <= 0.15`
            phys.set_static_group_enabled(gerry_sim::slice::level::SLICE_DOOR_GROUP_ID, false, 0);
            let mut sched = gerry_sim::acoustics::AcousticScheduler::new();
            let mut outbox =
                [gerry_abi::AudioCommandPacket::nop(); gerry_abi::AUDIO_WASM_INBOX_CAPACITY];
            let aosoa = gerry_sim::aosoa::AoSoAWorld::boxed_initialized();
            for (i, &pos) in SLICE_REVEAL_EMITTER_POS.iter().enumerate() {
                sched.register_voice(
                    SLICE_REVEAL_VOICE_TOKENS[i],
                    4,
                    gerry_abi::AUDIO_BUS_COMBAT,
                    5,
                    u32::MAX,
                    pos,
                    0.85,
                    0x0100,
                    0,
                    0,
                    0,
                    &phys,
                    listener,
                    &mut outbox,
                );
            }
            sched.step_60hz_acoustics_tick(1, listener, &phys, &aosoa, &mut outbox);
            let open_revealed = SLICE_REVEAL_VOICE_TOKENS
                .iter()
                .filter(|&&tok| {
                    sched
                        .cached_occlusion_for_token(tok)
                        .is_some_and(|o| o <= 0.15)
                })
                .count();
            assert!(
                open_revealed >= 3,
                "expected >= 3 reveal emitters with occ <= 0.15 when open, got {open_revealed}"
            );
            assert!(sched.last_tick_rays_cast() <= 200);
            let _ = StaticScene::empty();
        }
    }

    #[test]
    fn slice_stress_10k_bullets_and_pulse_cancel() {
        let _guard = SLICE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        unsafe {
            init_slice_with(2, 9001); // Difficulty 2 = Stress (10,000 cap)

            // Walk player down Corridor B up to Door D (`[-2, 1.6, -3]`), breach Door D, then enter Arena C
            let inp = &mut *sim_input_ptr();
            let turn_east_px = (std::f32::consts::FRAC_PI_2 / 0.0022) * INPUT_FIXED_SCALE;
            inp.mouse_dx_accum = turn_east_px as i32;
            inp.buttons_held = (1u64 << ACTION_MOVE_FORWARD) | (1u64 << ACTION_SPRINT);
            let _ = sim_step_ticks(38); // x: -8 -> -2
            inp.mouse_dx_accum = -(turn_east_px as i32);
            let _ = sim_step_ticks(240); // z: 36 -> -3

            // Breach door & wait 60 ticks facing +X
            push_breach_cmd();
            inp.mouse_dx_accum = turn_east_px as i32;
            inp.buttons_held = 0;
            let _ = sim_step_ticks(65);
            assert_ne!((*sim_slice_state_ptr()).flags & SLICE_FLAG_DOOR_OPEN, 0);

            // Walk straight East through open Door D into Arena C (`x ~ 13.0, z ~ -3.0`)
            inp.buttons_held = (1u64 << ACTION_MOVE_FORWARD) | (1u64 << ACTION_SPRINT);
            let _ = sim_step_ticks(100);
            inp.buttons_held = 0;

            let mut peak_bullets = 0u32;
            for _ in 0..320 {
                let _ = sim_step_ticks(1);
                let st = *sim_slice_state_ptr();
                if st.bullets_alive > peak_bullets {
                    peak_bullets = st.bullets_alive;
                }
                if peak_bullets >= 9_500 {
                    break;
                }
            }
            assert!(
                peak_bullets >= 9_000,
                "expected Stress preset peak bullets >= 9,000, got {peak_bullets}"
            );

            // Fire 6m Pulse bullet-cancel (`ACTION_ABILITY_1`) inside dense bullet curtain
            let score_before = (*sim_slice_state_ptr()).score;
            inp.buttons_pressed_latch = 1u64 << ACTION_ABILITY_1;
            let _ = sim_step_ticks(2);
            let score_after = (*sim_slice_state_ptr()).score;
            assert!(
                score_after > score_before,
                "expected Pulse bullet-cancel to award score ({score_before} -> {score_after})"
            );
        }
    }

    #[test]
    fn slice_replay_golden_10800_tick_deterministic_win() {
        let _guard = SLICE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        #[derive(Copy, Clone)]
        struct InputStep {
            held: u64,
            latch: u64,
            dx: i32,
            dy: i32,
            ticks: u32,
        }

        let wrap_pi = |a: f32| -> f32 {
            let mut r = a.rem_euclid(std::f32::consts::TAU);
            if r > std::f32::consts::PI {
                r -= std::f32::consts::TAU;
            }
            r
        };

        unsafe {
            // RUN 1: Live player-bot recording exact InputFrameState tape through WIN <= 10,800 ticks
            init_slice_with(1, 2026);
            let mut tape: Vec<InputStep> = Vec::new();
            let mut cur_yaw = 0.0f32;
            let mut cur_pitch = 0.0f32;

            let apply_step = |step: InputStep, inp: &mut gerry_abi::InputFrameState| {
                inp.buttons_held = step.held;
                inp.buttons_pressed_latch = step.latch;
                inp.mouse_dx_accum = step.dx;
                inp.mouse_dy_accum = step.dy;
                let _ = sim_step_ticks(step.ticks);
            };

            let q_east = ((std::f32::consts::FRAC_PI_2 / 0.0022) * INPUT_FIXED_SCALE) as i32;
            {
                let inp = &mut *sim_input_ptr();
                // 1. Walk East from [-8, 36] -> [-2, 36] then North down Corridor B -> [-2, -3]
                let s1 = InputStep {
                    held: (1u64 << ACTION_MOVE_FORWARD) | (1u64 << ACTION_SPRINT),
                    latch: 0,
                    dx: q_east,
                    dy: 0,
                    ticks: 38,
                };
                cur_yaw = wrap_pi(cur_yaw - (s1.dx as f32 / INPUT_FIXED_SCALE) * 0.0022);
                apply_step(s1, inp);
                tape.push(s1);

                let s2 = InputStep {
                    held: (1u64 << ACTION_MOVE_FORWARD) | (1u64 << ACTION_SPRINT),
                    latch: 0,
                    dx: -q_east,
                    dy: 0,
                    ticks: 247,
                };
                cur_yaw = wrap_pi(cur_yaw - (s2.dx as f32 / INPUT_FIXED_SCALE) * 0.0022);
                apply_step(s2, inp);
                tape.push(s2);

                // 2. Breach Door D facing +X and slide wait 60 ticks
                push_breach_cmd();
                let s3 = InputStep {
                    held: 0,
                    latch: 0,
                    dx: q_east,
                    dy: 0,
                    ticks: 60,
                };
                cur_yaw = wrap_pi(cur_yaw - (s3.dx as f32 / INPUT_FIXED_SCALE) * 0.0022);
                apply_step(s3, inp);
                tape.push(s3);
            }
            assert_ne!((*sim_slice_state_ptr()).flags & SLICE_FLAG_DOOR_OPEN, 0);

            // 3. Enter Arena C (`+X`) straight through center of Door D (`z ~ -3.0` -> `x ~ 9.5`)
            {
                let inp = &mut *sim_input_ptr();
                let s4 = InputStep {
                    held: (1u64 << ACTION_MOVE_FORWARD) | (1u64 << ACTION_SPRINT),
                    latch: 0,
                    dx: 0,
                    dy: 0,
                    ticks: 65,
                };
                apply_step(s4, inp);
                tape.push(s4);
            }

            let mut won1 = false;
            let mut saw_win1 = false;
            for step in 0..2580u32 {
                let st = *sim_slice_state_ptr();
                if st.phase == SLICE_PHASE_WIN {
                    won1 = true;
                    break;
                }
                let Some((ppos, tgt_opt)) = gerry_sim::slice_debug_player_and_target() else {
                    break;
                };

                let (dx_q, dy_q) = if let Some(tgt) = tgt_opt {
                    let dx = tgt[0] - ppos[0];
                    let dz = tgt[2] - ppos[2];
                    let dy = tgt[1] - ppos[1];
                    let horiz = (dx * dx + dz * dz).sqrt().max(1e-3);
                    let want_yaw = f32::atan2(-dx, -dz);
                    let want_pitch = f32::atan2(dy, horiz).clamp(-1.2, 1.2);
                    let dyaw = wrap_pi(want_yaw - cur_yaw);
                    let dpitch = want_pitch - cur_pitch;
                    let qx = (-(dyaw / 0.0022) * INPUT_FIXED_SCALE).round() as i32;
                    let qy = (-(dpitch / 0.0022) * INPUT_FIXED_SCALE).round() as i32;
                    cur_yaw = wrap_pi(cur_yaw - (qx as f32 / INPUT_FIXED_SCALE) * 0.0022);
                    cur_pitch =
                        (cur_pitch - (qy as f32 / INPUT_FIXED_SCALE) * 0.0022).clamp(-1.5, 1.5);
                    (qx, qy)
                } else {
                    (0, 0)
                };

                // Active sprint kiting along open center-west Arena C (`x in [6..10], z in [-7..1]`)
                let mut held = (1u64 << ACTION_PRIMARY_FIRE) | (1u64 << ACTION_SPRINT);
                let dist_xz = if let Some(tgt) = tgt_opt {
                    let dx = tgt[0] - ppos[0];
                    let dz = tgt[2] - ppos[2];
                    (dx * dx + dz * dz).sqrt()
                } else {
                    10.0
                };
                if dist_xz < 7.5 || ppos[0] > 9.5 {
                    held |= 1u64 << ACTION_MOVE_BACKWARD;
                } else if ppos[0] < 6.0 {
                    held |= 1u64 << ACTION_MOVE_FORWARD;
                }
                if ppos[2] < -7.0 {
                    held |= 1u64 << ACTION_MOVE_RIGHT;
                } else if ppos[2] > 1.0 || ((step / 20) & 1 == 0) {
                    held |= 1u64 << ACTION_MOVE_LEFT;
                } else {
                    held |= 1u64 << ACTION_MOVE_RIGHT;
                }
                let mut latch = 0u64;
                if st.pulse_cd_s <= 0.01 && st.bullets_alive > 0 {
                    latch |= 1u64 << ACTION_ABILITY_1;
                }
                if st.dash_cd_s <= 0.01 && st.bullets_alive > 10 {
                    latch |= 1u64 << ACTION_ABILITY_2;
                }

                let istep = InputStep {
                    held,
                    latch,
                    dx: dx_q,
                    dy: dy_q,
                    ticks: 4,
                };
                apply_step(istep, &mut *sim_input_ptr());
                tape.push(istep);

                let ev = &*sim_event_ptr();
                if ev.slots[..ev.header.count as usize]
                    .iter()
                    .any(|e| e.kind == GAME_EVENT_SLICE_WIN)
                {
                    saw_win1 = true;
                }
                let _ = SLICE_BOSS_DAIS_POS;
                let _ = GAME_EVENT_SLICE_DOOR_OPEN;
            }

            let st1 = *sim_slice_state_ptr();
            assert!(
                won1,
                "bot did not reach WIN within 10,800 ticks (tick={}, phase={}, boss_hp={}, enemies={})",
                st1.tick, st1.phase, st1.boss_hp, st1.enemies_alive
            );
            assert!(st1.tick <= 10_800, "WIN tick {} exceeded 10,800", st1.tick);
            let h1 = (sim_state_hash_lo(), sim_state_hash_hi());

            // RUN 2: Blind exact replay after sim_slice_restart() using ONLY recorded InputStep tape!
            sim_slice_restart();
            let mut saw_win2 = false;
            for (idx, &istep) in tape.iter().enumerate() {
                if idx == 2 {
                    push_breach_cmd();
                }
                apply_step(istep, &mut *sim_input_ptr());
                let ev = &*sim_event_ptr();
                if ev.slots[..ev.header.count as usize]
                    .iter()
                    .any(|e| e.kind == GAME_EVENT_SLICE_WIN)
                {
                    saw_win2 = true;
                }
            }
            let st2 = *sim_slice_state_ptr();
            let h2 = (sim_state_hash_lo(), sim_state_hash_hi());
            assert!(
                saw_win1 && saw_win2,
                "expected GAME_EVENT_SLICE_WIN on both replays"
            );
            assert_eq!(h1, h2, "slice_replay_golden checksum diverged!");
            assert_eq!(
                st1, st2,
                "SliceStateHeader diverged across identical replay"
            );
        }
    }
}
