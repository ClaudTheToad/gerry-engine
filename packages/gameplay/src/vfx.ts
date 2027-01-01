import { GAME_NONE_ENTITY } from '@gerry-engine/abi';
import type {
  VfxBlendMode,
  VfxBurstOptions,
  VfxColorLike,
  VfxEmitterOptions,
  VfxPresetName,
  VfxSystem,
  VfxTrailOptions,
  VfxVec3Like,
} from '@gerry-engine/renderer-webgpu';
import type { EngineGameHostContext } from '@gerry-engine/runtime';
import type {
  EmitterHandle,
  Entity,
  TrailHandle,
  VfxEntityTrailOptions,
  VfxFacade,
} from './types';

const DEFAULT_CMD_POOL_CAPACITY = 256;
const DEFAULT_TRAIL_POOL_CAPACITY = 64;

const DEFAULT_PRESET_COUNTS: Readonly<Record<VfxPresetName, number>> = {
  spark: 24,
  smoke: 14,
  flame: 18,
  shockwave: 3,
  muzzle: 8,
  debris: 16,
};

const enum VfxCmdKind {
  None = 0,
  Burst = 1,
  SpawnEmitter = 2,
  SetEmitterPosition = 3,
  StopEmitter = 4,
  SpawnTrail = 5,
  PushTrailPoint = 6,
  DetachTrail = 7,
  Clear = 8,
}

interface MutableBurstOptions {
  preset?: VfxPresetName;
  position?: readonly [number, number, number];
  velocity?: readonly [number, number, number];
  count?: number;
  seed?: number;
  blend?: VfxBlendMode;
  colorStart?: VfxColorLike;
  colorEnd?: VfxColorLike;
  alphaStart?: number;
  alphaEnd?: number;
  lifetime?: number;
  lifeMin?: number;
  lifeMax?: number;
  speedMin?: number;
  speedMax?: number;
  spread?: number;
  spawnRadius?: number;
  sizeStart?: number;
  sizeEnd?: number;
  sizeJitter?: number;
  gravity?: number;
  drag?: number;
  rotationMin?: number;
  rotationMax?: number;
  spinMin?: number;
  spinMax?: number;
  softness?: number;
  frameStart?: number;
  frameCount?: number;
}

interface MutableEmitterOptions extends MutableBurstOptions {
  id?: number;
  rate?: number;
  duration?: number;
  burstOnStart?: number;
  enabled?: boolean;
}

interface MutableTrailOptions {
  preset?: VfxPresetName;
  blend?: VfxBlendMode;
  colorStart?: VfxColorLike;
  colorEnd?: VfxColorLike;
  alphaStart?: number;
  alphaEnd?: number;
  widthStart?: number;
  widthEnd?: number;
  lifetime?: number;
  minVertexDistance?: number;
  softness?: number;
  maxPoints?: number;
}

interface VfxQueuedCmdSlot {
  kind: VfxCmdKind;
  handle: number;
  x: number;
  y: number;
  z: number;
  readonly pos: [number, number, number];
  readonly vel: [number, number, number];
  readonly burstOpts: MutableBurstOptions;
  readonly emitterOpts: MutableEmitterOptions;
  readonly trailOpts: MutableTrailOptions;
}

interface AttachedTrailEntry {
  active: boolean;
  handle: number;
  entity: Entity;
  hasOffset: boolean;
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  seenPoseOnce: boolean;
}

export interface GameplayVfxWorldReader {
  readPose(e: Entity, out: Float32Array): boolean;
  readonly handles?: {
    isAlive(e: Entity): boolean;
  };
}

function createCmdSlot(): VfxQueuedCmdSlot {
  return {
    kind: VfxCmdKind.None,
    handle: 0,
    x: 0,
    y: 0,
    z: 0,
    pos: [0, 0, 0],
    vel: [0, 0, 0],
    burstOpts: {},
    emitterOpts: {},
    trailOpts: {},
  };
}

function createTrailEntry(): AttachedTrailEntry {
  return {
    active: false,
    handle: 0,
    entity: GAME_NONE_ENTITY as Entity,
    hasOffset: false,
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
    seenPoseOnce: false,
  };
}

