use core::mem::{align_of, offset_of, size_of};

use bytemuck::{Pod, Zeroable};
use gerry_abi::{
    pack_gain_q2_14, pack_pitch_q4_12, unpack_gain_q2_14, unpack_pitch_q4_12, AudioCommandPacket,
    AudioCommandPayload, AudioSpscRingBuffer, AudioTelemetryLine, AudioTransferBatchBuffer,
    AudioTransferBatchHeader, AudioVoiceExtPayload, AudioVoiceSpatialPayload, SpscProducerLine,
    AUDIO_GAIN_Q2_14_ONE, AUDIO_OP_SET_VOICE_EXT, AUDIO_PITCH_Q4_12_ONE, AUDIO_SPSC_HEADER_BYTES,
    AUDIO_SPSC_MAGIC, AUDIO_SPSC_MASK, AUDIO_SPSC_TOTAL_BYTES, AUDIO_TRANSFER_BATCH_HEADER_BYTES,
    AUDIO_TRANSFER_BATCH_TOTAL_BYTES, DSP_ABI_LAYOUT_HASH, DSP_ABI_LAYOUT_HASH_HI,
    DSP_ABI_LAYOUT_HASH_LO, DSP_ABI_VERSION, DSP_ABI_VERSION_MAJOR, DSP_ABI_VERSION_MINOR,
};

#[test]
fn audio_abi_v4_version_and_layout_hash() {
    assert_eq!(DSP_ABI_VERSION_MAJOR, 4);
    assert_eq!(DSP_ABI_VERSION_MINOR, 0);
    assert_eq!(DSP_ABI_VERSION, 0x0004_0000);
    assert_ne!(DSP_ABI_LAYOUT_HASH, 0);
    let recomposed = (DSP_ABI_LAYOUT_HASH_LO as u64) | ((DSP_ABI_LAYOUT_HASH_HI as u64) << 32);
    assert_eq!(recomposed, DSP_ABI_LAYOUT_HASH);
    assert_eq!(AUDIO_OP_SET_VOICE_EXT, 9);
}

#[test]
fn audio_spsc_and_packet_sizes_and_offsets_preserved() {
    assert_eq!(size_of::<AudioSpscRingBuffer>(), AUDIO_SPSC_TOTAL_BYTES);
    assert_eq!(size_of::<AudioSpscRingBuffer>(), 66_048);
    assert_eq!(align_of::<AudioSpscRingBuffer>(), 128);
    assert_eq!(offset_of!(AudioSpscRingBuffer, producer), 0);
    assert_eq!(offset_of!(AudioSpscRingBuffer, _apple_l2_guard), 64);
    assert_eq!(offset_of!(AudioSpscRingBuffer, consumer), 128);
    assert_eq!(offset_of!(AudioSpscRingBuffer, telemetry), 192);
    assert_eq!(
        offset_of!(AudioSpscRingBuffer, _apple_l2_guard_consumer),
        320
    );
    assert_eq!(offset_of!(AudioSpscRingBuffer, host_control), 384);
    assert_eq!(
        offset_of!(AudioSpscRingBuffer, slots),
        AUDIO_SPSC_HEADER_BYTES
    );

    assert_eq!(size_of::<SpscProducerLine>(), 64);
    assert_eq!(align_of::<SpscProducerLine>(), 64);
    assert_eq!(offset_of!(SpscProducerLine, dsp_abi_version), 16);
    assert_eq!(offset_of!(SpscProducerLine, layout_hash_lo), 20);
    assert_eq!(offset_of!(SpscProducerLine, layout_hash_hi), 24);
    assert_eq!(offset_of!(SpscProducerLine, sample_rate_hz), 28);
    assert_eq!(offset_of!(SpscProducerLine, _pad0), 32);

    assert_eq!(size_of::<AudioTelemetryLine>(), 128);
    assert_eq!(align_of::<AudioTelemetryLine>(), 64);
    assert_eq!(offset_of!(AudioTelemetryLine, stolen_voices_count), 96);
    assert_eq!(offset_of!(AudioTelemetryLine, overrun_count), 100);
    assert_eq!(offset_of!(AudioTelemetryLine, limiter_gr_q16), 104);
    assert_eq!(offset_of!(AudioTelemetryLine, dsp_dropped_packets), 108);
    assert_eq!(offset_of!(AudioTelemetryLine, reverb_active_flag), 112);
    assert_eq!(offset_of!(AudioTelemetryLine, _pad2), 116);

    assert_eq!(size_of::<AudioCommandPacket>(), 32);
    assert_eq!(align_of::<AudioCommandPacket>(), 32);
    assert_eq!(size_of::<AudioCommandPayload>(), 24);
    assert_eq!(size_of::<AudioVoiceSpatialPayload>(), 24);
    assert_eq!(align_of::<AudioVoiceSpatialPayload>(), 4);
    assert_eq!(offset_of!(AudioVoiceSpatialPayload, gain_q2_14), 12);
    assert_eq!(offset_of!(AudioVoiceSpatialPayload, pitch_q4_12), 14);

    assert_eq!(size_of::<AudioVoiceExtPayload>(), 24);
    assert_eq!(align_of::<AudioVoiceExtPayload>(), 4);
    assert_eq!(offset_of!(AudioVoiceExtPayload, start_offset_frames), 0);
    assert_eq!(offset_of!(AudioVoiceExtPayload, ext_flags), 4);
    assert_eq!(offset_of!(AudioVoiceExtPayload, reverb_preset), 6);
    assert_eq!(offset_of!(AudioVoiceExtPayload, cone_outer_gain_unorm8), 7);
    assert_eq!(offset_of!(AudioVoiceExtPayload, vel_cm_s), 8);
    assert_eq!(offset_of!(AudioVoiceExtPayload, cone_inner_cos_snorm16), 14);
    assert_eq!(offset_of!(AudioVoiceExtPayload, cone_dir_snorm16), 16);
    assert_eq!(offset_of!(AudioVoiceExtPayload, cone_outer_cos_snorm16), 22);

    assert_eq!(
        size_of::<AudioTransferBatchHeader>(),
        AUDIO_TRANSFER_BATCH_HEADER_BYTES
    );
    assert_eq!(align_of::<AudioTransferBatchHeader>(), 64);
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
    assert_eq!(
        size_of::<AudioTransferBatchBuffer>(),
        AUDIO_TRANSFER_BATCH_TOTAL_BYTES
    );
}

