use core::mem::{align_of, offset_of, size_of};
use gerry_abi::*;

pub fn generate_ts() -> String {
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

    format!(
        r#"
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

/** Decodes an SNORM16 integer `[-32767..32767]` back into `[-1.0..1.0]` (returns `0` on non-finite). */
export function decodeSnorm16(raw: number): number {{
  if (!Number.isFinite(raw)) return 0;
  const clamped = raw < -32767 ? -32767 : raw > 32767 ? 32767 : raw;
  return clamped * GAMEPAD_SNORM16_INV_SCALE;
}}

/** Packs two signed 16-bit integers (`lo16`, `hi16`) into one little-endian `i32` word for `Atomics.store`. */
export function packI16PairLE(lo16: number, hi16: number): number {{
  return ((hi16 & 0xffff) << 16) | (lo16 & 0xffff);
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
    )
}
