import {
  GAME_NONE_ENTITY,
  GERRY_ABI_VERSION,
  PHYSICS_QUERY_BUFFER_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_BYTES,
  PHYSICS_QUERY_HIT_CAP,
  PHYSICS_QUERY_HEADER_BYTE_OFFSETS,
  PHYSICS_QUERY_MAGIC,
  PHYSICS_QUERY_REQ_CAP,
  PHYSICS_QUERY_REQUEST_BYTE_OFFSETS,
  PQ_FLAG_SOLID,
  PhysicsQueryKind,
  SPAWN_FLAG_COLLISION_EVENTS,
  SPAWN_FLAG_RENDERABLE,
  SPAWN_FLAG_SLEEPING,
  SPAWN_FLAG_TIER_B,
  encodeSnorm16,
} from '@gerry-engine/abi';
import type { AudioCommandTransport } from '@gerry-engine/audio-host';
import type { EngineGameHostContext, SimWasmExports } from '@gerry-engine/runtime';
import {
  GameCommandRingEncoder,
  resolveBodyConfigFlags,
  resolveCollisionGroupsU32,
} from './commands';
import {
  type DiagnosticState,
  emitDiagnostic,
  GerrySdkError,
} from './diagnostics';
import { NONE_ENTITY } from './manifest';
import type {
  AnimClipOptions,
  BodyConfigOptions,
  BodyDesc,
  CharacterOptions,
  CharacterState,
  CollisionEvent,
  CollisionGroupSpec,
  CrowdBatchOptions,
  Entity,
  JointMotorOptions,
  JointOptions,
  LiveEntityRecord,
  LocalPoseOptions,
  ParentOptions,
  PhysicsQueryOptions,
  RayHit,
  ShapeCastShape,
  ShapeId,
  ShapeSpec,
  StaticBoxDesc,
  VatCrowdBatchOptions,
  VatEntityDesc,
  World,
  WorldStats,
} from './types';
import { EntityHandlePool, type WasmMemoryViews } from './views';

interface EntityInspectMeta {
  shapeId: number;
  hasCollider: boolean;
  scale: number;
  sensor: boolean;
  kinematic: boolean;
  membership: number;
  filter: number;
  hasNavAi: boolean;
  vx: number;
  vy: number;
  vz: number;
  sceneId?: string;
  stringTags: string[];
}

/**
 * Sim-thread `World` facade backed by zero-alloc `GameCommand` encoding, generation-checked
 * `Entity` handle tracking, and zero-alloc `readPose` / `onCollision` event dispatch.
 */
export class GameplayWorld implements World {
  private readonly encoder: GameCommandRingEncoder;
  private readonly views: WasmMemoryViews;
  public readonly handles: EntityHandlePool;
  private sim: SimWasmExports | null = null;
  private hostCtx: EngineGameHostContext | null = null;
  private audioTransport: AudioCommandTransport | null = null;
  private readonly shapeSpecsById = new Map<number, ShapeSpec>();
  private readonly shapeKeysById = new Map<number, string>();
  private bodyCap: number;
  private activeTickIndex = 0;
  private inSetupPhase = true;
  private inGameSetupPhase = false;
  private inInitPhase = false;
  private initOutboxFlushed = false;
  private diagState: DiagnosticState | null = null;

  private readonly staticBoxes: StaticBoxDesc[] = [];
  private readonly entityTags = new Map<number, number>();
  private readonly parentByChild = new Map<number, number>();
  private readonly entityMeta = new Map<number, EntityInspectMeta>();
  private readonly scratchPose = new Float32Array(7);
  private readonly scratchCharState: CharacterState = {
    posX: 0,
    posY: 0,
    posZ: 0,
    transX: 0,
    transY: 0,
    transZ: 0,
    grounded: false,
    sliding: false,
  };
  private readonly collisionListeners: Array<(ev: CollisionEvent) => void> = [];
  private cachedDvBuf: ArrayBufferLike | null = null;
  private cachedDv: DataView | null = null;
  private nextJointSlot = 0;
  private readonly scratchCollisionEvent: {
    a: Entity;
    b: Entity;
    x: number;
    y: number;
    z: number;
    impulse: number;
  } = {
    a: NONE_ENTITY,
    b: NONE_ENTITY,
    x: 0,
    y: 0,
    z: 0,
    impulse: 0,
  };

  public readonly stats: { bodies: number; bodyCapacity: number; droppedCommands: number } = {
    bodies: 0,
    bodyCapacity: 512,
    droppedCommands: 0,
  };

  constructor(
    encoder: GameCommandRingEncoder,
    views: WasmMemoryViews,
    bodyCapacity = 512,
    totalHandleSlots = 51200,
  ) {
    this.encoder = encoder;
    this.views = views;
    this.bodyCap = Math.max(1, bodyCapacity);
    this.stats.bodyCapacity = this.bodyCap;
    this.handles = new EntityHandlePool(totalHandleSlots);
  }

  public bindSim(sim: SimWasmExports | null): void {
    this.sim = sim;
  }

  public bindContext(ctx: EngineGameHostContext | null): void {
    this.hostCtx = ctx;
    this.audioTransport = ctx?.audioTransport ?? null;
  }

  public resetInitOutboxTracking(): void {
    this.initOutboxFlushed = false;
  }

  public setDiagnosticState(diag: DiagnosticState | null): void {
    this.diagState = diag;
  }

  public setGameSetupPhase(active: boolean): void {
    this.inGameSetupPhase = active;
  }

  private guardSetupMutation(methodName: string): void {
    if (!this.inGameSetupPhase || !this.diagState) return;
    emitDiagnostic(
      this.diagState,
      {
        code: 'GE_E003',
        severity: 'warn',
        phase: 'setup',
        message: `world.${methodName}() was called inside setup() before world initialization (onInit).`,
        fix: `Move runtime mutations into g.behavior('init', { start() { ... } }).`,
        context: { method: `world.${methodName}` },
      },
      `GE_E003:world.${methodName}`,
    );
  }

