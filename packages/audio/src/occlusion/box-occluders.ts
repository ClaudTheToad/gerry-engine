import {
  ACOUSTIC_APERTURE_RADIUS_M,
  DEFAULT_THICKNESS_HALF_TAU_M,
  FLOOR_CLEARANCE_Y,
  probe5RayCrossAperture,
} from './probe-5ray';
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

const BVH_FLOATS_PER_NODE = 8;
const BVH_STACK_CAPACITY = 32;
const BVH_LEAF_MAX_BOXES = 2;
const BVH_SAH_BINS = 8;
const BVH_MAX_DEPTH = 26;
const BVH_F32_PAD = 1e-5;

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

function testNodeAabbTMin(
  nodes: Float32Array,
  nodeBase: number,
  ox: number,
  oy: number,
  oz: number,
  hasInvX: boolean,
  invX: number,
  hasInvY: boolean,
  invY: number,
  hasInvZ: boolean,
  invZ: number,
  maxDist: number,
): number {
  const minX = nodes[nodeBase]!;
  const minY = nodes[nodeBase + 1]!;
  const minZ = nodes[nodeBase + 2]!;
  const maxX = nodes[nodeBase + 3]!;
  const maxY = nodes[nodeBase + 4]!;
  const maxZ = nodes[nodeBase + 5]!;

  let tMin = -Infinity;
  let tMax = Infinity;

  if (!hasInvX) {
    if (ox < minX || ox > maxX) return Infinity;
  } else {
    let t0 = (minX - ox) * invX;
    let t1 = (maxX - ox) * invX;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return Infinity;
  }

  if (!hasInvY) {
    if (oy < minY || oy > maxY) return Infinity;
  } else {
    let t0 = (minY - oy) * invY;
    let t1 = (maxY - oy) * invY;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return Infinity;
  }

  if (!hasInvZ) {
    if (oz < minZ || oz > maxZ) return Infinity;
  } else {
    let t0 = (minZ - oz) * invZ;
    let t1 = (maxZ - oz) * invZ;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return Infinity;
  }

  if (tMax < 0 || tMin > maxDist) return Infinity;
  return tMin > 0 ? tMin : 0;
}

export class BoxOccluders implements OcclusionProvider {
  private readonly boxes: InternalBox[] = [];
  private readonly hitPair: [number, number] = [0, 0];
  private readonly traversalStack = new Int32Array(BVH_STACK_CAPACITY);
  private readonly traversalTMinStack = new Float32Array(BVH_STACK_CAPACITY);

  // Flat Float32Array BVH (`8` floats/node):
  // [0..2]=minXYZ, [3..5]=maxXYZ, [6]=leftOrFirstIdx, [7]=leafCount (>0) or -rightIdx (<0)
  private bvhNodes = new Float32Array(0);
  private bvhNodeCount = 0;
  private activeIndices = new Int32Array(0);
  private activeCount = 0;
  private boxCenterX = new Float64Array(0);
  private boxCenterY = new Float64Array(0);
  private boxCenterZ = new Float64Array(0);
  private bvhDirty = true;

  // Pre-allocated 8-bin SAH scratch arrays (0 allocs during lazy rebuild)
  private readonly binCounts = new Int32Array(BVH_SAH_BINS);
  private readonly binMinX = new Float64Array(BVH_SAH_BINS);
  private readonly binMinY = new Float64Array(BVH_SAH_BINS);
  private readonly binMinZ = new Float64Array(BVH_SAH_BINS);
  private readonly binMaxX = new Float64Array(BVH_SAH_BINS);
  private readonly binMaxY = new Float64Array(BVH_SAH_BINS);
  private readonly binMaxZ = new Float64Array(BVH_SAH_BINS);
  private readonly rightCounts = new Int32Array(BVH_SAH_BINS);
  private readonly rightArea = new Float64Array(BVH_SAH_BINS);

  private nextId = 1;
  private lastQueryTests = 0;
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

  public get bvhNodeBuffer(): Float32Array {
    if (this.bvhDirty) {
      this.rebuildBvh();
    }
    return this.bvhNodes;
  }

  public get bvhNodesCount(): number {
    if (this.bvhDirty) {
      this.rebuildBvh();
    }
    return this.bvhNodeCount;
  }

  public get lastQueryAabbTests(): number {
    return this.lastQueryTests;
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

    this.bvhDirty = true;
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
    this.bvhDirty = true;
    return true;
  }

