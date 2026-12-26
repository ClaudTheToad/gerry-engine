use core::mem::{align_of, offset_of, size_of};
use engine_abi::*;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

/// Maximum permitted Wasm active data segments in any built artifact (guards `.bss` invariant).
const MAX_VERIFIED_DATA_SEGMENTS: u32 = 255;

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("Failed to locate workspace root")
        .to_path_buf()
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("help");

    let result = match cmd {
        "codegen-abi" => {
            let check_only = args.iter().any(|a| a == "--check");
            run_codegen_abi(check_only)
        }
        "build-wasm" => {
            let skip_opt = args.iter().any(|a| a == "--no-opt");
            let pkg_filter = args
                .windows(2)
                .find(|w| w[0] == "--package" || w[0] == "-p")
                .map(|w| w[1].clone());
            run_build_wasm(skip_opt, pkg_filter.as_deref())
        }
        _ => {
            eprintln!(
                "Usage: cargo run -p xtask -- <codegen-abi [--check] | build-wasm [--no-opt] [--package <name>]>"
            );
            Err("Unknown xtask subcommand".into())
        }
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("[xtask error] {err}");
            ExitCode::FAILURE
        }
    }
}

fn run_codegen_abi(check_only: bool) -> Result<(), String> {
    let root = workspace_root();
    let out_dir = root.join("packages").join("abi").join("src");
    let out_path = out_dir.join("index.ts");
    let expected = generate_abi_typescript();

    if check_only {
        let actual = fs::read_to_string(&out_path)
            .map_err(|e| format!("Failed to read {} for --check: {e}", out_path.display()))?;
        let norm_actual = actual.replace("\r\n", "\n");
        let norm_expected = expected.replace("\r\n", "\n");
        if norm_actual != norm_expected {
            return Err(format!(
                "{} is out of date with crates/engine-abi; run `cargo run -p xtask -- codegen-abi`",
                out_path.display()
            ));
        }
        println!("[xtask] ABI parity OK: {}", out_path.display());
        return Ok(());
    }

    fs::create_dir_all(&out_dir).map_err(|e| format!("create_dir_all failed: {e}"))?;
    fs::write(&out_path, expected)
        .map_err(|e| format!("write {} failed: {e}", out_path.display()))?;
    println!("[xtask] Generated {}", out_path.display());
    Ok(())
}

