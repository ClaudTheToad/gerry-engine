import * as THREE from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  POLISH_COMPILE_STAGE_ASYNC_SPEC,
  POLISH_COMPILE_STAGE_CANVAS_2D,
  POLISH_COMPILE_STAGE_MESH_LOAD,
  POLISH_COMPILE_STAGE_SURFACE_ADD,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_HEADER_BYTES,
  RENDER_ANIM_MAGIC,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_BYTES,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_INSTANCE_FLOATS,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import {
  AssetStreamer,
  EngineRenderer,
  StaticWorldChunkBuilder,
  VfxSystem,
  computeBatchedMeshReservedCounts,
  extractCookedLodGeometries,
  sanitizeBatchedInstanceScale,
  type ResidencyPlannerAdapter,
} from '../src/index.js';
import { cookMeshGlbBuffer } from '../../../tools/asset-cooker/gltf/cook-mesh.mjs';

function createHeadlessCanvas(width = 1280, height = 720): OffscreenCanvas {
  return {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: vi.fn(() => null),
  } as unknown as OffscreenCanvas;
}

function makeMockEngineRenderer(opts?: {
  isWebGPU?: boolean;
  quality?: 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';
  enablePostProcessing?: boolean;
  enableHud?: boolean;
  aaMode?: 'taau' | 'taa' | 'smaa' | 'fxaa' | 'none';
  enableIndirectCulling?: boolean;
  indirectCullingMinInstances?: number;
  hasTimestamp?: boolean;
  mockGpuDeltaMs?: number;
  isFallbackAdapter?: boolean;
}) {
  const isWebGPU = opts?.isWebGPU ?? true;
  const eng = new EngineRenderer({
    canvas: createHeadlessCanvas(),
    width: 1280,
    height: 720,
    forceWebGL: !isWebGPU,
    quality: opts?.quality ?? 'high-60hz',
    enablePostProcessing: opts?.enablePostProcessing ?? true,
    enableHud: opts?.enableHud ?? false,
    aaMode: opts?.aaMode,
    buildDefaultStaticArena: false,
    enableIndirectCulling: opts?.enableIndirectCulling,
    indirectCullingMinInstances: opts?.indirectCullingMinInstances,
  });

  if (isWebGPU) {
    const backendObj: Record<string, unknown> = {
      isWebGPUBackend: true,
      isWebGLBackend: false,
      hasTimestamp: opts?.hasTimestamp ?? false,
      parameters: {},
    };
    if (opts?.hasTimestamp) {
      backendObj.beginTimer = vi.fn(() => ({ token: 1 }));
      backendObj.endTimer = vi.fn(async () => ({
        start: 10,
        end: 10 + (opts.mockGpuDeltaMs ?? 2.345),
        delta: opts.mockGpuDeltaMs ?? 2.345,
      }));
    }
    (eng.renderer as unknown as { backend: Record<string, unknown> }).backend = backendObj;
  }

  vi.spyOn(eng.renderer, 'init').mockImplementation(async () => {
    (eng.renderer as unknown as { _initialized: boolean })._initialized = true;
    return eng.renderer;
  });
  vi.spyOn(eng.renderer, 'setPixelRatio').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'setSize').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'compileAsync').mockResolvedValue(undefined);
  vi.spyOn(eng.renderer, 'render').mockImplementation(() => {});
  (eng.renderer as unknown as { compute: ReturnType<typeof vi.fn> }).compute = vi.fn();

  if (opts?.isFallbackAdapter) {
    (eng as unknown as { isSoftwareRenderer: boolean }).isSoftwareRenderer = true;
  }

  return eng;
}

function buildWasmFrameArena(
  positions: ReadonlyArray<readonly [number, number, number, number]>,
  buckets: ReadonlyArray<readonly [number, number, number, number]>,
  frameIndex = 1,
): { mem: WebAssembly.Memory; headerPtr: number } {
  const mem = new WebAssembly.Memory({ initial: 64, maximum: 64 });
  const headerPtr = 0;
  const bucketPtr = RENDER_FRAME_HEADER_BYTES;
  const instPtr = bucketPtr + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;
  const dv = new DataView(mem.buffer);

  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.frameEpoch, frameIndex, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.simTick, frameIndex, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount, positions.length, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.activeBucketCount, buckets.length, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.instanceByteOffset, instPtr, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset, bucketPtr, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.interpAlpha, 1.0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 4, 2, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 8, 5, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 12, 200, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 4, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 8, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 12, 1, true);

  const instF32 = new Float32Array(mem.buffer, instPtr, RENDER_MAX_INSTANCES * RENDER_INSTANCE_FLOATS);
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i]!;
    const f = i * RENDER_INSTANCE_FLOATS;
    instF32[f] = p[0];
    instF32[f + 1] = p[1];
    instF32[f + 2] = p[2];
    instF32[f + 3] = p[3];
    instF32[f + 7] = 1;
  }

  for (let b = 0; b < buckets.length; b++) {
    const bkt = buckets[b]!;
    const off = bucketPtr + b * RENDER_BUCKET_DESCRIPTOR_BYTES;
    dv.setUint32(off, b & 0xffff, true);
    dv.setUint32(off + 4, bkt[2] >>> 0, true);
    dv.setUint32(off + 8, bkt[3] >>> 0, true);
    dv.setUint32(off + 12, ((bkt[0] & 0xffff) << 16) | (bkt[1] & 0xffff), true);
  }

  return { mem, headerPtr };
}

