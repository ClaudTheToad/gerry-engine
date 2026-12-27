import {
  INPUT_FIXED_SCALE,
  INPUT_FRAME_STATE_BYTES,
  INPUT_I32_INDEX,
  INPUT_STATUS_GAMEPAD_IDX_MASK,
  INPUT_STATUS_GAMEPAD_IDX_SHIFT,
  INPUT_U64_INDEX,
  type InputBufferViews,
  createInputBufferViews,
  decodeQ24_8,
  decodeSnorm16,
  encodeSnorm16,
  packI16PairLE,
} from '@gerry-engine/abi';

// Pre-computed 64-entry BigInt bitmask lookup tables so action latch ops allocate ZERO BigInts.
// Note: `BigUint64Array` `Atomics.store` requires a `bigint` for tear-free 64-bit `timestamp_us`
// across the 32-bit rollover boundary; `SabAtomicInputTransport` caches the last truncated value
// to skip redundant stores/allocations on repeated identical timestamps.
const ACTION_BIT_MASKS: readonly bigint[] = Array.from({ length: 64 }, (_, i) => 1n << BigInt(i));
const U64_ALL_ONES = 0xffff_ffff_ffff_ffffn;
const ACTION_INV_BIT_MASKS: readonly bigint[] = ACTION_BIT_MASKS.map(
  (bit) => U64_ALL_ONES ^ bit,
);

// Byte offsets 24..31 (`timestamp_us: u64` LE) addressed as two 32-bit words for LocalBuffer (single-threaded)
const TIMESTAMP_LO_I32_INDEX = 6;
const TIMESTAMP_HI_I32_INDEX = 7;

const I32_MIN = -2147483648;
const I32_MAX = 2147483647;

function sanitizeTimestampUs(timestampUs: number): number {
  return Number.isFinite(timestampUs) && timestampUs > 0 ? Math.trunc(timestampUs) : 0;
}

function storeTimestampUsLocal(u32: Uint32Array, timestampUs: number): void {
  const safe = sanitizeTimestampUs(timestampUs);
  u32[TIMESTAMP_LO_I32_INDEX] = safe >>> 0;
  u32[TIMESTAMP_HI_I32_INDEX] = Math.floor(safe / 4294967296) >>> 0;
}

export interface InputSnapshot {
  buttonsHeld: bigint;
  buttonsPressedLatch: bigint;
  buttonsReleasedLatch: bigint;
  timestampUs: bigint;
  mouseDxAccumQ8: number;
  mouseDyAccumQ8: number;
  wheelAccumQ8: number;
  mouseDxPx: number;
  mouseDyPx: number;
  wheelTicks: number;
  statusFlags: number;
  gamepadAxesSnorm16: [number, number, number, number, number, number];
  gamepadAxes: [number, number, number, number, number, number];
  frameEpoch: number;
}

export function createEmptyInputSnapshot(): InputSnapshot {
  return {
    buttonsHeld: 0n,
    buttonsPressedLatch: 0n,
    buttonsReleasedLatch: 0n,
    timestampUs: 0n,
    mouseDxAccumQ8: 0,
    mouseDyAccumQ8: 0,
    wheelAccumQ8: 0,
    mouseDxPx: 0,
    mouseDyPx: 0,
    wheelTicks: 0,
    statusFlags: 0,
    gamepadAxesSnorm16: [0, 0, 0, 0, 0, 0],
    gamepadAxes: [0, 0, 0, 0, 0, 0],
    frameEpoch: 0,
  };
}

export const INPUT_SOURCE_DEFAULT = 1 as const;
export const INPUT_SOURCE_KEYBOARD = 1 as const;
export const INPUT_SOURCE_MOUSE = 2 as const;
export const INPUT_SOURCE_GAMEPAD = 4 as const;
export const INPUT_SOURCE_TOUCH = 8 as const;

export interface InputTransport {
  readonly buffer: SharedArrayBuffer | ArrayBuffer;
  readonly byteOffset: number;
  readonly isShared: boolean;
  pressAction(actionId: number, timestampUs: number, sourceBit?: number): void;
  releaseAction(actionId: number, timestampUs: number, sourceBit?: number): void;
  flushAllHeldActions(timestampUs: number): void;
  addMouseDelta(dxPx: number, dyPx: number, timestampUs?: number): void;
  addWheelDelta(wheelTicks: number, timestampUs?: number): void;
  updateStatusFlag(flagMask: number, enabled: boolean): void;
  setActiveGamepadIndex(gamepadIdx: number): void;
  writeGamepadAxes(
    lx: number,
    ly: number,
    rx: number,
    ry: number,
    l2: number,
    r2: number,
  ): void;
  drainIntoWasm(wasmMemoryBuffer: ArrayBufferLike, wasmInputByteOffset: number): number;
  drainToSnapshot(out?: InputSnapshot): InputSnapshot;
}