  private emitBodyCapacityExhausted(caller: string): void {
    if (!this.diagState) return;
    emitDiagnostic(
      this.diagState,
      {
        code: 'GE_E011',
        severity: 'warn',
        phase: 'world',
        message: `world.${caller}() exhausted bodyCapacity (${this.bodyCap}) and returned NONE_ENTITY.`,
        fix: `Increase manifest.world.bodyCapacity above ${this.bodyCap} or despawn unused entities.`,
        context: {
          method: `world.${caller}`,
          bodyCapacity: this.bodyCap,
          liveBodies: this.handles.liveCount,
        },
      },
      'GE_E011:bodyCapacity',
    );
  }

  private checkScaleMismatch(
    shapeId: number,
    shapeSpec: ShapeSpec | undefined,
    scale: number,
    sensorOverride: boolean | undefined,
    allowMismatch: boolean | undefined,
  ): void {
    if (!this.diagState || !shapeSpec) return;
    if (Math.abs(scale - 1) <= 1e-6) return;
    if (shapeSpec.kind === 'light') return;
    const isSensor = sensorOverride ?? shapeSpec.sensor ?? false;
    if (isSensor) return;
    if (allowMismatch ?? shapeSpec.allowVisualScaleMismatch ?? false) return;
    const shapeKey = this.shapeKeysById.get(shapeId) ?? String(shapeId);
    emitDiagnostic(
      this.diagState,
      {
        code: 'GE_E009',
        severity: 'warn',
        phase: 'world',
        message: `BodyDesc.scale (${scale}) differs from 1.0 on physical shape "${shapeKey}". BodyDesc.scale only scales the visual render transform and does NOT rescale the Rapier collider dims.`,
        fix: 'Size shape dims for scale = 1, create a dedicated shape entry, or set allowVisualScaleMismatch: true.',
        context: { shapeId, shapeKey, scale, dims: shapeSpec.dims },
      },
      `GE_E009:shape:${shapeId}`,
    );
  }

  private recordSpawnedEntity(
    entity: Entity,
    shapeId: number,
    shapeSpec: ShapeSpec | undefined,
    hasCollider: boolean,
    scale: number,
    cfg: BodyConfigOptions | undefined,
    vx = 0,
    vy = 0,
    vz = 0,
  ): void {
    const groupsSpec = cfg?.collisionGroups ?? shapeSpec?.collisionGroups;
    const groupsU32 =
      groupsSpec !== undefined ? resolveCollisionGroupsU32(groupsSpec) : 0xffff_ffff;
    const sensor = Boolean(cfg?.sensor ?? shapeSpec?.sensor ?? false);
    const kinVal = cfg?.kinematic ?? shapeSpec?.kinematic ?? false;
    const kinematic = kinVal === true || kinVal === 'position' || kinVal === 'velocity';
    const hasNavAi = Boolean(
      shapeSpec?.ai && (shapeSpec.ai.enabled ?? true) && (shapeSpec.ai.nav ?? true),
    );
    this.entityMeta.set(entity >>> 0, {
      shapeId,
      hasCollider: hasCollider && shapeSpec?.kind !== 'light',
      scale,
      sensor,
      kinematic,
      membership: (groupsU32 >>> 16) & 0xffff,
      filter: groupsU32 & 0xffff,
      hasNavAi,
      vx,
      vy,
      vz,
      stringTags: [],
    });
  }

  public setEntitySceneMeta(
    entity: Entity,
    sceneId: string,
    stringTags?: readonly string[],
    collisionGroups?: CollisionGroupSpec,
    hasNavAi?: boolean,
  ): void {
    const key = entity >>> 0;
    let meta = this.entityMeta.get(key);
    if (!meta) {
      meta = {
        shapeId: -1,
        hasCollider: true,
        scale: 1,
        sensor: false,
        kinematic: false,
        membership: 0xffff,
        filter: 0xffff,
        hasNavAi: false,
        vx: 0,
        vy: 0,
        vz: 0,
        stringTags: [],
      };
      this.entityMeta.set(key, meta);
    }
    meta.sceneId = sceneId;
    if (stringTags && stringTags.length > 0) {
      meta.stringTags = [...stringTags];
    }
    if (collisionGroups !== undefined) {
      const groupsU32 = resolveCollisionGroupsU32(collisionGroups);
      meta.membership = (groupsU32 >>> 16) & 0xffff;
      meta.filter = groupsU32 & 0xffff;
    }
    if (hasNavAi !== undefined) {
      meta.hasNavAi = hasNavAi;
    }
  }

  public setEntityAiNav(entity: Entity, hasNavAi: boolean): void {
    const meta = this.entityMeta.get(entity >>> 0);
    if (meta) {
      meta.hasNavAi = hasNavAi;
    }
  }

