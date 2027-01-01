//! Integration tests exercising `gerry-engine` as an external Rust consumer.

use gerry_engine::prelude::*;

#[test]
fn facade_prelude_and_metadata_smoke() {
    let flags = active_features();
    assert_eq!(CRATE_NAME, "gerry-engine");
    assert_eq!(LICENSE, "CC-BY-4.0");
    assert!(!VERSION.is_empty());
    assert_eq!(flags, EngineFeatureFlags::current());
}

#[cfg(all(feature = "abi", feature = "sim"))]
#[test]
fn simulation_initializes_and_steps_via_facade() {
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut sim = WorldSimulation::new(DefaultPhysicsBackend::new());

    let boxes = build_static_scene_boxes();
    let mut render_header = RenderFrameHeader::zeroed();
    let mut render_instances_vec =
        vec![RenderInstanceRecord::identity(); gerry_engine::abi::RENDER_MAX_INSTANCES]
            .into_boxed_slice();
    let render_instances: &mut [RenderInstanceRecord; gerry_engine::abi::RENDER_MAX_INSTANCES] =
        (&mut *render_instances_vec)
            .try_into()
            .expect("exact RENDER_MAX_INSTANCES slice length");
    let mut render_buckets =
        [RenderBucketDescriptor::zeroed(); gerry_engine::abi::RENDER_MAX_BUCKETS];
    let mut audio_outbox =
        [AudioCommandPacket::nop(); gerry_engine::abi::AUDIO_WASM_INBOX_CAPACITY];

    sim.init_world(
        &boxes,
        None,
        &mut aosoa,
        &mut arena,
        &mut render_header,
        render_instances,
        &mut render_buckets,
        &mut audio_outbox,
        gerry_engine::abi::SIM_WASM_MEMORY_PAGES,
    );

    assert_eq!(
        render_header.magic_version,
        gerry_engine::abi::RENDER_FRAME_MAGIC
    );
    assert_eq!(sim.tick_count, 0);

    let mut input = InputFrameState::zeroed();
    let _outbox_len = sim.step_frame(
        FIXED_DT_F32,
        &mut input,
        &mut aosoa,
        &mut arena,
        &mut render_header,
        render_instances,
        &mut render_buckets,
        &mut audio_outbox,
        gerry_engine::abi::SIM_WASM_MEMORY_PAGES,
    );
    assert_eq!(sim.tick_count, 1);
    assert_eq!(sim.frame_count, 1);
}

#[cfg(all(
    feature = "abi",
    feature = "sim",
    feature = "audio",
    not(target_arch = "wasm32")
))]
#[test]
fn sim_audio_outbox_feeds_audio_dsp_end_to_end() {
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut sim = WorldSimulation::new(DefaultPhysicsBackend::new());
    let mut dsp: gerry_engine::AudioDsp = AudioDsp::new(48_000.0);

    let boxes = build_static_scene_boxes();
    let mut render_header = RenderFrameHeader::zeroed();
    let mut render_instances_vec =
        vec![RenderInstanceRecord::identity(); gerry_engine::abi::RENDER_MAX_INSTANCES]
            .into_boxed_slice();
    let render_instances: &mut [RenderInstanceRecord; gerry_engine::abi::RENDER_MAX_INSTANCES] =
        (&mut *render_instances_vec)
            .try_into()
            .expect("exact RENDER_MAX_INSTANCES slice length");
    let mut render_buckets =
        [RenderBucketDescriptor::zeroed(); gerry_engine::abi::RENDER_MAX_BUCKETS];
    let mut audio_outbox =
        [AudioCommandPacket::nop(); gerry_engine::abi::AUDIO_WASM_INBOX_CAPACITY];

    sim.init_world(
        &boxes,
        None,
        &mut aosoa,
        &mut arena,
        &mut render_header,
        render_instances,
        &mut render_buckets,
        &mut audio_outbox,
        gerry_engine::abi::SIM_WASM_MEMORY_PAGES,
    );

    let initial_packets = sim.acoustics.outbox_len() as usize;
    assert!(
        initial_packets > 0,
        "Expected init_world to emit spatialized beacon AudioCommandPackets"
    );

    dsp.process_quantum(&audio_outbox[..initial_packets]);
    assert!(dsp.active_voice_count() > 0);

    let mut input = InputFrameState::zeroed();
    input.buttons_pressed_latch = 1u64 << gerry_engine::abi::ACTION_PRIMARY_FIRE;
    let step_packets = sim.step_frame(
        FIXED_DT_F32,
        &mut input,
        &mut aosoa,
        &mut arena,
        &mut render_header,
        render_instances,
        &mut render_buckets,
        &mut audio_outbox,
        gerry_engine::abi::SIM_WASM_MEMORY_PAGES,
    );
    dsp.process_quantum(&audio_outbox[..step_packets as usize]);

    let peak = dsp
        .out_l()
        .iter()
        .chain(dsp.out_r().iter())
        .fold(0.0f32, |acc, &s| {
            assert!(s.is_finite());
            acc.max(s.abs())
        });
    assert!(peak > 0.0 && peak <= 1.0, "Unexpected peak: {peak}");
}

