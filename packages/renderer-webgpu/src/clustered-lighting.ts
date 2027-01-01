import * as THREE from 'three';
import {
  LightingNode,
  NodeMaterial,
  StorageBufferAttribute,
  type ComputeNode,
  type MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
  type StorageBufferNode,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  bitAnd,
  bitOr,
  cameraViewMatrix,
  clamp,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  globalId,
  int,
  ivec2,
  length,
  log,
  mat4,
  materialColor,
  materialMetalness,
  materialNormal,
  materialRoughness,
  max,
  min,
  mix,
  normalViewGeometry,
  normalWorld,
  normalize,
  positionView,
  positionWorld,
  screenCoordinate,
  select,
  shiftLeft,
  shiftRight,
  smoothstep,
  step,
  storage,
  struct,
  texture,
  textureLoad,
  uint,
  uniform,
  uniformArray,
  uvec4,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { QualityPreset, ShadowAtlasRect, ShadowAtlasResolution } from './types.js';

export const CLUSTER_MAX_LIGHTS = 256 as const;
export const CLUSTER_MAX_DECALS = 256 as const;
export const CLUSTER_MAX_SHADOWED_LIGHTS = 16 as const;
export const SHADOW_ATLAS_SIZE = 2048 as const;
export const CLUSTER_SHADOW_MATRIX_VEC4_STRIDE = 4 as const;
export const CLUSTER_SHADOW_MATRIX_BUFFER_BYTES =
  CLUSTER_MAX_SHADOWED_LIGHTS * CLUSTER_SHADOW_MATRIX_VEC4_STRIDE * 16; // 1,024 B
export const CLUSTER_SHADOW_RECT_BUFFER_BYTES = CLUSTER_MAX_SHADOWED_LIGHTS * 16; // 256 B
export const CLUSTER_Z_BINS = 256 as const;
export const CLUSTER_Z_NEAR = 0.1 as const;
export const CLUSTER_Z_MAX = 120.0 as const;
export const CLUSTER_MAX_TILES = 576 as const; // 32 x 18 tiles @ 64x64 px (or <= 576 @ 128x128 px for 4K)
export const CLUSTER_WORDS_PER_TILE = 8 as const; // 256 bits / 32 = 8 u32s per plane (2 x uvec4)

// Exact 70 KiB GPU buffer layout (12 KiB + 20 KiB + 2 KiB + 36 KiB = 71,680 B)
export const CLUSTER_LIGHT_VEC4_STRIDE = 3 as const; // 48 B per light
export const CLUSTER_DECAL_VEC4_STRIDE = 5 as const; // 80 B per decal
export const CLUSTER_LIGHT_BUFFER_BYTES = CLUSTER_MAX_LIGHTS * CLUSTER_LIGHT_VEC4_STRIDE * 16; // 12,288 B
export const CLUSTER_DECAL_BUFFER_BYTES = CLUSTER_MAX_DECALS * CLUSTER_DECAL_VEC4_STRIDE * 16; // 20,480 B
export const CLUSTER_ZBIN_UBO_VEC4_COUNT = CLUSTER_Z_BINS / 2; // 128 uvec4 = 512 u32
export const CLUSTER_ZBIN_BUFFER_BYTES = CLUSTER_Z_BINS * 2 * 4; // 2,048 B
export const CLUSTER_TILE_VEC4_STRIDE = 4 as const; // 2 uvec4 lights + 2 uvec4 decals = 64 B / tile
export const CLUSTER_TILE_BITMASK_BUFFER_BYTES =
  CLUSTER_MAX_TILES * CLUSTER_TILE_VEC4_STRIDE * 16; // 36,864 B
export const CLUSTER_TOTAL_BUFFER_BYTES =
  CLUSTER_LIGHT_BUFFER_BYTES +
  CLUSTER_DECAL_BUFFER_BYTES +
  CLUSTER_ZBIN_BUFFER_BYTES +
  CLUSTER_TILE_BITMASK_BUFFER_BYTES; // 71,680 B (70 KiB)

export const CLUSTER_EMPTY_ZBIN_WORD = 0x0000_ffff as const;

export const CLUSTER_PRESET_LIMITS: Record<
  QualityPreset,
  { readonly maxLights: number; readonly maxDecals: number }
> = {
  'high-60hz': { maxLights: 256, maxDecals: 256 },
  'competitive-120hz': { maxLights: 128, maxDecals: 128 },
  'mobile-balanced': { maxLights: 64, maxDecals: 64 },
};

export type DynamicLightType = 'point' | 'spot';

export interface DynamicLightDesc {
  readonly type: DynamicLightType;
  readonly position: readonly [number, number, number];
  readonly color: number | readonly [number, number, number];
  readonly intensity: number;
  readonly radius: number;
  readonly direction?: readonly [number, number, number];
  readonly angle?: number;
  readonly penumbra?: number;
  readonly innerCos?: number;
  readonly outerCos?: number;
  readonly castShadow?: boolean;
  readonly shadowResolution?: ShadowAtlasResolution;
  /** LightShadow-compatible depth bias (default `-0.0005`). */
  readonly shadowBias?: number;
  /** World-space normal offset bias in meters (default `0.02`). */
  readonly shadowNormalBias?: number;
}

export interface ShadowAtlasAllocRequest {
  readonly lightIndex: number;
  readonly resolution?: ShadowAtlasResolution;
}

const SHADOW_ATLAS_CELL_SIZE = 256 as const;

const DecalEvalStruct = struct(
  {
    albedoRgbAlpha: 'vec4',
    roughMetalWeight: 'vec3',
    worldGradXyz: 'vec3',
  },
  'ClusteredDecalEval',
);

function normalizeShadowResolution(
  res: number | undefined,
  maxRes: number,
): ShadowAtlasResolution {
  const raw = res === 256 || res === 512 || res === 1024 ? res : 512;
  const clamped = Math.min(raw, maxRes);
  if (clamped >= 1024) return 1024;
  if (clamped >= 512) return 512;
  return 256;
}

/**
 * Packs up to `maxSlots` (`<= 16`) shadow tile requests (`256 | 512 | 1024`) into aligned,
 * strictly non-overlapping `[u0, v0, uvScale]` tiles inside a `2048×2048` shadow atlas.
 */
export function allocateShadowAtlasRects(
  requests: readonly ShadowAtlasAllocRequest[],
  atlasSize: number = SHADOW_ATLAS_SIZE,
  maxSlots: number = CLUSTER_MAX_SHADOWED_LIGHTS,
): ShadowAtlasRect[] {
  if (requests.length === 0 || maxSlots <= 0) return [];
  const safeAtlas = Math.max(SHADOW_ATLAS_CELL_SIZE, Math.floor(atlasSize));
  const gridDim = Math.max(1, Math.floor(safeAtlas / SHADOW_ATLAS_CELL_SIZE));
  const occupied = new Uint8Array(gridDim * gridDim);

  const sorted = requests.map((req) => ({
    lightIndex: req.lightIndex,
    resolution: normalizeShadowResolution(req.resolution, safeAtlas),
  }));
  sorted.sort((a, b) => b.resolution - a.resolution || a.lightIndex - b.lightIndex);

  const allocated: ShadowAtlasRect[] = [];
  for (let i = 0; i < sorted.length && allocated.length < maxSlots; i++) {
    const req = sorted[i]!;
    let placed = false;

    for (
      let res: number = req.resolution;
      res >= SHADOW_ATLAS_CELL_SIZE && !placed;
      res = res >>> 1
    ) {
      const cellsSpan = Math.max(1, Math.floor(res / SHADOW_ATLAS_CELL_SIZE));
      if (cellsSpan > gridDim) continue;

      for (let cy = 0; cy <= gridDim - cellsSpan && !placed; cy += cellsSpan) {
        for (let cx = 0; cx <= gridDim - cellsSpan && !placed; cx += cellsSpan) {
          let free = true;
          for (let dy = 0; dy < cellsSpan && free; dy++) {
            const rowBase = (cy + dy) * gridDim + cx;
            for (let dx = 0; dx < cellsSpan; dx++) {
              if (occupied[rowBase + dx] !== 0) {
                free = false;
                break;
              }
            }
          }
          if (!free) continue;

          for (let dy = 0; dy < cellsSpan; dy++) {
            const rowBase = (cy + dy) * gridDim + cx;
            for (let dx = 0; dx < cellsSpan; dx++) {
              occupied[rowBase + dx] = 1;
            }
          }

          const px = cx * SHADOW_ATLAS_CELL_SIZE;
          const py = cy * SHADOW_ATLAS_CELL_SIZE;
          const actualRes = (cellsSpan * SHADOW_ATLAS_CELL_SIZE) as ShadowAtlasResolution;
          allocated.push({
            lightIndex: req.lightIndex,
            slot: allocated.length,
            resolution: actualRes,
            px,
            py,
            u0: px / safeAtlas,
            v0: py / safeAtlas,
            uvScale: actualRes / safeAtlas,
          });
          placed = true;
        }
      }
    }
  }

  return allocated;
}

export interface ProjectedDecalDesc {
  readonly position: readonly [number, number, number];
  readonly rotationQuat?: readonly [number, number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly atlasRect?: readonly [number, number, number, number];
  readonly tint?: number | readonly [number, number, number];
  readonly opacity?: number;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly normalStrength?: number;
  readonly blendAlbedo?: boolean;
  readonly blendNormal?: boolean;
  readonly blendOrm?: boolean;
}

export interface DecalAtlasConfig {
  readonly albedoMap: THREE.Texture;
  readonly normalMap?: THREE.Texture | null;
  readonly ormMap?: THREE.Texture | null;
}

export interface ClusterTileGrid {
  readonly width: number;
  readonly height: number;
  readonly tileSize: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tileCount: number;
}

export interface ClusterSortableBounds {
  readonly minZ: number;
  readonly maxZ: number;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function namedUintLoop<TName extends string>(
  param: {
    name: TName;
    start: Node<'uint'>;
    end: Node<'uint'>;
    type: 'uint';
    condition: '<' | '<=';
  },
  fn: (inputs: Record<TName, Node<'uint'>>) => void,
): void {
  (Loop as unknown as (p: unknown, cb: unknown) => void)(param, fn);
}

/**
 * Selects clustered screen tile size (`64×64` up to 1080p, `128×128` at 4K, etc.)
 * so active tile count never exceeds `CLUSTER_MAX_TILES = 576`.
 */
export function computeClusterTileGrid(width: number, height: number): ClusterTileGrid {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  let tileSize = 64;
  while (
    Math.ceil(safeW / tileSize) * Math.ceil(safeH / tileSize) > CLUSTER_MAX_TILES &&
    tileSize < 1024
  ) {
    tileSize *= 2;
  }
  const tilesX = Math.max(1, Math.ceil(safeW / tileSize));
  const tilesY = Math.max(1, Math.ceil(safeH / tileSize));
  return {
    width: safeW,
    height: safeH,
    tileSize,
    tilesX,
    tilesY,
    tileCount: Math.min(CLUSTER_MAX_TILES, tilesX * tilesY),
  };
}

/**
 * Maps positive view-space depth (`-positionView.z`) onto one of 256 logarithmic Z bins over `[zNear, zMax]`.
 */
export function zToClusterBin(
  viewDepth: number,
  zNear: number = CLUSTER_Z_NEAR,
  zMax: number = CLUSTER_Z_MAX,
): number {
  const safeNear = Math.max(1e-4, zNear);
  const safeMax = Math.max(safeNear + 1e-3, zMax);
  const clamped = Math.max(safeNear, Math.min(safeMax, viewDepth));
  const ratio = Math.log(clamped / safeNear) / Math.log(safeMax / safeNear);
  const bin = Math.floor(ratio * CLUSTER_Z_BINS);
  return Math.max(0, Math.min(CLUSTER_Z_BINS - 1, bin));
}

/** Returns view-depth `[zMin, zMax]` interval spanned by Z-bin `bin ∈ [0..255]`. */
export function clusterBinRangeZ(
  bin: number,
  zNear: number = CLUSTER_Z_NEAR,
  zMax: number = CLUSTER_Z_MAX,
): [number, number] {
  const safeNear = Math.max(1e-4, zNear);
  const safeMax = Math.max(safeNear + 1e-3, zMax);
  const b = Math.max(0, Math.min(CLUSTER_Z_BINS - 1, Math.floor(bin)));
  const invBins = 1 / CLUSTER_Z_BINS;
  const z0 = safeNear * Math.pow(safeMax / safeNear, b * invBins);
  const z1 = safeNear * Math.pow(safeMax / safeNear, (b + 1) * invBins);
  return [z0, z1];
}

/** Packs two 12-bit unsigned ints (`0..4095`) into an exact 24-bit integer represented cleanly in `f32`. */
export function packUint12PairToF32(hi12: number, lo12: number): number {
  const hi = Math.max(0, Math.min(4095, Math.round(hi12)));
  const lo = Math.max(0, Math.min(4095, Math.round(lo12)));
  return hi * 4096 + lo;
}

/** Packs normalized `[r, g, b, a]` into 6-6-6-6 (24-bit) integer representable with zero loss in `f32`. */
export function packRgba6ToF32(r: number, g: number, b: number, a: number): number {
  const rq = Math.max(0, Math.min(63, Math.round(clamp01(r) * 63)));
  const gq = Math.max(0, Math.min(63, Math.round(clamp01(g) * 63)));
  const bq = Math.max(0, Math.min(63, Math.round(clamp01(b) * 63)));
  const aq = Math.max(0, Math.min(63, Math.round(clamp01(a) * 63)));
  return rq * 262144 + gq * 4096 + bq * 64 + aq;
}

/** Packs `(roughness8, metalness8, flags8)` into an exact 24-bit integer inside `f32`. */
export function packParams888ToF32(roughness: number, metalness: number, flags: number): number {
  const r8 = Math.max(0, Math.min(255, Math.round(clamp01(roughness) * 255)));
  const m8 = Math.max(0, Math.min(255, Math.round(clamp01(metalness) * 255)));
  const f8 = flags & 0xff;
  return r8 * 65536 + m8 * 256 + f8;
}

/** Packs inclusive `[minIdx, maxIdx]` item range into one `u32` (low 16 = min, high 16 = max). */
export function packZBinRange(minIdx: number, maxIdx: number): number {
  if (minIdx > maxIdx || maxIdx < 0) return CLUSTER_EMPTY_ZBIN_WORD;
  return (((maxIdx & 0xffff) << 16) | (minIdx & 0xffff)) >>> 0;
}

export function unpackZBinRange(word: number, out: [number, number] = [0, -1]): [number, number] {
  const lo = word & 0xffff;
  const hi = (word >>> 16) & 0xffff;
  if (lo > hi) {
    out[0] = 0;
    out[1] = -1;
  } else {
    out[0] = lo;
    out[1] = hi;
  }
  return out;
}

/**
 * Computes packed Z-bin `[minIdx, maxIdx]` spans for items already sorted by `minZ` ascending.
 * `outWords` stores interleaved pairs `[lightRangeWord, decalRangeWord]` for `ZBinBuffer` (`uvec4[128]`).
 */
export function computeZBinRanges(
  bounds: readonly ClusterSortableBounds[],
  count: number,
  outWords: Uint32Array,
  laneOffset: 0 | 1,
  zNear: number = CLUSTER_Z_NEAR,
  zMax: number = CLUSTER_Z_MAX,
): void {
  const safeNear = Math.max(1e-4, zNear);
  const safeMax = Math.max(safeNear + 1e-3, zMax);
  const clampedCount = Math.max(0, Math.min(CLUSTER_MAX_LIGHTS, count));
  const invBins = 1 / CLUSTER_Z_BINS;
  const ratioMax = safeMax / safeNear;

  for (let b = 0; b < CLUSTER_Z_BINS; b++) {
    const z0 = safeNear * Math.pow(ratioMax, b * invBins);
    const z1 = safeNear * Math.pow(ratioMax, (b + 1) * invBins);
    let minIdx = 0xffff;
    let maxIdx = 0;

    for (let i = 0; i < clampedCount; i++) {
      const item = bounds[i]!;
      if (item.minZ > z1) {
        // Items are sorted by minZ ascending; nothing past here can overlap [z0, z1]
        break;
      }
      if (item.maxZ >= z0) {
        if (i < minIdx) minIdx = i;
        if (i > maxIdx) maxIdx = i;
      }
    }

    outWords[b * 2 + laneOffset] =
      minIdx <= maxIdx ? packZBinRange(minIdx, maxIdx) : CLUSTER_EMPTY_ZBIN_WORD;
  }
}

/**
 * Conservative view-space sphere vs 2D screen tile frustum test matching the WebGPU compute kernel.
 */
export function sphereIntersectsTileFrustum(
  vx: number,
  vy: number,
  vz: number,
  radius: number,
  tileX: number,
  tileY: number,
  grid: ClusterTileGrid,
  projElements: ArrayLike<number>,
  zNear: number = CLUSTER_Z_NEAR,
  zMax: number = CLUSTER_Z_MAX,
): boolean {
  const depth = -vz;
  if (depth + radius <= zNear || depth - radius >= zMax) {
    return false;
  }

  const m00 = projElements[0] ?? 1;
  const m11 = projElements[5] ?? 1;
  const m20 = projElements[8] ?? 0;
  const m21 = projElements[9] ?? 0;
  const isOrtho = Math.abs(projElements[15] ?? 0) > 0.5;

  const x0 = (tileX * grid.tileSize) / grid.width;
  const x1 = Math.min((tileX + 1) * grid.tileSize, grid.width) / grid.width;
  const y0 = (tileY * grid.tileSize) / grid.height;
  const y1 = Math.min((tileY + 1) * grid.tileSize, grid.height) / grid.height;

  const ndcLeft = x0 * 2 - 1;
  const ndcRight = x1 * 2 - 1;
  // Screen Y=0 is top (+1 NDC) and Y=height is bottom (-1 NDC)
  const ndcTop = 1 - y0 * 2;
  const ndcBottom = 1 - y1 * 2;

  if (isOrtho) {
    const m30 = projElements[12] ?? 0;
    const m31 = projElements[13] ?? 0;
    const worldMinX = (ndcLeft - m30) / (m00 || 1);
    const worldMaxX = (ndcRight - m30) / (m00 || 1);
    const worldMinY = (ndcBottom - m31) / (m11 || 1);
    const worldMaxY = (ndcTop - m31) / (m11 || 1);
    return (
      vx + radius >= Math.min(worldMinX, worldMaxX) &&
      vx - radius <= Math.max(worldMinX, worldMaxX) &&
      vy + radius >= Math.min(worldMinY, worldMaxY) &&
      vy - radius <= Math.max(worldMinY, worldMaxY)
    );
  }

  const testPlane = (nx: number, ny: number, nz: number): boolean => {
    const invLen = 1 / Math.hypot(nx, ny, nz);
    return (vx * nx + vy * ny + vz * nz) * invLen >= -radius;
  };

  if (!testPlane(m00, 0, ndcLeft + m20)) return false;
  if (!testPlane(-m00, 0, -(ndcRight + m20))) return false;
  if (!testPlane(0, m11, ndcBottom + m21)) return false;
  if (!testPlane(0, -m11, -(ndcTop + m21))) return false;
  return true;
}

/**
 * Pure CPU tile-frustum sphere binner populating `tileWords` (`CLUSTER_MAX_TILES * 16` uint32s).
 * Used directly by the WebGL 2 parity path and verified against WebGPU compute in unit tests.
 */
export function binSpheresToTilesCpu(
  lightViewSpheres: ArrayLike<number>, // stride 4: vx, vy, vz, radius
  lightCount: number,
  decalViewSpheres: ArrayLike<number>, // stride 4: vx, vy, vz, radius
  decalCount: number,
  grid: ClusterTileGrid,
  projElements: ArrayLike<number>,
  outTileWords: Uint32Array,
  zNear: number = CLUSTER_Z_NEAR,
  zMax: number = CLUSTER_Z_MAX,
): void {
  const activeLights = Math.max(0, Math.min(CLUSTER_MAX_LIGHTS, lightCount));
  const activeDecals = Math.max(0, Math.min(CLUSTER_MAX_DECALS, decalCount));
  const tileCount = Math.min(CLUSTER_MAX_TILES, grid.tilesX * grid.tilesY);

  // Zero only active tile rows (16 u32 = 4 uvec4 per tile)
  outTileWords.fill(0, 0, tileCount * 16);

  for (let ty = 0; ty < grid.tilesY; ty++) {
    for (let tx = 0; tx < grid.tilesX; tx++) {
      const tileIdx = ty * grid.tilesX + tx;
      if (tileIdx >= CLUSTER_MAX_TILES) break;
      const base = tileIdx * 16;

      for (let i = 0; i < activeLights; i++) {
        const s = i * 4;
        if (
          sphereIntersectsTileFrustum(
            lightViewSpheres[s]!,
            lightViewSpheres[s + 1]!,
            lightViewSpheres[s + 2]!,
            lightViewSpheres[s + 3]!,
            tx,
            ty,
            grid,
            projElements,
            zNear,
            zMax,
          )
        ) {
          outTileWords[base + (i >>> 5)]! |= (1 << (i & 31)) >>> 0;
        }
      }

      for (let i = 0; i < activeDecals; i++) {
        const s = i * 4;
        if (
          sphereIntersectsTileFrustum(
            decalViewSpheres[s]!,
            decalViewSpheres[s + 1]!,
            decalViewSpheres[s + 2]!,
            decalViewSpheres[s + 3]!,
            tx,
            ty,
            grid,
            projElements,
            zNear,
            zMax,
          )
        ) {
          outTileWords[base + 8 + (i >>> 5)]! |= (1 << (i & 31)) >>> 0;
        }
      }
    }
  }
}

function create1x1WhiteTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function create1x1FlatNormalTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function create1x1OrmTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([255, 166, 13, 255]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

interface InternalSortableLight {
  minZ: number;
  maxZ: number;
  vx: number;
  vy: number;
  vz: number;
  radius: number;
  r: number;
  g: number;
  b: number;
  typeInt: number;
  dvx: number;
  dvy: number;
  dvz: number;
  packedCos: number;
  wx: number;
  wy: number;
  wz: number;
  wdx: number;
  wdy: number;
  wdz: number;
  fovDeg: number;
  castShadow: boolean;
  shadowResolution: ShadowAtlasResolution;
  shadowBias: number;
  shadowNormalBias: number;
  shadowSlot1Based: number;
}

interface InternalSortableDecal {
  minZ: number;
  maxZ: number;
  vx: number;
  vy: number;
  vz: number;
  radius: number;
  r0x: number;
  r0y: number;
  r0z: number;
  r0w: number;
  r1x: number;
  r1y: number;
  r1z: number;
  r1w: number;
  r2x: number;
  r2y: number;
  r2z: number;
  r2w: number;
  u0: number;
  v0: number;
  us: number;
  vs: number;
  packedTint: number;
  packedParams: number;
  normalStrength: number;
}

class ClusteredLightingNode extends LightingNode {
  private readonly system: ClusteredLightingSystem;

  constructor(_light: ClusteredLightMarker) {
    super();
    this.system = (_light as ClusteredLightMarker).system;
  }

  public override setup(builder: NodeBuilder): Node | null {
    const sys = this.system;

    const tileMaskVec = sys.tslReadTileLightWords(builder);
    const zRangeWord = sys.tslReadZBinLightWord();

    const activeLights = sys.uActiveLightCount as unknown as Node<'uint'>;
    If(activeLights.greaterThan(uint(0)), () => {
      const minIdx = zRangeWord.bitAnd(uint(0xffff));
      const maxIdx = zRangeWord.shiftRight(uint(16)).bitAnd(uint(0xffff));

      If(minIdx.lessThanEqual(maxIdx), () => {
        const minWord = minIdx.shiftRight(uint(5));
        const maxWord = (min as unknown as (a: Node<'uint'>, b: Node<'uint'>) => Node<'uint'>)(
          (max as unknown as (a: Node<'uint'>, b: Node<'uint'>) => Node<'uint'>)(
            minWord,
            maxIdx.shiftRight(uint(5)),
          ),
          uint(7),
        );

        namedUintLoop(
          { name: 'wordIdx', start: minWord, end: maxWord, type: 'uint', condition: '<=' },
          ({ wordIdx: wIdx }) => {
            const w04 = select(wIdx.equal(uint(0)), tileMaskVec.lo.x,
              select(wIdx.equal(uint(1)), tileMaskVec.lo.y,
                select(wIdx.equal(uint(2)), tileMaskVec.lo.z, tileMaskVec.lo.w)));
            const w48 = select(wIdx.equal(uint(4)), tileMaskVec.hi.x,
              select(wIdx.equal(uint(5)), tileMaskVec.hi.y,
                select(wIdx.equal(uint(6)), tileMaskVec.hi.z, tileMaskVec.hi.w)));
            const wordMask = select(wIdx.lessThan(uint(4)), w04, w48).toVar();

            // Narrow word bits to Z-bin [minIdx, maxIdx] range
            If(wIdx.equal(minWord), () => {
              const startBit = minIdx.bitAnd(uint(31));
              const loMask = uint(0xffffffff).shiftLeft(startBit);
              wordMask.assign(bitAnd(wordMask, loMask));
            });
            If(wIdx.equal(maxWord), () => {
              const endBit = maxIdx.bitAnd(uint(31));
              const hiMask = select(
                endBit.equal(uint(31)),
                uint(0xffffffff),
                uint(1).shiftLeft(endBit.add(uint(1))).sub(uint(1)),
              );
              wordMask.assign(bitAnd(wordMask, hiMask));
            });

            If(wordMask.notEqual(uint(0)), () => {
              const baseIdx = wIdx.mul(uint(32)).toConst();
              namedUintLoop(
                { name: 'bit', start: uint(0), end: uint(32), type: 'uint', condition: '<' },
                ({ bit: bIdx }) => {
                  const bitHit = bitAnd(wordMask, uint(1).shiftLeft(bIdx)).notEqual(uint(0));
                  If(bitHit, () => {
                    const lightIdx = baseIdx.add(bIdx).toConst();
                    If(lightIdx.lessThan(activeLights), () => {
                  const { w0, w1, w2 } = sys.tslFetchLightRecord(lightIdx);
                  const toLight = w0.xyz.sub(positionView).toConst();
                  const distSq = dot(toLight, toLight).toConst();
                  const radius = max(w0.w, float(0.01)).toConst();
                  const radiusSq = radius.mul(radius).toConst();

                  If(distSq.lessThan(radiusSq), () => {
                    const dist = length(toLight).max(float(1e-4)).toConst();
                    const lightDirection = toLight.div(dist).toConst();
                    const ratio = dist.div(radius);
                    const ratio2 = ratio.mul(ratio);
                    const win = max(float(0.0), float(1.0).sub(ratio2.mul(ratio2)));
                    const atten = win.mul(win).div(max(distSq, float(0.01))).toVar();

                    // Branch cleanly on spot light flag (w1.w >= 0.5)
                    If(w1.w.greaterThanEqual(float(0.5)), () => {
                      const cosTheta = dot(lightDirection.negate(), normalize(w2.xyz));
                      const pInt = uint(w2.w);
                      const innerCos = float(pInt.shiftRight(uint(12))).div(float(4095.0));
                      const outerCos = float(bitAnd(pInt, uint(4095))).div(float(4095.0));
                      const spot = clamp(
                        cosTheta.sub(outerCos).div(max(innerCos.sub(outerCos), float(1e-4))),
                        float(0.0),
                        float(1.0),
                      );
                      atten.mulAssign(spot.mul(spot));

                      // 1-based local shadow slot encoded in bits [1..5] of w1.w (`1 | (slot1 << 1)`)
                      const metaInt = uint(w1.w.add(float(0.5)));
                      const shadowSlot1 = metaInt.shiftRight(uint(1)).toConst();
                      If(shadowSlot1.greaterThan(uint(0)), () => {
                        const shadowSlot = (
                          min as unknown as (a: Node<'uint'>, b: Node<'uint'>) => Node<'uint'>
                        )(shadowSlot1.sub(uint(1)), uint(CLUSTER_MAX_SHADOWED_LIGHTS - 1));
                        const rect = sys.tslFetchShadowRect(shadowSlot);
                        const shadowMat = sys.tslFetchShadowMatrix(shadowSlot);
                        const nBias = sys.tslFetchShadowNormalBias(shadowSlot);
                        const biasedWorldPos = positionWorld.add(normalWorld.mul(nBias));
                        const clipPos = shadowMat.mul(vec4(biasedWorldPos, float(1.0))).toConst();

                        If(clipPos.w.greaterThan(float(1e-4)), () => {
                          const ndc = clipPos.xyz.div(clipPos.w).toConst();
                          const localU = ndc.x.mul(0.5).add(0.5).toConst();
                          const localV = float(0.5).sub(ndc.y.mul(0.5)).toConst();
                          const inBounds = localU
                            .greaterThanEqual(float(0.0))
                            .and(localU.lessThanEqual(float(1.0)))
                            .and(localV.greaterThanEqual(float(0.0)))
                            .and(localV.lessThanEqual(float(1.0)))
                            .and(ndc.z.greaterThanEqual(float(0.0)))
                            .and(ndc.z.lessThanEqual(float(1.0)));

                          If(inBounds, () => {
                            const isReversed = sys.tslIsReversedDepth();
                            const refZ = select(
                              isReversed,
                              ndc.z.sub(rect.w),
                              ndc.z.add(rect.w),
                            ).toConst();
                            const halfTexel = float(0.5 / SHADOW_ATLAS_SIZE);
                            const atlasMin = rect.xy.add(vec2(halfTexel, halfTexel)).toConst();
                            const atlasMax = rect.xy
                              .add(vec2(rect.z, rect.z))
                              .sub(vec2(halfTexel, halfTexel))
                              .toConst();
                            const baseUv = rect.xy
                              .add(vec2(localU, localV).mul(rect.z))
                              .toConst();

                            const pcfTap = (ox: number, oy: number): Node<'float'> => {
                              const tapUv = clamp(
                                baseUv.add(
                                  vec2(ox / SHADOW_ATLAS_SIZE, oy / SHADOW_ATLAS_SIZE),
                                ),
                                atlasMin,
                                atlasMax,
                              );
                              const sampledDepth = sys.shadowAtlasDepthNode
                                .sample(tapUv)
                                .level(float(0)) as unknown as Node<'float'>;
                              return select(
                                isReversed,
                                step(sampledDepth, refZ),
                                step(refZ, sampledDepth),
                              );
                            };

                            const pcfShadow = pcfTap(-0.5, -0.5)
                              .add(pcfTap(0.5, -0.5))
                              .add(pcfTap(-0.5, 0.5))
                              .add(pcfTap(0.5, 0.5))
                              .mul(0.25);
                            atten.mulAssign(pcfShadow);
                          });
                        });
                      });
                    });

                    If(atten.greaterThan(float(1e-5)), () => {
                      const lightColor = w1.xyz.mul(atten);
                      (
                        builder as unknown as {
                          lightsNode: {
                            setupDirectLight: (
                              b: NodeBuilder,
                              ln: LightingNode,
                              data: { lightDirection: Node; lightColor: Node },
                            ) => void;
                          };
                        }
                      ).lightsNode.setupDirectLight(builder, this as unknown as LightingNode, {
                        lightDirection,
                        lightColor,
                      });
                    }); // If(atten)
                  }); // If(distSq)
                }); // If(lightIdx)
              }); // If(bitHit)
            }); // Loop(bit)
          }); // If(wordMask)
        }); // Loop(wordIdx)
      }); // If(minIdx)
    }); // If(activeLights)
    return null;
  }
}

export class ClusteredLightMarker extends THREE.Light {
  public readonly system: ClusteredLightingSystem;

  constructor(system: ClusteredLightingSystem) {
    super(0xffffff, 1);
    this.name = 'ClusteredForwardPlusLightMarker';
    this.system = system;
    this.castShadow = false;
  }
}

(
  ClusteredLightMarker as unknown as {
    registerNode: (nodeCls: unknown) => void;
  }
).registerNode(ClusteredLightingNode);

/**
 * Dual-tier Clustered Forward+ (2D Tile Bitmasks + 1D Exponential Z-Bins) engine supporting
 * up to 256 dynamic Point/Spot lights and 256 OBB PBR Decals with exact 70 KiB GPU layout.
 *
 * - **WebGPU**: Single compute pass (`workgroup_size(8, 8)`) writing `StorageBufferAttribute`
 * - **WebGL 2**: Pure CPU TypedArray binning -> partial `gl.texSubImage2D` (`RGBA32F` + `RGBA32UI`)
 */
export class ClusteredLightingSystem {
  public readonly isWebGPU: boolean;
  public readonly zNear: number;
  public readonly zMax: number;

  private quality: QualityPreset;
  private maxLightsAllowed: number;
  private maxDecalsAllowed: number;
  private tileGrid: ClusterTileGrid = computeClusterTileGrid(1280, 720);

  // Exact 70 KiB CPU backing buffers
  public readonly lightBufferF32 = new Float32Array(CLUSTER_MAX_LIGHTS * CLUSTER_LIGHT_VEC4_STRIDE * 4); // 12 KiB
  public readonly decalBufferF32 = new Float32Array(CLUSTER_MAX_DECALS * CLUSTER_DECAL_VEC4_STRIDE * 4); // 20 KiB
  public readonly zBinWordsU32 = new Uint32Array(CLUSTER_Z_BINS * 2); // 2 KiB
  public readonly tileBitmaskU32 = new Uint32Array(CLUSTER_MAX_TILES * CLUSTER_TILE_VEC4_STRIDE * 4); // 36 KiB

  // Local spot shadow atlas metadata (`mat4[16]` + `vec4[16]` = 1,280 B) & lazy 2048x2048 depth RT
  public readonly shadowMatrixBufferF32 = new Float32Array(CLUSTER_MAX_SHADOWED_LIGHTS * 16);
  public readonly shadowRectBufferF32 = new Float32Array(CLUSTER_MAX_SHADOWED_LIGHTS * 4);
  private readonly shadowNormalBiasVec4s: THREE.Vector4[] = Array.from(
    { length: CLUSTER_MAX_SHADOWED_LIGHTS / 4 },
    () => new THREE.Vector4(0.02, 0.02, 0.02, 0.02),
  );
  private readonly shadowNormalBiasUboNode: ReturnType<typeof uniformArray<'vec4'>>;
  private readonly uReversedDepth: UniformNode<number>;
  private reversedDepthBuffer: boolean;

  // View-space bounding spheres for WebGL2 CPU binning (zero per-frame allocations)
  public readonly lightViewSpheresF32 = new Float32Array(CLUSTER_MAX_LIGHTS * 4);
  public readonly decalViewSpheresF32 = new Float32Array(CLUSTER_MAX_DECALS * 4);

  // UBO Vector4[] backing ZBinBuffer (`uvec4[128] = 2 KiB`)
  private readonly zBinVec4s: THREE.Vector4[] = Array.from(
    { length: CLUSTER_ZBIN_UBO_VEC4_COUNT },
    () => new THREE.Vector4(CLUSTER_EMPTY_ZBIN_WORD, CLUSTER_EMPTY_ZBIN_WORD, CLUSTER_EMPTY_ZBIN_WORD, CLUSTER_EMPTY_ZBIN_WORD),
  );
  private readonly zBinUboNode: ReturnType<typeof uniformArray<'vec4'>>;

  // WebGPU SSBOs
  public readonly lightSsboAttr: StorageBufferAttribute | null;
  public readonly decalSsboAttr: StorageBufferAttribute | null;
  public readonly tileBitmaskSsboAttr: StorageBufferAttribute | null;
  public readonly shadowMatrixSsboAttr: StorageBufferAttribute | null;
  public readonly shadowRectSsboAttr: StorageBufferAttribute | null;
  private readonly lightSsboReadNode: StorageBufferNode<'vec4'> | null;
  private readonly decalSsboReadNode: StorageBufferNode<'vec4'> | null;
  private readonly tileBitmaskWriteNode: StorageBufferNode<'uvec4'> | null;
  private readonly tileBitmaskReadNode: StorageBufferNode<'uvec4'> | null;
  private readonly shadowMatrixSsboReadNode: StorageBufferNode<'vec4'> | null;
  private readonly shadowRectSsboReadNode: StorageBufferNode<'vec4'> | null;
  private computeNode: ComputeNode | null = null;

  // WebGL 2 DataTextures
  public readonly lightDataTex: THREE.DataTexture | null;
  public readonly decalDataTex: THREE.DataTexture | null;
  public readonly tileBitmaskDataTex: THREE.DataTexture | null;
  public readonly shadowMatrixDataTex: THREE.DataTexture | null = null;
  public readonly shadowRectDataTex: THREE.DataTexture | null = null;

  // WebGL 2 UBO Vector4[] arrays backing local spot shadow matrices (`vec4[64]` = 1,024 B) & rects (`vec4[16]` = 256 B)
  public readonly shadowMatrixUboVec4s: readonly THREE.Vector4[] | null;
  public readonly shadowRectUboVec4s: readonly THREE.Vector4[] | null;
  private readonly shadowMatrixUboNode: ReturnType<typeof uniformArray<'vec4'>> | null;
  private readonly shadowRectUboNode: ReturnType<typeof uniformArray<'vec4'>> | null;

  // Pooled 2048x2048 depth RenderTarget (lazily allocated; 0 B extra VRAM when 0 local shadows)
  private shadowAtlasRT: THREE.RenderTarget | null = null;
  private shadowAtlasDepthTex: THREE.DepthTexture | null = null;
  private readonly dummyShadowDepthTex: THREE.DepthTexture;
  private readonly dummyShadowDepthRT: THREE.RenderTarget;
  public readonly shadowAtlasDepthNode: ReturnType<typeof texture>;
  private shadowDepthMaterial: NodeMaterial | null = null;
  private readonly shadowCamPool: THREE.PerspectiveCamera[] = Array.from(
    { length: CLUSTER_MAX_SHADOWED_LIGHTS },
    () => new THREE.PerspectiveCamera(60, 1, 0.1, 50),
  );
  private readonly shadowRectsActive: ShadowAtlasRect[] = [];
  private activeShadowedCount = 0;

  // Shared uniforms
  public readonly uActiveLightCount: UniformNode<number>;
  public readonly uActiveDecalCount: UniformNode<number>;
  private readonly uTileParams: UniformNode<THREE.Vector4>; // x: tileSize, y: tilesX, z: zNear, w: zMax
  private readonly uScreenDims: UniformNode<THREE.Vector4>; // x: width, y: height, z: m00, w: m11
  private readonly uProjOffsets: UniformNode<THREE.Vector4>; // x: m20, y: m21, z: isOrtho, w: unused
  private readonly uViewMatrixUniform: UniformNode<THREE.Matrix4>;

  // Default 1x1 fallback decal atlas
  private readonly defaultAlbedoTex: THREE.DataTexture;
  private readonly defaultNormalTex: THREE.DataTexture;
  private readonly defaultOrmTex: THREE.DataTexture;
  private decalAlbedoMap: THREE.Texture;
  private decalNormalMap: THREE.Texture;
  private decalOrmMap: THREE.Texture;
  private readonly decalAlbedoNode: ReturnType<typeof texture>;
  private readonly decalNormalNode: ReturnType<typeof texture>;
  private readonly decalOrmNode: ReturnType<typeof texture>;

  // Light marker registered with THREE.Light.registerNode
  public readonly lightMarker: ClusteredLightMarker;

  // Preallocated scratch structures (zero per-frame heap allocs in hot prepare pass)
  private readonly lightInputPool: InternalSortableLight[] = Array.from(
    { length: CLUSTER_MAX_LIGHTS },
    () => ({
      minZ: 0, maxZ: 0, vx: 0, vy: 0, vz: 0, radius: 1, r: 0, g: 0, b: 0,
      typeInt: 0, dvx: 0, dvy: -1, dvz: 0, packedCos: 0,
      wx: 0, wy: 0, wz: 0, wdx: 0, wdy: -1, wdz: 0,
      fovDeg: 90, castShadow: false, shadowResolution: 512,
      shadowBias: -0.0005, shadowNormalBias: 0.02, shadowSlot1Based: 0,
    }),
  );
  private readonly decalInputPool: InternalSortableDecal[] = Array.from(
    { length: CLUSTER_MAX_DECALS },
    () => ({
      minZ: 0, maxZ: 0, vx: 0, vy: 0, vz: 0, radius: 1,
      r0x: 1, r0y: 0, r0z: 0, r0w: 0,
      r1x: 0, r1y: 1, r1z: 0, r1w: 0,
      r2x: 0, r2y: 0, r2z: 1, r2w: 0,
      u0: 0, v0: 0, us: 1, vs: 1,
      packedTint: 0, packedParams: 0, normalStrength: 1,
    }),
  );
  private readonly activeLightSlice: InternalSortableLight[] = [];
  private readonly activeDecalSlice: InternalSortableDecal[] = [];
  private readonly shadowAllocRequestScratch: Array<{
    lightIndex: number;
    resolution: ShadowAtlasResolution;
  }> = [];
  private submittedLights: DynamicLightDesc[] = [];
  private submittedDecals: ProjectedDecalDesc[] = [];
  private activeLightCount = 0;
  private activeDecalCount = 0;

  private readonly scratchVec = new THREE.Vector3();
  private readonly scratchDir = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchMat4 = new THREE.Matrix4();
  private readonly scratchColor = new THREE.Color();
  private readonly scratchViewport = new THREE.Vector4();
  private readonly scratchScissor = new THREE.Vector4();

  constructor(
    isWebGPU: boolean,
    quality: QualityPreset = 'competitive-120hz',
    zNear = CLUSTER_Z_NEAR,
    zMax = CLUSTER_Z_MAX,
    reversedDepthBuffer = true,
  ) {
    this.isWebGPU = isWebGPU;
    this.quality = quality;
    this.reversedDepthBuffer = reversedDepthBuffer;
    const limits = CLUSTER_PRESET_LIMITS[quality];
    this.maxLightsAllowed = limits.maxLights;
    this.maxDecalsAllowed = limits.maxDecals;
    this.zNear = zNear;
    this.zMax = zMax;

    this.uActiveLightCount = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uActiveDecalCount = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uReversedDepth = uniform(reversedDepthBuffer ? 1 : 0, 'float') as unknown as UniformNode<number>;
    this.uTileParams = uniform(
      new THREE.Vector4(this.tileGrid.tileSize, this.tileGrid.tilesX, zNear, zMax),
    ) as unknown as UniformNode<THREE.Vector4>;
    this.uScreenDims = uniform(
      new THREE.Vector4(1280, 720, 1, 1),
    ) as unknown as UniformNode<THREE.Vector4>;
    this.uProjOffsets = uniform(
      new THREE.Vector4(0, 0, 0, 0),
    ) as unknown as UniformNode<THREE.Vector4>;
    this.uViewMatrixUniform = uniform(new THREE.Matrix4()) as unknown as UniformNode<THREE.Matrix4>;

    this.zBinWordsU32.fill(CLUSTER_EMPTY_ZBIN_WORD);
    this.zBinUboNode = uniformArray<'vec4'>(
      this.zBinVec4s,
      'uvec4' as unknown as 'vec4',
    );
    this.shadowNormalBiasUboNode = uniformArray<'vec4'>(
      this.shadowNormalBiasVec4s,
      'vec4',
    );

    this.dummyShadowDepthTex = new THREE.DepthTexture(1, 1);
    this.dummyShadowDepthTex.name = 'ClusteredLocalShadowDummy1x1';
    this.dummyShadowDepthTex.format = THREE.DepthFormat;
    this.dummyShadowDepthTex.type = reversedDepthBuffer ? THREE.FloatType : THREE.UnsignedIntType;
    this.dummyShadowDepthTex.minFilter = THREE.NearestFilter;
    this.dummyShadowDepthTex.magFilter = THREE.NearestFilter;
    this.dummyShadowDepthTex.compareFunction = null;
    this.dummyShadowDepthTex.generateMipmaps = false;
    this.dummyShadowDepthRT = new THREE.RenderTarget(1, 1, {
      count: 0,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: this.dummyShadowDepthTex,
    });
    this.shadowAtlasDepthNode = texture(this.dummyShadowDepthTex);

    this.defaultAlbedoTex = create1x1WhiteTexture();
    this.defaultNormalTex = create1x1FlatNormalTexture();
    this.defaultOrmTex = create1x1OrmTexture();
    this.decalAlbedoMap = this.defaultAlbedoTex;
    this.decalNormalMap = this.defaultNormalTex;
    this.decalOrmMap = this.defaultOrmTex;
    this.decalAlbedoNode = texture(this.decalAlbedoMap);
    this.decalNormalNode = texture(this.decalNormalMap);
    this.decalOrmNode = texture(this.decalOrmMap);

    if (isWebGPU) {
      this.lightSsboAttr = new StorageBufferAttribute(this.lightBufferF32, 4);
      this.decalSsboAttr = new StorageBufferAttribute(this.decalBufferF32, 4);
      this.tileBitmaskSsboAttr = new StorageBufferAttribute(this.tileBitmaskU32, 4);
      this.shadowMatrixSsboAttr = new StorageBufferAttribute(this.shadowMatrixBufferF32, 4);
      this.shadowRectSsboAttr = new StorageBufferAttribute(this.shadowRectBufferF32, 4);
      this.lightSsboReadNode = storage(this.lightSsboAttr, 'vec4').toReadOnly();
      this.decalSsboReadNode = storage(this.decalSsboAttr, 'vec4').toReadOnly();
      this.tileBitmaskWriteNode = storage(this.tileBitmaskSsboAttr, 'uvec4') as unknown as StorageBufferNode<'uvec4'>;
      this.tileBitmaskReadNode = storage(this.tileBitmaskSsboAttr, 'uvec4').toReadOnly();
      this.shadowMatrixSsboReadNode = storage(this.shadowMatrixSsboAttr, 'vec4').toReadOnly();
      this.shadowRectSsboReadNode = storage(this.shadowRectSsboAttr, 'vec4').toReadOnly();

      this.lightDataTex = null;
      this.decalDataTex = null;
      this.tileBitmaskDataTex = null;
      this.shadowMatrixUboVec4s = null;
      this.shadowRectUboVec4s = null;
      this.shadowMatrixUboNode = null;
      this.shadowRectUboNode = null;
      this.computeNode = this.buildWebGpuComputeNode();
    } else {
      this.lightSsboAttr = null;
      this.decalSsboAttr = null;
      this.tileBitmaskSsboAttr = null;
      this.shadowMatrixSsboAttr = null;
      this.shadowRectSsboAttr = null;
      this.lightSsboReadNode = null;
      this.decalSsboReadNode = null;
      this.tileBitmaskWriteNode = null;
      this.tileBitmaskReadNode = null;
      this.shadowMatrixSsboReadNode = null;
      this.shadowRectSsboReadNode = null;

      this.lightDataTex = new THREE.DataTexture(
        this.lightBufferF32,
        CLUSTER_LIGHT_VEC4_STRIDE,
        CLUSTER_MAX_LIGHTS,
        THREE.RGBAFormat,
        THREE.FloatType,
      );
      this.lightDataTex.name = 'ClusteredLightsFloatTex';
      this.lightDataTex.minFilter = THREE.NearestFilter;
      this.lightDataTex.magFilter = THREE.NearestFilter;
      this.lightDataTex.generateMipmaps = false;
      this.lightDataTex.flipY = false;
      this.lightDataTex.needsUpdate = true;

      this.decalDataTex = new THREE.DataTexture(
        this.decalBufferF32,
        CLUSTER_DECAL_VEC4_STRIDE,
        CLUSTER_MAX_DECALS,
        THREE.RGBAFormat,
        THREE.FloatType,
      );
      this.decalDataTex.name = 'ClusteredDecalsFloatTex';
      this.decalDataTex.minFilter = THREE.NearestFilter;
      this.decalDataTex.magFilter = THREE.NearestFilter;
      this.decalDataTex.generateMipmaps = false;
      this.decalDataTex.flipY = false;
      this.decalDataTex.needsUpdate = true;

      this.tileBitmaskDataTex = new THREE.DataTexture(
        this.tileBitmaskU32,
        CLUSTER_TILE_VEC4_STRIDE,
        CLUSTER_MAX_TILES,
        THREE.RGBAIntegerFormat,
        THREE.UnsignedIntType,
      );
      this.tileBitmaskDataTex.name = 'ClusteredTileBitmaskU32Tex';
      this.tileBitmaskDataTex.minFilter = THREE.NearestFilter;
      this.tileBitmaskDataTex.magFilter = THREE.NearestFilter;
      this.tileBitmaskDataTex.generateMipmaps = false;
      this.tileBitmaskDataTex.flipY = false;
      this.tileBitmaskDataTex.needsUpdate = true;

      const shadowMatrixVec4s = Array.from(
        { length: CLUSTER_MAX_SHADOWED_LIGHTS * CLUSTER_SHADOW_MATRIX_VEC4_STRIDE },
        () => new THREE.Vector4(0, 0, 0, 0),
      );
      const shadowRectVec4s = Array.from(
        { length: CLUSTER_MAX_SHADOWED_LIGHTS },
        () => new THREE.Vector4(0, 0, 0, 0),
      );
      this.shadowMatrixUboVec4s = shadowMatrixVec4s;
      this.shadowRectUboVec4s = shadowRectVec4s;
      this.shadowMatrixUboNode = uniformArray<'vec4'>(shadowMatrixVec4s, 'vec4');
      this.shadowRectUboNode = uniformArray<'vec4'>(shadowRectVec4s, 'vec4');
    }

    this.lightMarker = new ClusteredLightMarker(this);
  }

  public get currentQuality(): QualityPreset {
    return this.quality;
  }

  public get currentTileGrid(): ClusterTileGrid {
    return this.tileGrid;
  }

  public get currentActiveLightCount(): number {
    return this.activeLightCount;
  }

  public get currentActiveDecalCount(): number {
    return this.activeDecalCount;
  }

  public get currentShadowedLightCount(): number {
    return this.activeShadowedCount;
  }

  public get shadowAtlasRenderTarget(): THREE.RenderTarget | null {
    return this.shadowAtlasRT;
  }

  public get allocatedShadowAtlasRects(): readonly ShadowAtlasRect[] {
    return this.shadowRectsActive;
  }

  public get maxLightBudget(): number {
    return this.maxLightsAllowed;
  }

  public get maxDecalBudget(): number {
    return this.maxDecalsAllowed;
  }

  public getShadowAtlasVramBytes(): number {
    if (!this.shadowAtlasRT) return 0;
    return (
      SHADOW_ATLAS_SIZE * SHADOW_ATLAS_SIZE * 4 +
      CLUSTER_SHADOW_MATRIX_BUFFER_BYTES +
      CLUSTER_SHADOW_RECT_BUFFER_BYTES
    );
  }

  public getVramBytes(): number {
    return CLUSTER_TOTAL_BUFFER_BYTES + this.getShadowAtlasVramBytes();
  }

  public get webGpuComputeNode(): ComputeNode | null {
    return this.computeNode;
  }

  public setQuality(quality: QualityPreset): void {
    this.quality = quality;
    const limits = CLUSTER_PRESET_LIMITS[quality];
    this.maxLightsAllowed = limits.maxLights;
    this.maxDecalsAllowed = limits.maxDecals;
  }

  public setViewportSize(width: number, height: number): void {
    this.tileGrid = computeClusterTileGrid(width, height);
    (this.uTileParams as unknown as { value: THREE.Vector4 }).value.set(
      this.tileGrid.tileSize,
      this.tileGrid.tilesX,
      this.zNear,
      this.zMax,
    );
    (this.uScreenDims as unknown as { value: THREE.Vector4 }).value.x = this.tileGrid.width;
    (this.uScreenDims as unknown as { value: THREE.Vector4 }).value.y = this.tileGrid.height;
  }

  public setDynamicLights(lights: readonly DynamicLightDesc[]): void {
    this.submittedLights = lights.slice(0, CLUSTER_MAX_LIGHTS);
  }

  public setProjectedDecals(decals: readonly ProjectedDecalDesc[]): void {
    this.submittedDecals = decals.slice(0, CLUSTER_MAX_DECALS);
  }

  public registerDecalAtlas(atlas: DecalAtlasConfig): void {
    this.decalAlbedoMap = atlas.albedoMap;
    this.decalNormalMap = atlas.normalMap ?? this.defaultNormalTex;
    this.decalOrmMap = atlas.ormMap ?? this.defaultOrmTex;
    (this.decalAlbedoNode as unknown as { value: THREE.Texture }).value = this.decalAlbedoMap;
    (this.decalNormalNode as unknown as { value: THREE.Texture }).value = this.decalNormalMap;
    (this.decalOrmNode as unknown as { value: THREE.Texture }).value = this.decalOrmMap;
  }

  /** Rebinds evicted streamed decal atlas textures back to default fallbacks. */
  public rebindEvictedTexture(evictedTex: THREE.Texture): boolean {
    let changed = false;
    if (this.decalAlbedoMap === evictedTex) {
      this.decalAlbedoMap = this.defaultAlbedoTex;
      (this.decalAlbedoNode as unknown as { value: THREE.Texture }).value = this.defaultAlbedoTex;
      changed = true;
    }
    if (this.decalNormalMap === evictedTex) {
      this.decalNormalMap = this.defaultNormalTex;
      (this.decalNormalNode as unknown as { value: THREE.Texture }).value = this.defaultNormalTex;
      changed = true;
    }
    if (this.decalOrmMap === evictedTex) {
      this.decalOrmMap = this.defaultOrmTex;
      (this.decalOrmNode as unknown as { value: THREE.Texture }).value = this.defaultOrmTex;
      changed = true;
    }
    return changed;
  }

  private buildWebGpuComputeNode(): ComputeNode {
    const tileWrite = this.tileBitmaskWriteNode!;
    const lightRead = this.lightSsboReadNode!;
    const decalRead = this.decalSsboReadNode!;
    const activeLights = this.uActiveLightCount as unknown as Node<'uint'>;
    const activeDecals = this.uActiveDecalCount as unknown as Node<'uint'>;
    const tileParams = this.uTileParams as unknown as Node<'vec4'>;
    const screenDims = this.uScreenDims as unknown as Node<'vec4'>;
    const projOffsets = this.uProjOffsets as unknown as Node<'vec4'>;
    const viewMat = this.uViewMatrixUniform as unknown as Node<'mat4'>;

    const kernelFn = Fn(() => {
      const tx = globalId.x.toConst();
      const ty = globalId.y.toConst();
      const tileSize = tileParams.x.toConst();
      const tilesX = uint(tileParams.y).toConst();
      const tilesY = uint(screenDims.y.div(tileSize).ceil()).toConst();
      const zNear = tileParams.z.toConst();
      const zMax = tileParams.w.toConst();

      If(tx.lessThan(tilesX).and(ty.lessThan(tilesY)), () => {
        const tileIdx = ty.mul(tilesX).add(tx).toConst();
        If(tileIdx.lessThan(uint(CLUSTER_MAX_TILES)), () => {
          const w = screenDims.x;
          const h = screenDims.y;
          const m00 = screenDims.z;
          const m11 = screenDims.w;
          const m20 = projOffsets.x;
          const m21 = projOffsets.y;

          const x0 = float(tx).mul(tileSize).div(w);
          const x1 = min(float(tx.add(uint(1))).mul(tileSize), w).div(w);
          const y0 = float(ty).mul(tileSize).div(h);
          const y1 = min(float(ty.add(uint(1))).mul(tileSize), h).div(h);

          const ndcL = x0.mul(2.0).sub(1.0);
          const ndcR = x1.mul(2.0).sub(1.0);
          const ndcT = float(1.0).sub(y0.mul(2.0));
          const ndcB = float(1.0).sub(y1.mul(2.0));

          const nL = normalize(vec3(m00, float(0.0), ndcL.add(m20))).toConst();
          const nR = normalize(vec3(m00.negate(), float(0.0), ndcR.add(m20).negate())).toConst();
          const nB = normalize(vec3(float(0.0), m11, ndcB.add(m21))).toConst();
          const nT = normalize(vec3(float(0.0), m11.negate(), ndcT.add(m21).negate())).toConst();

          const lw0 = uint(0).toVar();
          const lw1 = uint(0).toVar();
          const lw2 = uint(0).toVar();
          const lw3 = uint(0).toVar();
          const lw4 = uint(0).toVar();
          const lw5 = uint(0).toVar();
          const lw6 = uint(0).toVar();
          const lw7 = uint(0).toVar();

          const dw0 = uint(0).toVar();
          const dw1 = uint(0).toVar();
          const dw2 = uint(0).toVar();
          const dw3 = uint(0).toVar();
          const dw4 = uint(0).toVar();
          const dw5 = uint(0).toVar();
          const dw6 = uint(0).toVar();
          const dw7 = uint(0).toVar();

          const testSphere = (cv: Node<'vec3'>, r: Node<'float'>): Node<'float'> => {
            const depth = cv.z.negate();
            const depthOk = depth.add(r).greaterThan(zNear).and(depth.sub(r).lessThan(zMax));
            const planesOk = dot(cv, nL)
              .greaterThanEqual(r.negate())
              .and(dot(cv, nR).greaterThanEqual(r.negate()))
              .and(dot(cv, nB).greaterThanEqual(r.negate()))
              .and(dot(cv, nT).greaterThanEqual(r.negate()));
            return select(depthOk.and(planesOk), float(1.0), float(0.0));
          };

          namedUintLoop(
            { name: 'lightIter', start: uint(0), end: activeLights, type: 'uint', condition: '<' },
            ({ lightIter: li }) => {
              const l0 = lightRead.element(li.mul(uint(CLUSTER_LIGHT_VEC4_STRIDE))).toConst();
              const hit = testSphere(l0.xyz, l0.w).greaterThan(float(0.5));
              If(hit, () => {
                const wordIdx = li.shiftRight(uint(5));
                const mask = uint(1).shiftLeft(bitAnd(li, uint(31)));
                If(wordIdx.equal(uint(0)), () => { lw0.assign(bitOr(lw0, mask)); });
                If(wordIdx.equal(uint(1)), () => { lw1.assign(bitOr(lw1, mask)); });
                If(wordIdx.equal(uint(2)), () => { lw2.assign(bitOr(lw2, mask)); });
                If(wordIdx.equal(uint(3)), () => { lw3.assign(bitOr(lw3, mask)); });
                If(wordIdx.equal(uint(4)), () => { lw4.assign(bitOr(lw4, mask)); });
                If(wordIdx.equal(uint(5)), () => { lw5.assign(bitOr(lw5, mask)); });
                If(wordIdx.equal(uint(6)), () => { lw6.assign(bitOr(lw6, mask)); });
                If(wordIdx.equal(uint(7)), () => { lw7.assign(bitOr(lw7, mask)); });
              });
            },
          );

          namedUintLoop(
            { name: 'decalIter', start: uint(0), end: activeDecals, type: 'uint', condition: '<' },
            ({ decalIter: di }) => {
              const base = di.mul(uint(CLUSTER_DECAL_VEC4_STRIDE));
              const r0 = decalRead.element(base).toConst();
              const r1 = decalRead.element(base.add(uint(1))).toConst();
              const r2 = decalRead.element(base.add(uint(2))).toConst();
              const r4 = decalRead.element(base.add(uint(4))).toConst();
              // Recover world center from orthogonal scaled inverse-OBB rows without extra VRAM
              const invLenSq0 = float(1.0).div(max(dot(r0.xyz, r0.xyz), float(1e-8)));
              const invLenSq1 = float(1.0).div(max(dot(r1.xyz, r1.xyz), float(1e-8)));
              const invLenSq2 = float(1.0).div(max(dot(r2.xyz, r2.xyz), float(1e-8)));
              const worldCenter = r0.xyz
                .mul(r0.w.mul(invLenSq0))
                .add(r1.xyz.mul(r1.w.mul(invLenSq1)))
                .add(r2.xyz.mul(r2.w.mul(invLenSq2)))
                .negate();
              const viewCenter = viewMat.mul(vec4(worldCenter, float(1.0))).xyz;
              const hit = testSphere(viewCenter, r4.w).greaterThan(float(0.5));
              If(hit, () => {
                const wordIdx = di.shiftRight(uint(5));
                const mask = uint(1).shiftLeft(bitAnd(di, uint(31)));
                If(wordIdx.equal(uint(0)), () => { dw0.assign(bitOr(dw0, mask)); });
                If(wordIdx.equal(uint(1)), () => { dw1.assign(bitOr(dw1, mask)); });
                If(wordIdx.equal(uint(2)), () => { dw2.assign(bitOr(dw2, mask)); });
                If(wordIdx.equal(uint(3)), () => { dw3.assign(bitOr(dw3, mask)); });
                If(wordIdx.equal(uint(4)), () => { dw4.assign(bitOr(dw4, mask)); });
                If(wordIdx.equal(uint(5)), () => { dw5.assign(bitOr(dw5, mask)); });
                If(wordIdx.equal(uint(6)), () => { dw6.assign(bitOr(dw6, mask)); });
                If(wordIdx.equal(uint(7)), () => { dw7.assign(bitOr(dw7, mask)); });
              });
            },
          );

          const outBase = tileIdx.mul(uint(CLUSTER_TILE_VEC4_STRIDE));
          tileWrite.element(outBase).assign(uvec4(lw0, lw1, lw2, lw3));
          tileWrite.element(outBase.add(uint(1))).assign(uvec4(lw4, lw5, lw6, lw7));
          tileWrite.element(outBase.add(uint(2))).assign(uvec4(dw0, dw1, dw2, dw3));
          tileWrite.element(outBase.add(uint(3))).assign(uvec4(dw4, dw5, dw6, dw7));
        });
      });
    });

    const node = (
      kernelFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([8, 8, 1]);
    node.setName('ClusteredForwardPlusTileCull');
    return node;
  }

  /**
   * Computes current fragment tile index in `[0 .. CLUSTER_MAX_TILES - 1]` from top-left `screenCoordinate`.
   */
  private tslFragmentTileIdx(): Node<'uint'> {
    const tileParams = this.uTileParams as unknown as Node<'vec4'>;
    const tileSize = tileParams.x;
    const tilesX = uint(tileParams.y);
    const tx = uint(floor(screenCoordinate.x.div(tileSize)));
    const ty = uint(floor(screenCoordinate.y.div(tileSize)));
    return (min as unknown as (a: Node<'uint'>, b: Node<'uint'>) => Node<'uint'>)(
      ty.mul(tilesX).add(tx),
      uint(CLUSTER_MAX_TILES - 1),
    );
  }

  /** Computes current fragment Z-bin index in `[0 .. 255]` from view-space depth `-positionView.z`. */
  private tslFragmentZBin(): Node<'uint'> {
    const tileParams = this.uTileParams as unknown as Node<'vec4'>;
    const zNear = max(tileParams.z, float(1e-4));
    const zMax = max(tileParams.w, zNear.add(float(1e-3)));
    const depth = clamp(positionView.z.negate(), zNear, zMax);
    const ratio = log(depth.div(zNear)).div(log(zMax.div(zNear)));
    return (clamp as unknown as (x: Node<'uint'>, lo: Node<'uint'>, hi: Node<'uint'>) => Node<'uint'>)(
      uint(floor(ratio.mul(float(CLUSTER_Z_BINS)))),
      uint(0),
      uint(CLUSTER_Z_BINS - 1),
    );
  }

  public tslReadZBinLightWord(): Node<'uint'> {
    const zBin = this.tslFragmentZBin();
    const v = this.zBinUboNode.element(zBin.shiftRight(uint(1))) as unknown as Node<'uvec4'>;
    const isOdd = bitAnd(zBin, uint(1)).equal(uint(1));
    return select(isOdd, v.z, v.x) as unknown as Node<'uint'>;
  }

  public tslReadZBinDecalWord(): Node<'uint'> {
    const zBin = this.tslFragmentZBin();
    const v = this.zBinUboNode.element(zBin.shiftRight(uint(1))) as unknown as Node<'uvec4'>;
    const isOdd = bitAnd(zBin, uint(1)).equal(uint(1));
    return select(isOdd, v.w, v.y) as unknown as Node<'uint'>;
  }

  public tslReadTileLightWords(_builder?: NodeBuilder): {
    lo: Node<'uvec4'>;
    hi: Node<'uvec4'>;
  } {
    const tileIdx = this.tslFragmentTileIdx();
    if (this.isWebGPU && this.tileBitmaskReadNode) {
      const base = tileIdx.mul(uint(CLUSTER_TILE_VEC4_STRIDE));
      return {
        lo: this.tileBitmaskReadNode.element(base) as unknown as Node<'uvec4'>,
        hi: this.tileBitmaskReadNode.element(base.add(uint(1))) as unknown as Node<'uvec4'>,
      };
    }
    const tex = this.tileBitmaskDataTex!;
    return {
      lo: textureLoad(tex, ivec2(int(0), tileIdx.toInt())) as unknown as Node<'uvec4'>,
      hi: textureLoad(tex, ivec2(int(1), tileIdx.toInt())) as unknown as Node<'uvec4'>,
    };
  }

  public tslReadTileDecalWords(): {
    lo: Node<'uvec4'>;
    hi: Node<'uvec4'>;
  } {
    const tileIdx = this.tslFragmentTileIdx();
    if (this.isWebGPU && this.tileBitmaskReadNode) {
      const base = tileIdx.mul(uint(CLUSTER_TILE_VEC4_STRIDE));
      return {
        lo: this.tileBitmaskReadNode.element(base.add(uint(2))) as unknown as Node<'uvec4'>,
        hi: this.tileBitmaskReadNode.element(base.add(uint(3))) as unknown as Node<'uvec4'>,
      };
    }
    const tex = this.tileBitmaskDataTex!;
    return {
      lo: textureLoad(tex, ivec2(int(2), tileIdx.toInt())) as unknown as Node<'uvec4'>,
      hi: textureLoad(tex, ivec2(int(3), tileIdx.toInt())) as unknown as Node<'uvec4'>,
    };
  }

  public tslFetchLightRecord(lightIdx: Node<'uint'>): {
    w0: Node<'vec4'>;
    w1: Node<'vec4'>;
    w2: Node<'vec4'>;
  } {
    if (this.isWebGPU && this.lightSsboReadNode) {
      const base = lightIdx.mul(uint(CLUSTER_LIGHT_VEC4_STRIDE));
      return {
        w0: this.lightSsboReadNode.element(base) as unknown as Node<'vec4'>,
        w1: this.lightSsboReadNode.element(base.add(uint(1))) as unknown as Node<'vec4'>,
        w2: this.lightSsboReadNode.element(base.add(uint(2))) as unknown as Node<'vec4'>,
      };
    }
    const tex = this.lightDataTex!;
    const y = lightIdx.toInt();
    return {
      w0: textureLoad(tex, ivec2(int(0), y)) as unknown as Node<'vec4'>,
      w1: textureLoad(tex, ivec2(int(1), y)) as unknown as Node<'vec4'>,
      w2: textureLoad(tex, ivec2(int(2), y)) as unknown as Node<'vec4'>,
    };
  }

  public tslFetchDecalRecord(decalIdx: Node<'uint'>): {
    w0: Node<'vec4'>;
    w1: Node<'vec4'>;
    w2: Node<'vec4'>;
    w3: Node<'vec4'>;
    w4: Node<'vec4'>;
  } {
    if (this.isWebGPU && this.decalSsboReadNode) {
      const base = decalIdx.mul(uint(CLUSTER_DECAL_VEC4_STRIDE));
      return {
        w0: this.decalSsboReadNode.element(base) as unknown as Node<'vec4'>,
        w1: this.decalSsboReadNode.element(base.add(uint(1))) as unknown as Node<'vec4'>,
        w2: this.decalSsboReadNode.element(base.add(uint(2))) as unknown as Node<'vec4'>,
        w3: this.decalSsboReadNode.element(base.add(uint(3))) as unknown as Node<'vec4'>,
        w4: this.decalSsboReadNode.element(base.add(uint(4))) as unknown as Node<'vec4'>,
      };
    }
    const tex = this.decalDataTex!;
    const y = decalIdx.toInt();
    return {
      w0: textureLoad(tex, ivec2(int(0), y)) as unknown as Node<'vec4'>,
      w1: textureLoad(tex, ivec2(int(1), y)) as unknown as Node<'vec4'>,
      w2: textureLoad(tex, ivec2(int(2), y)) as unknown as Node<'vec4'>,
      w3: textureLoad(tex, ivec2(int(3), y)) as unknown as Node<'vec4'>,
      w4: textureLoad(tex, ivec2(int(4), y)) as unknown as Node<'vec4'>,
    };
  }

  public tslIsReversedDepth(): Node<'bool'> {
    return (this.uReversedDepth as unknown as Node<'float'>).greaterThan(float(0.5));
  }

  public tslFetchShadowRect(shadowSlot: Node<'uint'>): Node<'vec4'> {
    if (this.isWebGPU && this.shadowRectSsboReadNode) {
      return this.shadowRectSsboReadNode.element(shadowSlot) as unknown as Node<'vec4'>;
    }
    return this.shadowRectUboNode!.element(shadowSlot) as unknown as Node<'vec4'>;
  }

  public tslFetchShadowMatrix(shadowSlot: Node<'uint'>): Node<'mat4'> {
    const base = shadowSlot.mul(uint(CLUSTER_SHADOW_MATRIX_VEC4_STRIDE));
    if (this.isWebGPU && this.shadowMatrixSsboReadNode) {
      const c0 = this.shadowMatrixSsboReadNode.element(base) as unknown as Node<'vec4'>;
      const c1 = this.shadowMatrixSsboReadNode.element(base.add(uint(1))) as unknown as Node<'vec4'>;
      const c2 = this.shadowMatrixSsboReadNode.element(base.add(uint(2))) as unknown as Node<'vec4'>;
      const c3 = this.shadowMatrixSsboReadNode.element(base.add(uint(3))) as unknown as Node<'vec4'>;
      return mat4(c0, c1, c2, c3) as unknown as Node<'mat4'>;
    }
    const ubo = this.shadowMatrixUboNode!;
    const c0 = ubo.element(base) as unknown as Node<'vec4'>;
    const c1 = ubo.element(base.add(uint(1))) as unknown as Node<'vec4'>;
    const c2 = ubo.element(base.add(uint(2))) as unknown as Node<'vec4'>;
    const c3 = ubo.element(base.add(uint(3))) as unknown as Node<'vec4'>;
    return mat4(c0, c1, c2, c3) as unknown as Node<'mat4'>;
  }

  public tslFetchShadowNormalBias(shadowSlot: Node<'uint'>): Node<'float'> {
    const v = this.shadowNormalBiasUboNode.element(
      shadowSlot.shiftRight(uint(2)),
    ) as unknown as Node<'vec4'>;
    const lane = bitAnd(shadowSlot, uint(3));
    return select(
      lane.equal(uint(0)),
      v.x,
      select(lane.equal(uint(1)), v.y, select(lane.equal(uint(2)), v.z, v.w)),
    ) as unknown as Node<'float'>;
  }

  private ensureShadowAtlasAllocated(): THREE.RenderTarget {
    if (this.shadowAtlasRT && this.shadowAtlasDepthTex) {
      return this.shadowAtlasRT;
    }
    const depthTex = new THREE.DepthTexture(SHADOW_ATLAS_SIZE, SHADOW_ATLAS_SIZE);
    depthTex.name = 'ClusteredLocalSpotShadowAtlasDepth';
    depthTex.format = THREE.DepthFormat;
    depthTex.type = this.reversedDepthBuffer ? THREE.FloatType : THREE.UnsignedIntType;
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    depthTex.compareFunction = null;
    depthTex.generateMipmaps = false;

    const rt = new THREE.RenderTarget(SHADOW_ATLAS_SIZE, SHADOW_ATLAS_SIZE, {
      count: 0,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: depthTex,
    });
    this.shadowAtlasDepthTex = depthTex;
    this.shadowAtlasRT = rt;
    (this.shadowAtlasDepthNode as unknown as { value: THREE.Texture }).value = depthTex;
    return rt;
  }

  /**
   * Attaches clustered OBB PBR decals + Mikkelsen (2020) order-independent surface-gradient
   * normal composition to any `MeshStandardNodeMaterial` using a single shared `.once()` loop.
   * Zero extra texture taps when `uActiveDecalCount === 0` or no decals overlap the pixel tile/Z-bin.
   */
  public applyDecalsToNodeMaterial(mat: MeshStandardNodeMaterial): MeshStandardNodeMaterial {
    if (mat.userData?.clusteredDecalsApplied === true) {
      return mat;
    }

    const baseColorNode = (mat.colorNode ?? materialColor) as unknown as Node<'vec3'>;
    const baseRoughnessNode = (mat.roughnessNode ?? materialRoughness) as unknown as Node<'float'>;
    const baseMetalnessNode = (mat.metalnessNode ?? materialMetalness) as unknown as Node<'float'>;
    const hasCustomNormalNode = mat.normalNode !== null && mat.normalNode !== undefined;
    const baseViewNormalNode = (
      hasCustomNormalNode
        ? mat.normalNode
        : mat.normalMap || mat.bumpMap
          ? materialNormal
          : normalViewGeometry
    ) as unknown as Node<'vec3'>;

    // Single shared Z-bin + 2D tile bitmask traversal executed ONCE per fragment via `.once()`
    const evaluateDecalsOnce = (
      Fn((builder: NodeBuilder) => {
        const ctx = (
          builder as unknown as {
            context?: Record<string, Node<'float'> | undefined>;
          }
        )?.context;
        const taaMipScale = ctx?.taaMipScale;
        const taaDataMipScale = ctx?.taaDataMipScale ?? taaMipScale;

        const albedoAccum = vec3(0.0, 0.0, 0.0).toVar();
        const albedoTrans = float(1.0).toVar();
        const rmAccum = vec2(0.0, 0.0).toVar();
        const rmTrans = float(1.0).toVar();
        const volGradAccum = vec3(0.0, 0.0, 0.0).toVar();

        // Compute world-space screen derivatives in strictly uniform control flow BEFORE
        // any Z-bin / tile / OBB inside branches to avoid WGSL uniformity traps & mip-fringing.
        const worldP4 = vec4(positionWorld, float(1.0)).toConst();
        const dWorldPosDx = dFdx(worldP4.xyz).toConst();
        const dWorldPosDy = dFdy(worldP4.xyz).toConst();

        const activeDecals = this.uActiveDecalCount as unknown as Node<'uint'>;
        If(activeDecals.greaterThan(uint(0)), () => {
          const zRangeWord = this.tslReadZBinDecalWord();
          const minIdx = zRangeWord.bitAnd(uint(0xffff));
          const maxIdx = zRangeWord.shiftRight(uint(16)).bitAnd(uint(0xffff));

          If(minIdx.lessThanEqual(maxIdx), () => {
            const tileMaskVec = this.tslReadTileDecalWords();
            const minWord = minIdx.shiftRight(uint(5));
            const maxWord = (min as unknown as (a: Node<'uint'>, b: Node<'uint'>) => Node<'uint'>)(
              (max as unknown as (a: Node<'uint'>, b: Node<'uint'>) => Node<'uint'>)(
                minWord,
                maxIdx.shiftRight(uint(5)),
              ),
              uint(7),
            );

            namedUintLoop(
              { name: 'wordIdx', start: minWord, end: maxWord, type: 'uint', condition: '<=' },
              ({ wordIdx: wIdx }) => {
                const w04 = select(wIdx.equal(uint(0)), tileMaskVec.lo.x,
                  select(wIdx.equal(uint(1)), tileMaskVec.lo.y,
                    select(wIdx.equal(uint(2)), tileMaskVec.lo.z, tileMaskVec.lo.w)));
                const w48 = select(wIdx.equal(uint(4)), tileMaskVec.hi.x,
                  select(wIdx.equal(uint(5)), tileMaskVec.hi.y,
                    select(wIdx.equal(uint(6)), tileMaskVec.hi.z, tileMaskVec.hi.w)));
                const wordMask = select(wIdx.lessThan(uint(4)), w04, w48).toVar();

                If(wIdx.equal(minWord), () => {
                  wordMask.assign(bitAnd(wordMask, uint(0xffffffff).shiftLeft(minIdx.bitAnd(uint(31)))));
                });
                If(wIdx.equal(maxWord), () => {
                  const endBit = maxIdx.bitAnd(uint(31));
                  const hiMask = select(
                    endBit.equal(uint(31)),
                    uint(0xffffffff),
                    uint(1).shiftLeft(endBit.add(uint(1))).sub(uint(1)),
                  );
                  wordMask.assign(bitAnd(wordMask, hiMask));
                });

                If(wordMask.notEqual(uint(0)), () => {
                  const baseIdx = wIdx.mul(uint(32)).toConst();
                  namedUintLoop(
                    { name: 'bit', start: uint(0), end: uint(32), type: 'uint', condition: '<' },
                    ({ bit: bIdx }) => {
                      If(bitAnd(wordMask, uint(1).shiftLeft(bIdx)).notEqual(uint(0)), () => {
                        const decalIdx = baseIdx.add(bIdx).toConst();
                        If(decalIdx.lessThan(activeDecals), () => {
                          const { w0, w1, w2, w3, w4 } = this.tslFetchDecalRecord(decalIdx);
                          const lx = dot(worldP4, w0);
                          const ly = dot(worldP4, w1);
                          const lz = dot(worldP4, w2);
                          const inside = abs(lx)
                            .lessThanEqual(float(1.0))
                            .and(abs(ly).lessThanEqual(float(1.0)))
                            .and(abs(lz).lessThanEqual(float(1.0)));

                          If(inside, () => {
                            const zFade = float(1.0).sub(smoothstep(float(0.7), float(1.0), abs(lz)));
                            const localUv = vec2(lx, ly).mul(0.5).add(0.5);
                            const atlasUv = w3.xy.add(localUv.mul(w3.zw)).toConst();

                            // Project uniform world-space derivatives onto local decal axes and clamp
                            // derivative magnitude (Wronski) to prevent horizon/silhouette mip-fringing.
                            const clampDecalGrad = (dWorld: Node<'vec3'>): Node<'vec2'> => {
                              const dLocal = vec2(
                                dot(dWorld, w0.xyz),
                                dot(dWorld, w1.xyz),
                              ).mul(0.5);
                              const gradLen = length(dLocal);
                              const clampScale = min(
                                float(1.0),
                                float(0.25).div(max(gradLen, float(1e-6))),
                              );
                              return dLocal.mul(clampScale).mul(w3.zw) as unknown as Node<'vec2'>;
                            };
                            const duvDx = clampDecalGrad(dWorldPosDx).toConst();
                            const duvDy = clampDecalGrad(dWorldPosDy).toConst();
                            const cDuvDx = taaMipScale
                              ? (duvDx.mul(taaMipScale) as unknown as Node<'vec2'>)
                              : duvDx;
                            const cDuvDy = taaMipScale
                              ? (duvDy.mul(taaMipScale) as unknown as Node<'vec2'>)
                              : duvDy;
                            const dDuvDx = taaDataMipScale
                              ? (duvDx.mul(taaDataMipScale) as unknown as Node<'vec2'>)
                              : duvDx;
                            const dDuvDy = taaDataMipScale
                              ? (duvDy.mul(taaDataMipScale) as unknown as Node<'vec2'>)
                              : duvDy;

                            const tintInt = uint(w4.x);
                            const tintRgb = vec3(
                              float(bitAnd(tintInt.shiftRight(uint(18)), uint(63))).div(63.0),
                              float(bitAnd(tintInt.shiftRight(uint(12)), uint(63))).div(63.0),
                              float(bitAnd(tintInt.shiftRight(uint(6)), uint(63))).div(63.0),
                            );
                            const opacity = float(bitAnd(tintInt, uint(63))).div(63.0);

                            const paramInt = uint(w4.y);
                            const roughScale = float(bitAnd(paramInt.shiftRight(uint(16)), uint(255))).div(255.0);
                            const metalScale = float(bitAnd(paramInt.shiftRight(uint(8)), uint(255))).div(255.0);
                            const flags = bitAnd(paramInt, uint(255));

                            const albedoTexel = this.decalAlbedoNode
                              .sample(atlasUv)
                              .grad(cDuvDx, cDuvDy) as unknown as Node<'vec4'>;
                            const alpha = clamp(albedoTexel.a.mul(opacity).mul(zFade), float(0.0), float(1.0)).toConst();

                            If(alpha.greaterThan(float(0.004)), () => {
                              const tintedRgb = tintRgb.mul(albedoTexel.rgb);
                              If(bitAnd(flags, uint(1)).notEqual(uint(0)), () => {
                                albedoAccum.assign(mix(albedoAccum, tintedRgb, alpha));
                                albedoTrans.mulAssign(float(1.0).sub(alpha));
                              });

                              If(bitAnd(flags, uint(4)).notEqual(uint(0)), () => {
                                const ormTexel = this.decalOrmNode
                                  .sample(atlasUv)
                                  .grad(dDuvDx, dDuvDy) as unknown as Node<'vec4'>;
                                rmAccum.x.assign(mix(rmAccum.x, ormTexel.g.mul(roughScale), alpha));
                                rmAccum.y.assign(mix(rmAccum.y, ormTexel.b.mul(metalScale), alpha));
                                rmTrans.mulAssign(float(1.0).sub(alpha));
                              });

                              if (this.quality !== 'mobile-balanced') {
                                If(bitAnd(flags, uint(2)).notEqual(uint(0)), () => {
                                  const nTs = (
                                    this.decalNormalNode
                                      .sample(atlasUv)
                                      .grad(dDuvDx, dDuvDy) as unknown as Node<'vec4'>
                                  ).xyz
                                    .mul(2.0)
                                    .sub(1.0);
                                  const deriv = nTs.xy.negate().div(max(nTs.z, float(0.05)));
                                  const tX = normalize(w0.xyz);
                                  const tY = normalize(w1.xyz);
                                  const worldGrad = tX.mul(deriv.x).add(tY.mul(deriv.y));
                                  volGradAccum.addAssign(worldGrad.mul(alpha.mul(w4.z)));
                                });
                              }
                            });
                          });
                        });
                      });
                    },
                  );
                });
              },
            );
          });
        });

        return (DecalEvalStruct as unknown as (fields: {
          albedoRgbAlpha: Node<'vec4'>;
          roughMetalWeight: Node<'vec3'>;
          worldGradXyz: Node<'vec3'>;
        }) => Node)({
          albedoRgbAlpha: vec4(albedoAccum, float(1.0).sub(albedoTrans)),
          roughMetalWeight: vec3(rmAccum.x, rmAccum.y, float(1.0).sub(rmTrans)),
          worldGradXyz: volGradAccum,
        });
      }) as unknown as {
        once: () => () => Node & { toVar: (name?: string) => Node };
      }
    )
      .once()()
      .toVar('clusteredDecalEval');

    const albedoData = evaluateDecalsOnce.get('albedoRgbAlpha') as unknown as Node<'vec4'>;
    const ormData = evaluateDecalsOnce.get('roughMetalWeight') as unknown as Node<'vec3'>;
    const gradData = evaluateDecalsOnce.get('worldGradXyz') as unknown as Node<'vec3'>;

    mat.colorNode = vec3(baseColorNode)
      .mul(float(1.0).sub(albedoData.w))
      .add(albedoData.xyz) as unknown as typeof mat.colorNode;

    mat.roughnessNode = float(baseRoughnessNode)
      .mul(float(1.0).sub(ormData.z))
      .add(ormData.x) as unknown as typeof mat.roughnessNode;

    mat.metalnessNode = float(baseMetalnessNode)
      .mul(float(1.0).sub(ormData.z))
      .add(ormData.y) as unknown as typeof mat.metalnessNode;

    if (this.quality !== 'mobile-balanced') {
      mat.normalNode = Fn(() => {
        const baseN = vec3(baseViewNormalNode.normalize()).toConst();
        const gradW = gradData.toConst();
        const outViewN = baseN.toVar();
        const activeDecals = this.uActiveDecalCount as unknown as Node<'uint'>;
        If(
          activeDecals.greaterThan(uint(0)).and(dot(gradW, gradW).greaterThan(float(1e-10))),
          () => {
            const viewGrad = cameraViewMatrix.mul(vec4(gradW, float(0.0))).xyz;
            const surfGradView = viewGrad.sub(baseN.mul(dot(baseN, viewGrad)));
            outViewN.assign(normalize(baseN.sub(surfGradView)));
          },
        );
        return outViewN;
      })() as unknown as typeof mat.normalNode;
    }

    mat.userData = { ...(mat.userData ?? {}), clusteredDecalsApplied: true };
    mat.needsUpdate = true;
    return mat;
  }

  /**
   * Transforms submitted lights/decals into camera view space, sorts by `minZ`,
   * populates Z-bin UBO + GPU storage/DataTextures, and dispatches either:
   * - WebGPU: `renderer.compute(computeNode, [ceil(tilesX/8), ceil(tilesY/8), 1])`
   * - WebGL 2: CPU `binSpheresToTilesCpu` + partial `gl.texSubImage2D`
   */
  public prepareAndDispatch(
    camera: THREE.Camera,
    renderer: WebGPURenderer | null,
    viewportWidth: number,
    viewportHeight: number,
  ): void {
    camera.updateMatrixWorld();
    if ('updateProjectionMatrix' in camera && typeof camera.updateProjectionMatrix === 'function') {
      camera.updateProjectionMatrix();
    }
    this.setViewportSize(viewportWidth, viewportHeight);

    const viewMat = camera.matrixWorldInverse;
    const ve = viewMat.elements;
    const pe = camera.projectionMatrix.elements;
    if (
      renderer &&
      typeof (renderer as unknown as { reversedDepthBuffer?: boolean }).reversedDepthBuffer ===
        'boolean'
    ) {
      this.reversedDepthBuffer = (
        renderer as unknown as { reversedDepthBuffer: boolean }
      ).reversedDepthBuffer;
    }
    (this.uReversedDepth as unknown as { value: number }).value = this.reversedDepthBuffer ? 1 : 0;
    (this.uViewMatrixUniform as unknown as { value: THREE.Matrix4 }).value.copy(viewMat);
    (this.uScreenDims as unknown as { value: THREE.Vector4 }).value.set(
      this.tileGrid.width,
      this.tileGrid.height,
      pe[0] ?? 1,
      pe[5] ?? 1,
    );
    (this.uProjOffsets as unknown as { value: THREE.Vector4 }).value.set(
      pe[8] ?? 0,
      pe[9] ?? 0,
      Math.abs(pe[15] ?? 0) > 0.5 ? 1 : 0,
      0,
    );

    // 1. Gather & transform active lights (clamped by quality preset cap)
    const rawLights = this.submittedLights;
    const lCap = Math.min(this.maxLightsAllowed, rawLights.length);
    this.activeLightSlice.length = 0;

    for (let i = 0; i < lCap; i++) {
      const l = rawLights[i]!;
      const radius = Math.max(0.05, l.radius);
      const px = l.position[0];
      const py = l.position[1];
      const pz = l.position[2];
      const vx = ve[0]! * px + ve[4]! * py + ve[8]! * pz + ve[12]!;
      const vy = ve[1]! * px + ve[5]! * py + ve[9]! * pz + ve[13]!;
      const vz = ve[2]! * px + ve[6]! * py + ve[10]! * pz + ve[14]!;
      const depth = -vz;
      if (depth + radius <= this.zNear || depth - radius >= this.zMax) continue;

      const slot = this.lightInputPool[this.activeLightSlice.length]!;
      slot.minZ = Math.max(this.zNear, depth - radius);
      slot.maxZ = Math.min(this.zMax, depth + radius);
      slot.vx = vx;
      slot.vy = vy;
      slot.vz = vz;
      slot.wx = px;
      slot.wy = py;
      slot.wz = pz;
      slot.radius = radius;

      if (typeof l.color === 'number') {
        this.scratchColor.setHex(l.color);
        slot.r = this.scratchColor.r * l.intensity;
        slot.g = this.scratchColor.g * l.intensity;
        slot.b = this.scratchColor.b * l.intensity;
      } else {
        slot.r = l.color[0] * l.intensity;
        slot.g = l.color[1] * l.intensity;
        slot.b = l.color[2] * l.intensity;
      }

      if (l.type === 'spot') {
        slot.typeInt = 1;
        const dx = l.direction?.[0] ?? 0;
        const dy = l.direction?.[1] ?? -1;
        const dz = l.direction?.[2] ?? 0;
        this.scratchDir.set(dx, dy, dz).normalize();
        slot.wdx = this.scratchDir.x;
        slot.wdy = this.scratchDir.y;
        slot.wdz = this.scratchDir.z;
        const dvx = ve[0]! * this.scratchDir.x + ve[4]! * this.scratchDir.y + ve[8]! * this.scratchDir.z;
        const dvy = ve[1]! * this.scratchDir.x + ve[5]! * this.scratchDir.y + ve[9]! * this.scratchDir.z;
        const dvz = ve[2]! * this.scratchDir.x + ve[6]! * this.scratchDir.y + ve[10]! * this.scratchDir.z;
        const dLen = Math.hypot(dvx, dvy, dvz) || 1;
        slot.dvx = dvx / dLen;
        slot.dvy = dvy / dLen;
        slot.dvz = dvz / dLen;

        const angle = l.angle ?? Math.PI / 4;
        const penumbra = clamp01(l.penumbra ?? 0.25);
        const outerCos = l.outerCos ?? Math.cos(angle);
        const innerCos = l.innerCos ?? Math.cos(angle * (1 - penumbra));
        slot.packedCos = packUint12PairToF32(
          Math.round(clamp01(Math.max(innerCos, outerCos + 1e-4)) * 4095),
          Math.round(clamp01(outerCos) * 4095),
        );
        slot.fovDeg = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(2 * angle), 1, 175);
        slot.castShadow = Boolean(l.castShadow);
        slot.shadowResolution = l.shadowResolution ?? 512;
        slot.shadowBias = l.shadowBias ?? -0.0005;
        slot.shadowNormalBias = l.shadowNormalBias ?? 0.02;
        slot.shadowSlot1Based = 0;
      } else {
        slot.typeInt = 0;
        slot.dvx = 0;
        slot.dvy = -1;
        slot.dvz = 0;
        slot.packedCos = 0;
        slot.castShadow = false;
        slot.shadowSlot1Based = 0;
      }
      this.activeLightSlice.push(slot);
    }

    this.activeLightSlice.sort((a, b) => a.minZ - b.minZ);
    const activeLights = this.activeLightSlice.length;
    this.activeLightCount = activeLights;
    (this.uActiveLightCount as unknown as { value: number }).value = activeLights;

    // 1b. Allocate pooled 2048x2048 spot shadow atlas tiles if any active spot casts shadows
    this.shadowAllocRequestScratch.length = 0;
    this.shadowRectsActive.length = 0;
    for (let i = 0; i < activeLights; i++) {
      const s = this.activeLightSlice[i]!;
      if (s.typeInt === 1 && s.castShadow) {
        this.shadowAllocRequestScratch.push({
          lightIndex: i,
          resolution: s.shadowResolution,
        });
      }
    }

    if (this.shadowAllocRequestScratch.length > 0) {
      this.ensureShadowAtlasAllocated();
      const rects = allocateShadowAtlasRects(
        this.shadowAllocRequestScratch,
        SHADOW_ATLAS_SIZE,
        CLUSTER_MAX_SHADOWED_LIGHTS,
      );
      this.activeShadowedCount = rects.length;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i]!;
        this.shadowRectsActive.push(r);
        const s = this.activeLightSlice[r.lightIndex]!;
        s.shadowSlot1Based = r.slot + 1;
        s.typeInt = 1 | (s.shadowSlot1Based << 1);

        const cam = this.shadowCamPool[r.slot]!;
        const near = Math.max(0.05, Math.min(0.25, s.radius * 0.01));
        const far = Math.max(near + 0.5, s.radius);
        cam.fov = s.fovDeg;
        cam.aspect = 1;
        cam.near = near;
        cam.far = far;
        cam.coordinateSystem = this.isWebGPU
          ? THREE.WebGPUCoordinateSystem
          : THREE.WebGLCoordinateSystem;
        (cam as unknown as { _reversedDepth: boolean })._reversedDepth =
          this.reversedDepthBuffer;
        cam.position.set(s.wx, s.wy, s.wz);
        if (Math.abs(s.wdy) > 0.99) {
          cam.up.set(0, 0, 1);
        } else {
          cam.up.set(0, 1, 0);
        }
        this.scratchVec.set(s.wx + s.wdx, s.wy + s.wdy, s.wz + s.wdz);
        cam.lookAt(this.scratchVec);
        cam.updateMatrixWorld(true);
        cam.updateProjectionMatrix();

        this.scratchMat4.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
        const sme = this.scratchMat4.elements;
        if (!this.isWebGPU && !this.reversedDepthBuffer) {
          sme[2] = 0.5 * sme[2]! + 0.5 * sme[3]!;
          sme[6] = 0.5 * sme[6]! + 0.5 * sme[7]!;
          sme[10] = 0.5 * sme[10]! + 0.5 * sme[11]!;
          sme[14] = 0.5 * sme[14]! + 0.5 * sme[15]!;
        }
        this.shadowMatrixBufferF32.set(sme, r.slot * 16);
        if (this.shadowMatrixUboVec4s) {
          const mBase = r.slot * CLUSTER_SHADOW_MATRIX_VEC4_STRIDE;
          this.shadowMatrixUboVec4s[mBase]!.set(sme[0]!, sme[1]!, sme[2]!, sme[3]!);
          this.shadowMatrixUboVec4s[mBase + 1]!.set(sme[4]!, sme[5]!, sme[6]!, sme[7]!);
          this.shadowMatrixUboVec4s[mBase + 2]!.set(sme[8]!, sme[9]!, sme[10]!, sme[11]!);
          this.shadowMatrixUboVec4s[mBase + 3]!.set(sme[12]!, sme[13]!, sme[14]!, sme[15]!);
        }

        const rectBase = r.slot * 4;
        this.shadowRectBufferF32[rectBase] = r.u0;
        this.shadowRectBufferF32[rectBase + 1] = r.v0;
        this.shadowRectBufferF32[rectBase + 2] = r.uvScale;
        this.shadowRectBufferF32[rectBase + 3] = s.shadowBias;
        if (this.shadowRectUboVec4s) {
          this.shadowRectUboVec4s[r.slot]!.set(r.u0, r.v0, r.uvScale, s.shadowBias);
        }

        const nbVec = this.shadowNormalBiasVec4s[r.slot >>> 2]!;
        const lane = r.slot & 3;
        if (lane === 0) nbVec.x = s.shadowNormalBias;
        else if (lane === 1) nbVec.y = s.shadowNormalBias;
        else if (lane === 2) nbVec.z = s.shadowNormalBias;
        else nbVec.w = s.shadowNormalBias;
      }
    } else {
      this.activeShadowedCount = 0;
    }

    for (let i = 0; i < activeLights; i++) {
      const s = this.activeLightSlice[i]!;
      const fBase = i * CLUSTER_LIGHT_VEC4_STRIDE * 4;
      this.lightBufferF32[fBase] = s.vx;
      this.lightBufferF32[fBase + 1] = s.vy;
      this.lightBufferF32[fBase + 2] = s.vz;
      this.lightBufferF32[fBase + 3] = s.radius;
      this.lightBufferF32[fBase + 4] = s.r;
      this.lightBufferF32[fBase + 5] = s.g;
      this.lightBufferF32[fBase + 6] = s.b;
      this.lightBufferF32[fBase + 7] = s.typeInt;
      this.lightBufferF32[fBase + 8] = s.dvx;
      this.lightBufferF32[fBase + 9] = s.dvy;
      this.lightBufferF32[fBase + 10] = s.dvz;
      this.lightBufferF32[fBase + 11] = s.packedCos;

      const sBase = i * 4;
      this.lightViewSpheresF32[sBase] = s.vx;
      this.lightViewSpheresF32[sBase + 1] = s.vy;
      this.lightViewSpheresF32[sBase + 2] = s.vz;
      this.lightViewSpheresF32[sBase + 3] = s.radius;
    }

    // 2. Gather & transform active OBB decals
    const rawDecals = this.submittedDecals;
    const dCap = Math.min(this.maxDecalsAllowed, rawDecals.length);
    this.activeDecalSlice.length = 0;

    for (let i = 0; i < dCap; i++) {
      const d = rawDecals[i]!;
      const hx = Math.max(0.02, d.halfExtents[0]);
      const hy = Math.max(0.02, d.halfExtents[1]);
      const hz = Math.max(0.02, d.halfExtents[2]);
      const radius = Math.hypot(hx, hy, hz);
      const px = d.position[0];
      const py = d.position[1];
      const pz = d.position[2];
      const vx = ve[0]! * px + ve[4]! * py + ve[8]! * pz + ve[12]!;
      const vy = ve[1]! * px + ve[5]! * py + ve[9]! * pz + ve[13]!;
      const vz = ve[2]! * px + ve[6]! * py + ve[10]! * pz + ve[14]!;
      const depth = -vz;
      if (depth + radius <= this.zNear || depth - radius >= this.zMax) continue;

      if (d.rotationQuat) {
        this.scratchQuat.set(
          d.rotationQuat[0],
          d.rotationQuat[1],
          d.rotationQuat[2],
          d.rotationQuat[3],
        ).normalize();
      } else {
        this.scratchQuat.identity();
      }
      this.scratchVec.set(px, py, pz);
      this.scratchDir.set(hx, hy, hz);
      this.scratchMat4.compose(this.scratchVec, this.scratchQuat, this.scratchDir).invert();
      const me = this.scratchMat4.elements;

      const slot = this.decalInputPool[this.activeDecalSlice.length]!;
      slot.minZ = Math.max(this.zNear, depth - radius);
      slot.maxZ = Math.min(this.zMax, depth + radius);
      slot.vx = vx;
      slot.vy = vy;
      slot.vz = vz;
      slot.radius = radius;

      slot.r0x = me[0]!; slot.r0y = me[4]!; slot.r0z = me[8]!; slot.r0w = me[12]!;
      slot.r1x = me[1]!; slot.r1y = me[5]!; slot.r1z = me[9]!; slot.r1w = me[13]!;
      slot.r2x = me[2]!; slot.r2y = me[6]!; slot.r2z = me[10]!; slot.r2w = me[14]!;

      slot.u0 = d.atlasRect?.[0] ?? 0;
      slot.v0 = d.atlasRect?.[1] ?? 0;
      slot.us = d.atlasRect?.[2] ?? 1;
      slot.vs = d.atlasRect?.[3] ?? 1;

      let tr = 1, tg = 1, tb = 1;
      if (typeof d.tint === 'number') {
        this.scratchColor.setHex(d.tint);
        tr = this.scratchColor.r;
        tg = this.scratchColor.g;
        tb = this.scratchColor.b;
      } else if (d.tint) {
        tr = d.tint[0];
        tg = d.tint[1];
        tb = d.tint[2];
      }
      slot.packedTint = packRgba6ToF32(tr, tg, tb, d.opacity ?? 1.0);
      const flags =
        (d.blendAlbedo !== false ? 1 : 0) |
        (d.blendNormal !== false ? 2 : 0) |
        (d.blendOrm !== false ? 4 : 0);
      slot.packedParams = packParams888ToF32(d.roughness ?? 0.65, d.metalness ?? 0.05, flags);
      slot.normalStrength = d.normalStrength ?? 1.0;

      this.activeDecalSlice.push(slot);
    }

    this.activeDecalSlice.sort((a, b) => a.minZ - b.minZ);
    const activeDecals = this.activeDecalSlice.length;
    this.activeDecalCount = activeDecals;
    (this.uActiveDecalCount as unknown as { value: number }).value = activeDecals;

    for (let i = 0; i < activeDecals; i++) {
      const s = this.activeDecalSlice[i]!;
      const fBase = i * CLUSTER_DECAL_VEC4_STRIDE * 4;
      this.decalBufferF32[fBase] = s.r0x;
      this.decalBufferF32[fBase + 1] = s.r0y;
      this.decalBufferF32[fBase + 2] = s.r0z;
      this.decalBufferF32[fBase + 3] = s.r0w;
      this.decalBufferF32[fBase + 4] = s.r1x;
      this.decalBufferF32[fBase + 5] = s.r1y;
      this.decalBufferF32[fBase + 6] = s.r1z;
      this.decalBufferF32[fBase + 7] = s.r1w;
      this.decalBufferF32[fBase + 8] = s.r2x;
      this.decalBufferF32[fBase + 9] = s.r2y;
      this.decalBufferF32[fBase + 10] = s.r2z;
      this.decalBufferF32[fBase + 11] = s.r2w;
      this.decalBufferF32[fBase + 12] = s.u0;
      this.decalBufferF32[fBase + 13] = s.v0;
      this.decalBufferF32[fBase + 14] = s.us;
      this.decalBufferF32[fBase + 15] = s.vs;
      this.decalBufferF32[fBase + 16] = s.packedTint;
      this.decalBufferF32[fBase + 17] = s.packedParams;
      this.decalBufferF32[fBase + 18] = s.normalStrength;
      this.decalBufferF32[fBase + 19] = s.radius;

      const sBase = i * 4;
      this.decalViewSpheresF32[sBase] = s.vx;
      this.decalViewSpheresF32[sBase + 1] = s.vy;
      this.decalViewSpheresF32[sBase + 2] = s.vz;
      this.decalViewSpheresF32[sBase + 3] = s.radius;
    }

    // 3. Build ZBinBuffer (256 bins x [lightMinMax, decalMinMax]) -> uvec4[128] UBO
    computeZBinRanges(this.activeLightSlice, activeLights, this.zBinWordsU32, 0, this.zNear, this.zMax);
    computeZBinRanges(this.activeDecalSlice, activeDecals, this.zBinWordsU32, 1, this.zNear, this.zMax);
    for (let i = 0; i < CLUSTER_ZBIN_UBO_VEC4_COUNT; i++) {
      const w = i * 4;
      this.zBinVec4s[i]!.set(
        this.zBinWordsU32[w]!,
        this.zBinWordsU32[w + 1]!,
        this.zBinWordsU32[w + 2]!,
        this.zBinWordsU32[w + 3]!,
      );
    }

    // 4. Upload buffers and bin tiles on GPU (WebGPU) or CPU + texSubImage2D (WebGL 2)
    if (this.isWebGPU) {
      if (this.lightSsboAttr && activeLights > 0) {
        this.lightSsboAttr.clearUpdateRanges();
        this.lightSsboAttr.addUpdateRange(0, activeLights * CLUSTER_LIGHT_VEC4_STRIDE * 4);
        this.lightSsboAttr.needsUpdate = true;
      }
      if (this.decalSsboAttr && activeDecals > 0) {
        this.decalSsboAttr.clearUpdateRanges();
        this.decalSsboAttr.addUpdateRange(0, activeDecals * CLUSTER_DECAL_VEC4_STRIDE * 4);
        this.decalSsboAttr.needsUpdate = true;
      }
      if (this.activeShadowedCount > 0) {
        if (this.shadowMatrixSsboAttr) {
          this.shadowMatrixSsboAttr.clearUpdateRanges();
          this.shadowMatrixSsboAttr.addUpdateRange(0, this.activeShadowedCount * 16);
          this.shadowMatrixSsboAttr.needsUpdate = true;
        }
        if (this.shadowRectSsboAttr) {
          this.shadowRectSsboAttr.clearUpdateRanges();
          this.shadowRectSsboAttr.addUpdateRange(0, this.activeShadowedCount * 4);
          this.shadowRectSsboAttr.needsUpdate = true;
        }
      }
      if (renderer && this.computeNode) {
        const groupsX = Math.max(1, Math.ceil(this.tileGrid.tilesX / 8));
        const groupsY = Math.max(1, Math.ceil(this.tileGrid.tilesY / 8));
        renderer.compute(this.computeNode, [groupsX, groupsY, 1]);
      }
      return;
    }

    // WebGL 2 parity path: CPU tile-frustum sphere binning + partial texSubImage2D
    binSpheresToTilesCpu(
      this.lightViewSpheresF32,
      activeLights,
      this.decalViewSpheresF32,
      activeDecals,
      this.tileGrid,
      pe,
      this.tileBitmaskU32,
      this.zNear,
      this.zMax,
    );

    if (renderer) {
      if (activeLights > 0 && this.lightDataTex) {
        this.uploadWebgl2TextureRows(
          renderer,
          this.lightDataTex,
          CLUSTER_LIGHT_VEC4_STRIDE,
          activeLights,
          this.lightBufferF32,
          false,
        );
      }
      if (activeDecals > 0 && this.decalDataTex) {
        this.uploadWebgl2TextureRows(
          renderer,
          this.decalDataTex,
          CLUSTER_DECAL_VEC4_STRIDE,
          activeDecals,
          this.decalBufferF32,
          false,
        );
      }
      if (this.tileBitmaskDataTex && this.tileGrid.tileCount > 0) {
        this.uploadWebgl2TextureRows(
          renderer,
          this.tileBitmaskDataTex,
          CLUSTER_TILE_VEC4_STRIDE,
          this.tileGrid.tileCount,
          this.tileBitmaskU32,
          true,
        );
      }
    }
  }

  /**
   * Renders depth tiles for all active shadowed spot lights into the lazily allocated
   * pooled `2048×2048` depth `RenderTarget` before the main scene pass.
   * Returns the number of shadow tiles rendered (`0` when no local lights cast shadows).
   */
  public renderLocalShadowAtlas(scene: THREE.Scene, renderer: WebGPURenderer): number {
    if (this.activeShadowedCount <= 0) {
      return 0;
    }

    const atlasRT = this.ensureShadowAtlasAllocated();
    if (!this.shadowDepthMaterial) {
      const mat = new NodeMaterial();
      mat.colorNode = vec4(0, 0, 0, 1);
      (mat as unknown as { isShadowPassMaterial: boolean }).isShadowPassMaterial = true;
      mat.name = 'ClusteredSpotShadowDepthMaterial';
      mat.blending = THREE.NoBlending;
      mat.fog = false;
      this.shadowDepthMaterial = mat;
    }

    const rAny = renderer as unknown as {
      getRenderTarget?: () => THREE.RenderTarget | null;
      getActiveCubeFace?: () => number;
      getActiveMipmapLevel?: () => number;
      getRenderObjectFunction?: () => unknown;
      setRenderObjectFunction?: (fn: unknown) => void;
      setRenderTarget?: (rt: THREE.RenderTarget | null, face?: number, mip?: number) => void;
      clearDepth?: () => void;
      renderObject?: (
        obj: THREE.Object3D,
        sc: THREE.Scene,
        cam: THREE.Camera,
        geom: THREE.BufferGeometry,
        mat: THREE.Material,
        grp: unknown,
        lights: unknown,
        clip: unknown,
        passId: unknown,
      ) => void;
      autoClear: boolean;
      autoClearColor: boolean;
      autoClearDepth: boolean;
      autoClearStencil: boolean;
      render: (sc: THREE.Scene, cam: THREE.Camera) => void;
    };

    const prevTarget = rAny.getRenderTarget?.() ?? null;
    const prevCubeFace = rAny.getActiveCubeFace?.() ?? 0;
    const prevMipLevel = rAny.getActiveMipmapLevel?.() ?? 0;
    const prevRenderObjectFn = rAny.getRenderObjectFunction?.() ?? null;
    const prevAutoClear = rAny.autoClear;
    const prevAutoClearColor = rAny.autoClearColor;
    const prevAutoClearDepth = rAny.autoClearDepth;
    const prevAutoClearStencil = rAny.autoClearStencil;
    const prevOverrideMat = scene.overrideMaterial;
    const prevBg = scene.background;
    const prevBgNode = (scene as unknown as { backgroundNode?: unknown }).backgroundNode;
    const prevSceneMatrixAuto = scene.matrixWorldAutoUpdate;

    this.scratchViewport.copy(atlasRT.viewport);
    this.scratchScissor.copy(atlasRT.scissor);
    const prevScissorTest = atlasRT.scissorTest;

    let renderedTiles = 0;
    try {
      scene.updateMatrixWorld();
      scene.overrideMaterial = this.shadowDepthMaterial;
      scene.background = null;
      (scene as unknown as { backgroundNode?: unknown }).backgroundNode = null;
      scene.matrixWorldAutoUpdate = false;

      if (typeof rAny.setRenderObjectFunction === 'function' && typeof rAny.renderObject === 'function') {
        const defaultRenderObj = rAny.renderObject.bind(renderer);
        rAny.setRenderObjectFunction(
          (
            object: THREE.Object3D,
            sc: THREE.Scene,
            cam: THREE.Camera,
            geom: THREE.BufferGeometry,
            mat: THREE.Material,
            grp: unknown,
            lights: unknown,
            clip: unknown,
            passId: unknown,
          ) => {
            if (object.castShadow === true) {
              object.onBeforeShadow(
                renderer as unknown as THREE.WebGLRenderer,
                sc,
                cam,
                cam,
                geom,
                sc.overrideMaterial!,
                grp as THREE.Group,
              );
              defaultRenderObj(object, sc, cam, geom, mat, grp, lights, clip, passId);
              object.onAfterShadow(
                renderer as unknown as THREE.WebGLRenderer,
                sc,
                cam,
                cam,
                geom,
                sc.overrideMaterial!,
                grp as THREE.Group,
              );
            }
          },
        );
      }

      rAny.setRenderTarget?.(atlasRT);
      atlasRT.scissorTest = false;
      atlasRT.scissor.set(0, 0, SHADOW_ATLAS_SIZE, SHADOW_ATLAS_SIZE);
      atlasRT.viewport.set(0, 0, SHADOW_ATLAS_SIZE, SHADOW_ATLAS_SIZE);
      (
        rAny as {
          backend?: { state?: { setScissorTest?: (enabled: boolean) => void } };
        }
      ).backend?.state?.setScissorTest?.(false);
      rAny.clearDepth?.();

      rAny.autoClear = false;
      rAny.autoClearColor = false;
      rAny.autoClearDepth = false;
      rAny.autoClearStencil = false;

      for (let i = 0; i < this.shadowRectsActive.length; i++) {
        const rect = this.shadowRectsActive[i]!;
        const spotCam = this.shadowCamPool[rect.slot]!;
        atlasRT.viewport.set(rect.px, rect.py, rect.resolution, rect.resolution);
        atlasRT.scissor.set(rect.px, rect.py, rect.resolution, rect.resolution);
        atlasRT.scissorTest = true;
        rAny.render(scene, spotCam);
        renderedTiles += 1;
      }
    } finally {
      atlasRT.viewport.copy(this.scratchViewport);
      atlasRT.scissor.copy(this.scratchScissor);
      atlasRT.scissorTest = prevScissorTest;
      scene.overrideMaterial = prevOverrideMat;
      scene.background = prevBg;
      (scene as unknown as { backgroundNode?: unknown }).backgroundNode = prevBgNode;
      scene.matrixWorldAutoUpdate = prevSceneMatrixAuto;
      rAny.setRenderObjectFunction?.(prevRenderObjectFn);
      rAny.autoClear = prevAutoClear;
      rAny.autoClearColor = prevAutoClearColor;
      rAny.autoClearDepth = prevAutoClearDepth;
      rAny.autoClearStencil = prevAutoClearStencil;
      rAny.setRenderTarget?.(prevTarget, prevCubeFace, prevMipLevel);
    }

    return renderedTiles;
  }

  private uploadWebgl2TextureRows(
    renderer: WebGPURenderer,
    tex: THREE.DataTexture,
    width: number,
    rows: number,
    data: ArrayBufferView,
    isIntegerU32: boolean,
  ): void {
    const rendererInternal = renderer as unknown as {
      _textures?: {
        get?: (obj: THREE.Texture) => { isDefaultTexture?: boolean } | undefined;
      };
      backend?: {
        gl?: WebGL2RenderingContext;
        state?: {
          bindTexture?: (webglType: number, webglTexture: WebGLTexture, webglSlot?: number) => void;
          unbindTexture?: () => void;
          pixelStorei?: (pname: number, param: number | boolean) => void;
        };
        get?: (obj: THREE.Texture) => {
          textureGPU?: WebGLTexture | null;
          texture?: WebGLTexture | null;
        } | undefined;
      };
    };

    const backend = rendererInternal.backend;
    const gl = backend?.gl;
    const texProps = backend?.get?.(tex);
    const gpuTex = texProps?.textureGPU ?? texProps?.texture;
    const isDefaultTexture = rendererInternal._textures?.get?.(tex)?.isDefaultTexture === true;

    if (!gl || !gpuTex || tex.version <= 0 || isDefaultTexture) {
      tex.needsUpdate = true;
      return;
    }

    if (typeof gl.PIXEL_UNPACK_BUFFER === 'number' && typeof gl.bindBuffer === 'function') {
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    }
    if (typeof backend?.state?.bindTexture === 'function') {
      backend.state.bindTexture(gl.TEXTURE_2D, gpuTex);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, gpuTex);
    }

    const hasStatePixelStore = typeof backend?.state?.pixelStorei === 'function';
    let prevFlipY: unknown;
    let prevPremul: unknown;
    let prevAlign: unknown;
    let prevRowLen: unknown;
    let prevSkipPixels: unknown;
    let prevSkipRows: unknown;
    const hasGetParam = !hasStatePixelStore && typeof gl.getParameter === 'function';

    if (hasStatePixelStore) {
      backend!.state!.pixelStorei!(gl.UNPACK_FLIP_Y_WEBGL, false);
      backend!.state!.pixelStorei!(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      backend!.state!.pixelStorei!(gl.UNPACK_ALIGNMENT, 4);
      if (typeof gl.UNPACK_ROW_LENGTH === 'number') {
        backend!.state!.pixelStorei!(gl.UNPACK_ROW_LENGTH, 0);
      }
      if (typeof gl.UNPACK_SKIP_PIXELS === 'number') {
        backend!.state!.pixelStorei!(gl.UNPACK_SKIP_PIXELS, 0);
      }
      if (typeof gl.UNPACK_SKIP_ROWS === 'number') {
        backend!.state!.pixelStorei!(gl.UNPACK_SKIP_ROWS, 0);
      }
    } else {
      if (hasGetParam) {
        prevFlipY = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
        prevPremul = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);
        prevAlign = gl.getParameter(gl.UNPACK_ALIGNMENT);
        if (typeof gl.UNPACK_ROW_LENGTH === 'number') {
          prevRowLen = gl.getParameter(gl.UNPACK_ROW_LENGTH);
        }
        if (typeof gl.UNPACK_SKIP_PIXELS === 'number') {
          prevSkipPixels = gl.getParameter(gl.UNPACK_SKIP_PIXELS);
        }
        if (typeof gl.UNPACK_SKIP_ROWS === 'number') {
          prevSkipRows = gl.getParameter(gl.UNPACK_SKIP_ROWS);
        }
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      if (typeof gl.UNPACK_ROW_LENGTH === 'number') gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      if (typeof gl.UNPACK_SKIP_PIXELS === 'number') gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      if (typeof gl.UNPACK_SKIP_ROWS === 'number') gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }

    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      width,
      rows,
      isIntegerU32 ? gl.RGBA_INTEGER : gl.RGBA,
      isIntegerU32 ? gl.UNSIGNED_INT : gl.FLOAT,
      data,
    );

    if (!hasStatePixelStore && hasGetParam) {
      if (prevFlipY !== undefined) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlipY ? 1 : 0);
      if (prevPremul !== undefined) gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, prevPremul ? 1 : 0);
      if (typeof prevAlign === 'number') gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
      if (typeof gl.UNPACK_ROW_LENGTH === 'number' && typeof prevRowLen === 'number') {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, prevRowLen);
      }
      if (typeof gl.UNPACK_SKIP_PIXELS === 'number' && typeof prevSkipPixels === 'number') {
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, prevSkipPixels);
      }
      if (typeof gl.UNPACK_SKIP_ROWS === 'number' && typeof prevSkipRows === 'number') {
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, prevSkipRows);
      }
    }

    if (typeof backend?.state?.unbindTexture === 'function') {
      backend.state.unbindTexture();
    } else {
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  public dispose(): void {
    this.lightDataTex?.dispose();
    this.decalDataTex?.dispose();
    this.tileBitmaskDataTex?.dispose();
    this.shadowMatrixDataTex?.dispose();
    this.shadowRectDataTex?.dispose();
    this.shadowAtlasRT?.dispose();
    this.shadowAtlasDepthTex?.dispose();
    this.dummyShadowDepthRT.dispose();
    this.dummyShadowDepthTex.dispose();
    this.shadowDepthMaterial?.dispose();
    this.defaultAlbedoTex.dispose();
    this.defaultNormalTex.dispose();
    this.defaultOrmTex.dispose();
    this.lightMarker.dispose();
    this.computeNode?.dispose();
  }
}
