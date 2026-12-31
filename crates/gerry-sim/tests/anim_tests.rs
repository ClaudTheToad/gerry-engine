//! VAT Crowd + Hero Skinning Animation Tests (`anim_tests`).

use gerry_abi::{
    AiBudgetConfig, AudioCommandPacket, DynamicShapeSpec, GameCommand, GameCommandBuffer,
    GameCommandPayload, GameEventBuffer, RenderAnimHeader, RenderBucketDescriptor,
    RenderInstanceRecord, WorldConfig, AUDIO_WASM_INBOX_CAPACITY, GAME_CMD_MAGIC,
    GAME_EVENT_ANIM_CLIP_MARKER, GAME_MAX_COHORTS, GAME_MAX_DYNAMIC_SHAPES, GAME_WORLD_MODE_HORDE,
    GERRY_ABI_VERSION, RENDER_ANIM_MAGIC, RENDER_HERO_MAX_COUNT, RENDER_HERO_TABLE_MAGIC,
    RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES,
};
use gerry_sim::acoustics::AcousticScheduler;
use gerry_sim::anim::{
    encode_clip_phase, AnimWorld, ANIM_FLAG_FINISHED, ANIM_FLAG_FX_ONLY, ANIM_FLAG_HERO,
    ANIM_FLAG_LOOP, ANIM_FLAG_PLAYING, HORDE_MAX_CROWD, VAT_MAX_PHASE_F32,
};
use gerry_sim::aosoa::AoSoAWorld;
use gerry_sim::arena::FrameBumpArena;
use gerry_sim::commands::{drain_and_apply_commands, GAME_OP_SET_ANIM_CLIP};
use gerry_sim::physics::DefaultPhysicsBackend;
use gerry_sim::simd_kernels::{
    cull_and_compact_visible_instances_with_anim, step_anim_phase_simd, FrustumPlanes,
};
use gerry_sim::world_sim::PlayerCameraState;
use gerry_sim::{
    sim_anim_header_ptr, sim_build_tables_ptr, sim_cmd_ptr, sim_config_ptr, sim_hero_table_ptr,
    sim_init_configured, sim_state_hash_hi, sim_state_hash_lo, sim_step_frame,
    sim_total_entity_count,
};
use std::sync::Mutex;

static ANIM_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn anim_phase_wrap_clip255_clamp_and_oneshot_event() {
    let mut anim = AnimWorld::boxed_initialized(0, 8, 6);
    let mut events = GameEventBuffer::zeroed();

    // Entity 0: looping near 1.0 -> wraps cleanly modulo 1.0
    anim.set_entity_clip(
        0,
        3,
        0,
        0.96,
        3.0,
        0.0,
        12.0,
        ANIM_FLAG_PLAYING | ANIM_FLAG_LOOP,
        0,
    );
    // Entity 1: non-looping -> clamps to VAT_MAX_PHASE_F32 and emits ClipFinished ONCE
    anim.set_entity_clip(1, 255, 0, 0.98, 2.0, 0.0, 5.0, ANIM_FLAG_PLAYING, 0);

    step_anim_phase_simd(&mut anim, 1.0 / 60.0, 1, Some(&mut events));
    let p0 = anim.chunks[0].phase_curr[0];
    let p1 = anim.chunks[0].phase_curr[1];
    assert!(
        (0.0..=VAT_MAX_PHASE_F32).contains(&p0) && p0 < 0.10,
        "looping phase should wrap cleanly: got {p0}"
    );
    assert!(
        (p1 - VAT_MAX_PHASE_F32).abs() < 1e-6,
        "non-looping phase should clamp to VAT_MAX_PHASE_F32"
    );
    assert_ne!(anim.chunks[0].flags[1] & ANIM_FLAG_FINISHED, 0);
    assert_eq!(events.header.count, 1);
    assert_eq!(events.slots[0].kind, GAME_EVENT_ANIM_CLIP_MARKER);
    assert_eq!(events.slots[0].flags, 1);
    assert_eq!(events.slots[0].aux16, 255);

    // Clip 255 + max phase IEEE-754 floor invariant
    let enc255 = encode_clip_phase(255, 1.0);
    assert_eq!(enc255.floor(), 255.0);
    assert!((255.0..256.0).contains(&enc255));

    // Second step should NOT emit duplicate ClipFinished
    events.header.count = 0;
    step_anim_phase_simd(&mut anim, 1.0 / 60.0, 2, Some(&mut events));
    assert_eq!(events.header.count, 0);
}