/**
 * Mode A Lock-Free Cross-Thread Input Transport backed by a 64-byte `SharedArrayBuffer`.
 *
 * - Producer (Main Thread): Uses `Atomics.or`/`Atomics.and` on `BigUint64Array` action latches and
 *   error-diffused Q24.8 `Atomics.add` on `Int32Array` mouse/wheel accumulators (0 cumulative drift).
 * - Consumer (Dedicated Engine Worker): Atomically reads & clears latches and delta accumulators via
 *   `Atomics.exchange(..., 0)` directly into `gerry-sim.wasm` private linear memory (0 allocations).
 */
export class SabAtomicInputTransport implements InputTransport {
  public readonly buffer: SharedArrayBuffer;
  public readonly byteOffset: number;
  public readonly isShared = true as const;

  private readonly views: InputBufferViews;
  private readonly actionSourceMasks = new Uint8Array(64);
  private residualQ8X = 0;
  private residualQ8Y = 0;
  private residualQ8Wheel = 0;
  private frameEpoch = 0;
  private lastTimestampUs = -1;
  private lastTimestampBigInt = 0n;

  private cachedWasmBuffer: ArrayBufferLike | null = null;
  private cachedWasmOffset = -1;
  private cachedWasmViews: InputBufferViews | null = null;

  public constructor(sab?: SharedArrayBuffer, byteOffset = 0) {
    this.buffer = sab ?? new SharedArrayBuffer(byteOffset + INPUT_FRAME_STATE_BYTES);
    this.byteOffset = byteOffset;
    this.views = createInputBufferViews(this.buffer, byteOffset);
  }

  /** Atomic 64-bit `timestamp_us` store matching `Atomics.load(u64, 3)` — eliminates 32-bit rollover tearing. */
  private storeTimestampUs(timestampUs: number): void {
    const safe = sanitizeTimestampUs(timestampUs);
    if (safe !== this.lastTimestampUs) {
      this.lastTimestampUs = safe;
      this.lastTimestampBigInt = safe === 0 ? 0n : BigInt(safe);
    }
    Atomics.store(this.views.u64, INPUT_U64_INDEX.timestampUs, this.lastTimestampBigInt);
  }

  public pressAction(
    actionId: number,
    timestampUs: number,
    sourceBit: number = INPUT_SOURCE_DEFAULT,
  ): void {
    if (actionId < 0 || actionId >= 64) return;
    this.actionSourceMasks[actionId] =
      (this.actionSourceMasks[actionId] ?? 0) | (sourceBit & 0xff);
    const bit = ACTION_BIT_MASKS[actionId]!;
    const u64 = this.views.u64;
    Atomics.or(u64, INPUT_U64_INDEX.buttonsHeld, bit);
    Atomics.or(u64, INPUT_U64_INDEX.buttonsPressedLatch, bit);
    this.storeTimestampUs(timestampUs);
  }

  public releaseAction(
    actionId: number,
    timestampUs: number,
    sourceBit: number = INPUT_SOURCE_DEFAULT,
  ): void {
    if (actionId < 0 || actionId >= 64) return;
    const prevMask = this.actionSourceMasks[actionId] ?? 0;
    const nextMask = prevMask & ~(sourceBit & 0xff);
    this.actionSourceMasks[actionId] = nextMask;
    if (nextMask !== 0) {
      // Another input device/source still holds this action — keep `buttonsHeld` set.
      return;
    }
    const bit = ACTION_BIT_MASKS[actionId]!;
    const invBit = ACTION_INV_BIT_MASKS[actionId]!;
    const u64 = this.views.u64;
    Atomics.and(u64, INPUT_U64_INDEX.buttonsHeld, invBit);
    Atomics.or(u64, INPUT_U64_INDEX.buttonsReleasedLatch, bit);
    this.storeTimestampUs(timestampUs);
  }