fn generate_abi_typescript() -> String {
    let input_size = size_of::<InputFrameState>();
    let input_align = align_of::<InputFrameState>();
    let off_held = offset_of!(InputFrameState, buttons_held);
    let off_pressed = offset_of!(InputFrameState, buttons_pressed_latch);
    let off_released = offset_of!(InputFrameState, buttons_released_latch);
    let off_ts = offset_of!(InputFrameState, timestamp_us);
    let off_dx = offset_of!(InputFrameState, mouse_dx_accum);
    let off_dy = offset_of!(InputFrameState, mouse_dy_accum);
    let off_wheel = offset_of!(InputFrameState, wheel_accum);
    let off_status = offset_of!(InputFrameState, status_flags);
    let off_axes = offset_of!(InputFrameState, gamepad_axes_snorm16);
    let off_epoch = offset_of!(InputFrameState, frame_epoch);

    let r_hdr_size = size_of::<RenderFrameHeader>();
    let r_hdr_align = align_of::<RenderFrameHeader>();
    let off_r_magic = offset_of!(RenderFrameHeader, magic_version);
    let off_r_pages = offset_of!(RenderFrameHeader, wasm_memory_pages);
    let off_r_frame = offset_of!(RenderFrameHeader, frame_index);
    let off_r_alpha = offset_of!(RenderFrameHeader, interp_alpha);
    let off_r_inst_off = offset_of!(RenderFrameHeader, instance_buf_byte_offset);
    let off_r_inst_cnt = offset_of!(RenderFrameHeader, visible_instance_count);
    let off_r_bkt_off = offset_of!(RenderFrameHeader, bucket_buf_byte_offset);
    let off_r_bkt_cnt = offset_of!(RenderFrameHeader, active_bucket_count);
    let off_r_cam_pos = offset_of!(RenderFrameHeader, camera_origin_and_far);
    let off_r_cam_rot = offset_of!(RenderFrameHeader, camera_rot_quat);

    let r_bkt_size = size_of::<RenderBucketDescriptor>();
    let r_bkt_align = align_of::<RenderBucketDescriptor>();
    let off_b_mesh = offset_of!(RenderBucketDescriptor, mesh_id);
    let off_b_mat = offset_of!(RenderBucketDescriptor, material_id);
    let off_b_first = offset_of!(RenderBucketDescriptor, first_instance);
    let off_b_cnt = offset_of!(RenderBucketDescriptor, instance_count);

    let r_inst_size = size_of::<RenderInstanceRecord>();
    let r_inst_align = align_of::<RenderInstanceRecord>();
    let off_i_pos = offset_of!(RenderInstanceRecord, pos_scale);
    let off_i_rot = offset_of!(RenderInstanceRecord, rot_quat);

    let a_ring_size = size_of::<AudioSpscRingBuffer>();
    let a_ring_align = align_of::<AudioSpscRingBuffer>();
    let off_a_prod = offset_of!(AudioSpscRingBuffer, producer);
    let off_a_head = off_a_prod + offset_of!(SpscProducerLine, head);
    let off_a_mask = off_a_prod + offset_of!(SpscProducerLine, capacity_mask);
    let off_a_magic = off_a_prod + offset_of!(SpscProducerLine, magic);
    let off_a_drop = off_a_prod + offset_of!(SpscProducerLine, dropped_packets);
    let off_a_cons = offset_of!(AudioSpscRingBuffer, consumer);
    let off_a_tail = off_a_cons + offset_of!(SpscConsumerLine, tail);
    let off_a_telem = offset_of!(AudioSpscRingBuffer, telemetry);
    let off_a_voices = off_a_telem + offset_of!(AudioTelemetryLine, active_voices);
    let off_a_qus = off_a_telem + offset_of!(AudioTelemetryLine, quantum_us_q8);
    let off_a_pl = off_a_telem + offset_of!(AudioTelemetryLine, peak_l_bits);
    let off_a_pr = off_a_telem + offset_of!(AudioTelemetryLine, peak_r_bits);
    let off_a_under = off_a_telem + offset_of!(AudioTelemetryLine, underrun_count);
    let off_a_refill = off_a_telem + offset_of!(AudioTelemetryLine, stream_refill_mask);
    let off_a_guard = offset_of!(AudioSpscRingBuffer, _apple_l2_guard);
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
    let off_tb_packets = offset_of!(AudioTransferBatchBuffer, packets);

    let a_pkt_size = size_of::<AudioCommandPacket>();
    let a_pkt_align = align_of::<AudioCommandPacket>();
    let off_p_op = offset_of!(AudioCommandPacket, opcode);
    let off_p_flags = offset_of!(AudioCommandPacket, bus_and_flags);
    let off_p_voice = offset_of!(AudioCommandPacket, voice_id);
    let off_p_asset = offset_of!(AudioCommandPacket, asset_or_tick);
    let off_p_payload = offset_of!(AudioCommandPacket, payload);

    let off_vp_pos = off_p_payload + offset_of!(AudioVoiceSpatialPayload, pos_xyz);
    let off_vp_gain = off_p_payload + offset_of!(AudioVoiceSpatialPayload, gain_unorm16);
    let off_vp_pitch = off_p_payload + offset_of!(AudioVoiceSpatialPayload, pitch_q8_8);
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

    format!(
        r#"// AUTO-GENERATED BY `cargo run -p xtask -- codegen-abi` FROM `crates/engine-abi`.
// DO NOT EDIT BY HAND — ZERO BYTE DRIFT GUARANTEED BY RUST `core::mem::offset_of!`.

// ============================================================================
// 1. INPUT BOUNDARY ABI (`InputFrameState` — {input_size} Bytes, Align {input_align})
// ============================================================================
export const INPUT_FRAME_STATE_BYTES = {input_size} as const;
export const INPUT_FRAME_STATE_ALIGN = {input_align} as const;

export const INPUT_FIXED_SHIFT = {INPUT_FIXED_SHIFT} as const;
export const INPUT_FIXED_SCALE = 256 as const;
export const INPUT_FIXED_INV_SCALE = 1 / 256;
export const GAMEPAD_SNORM16_SCALE = 32767 as const;
export const GAMEPAD_SNORM16_INV_SCALE = 1 / 32767;

export const INPUT_STATUS_POINTER_LOCKED = 0x{INPUT_STATUS_POINTER_LOCKED:08x} as const;
export const INPUT_STATUS_UNADJUSTED_MOVEMENT = 0x{INPUT_STATUS_UNADJUSTED_MOVEMENT:08x} as const;
export const INPUT_STATUS_GAMEPAD_ACTIVE = 0x{INPUT_STATUS_GAMEPAD_ACTIVE:08x} as const;
export const INPUT_STATUS_WEBHID_ACTIVE = 0x{INPUT_STATUS_WEBHID_ACTIVE:08x} as const;
export const INPUT_STATUS_WINDOW_FOCUSED = 0x{INPUT_STATUS_WINDOW_FOCUSED:08x} as const;
export const INPUT_STATUS_GAMEPAD_IDX_SHIFT = {INPUT_STATUS_GAMEPAD_IDX_SHIFT} as const;
export const INPUT_STATUS_GAMEPAD_IDX_MASK = 0x{INPUT_STATUS_GAMEPAD_IDX_MASK:08x} as const;

export const InputAction = {{
  MoveForward: {ACTION_MOVE_FORWARD},
  MoveBackward: {ACTION_MOVE_BACKWARD},
  MoveLeft: {ACTION_MOVE_LEFT},
  MoveRight: {ACTION_MOVE_RIGHT},
  Jump: {ACTION_JUMP},
  Crouch: {ACTION_CROUCH},
  Sprint: {ACTION_SPRINT},
  Interact: {ACTION_INTERACT},
  PrimaryFire: {ACTION_PRIMARY_FIRE},
  SecondaryFire: {ACTION_SECONDARY_FIRE},
  Reload: {ACTION_RELOAD},
  Melee: {ACTION_MELEE},
  Ability1: {ACTION_ABILITY_1},
  Ability2: {ACTION_ABILITY_2},
  WeaponNext: {ACTION_WEAPON_NEXT},
  WeaponPrev: {ACTION_WEAPON_PREV},
  PauseMenu: {ACTION_PAUSE_MENU},
  DebugOverlay: {ACTION_DEBUG_OVERLAY},
  DpadUp: {ACTION_DPAD_UP},
  DpadDown: {ACTION_DPAD_DOWN},
  DpadLeft: {ACTION_DPAD_LEFT},
  DpadRight: {ACTION_DPAD_RIGHT},
}} as const;
export type InputActionId = number;

export const GamepadAxis = {{
  LeftX: {GAMEPAD_AXIS_LEFT_X},
  LeftY: {GAMEPAD_AXIS_LEFT_Y},
  RightX: {GAMEPAD_AXIS_RIGHT_X},
  RightY: {GAMEPAD_AXIS_RIGHT_Y},
  LeftTrigger: {GAMEPAD_AXIS_LEFT_TRIGGER},
  RightTrigger: {GAMEPAD_AXIS_RIGHT_TRIGGER},
}} as const;

export const INPUT_BYTE_OFFSETS = {{
  buttonsHeld: {off_held},
  buttonsPressedLatch: {off_pressed},
  buttonsReleasedLatch: {off_released},
  timestampUs: {off_ts},
  mouseDxAccum: {off_dx},
  mouseDyAccum: {off_dy},
  wheelAccum: {off_wheel},
  statusFlags: {off_status},
  gamepadAxesSnorm16: {off_axes},
  frameEpoch: {off_epoch},
}} as const;

export const INPUT_U64_INDEX = {{
  buttonsHeld: {u64_held},
  buttonsPressedLatch: {u64_pressed},
  buttonsReleasedLatch: {u64_released},
  timestampUs: {u64_ts},
}} as const;

export const INPUT_I32_INDEX = {{
  mouseDxAccum: {i32_dx},
  mouseDyAccum: {i32_dy},
  wheelAccum: {i32_wheel},
  statusFlags: {i32_status},
  gamepadAxesWord0: {i32_ax0},
  gamepadAxesWord1: {i32_ax1},
  gamepadAxesWord2: {i32_ax2},
  frameEpoch: {i32_epoch},
}} as const;

export const INPUT_I16_INDEX = {{
  gamepadAxesBase: {i16_axes},
}} as const;

export interface InputBufferViews {{
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly u64: BigUint64Array;
  readonly i32: Int32Array;
  readonly u32: Uint32Array;
  readonly i16: Int16Array;
}}

export function createInputBufferViews(
  buffer: ArrayBufferLike,
  byteOffset = 0,
): InputBufferViews {{
  if (byteOffset < 0 || byteOffset % 8 !== 0) {{
    throw new RangeError(
      `InputFrameState byteOffset (${{byteOffset}}) must be non-negative and 8-byte aligned`,
    );
  }}
  return {{
    buffer,
    byteOffset,
    u64: new BigUint64Array(buffer, byteOffset, 4),
    i32: new Int32Array(buffer, byteOffset, 16),
    u32: new Uint32Array(buffer, byteOffset, 16),
    i16: new Int16Array(buffer, byteOffset, 32),
  }};
}}

/** Quantizes a floating-point pixel/wheel delta into saturated Q24.8 signed 32-bit fixed-point. */
export function encodeQ24_8(delta: number): number {{
  if (!Number.isFinite(delta)) return 0;
  const scaled = Math.round(delta * INPUT_FIXED_SCALE);
  if (scaled >= 2147483647) return 2147483647;
  if (scaled <= -2147483648) return -2147483648;
  return scaled | 0;
}}

/** Decodes a Q24.8 signed 32-bit fixed-point delta back into floating-point pixels/ticks. */
export function decodeQ24_8(raw: number): number {{
  return (raw | 0) * INPUT_FIXED_INV_SCALE;
}}

/** Quantizes a normalized axis `[-1.0..1.0]` into SNORM16 `[-32767..32767]`. */
export function encodeSnorm16(val: number): number {{
  if (!Number.isFinite(val)) return 0;
  const clamped = val < -1 ? -1 : val > 1 ? 1 : val;
  return Math.round(clamped * GAMEPAD_SNORM16_SCALE) | 0;
}}

/** Decodes an SNORM16 integer `[-32767..32767]` back into `[-1.0..1.0]`. */
export function decodeSnorm16(raw: number): number {{
  const clamped = raw < -32767 ? -32767 : raw > 32767 ? 32767 : raw;
  return clamped * GAMEPAD_SNORM16_INV_SCALE;
}}

/** Packs two signed 16-bit integers (`lo16`, `hi16`) into one little-endian `i32` word for `Atomics.store`. */
export function packI16PairLE(lo16: number, hi16: number): number {{
  return ((hi16 & 0xffff) << 16) | (lo16 & 0xffff);
}}

// ============================================================================
// 2. RENDER BOUNDARY ABI (`RenderFrameHeader`, `RenderBucketDescriptor`, `RenderInstanceRecord`)
// ============================================================================
export const RENDER_FRAME_MAGIC = 0x{RENDER_FRAME_MAGIC:08x} as const;
export const RENDER_MAX_INSTANCES = {RENDER_MAX_INSTANCES} as const;
export const RENDER_MAX_BUCKETS = {RENDER_MAX_BUCKETS} as const;
export const RENDER_INSTANCE_FLOATS = {RENDER_INSTANCE_FLOATS} as const;
export const RENDER_WEBGL2_TEX_WIDTH = {RENDER_WEBGL2_TEX_WIDTH} as const;
export const RENDER_WEBGL2_TEX_HEIGHT = {RENDER_WEBGL2_TEX_HEIGHT} as const;
export const SIM_WASM_MEMORY_PAGES = {SIM_WASM_MEMORY_PAGES} as const;
export const SIM_WASM_MEMORY_BYTES = {SIM_WASM_MEMORY_BYTES} as const;

export const RENDER_FRAME_HEADER_BYTES = {r_hdr_size} as const;
export const RENDER_FRAME_HEADER_ALIGN = {r_hdr_align} as const;
export const RENDER_HEADER_BYTE_OFFSETS = {{
  magicVersion: {off_r_magic},
  wasmMemoryPages: {off_r_pages},
  frameIndex: {off_r_frame},
  interpAlpha: {off_r_alpha},
  instanceBufByteOffset: {off_r_inst_off},
  visibleInstanceCount: {off_r_inst_cnt},
  bucketBufByteOffset: {off_r_bkt_off},
  activeBucketCount: {off_r_bkt_cnt},
  cameraOriginAndFar: {off_r_cam_pos},
  cameraRotQuat: {off_r_cam_rot},
}} as const;

export const RENDER_BUCKET_DESCRIPTOR_BYTES = {r_bkt_size} as const;
export const RENDER_BUCKET_DESCRIPTOR_ALIGN = {r_bkt_align} as const;
export const RENDER_BUCKET_BYTE_OFFSETS = {{
  meshId: {off_b_mesh},
  materialId: {off_b_mat},
  firstInstance: {off_b_first},
  instanceCount: {off_b_cnt},
}} as const;

export const RENDER_INSTANCE_RECORD_BYTES = {r_inst_size} as const;
export const RENDER_INSTANCE_RECORD_ALIGN = {r_inst_align} as const;
export const RENDER_INSTANCE_BYTE_OFFSETS = {{
  posScale: {off_i_pos},
  rotQuat: {off_i_rot},
}} as const;

// ============================================================================
// 3. AUDIO BOUNDARY ABI (`AudioSpscRingBuffer`, `AudioTransferBatchBuffer`, `AudioCommandPacket`)
// ============================================================================
export const AUDIO_SPSC_MAGIC = 0x{AUDIO_SPSC_MAGIC:08x} as const;
export const AUDIO_SPSC_CAPACITY = {AUDIO_SPSC_CAPACITY} as const;
export const AUDIO_SPSC_MASK = {AUDIO_SPSC_MASK} as const;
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

export const AudioOpcode = {{
  Nop: {AUDIO_OP_NOP},
  SetListenerPos: {AUDIO_OP_SET_LISTENER_POS},
  SetListenerRot: {AUDIO_OP_SET_LISTENER_ROT},
  PlayVoice: {AUDIO_OP_PLAY_VOICE},
  UpdateVoiceSpatial: {AUDIO_OP_UPDATE_VOICE_SPATIAL},
  StopVoice: {AUDIO_OP_STOP_VOICE},
  SetBusGain: {AUDIO_OP_SET_BUS_GAIN},
  CommitAsset: {AUDIO_OP_COMMIT_ASSET},
}} as const;

export const AudioBusId = {{
  Dialogue: {AUDIO_BUS_DIALOGUE},
  Critical: {AUDIO_BUS_CRITICAL},
  Combat: {AUDIO_BUS_COMBAT},
  Music: {AUDIO_BUS_MUSIC},
  Ambience: {AUDIO_BUS_AMBIENCE},
}} as const;

export const AUDIO_FMT_PCM_F32 = {AUDIO_FMT_PCM_F32} as const;
export const AUDIO_FMT_PCM_I16 = {AUDIO_FMT_PCM_I16} as const;
export const AUDIO_FMT_IMA_ADPCM = {AUDIO_FMT_IMA_ADPCM} as const;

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
  consumerLine: {off_a_cons},
  tail: {off_a_tail},
  telemetryLine: {off_a_telem},
  activeVoices: {off_a_voices},
  quantumUsQ8: {off_a_qus},
  peakLBits: {off_a_pl},
  peakRBits: {off_a_pr},
  underrunCount: {off_a_under},
  streamRefillMask: {off_a_refill},
  appleL2Guard: {off_a_guard},
  slots: {off_a_slots},
}} as const;

