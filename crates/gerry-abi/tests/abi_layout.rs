use bytemuck::Zeroable;
use core::mem::{align_of, offset_of, size_of};
use core::sync::atomic::Ordering;
use gerry_abi::*;

#[test]
fn verify_input_frame_state_byte_exact_layout() {
    assert_eq!(size_of::<InputFrameState>(), 64);
    assert_eq!(align_of::<InputFrameState>(), 64);

    assert_eq!(offset_of!(InputFrameState, buttons_held), 0);
    assert_eq!(offset_of!(InputFrameState, buttons_pressed_latch), 8);
    assert_eq!(offset_of!(InputFrameState, buttons_released_latch), 16);
    assert_eq!(offset_of!(InputFrameState, timestamp_us), 24);
    assert_eq!(offset_of!(InputFrameState, mouse_dx_accum), 32);
    assert_eq!(offset_of!(InputFrameState, mouse_dy_accum), 36);
    assert_eq!(offset_of!(InputFrameState, wheel_accum), 40);
    assert_eq!(offset_of!(InputFrameState, status_flags), 44);
    assert_eq!(offset_of!(InputFrameState, gamepad_axes_snorm16), 48);
    assert_eq!(offset_of!(InputFrameState, frame_epoch), 60);

    let mut state = InputFrameState::zeroed();
    state.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
    state.buttons_released_latch = 1u64 << ACTION_PRIMARY_FIRE;
    state.mouse_dx_accum = 384; // 1.5 px in Q24.8
    state.gamepad_axes_snorm16[GAMEPAD_AXIS_LEFT_X] = -32767;
    state.status_flags = INPUT_STATUS_POINTER_LOCKED | (2u32 << INPUT_STATUS_GAMEPAD_IDX_SHIFT);

    // Sub-frame click tap: held is false, yet both pressed and released latches are true!
    assert!(!state.is_held(ACTION_PRIMARY_FIRE));
    assert!(state.was_pressed(ACTION_PRIMARY_FIRE));
    assert!(state.was_released(ACTION_PRIMARY_FIRE));
    assert!((state.mouse_dx_px() - 1.5).abs() < 1e-6);
    assert!((state.gamepad_axis_f32(GAMEPAD_AXIS_LEFT_X) + 1.0).abs() < 1e-6);
    assert_eq!(state.active_gamepad_index(), 2);
}

#[test]
fn verify_render_abi_byte_exact_layout() {
    assert_eq!(RENDER_FRAME_MAGIC, 0x3445_4E47);
    assert_eq!(RENDER_MAX_INSTANCES, 65_536);
    assert_eq!(RENDER_ENTITY_META_INDEX_MASK, 0x0000_FFFF);
    assert_eq!(RENDER_ENTITY_META_EPOCH_SHIFT, 16);
    assert_eq!(RENDER_ENTITY_META_MAX_ENTRIES, RENDER_MAX_INSTANCES);
    assert_eq!(pack_render_entity_meta(0, 0), 0);
    assert_eq!(pack_render_entity_meta(0x1234, 0xABCD), 0xABCD_1234);
    assert_eq!(pack_render_entity_meta(0xFFFF_0042, 7), 0x0007_0042);

    assert_eq!(size_of::<RenderFrameHeader>(), 128);
    assert_eq!(align_of::<RenderFrameHeader>(), 64);
    assert_eq!(offset_of!(RenderFrameHeader, magic), 0);
    assert_eq!(offset_of!(RenderFrameHeader, abi_version), 4);
    assert_eq!(offset_of!(RenderFrameHeader, frame_epoch), 8);
    assert_eq!(offset_of!(RenderFrameHeader, sim_tick), 12);
    assert_eq!(offset_of!(RenderFrameHeader, visible_instance_count), 16);
    assert_eq!(offset_of!(RenderFrameHeader, active_bucket_count), 20);
    assert_eq!(offset_of!(RenderFrameHeader, total_entity_count), 24);
    assert_eq!(offset_of!(RenderFrameHeader, frame_flags), 28);
    assert_eq!(offset_of!(RenderFrameHeader, instance_byte_offset), 32);
    assert_eq!(offset_of!(RenderFrameHeader, bucket_byte_offset), 36);
    assert_eq!(offset_of!(RenderFrameHeader, entity_meta_byte_offset), 40);
    assert_eq!(offset_of!(RenderFrameHeader, interp_alpha), 44);
    assert_eq!(offset_of!(RenderFrameHeader, camera_origin_and_far), 48);
    assert_eq!(offset_of!(RenderFrameHeader, camera_rot_quat), 64);
    assert_eq!(offset_of!(RenderFrameHeader, state_hash_lo), 80);
    assert_eq!(offset_of!(RenderFrameHeader, state_hash_hi), 84);
    assert_eq!(offset_of!(RenderFrameHeader, camera_fov_y_rad), 88);
    assert_eq!(offset_of!(RenderFrameHeader, camera_aspect), 92);
    assert_eq!(offset_of!(RenderFrameHeader, camera_near), 96);
    assert_eq!(offset_of!(RenderFrameHeader, subpixel_culled_count), 100);
    assert_eq!(offset_of!(RenderFrameHeader, cull_duration_us_q8), 104);
    assert_eq!(offset_of!(RenderFrameHeader, physics_awake_count), 108);
    assert_eq!(offset_of!(RenderFrameHeader, _reserved), 112);

    assert_eq!(size_of::<RenderBucketDescriptor>(), 16);
    assert_eq!(align_of::<RenderBucketDescriptor>(), 16);
    assert_eq!(offset_of!(RenderBucketDescriptor, bucket_id), 0);
    assert_eq!(offset_of!(RenderBucketDescriptor, lod_tier), 2);
    assert_eq!(offset_of!(RenderBucketDescriptor, flags), 3);
    assert_eq!(offset_of!(RenderBucketDescriptor, first_instance), 4);
    assert_eq!(offset_of!(RenderBucketDescriptor, instance_count), 8);
    assert_eq!(offset_of!(RenderBucketDescriptor, mesh_and_material), 12);

    assert_eq!(size_of::<RenderInstanceRecord>(), 32);
    assert_eq!(align_of::<RenderInstanceRecord>(), 16);
    assert_eq!(offset_of!(RenderInstanceRecord, pos_scale), 0);
    assert_eq!(offset_of!(RenderInstanceRecord, rot_quat), 16);

    assert_eq!(STATIC_SCENE_BOX_COUNT, 24);
    assert_eq!(STATIC_BOX_COLLIDER_DESC_FLOATS, 8);
    assert_eq!(STATIC_MAT_FLOOR, 0.0);
    assert_eq!(STATIC_MAT_PILLAR, 1.0);
    assert_eq!(STATIC_MAT_OCCLUSION_WALL, 2.0);
    assert_eq!(size_of::<StaticBoxColliderDesc>(), 32);
    assert_eq!(align_of::<StaticBoxColliderDesc>(), 16);
    assert_eq!(offset_of!(StaticBoxColliderDesc, center), 0);
    assert_eq!(offset_of!(StaticBoxColliderDesc, half_extents), 12);
    assert_eq!(offset_of!(StaticBoxColliderDesc, meta), 24);
}