function buildMinimalGlbFromGeometry(geom: THREE.BufferGeometry): Uint8Array {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute;
  const nrm = geom.getAttribute('normal') as THREE.BufferAttribute;
  const uv = geom.getAttribute('uv') as THREE.BufferAttribute;
  const idx = geom.getIndex()!;

  const posF32 = Float32Array.from(pos.array);
  const nrmF32 = Float32Array.from(nrm.array);
  const uvF32 = Float32Array.from(uv.array);
  const idxU16 = Uint16Array.from(idx.array);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = posF32[i * 3]!, y = posF32[i * 3 + 1]!, z = posF32[i * 3 + 2]!;
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
  }

  const chunks: Uint8Array[] = [];
  let cursor = 0;
  const push = (bytes: Uint8Array) => {
    const off = cursor;
    chunks.push(bytes);
    cursor = (cursor + bytes.byteLength + 3) & ~3;
    return off;
  };
  const posOff = push(new Uint8Array(posF32.buffer));
  const nrmOff = push(new Uint8Array(nrmF32.buffer));
  const uvOff = push(new Uint8Array(uvF32.buffer));
  const idxOff = push(new Uint8Array(idxU16.buffer));
  const binBuf = new Uint8Array(cursor);
  for (let i = 0, p = 0; i < chunks.length; i++) {
    binBuf.set(chunks[i]!, p);
    p = (p + chunks[i]!.byteLength + 3) & ~3;
  }

  const jsonObj = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'SphereNode', mesh: 0 }],
    meshes: [
      {
        name: 'SphereMesh',
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
            mode: 4,
          },
        ],
      },
    ],
    materials: [{ name: 'TestMat', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }],
    buffers: [{ byteLength: binBuf.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: posOff, byteLength: posF32.byteLength, target: 34962 },
      { buffer: 0, byteOffset: nrmOff, byteLength: nrmF32.byteLength, target: 34962 },
      { buffer: 0, byteOffset: uvOff, byteLength: uvF32.byteLength, target: 34962 },
      { buffer: 0, byteOffset: idxOff, byteLength: idxU16.byteLength, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        byteOffset: 0,
        componentType: 5126,
        count: pos.count,
        type: 'VEC3',
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      },
      { bufferView: 1, byteOffset: 0, componentType: 5126, count: pos.count, type: 'VEC3' },
      { bufferView: 2, byteOffset: 0, componentType: 5126, count: pos.count, type: 'VEC2' },
      { bufferView: 3, byteOffset: 0, componentType: 5123, count: idxU16.length, type: 'SCALAR' },
    ],
  };

  const rawJson = new TextEncoder().encode(JSON.stringify(jsonObj));
  const jsonLen = (rawJson.byteLength + 3) & ~3;
  const totalLen = 12 + 8 + jsonLen + 8 + binBuf.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(rawJson, 20);
  for (let i = rawJson.byteLength; i < jsonLen; i++) out[20 + i] = 0x20;
  const binOff = 20 + jsonLen;
  dv.setUint32(binOff, binBuf.byteLength, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  out.set(binBuf, binOff + 8);
  return out;
}