export const AUDIO_SPSC_U32_INDEX = {{
  head: {u32_a_head},
  capacityMask: {u32_a_mask},
  magic: {u32_a_magic},
  droppedPackets: {u32_a_drop},
  tail: {u32_a_tail},
  activeVoices: {u32_a_voices},
  quantumUsQ8: {u32_a_qus},
  peakLBits: {u32_a_pl},
  peakRBits: {u32_a_pr},
  underrunCount: {u32_a_under},
  streamRefillMask: {u32_a_refill},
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
  voiceGainUnorm16: {off_vp_gain},
  voicePitchQ8_8: {off_vp_pitch},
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
}} as const;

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

/** 46-byte minimal Wasm module probing runtime `relaxed-simd` support (`i32x4.relaxed_trunc_f32x4_s`). */
export const WASM_RELAXED_SIMD_PROBE_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x19, 0x01, 0x17, 0x00,
  0xfd, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0xfd, 0x81, 0x02, 0x0b,
]);

export function supportsWasmRelaxedSimd(): boolean {{
  try {{
    return typeof WebAssembly !== 'undefined' && WebAssembly.validate(WASM_RELAXED_SIMD_PROBE_BYTES);
  }} catch {{
    return false;
  }}
}}
"#,
        u64_held = off_held / 8,
        u64_pressed = off_pressed / 8,
        u64_released = off_released / 8,
        u64_ts = off_ts / 8,
        i32_dx = off_dx / 4,
        i32_dy = off_dy / 4,
        i32_wheel = off_wheel / 4,
        i32_status = off_status / 4,
        i32_ax0 = off_axes / 4,
        i32_ax1 = (off_axes / 4) + 1,
        i32_ax2 = (off_axes / 4) + 2,
        i32_epoch = off_epoch / 4,
        i16_axes = off_axes / 2,
        u32_a_head = off_a_head / 4,
        u32_a_mask = off_a_mask / 4,
        u32_a_magic = off_a_magic / 4,
        u32_a_drop = off_a_drop / 4,
        u32_a_tail = off_a_tail / 4,
        u32_a_voices = off_a_voices / 4,
        u32_a_qus = off_a_qus / 4,
        u32_a_pl = off_a_pl / 4,
        u32_a_pr = off_a_pr / 4,
        u32_a_under = off_a_under / 4,
        u32_a_refill = off_a_refill / 4,
        u32_a_slots = off_a_slots / 4,
        a_pkt_u32 = a_pkt_size / 4,
    )
}

