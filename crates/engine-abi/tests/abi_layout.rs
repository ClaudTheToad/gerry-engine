use bytemuck::Zeroable;
use core::mem::{align_of, offset_of, size_of};
use core::sync::atomic::Ordering;
use engine_abi::*;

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
    assert_eq!(RENDER_FRAME_MAGIC, 0x3345_4E47);
    assert_eq!(RENDER_MAX_INSTANCES, 65_536);

    assert_eq!(size_of::<RenderFrameHeader>(), 64);
    assert_eq!(align_of::<RenderFrameHeader>(), 64);
    assert_eq!(offset_of!(RenderFrameHeader, magic_version), 0);
    assert_eq!(offset_of!(RenderFrameHeader, wasm_memory_pages), 4);
    assert_eq!(offset_of!(RenderFrameHeader, frame_index), 8);
    assert_eq!(offset_of!(RenderFrameHeader, interp_alpha), 12);
    assert_eq!(offset_of!(RenderFrameHeader, instance_buf_byte_offset), 16);
    assert_eq!(offset_of!(RenderFrameHeader, visible_instance_count), 20);
    assert_eq!(offset_of!(RenderFrameHeader, bucket_buf_byte_offset), 24);
    assert_eq!(offset_of!(RenderFrameHeader, active_bucket_count), 28);
    assert_eq!(offset_of!(RenderFrameHeader, camera_origin_and_far), 32);
    assert_eq!(offset_of!(RenderFrameHeader, camera_rot_quat), 48);

    assert_eq!(size_of::<RenderBucketDescriptor>(), 16);
    assert_eq!(align_of::<RenderBucketDescriptor>(), 16);
    assert_eq!(offset_of!(RenderBucketDescriptor, mesh_id), 0);
    assert_eq!(offset_of!(RenderBucketDescriptor, material_id), 4);
    assert_eq!(offset_of!(RenderBucketDescriptor, first_instance), 8);
    assert_eq!(offset_of!(RenderBucketDescriptor, instance_count), 12);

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
    assert_eq!(8 + offset_of!(AudioVoiceSpatialPayload, gain_unorm16), 20);
    assert_eq!(8 + offset_of!(AudioVoiceSpatialPayload, pitch_q8_8), 22);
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

    // 65,920-byte AudioSpscRingBuffer (3 × 128B Apple Silicon / L2 spatial prefetcher separation)
    assert_eq!(AUDIO_BUS_COUNT, 5);
    assert_eq!(AUDIO_BUS_MASTER, 5);
    assert_eq!(AUDIO_HOST_FLAG_SUSPENDED, 1);
    assert_eq!(AUDIO_SPSC_HEADER_BYTES, 384);
    assert_eq!(AUDIO_SPSC_TOTAL_BYTES, 65_920);
    assert_eq!(size_of::<AudioSpscRingBuffer>(), 65_920);
    assert_eq!(align_of::<AudioSpscRingBuffer>(), 128);
    assert_eq!(size_of::<SpscHostControlLine>(), 128);
    assert_eq!(align_of::<SpscHostControlLine>(), 128);
    assert_eq!(offset_of!(AudioSpscRingBuffer, producer), 0);
    assert_eq!(offset_of!(SpscProducerLine, head), 0);
    assert_eq!(offset_of!(SpscProducerLine, capacity_mask), 4);
    assert_eq!(offset_of!(SpscProducerLine, magic), 8);
    assert_eq!(offset_of!(SpscProducerLine, dropped_packets), 12);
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
    assert_eq!(offset_of!(AudioSpscRingBuffer, host_control), 256);
    assert_eq!(256 + offset_of!(SpscHostControlLine, host_flags), 256);
    assert_eq!(offset_of!(AudioSpscRingBuffer, slots), 384);

    // Mode B 4,160-byte Transferable Batch Buffer
    assert_eq!(size_of::<AudioTransferBatchHeader>(), 64);
    assert_eq!(align_of::<AudioTransferBatchHeader>(), 64);
    assert_eq!(size_of::<AudioTransferBatchBuffer>(), 4_160);
    assert_eq!(align_of::<AudioTransferBatchBuffer>(), 64);
    assert_eq!(offset_of!(AudioTransferBatchBuffer, header), 0);
    assert_eq!(offset_of!(AudioTransferBatchBuffer, packets), 64);

    // Flag bitpacking roundtrip
    let flags = pack_bus_and_flags(AUDIO_BUS_COMBAT, 3, true, true);
    assert_eq!(unpack_bus_id(flags), AUDIO_BUS_COMBAT);
    assert_eq!(unpack_priority_tier(flags), 3);
    assert!(is_flag_looping(flags));
    assert!(is_flag_spatial_3d(flags));

    // AudioTelemetryLine atomic store/load & reset (completely decoupled from SpscHostControlLine)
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
    telem.reset();
    assert_eq!(telem.load_active_voices(), 0);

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
                gain_unorm16: 60_000,
                pitch_q8_8: 0x0104,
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
    assert_eq!(unsafe { roundtrip.payload.voice.fade_samples_u16 }, 384);

    let init_hdr = RenderFrameHeader::initial();
    assert_eq!(init_hdr.magic_version, RENDER_FRAME_MAGIC);
    assert_eq!(init_hdr.camera_rot_quat, [0.0, 0.0, 0.0, 1.0]);
}