  public registerShapeSpecs(
    list: ReadonlyArray<{ readonly key?: string; readonly id: ShapeId; readonly spec: ShapeSpec }>,
  ): void {
    this.shapeSpecsById.clear();
    this.shapeKeysById.clear();
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      const id = (entry.id as number) >>> 0;
      this.shapeSpecsById.set(id, entry.spec);
      if (entry.key !== undefined) {
        this.shapeKeysById.set(id, entry.key);
      }
    }
  }

  public setSetupPhase(setup: boolean): void {
    this.inSetupPhase = setup;
  }

  public setInitPhase(init: boolean): void {
    this.inInitPhase = init;
  }

  public flushInitCommands(): boolean {
    if (!this.inInitPhase || !this.sim) return false;
    if (!this.encoder.hasPendingCommands()) return true;
    if (typeof this.sim.sim_step_frame !== 'function') return false;

    let preEnqueued = 0;
    if (!this.initOutboxFlushed && typeof this.sim.sim_audio_outbox_len === 'function') {
      const preSeedLen = this.sim.sim_audio_outbox_len();
      if (preSeedLen > 0 && this.audioTransport) {
        this.audioTransport.enqueueBatchFromWasmMemory(
          this.sim.memory.buffer,
          this.sim.sim_audio_outbox_ptr(),
          preSeedLen,
        );
        preEnqueued = preSeedLen;
      }
    }

    const outboxCount = this.sim.sim_step_frame(0);
    if (outboxCount > 0 && this.audioTransport) {
      this.audioTransport.enqueueBatchFromWasmMemory(
        this.sim.memory.buffer,
        this.sim.sim_audio_outbox_ptr(),
        outboxCount,
      );
    }
    this.initOutboxFlushed = true;
    this.hostCtx?.markInitAudioOutboxDrained?.(preEnqueued + outboxCount);
    this.views.refresh(this.sim.memory);
    this.encoder.beginFrame(0, 0);
    return true;
  }

  private ensureInitCommandRoom(requiredSlots = 4): void {
    if (!this.inInitPhase) return;
    const cap = this.encoder.cmdCapacity;
    if (this.encoder.pendingCount + requiredSlots >= Math.max(16, cap - 64)) {
      this.flushInitCommands();
    }
  }

  public setCurrentTickIndex(tickIndex: number): void {
    this.activeTickIndex = tickIndex & 0xff;
  }

  public drainStaticBoxes(): StaticBoxDesc[] {
    return this.staticBoxes.splice(0, this.staticBoxes.length);
  }

  public peekStaticBoxes(): readonly StaticBoxDesc[] {
    return this.staticBoxes;
  }

  public syncStats(): void {
    this.stats.bodies = this.sim
      ? this.sim.sim_total_entity_count()
      : this.handles.liveCount;
    this.stats.bodyCapacity = this.bodyCap;
    this.stats.droppedCommands = this.encoder.droppedCommands;
  }

  private allocEntityHandle(): Entity {
    if (this.sim && typeof this.sim.sim_entity_alloc === 'function') {
      const h = this.sim.sim_entity_alloc() >>> 0;
      if (h === GAME_NONE_ENTITY) return NONE_ENTITY;
      const e = h as Entity;
      this.handles.markAlive(e);
      return e;
    }
    return this.handles.alloc();
  }

  public spawnBody(desc: BodyDesc): Entity {
    this.guardSetupMutation('spawnBody');
    const entity = this.allocEntityHandle();
    if ((entity >>> 0) === GAME_NONE_ENTITY) {
      this.emitBodyCapacityExhausted('spawnBody');
      return NONE_ENTITY;
    }
    let flags = desc.renderable === false ? 0 : SPAWN_FLAG_RENDERABLE;
    if (desc.collisionEvents) {
      flags |= SPAWN_FLAG_COLLISION_EVENTS;
    }
    if (desc.sleeping) {
      flags |= SPAWN_FLAG_SLEEPING;
    }
    const shapeId = (desc.shape as number) >>> 0;
    const shapeSpec = this.shapeSpecsById.get(shapeId);
    const scale = desc.scale ?? 1.0;
    this.checkScaleMismatch(
      shapeId,
      shapeSpec,
      scale,
      desc.sensor,
      desc.allowVisualScaleMismatch,
    );
    const cohortBucket = (shapeSpec?.cohortBucket ?? shapeId) & 0xff;
    this.ensureInitCommandRoom(4);
    const ok = this.encoder.encodeSpawnBody(
      entity,
      shapeId,
      desc.x,
      desc.y,
      desc.z,
      scale,
      desc.tags ?? 0,
      cohortBucket,
      0,
      flags,
      this.activeTickIndex,
    );
    if (!ok) {
      this.handles.free(entity);
      return NONE_ENTITY;
    }
    const vx = desc.vx ?? 0;
    const vy = desc.vy ?? 0;
    const vz = desc.vz ?? 0;
    this.recordSpawnedEntity(entity, shapeId, shapeSpec, true, scale, desc, vx, vy, vz);
    if (desc.tags !== undefined && desc.tags !== 0) {
      this.entityTags.set(entity >>> 0, desc.tags >>> 0);
    }
    if (
      desc.qx !== undefined ||
      desc.qy !== undefined ||
      desc.qz !== undefined ||
      desc.qw !== undefined
    ) {
      this.encoder.encodeTeleport(
        entity,
        desc.x,
        desc.y,
        desc.z,
        desc.qx ?? 0,
        desc.qy ?? 0,
        desc.qz ?? 0,
        desc.qw ?? 1,
        false,
        this.activeTickIndex,
      );
    }
    if (resolveBodyConfigFlags(desc) !== 0) {
      this.encoder.encodeSetBodyConfig(entity, desc);
    }
    if (vx !== 0 || vy !== 0 || vz !== 0) {
      this.encoder.encodeSetVelocity(entity, vx, vy, vz, this.activeTickIndex);
    }
    return entity;
  }

  public spawnCrowdBatch(
    opts: CrowdBatchOptions,
    outEntities: Entity[] = [],
  ): Entity[] {
    this.guardSetupMutation('spawnCrowdBatch');
    const count = Math.max(0, opts.count | 0);
    const cols = Math.max(1, opts.columns ?? Math.ceil(Math.sqrt(Math.max(1, count))));
    const strideX = opts.strideX ?? 1.5;
    const strideZ = opts.strideZ ?? 1.5;
    const shapeId = (opts.shape as number) >>> 0;
    const shapeSpec = this.shapeSpecsById.get(shapeId);
    const cohortBucket = (shapeSpec?.cohortBucket ?? shapeId) & 0xff;
    const flags = opts.collisionEvents
      ? SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS
      : SPAWN_FLAG_RENDERABLE;
    const scale = opts.scale ?? 1.0;
    this.checkScaleMismatch(
      shapeId,
      shapeSpec,
      scale,
      undefined,
      opts.allowVisualScaleMismatch,
    );
    const tags = opts.tags ?? 0;

    for (let i = 0; i < count; i++) {
      this.ensureInitCommandRoom(4);
      const entity = this.allocEntityHandle();
      if ((entity >>> 0) === GAME_NONE_ENTITY) {
        this.emitBodyCapacityExhausted('spawnCrowdBatch');
        break;
      }
      const col = i % cols;
      const row = (i / cols) | 0;
      const x = opts.originX + col * strideX;
      const z = opts.originZ + row * strideZ;
      const ok = this.encoder.encodeSpawnBody(
        entity,
        shapeId,
        x,
        opts.originY,
        z,
        scale,
        tags,
        cohortBucket,
        0,
        flags,
        this.activeTickIndex,
      );
      if (!ok) {
        this.handles.free(entity);
        break;
      }
      this.recordSpawnedEntity(entity, shapeId, shapeSpec, true, scale, undefined);
      if (tags !== 0) {
        this.entityTags.set(entity >>> 0, tags >>> 0);
      }
      if (opts.navSlot !== undefined) {
        this.setEntityAiNav(entity, true);
        this.encoder.encodeNavAssign(entity, opts.navSlot, opts.navSpeed ?? 4.0);
      }
      outEntities.push(entity);
    }
    return outEntities;
  }

  public spawnVatEntity(desc: VatEntityDesc): Entity {
    this.guardSetupMutation('spawnVatEntity');
    this.ensureInitCommandRoom(4);
    const entity = this.allocEntityHandle();
    if ((entity >>> 0) === GAME_NONE_ENTITY) {
      this.emitBodyCapacityExhausted('spawnVatEntity');
      return NONE_ENTITY;
    }
    const shapeId = desc.shape !== undefined ? (desc.shape as number) >>> 0 : undefined;
    const shapeSpec = shapeId !== undefined ? this.shapeSpecsById.get(shapeId) : undefined;
    const bucket =
      (desc.cohortBucket ?? shapeSpec?.cohortBucket ?? shapeId ?? 0) & 0xff;
    const scale = desc.scale ?? 1.0;
    const tags = desc.tags ?? 0;
    const ok = this.encoder.encodeSpawnLight(
      entity,
      1, // aux16=1 inserts into mask_tier_b_crowd
      desc.x,
      desc.y,
      desc.z,
      desc.vx ?? 0,
      desc.vy ?? 0,
      desc.vz ?? 0,
      this.activeTickIndex,
      scale,
      tags,
      bucket,
      SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_TIER_B,
    );
    if (!ok) {
      this.handles.free(entity);
      return NONE_ENTITY;
    }
    this.recordSpawnedEntity(
      entity,
      shapeId ?? -1,
      shapeSpec ?? { kind: 'light', dims: [0.25, 0.25, 0.25] },
      false,
      scale,
      undefined,
      desc.vx ?? 0,
      desc.vy ?? 0,
      desc.vz ?? 0,
    );
    if (tags !== 0) {
      this.entityTags.set(entity >>> 0, tags >>> 0);
    }
    if (
      desc.qx !== undefined ||
      desc.qy !== undefined ||
      desc.qz !== undefined ||
      desc.qw !== undefined
    ) {
      this.encoder.encodeTeleport(
        entity,
        desc.x,
        desc.y,
        desc.z,
        desc.qx ?? 0,
        desc.qy ?? 0,
        desc.qz ?? 0,
        desc.qw ?? 1,
        false,
        this.activeTickIndex,
      );
    }
    if (desc.anim) {
      this.encoder.encodeSetAnimClip(
        entity,
        desc.anim.clipA ?? 0,
        desc.anim.clipB ?? desc.anim.clipA ?? 0,
        desc.anim,
      );
    }
    return entity;
  }

  public spawnVatCrowdBatch(
    opts: VatCrowdBatchOptions,
    outEntities: Entity[] = [],
  ): Entity[] {
    this.guardSetupMutation('spawnVatCrowdBatch');
    const count = Math.max(0, opts.count | 0);
    const cols = Math.max(1, opts.columns ?? Math.ceil(Math.sqrt(Math.max(1, count))));
    const strideX = opts.strideX ?? 1.5;
    const strideZ = opts.strideZ ?? 1.5;
    const shapeId = opts.shape !== undefined ? (opts.shape as number) >>> 0 : undefined;
    const shapeSpec = shapeId !== undefined ? this.shapeSpecsById.get(shapeId) : undefined;
    const cohortBucket =
      (opts.cohortBucket ?? shapeSpec?.cohortBucket ?? shapeId ?? 0) & 0xff;
    const scale = opts.scale ?? 1.0;
    const tags = opts.tags ?? 0;
    const clipA = opts.clipA ?? 0;
    const clipB = opts.clipB ?? clipA;
    const baseRate = opts.rate ?? 1.0;
    const basePhase = opts.phase ?? 0;
    const phaseJitter = opts.phaseJitter ?? 0;
    const rateJitter = opts.rateJitter ?? 0;
    const variationStride = opts.variationStride ?? 0;

    for (let i = 0; i < count; i++) {
      this.ensureInitCommandRoom(4);
      const entity = this.allocEntityHandle();
      if ((entity >>> 0) === GAME_NONE_ENTITY) {
        this.emitBodyCapacityExhausted('spawnVatCrowdBatch');
        break;
      }
      const col = i % cols;
      const row = (i / cols) | 0;
      const x = opts.originX + col * strideX;
      const z = opts.originZ + row * strideZ;
      const ok = this.encoder.encodeSpawnLight(
        entity,
        1,
        x,
        opts.originY,
        z,
        0,
        0,
        0,
        this.activeTickIndex,
        scale,
        tags,
        cohortBucket,
        SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_TIER_B,
      );
      if (!ok) {
        this.handles.free(entity);
        break;
      }
      this.recordSpawnedEntity(
        entity,
        shapeId ?? -1,
        shapeSpec ?? { kind: 'light', dims: [0.25, 0.25, 0.25] },
        false,
        scale,
        undefined,
      );
      if (tags !== 0) {
        this.entityTags.set(entity >>> 0, tags >>> 0);
      }
      const frac = ((i * 2654435761) >>> 0) / 4294967295;
      const phase = (basePhase + frac * phaseJitter) % 1;
      const rate = Math.max(0.05, baseRate + (frac - 0.5) * rateJitter);
      this.encoder.encodeSetAnimClip(entity, clipA, clipB, {
        phase,
        rate,
        variation: variationStride > 0 ? ((i * variationStride) % 255) + 1 : 0,
        loop: opts.loop,
        hero: opts.hero,
        emitEvents: opts.emitEvents,
      });
      if (opts.navSlot !== undefined) {
        this.setEntityAiNav(entity, true);
        this.encoder.encodeNavAssign(entity, opts.navSlot, opts.navSpeed ?? 4.0);
      }
      outEntities.push(entity);
    }
    return outEntities;
  }

  public setAnimClip(e: Entity, opts: AnimClipOptions): boolean {
    this.guardSetupMutation('setAnimClip');
    if (!this.isAlive(e)) return false;
    return this.encoder.encodeSetAnimClip(
      e,
      opts.clipA ?? 0,
      opts.clipB ?? opts.clipA ?? 0,
      opts,
    );
  }

  public spawnBodyAt(
    shape: ShapeId,
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
  ): Entity {
    this.guardSetupMutation('spawnBodyAt');
    const entity = this.allocEntityHandle();
    if ((entity >>> 0) === GAME_NONE_ENTITY) {
      this.emitBodyCapacityExhausted('spawnBodyAt');
      return NONE_ENTITY;
    }
    const shapeId = (shape as number) >>> 0;
    const shapeSpec = this.shapeSpecsById.get(shapeId);
    const cohortBucket = (shapeSpec?.cohortBucket ?? shapeId) & 0xff;
    const ok = this.encoder.encodeSpawnBody(
      entity,
      shapeId,
      x,
      y,
      z,
      1.0,
      0,
      cohortBucket,
      0,
      SPAWN_FLAG_RENDERABLE,
      this.activeTickIndex,
    );
    if (!ok) {
      this.handles.free(entity);
      return NONE_ENTITY;
    }
    this.recordSpawnedEntity(entity, shapeId, shapeSpec, true, 1.0, undefined, vx, vy, vz);
    if (vx !== 0 || vy !== 0 || vz !== 0) {
      this.encoder.encodeSetVelocity(entity, vx, vy, vz, this.activeTickIndex);
    }
    return entity;
  }

  public spawnLight(
    kind: 'ballistic' | 'orbit',
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
  ): Entity {
    this.guardSetupMutation('spawnLight');
    const entity = this.allocEntityHandle();
    if ((entity >>> 0) === GAME_NONE_ENTITY) {
      this.emitBodyCapacityExhausted('spawnLight');
      return NONE_ENTITY;
    }
    const lightKind = kind === 'orbit' ? 1 : 0;
    const ok = this.encoder.encodeSpawnLight(
      entity,
      lightKind,
      x,
      y,
      z,
      vx,
      vy,
      vz,
      this.activeTickIndex,
    );
    if (!ok) {
      this.handles.free(entity);
      return NONE_ENTITY;
    }
    this.recordSpawnedEntity(
      entity,
      -1,
      { kind: 'light', dims: [0.25, 0.25, 0.25] },
      false,
      1.0,
      undefined,
      vx,
      vy,
      vz,
    );
    return entity;
  }

  public despawn(e: Entity): void {
    this.guardSetupMutation('despawn');
    if (!this.isAlive(e)) return;
    this.entityTags.delete(e >>> 0);
    this.parentByChild.delete(e >>> 0);
    this.entityMeta.delete(e >>> 0);
    this.handles.free(e);
    this.encoder.encodeDespawn(e, this.activeTickIndex);
  }

  public isAlive(e: Entity): boolean {
    if ((e >>> 0) === GAME_NONE_ENTITY) return false;
    if (this.sim && typeof this.sim.sim_entity_alive === 'function') {
      return this.sim.sim_entity_alive(e >>> 0) !== 0;
    }
    return this.handles.isAlive(e);
  }

  public teleport(e: Entity, x: number, y: number, z: number): void {
    this.guardSetupMutation('teleport');
    if (!this.isAlive(e)) return;
    this.encoder.encodeTeleport(e, x, y, z, 0, 0, 0, 1, true, this.activeTickIndex);
  }

  public setVelocity(e: Entity, vx: number, vy: number, vz: number): void {
    this.guardSetupMutation('setVelocity');
    if (!this.isAlive(e)) return;
    const meta = this.entityMeta.get(e >>> 0);
    if (meta) {
      meta.vx = vx;
      meta.vy = vy;
      meta.vz = vz;
    }
    this.encoder.encodeSetVelocity(e, vx, vy, vz, this.activeTickIndex);
  }

  public applyImpulse(e: Entity, ix: number, iy: number, iz: number): void {
    this.guardSetupMutation('applyImpulse');
    if (!this.isAlive(e)) return;
    this.encoder.encodeApplyImpulse(e, ix, iy, iz, 0, 0, 0, this.activeTickIndex);
  }

  public setBodyConfig(e: Entity, cfg: BodyConfigOptions): boolean {
    this.guardSetupMutation('setBodyConfig');
    if (!this.isAlive(e)) return false;
    const meta = this.entityMeta.get(e >>> 0);
    if (meta) {
      if (cfg.sensor !== undefined) meta.sensor = cfg.sensor;
      if (cfg.kinematic !== undefined) {
        meta.kinematic =
          cfg.kinematic === true ||
          cfg.kinematic === 'position' ||
          cfg.kinematic === 'velocity';
      }
      if (cfg.dynamic) meta.kinematic = false;
      if (cfg.collisionGroups !== undefined) {
        const g = resolveCollisionGroupsU32(cfg.collisionGroups);
        meta.membership = (g >>> 16) & 0xffff;
        meta.filter = g & 0xffff;
      }
    }
    return this.encoder.encodeSetBodyConfig(e, cfg);
  }

  private getDataView(buf: ArrayBufferLike): DataView {
    if (this.cachedDvBuf !== buf || this.cachedDv === null) {
      this.cachedDvBuf = buf;
      this.cachedDv = new DataView(buf);
    }
    return this.cachedDv;
  }

  private writeHitInto(dv: DataView, hitPtr: number, out: RayHit): void {
    out.entity = dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.entityHandle, true) as Entity;
    out.staticShapeIdx = dv.getUint32(
      hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.staticShapeIdx,
      true,
    );
    out.toi = dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.toi, true);
    out.flags = dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.flags, true);
    out.px = dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point, true);
    out.py = dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point + 4, true);
    out.pz = dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point + 8, true);
    out.materialId = dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.materialId, true);
    out.nx = dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal, true);
    out.ny = dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal + 4, true);
    out.nz = dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal + 8, true);
  }

  private prepareQueryBufferRequest(
    bufPtr: number,
    kind: number,
    flags: number,
    maxHits: number,
    groupsU32: number,
    excludeEntity: number,
    maxToi: number,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    hx: number,
    hy: number,
    hz: number,
    quat?: readonly [number, number, number, number],
  ): DataView | null {
    if (!this.sim || bufPtr <= 0) return null;
    const dv = this.getDataView(this.sim.memory.buffer);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.magic, PHYSICS_QUERY_MAGIC, true);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.reqCap, PHYSICS_QUERY_REQ_CAP, true);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCap, PHYSICS_QUERY_HIT_CAP, true);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.reqCount, 1, true);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCount, 0, true);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.droppedHits, 0, true);

    const reqPtr = bufPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.requests;
    dv.setUint8(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.kind, kind & 0xff);
    dv.setUint8(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.flags, flags & 0xff);
    dv.setUint16(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.maxHits, maxHits & 0xffff, true);
    dv.setUint32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.groupsU32, groupsU32 >>> 0, true);
    dv.setUint32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.excludeEntity, excludeEntity >>> 0, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.maxToi, maxToi, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin, ox, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin + 4, oy, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin + 8, oz, true);
    dv.setUint32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.userTag, 0, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir, dx, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir + 4, dy, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir + 8, dz, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents, hx, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents + 4, hy, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents + 8, hz, true);
    dv.setInt16(
      reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16,
      quat ? encodeSnorm16(quat[0]) : 0,
      true,
    );
    dv.setInt16(
      reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 2,
      quat ? encodeSnorm16(quat[1]) : 0,
      true,
    );
    dv.setInt16(
      reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 4,
      quat ? encodeSnorm16(quat[2]) : 0,
      true,
    );
    dv.setInt16(
      reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 6,
      quat ? encodeSnorm16(quat[3]) : 0,
      true,
    );
    return dv;
  }

  public readPose(e: Entity, out: Float32Array): boolean {
    if ((e >>> 0) === GAME_NONE_ENTITY || out.length < 7) return false;
    if (
      this.sim &&
      typeof this.sim.sim_entity_pose === 'function' &&
      typeof this.sim.sim_scratch_ptr === 'function'
    ) {
      const scratchPtr = this.sim.sim_scratch_ptr();
      if (scratchPtr > 0 && this.views.isBound()) {
        const ok = this.sim.sim_entity_pose(e >>> 0, scratchPtr);
        if (ok === 0) return false;
        const fw = scratchPtr >>> 2;
        const f32 = this.views.f32;
        out[0] = f32[fw] ?? 0;
        out[1] = f32[fw + 1] ?? 0;
        out[2] = f32[fw + 2] ?? 0;
        out[3] = f32[fw + 3] ?? 0;
        out[4] = f32[fw + 4] ?? 0;
        out[5] = f32[fw + 5] ?? 0;
        out[6] = f32[fw + 6] ?? 1;
        return true;
      }
    }
    return false;
  }

  public addStaticBox(b: StaticBoxDesc): void {
    if (!this.inSetupPhase) {
      const diag = {
        code: 'GE_E004' as const,
        severity: 'error' as const,
        phase: 'setup',
        message: 'world.addStaticBox() may only be called during setup() before world init.',
        fix: 'Move world.addStaticBox(...) directly inside game.setup(g) (not inside behavior hooks).',
      };
      if (this.diagState) {
        emitDiagnostic(this.diagState, diag, 'GE_E004:addStaticBox');
      }
      throw new GerrySdkError(diag);
    }
    this.staticBoxes.push(b);
  }

  public forEachTagged(mask: number, fn: (e: Entity) => void): void {
    const m = mask >>> 0;
    for (const [id, tags] of this.entityTags) {
      if ((tags & m) !== 0 && this.handles.isAlive(id as Entity)) {
        fn(id as Entity);
      }
    }
  }

  public raycast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDist: number,
    out: RayHit,
    opts?: PhysicsQueryOptions,
  ): boolean {
    const sim = this.sim;
    if (!sim) return false;
    const flags = opts?.flags ?? PQ_FLAG_SOLID;
    const groupsU32 = resolveCollisionGroupsU32(opts?.groups);
    const excludeEntity =
      opts?.exclude !== undefined ? (opts.exclude as number) >>> 0 : GAME_NONE_ENTITY;

    if (
      typeof sim.sim_physics_raycast === 'function' &&
      typeof sim.sim_scratch_ptr === 'function'
    ) {
      const scratchPtr = sim.sim_scratch_ptr() >>> 0;
      if (scratchPtr > 0) {
        const hit = sim.sim_physics_raycast(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          maxDist,
          flags,
          groupsU32,
          excludeEntity,
          scratchPtr,
        );
        if (hit === 0) return false;
        this.writeHitInto(this.getDataView(sim.memory.buffer), scratchPtr, out);
        return true;
      }
    }

    if (
      typeof sim.sim_physics_query_ptr === 'function' &&
      typeof sim.sim_physics_query_exec === 'function'
    ) {
      const bufPtr = sim.sim_physics_query_ptr() >>> 0;
      const dv = this.prepareQueryBufferRequest(
        bufPtr,
        PhysicsQueryKind.RayClosest,
        flags,
        1,
        groupsU32,
        excludeEntity,
        maxDist,
        ox,
        oy,
        oz,
        dx,
        dy,
        dz,
        0,
        0,
        0,
      );
      if (!dv) return false;
      const hitCount = sim.sim_physics_query_exec(1);
      if (hitCount === 0) return false;
      this.writeHitInto(dv, bufPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.hits, out);
      return true;
    }

    return false;
  }

  public shapecast(
    shape: ShapeCastShape,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDist: number,
    out: RayHit,
    opts?: PhysicsQueryOptions,
  ): boolean {
    const sim = this.sim;
    if (
      !sim ||
      typeof sim.sim_physics_query_ptr !== 'function' ||
      typeof sim.sim_physics_query_exec !== 'function'
    ) {
      return false;
    }
    const bufPtr = sim.sim_physics_query_ptr() >>> 0;
    const flags = opts?.flags ?? PQ_FLAG_SOLID;
    const groupsU32 = resolveCollisionGroupsU32(opts?.groups);
    const excludeEntity =
      opts?.exclude !== undefined ? (opts.exclude as number) >>> 0 : GAME_NONE_ENTITY;
    const kind =
      shape.kind === 'sphere'
        ? PhysicsQueryKind.SphereCast
        : shape.kind === 'capsule'
          ? PhysicsQueryKind.CapsuleCast
          : PhysicsQueryKind.BoxCast;
    const hx = shape.kind === 'box' ? shape.halfX : shape.radius;
    const hy =
      shape.kind === 'capsule'
        ? shape.halfHeight
        : shape.kind === 'box'
          ? shape.halfY ?? shape.halfX
          : 0;
    const hz = shape.kind === 'box' ? (shape.halfZ ?? shape.halfX) : 0;
    const quat = shape.kind === 'box' ? shape.quat : undefined;

    const dv = this.prepareQueryBufferRequest(
      bufPtr,
      kind,
      flags,
      1,
      groupsU32,
      excludeEntity,
      maxDist,
      ox,
      oy,
      oz,
      dx,
      dy,
      dz,
      hx,
      hy,
      hz,
      quat,
    );
    if (!dv) return false;
    const hitCount = sim.sim_physics_query_exec(1);
    if (hitCount === 0) return false;
    this.writeHitInto(dv, bufPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.hits, out);
    return true;
  }

  public overlapSphere(
    x: number,
    y: number,
    z: number,
    radius: number,
    outHits: RayHit[],
    maxHits = 32,
    opts?: PhysicsQueryOptions,
  ): number {
    const sim = this.sim;
    if (
      !sim ||
      typeof sim.sim_physics_query_ptr !== 'function' ||
      typeof sim.sim_physics_query_exec !== 'function'
    ) {
      return 0;
    }
    const bufPtr = sim.sim_physics_query_ptr() >>> 0;
    const capped = Math.max(1, Math.min(PHYSICS_QUERY_HIT_CAP, maxHits | 0));
    const flags = opts?.flags ?? 0;
    const groupsU32 = resolveCollisionGroupsU32(opts?.groups);
    const excludeEntity =
      opts?.exclude !== undefined ? (opts.exclude as number) >>> 0 : GAME_NONE_ENTITY;

    const dv = this.prepareQueryBufferRequest(
      bufPtr,
      PhysicsQueryKind.SphereOverlap,
      flags,
      capped,
      groupsU32,
      excludeEntity,
      0,
      x,
      y,
      z,
      0,
      0,
      0,
      radius,
      0,
      0,
    );
    if (!dv) return 0;
    const hitCount = Math.min(capped, sim.sim_physics_query_exec(1) >>> 0);
    const hitsBase = bufPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.hits;
    for (let i = 0; i < hitCount; i++) {
      let target = outHits[i];
      if (!target) {
        target = { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 };
        outHits[i] = target;
      }
      this.writeHitInto(dv, hitsBase + i * PHYSICS_QUERY_HIT_BYTES, target);
    }
    return hitCount;
  }

  public createCharacter(e: Entity, opts: CharacterOptions): boolean {
    this.guardSetupMutation('createCharacter');
    if (!this.isAlive(e)) return false;
    return this.encoder.encodeCharCreate(e, opts);
  }

  public moveCharacter(e: Entity, dx: number, dy: number, dz: number): boolean {
    this.guardSetupMutation('moveCharacter');
    if (!this.isAlive(e)) return false;
    return this.encoder.encodeCharMove(e, dx, dy, dz);
  }

  public readCharacterState(
    e: Entity,
    out?: CharacterState,
  ): CharacterState | null {
    const sim = this.sim;
    if (
      !sim ||
      (e >>> 0) === GAME_NONE_ENTITY ||
      typeof sim.sim_char_state !== 'function' ||
      typeof sim.sim_scratch_ptr !== 'function'
    ) {
      return null;
    }
    const scratchPtr = sim.sim_scratch_ptr() >>> 0;
    if (scratchPtr === 0) return null;
    const ok = sim.sim_char_state(e >>> 0, scratchPtr);
    if (ok === 0) return null;
    const dv = this.getDataView(sim.memory.buffer);
    const target: CharacterState = out ?? {
      posX: 0,
      posY: 0,
      posZ: 0,
      transX: 0,
      transY: 0,
      transZ: 0,
      grounded: false,
      sliding: false,
    };
    target.posX = dv.getFloat32(scratchPtr, true);
    target.posY = dv.getFloat32(scratchPtr + 4, true);
    target.posZ = dv.getFloat32(scratchPtr + 8, true);
    target.transX = dv.getFloat32(scratchPtr + 12, true);
    target.transY = dv.getFloat32(scratchPtr + 16, true);
    target.transZ = dv.getFloat32(scratchPtr + 20, true);
    target.grounded = dv.getFloat32(scratchPtr + 24, true) > 0.5;
    target.sliding = dv.getFloat32(scratchPtr + 28, true) > 0.5;
    return target;
  }

  public removeCharacter(e: Entity): boolean {
    this.guardSetupMutation('removeCharacter');
    if (!this.isAlive(e)) return false;
    return this.encoder.encodeCharRemove(e);
  }

  public createJoint(opts: JointOptions): number {
    this.guardSetupMutation('createJoint');
    const slot = opts.slot !== undefined ? opts.slot & 0xff : this.nextJointSlot;
    if (opts.slot === undefined) {
      this.nextJointSlot = (this.nextJointSlot + 1) & 0xff;
    }
    if (!this.encoder.encodeJointCreate(slot, opts)) {
      return -1;
    }
    if (opts.limits !== undefined || opts.anchorB !== undefined || opts.motor !== undefined) {
      this.encoder.encodeJointSetMotor(slot, {
        ...opts.motor,
        ...(opts.limits !== undefined ? { limits: opts.limits } : {}),
        ...(opts.anchorB !== undefined ? { anchorB: opts.anchorB } : {}),
      });
    }
    return slot;
  }

  public setJointMotor(jointSlot: number, opts: JointMotorOptions): boolean {
    this.guardSetupMutation('setJointMotor');
    return this.encoder.encodeJointSetMotor(jointSlot, opts);
  }

  public removeJoint(jointSlot: number): boolean {
    this.guardSetupMutation('removeJoint');
    return this.encoder.encodeJointRemove(jointSlot);
  }

  public setParent(
    child: Entity,
    parent: Entity | number,
    opts?: ParentOptions,
  ): boolean {
    this.guardSetupMutation('setParent');
    if (!this.isAlive(child)) return false;
    const pNum = (parent as number) >>> 0;
    if (pNum === GAME_NONE_ENTITY) {
      this.parentByChild.delete(child >>> 0);
    } else {
      this.parentByChild.set(child >>> 0, pNum);
    }
    return this.encoder.encodeSetParent(child, parent, opts);
  }

  public isSelfOrDescendant(root: Entity, candidate: Entity): boolean {
    const rootNum = root >>> 0;
    let cur = candidate >>> 0;
    if (cur === rootNum) return true;
    for (let depth = 0; depth < 64; depth++) {
      const next = this.parentByChild.get(cur);
      if (next === undefined || next === GAME_NONE_ENTITY) return false;
      if (next === rootNum) return true;
      cur = next;
    }
    return false;
  }

  public setLocalPose(child: Entity, pose: LocalPoseOptions): boolean {
    this.guardSetupMutation('setLocalPose');
    if (!this.isAlive(child)) return false;
    return this.encoder.encodeSetLocalPose(child, pose);
  }

  public inspectLiveEntities(): LiveEntityRecord[] {
    const out: LiveEntityRecord[] = [];
    this.handles.forEachAlive((entity) => {
      const index = (entity >>> 0) & 0xffff;
      if (this.sim && !this.isAlive(entity)) return;
      const poseOk = this.readPose(entity, this.scratchPose);
      const charState = this.readCharacterState(entity, this.scratchCharState);
      const meta = this.entityMeta.get(entity >>> 0);
      const shapeId = meta?.shapeId ?? -1;
      const shapeSpec = shapeId >= 0 ? this.shapeSpecsById.get(shapeId) : undefined;
      const shapeKey = shapeId >= 0 ? this.shapeKeysById.get(shapeId) : undefined;
      const x = poseOk ? this.scratchPose[0]! : charState ? charState.posX : 0;
      const y = poseOk ? this.scratchPose[1]! : charState ? charState.posY : 0;
      const z = poseOk ? this.scratchPose[2]! : charState ? charState.posZ : 0;
      out.push({
        entity,
        index,
        shapeId,
        ...(shapeKey !== undefined ? { shapeKey } : {}),
        ...(meta?.sceneId !== undefined ? { sceneId: meta.sceneId } : {}),
        x,
        y,
        z,
        qx: poseOk ? this.scratchPose[3]! : 0,
        qy: poseOk ? this.scratchPose[4]! : 0,
        qz: poseOk ? this.scratchPose[5]! : 0,
        qw: poseOk ? this.scratchPose[6]! : 1,
        vx: meta?.vx ?? 0,
        vy: meta?.vy ?? 0,
        vz: meta?.vz ?? 0,
        scale: meta?.scale ?? 1,
        dims: shapeSpec ? shapeSpec.dims : [0, 0, 0],
        shapeKind:
          meta && !meta.hasCollider ? 'light' : shapeSpec ? shapeSpec.kind : 'unknown',
        tags: this.entityTags.get(entity >>> 0) ?? 0,
        stringTags: meta ? [...meta.stringTags] : [],
        sensor: meta?.sensor ?? false,
        kinematic: meta?.kinematic ?? false,
        collisionGroupMembership: meta?.membership ?? 0xffff,
        collisionGroupFilter: meta?.filter ?? 0xffff,
        isCharacter: charState !== null,
        grounded: charState?.grounded ?? false,
        hasNavAi: meta?.hasNavAi ?? false,
      });
    });
    return out;
  }

  public onCollision(fn: (ev: CollisionEvent) => void): () => void {
    this.collisionListeners.push(fn);
    return () => {
      const idx = this.collisionListeners.indexOf(fn);
      if (idx >= 0) {
        this.collisionListeners.splice(idx, 1);
      }
    };
  }

  /** Dispatches a Wasm `CollisionStart` event into registered listeners with zero allocations. */
  public emitCollisionEvent(
    a: number,
    b: number,
    x: number,
    y: number,
    z: number,
    impulse: number,
  ): void {
    if (this.collisionListeners.length === 0) return;
    const ev = this.scratchCollisionEvent;
    ev.a = a as Entity;
    ev.b = b as Entity;
    ev.x = x;
    ev.y = y;
    ev.z = z;
    ev.impulse = impulse;
    for (let i = 0; i < this.collisionListeners.length; i++) {
      this.collisionListeners[i]!(ev);
    }
  }
}

export type { WorldStats };