struct WasmArtifactSpec<'a> {
    package: &'a str,
    lib_filename: &'a str,
    output_filename: &'a str,
    extra_features: &'a [&'a str],
    target_features: &'a str,
    memory_pages: u32,
    memory_bytes: u32,
    relaxed_simd: bool,
}

fn collect_remap_flags(root: &Path) -> Vec<String> {
    let mut flags = Vec::new();
    let mut push_remap = |from: &Path, to: &str| {
        let s = from.to_string_lossy();
        if !s.is_empty() {
            flags.push(format!("--remap-path-prefix={s}={to}"));
            let fwd = s.replace('\\', "/");
            if fwd != s {
                flags.push(format!("--remap-path-prefix={fwd}={to}"));
            }
        }
    };

    push_remap(root, "/workspace");

    if let Some(cargo_home) = env::var_os("CARGO_HOME").map(PathBuf::from).or_else(|| {
        env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .map(|h| PathBuf::from(h).join(".cargo"))
    }) {
        push_remap(&cargo_home, "/cargo");
    }

    if let Some(rustup_home) = env::var_os("RUSTUP_HOME").map(PathBuf::from).or_else(|| {
        env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .map(|h| PathBuf::from(h).join(".rustup"))
    }) {
        push_remap(&rustup_home, "/rustup");
    }

    if let Some(home) = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")) {
        push_remap(Path::new(&home), "/home");
    }

    flags
}

