import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import * as ktxParse from 'three/addons/libs/ktx-parse.module.js';
import { describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_INSTANCE_FLOATS,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import {
  EnginePostPipeline,
  EngineRenderer,
  VAT_ASSET_FORMAT,
  WasmRenderArenaSync,
  createBlueNoise64Texture,
  createSmaaAreaTexture,
  createSmaaSearchTexture,
  loadVatKtx2DataTexture,
  parseCubeLutBytes,
  parseCubeLutText,
  parseVatMetadata,
} from '../src/index.js';
import { MAX_CUBE_LUT_BYTES } from '../src/lut-cube-loader.js';
import { assertNoPrototypePollution } from '../src/vat-asset.js';
import { validateBasisTranscodeDimensions } from '../src/basis-transcoder.worker.js';

const {
  KHR_SUPERCOMPRESSION_NONE,
  KHR_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_R32G32B32A32_SFLOAT,
} = ktxParse;
const { createDefaultContainer, write: writeKtx2Container } = ktxParse as unknown as {
  createDefaultContainer: () => {
    vkFormat: number;
    typeSize: number;
    pixelWidth: number;
    pixelHeight: number;
    pixelDepth: number;
    layerCount: number;
    faceCount: number;
    supercompressionScheme: number;
    levels: Array<{ levelData: Uint8Array; uncompressedByteLength: number }>;
  };
  write: (c: unknown) => Uint8Array;
};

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
  dim?: 2 | 3;
  quality?: 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';
  enablePostProcessing?: boolean;
  skipInitialWarmup?: boolean;
  forceHeavyPassesOnSoftware?: boolean;
  aaMode?: 'none' | 'fxaa' | 'smaa' | 'taa' | 'taau';
  isSoftware?: boolean;
}) {
  const isWebGPU = opts?.isWebGPU ?? true;
  const eng = new EngineRenderer({
    canvas: createHeadlessCanvas(),
    width: 1280,
    height: 720,
    dim: opts?.dim ?? 3,
    forceWebGL: !isWebGPU,
    quality: opts?.quality ?? 'competitive-120hz',
    enablePostProcessing: opts?.enablePostProcessing ?? true,
    enableHud: false,
    buildDefaultStaticArena: false,
    skipInitialWarmup: opts?.skipInitialWarmup,
    forceHeavyPassesOnSoftware: opts?.forceHeavyPassesOnSoftware,
    aaMode: opts?.aaMode,
  });

  const patchMockBackend = (target: EngineRenderer): ReturnType<typeof vi.fn> => {
    const renderer = target.renderer;
    if (isWebGPU) {
      (renderer as unknown as { backend: Record<string, unknown> }).backend = {
        isWebGPUBackend: true,
        isWebGLBackend: false,
        hasTimestamp: false,
        parameters: {},
      };
    } else {
      (renderer as unknown as { backend: Record<string, unknown> }).backend = {
        isWebGPUBackend: false,
        isWebGLBackend: true,
        hasTimestamp: false,
        parameters: {},
      };
    }
    vi.spyOn(renderer, 'init').mockImplementation(async () => {
      (renderer as unknown as { _initialized: boolean })._initialized = true;
      return renderer;
    });
    vi.spyOn(renderer, 'setPixelRatio').mockImplementation(() => {});
    vi.spyOn(renderer, 'setSize').mockImplementation(() => {});
    const compileSpy = vi.spyOn(renderer, 'compileAsync').mockResolvedValue(undefined);
    vi.spyOn(renderer, 'render').mockImplementation(() => {});
    (renderer as unknown as { compute: ReturnType<typeof vi.fn> }).compute = vi.fn();
    return compileSpy;
  };

  const compileSpy = patchMockBackend(eng);
  if (opts?.isSoftware) {
    (eng as unknown as { isSoftwareRenderer: boolean }).isSoftwareRenderer = true;
  }

  return { eng, compileSpy, patchMockBackend };
}