function readVec3Into(
  src: VfxVec3Like | undefined,
  out: [number, number, number],
): boolean {
  if (!src) return false;
  if (Array.isArray(src)) {
    out[0] = Number(src[0] ?? 0);
    out[1] = Number(src[1] ?? 0);
    out[2] = Number(src[2] ?? 0);
    return true;
  }
  if (typeof src === 'object') {
    const v = src as { readonly x?: number; readonly y?: number; readonly z?: number };
    out[0] = Number(v.x ?? 0);
    out[1] = Number(v.y ?? 0);
    out[2] = Number(v.z ?? 0);
    return true;
  }
  return false;
}

function copyBurstOptionsInto(
  dst: MutableBurstOptions,
  posOut: [number, number, number],
  velOut: [number, number, number],
  src: VfxBurstOptions | undefined,
): void {
  dst.preset = src?.preset;
  dst.position = readVec3Into(src?.position, posOut) ? posOut : undefined;
  dst.velocity = readVec3Into(src?.velocity, velOut) ? velOut : undefined;
  dst.count = src?.count;
  dst.seed = src?.seed;
  dst.blend = src?.blend;
  dst.colorStart = src?.colorStart;
  dst.colorEnd = src?.colorEnd;
  dst.alphaStart = src?.alphaStart;
  dst.alphaEnd = src?.alphaEnd;
  dst.lifetime = src?.lifetime;
  dst.lifeMin = src?.lifeMin;
  dst.lifeMax = src?.lifeMax;
  dst.speedMin = src?.speedMin;
  dst.speedMax = src?.speedMax;
  dst.spread = src?.spread;
  dst.spawnRadius = src?.spawnRadius;
  dst.sizeStart = src?.sizeStart;
  dst.sizeEnd = src?.sizeEnd;
  dst.sizeJitter = src?.sizeJitter;
  dst.gravity = src?.gravity;
  dst.drag = src?.drag;
  dst.rotationMin = src?.rotationMin;
  dst.rotationMax = src?.rotationMax;
  dst.spinMin = src?.spinMin;
  dst.spinMax = src?.spinMax;
  dst.softness = src?.softness;
  dst.frameStart = src?.frameStart;
  dst.frameCount = src?.frameCount;
}

function copyTrailOptionsInto(
  dst: MutableTrailOptions,
  src: VfxTrailOptions | undefined,
): void {
  dst.preset = src?.preset;
  dst.blend = src?.blend;
  dst.colorStart = src?.colorStart;
  dst.colorEnd = src?.colorEnd;
  dst.alphaStart = src?.alphaStart;
  dst.alphaEnd = src?.alphaEnd;
  dst.widthStart = src?.widthStart;
  dst.widthEnd = src?.widthEnd;
  dst.lifetime = src?.lifetime;
  dst.minVertexDistance = src?.minVertexDistance;
  dst.softness = src?.softness;
  dst.maxPoints = src?.maxPoints;
}

function resolveBurstCount(opts: VfxBurstOptions | undefined): number {
  if (opts?.count !== undefined) {
    if (!Number.isFinite(opts.count)) return 0;
    const n = Math.floor(opts.count);
    return n > 0 ? n : 0;
  }
  const preset = opts?.preset;
  if (preset && preset in DEFAULT_PRESET_COUNTS) {
    return DEFAULT_PRESET_COUNTS[preset];
  }
  return DEFAULT_PRESET_COUNTS.spark;
}

/**
 * Zero-`three`, zero-Wasm, zero-GC gameplay VFX facade (`g.vfx`).
 * Queues particle bursts, emitters, and trails into a pre-allocated command pool
 * and flushes them to `renderer.getVfxSystem?.()` on frame completion, while
 * remaining a deterministic integer-handle no-op in headless / replay simulations.
 */
export class GameplayVfx implements VfxFacade {
  private readonly cmdSlots: VfxQueuedCmdSlot[] = [];
  private readonly trailEntries: AttachedTrailEntry[] = [];
  private readonly activeEmitterIds = new Set<number>();
  private readonly activeTrailIds = new Set<number>();
  private readonly poseScratch = new Float32Array(7);