fn run_build_wasm(skip_opt: bool, pkg_filter: Option<&str>) -> Result<(), String> {
    let root = workspace_root();
    // NOTE: `engine_sim_relaxed.wasm` intentionally does NOT pass global `+relaxed-simd`
    // in `target_features`! Only ephemeral presentation kernels enable `relaxed-simd` via
    // function-scoped `#[target_feature(enable = "relaxed-simd")]` behind `--features relaxed-simd`,
    // keeping Rapier3D / Parry3D / Tier-B physics 100% strict IEEE-754 `simd128` deterministic.
    let specs = [
        WasmArtifactSpec {
            package: "engine-sim",
            lib_filename: "engine_sim.wasm",
            output_filename: "engine_sim_simd128.wasm",
            extra_features: &[],
            target_features:
                "+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals",
            memory_pages: SIM_WASM_MEMORY_PAGES,
            memory_bytes: SIM_WASM_MEMORY_BYTES,
            relaxed_simd: false,
        },
        WasmArtifactSpec {
            package: "engine-sim",
            lib_filename: "engine_sim.wasm",
            output_filename: "engine_sim_relaxed.wasm",
            extra_features: &["relaxed-simd"],
            target_features:
                "+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals",
            memory_pages: SIM_WASM_MEMORY_PAGES,
            memory_bytes: SIM_WASM_MEMORY_BYTES,
            relaxed_simd: true,
        },
        WasmArtifactSpec {
            package: "engine-audio-dsp",
            lib_filename: "engine_audio_dsp.wasm",
            output_filename: "engine_audio_dsp.wasm",
            extra_features: &[],
            target_features:
                "+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals",
            memory_pages: AUDIO_WASM_MEMORY_PAGES,
            memory_bytes: AUDIO_WASM_MEMORY_BYTES,
            relaxed_simd: false,
        },
    ];

    // Single canonical shared Wasm directory (zero duplicate copies in apps/*/public/wasm!)
    let dest_dir = root.join("packages").join("abi").join("wasm");
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("create_dir_all {} failed: {e}", dest_dir.display()))?;

    let wasm_opt = if skip_opt {
        None
    } else {
        locate_wasm_opt(&root)
    };

    if let Some((prog, prefix_args)) = &wasm_opt {
        println!(
            "[xtask] Using wasm-opt: {} {:?}",
            prog.display(),
            prefix_args
        );
    } else if !skip_opt {
        println!("[xtask] Note: wasm-opt not found; emitting rustc fat-LTO release .wasm");
    }

    let cargo_target_base = env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("target"));
    let release_dir = cargo_target_base
        .join("wasm32-unknown-unknown")
        .join("release");

    let remap_flags = collect_remap_flags(&root);
    let mut built_any = false;

    for spec in &specs {
        if let Some(filter) = pkg_filter {
            if spec.package != filter {
                continue;
            }
        }
        built_any = true;

        println!(
            "[xtask] Compiling {} -> {} (fixed memory: {} MiB / {} pages)",
            spec.package,
            spec.output_filename,
            spec.memory_bytes / (1024 * 1024),
            spec.memory_pages,
        );

        let mut rustflag_parts = vec![
            format!("-Ctarget-feature={}", spec.target_features),
            format!("-Clink-arg=--initial-memory={}", spec.memory_bytes),
            format!("-Clink-arg=--max-memory={}", spec.memory_bytes),
        ];
        rustflag_parts.extend(remap_flags.iter().cloned());
        let encoded_rustflags = rustflag_parts.join("\x1f");

        let mut cmd = Command::new("cargo");
        cmd.current_dir(&root)
            .arg("build")
            .arg("-p")
            .arg(spec.package)
            .arg("--target")
            .arg("wasm32-unknown-unknown")
            .arg("--release")
            .env("CARGO_ENCODED_RUSTFLAGS", encoded_rustflags);

        if !spec.extra_features.is_empty() {
            cmd.arg("--features").arg(spec.extra_features.join(","));
        }

        let status = cmd
            .status()
            .map_err(|e| format!("Failed to invoke cargo build: {e}"))?;
        if !status.success() {
            return Err(format!("cargo build failed for {}", spec.output_filename));
        }

        let raw_wasm = release_dir.join(spec.lib_filename);
        // Always write to a distinct `.opt.wasm` temp file to eliminate in-place overwrite hazards!
        let opt_wasm = release_dir.join(format!("{}.opt.wasm", spec.output_filename));

        let final_src = if let Some((prog, prefix_args)) = &wasm_opt {
            let mut opt_cmd = Command::new(prog);
            opt_cmd.current_dir(&root);
            for arg in prefix_args {
                opt_cmd.arg(arg);
            }
            opt_cmd
                .arg(&raw_wasm)
                .arg("-o")
                .arg(&opt_wasm)
                .arg("-O4")
                .arg("--enable-simd")
                .arg("--enable-bulk-memory")
                .arg("--enable-nontrapping-float-to-int")
                .arg("--enable-sign-ext")
                .arg("--enable-mutable-globals")
                .arg("--strip-debug");
            if spec.relaxed_simd {
                opt_cmd.arg("--enable-relaxed-simd");
            }
            let opt_status = opt_cmd
                .status()
                .map_err(|e| format!("Failed to invoke wasm-opt: {e}"))?;
            if !opt_status.success() {
                return Err(format!("wasm-opt failed for {}", spec.output_filename));
            }
            opt_wasm
        } else {
            raw_wasm
        };

        let wasm_bytes = fs::read(&final_src)
            .map_err(|e| format!("Failed to read {}: {e}", final_src.display()))?;
        let summary = verify_wasm_binary(spec.output_filename, &wasm_bytes, spec.memory_pages)?;

        let target_file = dest_dir.join(spec.output_filename);
        fs::write(&target_file, &wasm_bytes)
            .map_err(|e| format!("Failed to write {}: {e}", target_file.display()))?;

        println!(
            "[xtask] Ready: {} ({} bytes | mem={}..{} pages | data_segs={} | data={} B | code={} B) -> {}",
            spec.output_filename,
            wasm_bytes.len(),
            summary.min_pages,
            summary.max_pages,
            summary.data_segments,
            summary.data_section_bytes,
            summary.code_section_bytes,
            target_file.display(),
        );
    }

    if !built_any {
        return Err(format!(
            "No Wasm artifact matched --package {}",
            pkg_filter.unwrap_or_default()
        ));
    }

    Ok(())
}