  public flushAllHeldActions(timestampUs: number): void {
    const u64 = this.views.u64;
    const i32 = this.views.i32;
    this.actionSourceMasks.fill(0);
    const previouslyHeld = Atomics.exchange(u64, INPUT_U64_INDEX.buttonsHeld, 0n);
    if (previouslyHeld !== 0n) {
      Atomics.or(u64, INPUT_U64_INDEX.buttonsReleasedLatch, previouslyHeld);
    }
    Atomics.store(i32, INPUT_I32_INDEX.mouseDxAccum, 0);
    Atomics.store(i32, INPUT_I32_INDEX.mouseDyAccum, 0);
    Atomics.store(i32, INPUT_I32_INDEX.wheelAccum, 0);
    Atomics.store(i32, INPUT_I32_INDEX.gamepadAxesWord0, 0);
    Atomics.store(i32, INPUT_I32_INDEX.gamepadAxesWord1, 0);
    Atomics.store(i32, INPUT_I32_INDEX.gamepadAxesWord2, 0);
    this.residualQ8X = 0;
    this.residualQ8Y = 0;
    this.residualQ8Wheel = 0;
    this.storeTimestampUs(timestampUs);
  }

  public addMouseDelta(dxPx: number, dyPx: number, timestampUs?: number): void {
    const i32 = this.views.i32;
    if (Number.isFinite(dxPx) && dxPx !== 0) {
      const exactX = dxPx * INPUT_FIXED_SCALE + this.residualQ8X;
      let stepX: number;
      if (exactX >= I32_MAX) {
        stepX = I32_MAX;
        this.residualQ8X = 0;
      } else if (exactX <= I32_MIN) {
        stepX = I32_MIN;
        this.residualQ8X = 0;
      } else {
        stepX = Math.round(exactX) | 0;
        const remX = exactX - stepX;
        this.residualQ8X = remX < -1 ? -1 : remX > 1 ? 1 : remX;
      }
      if (stepX !== 0) {
        Atomics.add(i32, INPUT_I32_INDEX.mouseDxAccum, stepX);
      }
    }
    if (Number.isFinite(dyPx) && dyPx !== 0) {
      const exactY = dyPx * INPUT_FIXED_SCALE + this.residualQ8Y;
      let stepY: number;
      if (exactY >= I32_MAX) {
        stepY = I32_MAX;
        this.residualQ8Y = 0;
      } else if (exactY <= I32_MIN) {
        stepY = I32_MIN;
        this.residualQ8Y = 0;
      } else {
        stepY = Math.round(exactY) | 0;
        const remY = exactY - stepY;
        this.residualQ8Y = remY < -1 ? -1 : remY > 1 ? 1 : remY;
      }
      if (stepY !== 0) {
        Atomics.add(i32, INPUT_I32_INDEX.mouseDyAccum, stepY);
      }
    }
    if (timestampUs !== undefined) {
      this.storeTimestampUs(timestampUs);
    }
  }

  public addWheelDelta(wheelTicks: number, timestampUs?: number): void {
    if (Number.isFinite(wheelTicks) && wheelTicks !== 0) {
      const exactW = wheelTicks * INPUT_FIXED_SCALE + this.residualQ8Wheel;
      let stepW: number;
      if (exactW >= I32_MAX) {
        stepW = I32_MAX;
        this.residualQ8Wheel = 0;
      } else if (exactW <= I32_MIN) {
        stepW = I32_MIN;
        this.residualQ8Wheel = 0;
      } else {
        stepW = Math.round(exactW) | 0;
        const remW = exactW - stepW;
        this.residualQ8Wheel = remW < -1 ? -1 : remW > 1 ? 1 : remW;
      }
      if (stepW !== 0) {
        Atomics.add(this.views.i32, INPUT_I32_INDEX.wheelAccum, stepW);
      }
    }
    if (timestampUs !== undefined) {
      this.storeTimestampUs(timestampUs);
    }
  }

  public updateStatusFlag(flagMask: number, enabled: boolean): void {
    const i32 = this.views.i32;
    if (enabled) {
      Atomics.or(i32, INPUT_I32_INDEX.statusFlags, flagMask | 0);
    } else {
      Atomics.and(i32, INPUT_I32_INDEX.statusFlags, ~flagMask | 0);
    }
  }

  public setActiveGamepadIndex(gamepadIdx: number): void {
    const i32 = this.views.i32;
    const clamped = (gamepadIdx & 0xff) << INPUT_STATUS_GAMEPAD_IDX_SHIFT;
    while (true) {
      const cur = Atomics.load(i32, INPUT_I32_INDEX.statusFlags);
      const next = (cur & ~INPUT_STATUS_GAMEPAD_IDX_MASK) | clamped;
      if (Atomics.compareExchange(i32, INPUT_I32_INDEX.statusFlags, cur, next) === cur) {
        break;
      }
    }
  }