#[test]
fn verify_audio_spsc_and_packet_byte_exact_layout() {
    assert_eq!(AUDIO_SPSC_MAGIC, 0x4155_4431);
    assert_eq!(AUDIO_SPSC_CAPACITY, 2048);
    assert_eq!(AUDIO_SPSC_MASK, 2047);

    // 32-byte AudioCommandPacket
    assert_eq!(size_of::<AudioCommandPacket>(), 32);
    assert_eq!(align_of::<AudioCommandPacket>(), 32);
    assert_eq!(offset_of!(AudioCommandPacket, opcode), 0);
    assert_eq!(offset_of!(AudioCommandPacket, bus_and_flags), 1);
    assert_eq!(offset_of!(AudioCommandPacket, voice_id), 2);
    assert_eq!(offset_of!(AudioCommandPacket, asset_or_tick), 4);
    assert_eq!(offset_of!(AudioCommandPacket, payload), 8);

    // Union Arms (each 24B, sitting at packet offset 8..32)
    assert_eq!(size_of::<AudioVoiceSpatialPayload>(), 24);
    assert_eq!(8 + offset_of!(AudioVoiceSpatialPayload, pos_xyz), 8);
    assert_eq!(8 + offset_of!(AudioVoiceSpatialPayload, gain_q2_14), 20);
    assert_eq!(8 + offset_of!(AudioVoiceSpatialPayload, pitch_q4_12), 22);
    assert_eq!(
        8 + offset_of!(AudioVoiceSpatialPayload, obstruction_unorm16),
        24
    );
    assert_eq!(
        8 + offset_of!(AudioVoiceSpatialPayload, occlusion_unorm16),
        26
    );
    assert_eq!(
        8 + offset_of!(AudioVoiceSpatialPayload, reverb_send_unorm16),
        28
    );
    assert_eq!(
        8 + offset_of!(AudioVoiceSpatialPayload, fade_samples_u16),
        30
    );

    assert_eq!(size_of::<AudioListenerRotPayload>(), 24);
    assert_eq!(8 + offset_of!(AudioListenerRotPayload, quat_xyzw), 8);
    assert_eq!(8 + offset_of!(AudioListenerRotPayload, _reserved), 24);

    assert_eq!(size_of::<AudioAssetCommitPayload>(), 24);
    assert_eq!(8 + offset_of!(AudioAssetCommitPayload, slab_byte_offset), 8);
    assert_eq!(8 + offset_of!(AudioAssetCommitPayload, sample_frames), 12);
    assert_eq!(
        8 + offset_of!(AudioAssetCommitPayload, loop_start_frame),
        16
    );
    assert_eq!(8 + offset_of!(AudioAssetCommitPayload, loop_end_frame), 20);
    assert_eq!(8 + offset_of!(AudioAssetCommitPayload, sample_rate_hz), 24);
    assert_eq!(
        8 + offset_of!(AudioAssetCommitPayload, encoding_and_channels),
        28
    );
    assert_eq!(8 + offset_of!(AudioAssetCommitPayload, _reserved), 30);

    // 66,048-byte AudioSpscRingBuffer (4 × 128B Apple Silicon / L2 spatial prefetcher separation)
    assert_eq!(AUDIO_BUS_COUNT, 5);
    assert_eq!(AUDIO_BUS_MASTER, 5);
    assert_eq!(AUDIO_HOST_FLAG_SUSPENDED, 1);
    assert_eq!(AUDIO_VOICE_ENDED_RING_CAPACITY, 32);
    assert_eq!(AUDIO_VOICE_ENDED_RING_MASK, 31);
    assert_eq!(AUDIO_SPSC_HEADER_BYTES, 512);
    assert_eq!(AUDIO_SPSC_TOTAL_BYTES, 66_048);
    assert_eq!(size_of::<AudioSpscRingBuffer>(), 66_048);
    assert_eq!(align_of::<AudioSpscRingBuffer>(), 128);
    assert_eq!(size_of::<AudioTelemetryLine>(), 128);
    assert_eq!(align_of::<AudioTelemetryLine>(), 64);
    assert_eq!(size_of::<SpscHostControlLine>(), 128);
    assert_eq!(align_of::<SpscHostControlLine>(), 128);
    assert_eq!(offset_of!(AudioSpscRingBuffer, producer), 0);
    assert_eq!(offset_of!(SpscProducerLine, head), 0);
    assert_eq!(offset_of!(SpscProducerLine, capacity_mask), 4);
    assert_eq!(offset_of!(SpscProducerLine, magic), 8);
    assert_eq!(offset_of!(SpscProducerLine, dropped_packets), 12);
    assert_eq!(offset_of!(SpscProducerLine, dsp_abi_version), 16);
    assert_eq!(offset_of!(SpscProducerLine, layout_hash_lo), 20);
    assert_eq!(offset_of!(SpscProducerLine, layout_hash_hi), 24);
    assert_eq!(offset_of!(SpscProducerLine, sample_rate_hz), 28);
    assert_eq!(offset_of!(SpscProducerLine, _pad0), 32);
    assert_eq!(offset_of!(AudioSpscRingBuffer, _apple_l2_guard), 64);
    assert_eq!(offset_of!(AudioSpscRingBuffer, consumer), 128);
    assert_eq!(128 + offset_of!(SpscConsumerLine, tail), 128);
    assert_eq!(offset_of!(AudioSpscRingBuffer, telemetry), 192);
    assert_eq!(192 + offset_of!(AudioTelemetryLine, active_voices), 192);
    assert_eq!(192 + offset_of!(AudioTelemetryLine, quantum_us_q8), 196);
    assert_eq!(192 + offset_of!(AudioTelemetryLine, peak_l_bits), 200);
    assert_eq!(192 + offset_of!(AudioTelemetryLine, peak_r_bits), 204);
    assert_eq!(192 + offset_of!(AudioTelemetryLine, underrun_count), 208);
    assert_eq!(
        192 + offset_of!(AudioTelemetryLine, stream_refill_mask),
        212
    );
    assert_eq!(192 + offset_of!(AudioTelemetryLine, voice_ended_seq), 216);
    assert_eq!(
        192 + offset_of!(AudioTelemetryLine, last_ended_voice_id),
        220
    );
    assert_eq!(
        192 + offset_of!(AudioTelemetryLine, voice_ended_ring_packed),
        224
    );
    assert_eq!(
        192 + offset_of!(AudioTelemetryLine, stolen_voices_count),
        288
    );
    assert_eq!(192 + offset_of!(AudioTelemetryLine, overrun_count), 292);
    assert_eq!(192 + offset_of!(AudioTelemetryLine, limiter_gr_q16), 296);
    assert_eq!(
        192 + offset_of!(AudioTelemetryLine, dsp_dropped_packets),
        300
    );
    assert_eq!(
        192 + offset_of!(AudioTelemetryLine, reverb_active_flag),
        304
    );
    assert_eq!(192 + offset_of!(AudioTelemetryLine, _pad2), 308);
    assert_eq!(
        offset_of!(AudioSpscRingBuffer, _apple_l2_guard_consumer),
        320
    );
    assert_eq!(offset_of!(AudioSpscRingBuffer, host_control), 384);
    assert_eq!(384 + offset_of!(SpscHostControlLine, host_flags), 384);
    assert_eq!(offset_of!(AudioSpscRingBuffer, slots), 512);

    // Mode B 4,224-byte Transferable Batch Buffer
    assert_eq!(AUDIO_TRANSFER_BATCH_HEADER_BYTES, 128);
    assert_eq!(AUDIO_TRANSFER_BATCH_TOTAL_BYTES, 4_224);
    assert_eq!(size_of::<AudioTransferBatchHeader>(), 128);
    assert_eq!(align_of::<AudioTransferBatchHeader>(), 64);
    assert_eq!(offset_of!(AudioTransferBatchHeader, stream_refill_mask), 36);
    assert_eq!(offset_of!(AudioTransferBatchHeader, voice_ended_seq), 40);
    assert_eq!(
        offset_of!(AudioTransferBatchHeader, last_ended_voice_id),
        44
    );
    assert_eq!(
        offset_of!(AudioTransferBatchHeader, voice_ended_ring_packed),
        48
    );
    assert_eq!(
        offset_of!(AudioTransferBatchHeader, stolen_voices_count),
        112
    );
    assert_eq!(offset_of!(AudioTransferBatchHeader, overrun_count), 116);
    assert_eq!(offset_of!(AudioTransferBatchHeader, limiter_gr_q16), 120);
    assert_eq!(
        offset_of!(AudioTransferBatchHeader, dsp_dropped_packets),
        124
    );
    assert_eq!(size_of::<AudioTransferBatchBuffer>(), 4_224);
    assert_eq!(align_of::<AudioTransferBatchBuffer>(), 64);
    assert_eq!(offset_of!(AudioTransferBatchBuffer, header), 0);
    assert_eq!(offset_of!(AudioTransferBatchBuffer, packets), 128);

    // Arm D: AudioParamPayload (24B @ packet offset 8..32), AUDIO_OP_SET_PARAM = 8, Bus LPF params
    assert_eq!(DSP_ABI_VERSION_MAJOR, 4);
    assert_eq!(DSP_ABI_VERSION_MINOR, 0);
    assert_eq!(DSP_ABI_VERSION, 0x0004_0000);
    assert_eq!(AUDIO_GAIN_Q2_14_ONE, 16_384);
    assert_eq!(AUDIO_PITCH_Q4_12_ONE, 4_096);
    assert_eq!(AUDIO_OP_SET_VOICE_EXT, 9);
    assert_eq!(AUDIO_OP_SET_PARAM, 8);
    assert_eq!(AUDIO_PARAM_REVERB_RT60_DC, 0);
    assert_eq!(AUDIO_PARAM_DIST_MODEL, 12);
    assert_eq!(AUDIO_PARAM_BUS_LPF_HZ_BASE, 16);
    assert_eq!(AUDIO_PARAM_BUS_LPF_DIALOGUE, 16);
    assert_eq!(AUDIO_PARAM_BUS_LPF_CRITICAL, 17);
    assert_eq!(AUDIO_PARAM_BUS_LPF_COMBAT, 18);
    assert_eq!(AUDIO_PARAM_BUS_LPF_MUSIC, 19);
    assert_eq!(AUDIO_PARAM_BUS_LPF_AMBIENCE, 20);
    assert_eq!(size_of::<AudioParamPayload>(), 24);
    assert_eq!(align_of::<AudioParamPayload>(), 4);
    assert_eq!(8 + offset_of!(AudioParamPayload, param_id), 8);
    assert_eq!(8 + offset_of!(AudioParamPayload, flags), 10);
    assert_eq!(8 + offset_of!(AudioParamPayload, value_f32), 12);
    assert_eq!(8 + offset_of!(AudioParamPayload, smooth_ms), 16);
    assert_eq!(8 + offset_of!(AudioParamPayload, value_u32), 20);
    assert_eq!(8 + offset_of!(AudioParamPayload, _reserved), 24);

    // Flag bitpacking roundtrip
    let flags = pack_bus_and_flags(AUDIO_BUS_COMBAT, 3, true, true);
    assert_eq!(unpack_bus_id(flags), AUDIO_BUS_COMBAT);
    assert_eq!(unpack_priority_tier(flags), 3);
    assert!(is_flag_looping(flags));
    assert!(is_flag_spatial_3d(flags));

    // AudioTelemetryLine atomic store/load, 32-entry voice-ended ring, & reset
    let telem = AudioTelemetryLine::zeroed();
    assert_eq!(telem.load_active_voices(), 0);
    telem.store_quantum_metrics(12, 0x3f00_0000, 0x3f40_0000, 2, 0b101);
    telem.quantum_us_q8.store(128 * 256, Ordering::Relaxed);
    assert_eq!(telem.load_active_voices(), 12);
    assert_eq!(telem.load_quantum_us_q8(), 128 * 256);
    assert_eq!(telem.load_peak_l_bits(), 0x3f00_0000);
    assert_eq!(telem.load_peak_r_bits(), 0x3f40_0000);
    assert_eq!(telem.load_underrun_count(), 2);
    assert_eq!(telem.load_stream_refill_mask(), 0b101);

    for i in 0..40u16 {
        telem.store_voice_ended(1000 + i);
    }
    assert_eq!(telem.load_voice_ended_seq(), 40);
    assert_eq!(telem.load_last_ended_voice_id(), 1039);
    // Slots 0..8 were overwritten by entries 32..40; slots 8..32 hold entries 8..32.
    for slot in 0..8usize {
        assert_eq!(
            telem.load_voice_ended_ring_entry(slot),
            1032 + slot as u16,
            "wrapped ring slot {slot}"
        );
    }
    for slot in 8..32usize {
        assert_eq!(
            telem.load_voice_ended_ring_entry(slot),
            1000 + slot as u16,
            "unwrapped ring slot {slot}"
        );
    }

    telem.reset();
    assert_eq!(telem.load_active_voices(), 0);
    assert_eq!(telem.load_voice_ended_seq(), 0);
    assert_eq!(telem.load_last_ended_voice_id(), 0);
    for slot in 0..AUDIO_VOICE_ENDED_RING_CAPACITY {
        assert_eq!(telem.load_voice_ended_ring_entry(slot), 0);
    }

    // SpscHostControlLine dedicated 128B atomic Acquire/Release host_flags isolation
    let host_ctrl = SpscHostControlLine::zeroed();
    assert_eq!(host_ctrl.load_host_flags(), 0);
    host_ctrl.store_host_flags(AUDIO_HOST_FLAG_SUSPENDED);
    assert_eq!(host_ctrl.load_host_flags(), AUDIO_HOST_FLAG_SUSPENDED);
    host_ctrl.clear_host_flag(AUDIO_HOST_FLAG_SUSPENDED);
    assert_eq!(host_ctrl.load_host_flags(), 0);
    host_ctrl.set_host_flag(AUDIO_HOST_FLAG_SUSPENDED);
    assert_eq!(host_ctrl.load_host_flags(), AUDIO_HOST_FLAG_SUSPENDED);
}

#[test]
fn verify_pod_zeroable_and_strict_bss_zeroed_constructors() {
    assert!(bytemuck::bytes_of(&InputFrameState::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&RenderFrameHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&RenderBucketDescriptor::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&RenderInstanceRecord::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&StaticBoxColliderDesc::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AudioVoiceSpatialPayload::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AudioListenerRotPayload::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AudioAssetCommitPayload::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AudioTransferBatchHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AudioCommandPacket::nop())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AudioCommandPacket::zeroed())
        .iter()
        .all(|&b| b == 0));

    // Verified `bytemuck::Pod` byte-exact roundtrip on `AudioCommandPacket`
    let pkt = AudioCommandPacket {
        opcode: AUDIO_OP_PLAY_VOICE,
        bus_and_flags: pack_bus_and_flags(AUDIO_BUS_COMBAT, 4, false, true),
        voice_id: 17,
        asset_or_tick: 3,
        payload: AudioCommandPayload {
            voice: AudioVoiceSpatialPayload {
                pos_xyz: [1.5, -2.25, 10.0],
                gain_q2_14: 15_000,
                pitch_q4_12: 4_160,
                obstruction_unorm16: 12_345,
                occlusion_unorm16: 23_456,
                reverb_send_unorm16: 34_567,
                fade_samples_u16: 384,
            },
        },
    };
    let raw = bytemuck::bytes_of(&pkt);
    assert_eq!(raw.len(), 32);
    let roundtrip: AudioCommandPacket = bytemuck::pod_read_unaligned(raw);
    assert_eq!(roundtrip.opcode, AUDIO_OP_PLAY_VOICE);
    assert_eq!(roundtrip.voice_id, 17);
    assert_eq!(roundtrip.asset_or_tick, 3);
    assert_eq!(
        unsafe { roundtrip.payload.voice.pos_xyz },
        [1.5, -2.25, 10.0]
    );
    assert_eq!(unsafe { roundtrip.payload.voice.gain_q2_14 }, 15_000);
    assert_eq!(unsafe { roundtrip.payload.voice.pitch_q4_12 }, 4_160);
    assert_eq!(unsafe { roundtrip.payload.voice.fade_samples_u16 }, 384);

    let init_hdr = RenderFrameHeader::initial();
    assert_eq!(init_hdr.magic, RENDER_FRAME_MAGIC);
    assert_eq!(init_hdr.abi_version, GERRY_ABI_VERSION);
    assert_eq!(init_hdr.camera_rot_quat, [0.0, 0.0, 0.0, 1.0]);
}

