import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GERRY_ABI_VERSION } from '@gerry-engine/abi';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import type { EngineGameHostContext, SimWasmExports } from '@gerry-engine/runtime';
import {
  defineGame,
  shapes,
  type GerrySceneV1,
} from '@gerry-engine/gameplay';
import {
  registerSceneVatArchetype,
  resolvePbrMaterialSpec,
} from '../../gameplay/src/assets';
import { createGameplayHost } from '../../gameplay/src/host';
import {
  EngineRenderer,
  PROCEDURAL_MATERIAL_PRESET_NAMES,
  type AnimFxMode,
  type EngineRendererOptions,
} from '../src/index.js';
import {
  LOOK_DEV_PRESETS,
  LOOK_PRESET_NAMES,
  resolveLookDev,
  serializeLookDevToGSceneEnvironment,
  type LookDevConfig,
  type LookDevPatch,
} from '../src/look.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function createHeadlessCanvas(width = 1280, height = 720): HTMLCanvasElement {
  return {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: vi.fn(() => null),
  } as unknown as HTMLCanvasElement;
}

async function initMockEngineRenderer(
  opts?: Partial<EngineRendererOptions> & { isWebGPU?: boolean },
): Promise<EngineRenderer> {
  const isWebGPU = opts?.isWebGPU ?? true;
  const eng = new EngineRenderer({
    canvas: createHeadlessCanvas(),
    width: 1280,
    height: 720,
    forceWebGL: !isWebGPU,
    quality: opts?.quality ?? 'high-60hz',
    enablePostProcessing: opts?.enablePostProcessing ?? true,
    enableHud: false,
    buildDefaultStaticArena: false,
    ...opts,
  });

  if (isWebGPU) {
    (eng.renderer as unknown as { backend: Record<string, unknown> }).backend = {
      isWebGPUBackend: true,
      isWebGLBackend: false,
    };
  }
  vi.spyOn(eng.renderer, 'init').mockResolvedValue(eng.renderer);
  vi.spyOn(eng.renderer, 'setPixelRatio').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'setSize').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'compileAsync').mockResolvedValue(undefined);
  vi.spyOn(eng.renderer, 'render').mockImplementation(() => {});
  await eng.init();
  return eng;
}

async function loadRealSimWasm(): Promise<SimWasmExports> {
  const bytes = readFileSync(
    resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm'),
  );
  const res = await WebAssembly.instantiate(bytes, {});
  return res.instance.exports as unknown as SimWasmExports;
}

function buildUncompressedRgba16fKtx2(width: number, height: number): Uint8Array {
  const headerAndLevelBytes = 104;
  const dfdBytes = 44;
  const dataOffset = headerAndLevelBytes + dfdBytes;
  const pixelBytes = width * height * 8;
  const out = new Uint8Array(dataOffset + pixelBytes);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(12, 97, true);
  dv.setUint32(16, 2, true);
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(40, 1, true);
  dv.setUint32(44, 0, true);
  dv.setUint32(48, headerAndLevelBytes, true);
  dv.setUint32(52, dfdBytes, true);
  dv.setBigUint64(80, BigInt(dataOffset), true);
  dv.setBigUint64(88, BigInt(pixelBytes), true);
  dv.setBigUint64(96, BigInt(pixelBytes), true);
  dv.setUint32(headerAndLevelBytes + 0, dfdBytes, true);
  dv.setUint16(headerAndLevelBytes + 8, 2, true);
  dv.setUint16(headerAndLevelBytes + 10, 40, true);
  dv.setUint8(headerAndLevelBytes + 12, 1);
  dv.setUint8(headerAndLevelBytes + 13, 1);
  dv.setUint8(headerAndLevelBytes + 14, 1);
  dv.setUint8(headerAndLevelBytes + 20, 8);
  return out;
}

