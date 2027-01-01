import type * as THREE from 'three';
import type { StorageBufferAttribute, WebGPURenderer } from 'three/webgpu';
import {
  GERRY_ABI_VERSION_MAJOR,
  RENDER_ANIM_HEADER_ALIGN,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_HEADER_BYTES,
  RENDER_ANIM_MAGIC,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_ALIGN,
  RENDER_ANIM_RECORD_BYTES,
  RENDER_ANIM_RECORD_FLOATS,
  RENDER_BUCKET_BYTE_OFFSETS,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_ENTITY_META_EPOCH_SHIFT,
  RENDER_ENTITY_META_INDEX_MASK,
  RENDER_ENTITY_META_MAX_ENTRIES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_HERO_MAX_COUNT,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTES,
  RENDER_HERO_TABLE_ALIGN,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTES,
  RENDER_HERO_TABLE_MAGIC,
  RENDER_INSTANCE_FLOATS,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
  RENDER_META_ABI_VERSION,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
  SIM_FEATURE_TABLE_ENTRY_ALIGN,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SIM_FEATURE_TABLE_MAX_ENTRIES,
  SimFeatureId,
} from '@gerry-engine/abi';
import type { BucketDrawCommand, WasmRenderSyncResult } from './types.js';

const HDR_WORDS = RENDER_FRAME_HEADER_BYTES >>> 2;
const HDR_W_MAGIC = RENDER_HEADER_BYTE_OFFSETS.magic >>> 2;
const HDR_W_ABI_VERSION = RENDER_HEADER_BYTE_OFFSETS.abiVersion >>> 2;
const HDR_W_FRAME_EPOCH = RENDER_HEADER_BYTE_OFFSETS.frameEpoch >>> 2;
const HDR_W_SIM_TICK = RENDER_HEADER_BYTE_OFFSETS.simTick >>> 2;
const HDR_W_VISIBLE_INSTANCE_COUNT = RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount >>> 2;
const HDR_W_ACTIVE_BUCKET_COUNT = RENDER_HEADER_BYTE_OFFSETS.activeBucketCount >>> 2;
const HDR_W_TOTAL_ENTITY_COUNT = RENDER_HEADER_BYTE_OFFSETS.totalEntityCount >>> 2;
const HDR_W_FRAME_FLAGS = RENDER_HEADER_BYTE_OFFSETS.frameFlags >>> 2;
const HDR_W_INSTANCE_BYTE_OFFSET = RENDER_HEADER_BYTE_OFFSETS.instanceByteOffset >>> 2;
const HDR_W_BUCKET_BYTE_OFFSET = RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset >>> 2;
const HDR_W_ENTITY_META_BYTE_OFFSET = RENDER_HEADER_BYTE_OFFSETS.entityMetaByteOffset >>> 2;
const HDR_W_INTERP_ALPHA = RENDER_HEADER_BYTE_OFFSETS.interpAlpha >>> 2;
const HDR_W_CAM_ORIGIN = RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar >>> 2;
const HDR_W_CAM_QUAT = RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat >>> 2;
const HDR_W_STATE_HASH_LO = RENDER_HEADER_BYTE_OFFSETS.stateHashLo >>> 2;
const HDR_W_STATE_HASH_HI = RENDER_HEADER_BYTE_OFFSETS.stateHashHi >>> 2;
const HDR_W_CAM_FOV_Y_RAD = RENDER_HEADER_BYTE_OFFSETS.cameraFovYRad >>> 2;
const HDR_W_CAM_ASPECT = RENDER_HEADER_BYTE_OFFSETS.cameraAspect >>> 2;
const HDR_W_CAM_NEAR = RENDER_HEADER_BYTE_OFFSETS.cameraNear >>> 2;
const HDR_W_SUBPIXEL_CULLED_COUNT = RENDER_HEADER_BYTE_OFFSETS.subpixelCulledCount >>> 2;
const HDR_W_CULL_DURATION_US_Q8 = RENDER_HEADER_BYTE_OFFSETS.cullDurationUsQ8 >>> 2;
const HDR_W_PHYSICS_AWAKE_COUNT = RENDER_HEADER_BYTE_OFFSETS.physicsAwakeCount >>> 2;
const BKT_W_META = RENDER_BUCKET_BYTE_OFFSETS.bucketId >>> 2;
const BKT_W_FIRST = RENDER_BUCKET_BYTE_OFFSETS.firstInstance >>> 2;
const BKT_W_COUNT = RENDER_BUCKET_BYTE_OFFSETS.instanceCount >>> 2;
const BKT_W_MESH_MAT = RENDER_BUCKET_BYTE_OFFSETS.meshAndMaterial >>> 2;

/** Instances packed per 2048-texel RGBA32F row (`2048 / 2 texels per record = 1024`). */
export const INSTANCES_PER_WEBGL2_ROW = RENDER_WEBGL2_TEX_WIDTH >>> 1;

/** Animated VAT records packed per 2048-texel RGBA32F row (`2048 / 1 texel per record = 2048`). */
export const ANIM_INSTANCES_PER_WEBGL2_ROW = RENDER_WEBGL2_TEX_WIDTH;

/** Height (`20` rows) for a 2048-wide RGBA32F DataTexture holding `RENDER_ANIM_MAX_INSTANCES` (`40,960`). */
export const RENDER_ANIM_WEBGL2_TEX_HEIGHT = Math.ceil(
  RENDER_ANIM_MAX_INSTANCES / ANIM_INSTANCES_PER_WEBGL2_ROW,
);

export interface RenderEntityMetaFeatureInfo {
  available: boolean;
  version: number;
  byteOffset: number;
  byteLength: number;
  entryCount: number;
}

export interface RenderEntityMetaSimExportsLike {
  readonly sim_feature_table_ptr?: () => number;
  readonly sim_feature_table_len?: () => number;
}

export interface RenderEntityMetaSource {
  readonly metaByteOffset?: number;
  readonly metaEntryCount?: number;
  readonly featureTablePtr?: number;
  readonly featureTableLen?: number;
  readonly simExports?: RenderEntityMetaSimExportsLike | null;
}

export interface RenderEntityMetaSyncTargets {
  readonly isWebGPU: boolean;
  readonly taaActive: boolean;
  readonly metaSsboAttr: StorageBufferAttribute | null;
}

export interface WasmEntityMetaSyncResult {
  available: boolean;
  uploaded: boolean;
  visibleInstanceCount: number;
  bufferRebound: boolean;
  uploadedBytes: number;
}