  public writeGamepadAxes(
    lx: number,
    ly: number,
    rx: number,
    ry: number,
    l2: number,
    r2: number,
  ): void {
    const i32 = this.views.i32;
    const w0 = packI16PairLE(encodeSnorm16(lx), encodeSnorm16(ly));
    const w1 = packI16PairLE(encodeSnorm16(rx), encodeSnorm16(ry));
    const w2 = packI16PairLE(encodeSnorm16(l2), encodeSnorm16(r2));
    Atomics.store(i32, INPUT_I32_INDEX.gamepadAxesWord0, w0);
    Atomics.store(i32, INPUT_I32_INDEX.gamepadAxesWord1, w1);
    Atomics.store(i32, INPUT_I32_INDEX.gamepadAxesWord2, w2);
  }

  public drainIntoWasm(
    wasmMemoryBuffer: ArrayBufferLike,
    wasmInputByteOffset: number,
  ): number {
    if (
      this.cachedWasmViews === null ||
      this.cachedWasmBuffer !== wasmMemoryBuffer ||
      this.cachedWasmOffset !== wasmInputByteOffset
    ) {
      this.cachedWasmViews = createInputBufferViews(wasmMemoryBuffer, wasmInputByteOffset);
      this.cachedWasmBuffer = wasmMemoryBuffer;
      this.cachedWasmOffset = wasmInputByteOffset;
    }

    const srcU64 = this.views.u64;
    const srcI32 = this.views.i32;
    const dstU64 = this.cachedWasmViews.u64;
    const dstI32 = this.cachedWasmViews.i32;

    // Exchange edge latches BEFORE loading `buttonsHeld` so any observed `pressedLatch` bit
    // is ordered after the producer's prior `Atomics.or(buttonsHeld, bit)` (no torn press-without-held).
    const pressedLatch = Atomics.exchange(srcU64, INPUT_U64_INDEX.buttonsPressedLatch, 0n);
    const releasedLatch = Atomics.exchange(srcU64, INPUT_U64_INDEX.buttonsReleasedLatch, 0n);
    const held = Atomics.load(srcU64, INPUT_U64_INDEX.buttonsHeld);

    dstU64[INPUT_U64_INDEX.buttonsHeld] = held;
    dstU64[INPUT_U64_INDEX.buttonsPressedLatch] = pressedLatch;
    dstU64[INPUT_U64_INDEX.buttonsReleasedLatch] = releasedLatch;
    dstU64[INPUT_U64_INDEX.timestampUs] = Atomics.load(srcU64, INPUT_U64_INDEX.timestampUs);

    dstI32[INPUT_I32_INDEX.mouseDxAccum] = Atomics.exchange(
      srcI32,
      INPUT_I32_INDEX.mouseDxAccum,
      0,
    );
    dstI32[INPUT_I32_INDEX.mouseDyAccum] = Atomics.exchange(
      srcI32,
      INPUT_I32_INDEX.mouseDyAccum,
      0,
    );
    dstI32[INPUT_I32_INDEX.wheelAccum] = Atomics.exchange(
      srcI32,
      INPUT_I32_INDEX.wheelAccum,
      0,
    );
    dstI32[INPUT_I32_INDEX.statusFlags] = Atomics.load(srcI32, INPUT_I32_INDEX.statusFlags);
    dstI32[INPUT_I32_INDEX.gamepadAxesWord0] = Atomics.load(
      srcI32,
      INPUT_I32_INDEX.gamepadAxesWord0,
    );
    dstI32[INPUT_I32_INDEX.gamepadAxesWord1] = Atomics.load(
      srcI32,
      INPUT_I32_INDEX.gamepadAxesWord1,
    );
    dstI32[INPUT_I32_INDEX.gamepadAxesWord2] = Atomics.load(
      srcI32,
      INPUT_I32_INDEX.gamepadAxesWord2,
    );

    const epoch = (this.frameEpoch + 1) >>> 0;
    this.frameEpoch = epoch;
    Atomics.store(srcI32, INPUT_I32_INDEX.frameEpoch, epoch | 0);
    this.cachedWasmViews.u32[INPUT_I32_INDEX.frameEpoch] = epoch;
    return epoch;
  }