#[test]
fn verify_unified_v03_feature_table_and_game_abi_layouts() {
    assert_eq!(GERRY_ABI_VERSION, 0x0004_0000);
    assert_eq!(GERRY_ABI_VERSION_MAJOR, 4);
    assert_eq!(GERRY_ABI_VERSION_MINOR, 0);
    assert_ne!(GERRY_ABI_LAYOUT_HASH, 0);
    assert_eq!(FEATURE_GAME, 1);
    assert_eq!(FEATURE_COLLISION, 2);
    assert_eq!(FEATURE_ANIM, 3);
    assert_eq!(FEATURE_NAV, 4);
    assert_eq!(FEATURE_SLICE, 5);
    assert_eq!(FEATURE_HERO, 6);
    assert_eq!(FEATURE_AI, 7);
    assert_eq!(FEATURE_DEBUG_DRAW, 8);
    assert_eq!(FEATURE_PHYSICS_QUERY, 9);
    assert_eq!(FEATURE_HIERARCHY, 10);
    assert_eq!(FEATURE_RENDER_ENTITY_META, 11);
    assert_eq!(FEATURE_POLISH, 12);
    assert_eq!(FEATURE_DIAGNOSTICS, 13);
    assert_eq!(FEATURE_AI_FLIGHT, 14);
    assert_eq!(FEATURE_POLISH_CMD_RING, 15);
    assert_eq!(RENDER_META_ABI_VERSION, 0x0001_0000);
    assert_eq!(SIM_FEATURE_TABLE_MAX_ENTRIES, 32);

    assert_eq!(size_of::<SimFeatureTableEntry>(), 32);
    assert_eq!(align_of::<SimFeatureTableEntry>(), 16);
    assert_eq!(offset_of!(SimFeatureTableEntry, feature_id), 0);
    assert_eq!(offset_of!(SimFeatureTableEntry, version), 4);
    assert_eq!(offset_of!(SimFeatureTableEntry, ptr), 8);
    assert_eq!(offset_of!(SimFeatureTableEntry, len), 12);
    assert_eq!(offset_of!(SimFeatureTableEntry, flags), 16);
    assert_eq!(offset_of!(SimFeatureTableEntry, stride), 20);
    assert_eq!(offset_of!(SimFeatureTableEntry, capacity), 24);
    assert_eq!(offset_of!(SimFeatureTableEntry, _reserved), 28);

    assert_eq!(size_of::<HierarchyInfo>(), 64);
    assert_eq!(align_of::<HierarchyInfo>(), 64);
    assert_eq!(offset_of!(HierarchyInfo, magic), 0);
    assert_eq!(offset_of!(HierarchyInfo, last_propagate_us_q8), 32);
    assert_eq!(offset_of!(HierarchyInfo, _reserved), 36);

    assert_eq!(size_of::<SimDiagnostics>(), 64);
    assert_eq!(align_of::<SimDiagnostics>(), 64);
    assert_eq!(offset_of!(SimDiagnostics, magic), 0);
    assert_eq!(offset_of!(SimDiagnostics, abi_version), 4);
    assert_eq!(offset_of!(SimDiagnostics, last_status_code), 8);
    assert_eq!(offset_of!(SimDiagnostics, oom_subsystem_mask), 12);
    assert_eq!(offset_of!(SimDiagnostics, build_caps), 32);
    assert_eq!(offset_of!(SimDiagnostics, layout_hash_lo), 36);
    assert_eq!(offset_of!(SimDiagnostics, layout_hash_hi), 40);
    assert_eq!(offset_of!(SimDiagnostics, _reserved), 44);

    // GameCommand (32B / 32) and all 6 union arms (24B @ 8..32)
    assert_eq!(size_of::<GameCommand>(), 32);
    assert_eq!(align_of::<GameCommand>(), 32);
    assert_eq!(offset_of!(GameCommand, opcode), 0);
    assert_eq!(offset_of!(GameCommand, flags), 1);
    assert_eq!(offset_of!(GameCommand, aux16), 2);
    assert_eq!(offset_of!(GameCommand, target), 4);
    assert_eq!(offset_of!(GameCommand, payload), 8);

    assert_eq!(size_of::<SpawnPayload>(), 24);
    assert_eq!(8 + offset_of!(SpawnPayload, pos), 8);
    assert_eq!(8 + offset_of!(SpawnPayload, scale), 20);
    assert_eq!(8 + offset_of!(SpawnPayload, tags), 24);
    assert_eq!(8 + offset_of!(SpawnPayload, cohort_bucket), 28);
    assert_eq!(8 + offset_of!(SpawnPayload, phys_material), 29);
    assert_eq!(8 + offset_of!(SpawnPayload, spawn_flags), 30);

    assert_eq!(size_of::<Vec3Payload>(), 24);
    assert_eq!(8 + offset_of!(Vec3Payload, v), 8);
    assert_eq!(8 + offset_of!(Vec3Payload, p), 20);

    assert_eq!(size_of::<PoseQuatPayload>(), 24);
    assert_eq!(8 + offset_of!(PoseQuatPayload, pos), 8);
    assert_eq!(8 + offset_of!(PoseQuatPayload, quat_snorm16), 20);
    assert_eq!(8 + offset_of!(PoseQuatPayload, _reserved), 28);

    assert_eq!(size_of::<Sound3DPayload>(), 24);
    assert_eq!(8 + offset_of!(Sound3DPayload, pos), 8);
    assert_eq!(8 + offset_of!(Sound3DPayload, gain_unorm16), 20);
    assert_eq!(8 + offset_of!(Sound3DPayload, pitch_q8_8), 22);
    assert_eq!(8 + offset_of!(Sound3DPayload, duration_ticks), 24);
    assert_eq!(8 + offset_of!(Sound3DPayload, fade_ms), 26);
    assert_eq!(8 + offset_of!(Sound3DPayload, attach_entity), 28);

    assert_eq!(size_of::<FlagsPayload>(), 24);
    assert_eq!(8 + offset_of!(FlagsPayload, set_mask), 8);
    assert_eq!(8 + offset_of!(FlagsPayload, clear_mask), 12);
    assert_eq!(8 + offset_of!(FlagsPayload, _reserved), 16);

    assert_eq!(size_of::<NavPayload>(), 24);
    assert_eq!(8 + offset_of!(NavPayload, coords), 8);
    assert_eq!(8 + offset_of!(NavPayload, arg0), 24);
    assert_eq!(8 + offset_of!(NavPayload, arg1), 28);

    // Arm G: AiPayload (24B @ 8..32)
    assert_eq!(size_of::<AiPayload>(), 24);
    assert_eq!(align_of::<AiPayload>(), 4);
    assert_eq!(8 + offset_of!(AiPayload, pos), 8);
    assert_eq!(8 + offset_of!(AiPayload, scalar), 20);
    assert_eq!(8 + offset_of!(AiPayload, arg0), 24);
    assert_eq!(8 + offset_of!(AiPayload, arg1), 28);

    // Arm H: JointPayload (24B @ 8..32)
    assert_eq!(size_of::<JointPayload>(), 24);
    assert_eq!(align_of::<JointPayload>(), 4);
    assert_eq!(8 + offset_of!(JointPayload, entity_b), 8);
    assert_eq!(8 + offset_of!(JointPayload, anchor_a), 12);
    assert_eq!(8 + offset_of!(JointPayload, axis_snorm16), 24);
    assert_eq!(8 + offset_of!(JointPayload, joint_flags), 30);

    let joint_cmd = GameCommand {
        opcode: GAME_OP_JOINT_CREATE,
        flags: JOINT_KIND_REVOLUTE,
        aux16: 7,
        target: 42,
        payload: GameCommandPayload {
            joint: JointPayload {
                entity_b: 99,
                anchor_a: [0.5, -1.25, 2.0],
                axis_snorm16: [0, 32767, 0],
                joint_flags: JOINT_FLAG_WORLD_ANCHOR | JOINT_FLAG_MOTOR_ENABLED,
            },
        },
    };
    let joint_raw = bytemuck::bytes_of(&joint_cmd);
    assert_eq!(joint_raw.len(), 32);
    let joint_rt: GameCommand = bytemuck::pod_read_unaligned(joint_raw);
    assert_eq!(joint_rt.opcode, GAME_OP_JOINT_CREATE);
    assert_eq!(joint_rt.flags, JOINT_KIND_REVOLUTE);
    assert_eq!(unsafe { joint_rt.payload.joint.entity_b }, 99);
    assert_eq!(
        unsafe { joint_rt.payload.joint.anchor_a },
        [0.5, -1.25, 2.0]
    );
    assert_eq!(
        unsafe { joint_rt.payload.joint.axis_snorm16 },
        [0, 32767, 0]
    );
    assert_eq!(
        unsafe { joint_rt.payload.joint.joint_flags },
        JOINT_FLAG_WORLD_ANCHOR | JOINT_FLAG_MOTOR_ENABLED
    );

    // GameCommandBufferHeader (64B / 64) & GameCommandBuffer (32,832B / 64)
    assert_eq!(size_of::<GameCommandBufferHeader>(), 64);
    assert_eq!(align_of::<GameCommandBufferHeader>(), 64);
    assert_eq!(offset_of!(GameCommandBufferHeader, magic), 0);
    assert_eq!(offset_of!(GameCommandBufferHeader, abi_version), 4);
    assert_eq!(offset_of!(GameCommandBufferHeader, capacity), 8);
    assert_eq!(offset_of!(GameCommandBufferHeader, count), 12);
    assert_eq!(offset_of!(GameCommandBufferHeader, dropped), 16);
    assert_eq!(offset_of!(GameCommandBufferHeader, applied_total), 20);
    assert_eq!(offset_of!(GameCommandBufferHeader, frame_epoch), 24);
    assert_eq!(offset_of!(GameCommandBufferHeader, frame_dt_bits), 28);
    assert_eq!(offset_of!(GameCommandBufferHeader, _reserved), 32);

    assert_eq!(size_of::<GameCommandBuffer>(), 32_832);
    assert_eq!(align_of::<GameCommandBuffer>(), 64);
    assert_eq!(offset_of!(GameCommandBuffer, header), 0);
    assert_eq!(offset_of!(GameCommandBuffer, slots), 64);

    // GameEvent (32B / 32), GameEventBufferHeader (64B / 64), GameEventBuffer (16,448B / 64)
    assert_eq!(size_of::<GameEvent>(), 32);
    assert_eq!(align_of::<GameEvent>(), 32);
    assert_eq!(offset_of!(GameEvent, kind), 0);
    assert_eq!(offset_of!(GameEvent, flags), 1);
    assert_eq!(offset_of!(GameEvent, aux16), 2);
    assert_eq!(offset_of!(GameEvent, a), 4);
    assert_eq!(offset_of!(GameEvent, b), 8);
    assert_eq!(offset_of!(GameEvent, pos), 12);
    assert_eq!(offset_of!(GameEvent, magnitude), 24);
    assert_eq!(offset_of!(GameEvent, tick), 28);

    assert_eq!(size_of::<GameEventBufferHeader>(), 64);
    assert_eq!(align_of::<GameEventBufferHeader>(), 64);
    assert_eq!(offset_of!(GameEventBufferHeader, magic), 0);
    assert_eq!(offset_of!(GameEventBufferHeader, abi_version), 4);
    assert_eq!(offset_of!(GameEventBufferHeader, capacity), 8);
    assert_eq!(offset_of!(GameEventBufferHeader, count), 12);
    assert_eq!(offset_of!(GameEventBufferHeader, dropped), 16);
    assert_eq!(offset_of!(GameEventBufferHeader, frame_epoch), 20);
    assert_eq!(offset_of!(GameEventBufferHeader, _reserved), 24);

    assert_eq!(size_of::<GameEventBuffer>(), 16_448);
    assert_eq!(align_of::<GameEventBuffer>(), 64);
    assert_eq!(offset_of!(GameEventBuffer, header), 0);
    assert_eq!(offset_of!(GameEventBuffer, slots), 64);

    // WorldConfig (256B / 64), DynamicShapeSpec (32B / 16), CohortArchetype (32B / 16),
    // WorldBuildTables (4,096B / 64), GameUiStateBuffer (256B / 64)
    assert_eq!(size_of::<WorldConfig>(), 256);
    assert_eq!(align_of::<WorldConfig>(), 64);
    assert_eq!(offset_of!(WorldConfig, magic), 0);
    assert_eq!(offset_of!(WorldConfig, abi_version), 4);
    assert_eq!(offset_of!(WorldConfig, struct_bytes), 8);
    assert_eq!(offset_of!(WorldConfig, layout_hash_lo), 12);
    assert_eq!(offset_of!(WorldConfig, layout_hash_hi), 16);
    assert_eq!(offset_of!(WorldConfig, mode), 20);
    assert_eq!(offset_of!(WorldConfig, flags), 24);
    assert_eq!(offset_of!(WorldConfig, body_capacity), 28);
    assert_eq!(offset_of!(WorldConfig, light_capacity), 32);
    assert_eq!(offset_of!(WorldConfig, static_box_count), 36);
    assert_eq!(offset_of!(WorldConfig, dynamic_shape_count), 40);
    assert_eq!(offset_of!(WorldConfig, cohort_count), 44);
    assert_eq!(offset_of!(WorldConfig, seed), 48);
    assert_eq!(offset_of!(WorldConfig, fixed_tick_hz), 52);
    assert_eq!(offset_of!(WorldConfig, max_substeps), 54);
    assert_eq!(offset_of!(WorldConfig, solver_iterations), 56);
    assert_eq!(offset_of!(WorldConfig, heap_reserve_mib), 58);
    assert_eq!(offset_of!(WorldConfig, debug_draw_mask), 60);
    assert_eq!(offset_of!(WorldConfig, gravity), 64);
    assert_eq!(offset_of!(WorldConfig, camera_fov_y_rad), 76);
    assert_eq!(offset_of!(WorldConfig, camera_pos), 80);
    assert_eq!(offset_of!(WorldConfig, camera_aspect), 92);
    assert_eq!(offset_of!(WorldConfig, camera_quat), 96);
    assert_eq!(offset_of!(WorldConfig, camera_near), 112);
    assert_eq!(offset_of!(WorldConfig, camera_far), 116);
    assert_eq!(offset_of!(WorldConfig, camera_frustum_pad), 120);
    assert_eq!(offset_of!(WorldConfig, world_bounds_half_extent), 124);
    assert_eq!(offset_of!(WorldConfig, ai_budget), 128);
    assert_eq!(offset_of!(WorldConfig, polish_vram_budget_kib), 192);
    assert_eq!(offset_of!(WorldConfig, polish_target_frame_us), 196);
    assert_eq!(offset_of!(WorldConfig, polish_max_in_flight), 200);
    assert_eq!(offset_of!(WorldConfig, polish_governor_mode), 202);
    assert_eq!(offset_of!(WorldConfig, polish_flags), 203);
    assert_eq!(offset_of!(WorldConfig, nav_cell_size_q8), 204);
    assert_eq!(offset_of!(WorldConfig, nav_max_goals), 206);
    assert_eq!(offset_of!(WorldConfig, nav_flags), 207);
    assert_eq!(offset_of!(WorldConfig, nav_grid_w), 208);
    assert_eq!(offset_of!(WorldConfig, nav_grid_h), 210);
    assert_eq!(offset_of!(WorldConfig, nav_origin_x), 212);
    assert_eq!(offset_of!(WorldConfig, nav_origin_z), 216);
    assert_eq!(offset_of!(WorldConfig, difficulty), 220);
    assert_eq!(offset_of!(WorldConfig, anim_cohort_first), 224);
    assert_eq!(offset_of!(WorldConfig, anim_cohort_count), 228);
    assert_eq!(offset_of!(WorldConfig, anim_chunk_base), 232);
    assert_eq!(offset_of!(WorldConfig, scene_hash_lo), 236);
    assert_eq!(offset_of!(WorldConfig, scene_hash_hi), 240);
    assert_eq!(offset_of!(WorldConfig, _reserved), 244);

    assert_eq!(size_of::<DynamicShapeSpec>(), 32);
    assert_eq!(align_of::<DynamicShapeSpec>(), 16);
    assert_eq!(offset_of!(DynamicShapeSpec, kind), 0);
    assert_eq!(offset_of!(DynamicShapeSpec, phys_material), 1);
    assert_eq!(offset_of!(DynamicShapeSpec, cohort_bucket), 2);
    assert_eq!(offset_of!(DynamicShapeSpec, flags), 3);
    assert_eq!(offset_of!(DynamicShapeSpec, half_extents), 4);
    assert_eq!(offset_of!(DynamicShapeSpec, density), 16);
    assert_eq!(offset_of!(DynamicShapeSpec, friction), 20);
    assert_eq!(offset_of!(DynamicShapeSpec, restitution), 24);
    assert_eq!(offset_of!(DynamicShapeSpec, collision_groups_u32), 28);

    assert_eq!(size_of::<CohortArchetype>(), 32);
    assert_eq!(align_of::<CohortArchetype>(), 16);
    assert_eq!(offset_of!(CohortArchetype, mesh_id), 0);
    assert_eq!(offset_of!(CohortArchetype, material_id), 4);
    assert_eq!(offset_of!(CohortArchetype, flags), 8);
    assert_eq!(offset_of!(CohortArchetype, ai_word), 12);
    assert_eq!(offset_of!(CohortArchetype, bound_radius), 16);
    assert_eq!(offset_of!(CohortArchetype, lod_policy), 20);
    assert_eq!(offset_of!(CohortArchetype, _reserved), 24);

    assert_eq!(size_of::<WorldBuildTables>(), 4096);
    assert_eq!(align_of::<WorldBuildTables>(), 64);
    assert_eq!(offset_of!(WorldBuildTables, shapes), 0);
    assert_eq!(offset_of!(WorldBuildTables, cohorts), 2048);

    assert_eq!(size_of::<GameUiStateBuffer>(), 256);
    assert_eq!(align_of::<GameUiStateBuffer>(), 64);
    assert_eq!(offset_of!(GameUiStateBuffer, slots), 0);

    // Zeroed constructors
    assert!(bytemuck::bytes_of(&SimFeatureTableEntry::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GameCommand::nop())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GameCommandBufferHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GameEvent::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GameEventBufferHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&WorldConfig::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&DynamicShapeSpec::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&CohortArchetype::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&WorldBuildTables::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GameUiStateBuffer::zeroed())
        .iter()
        .all(|&b| b == 0));
}

