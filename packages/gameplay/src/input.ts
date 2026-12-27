import {
  GAMEPAD_SNORM16_INV_SCALE,
  GamepadAxis,
  INPUT_BYTE_OFFSETS,
  INPUT_FIXED_INV_SCALE,
  INPUT_I16_INDEX,
  INPUT_I32_INDEX,
  INPUT_STATUS_POINTER_LOCKED,
  InputAction,
} from '@gerry-engine/abi';
import type { ActionId, Axis, Input } from './types';
import type { WasmMemoryViews } from './views';

function clampAxis(val: number): number {
  return val < -1 ? -1 : val > 1 ? 1 : val;
}

/**
 * Zero-GC `Input` facade reading `InputFrameState` exclusively via 32-bit (`Uint32Array`/`Int32Array`)
 * and 16-bit (`Int16Array`) typed views — zero `BigInt` allocations in hot paths.
 */
export class GameplayInput implements Input {
  private readonly views: WasmMemoryViews;
  private inputByteOffset = 0;

  private heldLo = 0;
  private heldHi = 0;
  private pressedLo = 0;
  private pressedHi = 0;
  private releasedLo = 0;
  private releasedHi = 0;
  private pointerLockedFlag = false;

  private gpLx = 0;
  private gpLy = 0;
  private gpRx = 0;
  private gpRy = 0;
  private gpLt = 0;
  private gpRt = 0;

  public readonly mouse = {
    dx: 0,
    dy: 0,
    wheel: 0,
  };

  public readonly builtin = {
    jump: InputAction.Jump as ActionId,
    primaryFire: InputAction.PrimaryFire as ActionId,
    interact: InputAction.Interact as ActionId,
    sprint: InputAction.Sprint as ActionId,
  };

  constructor(views: WasmMemoryViews, inputByteOffset = 0) {
    this.views = views;
    this.inputByteOffset = inputByteOffset;
  }

  public bind(inputByteOffset: number): void {
    this.inputByteOffset = inputByteOffset;
  }

  /**
   * Captures the current drained `InputFrameState` (`64 B`) using only 32-bit / 16-bit reads
   * (zero `BigInt` / `BigUint64Array` allocations). Sub-frame `pressed` and `released` latches
   * remain cleanly readable across `update()` and all `fixedUpdate()` steps in the frame.
   */
  public snapshotFrame(): void {
    if (!this.views.isBound() || this.inputByteOffset < 0) return;

    const baseW = this.inputByteOffset >>> 2;
    const baseI16 = this.inputByteOffset >>> 1;
    const u32 = this.views.u32;
    const i32 = this.views.i32;
    const i16 = this.views.i16;

    const heldW = baseW + (INPUT_BYTE_OFFSETS.buttonsHeld >>> 2);
    const pressedW = baseW + (INPUT_BYTE_OFFSETS.buttonsPressedLatch >>> 2);
    const releasedW = baseW + (INPUT_BYTE_OFFSETS.buttonsReleasedLatch >>> 2);

    this.heldLo = u32[heldW] ?? 0;
    this.heldHi = u32[heldW + 1] ?? 0;
    this.pressedLo = u32[pressedW] ?? 0;
    this.pressedHi = u32[pressedW + 1] ?? 0;
    this.releasedLo = u32[releasedW] ?? 0;
    this.releasedHi = u32[releasedW + 1] ?? 0;

    this.mouse.dx = (i32[baseW + INPUT_I32_INDEX.mouseDxAccum] ?? 0) * INPUT_FIXED_INV_SCALE;
    this.mouse.dy = (i32[baseW + INPUT_I32_INDEX.mouseDyAccum] ?? 0) * INPUT_FIXED_INV_SCALE;
    this.mouse.wheel = (i32[baseW + INPUT_I32_INDEX.wheelAccum] ?? 0) * INPUT_FIXED_INV_SCALE;
    this.pointerLockedFlag =
      ((u32[baseW + INPUT_I32_INDEX.statusFlags] ?? 0) & INPUT_STATUS_POINTER_LOCKED) !== 0;

    const gpBase = baseI16 + INPUT_I16_INDEX.gamepadAxesBase;
    this.gpLx = (i16[gpBase + GamepadAxis.LeftX] ?? 0) * GAMEPAD_SNORM16_INV_SCALE;
    this.gpLy = (i16[gpBase + GamepadAxis.LeftY] ?? 0) * GAMEPAD_SNORM16_INV_SCALE;
    this.gpRx = (i16[gpBase + GamepadAxis.RightX] ?? 0) * GAMEPAD_SNORM16_INV_SCALE;
    this.gpRy = (i16[gpBase + GamepadAxis.RightY] ?? 0) * GAMEPAD_SNORM16_INV_SCALE;
    this.gpLt = Math.max(0, (i16[gpBase + GamepadAxis.LeftTrigger] ?? 0) * GAMEPAD_SNORM16_INV_SCALE);
    this.gpRt = Math.max(0, (i16[gpBase + GamepadAxis.RightTrigger] ?? 0) * GAMEPAD_SNORM16_INV_SCALE);
  }

  public get pointerLocked(): boolean {
    return this.pointerLockedFlag;
  }

  public down(a: ActionId): boolean {
    const bit = a as number;
    if (bit < 0 || bit > 63) return false;
    return bit < 32
      ? (this.heldLo & (1 << bit)) !== 0
      : (this.heldHi & (1 << (bit - 32))) !== 0;
  }

  public pressed(a: ActionId): boolean {
    const bit = a as number;
    if (bit < 0 || bit > 63) return false;
    return bit < 32
      ? (this.pressedLo & (1 << bit)) !== 0
      : (this.pressedHi & (1 << (bit - 32))) !== 0;
  }

  public released(a: ActionId): boolean {
    const bit = a as number;
    if (bit < 0 || bit > 63) return false;
    return bit < 32
      ? (this.releasedLo & (1 << bit)) !== 0
      : (this.releasedHi & (1 << (bit - 32))) !== 0;
  }

  public axis(a: Axis): number {
    switch (a) {
      case 'moveX': {
        const right = (this.heldLo & (1 << InputAction.MoveRight)) !== 0 ? 1 : 0;
        const left = (this.heldLo & (1 << InputAction.MoveLeft)) !== 0 ? 1 : 0;
        return clampAxis(right - left + this.gpLx);
      }
      case 'moveY': {
        const fwd = (this.heldLo & (1 << InputAction.MoveForward)) !== 0 ? 1 : 0;
        const back = (this.heldLo & (1 << InputAction.MoveBackward)) !== 0 ? 1 : 0;
        return clampAxis(fwd - back - this.gpLy);
      }
      case 'lookX':
        return clampAxis(this.gpRx);
      case 'lookY':
        return clampAxis(this.gpRy);
      case 'triggerL':
        return clampAxis(this.gpLt);
      case 'triggerR':
        return clampAxis(this.gpRt);
    }
  }
}