export interface DualTierGpuTargets {
  readonly isWebGPU: boolean;
  readonly renderer: WebGPURenderer | null;
  readonly ssboAttr: StorageBufferAttribute | null;
  readonly webglDataTex: THREE.DataTexture | null;
  readonly taaActive?: boolean;
  readonly metaSsboAttr?: StorageBufferAttribute | null;
  readonly metaSource?: RenderEntityMetaSource | null;
}

/** Decodes the 16-bit AoSoA entity slot index from a packed `RenderEntityMeta` word. */
export function decodeRenderEntityIndex(packedMeta: number): number {
  return (packedMeta >>> 0) & RENDER_ENTITY_META_INDEX_MASK;
}

/** Decodes the 16-bit discontinuity pose epoch from a packed `RenderEntityMeta` word. */
export function decodeRenderEntityPoseEpoch(packedMeta: number): number {
  return (packedMeta >>> RENDER_ENTITY_META_EPOCH_SHIFT) & 0xffff;
}

function clearMetaFeatureInfo(out: RenderEntityMetaFeatureInfo): RenderEntityMetaFeatureInfo {
  out.available = false;
  out.version = 0;
  out.byteOffset = 0;
  out.byteLength = 0;
  out.entryCount = 0;
  return out;
}

/**
 * Resolves `SimFeatureId.RenderEntityMeta` (`11`) from the Wasm simulation feature table.
 * Gracefully returns `{ available: false, ... }` with zero errors on WebGL 2 or older Wasm builds.
 */
export function resolveRenderEntityMetaFromFeatureTable(
  wasmMemory: WebAssembly.Memory,
  featureTableByteOffset: number,
  featureTableLength: number,
  out: RenderEntityMetaFeatureInfo = {
    available: false,
    version: 0,
    byteOffset: 0,
    byteLength: 0,
    entryCount: 0,
  },
  cachedDataView?: DataView | null,
): RenderEntityMetaFeatureInfo {
  clearMetaFeatureInfo(out);
  if (
    !Number.isFinite(featureTableByteOffset) ||
    !Number.isFinite(featureTableLength) ||
    featureTableByteOffset <= 0 ||
    featureTableLength <= 0
  ) {
    return out;
  }

  const tablePtr = featureTableByteOffset >>> 0;
  const tableLen = Math.min(SIM_FEATURE_TABLE_MAX_ENTRIES, featureTableLength >>> 0);
  if (tablePtr === 0 || tableLen === 0 || tablePtr % SIM_FEATURE_TABLE_ENTRY_ALIGN !== 0) {
    return out;
  }

  const rawBuf = wasmMemory.buffer;
  const tableBytes = tableLen * SIM_FEATURE_TABLE_ENTRY_BYTES;
  if (tablePtr + tableBytes > rawBuf.byteLength) {
    return out;
  }

  const dv =
    cachedDataView && cachedDataView.buffer === rawBuf
      ? cachedDataView
      : new DataView(rawBuf);

  for (let i = 0; i < tableLen; i++) {
    const base = tablePtr + i * SIM_FEATURE_TABLE_ENTRY_BYTES;
    const featureId = dv.getUint32(
      base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId,
      true,
    );
    if (featureId !== SimFeatureId.RenderEntityMeta) continue;

    const version = dv.getUint32(
      base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
      true,
    );
    const ptr = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, true);
    const len = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, true);

    if (
      version !== RENDER_META_ABI_VERSION ||
      ptr === 0 ||
      ptr % 4 !== 0 ||
      len < 4 ||
      ptr + len > rawBuf.byteLength
    ) {
      return out;
    }

    const entryCount = Math.min(RENDER_ENTITY_META_MAX_ENTRIES, Math.floor(len / 4));
    if (entryCount <= 0) {
      return out;
    }

    out.available = true;
    out.version = version;
    out.byteOffset = ptr;
    out.byteLength = entryCount * 4;
    out.entryCount = entryCount;
    return out;
  }

  return out;
}

/**
 * Resolves `RenderEntityMeta` bounds from an explicit byte offset, explicit feature-table pointers,
 * or Wasm `simExports` (`sim_feature_table_ptr`/`len`) with zero-error fallback when absent.
 */
export function resolveRenderEntityMetaSource(
  wasmMemory: WebAssembly.Memory,
  source: RenderEntityMetaSource | null | undefined,
  out: RenderEntityMetaFeatureInfo = {
    available: false,
    version: 0,
    byteOffset: 0,
    byteLength: 0,
    entryCount: 0,
  },
  cachedDataView?: DataView | null,
): RenderEntityMetaFeatureInfo {
  clearMetaFeatureInfo(out);
  if (!source) return out;

  const rawBuf = wasmMemory.buffer;
  if (source.metaByteOffset !== undefined) {
    const ptr = source.metaByteOffset >>> 0;
    const entryCount = Math.min(
      RENDER_ENTITY_META_MAX_ENTRIES,
      Math.max(0, Math.floor(source.metaEntryCount ?? RENDER_ENTITY_META_MAX_ENTRIES)),
    );
    const byteLength = entryCount * 4;
    if (ptr > 0 && ptr % 4 === 0 && entryCount > 0 && ptr + byteLength <= rawBuf.byteLength) {
      out.available = true;
      out.version = RENDER_META_ABI_VERSION;
      out.byteOffset = ptr;
      out.byteLength = byteLength;
      out.entryCount = entryCount;
    }
    return out;
  }

  if (source.featureTablePtr !== undefined && source.featureTableLen !== undefined) {
    return resolveRenderEntityMetaFromFeatureTable(
      wasmMemory,
      source.featureTablePtr,
      source.featureTableLen,
      out,
      cachedDataView,
    );
  }

  const exports = source.simExports;
  if (
    exports &&
    typeof exports.sim_feature_table_ptr === 'function' &&
    typeof exports.sim_feature_table_len === 'function'
  ) {
    return resolveRenderEntityMetaFromFeatureTable(
      wasmMemory,
      exports.sim_feature_table_ptr() >>> 0,
      exports.sim_feature_table_len() >>> 0,
      out,
      cachedDataView,
    );
  }

  return out;
}

export interface DualTierAnimGpuTargets {
  readonly isWebGPU: boolean;
  readonly renderer: WebGPURenderer | null;
  readonly animSsboAttr: StorageBufferAttribute | null;
  readonly animWebglDataTex: THREE.DataTexture | null;
}

export interface WasmAnimSyncResult {
  flags: number;
  animFirstInstance: number;
  animInstanceCount: number;
  clipTableHash: number;
  heroCount: number;
  bufferRebound: boolean;
  uploadedBytes: number;
  activeWebGL2Rows: number;
}