  public drainToSnapshot(out: InputSnapshot = createEmptyInputSnapshot()): InputSnapshot {
    const srcU64 = this.views.u64;
    const srcI32 = this.views.i32;

    out.buttonsPressedLatch = Atomics.exchange(
      srcU64,
      INPUT_U64_INDEX.buttonsPressedLatch,
      0n,
    );
    out.buttonsReleasedLatch = Atomics.exchange(
      srcU64,
      INPUT_U64_INDEX.buttonsReleasedLatch,
      0n,
    );
    out.buttonsHeld = Atomics.load(srcU64, INPUT_U64_INDEX.buttonsHeld);
    out.timestampUs = Atomics.load(srcU64, INPUT_U64_INDEX.timestampUs);

    const dxQ8 = Atomics.exchange(srcI32, INPUT_I32_INDEX.mouseDxAccum, 0);
    const dyQ8 = Atomics.exchange(srcI32, INPUT_I32_INDEX.mouseDyAccum, 0);
    const wheelQ8 = Atomics.exchange(srcI32, INPUT_I32_INDEX.wheelAccum, 0);

    out.mouseDxAccumQ8 = dxQ8;
    out.mouseDyAccumQ8 = dyQ8;
    out.wheelAccumQ8 = wheelQ8;
    out.mouseDxPx = decodeQ24_8(dxQ8);
    out.mouseDyPx = decodeQ24_8(dyQ8);
    out.wheelTicks = decodeQ24_8(wheelQ8);
    out.statusFlags = Atomics.load(srcI32, INPUT_I32_INDEX.statusFlags) >>> 0;

    const w0 = Atomics.load(srcI32, INPUT_I32_INDEX.gamepadAxesWord0);
    const w1 = Atomics.load(srcI32, INPUT_I32_INDEX.gamepadAxesWord1);
    const w2 = Atomics.load(srcI32, INPUT_I32_INDEX.gamepadAxesWord2);
    const ax0 = (w0 << 16) >> 16;
    const ax1 = w0 >> 16;
    const ax2 = (w1 << 16) >> 16;
    const ax3 = w1 >> 16;
    const ax4 = (w2 << 16) >> 16;
    const ax5 = w2 >> 16;

    out.gamepadAxesSnorm16[0] = ax0;
    out.gamepadAxesSnorm16[1] = ax1;
    out.gamepadAxesSnorm16[2] = ax2;
    out.gamepadAxesSnorm16[3] = ax3;
    out.gamepadAxesSnorm16[4] = ax4;
    out.gamepadAxesSnorm16[5] = ax5;

    out.gamepadAxes[0] = decodeSnorm16(ax0);
    out.gamepadAxes[1] = decodeSnorm16(ax1);
    out.gamepadAxes[2] = decodeSnorm16(ax2);
    out.gamepadAxes[3] = decodeSnorm16(ax3);
    out.gamepadAxes[4] = decodeSnorm16(ax4);
    out.gamepadAxes[5] = decodeSnorm16(ax5);

    const epoch = (this.frameEpoch + 1) >>> 0;
    this.frameEpoch = epoch;
    Atomics.store(srcI32, INPUT_I32_INDEX.frameEpoch, epoch | 0);
    out.frameEpoch = epoch;
    return out;
  }
}

/**
 * Mode B Zero-Duplication Fallback Transport (`crossOriginIsolated === false`).
 *
 * Uses the exact same 64-byte `InputFrameState` binary layout inside a standard `ArrayBuffer`
 * and drains synchronously at the head of `requestAnimationFrame` on the Main Thread.
 */
export class LocalBufferInputTransport implements InputTransport {
  public readonly buffer: ArrayBuffer;
  public readonly byteOffset: number;
  public readonly isShared = false as const;

  private readonly views: InputBufferViews;
  private readonly actionSourceMasks = new Uint8Array(64);
  private residualQ8X = 0;
  private residualQ8Y = 0;
  private residualQ8Wheel = 0;
  private frameEpoch = 0;

  private cachedWasmBuffer: ArrayBufferLike | null = null;
  private cachedWasmOffset = -1;
  private cachedWasmViews: InputBufferViews | null = null;

  public constructor(ab?: ArrayBuffer, byteOffset = 0) {
    this.buffer = ab ?? new ArrayBuffer(byteOffset + INPUT_FRAME_STATE_BYTES);
    this.byteOffset = byteOffset;
    this.views = createInputBufferViews(this.buffer, byteOffset);
  }

