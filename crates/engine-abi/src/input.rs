//! Input Boundary ABI: 64-Byte Cache-Aligned Atomic Latching `InputFrameState`.
//!
//! Shared across Main Thread (`SabAtomicInputTransport` / `LocalBufferInputTransport`)
//! and Dedicated Engine Worker (`engine-sim.wasm`).

use bytemuck::{Pod, Zeroable};

/// Fixed-point shift for Q24.8 mouse & wheel accumulators (`1 px = 256` units).
pub const INPUT_FIXED_SHIFT: u32 = 8;
/// Fixed-point multiplier for Q24.8 mouse & wheel accumulators.
pub const INPUT_FIXED_SCALE: f32 = 256.0;
/// Reciprocal multiplier decoding Q24.8 `i32` accumulators to `f32` pixels/ticks.
pub const INPUT_FIXED_INV_SCALE: f32 = 1.0 / 256.0;

/// SNORM16 quantization divisor for `gamepad_axes_snorm16` (`[-32767..32767] -> [-1.0..1.0]`).
pub const GAMEPAD_SNORM16_SCALE: f32 = 32767.0;
/// Reciprocal multiplier decoding SNORM16 `i16` axes to `f32`.
pub const GAMEPAD_SNORM16_INV_SCALE: f32 = 1.0 / 32767.0;

/// `status_flags` bit 0: Browser pointer lock is currently active.
pub const INPUT_STATUS_POINTER_LOCKED: u32 = 1 << 0;
/// `status_flags` bit 1: Raw OS mouse input (`unadjustedMovement: true`) is active.
pub const INPUT_STATUS_UNADJUSTED_MOVEMENT: u32 = 1 << 1;
/// `status_flags` bit 2: At least one W3C standard gamepad is connected & active.
pub const INPUT_STATUS_GAMEPAD_ACTIVE: u32 = 1 << 2;
/// `status_flags` bit 3: Opt-in Tier-2 WebHID peripheral (e.g. DualSense) is active.
pub const INPUT_STATUS_WEBHID_ACTIVE: u32 = 1 << 3;
/// `status_flags` bit 4: Window/Document currently owns input focus.
pub const INPUT_STATUS_WINDOW_FOCUSED: u32 = 1 << 4;
/// Shift for `active_gamepad_idx` (`u8`) stored in `status_flags` bits `8..15`.
pub const INPUT_STATUS_GAMEPAD_IDX_SHIFT: u32 = 8;
/// Mask for `active_gamepad_idx` (`bits 8..15`).
pub const INPUT_STATUS_GAMEPAD_IDX_MASK: u32 = 0x0000_FF00;

// Canonical Logical Action Bit Indices (0..63) inside `buttons_held` / latches.
pub const ACTION_MOVE_FORWARD: u32 = 0;
pub const ACTION_MOVE_BACKWARD: u32 = 1;
pub const ACTION_MOVE_LEFT: u32 = 2;
pub const ACTION_MOVE_RIGHT: u32 = 3;
pub const ACTION_JUMP: u32 = 4;
pub const ACTION_CROUCH: u32 = 5;
pub const ACTION_SPRINT: u32 = 6;
pub const ACTION_INTERACT: u32 = 7;
pub const ACTION_PRIMARY_FIRE: u32 = 8;
pub const ACTION_SECONDARY_FIRE: u32 = 9;
pub const ACTION_RELOAD: u32 = 10;
pub const ACTION_MELEE: u32 = 11;
pub const ACTION_ABILITY_1: u32 = 12;
pub const ACTION_ABILITY_2: u32 = 13;
pub const ACTION_WEAPON_NEXT: u32 = 14;
pub const ACTION_WEAPON_PREV: u32 = 15;
pub const ACTION_PAUSE_MENU: u32 = 16;
pub const ACTION_DEBUG_OVERLAY: u32 = 17;
pub const ACTION_DPAD_UP: u32 = 18;
pub const ACTION_DPAD_DOWN: u32 = 19;
pub const ACTION_DPAD_LEFT: u32 = 20;
pub const ACTION_DPAD_RIGHT: u32 = 21;

// Gamepad Axis Indices inside `gamepad_axes_snorm16`.
pub const GAMEPAD_AXIS_LEFT_X: usize = 0;
pub const GAMEPAD_AXIS_LEFT_Y: usize = 1;
pub const GAMEPAD_AXIS_RIGHT_X: usize = 2;
pub const GAMEPAD_AXIS_RIGHT_Y: usize = 3;
pub const GAMEPAD_AXIS_LEFT_TRIGGER: usize = 4;
pub const GAMEPAD_AXIS_RIGHT_TRIGGER: usize = 5;