describe('Gerry Engine v0.6.5 Polish Renderer Upgrades', () => {
  describe('1. Boot Warmup, Conditional VFX Prewarm, Watchdog & 5-Stage Telemetry', () => {
    it('warms WebGPU cohorts & post passes behind curtain while keeping VfxSystem at 0 B when vfxPrewarm is omitted', async () => {
      const eng = makeMockEngineRenderer({
        isWebGPU: true,
        quality: 'high-60hz',
        enablePostProcessing: true,
        enableHud: true,
      });
      await eng.init();

      const lod0 = new THREE.BoxGeometry(1, 1, 1);
      const lod1 = new THREE.BoxGeometry(1, 1, 1);
      const lod2 = new THREE.BoxGeometry(1, 1, 1);
      eng.registerCohortMeshLods(5, [lod0, lod1, lod2]);

      const postPassSpy = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(eng.postProcessingPipeline!, 'getActiveWarmupPasses').mockReturnValue([
        { name: 'MockPostPass', compileAsync: postPassSpy },
      ]);

      const stages: Array<[number, number]> = [];
      const progressEvents: number[] = [];

      const report = await eng.warmupBootPipelinesAsync({
        declaredCohorts: [{ meshId: 5, materialId: 1, includeIndirect: true }],
        vfxPrewarm: false,
        onProgress: (p) => progressEvents.push(p),
        onCompileStage: (stage, count) => stages.push([stage, count]),
      });

      expect(report.backend).toBe('webgpu');
      expect(report.timedOut).toBe(false);
      // 3 LOD tiers * (direct + indirect) = 6 shells pre-instantiated!
      expect(report.preinstantiatedShellCount).toBe(6);
      expect(report.compiledPostPassCount).toBe(1);
      expect(report.vfxPrewarmed).toBe(false);
      expect(report.webglWarmupRendered).toBe(false);
      expect(postPassSpy).toHaveBeenCalledTimes(1);

      // Strict lazy VFX invariant preserved: 0 B VRAM when vfxPrewarm is false/omitted
      expect(eng.getVfxSystem()!.isInitialized).toBe(false);
      expect(eng.getVfxSystem()!.getVramBytes()).toBe(0);

      // Stage telemetry & monotonic progress
      expect(report.stageCounts[POLISH_COMPILE_STAGE_CANVAS_2D]).toBe(1);
      expect(report.stageCounts[POLISH_COMPILE_STAGE_MESH_LOAD]).toBeGreaterThanOrEqual(1);
      expect(report.stageCounts[POLISH_COMPILE_STAGE_SURFACE_ADD]).toBe(6);
      expect(report.stageCounts[POLISH_COMPILE_STAGE_ASYNC_SPEC]).toBeGreaterThanOrEqual(2);
      expect(stages.some(([s]) => s === POLISH_COMPILE_STAGE_SURFACE_ADD)).toBe(true);
      expect(progressEvents[0]).toBe(0);
      expect(progressEvents[progressEvents.length - 1]).toBe(1);

      // Pre-warmed shells must remain hidden with instanceCount=0 until renderFromWasm enables them
      const priv = eng as unknown as {
        cohortShells: Map<number, Array<{ mesh: THREE.Mesh; instancedGeometry: THREE.InstancedBufferGeometry }>>;
      };
      for (const pool of priv.cohortShells.values()) {
        for (const sh of pool) {
          expect(sh.mesh.visible).toBe(false);
          expect(sh.instancedGeometry.instanceCount).toBe(0);
        }
      }

      lod0.dispose();
      lod1.dispose();
      lod2.dispose();
      await eng.dispose();
    });

    it('prewarms VfxSystem + soft-depth only when vfxPrewarm === true, runs WebGL2 hidden render pass, and trips budgetMs watchdog cleanly', async () => {
      // 1. WebGPU with vfxPrewarm: true
      const gpuEng = makeMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
      await gpuEng.init();
      const gpuReport = await gpuEng.warmupBootPipelinesAsync({ vfxPrewarm: true });
      expect(gpuReport.vfxPrewarmed).toBe(true);
      expect(gpuEng.getVfxSystem()!.isInitialized).toBe(true);
      expect(gpuEng.getVfxSystem()!.getVramBytes()).toBeGreaterThan(0);
      // Soft depth demand restores to false since no soft particles were spawned
      expect(gpuEng.postProcessingPipeline!.isSoftParticlesDepthRequested).toBe(false);
      await gpuEng.dispose();

      // 2. WebGL2 runs compileAsync + 1 hidden warmup render pass behind the curtain
      const glEng = makeMockEngineRenderer({ isWebGPU: false, quality: 'competitive-120hz' });
      await glEng.init();
      const pipelineRenderSpy = vi
        .spyOn(glEng.postProcessingPipeline!, 'render')
        .mockImplementation(() => {});
      const glReport = await glEng.warmupBootPipelinesAsync({
        declaredCohorts: [{ meshId: 2, materialId: 0, lodTiers: [0] }],
      });
      expect(glReport.backend).toBe('webgl2');
      expect(glReport.webglWarmupRendered).toBe(true);
      expect(pipelineRenderSpy).toHaveBeenCalledTimes(1);
      await glEng.dispose();

      // 3. Watchdog timeout bounds stall cleanly (SwiftShader CI protection)
      const swEng = makeMockEngineRenderer({
        isWebGPU: true,
        isFallbackAdapter: true,
        enablePostProcessing: false,
      });
      await swEng.init();
      vi.spyOn(swEng.renderer, 'compileAsync').mockImplementation(
        () => new Promise<void>(() => {}),
      );
      const swReport = await swEng.warmupBootPipelinesAsync({
        budgetMs: 25,
        declaredCohorts: [{ meshId: 1, materialId: 0, lodTiers: [0] }],
      });
      expect(swReport.timedOut).toBe(true);
      expect(swReport.budgetMs).toBe(25);
      await swEng.dispose();
    });

    it('expands both storageResources.ssboAttr (2 MiB) and animStorageResources.ssboAttr (640 KiB) before compileAsync/compileComputeAsync so Frame-0 syncAnim(12,260) never overflows a 16-byte WebGPU buffer', async () => {
      const eng = makeMockEngineRenderer({
        isWebGPU: true,
        quality: 'high-60hz',
        enablePostProcessing: true,
      });

      const backend = (eng.renderer as unknown as { backend: Record<string, unknown> }).backend;
      backend.device = {};

      let lockedInstBytesAtCompile = 0;
      let lockedAnimBytesAtCompile = 0;
      let lockedInstBytesAtCompute = 0;
      let lockedAnimBytesAtCompute = 0;

      vi.spyOn(eng.renderer, 'compileAsync').mockImplementation(async () => {
        lockedInstBytesAtCompile = eng.dualTierStorage?.ssboAttr?.array.byteLength ?? 0;
        lockedAnimBytesAtCompile = eng.dualTierAnimStorage?.ssboAttr?.array.byteLength ?? 0;
      });
      (
        eng.renderer as unknown as {
          compileComputeAsync: (nodes: unknown[]) => Promise<void>;
        }
      ).compileComputeAsync = vi.fn(async () => {
        lockedInstBytesAtCompute = eng.dualTierStorage?.ssboAttr?.array.byteLength ?? 0;
        lockedAnimBytesAtCompute = eng.dualTierAnimStorage?.ssboAttr?.array.byteLength ?? 0;
      });

      await eng.init();

      // Even immediately after init() (which calls warmupScenePipelinesAsync), neither SSBO may stay 32B/16B!
      expect(lockedInstBytesAtCompile).toBe(RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES);
      expect(lockedAnimBytesAtCompile).toBe(
        RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_BYTES,
      );

      // Register a VAT cohort (meshId=2) and run full boot warmup with TAA active (scatterComputeNode enabled)
      const vatGeom = new THREE.BoxGeometry(1, 1, 1);
      const vatPosTex = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
      eng.registerCohortMeshLods(2, [vatGeom]);
      eng.registerCohortMaterial(2, {
        name: 'VatDrone',
        vat: { posTex: vatPosTex, clipTable: [new THREE.Vector4(0, 4, 1, 0)] },
      });

      lockedInstBytesAtCompile = 0;
      lockedAnimBytesAtCompile = 0;
      await eng.warmupBootPipelinesAsync({
        declaredCohorts: [{ meshId: 2, materialId: 2, lodTiers: [0], includeIndirect: false }],
      });

      expect(lockedInstBytesAtCompile).toBe(RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES);
      expect(lockedAnimBytesAtCompile).toBe(
        RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_BYTES,
      );
      expect(lockedInstBytesAtCompute).toBe(RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES);
      expect(lockedAnimBytesAtCompute).toBe(
        RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_BYTES,
      );

      // Also verify empty declaredCohorts + renderFromWasm(12,260 anim instances = 196,160 B write)
      const animCount = 12_260;
      const { mem, headerPtr } = buildWasmFrameArena(
        [[0, 0, 0, 1]],
        [[2, 2, 0, animCount]],
        1,
      );
      const dv = new DataView(mem.buffer);
      dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount, animCount, true);
      const instEnd =
        RENDER_FRAME_HEADER_BYTES +
        RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES +
        RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES;
      const animHdrPtr = (instEnd + 63) & ~63;
      const animBufPtr = animHdrPtr + RENDER_ANIM_HEADER_BYTES;
      dv.setUint32(animHdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.magic, RENDER_ANIM_MAGIC, true);
      dv.setUint32(animHdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset, animBufPtr, true);
      dv.setUint32(animHdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animFirstInstance, 0, true);
      dv.setUint32(animHdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animInstanceCount, animCount, true);

      eng.renderFromWasm(mem, headerPtr, {
        syncCamera: false,
        animHeaderByteOffset: animHdrPtr,
      });

      const animSsbo = eng.dualTierAnimStorage!.ssboAttr!;
      expect(animSsbo.array.byteLength).toBe(
        RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_BYTES,
      );
      const writeRange = animSsbo.updateRanges[0]!;
      const writeBytes = writeRange.count * animSsbo.array.BYTES_PER_ELEMENT;
      expect(writeBytes).toBe(animCount * RENDER_ANIM_RECORD_BYTES); // 196,160 B
      expect(writeBytes).toBeLessThanOrEqual(lockedAnimBytesAtCompute);

      vatGeom.dispose();
      vatPosTex.dispose();
      await eng.dispose();
    });
  });

  describe('2. GPUTimer, timestamp-query Adapter Probing & Honest Direct/Indirect Draw Split', () => {
    it('requests timestamp-query when adapter supports it, records async GPUTimer us, degrades cleanly on unsupported mocks, and splits direct vs indirect draws', async () => {
      const prevNavGpu = (globalThis.navigator as unknown as { gpu?: unknown }).gpu;
      const requestAdapterMock = vi.fn().mockResolvedValue({
        isFallbackAdapter: true,
        features: new Set(['timestamp-query']),
        limits: {
          maxSampledTexturesPerShaderStage: 32,
          maxStorageTexturesPerShaderStage: 8,
        },
      });
      Object.defineProperty(globalThis.navigator, 'gpu', {
        value: { requestAdapter: requestAdapterMock },
        configurable: true,
      });

      try {
        const eng = makeMockEngineRenderer({
          isWebGPU: true,
          enablePostProcessing: false,
          hasTimestamp: true,
          mockGpuDeltaMs: 3.5,
          enableIndirectCulling: true,
          indirectCullingMinInstances: 4,
        });
        await eng.init();

        const backendParams = (
          eng.renderer as unknown as {
            backend: { parameters?: { requiredFeatures?: string[]; requiredLimits?: Record<string, number> } };
          }
        ).backend.parameters!;
        expect(backendParams.requiredFeatures).toContain('timestamp-query');

        // Build 4-instance indexed cohort -> 1 indirect slot + 5 direct info.render.drawCalls
        const box = new THREE.BoxGeometry(1, 1, 1);
        eng.registerCohortGeometry(0, box);
        (eng.renderer as unknown as { info: { render: { drawCalls: number; triangles: number } } }).info = {
          render: { drawCalls: 5, triangles: 240 },
        };

        const { mem, headerPtr } = buildWasmFrameArena(
          [
            [0, 0, -5, 1],
            [1, 0, -5, 1],
            [2, 0, -5, 1],
            [3, 0, -5, 1],
          ],
          [[0, 0, 0, 4]],
        );

        eng.renderFromWasm(mem, headerPtr, { syncCamera: false });
        // Flush non-blocking GPUTimer promise
        await new Promise((r) => setTimeout(r, 0));

        const statsOut = {
          directDrawCalls: 0,
          indirectDrawCalls: 0,
          totalDrawCalls: 0,
          triangles: 0,
          gpuPassUs: 0,
          gpuTimerSupported: false,
        };
        const returned = eng.getFrameStats(statsOut);
        expect(returned).toBe(statsOut);
        expect(statsOut.directDrawCalls).toBe(5);
        expect(statsOut.indirectDrawCalls).toBe(1);
        expect(statsOut.totalDrawCalls).toBe(6);
        expect(statsOut.triangles).toBe(240);
        expect(statsOut.gpuTimerSupported).toBe(true);
        expect(statsOut.gpuPassUs).toBe(3500);

        const diag = eng.getRenderDiagnostics();
        expect(diag.directDrawCalls).toBe(5);
        expect(diag.indirectDrawCalls).toBe(1);
        expect(diag.totalDrawCalls).toBe(6);
        expect(diag.gpuPassUs).toBe(3500);

        box.dispose();
        await eng.dispose();

        // Unsupported mock/WebGL2 degrades cleanly with gpuPassUs === 0
        const glEng = makeMockEngineRenderer({
          isWebGPU: false,
          enablePostProcessing: false,
          hasTimestamp: false,
        });
        await glEng.init();
        glEng.renderCurrentScene();
        const glStats = glEng.getFrameStats();
        expect(glStats.gpuTimerSupported).toBe(false);
        expect(glStats.gpuPassUs).toBe(0);
        expect(glStats.indirectDrawCalls).toBe(0);
        await glEng.dispose();
      } finally {
        Object.defineProperty(globalThis.navigator, 'gpu', {
          value: prevNavGpu,
          configurable: true,
        });
      }
    });
  });

  describe('3. O(1) Wasm Bucket LOD Tier Override & extras.gerryLods / gerryBounds Extraction', () => {
    it('extracts simplifyScale/boundRadius from cooked GLB (with legacy boundingSphere fallback), exposes getCohortLodSpecs(), and overrides renderFromWasm LOD in O(1)', async () => {
      // 1. Cooked GLB with extras.gerryLods & extras.gerryBounds
      const sphere = new THREE.SphereGeometry(2.0, 24, 16);
      const rawGlb = buildMinimalGlbFromGeometry(sphere);
      const cooked = await cookMeshGlbBuffer(rawGlb, { lods: [1, 0.5, 0.25] });

      const streamer = new AssetStreamer({ maxTextureVramBytes: 64 * 1024 * 1024 });
      await streamer.initLoaders({} as never, '');
      const gltf = await streamer.parseGltf(cooked.glbBytes.buffer.slice(0) as ArrayBuffer);
      const lodMap = await extractCookedLodGeometries(gltf);
      expect(lodMap.size).toBe(1);
      const chain = Array.from(lodMap.values())[0]!;
      expect(chain.length).toBeGreaterThanOrEqual(2);
      expect((chain[0]!.userData.gerryBounds as { simplifyScale: number }).simplifyScale).toBeGreaterThan(0);
      expect((chain[0]!.userData.gerryBounds as { boundRadius: number }).boundRadius).toBeGreaterThan(0);

      // 2. Legacy GLB fallback without simplifyScale/gerryBounds -> falls back to boundingSphere.radius
      const legacyGeom = new THREE.BoxGeometry(2, 2, 2);
      legacyGeom.computeBoundingSphere();
      const legacyRadius = legacyGeom.boundingSphere!.radius;
      const legacyMesh = new THREE.Mesh(legacyGeom, new THREE.MeshStandardMaterial());
      legacyMesh.userData.gerryLods = [
        { lodIndex: 0, ratio: 1, indexCount: 36, maxError: 0, accessor: 0 },
      ];
      const legacyGroup = new THREE.Group();
      legacyGroup.add(legacyMesh);
      const legacyMap = await extractCookedLodGeometries({
        scene: legacyGroup,
        parser: { getDependency: async () => new THREE.BufferAttribute(new Uint16Array(0), 1) },
      } as unknown as GLTF);
      const legacyChain = Array.from(legacyMap.values())[0]!;
      expect((legacyChain[0]!.userData.gerryBounds as { boundRadius: number }).boundRadius).toBeCloseTo(
        legacyRadius,
        4,
      );
      expect((legacyChain[0]!.userData.gerryBounds as { simplifyScale: number }).simplifyScale).toBeCloseTo(
        legacyRadius,
        4,
      );

      // 3. EngineRenderer.getCohortLodSpecs() & O(1) setPolishBucketLodTiers override
      const eng = makeMockEngineRenderer({
        isWebGPU: true,
        enablePostProcessing: false,
        enableIndirectCulling: false,
      });
      await eng.init();
      eng.registerCohortMeshLods(11, chain);
      const specs = eng.getCohortLodSpecs();
      expect(specs).toHaveLength(1);
      expect(specs[0]!.meshId).toBe(11);
      expect(specs[0]!.simplifyScale).toBeGreaterThan(0);
      expect(specs[0]!.boundRadius).toBeGreaterThan(0);

      const selectSpy = vi.spyOn(eng, 'selectCohortLodLevel');
      const { mem, headerPtr } = buildWasmFrameArena(
        [[0, 0, 0, 1]],
        [[11, 0, 0, 1]],
      );

      // Wasm bucket tier = 2 overrides distance heuristic completely in O(1)
      const tiers = new Uint8Array([2, 255]);
      eng.setPolishBucketLodTiers(tiers);
      eng.renderFromWasm(mem, headerPtr, { syncCamera: false });
      expect(selectSpy).not.toHaveBeenCalled();

      const activeShells = (
        eng as unknown as {
          activeShellsPrevFrame: Array<{ instancedGeometry: THREE.InstancedBufferGeometry }>;
        }
      ).activeShellsPrevFrame;
      expect(activeShells[0]!.instancedGeometry.index).toBe(chain[Math.min(2, chain.length - 1)]!.index);

      // Sentinel 255 or null falls back to selectCohortLodLevel
      tiers[0] = 255;
      eng.renderFromWasm(mem, headerPtr, { syncCamera: false });
      expect(selectSpy).toHaveBeenCalledTimes(1);

      eng.setPolishBucketLodTiers(null);
      eng.renderFromWasm(mem, headerPtr, { syncCamera: false });
      expect(selectSpy).toHaveBeenCalledTimes(2);

      sphere.dispose();
      legacyGeom.dispose();
      streamer.dispose();
      await eng.dispose();
    });
  });

  describe('4. StaticWorldChunkBuilder BatchedMesh Safe Reservation, swapChunkLod & Idle optimize()', () => {
    it('pre-reserves max(lod0..2) * 1.10, clamps scale >= 1e-4, swaps LODs without throwing, and gates optimize()', () => {
      expect(computeBatchedMeshReservedCounts([100, 60, 20], [300, 180, 60])).toEqual({
        reservedVertexCount: 110,
        reservedIndexCount: 330,
      });
      expect(sanitizeBatchedInstanceScale(-3)).toBe(1e-4);
      expect(sanitizeBatchedInstanceScale(0)).toBe(1e-4);
      expect(sanitizeBatchedInstanceScale(Number.NaN)).toBe(1e-4);
      expect(sanitizeBatchedInstanceScale(2.5)).toBe(2.5);

      const lod0 = new THREE.SphereGeometry(1, 16, 12);
      const lod1 = new THREE.SphereGeometry(1, 10, 8);
      const lod2 = new THREE.BoxGeometry(1, 1, 1);

      const mat = new THREE.MeshStandardMaterial({ name: 'ChunkMat' });
      // Build initially at coarse LOD2 while passing full lodChains so LOD0 headroom is pre-reserved!
      const mesh = new THREE.Mesh(lod2, mat);
      mesh.scale.set(0, -2, 1.5); // zero and negative scales get sanitized >= 1e-4!
      const root = new THREE.Group();
      root.add(mesh);

      const builder = new StaticWorldChunkBuilder('high-60hz');
      const lodChains = new Map<THREE.Object3D, readonly THREE.BufferGeometry[]>([
        [mesh, [lod0, lod1, lod2]],
      ]);

      const handle = builder.buildChunk(root, {
        chunkId: 'chunk_lod_test',
        lodChains,
      });
      expect(handle.drawCallCount).toBe(1);

      // Verify matrix scale was sanitized >= 1e-4
      const matOut = new THREE.Matrix4();
      const pos = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const scl = new THREE.Vector3();
      handle.batches[0]!.getMatrixAt(0, matOut);
      matOut.decompose(pos, quat, scl);
      expect(scl.x).toBeCloseTo(1e-4, 6);
      expect(scl.x).toBeGreaterThan(0);
      expect(scl.y).toBeGreaterThanOrEqual(1e-4);
      expect(scl.z).toBeCloseTo(1.5, 4);

      // Swapping up from LOD2 -> LOD0 must NOT throw!
      expect(() => builder.swapChunkLod('chunk_lod_test', 0)).not.toThrow();
      expect(builder.swapChunkLod('chunk_lod_test', 0)).toBe(true);
      expect(builder.swapChunkLod('chunk_lod_test', 1)).toBe(true);
      expect(handle.drawCallCount).toBe(1);

      // Oversized unreserved geometry fails cleanly (returns false, never throws)
      const huge = new THREE.SphereGeometry(2, 64, 64);
      expect(() => builder.swapChunkLod('chunk_lod_test', [huge])).not.toThrow();
      expect(builder.swapChunkLod('chunk_lod_test', [huge])).toBe(false);

      // Idle optimize() guard: only runs when frag > 0.35 && headroomMs > 6
      const batch = handle.batches[0]!;
      const optSpy = vi.spyOn(batch, 'optimize');
      // Add a second large geometry and delete it to create >35% fragmentation
      const extraGeom = new THREE.SphereGeometry(1, 32, 24);
      const batchAny = batch as unknown as {
        _maxVertexCount: number;
        _maxIndexCount: number;
      };
      // Build a dedicated fragmented batch to verify exact thresholds cleanly
      const fragBatch = new THREE.BatchedMesh(4, 2000, 4000, mat);
      const gA = fragBatch.addGeometry(new THREE.BoxGeometry(1, 1, 1), 100, 100);
      fragBatch.addGeometry(new THREE.BoxGeometry(1, 1, 1), 900, 900);
      fragBatch.deleteGeometry(gA); // 100/1000 = 0.10 fragmentation <= 0.35
      const fragSpy = vi.spyOn(fragBatch, 'optimize');
      expect(builder.getBatchFragmentation(fragBatch)).toBeCloseTo(0.1, 2);
      expect(builder.maybeOptimizeBatch(fragBatch, 10)).toBe(false);
      expect(fragSpy).not.toHaveBeenCalled();

      // Now delete the 900-vert block after adding a small tail -> > 0.35 fragmentation!
      const gTail = fragBatch.addGeometry(new THREE.BoxGeometry(1, 1, 1), 100, 100);
      void gTail;
      fragBatch.deleteGeometry(1); // 900/1100 ~= 0.818 fragmentation > 0.35
      expect(builder.getBatchFragmentation(fragBatch)).toBeGreaterThan(0.35);
      // Busy frame (headroomMs <= 6) must NOT optimize
      expect(builder.maybeOptimizeBatch(fragBatch, 6.0)).toBe(false);
      expect(fragSpy).not.toHaveBeenCalled();
      // Idle frame (headroomMs > 6) runs optimize()
      expect(builder.maybeOptimizeBatch(fragBatch, 8.5)).toBe(true);
      expect(fragSpy).toHaveBeenCalledTimes(1);

      void batchAny;
      void optSpy;
      fragBatch.dispose();
      huge.dispose();
      extraGeom.dispose();
      lod0.dispose();
      lod1.dispose();
      lod2.dispose();
      builder.dispose();
    });
  });

  describe('5. AssetStreamer gltfCache Eviction, 3-Frame Deferred Disposal, 2Q-SIEVE Adapter & Upload Clamps', () => {
    it('tracks & evicts gltfCache under maxVramBytes, enforces 3-frame deferred disposal with 0 UAF/double-dispose, and clamps maxInFlightUploads', async () => {
      const evictedKeys: string[] = [];
      const planner: ResidencyPlannerAdapter = {
        touchOrInsert: vi.fn(),
        onEvicted: (key) => evictedKeys.push(key),
        advanceFrame: vi.fn(),
      };

      const streamer = new AssetStreamer({
        maxTextureVramBytes: 1600,
        mobile: true,
        maxInFlightUploads: 8, // must clamp <= 1 on mobile!
        residencyPlanner: planner,
      });
      expect(streamer.maxInFlightUploadLimit).toBe(1);

      const desktopStreamer = new AssetStreamer({
        maxTextureVramBytes: 64 * 1024,
        mobile: false,
        maxInFlightUploads: 8, // must clamp <= 2 on desktop!
      });
      expect(desktopStreamer.maxInFlightUploadLimit).toBe(2);

      const tex1 = new THREE.DataTexture(new Uint8Array(4 * 8 * 8), 8, 8);
      const tex1Dispose = vi.spyOn(tex1, 'dispose');
      const mat1 = new THREE.MeshStandardMaterial({ map: tex1 });
      const geom1 = new THREE.BoxGeometry(1, 1, 1);
      const sceneMesh = new THREE.Mesh(geom1, mat1);
      const gltf1 = { scene: new THREE.Group().add(sceneMesh) } as unknown as GLTF;
      const geom1Dispose = vi.spyOn(geom1, 'dispose');
      const mat1Dispose = vi.spyOn(mat1, 'dispose');

      const tex2 = new THREE.DataTexture(new Uint8Array(4 * 8 * 8), 8, 8);
      const mat2 = new THREE.MeshStandardMaterial({ map: tex2 });
      const geom2 = new THREE.BoxGeometry(1, 1, 1);
      const gltf2 = { scene: new THREE.Group().add(new THREE.Mesh(geom2, mat2)) } as unknown as GLTF;

      let nextLoad = gltf1;
      (streamer as unknown as { gltfLoader: { loadAsync: () => Promise<GLTF> } }).gltfLoader = {
        loadAsync: async () => nextLoad,
      };

      const loaded1 = await streamer.loadGltf('chunks/chunk_a.glb');
      expect(loaded1).toBe(gltf1);
      expect(streamer.cachedGltfCount).toBe(1);
      expect(streamer.vramUsedBytes).toBeGreaterThan(1000);

      // Track live material slot pointing to tex1 so eviction immediately rebinds to fallbackMipTail (0 UAF!)
      streamer.trackMaterialSlots(sceneMesh);

      // Loading chunk_b exceeds 2400 B cap -> evicts chunk_a immediately from cache & rebinds,
      // while deferring GPU .dispose() by 3 frames!
      nextLoad = gltf2;
      await streamer.loadGltf('chunks/chunk_b.glb');
      expect(streamer.cachedGltfCount).toBe(1);
      expect(evictedKeys).toEqual(['url:chunks/chunk_a.glb']);
      expect(mat1.map).toBe(streamer.fallbackTexture);
      expect(streamer.pendingRetirementCount).toBe(1);

      // Frames 0..2: NOT disposed yet!
      expect(tex1Dispose).not.toHaveBeenCalled();
      streamer.advanceFrame(1);
      streamer.advanceFrame(2);
      expect(tex1Dispose).not.toHaveBeenCalled();
      expect(geom1Dispose).not.toHaveBeenCalled();

      // Frame 3: deferred GPU retirement drains -> disposed exactly ONCE!
      const retired = streamer.advanceFrame(3);
      expect(retired).toBe(1);
      expect(streamer.pendingRetirementCount).toBe(0);
      expect(tex1Dispose).toHaveBeenCalledTimes(1);
      expect(geom1Dispose).toHaveBeenCalledTimes(1);
      expect(mat1Dispose).toHaveBeenCalledTimes(1);

      // Subsequent frames & dispose(): strictly 0 double-dispose!
      streamer.advanceFrame(4);
      streamer.dispose();
      expect(tex1Dispose).toHaveBeenCalledTimes(1);
      expect(geom1Dispose).toHaveBeenCalledTimes(1);
      expect(mat1Dispose).toHaveBeenCalledTimes(1);
      expect(streamer.cachedGltfCount).toBe(0);

      desktopStreamer.dispose();
    });

    it('supports zero-array-alloc ResidencyPlannerAdapter eviction and enforces maxInFlightUploads concurrency on enqueueUpgrade', async () => {
      const fifoKeys: string[] = [];
      const planner: ResidencyPlannerAdapter = {
        touchOrInsert(key) {
          if (!fifoKeys.includes(key)) fifoKeys.push(key);
        },
        selectEvictionVictims(_neededBytes, visitor) {
          for (let i = 0; i < fifoKeys.length; i++) {
            if (!visitor(fifoKeys[i]!)) break;
          }
        },
        onEvicted(key) {
          const idx = fifoKeys.indexOf(key);
          if (idx >= 0) fifoKeys.splice(idx, 1);
        },
      };

      const streamer = new AssetStreamer({
        maxTextureVramBytes: 1024,
        mobile: true,
        residencyPlanner: planner,
      });

      const tA = new THREE.Texture();
      const tB = new THREE.Texture();
      const tADispose = vi.spyOn(tA, 'dispose');
      streamer.registerTexture('texA', tA, 600);
      streamer.registerTexture('texB', tB, 600);
      expect(streamer.touchOrFallback('texA')).toBe(streamer.fallbackTexture);
      expect(tADispose).not.toHaveBeenCalled();
      streamer.advanceFrame(3);
      expect(tADispose).toHaveBeenCalledTimes(1);

      // Upload concurrency clamped to 1 on mobile
      let active = 0;
      let peakActive = 0;
      const runTask = async () => {
        active += 1;
        if (active > peakActive) peakActive = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
      };
      await Promise.all([
        streamer.enqueueUpgrade('u1', runTask),
        streamer.enqueueUpgrade('u2', runTask),
        streamer.enqueueUpgrade('u3', runTask),
      ]);
      expect(peakActive).toBe(1);

      streamer.dispose();
    });
  });

  describe('6. Zero-Recompilation Governor Controls & VfxSystem.setBudgetScale', () => {
    it('quantizes renderScale (>= 0.02 delta, [0.668..1.0]) without recreating EnginePostPipeline and scales VFX zero-alloc', async () => {
      // 1. TAAU mode: quantized setTaaUniforms without recreating EnginePostPipeline
      const taauEng = makeMockEngineRenderer({
        isWebGPU: true,
        quality: 'high-60hz',
        aaMode: 'taau',
      });
      await taauEng.init();
      const initialPipeline = taauEng.postProcessingPipeline!;
      const taaSpy = vi.spyOn(initialPipeline, 'setTaaUniforms');
      const resizeSpy = vi.spyOn(initialPipeline, 'resize');

      // Sub-threshold delta (< 0.02) from default 0.75 -> NO resize/resetTemporalHistory!
      taauEng.applyPolishGovernorControls({ renderScale: 0.76 });
      expect(taaSpy).not.toHaveBeenCalled();
      expect(resizeSpy).not.toHaveBeenCalled();

      // Significant delta (>= 0.02) -> updates renderScale via setTaaUniforms without recreating pipeline!
      taauEng.applyPolishGovernorControls({ renderScale: 0.9 });
      expect(taauEng.postProcessingPipeline).toBe(initialPipeline);
      expect(taaSpy).toHaveBeenCalledTimes(1);
      expect(taauEng.getPolishGovernorControls().renderScale).toBeCloseTo(0.9, 2);

      // Sub-threshold jitter around 0.90 -> skipped!
      taauEng.applyPolishGovernorControls({ renderScale: 0.908 });
      expect(taaSpy).toHaveBeenCalledTimes(1);
      await taauEng.dispose();

      // 2. Non-TAAU mode (SMAA / WebGL2): degrades pixelRatio cleanly without recreating EnginePostPipeline
      const glEng = makeMockEngineRenderer({
        isWebGPU: false,
        quality: 'competitive-120hz',
        aaMode: 'smaa',
      });
      await glEng.init();
      const glPipeline = glEng.postProcessingPipeline!;
      const setPrSpy = vi.spyOn(glEng.renderer, 'setPixelRatio');
      const glResizeSpy = vi.spyOn(glPipeline, 'resize');
      setPrSpy.mockClear();
      glResizeSpy.mockClear();

      glEng.applyPolishGovernorControls({ renderScale: 0.99 });
      expect(setPrSpy).not.toHaveBeenCalled();

      glEng.applyPolishGovernorControls({ renderScale: 0.75 });
      expect(glEng.postProcessingPipeline).toBe(glPipeline);
      expect(glPipeline.getAaMode()).toBe('smaa');
      expect(setPrSpy).toHaveBeenCalled();
      expect(glResizeSpy).toHaveBeenCalled();
      expect(glEng.getPolishGovernorControls().renderScale).toBeCloseTo(0.76, 2);
      await glEng.dispose();

      // 3. VfxSystem.setBudgetScale (0.25..1.0) scales burst counts and emitter rates
      const vfx = new VfxSystem({ preferCompute: false, isWebGPU: false });
      vfx.setBudgetScale(0.1); // clamps to 0.25!
      expect(vfx.getBudgetScale()).toBe(0.25);

      const emitted = vfx.burst({ preset: 'spark', count: 20 });
      expect(emitted).toBe(5);

      vfx.setBudgetScale(0.5);
      vfx.spawnEmitter({ preset: 'spark', rate: 20 });
      const cam = new THREE.PerspectiveCamera();
      const stats = vfx.update(0.1, cam); // 0.1 * 20 * 0.5 = 1 particle
      expect(stats.activeEstimate).toBe(6);

      vfx.dispose();
    });
  });
});