  public pressAction(
    actionId: number,
    timestampUs: number,
    sourceBit: number = INPUT_SOURCE_DEFAULT,
  ): void {
    if (actionId < 0 || actionId >= 64) return;
    this.actionSourceMasks[actionId] =
      (this.actionSourceMasks[actionId] ?? 0) | (sourceBit & 0xff);
    const bit = ACTION_BIT_MASKS[actionId]!;
    const u64 = this.views.u64;
    u64[INPUT_U64_INDEX.buttonsHeld] = (u64[INPUT_U64_INDEX.buttonsHeld] ?? 0n) | bit;
    u64[INPUT_U64_INDEX.buttonsPressedLatch] =
      (u64[INPUT_U64_INDEX.buttonsPressedLatch] ?? 0n) | bit;
    storeTimestampUsLocal(this.views.u32, timestampUs);
  }

  public releaseAction(
    actionId: number,
    timestampUs: number,
    sourceBit: number = INPUT_SOURCE_DEFAULT,
  ): void {
    if (actionId < 0 || actionId >= 64) return;
    const prevMask = this.actionSourceMasks[actionId] ?? 0;
    const nextMask = prevMask & ~(sourceBit & 0xff);
    this.actionSourceMasks[actionId] = nextMask;
    if (nextMask !== 0) {
      return;
    }
    const bit = ACTION_BIT_MASKS[actionId]!;
    const invBit = ACTION_INV_BIT_MASKS[actionId]!;
    const u64 = this.views.u64;
    u64[INPUT_U64_INDEX.buttonsHeld] = (u64[INPUT_U64_INDEX.buttonsHeld] ?? 0n) & invBit;
    u64[INPUT_U64_INDEX.buttonsReleasedLatch] =
      (u64[INPUT_U64_INDEX.buttonsReleasedLatch] ?? 0n) | bit;
    storeTimestampUsLocal(this.views.u32, timestampUs);
  }

  public flushAllHeldActions(timestampUs: number): void {
    const u64 = this.views.u64;
    const i32 = this.views.i32;
    this.actionSourceMasks.fill(0);
    const previouslyHeld = u64[INPUT_U64_INDEX.buttonsHeld] ?? 0n;
    u64[INPUT_U64_INDEX.buttonsHeld] = 0n;
    if (previouslyHeld !== 0n) {
      u64[INPUT_U64_INDEX.buttonsReleasedLatch] =
        (u64[INPUT_U64_INDEX.buttonsReleasedLatch] ?? 0n) | previouslyHeld;
    }
    i32[INPUT_I32_INDEX.mouseDxAccum] = 0;
    i32[INPUT_I32_INDEX.mouseDyAccum] = 0;
    i32[INPUT_I32_INDEX.wheelAccum] = 0;
    i32[INPUT_I32_INDEX.gamepadAxesWord0] = 0;
    i32[INPUT_I32_INDEX.gamepadAxesWord1] = 0;
    i32[INPUT_I32_INDEX.gamepadAxesWord2] = 0;
    this.residualQ8X = 0;
    this.residualQ8Y = 0;
    this.residualQ8Wheel = 0;
    storeTimestampUsLocal(this.views.u32, timestampUs);
  }

  public addMouseDelta(dxPx: number, dyPx: number, timestampUs?: number): void {
    const i32 = this.views.i32;
    if (Number.isFinite(dxPx) && dxPx !== 0) {
      const exactX = dxPx * INPUT_FIXED_SCALE + this.residualQ8X;
      let stepX: number;
      if (exactX >= I32_MAX) {
        stepX = I32_MAX;
        this.residualQ8X = 0;
      } else if (exactX <= I32_MIN) {
        stepX = I32_MIN;
        this.residualQ8X = 0;
      } else {
        stepX = Math.round(exactX) | 0;
        const remX = exactX - stepX;
        this.residualQ8X = remX < -1 ? -1 : remX > 1 ? 1 : remX;
      }
      if (stepX !== 0) {
        i32[INPUT_I32_INDEX.mouseDxAccum] =
          ((i32[INPUT_I32_INDEX.mouseDxAccum] ?? 0) + stepX) | 0;
      }
    }
    if (Number.isFinite(dyPx) && dyPx !== 0) {
      const exactY = dyPx * INPUT_FIXED_SCALE + this.residualQ8Y;
      let stepY: number;
      if (exactY >= I32_MAX) {
        stepY = I32_MAX;
        this.residualQ8Y = 0;
      } else if (exactY <= I32_MIN) {
        stepY = I32_MIN;
        this.residualQ8Y = 0;
      } else {
        stepY = Math.round(exactY) | 0;
        const remY = exactY - stepY;
        this.residualQ8Y = remY < -1 ? -1 : remY > 1 ? 1 : remY;
      }
      if (stepY !== 0) {
        i32[INPUT_I32_INDEX.mouseDyAccum] =
          ((i32[INPUT_I32_INDEX.mouseDyAccum] ?? 0) + stepY) | 0;
      }
    }
    if (timestampUs !== undefined) {
      storeTimestampUsLocal(this.views.u32, timestampUs);
    }
  }