  public clear(): void {
    this.boxes.length = 0;
    this.activeCount = 0;
    this.bvhNodeCount = 0;
    this.bvhDirty = false;
  }

  public get count(): number {
    return this.boxes.length;
  }

  private ensureCapacity(n: number): void {
    if (this.activeIndices.length < n) {
      const cap = Math.max(n, 32);
      this.activeIndices = new Int32Array(cap);
      this.boxCenterX = new Float64Array(cap);
      this.boxCenterY = new Float64Array(cap);
      this.boxCenterZ = new Float64Array(cap);
    }
    const maxNodes = Math.max(1, 2 * n);
    const neededFloats = maxNodes * BVH_FLOATS_PER_NODE;
    if (this.bvhNodes.length < neededFloats) {
      this.bvhNodes = new Float32Array(neededFloats);
    }
  }

  private rebuildBvh(): void {
    this.bvhDirty = false;
    const boxes = this.boxes;
    const total = boxes.length;
    if (total === 0) {
      this.activeCount = 0;
      this.bvhNodeCount = 0;
      return;
    }

    this.ensureCapacity(total);
    let act = 0;
    for (let i = 0; i < total; i++) {
      const b = boxes[i]!;
      if (!b.active) continue;
      this.activeIndices[act] = i;
      this.boxCenterX[i] = 0.5 * (b.minX + b.maxX);
      this.boxCenterY[i] = 0.5 * (b.minY + b.maxY);
      this.boxCenterZ[i] = 0.5 * (b.minZ + b.maxZ);
      act++;
    }
    this.activeCount = act;
    this.bvhNodeCount = 0;
    if (act === 0) {
      return;
    }

    this.bvhNodeCount = 1;
    this.buildNodeRecursive(0, 0, act, 0);
  }