#[test]
fn verify_unified_v02_collision_anim_nav_and_slice_abi_layouts() {
    // GCOL collision container & SceneInfo
    assert_eq!(GCOL_MAGIC, 0x4C4F_4347);
    assert_eq!(STATIC_BOX_CAPACITY, 1024);
    assert_eq!(STATIC_MAT_DOOR, 3.0);
    assert_eq!(STATIC_MAT_COVER, 4.0);
    assert_eq!(STATIC_MAT_HALL, 5.0);

    assert_eq!(size_of::<GcolHeader>(), 64);
    assert_eq!(align_of::<GcolHeader>(), 8);
    assert_eq!(offset_of!(GcolHeader, magic), 0);
    assert_eq!(offset_of!(GcolHeader, version_major), 4);
    assert_eq!(offset_of!(GcolHeader, version_minor), 6);
    assert_eq!(offset_of!(GcolHeader, flags), 8);
    assert_eq!(offset_of!(GcolHeader, section_count), 12);
    assert_eq!(offset_of!(GcolHeader, header_bytes), 14);
    assert_eq!(offset_of!(GcolHeader, total_bytes), 16);
    assert_eq!(offset_of!(GcolHeader, shape_count), 20);
    assert_eq!(offset_of!(GcolHeader, world_aabb_min), 24);
    assert_eq!(offset_of!(GcolHeader, world_aabb_max), 36);
    assert_eq!(offset_of!(GcolHeader, payload_hash), 48);
    assert_eq!(offset_of!(GcolHeader, cook_info), 56);
    assert_eq!(offset_of!(GcolHeader, _reserved), 60);

    // GCOL payload_hash covers entire blob with bytes 48..56 zeroed
    let mut hdr = GcolHeader::zeroed();
    hdr.magic = GCOL_MAGIC;
    hdr.version_major = GCOL_VERSION_MAJOR;
    hdr.header_bytes = GCOL_HEADER_BYTES as u16;
    hdr.total_bytes = 64;
    let mut blob = bytemuck::bytes_of(&hdr).to_vec();
    let h0 = gcol_compute_blob_hash(&blob);
    // Writing hash into bytes 48..56 must NOT alter computed hash; mutating header field MUST alter it
    blob[48..56].copy_from_slice(&h0.to_le_bytes());
    assert_eq!(gcol_compute_blob_hash(&blob), h0);
    blob[8] ^= 1;
    assert_ne!(gcol_compute_blob_hash(&blob), h0);

    assert_eq!(size_of::<GcolSectionEntry>(), 16);
    assert_eq!(align_of::<GcolSectionEntry>(), 4);
    assert_eq!(offset_of!(GcolSectionEntry, tag), 0);
    assert_eq!(offset_of!(GcolSectionEntry, offset), 4);
    assert_eq!(offset_of!(GcolSectionEntry, size), 8);
    assert_eq!(offset_of!(GcolSectionEntry, count), 12);

    assert_eq!(size_of::<GcolMaterial>(), 16);
    assert_eq!(align_of::<GcolMaterial>(), 4);
    assert_eq!(offset_of!(GcolMaterial, absorption_u16), 0);
    assert_eq!(offset_of!(GcolMaterial, tau_mm), 2);
    assert_eq!(offset_of!(GcolMaterial, friction_u8), 4);
    assert_eq!(offset_of!(GcolMaterial, restitution_u8), 5);
    assert_eq!(offset_of!(GcolMaterial, surface_class), 6);
    assert_eq!(offset_of!(GcolMaterial, mat_flags), 7);
    assert_eq!(offset_of!(GcolMaterial, name_hash), 8);
    assert_eq!(offset_of!(GcolMaterial, _reserved), 12);

    assert_eq!(size_of::<GcolShape>(), 64);
    assert_eq!(align_of::<GcolShape>(), 4);
    assert_eq!(offset_of!(GcolShape, name_hash), 0);
    assert_eq!(offset_of!(GcolShape, kind), 4);
    assert_eq!(offset_of!(GcolShape, material_id), 5);
    assert_eq!(offset_of!(GcolShape, flags), 6);
    assert_eq!(offset_of!(GcolShape, group_id), 8);
    assert_eq!(offset_of!(GcolShape, thickness_override_mm), 10);
    assert_eq!(offset_of!(GcolShape, _reserved0), 12);
    assert_eq!(offset_of!(GcolShape, aabb_min), 16);
    assert_eq!(offset_of!(GcolShape, aabb_max), 28);
    assert_eq!(offset_of!(GcolShape, vert_first), 40);
    assert_eq!(offset_of!(GcolShape, vert_count), 44);
    assert_eq!(offset_of!(GcolShape, idx_first), 48);
    assert_eq!(offset_of!(GcolShape, idx_count), 52);
    assert_eq!(offset_of!(GcolShape, box_ref), 56);
    assert_eq!(offset_of!(GcolShape, _reserved1), 60);

    assert_eq!(size_of::<GcolBox>(), 48);
    assert_eq!(align_of::<GcolBox>(), 4);
    assert_eq!(offset_of!(GcolBox, center), 0);
    assert_eq!(offset_of!(GcolBox, half_extents), 12);
    assert_eq!(offset_of!(GcolBox, quat_xyzw), 24);
    assert_eq!(offset_of!(GcolBox, angle_rad), 40);
    assert_eq!(offset_of!(GcolBox, _reserved), 44);

    assert_eq!(size_of::<SceneInfo>(), 32);
    assert_eq!(align_of::<SceneInfo>(), 16);
    assert_eq!(offset_of!(SceneInfo, status), 0);
    assert_eq!(offset_of!(SceneInfo, shape_count), 4);
    assert_eq!(offset_of!(SceneInfo, tri_count), 8);
    assert_eq!(offset_of!(SceneInfo, hull_count), 12);
    assert_eq!(offset_of!(SceneInfo, box_count), 14);
    assert_eq!(offset_of!(SceneInfo, heap_est_bytes), 16);
    assert_eq!(offset_of!(SceneInfo, hash_lo), 20);
    assert_eq!(offset_of!(SceneInfo, hash_hi), 24);
    assert_eq!(offset_of!(SceneInfo, epoch), 28);

    // RenderAnim & RenderHero
    assert_eq!(RENDER_ANIM_MAGIC, 0x4D4E_4133);
    assert_eq!(RENDER_HERO_TABLE_MAGIC, 0x4F52_4833);
    assert_eq!(RENDER_ANIM_MAX_INSTANCES, 40_960);
    assert_eq!(RENDER_HERO_MAX_COUNT, 32);

    assert_eq!(size_of::<RenderAnimRecord>(), 16);
    assert_eq!(align_of::<RenderAnimRecord>(), 16);
    assert_eq!(offset_of!(RenderAnimRecord, clip_phase_a), 0);
    assert_eq!(offset_of!(RenderAnimRecord, clip_blend_b), 4);
    assert_eq!(offset_of!(RenderAnimRecord, variation), 8);
    assert_eq!(offset_of!(RenderAnimRecord, fx), 12);

    assert_eq!(size_of::<RenderAnimHeader>(), 64);
    assert_eq!(align_of::<RenderAnimHeader>(), 64);
    assert_eq!(offset_of!(RenderAnimHeader, magic), 0);
    assert_eq!(offset_of!(RenderAnimHeader, flags), 4);
    assert_eq!(offset_of!(RenderAnimHeader, anim_buf_byte_offset), 8);
    assert_eq!(offset_of!(RenderAnimHeader, anim_first_instance), 12);
    assert_eq!(offset_of!(RenderAnimHeader, anim_instance_count), 16);
    assert_eq!(offset_of!(RenderAnimHeader, clip_table_hash), 20);
    assert_eq!(offset_of!(RenderAnimHeader, hero_table_byte_offset), 24);
    assert_eq!(offset_of!(RenderAnimHeader, hero_count), 28);
    assert_eq!(offset_of!(RenderAnimHeader, _reserved), 32);

    assert_eq!(size_of::<RenderHeroRecord>(), 64);
    assert_eq!(align_of::<RenderHeroRecord>(), 16);
    assert_eq!(offset_of!(RenderHeroRecord, pos_scale), 0);
    assert_eq!(offset_of!(RenderHeroRecord, rot_quat), 16);
    assert_eq!(offset_of!(RenderHeroRecord, anim), 32);
    assert_eq!(offset_of!(RenderHeroRecord, entity_id), 48);
    assert_eq!(offset_of!(RenderHeroRecord, archetype_id), 52);
    assert_eq!(offset_of!(RenderHeroRecord, flags), 56);
    assert_eq!(offset_of!(RenderHeroRecord, _reserved), 60);

    assert_eq!(size_of::<RenderHeroTable>(), 2112);
    assert_eq!(align_of::<RenderHeroTable>(), 64);
    assert_eq!(offset_of!(RenderHeroTable, magic), 0);
    assert_eq!(offset_of!(RenderHeroTable, count), 4);
    assert_eq!(offset_of!(RenderHeroTable, max_heroes), 8);
    assert_eq!(offset_of!(RenderHeroTable, _pad), 12);
    assert_eq!(offset_of!(RenderHeroTable, heroes), 64);

    // NavInfo (64B / 64) & NavStats (128B / 64)
    assert_eq!(NAV_MAX_CELLS, 65_536);
    assert_eq!(NAV_MAX_SLOTS, 4);
    assert_eq!(NAV_AT_GOAL, 8);
    assert_eq!(NAV_UNREACHED, 254);
    assert_eq!(NAV_WALL, 255);

    assert_eq!(size_of::<NavInfo>(), 64);
    assert_eq!(align_of::<NavInfo>(), 64);
    assert_eq!(offset_of!(NavInfo, magic), 0);
    assert_eq!(offset_of!(NavInfo, version), 4);
    assert_eq!(offset_of!(NavInfo, origin_x), 8);
    assert_eq!(offset_of!(NavInfo, origin_z), 12);
    assert_eq!(offset_of!(NavInfo, cell_m), 16);
    assert_eq!(offset_of!(NavInfo, w), 20);
    assert_eq!(offset_of!(NavInfo, h), 24);
    assert_eq!(offset_of!(NavInfo, slots_live), 28);
    assert_eq!(offset_of!(NavInfo, grid_hash_lo), 32);
    assert_eq!(offset_of!(NavInfo, grid_hash_hi), 36);
    assert_eq!(offset_of!(NavInfo, flags), 40);
    assert_eq!(offset_of!(NavInfo, tile_size), 44);
    assert_eq!(offset_of!(NavInfo, max_slots), 48);
    assert_eq!(offset_of!(NavInfo, _reserved), 52);

    assert_eq!(size_of::<NavStats>(), 128);
    assert_eq!(align_of::<NavStats>(), 64);
    assert_eq!(offset_of!(NavStats, cells_expanded), 0);
    assert_eq!(offset_of!(NavStats, flow_cells), 4);
    assert_eq!(offset_of!(NavStats, slices_pending), 8);
    assert_eq!(offset_of!(NavStats, near_agents), 24);
    assert_eq!(offset_of!(NavStats, hash_candidates), 28);
    assert_eq!(offset_of!(NavStats, arena_peak_bytes), 32);
    assert_eq!(offset_of!(NavStats, tick), 36);
    assert_eq!(offset_of!(NavStats, ring_overflow_dropped), 40);
    assert_eq!(offset_of!(NavStats, cmd_queue_dropped), 44);
    assert_eq!(offset_of!(NavStats, tiled_portal_solves), 48);
    assert_eq!(offset_of!(NavStats, tiled_tile_solves), 52);
    assert_eq!(offset_of!(NavStats, tiled_cache_hits), 56);
    assert_eq!(offset_of!(NavStats, tiled_dirty_tiles), 60);
    assert_eq!(offset_of!(NavStats, tiled_active_goals), 64);
    assert_eq!(offset_of!(NavStats, island_count), 68);
    assert_eq!(offset_of!(NavStats, avoidance_pairs_checked), 72);
    assert_eq!(offset_of!(NavStats, last_avoid_us_q8), 76);
    assert_eq!(offset_of!(NavStats, _reserved), 80);

    // SliceStateHeader (64B / 64)
    assert_eq!(SLICE_STATE_MAGIC, 0x4543_4C53);
    assert_eq!(size_of::<SliceStateHeader>(), 64);
    assert_eq!(align_of::<SliceStateHeader>(), 64);
    assert_eq!(offset_of!(SliceStateHeader, magic), 0);
    assert_eq!(offset_of!(SliceStateHeader, tick), 4);
    assert_eq!(offset_of!(SliceStateHeader, phase), 8);
    assert_eq!(offset_of!(SliceStateHeader, hp), 12);
    assert_eq!(offset_of!(SliceStateHeader, hp_max), 16);
    assert_eq!(offset_of!(SliceStateHeader, score), 20);
    assert_eq!(offset_of!(SliceStateHeader, kills), 24);
    assert_eq!(offset_of!(SliceStateHeader, bullets_alive), 28);
    assert_eq!(offset_of!(SliceStateHeader, wave), 32);
    assert_eq!(offset_of!(SliceStateHeader, boss_hp), 36);
    assert_eq!(offset_of!(SliceStateHeader, boss_hp_max), 40);
    assert_eq!(offset_of!(SliceStateHeader, pulse_cd_s), 44);
    assert_eq!(offset_of!(SliceStateHeader, dash_cd_s), 48);
    assert_eq!(offset_of!(SliceStateHeader, door_progress), 52);
    assert_eq!(offset_of!(SliceStateHeader, flags), 56);
    assert_eq!(offset_of!(SliceStateHeader, enemies_alive), 60);

    // Zeroed constructors
    assert!(bytemuck::bytes_of(&GcolHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GcolSectionEntry::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GcolMaterial::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GcolShape::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&GcolBox::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&SceneInfo::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&RenderAnimRecord::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&RenderAnimHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&RenderHeroRecord::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&RenderHeroTable::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&NavInfo::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&NavStats::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&SliceStateHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
}

#[test]
fn verify_ai_command_event_ranges_world_config_overrides_and_cohort_ai_word() {
    // Backwards-compatible domain blocks: NAV block unchanged, AI nested at 136..=159.
    assert_eq!((GAME_OP_RANGE_NAV_MIN, GAME_OP_RANGE_NAV_MAX), (128, 191));
    assert_eq!((GAME_OP_RANGE_AI_MIN, GAME_OP_RANGE_AI_MAX), (136, 159));
    assert_eq!(GAME_OP_SET_ANIM_CLIP, 14);
    let ai_ops = [
        GAME_OP_AI_CONFIGURE,
        GAME_OP_AI_AGENT_SET,
        GAME_OP_AI_AGENT_REMOVE,
        GAME_OP_AI_FACTION_RELATION,
        GAME_OP_AI_SET_TARGET,
        GAME_OP_AI_MARK_TARGETABLE,
        GAME_OP_AI_EMIT_NOISE,
        GAME_OP_AI_TACTICAL_QUERY,
        GAME_OP_AI_SET_DEBUG_MASK,
        GAME_OP_AI_DEF_SET,
        GAME_OP_AI_SET_LOD_TIER,
    ];
    assert_eq!(
        ai_ops,
        [136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146]
    );
    assert!(ai_ops
        .iter()
        .all(|op| (GAME_OP_RANGE_AI_MIN..=GAME_OP_RANGE_AI_MAX).contains(op)));
    const { assert!(GAME_OP_NAV_SET_AVOIDANCE < GAME_OP_RANGE_AI_MIN) };

    assert_eq!(
        (GAME_EVENT_RANGE_AI_MIN, GAME_EVENT_RANGE_AI_MAX),
        (160, 191)
    );
    let ai_events = [
        GAME_EVENT_AI_TARGET_ACQUIRED,
        GAME_EVENT_AI_TARGET_LOST,
        GAME_EVENT_AI_STATE_CHANGED,
        GAME_EVENT_AI_ATTACK_STARTED,
        GAME_EVENT_AI_DAMAGED,
        GAME_EVENT_AI_KILLED,
        GAME_EVENT_AI_NOISE_HEARD,
        GAME_EVENT_AI_TACTICAL_RESULT,
    ];
    assert_eq!(ai_events, [160, 161, 162, 163, 164, 165, 166, 167]);
    const { assert!(GAME_EVENT_RANGE_ANIM_MAX < GAME_EVENT_RANGE_AI_MIN) };

    assert_eq!(WORLD_FLAG_AI_ENABLED, 1 << 6);
    assert_eq!(WORLD_FLAG_NAV_ENABLED, 1 << 5);

    // WorldConfig v4 (256 B) embeds `ai_budget: AiBudgetConfig` at 128..192 and `debug_draw_mask` at 60..64.
    let mut cfg = WorldConfig::zeroed();
    assert_eq!(cfg.ai_quality_tier(), AI_QUALITY_AUTO);
    cfg.set_ai_quality_tier(AI_QUALITY_MOBILE);
    cfg.set_ai_think_per_tick(300);
    cfg.set_los_rays_per_tick(64);
    cfg.set_nav_slice_cells(1024);
    cfg.set_astar_expansions_per_tick(2048);
    cfg.set_avoid_max_near(9999);
    cfg.set_ai_max_agents(1_000_000);
    cfg.set_ai_debug_mask(DEBUG_MASK_LOS | DEBUG_MASK_TARGETS);
    let bytes = bytemuck::bytes_of(&cfg);
    let word_at = |off: usize| u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
    assert_eq!(word_at(128 + offset_of!(AiBudgetConfig, quality_tier)), 1);
    assert_eq!(
        word_at(128 + offset_of!(AiBudgetConfig, ai_think_per_tick)),
        300
    );
    assert_eq!(
        word_at(128 + offset_of!(AiBudgetConfig, los_rays_per_tick)),
        64
    );
    assert_eq!(
        word_at(128 + offset_of!(AiBudgetConfig, nav_slice_cells)),
        1024
    );
    assert_eq!(
        word_at(128 + offset_of!(AiBudgetConfig, astar_expansions_per_tick)),
        2048
    );
    assert_eq!(
        word_at(128 + offset_of!(AiBudgetConfig, avoid_max_near)),
        9999
    );
    assert_eq!(
        word_at(128 + offset_of!(AiBudgetConfig, max_agents)),
        1_000_000
    );
    assert_eq!(
        word_at(offset_of!(WorldConfig, debug_draw_mask)),
        DEBUG_MASK_LOS | DEBUG_MASK_TARGETS
    );

    let eff = AiBudgetConfig::from_world_config(&cfg);
    assert_eq!(eff.quality_tier, AI_QUALITY_MOBILE);
    assert_eq!(eff.ai_think_per_tick, 300);
    assert_eq!(eff.los_rays_per_tick, 64);
    assert_eq!(eff.nav_slice_cells, 1024);
    assert_eq!(eff.astar_expansions_per_tick, 2048);
    assert_eq!(eff.avoid_max_near, AI_AVOID_MAX_NEAR_CAP, "clamped");
    assert_eq!(eff.max_agents, AI_MAX_AGENTS, "clamped");
    assert_eq!(eff.avoid_k_cand, AiBudgetConfig::mobile().avoid_k_cand);
    assert_eq!(eff.debug_mask, DEBUG_MASK_LOS | DEBUG_MASK_TARGETS);
    cfg.clear_ai_budget_overrides();
    assert_eq!(cfg._reserved, [0; 3]);
    assert_eq!(cfg.ai_budget, AiBudgetConfig::zeroed());
    assert_eq!(
        AiBudgetConfig::from_world_config(&cfg),
        AiBudgetConfig::balanced()
    );

    // CohortArchetype v4 is 32 B; AI binding word lives in `ai_word` (@12).
    let mut ca = CohortArchetype::zeroed();
    assert!(!ca.ai_enabled());
    let w = pack_cohort_ai_word(
        COHORT_AI_FLAG_ENABLED | COHORT_AI_FLAG_TARGETABLE | COHORT_AI_FLAG_NAV,
        AI_BRAIN_UTILITY,
        63,
        42,
        AI_LOD_CROWD,
    );
    ca.set_ai_word(w);
    assert!(ca.ai_enabled() && ca.ai_targetable() && ca.ai_nav());
    assert_eq!(ca.ai_brain(), AI_BRAIN_UTILITY);
    assert_eq!(ca.ai_faction(), 63);
    assert_eq!(ca.ai_archetype(), 42);
    assert_eq!(ca.ai_lod(), AI_LOD_CROWD);
    assert_eq!(
        u32::from_le_bytes(bytemuck::bytes_of(&ca)[12..16].try_into().unwrap()),
        w
    );

    // Agent word round trip.
    let aw = pack_ai_agent_word(
        AI_BRAIN_BEHAVIOR_TREE,
        17,
        AI_LOD_REDUCED,
        AI_AGENT_FLAG_NAV,
    );
    assert_eq!(
        unpack_ai_agent_word(aw),
        (
            AI_BRAIN_BEHAVIOR_TREE,
            17,
            AI_LOD_REDUCED,
            AI_AGENT_FLAG_NAV
        )
    );
}

#[test]
fn verify_ai_budget_stats_info_debug_draw_and_flight_record_layouts() {
    assert_eq!(AI_ABI_VERSION, 0x0001_0000);
    assert_eq!(AI_INFO_MAGIC, u32::from_le_bytes(*b"AII1"));
    assert_eq!(AI_DEBUG_MAGIC, u32::from_le_bytes(*b"DBG1"));
    assert_eq!(
        [
            AI_QUALITY_AUTO,
            AI_QUALITY_MOBILE,
            AI_QUALITY_BALANCED,
            AI_QUALITY_DESKTOP,
            AI_QUALITY_ULTRA
        ],
        [0, 1, 2, 3, 4]
    );
    assert_eq!((AI_MAX_FACTIONS, AI_MAX_ARCHETYPES), (64, 64));
    assert_eq!(
        [
            AI_BRAIN_NONE,
            AI_BRAIN_CROWD_FSM,
            AI_BRAIN_FSM,
            AI_BRAIN_UTILITY,
            AI_BRAIN_BEHAVIOR_TREE
        ],
        [0, 1, 2, 3, 4]
    );
    assert_eq!(
        [AI_LOD_FULL, AI_LOD_REDUCED, AI_LOD_CROWD, AI_LOD_DORMANT],
        [0, 1, 2, 3]
    );
    assert_eq!(DEBUG_DRAW_MAX_PRIMITIVES, 4096);
    assert_eq!(DEBUG_MASK_ALL, 0x7FF);

    // AiBudgetConfig (64B / 16)
    assert_eq!(size_of::<AiBudgetConfig>(), 64);
    assert_eq!(align_of::<AiBudgetConfig>(), 16);
    assert_eq!(offset_of!(AiBudgetConfig, quality_tier), 0);
    assert_eq!(offset_of!(AiBudgetConfig, los_rays_per_tick), 4);
    assert_eq!(offset_of!(AiBudgetConfig, ai_think_per_tick), 8);
    assert_eq!(offset_of!(AiBudgetConfig, astar_expansions_per_tick), 12);
    assert_eq!(offset_of!(AiBudgetConfig, nav_slice_cells), 16);
    assert_eq!(offset_of!(AiBudgetConfig, avoid_max_near), 20);
    assert_eq!(offset_of!(AiBudgetConfig, avoid_k_cand), 24);
    assert_eq!(offset_of!(AiBudgetConfig, max_agents), 28);
    assert_eq!(offset_of!(AiBudgetConfig, noise_events_per_tick), 32);
    assert_eq!(offset_of!(AiBudgetConfig, attack_tokens), 36);
    assert_eq!(offset_of!(AiBudgetConfig, lod_full_radius_m), 40);
    assert_eq!(offset_of!(AiBudgetConfig, lod_reduced_radius_m), 44);
    assert_eq!(offset_of!(AiBudgetConfig, lod_crowd_radius_m), 48);
    assert_eq!(offset_of!(AiBudgetConfig, lod_period_ticks), 52);
    assert_eq!(offset_of!(AiBudgetConfig, debug_mask), 56);
    assert_eq!(offset_of!(AiBudgetConfig, _reserved), 60);
    for (word, off) in [
        (AI_BUDGET_WORD_QUALITY_TIER, 0),
        (AI_BUDGET_WORD_LOS_RAYS_PER_TICK, 4),
        (AI_BUDGET_WORD_AI_THINK_PER_TICK, 8),
        (AI_BUDGET_WORD_ASTAR_EXPANSIONS_PER_TICK, 12),
        (AI_BUDGET_WORD_NAV_SLICE_CELLS, 16),
        (AI_BUDGET_WORD_AVOID_MAX_NEAR, 20),
        (AI_BUDGET_WORD_AVOID_K_CAND, 24),
        (AI_BUDGET_WORD_MAX_AGENTS, 28),
        (AI_BUDGET_WORD_NOISE_EVENTS_PER_TICK, 32),
        (AI_BUDGET_WORD_ATTACK_TOKENS, 36),
        (AI_BUDGET_WORD_LOD_FULL_RADIUS_M, 40),
        (AI_BUDGET_WORD_LOD_REDUCED_RADIUS_M, 44),
        (AI_BUDGET_WORD_LOD_CROWD_RADIUS_M, 48),
        (AI_BUDGET_WORD_LOD_PERIOD_TICKS, 52),
        (AI_BUDGET_WORD_DEBUG_MASK, 56),
    ] {
        assert_eq!(4 * word as usize, off);
    }

    // Presets are monotone from Mobile (Pixel 6) to Ultra (7950X3D) and already sanitized.
    let presets = [
        AiBudgetConfig::mobile(),
        AiBudgetConfig::balanced(),
        AiBudgetConfig::desktop(),
        AiBudgetConfig::ultra(),
    ];
    for (i, p) in presets.iter().enumerate() {
        assert_eq!(p.quality_tier, i as u32 + 1);
        assert_eq!(*p, p.sanitized(), "preset {i} must already be sanitized");
        assert_eq!(AiBudgetConfig::preset(p.quality_tier), *p);
        assert!(p.lod_full_radius_m < p.lod_reduced_radius_m);
        assert!(p.lod_reduced_radius_m < p.lod_crowd_radius_m);
        assert!(p.avoid_k_cand <= AI_AVOID_K_CAND_CAP);
        assert!(p.avoid_max_near <= AI_AVOID_MAX_NEAR_CAP);
        assert!(p.max_agents <= AI_MAX_AGENTS);
    }
    for w in presets.windows(2) {
        assert!(w[0].los_rays_per_tick <= w[1].los_rays_per_tick);
        assert!(w[0].ai_think_per_tick <= w[1].ai_think_per_tick);
        assert!(w[0].astar_expansions_per_tick <= w[1].astar_expansions_per_tick);
        assert!(w[0].max_agents <= w[1].max_agents);
    }
    assert_eq!(
        AiBudgetConfig::preset(AI_QUALITY_AUTO),
        AiBudgetConfig::balanced()
    );
    assert_eq!(AiBudgetConfig::preset(99), AiBudgetConfig::balanced());
    assert_eq!(AiBudgetConfig::default(), AiBudgetConfig::balanced());

    // Sanitize clamps hostile values without panicking.
    let mut hostile = AiBudgetConfig::zeroed();
    hostile.quality_tier = 77;
    hostile.nav_slice_cells = u32::MAX;
    hostile.avoid_k_cand = 1000;
    hostile.lod_full_radius_m = f32::NAN;
    hostile.lod_reduced_radius_m = -5.0;
    hostile.lod_crowd_radius_m = f32::INFINITY;
    hostile.debug_mask = u32::MAX;
    hostile._reserved = 9;
    let s = hostile.sanitized();
    assert_eq!(s.quality_tier, AI_QUALITY_BALANCED);
    assert_eq!(s.nav_slice_cells, AI_NAV_SLICE_CELLS_MAX);
    assert_eq!(s.avoid_k_cand, AI_AVOID_K_CAND_CAP);
    assert!(s.los_rays_per_tick >= 1 && s.ai_think_per_tick >= 1 && s.max_agents >= 1);
    assert!(s.lod_full_radius_m.is_finite() && s.lod_crowd_radius_m.is_finite());
    assert!(s.lod_full_radius_m <= s.lod_reduced_radius_m);
    assert!(s.lod_reduced_radius_m <= s.lod_crowd_radius_m);
    assert!(s.lod_period_ticks.iter().all(|&p| p >= 1));
    assert_eq!(s.debug_mask, DEBUG_MASK_ALL);
    assert_eq!(s._reserved, 0);

    // LOD classification & word access.
    let b = AiBudgetConfig::balanced();
    assert_eq!(b.lod_for_dist_sq(0.0), AI_LOD_FULL);
    assert_eq!(b.lod_for_dist_sq(30.0 * 30.0), AI_LOD_REDUCED);
    assert_eq!(b.lod_for_dist_sq(100.0 * 100.0), AI_LOD_CROWD);
    assert_eq!(b.lod_for_dist_sq(500.0 * 500.0), AI_LOD_DORMANT);
    assert_eq!(b.lod_for_dist_sq(f32::NAN), AI_LOD_DORMANT);
    let mut bw = b;
    assert_eq!(bw.word(AI_BUDGET_WORD_LOS_RAYS_PER_TICK), Some(128));
    assert!(bw.set_word(AI_BUDGET_WORD_LOS_RAYS_PER_TICK, 77));
    assert_eq!(bw.los_rays_per_tick, 77);
    assert!(bw.set_word(AI_BUDGET_WORD_LOD_FULL_RADIUS_M, 12.5f32.to_bits()));
    assert_eq!(bw.lod_full_radius_m, 12.5);
    assert!(!bw.set_word(AI_BUDGET_WORD_COUNT, 1));
    assert!(!bw.set_word(AI_CONFIGURE_APPLY_PRESET, 1));
    assert_eq!(bw.word(16), None);

    // AiStats (64B / 16)
    assert_eq!(size_of::<AiStats>(), 64);
    assert_eq!(align_of::<AiStats>(), 16);
    assert_eq!(offset_of!(AiStats, active_agents), 0);
    assert_eq!(offset_of!(AiStats, targetable_entities), 4);
    assert_eq!(offset_of!(AiStats, thinks_this_tick), 8);
    assert_eq!(offset_of!(AiStats, los_rays_this_tick), 12);
    assert_eq!(offset_of!(AiStats, noise_events_this_tick), 16);
    assert_eq!(offset_of!(AiStats, astar_expansions_this_tick), 20);
    assert_eq!(offset_of!(AiStats, attack_tokens_active), 24);
    assert_eq!(offset_of!(AiStats, tick), 28);
    assert_eq!(offset_of!(AiStats, lod_counts), 32);
    assert_eq!(offset_of!(AiStats, flight_record_cursor), 48);
    assert_eq!(offset_of!(AiStats, debug_primitives_written), 52);
    assert_eq!(offset_of!(AiStats, thinks_deferred), 56);

    // AiInfo (160B / 16)
    assert_eq!(size_of::<AiInfo>(), 160);
    assert_eq!(align_of::<AiInfo>(), 16);
    assert_eq!(offset_of!(AiInfo, magic), 0);
    assert_eq!(offset_of!(AiInfo, version), 4);
    assert_eq!(offset_of!(AiInfo, flags), 8);
    assert_eq!(offset_of!(AiInfo, agent_capacity), 12);
    assert_eq!(offset_of!(AiInfo, faction_count), 16);
    assert_eq!(offset_of!(AiInfo, archetype_count), 20);
    assert_eq!(offset_of!(AiInfo, debug_mask), 24);
    assert_eq!(offset_of!(AiInfo, flight_record_capacity), 28);
    assert_eq!(offset_of!(AiInfo, budget), 32);
    assert_eq!(offset_of!(AiInfo, stats), 96);

    // DebugDrawPrimitive (32B / 16), DebugDrawBufferHeader (64B / 64), DebugDrawBuffer (131,136B / 64)
    assert_eq!(size_of::<DebugDrawPrimitive>(), 32);
    assert_eq!(align_of::<DebugDrawPrimitive>(), 16);
    assert_eq!(offset_of!(DebugDrawPrimitive, kind), 0);
    assert_eq!(offset_of!(DebugDrawPrimitive, flags), 1);
    assert_eq!(offset_of!(DebugDrawPrimitive, category), 2);
    assert_eq!(offset_of!(DebugDrawPrimitive, color_rgba8), 4);
    assert_eq!(offset_of!(DebugDrawPrimitive, p0), 8);
    assert_eq!(offset_of!(DebugDrawPrimitive, p1), 20);

    assert_eq!(size_of::<DebugDrawBufferHeader>(), 64);
    assert_eq!(align_of::<DebugDrawBufferHeader>(), 64);
    assert_eq!(offset_of!(DebugDrawBufferHeader, magic), 0);
    assert_eq!(offset_of!(DebugDrawBufferHeader, version), 4);
    assert_eq!(offset_of!(DebugDrawBufferHeader, capacity), 8);
    assert_eq!(offset_of!(DebugDrawBufferHeader, count), 12);
    assert_eq!(offset_of!(DebugDrawBufferHeader, dropped), 16);
    assert_eq!(offset_of!(DebugDrawBufferHeader, category_mask), 20);
    assert_eq!(offset_of!(DebugDrawBufferHeader, frame_epoch), 24);
    assert_eq!(offset_of!(DebugDrawBufferHeader, tick), 28);
    assert_eq!(offset_of!(DebugDrawBufferHeader, _reserved), 32);

    assert_eq!(size_of::<DebugDrawBuffer>(), 131_136);
    assert_eq!(align_of::<DebugDrawBuffer>(), 64);
    assert_eq!(offset_of!(DebugDrawBuffer, header), 0);
    assert_eq!(offset_of!(DebugDrawBuffer, prims), 64);

    // AiFlightRecord (32B / 16)
    assert_eq!(size_of::<AiFlightRecord>(), 32);
    assert_eq!(align_of::<AiFlightRecord>(), 16);
    assert_eq!(offset_of!(AiFlightRecord, tick), 0);
    assert_eq!(offset_of!(AiFlightRecord, entity), 4);
    assert_eq!(offset_of!(AiFlightRecord, kind), 8);
    assert_eq!(offset_of!(AiFlightRecord, brain_kind), 9);
    assert_eq!(offset_of!(AiFlightRecord, from_state), 10);
    assert_eq!(offset_of!(AiFlightRecord, to_state), 11);
    assert_eq!(offset_of!(AiFlightRecord, target), 12);
    assert_eq!(offset_of!(AiFlightRecord, pos), 16);
    assert_eq!(offset_of!(AiFlightRecord, value), 28);

    // Strict `.bss` zeroed constructors.
    assert!(bytemuck::bytes_of(&AiBudgetConfig::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AiStats::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AiInfo::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&DebugDrawPrimitive::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&DebugDrawBufferHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&AiFlightRecord::zeroed())
        .iter()
        .all(|&b| b == 0));
    // SAFETY: `DebugDrawBuffer` is `Zeroable`; heap-allocate to avoid staging 128 KiB on the stack.
    let mut ring: Box<DebugDrawBuffer> = unsafe {
        let layout = std::alloc::Layout::new::<DebugDrawBuffer>();
        let ptr = std::alloc::alloc_zeroed(layout) as *mut DebugDrawBuffer;
        assert!(!ptr.is_null());
        Box::from_raw(ptr)
    };
    assert!(bytemuck::bytes_of(&*ring).iter().all(|&b| b == 0));

    // Debug ring: category filtering + capacity overflow accounting.
    ring.begin_frame(DEBUG_MASK_LOS, 3, 9);
    assert_eq!(ring.header.magic, AI_DEBUG_MAGIC);
    assert_eq!(ring.header.capacity, DEBUG_DRAW_MAX_PRIMITIVES as u32);
    let los_cat = DEBUG_MASK_LOS.trailing_zeros() as u16;
    let nav_cat = DEBUG_MASK_NAV_PATH.trailing_zeros() as u16;
    assert!(ring.push(DebugDrawPrimitive::line(
        los_cat, 0xFF00FF00, [0.0; 3], [1.0; 3]
    )));
    assert!(!ring.push(DebugDrawPrimitive::sphere(
        nav_cat, 0xFFFFFFFF, [0.0; 3], 1.0
    )));
    assert!(!ring.push(DebugDrawPrimitive::line(99, 0, [0.0; 3], [0.0; 3])));
    assert_eq!(ring.header.count, 1);
    assert_eq!(ring.prims[0].kind, DEBUG_PRIM_LINE);
    for _ in 1..DEBUG_DRAW_MAX_PRIMITIVES {
        assert!(ring.push(DebugDrawPrimitive::line(los_cat, 1, [0.0; 3], [0.0; 3])));
    }
    assert!(!ring.push(DebugDrawPrimitive::line(los_cat, 1, [0.0; 3], [0.0; 3])));
    assert_eq!(ring.header.count, DEBUG_DRAW_MAX_PRIMITIVES as u32);
    assert_eq!(ring.header.dropped, 1);
}

#[test]
fn verify_nav_info_flags_and_stats_extension_words() {
    assert_eq!(NAV_MAX_DYNAMIC_GOALS, 32);
    assert_eq!(NAV_INFO_FLAG_SLOT_READY_MASK, 0x0000_000F);
    assert_eq!(NAV_INFO_FLAG_SLOT_BUILDING_MASK, 0x0000_00F0);
    assert_eq!(NAV_INFO_FLAG_RING_OVERFLOW, 1 << 8);
    assert_eq!(NAV_INFO_FLAG_UNREACHABLE_GOAL, 1 << 9);
    assert_eq!(NAV_INFO_FLAG_QUEUE_DROPPED, 1 << 10);
    assert_eq!(NAV_INFO_FLAG_TILED_CACHE, 1 << 11);

    let mut info = NavInfo::zeroed();
    info.flags = NavInfo::pack_flags(
        0b1011,
        0b0100,
        NAV_INFO_FLAG_RING_OVERFLOW | NAV_INFO_FLAG_TILED_CACHE | 0xF,
    );
    assert_eq!(info.slot_ready_mask(), 0b1011);
    assert_eq!(info.slot_building_mask(), 0b0100);
    assert_ne!(info.flags & NAV_INFO_FLAG_RING_OVERFLOW, 0);
    assert_ne!(info.flags & NAV_INFO_FLAG_TILED_CACHE, 0);
    assert_eq!(info.flags & NAV_INFO_FLAG_QUEUE_DROPPED, 0);
    assert_eq!(size_of::<NavInfo>(), 64);

    let mut stats = NavStats::zeroed();
    stats.set_ring_overflow_dropped(12);
    stats.set_cmd_queue_dropped(3);
    assert_eq!(stats.ring_overflow_dropped(), 12);
    assert_eq!(stats.cmd_queue_dropped(), 3);
    let raw = bytemuck::bytes_of(&stats);
    assert_eq!(u32::from_le_bytes(raw[40..44].try_into().unwrap()), 12);
    assert_eq!(u32::from_le_bytes(raw[44..48].try_into().unwrap()), 3);
    assert_eq!(size_of::<NavStats>(), 128);
}

#[test]
fn verify_v03_physics_query_and_game_extensions() {
    assert_eq!(PHYSICS_QUERY_MAGIC, u32::from_le_bytes(*b"PQY1"));
    assert_eq!(PHYSICS_QUERY_MAGIC, 0x3159_5150);
    assert_eq!(PHYSICS_QUERY_REQ_CAP, 256);
    assert_eq!(PHYSICS_QUERY_HIT_CAP, 512);
    assert_eq!(
        [
            PHYSICS_QUERY_NONE,
            PHYSICS_QUERY_RAY_CLOSEST,
            PHYSICS_QUERY_RAY_ANY,
            PHYSICS_QUERY_SPHERE_CAST,
            PHYSICS_QUERY_CAPSULE_CAST,
            PHYSICS_QUERY_BOX_CAST,
            PHYSICS_QUERY_SPHERE_OVERLAP,
            PHYSICS_QUERY_POINT_PROJECT,
        ],
        [0, 1, 2, 3, 4, 5, 6, 7]
    );
    assert_eq!(
        [
            PQ_FLAG_SOLID,
            PQ_FLAG_INCLUDE_SENSORS,
            PQ_FLAG_STATIC_ONLY,
            PQ_FLAG_DYNAMIC_ONLY,
        ],
        [1, 2, 4, 8]
    );
    assert_eq!(
        [
            PQ_HIT_VALID,
            PQ_HIT_STATIC,
            PQ_HIT_DYNAMIC,
            PQ_HIT_SENSOR,
            PQ_HIT_STARTED_INSIDE,
        ],
        [1, 2, 4, 8, 16]
    );

    // PhysicsQueryRequest (64B / 16)
    assert_eq!(size_of::<PhysicsQueryRequest>(), 64);
    assert_eq!(align_of::<PhysicsQueryRequest>(), 16);
    assert_eq!(offset_of!(PhysicsQueryRequest, kind), 0);
    assert_eq!(offset_of!(PhysicsQueryRequest, flags), 1);
    assert_eq!(offset_of!(PhysicsQueryRequest, max_hits), 2);
    assert_eq!(offset_of!(PhysicsQueryRequest, groups_u32), 4);
    assert_eq!(offset_of!(PhysicsQueryRequest, exclude_entity), 8);
    assert_eq!(offset_of!(PhysicsQueryRequest, max_toi), 12);
    assert_eq!(offset_of!(PhysicsQueryRequest, origin), 16);
    assert_eq!(offset_of!(PhysicsQueryRequest, user_tag), 28);
    assert_eq!(offset_of!(PhysicsQueryRequest, dir), 32);
    assert_eq!(offset_of!(PhysicsQueryRequest, shape_extents), 44);
    assert_eq!(offset_of!(PhysicsQueryRequest, quat_snorm16), 56);
    assert_eq!(
        PhysicsQueryRequest::zeroed().decoded_quat(),
        [0.0, 0.0, 0.0, 1.0]
    );

    // PhysicsQueryHit (64B / 16)
    assert_eq!(size_of::<PhysicsQueryHit>(), 64);
    assert_eq!(align_of::<PhysicsQueryHit>(), 16);
    assert_eq!(offset_of!(PhysicsQueryHit, entity_handle), 0);
    assert_eq!(offset_of!(PhysicsQueryHit, static_shape_idx), 4);
    assert_eq!(offset_of!(PhysicsQueryHit, toi), 8);
    assert_eq!(offset_of!(PhysicsQueryHit, flags), 12);
    assert_eq!(offset_of!(PhysicsQueryHit, point), 16);
    assert_eq!(offset_of!(PhysicsQueryHit, material_id), 28);
    assert_eq!(offset_of!(PhysicsQueryHit, normal), 32);
    assert_eq!(offset_of!(PhysicsQueryHit, req_index), 44);
    assert_eq!(offset_of!(PhysicsQueryHit, triangle_idx), 48);
    assert_eq!(offset_of!(PhysicsQueryHit, collider_groups), 52);
    assert_eq!(offset_of!(PhysicsQueryHit, user_flags), 56);
    assert_eq!(offset_of!(PhysicsQueryHit, _reserved), 60);

    // PhysicsQueryHeader (64B / 64) & PhysicsQueryBuffer (49,216B / 64)
    assert_eq!(size_of::<PhysicsQueryHeader>(), 64);
    assert_eq!(align_of::<PhysicsQueryHeader>(), 64);
    assert_eq!(offset_of!(PhysicsQueryHeader, magic), 0);
    assert_eq!(offset_of!(PhysicsQueryHeader, abi_version), 4);
    assert_eq!(offset_of!(PhysicsQueryHeader, req_cap), 8);
    assert_eq!(offset_of!(PhysicsQueryHeader, hit_cap), 12);
    assert_eq!(offset_of!(PhysicsQueryHeader, req_count), 16);
    assert_eq!(offset_of!(PhysicsQueryHeader, hit_count), 20);
    assert_eq!(offset_of!(PhysicsQueryHeader, dropped_hits), 24);
    assert_eq!(offset_of!(PhysicsQueryHeader, tick), 28);
    assert_eq!(offset_of!(PhysicsQueryHeader, _reserved), 32);

    assert_eq!(size_of::<PhysicsQueryBuffer>(), 49_216);
    assert_eq!(align_of::<PhysicsQueryBuffer>(), 64);
    assert_eq!(offset_of!(PhysicsQueryBuffer, header), 0);
    assert_eq!(offset_of!(PhysicsQueryBuffer, requests), 64);
    assert_eq!(offset_of!(PhysicsQueryBuffer, hits), 16_448);

    assert!(bytemuck::bytes_of(&PhysicsQueryRequest::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&PhysicsQueryHit::zeroed())
        .iter()
        .all(|&b| b == 0));
    assert!(bytemuck::bytes_of(&PhysicsQueryHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    let pq_buf = PhysicsQueryBuffer::zeroed();
    assert!(bytemuck::bytes_of(&pq_buf).iter().all(|&b| b == 0));

    // v0.3 Game opcodes & flags
    assert_eq!(WORLD_FLAG_HIERARCHY_ENABLED, 1 << 7);
    assert_eq!(
        [
            SHAPE_FLAG_CCD,
            SHAPE_FLAG_SENSOR,
            SHAPE_FLAG_KINEMATIC_POS,
            SHAPE_FLAG_KINEMATIC_VEL,
            SHAPE_FLAG_LOCK_ROT_X,
            SHAPE_FLAG_LOCK_ROT_Y,
            SHAPE_FLAG_LOCK_ROT_Z,
            SHAPE_FLAG_LOCK_TRANS_Y,
        ],
        [1, 2, 4, 8, 16, 32, 64, 128]
    );
    assert_eq!(
        [
            BODY_CONFIG_FLAG_CCD,
            BODY_CONFIG_FLAG_SENSOR,
            BODY_CONFIG_FLAG_KINEMATIC_POS,
            BODY_CONFIG_FLAG_KINEMATIC_VEL,
            BODY_CONFIG_FLAG_LOCK_ROT_X,
            BODY_CONFIG_FLAG_LOCK_ROT_Y,
            BODY_CONFIG_FLAG_LOCK_ROT_Z,
            BODY_CONFIG_FLAG_LOCK_TRANS_Y,
            BODY_CONFIG_FLAG_DYNAMIC,
            BODY_CONFIG_FLAG_APPLY_DAMPING,
            BODY_CONFIG_FLAG_APPLY_GRAVITY_SCALE,
            BODY_CONFIG_FLAG_APPLY_GROUPS,
            BODY_CONFIG_FLAG_WAKE,
        ],
        [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096]
    );
    assert_eq!(
        [
            GAME_OP_SET_BODY_CONFIG,
            GAME_OP_CHAR_CREATE,
            GAME_OP_CHAR_MOVE,
            GAME_OP_CHAR_REMOVE,
            GAME_OP_JOINT_CREATE,
            GAME_OP_JOINT_SET_MOTOR,
            GAME_OP_JOINT_REMOVE,
            GAME_OP_SET_PARENT,
            GAME_OP_SET_LOCAL_POSE,
            GAME_OP_NAV_SET_TILED_GOAL,
        ],
        [15, 16, 17, 18, 19, 20, 21, 22, 23, 24]
    );
    assert_eq!(
        [
            JOINT_KIND_FIXED,
            JOINT_KIND_REVOLUTE,
            JOINT_KIND_SPHERICAL,
            JOINT_KIND_PRISMATIC,
            JOINT_KIND_SPRING,
        ],
        [0, 1, 2, 3, 4]
    );
    assert_eq!(
        [
            JOINT_FLAG_WORLD_ANCHOR,
            JOINT_FLAG_CONTACTS_ENABLED,
            JOINT_FLAG_MOTOR_ENABLED,
            JOINT_FLAG_LIMITS_ENABLED,
            JOINT_FLAG_WAKE_BODIES,
            JOINT_FLAG_BREAKABLE,
        ],
        [1, 2, 4, 8, 16, 32]
    );
    assert_eq!(
        [
            PARENT_FLAG_KEEP_WORLD_POSE,
            PARENT_FLAG_INHERIT_ROT,
            PARENT_FLAG_INHERIT_SCALE,
        ],
        [1, 2, 4]
    );
    let packed_groups = pack_collision_groups(0x00A5, 0x003C);
    assert_eq!(packed_groups, 0x00A5_003C);
    assert_eq!(unpack_collision_groups(packed_groups), (0x00A5, 0x003C));
}

#[test]
fn verify_v070_abi_v4_contracts_and_prev_transforms_rejection() {
    // ABI v4 (0x0004_0000) promotes WorldConfig (256 B), NavInfo (64 B), NavStats (128 B),
    // RenderFrameHeader (128 B), PhysicsQueryRequest/Hit (64 B), and SimFeatureTableEntry (32 B).
    // FEATURE_PREV_TRANSFORMS remains permanently rejected in favor of Feature 11
    // (FEATURE_RENDER_ENTITY_META + lazy GPU CohortEntityHistorySystem).
    const _: () = assert!(GERRY_ABI_VERSION == 0x0004_0000);
    const _: () = assert!(GERRY_ABI_LAYOUT_HASH != 0);
    const _: () = assert!(core::mem::size_of::<RenderFrameHeader>() == 128);
    const _: () = assert!(core::mem::size_of::<[u32; RENDER_ENTITY_META_MAX_ENTRIES]>() == 262_144);
    const _: () = assert!(FEATURE_RENDER_ENTITY_META == 11);
    const _: () = assert!(RENDER_META_ABI_VERSION == 0x0001_0000);
    const _: () = assert!(core::mem::size_of::<WorldConfig>() == 256);
    const _: () = assert!(core::mem::size_of::<NavInfo>() == 64);
    const _: () = assert!(core::mem::size_of::<NavStats>() == 128);

    assert_eq!(GERRY_ABI_VERSION, 0x0004_0000);
    assert_eq!(GERRY_ABI_LAYOUT_HASH_LO, GERRY_ABI_LAYOUT_HASH as u32);
    assert_eq!(
        GERRY_ABI_LAYOUT_HASH_HI,
        (GERRY_ABI_LAYOUT_HASH >> 32) as u32
    );
    assert_eq!(FEATURE_RENDER_ENTITY_META, 11);
    assert_eq!(RENDER_META_ABI_VERSION, 0x0001_0000);
}

#[test]
fn verify_v065_polish_abi_contracts() {
    assert_eq!(GERRY_ABI_VERSION, 0x0004_0000);
    assert_eq!(FEATURE_POLISH, 12);
    assert!(FEATURE_POLISH < SIM_FEATURE_TABLE_MAX_ENTRIES as u32);
    assert_eq!(POLISH_ABI_VERSION, 0x0001_0000);
    assert_eq!(POLISH_MAGIC, 0x504F_4C49);
    assert_eq!(POLISH_CMD_RING_MAGIC, 0x5043_4D44);
    assert_eq!(POLISH_MAX_RESIDENCY_CMDS, 128);
    assert_eq!(POLISH_MAX_TELEMETRY_FRAMES, 256);
    assert_eq!(POLISH_MAX_BUCKET_SPECS, 256);
    assert_eq!(POLISH_Q8_ONE, 256);

    assert_eq!(
        [
            POLISH_SNAPSHOT_FLAG_ENABLED,
            POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK,
            POLISH_SNAPSHOT_FLAG_LOCK_CULL,
            POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED,
        ],
        [1, 2, 4, 8]
    );
    assert_eq!(
        [
            POLISH_BOOT_PHASE_IDLE,
            POLISH_BOOT_PHASE_BOOTSTRAP,
            POLISH_BOOT_PHASE_WASM_DEVICE,
            POLISH_BOOT_PHASE_SCENE_DECODE,
            POLISH_BOOT_PHASE_PRE_INSTANTIATE,
            POLISH_BOOT_PHASE_PIPELINE_WARMUP,
            POLISH_BOOT_PHASE_READY,
        ],
        [0, 1, 2, 3, 4, 5, 6]
    );
    assert_eq!(
        [
            POLISH_COMPILE_STAGE_CANVAS_2D,
            POLISH_COMPILE_STAGE_MESH_LOAD,
            POLISH_COMPILE_STAGE_SURFACE_ADD,
            POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS,
            POLISH_COMPILE_STAGE_ASYNC_SPEC,
        ],
        [0, 1, 2, 3, 4]
    );
    assert_eq!(
        [POLISH_BOUND_BALANCED, POLISH_BOUND_GPU, POLISH_BOUND_CPU],
        [0, 1, 2]
    );
    assert_eq!(
        [
            POLISH_RESIDENCY_OP_NONE,
            POLISH_RESIDENCY_OP_LOAD,
            POLISH_RESIDENCY_OP_UPGRADE_LOD,
            POLISH_RESIDENCY_OP_DOWNGRADE_LOD,
            POLISH_RESIDENCY_OP_EVICT,
            POLISH_RESIDENCY_OP_RETIRE_DISPOSE,
        ],
        [0, 1, 2, 3, 4, 5]
    );
    assert_eq!(
        [
            POLISH_RESIDENCY_FLAG_PINNED,
            POLISH_RESIDENCY_FLAG_CHUNK_LOD,
            POLISH_RESIDENCY_FLAG_KTX2_TEX,
            POLISH_RESIDENCY_FLAG_GLB_MESH,
        ],
        [1, 2, 4, 8]
    );

    // PolishSnapshot (512 B / align 64, zero implicit padding)
    assert_eq!(size_of::<PolishSnapshot>(), 512);
    assert_eq!(align_of::<PolishSnapshot>(), 64);
    assert_eq!(offset_of!(PolishSnapshot, magic), 0);
    assert_eq!(offset_of!(PolishSnapshot, version), 4);
    assert_eq!(offset_of!(PolishSnapshot, flags), 8);
    assert_eq!(offset_of!(PolishSnapshot, boot_phase), 12);
    assert_eq!(offset_of!(PolishSnapshot, boot_progress_bps), 16);
    assert_eq!(offset_of!(PolishSnapshot, compile_canvas_2d), 20);
    assert_eq!(offset_of!(PolishSnapshot, compile_mesh_load), 24);
    assert_eq!(offset_of!(PolishSnapshot, compile_surface_add), 28);
    assert_eq!(offset_of!(PolishSnapshot, compile_draw_miss), 32);
    assert_eq!(offset_of!(PolishSnapshot, compile_async_spec), 36);
    assert_eq!(offset_of!(PolishSnapshot, frame_p50_us), 40);
    assert_eq!(offset_of!(PolishSnapshot, frame_p95_us), 44);
    assert_eq!(offset_of!(PolishSnapshot, frame_p99_us), 48);
    assert_eq!(offset_of!(PolishSnapshot, frame_max_us), 52);
    assert_eq!(offset_of!(PolishSnapshot, gpu_p95_us), 56);
    assert_eq!(offset_of!(PolishSnapshot, hitch_count), 60);
    assert_eq!(offset_of!(PolishSnapshot, render_scale_q8), 64);
    assert_eq!(offset_of!(PolishSnapshot, lod_bias_q8), 66);
    assert_eq!(offset_of!(PolishSnapshot, vfx_budget_q8), 68);
    assert_eq!(offset_of!(PolishSnapshot, governor_tier), 70);
    assert_eq!(offset_of!(PolishSnapshot, bound_classification), 71);
    assert_eq!(offset_of!(PolishSnapshot, vram_used_kib), 72);
    assert_eq!(offset_of!(PolishSnapshot, vram_budget_kib), 76);
    assert_eq!(offset_of!(PolishSnapshot, residency_evictions), 80);
    assert_eq!(offset_of!(PolishSnapshot, residency_in_flight), 84);
    assert_eq!(offset_of!(PolishSnapshot, subpixel_culled_count), 88);
    assert_eq!(offset_of!(PolishSnapshot, lod_transitions_frame), 92);
    assert_eq!(offset_of!(PolishSnapshot, pending_cmd_count), 96);
    assert_eq!(offset_of!(PolishSnapshot, sim_p95_us), 100);
    assert_eq!(offset_of!(PolishSnapshot, encode_p95_us), 104);
    assert_eq!(offset_of!(PolishSnapshot, post_rebuild_miss_count), 108);
    assert_eq!(offset_of!(PolishSnapshot, _reserved_tail), 112);
    assert_eq!(offset_of!(PolishSnapshot, bucket_lod_tier), 256);

    assert!(bytemuck::bytes_of(&PolishSnapshot::zeroed())
        .iter()
        .all(|&b| b == 0));
    let init_snap = PolishSnapshot::initial();
    assert_eq!(init_snap.magic, POLISH_MAGIC);
    assert_eq!(init_snap.version, POLISH_ABI_VERSION);
    assert_eq!(init_snap.render_scale_q8, 256);
    assert_eq!(init_snap.lod_bias_q8, 256);
    assert_eq!(init_snap.vfx_budget_q8, 256);
    assert_eq!(init_snap.bound_classification, POLISH_BOUND_BALANCED);
    let snap_raw = bytemuck::bytes_of(&init_snap);
    assert_eq!(snap_raw.len(), 512);
    let snap_rt: PolishSnapshot = bytemuck::pod_read_unaligned(snap_raw);
    assert_eq!(snap_rt, init_snap);

    // PolishResidencyCmd (16 B / align 16)
    assert_eq!(size_of::<PolishResidencyCmd>(), 16);
    assert_eq!(align_of::<PolishResidencyCmd>(), 16);
    assert_eq!(offset_of!(PolishResidencyCmd, asset_id), 0);
    assert_eq!(offset_of!(PolishResidencyCmd, op), 4);
    assert_eq!(offset_of!(PolishResidencyCmd, target_tier), 5);
    assert_eq!(offset_of!(PolishResidencyCmd, flags), 6);
    assert_eq!(offset_of!(PolishResidencyCmd, est_bytes), 8);
    assert_eq!(offset_of!(PolishResidencyCmd, priority_q16), 12);
    assert!(bytemuck::bytes_of(&PolishResidencyCmd::zeroed())
        .iter()
        .all(|&b| b == 0));

    let cmd_entry = PolishResidencyCmd {
        asset_id: 0x0010_0042,
        op: POLISH_RESIDENCY_OP_UPGRADE_LOD,
        target_tier: 1,
        flags: POLISH_RESIDENCY_FLAG_PINNED | POLISH_RESIDENCY_FLAG_KTX2_TEX,
        est_bytes: 1_048_576,
        priority_q16: 0x0002_8000,
    };
    let cmd_rt: PolishResidencyCmd = bytemuck::pod_read_unaligned(bytemuck::bytes_of(&cmd_entry));
    assert_eq!(cmd_rt, cmd_entry);

    // PolishCmdRingHeader (16 B / align 16) & PolishCmdRingBuffer (2,064 B / align 16)
    assert_eq!(size_of::<PolishCmdRingHeader>(), 16);
    assert_eq!(align_of::<PolishCmdRingHeader>(), 16);
    assert_eq!(offset_of!(PolishCmdRingHeader, magic), 0);
    assert_eq!(offset_of!(PolishCmdRingHeader, version), 4);
    assert_eq!(offset_of!(PolishCmdRingHeader, capacity), 8);
    assert_eq!(offset_of!(PolishCmdRingHeader, count), 12);
    assert!(bytemuck::bytes_of(&PolishCmdRingHeader::zeroed())
        .iter()
        .all(|&b| b == 0));
    let ring_init = PolishCmdRingHeader::initial();
    assert_eq!(ring_init.magic, POLISH_CMD_RING_MAGIC);
    assert_eq!(ring_init.version, POLISH_ABI_VERSION);
    assert_eq!(ring_init.capacity, 128);
    assert_eq!(ring_init.count, 0);

    assert_eq!(size_of::<PolishCmdRingBuffer>(), 2_064);
    assert_eq!(align_of::<PolishCmdRingBuffer>(), 16);
    assert_eq!(offset_of!(PolishCmdRingBuffer, header), 0);
    assert_eq!(offset_of!(PolishCmdRingBuffer, cmds), 16);
    assert!(bytemuck::bytes_of(&PolishCmdRingBuffer::zeroed())
        .iter()
        .all(|&b| b == 0));

    // 24-byte GameCommand payload arms for POLISH opcodes
    assert_eq!(size_of::<PolishBucketLodSpec>(), 24);
    assert_eq!(align_of::<PolishBucketLodSpec>(), 4);
    assert_eq!(8 + offset_of!(PolishBucketLodSpec, bound_radius), 8);
    assert_eq!(8 + offset_of!(PolishBucketLodSpec, simplify_scale), 12);
    assert_eq!(8 + offset_of!(PolishBucketLodSpec, lod1_error), 16);
    assert_eq!(8 + offset_of!(PolishBucketLodSpec, lod2_error), 20);
    assert_eq!(8 + offset_of!(PolishBucketLodSpec, subpixel_min_px), 24);
    assert_eq!(8 + offset_of!(PolishBucketLodSpec, max_distance), 28);
    assert!(bytemuck::bytes_of(&PolishBucketLodSpec::zeroed())
        .iter()
        .all(|&b| b == 0));

    assert_eq!(size_of::<PolishGovernorCfgPayload>(), 24);
    assert_eq!(align_of::<PolishGovernorCfgPayload>(), 4);
    assert_eq!(8 + offset_of!(PolishGovernorCfgPayload, mode), 8);
    assert_eq!(8 + offset_of!(PolishGovernorCfgPayload, flags), 9);
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, render_scale_min_q8),
        10
    );
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, target_frame_us),
        12
    );
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, downgrade_frames),
        16
    );
    assert_eq!(8 + offset_of!(PolishGovernorCfgPayload, upgrade_frames), 18);
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, cooldown_frames),
        20
    );
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, lod_bias_min_q8),
        22
    );
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, lod_bias_max_q8),
        24
    );
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, vfx_budget_min_q8),
        26
    );
    assert_eq!(
        8 + offset_of!(PolishGovernorCfgPayload, vram_budget_kib),
        28
    );
    assert!(bytemuck::bytes_of(&PolishGovernorCfgPayload::zeroed())
        .iter()
        .all(|&b| b == 0));

    assert_eq!(size_of::<PolishCullPolicyPayload>(), 24);
    assert_eq!(align_of::<PolishCullPolicyPayload>(), 4);
    assert_eq!(
        8 + offset_of!(PolishCullPolicyPayload, viewport_height_px),
        8
    );
    assert_eq!(8 + offset_of!(PolishCullPolicyPayload, tan_half_fov_y), 12);
    assert_eq!(8 + offset_of!(PolishCullPolicyPayload, subpixel_min_px), 16);
    assert_eq!(
        8 + offset_of!(PolishCullPolicyPayload, hysteresis_ratio),
        20
    );
    assert_eq!(8 + offset_of!(PolishCullPolicyPayload, policy_flags), 24);
    assert_eq!(
        8 + offset_of!(PolishCullPolicyPayload, min_dwell_frames),
        28
    );
    assert!(bytemuck::bytes_of(&PolishCullPolicyPayload::zeroed())
        .iter()
        .all(|&b| b == 0));

    // WorldConfig flag & GameCommand opcode range invariants
    assert_eq!(WORLD_FLAG_POLISH_ENABLED, 1 << 8);
    assert_ne!(WORLD_FLAG_POLISH_ENABLED, WORLD_FLAG_HIERARCHY_ENABLED);
    assert_eq!(
        (GAME_OP_RANGE_POLISH_MIN, GAME_OP_RANGE_POLISH_MAX),
        (224, 239)
    );
    const { assert!(GAME_OP_RANGE_POLISH_MIN > GAME_OP_RANGE_SCENE_MAX) };
    let polish_ops = [
        GAME_OP_POLISH_SET_BUCKET_LOD_SPEC,
        GAME_OP_POLISH_SET_GOVERNOR_CFG,
        GAME_OP_POLISH_SET_CULL_POLICY,
        GAME_OP_POLISH_LOCK_CULL,
    ];
    assert_eq!(polish_ops, [224, 225, 226, 227]);
    assert!(polish_ops
        .iter()
        .all(|op| (GAME_OP_RANGE_POLISH_MIN..=GAME_OP_RANGE_POLISH_MAX).contains(op)));

    let lod_cmd = GameCommand {
        opcode: GAME_OP_POLISH_SET_BUCKET_LOD_SPEC,
        flags: 0,
        aux16: 2000,
        target: 7,
        payload: GameCommandPayload {
            polish_lod: PolishBucketLodSpec {
                bound_radius: 2.5,
                simplify_scale: 1.25,
                lod1_error: 0.02,
                lod2_error: 0.06,
                subpixel_min_px: 1.5,
                max_distance: 250.0,
            },
        },
    };
    let lod_rt: GameCommand = bytemuck::pod_read_unaligned(bytemuck::bytes_of(&lod_cmd));
    assert_eq!(lod_rt.opcode, GAME_OP_POLISH_SET_BUCKET_LOD_SPEC);
    assert_eq!(lod_rt.target, 7);
    assert_eq!(unsafe { lod_rt.payload.polish_lod.bound_radius }, 2.5);
    assert_eq!(unsafe { lod_rt.payload.polish_lod.max_distance }, 250.0);
}