  public addWheelDelta(wheelTicks: number, timestampUs?: number): void {
    if (Number.isFinite(wheelTicks) && wheelTicks !== 0) {
      const exactW = wheelTicks * INPUT_FIXED_SCALE + this.residualQ8Wheel;
      let stepW: number;
      if (exactW >= I32_MAX) {
        stepW = I32_MAX;
        this.residualQ8Wheel = 0;
      } else if (exactW <= I32_MIN) {
        stepW = I32_MIN;
        this.residualQ8Wheel = 0;
      } else {
        stepW = Math.round(exactW) | 0;
        const remW = exactW - stepW;
        this.residualQ8Wheel = remW < -1 ? -1 : remW > 1 ? 1 : remW;
      }
      if (stepW !== 0) {
        this.views.i32[INPUT_I32_INDEX.wheelAccum] =
          ((this.views.i32[INPUT_I32_INDEX.wheelAccum] ?? 0) + stepW) | 0;
      }
    }
    if (timestampUs !== undefined) {
      storeTimestampUsLocal(this.views.u32, timestampUs);
    }
  }

  public updateStatusFlag(flagMask: number, enabled: boolean): void {
    const u32 = this.views.u32;
    const cur = u32[INPUT_I32_INDEX.statusFlags] ?? 0;
    u32[INPUT_I32_INDEX.statusFlags] = enabled
      ? (cur | flagMask) >>> 0
      : (cur & ~flagMask) >>> 0;
  }

  public setActiveGamepadIndex(gamepadIdx: number): void {
    const u32 = this.views.u32;
    const cur = u32[INPUT_I32_INDEX.statusFlags] ?? 0;
    const next =
      (cur & ~INPUT_STATUS_GAMEPAD_IDX_MASK) |
      ((gamepadIdx & 0xff) << INPUT_STATUS_GAMEPAD_IDX_SHIFT);
    u32[INPUT_I32_INDEX.statusFlags] = next >>> 0;
  }

  public writeGamepadAxes(
    lx: number,
    ly: number,
    rx: number,
    ry: number,
    l2: number,
    r2: number,
  ): void {
    const i32 = this.views.i32;
    i32[INPUT_I32_INDEX.gamepadAxesWord0] = packI16PairLE(encodeSnorm16(lx), encodeSnorm16(ly));
    i32[INPUT_I32_INDEX.gamepadAxesWord1] = packI16PairLE(encodeSnorm16(rx), encodeSnorm16(ry));
    i32[INPUT_I32_INDEX.gamepadAxesWord2] = packI16PairLE(encodeSnorm16(l2), encodeSnorm16(r2));
  }