#[test]
fn horde_40k_pass2_scatter_hero_exclusion_and_golden_hash() {
    let _guard = ANIM_TEST_LOCK.lock().unwrap();

    let run_horde = || -> (u32, u32, u32, u32) {
        unsafe {
            let cfg = &mut *sim_config_ptr();
            *cfg = WorldConfig::zeroed();
            cfg.abi_version = GERRY_ABI_VERSION;
            cfg.mode = GAME_WORLD_MODE_HORDE;
            cfg.body_capacity = 128;
            cfg.light_capacity = HORDE_MAX_CROWD;
            cfg.anim_cohort_first = 8;
            cfg.anim_cohort_count = 6;
            cfg.anim_chunk_base = 32;
            cfg.seed = 2026;
            cfg.camera_pos = [0.0, 8.0, -8.0];
            cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
            *sim_build_tables_ptr() = gerry_abi::WorldBuildTables::zeroed();

            sim_init_configured();
            assert_eq!(sim_total_entity_count(), HORDE_MAX_CROWD);

            // Override an entity clip via GAME_OP_SET_ANIM_CLIP
            let cmd = &mut *sim_cmd_ptr();
            cmd.header.magic = GAME_CMD_MAGIC;
            cmd.header.abi_version = GERRY_ABI_VERSION;
            cmd.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
            cmd.slots[0] = GameCommand {
                opcode: GAME_OP_SET_ANIM_CLIP,
                flags: ANIM_FLAG_LOOP,
                aux16: 4,
                target: 200,
                payload: GameCommandPayload {
                    raw_words: [1.5f32.to_bits(), 0.25f32.to_bits(), 7, 0, 0, 0],
                },
            };
            cmd.header.count = 1;

            for _ in 0..5 {
                let _ = sim_step_frame(1.0 / 60.0);
            }

            let anim_hdr = *sim_anim_header_ptr();
            assert_eq!(anim_hdr.magic, RENDER_ANIM_MAGIC);
            assert!(
                anim_hdr.anim_instance_count > 0 && anim_hdr.anim_instance_count <= HORDE_MAX_CROWD
            );

            let hero_tbl = &*sim_hero_table_ptr();
            assert_eq!(hero_tbl.magic, RENDER_HERO_TABLE_MAGIC);
            assert!(hero_tbl.count > 0 && (hero_tbl.count as usize) <= RENDER_HERO_MAX_COUNT);
            assert_eq!(anim_hdr.hero_count, hero_tbl.count);

            // Verify hero distances are sorted monotonically ascending from camera
            let cam = cfg.camera_pos;
            let mut prev_d2 = -1.0f32;
            for hero in &hero_tbl.heroes[..hero_tbl.count as usize] {
                let p = hero.pos_scale;
                let dx = p[0] - cam[0];
                let dy = p[1] - cam[1];
                let dz = p[2] - cam[2];
                let d2 = dx * dx + dy * dy + dz * dz;
                assert!(
                    d2 >= prev_d2 - 1e-4,
                    "hero table must be sorted nearest-first"
                );
                prev_d2 = d2;
                let clip_floor = hero.anim.clip_phase_a.floor();
                assert!((0.0..=255.0).contains(&clip_floor));
            }

            (
                sim_state_hash_lo(),
                sim_state_hash_hi(),
                anim_hdr.anim_instance_count,
                hero_tbl.count,
            )
        }
    };

    let r1 = run_horde();
    let r2 = run_horde();
    assert_eq!(
        r1, r2,
        "Horde simulation golden hash must match deterministically"
    );
}