  private cmdCount = 0;
  private nextEmitterId = 1;
  private nextTrailId = 1;
  private headlessMode = false;
  private lastVfxSystem: VfxSystem | null = null;

  constructor(
    cmdCapacity = DEFAULT_CMD_POOL_CAPACITY,
    trailCapacity = DEFAULT_TRAIL_POOL_CAPACITY,
  ) {
    const cCap = Math.max(16, cmdCapacity | 0);
    for (let i = 0; i < cCap; i++) {
      this.cmdSlots.push(createCmdSlot());
    }
    const tCap = Math.max(8, trailCapacity | 0);
    for (let i = 0; i < tCap; i++) {
      this.trailEntries.push(createTrailEntry());
    }
  }

  public bindContext(ctx: EngineGameHostContext | null): void {
    this.headlessMode = ctx ? Boolean(ctx.headless || ctx.renderer === null) : false;
    if (this.headlessMode) {
      this.cmdCount = 0;
      this.lastVfxSystem = null;
    }
  }

  private allocCmdSlot(): VfxQueuedCmdSlot {
    if (this.cmdCount < this.cmdSlots.length) {
      return this.cmdSlots[this.cmdCount++]!;
    }
    const slot = createCmdSlot();
    this.cmdSlots.push(slot);
    this.cmdCount += 1;
    return slot;
  }

  private allocTrailEntry(): AttachedTrailEntry {
    for (let i = 0; i < this.trailEntries.length; i++) {
      const entry = this.trailEntries[i]!;
      if (!entry.active) return entry;
    }
    const created = createTrailEntry();
    this.trailEntries.push(created);
    return created;
  }

  private nextMonotonicEmitterId(): number {
    const id = this.nextEmitterId;
    this.nextEmitterId = id >= 0x7fff_fffe ? 1 : id + 1;
    return id;
  }

  private nextMonotonicTrailId(): number {
    const id = this.nextTrailId;
    this.nextTrailId = id >= 0x7fff_fffe ? 1 : id + 1;
    return id;
  }

  public burst(opts?: VfxBurstOptions): number {
    const count = resolveBurstCount(opts);
    if (count <= 0) return 0;
    if (this.headlessMode) return count;

    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.Burst;
    slot.handle = 0;
    copyBurstOptionsInto(slot.burstOpts, slot.pos, slot.vel, opts);
    slot.burstOpts.count = count;
    return count;
  }

  public spawnEmitter(opts?: VfxEmitterOptions): EmitterHandle {
    const id = this.nextMonotonicEmitterId();
    this.activeEmitterIds.add(id);
    if (this.headlessMode) {
      return id as EmitterHandle;
    }

    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.SpawnEmitter;
    slot.handle = id;
    copyBurstOptionsInto(slot.emitterOpts, slot.pos, slot.vel, opts);
    slot.emitterOpts.id = id;
    slot.emitterOpts.rate = opts?.rate;
    slot.emitterOpts.duration = opts?.duration;
    slot.emitterOpts.burstOnStart = opts?.burstOnStart;
    slot.emitterOpts.enabled = opts?.enabled;
    return id as EmitterHandle;
  }

