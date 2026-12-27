import {
  GAME_NONE_ENTITY,
  SPAWN_FLAG_COLLISION_EVENTS,
  SPAWN_FLAG_RENDERABLE,
} from '@gerry-engine/abi';
import type { SimWasmExports } from '@gerry-engine/runtime';
import { GameCommandRingEncoder } from './commands';
import { NONE_ENTITY } from './manifest';
import type {
  BodyDesc,
  CollisionEvent,
  Entity,
  RayHit,
  ShapeId,
  StaticBoxDesc,
  World,
  WorldStats,
} from './types';
import { EntityHandlePool, type WasmMemoryViews } from './views';

/**
 * Sim-thread `World` facade backed by zero-alloc `GameCommand` encoding, generation-checked
 * `Entity` handle tracking, and zero-alloc `readPose` / `onCollision` event dispatch.
 */
export class GameplayWorld implements World {
  private readonly encoder: GameCommandRingEncoder;
  private readonly views: WasmMemoryViews;
  public readonly handles: EntityHandlePool;
  private sim: SimWasmExports | null = null;
  private bodyCap: number;
  private activeTickIndex = 0;
  private inSetupPhase = true;

  private readonly staticBoxes: StaticBoxDesc[] = [];
  private readonly entityTags = new Map<number, number>();
  private readonly collisionListeners: Array<(ev: CollisionEvent) => void> = [];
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

  public setSetupPhase(setup: boolean): void {
    this.inSetupPhase = setup;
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
    const entity = this.allocEntityHandle();
    if ((entity >>> 0) === GAME_NONE_ENTITY) {
      return NONE_ENTITY;
    }
    let flags = SPAWN_FLAG_RENDERABLE;
    if (desc.collisionEvents) {
      flags |= SPAWN_FLAG_COLLISION_EVENTS;
    }
    const shapeId = (desc.shape as number) >>> 0;
    const ok = this.encoder.encodeSpawnBody(
      entity,
      shapeId,
      desc.x,
      desc.y,
      desc.z,
      desc.scale ?? 1.0,
      desc.tags ?? 0,
      shapeId & 0xff,
      0,
      flags,
      this.activeTickIndex,
    );
    if (!ok) {
      this.handles.free(entity);
      return NONE_ENTITY;
    }
    if (desc.tags !== undefined && desc.tags !== 0) {
      this.entityTags.set(entity >>> 0, desc.tags >>> 0);
    }
    const vx = desc.vx ?? 0;
    const vy = desc.vy ?? 0;
    const vz = desc.vz ?? 0;
    if (vx !== 0 || vy !== 0 || vz !== 0) {
      this.encoder.encodeSetVelocity(entity, vx, vy, vz, this.activeTickIndex);
    }
    return entity;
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
    const entity = this.allocEntityHandle();
    if ((entity >>> 0) === GAME_NONE_ENTITY) {
      return NONE_ENTITY;
    }
    const shapeId = (shape as number) >>> 0;
    const ok = this.encoder.encodeSpawnBody(
      entity,
      shapeId,
      x,
      y,
      z,
      1.0,
      0,
      shapeId & 0xff,
      0,
      SPAWN_FLAG_RENDERABLE,
      this.activeTickIndex,
    );
    if (!ok) {
      this.handles.free(entity);
      return NONE_ENTITY;
    }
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
    const entity = this.allocEntityHandle();
    if ((entity >>> 0) === GAME_NONE_ENTITY) {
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
    return entity;
  }

  public despawn(e: Entity): void {
    if (!this.isAlive(e)) return;
    this.entityTags.delete(e >>> 0);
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
    if (!this.isAlive(e)) return;
    this.encoder.encodeTeleport(e, x, y, z, 0, 0, 0, 1, true, this.activeTickIndex);
  }

  public setVelocity(e: Entity, vx: number, vy: number, vz: number): void {
    if (!this.isAlive(e)) return;
    this.encoder.encodeSetVelocity(e, vx, vy, vz, this.activeTickIndex);
  }

  public applyImpulse(e: Entity, ix: number, iy: number, iz: number): void {
    if (!this.isAlive(e)) return;
    this.encoder.encodeApplyImpulse(e, ix, iy, iz, 0, 0, 0, this.activeTickIndex);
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
      throw new Error('world.addStaticBox() may only be called during setup() before world init');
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
    _ox: number,
    _oy: number,
    _oz: number,
    _dx: number,
    _dy: number,
    _dz: number,
    _maxDist: number,
    _out: RayHit,
  ): boolean {
    // Populated cleanly when sim_raycast export is wired
    return false;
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