#[test]
fn pass2_scatter_parity_and_hero_vat_exclusion_exact() {
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut anim = AnimWorld::boxed_initialized(0, 8, 6);
    let mut anim_hdr = RenderAnimHeader::zeroed();
    let mut out_inst = vec![RenderInstanceRecord::identity(); RENDER_MAX_INSTANCES];
    let mut out_bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];

    // Spawn 1 non-animated prop in bucket 0 (`pos=[0, 0, -10]`), plus 6 animated crowd entities
    // in bucket 8 (`pos=[i, 0, -12..-20]`), where entities 1 and 2 are hero-eligible.
    aosoa.spawn_entity_at(
        0,
        [0.0, 0.0, -10.0],
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        true,
    );
    for e in 1..=6u32 {
        let is_hero = e <= 2;
        let z = -10.0 - (e as f32) * 3.0;
        aosoa.spawn_entity_at(
            e,
            [e as f32, 0.0, z],
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            8,
            true,
        );
        aosoa.mask_lod_crowd.insert(e);
        anim.set_entity_clip(
            e,
            (10 + e) as u8,
            0,
            0.125 * (e as f32),
            1.0,
            0.0,
            (e * 11) as f32,
            ANIM_FLAG_PLAYING | ANIM_FLAG_LOOP | if is_hero { ANIM_FLAG_HERO } else { 0 },
            (e & 1) as u8,
        );
    }

    let frustum = FrustumPlanes::from_camera(
        glam::Vec3::ZERO,
        glam::Quat::IDENTITY,
        65.0f32.to_radians(),
        16.0 / 9.0,
        0.1,
        200.0,
        0.0,
    );

    let out_arr: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES] =
        out_inst.as_mut_slice().try_into().unwrap();
    let (vis_total, bkt_count) = cull_and_compact_visible_instances_with_anim(
        &aosoa,
        &frustum,
        0.0,
        [0.0; 3],
        &mut arena,
        out_arr,
        &mut out_bkt,
        Some(&mut anim),
        Some(&mut anim_hdr),
        None,
    );

    // 1 prop + 4 non-hero LOD crowd = 5 VAT instances (`entities 1 & 2` excluded into RenderHeroTable!)
    assert_eq!(vis_total, 5);
    assert!(bkt_count >= 2);
    assert_eq!(anim.hero_table.count, 2);
    assert_eq!(anim.hero_table.heroes[0].entity_id, 1);
    assert_eq!(anim.hero_table.heroes[1].entity_id, 2);
    assert_eq!(anim_hdr.anim_first_instance, 1);
    assert_eq!(anim_hdr.anim_instance_count, 4);

    // Verify Pass-2 RenderAnimRecord matches exact RenderInstanceRecord x-coordinate (`x == e as f32`!)
    for slot in 0..4usize {
        let inst = out_arr[anim_hdr.anim_first_instance as usize + slot];
        let rec = anim.records[slot];
        let expected_eid = inst.pos_scale[0].round() as u32;
        assert!(
            (3..=6).contains(&expected_eid),
            "hero entity leaked into VAT bucket (pos_x={})",
            inst.pos_scale[0]
        );
        assert_eq!(rec.clip_phase_a.floor(), (10 + expected_eid) as f32);
        assert!((rec.variation - (expected_eid * 11) as f32).abs() < 1e-4);
    }
}