  public setEmitterPosition(
    handle: EmitterHandle,
    x: number,
    y: number,
    z: number,
  ): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return false;
    }
    const id = handle as number;
    if (!this.activeEmitterIds.has(id)) {
      return false;
    }
    if (this.headlessMode) return true;

    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.SetEmitterPosition;
    slot.handle = id;
    slot.x = x;
    slot.y = y;
    slot.z = z;
    return true;
  }

  public stopEmitter(handle: EmitterHandle): boolean {
    const id = handle as number;
    if (!this.activeEmitterIds.delete(id)) {
      return false;
    }
    if (this.headlessMode) return true;

    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.StopEmitter;
    slot.handle = id;
    return true;
  }

  private queueSpawnTrail(id: number, opts?: VfxTrailOptions): void {
    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.SpawnTrail;
    slot.handle = id;
    copyTrailOptionsInto(slot.trailOpts, opts);
  }

  public spawnTrail(opts?: VfxTrailOptions): TrailHandle {
    const id = this.nextMonotonicTrailId();
    this.activeTrailIds.add(id);
    if (!this.headlessMode) {
      this.queueSpawnTrail(id, opts);
    }
    return id as TrailHandle;
  }

  public attachTrail(entity: Entity, opts?: VfxEntityTrailOptions): TrailHandle {
    const id = this.nextMonotonicTrailId();
    this.activeTrailIds.add(id);
    if (this.headlessMode) {
      return id as TrailHandle;
    }

    this.queueSpawnTrail(id, opts);
    const entry = this.allocTrailEntry();
    entry.active = true;
    entry.handle = id;
    entry.entity = entity;
    entry.seenPoseOnce = false;

    const off = opts?.localOffset;
    if (off) {
      const ox = Number(off[0] ?? 0);
      const oy = Number(off[1] ?? 0);
      const oz = Number(off[2] ?? 0);
      entry.offsetX = Number.isFinite(ox) ? ox : 0;
      entry.offsetY = Number.isFinite(oy) ? oy : 0;
      entry.offsetZ = Number.isFinite(oz) ? oz : 0;
      entry.hasOffset = entry.offsetX !== 0 || entry.offsetY !== 0 || entry.offsetZ !== 0;
    } else {
      entry.offsetX = 0;
      entry.offsetY = 0;
      entry.offsetZ = 0;
      entry.hasOffset = false;
    }
    return id as TrailHandle;
  }

  public pushTrailPoint(
    handle: TrailHandle,
    x: number,
    y: number,
    z: number,
  ): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return false;
    }
    const id = handle as number;
    if (!this.activeTrailIds.has(id)) {
      return false;
    }
    if (this.headlessMode) return true;

    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.PushTrailPoint;
    slot.handle = id;
    slot.x = x;
    slot.y = y;
    slot.z = z;
    return true;
  }

  public detachTrail(handle: TrailHandle): boolean {
    const id = handle as number;
    if (!this.activeTrailIds.delete(id)) {
      return false;
    }
    for (let i = 0; i < this.trailEntries.length; i++) {
      const entry = this.trailEntries[i]!;
      if (entry.active && entry.handle === id) {
        entry.active = false;
        entry.entity = GAME_NONE_ENTITY as Entity;
        break;
      }
    }
    if (this.headlessMode) return true;

    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.DetachTrail;
    slot.handle = id;
    return true;
  }

  public clear(): void {
    this.activeEmitterIds.clear();
    this.activeTrailIds.clear();
    for (let i = 0; i < this.trailEntries.length; i++) {
      const entry = this.trailEntries[i]!;
      if (entry.active) {
        entry.active = false;
        entry.entity = GAME_NONE_ENTITY as Entity;
      }
    }
    this.cmdCount = 0;
    if (this.headlessMode) return;

    const slot = this.allocCmdSlot();
    slot.kind = VfxCmdKind.Clear;
    slot.handle = 0;
  }

  /**
   * Flushes queued VFX commands and updates active entity-attached ribbon trails
   * from `world.readPose()` without allocating any temporary objects or vectors.
   */
  public flush(
    ctx: EngineGameHostContext,
    world: GameplayVfxWorldReader,
    isInitFlush = false,
  ): void {
    this.headlessMode = Boolean(ctx.headless || ctx.renderer === null);
    if (this.headlessMode) {
      this.cmdCount = 0;
      this.lastVfxSystem = null;
      return;
    }

    const renderer = ctx.renderer as unknown as {
      getVfxSystem?: () => VfxSystem | null;
    } | null;
    const vfx =
      renderer && typeof renderer.getVfxSystem === 'function'
        ? renderer.getVfxSystem()
        : null;
    if (!vfx) {
      this.cmdCount = 0;
      return;
    }
    this.lastVfxSystem = vfx;

    const count = this.cmdCount;
    this.cmdCount = 0;
    for (let i = 0; i < count; i++) {
      const slot = this.cmdSlots[i]!;
      const kind = slot.kind;
      slot.kind = VfxCmdKind.None;
      switch (kind) {
        case VfxCmdKind.Burst:
          vfx.burst(slot.burstOpts);
          break;
        case VfxCmdKind.SpawnEmitter:
          vfx.spawnEmitterWithId(slot.handle, slot.emitterOpts);
          break;
        case VfxCmdKind.SetEmitterPosition:
          vfx.setEmitterPosition(slot.handle, slot.x, slot.y, slot.z);
          break;
        case VfxCmdKind.StopEmitter:
          vfx.stopEmitter(slot.handle);
          break;
        case VfxCmdKind.SpawnTrail:
          vfx.spawnTrailWithId(slot.handle, slot.trailOpts);
          break;
        case VfxCmdKind.PushTrailPoint:
          vfx.pushTrailPoint(slot.handle, slot.x, slot.y, slot.z);
          break;
        case VfxCmdKind.DetachTrail:
          vfx.detachTrail(slot.handle);
          break;
        case VfxCmdKind.Clear:
          vfx.clear();
          break;
        default:
          break;
      }
    }

    const pose = this.poseScratch;
    for (let i = 0; i < this.trailEntries.length; i++) {
      const entry = this.trailEntries[i]!;
      if (!entry.active) continue;

      if (!world.readPose(entry.entity, pose)) {
        if (
          isInitFlush &&
          !entry.seenPoseOnce &&
          world.handles?.isAlive(entry.entity)
        ) {
          continue;
        }
        vfx.detachTrail(entry.handle);
        this.activeTrailIds.delete(entry.handle);
        entry.active = false;
        entry.entity = GAME_NONE_ENTITY as Entity;
        continue;
      }

      entry.seenPoseOnce = true;
      const px = pose[0]!;
      const py = pose[1]!;
      const pz = pose[2]!;

      if (!entry.hasOffset) {
        vfx.pushTrailPoint(entry.handle, px, py, pz);
        continue;
      }

      let qx = pose[3]!;
      let qy = pose[4]!;
      let qz = pose[5]!;
      let qw = pose[6]!;
      const qLenSq = qx * qx + qy * qy + qz * qz + qw * qw;
      if (qLenSq <= 1e-12) {
        vfx.pushTrailPoint(
          entry.handle,
          px + entry.offsetX,
          py + entry.offsetY,
          pz + entry.offsetZ,
        );
        continue;
      }
      if (Math.abs(qLenSq - 1) > 1e-4) {
        const invLen = 1 / Math.sqrt(qLenSq);
        qx *= invLen;
        qy *= invLen;
        qz *= invLen;
        qw *= invLen;
      }

      const ox = entry.offsetX;
      const oy = entry.offsetY;
      const oz = entry.offsetZ;
      const tx = 2 * (qy * oz - qz * oy);
      const ty = 2 * (qz * ox - qx * oz);
      const tz = 2 * (qx * oy - qy * ox);
      const wx = px + ox + qw * tx + (qy * tz - qz * ty);
      const wy = py + oy + qw * ty + (qz * tx - qx * tz);
      const wz = pz + oz + qw * tz + (qx * ty - qy * tx);
      vfx.pushTrailPoint(entry.handle, wx, wy, wz);
    }
  }

  public dispose(): void {
    this.activeEmitterIds.clear();
    this.activeTrailIds.clear();
    for (let i = 0; i < this.trailEntries.length; i++) {
      const entry = this.trailEntries[i]!;
      entry.active = false;
      entry.entity = GAME_NONE_ENTITY as Entity;
      entry.seenPoseOnce = false;
    }
    for (let i = 0; i < this.cmdCount; i++) {
      this.cmdSlots[i]!.kind = VfxCmdKind.None;
    }
    this.cmdCount = 0;
    if (this.lastVfxSystem) {
      try {
        this.lastVfxSystem.clear();
      } catch {
        // Ignore cleanup failures if renderer was already disposed
      }
      this.lastVfxSystem = null;
    }
    this.headlessMode = false;
  }
}