struct WasmBinarySummary {
    min_pages: u32,
    max_pages: u32,
    data_segments: u32,
    data_section_bytes: usize,
    code_section_bytes: usize,
}

fn read_uleb128(bytes: &[u8], pos: &mut usize) -> Result<u32, String> {
    let mut result: u32 = 0;
    let mut shift: u32 = 0;
    loop {
        if *pos >= bytes.len() {
            return Err("Unexpected EOF while decoding LEB128".into());
        }
        let b = bytes[*pos];
        *pos += 1;
        result |= ((b & 0x7f) as u32) << shift;
        if (b & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 35 {
            return Err("LEB128 overflow".into());
        }
    }
}

fn verify_wasm_binary(
    name: &str,
    bytes: &[u8],
    expected_pages: u32,
) -> Result<WasmBinarySummary, String> {
    if bytes.len() < 8 || &bytes[0..8] != b"\x00asm\x01\x00\x00\x00" {
        return Err(format!("{name}: invalid Wasm magic/version header"));
    }

    let mut pos = 8usize;
    let mut found_mem: Option<(u32, Option<u32>)> = None;
    let mut data_segments: u32 = 0;
    let mut data_section_bytes: usize = 0;
    let mut code_section_bytes: usize = 0;

    while pos < bytes.len() {
        let sec_id = bytes[pos];
        pos += 1;
        let sec_size = read_uleb128(bytes, &mut pos)? as usize;
        let sec_end = pos
            .checked_add(sec_size)
            .filter(|&e| e <= bytes.len())
            .ok_or_else(|| format!("{name}: truncated section {sec_id}"))?;

        match sec_id {
            5 => {
                // Memory section
                let mut q = pos;
                let count = read_uleb128(bytes, &mut q)?;
                if count >= 1 {
                    let flags = bytes[q];
                    q += 1;
                    let min_p = read_uleb128(bytes, &mut q)?;
                    let max_p = if (flags & 1) != 0 {
                        Some(read_uleb128(bytes, &mut q)?)
                    } else {
                        None
                    };
                    found_mem = Some((min_p, max_p));
                }
            }
            10 => {
                code_section_bytes = sec_size;
            }
            11 => {
                data_section_bytes = sec_size;
                let mut q = pos;
                data_segments = read_uleb128(bytes, &mut q)?;
            }
            _ => {}
        }

        pos = sec_end;
    }

    let (min_p, max_p) = found_mem.ok_or_else(|| format!("{name}: missing Wasm memory section"))?;
    let max_p = max_p.ok_or_else(|| {
        format!("{name}: Wasm memory has no max limit (expected fixed {expected_pages} pages)")
    })?;
    if min_p != expected_pages || max_p != expected_pages {
        return Err(format!(
            "{name}: fixed memory mismatch: got {min_p}..{max_p} pages, expected {expected_pages}..{expected_pages}"
        ));
    }
    if data_segments > MAX_VERIFIED_DATA_SEGMENTS {
        return Err(format!(
            "{name}: data segment count {data_segments} exceeds limit {MAX_VERIFIED_DATA_SEGMENTS} (static arena leaked out of .bss into .data!)"
        ));
    }

    // Verify no local host home directory leaked into compiled Wasm panic strings
    if let Some(home) = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")) {
        let home_str = home.to_string_lossy();
        if home_str.len() >= 6
            && (bytes
                .windows(home_str.len())
                .any(|w| w == home_str.as_bytes())
                || bytes
                    .windows(home_str.len())
                    .any(|w| w == home_str.replace('\\', "/").as_bytes()))
        {
            return Err(format!(
                "{name}: host user path ({home_str}) leaked into compiled Wasm binary!"
            ));
        }
    }

    Ok(WasmBinarySummary {
        min_pages: min_p,
        max_pages: max_p,
        data_segments,
        data_section_bytes,
        code_section_bytes,
    })
}

