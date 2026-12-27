import type {
  AcousticModel,
  MutableOcclusionHit,
  OcclusionProbeOptions,
  OcclusionProbeResult,
  OcclusionRaycastFn,
} from './types';

export const ACOUSTIC_APERTURE_RADIUS_M = 1.45;
export const FLOOR_CLEARANCE_Y = 0.15;
export const DEFAULT_THICKNESS_HALF_TAU_M = 0.4;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function createEmptyOcclusionResult(): OcclusionProbeResult {
  return {
    obstruction: 0,
    occlusion: 0,
    reverbSend: 0.38,
    raysCast: 0,
    centerHit: false,
    lateralHits: 0,
    enclosureWallHits: 0,
  };
}

function createMutableHit(): MutableOcclusionHit {
  return {
    toi: 0,
    exitToi: 0,
    absorption: 0.9,
    enclosureWall: false,
    occluderId: 0,
  };
}

const DEFAULT_SCRATCH_HIT = createMutableHit();
const CENTER_SCRATCH_HIT = createMutableHit();

function effectiveAbsorption(
  absorption: number,
  toi: number,
  exitToi: number,
  useThickness: boolean,
  tauM: number,
): number {
  const a = clamp(Number.isFinite(absorption) ? absorption : 0.9, 0, 1);
  if (!useThickness || !(exitToi > toi)) {
    return a;
  }
  const thickness = exitToi - toi;
  const t2 = thickness * thickness;
  const tau2 = tauM * tauM;
  const weight = t2 + tau2 > 0 ? t2 / (t2 + tau2) : 0;
  return clamp(a + (1 - a) * weight, 0, 1);
}

function invokeRaycast(
  raycast: OcclusionRaycastFn,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  outHit: MutableOcclusionHit,
): boolean {
  outHit.toi = 0;
  outHit.exitToi = 0;
  outHit.absorption = 0.9;
  outHit.enclosureWall = false;
  outHit.occluderId = 0;

  const raw = raycast(ox, oy, oz, dx, dy, dz, maxDist, outHit);
  if (raw === true) {
    return true;
  }
  if (raw && typeof raw === 'object') {
    outHit.toi = raw.toi;
    outHit.exitToi = raw.exitToi ?? raw.toi;
    outHit.absorption = raw.absorption ?? 0.9;
    outHit.enclosureWall = raw.enclosureWall ?? false;
    outHit.occluderId = raw.occluderId ?? 0;
    return true;
  }
  return false;
}

/**
 * Exact zero-GC 5-ray cross-aperture acoustic probe matching `crates/gerry-sim` /
 * `crates/gerry-audio-dsp/fixtures/occlusion-vectors.json`.
 */