/// Exact 64-byte (1 CPU L1 cache line) atomic-latching input frame state.
///
/// Eliminates the naive `4*u64 + 3*i32 + [f32; 6] = 68B -> 128B` padding overflow
/// while keeping every `u64` naturally 8-byte aligned for JS `BigUint64Array`.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct InputFrameState {
    /// Offset `0..8` (`BigUint64[0]`): Live 64-action held bitmask (`Atomics.or`/`and`).
    pub buttons_held: u64,
    /// Offset `8..16` (`BigUint64[1]`): Intra-frame OR-latched press transitions;
    /// drained atomically via `Atomics.exchange(0n)` so `< 8.33 ms` sub-frame taps are never lost.
    pub buttons_pressed_latch: u64,
    /// Offset `16..24` (`BigUint64[2]`): Intra-frame OR-latched release transitions;
    /// drained atomically via `Atomics.exchange(0n)`.
    pub buttons_released_latch: u64,
    /// Offset `24..32` (`BigUint64[3]`): Monotonic event timestamp in microseconds.
    pub timestamp_us: u64,
    /// Offset `32..36` (`Int32[8]`): Q24.8 fixed-point horizontal mouse delta (`dx * 256`).
    pub mouse_dx_accum: i32,
    /// Offset `36..40` (`Int32[9]`): Q24.8 fixed-point vertical mouse delta (`dy * 256`).
    pub mouse_dy_accum: i32,
    /// Offset `40..44` (`Int32[10]`): Q24.8 fixed-point mouse wheel delta (`wheel * 256`).
    pub wheel_accum: i32,
    /// Offset `44..48` (`Uint32[11]`): Packed status flags & active gamepad index (`bits 8..15`).
    pub status_flags: u32,
    /// Offset `48..60` (`Int16[24..30]` / `Int32[12..15]`): `[LX, LY, RX, RY, L2, R2]` in `[-32767..32767]`.
    pub gamepad_axes_snorm16: [i16; 6],
    /// Offset `60..64` (`Uint32[15]`): Monotonic input snapshot sequence counter.
    pub frame_epoch: u32,
}

const _: () = assert!(core::mem::size_of::<InputFrameState>() == 64);
const _: () = assert!(core::mem::align_of::<InputFrameState>() == 64);

impl InputFrameState {
    pub const SIZE: usize = 64;
    pub const ALIGN: usize = 64;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            buttons_held: 0,
            buttons_pressed_latch: 0,
            buttons_released_latch: 0,
            timestamp_us: 0,
            mouse_dx_accum: 0,
            mouse_dy_accum: 0,
            wheel_accum: 0,
            status_flags: 0,
            gamepad_axes_snorm16: [0; 6],
            frame_epoch: 0,
        }
    }

    #[inline]
    pub const fn is_held(&self, action_id: u32) -> bool {
        if action_id >= 64 {
            return false;
        }
        (self.buttons_held & (1u64 << action_id)) != 0
    }

    /// Returns `true` if the action was pressed at any point during this frame
    /// (including rapid `< 2 ms` sub-frame click taps where `is_held` is already `false`).
    #[inline]
    pub const fn was_pressed(&self, action_id: u32) -> bool {
        if action_id >= 64 {
            return false;
        }
        (self.buttons_pressed_latch & (1u64 << action_id)) != 0
    }

    #[inline]
    pub const fn was_released(&self, action_id: u32) -> bool {
        if action_id >= 64 {
            return false;
        }
        (self.buttons_released_latch & (1u64 << action_id)) != 0
    }

    #[inline]
    pub fn mouse_dx_px(&self) -> f32 {
        (self.mouse_dx_accum as f32) * INPUT_FIXED_INV_SCALE
    }

    #[inline]
    pub fn mouse_dy_px(&self) -> f32 {
        (self.mouse_dy_accum as f32) * INPUT_FIXED_INV_SCALE
    }

    #[inline]
    pub fn wheel_ticks(&self) -> f32 {
        (self.wheel_accum as f32) * INPUT_FIXED_INV_SCALE
    }

    #[inline]
    pub fn gamepad_axis_f32(&self, axis_idx: usize) -> f32 {
        if axis_idx >= 6 {
            return 0.0;
        }
        let raw = self.gamepad_axes_snorm16[axis_idx].clamp(-32767, 32767);
        (raw as f32) * GAMEPAD_SNORM16_INV_SCALE
    }

    #[inline]
    pub const fn active_gamepad_index(&self) -> u8 {
        ((self.status_flags & INPUT_STATUS_GAMEPAD_IDX_MASK) >> INPUT_STATUS_GAMEPAD_IDX_SHIFT)
            as u8
    }
}

impl Default for InputFrameState {
    #[inline]
    fn default() -> Self {
        Self::zeroed()
    }
}
