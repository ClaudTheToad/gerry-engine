use core::mem::{align_of, offset_of, size_of};
use engine_abi::*;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

/// Maximum permitted Wasm active data segments in any built artifact (guards `.bss` invariant).
const MAX_VERIFIED_DATA_SEGMENTS: u32 = 255;

/// Simulation/control Wasm exports that MUST NEVER contain non-deterministic `relaxed-simd` opcodes,
/// even in `engine_sim_relaxed.wasm` where presentation culling uses `f32x4.relaxed_madd`.
const FORBIDDEN_RELAXED_SIM_EXPORTS: &[&str] = &[
    "sim_step_frame",
    "sim_step",
    "sim_init",
    "sim_set_camera_projection",
    "sim_fire_projectile",
    "sim_set_audio_bus_gain",
];

#[derive(Debug, PartialEq, Eq)]
enum CliCommand {
    CodegenAbi {
        check_only: bool,
    },
    BuildWasm {
        skip_opt: bool,
        deterministic: bool,
        pkg_filter: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RelaxedSimdPolicy<'a> {
    ForbidAll,
    ForbidInExports(&'a [&'a str]),
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("Failed to locate workspace root")
        .to_path_buf()
}

fn usage_str() -> &'static str {
    "Usage: cargo run -p xtask -- <codegen-abi [--check] | build-wasm [--no-opt] [--deterministic] [--package <name>]>"
}

fn parse_cli_args(args: &[String]) -> Result<CliCommand, String> {
    let Some(cmd) = args.first().map(String::as_str) else {
        return Err(format!("Missing xtask subcommand.\n{}", usage_str()));
    };

    match cmd {
        "codegen-abi" => {
            let mut check_only = false;
            for arg in &args[1..] {
                match arg.as_str() {
                    "--check" => check_only = true,
                    other => {
                        return Err(format!(
                            "Unknown flag for `codegen-abi`: `{other}`.\n{}",
                            usage_str()
                        ));
                    }
                }
            }
            Ok(CliCommand::CodegenAbi { check_only })
        }
        "build-wasm" => {
            let mut skip_opt = false;
            let mut deterministic = false;
            let mut pkg_filter: Option<String> = None;
            let mut i = 1usize;
            while i < args.len() {
                match args[i].as_str() {
                    "--no-opt" => {
                        skip_opt = true;
                        i += 1;
                    }
                    "--deterministic" => {
                        deterministic = true;
                        i += 1;
                    }
                    "--package" | "-p" => {
                        let Some(val) = args.get(i + 1) else {
                            return Err(format!(
                                "Missing package name after `{}`.\n{}",
                                args[i],
                                usage_str()
                            ));
                        };
                        if val.starts_with('-') || val.is_empty() {
                            return Err(format!(
                                "Invalid package name `{val}` after `{}`.\n{}",
                                args[i],
                                usage_str()
                            ));
                        }
                        pkg_filter = Some(val.clone());
                        i += 2;
                    }
                    other => {
                        if let Some(val) = other.strip_prefix("--package=") {
                            if val.is_empty() || val.starts_with('-') {
                                return Err(format!(
                                    "Invalid package name in `{other}`.\n{}",
                                    usage_str()
                                ));
                            }
                            pkg_filter = Some(val.to_string());
                            i += 1;
                        } else {
                            return Err(format!(
                                "Unknown flag for `build-wasm`: `{other}`.\n{}",
                                usage_str()
                            ));
                        }
                    }
                }
            }
            Ok(CliCommand::BuildWasm {
                skip_opt,
                deterministic,
                pkg_filter,
            })
        }
        other => Err(format!(
            "Unknown xtask subcommand: `{other}`.\n{}",
            usage_str()
        )),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let result = parse_cli_args(&args).and_then(|cmd| match cmd {
        CliCommand::CodegenAbi { check_only } => run_codegen_abi(check_only),
        CliCommand::BuildWasm {
            skip_opt,
            deterministic,
            pkg_filter,
        } => run_build_wasm(skip_opt, deterministic, pkg_filter.as_deref()),
    });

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
    atomic_write_file(&out_path, expected.as_bytes())?;
    println!("[xtask] Generated {}", out_path.display());
    Ok(())
}

fn generate_abi_typescript() -> String {
    let input_size = size_of::<InputFrameState>();
    let input_align = align_of::<InputFrameState>();
    let input_fixed_scale = INPUT_FIXED_SCALE as u32;
    let gamepad_snorm16_scale = GAMEPAD_SNORM16_SCALE as u32;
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

    let s_box_size = size_of::<StaticBoxColliderDesc>();
    let s_box_align = align_of::<StaticBoxColliderDesc>();
    let off_sb_center = offset_of!(StaticBoxColliderDesc, center);
    let off_sb_half = offset_of!(StaticBoxColliderDesc, half_extents);
    let off_sb_meta = offset_of!(StaticBoxColliderDesc, meta);
    let static_mat_floor = STATIC_MAT_FLOOR as u32;
    let static_mat_pillar = STATIC_MAT_PILLAR as u32;
    let static_mat_occlusion_wall = STATIC_MAT_OCCLUSION_WALL as u32;

    let a_ring_size = size_of::<AudioSpscRingBuffer>();
    let a_ring_align = align_of::<AudioSpscRingBuffer>();
    let off_a_prod = offset_of!(AudioSpscRingBuffer, producer);
    let off_a_head = off_a_prod + offset_of!(SpscProducerLine, head);
    let off_a_mask = off_a_prod + offset_of!(SpscProducerLine, capacity_mask);
    let off_a_magic = off_a_prod + offset_of!(SpscProducerLine, magic);
    let off_a_drop = off_a_prod + offset_of!(SpscProducerLine, dropped_packets);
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
export const INPUT_FIXED_SCALE = {input_fixed_scale} as const;
export const INPUT_FIXED_INV_SCALE = 1 / INPUT_FIXED_SCALE;
export const GAMEPAD_SNORM16_SCALE = {gamepad_snorm16_scale} as const;
export const GAMEPAD_SNORM16_INV_SCALE = 1 / GAMEPAD_SNORM16_SCALE;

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
  if (
    !Number.isSafeInteger(byteOffset) ||
    byteOffset < 0 ||
    byteOffset % INPUT_FRAME_STATE_ALIGN !== 0
  ) {{
    throw new RangeError(
      `InputFrameState byteOffset (${{byteOffset}}) must be a non-negative integer and ${{INPUT_FRAME_STATE_ALIGN}}-byte aligned`,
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
// 2. RENDER BOUNDARY ABI (`RenderFrameHeader`, `RenderBucketDescriptor`, `RenderInstanceRecord`, `StaticBoxColliderDesc`)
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

export const STATIC_SCENE_BOX_COUNT = {STATIC_SCENE_BOX_COUNT} as const;
export const STATIC_BOX_COLLIDER_DESC_SIZE = {s_box_size} as const;
export const STATIC_BOX_COLLIDER_DESC_ALIGN = {s_box_align} as const;
export const STATIC_BOX_COLLIDER_DESC_FLOATS = {STATIC_BOX_COLLIDER_DESC_FLOATS} as const;
export const STATIC_MAT_FLOOR = {static_mat_floor} as const;
export const STATIC_MAT_PILLAR = {static_mat_pillar} as const;
export const STATIC_MAT_OCCLUSION_WALL = {static_mat_occlusion_wall} as const;
export const STATIC_BOX_COLLIDER_BYTE_OFFSETS = {{
  center: {off_sb_center},
  halfExtents: {off_sb_half},
  meta: {off_sb_meta},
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
    supports_deterministic: bool,
}

/// Emits `--remap-path-prefix` flags ordered **broad-to-specific** (`/home`, `/cargo`, `/rustup`,
/// `/workspace`) because `rustc` resolves remap prefixes last-match-wins.
fn collect_remap_flags_for(
    root: &Path,
    home: Option<&Path>,
    cargo_home: Option<&Path>,
    rustup_home: Option<&Path>,
) -> Vec<String> {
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

    if let Some(h) = home {
        push_remap(h, "/home");
    }
    if let Some(ch) = cargo_home {
        push_remap(ch, "/cargo");
    }
    if let Some(rh) = rustup_home {
        push_remap(rh, "/rustup");
    }
    push_remap(root, "/workspace");

    flags
}

fn collect_remap_flags(root: &Path) -> Vec<String> {
    let home = env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from);
    let cargo_home = env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".cargo")));
    let rustup_home = env::var_os("RUSTUP_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".rustup")));

    collect_remap_flags_for(
        root,
        home.as_deref(),
        cargo_home.as_deref(),
        rustup_home.as_deref(),
    )
}

fn atomic_write_file(target_file: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target_file
        .parent()
        .ok_or_else(|| format!("Target path has no parent: {}", target_file.display()))?;
    let file_name = target_file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("output");
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", std::process::id()));

    fs::write(&tmp_path, bytes)
        .map_err(|e| format!("Failed to write temp file {}: {e}", tmp_path.display()))?;

    if let Err(rename_err) = fs::rename(&tmp_path, target_file) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to atomically move {} -> {}: {rename_err}",
            tmp_path.display(),
            target_file.display()
        ));
    }

    Ok(())
}