#[test]
fn set_entity_fx_and_game_op_fx_only_preserve_clip_phase_and_scatter_render_anim_fx() {
    // Direct `set_entity_fx` bounds + non-finite + missing-entity checks
    let mut anim = AnimWorld::boxed_initialized(8, 8, 6);
    assert!(!anim.set_entity_fx(0, 0.5)); // `entity_idx < anim_chunk_base * 4`
    assert!(anim.set_entity_fx(32, -0.5));
    assert_eq!(anim.encode_record(32, 0.0).fx, 0.0);
    assert!(anim.set_entity_fx(32, 1.75));
    assert_eq!(anim.encode_record(32, 0.0).fx, 1.0);
    assert!(anim.set_entity_fx(32, f32::NAN));
    assert_eq!(anim.encode_record(32, 0.0).fx, 0.0);
    assert!(anim.set_entity_fx(32, f32::INFINITY));
    assert_eq!(anim.encode_record(32, 0.0).fx, 0.0);

    // Full command -> AnimWorld -> RenderAnimRecord.fx + RenderHeroTable.heroes[0].anim.fx pipeline
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut anim = AnimWorld::boxed_initialized(0, 8, 6);
    let mut anim_hdr = RenderAnimHeader::zeroed();
    let mut out_inst = vec![RenderInstanceRecord::identity(); RENDER_MAX_INSTANCES];
    let mut out_bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];

    // Entity 1 = VAT crowd in bucket 8; Entity 2 = Hero in bucket 8
    for (eid, z) in [(1u32, -10.0f32), (2u32, -8.0f32)] {
        aosoa.spawn_entity_at(
            eid,
            [eid as f32, 0.0, z],
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            8,
            true,
        );
    }

    let mut physics = DefaultPhysicsBackend::new();
    let mut acoustics = AcousticScheduler::new();
    let mut nav = None;
    let mut ai = None;
    let mut hierarchy = None;
    let mut camera = PlayerCameraState::default_arena_view();
    let mut world_flags = 0u32;
    let shape_specs = [DynamicShapeSpec::zeroed(); GAME_MAX_DYNAMIC_SHAPES];
    let cohort_ai_words = [0u32; GAME_MAX_COHORTS];
    let mut audio_outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];
    let mut pending_slice_restart = false;
    let mut cmd_buf = Box::new(GameCommandBuffer::zeroed());
    let mut events = Box::new(GameEventBuffer::zeroed());

    let mut apply_cmds = |cmds: &[GameCommand],
                          cmd_buf: &mut GameCommandBuffer,
                          events: &mut GameEventBuffer,
                          aosoa: &mut AoSoAWorld,
                          anim: &mut AnimWorld| {
        cmd_buf.header.magic = GAME_CMD_MAGIC;
        cmd_buf.header.abi_version = GERRY_ABI_VERSION;
        cmd_buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
        cmd_buf.header.count = cmds.len() as u32;
        cmd_buf.slots[..cmds.len()].copy_from_slice(cmds);
        drain_and_apply_commands(
            cmd_buf,
            events,
            None,
            aosoa,
            &mut physics,
            &mut acoustics,
            &mut nav,
            &mut ai,
            AiBudgetConfig::balanced(),
            1,
            &cohort_ai_words,
            Some(anim),
            &mut hierarchy,
            #[cfg(feature = "vertical-slice")]
            None,
            &mut camera,
            &mut world_flags,
            &shape_specs,
            0,
            &mut audio_outbox,
            1,
            &mut pending_slice_restart,
        );
    };

    // 1. Set initial clips + fx (`204 / 255 = 0.8`) via GAME_OP_SET_ANIM_CLIP
    apply_cmds(
        &[
            GameCommand {
                opcode: GAME_OP_SET_ANIM_CLIP,
                flags: ANIM_FLAG_LOOP,
                aux16: 3 | (5 << 8),
                target: 1,
                payload: GameCommandPayload {
                    raw_words: [2.0f32.to_bits(), 0.25f32.to_bits(), 42, 1, 204, 0],
                },
            },
            GameCommand {
                opcode: GAME_OP_SET_ANIM_CLIP,
                flags: ANIM_FLAG_LOOP | ANIM_FLAG_HERO,
                aux16: 4 | (6 << 8),
                target: 2,
                payload: GameCommandPayload {
                    raw_words: [1.5f32.to_bits(), 0.30f32.to_bits(), 77, 0, 153, 0],
                },
            },
        ],
        &mut cmd_buf,
        &mut events,
        &mut aosoa,
        &mut anim,
    );
    assert!((anim.chunks[0].fx[1] - (204.0 / 255.0)).abs() < 1e-6);
    assert!((anim.chunks[0].fx[2] - (153.0 / 255.0)).abs() < 1e-6);

    // 2. Advance simulation phase so walk cycle is mid-stride (`0.25 -> 0.45`, `0.30 -> 0.45`)
    step_anim_phase_simd(&mut anim, 0.1, 1, None);
    let vat_phase_before = anim.chunks[0].phase_curr[1];
    let hero_phase_before = anim.chunks[0].phase_curr[2];
    assert!((vat_phase_before - 0.45).abs() < 1e-5);
    assert!((hero_phase_before - 0.45).abs() < 1e-5);

    // 3. Apply `ANIM_FLAG_FX_ONLY` (`0x20`) with bogus clip/rate/phase/variation in payload;
    //    must ONLY update `fx` without snapping phase back to 0 or overwriting clip/rate/variation!
    apply_cmds(
        &[
            GameCommand {
                opcode: GAME_OP_SET_ANIM_CLIP,
                flags: ANIM_FLAG_FX_ONLY,
                aux16: 99 | (88 << 8),
                target: 1,
                payload: GameCommandPayload {
                    raw_words: [9.0f32.to_bits(), 0.0f32.to_bits(), 0, 0, 51, 0],
                },
            },
            GameCommand {
                opcode: GAME_OP_SET_ANIM_CLIP,
                flags: ANIM_FLAG_FX_ONLY | ANIM_FLAG_LOOP,
                aux16: 77 | (66 << 8),
                target: 2,
                payload: GameCommandPayload {
                    raw_words: [8.0f32.to_bits(), 0.0f32.to_bits(), 0, 0, 255, 0],
                },
            },
        ],
        &mut cmd_buf,
        &mut events,
        &mut aosoa,
        &mut anim,
    );

    assert_eq!(anim.chunks[0].clip_a[1], 3);
    assert_eq!(anim.chunks[0].clip_b[1], 5);
    assert_eq!(anim.chunks[0].phase_curr[1], vat_phase_before);
    assert_eq!(anim.chunks[0].rate[1], 2.0);
    assert_eq!(anim.chunks[0].variation[1], 42.0);
    assert_eq!(anim.chunks[0].flags[1], ANIM_FLAG_PLAYING | ANIM_FLAG_LOOP);
    assert!((anim.chunks[0].fx[1] - (51.0 / 255.0)).abs() < 1e-6);

    assert_eq!(anim.chunks[0].clip_a[2], 4);
    assert_eq!(anim.chunks[0].clip_b[2], 6);
    assert_eq!(anim.chunks[0].phase_curr[2], hero_phase_before);
    assert_eq!(anim.chunks[0].rate[2], 1.5);
    assert_eq!(anim.chunks[0].variation[2], 77.0);
    assert_eq!(
        anim.chunks[0].flags[2],
        ANIM_FLAG_PLAYING | ANIM_FLAG_LOOP | ANIM_FLAG_HERO
    );
    assert!((anim.chunks[0].fx[2] - 1.0).abs() < 1e-6);

    // 4. Verify Pass-2 scatter writes updated `fx` into `RenderAnimRecord` and `RenderHeroTable`
    let frustum = FrustumPlanes::from_camera(
        glam::Vec3::ZERO,
        glam::Quat::IDENTITY,
        65.0f32.to_radians(),
        16.0 / 9.0,
        0.1,
        200.0,
        0.0,
    );
    let out_arr: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES] =
        out_inst.as_mut_slice().try_into().unwrap();
    let (vis_total, _) = cull_and_compact_visible_instances_with_anim(
        &aosoa,
        &frustum,
        1.0,
        [0.0; 3],
        &mut arena,
        out_arr,
        &mut out_bkt,
        Some(&mut anim),
        Some(&mut anim_hdr),
        None,
    );
    assert_eq!(vis_total, 1);
    assert_eq!(anim_hdr.anim_instance_count, 1);
    assert_eq!(anim.hero_table.count, 1);
    assert!((anim.records[0].fx - (51.0 / 255.0)).abs() < 1e-6);
    assert_eq!(anim.records[0].clip_phase_a.floor(), 3.0);
    assert!((anim.records[0].clip_phase_a.fract() - 0.45).abs() < 1e-4);
    assert!((anim.records[0].variation - 42.0).abs() < 1e-6);
    assert!((anim.hero_table.heroes[0].anim.fx - 1.0).abs() < 1e-6);
    assert_eq!(anim.hero_table.heroes[0].anim.clip_phase_a.floor(), 4.0);
    assert!((anim.hero_table.heroes[0].anim.clip_phase_a.fract() - 0.45).abs() < 1e-4);

    // 5. Full clip replacement without `ANIM_FLAG_FX_ONLY` and `words[4] == 0` resets `fx` to 0.0
    apply_cmds(
        &[GameCommand {
            opcode: GAME_OP_SET_ANIM_CLIP,
            flags: ANIM_FLAG_LOOP,
            aux16: 1,
            target: 1,
            payload: GameCommandPayload {
                raw_words: [1.0f32.to_bits(), 0.0f32.to_bits(), 9, 0, 0, 0],
            },
        }],
        &mut cmd_buf,
        &mut events,
        &mut aosoa,
        &mut anim,
    );
    assert_eq!(anim.chunks[0].clip_a[1], 1);
    assert_eq!(anim.chunks[0].fx[1], 0.0);
}
