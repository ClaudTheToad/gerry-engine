import {
  GAME_NONE_ENTITY,
  GERRY_ABI_VERSION,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NavSampleStatus,
  PHYSICS_QUERY_BUFFER_BYTE_OFFSETS,
  PHYSICS_QUERY_HEADER_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_BYTES,
  PHYSICS_QUERY_HIT_CAP,
  PHYSICS_QUERY_MAGIC,
  PHYSICS_QUERY_REQ_CAP,
  PHYSICS_QUERY_REQUEST_BYTE_OFFSETS,
  PHYSICS_QUERY_REQUEST_BYTES,
  PQ_FLAG_SOLID,
  PQ_HIT_DYNAMIC,
  PQ_HIT_STARTED_INSIDE,
  PhysicsQueryKind,
  SimFeatureId,
  packCollisionGroups,
} from '@gerry-engine/abi';
import type { EngineGameHostContext, SimWasmExports } from '@gerry-engine/runtime';
import type { GameplayAi } from './ai';
import type {
  CheckPenetrationsOptions,
  CheckSettleStabilityOptions,
  CheckSpawnsOptions,
  Entity,
  GerryDiagnostic,
  LiveEntityRecord,
  RayHit,
  RaycastSelfHitResult,
  SpatialOracle,
  SpatialOracleFinding,
  SpatialOracleReport,
  SpatialOracleRunAllOptions,
} from './types';
import type { GameplayWorld } from './world';

export interface SpatialOracleDeps {
  readonly world: GameplayWorld;
  readonly ai: GameplayAi;
  readonly sim: SimWasmExports;
  readonly hostCtx: EngineGameHostContext;
  readonly dim: 2 | 3;
  readonly preset2d?: 'platformer' | 'topdown';
  readonly gravityY: number;
  readonly getDiagnostics: () => readonly GerryDiagnostic[];
  readonly stepTicks: (ticks: number) => void;
}

function minHalfExtentOf(ent: LiveEntityRecord, dim: 2 | 3): number {
  const [dx, dy, dz] = ent.dims;
  const s = Math.max(0.05, ent.scale || 1);
  if (ent.shapeKind === 'sphere') {
    return Math.max(0.02, dx * s);
  }
  if (ent.shapeKind === 'capsule') {
    return Math.max(0.02, Math.min(dx, dy) * s);
  }
  if (dim === 2) {
    return Math.max(0.02, Math.min(dx, dy) * s);
  }
  return Math.max(0.02, Math.min(dx, dy, dz) * s);
}

function hasActiveNavGrid(sim: SimWasmExports, hostCtx: EngineGameHostContext): boolean {
  const infoPtr =
    (typeof sim.sim_nav_info_ptr === 'function' ? sim.sim_nav_info_ptr() >>> 0 : 0) ||
    (hostCtx.features.get(SimFeatureId.Nav)?.ptr ?? 0);
  if (infoPtr <= 0 || infoPtr + NAV_INFO_BYTES > sim.memory.buffer.byteLength) return false;
  const dv = new DataView(sim.memory.buffer);
  if (dv.getUint32(infoPtr + NAV_INFO_BYTE_OFFSETS.magic, true) !== NAV_INFO_MAGIC) return false;
  const w = dv.getUint32(infoPtr + NAV_INFO_BYTE_OFFSETS.w, true);
  const h = dv.getUint32(infoPtr + NAV_INFO_BYTE_OFFSETS.h, true);
  return w > 0 && h > 0;
}

