import { GAME_NONE_ENTITY } from '@gerry-engine/abi';
import type { Entity } from './types';

/**
 * Zero-GC cached typed-array views over `WebAssembly.Memory.buffer`.
 * Views are recreated ONLY when `memory.buffer` identity changes (e.g. `wasm.memory.grow()`).
 */
export class WasmMemoryViews {
  private bufferRef: ArrayBufferLike | null = null;
  public u8!: Uint8Array;
  public u16!: Uint16Array;
  public u32!: Uint32Array;
  public i16!: Int16Array;
  public i32!: Int32Array;
  public f32!: Float32Array;
  public dv!: DataView;

  constructor(memory?: WebAssembly.Memory) {
    if (memory) {
      this.refresh(memory);
    }
  }

  /** Returns `true` when `memory.buffer` was rebound due to initial attach or `memory.grow()`. */
  public refresh(memory: WebAssembly.Memory): boolean {
    const raw = memory.buffer;
    if (this.bufferRef === raw && this.u8.byteLength > 0) {
      return false;
    }
    this.bufferRef = raw;
    this.u8 = new Uint8Array(raw);
    this.u16 = new Uint16Array(raw);
    this.u32 = new Uint32Array(raw);
    this.i16 = new Int16Array(raw);
    this.i32 = new Int32Array(raw);
    this.f32 = new Float32Array(raw);
    this.dv = new DataView(raw);
    return true;
  }

  public isBound(): boolean {
    return this.bufferRef !== null && this.u8.byteLength > 0;
  }
}

/**
 * Deterministic generation-checked 32-bit `Entity` handle allocator:
 * `(generation16 << 16) | index16` (`generation >= 1`, max `65,535` slots).
 * Used cleanly in JS/mock worlds or synced alongside Wasm `sim_entity_alloc()`.
 */
export class EntityHandlePool {
  private readonly capacity: number;
  private readonly generations: Uint16Array;
  private readonly freeIndices: Uint16Array;
  private readonly aliveFlags: Uint8Array;
  private freeTop: number;
  private activeCount = 0;
  private maxAllocatedIndex = -1;

  constructor(capacity = 51200) {
    if (capacity <= 0 || capacity > 65535) {
      throw new RangeError(`EntityHandlePool capacity (${capacity}) must be in 1..65535`);
    }
    this.capacity = capacity;
    this.generations = new Uint16Array(capacity);
    this.freeIndices = new Uint16Array(capacity);
    this.aliveFlags = new Uint8Array(capacity);
    this.freeTop = capacity;
    for (let i = 0; i < capacity; i++) {
      this.generations[i] = 1;
      // Push in reverse so index 0 pops first
      this.freeIndices[i] = capacity - 1 - i;
    }
  }

  public get liveCount(): number {
    return this.activeCount;
  }

  public get maxCapacity(): number {
    return this.capacity;
  }

  public alloc(): Entity {
    if (this.freeTop === 0) {
      return GAME_NONE_ENTITY as Entity;
    }
    this.freeTop -= 1;
    const index = this.freeIndices[this.freeTop]!;
    const gen = this.generations[index] || 1;
    this.aliveFlags[index] = 1;
    this.activeCount += 1;
    if (index > this.maxAllocatedIndex) this.maxAllocatedIndex = index;
    return (((gen & 0xffff) << 16) | (index & 0xffff)) >>> 0 as Entity;
  }

  /** Tracks an externally allocated Wasm handle (`(gen16 << 16) | index16`) in JS state. */
  public markAlive(entity: Entity): void {
    const raw = entity >>> 0;
    if (raw === GAME_NONE_ENTITY) return;
    const index = raw & 0xffff;
    if (index >= this.capacity) return;
    const gen = (raw >>> 16) & 0xffff;
    if (this.aliveFlags[index] === 0) {
      this.activeCount += 1;
    }
    this.generations[index] = gen || 1;
    this.aliveFlags[index] = 1;
    if (index > this.maxAllocatedIndex) this.maxAllocatedIndex = index;
  }

  public free(entity: Entity): boolean {
    const raw = entity >>> 0;
    if (raw === GAME_NONE_ENTITY) return false;
    const index = raw & 0xffff;
    if (index >= this.capacity) return false;
    const gen = (raw >>> 16) & 0xffff;
    if (this.aliveFlags[index] === 0 || this.generations[index] !== gen) {
      return false;
    }
    this.aliveFlags[index] = 0;
    this.activeCount -= 1;
    // Bump generation (wrapping 1..65535 so gen 0 never occurs)
    const nextGen = (gen + 1) & 0xffff;
    this.generations[index] = nextGen === 0 ? 1 : nextGen;
    if (this.freeTop < this.capacity) {
      this.freeIndices[this.freeTop] = index;
      this.freeTop += 1;
    }
    return true;
  }

  public isAlive(entity: Entity): boolean {
    const raw = entity >>> 0;
    if (raw === GAME_NONE_ENTITY) return false;
    const index = raw & 0xffff;
    if (index >= this.capacity) return false;
    const gen = (raw >>> 16) & 0xffff;
    return this.aliveFlags[index] === 1 && this.generations[index] === gen;
  }

  public forEachAlive(fn: (entity: Entity) => void): void {
    const limit = this.maxAllocatedIndex;
    for (let i = 0; i <= limit; i++) {
      if (this.aliveFlags[i] === 1) {
        const gen = this.generations[i] || 1;
        fn((((gen & 0xffff) << 16) | (i & 0xffff)) >>> 0 as Entity);
      }
    }
  }

  public reset(): void {
    this.freeTop = this.capacity;
    this.activeCount = 0;
    this.maxAllocatedIndex = -1;
    for (let i = 0; i < this.capacity; i++) {
      this.generations[i] = 1;
      this.aliveFlags[i] = 0;
      this.freeIndices[i] = this.capacity - 1 - i;
    }
  }
}