export function probe5RayCrossAperture(
  raycast: OcclusionRaycastFn,
  listenerX: number,
  listenerY: number,
  listenerZ: number,
  emitterX: number,
  emitterY: number,
  emitterZ: number,
  out: OcclusionProbeResult = createEmptyOcclusionResult(),
  options?: OcclusionProbeOptions,
): OcclusionProbeResult {
  const apertureRadius = options?.apertureRadius ?? ACOUSTIC_APERTURE_RADIUS_M;
  const floorClearanceY = options?.floorClearanceY ?? FLOOR_CLEARANCE_Y;
  const tauM = options?.thicknessHalfTauM ?? DEFAULT_THICKNESS_HALF_TAU_M;
  const model: AcousticModel = options?.acousticModel ?? 'engine-v1';
  const useThickness = model === 'engine-v2-thickness';

  const deltaX = emitterX - listenerX;
  const deltaY = emitterY - listenerY;
  const deltaZ = emitterZ - listenerZ;
  const dist = Math.hypot(deltaX, deltaY, deltaZ);

  if (!Number.isFinite(dist) || dist <= 0.35) {
    out.obstruction = 0;
    out.occlusion = 0;
    out.reverbSend = 0.38;
    out.raysCast = 0;
    out.centerHit = false;
    out.lateralHits = 0;
    out.enclosureWallHits = 0;
    return out;
  }

  const invDist = 1 / dist;
  const dirX = deltaX * invDist;
  const dirY = deltaY * invDist;
  const dirZ = deltaZ * invDist;
  const rayLen = Math.max(dist - 0.24, 0.05);
  const startCenterX = listenerX + dirX * 0.12;
  const startCenterY = listenerY + dirY * 0.12;
  const startCenterZ = listenerZ + dirZ * 0.12;

  const refUpX = Math.abs(dirY) < 0.92 ? 0 : 1;
  const refUpY = Math.abs(dirY) < 0.92 ? 1 : 0;
  const refUpZ = 0;

  let rx = dirY * refUpZ - dirZ * refUpY;
  let ry = dirZ * refUpX - dirX * refUpZ;
  let rz = dirX * refUpY - dirY * refUpX;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    const s = apertureRadius / rLen;
    rx *= s;
    ry *= s;
    rz *= s;
  } else {
    rx = 0;
    ry = 0;
    rz = 0;
  }

  let ux = ry * dirZ - rz * dirY;
  let uy = rz * dirX - rx * dirZ;
  let uz = rx * dirY - ry * dirX;
  const uLen = Math.hypot(ux, uy, uz);
  if (uLen > 1e-6) {
    const s = apertureRadius / uLen;
    ux *= s;
    uy *= s;
    uz *= s;
  } else {
    ux = 0;
    uy = 0;
    uz = 0;
  }

  const hasCenter = invokeRaycast(
    raycast,
    startCenterX,
    startCenterY,
    startCenterZ,
    dirX,
    dirY,
    dirZ,
    rayLen,
    CENTER_SCRATCH_HIT,
  );
  const centerNotEmbedded = !hasCenter || CENTER_SCRATCH_HIT.toi > 1e-4;

  let lateralHits = 0;
  let enclosureWallHits = 0;
  let maxAbs = 0;
  let raysCast = 1;

  if (hasCenter) {
    maxAbs = Math.max(
      maxAbs,
      effectiveAbsorption(
        CENTER_SCRATCH_HIT.absorption,
        CENTER_SCRATCH_HIT.toi,
        CENTER_SCRATCH_HIT.exitToi,
        useThickness,
        tauM,
      ),
    );
    if (CENTER_SCRATCH_HIT.enclosureWall) {
      enclosureWallHits++;
    }
  }

  // Evaluate 4 cross offsets: +right, -right, +up, -up (zero array allocation)
  for (let k = 0; k < 4; k++) {
    let ox = 0;
    let oy = 0;
    let oz = 0;
    if (k === 0) {
      ox = rx;
      oy = ry;
      oz = rz;
    } else if (k === 1) {
      ox = -rx;
      oy = -ry;
      oz = -rz;
    } else if (k === 2) {
      ox = ux;
      oy = uy;
      oz = uz;
    } else {
      ox = -ux;
      oy = -uy;
      oz = -uz;
    }

    const rawLX = listenerX + ox + dirX * 0.12;
    const rawLY = listenerY + oy + dirY * 0.12;
    const rawLZ = listenerZ + oz + dirZ * 0.12;
    const rawEX = emitterX + ox;
    const rawEY = emitterY + oy;
    const rawEZ = emitterZ + oz;

    let hit = false;
    if (rawLY < floorClearanceY || rawEY < floorClearanceY) {
      const clLY = rawLY < floorClearanceY ? floorClearanceY : rawLY;
      const clEY = rawEY < floorClearanceY ? floorClearanceY : rawEY;
      const segX = rawEX - rawLX;
      const segY = clEY - clLY;
      const segZ = rawEZ - rawLZ;
      const slen = Math.hypot(segX, segY, segZ);
      if (slen <= 0.17) {
        continue;
      }
      raysCast++;
      const invSlen = 1 / slen;
      hit = invokeRaycast(
        raycast,
        rawLX,
        clLY,
        rawLZ,
        segX * invSlen,
        segY * invSlen,
        segZ * invSlen,
        Math.max(slen - 0.12, 0.05),
        DEFAULT_SCRATCH_HIT,
      );
    } else {
      raysCast++;
      hit = invokeRaycast(
        raycast,
        rawLX,
        rawLY,
        rawLZ,
        dirX,
        dirY,
        dirZ,
        rayLen,
        DEFAULT_SCRATCH_HIT,
      );
    }

    if (hit) {
      const selfClip =
        centerNotEmbedded &&
        DEFAULT_SCRATCH_HIT.toi <= 1e-4 &&
        (!hasCenter || CENTER_SCRATCH_HIT.occluderId !== DEFAULT_SCRATCH_HIT.occluderId);
      if (selfClip) {
        continue;
      }
      lateralHits++;
      maxAbs = Math.max(
        maxAbs,
        effectiveAbsorption(
          DEFAULT_SCRATCH_HIT.absorption,
          DEFAULT_SCRATCH_HIT.toi,
          DEFAULT_SCRATCH_HIT.exitToi,
          useThickness,
          tauM,
        ),
      );
      if (DEFAULT_SCRATCH_HIT.enclosureWall) {
        enclosureWallHits++;
      }
    }
  }

  const latRatio = lateralHits * 0.25;
  const wallRatio = enclosureWallHits * 0.2;

  let obstruction = 0;
  let occlusion = 0;
  if (hasCenter && enclosureWallHits > 0) {
    occlusion = clamp(maxAbs * (0.2 + 0.8 * latRatio) * (0.35 + 0.65 * wallRatio), 0, 0.98);
    obstruction = clamp((0.68 + 0.3 * latRatio) * Math.max(maxAbs, 0.85), occlusion, 1.0);
  } else if (hasCenter) {
    obstruction = clamp((0.65 + 0.28 * latRatio) * Math.max(maxAbs, 0.85), 0, 1.0);
    occlusion = clamp(0.2 * latRatio, 0, 0.2);
  } else {
    obstruction = 0.22 * latRatio;
    occlusion = 0.04 * latRatio;
  }

  out.obstruction = obstruction;
  out.occlusion = occlusion;
  out.reverbSend = clamp(0.38 * (1 - 0.78 * occlusion), 0.04, 0.65);
  out.raysCast = raysCast;
  out.centerHit = hasCenter;
  out.lateralHits = lateralHits;
  out.enclosureWallHits = enclosureWallHits;
  return out;
}