export interface RenderHeroSample {
  posScale: [number, number, number, number];
  rotQuat: [number, number, number, number];
  clipPhaseA: number;
  clipBlendB: number;
  variation: number;
  fx: number;
  entityId: number;
  archetypeId: number;
  flags: number;
}

function uploadWebgl2FloatRows(
  renderer: WebGPURenderer | null,
  webglDataTex: THREE.DataTexture,
  dataF32: Float32Array,
  activeRows: number,
  fallbackFullBytes: number,
): number {
  const rendererInternal = renderer
    ? (renderer as unknown as {
        _textures?: {
          get?: (tex: THREE.Texture) => { isDefaultTexture?: boolean } | undefined;
        };
        backend?: {
          gl?: WebGL2RenderingContext;
          state?: {
            bindTexture?: (
              webglType: number,
              webglTexture: WebGLTexture,
              webglSlot?: number,
            ) => void;
            unbindTexture?: () => void;
            pixelStorei?: (pname: number, param: number | boolean) => void;
          };
          get?: (
            tex: THREE.Texture,
          ) =>
            | {
                textureGPU?: WebGLTexture | null;
                texture?: WebGLTexture | null;
              }
            | undefined;
        };
      })
    : undefined;
  const backend = rendererInternal?.backend;
  const gl = backend?.gl;
  const texProps = backend?.get?.(webglDataTex);
  const glTex = texProps?.textureGPU ?? texProps?.texture;
  const isDefaultTexture =
    rendererInternal?._textures?.get?.(webglDataTex)?.isDefaultTexture === true;

  // Require `version > 0` and non-default texture so we never issue `gl.texSubImage2D`
  // against Three.js WebGLTextureUtils' unallocated shared 1x1 placeholder texture!
  if (gl && glTex && webglDataTex.version > 0 && !isDefaultTexture) {
    if (typeof gl.PIXEL_UNPACK_BUFFER === 'number' && typeof gl.bindBuffer === 'function') {
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    }
    if (backend?.state?.bindTexture) {
      backend.state.bindTexture(gl.TEXTURE_2D, glTex);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, glTex);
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
      if (typeof gl.UNPACK_ROW_LENGTH === 'number') {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      }
      if (typeof gl.UNPACK_SKIP_PIXELS === 'number') {
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      }
      if (typeof gl.UNPACK_SKIP_ROWS === 'number') {
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      }
    }

    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      RENDER_WEBGL2_TEX_WIDTH,
      activeRows,
      gl.RGBA,
      gl.FLOAT,
      dataF32,
      0,
    );

    if (!hasStatePixelStore && hasGetParam) {
      if (prevFlipY !== undefined) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlipY ? 1 : 0);
      if (prevPremul !== undefined) {
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, prevPremul ? 1 : 0);
      }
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
    backend?.state?.unbindTexture?.();
    return activeRows * RENDER_WEBGL2_TEX_WIDTH * 16;
  }

  webglDataTex.needsUpdate = true;
  return fallbackFullBytes;
}

/**
 * Detachment-safe, zero-GC Wasm linear memory synchronizer for the Render Boundary ABI.
 *
 * Defends against:
 * 1. **Trap A (`wasm.memory.grow()` ArrayBuffer detachment)**: Rebinds typed views and updates
 *    `ssboAttr.array` / `webglDataTex.image.data` whenever `wasmMemory.buffer` identity,
 *    `wasm_memory_pages`, or arena byte offsets change.
 * 2. **Trap B (Excess PCIe / DawnWire upload bandwidth)**: Restricts WebGPU `queue.writeBuffer`
 *    via `addUpdateRange(0, visibleCount * 8)` and restricts WebGL 2 texture upload to only
 *    `activeRows = ceil(visibleCount / 1024)` via direct `gl.texSubImage2D`, completely
 *    bypassing Three.js `WebGLAttributeUtils.getPBO()` (which mutates `attribute.array`).
 */
export class WasmRenderArenaSync {
  private cachedBuffer: ArrayBufferLike | null = null;
  private cachedHeaderByteOffset = -1;
  private cachedBufferByteLength = -1;
  private cachedInstByteOffset = -1;
  private cachedBucketByteOffset = -1;
  private cachedSsboAttr: StorageBufferAttribute | null = null;
  private cachedWebglDataTex: THREE.DataTexture | null = null;

  private headerU32: Uint32Array | null = null;
  private headerF32: Float32Array | null = null;
  private instancesF32: Float32Array | null = null;
  private bucketsU32: Uint32Array | null = null;

  // v0.2 VAT crowd anim + Hero skinning views
  private cachedAnimBuffer: ArrayBufferLike | null = null;
  private cachedAnimHeaderByteOffset = -1;
  private cachedAnimBufByteOffset = -1;
  private cachedHeroTableByteOffset = -1;
  private cachedAnimSsboAttr: StorageBufferAttribute | null = null;
  private cachedAnimWebglDataTex: THREE.DataTexture | null = null;

  private animHeaderU32: Uint32Array | null = null;
  private animF32: Float32Array | null = null;
  private heroTableU32: Uint32Array | null = null;
  private heroTableF32: Float32Array | null = null;

  // Track B / v0.6.4 Feature 11: RenderEntityMeta (packed entityIdx | poseEpoch << 16)
  private cachedMetaBuffer: ArrayBufferLike | null = null;
  private cachedMetaDv: DataView | null = null;
  private cachedMetaByteOffset = -1;
  private cachedMetaEntryCount = 0;
  private cachedMetaSsboAttr: StorageBufferAttribute | null = null;
  private entityMetaU32: Uint32Array | null = null;
  private metaRebindCount = 0;
  private lastVisibleInstanceCount = 0;
  private readonly scratchMetaFeatureInfo: RenderEntityMetaFeatureInfo = {
    available: false,
    version: 0,
    byteOffset: 0,
    byteLength: 0,
    entryCount: 0,
  };
  private readonly metaSyncResult: WasmEntityMetaSyncResult = {
    available: false,
    uploaded: false,
    visibleInstanceCount: 0,
    bufferRebound: false,
    uploadedBytes: 0,
  };

  private readonly animSyncResult: WasmAnimSyncResult = {
    flags: 0,
    animFirstInstance: 0,
    animInstanceCount: 0,
    clipTableHash: 0,
    heroCount: 0,
    bufferRebound: false,
    uploadedBytes: 0,
    activeWebGL2Rows: 0,
  };

  private readonly maxInstances: number;
  private readonly maxBuckets: number;
  private rebindCount = 0;
  private animRebindCount = 0;