#[test]
fn gain_q2_14_and_pitch_q4_12_quantization_accuracy() {
    assert_eq!(pack_gain_q2_14(0.0), 0);
    assert_eq!(pack_gain_q2_14(-0.5), 0);
    assert_eq!(pack_gain_q2_14(f32::NAN), 0);
    assert_eq!(pack_gain_q2_14(1.0), AUDIO_GAIN_Q2_14_ONE);
    assert!((unpack_gain_q2_14(AUDIO_GAIN_Q2_14_ONE) - 1.0).abs() < 1e-6);

    // +12 dB (~3.981x) and upper clamp near 4.0x
    let plus_12db = pack_gain_q2_14(3.981_071_7);
    assert!((unpack_gain_q2_14(plus_12db) - 3.981_071_7).abs() < 1e-4);
    assert_eq!(pack_gain_q2_14(4.0), u16::MAX);
    assert_eq!(pack_gain_q2_14(10.0), u16::MAX);
    assert!(unpack_gain_q2_14(u16::MAX) > 3.999);

    assert_eq!(pack_pitch_q4_12(1.0), AUDIO_PITCH_Q4_12_ONE);
    assert_eq!(pack_pitch_q4_12(f32::NAN), AUDIO_PITCH_Q4_12_ONE);
    assert_eq!(pack_pitch_q4_12(0.0), 0);
    assert_eq!(pack_pitch_q4_12(0.5), 2_048);
    assert_eq!(pack_pitch_q4_12(2.0), 8_192);

    // 1 LSB around unity must provide <= 0.43-cent resolution
    let p0 = unpack_pitch_q4_12(AUDIO_PITCH_Q4_12_ONE);
    let p1 = unpack_pitch_q4_12(AUDIO_PITCH_Q4_12_ONE + 1);
    let cents = 1200.0 * (p1 / p0).log2();
    assert!(
        cents > 0.40 && cents < 0.45,
        "unexpected cent step: {cents}"
    );
}

#[test]
fn spsc_v4_validation_telemetry_and_bss_zeroed() {
    let mut ring = AudioSpscRingBuffer::zeroed();
    assert!(!ring.validate_v4());

    ring.init_v4(48_000);
    assert!(ring.validate_v4());
    assert_eq!(ring.producer.magic, AUDIO_SPSC_MAGIC);
    assert_eq!(ring.producer.capacity_mask, AUDIO_SPSC_MASK);
    assert_eq!(ring.producer.dsp_abi_version, DSP_ABI_VERSION);
    assert_eq!(ring.producer.layout_hash_lo, DSP_ABI_LAYOUT_HASH_LO);
    assert_eq!(ring.producer.layout_hash_hi, DSP_ABI_LAYOUT_HASH_HI);
    assert_eq!(ring.producer.sample_rate_hz, 48_000);

    ring.producer.layout_hash_lo ^= 1;
    assert!(!ring.validate_v4());
    ring.producer.layout_hash_lo = DSP_ABI_LAYOUT_HASH_LO;
    ring.producer.dsp_abi_version = 0x0003_0000;
    assert!(!ring.validate_v4());

    ring.telemetry
        .store_extended_metrics(7, 2, 0x0002_8000, 3, 1);
    assert_eq!(ring.telemetry.load_stolen_voices_count(), 7);
    assert_eq!(ring.telemetry.load_overrun_count(), 2);
    assert_eq!(ring.telemetry.load_limiter_gr_q16(), 0x0002_8000);
    assert_eq!(ring.telemetry.load_dsp_dropped_packets(), 3);
    assert_eq!(ring.telemetry.load_reverb_active_flag(), 1);
    ring.telemetry.reset();
    assert_eq!(ring.telemetry.load_stolen_voices_count(), 0);
    assert_eq!(ring.telemetry.load_reverb_active_flag(), 0);

    // Ensure bytemuck Pod/Zeroable and zeroed ring pattern matches all-zero bytes for .bss
    fn assert_pod<T: Pod + Zeroable>() {}
    assert_pod::<AudioVoiceSpatialPayload>();
    assert_pod::<AudioVoiceExtPayload>();
    assert_pod::<AudioCommandPacket>();
    assert_pod::<AudioTransferBatchHeader>();

    let zeroed_ring = AudioSpscRingBuffer::zeroed();
    // SAFETY: Reading initialized `AudioSpscRingBuffer::zeroed()` as raw byte slice of exact struct size.
    let bytes = unsafe {
        core::slice::from_raw_parts(
            (&zeroed_ring as *const AudioSpscRingBuffer).cast::<u8>(),
            size_of::<AudioSpscRingBuffer>(),
        )
    };
    assert!(bytes.iter().all(|&b| b == 0));
}
