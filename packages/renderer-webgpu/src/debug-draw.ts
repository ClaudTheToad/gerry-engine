import * as THREE from 'three';
import {
  AI_ABI_VERSION,
  AI_DEBUG_MAGIC,
  DEBUG_DRAW_BUFFER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTES,
  DEBUG_DRAW_MAX_PRIMITIVES,
  DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTES,
  DEBUG_MASK_ALL,
  DebugPrimitiveKind,
} from '@gerry-engine/abi';

const CIRCLE_SEGMENTS = 16;
const SPHERE_SEGMENTS = 8;

const CIRCLE_COS = new Float32Array(CIRCLE_SEGMENTS + 1);
const CIRCLE_SIN = new Float32Array(CIRCLE_SEGMENTS + 1);
for (let i = 0; i <= CIRCLE_SEGMENTS; i++) {
  const a = (i / CIRCLE_SEGMENTS) * Math.PI * 2;
  CIRCLE_COS[i] = Math.cos(a);
  CIRCLE_SIN[i] = Math.sin(a);
}

const SPHERE_COS = new Float32Array(SPHERE_SEGMENTS + 1);
const SPHERE_SIN = new Float32Array(SPHERE_SEGMENTS + 1);
for (let i = 0; i <= SPHERE_SEGMENTS; i++) {
  const a = (i / SPHERE_SEGMENTS) * Math.PI * 2;
  SPHERE_COS[i] = Math.cos(a);
  SPHERE_SIN[i] = Math.sin(a);
}

/** Max vertices pre-allocated once: fits 4096 AABBs (24 verts) / Lines (2 verts) / Arrows / Points, ~2048 Spheres. */
export const DEBUG_DRAW_MAX_VERTICES = DEBUG_DRAW_MAX_PRIMITIVES * 24;

export interface DebugDrawSyncStats {
  tick: number;
  frameEpoch: number;
  capacity: number;
  rawCount: number;
  renderedPrimitives: number;
  dropped: number;
  vertexCount: number;
  truncatedPrimitives: number;
}

/**
 * Single-draw-call pre-allocated wireframe overlay reading `DebugDrawBuffer`
 * directly from Wasm linear memory (`SimFeatureId.DebugDraw`) with zero steady-state allocations.
 */
export class DebugDrawOverlay {
  private readonly lineSegments: THREE.LineSegments<
    THREE.BufferGeometry,
    THREE.LineBasicMaterial
  >;
  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.LineBasicMaterial;
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly positionAttr: THREE.BufferAttribute;
  private readonly colorAttr: THREE.BufferAttribute;

  private cachedBuffer: ArrayBufferLike | null = null;
  private cachedDv: DataView | null = null;
  private visible = false;
  private categoryMask: number = DEBUG_MASK_ALL;
  private vertexCursor = 0;
  private lastVertexCount = 0;

  private readonly stats: DebugDrawSyncStats = {
    tick: 0,
    frameEpoch: 0,
    capacity: 0,
    rawCount: 0,
    renderedPrimitives: 0,
    dropped: 0,
    vertexCount: 0,
    truncatedPrimitives: 0,
  };

