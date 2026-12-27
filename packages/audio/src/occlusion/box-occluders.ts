import { ACOUSTIC_APERTURE_RADIUS_M, DEFAULT_THICKNESS_HALF_TAU_M, FLOOR_CLEARANCE_Y, probe5RayCrossAperture } from './probe-5ray';
import type {
  AcousticModel,
  MutableOcclusionHit,
  OcclusionProbeResult,
  OcclusionProvider,
  Vec3Tuple,
} from './types';

export interface BoxOccluder {
  id?: number;
  min: Vec3Tuple;
  max: Vec3Tuple;
  absorption?: number;
  enclosureWall?: boolean;
  active?: boolean;
}

interface InternalBox {
  id: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  absorption: number;
  enclosureWall: boolean;
  active: boolean;
}

/**
 * Exact slab ray-AABB intersection returning entry `toi` and exit `exitToi` for wall thickness.
 */
export function rayIntersectAabb(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  outMinMax: [number, number],
): boolean {
  let tMin = -Infinity;
  let tMax = Infinity;

  if (Math.abs(dx) < 1e-8) {
    if (ox < minX || ox > maxX) return false;
  } else {
    const inv = 1 / dx;
    let t0 = (minX - ox) * inv;
    let t1 = (maxX - ox) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return false;
  }

  if (Math.abs(dy) < 1e-8) {
    if (oy < minY || oy > maxY) return false;
  } else {
    const inv = 1 / dy;
    let t0 = (minY - oy) * inv;
    let t1 = (maxY - oy) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return false;
  }

  if (Math.abs(dz) < 1e-8) {
    if (oz < minZ || oz > maxZ) return false;
  } else {
    const inv = 1 / dz;
    let t0 = (minZ - oz) * inv;
    let t1 = (maxZ - oz) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return false;
  }

  if (tMax < 0 || tMin > maxDist) return false;
  outMinMax[0] = tMin > 0 ? tMin : 0;
  outMinMax[1] = tMax < maxDist ? tMax : maxDist;
  return true;
}

export class BoxOccluders implements OcclusionProvider {
  private readonly boxes: InternalBox[] = [];
  private readonly hitPair: [number, number] = [0, 0];
  private nextId = 1;
  public apertureRadius = ACOUSTIC_APERTURE_RADIUS_M;
  public floorClearanceY = FLOOR_CLEARANCE_Y;
  public thicknessHalfTauM = DEFAULT_THICKNESS_HALF_TAU_M;

  public constructor(initialBoxes?: readonly BoxOccluder[]) {
    if (initialBoxes) {
      for (const box of initialBoxes) {
        this.addBox(box);
      }
    }
  }

  public addBox(box: BoxOccluder): number {
    const id = box.id ?? this.nextId++;
    if (id >= this.nextId) {
      this.nextId = id + 1;
    }
    const minX = Math.min(box.min[0], box.max[0]);
    const minY = Math.min(box.min[1], box.max[1]);
    const minZ = Math.min(box.min[2], box.max[2]);
    const maxX = Math.max(box.min[0], box.max[0]);
    const maxY = Math.max(box.min[1], box.max[1]);
    const maxZ = Math.max(box.min[2], box.max[2]);

    const existing = this.boxes.find((b) => b.id === id);
    if (existing) {
      existing.minX = minX;
      existing.minY = minY;
      existing.minZ = minZ;
      existing.maxX = maxX;
      existing.maxY = maxY;
      existing.maxZ = maxZ;
      existing.absorption = box.absorption ?? 0.9;
      existing.enclosureWall = box.enclosureWall ?? true;
      existing.active = box.active ?? true;
      return id;
    }

    this.boxes.push({
      id,
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      absorption: box.absorption ?? 0.9,
      enclosureWall: box.enclosureWall ?? true,
      active: box.active ?? true,
    });
    return id;
  }

  public removeBox(id: number): boolean {
    const idx = this.boxes.findIndex((b) => b.id === id);
    if (idx < 0) return false;
    this.boxes.splice(idx, 1);
    return true;
  }

  public clear(): void {
    this.boxes.length = 0;
  }

  public get count(): number {
    return this.boxes.length;
  }

  public readonly raycast = (
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDist: number,
    outHit: MutableOcclusionHit,
  ): boolean => {
    let found = false;
    let bestToi = Infinity;
    const boxes = this.boxes;
    const pair = this.hitPair;

    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]!;
      if (!b.active) continue;
      if (
        rayIntersectAabb(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          maxDist,
          b.minX,
          b.minY,
          b.minZ,
          b.maxX,
          b.maxY,
          b.maxZ,
          pair,
        )
      ) {
        const toi = pair[0];
        if (toi < bestToi) {
          bestToi = toi;
          found = true;
          outHit.toi = toi;
          outHit.exitToi = pair[1];
          outHit.absorption = b.absorption;
          outHit.enclosureWall = b.enclosureWall;
          outHit.occluderId = b.id;
        }
      }
    }
    return found;
  };

  public probe(
    listenerX: number,
    listenerY: number,
    listenerZ: number,
    emitterX: number,
    emitterY: number,
    emitterZ: number,
    out: OcclusionProbeResult,
    acousticModel: AcousticModel,
  ): OcclusionProbeResult {
    return probe5RayCrossAperture(
      this.raycast,
      listenerX,
      listenerY,
      listenerZ,
      emitterX,
      emitterY,
      emitterZ,
      out,
      {
        apertureRadius: this.apertureRadius,
        floorClearanceY: this.floorClearanceY,
        thicknessHalfTauM: this.thicknessHalfTauM,
        acousticModel,
      },
    );
  }
}