function buildV4Arena(opts: {
  frameEpoch?: number;
  simTick?: number;
  totalEntityCount?: number;
  frameFlags?: number;
  stateHashLo?: number;
  stateHashHi?: number;
  fovYRad?: number;
  aspect?: number;
  near?: number;
  subpixelCulledCount?: number;
  cullDurationUsQ8?: number;
  physicsAwakeCount?: number;
  instances?: ReadonlyArray<readonly [number, number, number, number]>;
  buckets?: ReadonlyArray<{
    readonly bucketId: number;
    readonly lodTier: number;
    readonly flags: number;
    readonly firstInstance: number;
    readonly instanceCount: number;
    readonly meshId: number;
    readonly materialId: number;
  }>;
}): { mem: WebAssembly.Memory; headerPtr: number } {
  const mem = new WebAssembly.Memory({ initial: 64, maximum: 64 });
  const headerPtr = 0;
  const bucketPtr = RENDER_FRAME_HEADER_BYTES;
  const instPtr = bucketPtr + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;
  const dv = new DataView(mem.buffer);
  const instances = opts.instances ?? [];
  const buckets = opts.buckets ?? [];

  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.frameEpoch, opts.frameEpoch ?? 1, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.simTick, opts.simTick ?? 0, true);
  dv.setUint32(
    headerPtr + RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount,
    instances.length,
    true,
  );
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.activeBucketCount, buckets.length, true);
  dv.setUint32(
    headerPtr + RENDER_HEADER_BYTE_OFFSETS.totalEntityCount,
    opts.totalEntityCount ?? instances.length,
    true,
  );
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.frameFlags, opts.frameFlags ?? 0, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.instanceByteOffset, instPtr, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset, bucketPtr, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.entityMetaByteOffset, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.interpAlpha, 0.75, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar, 1, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 4, 2, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 8, 3, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 12, 800, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 4, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 8, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 12, 1, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.stateHashLo, opts.stateHashLo ?? 0, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.stateHashHi, opts.stateHashHi ?? 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraFovYRad, opts.fovYRad ?? 1.2, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraAspect, opts.aspect ?? 1.77, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraNear, opts.near ?? 0.1, true);
  dv.setUint32(
    headerPtr + RENDER_HEADER_BYTE_OFFSETS.subpixelCulledCount,
    opts.subpixelCulledCount ?? 0,
    true,
  );
  dv.setUint32(
    headerPtr + RENDER_HEADER_BYTE_OFFSETS.cullDurationUsQ8,
    opts.cullDurationUsQ8 ?? 0,
    true,
  );
  dv.setUint32(
    headerPtr + RENDER_HEADER_BYTE_OFFSETS.physicsAwakeCount,
    opts.physicsAwakeCount ?? 0,
    true,
  );

  const instF32 = new Float32Array(
    mem.buffer,
    instPtr,
    RENDER_MAX_INSTANCES * RENDER_INSTANCE_FLOATS,
  );
  for (let i = 0; i < instances.length; i++) {
    const p = instances[i]!;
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
    const w0 =
      (bkt.bucketId & 0xffff) | ((bkt.lodTier & 0xff) << 16) | ((bkt.flags & 0xff) << 24);
    const w3 = ((bkt.meshId & 0xffff) << 16) | (bkt.materialId & 0xffff);
    dv.setUint32(off, w0 >>> 0, true);
    dv.setUint32(off + 4, bkt.firstInstance >>> 0, true);
    dv.setUint32(off + 8, bkt.instanceCount >>> 0, true);
    dv.setUint32(off + 12, w3 >>> 0, true);
  }

  return { mem, headerPtr };
}