  private buildNodeRecursive(nodeIdx: number, start: number, end: number, depth: number): void {
    const boxes = this.boxes;
    const indices = this.activeIndices;
    const nodes = this.bvhNodes;
    const base = nodeIdx * BVH_FLOATS_PER_NODE;
    const count = end - start;

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMinZ = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;
    let cMaxZ = -Infinity;

    for (let i = start; i < end; i++) {
      const bi = indices[i]!;
      const b = boxes[bi]!;
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.minZ < minZ) minZ = b.minZ;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
      if (b.maxZ > maxZ) maxZ = b.maxZ;

      const cx = this.boxCenterX[bi]!;
      const cy = this.boxCenterY[bi]!;
      const cz = this.boxCenterZ[bi]!;
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    // Pad f32 node AABBs conservatively so f64->f32 rounding never culls grazing rays.
    nodes[base] = minX - Math.max(BVH_F32_PAD, Math.abs(minX) * BVH_F32_PAD);
    nodes[base + 1] = minY - Math.max(BVH_F32_PAD, Math.abs(minY) * BVH_F32_PAD);
    nodes[base + 2] = minZ - Math.max(BVH_F32_PAD, Math.abs(minZ) * BVH_F32_PAD);
    nodes[base + 3] = maxX + Math.max(BVH_F32_PAD, Math.abs(maxX) * BVH_F32_PAD);
    nodes[base + 4] = maxY + Math.max(BVH_F32_PAD, Math.abs(maxY) * BVH_F32_PAD);
    nodes[base + 5] = maxZ + Math.max(BVH_F32_PAD, Math.abs(maxZ) * BVH_F32_PAD);

    if (count <= BVH_LEAF_MAX_BOXES || depth >= BVH_MAX_DEPTH) {
      nodes[base + 6] = start;
      nodes[base + 7] = count;
      return;
    }

    const extX = cMaxX - cMinX;
    const extY = cMaxY - cMinY;
    const extZ = cMaxZ - cMinZ;
    let axis = 0;
    let extent = extX;
    let cMin = cMinX;
    if (extY > extent) {
      axis = 1;
      extent = extY;
      cMin = cMinY;
    }
    if (extZ > extent) {
      axis = 2;
      extent = extZ;
      cMin = cMinZ;
    }

    let mid = (start + end) >> 1;
    if (extent > 1e-6 && depth < 20) {
      const centerArr =
        axis === 0 ? this.boxCenterX : axis === 1 ? this.boxCenterY : this.boxCenterZ;
      const binCounts = this.binCounts;
      const bMinX = this.binMinX;
      const bMinY = this.binMinY;
      const bMinZ = this.binMinZ;
      const bMaxX = this.binMaxX;
      const bMaxY = this.binMaxY;
      const bMaxZ = this.binMaxZ;

      binCounts.fill(0);
      bMinX.fill(Infinity);
      bMinY.fill(Infinity);
      bMinZ.fill(Infinity);
      bMaxX.fill(-Infinity);
      bMaxY.fill(-Infinity);
      bMaxZ.fill(-Infinity);

      const scale = BVH_SAH_BINS / extent;
      for (let i = start; i < end; i++) {
        const bi = indices[i]!;
        let bin = ((centerArr[bi]! - cMin) * scale) | 0;
        if (bin < 0) bin = 0;
        else if (bin >= BVH_SAH_BINS) bin = BVH_SAH_BINS - 1;
        binCounts[bin]!++;
        const b = boxes[bi]!;
        if (b.minX < bMinX[bin]!) bMinX[bin] = b.minX;
        if (b.minY < bMinY[bin]!) bMinY[bin] = b.minY;
        if (b.minZ < bMinZ[bin]!) bMinZ[bin] = b.minZ;
        if (b.maxX > bMaxX[bin]!) bMaxX[bin] = b.maxX;
        if (b.maxY > bMaxY[bin]!) bMaxY[bin] = b.maxY;
        if (b.maxZ > bMaxZ[bin]!) bMaxZ[bin] = b.maxZ;
      }

      // Suffix sweep from right to left across bins `7..1`
      let rCount = 0;
      let rMinX = Infinity;
      let rMinY = Infinity;
      let rMinZ = Infinity;
      let rMaxX = -Infinity;
      let rMaxY = -Infinity;
      let rMaxZ = -Infinity;
      for (let k = BVH_SAH_BINS - 1; k >= 1; k--) {
        rCount += binCounts[k]!;
        if (binCounts[k]! > 0) {
          if (bMinX[k]! < rMinX) rMinX = bMinX[k]!;
          if (bMinY[k]! < rMinY) rMinY = bMinY[k]!;
          if (bMinZ[k]! < rMinZ) rMinZ = bMinZ[k]!;
          if (bMaxX[k]! > rMaxX) rMaxX = bMaxX[k]!;
          if (bMaxY[k]! > rMaxY) rMaxY = bMaxY[k]!;
          if (bMaxZ[k]! > rMaxZ) rMaxZ = bMaxZ[k]!;
        }
        this.rightCounts[k - 1] = rCount;
        if (rCount > 0) {
          const sx = rMaxX - rMinX;
          const sy = rMaxY - rMinY;
          const sz = rMaxZ - rMinZ;
          this.rightArea[k - 1] = sx * sy + sy * sz + sz * sx;
        } else {
          this.rightArea[k - 1] = 0;
        }
      }

      // Prefix sweep across split planes `0..6`
      let lCount = 0;
      let lMinX = Infinity;
      let lMinY = Infinity;
      let lMinZ = Infinity;
      let lMaxX = -Infinity;
      let lMaxY = -Infinity;
      let lMaxZ = -Infinity;
      let bestSplit = -1;
      let bestCost = Infinity;
      for (let k = 0; k < BVH_SAH_BINS - 1; k++) {
        lCount += binCounts[k]!;
        if (binCounts[k]! > 0) {
          if (bMinX[k]! < lMinX) lMinX = bMinX[k]!;
          if (bMinY[k]! < lMinY) lMinY = bMinY[k]!;
          if (bMinZ[k]! < lMinZ) lMinZ = bMinZ[k]!;
          if (bMaxX[k]! > lMaxX) lMaxX = bMaxX[k]!;
          if (bMaxY[k]! > lMaxY) lMaxY = bMaxY[k]!;
          if (bMaxZ[k]! > lMaxZ) lMaxZ = bMaxZ[k]!;
        }
        const rc = this.rightCounts[k]!;
        if (lCount > 0 && rc > 0) {
          const sx = lMaxX - lMinX;
          const sy = lMaxY - lMinY;
          const sz = lMaxZ - lMinZ;
          const lArea = sx * sy + sy * sz + sz * sx;
          const cost = lCount * lArea + rc * this.rightArea[k]!;
          if (cost < bestCost) {
            bestCost = cost;
            bestSplit = k;
          }
        }
      }

      if (bestSplit >= 0) {
        let i = start;
        let j = end - 1;
        while (i <= j) {
          const bi = indices[i]!;
          let bin = ((centerArr[bi]! - cMin) * scale) | 0;
          if (bin < 0) bin = 0;
          else if (bin >= BVH_SAH_BINS) bin = BVH_SAH_BINS - 1;
          if (bin <= bestSplit) {
            i++;
          } else {
            const tmp = indices[i]!;
            indices[i] = indices[j]!;
            indices[j] = tmp;
            j--;
          }
        }
        if (i > start && i < end) {
          mid = i;
        }
      }
    }

    const leftIdx = this.bvhNodeCount++;
    const rightIdx = this.bvhNodeCount++;
    nodes[base + 6] = leftIdx;
    nodes[base + 7] = -rightIdx;

    this.buildNodeRecursive(leftIdx, start, mid, depth + 1);
    this.buildNodeRecursive(rightIdx, mid, end, depth + 1);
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
    if (this.bvhDirty) {
      this.rebuildBvh();
    }
    this.lastQueryTests = 0;
    if (this.activeCount === 0 || this.bvhNodeCount === 0) {
      return false;
    }

    const hasInvX = Math.abs(dx) >= 1e-8;
    const invX = hasInvX ? 1 / dx : 0;
    const hasInvY = Math.abs(dy) >= 1e-8;
    const invY = hasInvY ? 1 / dy : 0;
    const hasInvZ = Math.abs(dz) >= 1e-8;
    const invZ = hasInvZ ? 1 / dz : 0;

    const nodes = this.bvhNodes;
    const boxes = this.boxes;
    const activeIndices = this.activeIndices;
    const pair = this.hitPair;
    const stack = this.traversalStack;
    const tMinStack = this.traversalTMinStack;

    this.lastQueryTests++;
    const rootT = testNodeAabbTMin(
      nodes,
      0,
      ox,
      oy,
      oz,
      hasInvX,
      invX,
      hasInvY,
      invY,
      hasInvZ,
      invZ,
      maxDist,
    );
    if (!(rootT <= maxDist)) {
      return false;
    }

    let found = false;
    let bestToi = Infinity;
    let sp = 0;
    stack[0] = 0;
    tMinStack[0] = rootT;
    sp = 1;

    while (sp > 0) {
      sp--;
      const nodeIdx = stack[sp]!;
      const nodeT = tMinStack[sp]!;
      if (found ? nodeT >= bestToi : nodeT > maxDist) {
        continue;
      }

      const base = nodeIdx << 3;
      const tag = nodes[base + 7]!;
      if (tag > 0) {
        const first = nodes[base + 6]! | 0;
        const cnt = tag | 0;
        for (let k = 0; k < cnt; k++) {
          const b = boxes[activeIndices[first + k]!]!;
          this.lastQueryTests++;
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
      } else {
        const left = nodes[base + 6]! | 0;
        const right = -tag | 0;
        const limit = found ? bestToi : maxDist;

        this.lastQueryTests += 2;
        const tL = testNodeAabbTMin(
          nodes,
          left << 3,
          ox,
          oy,
          oz,
          hasInvX,
          invX,
          hasInvY,
          invY,
          hasInvZ,
          invZ,
          limit,
        );
        const tR = testNodeAabbTMin(
          nodes,
          right << 3,
          ox,
          oy,
          oz,
          hasInvX,
          invX,
          hasInvY,
          invY,
          hasInvZ,
          invZ,
          limit,
        );

        const hitL = found ? tL < bestToi : tL <= maxDist;
        const hitR = found ? tR < bestToi : tR <= maxDist;

        if (hitL && hitR) {
          if (tL <= tR) {
            stack[sp] = right;
            tMinStack[sp] = tR;
            sp++;
            stack[sp] = left;
            tMinStack[sp] = tL;
            sp++;
          } else {
            stack[sp] = left;
            tMinStack[sp] = tL;
            sp++;
            stack[sp] = right;
            tMinStack[sp] = tR;
            sp++;
          }
        } else if (hitL) {
          stack[sp] = left;
          tMinStack[sp] = tL;
          sp++;
        } else if (hitR) {
          stack[sp] = right;
          tMinStack[sp] = tR;
          sp++;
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