  public drainIntoWasm(
    wasmMemoryBuffer: ArrayBufferLike,
    wasmInputByteOffset: number,
  ): number {
    if (
      this.cachedWasmViews === null ||
      this.cachedWasmBuffer !== wasmMemoryBuffer ||
      this.cachedWasmOffset !== wasmInputByteOffset
    ) {
      this.cachedWasmViews = createInputBufferViews(wasmMemoryBuffer, wasmInputByteOffset);
      this.cachedWasmBuffer = wasmMemoryBuffer;
      this.cachedWasmOffset = wasmInputByteOffset;
    }

    const srcU64 = this.views.u64;
    const srcI32 = this.views.i32;
    const dstU64 = this.cachedWasmViews.u64;
    const dstI32 = this.cachedWasmViews.i32;

    dstU64[INPUT_U64_INDEX.buttonsHeld] = srcU64[INPUT_U64_INDEX.buttonsHeld]!;
    dstU64[INPUT_U64_INDEX.buttonsPressedLatch] = srcU64[INPUT_U64_INDEX.buttonsPressedLatch]!;
    dstU64[INPUT_U64_INDEX.buttonsReleasedLatch] = srcU64[INPUT_U64_INDEX.buttonsReleasedLatch]!;
    dstU64[INPUT_U64_INDEX.timestampUs] = srcU64[INPUT_U64_INDEX.timestampUs]!;

    srcU64[INPUT_U64_INDEX.buttonsPressedLatch] = 0n;
    srcU64[INPUT_U64_INDEX.buttonsReleasedLatch] = 0n;

    dstI32[INPUT_I32_INDEX.mouseDxAccum] = srcI32[INPUT_I32_INDEX.mouseDxAccum]!;
    dstI32[INPUT_I32_INDEX.mouseDyAccum] = srcI32[INPUT_I32_INDEX.mouseDyAccum]!;
    dstI32[INPUT_I32_INDEX.wheelAccum] = srcI32[INPUT_I32_INDEX.wheelAccum]!;
    srcI32[INPUT_I32_INDEX.mouseDxAccum] = 0;
    srcI32[INPUT_I32_INDEX.mouseDyAccum] = 0;
    srcI32[INPUT_I32_INDEX.wheelAccum] = 0;

    dstI32[INPUT_I32_INDEX.statusFlags] = srcI32[INPUT_I32_INDEX.statusFlags]!;
    dstI32[INPUT_I32_INDEX.gamepadAxesWord0] = srcI32[INPUT_I32_INDEX.gamepadAxesWord0]!;
    dstI32[INPUT_I32_INDEX.gamepadAxesWord1] = srcI32[INPUT_I32_INDEX.gamepadAxesWord1]!;
    dstI32[INPUT_I32_INDEX.gamepadAxesWord2] = srcI32[INPUT_I32_INDEX.gamepadAxesWord2]!;

    const epoch = (this.frameEpoch + 1) >>> 0;
    this.frameEpoch = epoch;
    this.views.u32[INPUT_I32_INDEX.frameEpoch] = epoch;
    this.cachedWasmViews.u32[INPUT_I32_INDEX.frameEpoch] = epoch;
    return epoch;
  }

  public drainToSnapshot(out: InputSnapshot = createEmptyInputSnapshot()): InputSnapshot {
    const srcU64 = this.views.u64;
    const srcI32 = this.views.i32;

    out.buttonsHeld = srcU64[INPUT_U64_INDEX.buttonsHeld]!;
    out.buttonsPressedLatch = srcU64[INPUT_U64_INDEX.buttonsPressedLatch]!;
    out.buttonsReleasedLatch = srcU64[INPUT_U64_INDEX.buttonsReleasedLatch]!;
    out.timestampUs = srcU64[INPUT_U64_INDEX.timestampUs]!;

    srcU64[INPUT_U64_INDEX.buttonsPressedLatch] = 0n;
    srcU64[INPUT_U64_INDEX.buttonsReleasedLatch] = 0n;

    const dxQ8 = srcI32[INPUT_I32_INDEX.mouseDxAccum]!;
    const dyQ8 = srcI32[INPUT_I32_INDEX.mouseDyAccum]!;
    const wheelQ8 = srcI32[INPUT_I32_INDEX.wheelAccum]!;
    srcI32[INPUT_I32_INDEX.mouseDxAccum] = 0;
    srcI32[INPUT_I32_INDEX.mouseDyAccum] = 0;
    srcI32[INPUT_I32_INDEX.wheelAccum] = 0;

    out.mouseDxAccumQ8 = dxQ8;
    out.mouseDyAccumQ8 = dyQ8;
    out.wheelAccumQ8 = wheelQ8;
    out.mouseDxPx = decodeQ24_8(dxQ8);
    out.mouseDyPx = decodeQ24_8(dyQ8);
    out.wheelTicks = decodeQ24_8(wheelQ8);
    out.statusFlags = this.views.u32[INPUT_I32_INDEX.statusFlags]!;

    for (let i = 0; i < 6; i++) {
      const raw = this.views.i16[24 + i]!;
      out.gamepadAxesSnorm16[i] = raw;
      out.gamepadAxes[i] = decodeSnorm16(raw);
    }

    const epoch = (this.frameEpoch + 1) >>> 0;
    this.frameEpoch = epoch;
    this.views.u32[INPUT_I32_INDEX.frameEpoch] = epoch;
    out.frameEpoch = epoch;
    return out;
  }
}

export function createOptimalInputTransport(
  crossOriginIsolatedFlag = Boolean(
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated &&
      typeof SharedArrayBuffer !== 'undefined',
  ),
): InputTransport {
  return crossOriginIsolatedFlag
    ? new SabAtomicInputTransport()
    : new LocalBufferInputTransport();
}