describe('Wave 2 Renderer, Parser Hardening, Lazy 3D Passes & ABI v4', () => {
  it('W2-1: skipInitialWarmup skips compileAsync inside init(), and memoized LUTs share cached buffers across dispose()', async () => {
    const defaultBoot = makeMockEngineRenderer({
      isWebGPU: true,
      enablePostProcessing: false,
    });
    await defaultBoot.eng.init();
    expect(defaultBoot.compileSpy).toHaveBeenCalledTimes(1);
    await defaultBoot.eng.dispose();

    const skippedBoot = makeMockEngineRenderer({
      isWebGPU: true,
      enablePostProcessing: false,
      skipInitialWarmup: true,
    });
    await skippedBoot.eng.init();
    expect(skippedBoot.compileSpy).not.toHaveBeenCalled();
    await skippedBoot.eng.warmupScenePipelinesAsync();
    expect(skippedBoot.compileSpy).toHaveBeenCalledTimes(1);
    await skippedBoot.eng.dispose();

    // Blue-noise & SMAA LUT memoization with fresh per-caller DataTexture wrappers
    const bn1 = createBlueNoise64Texture();
    const bn2 = createBlueNoise64Texture();
    expect(bn1).not.toBe(bn2);
    expect(bn1.image.data).toBe(bn2.image.data);
    expect((bn1.image.data as Uint8Array).byteLength).toBe(64 * 64 * 4);
    expect((bn1.image.data as Uint8Array)[3]).toBe(255);
    bn1.dispose();
    const bn3 = createBlueNoise64Texture();
    expect(bn3.image.data).toBe(bn2.image.data);
    bn2.dispose();
    bn3.dispose();

    const smaaS1 = createSmaaSearchTexture();
    const smaaS2 = createSmaaSearchTexture();
    expect(smaaS1).not.toBe(smaaS2);
    expect(smaaS1.image.data).toBe(smaaS2.image.data);
    smaaS1.dispose();
    const smaaA1 = createSmaaAreaTexture();
    const smaaA2 = createSmaaAreaTexture();
    expect(smaaA1).not.toBe(smaaA2);
    expect(smaaA1.image.data).toBe(smaaA2.image.data);
    smaaA1.dispose();
    smaaA2.dispose();
    smaaS2.dispose();
  });

  it('W2-3 (S3): enforces prototype pollution, Zstd cap, alignment, Basis dimensions & 16 MiB fatal-UTF8 .cube caps', async () => {
    // 1. VAT metadata prototype pollution checks
    const pollutedJson = JSON.parse(
      '{"format":"gerry.vat/1","__proto__":{"pwned":1},"vertexCount":4,"texHeight":4,"posScale":1,"clips":[{"firstFrame":0,"frameCount":1}]}',
    );
    expect(() => parseVatMetadata(pollutedJson)).toThrow(/prototype-pollution/i);
    expect(() => assertNoPrototypePollution({ constructor: { prototype: {} } })).toThrow(
      /prototype-pollution/i,
    );

    // 2. VAT KTX2 Zstd uncompressed cap (> 64 MiB), extreme dimension rejection, byte mismatch & valid RGBA32F
    const oversizedZstd = createDefaultContainer();
    oversizedZstd.vkFormat = VK_FORMAT_R32G32B32A32_SFLOAT;
    oversizedZstd.pixelWidth = 1024;
    oversizedZstd.pixelHeight = 1024;
    oversizedZstd.supercompressionScheme = KHR_SUPERCOMPRESSION_ZSTD;
    oversizedZstd.levels = [
      { levelData: new Uint8Array([1, 2, 3, 4]), uncompressedByteLength: 65 * 1024 * 1024 },
    ];
    await expect(loadVatKtx2DataTexture(writeKtx2Container(oversizedZstd))).rejects.toThrow(
      /exceeds cap/i,
    );

    const mismatchedKtx = createDefaultContainer();
    mismatchedKtx.vkFormat = VK_FORMAT_R32G32B32A32_SFLOAT;
    mismatchedKtx.pixelWidth = 4;
    mismatchedKtx.pixelHeight = 4;
    mismatchedKtx.supercompressionScheme = KHR_SUPERCOMPRESSION_NONE;
    mismatchedKtx.levels = [{ levelData: new Uint8Array(64), uncompressedByteLength: 64 }];
    await expect(loadVatKtx2DataTexture(writeKtx2Container(mismatchedKtx))).rejects.toThrow(
      /byte length mismatch/i,
    );

    const validRgba32f = createDefaultContainer();
    validRgba32f.vkFormat = VK_FORMAT_R32G32B32A32_SFLOAT;
    validRgba32f.pixelWidth = 2;
    validRgba32f.pixelHeight = 2;
    validRgba32f.supercompressionScheme = KHR_SUPERCOMPRESSION_NONE;
    validRgba32f.levels = [{ levelData: new Uint8Array(64), uncompressedByteLength: 64 }];
    const tex = await loadVatKtx2DataTexture(writeKtx2Container(validRgba32f));
    expect(tex.image.data).toBeInstanceOf(Float32Array);
    tex.dispose();

    // 3. Basis worker dimension bounds
    expect(() => validateBasisTranscodeDimensions(1024, 1024, 1, 11, 6)).not.toThrow();
    expect(() => validateBasisTranscodeDimensions(0, 1024, 1, 1, 1)).toThrow(/exceed limit/i);
    expect(() => validateBasisTranscodeDimensions(16385, 64, 1, 1, 1)).toThrow(/exceed limit/i);
    expect(() => validateBasisTranscodeDimensions(64, 64, 257, 1, 1)).toThrow(/layerCount/i);
    expect(() => validateBasisTranscodeDimensions(64, 64, 1, 17, 1)).toThrow(/levelCount/i);
    expect(() => validateBasisTranscodeDimensions(64, 64, 1, 1, 7)).toThrow(/faceCount/i);

    // 4. .cube LUT 16 MiB cap & fatal UTF-8 validation
    const hugeBytes = new Uint8Array(MAX_CUBE_LUT_BYTES + 1);
    expect(() => parseCubeLutBytes(hugeBytes)).toThrow(/exceeds maximum/i);
    expect(() => parseCubeLutText('LUT_3D_SIZE 2\n'.padEnd(MAX_CUBE_LUT_BYTES + 1, ' '))).toThrow(
      /exceeds maximum/i,
    );
    expect(() => parseCubeLutBytes(new Uint8Array([0xff, 0xfe, 0xfd]))).toThrow();
  });

  it('W2-4: keeps 5 Desktop-3D TSL pass modules dynamically imported and skips preloading them for 2D & WebGL2 FXAA', async () => {
    const srcRoot = resolve(import.meta.dirname, '..', 'src');
    const engineSrc = readFileSync(resolve(srcRoot, 'engine-renderer.ts'), 'utf8');
    const postSrc = readFileSync(resolve(srcRoot, 'post-pipeline.ts'), 'utf8');

    const lazyModules = [
      'tsl-pcss-shadow.js',
      'tsl-smaa-worker.js',
      'tsl-godrays.js',
      'tsl-hiz-ssr.js',
      'tsl-gtao-ssilvb.js',
    ];
    for (const modName of lazyModules) {
      const staticValueImportRe = new RegExp(
        `^import\\s+(?!type\\s)\\{[^;]*?\\}\\s+from\\s+['"]\\.\\/${modName}['"]`,
        'm',
      );
      expect(engineSrc).not.toMatch(staticValueImportRe);
      expect(postSrc).not.toMatch(staticValueImportRe);
    }

    const benchViteSrc = readFileSync(
      resolve(import.meta.dirname, '..', '..', '..', 'apps', 'bench-harness', 'vite.config.ts'),
      'utf8',
    );
    expect(benchViteSrc).toMatch(/worker\s*:\s*\{[\s\S]*format\s*:\s*['"]es['"]/);

    // 2D and WebGL2 FXAA init never triggers 3D WebGPU pass preloading
    const preloadSpy = vi.spyOn(EnginePostPipeline, 'preloadPassesAsync');
    try {
      const eng2d = makeMockEngineRenderer({ isWebGPU: false, dim: 2, aaMode: 'fxaa' });
      await eng2d.eng.init();
      expect(preloadSpy).not.toHaveBeenCalled();
      await eng2d.eng.dispose();

      preloadSpy.mockClear();
      const engGl = makeMockEngineRenderer({ isWebGPU: false, dim: 3, aaMode: 'fxaa' });
      await engGl.eng.init();
      expect(preloadSpy).toHaveBeenCalledWith({
        smaa: false,
        godrays: false,
        ssr: false,
        ssilvb: false,
      });
      await engGl.eng.dispose();
    } finally {
      preloadSpy.mockRestore();
    }
  });

  it('W2-6: decodes ABI v4 128B header + 16B buckets, enforces software GPU caps matrix, WebGL init fallback, reconstructRenderer() & postRebuildMissCount', async () => {
    // 1. ABI v4 RenderFrameHeader & RenderBucketDescriptor
    const syncer = new WasmRenderArenaSync();
    const { mem, headerPtr } = buildV4Arena({
      frameEpoch: 11,
      simTick: 42,
      totalEntityCount: 500,
      frameFlags: 0x05,
      stateHashLo: 0xdeadbeef,
      stateHashHi: 0xcafebabe,
      fovYRad: 1.05,
      aspect: 1.6,
      near: 0.25,
      subpixelCulledCount: 19,
      cullDurationUsQ8: 2560,
      physicsAwakeCount: 77,
      instances: [
        [1, 2, -5, 1],
        [4, 5, -6, 1.5],
      ],
      buckets: [
        {
          bucketId: 3,
          lodTier: 2,
          flags: 0x09,
          firstInstance: 0,
          instanceCount: 2,
          meshId: 7,
          materialId: 12,
        },
      ],
    });
    const res = syncer.sync(mem, headerPtr, {
      isWebGPU: true,
      renderer: null,
      ssboAttr: null,
      webglDataTex: null,
    });
    expect(res.abiVersion).toBe(GERRY_ABI_VERSION);
    expect(res.frameEpoch).toBe(11);
    expect(res.frameIndex).toBe(11);
    expect(res.simTick).toBe(42);
    expect(res.totalEntityCount).toBe(500);
    expect(res.frameFlags).toBe(0x05);
    expect(res.stateHashLo).toBe(0xdeadbeef);
    expect(res.stateHashHi).toBe(0xcafebabe);
    expect(res.cameraFovYRad).toBeCloseTo(1.05, 5);
    expect(res.cameraAspect).toBeCloseTo(1.6, 5);
    expect(res.cameraNear).toBeCloseTo(0.25, 5);
    expect(res.subpixelCulledCount).toBe(19);
    expect(res.cullDurationUsQ8).toBe(2560);
    expect(res.physicsAwakeCount).toBe(77);

    const bkt = syncer.readBucket(0, {
      meshId: 0,
      materialId: 0,
      firstInstance: 0,
      instanceCount: 0,
    });
    expect(bkt).toEqual({
      bucketId: 3,
      lodTier: 2,
      flags: 0x09,
      firstInstance: 0,
      instanceCount: 2,
      meshId: 7,
      materialId: 12,
    });

    // Reject v3 header magic & incompatible abiVersion
    const badMagic = new Uint32Array(mem.buffer, headerPtr, 2);
    badMagic[0] = 0x33454e47;
    expect(() =>
      syncer.sync(mem, headerPtr, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: null,
        webglDataTex: null,
      }),
    ).toThrow(/Invalid RenderFrameHeader magic/i);
    badMagic[0] = RENDER_FRAME_MAGIC;
    badMagic[1] = 0x00030000;
    expect(() =>
      syncer.sync(mem, headerPtr, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: null,
        webglDataTex: null,
      }),
    ).toThrow(/Incompatible RenderFrameHeader ABI version/i);

    // 2. Software Renderer GPU Caps/Quirks Matrix
    const swEng = makeMockEngineRenderer({
      isWebGPU: true,
      quality: 'high-60hz',
      isSoftware: true,
    });
    swEng.eng.applyLookDev({ preset: 'foundry-breach' });
    await swEng.eng.init();
    const swDiag = swEng.eng.getRenderDiagnostics();
    expect(swDiag.isSoftwareRenderer).toBe(true);
    expect(swDiag.pcssActive).toBe(false);
    expect(swDiag.ssrActive).toBe(false);
    expect(swDiag.ssilvbActive).toBe(false);
    expect(swEng.eng.postProcessingPipeline!.isGodraysEnabled).toBe(false);

    // Explicit override re-enables passes on software renderer
    await swEng.eng.applyLookDevAsync({
      sun: { shadowPcss: true },
      post: { ssr: { enabled: true }, gi: { enabled: true }, godrays: { enabled: true } },
    });
    const forcedDiag = swEng.eng.getRenderDiagnostics();
    expect(forcedDiag.pcssActive).toBe(true);
    expect(forcedDiag.ssrActive).toBe(true);
    expect(forcedDiag.ssilvbActive).toBe(true);
    expect(swEng.eng.postProcessingPipeline!.isGodraysEnabled).toBe(true);
    await swEng.eng.dispose();

    // 3. WebGPU init rejection -> automatic forceWebGL fallback + reconstructRenderer() + postRebuildMissCount
    const onLostSpy = vi.fn();
    const fallbackEng = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 640,
      height: 360,
      quality: 'competitive-120hz',
      enablePostProcessing: true,
      enableHud: false,
      buildDefaultStaticArena: false,
      onDeviceLost: onLostSpy,
    });
    let initAttempt = 0;
    const origCreate = (
      fallbackEng as unknown as {
        createWebGPURenderer: (f: boolean) => EngineRenderer['renderer'];
      }
    ).createWebGPURenderer.bind(fallbackEng);
    vi.spyOn(
      fallbackEng as unknown as {
        createWebGPURenderer: (f: boolean) => EngineRenderer['renderer'];
      },
      'createWebGPURenderer',
    ).mockImplementation((forceWebGL: boolean) => {
      const r = origCreate(forceWebGL);
      (r as unknown as { backend: Record<string, unknown> }).backend = {
        isWebGPUBackend: !forceWebGL,
        isWebGLBackend: forceWebGL,
        parameters: {},
      };
      vi.spyOn(r, 'init').mockImplementation(async () => {
        initAttempt += 1;
        if (!forceWebGL) {
          throw new Error('requiredLimits maxSampledTexturesPerShaderStage unsupported');
        }
        (r as unknown as { _initialized: boolean })._initialized = true;
        return r;
      });
      vi.spyOn(r, 'setPixelRatio').mockImplementation(() => {});
      vi.spyOn(r, 'setSize').mockImplementation(() => {});
      vi.spyOn(r, 'compileAsync').mockResolvedValue(undefined);
      vi.spyOn(r, 'render').mockImplementation(() => {});
      return r;
    });
    // Patch initial renderer instance too so attempt 1 throws
    vi.spyOn(fallbackEng.renderer, 'init').mockRejectedValue(
      new Error('requiredLimits maxSampledTexturesPerShaderStage unsupported'),
    );

    const backendUsed = await fallbackEng.init();
    expect(backendUsed).toBe('webgl2');
    expect(fallbackEng.backend).toBe('webgl2');
    expect(fallbackEng.getRenderDiagnostics().shaderErrors).toBe(0);
    expect(initAttempt).toBeGreaterThanOrEqual(1);

    // Pre-curtain rebuilds do NOT increment postRebuildMissCount
    fallbackEng.postProcessingPipeline!.setRcasSharpness(0.35);
    expect(fallbackEng.getPostRebuildMissCount()).toBe(0);

    // Post-curtain graph rebuilds DO increment postRebuildMissCount
    fallbackEng.markBootCurtainDropped();
    fallbackEng.postProcessingPipeline!.setRcasSharpness(0);
    fallbackEng.postProcessingPipeline!.setToneMappingMode('aces');
    expect(fallbackEng.getPostRebuildMissCount()).toBe(2);
    expect(fallbackEng.getRenderDiagnostics().postRebuildMissCount).toBe(2);

    // Preserve cohorts & recover after device.lost via reconstructRenderer()
    const lod0 = new THREE.BoxGeometry(1, 1, 1);
    const lod1 = new THREE.BoxGeometry(1, 1, 1);
    const lod2 = new THREE.BoxGeometry(1, 1, 1);
    fallbackEng.registerCohortMeshLods(7, [lod0, lod1, lod2]);

    const hooks = fallbackEng.renderer as unknown as {
      onDeviceLost?: (info: { api?: string; message?: string; reason?: string | null }) => void;
    };
    hooks.onDeviceLost?.({ api: 'webgl2', message: 'context lost', reason: 'unknown' });
    expect(fallbackEng.isDeviceLost).toBe(true);
    expect(onLostSpy).toHaveBeenCalledWith(
      expect.objectContaining({ recoverable: true, reason: 'unknown' }),
    );

    const recoveredBackend = await fallbackEng.reconstructRenderer({ forceWebGL: true });
    expect(recoveredBackend).toBe('webgl2');
    expect(fallbackEng.isDeviceLost).toBe(false);
    expect(fallbackEng.getCohortLodSpecs()).toHaveLength(1);

    // Bucket lodTier === 2 honored cleanly on reconstructed renderer
    const validMem = buildV4Arena({
      instances: [[0, 0, -2, 1]],
      buckets: [
        {
          bucketId: 0,
          lodTier: 2,
          flags: 0,
          firstInstance: 0,
          instanceCount: 1,
          meshId: 7,
          materialId: 0,
        },
      ],
    });
    const frameSync = fallbackEng.renderFromWasm(validMem.mem, validMem.headerPtr, {
      syncCamera: false,
    });
    expect(frameSync.visibleInstanceCount).toBe(1);

    lod0.dispose();
    lod1.dispose();
    lod2.dispose();
    await fallbackEng.dispose();
  });
});