  private readonly syncResult: WasmRenderSyncResult = {
    abiVersion: 0,
    frameIndex: 0,
    frameEpoch: 0,
    simTick: 0,
    totalEntityCount: 0,
    frameFlags: 0,
    entityMetaByteOffset: 0,
    interpAlpha: 0,
    visibleInstanceCount: 0,
    activeBucketCount: 0,
    bufferRebound: false,
    uploadedBytes: 0,
    activeWebGL2Rows: 0,
    cameraPosition: [0, 0, 0],
    cameraFar: 1000,
    cameraQuat: [0, 0, 0, 1],
    stateHashLo: 0,
    stateHashHi: 0,
    cameraFovYRad: 0,
    cameraAspect: 0,
    cameraNear: 0,
    subpixelCulledCount: 0,
    cullDurationUsQ8: 0,
    physicsAwakeCount: 0,
  };

  constructor(
    maxInstances: number = RENDER_MAX_INSTANCES,
    maxBuckets: number = RENDER_MAX_BUCKETS,
  ) {
    if (maxInstances <= 0 || maxInstances % INSTANCES_PER_WEBGL2_ROW !== 0) {
      throw new RangeError(
        `maxInstances (${maxInstances}) must be a positive multiple of ${INSTANCES_PER_WEBGL2_ROW} for 2048xH WebGL2 RGBA32F parity`,
      );
    }
    this.maxInstances = maxInstances;
    this.maxBuckets = maxBuckets;
  }

  public get totalRebinds(): number {
    return this.rebindCount;
  }

  public get totalAnimRebinds(): number {
    return this.animRebindCount;
  }

  public get totalMetaRebinds(): number {
    return this.metaRebindCount;
  }

  public get currentInstancesView(): Float32Array | null {
    return this.instancesF32;
  }

  public get currentBucketsView(): Uint32Array | null {
    return this.bucketsU32;
  }

  public get currentAnimView(): Float32Array | null {
    return this.animF32;
  }

  public get currentEntityMetaView(): Uint32Array | null {
    return this.entityMetaU32;
  }

  public get currentVisibleInstanceCount(): number {
    return this.lastVisibleInstanceCount;
  }

  public get currentFrameIndex(): number {
    return this.syncResult.frameIndex;
  }

  /**
   * Resets cached GPU target bindings (e.g. after WebGL context loss/restoration or target recreation)
   * so the next `sync()` / `syncAnim()` / `syncEntityMeta()` rebinds linear memory views and forces full initial texture allocation.
   */
  public resetGpuTargets(): void {
    this.cachedSsboAttr = null;
    this.cachedWebglDataTex = null;
    this.cachedAnimSsboAttr = null;
    this.cachedAnimWebglDataTex = null;
    this.cachedMetaSsboAttr = null;
  }