function sortFindingsCanonically(findings: SpatialOracleFinding[]): SpatialOracleFinding[] {
  return findings.sort((a, b) => {
    if (a.category !== b.category) return a.category < b.category ? -1 : 1;
    const ai = a.index ?? -1;
    const bi = b.index ?? -1;
    if (ai !== bi) return ai - bi;
    const asid = a.sceneId ?? '';
    const bsid = b.sceneId ?? '';
    if (asid !== bsid) return asid < bsid ? -1 : 1;
    const ao = (a.otherEntity as number | undefined) ?? 0;
    const bo = (b.otherEntity as number | undefined) ?? 0;
    if (ao !== bo) return ao - bo;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
}

function shouldSkipPhysicalCheck(ent: LiveEntityRecord, ignoreSet: Set<string> | null): boolean {
  if (ent.shapeKind === 'light') return true;
  if (ent.sensor) return true;
  if (ent.collisionGroupFilter === 0) return true;
  if (ignoreSet && ent.sceneId && ignoreSet.has(ent.sceneId)) return true;
  return false;
}

export function createSpatialOracle(deps: SpatialOracleDeps): SpatialOracle {
  const { world, ai, sim, hostCtx, dim, gravityY, getDiagnostics, stepTicks } = deps;

  const checkSpawns = (opts?: CheckSpawnsOptions): SpatialOracleFinding[] => {
    const findings: SpatialOracleFinding[] = [];
    const maxFloorDropM = opts?.maxFloorDropM ?? 50;
    const ignoreSet = opts?.ignoreIds ? new Set(opts.ignoreIds) : null;
    const live = world.inspectLiveEntities();
    const navActive = hasActiveNavGrid(sim, hostCtx);
    const byHandle = new Map<number, LiveEntityRecord>();
    for (let i = 0; i < live.length; i++) {
      const ent = live[i]!;
      byHandle.set(ent.entity >>> 0, ent);
    }
    const rayHit: RayHit = { entity: 0 as Entity, toi: 0, nx: 0, ny: 0, nz: 0 };
    const overlapHits: RayHit[] = [];
    const checkFloorVoid = gravityY < -0.1;

    for (let i = 0; i < live.length; i++) {
      const ent = live[i]!;
      const label = ent.sceneId ?? `entity#${ent.index}`;
      if (ignoreSet && ent.sceneId && ignoreSet.has(ent.sceneId)) continue;

      // Nav wall check applies even to non-collider VAT/crowd AI entities when on a nav grid
      if (navActive && ent.hasNavAi) {
        const navRes = dim === 2 ? ai.nav2d.sample(0, ent.x, ent.y) : ai.nav.sample(0, ent.x, ent.z);
        if (navRes && navRes.status === NavSampleStatus.Wall) {
          findings.push({
            category: 'spawn_on_nav_wall',
            severity: 'error',
            entity: ent.entity,
            index: ent.index,
            ...(ent.sceneId !== undefined ? { sceneId: ent.sceneId } : {}),
            message: `${label} spawned on impassable NAV_WALL cell at (${ent.x.toFixed(2)}, ${ent.y.toFixed(2)}, ${ent.z.toFixed(2)}).`,
            position: [ent.x, ent.y, ent.z],
          });
        }
      }

      if (shouldSkipPhysicalCheck(ent, ignoreSet)) continue;

      const groupsU32 =
        ent.collisionGroupMembership === 0xffff && ent.collisionGroupFilter === 0xffff
          ? 0
          : packCollisionGroups(ent.collisionGroupMembership, ent.collisionGroupFilter);
      const queryOpts = { exclude: ent.entity, flags: PQ_FLAG_SOLID, groups: groupsU32 };

      // 1. Spawn-in-solid check via vertical center raycast (PQ_HIT_STARTED_INSIDE) + core sphere overlap
      const dirY = dim === 2 && !checkFloorVoid ? 0 : -1;
      const dirX = dim === 2 && !checkFloorVoid ? 1 : 0;
      const hitDown = world.raycast(
        ent.x,
        ent.y,
        ent.z,
        dirX,
        dirY,
        0,
        maxFloorDropM,
        rayHit,
        queryOpts,
      );

      let startedInside = Boolean(
        hitDown &&
          ((rayHit.flags ?? 0) & PQ_HIT_STARTED_INSIDE) !== 0 &&
          ((rayHit.entity >>> 0) === GAME_NONE_ENTITY ||
            (!world.isSelfOrDescendant(ent.entity, rayHit.entity) &&
              !world.isSelfOrDescendant(rayHit.entity, ent.entity))),
      );
      if (!startedInside) {
        const coreR = Math.max(0.02, minHalfExtentOf(ent, dim) * 0.45);
        overlapHits.length = 0;
        const nOverlap = world.overlapSphere(ent.x, ent.y, ent.z, coreR, overlapHits, 4, queryOpts);
        for (let h = 0; h < nOverlap; h++) {
          const oh = overlapHits[h]!;
          const otherNum = oh.entity >>> 0;
          if (otherNum === (ent.entity >>> 0)) continue;
          const otherEnt = otherNum !== GAME_NONE_ENTITY ? byHandle.get(otherNum) : undefined;
          if (otherEnt && shouldSkipPhysicalCheck(otherEnt, ignoreSet)) continue;
          if (
            otherNum !== GAME_NONE_ENTITY &&
            (world.isSelfOrDescendant(ent.entity, oh.entity) ||
              world.isSelfOrDescendant(oh.entity, ent.entity))
          ) {
            continue;
          }
          startedInside = true;
          break;
        }
      }

      if (startedInside) {
        findings.push({
          category: 'spawn_in_solid',
          severity: 'error',
          entity: ent.entity,
          index: ent.index,
          ...(ent.sceneId !== undefined ? { sceneId: ent.sceneId } : {}),
          message: `${label} spawned intersecting solid geometry at (${ent.x.toFixed(2)}, ${ent.y.toFixed(2)}, ${ent.z.toFixed(2)}).`,
          position: [ent.x, ent.y, ent.z],
        });
      }

      // 2. Spawn-in-void check when downward gravity is active
      if (checkFloorVoid && !hitDown) {
        findings.push({
          category: 'spawn_in_void',
          severity: 'error',
          entity: ent.entity,
          index: ent.index,
          ...(ent.sceneId !== undefined ? { sceneId: ent.sceneId } : {}),
          message: `${label} spawned in void (no solid floor within ${maxFloorDropM}m below (${ent.x.toFixed(2)}, ${ent.y.toFixed(2)}, ${ent.z.toFixed(2)})).`,
          position: [ent.x, ent.y, ent.z],
          value: maxFloorDropM,
        });
      }
    }

    return sortFindingsCanonically(findings);
  };

  const checkNavConnectivity = (
    pairs: ReadonlyArray<
      | readonly [number, number, number, number]
      | { readonly x0: number; readonly z0: number; readonly x1: number; readonly z1: number }
    >,
  ): SpatialOracleFinding[] => {
    const findings: SpatialOracleFinding[] = [];
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[i]!;
      const [x0, z0, x1, z1] = Array.isArray(p)
        ? [p[0] as number, p[1] as number, p[2] as number, p[3] as number]
        : [(p as { x0: number; z0: number; x1: number; z1: number }).x0, (p as { x0: number; z0: number; x1: number; z1: number }).z0, (p as { x0: number; z0: number; x1: number; z1: number }).x1, (p as { x0: number; z0: number; x1: number; z1: number }).z1];
      const ok = dim === 2 ? ai.nav2d.areConnected(x0, z0, x1, z1) : ai.nav.areConnected(x0, z0, x1, z1);
      if (!ok) {
        findings.push({
          category: 'nav_disconnected',
          severity: 'error',
          index: i,
          message: `Nav pair #${i} (${x0.toFixed(2)}, ${z0.toFixed(2)}) -> (${x1.toFixed(2)}, ${z1.toFixed(2)}) is disconnected.`,
          position: dim === 2 ? [x0, z0, 0] : [x0, 0, z0],
        });
      }
    }
    return sortFindingsCanonically(findings);
  };

  const checkSettleStability = (opts?: CheckSettleStabilityOptions): SpatialOracleFinding[] => {
    const findings: SpatialOracleFinding[] = [];
    const ticks = Math.max(1, opts?.ticks ?? 60);
    const maxDriftM = opts?.maxDriftM ?? 0.5;
    const maxSpeedMps = opts?.maxSpeedMps ?? 25.0;
    const ignoreSet = opts?.ignoreIds ? new Set(opts.ignoreIds) : null;

    const before = world.inspectLiveEntities();
    const beforeMap = new Map<number, LiveEntityRecord>();
    for (let i = 0; i < before.length; i++) {
      const ent = before[i]!;
      if (!shouldSkipPhysicalCheck(ent, ignoreSet)) {
        beforeMap.set(ent.entity >>> 0, ent);
      }
    }

    stepTicks(ticks);

    const after = world.inspectLiveEntities();
    const elapsedS = ticks / 60;
    for (let i = 0; i < after.length; i++) {
      const ent = after[i]!;
      const prev = beforeMap.get(ent.entity >>> 0);
      if (!prev) continue;

      const label = ent.sceneId ?? `entity#${ent.index}`;
      if (
        !Number.isFinite(ent.x) ||
        !Number.isFinite(ent.y) ||
        !Number.isFinite(ent.z) ||
        Math.hypot(ent.x, ent.y, ent.z) > 10_000
      ) {
        findings.push({
          category: 'settle_drift',
          severity: 'error',
          entity: ent.entity,
          index: ent.index,
          ...(ent.sceneId !== undefined ? { sceneId: ent.sceneId } : {}),
          message: `${label} exploded to non-finite/extreme coordinates (${ent.x}, ${ent.y}, ${ent.z}) after ${ticks} settle ticks.`,
          position: [ent.x, ent.y, ent.z],
        });
        continue;
      }

      const drift = Math.hypot(ent.x - prev.x, ent.y - prev.y, ent.z - prev.z);
      const speed = drift / elapsedS;
      const fellOutOfWorld = gravityY < -0.1 && ent.y < -100 && prev.y >= -50;
      const isIntentionalMover = ent.hasNavAi || Math.hypot(prev.vx, prev.vy, prev.vz) > 1e-3;

      if (fellOutOfWorld || speed > maxSpeedMps || (!isIntentionalMover && drift > maxDriftM)) {
        findings.push({
          category: 'settle_drift',
          severity: fellOutOfWorld || speed > maxSpeedMps ? 'error' : 'warn',
          entity: ent.entity,
          index: ent.index,
          ...(ent.sceneId !== undefined ? { sceneId: ent.sceneId } : {}),
          message: fellOutOfWorld
            ? `${label} fell below floor bounds to y=${ent.y.toFixed(2)}m over ${ticks} ticks.`
            : `${label} drifted ${drift.toFixed(3)}m (${speed.toFixed(2)} m/s) over ${ticks} settle ticks (limit=${maxDriftM}m).`,
          position: [ent.x, ent.y, ent.z],
          value: drift,
        });
      }
    }

    return sortFindingsCanonically(findings);
  };

  const checkPenetrations = (opts?: CheckPenetrationsOptions): SpatialOracleFinding[] => {
    const findings: SpatialOracleFinding[] = [];
    const marginM = opts?.marginM ?? 0.02;
    const maxHitsPerEntity = Math.max(1, opts?.maxHitsPerEntity ?? 4);
    const ignoreSet = opts?.ignoreIds ? new Set(opts.ignoreIds) : null;
    const live = world.inspectLiveEntities();
    const candidates: LiveEntityRecord[] = [];
    const byHandle = new Map<number, LiveEntityRecord>();

    for (let i = 0; i < live.length; i++) {
      const ent = live[i]!;
      byHandle.set(ent.entity >>> 0, ent);
      if (!shouldSkipPhysicalCheck(ent, ignoreSet)) {
        candidates.push(ent);
      }
    }

    if (
      candidates.length === 0 ||
      typeof sim.sim_physics_query_ptr !== 'function' ||
      typeof sim.sim_physics_query_exec !== 'function'
    ) {
      return findings;
    }

    const bufPtr = sim.sim_physics_query_ptr() >>> 0;
    if (bufPtr <= 0) return findings;

    const reportedPairs = new Set<string>();

    for (let offset = 0; offset < candidates.length; offset += PHYSICS_QUERY_REQ_CAP) {
      const batchCount = Math.min(PHYSICS_QUERY_REQ_CAP, candidates.length - offset);
      const dv = new DataView(sim.memory.buffer);
      dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.magic, PHYSICS_QUERY_MAGIC, true);
      dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
      dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.reqCap, PHYSICS_QUERY_REQ_CAP, true);
      dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCap, PHYSICS_QUERY_HIT_CAP, true);
      dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.reqCount, batchCount, true);
      dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCount, 0, true);
      dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.droppedHits, 0, true);

      for (let r = 0; r < batchCount; r++) {
        const ent = candidates[offset + r]!;
        const minHalf = minHalfExtentOf(ent, dim);
        const radius = Math.max(0.02, minHalf * 0.8 - marginM);
        const groupsU32 =
          ent.collisionGroupMembership === 0xffff && ent.collisionGroupFilter === 0xffff
            ? 0
            : packCollisionGroups(ent.collisionGroupMembership, ent.collisionGroupFilter);
        const reqPtr =
          bufPtr +
          PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.requests +
          r * PHYSICS_QUERY_REQUEST_BYTES;
        dv.setUint8(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.kind, PhysicsQueryKind.SphereOverlap);
        dv.setUint8(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.flags, PQ_FLAG_SOLID);
        dv.setUint16(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.maxHits, maxHitsPerEntity, true);
        dv.setUint32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.groupsU32, groupsU32, true);
        dv.setUint32(
          reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.excludeEntity,
          ent.entity >>> 0,
          true,
        );
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.maxToi, 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin, ent.x, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin + 4, ent.y, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin + 8, ent.z, true);
        dv.setUint32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.userTag, 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir, 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir + 4, 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir + 8, 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents, radius, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents + 4, 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents + 8, 0, true);
        dv.setInt16(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16, 0, true);
        dv.setInt16(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 2, 0, true);
        dv.setInt16(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 4, 0, true);
        dv.setInt16(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 6, 0, true);
      }

      const hitCount = Math.min(PHYSICS_QUERY_HIT_CAP, sim.sim_physics_query_exec(batchCount) >>> 0);
      const hitsBase = bufPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.hits;
      for (let h = 0; h < hitCount; h++) {
        const hitPtr = hitsBase + h * PHYSICS_QUERY_HIT_BYTES;
        const reqIdx = dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.reqIndex, true);
        if (reqIdx >= batchCount) continue;
        const ent = candidates[offset + reqIdx]!;
        const otherHandle = dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.entityHandle, true);
        const staticIdx = dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.staticShapeIdx, true);

        if (otherHandle !== GAME_NONE_ENTITY) {
          if (otherHandle === (ent.entity >>> 0)) continue;
          const otherEnt = byHandle.get(otherHandle);
          if (otherEnt && shouldSkipPhysicalCheck(otherEnt, ignoreSet)) continue;
          if (
            world.isSelfOrDescendant(ent.entity, otherHandle as Entity) ||
            world.isSelfOrDescendant(otherHandle as Entity, ent.entity)
          ) {
            continue;
          }
          const aId = ent.entity >>> 0;
          const bId = otherHandle >>> 0;
          const pairKey = aId < bId ? `dyn:${aId}:${bId}` : `dyn:${bId}:${aId}`;
          if (reportedPairs.has(pairKey)) continue;
          reportedPairs.add(pairKey);

          const labelA = ent.sceneId ?? `entity#${ent.index}`;
          const labelB = otherEnt?.sceneId ?? `entity#${otherEnt?.index ?? bId}`;
          findings.push({
            category: 'penetration',
            severity: 'error',
            entity: ent.entity,
            index: ent.index,
            ...(ent.sceneId !== undefined ? { sceneId: ent.sceneId } : {}),
            otherEntity: otherHandle as Entity,
            ...(otherEnt?.sceneId !== undefined ? { otherSceneId: otherEnt.sceneId } : {}),
            message: `${labelA} is penetrating ${labelB} at (${ent.x.toFixed(2)}, ${ent.y.toFixed(2)}, ${ent.z.toFixed(2)}).`,
            position: [ent.x, ent.y, ent.z],
          });
        } else {
          const pairKey = `static:${ent.entity >>> 0}:${staticIdx}`;
          if (reportedPairs.has(pairKey)) continue;
          reportedPairs.add(pairKey);

          const labelA = ent.sceneId ?? `entity#${ent.index}`;
          findings.push({
            category: 'penetration',
            severity: 'error',
            entity: ent.entity,
            index: ent.index,
            ...(ent.sceneId !== undefined ? { sceneId: ent.sceneId } : {}),
            message: `${labelA} is penetrating static collider #${staticIdx} at (${ent.x.toFixed(2)}, ${ent.y.toFixed(2)}, ${ent.z.toFixed(2)}).`,
            position: [ent.x, ent.y, ent.z],
          });
        }
      }
    }

    return sortFindingsCanonically(findings);
  };

  const assertNoRaycastSelfHit = (
    originEntity: Entity,
    direction: readonly [number, number, number],
    maxToi = 100,
  ): RaycastSelfHitResult => {
    const pose = new Float32Array(7);
    if (!world.readPose(originEntity, pose)) {
      return {
        ok: false,
        hit: false,
        message: `Entity ${originEntity >>> 0} is dead or has no valid pose.`,
      };
    }
    const len = Math.hypot(direction[0], direction[1], direction[2]);
    const dx = len > 1e-6 ? direction[0] / len : 1;
    const dy = len > 1e-6 ? direction[1] / len : 0;
    const dz = len > 1e-6 ? direction[2] / len : 0;
    const out: RayHit = { entity: 0 as Entity, toi: 0, nx: 0, ny: 0, nz: 0 };
    const hit = world.raycast(pose[0]!, pose[1]!, pose[2]!, dx, dy, dz, maxToi, out, {
      exclude: originEntity,
      flags: PQ_FLAG_SOLID,
    });
    if (!hit) {
      return { ok: true, hit: false };
    }
    const isSelfOrChild =
      (out.entity >>> 0) !== GAME_NONE_ENTITY &&
      world.isSelfOrDescendant(originEntity, out.entity);
    const selfHit = isSelfOrChild || (out.toi <= 1e-3 && ((out.flags ?? 0) & PQ_HIT_DYNAMIC) !== 0 && isSelfOrChild);
    return {
      ok: !selfHit,
      hit: true,
      toi: out.toi,
      hitEntity: out.entity,
      ...(selfHit
        ? {
            message: `Raycast from entity ${originEntity >>> 0} hit self/descendant entity ${out.entity >>> 0} at toi=${out.toi.toFixed(4)}.`,
          }
        : {}),
    };
  };

  const runAll = (opts?: SpatialOracleRunAllOptions): SpatialOracleReport => {
    const liveCount = world.inspectLiveEntities().length;
    const allFindings: SpatialOracleFinding[] = [];
    allFindings.push(...checkSpawns(opts?.spawns));
    if (opts?.navPairs && opts.navPairs.length > 0) {
      allFindings.push(...checkNavConnectivity(opts.navPairs));
    }
    allFindings.push(...checkPenetrations(opts?.penetrations));
    if (opts?.raycastSelfHitChecks) {
      for (const chk of opts.raycastSelfHitChecks) {
        const res = assertNoRaycastSelfHit(chk.originEntity, chk.direction, chk.maxToi);
        if (!res.ok) {
          allFindings.push({
            category: 'raycast_self_hit',
            severity: 'error',
            entity: chk.originEntity,
            ...(res.hitEntity !== undefined ? { otherEntity: res.hitEntity } : {}),
            message: res.message ?? 'Raycast hit self or hierarchy descendant.',
            ...(res.toi !== undefined ? { value: res.toi } : {}),
          });
        }
      }
    }
    if (opts?.settle !== undefined) {
      allFindings.push(...checkSettleStability(opts.settle));
    }

    sortFindingsCanonically(allFindings);
    let errors = 0;
    let warnings = 0;
    for (let i = 0; i < allFindings.length; i++) {
      if (allFindings[i]!.severity === 'error') errors += 1;
      else warnings += 1;
    }

    return {
      ok: errors === 0,
      summary: {
        total: allFindings.length,
        errors,
        warnings,
        checkedEntities: liveCount,
      },
      findings: allFindings,
      diagnostics: [...getDiagnostics()],
    };
  };

  return {
    checkSpawns,
    checkNavConnectivity,
    checkSettleStability,
    checkPenetrations,
    assertNoRaycastSelfHit,
    runAll,
  };
}
