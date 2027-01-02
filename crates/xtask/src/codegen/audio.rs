use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
    let a_ring_size = size_of::<AudioSpscRingBuffer>();
    let a_ring_align = align_of::<AudioSpscRingBuffer>();
    let off_a_prod = offset_of!(AudioSpscRingBuffer, producer);
    let off_a_head = off_a_prod + offset_of!(SpscProducerLine, head);
    let off_a_mask = off_a_prod + offset_of!(SpscProducerLine, capacity_mask);
    let off_a_magic = off_a_prod + offset_of!(SpscProducerLine, magic);
    let off_a_drop = off_a_prod + offset_of!(SpscProducerLine, dropped_packets);
    let off_a_abi_ver = off_a_prod + offset_of!(SpscProducerLine, dsp_abi_version);
    let off_a_hash_lo = off_a_prod + offset_of!(SpscProducerLine, layout_hash_lo);
    let off_a_hash_hi = off_a_prod + offset_of!(SpscProducerLine, layout_hash_hi);
    let off_a_sample_rate = off_a_prod + offset_of!(SpscProducerLine, sample_rate_hz);
    let off_a_guard = offset_of!(AudioSpscRingBuffer, _apple_l2_guard);
    let off_a_cons = offset_of!(AudioSpscRingBuffer, consumer);
    let off_a_tail = off_a_cons + offset_of!(SpscConsumerLine, tail);
    let off_a_telem = offset_of!(AudioSpscRingBuffer, telemetry);
    let off_a_voices = off_a_telem + offset_of!(AudioTelemetryLine, active_voices);
    let off_a_qus = off_a_telem + offset_of!(AudioTelemetryLine, quantum_us_q8);
    let off_a_pl = off_a_telem + offset_of!(AudioTelemetryLine, peak_l_bits);
    let off_a_pr = off_a_telem + offset_of!(AudioTelemetryLine, peak_r_bits);
    let off_a_under = off_a_telem + offset_of!(AudioTelemetryLine, underrun_count);
    let off_a_refill = off_a_telem + offset_of!(AudioTelemetryLine, stream_refill_mask);
    let off_a_voice_ended_seq = off_a_telem + offset_of!(AudioTelemetryLine, voice_ended_seq);
    let off_a_last_ended_voice_id =
        off_a_telem + offset_of!(AudioTelemetryLine, last_ended_voice_id);
    let off_a_voice_ended_ring =
        off_a_telem + offset_of!(AudioTelemetryLine, voice_ended_ring_packed);
    let off_a_stolen = off_a_telem + offset_of!(AudioTelemetryLine, stolen_voices_count);
    let off_a_overrun = off_a_telem + offset_of!(AudioTelemetryLine, overrun_count);
    let off_a_limiter_gr = off_a_telem + offset_of!(AudioTelemetryLine, limiter_gr_q16);
    let off_a_dsp_dropped = off_a_telem + offset_of!(AudioTelemetryLine, dsp_dropped_packets);
    let off_a_reverb_active = off_a_telem + offset_of!(AudioTelemetryLine, reverb_active_flag);
    let off_a_guard_cons = offset_of!(AudioSpscRingBuffer, _apple_l2_guard_consumer);
    let off_a_host_ctrl = offset_of!(AudioSpscRingBuffer, host_control);
    let off_a_host_flags = off_a_host_ctrl + offset_of!(SpscHostControlLine, host_flags);
    let off_a_slots = offset_of!(AudioSpscRingBuffer, slots);

    let a_batch_hdr_size = size_of::<AudioTransferBatchHeader>();
    let a_batch_total_size = size_of::<AudioTransferBatchBuffer>();
    let off_tb_count = offset_of!(AudioTransferBatchHeader, packet_count);
    let off_tb_magic = offset_of!(AudioTransferBatchHeader, magic);
    let off_tb_tick = offset_of!(AudioTransferBatchHeader, sim_tick);
    let off_tb_flags = offset_of!(AudioTransferBatchHeader, flags);
    let off_tb_voices = offset_of!(AudioTransferBatchHeader, active_voices);
    let off_tb_qus = offset_of!(AudioTransferBatchHeader, quantum_us_q8);
    let off_tb_pl = offset_of!(AudioTransferBatchHeader, peak_l_bits);
    let off_tb_pr = offset_of!(AudioTransferBatchHeader, peak_r_bits);
    let off_tb_under = offset_of!(AudioTransferBatchHeader, underrun_count);
    let off_tb_refill = offset_of!(AudioTransferBatchHeader, stream_refill_mask);
    let off_tb_voice_ended_seq = offset_of!(AudioTransferBatchHeader, voice_ended_seq);
    let off_tb_last_ended_voice_id = offset_of!(AudioTransferBatchHeader, last_ended_voice_id);
    let off_tb_voice_ended_ring = offset_of!(AudioTransferBatchHeader, voice_ended_ring_packed);
    let off_tb_stolen = offset_of!(AudioTransferBatchHeader, stolen_voices_count);
    let off_tb_overrun = offset_of!(AudioTransferBatchHeader, overrun_count);
    let off_tb_limiter_gr = offset_of!(AudioTransferBatchHeader, limiter_gr_q16);
    let off_tb_dsp_dropped = offset_of!(AudioTransferBatchHeader, dsp_dropped_packets);
    let off_tb_packets = offset_of!(AudioTransferBatchBuffer, packets);

    let a_pkt_size = size_of::<AudioCommandPacket>();
    let a_pkt_align = align_of::<AudioCommandPacket>();
    let off_p_op = offset_of!(AudioCommandPacket, opcode);
    let off_p_flags = offset_of!(AudioCommandPacket, bus_and_flags);
    let off_p_voice = offset_of!(AudioCommandPacket, voice_id);
    let off_p_asset = offset_of!(AudioCommandPacket, asset_or_tick);
    let off_p_payload = offset_of!(AudioCommandPacket, payload);

    let off_vp_pos = off_p_payload + offset_of!(AudioVoiceSpatialPayload, pos_xyz);
    let off_vp_gain = off_p_payload + offset_of!(AudioVoiceSpatialPayload, gain_q2_14);
    let off_vp_pitch = off_p_payload + offset_of!(AudioVoiceSpatialPayload, pitch_q4_12);
    let off_vp_obst = off_p_payload + offset_of!(AudioVoiceSpatialPayload, obstruction_unorm16);
    let off_vp_occl = off_p_payload + offset_of!(AudioVoiceSpatialPayload, occlusion_unorm16);
    let off_vp_rev = off_p_payload + offset_of!(AudioVoiceSpatialPayload, reverb_send_unorm16);
    let off_vp_fade = off_p_payload + offset_of!(AudioVoiceSpatialPayload, fade_samples_u16);

    let off_rp_quat = off_p_payload + offset_of!(AudioListenerRotPayload, quat_xyzw);

    let off_cp_slab = off_p_payload + offset_of!(AudioAssetCommitPayload, slab_byte_offset);
    let off_cp_frames = off_p_payload + offset_of!(AudioAssetCommitPayload, sample_frames);
    let off_cp_lstart = off_p_payload + offset_of!(AudioAssetCommitPayload, loop_start_frame);
    let off_cp_lend = off_p_payload + offset_of!(AudioAssetCommitPayload, loop_end_frame);
    let off_cp_rate = off_p_payload + offset_of!(AudioAssetCommitPayload, sample_rate_hz);
    let off_cp_enc = off_p_payload + offset_of!(AudioAssetCommitPayload, encoding_and_channels);

    let off_pp_id = off_p_payload + offset_of!(AudioParamPayload, param_id);
    let off_pp_flags = off_p_payload + offset_of!(AudioParamPayload, flags);
    let off_pp_val_f32 = off_p_payload + offset_of!(AudioParamPayload, value_f32);
    let off_pp_smooth = off_p_payload + offset_of!(AudioParamPayload, smooth_ms);
    let off_pp_val_u32 = off_p_payload + offset_of!(AudioParamPayload, value_u32);

    let off_ep_start = off_p_payload + offset_of!(AudioVoiceExtPayload, start_offset_frames);
    let off_ep_flags = off_p_payload + offset_of!(AudioVoiceExtPayload, ext_flags);
    let off_ep_preset = off_p_payload + offset_of!(AudioVoiceExtPayload, reverb_preset);
    let off_ep_outer_gain =
        off_p_payload + offset_of!(AudioVoiceExtPayload, cone_outer_gain_unorm8);
    let off_ep_vel = off_p_payload + offset_of!(AudioVoiceExtPayload, vel_cm_s);
    let off_ep_inner_cos = off_p_payload + offset_of!(AudioVoiceExtPayload, cone_inner_cos_snorm16);
    let off_ep_dir = off_p_payload + offset_of!(AudioVoiceExtPayload, cone_dir_snorm16);
    let off_ep_outer_cos = off_p_payload + offset_of!(AudioVoiceExtPayload, cone_outer_cos_snorm16);

    format!(
        r#"
// ============================================================================
// 3. AUDIO BOUNDARY ABI (`AudioSpscRingBuffer`, `AudioTransferBatchBuffer`, `AudioCommandPacket`)
// ============================================================================
export const DSP_ABI_VERSION_MAJOR = {DSP_ABI_VERSION_MAJOR} as const;
export const DSP_ABI_VERSION_MINOR = {DSP_ABI_VERSION_MINOR} as const;
export const DSP_ABI_VERSION = 0x{DSP_ABI_VERSION:08x} as const;
export const DSP_ABI_LAYOUT_HASH_LO = 0x{DSP_ABI_LAYOUT_HASH_LO:08x} as const;
export const DSP_ABI_LAYOUT_HASH_HI = 0x{DSP_ABI_LAYOUT_HASH_HI:08x} as const;
export const DSP_ABI_LAYOUT_HASH = 0x{DSP_ABI_LAYOUT_HASH:016x}n as const;
export const AUDIO_GAIN_Q2_14_ONE = {AUDIO_GAIN_Q2_14_ONE} as const;
export const AUDIO_PITCH_Q4_12_ONE = {AUDIO_PITCH_Q4_12_ONE} as const;

export const AUDIO_SPSC_MAGIC = 0x{AUDIO_SPSC_MAGIC:08x} as const;
export const AUDIO_SPSC_CAPACITY = {AUDIO_SPSC_CAPACITY} as const;
export const AUDIO_SPSC_MASK = {AUDIO_SPSC_MASK} as const;
export const AUDIO_VOICE_ENDED_RING_CAPACITY = {AUDIO_VOICE_ENDED_RING_CAPACITY} as const;
export const AUDIO_VOICE_ENDED_RING_MASK = {AUDIO_VOICE_ENDED_RING_MASK} as const;
export const AUDIO_SPSC_HEADER_BYTES = {AUDIO_SPSC_HEADER_BYTES} as const;
export const AUDIO_SPSC_TOTAL_BYTES = {a_ring_size} as const;
export const AUDIO_SPSC_ALIGN = {a_ring_align} as const;

export const AUDIO_TRANSFER_POOL_BUFFERS = {AUDIO_TRANSFER_POOL_BUFFERS} as const;
export const AUDIO_TRANSFER_BATCH_CAPACITY = {AUDIO_TRANSFER_BATCH_CAPACITY} as const;
export const AUDIO_TRANSFER_BATCH_HEADER_BYTES = {a_batch_hdr_size} as const;
export const AUDIO_TRANSFER_BATCH_TOTAL_BYTES = {a_batch_total_size} as const;

export const AUDIO_WASM_INBOX_CAPACITY = {AUDIO_WASM_INBOX_CAPACITY} as const;
export const AUDIO_WASM_MEMORY_PAGES = {AUDIO_WASM_MEMORY_PAGES} as const;
export const AUDIO_WASM_MEMORY_BYTES = {AUDIO_WASM_MEMORY_BYTES} as const;

export const AUDIO_OP_SET_VOICE_EXT = {AUDIO_OP_SET_VOICE_EXT} as const;

export const AudioOpcode = {{
  Nop: {AUDIO_OP_NOP},
  SetListenerPos: {AUDIO_OP_SET_LISTENER_POS},
  SetListenerRot: {AUDIO_OP_SET_LISTENER_ROT},
  PlayVoice: {AUDIO_OP_PLAY_VOICE},
  UpdateVoiceSpatial: {AUDIO_OP_UPDATE_VOICE_SPATIAL},
  StopVoice: {AUDIO_OP_STOP_VOICE},
  SetBusGain: {AUDIO_OP_SET_BUS_GAIN},
  CommitAsset: {AUDIO_OP_COMMIT_ASSET},
  SetParam: {AUDIO_OP_SET_PARAM},
  SetVoiceExt: {AUDIO_OP_SET_VOICE_EXT},
}} as const;

export const AUDIO_VOICE_EXT_FLAG_START_OFFSET = {AUDIO_VOICE_EXT_FLAG_START_OFFSET} as const;
export const AUDIO_VOICE_EXT_FLAG_DOPPLER = {AUDIO_VOICE_EXT_FLAG_DOPPLER} as const;
export const AUDIO_VOICE_EXT_FLAG_CONE = {AUDIO_VOICE_EXT_FLAG_CONE} as const;
export const AUDIO_VOICE_EXT_FLAG_REVERB_PRESET = {AUDIO_VOICE_EXT_FLAG_REVERB_PRESET} as const;
export const AUDIO_VOICE_EXT_FLAG_LISTENER_VEL = {AUDIO_VOICE_EXT_FLAG_LISTENER_VEL} as const;

export const AudioReverbPreset = {{
  Default: {AUDIO_REVERB_PRESET_DEFAULT},
  SmallRoom: {AUDIO_REVERB_PRESET_SMALL_ROOM},
  MediumHall: {AUDIO_REVERB_PRESET_MEDIUM_HALL},
  LargeCathedral: {AUDIO_REVERB_PRESET_LARGE_CATHEDRAL},
  OutdoorSlap: {AUDIO_REVERB_PRESET_OUTDOOR_SLAP},
}} as const;

export const AUDIO_CAP_FDN_REVERB8 = {AUDIO_CAP_FDN_REVERB8} as const;
export const AUDIO_CAP_FDN_SILENCE_FASTPATH = {AUDIO_CAP_FDN_SILENCE_FASTPATH} as const;
export const AUDIO_CAP_GAIN_Q2_14 = {AUDIO_CAP_GAIN_Q2_14} as const;
export const AUDIO_CAP_PITCH_Q4_12 = {AUDIO_CAP_PITCH_Q4_12} as const;
export const AUDIO_CAP_VOICE_EXT = {AUDIO_CAP_VOICE_EXT} as const;
export const AUDIO_CAP_TELEMETRY_V4 = {AUDIO_CAP_TELEMETRY_V4} as const;
export const AUDIO_CAP_SIMD128 = {AUDIO_CAP_SIMD128} as const;
export const AUDIO_CAP_ABI_LAYOUT_HASH = {AUDIO_CAP_ABI_LAYOUT_HASH} as const;

export const AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE = {AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE} as const;
export const AUDIO_TRANSFER_FLAG_REVERB_ACTIVE = {AUDIO_TRANSFER_FLAG_REVERB_ACTIVE} as const;
export const AUDIO_TRANSFER_ABI_MAJOR_SHIFT = {AUDIO_TRANSFER_ABI_MAJOR_SHIFT} as const;
export const AUDIO_TRANSFER_ABI_MAJOR_MASK = 0x{AUDIO_TRANSFER_ABI_MAJOR_MASK:08x} as const;

export const AUDIO_PARAM_REVERB_RT60_DC = {AUDIO_PARAM_REVERB_RT60_DC} as const;
export const AUDIO_PARAM_REVERB_RT60_HF = {AUDIO_PARAM_REVERB_RT60_HF} as const;
export const AUDIO_PARAM_REVERB_DAMPING = {AUDIO_PARAM_REVERB_DAMPING} as const;
export const AUDIO_PARAM_REVERB_RETURN_GAIN = {AUDIO_PARAM_REVERB_RETURN_GAIN} as const;
export const AUDIO_PARAM_REVERB_PRE_DELAY_MS = {AUDIO_PARAM_REVERB_PRE_DELAY_MS} as const;
export const AUDIO_PARAM_DUCK_DEPTH_DB = {AUDIO_PARAM_DUCK_DEPTH_DB} as const;
export const AUDIO_PARAM_DUCK_ATTACK_MS = {AUDIO_PARAM_DUCK_ATTACK_MS} as const;
export const AUDIO_PARAM_DUCK_RELEASE_MS = {AUDIO_PARAM_DUCK_RELEASE_MS} as const;
export const AUDIO_PARAM_DUCK_CARVE_DB = {AUDIO_PARAM_DUCK_CARVE_DB} as const;
export const AUDIO_PARAM_DIST_REF_M = {AUDIO_PARAM_DIST_REF_M} as const;
export const AUDIO_PARAM_DIST_MAX_M = {AUDIO_PARAM_DIST_MAX_M} as const;
export const AUDIO_PARAM_DIST_ROLLOFF = {AUDIO_PARAM_DIST_ROLLOFF} as const;
export const AUDIO_PARAM_DIST_MODEL = {AUDIO_PARAM_DIST_MODEL} as const;
export const AUDIO_PARAM_BUS_LPF_HZ_BASE = {AUDIO_PARAM_BUS_LPF_HZ_BASE} as const;
export const AUDIO_PARAM_BUS_LPF_DIALOGUE = {AUDIO_PARAM_BUS_LPF_DIALOGUE} as const;
export const AUDIO_PARAM_BUS_LPF_CRITICAL = {AUDIO_PARAM_BUS_LPF_CRITICAL} as const;
export const AUDIO_PARAM_BUS_LPF_COMBAT = {AUDIO_PARAM_BUS_LPF_COMBAT} as const;
export const AUDIO_PARAM_BUS_LPF_MUSIC = {AUDIO_PARAM_BUS_LPF_MUSIC} as const;
export const AUDIO_PARAM_BUS_LPF_AMBIENCE = {AUDIO_PARAM_BUS_LPF_AMBIENCE} as const;

export const AudioParamId = {{
  ReverbRt60Dc: AUDIO_PARAM_REVERB_RT60_DC,
  ReverbRt60Hf: AUDIO_PARAM_REVERB_RT60_HF,
  ReverbDamping: AUDIO_PARAM_REVERB_DAMPING,
  ReverbReturnGain: AUDIO_PARAM_REVERB_RETURN_GAIN,
  ReverbPreDelayMs: AUDIO_PARAM_REVERB_PRE_DELAY_MS,
  DuckDepthDb: AUDIO_PARAM_DUCK_DEPTH_DB,
  DuckAttackMs: AUDIO_PARAM_DUCK_ATTACK_MS,
  DuckReleaseMs: AUDIO_PARAM_DUCK_RELEASE_MS,
  DuckCarveDb: AUDIO_PARAM_DUCK_CARVE_DB,
  DistRefM: AUDIO_PARAM_DIST_REF_M,
  DistMaxM: AUDIO_PARAM_DIST_MAX_M,
  DistRolloff: AUDIO_PARAM_DIST_ROLLOFF,
  DistModel: AUDIO_PARAM_DIST_MODEL,
  BusLpfDialogue: AUDIO_PARAM_BUS_LPF_DIALOGUE,
  BusLpfCritical: AUDIO_PARAM_BUS_LPF_CRITICAL,
  BusLpfCombat: AUDIO_PARAM_BUS_LPF_COMBAT,
  BusLpfMusic: AUDIO_PARAM_BUS_LPF_MUSIC,
  BusLpfAmbience: AUDIO_PARAM_BUS_LPF_AMBIENCE,
}} as const;

export const AUDIO_BUS_COUNT = {AUDIO_BUS_COUNT} as const;
export const AUDIO_BUS_MASTER = {AUDIO_BUS_MASTER} as const;

export const AudioBusId = {{
  Dialogue: {AUDIO_BUS_DIALOGUE},
  Critical: {AUDIO_BUS_CRITICAL},
  Combat: {AUDIO_BUS_COMBAT},
  Music: {AUDIO_BUS_MUSIC},
  Ambience: {AUDIO_BUS_AMBIENCE},
  Master: {AUDIO_BUS_MASTER},
}} as const;

export const AUDIO_FMT_PCM_F32 = {AUDIO_FMT_PCM_F32} as const;
export const AUDIO_FMT_PCM_I16 = {AUDIO_FMT_PCM_I16} as const;
export const AUDIO_FMT_IMA_ADPCM = {AUDIO_FMT_IMA_ADPCM} as const;

export const AUDIO_HOST_FLAG_SUSPENDED = {AUDIO_HOST_FLAG_SUSPENDED} as const;
export const AUDIO_SPSC_HOST_FLAGS_OFFSET = {off_a_host_flags} as const;
export const AUDIO_SPSC_HOST_FLAGS_U32_INDEX = {u32_a_host_flags} as const;

export const AudioSampleFormat = {{
  PcmF32: AUDIO_FMT_PCM_F32,
  PcmI16: AUDIO_FMT_PCM_I16,
  ImaAdpcm: AUDIO_FMT_IMA_ADPCM,
}} as const;

export const AUDIO_SPSC_BYTE_OFFSETS = {{
  producerLine: {off_a_prod},
  head: {off_a_head},
  capacityMask: {off_a_mask},
  magic: {off_a_magic},
  droppedPackets: {off_a_drop},
  dspAbiVersion: {off_a_abi_ver},
  layoutHashLo: {off_a_hash_lo},
  layoutHashHi: {off_a_hash_hi},
  sampleRateHz: {off_a_sample_rate},
  appleL2Guard: {off_a_guard},
  consumerLine: {off_a_cons},
  tail: {off_a_tail},
  telemetryLine: {off_a_telem},
  activeVoices: {off_a_voices},
  quantumUsQ8: {off_a_qus},
  peakLBits: {off_a_pl},
  peakRBits: {off_a_pr},
  underrunCount: {off_a_under},
  streamRefillMask: {off_a_refill},
  voiceEndedSeq: {off_a_voice_ended_seq},
  lastEndedVoiceId: {off_a_last_ended_voice_id},
  voiceEndedRingPacked: {off_a_voice_ended_ring},
  stolenVoicesCount: {off_a_stolen},
  overrunCount: {off_a_overrun},
  limiterGrQ16: {off_a_limiter_gr},
  dspDroppedPackets: {off_a_dsp_dropped},
  reverbActiveFlag: {off_a_reverb_active},
  appleL2GuardConsumer: {off_a_guard_cons},
  hostControlLine: {off_a_host_ctrl},
  hostFlags: {off_a_host_flags},
  slots: {off_a_slots},
}} as const;

export const AUDIO_SPSC_U32_INDEX = {{
  head: {u32_a_head},
  capacityMask: {u32_a_mask},
  magic: {u32_a_magic},
  droppedPackets: {u32_a_drop},
  dspAbiVersion: {u32_a_abi_ver},
  layoutHashLo: {u32_a_hash_lo},
  layoutHashHi: {u32_a_hash_hi},
  sampleRateHz: {u32_a_sample_rate},
  tail: {u32_a_tail},
  activeVoices: {u32_a_voices},
  quantumUsQ8: {u32_a_qus},
  peakLBits: {u32_a_pl},
  peakRBits: {u32_a_pr},
  underrunCount: {u32_a_under},
  streamRefillMask: {u32_a_refill},
  voiceEndedSeq: {u32_a_voice_ended_seq},
  lastEndedVoiceId: {u32_a_last_ended_voice_id},
  voiceEndedRingPackedBase: {u32_a_voice_ended_ring},
  stolenVoicesCount: {u32_a_stolen},
  overrunCount: {u32_a_overrun},
  limiterGrQ16: {u32_a_limiter_gr},
  dspDroppedPackets: {u32_a_dsp_dropped},
  reverbActiveFlag: {u32_a_reverb_active},
  hostFlags: {u32_a_host_flags},
  slotsBase: {u32_a_slots},
}} as const;

export const AUDIO_TRANSFER_BATCH_BYTE_OFFSETS = {{
  packetCount: {off_tb_count},
  magic: {off_tb_magic},
  simTick: {off_tb_tick},
  flags: {off_tb_flags},
  activeVoices: {off_tb_voices},
  quantumUsQ8: {off_tb_qus},
  peakLBits: {off_tb_pl},
  peakRBits: {off_tb_pr},
  underrunCount: {off_tb_under},
  streamRefillMask: {off_tb_refill},
  voiceEndedSeq: {off_tb_voice_ended_seq},
  lastEndedVoiceId: {off_tb_last_ended_voice_id},
  voiceEndedRingPacked: {off_tb_voice_ended_ring},
  stolenVoicesCount: {off_tb_stolen},
  overrunCount: {off_tb_overrun},
  limiterGrQ16: {off_tb_limiter_gr},
  dspDroppedPackets: {off_tb_dsp_dropped},
  packets: {off_tb_packets},
}} as const;

export const AUDIO_COMMAND_PACKET_BYTES = {a_pkt_size} as const;
export const AUDIO_COMMAND_PACKET_ALIGN = {a_pkt_align} as const;
export const AUDIO_COMMAND_PACKET_U32_WORDS = {a_pkt_u32} as const;

export const AUDIO_PACKET_BYTE_OFFSETS = {{
  opcode: {off_p_op},
  busAndFlags: {off_p_flags},
  voiceId: {off_p_voice},
  assetOrTick: {off_p_asset},
  payload: {off_p_payload},
  // Arm A: AudioVoiceSpatialPayload
  voicePosXyz: {off_vp_pos},
  voiceGainQ2_14: {off_vp_gain},
  voicePitchQ4_12: {off_vp_pitch},
  voiceObstructionUnorm16: {off_vp_obst},
  voiceOcclusionUnorm16: {off_vp_occl},
  voiceReverbSendUnorm16: {off_vp_rev},
  voiceFadeSamplesU16: {off_vp_fade},
  // Arm B: AudioListenerRotPayload
  listenerRotQuatXyzw: {off_rp_quat},
  // Arm C: AudioAssetCommitPayload
  commitSlabByteOffset: {off_cp_slab},
  commitSampleFrames: {off_cp_frames},
  commitLoopStartFrame: {off_cp_lstart},
  commitLoopEndFrame: {off_cp_lend},
  commitSampleRateHz: {off_cp_rate},
  commitEncodingAndChannels: {off_cp_enc},
  // Arm D: AudioParamPayload
  paramId: {off_pp_id},
  paramFlags: {off_pp_flags},
  paramValueF32: {off_pp_val_f32},
  paramSmoothMs: {off_pp_smooth},
  paramValueU32: {off_pp_val_u32},
  // Arm E: AudioVoiceExtPayload
  voiceExtStartOffsetFrames: {off_ep_start},
  voiceExtFlags: {off_ep_flags},
  voiceExtReverbPreset: {off_ep_preset},
  voiceExtConeOuterGainUnorm8: {off_ep_outer_gain},
  voiceExtVelCmS: {off_ep_vel},
  voiceExtConeInnerCosSnorm16: {off_ep_inner_cos},
  voiceExtConeDirSnorm16: {off_ep_dir},
  voiceExtConeOuterCosSnorm16: {off_ep_outer_cos},
}} as const;

export function packAudioGainQ2_14(gain: number): number {{
  if (!Number.isFinite(gain) || gain <= 0) return 0;
  const scaled = Math.round(gain * AUDIO_GAIN_Q2_14_ONE);
  return scaled >= 65535 ? 65535 : scaled;
}}

export function unpackAudioGainQ2_14(raw: number): number {{
  return (raw & 0xffff) / AUDIO_GAIN_Q2_14_ONE;
}}

export function packAudioPitchQ4_12(pitch: number): number {{
  if (!Number.isFinite(pitch)) return AUDIO_PITCH_Q4_12_ONE;
  if (pitch <= 0) return 0;
  const scaled = Math.round(pitch * AUDIO_PITCH_Q4_12_ONE);
  return scaled >= 65535 ? 65535 : scaled;
}}

export function unpackAudioPitchQ4_12(raw: number): number {{
  return (raw & 0xffff) / AUDIO_PITCH_Q4_12_ONE;
}}

export function packAudioBusAndFlags(
  busId: number,
  priorityTier: number,
  looping: boolean,
  spatial3d: boolean,
): number {{
  return (
    (busId & 0x07) |
    ((priorityTier & 0x07) << 3) |
    (looping ? 1 << 6 : 0) |
    (spatial3d ? 1 << 7 : 0)
  );
}}

export function unpackAudioBusId(busAndFlags: number): number {{
  return busAndFlags & 0x07;
}}

export function unpackAudioPriorityTier(busAndFlags: number): number {{
  return (busAndFlags >>> 3) & 0x07;
}}

export function isAudioFlagLooping(busAndFlags: number): boolean {{
  return (busAndFlags & (1 << 6)) !== 0;
}}

export function isAudioFlagSpatial3d(busAndFlags: number): boolean {{
  return (busAndFlags & (1 << 7)) !== 0;
}}
"#,
        u32_a_head = off_a_head / 4,
        u32_a_mask = off_a_mask / 4,
        u32_a_magic = off_a_magic / 4,
        u32_a_drop = off_a_drop / 4,
        u32_a_abi_ver = off_a_abi_ver / 4,
        u32_a_hash_lo = off_a_hash_lo / 4,
        u32_a_hash_hi = off_a_hash_hi / 4,
        u32_a_sample_rate = off_a_sample_rate / 4,
        u32_a_tail = off_a_tail / 4,
        u32_a_voices = off_a_voices / 4,
        u32_a_qus = off_a_qus / 4,
        u32_a_pl = off_a_pl / 4,
        u32_a_pr = off_a_pr / 4,
        u32_a_under = off_a_under / 4,
        u32_a_refill = off_a_refill / 4,
        u32_a_voice_ended_seq = off_a_voice_ended_seq / 4,
        u32_a_last_ended_voice_id = off_a_last_ended_voice_id / 4,
        u32_a_voice_ended_ring = off_a_voice_ended_ring / 4,
        u32_a_stolen = off_a_stolen / 4,
        u32_a_overrun = off_a_overrun / 4,
        u32_a_limiter_gr = off_a_limiter_gr / 4,
        u32_a_dsp_dropped = off_a_dsp_dropped / 4,
        u32_a_reverb_active = off_a_reverb_active / 4,
        u32_a_host_flags = off_a_host_flags / 4,
        u32_a_slots = off_a_slots / 4,
        a_pkt_u32 = a_pkt_size / 4,
    )
}