fn run_build_wasm(
    skip_opt: bool,
    deterministic: bool,
    pkg_filter: Option<&str>,
) -> Result<(), String> {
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
            supports_deterministic: true,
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
            supports_deterministic: true,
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
            supports_deterministic: false,
        },
    ];

    // Single canonical shared Wasm directory (zero duplicate copies in apps/*/public/wasm!)
    let dest_dir = root.join("packages").join("abi").join("wasm");
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("create_dir_all {} failed: {e}", dest_dir.display()))?;

    let wasm_opt = if skip_opt {
        None
    } else {
        match locate_wasm_opt(&root)? {
            Some(found) => Some(found),
            None => {
                return Err(
                    "wasm-opt not found (checked WASM_OPT env var, native `wasm-opt` on PATH, and `node_modules/binaryen/bin/wasm-opt`). Install Binaryen / run `pnpm install`, or pass `--no-opt` explicitly."
                        .into(),
                );
            }
        }
    };

    if let Some((prog, prefix_args)) = &wasm_opt {
        println!(
            "[xtask] Using wasm-opt: {} {:?}",
            prog.display(),
            prefix_args
        );
    } else {
        println!("[xtask] --no-opt set: emitting rustc fat-LTO release .wasm");
    }

    let cargo_target_base = env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("target"));
    let release_dir = cargo_target_base
        .join("wasm32-unknown-unknown")
        .join("release");

    let remap_flags = collect_remap_flags(&root);
    let home_path = env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from);
    let mut forbidden_paths: Vec<&Path> = vec![root.as_path()];
    if let Some(h) = home_path.as_deref() {
        forbidden_paths.push(h);
    }

    let mut built_any = false;

    for spec in &specs {
        if let Some(filter) = pkg_filter {
            if spec.package != filter {
                continue;
            }
        }
        built_any = true;

        let mut features: Vec<&str> = spec.extra_features.to_vec();
        if deterministic && spec.supports_deterministic {
            features.push("deterministic");
        }

        println!(
            "[xtask] Compiling {} -> {} (fixed memory: {} MiB / {} pages, features: {:?})",
            spec.package,
            spec.output_filename,
            spec.memory_bytes / (1024 * 1024),
            spec.memory_pages,
            features,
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

        if !features.is_empty() {
            cmd.arg("--features").arg(features.join(","));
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
                .arg("--enable-reference-types")
                .arg("--enable-multivalue")
                .arg("--enable-bulk-memory")
                .arg("--enable-sign-ext")
                .arg("--enable-nontrapping-float-to-int")
                .arg("--enable-mutable-globals")
                .arg("--enable-simd")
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

        let relaxed_policy = if spec.relaxed_simd {
            RelaxedSimdPolicy::ForbidInExports(FORBIDDEN_RELAXED_SIM_EXPORTS)
        } else {
            RelaxedSimdPolicy::ForbidAll
        };

        let summary = verify_wasm_binary(
            spec.output_filename,
            &wasm_bytes,
            spec.memory_pages,
            relaxed_policy,
            &forbidden_paths,
        )?;

        let target_file = dest_dir.join(spec.output_filename);
        atomic_write_file(&target_file, &wasm_bytes)?;

        println!(
            "[xtask] Ready: {} ({} bytes | mem={}..{} pages | imports=0 | funcs={} | relaxed_ops={} | data_segs={} | data={} B | code={} B) -> {}",
            spec.output_filename,
            wasm_bytes.len(),
            summary.min_pages,
            summary.max_pages,
            summary.function_count,
            summary.relaxed_simd_op_count,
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

#[derive(Debug, PartialEq, Eq)]
struct WasmBinarySummary {
    min_pages: u32,
    max_pages: u32,
    function_count: u32,
    relaxed_simd_op_count: usize,
    data_segments: u32,
    data_section_bytes: usize,
    code_section_bytes: usize,
}

fn read_byte_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<u8, String> {
    if *pos >= limit || *pos >= bytes.len() {
        return Err(format!("Unexpected EOF at byte {} (limit {limit})", *pos));
    }
    let b = bytes[*pos];
    *pos += 1;
    Ok(b)
}

fn skip_bytes_bounded(pos: &mut usize, count: usize, limit: usize) -> Result<(), String> {
    let end = pos
        .checked_add(count)
        .filter(|&e| e <= limit)
        .ok_or_else(|| {
            format!(
                "Unexpected EOF skipping {count} bytes at {} (limit {limit})",
                *pos
            )
        })?;
    *pos = end;
    Ok(())
}

fn read_uleb128_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<u32, String> {
    let mut result: u32 = 0;
    let mut shift: u32 = 0;
    loop {
        let b = read_byte_bounded(bytes, pos, limit)?;
        if shift == 28 && (b & 0xf0) != 0 {
            return Err(format!("ULEB128 u32 overflow at byte {}", *pos - 1));
        }
        result |= ((b & 0x7f) as u32) << shift;
        if (b & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 35 {
            return Err(format!("ULEB128 u32 overflow at byte {}", *pos - 1));
        }
    }
}

fn read_sleb128_bounded(
    bytes: &[u8],
    pos: &mut usize,
    limit: usize,
    max_bits: u32,
) -> Result<(), String> {
    let max_bytes = max_bits.div_ceil(7);
    for idx in 0..max_bytes {
        let b = read_byte_bounded(bytes, pos, limit)?;
        if (b & 0x80) == 0 {
            return Ok(());
        }
        if idx + 1 == max_bytes {
            return Err(format!(
                "SLEB128 ({max_bits}-bit) overflow at byte {}",
                *pos - 1
            ));
        }
    }
    Err("SLEB128 decode error".into())
}

fn skip_memarg_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<(), String> {
    let align = read_uleb128_bounded(bytes, pos, limit)?;
    if (align & 0x40) != 0 {
        // Multi-memory encoding flag (Wasm multi-memory proposal): memidx precedes offset.
        let _memidx = read_uleb128_bounded(bytes, pos, limit)?;
    }
    let _offset = read_uleb128_bounded(bytes, pos, limit)?;
    Ok(())
}

fn skip_valtype_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<(), String> {
    let b = read_byte_bounded(bytes, pos, limit)?;
    match b {
        0x7f | 0x7e | 0x7d | 0x7c | 0x7b | 0x70 | 0x6f => Ok(()),
        0x63 | 0x64 => read_sleb128_bounded(bytes, pos, limit, 33),
        other => Err(format!(
            "Unsupported Wasm valtype 0x{other:02x} at byte {}",
            *pos - 1
        )),
    }
}

/// Decodes a single Wasm function body (locals + instructions) using the exact WebAssembly 2.0 +
/// SIMD128 + Relaxed-SIMD + Reference-Types + Bulk-Memory + Sign-Ext + Multivalue opcode table.
/// Returns every `relaxed-simd` sub-opcode (`0x100..=0x114`) encountered in this function.
fn scan_wasm_function_body_for_relaxed_simd(
    bytes: &[u8],
    start: usize,
    body_end: usize,
) -> Result<Vec<u32>, String> {
    let mut p = start;

    // 1. Parse local declarations
    let local_decl_count = read_uleb128_bounded(bytes, &mut p, body_end)?;
    for _ in 0..local_decl_count {
        let _count = read_uleb128_bounded(bytes, &mut p, body_end)?;
        skip_valtype_bounded(bytes, &mut p, body_end)?;
    }

    // 2. Walk every instruction cleanly up to `body_end`
    let mut relaxed_ops = Vec::new();
    while p < body_end {
        let op = read_byte_bounded(bytes, &mut p, body_end)?;
        match op {
            // Control flow without immediates
            0x00 | 0x01 | 0x05 | 0x0b | 0x0f => {}
            // `block`, `loop`, `if` with blocktype
            0x02..=0x04 => {
                if p >= body_end {
                    return Err(format!("Truncated blocktype at byte {p}"));
                }
                match bytes[p] {
                    0x40 | 0x7f | 0x7e | 0x7d | 0x7c | 0x7b | 0x70 | 0x6f => {
                        p += 1;
                    }
                    _ => {
                        read_sleb128_bounded(bytes, &mut p, body_end, 33)?;
                    }
                }
            }
            // `br`, `br_if`
            0x0c | 0x0d => {
                let _label = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // `br_table`
            0x0e => {
                let count = read_uleb128_bounded(bytes, &mut p, body_end)?;
                for _ in 0..count {
                    let _label = read_uleb128_bounded(bytes, &mut p, body_end)?;
                }
                let _default = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // `call`, `return_call`
            0x10 | 0x12 => {
                let _funcidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // `call_indirect`, `return_call_indirect`
            0x11 | 0x13 => {
                let _typeidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
                let _tableidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // `drop`, untyped `select`
            0x1a | 0x1b => {}
            // typed `select t*` (reference-types)
            0x1c => {
                let n = read_uleb128_bounded(bytes, &mut p, body_end)?;
                for _ in 0..n {
                    skip_valtype_bounded(bytes, &mut p, body_end)?;
                }
            }
            // `local.*`, `global.*`, `table.get/set`
            0x20..=0x26 => {
                let _idx = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // Scalar loads & stores
            0x28..=0x3e => {
                skip_memarg_bounded(bytes, &mut p, body_end)?;
            }
            // `memory.size`, `memory.grow`
            0x3f | 0x40 => {
                let _memidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // Numeric constants
            0x41 => read_sleb128_bounded(bytes, &mut p, body_end, 32)?,
            0x42 => read_sleb128_bounded(bytes, &mut p, body_end, 64)?,
            0x43 => skip_bytes_bounded(&mut p, 4, body_end)?,
            0x44 => skip_bytes_bounded(&mut p, 8, body_end)?,
            // Numeric ops + sign-extension ops (`0xc0..=0xc4`) — zero immediates
            0x45..=0xc4 => {}
            // Reference types
            0xd0 => read_sleb128_bounded(bytes, &mut p, body_end, 33)?, // `ref.null`
            0xd1 => {}                                                  // `ref.is_null`
            0xd2 => {
                let _funcidx = read_uleb128_bounded(bytes, &mut p, body_end)?; // `ref.func`
            }
            // `0xfc` prefix: saturating truncations, bulk-memory, table ops
            0xfc => {
                let sub = read_uleb128_bounded(bytes, &mut p, body_end)?;
                match sub {
                    0..=7 => {} // `trunc_sat`
                    8 | 10 | 12 | 14 => {
                        // `memory.init`, `memory.copy`, `table.init`, `table.copy`
                        let _a = read_uleb128_bounded(bytes, &mut p, body_end)?;
                        let _b = read_uleb128_bounded(bytes, &mut p, body_end)?;
                    }
                    9 | 11 | 13 | 15..=17 => {
                        // `data.drop`, `memory.fill`, `elem.drop`, `table.grow/size/fill`
                        let _a = read_uleb128_bounded(bytes, &mut p, body_end)?;
                    }
                    other => {
                        return Err(format!(
                            "Unsupported 0xfc sub-opcode 0x{other:x} at byte {}",
                            p - 1
                        ));
                    }
                }
            }
            // `0xfd` prefix: SIMD128 & Relaxed-SIMD
            0xfd => {
                let sub = read_uleb128_bounded(bytes, &mut p, body_end)?;
                match sub {
                    0..=11 | 92..=93 => skip_memarg_bounded(bytes, &mut p, body_end)?,
                    12 | 13 => skip_bytes_bounded(&mut p, 16, body_end)?, // `v128.const`, `i8x16.shuffle`
                    21..=34 => skip_bytes_bounded(&mut p, 1, body_end)?, // `extract_lane` / `replace_lane`
                    84..=91 => {
                        skip_memarg_bounded(bytes, &mut p, body_end)?;
                        skip_bytes_bounded(&mut p, 1, body_end)?;
                    }
                    0x100..=0x114 => {
                        relaxed_ops.push(sub);
                    }
                    14..=20 | 35..=83 | 94..=255 => {}
                    other => {
                        return Err(format!(
                            "Unsupported 0xfd SIMD sub-opcode 0x{other:x} at byte {}",
                            p - 1
                        ));
                    }
                }
            }
            // `0xfe` prefix: atomic ops
            0xfe => {
                let sub = read_uleb128_bounded(bytes, &mut p, body_end)?;
                if sub == 0x03 {
                    let _zero = read_byte_bounded(bytes, &mut p, body_end)?;
                } else {
                    skip_memarg_bounded(bytes, &mut p, body_end)?;
                }
            }
            other => {
                return Err(format!(
                    "Unsupported Wasm opcode 0x{other:02x} at byte {}",
                    p - 1
                ));
            }
        }
    }

    Ok(relaxed_ops)
}

fn verify_no_leaked_paths(
    name: &str,
    bytes: &[u8],
    forbidden_paths: &[&Path],
) -> Result<(), String> {
    let mut needles: Vec<String> = Vec::new();
    for path in forbidden_paths {
        let s = path.to_string_lossy();
        if s.len() >= 6 {
            needles.push(s.to_ascii_lowercase());
            let fwd = s.replace('\\', "/").to_ascii_lowercase();
            if !needles.contains(&fwd) {
                needles.push(fwd);
            }
            let back = s.replace('/', "\\").to_ascii_lowercase();
            if !needles.contains(&back) {
                needles.push(back);
            }
        }
    }
    if needles.is_empty() {
        return Ok(());
    }

    let lowered: Vec<u8> = bytes.iter().map(u8::to_ascii_lowercase).collect();
    for needle in &needles {
        let nb = needle.as_bytes();
        if lowered.windows(nb.len()).any(|w| w == nb) {
            return Err(format!(
                "{name}: host path ({needle}) leaked into compiled Wasm binary!"
            ));
        }
    }
    Ok(())
}

fn verify_wasm_binary(
    name: &str,
    bytes: &[u8],
    expected_pages: u32,
    relaxed_policy: RelaxedSimdPolicy<'_>,
    forbidden_paths: &[&Path],
) -> Result<WasmBinarySummary, String> {
    if bytes.len() < 8 || &bytes[0..8] != b"\x00asm\x01\x00\x00\x00" {
        return Err(format!("{name}: invalid Wasm magic/version header"));
    }

    let mut pos = 8usize;
    let total_len = bytes.len();
    let mut found_mem: Option<(u32, Option<u32>)> = None;
    let mut import_count: u32 = 0;
    let mut data_segments: u32 = 0;
    let mut data_section_bytes: usize = 0;
    let mut code_section_bytes: usize = 0;
    let mut function_count: u32 = 0;
    let mut export_func_names: BTreeMap<u32, Vec<String>> = BTreeMap::new();
    let mut relaxed_by_func: BTreeMap<u32, Vec<u32>> = BTreeMap::new();

    while pos < total_len {
        let sec_id = read_byte_bounded(bytes, &mut pos, total_len)?;
        let sec_size = read_uleb128_bounded(bytes, &mut pos, total_len)? as usize;
        let sec_end = pos
            .checked_add(sec_size)
            .filter(|&e| e <= total_len)
            .ok_or_else(|| format!("{name}: truncated section {sec_id}"))?;

        match sec_id {
            2 => {
                // Import section — zero-glue ABI forbids all host imports!
                let mut q = pos;
                import_count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
            }
            5 => {
                // Memory section
                let mut q = pos;
                let count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                if count >= 1 {
                    let flags = read_byte_bounded(bytes, &mut q, sec_end)?;
                    let min_p = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                    let max_p = if (flags & 1) != 0 {
                        Some(read_uleb128_bounded(bytes, &mut q, sec_end)?)
                    } else {
                        None
                    };
                    found_mem = Some((min_p, max_p));
                }
            }
            7 => {
                // Export section
                let mut q = pos;
                let count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..count {
                    let name_len = read_uleb128_bounded(bytes, &mut q, sec_end)? as usize;
                    let name_end = q
                        .checked_add(name_len)
                        .filter(|&e| e <= sec_end)
                        .ok_or_else(|| format!("{name}: truncated export name"))?;
                    let export_name = String::from_utf8_lossy(&bytes[q..name_end]).into_owned();
                    q = name_end;
                    let kind = read_byte_bounded(bytes, &mut q, sec_end)?;
                    let idx = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                    if kind == 0 {
                        export_func_names.entry(idx).or_default().push(export_name);
                    }
                }
            }
            10 => {
                // Code section — decode every function body accurately
                code_section_bytes = sec_size;
                let mut q = pos;
                function_count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for func_idx in 0..function_count {
                    let body_size = read_uleb128_bounded(bytes, &mut q, sec_end)? as usize;
                    let body_end = q
                        .checked_add(body_size)
                        .filter(|&e| e <= sec_end)
                        .ok_or_else(|| {
                            format!("{name}: truncated code body for func #{func_idx}")
                        })?;
                    let relaxed_ops = scan_wasm_function_body_for_relaxed_simd(bytes, q, body_end)
                        .map_err(|e| format!("{name} func #{func_idx}: {e}"))?;
                    if !relaxed_ops.is_empty() {
                        relaxed_by_func.insert(func_idx, relaxed_ops);
                    }
                    q = body_end;
                }
            }
            11 => {
                data_section_bytes = sec_size;
                let mut q = pos;
                data_segments = read_uleb128_bounded(bytes, &mut q, sec_end)?;
            }
            _ => {}
        }

        pos = sec_end;
    }

    if import_count != 0 {
        return Err(format!(
            "{name}: Wasm module declares {import_count} imports; zero-glue ABI requires 0 imports"
        ));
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

    // Enforce relaxed-simd determinism isolation policy
    let mut relaxed_simd_op_count = 0usize;
    for ops in relaxed_by_func.values() {
        relaxed_simd_op_count += ops.len();
    }
    match relaxed_policy {
        RelaxedSimdPolicy::ForbidAll => {
            if !relaxed_by_func.is_empty() {
                let details: Vec<String> = relaxed_by_func
                    .iter()
                    .map(|(fi, ops)| {
                        let exp = export_func_names
                            .get(fi)
                            .map(|v| format!(" ({})", v.join(",")))
                            .unwrap_or_default();
                        let hex_ops: Vec<String> = ops.iter().map(|o| format!("0x{o:x}")).collect();
                        format!("func #{fi}{exp}: [{}]", hex_ops.join(", "))
                    })
                    .collect();
                return Err(format!(
                    "{name}: forbidden relaxed-simd opcodes found in strict simd128 artifact: {}",
                    details.join("; ")
                ));
            }
        }
        RelaxedSimdPolicy::ForbidInExports(forbidden_exports) => {
            for (&func_idx, ops) in &relaxed_by_func {
                if let Some(names) = export_func_names.get(&func_idx) {
                    for exp_name in names {
                        if forbidden_exports.iter().any(|&f| f == exp_name) {
                            let hex_ops: Vec<String> =
                                ops.iter().map(|o| format!("0x{o:x}")).collect();
                            return Err(format!(
                                "{name}: relaxed-simd opcodes [{}] leaked into deterministic simulation export `{exp_name}` (func #{func_idx})!",
                                hex_ops.join(", ")
                            ));
                        }
                    }
                }
            }
        }
    }

    verify_no_leaked_paths(name, bytes, forbidden_paths)?;

    Ok(WasmBinarySummary {
        min_pages: min_p,
        max_pages: max_p,
        function_count,
        relaxed_simd_op_count,
        data_segments,
        data_section_bytes,
        code_section_bytes,
    })
}

fn probe_command_version(prog: &Path, prefix_args: &[String]) -> bool {
    let mut cmd = Command::new(prog);
    for arg in prefix_args {
        cmd.arg(arg);
    }
    cmd.arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Locates `wasm-opt` in deterministic priority order:
/// 1. `WASM_OPT` environment variable (fails explicitly if set but broken)
/// 2. Native `wasm-opt` on `PATH` (probed directly with `.status.success()`, never `cmd /C`)
/// 3. Local `node_modules/binaryen/bin/wasm-opt` invoked directly via `node`
fn locate_wasm_opt(root: &Path) -> Result<Option<(PathBuf, Vec<String>)>, String> {
    if let Some(env_val) = env::var_os("WASM_OPT") {
        if !env_val.is_empty() {
            let env_path = PathBuf::from(env_val);
            if probe_command_version(&env_path, &[]) {
                return Ok(Some((env_path, Vec::new())));
            }
            return Err(format!(
                "WASM_OPT is set to `{}` but failed `--version` check",
                env_path.display()
            ));
        }
    }

    let native = PathBuf::from("wasm-opt");
    if probe_command_version(&native, &[]) {
        return Ok(Some((native, Vec::new())));
    }

    let bin_js = root
        .join("node_modules")
        .join("binaryen")
        .join("bin")
        .join("wasm-opt");
    if bin_js.is_file() {
        let node = PathBuf::from("node");
        let args = vec![bin_js.to_string_lossy().into_owned()];
        if probe_command_version(&node, &args) {
            return Ok(Some((node, args)));
        }
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_uleb(mut val: u32, out: &mut Vec<u8>) {
        loop {
            let mut b = (val & 0x7f) as u8;
            val >>= 7;
            if val != 0 {
                b |= 0x80;
            }
            out.push(b);
            if val == 0 {
                break;
            }
        }
    }

    fn push_section(module: &mut Vec<u8>, sec_id: u8, payload: &[u8]) {
        module.push(sec_id);
        encode_uleb(payload.len() as u32, module);
        module.extend_from_slice(payload);
    }

    fn build_minimal_wasm(
        pages: u32,
        include_import: bool,
        export_name: &str,
        body_instrs: &[u8],
        data_bytes: Option<&[u8]>,
    ) -> Vec<u8> {
        let mut m = b"\x00asm\x01\x00\x00\x00".to_vec();
        // Section 1: Type `[() -> ()]`
        push_section(&mut m, 1, &[0x01, 0x60, 0x00, 0x00]);
        if include_import {
            // Section 2: Import 1 dummy function `env.noop`
            let mut imp = vec![0x01, 0x03];
            imp.extend_from_slice(b"env");
            imp.push(0x04);
            imp.extend_from_slice(b"noop");
            imp.push(0x00); // func
            imp.push(0x00); // type 0
            push_section(&mut m, 2, &imp);
        }
        // Section 3: Function `[type 0]`
        push_section(&mut m, 3, &[0x01, 0x00]);
        // Section 5: Memory `[flags=1 (has max), min=pages, max=pages]`
        let mut mem = vec![0x01, 0x01];
        encode_uleb(pages, &mut mem);
        encode_uleb(pages, &mut mem);
        push_section(&mut m, 5, &mem);
        // Section 7: Export `export_name -> func 0`
        let mut exp = vec![0x01];
        encode_uleb(export_name.len() as u32, &mut exp);
        exp.extend_from_slice(export_name.as_bytes());
        exp.push(0x00); // func kind
        exp.push(0x00); // func 0
        push_section(&mut m, 7, &exp);
        // Section 10: Code (1 body: 0 locals + body_instrs + 0x0b end)
        let mut body = vec![0x00]; // 0 local decls
        body.extend_from_slice(body_instrs);
        body.push(0x0b); // end
        let mut code = vec![0x01];
        encode_uleb(body.len() as u32, &mut code);
        code.extend_from_slice(&body);
        push_section(&mut m, 10, &code);
        if let Some(data) = data_bytes {
            // Section 11: 1 active data segment at offset 0
            let mut seg = vec![0x01, 0x00, 0x41, 0x00, 0x0b];
            encode_uleb(data.len() as u32, &mut seg);
            seg.extend_from_slice(data);
            push_section(&mut m, 11, &seg);
        }
        m
    }

    #[test]
    fn cli_parser_rejects_unknown_flags_and_accepts_valid_options() {
        let s = |xs: &[&str]| xs.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();

        // Typo `--chek` MUST error instead of silently overwriting `packages/abi/src/index.ts`
        assert!(parse_cli_args(&s(&["codegen-abi", "--chek"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--noopt"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--package"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--package="])).is_err());
        assert!(parse_cli_args(&s(&["unknown-cmd"])).is_err());
        assert!(parse_cli_args(&[]).is_err());

        assert_eq!(
            parse_cli_args(&s(&["codegen-abi"])),
            Ok(CliCommand::CodegenAbi { check_only: false })
        );
        assert_eq!(
            parse_cli_args(&s(&["codegen-abi", "--check"])),
            Ok(CliCommand::CodegenAbi { check_only: true })
        );
        assert_eq!(
            parse_cli_args(&s(&[
                "build-wasm",
                "--no-opt",
                "--deterministic",
                "-p",
                "engine-sim"
            ])),
            Ok(CliCommand::BuildWasm {
                skip_opt: true,
                deterministic: true,
                pkg_filter: Some("engine-sim".into()),
            })
        );
        assert_eq!(
            parse_cli_args(&s(&["build-wasm", "--package=engine-audio-dsp"])),
            Ok(CliCommand::BuildWasm {
                skip_opt: false,
                deterministic: false,
                pkg_filter: Some("engine-audio-dsp".into()),
            })
        );
    }

    #[test]
    fn collect_remap_flags_orders_broad_to_specific_for_rustc_last_match_wins() {
        let flags = collect_remap_flags_for(
            Path::new(r"C:\Dev\3.engine"),
            Some(Path::new(r"C:\Users\alice")),
            Some(Path::new(r"C:\Users\alice\.cargo")),
            Some(Path::new(r"C:\Users\alice\.rustup")),
        );
        let idx_home = flags
            .iter()
            .position(|f| f.ends_with("=/home"))
            .expect("home remap present");
        let idx_cargo = flags
            .iter()
            .position(|f| f.ends_with("=/cargo"))
            .expect("cargo remap present");
        let idx_rustup = flags
            .iter()
            .position(|f| f.ends_with("=/rustup"))
            .expect("rustup remap present");
        let idx_ws = flags
            .iter()
            .position(|f| f.ends_with("=/workspace"))
            .expect("workspace remap present");

        assert!(
            idx_home < idx_cargo && idx_cargo < idx_rustup && idx_rustup < idx_ws,
            "Remap flags must be ordered broad-to-specific: {flags:?}"
        );
    }

    #[test]
    fn verify_wasm_binary_handles_truncated_memory_section_without_panicking() {
        // Memory section claims size=1 (`count=1`), missing flags/min/max bytes!
        let mut malformed = b"\x00asm\x01\x00\x00\x00".to_vec();
        push_section(&mut malformed, 5, &[0x01]);
        let err = verify_wasm_binary(
            "malformed.wasm",
            &malformed,
            512,
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("EOF"), "Expected EOF error, got: {err}");
    }

    #[test]
    fn verify_wasm_binary_rejects_nonzero_imports() {
        let wasm = build_minimal_wasm(512, true, "sim_init", &[], None);
        let err = verify_wasm_binary(
            "with_import.wasm",
            &wasm,
            512,
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("imports"), "Expected import error, got: {err}");
    }

    #[test]
    fn verify_wasm_binary_detects_case_insensitive_host_and_workspace_path_leaks() {
        let wasm = build_minimal_wasm(
            512,
            false,
            "sim_init",
            &[],
            Some(b"panic at c:/dev/3.engine/crates/engine-sim/src/lib.rs"),
        );
        let err = verify_wasm_binary(
            "leaked_ws.wasm",
            &wasm,
            512,
            RelaxedSimdPolicy::ForbidAll,
            &[Path::new(r"C:\Dev\3.engine")],
        )
        .unwrap_err();
        assert!(
            err.contains("leaked"),
            "Expected path leak error, got: {err}"
        );

        let wasm_home = build_minimal_wasm(
            512,
            false,
            "sim_init",
            &[],
            Some(b"C:\\USERS\\ALICE\\.cargo\\registry"),
        );
        let err_home = verify_wasm_binary(
            "leaked_home.wasm",
            &wasm_home,
            512,
            RelaxedSimdPolicy::ForbidAll,
            &[Path::new(r"c:\users\alice")],
        )
        .unwrap_err();
        assert!(
            err_home.contains("leaked"),
            "Expected case-insensitive home leak error, got: {err_home}"
        );
    }

    #[test]
    fn wasm_opcode_walker_catches_relaxed_simd_and_avoids_v128_const_false_positives() {
        // 1. False-positive guard: `v128.const` payload containing `0xfd, 0x80, 0x02` & `0xfd, 0x8e, 0x02`
        // followed by `drop`. MUST decode with 0 relaxed-simd opcodes!
        let mut const_instrs = vec![0xfd, 0x0c]; // v128.const
        const_instrs.extend_from_slice(&[
            0xfd, 0x80, 0x02, 0xfd, 0x8e, 0x02, 0xfd, 0x85, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00,
        ]);
        const_instrs.push(0x1a); // drop
        let safe_wasm = build_minimal_wasm(512, false, "sim_step_frame", &const_instrs, None);
        let summary = verify_wasm_binary(
            "safe_const.wasm",
            &safe_wasm,
            512,
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .expect("v128.const bytes resembling relaxed-simd must NOT false-positive");
        assert_eq!(summary.relaxed_simd_op_count, 0);

        // 2. True positive: `v128.const 0`, `v128.const 0`, `f32x4.relaxed_max` (`0xfd 0x8e 0x02`), `drop`
        let mut relaxed_instrs = Vec::new();
        for _ in 0..2 {
            relaxed_instrs.extend_from_slice(&[0xfd, 0x0c]);
            relaxed_instrs.extend_from_slice(&[0u8; 16]);
        }
        relaxed_instrs.extend_from_slice(&[0xfd, 0x8e, 0x02, 0x1a]); // f32x4.relaxed_max + drop
        let leaked_wasm = build_minimal_wasm(512, false, "sim_step_frame", &relaxed_instrs, None);

        // Rejected by ForbidAll
        let err_all = verify_wasm_binary(
            "leaked_all.wasm",
            &leaked_wasm,
            512,
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(err_all.contains("0x10e"), "Expected 0x10e in {err_all}");

        // Rejected by ForbidInExports when inside `sim_step_frame`
        let err_exp = verify_wasm_binary(
            "leaked_sim.wasm",
            &leaked_wasm,
            512,
            RelaxedSimdPolicy::ForbidInExports(FORBIDDEN_RELAXED_SIM_EXPORTS),
            &[],
        )
        .unwrap_err();
        assert!(
            err_exp.contains("sim_step_frame") && err_exp.contains("0x10e"),
            "Expected sim_step_frame leak error, got: {err_exp}"
        );

        // Allowed by ForbidInExports when isolated in a presentation-only helper export
        let isolated_wasm =
            build_minimal_wasm(512, false, "presentation_cull", &relaxed_instrs, None);
        let iso_summary = verify_wasm_binary(
            "isolated_presentation.wasm",
            &isolated_wasm,
            512,
            RelaxedSimdPolicy::ForbidInExports(FORBIDDEN_RELAXED_SIM_EXPORTS),
            &[],
        )
        .expect("Isolated presentation relaxed-simd must pass policy");
        assert_eq!(iso_summary.relaxed_simd_op_count, 1);
    }

    #[test]
    fn wasm_opcode_walker_parses_existing_simd128_and_audio_dsp_binaries_cleanly() {
        let wasm_dir = workspace_root().join("packages").join("abi").join("wasm");
        let sim_path = wasm_dir.join("engine_sim_simd128.wasm");
        if sim_path.is_file() {
            let bytes = fs::read(&sim_path).expect("read engine_sim_simd128.wasm");
            let summary = verify_wasm_binary(
                "engine_sim_simd128.wasm",
                &bytes,
                SIM_WASM_MEMORY_PAGES,
                RelaxedSimdPolicy::ForbidAll,
                &[],
            )
            .expect("engine_sim_simd128.wasm must parse with 0 relaxed-simd opcodes");
            assert_eq!(summary.relaxed_simd_op_count, 0);
            assert!(summary.function_count > 100);
        }
        let dsp_path = wasm_dir.join("engine_audio_dsp.wasm");
        if dsp_path.is_file() {
            let bytes = fs::read(&dsp_path).expect("read engine_audio_dsp.wasm");
            let summary = verify_wasm_binary(
                "engine_audio_dsp.wasm",
                &bytes,
                AUDIO_WASM_MEMORY_PAGES,
                RelaxedSimdPolicy::ForbidAll,
                &[],
            )
            .expect("engine_audio_dsp.wasm must parse with 0 relaxed-simd opcodes");
            assert_eq!(summary.relaxed_simd_op_count, 0);
            assert!(summary.function_count >= 10);
        }
    }

    #[test]
    fn atomic_write_file_creates_and_replaces_existing_file_cleanly() {
        let dir = env::temp_dir().join(format!("xtask_atomic_test_{}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let target = dir.join("artifact.wasm");
        atomic_write_file(&target, b"first-payload").expect("initial atomic write");
        assert_eq!(fs::read(&target).unwrap(), b"first-payload");
        atomic_write_file(&target, b"second-payload-longer").expect("overwrite atomic write");
        assert_eq!(fs::read(&target).unwrap(), b"second-payload-longer");
        let _ = fs::remove_dir_all(&dir);
    }
}
