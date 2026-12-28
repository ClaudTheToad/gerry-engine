import {
  GAME_NONE_ENTITY,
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
} from '@gerry-engine/abi';
import type { SimWasmExports } from '@gerry-engine/runtime';
import {
  GameCommandRingEncoder,
  resolveBodyConfigFlags,
  resolveCollisionGroupsU32,
} from './commands';
import { NONE_ENTITY } from './manifest';
import type {
  BodyConfigOptions,
  BodyDesc,
  CharacterOptions,
  CharacterState,
  CollisionEvent,
  CrowdBatchOptions,
  Entity,
  JointMotorOptions,
  JointOptions,
  LocalPoseOptions,
  ParentOptions,
  PhysicsQueryOptions,
  RayHit,
  ShapeCastShape,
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
    let flags = desc.renderable === false ? 0 : SPAWN_FLAG_RENDERABLE;
    if (desc.collisionEvents) {
      flags |= SPAWN_FLAG_COLLISION_EVENTS;
    }
    if (desc.sleeping) {
      flags |= SPAWN_FLAG_SLEEPING;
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
    const vx = desc.vx ?? 0;
    const vy = desc.vy ?? 0;
    const vz = desc.vz ?? 0;
    if (vx !== 0 || vy !== 0 || vz !== 0) {
      this.encoder.encodeSetVelocity(entity, vx, vy, vz, this.activeTickIndex);
    }
    return entity;
  }

  public spawnCrowdBatch(
    opts: CrowdBatchOptions,
    outEntities: Entity[] = [],
  ): Entity[] {
    const count = Math.max(0, opts.count | 0);
    const cols = Math.max(1, opts.columns ?? Math.ceil(Math.sqrt(Math.max(1, count))));
    const strideX = opts.strideX ?? 1.5;
    const strideZ = opts.strideZ ?? 1.5;
    const shapeId = (opts.shape as number) >>> 0;
    const flags = opts.collisionEvents
      ? SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS
      : SPAWN_FLAG_RENDERABLE;
    const scale = opts.scale ?? 1.0;
    const tags = opts.tags ?? 0;

    for (let i = 0; i < count; i++) {
      const entity = this.allocEntityHandle();
      if ((entity >>> 0) === GAME_NONE_ENTITY) break;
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
        shapeId & 0xff,
        0,
        flags,
        this.activeTickIndex,
      );
      if (!ok) {
        this.handles.free(entity);
        break;
      }
      if (tags !== 0) {
        this.entityTags.set(entity >>> 0, tags >>> 0);
      }
      if (opts.navSlot !== undefined) {
        this.encoder.encodeNavAssign(entity, opts.navSlot, opts.navSpeed ?? 4.0);
      }
      outEntities.push(entity);
    }
    return outEntities;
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

  public setBodyConfig(e: Entity, cfg: BodyConfigOptions): boolean {
    if (!this.isAlive(e)) return false;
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
    arg0: number,
    dx: number,
    dy: number,
    dz: number,
    arg1: number,
  ): DataView | null {
    if (!this.sim || bufPtr <= 0) return null;
    const dv = this.getDataView(this.sim.memory.buffer);
    dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.magic, PHYSICS_QUERY_MAGIC, true);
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
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.arg0, arg0, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dirOrExtents, dx, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dirOrExtents + 4, dy, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dirOrExtents + 8, dz, true);
    dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.arg1, arg1, true);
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
        0,
        dx,
        dy,
        dz,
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
    const arg0 = shape.kind === 'box' ? shape.halfX : shape.radius;
    const arg1 =
      shape.kind === 'capsule'
        ? shape.halfHeight
        : shape.kind === 'box'
          ? shape.halfY ?? shape.halfX
          : 0;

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
      arg0,
      dx,
      dy,
      dz,
      arg1,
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
      radius,
      0,
      0,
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
    if (!this.isAlive(e)) return false;
    return this.encoder.encodeCharCreate(e, opts);
  }

  public moveCharacter(e: Entity, dx: number, dy: number, dz: number): boolean {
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
    if (!this.isAlive(e)) return false;
    return this.encoder.encodeCharRemove(e);
  }

  public createJoint(opts: JointOptions): number {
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
    return this.encoder.encodeJointSetMotor(jointSlot, opts);
  }

  public removeJoint(jointSlot: number): boolean {
    return this.encoder.encodeJointRemove(jointSlot);
  }

  public setParent(
    child: Entity,
    parent: Entity | number,
    opts?: ParentOptions,
  ): boolean {
    if (!this.isAlive(child)) return false;
    return this.encoder.encodeSetParent(child, parent, opts);
  }

  public setLocalPose(child: Entity, pose: LocalPoseOptions): boolean {
    if (!this.isAlive(child)) return false;
    return this.encoder.encodeSetLocalPose(child, pose);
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