#[cfg(all(feature = "abi", feature = "sim", feature = "vertical-slice"))]
#[test]
fn vertical_slice_feature_initializes_configured_slice_world() {
    assert_eq!(SLICE_STATE_MAGIC, 0x4543_4C53);
    assert_eq!(core::mem::size_of::<SliceStateHeader>(), 64);

    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut sim = WorldSimulation::new(DefaultPhysicsBackend::new());

    let mut cfg = WorldConfig::zeroed();
    cfg.abi_version = GERRY_ABI_VERSION;
    cfg.mode = GAME_WORLD_MODE_SLICE;
    cfg.flags = gerry_engine::abi::WORLD_FLAG_BUILTIN_PLAYER;
    cfg.body_capacity = 16;
    cfg.seed = 99;

    let tables = WorldBuildTables::zeroed();
    let boxes = build_static_scene_boxes();
    let mut render_header = RenderFrameHeader::zeroed();
    let mut render_instances_vec =
        vec![RenderInstanceRecord::identity(); gerry_engine::abi::RENDER_MAX_INSTANCES]
            .into_boxed_slice();
    let render_instances: &mut [RenderInstanceRecord; gerry_engine::abi::RENDER_MAX_INSTANCES] =
        (&mut *render_instances_vec)
            .try_into()
            .expect("exact RENDER_MAX_INSTANCES slice length");
    let mut render_buckets =
        [RenderBucketDescriptor::zeroed(); gerry_engine::abi::RENDER_MAX_BUCKETS];
    let mut audio_outbox =
        [AudioCommandPacket::nop(); gerry_engine::abi::AUDIO_WASM_INBOX_CAPACITY];
    let mut anim_header = RenderAnimHeader::zeroed();
    let mut slice_header = SliceStateHeader::zeroed();
    let mut ui_state = GameUiStateBuffer::zeroed();
    let mut cmd_buf = GameCommandBuffer::zeroed();
    let mut event_buf = GameEventBuffer::zeroed();

    sim.init_configured(
        &cfg,
        &tables,
        None,
        &boxes,
        None,
        None,
        &mut aosoa,
        &mut arena,
        &mut render_header,
        render_instances,
        &mut render_buckets,
        &mut audio_outbox,
        &mut anim_header,
        &mut slice_header,
        &mut ui_state,
        &mut cmd_buf,
        &mut event_buf,
        gerry_engine::abi::SIM_WASM_MEMORY_PAGES,
    );

    assert!(sim.is_slice_active());
    assert_eq!(slice_header.magic, SLICE_STATE_MAGIC);
    let _slice_type: Option<fn() -> Box<SliceWorld>> = None;
}

#[cfg(all(feature = "abi", feature = "sim", feature = "deterministic"))]
#[test]
fn deterministic_feature_replays_identical_c_abi_ticks() {
    use gerry_engine::sim::{
        sim_build_tables_ptr, sim_config_ptr, sim_init_configured, sim_state_hash_hi,
        sim_state_hash_lo, sim_step_ticks,
    };

    let run_once = || unsafe {
        let cfg = &mut *sim_config_ptr();
        *cfg = WorldConfig::zeroed();
        cfg.abi_version = GERRY_ABI_VERSION;
        cfg.mode = GAME_WORLD_MODE_EMPTY;
        cfg.flags = gerry_engine::abi::WORLD_FLAG_BUILTIN_PLAYER;
        cfg.body_capacity = 8;
        cfg.seed = 1337;
        cfg.camera_pos = [0.0, 2.0, 0.0];
        cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
        *sim_build_tables_ptr() = WorldBuildTables::zeroed();
        sim_init_configured();
        let _ = sim_step_ticks(30);
        ((sim_state_hash_hi() as u64) << 32) | (sim_state_hash_lo() as u64)
    };

    let h1 = run_once();
    let h2 = run_once();
    assert_ne!(h1, 0);
    assert_eq!(h1, h2);
}