  constructor(maxVertices = DEBUG_DRAW_MAX_VERTICES) {
    const safeMaxVerts = Math.max(48, maxVertices | 0);
    this.positions = new Float32Array(safeMaxVerts * 3);
    this.colors = new Float32Array(safeMaxVerts * 3);

    this.geometry = new THREE.BufferGeometry();
    // Use `THREE.BufferAttribute` directly so Three.js aliases `this.positions`/`this.colors`
    // in place instead of cloning into a detached backing TypedArray.
    this.positionAttr = new THREE.BufferAttribute(this.positions, 3);
    this.colorAttr = new THREE.BufferAttribute(this.colors, 3);
    this.positionAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry.setAttribute('position', this.positionAttr);
    this.geometry.setAttribute('color', this.colorAttr);
    this.geometry.setDrawRange(0, 0);

    this.material = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      depthTest: true,
    });

    this.lineSegments = new THREE.LineSegments(this.geometry, this.material);
    this.lineSegments.name = 'AiDebugDrawLines';
    this.lineSegments.visible = false;
    this.lineSegments.frustumCulled = false;
    this.lineSegments.renderOrder = 14;
  }

  public get object3d(): THREE.LineSegments {
    return this.lineSegments;
  }

  public get maxVertices(): number {
    return (this.positions.length / 3) | 0;
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    this.lineSegments.visible = visible && this.lastVertexCount > 0;
  }

  public getCategoryMask(): number {
    return this.categoryMask;
  }

  public setCategoryMask(mask: number): void {
    this.categoryMask = mask >>> 0;
  }

  public getLastStats(): Readonly<DebugDrawSyncStats> {
    return this.stats;
  }

  private getDataView(rawBuf: ArrayBufferLike): DataView {
    if (this.cachedBuffer !== rawBuf || !this.cachedDv) {
      this.cachedBuffer = rawBuf;
      this.cachedDv = new DataView(rawBuf);
    }
    return this.cachedDv;
  }

  private pushSegment(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    r: number,
    g: number,
    b: number,
  ): boolean {
    const idx = this.vertexCursor;
    if (idx + 2 > this.maxVertices) {
      return false;
    }
    const base = idx * 3;
    const pos = this.positions;
    const col = this.colors;
    pos[base] = ax;
    pos[base + 1] = ay;
    pos[base + 2] = az;
    pos[base + 3] = bx;
    pos[base + 4] = by;
    pos[base + 5] = bz;

    col[base] = r;
    col[base + 1] = g;
    col[base + 2] = b;
    col[base + 3] = r;
    col[base + 4] = g;
    col[base + 5] = b;

    this.vertexCursor = idx + 2;
    return true;
  }

  private pushAabb(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    r: number,
    g: number,
    b: number,
  ): boolean {
    if (this.vertexCursor + 24 > this.maxVertices) {
      return false;
    }
    // Bottom rectangle (minY)
    this.pushSegment(minX, minY, minZ, maxX, minY, minZ, r, g, b);
    this.pushSegment(maxX, minY, minZ, maxX, minY, maxZ, r, g, b);
    this.pushSegment(maxX, minY, maxZ, minX, minY, maxZ, r, g, b);
    this.pushSegment(minX, minY, maxZ, minX, minY, minZ, r, g, b);
    // Top rectangle (maxY)
    this.pushSegment(minX, maxY, minZ, maxX, maxY, minZ, r, g, b);
    this.pushSegment(maxX, maxY, minZ, maxX, maxY, maxZ, r, g, b);
    this.pushSegment(maxX, maxY, maxZ, minX, maxY, maxZ, r, g, b);
    this.pushSegment(minX, maxY, maxZ, minX, maxY, minZ, r, g, b);
    // Vertical pillars
    this.pushSegment(minX, minY, minZ, minX, maxY, minZ, r, g, b);
    this.pushSegment(maxX, minY, minZ, maxX, maxY, minZ, r, g, b);
    this.pushSegment(maxX, minY, maxZ, maxX, maxY, maxZ, r, g, b);
    this.pushSegment(minX, minY, maxZ, minX, maxY, maxZ, r, g, b);
    return true;
  }

  private pushCircleXz(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    r: number,
    g: number,
    b: number,
  ): boolean {
    if (this.vertexCursor + CIRCLE_SEGMENTS * 2 > this.maxVertices) {
      return false;
    }
    for (let i = 0; i < CIRCLE_SEGMENTS; i++) {
      const c0 = CIRCLE_COS[i]!;
      const s0 = CIRCLE_SIN[i]!;
      const c1 = CIRCLE_COS[i + 1]!;
      const s1 = CIRCLE_SIN[i + 1]!;
      this.pushSegment(
        cx + c0 * radius,
        cy,
        cz + s0 * radius,
        cx + c1 * radius,
        cy,
        cz + s1 * radius,
        r,
        g,
        b,
      );
    }
    return true;
  }

  private pushCircleXy(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    r: number,
    g: number,
    b: number,
  ): boolean {
    if (this.vertexCursor + CIRCLE_SEGMENTS * 2 > this.maxVertices) {
      return false;
    }
    for (let i = 0; i < CIRCLE_SEGMENTS; i++) {
      const c0 = CIRCLE_COS[i]!;
      const s0 = CIRCLE_SIN[i]!;
      const c1 = CIRCLE_COS[i + 1]!;
      const s1 = CIRCLE_SIN[i + 1]!;
      this.pushSegment(
        cx + c0 * radius,
        cy + s0 * radius,
        cz,
        cx + c1 * radius,
        cy + s1 * radius,
        cz,
        r,
        g,
        b,
      );
    }
    return true;
  }

  private pushSphere(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    r: number,
    g: number,
    b: number,
  ): boolean {
    if (this.vertexCursor + SPHERE_SEGMENTS * 6 > this.maxVertices) {
      return false;
    }
    for (let i = 0; i < SPHERE_SEGMENTS; i++) {
      const c0 = SPHERE_COS[i]! * radius;
      const s0 = SPHERE_SIN[i]! * radius;
      const c1 = SPHERE_COS[i + 1]! * radius;
      const s1 = SPHERE_SIN[i + 1]! * radius;
      // XZ ring
      this.pushSegment(cx + c0, cy, cz + s0, cx + c1, cy, cz + s1, r, g, b);
      // XY ring
      this.pushSegment(cx + c0, cy + s0, cz, cx + c1, cy + s1, cz, r, g, b);
      // YZ ring
      this.pushSegment(cx, cy + c0, cz + s0, cx, cy + c1, cz + s1, r, g, b);
    }
    return true;
  }

  private pushArrow(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    r: number,
    g: number,
    b: number,
    is2d = false,
  ): boolean {
    if (this.vertexCursor + 6 > this.maxVertices) {
      return false;
    }
    this.pushSegment(ax, ay, az, bx, by, bz, r, g, b);
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len > 1e-4) {
      const invLen = 1 / len;
      const ux = dx * invLen;
      const uy = dy * invLen;
      const uz = dz * invLen;
      const headLen = Math.min(len * 0.35, 0.4);
      const wing = headLen * 0.5;
      // Perpendicular vector orthogonal to shaft (XY plane for 2D, XZ plane for 3D)
      let px: number;
      let py: number;
      let pz: number;
      if (is2d) {
        px = -uy;
        py = ux;
        pz = 0;
        const pLenSq = px * px + py * py;
        if (pLenSq < 1e-4) {
          px = 0;
          py = 1;
          pz = 0;
        } else {
          const pInv = 1 / Math.sqrt(pLenSq);
          px *= pInv;
          py *= pInv;
        }
      } else {
        px = -uz;
        py = 0;
        pz = ux;
        const pLenSq = px * px + pz * pz;
        if (pLenSq < 1e-4) {
          px = 1;
          py = 0;
          pz = 0;
        } else {
          const pInv = 1 / Math.sqrt(pLenSq);
          px *= pInv;
          pz *= pInv;
        }
      }
      const baseX = bx - ux * headLen;
      const baseY = by - uy * headLen;
      const baseZ = bz - uz * headLen;
      this.pushSegment(
        bx,
        by,
        bz,
        baseX + px * wing,
        baseY + py * wing,
        baseZ + pz * wing,
        r,
        g,
        b,
      );
      this.pushSegment(
        bx,
        by,
        bz,
        baseX - px * wing,
        baseY - py * wing,
        baseZ - pz * wing,
        r,
        g,
        b,
      );
    }
    return true;
  }

  private pushPoint(
    cx: number,
    cy: number,
    cz: number,
    halfSize: number,
    r: number,
    g: number,
    b: number,
  ): boolean {
    if (this.vertexCursor + 6 > this.maxVertices) {
      return false;
    }
    const h = halfSize > 0 ? halfSize : 0.15;
    this.pushSegment(cx - h, cy, cz, cx + h, cy, cz, r, g, b);
    this.pushSegment(cx, cy - h, cz, cx, cy + h, cz, r, g, b);
    this.pushSegment(cx, cy, cz - h, cx, cy, cz + h, r, g, b);
    return true;
  }

  /**
   * Reads `DebugDrawBuffer` directly from Wasm linear memory without steady-state allocations,
   * filters primitives by `categoryMask`, and updates `LineSegments` `setDrawRange` (1 draw call).
   */
  public updateFromWasm(
    wasmMemory: WebAssembly.Memory,
    debugDrawByteOffset: number,
    categoryMaskOverride?: number,
    dim: 2 | 3 = 3,
  ): Readonly<DebugDrawSyncStats> {
    const rawBuf = wasmMemory.buffer;
    if (debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTES > rawBuf.byteLength) {
      throw new RangeError('DebugDrawBuffer header exceeds Wasm memory bounds');
    }

    const dv = this.getDataView(rawBuf);
    const magic = dv.getUint32(
      debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic,
      true,
    );
    if (magic !== AI_DEBUG_MAGIC) {
      throw new Error(
        `Invalid DebugDrawBuffer magic: expected 0x${AI_DEBUG_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }

    const version = dv.getUint32(
      debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version,
      true,
    );
    if (version !== AI_ABI_VERSION) {
      throw new Error(
        `DebugDrawBuffer ABI version mismatch: expected 0x${AI_ABI_VERSION.toString(16)}, got 0x${version.toString(16)}`,
      );
    }

    const rawCapacity = dv.getUint32(
      debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.capacity,
      true,
    );
    const rawCount = dv.getUint32(
      debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.count,
      true,
    );
    const dropped = dv.getUint32(
      debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.dropped,
      true,
    );
    const frameEpoch = dv.getUint32(
      debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.frameEpoch,
      true,
    );
    const tick = dv.getUint32(
      debugDrawByteOffset + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.tick,
      true,
    );

    const capacity = Math.min(
      rawCapacity > 0 ? rawCapacity : DEBUG_DRAW_MAX_PRIMITIVES,
      DEBUG_DRAW_MAX_PRIMITIVES,
    );
    const primCount = Math.min(rawCount, capacity);
    const primsBase = debugDrawByteOffset + DEBUG_DRAW_BUFFER_BYTE_OFFSETS.prims;

    if (primsBase + primCount * DEBUG_DRAW_PRIMITIVE_BYTES > rawBuf.byteLength) {
      throw new RangeError('DebugDrawBuffer primitives exceed Wasm memory bounds');
    }

    const is2d = dim === 2;
    const activeMask = (categoryMaskOverride ?? this.categoryMask) >>> 0;
    this.vertexCursor = 0;
    let renderedPrimitives = 0;
    let truncatedPrimitives = 0;

    if (activeMask !== 0 && primCount > 0) {
      for (let i = 0; i < primCount; i++) {
        const off = primsBase + i * DEBUG_DRAW_PRIMITIVE_BYTES;
        const kind = dv.getUint8(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.kind);
        if (kind === DebugPrimitiveKind.None) continue;

        const category = dv.getUint16(
          off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.category,
          true,
        );
        const catBit = category < 16 ? (1 << category) >>> 0 : category >>> 0;
        if ((catBit & activeMask) === 0) continue;

        const rgba8 = dv.getUint32(
          off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.colorRgba8,
          true,
        );
        const r = (rgba8 & 0xff) / 255;
        const g = ((rgba8 >>> 8) & 0xff) / 255;
        const b = ((rgba8 >>> 16) & 0xff) / 255;

        const p0Off = off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0;
        const p1Off = off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1;
        const p0x = dv.getFloat32(p0Off, true);
        const p0y = dv.getFloat32(p0Off + 4, true);
        const p0z = dv.getFloat32(p0Off + 8, true);
        const p1x = dv.getFloat32(p1Off, true);
        const p1y = dv.getFloat32(p1Off + 4, true);
        const p1z = dv.getFloat32(p1Off + 8, true);

        let ok = true;
        switch (kind) {
          case DebugPrimitiveKind.Line:
            ok = this.pushSegment(p0x, p0y, p0z, p1x, p1y, p1z, r, g, b);
            break;
          case DebugPrimitiveKind.Sphere:
            ok = this.pushSphere(p0x, p0y, p0z, Math.max(0.01, p1x), r, g, b);
            break;
          case DebugPrimitiveKind.Aabb:
            ok = this.pushAabb(p0x, p0y, p0z, p1x, p1y, p1z, r, g, b);
            break;
          case DebugPrimitiveKind.Arrow:
            ok = this.pushArrow(p0x, p0y, p0z, p1x, p1y, p1z, r, g, b, is2d);
            break;
          case DebugPrimitiveKind.Point:
            ok = this.pushPoint(p0x, p0y, p0z, p1x, r, g, b);
            break;
          case DebugPrimitiveKind.Circle:
            ok = is2d
              ? this.pushCircleXy(p0x, p0y, p0z, Math.max(0.01, p1x), r, g, b)
              : this.pushCircleXz(p0x, p0y, p0z, Math.max(0.01, p1x), r, g, b);
            break;
          default:
            continue;
        }

        if (!ok) {
          truncatedPrimitives = primCount - i;
          break;
        }
        renderedPrimitives++;
      }
    }

    const vertexCount = this.vertexCursor;
    if (vertexCount > 0 || this.lastVertexCount > 0) {
      if (vertexCount > 0) {
        this.positionAttr.clearUpdateRanges();
        this.positionAttr.addUpdateRange(0, vertexCount * 3);
        this.positionAttr.needsUpdate = true;

        this.colorAttr.clearUpdateRanges();
        this.colorAttr.addUpdateRange(0, vertexCount * 3);
        this.colorAttr.needsUpdate = true;
      }
      this.geometry.setDrawRange(0, vertexCount);
    }
    this.lastVertexCount = vertexCount;
    this.lineSegments.visible = this.visible && vertexCount > 0;

    this.stats.tick = tick;
    this.stats.frameEpoch = frameEpoch;
    this.stats.capacity = capacity;
    this.stats.rawCount = rawCount;
    this.stats.renderedPrimitives = renderedPrimitives;
    this.stats.dropped = dropped;
    this.stats.vertexCount = vertexCount;
    this.stats.truncatedPrimitives = truncatedPrimitives;

    return this.stats;
  }

  public dispose(): void {
    this.lineSegments.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
    this.cachedBuffer = null;
    this.cachedDv = null;
  }
}