fn locate_wasm_opt(root: &Path) -> Option<(PathBuf, Vec<String>)> {
    // 1. Direct hoisted binaryen JS wrapper (fast, avoids Windows .cmd quoting issues)
    let bin_js = root
        .join("node_modules")
        .join("binaryen")
        .join("bin")
        .join("wasm-opt");
    if bin_js.is_file() {
        return Some((
            PathBuf::from("node"),
            vec![bin_js.to_string_lossy().into_owned()],
        ));
    }

    // 2. Local node_modules/.bin shim (supports pnpm strict symlinks & Windows .cmd shims)
    if cfg!(windows) {
        let local_cmd = root.join("node_modules").join(".bin").join("wasm-opt.cmd");
        if local_cmd.is_file() {
            return Some((
                PathBuf::from("cmd"),
                vec!["/C".into(), local_cmd.to_string_lossy().into_owned()],
            ));
        }
        let local_exe = root.join("node_modules").join(".bin").join("wasm-opt.exe");
        if local_exe.is_file() {
            return Some((local_exe, Vec::new()));
        }
    } else {
        let local_bin = root.join("node_modules").join(".bin").join("wasm-opt");
        if local_bin.is_file() {
            return Some((local_bin, Vec::new()));
        }
    }

    // 3. Global PATH lookup (native binaryen or npm global shim)
    if Command::new("wasm-opt").arg("--version").output().is_ok() {
        return Some((PathBuf::from("wasm-opt"), Vec::new()));
    }
    if cfg!(windows)
        && Command::new("cmd")
            .args(["/C", "wasm-opt.cmd", "--version"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    {
        return Some((
            PathBuf::from("cmd"),
            vec!["/C".into(), "wasm-opt.cmd".into()],
        ));
    }

    None
}