function makeFakeGlbResult(name = 'VatMesh') {
  const mkAttr = (itemSize: number, arr: Float32Array) => ({
    itemSize,
    count: arr.length / itemSize,
    array: arr,
    getX: (i: number) => arr[i * itemSize] ?? 0,
    getY: (i: number) => arr[i * itemSize + 1] ?? 0,
    getZ: (i: number) => arr[i * itemSize + 2] ?? 0,
    getW: (i: number) => arr[i * itemSize + 3] ?? 0,
  });
  const pos = mkAttr(3, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const nrm = mkAttr(3, new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
  const uv = mkAttr(2, new Float32Array([0, 0, 1, 0, 0, 1]));
  const idx = { count: 3, array: new Uint16Array([0, 1, 2]), getX: (i: number) => i };
  const geo: Record<string, unknown> = {
    userData: {},
    attributes: { position: pos, normal: nrm, uv },
    index: idx,
    getAttribute: (k: string) =>
      k === 'position' ? pos : k === 'normal' ? nrm : k === 'uv' ? uv : undefined,
    clone: () => ({ ...geo, dispose: vi.fn() }),
    dispose: vi.fn(),
  };
  const meshObj: Record<string, unknown> = {
    isMesh: true,
    name,
    geometry: geo,
    material: { name: `${name}Mat`, roughness: 0.4, metalness: 0.2 },
    traverse: (fn: (o: unknown) => void) => fn(meshObj),
  };
  return {
    scene: {
      updateMatrixWorld: vi.fn(),
      getObjectByName: (n: string) => (n === name ? meshObj : null),
      traverse: (fn: (o: unknown) => void) => fn(meshObj),
    },
    animations: [],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Gerry Engine v0.6.1 Sprint 1 Wave 1B Integration (Look-Dev, EngineRenderer & Gameplay Parity)', () => {
  it('round-trips LookAaMode, LookBloomMode, LookSsaoPatch, and LookContactShadowsPatch while preserving LOOK_DEV_PRESETS snapshots', () => {
    for (const preset of LOOK_PRESET_NAMES) {
      expect(resolveLookDev({ preset })).toEqual(LOOK_DEV_PRESETS[preset]);
    }

    const custom: LookDevConfig = resolveLookDev({
      preset: 'golden-hour',
      post: {
        aaMode: 'fxaa',
        bloom: { mode: 'legacy', strength: 0.42 },
        ssao: { enabled: true, radius: 0.45, intensity: 1.35, bias: 0.02 },
        contactShadows: { enabled: true, maxDistance: 0.4, thickness: 0.04, intensity: 0.9 },
      },
    });
    expect(custom.post.aaMode).toBe('fxaa');
    expect(custom.post.bloom.mode).toBe('legacy');
    expect(custom.post.ssao).toEqual({
      enabled: true,
      radius: 0.45,
      intensity: 1.35,
      bias: 0.02,
    });
    expect(custom.post.contactShadows).toEqual({
      enabled: true,
      maxDistance: 0.4,
      thickness: 0.04,
      intensity: 0.9,
    });

    const envJson = serializeLookDevToGSceneEnvironment(custom);
    const rehydrated = resolveLookDev(JSON.parse(JSON.stringify(envJson)) as LookDevPatch);
    expect(rehydrated).toEqual(custom);
  });

  it('wires sunLight for Contact Shadows on high-60hz WebGPU, SMAA vs FXAA tiers, and getPostVramBytes VRAM accounting', async () => {
    // 1. WebGPU high-60hz -> Contact Shadows ON (with sunLight) + SMAA + Dual-Kawase Bloom
    const gpuHigh = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
    const postHigh = gpuHigh.postProcessingPipeline!;
    expect(postHigh.isContactShadowsEnabled).toBe(true);
    expect(postHigh.getDebugPassNodes().contactShadowsNode!.mainLight).toBe(
      gpuHigh.directionalSunLight,
    );
    expect(postHigh.getAaMode()).toBe('smaa');
    expect(postHigh.isSmaaEnabled).toBe(true);
    expect(postHigh.isFxaaEnabled).toBe(false);
    expect(postHigh.getBloomMode()).toBe('dual');
    expect(postHigh.isSsaoEnabled).toBe(false);

    // updateResidentEngineVramTelemetry uses postPipeline.getPostVramBytes(pxW, pxH)
    const vramSpy = vi.spyOn(postHigh, 'getPostVramBytes');
    gpuHigh.resize(1920, 1080, 1);
    expect(vramSpy).toHaveBeenCalledWith(1920, 1080);
    const baseWithContactShadows = gpuHigh.streamer.baseVramBytes;
    const expectedCsBytes = postHigh
      .getDebugPassNodes()
      .contactShadowsNode!.getVramBytes(1920, 1080);

    // Toggling Contact Shadows updates live & adjusts VRAM telemetry accurately
    gpuHigh.applyLookDev({ post: { contactShadows: { enabled: false } } });
    expect(postHigh.isContactShadowsEnabled).toBe(false);
    expect(baseWithContactShadows - gpuHigh.streamer.baseVramBytes).toBe(expectedCsBytes);

    // Zero-recompile uniform mutation on Contact Shadows
    gpuHigh.applyLookDev({
      post: {
        contactShadows: { enabled: true, maxDistance: 0.48, thickness: 0.05, intensity: 0.85 },
      },
    });
    expect(postHigh.isContactShadowsEnabled).toBe(true);
    postHigh.renderPipeline.needsUpdate = false;
    gpuHigh.applyLookDev({
      post: { contactShadows: { maxDistance: 0.55, thickness: 0.06, intensity: 0.7 } },
    });
    expect(postHigh.renderPipeline.needsUpdate).toBe(false);
    const csNode = postHigh.getDebugPassNodes().contactShadowsNode!;
    expect(csNode.maxDistance.value).toBeCloseTo(0.55, 5);
    expect(csNode.thickness.value).toBeCloseTo(0.06, 5);
    expect(csNode.shadowIntensity.value).toBeCloseTo(0.7, 5);

    // Switching aaMode / bloom.mode via applyLookDevAsync rebuilds postPipeline cleanly
    await gpuHigh.applyLookDevAsync({
      post: { aaMode: 'fxaa', bloom: { mode: 'legacy' } },
    });
    expect(gpuHigh.postProcessingPipeline!.getAaMode()).toBe('fxaa');
    expect(gpuHigh.postProcessingPipeline!.isFxaaEnabled).toBe(true);
    expect(gpuHigh.postProcessingPipeline!.getBloomMode()).toBe('legacy');
    await gpuHigh.dispose();

    // 2. WebGPU competitive-120hz -> FXAA + Contact Shadows OFF
    const gpu120 = await initMockEngineRenderer({
      isWebGPU: true,
      quality: 'competitive-120hz',
    });
    expect(gpu120.postProcessingPipeline!.getAaMode()).toBe('fxaa');
    expect(gpu120.postProcessingPipeline!.isFxaaEnabled).toBe(true);
    expect(gpu120.postProcessingPipeline!.isSmaaEnabled).toBe(false);
    expect(gpu120.postProcessingPipeline!.isContactShadowsEnabled).toBe(false);
    await gpu120.dispose();

    // 3. WebGL2 high-60hz -> SMAA + Post-Pass SSAO ON + live uniform updates zero-recompile
    const glHigh = await initMockEngineRenderer({ isWebGPU: false, quality: 'high-60hz' });
    const glPost = glHigh.postProcessingPipeline!;
    expect(glPost.getAaMode()).toBe('smaa');
    expect(glPost.isSsaoEnabled).toBe(true);
    expect(glPost.isGtaoEnabled).toBe(false);
    expect(glPost.isContactShadowsEnabled).toBe(false);

    glPost.renderPipeline.needsUpdate = false;
    glHigh.applyLookDev({
      post: { ssao: { enabled: true, radius: 0.65, intensity: 1.4, bias: 0.03 } },
    });
    expect(glPost.renderPipeline.needsUpdate).toBe(false);
    const ssaoNode = glPost.getDebugPassNodes().ssaoNode!;
    expect(ssaoNode.radius.value).toBeCloseTo(0.65, 5);
    expect(ssaoNode.intensity.value).toBeCloseTo(1.4, 5);
    expect(ssaoNode.bias.value).toBeCloseTo(0.03, 5);

    glHigh.applyLookDev({ post: { ssao: { enabled: false } } });
    expect(glPost.isSsaoEnabled).toBe(false);
    await glHigh.dispose();
  });

  it('propagates AnimFxMode, diffuseRoughness, microDetail, curvatureWear, cavityAoStrength, macroBreakup & 9 presets through gameplay', async () => {
    // Gameplay barrel & headless entrypoints stay strictly zero-Three
    for (const rel of ['packages/gameplay/src/index.ts', 'packages/gameplay/src/headless.ts']) {
      const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      expect(src).not.toMatch(/import\s+(?!type\b)[^;]*\bfrom\s+['"]three['"]/);
      expect(src).not.toMatch(/import\s+(?!type\b)[^;]*\bfrom\s+['"]@gerry-engine\/renderer-webgpu['"]/);
    }

    const sim = await loadRealSimWasm();
    const registerCohortMatSpy = vi.fn();
    const registerVatCohortSpy = vi.fn();
    const loadStaticWorldChunkSpy = vi.fn(async (_url: string, opts?: Record<string, unknown>) => ({
      chunkId: String(opts?.chunkId ?? 's1'),
      group: {},
      batches: [],
      materials: [{ name: 'WallMat', roughness: 0.8, userData: {} }],
      drawCallCount: 1,
      maxTextureTapsPerFragment: 1,
      instanceCount: 1,
      dispose: vi.fn(),
    }));

    const fakeRenderer = {
      backend: 'webgpu' as const,
      scene: { add: vi.fn(), fog: null, environment: null },
      camera: { fov: 60, near: 0.1, far: 1000 },
      directionalSunLight: null,
      streamer: {
        vramUsedBytes: 0,
        loadGltf: vi.fn(async () => makeFakeGlbResult('VatMesh')),
      },
      registerCohortGeometry: vi.fn(),
      registerCohortMeshLods: vi.fn(),
      registerCohortMaterial: registerCohortMatSpy,
      registerCohortShadowPolicy: vi.fn(),
      registerVatCohort: registerVatCohortSpy,
      loadStaticWorldChunk: loadStaticWorldChunkSpy,
      setDynamicLights: vi.fn(),
      setProjectedDecals: vi.fn(),
    };

    const fxMode: AnimFxMode = 'dissolve';
    const game = defineGame(
      {
        shapes: {
          terracottaBlock: shapes.box(0.5, 0.5, 0.5, {
            materialId: 60,
            material: {
              materialPreset: 'terracotta',
              diffuseRoughness: 0.82,
              microDetail: true,
              microDetailScale: 15,
              microDetailStrength: 0.16,
              curvatureWear: true,
              curvatureWearStrength: 0.28,
              cavityAoStrength: 0.38,
              macroBreakup: true,
              fxMode,
              dissolveScale: 5.5,
            },
          }),
          anodizedMetal: shapes.box(0.5, 0.5, 0.5, {
            materialId: 61,
            material: { materialPreset: 'anodized-metal', diffuseRoughness: 0 },
          }),
          weatheredConcrete: shapes.box(0.5, 0.5, 0.5, {
            materialId: 62,
            material: { materialPreset: 'weathered-concrete', diffuseRoughness: 0.85 },
          }),
        },
        world: { dim: 3, builtinPlayer: false },
      },
      () => {},
    );

    const ctx: EngineGameHostContext = {
      sim,
      renderer: fakeRenderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    };

    // 1. registerSimpleCohortMaterials fast path in createGameplayHost
    const host = createGameplayHost(game);
    await host.onBeforeInit?.(ctx);
    sim.sim_init_configured?.();
    await host.onInit?.(ctx);

    expect(registerCohortMatSpy).toHaveBeenCalledWith(
      60,
      expect.objectContaining({
        materialPreset: 'terracotta',
        diffuseRoughness: 0.82,
        microDetail: true,
        microDetailScale: 15,
        microDetailStrength: 0.16,
        curvatureWear: true,
        curvatureWearStrength: 0.28,
        cavityAoStrength: 0.38,
        macroBreakup: true,
        fxMode: 'dissolve',
        dissolveScale: 5.5,
      }),
    );
    expect(registerCohortMatSpy).toHaveBeenCalledWith(
      61,
      expect.objectContaining({ materialPreset: 'anodized-metal', diffuseRoughness: 0 }),
    );
    expect(registerCohortMatSpy).toHaveBeenCalledWith(
      62,
      expect.objectContaining({ materialPreset: 'weathered-concrete', diffuseRoughness: 0.85 }),
    );
    host.dispose?.();

    // 2. resolvePbrMaterialSpec forwards all 9 presets + Sprint 1 surface/fx fields
    expect(PROCEDURAL_MATERIAL_PRESET_NAMES).toHaveLength(9);
    const resolvedMat = await resolvePbrMaterialSpec('TerracottaMat', {
      materialPreset: 'terracotta',
      diffuseRoughness: 0.82,
      microDetail: true,
      microDetailScale: 14,
      microDetailStrength: 0.15,
      curvatureWear: true,
      curvatureWearStrength: 0.3,
      cavityAoStrength: 0.35,
      macroBreakup: false,
      fxMode: 'damage-scorch',
      dissolveScale: 4.8,
    });
    expect(resolvedMat).toMatchObject({
      materialPreset: 'terracotta',
      diffuseRoughness: 0.82,
      microDetail: true,
      microDetailScale: 14,
      microDetailStrength: 0.15,
      curvatureWear: true,
      curvatureWearStrength: 0.3,
      cavityAoStrength: 0.35,
      macroBreakup: false,
      fxMode: 'damage-scorch',
      dissolveScale: 4.8,
    });

    // 3. registerSceneVatArchetype & SceneStaticChunkSpec propagation
    const ktxPos = buildUncompressedRgba16fKtx2(2, 3);
    const vatJson = {
      schema: 'gerry.vat/1',
      mesh: { file: 'grunt.glb', vertexCount: 3, bindBounds: [[-1, -1, -1], [1, 1, 1]] },
      textures: { position: { width: 2, height: 3, file: 'grunt.pos.ktx2' } },
      clips: [{ id: 0, name: 'idle', firstFrame: 0, frameCount: 2, loop: true, fps: 30 }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith('.vat.json')) {
          return { ok: true, status: 200, json: async () => vatJson } as Response;
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            ktxPos.buffer.slice(ktxPos.byteOffset, ktxPos.byteOffset + ktxPos.byteLength),
        } as Response;
      }),
    );

    await registerSceneVatArchetype(
      ctx,
      {
        meshId: 77,
        materialId: 77,
        meshUrl: 'https://assets.test/grunt.glb',
        vatJsonUrl: 'https://assets.test/grunt.vat.json',
        posKtx2Url: 'https://assets.test/grunt.pos.ktx2',
        materialPreset: 'weathered-concrete',
        diffuseRoughness: 0.85,
        microDetail: true,
        curvatureWear: true,
        cavityAoStrength: 0.4,
        macroBreakup: true,
        fxMode: 'dissolve',
        dissolveScale: 6.2,
      },
      77,
    );
    expect(registerVatCohortSpy).toHaveBeenCalledWith(
      77,
      77,
      expect.anything(),
      expect.objectContaining({
        materialPreset: 'weathered-concrete',
        diffuseRoughness: 0.85,
        microDetail: true,
        curvatureWear: true,
        cavityAoStrength: 0.4,
        macroBreakup: true,
        fxMode: 'dissolve',
        dissolveScale: 6.2,
      }),
      expect.anything(),
    );

    const sceneDoc: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      staticChunks: [
        {
          id: 'wall-chunk',
          url: 'https://assets.test/wall.glb',
          materialPreset: 'weathered-concrete',
          diffuseRoughness: 0.85,
          microDetail: true,
          curvatureWear: true,
          cavityAoStrength: 0.42,
          macroBreakup: true,
          materialOverrides: {
            WallMat: {
              materialPreset: 'terracotta',
              diffuseRoughness: 0.82,
              microDetailScale: 15,
              microDetailStrength: 0.16,
              curvatureWearStrength: 0.28,
              cavityAoStrength: 0.38,
              fxMode: 'emissive-pulse',
              dissolveScale: 5.0,
            },
          },
        },
      ],
    };
    const sceneHost = createGameplayHost(
      defineGame({ shapes: { box: shapes.box(0.5, 0.5, 0.5) }, world: { dim: 3 } }, () => {}),
    );
    await sceneHost.onBeforeInit?.({ ...ctx, sceneData: sceneDoc });
    sim.sim_init_configured?.();
    await sceneHost.onInit?.({ ...ctx, sceneData: sceneDoc });

    expect(loadStaticWorldChunkSpy).toHaveBeenCalledWith(
      'https://assets.test/wall.glb',
      expect.objectContaining({
        chunkId: 'wall-chunk',
        materialPreset: 'weathered-concrete',
        diffuseRoughness: 0.85,
        microDetail: true,
        curvatureWear: true,
        cavityAoStrength: 0.42,
        macroBreakup: true,
        materialOverrides: sceneDoc.staticChunks![0]!.materialOverrides,
      }),
    );
    sceneHost.dispose?.();
  });
});
