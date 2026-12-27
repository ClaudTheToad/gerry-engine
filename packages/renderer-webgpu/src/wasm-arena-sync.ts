import type * as THREE from 'three';
import type { StorageBufferAttribute, WebGPURenderer } from 'three/webgpu';
import {
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_INSTANCE_FLOATS,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
} from '@gerry-engine/abi';
import type { BucketDrawCommand, WasmRenderSyncResult } from './types.js';

/** Instances packed per 2048-texel RGBA32F row (`2048 / 2 texels per record = 1024`). */
export const INSTANCES_PER_WEBGL2_ROW = RENDER_WEBGL2_TEX_WIDTH >>> 1;

export interface DualTierGpuTargets {
  readonly isWebGPU: boolean;
  readonly renderer: WebGPURenderer | null;
  readonly ssboAttr: StorageBufferAttribute | null;
  readonly webglDataTex: THREE.DataTexture | null;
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
  private cachedWasmPages = -1;
  private cachedInstByteOffset = -1;
  private cachedBucketByteOffset = -1;
  private cachedSsboAttr: StorageBufferAttribute | null = null;
  private cachedWebglDataTex: THREE.DataTexture | null = null;

  private headerU32: Uint32Array | null = null;
  private headerF32: Float32Array | null = null;
  private instancesF32: Float32Array | null = null;
  private bucketsU32: Uint32Array | null = null;

  private readonly maxInstances: number;
  private readonly maxBuckets: number;
  private rebindCount = 0;

  private readonly syncResult: WasmRenderSyncResult = {
    frameIndex: 0,
    interpAlpha: 0,
    visibleInstanceCount: 0,
    activeBucketCount: 0,
    bufferRebound: false,
    uploadedBytes: 0,
    activeWebGL2Rows: 0,
    cameraPosition: [0, 0, 0],
    cameraFar: 1000,
    cameraQuat: [0, 0, 0, 1],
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

  public get currentInstancesView(): Float32Array | null {
    return this.instancesF32;
  }

  public get currentBucketsView(): Uint32Array | null {
    return this.bucketsU32;
  }

  /**
   * Resets cached GPU target bindings (e.g. after WebGL context loss/restoration or target recreation)
   * so the next `sync()` rebinds linear memory views and forces full initial texture allocation.
   */
  public resetGpuTargets(): void {
    this.cachedSsboAttr = null;
    this.cachedWebglDataTex = null;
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
      this.cachedHeaderByteOffset !== headerByteOffset ||
      this.headerU32 === null ||
      this.headerF32 === null ||
      this.headerU32.byteLength === 0
    ) {
      this.cachedBuffer = rawBuf;
      this.cachedHeaderByteOffset = headerByteOffset;
      this.headerU32 = new Uint32Array(rawBuf, headerByteOffset, 16);
      this.headerF32 = new Float32Array(rawBuf, headerByteOffset, 16);
      // Force downstream arena views to rebind onto the new ArrayBuffer
      this.instancesF32 = null;
      this.bucketsU32 = null;
      bufferRebound = true;
    }

    const hdrU32 = this.headerU32;
    const hdrF32 = this.headerF32;

    const magic = hdrU32[0] ?? 0;
    if (magic !== RENDER_FRAME_MAGIC) {
      throw new Error(
        `Invalid RenderFrameHeader magic: expected 0x${RENDER_FRAME_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }

    const wasmPages = hdrU32[1] ?? 0;
    const frameIndex = hdrU32[2] ?? 0;
    const interpAlpha = hdrF32[3] ?? 0;
    const instByteOffset = hdrU32[4] ?? 0;
    const rawVisibleCount = hdrU32[5] ?? 0;
    const bucketByteOffset = hdrU32[6] ?? 0;
    const rawBucketCount = hdrU32[7] ?? 0;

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
      this.cachedWasmPages !== wasmPages ||
      this.cachedSsboAttr !== targets.ssboAttr ||
      this.cachedWebglDataTex !== targets.webglDataTex
    ) {
      this.cachedInstByteOffset = instByteOffset;
      this.cachedWasmPages = wasmPages;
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

        const rendererInternal = targets.renderer
          ? (targets.renderer as unknown as {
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
        const texProps = backend?.get?.(targets.webglDataTex);
        const glTex = texProps?.textureGPU ?? texProps?.texture;
        const isDefaultTexture =
          rendererInternal?._textures?.get?.(targets.webglDataTex)?.isDefaultTexture === true;

        // Require `version > 0` and non-default texture so we never issue `gl.texSubImage2D`
        // against Three.js WebGLTextureUtils' unallocated shared 1x1 placeholder texture!
        if (gl && glTex && targets.webglDataTex.version > 0 && !isDefaultTexture) {
          if (
            typeof gl.PIXEL_UNPACK_BUFFER === 'number' &&
            typeof gl.bindBuffer === 'function'
          ) {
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
            this.instancesF32,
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
          uploadedBytes = activeRows * RENDER_WEBGL2_TEX_WIDTH * 16;
        } else {
          // Initial frame before WebGLBackend creates the underlying WebGLTexture handle
          targets.webglDataTex.needsUpdate = true;
          uploadedBytes = this.maxInstances * RENDER_INSTANCE_RECORD_BYTES;
        }
      }
    }

    const res = this.syncResult;
    res.frameIndex = frameIndex;
    res.interpAlpha = interpAlpha;
    res.visibleInstanceCount = visibleCount;
    res.activeBucketCount = activeBucketCount;
    res.bufferRebound = bufferRebound;
    res.uploadedBytes = uploadedBytes;
    res.activeWebGL2Rows = activeRows;

    res.cameraPosition[0] = hdrF32[8] ?? 0;
    res.cameraPosition[1] = hdrF32[9] ?? 0;
    res.cameraPosition[2] = hdrF32[10] ?? 0;
    res.cameraFar = hdrF32[11] ?? 1000;

    res.cameraQuat[0] = hdrF32[12] ?? 0;
    res.cameraQuat[1] = hdrF32[13] ?? 0;
    res.cameraQuat[2] = hdrF32[14] ?? 0;
    res.cameraQuat[3] = hdrF32[15] ?? 1;

    return res;
  }

  /** Reads bucket `index` into `out` with zero object allocations. */
  public readBucket(index: number, out: BucketDrawCommand): BucketDrawCommand {
    const view = this.bucketsU32;
    if (!view || index < 0 || index >= this.maxBuckets) {
      out.meshId = 0;
      out.materialId = 0;
      out.firstInstance = 0;
      out.instanceCount = 0;
      return out;
    }
    const base = index << 2;
    out.meshId = view[base] ?? 0;
    out.materialId = view[base + 1] ?? 0;
    out.firstInstance = view[base + 2] ?? 0;
    out.instanceCount = view[base + 3] ?? 0;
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
}