  /**
   * Synchronizes the Wasm render arena with GPU buffers/textures for the current frame.
   * Zero JS heap allocations during steady-state frames.
   */
  public sync(
    wasmMemory: WebAssembly.Memory,
    headerByteOffset: number,
    targets: DualTierGpuTargets,
  ): WasmRenderSyncResult {
    const rawBuf = wasmMemory.buffer;
    if (headerByteOffset < 0 || headerByteOffset % 64 !== 0) {
      throw new RangeError(
        `RenderFrameHeader offset (${headerByteOffset}) must be 64-byte aligned`,
      );
    }
    if (headerByteOffset + RENDER_FRAME_HEADER_BYTES > rawBuf.byteLength) {
      throw new RangeError(
        `RenderFrameHeader offset (${headerByteOffset}) exceeds Wasm memory (${rawBuf.byteLength} B)`,
      );
    }

    let bufferRebound = false;
    if (
      this.cachedBuffer !== rawBuf ||
      this.cachedBufferByteLength !== rawBuf.byteLength ||
      this.cachedHeaderByteOffset !== headerByteOffset ||
      this.headerU32 === null ||
      this.headerF32 === null ||
      this.headerU32.byteLength === 0
    ) {
      this.cachedBuffer = rawBuf;
      this.cachedBufferByteLength = rawBuf.byteLength;
      this.cachedHeaderByteOffset = headerByteOffset;
      this.headerU32 = new Uint32Array(rawBuf, headerByteOffset, HDR_WORDS);
      this.headerF32 = new Float32Array(rawBuf, headerByteOffset, HDR_WORDS);
      // Force downstream arena views to rebind onto the new ArrayBuffer
      this.instancesF32 = null;
      this.bucketsU32 = null;
      bufferRebound = true;
    }

    const hdrU32 = this.headerU32;
    const hdrF32 = this.headerF32;

    const magic = hdrU32[HDR_W_MAGIC] ?? 0;
    if (magic !== RENDER_FRAME_MAGIC) {
      throw new Error(
        `Invalid RenderFrameHeader magic: expected 0x${RENDER_FRAME_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }

    const abiVersion = hdrU32[HDR_W_ABI_VERSION] ?? 0;
    const abiMajor = abiVersion >>> 16;
    if (abiVersion !== 0 && abiMajor !== GERRY_ABI_VERSION_MAJOR) {
      throw new Error(
        `Incompatible RenderFrameHeader ABI version: expected major ${GERRY_ABI_VERSION_MAJOR}, got ${abiMajor} (0x${abiVersion.toString(16)})`,
      );
    }

    const frameEpoch = hdrU32[HDR_W_FRAME_EPOCH] ?? 0;
    const simTick = hdrU32[HDR_W_SIM_TICK] ?? 0;
    const rawVisibleCount = hdrU32[HDR_W_VISIBLE_INSTANCE_COUNT] ?? 0;
    const rawBucketCount = hdrU32[HDR_W_ACTIVE_BUCKET_COUNT] ?? 0;
    const totalEntityCount = hdrU32[HDR_W_TOTAL_ENTITY_COUNT] ?? 0;
    const frameFlags = hdrU32[HDR_W_FRAME_FLAGS] ?? 0;
    const instByteOffset = hdrU32[HDR_W_INSTANCE_BYTE_OFFSET] ?? 0;
    const bucketByteOffset = hdrU32[HDR_W_BUCKET_BYTE_OFFSET] ?? 0;
    const entityMetaByteOffset = hdrU32[HDR_W_ENTITY_META_BYTE_OFFSET] ?? 0;
    const interpAlpha = hdrF32[HDR_W_INTERP_ALPHA] ?? 0;
    const stateHashLo = hdrU32[HDR_W_STATE_HASH_LO] ?? 0;
    const stateHashHi = hdrU32[HDR_W_STATE_HASH_HI] ?? 0;
    const cameraFovYRad = hdrF32[HDR_W_CAM_FOV_Y_RAD] ?? 0;
    const cameraAspect = hdrF32[HDR_W_CAM_ASPECT] ?? 0;
    const cameraNear = hdrF32[HDR_W_CAM_NEAR] ?? 0;
    const subpixelCulledCount = hdrU32[HDR_W_SUBPIXEL_CULLED_COUNT] ?? 0;
    const cullDurationUsQ8 = hdrU32[HDR_W_CULL_DURATION_US_Q8] ?? 0;
    const physicsAwakeCount = hdrU32[HDR_W_PHYSICS_AWAKE_COUNT] ?? 0;

    const visibleCount =
      rawVisibleCount > this.maxInstances ? this.maxInstances : rawVisibleCount;
    const activeBucketCount =
      rawBucketCount > this.maxBuckets ? this.maxBuckets : rawBucketCount;

    if (instByteOffset % 16 !== 0) {
      throw new RangeError(
        `instance_buf_byte_offset (${instByteOffset}) violates 16-byte WGSL alignment`,
      );
    }
    if (bucketByteOffset % 16 !== 0) {
      throw new RangeError(
        `bucket_buf_byte_offset (${bucketByteOffset}) violates 16-byte ABI alignment`,
      );
    }

    const requiredInstanceBytes = this.maxInstances * RENDER_INSTANCE_RECORD_BYTES;
    if (instByteOffset + requiredInstanceBytes > rawBuf.byteLength) {
      throw new RangeError(
        `Instance arena [${instByteOffset}..${instByteOffset + requiredInstanceBytes}) exceeds Wasm memory (${rawBuf.byteLength} B)`,
      );
    }

    const requiredBucketBytes = this.maxBuckets * RENDER_BUCKET_DESCRIPTOR_BYTES;
    if (bucketByteOffset + requiredBucketBytes > rawBuf.byteLength) {
      throw new RangeError(
        `Bucket table [${bucketByteOffset}..${bucketByteOffset + requiredBucketBytes}) exceeds Wasm memory (${rawBuf.byteLength} B)`,
      );
    }

    if (
      this.instancesF32 === null ||
      this.instancesF32.buffer !== rawBuf ||
      this.instancesF32.byteLength === 0 ||
      this.cachedInstByteOffset !== instByteOffset ||
      this.cachedSsboAttr !== targets.ssboAttr ||
      this.cachedWebglDataTex !== targets.webglDataTex
    ) {
      this.cachedInstByteOffset = instByteOffset;
      this.cachedSsboAttr = targets.ssboAttr;
      this.cachedWebglDataTex = targets.webglDataTex;
      this.instancesF32 = new Float32Array(
        rawBuf,
        instByteOffset,
        this.maxInstances * RENDER_INSTANCE_FLOATS,
      );
      if (targets.ssboAttr !== null) {
        targets.ssboAttr.array = this.instancesF32;
        (targets.ssboAttr as { count: number }).count =
          this.instancesF32.length / targets.ssboAttr.itemSize;
      }
      if (targets.webglDataTex !== null) {
        targets.webglDataTex.image.data = this.instancesF32;
      }
      bufferRebound = true;
    }

    if (
      this.bucketsU32 === null ||
      this.bucketsU32.buffer !== rawBuf ||
      this.bucketsU32.byteLength === 0 ||
      this.cachedBucketByteOffset !== bucketByteOffset
    ) {
      this.cachedBucketByteOffset = bucketByteOffset;
      this.bucketsU32 = new Uint32Array(rawBuf, bucketByteOffset, this.maxBuckets * 4);
      bufferRebound = true;
    }

    if (bufferRebound) {
      this.rebindCount += 1;
    }

    let uploadedBytes = 0;
    let activeRows = 0;

    if (visibleCount > 0) {
      if (targets.isWebGPU && targets.ssboAttr !== null) {
        const minRequiredBytes = this.maxInstances * RENDER_INSTANCE_RECORD_BYTES;
        if (targets.ssboAttr.array.byteLength < minRequiredBytes) {
          throw new RangeError(
            `WebGPU SSBO backing (${targets.ssboAttr.array.byteLength} B) is smaller than required arena (${minRequiredBytes} B)`,
          );
        }
        const activeFloats = visibleCount * RENDER_INSTANCE_FLOATS;
        targets.ssboAttr.clearUpdateRanges();
        targets.ssboAttr.addUpdateRange(0, activeFloats);
        targets.ssboAttr.needsUpdate = true;
        uploadedBytes = visibleCount * RENDER_INSTANCE_RECORD_BYTES;
      } else if (targets.webglDataTex !== null) {
        const maxRows = Math.min(
          RENDER_WEBGL2_TEX_HEIGHT,
          this.maxInstances / INSTANCES_PER_WEBGL2_ROW,
        );
        activeRows = Math.min(
          maxRows,
          Math.ceil(visibleCount / INSTANCES_PER_WEBGL2_ROW),
        );
        uploadedBytes = uploadWebgl2FloatRows(
          targets.renderer,
          targets.webglDataTex,
          this.instancesF32,
          activeRows,
          this.maxInstances * RENDER_INSTANCE_RECORD_BYTES,
        );
      }
    }

    this.lastVisibleInstanceCount = visibleCount;

    if (
      targets.isWebGPU &&
      targets.taaActive === true &&
      targets.metaSsboAttr !== undefined &&
      targets.metaSsboAttr !== null &&
      targets.metaSource !== undefined
    ) {
      const metaRes = this.syncEntityMeta(
        wasmMemory,
        targets.metaSource,
        {
          isWebGPU: targets.isWebGPU,
          taaActive: targets.taaActive,
          metaSsboAttr: targets.metaSsboAttr,
        },
        visibleCount,
      );
      uploadedBytes += metaRes.uploadedBytes;
    }

    const res = this.syncResult;
    res.abiVersion = abiVersion;
    res.frameIndex = frameEpoch;
    res.frameEpoch = frameEpoch;
    res.simTick = simTick;
    res.totalEntityCount = totalEntityCount;
    res.frameFlags = frameFlags;
    res.entityMetaByteOffset = entityMetaByteOffset;
    res.interpAlpha = interpAlpha;
    res.visibleInstanceCount = visibleCount;
    res.activeBucketCount = activeBucketCount;
    res.bufferRebound = bufferRebound;
    res.uploadedBytes = uploadedBytes;
    res.activeWebGL2Rows = activeRows;

    res.cameraPosition[0] = hdrF32[HDR_W_CAM_ORIGIN] ?? 0;
    res.cameraPosition[1] = hdrF32[HDR_W_CAM_ORIGIN + 1] ?? 0;
    res.cameraPosition[2] = hdrF32[HDR_W_CAM_ORIGIN + 2] ?? 0;
    res.cameraFar = hdrF32[HDR_W_CAM_ORIGIN + 3] ?? 1000;

    res.cameraQuat[0] = hdrF32[HDR_W_CAM_QUAT] ?? 0;
    res.cameraQuat[1] = hdrF32[HDR_W_CAM_QUAT + 1] ?? 0;
    res.cameraQuat[2] = hdrF32[HDR_W_CAM_QUAT + 2] ?? 0;
    res.cameraQuat[3] = hdrF32[HDR_W_CAM_QUAT + 3] ?? 1;

    res.stateHashLo = stateHashLo;
    res.stateHashHi = stateHashHi;
    res.cameraFovYRad = cameraFovYRad;
    res.cameraAspect = cameraAspect;
    res.cameraNear = cameraNear;
    res.subpixelCulledCount = subpixelCulledCount;
    res.cullDurationUsQ8 = cullDurationUsQ8;
    res.physicsAwakeCount = physicsAwakeCount;

    return res;
  }

  /**
   * Resolves `SimFeatureId.RenderEntityMeta` (`11`) from `source` and binds a detachment-safe
   * `Uint32Array` view over Wasm linear memory without performing any GPU upload.
   * Gracefully clears `currentEntityMetaView` with zero errors when absent.
   */
  public syncEntityMetaView(
    wasmMemory: WebAssembly.Memory,
    source: RenderEntityMetaSource | null | undefined,
  ): RenderEntityMetaFeatureInfo {
    const rawBuf = wasmMemory.buffer;
    if (this.cachedMetaBuffer !== rawBuf || this.cachedMetaDv === null) {
      this.cachedMetaBuffer = rawBuf;
      this.cachedMetaDv = new DataView(rawBuf);
    }

    const info = resolveRenderEntityMetaSource(
      wasmMemory,
      source,
      this.scratchMetaFeatureInfo,
      this.cachedMetaDv,
    );
    if (!info.available) {
      this.cachedMetaByteOffset = -1;
      this.cachedMetaEntryCount = 0;
      this.entityMetaU32 = null;
      return info;
    }

    if (
      this.entityMetaU32 === null ||
      this.entityMetaU32.buffer !== rawBuf ||
      this.entityMetaU32.byteLength === 0 ||
      this.cachedMetaByteOffset !== info.byteOffset ||
      this.cachedMetaEntryCount !== info.entryCount
    ) {
      this.cachedMetaByteOffset = info.byteOffset;
      this.cachedMetaEntryCount = info.entryCount;
      this.entityMetaU32 = new Uint32Array(rawBuf, info.byteOffset, info.entryCount);
      this.metaRebindCount += 1;
    }

    return info;
  }

  /**
   * Synchronizes `RenderEntityMeta` (`0..visibleInstanceCount`) to the WebGPU `u32` SSBO ONLY
   * when WebGPU TAA/TAAU is active (`0 B` GPU upload on WebGL 2 / mobile / TAA-off / older Wasm).
   */
  public syncEntityMeta(
    wasmMemory: WebAssembly.Memory,
    source: RenderEntityMetaSource | null | undefined,
    targets: RenderEntityMetaSyncTargets,
    visibleInstanceCount: number = this.lastVisibleInstanceCount,
  ): WasmEntityMetaSyncResult {
    const out = this.metaSyncResult;
    const rawVisible = Math.max(0, Math.floor(visibleInstanceCount));
    const clampedVisible = rawVisible > this.maxInstances ? this.maxInstances : rawVisible;

    if (!targets.isWebGPU || !targets.taaActive || targets.metaSsboAttr === null) {
      out.available = false;
      out.uploaded = false;
      out.visibleInstanceCount = clampedVisible;
      out.bufferRebound = false;
      out.uploadedBytes = 0;
      return out;
    }

    const rawBuf = wasmMemory.buffer;
    if (this.cachedMetaBuffer !== rawBuf || this.cachedMetaDv === null) {
      this.cachedMetaBuffer = rawBuf;
      this.cachedMetaDv = new DataView(rawBuf);
    }

    const info = resolveRenderEntityMetaSource(
      wasmMemory,
      source,
      this.scratchMetaFeatureInfo,
      this.cachedMetaDv,
    );
    if (!info.available) {
      this.cachedMetaByteOffset = -1;
      this.cachedMetaEntryCount = 0;
      this.entityMetaU32 = null;
      out.available = false;
      out.uploaded = false;
      out.visibleInstanceCount = clampedVisible;
      out.bufferRebound = false;
      out.uploadedBytes = 0;
      return out;
    }

    let bufferRebound = false;
    if (
      this.entityMetaU32 === null ||
      this.entityMetaU32.buffer !== rawBuf ||
      this.entityMetaU32.byteLength === 0 ||
      this.cachedMetaByteOffset !== info.byteOffset ||
      this.cachedMetaEntryCount !== info.entryCount ||
      this.cachedMetaSsboAttr !== targets.metaSsboAttr
    ) {
      this.cachedMetaByteOffset = info.byteOffset;
      this.cachedMetaEntryCount = info.entryCount;
      this.cachedMetaSsboAttr = targets.metaSsboAttr;
      this.entityMetaU32 = new Uint32Array(rawBuf, info.byteOffset, info.entryCount);
      targets.metaSsboAttr.array = this.entityMetaU32;
      (targets.metaSsboAttr as { count: number }).count =
        this.entityMetaU32.length / targets.metaSsboAttr.itemSize;
      bufferRebound = true;
      this.metaRebindCount += 1;
    }

    const uploadCount = Math.min(clampedVisible, info.entryCount);
    let uploadedBytes = 0;
    let uploaded = false;
    if (uploadCount > 0) {
      targets.metaSsboAttr.clearUpdateRanges();
      targets.metaSsboAttr.addUpdateRange(0, uploadCount);
      targets.metaSsboAttr.needsUpdate = true;
      uploadedBytes = uploadCount * Uint32Array.BYTES_PER_ELEMENT;
      uploaded = true;
    }

    out.available = true;
    out.uploaded = uploaded;
    out.visibleInstanceCount = uploadCount;
    out.bufferRebound = bufferRebound;
    out.uploadedBytes = uploadedBytes;
    return out;
  }

  /** Reads ABI v4 bucket `index` (`16 B` RenderBucketDescriptor) into `out` with zero allocations. */
  public readBucket(index: number, out: BucketDrawCommand): BucketDrawCommand {
    const view = this.bucketsU32;
    if (!view || index < 0 || index >= this.maxBuckets) {
      out.bucketId = 0;
      out.lodTier = 0;
      out.flags = 0;
      out.meshId = 0;
      out.materialId = 0;
      out.firstInstance = 0;
      out.instanceCount = 0;
      return out;
    }
    const base = index << 2;
    const w0 = (view[base + BKT_W_META] ?? 0) >>> 0;
    const w3 = (view[base + BKT_W_MESH_MAT] ?? 0) >>> 0;
    out.bucketId = w0 & 0xffff;
    out.lodTier = (w0 >>> 16) & 0xff;
    out.flags = (w0 >>> 24) & 0xff;
    out.firstInstance = (view[base + BKT_W_FIRST] ?? 0) >>> 0;
    out.instanceCount = (view[base + BKT_W_COUNT] ?? 0) >>> 0;
    out.meshId = (w3 >>> 16) & 0xffff;
    out.materialId = w3 & 0xffff;
    return out;
  }

  /**
   * Applies camera transform from the synchronized `RenderFrameHeader` directly to a Three.js camera.
   * Guards against non-finite position/quaternion scalars or degenerate zero-length quaternions.
   * Returns `true` when `camera.far` changed and projection matrix was recomputed (so callers can
   * refresh `CSMShadowNode.updateFrustums()`).
   */
  public applyCameraFromHeader(camera: THREE.PerspectiveCamera): boolean {
    const res = this.syncResult;
    const px = res.cameraPosition[0];
    const py = res.cameraPosition[1];
    const pz = res.cameraPosition[2];
    if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
      camera.position.set(px, py, pz);
    }

    const qx = res.cameraQuat[0];
    const qy = res.cameraQuat[1];
    const qz = res.cameraQuat[2];
    const qw = res.cameraQuat[3];
    if (
      Number.isFinite(qx) &&
      Number.isFinite(qy) &&
      Number.isFinite(qz) &&
      Number.isFinite(qw)
    ) {
      const qLen = Math.hypot(qx, qy, qz, qw);
      if (qLen > 1e-6) {
        const invLen = 1 / qLen;
        camera.quaternion.set(qx * invLen, qy * invLen, qz * invLen, qw * invLen);
      } else {
        camera.quaternion.identity();
      }
    }

    let projectionChanged = false;
    if (
      Number.isFinite(res.cameraFar) &&
      res.cameraFar > camera.near + 1 &&
      Math.abs(camera.far - res.cameraFar) > 1e-3
    ) {
      camera.far = res.cameraFar;
      camera.updateProjectionMatrix();
      projectionChanged = true;
    }
    camera.updateMatrixWorld(true);
    return projectionChanged;
  }

  /**
   * Synchronizes the v0.2 `RenderAnimHeader`, `[RenderAnimRecord; 40960]`, and `RenderHeroTable`
   * streams from Wasm linear memory to WebGPU SSBO / WebGL 2 RGBA32F `DataTexture`.
   * Rebinds cleanly on `wasm.memory.grow()` detachment with zero steady-state allocations.
   */
  public syncAnim(
    wasmMemory: WebAssembly.Memory,
    animHeaderByteOffset: number,
    targets: DualTierAnimGpuTargets,
  ): WasmAnimSyncResult {
    const rawBuf = wasmMemory.buffer;
    if (animHeaderByteOffset < 0 || animHeaderByteOffset % RENDER_ANIM_HEADER_ALIGN !== 0) {
      throw new RangeError(
        `RenderAnimHeader offset (${animHeaderByteOffset}) must be ${RENDER_ANIM_HEADER_ALIGN}-byte aligned`,
      );
    }
    if (animHeaderByteOffset + RENDER_ANIM_HEADER_BYTES > rawBuf.byteLength) {
      throw new RangeError(
        `RenderAnimHeader offset (${animHeaderByteOffset}) exceeds Wasm memory (${rawBuf.byteLength} B)`,
      );
    }

    let bufferRebound = false;
    if (
      this.cachedAnimBuffer !== rawBuf ||
      this.cachedAnimHeaderByteOffset !== animHeaderByteOffset ||
      this.animHeaderU32 === null ||
      this.animHeaderU32.byteLength === 0
    ) {
      this.cachedAnimBuffer = rawBuf;
      this.cachedAnimHeaderByteOffset = animHeaderByteOffset;
      this.animHeaderU32 = new Uint32Array(
        rawBuf,
        animHeaderByteOffset,
        RENDER_ANIM_HEADER_BYTES >>> 2,
      );
      this.animF32 = null;
      this.heroTableU32 = null;
      this.heroTableF32 = null;
      bufferRebound = true;
    }

    const hdr = this.animHeaderU32;
    const magic = hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.magic >>> 2] ?? 0;
    if (magic !== RENDER_ANIM_MAGIC) {
      throw new Error(
        `Invalid RenderAnimHeader magic: expected 0x${RENDER_ANIM_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }

    const flags = hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.flags >>> 2] ?? 0;
    const animBufByteOffset =
      hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset >>> 2] ?? 0;
    const animFirstInstance =
      hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.animFirstInstance >>> 2] ?? 0;
    const rawAnimCount =
      hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.animInstanceCount >>> 2] ?? 0;
    const clipTableHash =
      hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.clipTableHash >>> 2] ?? 0;
    const heroTableByteOffset =
      hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset >>> 2] ?? 0;
    const rawHeroCount = hdr[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount >>> 2] ?? 0;

    const animInstanceCount = Math.min(rawAnimCount, RENDER_ANIM_MAX_INSTANCES);

    if (animBufByteOffset % RENDER_ANIM_RECORD_ALIGN !== 0) {
      throw new RangeError(
        `anim_buf_byte_offset (${animBufByteOffset}) violates ${RENDER_ANIM_RECORD_ALIGN}-byte alignment`,
      );
    }
    const maxAnimBytes = RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_BYTES;
    if (animBufByteOffset + maxAnimBytes > rawBuf.byteLength) {
      throw new RangeError(
        `Anim arena [${animBufByteOffset}..${animBufByteOffset + maxAnimBytes}) exceeds Wasm memory (${rawBuf.byteLength} B)`,
      );
    }

    if (
      this.animF32 === null ||
      this.animF32.buffer !== rawBuf ||
      this.animF32.byteLength === 0 ||
      this.cachedAnimBufByteOffset !== animBufByteOffset ||
      this.cachedAnimSsboAttr !== targets.animSsboAttr ||
      this.cachedAnimWebglDataTex !== targets.animWebglDataTex
    ) {
      this.cachedAnimBufByteOffset = animBufByteOffset;
      this.cachedAnimSsboAttr = targets.animSsboAttr;
      this.cachedAnimWebglDataTex = targets.animWebglDataTex;
      this.animF32 = new Float32Array(
        rawBuf,
        animBufByteOffset,
        RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_FLOATS,
      );
      if (targets.animSsboAttr !== null) {
        targets.animSsboAttr.array = this.animF32;
        (targets.animSsboAttr as { count: number }).count =
          this.animF32.length / targets.animSsboAttr.itemSize;
      }
      if (targets.animWebglDataTex !== null) {
        targets.animWebglDataTex.image.data = this.animF32;
      }
      bufferRebound = true;
    }

    let heroCount = 0;
    if (heroTableByteOffset !== 0) {
      if (heroTableByteOffset % RENDER_HERO_TABLE_ALIGN !== 0) {
        throw new RangeError(
          `hero_table_byte_offset (${heroTableByteOffset}) violates ${RENDER_HERO_TABLE_ALIGN}-byte alignment`,
        );
      }
      if (heroTableByteOffset + RENDER_HERO_TABLE_BYTES > rawBuf.byteLength) {
        throw new RangeError(
          `RenderHeroTable [${heroTableByteOffset}..${heroTableByteOffset + RENDER_HERO_TABLE_BYTES}) exceeds Wasm memory`,
        );
      }
      if (
        this.heroTableU32 === null ||
        this.heroTableF32 === null ||
        this.heroTableU32.buffer !== rawBuf ||
        this.heroTableU32.byteLength === 0 ||
        this.cachedHeroTableByteOffset !== heroTableByteOffset
      ) {
        this.cachedHeroTableByteOffset = heroTableByteOffset;
        const words = RENDER_HERO_TABLE_BYTES >>> 2;
        this.heroTableU32 = new Uint32Array(rawBuf, heroTableByteOffset, words);
        this.heroTableF32 = new Float32Array(rawBuf, heroTableByteOffset, words);
        bufferRebound = true;
      }
      const heroMagic = this.heroTableU32[RENDER_HERO_TABLE_BYTE_OFFSETS.magic >>> 2] ?? 0;
      if (heroMagic !== RENDER_HERO_TABLE_MAGIC) {
        throw new Error(
          `Invalid RenderHeroTable magic: expected 0x${RENDER_HERO_TABLE_MAGIC.toString(16)}, got 0x${heroMagic.toString(16)}`,
        );
      }
      const tableHeroCount =
        this.heroTableU32[RENDER_HERO_TABLE_BYTE_OFFSETS.count >>> 2] ?? 0;
      heroCount = Math.min(rawHeroCount, tableHeroCount, RENDER_HERO_MAX_COUNT);
    } else {
      this.cachedHeroTableByteOffset = 0;
      this.heroTableU32 = null;
      this.heroTableF32 = null;
    }

    if (bufferRebound) {
      this.animRebindCount += 1;
    }

    let uploadedBytes = 0;
    let activeRows = 0;

    if (animInstanceCount > 0) {
      if (targets.isWebGPU && targets.animSsboAttr !== null) {
        if (targets.animSsboAttr.array.byteLength < maxAnimBytes) {
          throw new RangeError(
            `WebGPU anim SSBO (${targets.animSsboAttr.array.byteLength} B) < required ${maxAnimBytes} B`,
          );
        }
        targets.animSsboAttr.clearUpdateRanges();
        targets.animSsboAttr.addUpdateRange(
          0,
          animInstanceCount * RENDER_ANIM_RECORD_FLOATS,
        );
        targets.animSsboAttr.needsUpdate = true;
        uploadedBytes = animInstanceCount * RENDER_ANIM_RECORD_BYTES;
      } else if (targets.animWebglDataTex !== null) {
        activeRows = Math.min(
          RENDER_ANIM_WEBGL2_TEX_HEIGHT,
          Math.ceil(animInstanceCount / ANIM_INSTANCES_PER_WEBGL2_ROW),
        );
        uploadedBytes = uploadWebgl2FloatRows(
          targets.renderer,
          targets.animWebglDataTex,
          this.animF32,
          activeRows,
          maxAnimBytes,
        );
      }
    }

    const out = this.animSyncResult;
    out.flags = flags;
    out.animFirstInstance = animFirstInstance;
    out.animInstanceCount = animInstanceCount;
    out.clipTableHash = clipTableHash;
    out.heroCount = heroCount;
    out.bufferRebound = bufferRebound;
    out.uploadedBytes = uploadedBytes;
    out.activeWebGL2Rows = activeRows;
    return out;
  }

  /**
   * Zero-GC readback of hero `index` from the active `RenderHeroTable` into caller-owned `out`.
   */
  public readHero(index: number, out: RenderHeroSample): RenderHeroSample {
    const u32 = this.heroTableU32;
    const f32 = this.heroTableF32;
    if (!u32 || !f32 || index < 0 || index >= this.animSyncResult.heroCount) {
      out.posScale[0] = 0;
      out.posScale[1] = 0;
      out.posScale[2] = 0;
      out.posScale[3] = 1;
      out.rotQuat[0] = 0;
      out.rotQuat[1] = 0;
      out.rotQuat[2] = 0;
      out.rotQuat[3] = 1;
      out.clipPhaseA = 0;
      out.clipBlendB = 0;
      out.variation = 0;
      out.fx = 0;
      out.entityId = 0;
      out.archetypeId = 0;
      out.flags = 0;
      return out;
    }

    const baseWord =
      (RENDER_HERO_TABLE_BYTE_OFFSETS.heroes + index * RENDER_HERO_RECORD_BYTES) >>> 2;
    const posOff = baseWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.posScale >>> 2);
    const rotOff = baseWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.rotQuat >>> 2);
    const animOff = baseWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.anim >>> 2);

    out.posScale[0] = f32[posOff] ?? 0;
    out.posScale[1] = f32[posOff + 1] ?? 0;
    out.posScale[2] = f32[posOff + 2] ?? 0;
    out.posScale[3] = f32[posOff + 3] ?? 1;

    out.rotQuat[0] = f32[rotOff] ?? 0;
    out.rotQuat[1] = f32[rotOff + 1] ?? 0;
    out.rotQuat[2] = f32[rotOff + 2] ?? 0;
    out.rotQuat[3] = f32[rotOff + 3] ?? 1;

    out.clipPhaseA = f32[animOff] ?? 0;
    out.clipBlendB = f32[animOff + 1] ?? 0;
    out.variation = f32[animOff + 2] ?? 0;
    out.fx = f32[animOff + 3] ?? 0;

    out.entityId = u32[baseWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.entityId >>> 2)] ?? 0;
    out.archetypeId =
      u32[baseWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] ?? 0;
    out.flags = u32[baseWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.flags >>> 2)] ?? 0;
    return out;
  }
}
