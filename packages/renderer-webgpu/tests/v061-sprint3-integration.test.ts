import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
} from '@gerry-engine/abi';
import {
  LOOK_DEV_PRESETS,
  LOOK_PRESET_NAMES,
  resolveLookDev,
  serializeLookDevToGSceneEnvironment,
} from '../src/look.js';
import {
  ClusteredLightingSystem,
  EngineGodraysNode,
  EnginePostPipeline,
  EngineRcasNode,
  EngineRenderer,
  MacklinLocalVolumetricNode,
  Sh9ProbeVolumeSet,
  StaticWorldChunkBuilder,
  applyGodraysAdditive,
  applyIgnLodCrossFadeNode,
  applyRcasSharpenNode,
  buildStandardUvPbrNodeMaterial,
  createCohortNodeMaterial,
  createCohortShell,
  createDualTierStorageResources,
  createEngineGodrays,
  createFoundryDefaultSh9Probes,
  createIgnLodCrossFadeMaskNode,
  createMacklinLocalVolumetricNode,
  createRcasPassNode,
  evaluateHenyeyGreensteinPhase,
  evaluateMacklinLineIntegral,
  evaluateRcasContrastWeightCpu,
  evaluateSh9IrradianceCpu,
  packSh9SloanMatrices,
  projectDirectionalAndHemiToSh9,
  type CohortMaterialSpec,
  type LookDevConfig,
  type LookDevPatch,
  type LookGodraysPatch,
  type LookLocalVolumetricPatch,
  type LookProbesPatch,
} from '../src/index.js';

beforeAll(async () => {
  await EnginePostPipeline.preloadPassesAsync({
    smaa: true,
    godrays: true,
    ssr: true,
    ssilvb: true,
  });
});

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

function makeMockNodeBuilderRenderer(isWebGPU: boolean, reversedDepthBuffer = true) {
  const r = new WebGPURenderer({
    canvas: createHeadlessCanvas(),
    forceWebGL: !isWebGPU,
    reversedDepthBuffer,
    outputBufferType: THREE.HalfFloatType,
  });
  const realBackend = (r as unknown as { backend: Record<string, unknown> }).backend;
  (
    r as unknown as {
      _initialized: boolean;
      hasFeature: () => boolean;
      _bindings: unknown;
    }
  )._initialized = true;
  (r as unknown as { hasFeature: () => boolean }).hasFeature = () => true;
  (r as unknown as { _bindings: unknown })._bindings = {
    getSharedBindGroup: (bg: unknown) => bg,
  };
  realBackend.hasFeature = () => true;
  realBackend.hasCompatibility = () => true;
  if (!realBackend.utils) {
    realBackend.utils = {
      getTextureSampleData: () => ({
        filterable: true,
        sampleType: 'float',
        primarySamples: 1,
      }),
    };
  }
  if (!realBackend.get) {
    realBackend.get = () => ({});
  }
  return r;
}

function buildShader(
  BuilderCls: typeof WGSLNodeBuilder | typeof GLSLNodeBuilder,
  isWebGPU: boolean,
  reversedDepthBuffer: boolean,
  scene: THREE.Scene,
  mat: THREE.Material,
  mesh: THREE.Object3D,
  options?: {
    camera?: THREE.Camera;
    lightsNode?: LightsNode;
    withCsm?: boolean;
  },
): { vertexShader: string; fragmentShader: string } {
  const camera = options?.camera ?? new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversedDepthBuffer) as unknown as {
    shadowMap: { enabled: boolean };
  };
  if (options?.withCsm) {
    mockR.shadowMap.enabled = true;
  }
  const builder = new BuilderCls(mesh, mockR as never) as unknown as {
    scene: THREE.Scene;
    material: THREE.Material;
    camera: THREE.Camera;
    lightsNode: LightsNode;
    fogNode: unknown;
    context: Record<string, unknown>;
    build: () => void;
    fragmentShader: string;
    vertexShader: string;
  };
  builder.scene = scene;
  builder.material = mat;
  builder.camera = camera;
  builder.lightsNode = options?.lightsNode ?? new LightsNode();
  builder.fogNode = scene.fogNode ?? null;
  builder.context.material = mat;
  builder.build();
  return {
    vertexShader: builder.vertexShader,
    fragmentShader: builder.fragmentShader,
  };
}

function countActiveGlslSamplers(frag: string): string[] {
  const decls =
    frag.match(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?[ui]?sampler\w+\s+\w+\s*;/g) ?? [];
  return decls.filter((decl) => {
    const name = decl.replace(/;\s*$/, '').split(/\s+/).pop()!;
    const refs = frag.match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
    return refs.length > 1;
  });
}

function makeIndexedQuadGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3),
  );
  geom.setAttribute(
    'normal',
    new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
  );
  geom.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  geom.setIndex([0, 1, 2, 2, 3, 0]);
  return geom;
}

async function initMockEngineRenderer(opts?: {
  isWebGPU?: boolean;
  quality?: 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';
  enablePostProcessing?: boolean;
  preInitHook?: (eng: EngineRenderer) => void;
}) {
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
  (eng.renderer as unknown as { compute: ReturnType<typeof vi.fn> }).compute = vi.fn();

  opts?.preInitHook?.(eng);
  await eng.init();
  return eng;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Gerry Engine v0.6.1 Sprint 3 Integration', () => {
  it('re-exports all Sprint 3 symbols cleanly from index.ts', () => {
    expect(EngineGodraysNode).toBeTypeOf('function');
    expect(MacklinLocalVolumetricNode).toBeTypeOf('function');
    expect(applyGodraysAdditive).toBeTypeOf('function');
    expect(createEngineGodrays).toBeTypeOf('function');
    expect(createMacklinLocalVolumetricNode).toBeTypeOf('function');
    expect(evaluateHenyeyGreensteinPhase).toBeTypeOf('function');
    expect(evaluateMacklinLineIntegral).toBeTypeOf('function');

    expect(EngineRcasNode).toBeTypeOf('function');
    expect(applyRcasSharpenNode).toBeTypeOf('function');
    expect(createRcasPassNode).toBeTypeOf('function');
    expect(evaluateRcasContrastWeightCpu).toBeTypeOf('function');

    expect(Sh9ProbeVolumeSet).toBeTypeOf('function');
    expect(createFoundryDefaultSh9Probes).toBeTypeOf('function');
    expect(evaluateSh9IrradianceCpu).toBeTypeOf('function');
    expect(packSh9SloanMatrices).toBeTypeOf('function');
    expect(projectDirectionalAndHemiToSh9).toBeTypeOf('function');

    expect(applyIgnLodCrossFadeNode).toBeTypeOf('function');
    expect(createIgnLodCrossFadeMaskNode).toBeTypeOf('function');
  });

  it('round-trips Sprint 3 Look-Dev fields (godrays, localVolumetric, sharpen, probes) and preserves legacy presets without them', () => {
    // Curated presets include Sprint 3 defaults on foundry-breach & golden-hour
    expect(LOOK_DEV_PRESETS['foundry-breach'].probes).toEqual({ enabled: true, intensity: 0.35 });
    expect(LOOK_DEV_PRESETS['foundry-breach'].post.godrays).toEqual({
      enabled: true,
      intensity: 0.25,
    });
    expect(LOOK_DEV_PRESETS['foundry-breach'].post.sharpen).toBe(0.15);

    expect(LOOK_DEV_PRESETS['golden-hour'].probes).toEqual({ enabled: true, intensity: 0.28 });
    expect(LOOK_DEV_PRESETS['golden-hour'].post.godrays).toEqual({
      enabled: true,
      intensity: 0.38,
    });
    expect(LOOK_DEV_PRESETS['golden-hour'].post.sharpen).toBe(0.2);

    // Legacy presets without Sprint 3 fields omit them completely in resolved & serialized forms
    for (const legacyName of [
      'alpine-daylight',
      'overcast-noir',
      'neon-cyber',
      'studio-clean',
    ] as const) {
      const cfg = LOOK_DEV_PRESETS[legacyName];
      expect(cfg.probes).toBeUndefined();
      expect(cfg.post.godrays).toBeUndefined();
      expect(cfg.post.localVolumetric).toBeUndefined();
      expect(cfg.post.sharpen).toBeUndefined();

      const serialized = serializeLookDevToGSceneEnvironment(cfg);
      expect('probes' in serialized).toBe(false);
      const serializedPost = serialized.post as Record<string, unknown>;
      expect('godrays' in serializedPost).toBe(false);
      expect('localVolumetric' in serializedPost).toBe(false);
      expect('sharpen' in serializedPost).toBe(false);

      const rehydrated = resolveLookDev(JSON.parse(JSON.stringify(serialized)) as LookDevPatch);
      expect(rehydrated).toEqual(cfg);
    }

    // All 6 presets round-trip identically
    for (const preset of LOOK_PRESET_NAMES) {
      const cfg = LOOK_DEV_PRESETS[preset];
      expect(resolveLookDev({ preset })).toEqual(cfg);
      const json = serializeLookDevToGSceneEnvironment(cfg);
      expect(resolveLookDev(JSON.parse(JSON.stringify(json)) as LookDevPatch)).toEqual(cfg);
    }

    // Custom Sprint 3 patch clamping & round-trip
    const godraysPatch: LookGodraysPatch = {
      enabled: true,
      mode: 'radial',
      intensity: 1.4,
      maxDistance: 140,
      mieG: 2.0, // clamps to 0.99
      fogDensity: 0.032,
    };
    const localVolPatch: LookLocalVolumetricPatch = {
      enabled: true,
      intensity: 0.85,
      fogDensity: 0.025,
      maxDistance: 65,
    };
    const probesPatch: LookProbesPatch = {
      enabled: true,
      intensity: 0.62,
    };

    const custom: LookDevConfig = resolveLookDev({
      preset: 'studio-clean',
      probes: probesPatch,
      post: {
        godrays: godraysPatch,
        localVolumetric: localVolPatch,
        sharpen: 1.5, // clamps to 1.0
      },
    });

    expect(Object.isFrozen(custom.probes)).toBe(true);
    expect(Object.isFrozen(custom.post.godrays)).toBe(true);
    expect(Object.isFrozen(custom.post.localVolumetric)).toBe(true);
    expect(custom.probes).toEqual({ enabled: true, intensity: 0.62 });
    expect(custom.post.godrays).toEqual({
      enabled: true,
      mode: 'radial',
      intensity: 1.4,
      maxDistance: 140,
      mieG: 0.99,
      fogDensity: 0.032,
    });
    expect(custom.post.localVolumetric).toEqual({
      enabled: true,
      intensity: 0.85,
      fogDensity: 0.025,
      maxDistance: 65,
    });
    expect(custom.post.sharpen).toBe(1);

    const envJson = serializeLookDevToGSceneEnvironment(custom);
    const rehydrated = resolveLookDev(JSON.parse(JSON.stringify(envJson)) as LookDevPatch);
    expect(rehydrated).toEqual(custom);
  });

  it('wires godrays (raymarch + radial), localVolumetric, and RCAS into EnginePostPipeline with shared depth prepass, accurate VRAM, and clean dispose', () => {
    for (const [BuilderCls, isWebGPU, mode] of [
      [WGSLNodeBuilder, true, 'raymarch'],
      [GLSLNodeBuilder, false, 'radial'],
    ] as const) {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const sun = new THREE.DirectionalLight(0xfff7ed, 2.8);
      sun.position.set(45, 78, 43);
      sun.castShadow = true;
      const csm = new CSMShadowNode(sun, { cascades: 2, maxFar: 180, mode: 'practical' });
      sun.shadow.shadowNode = csm;
      scene.add(sun, sun.target);

      const mockR = makeMockNodeBuilderRenderer(isWebGPU, true);
      const post = new EnginePostPipeline(mockR, scene, camera, {
        quality: isWebGPU ? 'high-60hz' : 'competitive-120hz',
        isWebGPU,
        sunLight: sun,
        enableGtao: false,
        enableSsao: false,
        enableContactShadows: false,
        enableGodrays: true,
        godraysMode: mode,
        godraysIntensity: 0.4,
        enableLocalVolumetric: true,
        localVolumetricIntensity: 0.7,
        rcasSharpness: 0,
      });

      const caps = post.getCapabilities();
      expect(caps.isGodraysEnabled).toBe(true);
      expect(caps.godraysMode).toBe(mode);
      expect(caps.isLocalVolumetricEnabled).toBe(true);
      expect(caps.rcasSharpness).toBe(0);
      expect(caps.hasOpaqueDepthPrePass).toBe(true);

      const dbg = post.getDebugPassNodes();
      expect(dbg.godraysNode).toBeInstanceOf(EngineGodraysNode);
      expect(dbg.godraysNode!.mode).toBe(mode);
      expect(dbg.localVolumetricNode).toBeInstanceOf(MacklinLocalVolumetricNode);
      expect(dbg.rcasNode).toBeNull();
      expect(dbg.opaquePrePassNode).not.toBeNull();
      // Shared depth prepass: godrays & localVolumetric read exact same opaquePrePassNode depth texture
      const sharedDepth = dbg.opaquePrePassNode!.getTextureNode('depth');
      expect(dbg.godraysNode!.depthNode).toBe(sharedDepth);
      expect(dbg.localVolumetricNode!.depthNode).toBe(sharedDepth);

      // 0 RCAS VRAM when sharpness === 0, quarter-res godrays VRAM included
      const vramRcasOff = post.getPostVramBytes(1280, 720);
      const expectedGodraysVram = dbg.godraysNode!.getVramBytes(1280, 720);
      expect(expectedGodraysVram).toBeGreaterThan(0);

      // Compile pipeline shaders cleanly in WGSL / GLSL
      const pipeAny = post.renderPipeline as unknown as {
        _update: () => void;
        _quadMesh: THREE.Mesh;
      };
      pipeAny._update();
      buildShader(
        BuilderCls,
        isWebGPU,
        true,
        scene,
        pipeAny._quadMesh.material as THREE.Material,
        pipeAny._quadMesh,
        { camera },
      );

      // Activate RCAS (0 -> 0.25) -> allocates RGBA8 RT (+ 1280 * 720 * 4 bytes)
      expect(post.setRcasSharpness(0.25)).toBe(true);
      const rcasNode = post.getDebugPassNodes().rcasNode;
      expect(rcasNode).toBeInstanceOf(EngineRcasNode);
      expect(rcasNode!.getVramBytes(1280, 720)).toBe(1280 * 720 * 4);
      expect(post.getPostVramBytes(1280, 720) - vramRcasOff).toBe(1280 * 720 * 4);
      pipeAny._update();

      // Scalar RCAS adjustment within (0, 1] mutates uniform with 0 rebuild
      post.renderPipeline.needsUpdate = false;
      expect(post.setRcasSharpness(0.6)).toBe(false);
      expect(post.renderPipeline.needsUpdate).toBe(false);
      expect(post.getDebugPassNodes().rcasNode!.sharpness.value).toBeCloseTo(0.6, 5);

      // Compile final RCAS output stage
      const finalShader = buildShader(
        BuilderCls,
        isWebGPU,
        true,
        scene,
        pipeAny._quadMesh.material as THREE.Material,
        pipeAny._quadMesh,
        { camera },
      );
      expect(finalShader.fragmentShader).toContain('-0.1875');

      // Disabling RCAS back to 0 releases RT and restores 0 RCAS VRAM
      expect(post.setRcasSharpness(0)).toBe(true);
      expect(post.getDebugPassNodes().rcasNode).toBeNull();
      expect(post.getPostVramBytes(1280, 720)).toBe(vramRcasOff);

      // Zero-recompile godrays uniform + mode update & local volumetric light sync
      post.renderPipeline.needsUpdate = false;
      expect(
        post.setGodraysUniforms({
          intensity: 0.75,
          maxDistance: 120,
          mieG: 0.82,
          fogDensity: 0.024,
        }),
      ).toBe(true);
      expect(post.renderPipeline.needsUpdate).toBe(false);
      expect(dbg.godraysNode!.intensity.value).toBeCloseTo(0.75, 5);

      const lightCount = post.setLocalVolumetricLights(
        [
          { position: [0, 2, -10], color: 0xffaa44, intensity: 4, radius: 12 },
          { position: [4, 2, -6], color: 0x38bdf8, intensity: 3, radius: 10 },
        ],
        camera.position,
      );
      expect(lightCount).toBe(2);

      // CSM cascade 0 shadow sync safe when null and when populated
      expect(() => post.syncGodraysSunShadow(sun, csm)).not.toThrow();
      expect(dbg.godraysNode!.sunShadowMap).toBeNull();
      const depthShadowTex = new THREE.DepthTexture(32, 32);
      const shadowRt = new THREE.RenderTarget(32, 32, { depthTexture: depthShadowTex });
      const matC0 = new THREE.Matrix4().makeTranslation(1, 2, 3);
      (
        csm as unknown as {
          lights: Array<{ parent: null; shadow: { map: THREE.RenderTarget; matrix: THREE.Matrix4 } }>;
        }
      ).lights = [{ parent: null, shadow: { map: shadowRt, matrix: matC0 } }];
      post.syncGodraysSunShadow(sun, csm);
      expect(dbg.godraysNode!.sunShadowMap).toBe(depthShadowTex);
      shadowRt.dispose();
      depthShadowTex.dispose();

      // Shared opaquePrePassNode stays exact same instance when toggling godrays OFF while localVolumetric is ON
      const initialPrePass = post.getDebugPassNodes().opaquePrePassNode;
      expect(post.setGodraysEnabled(false)).toBe(true);
      expect(post.isGodraysEnabled).toBe(false);
      expect(post.getDebugPassNodes().opaquePrePassNode).toBe(initialPrePass);
      expect(post.getPostVramBytes(1280, 720)).toBeLessThan(vramRcasOff);

      // Disabling remaining depth consumer disposes opaquePrePassNode cleanly
      expect(post.setLocalVolumetricEnabled(false)).toBe(true);
      expect(post.isLocalVolumetricEnabled).toBe(false);
      expect(post.getDebugPassNodes().opaquePrePassNode).toBeNull();
      expect(post.getOpaqueDepthTextureNode()).toBeNull();

      // Clean dispose after re-enabling
      expect(post.setGodraysEnabled(true)).toBe(true);
      expect(post.setRcasSharpness(0.2)).toBe(true);
      post.resize(1920, 1080);
      expect(post.getDebugPassNodes().godraysNode!.renderTarget.width).toBe(480);
      expect(post.getDebugPassNodes().rcasNode!.renderTarget!.width).toBe(1920);

      post.dispose();
      expect(post.getDebugPassNodes().godraysNode).toBeNull();
      expect(post.getDebugPassNodes().localVolumetricNode).toBeNull();
      expect(post.getDebugPassNodes().rcasNode).toBeNull();
      csm.dispose();
    }
  });

  it('wires Sh9ProbeVolumeSet (0 samplers, <= 15 WebGL2 ceiling) and IgnLodCrossFade (transparent=false) across StaticWorldChunkBuilder and Cohort builders', () => {
    const geom = makeIndexedQuadGeometry();
    const probeSet = new Sh9ProbeVolumeSet(createFoundryDefaultSh9Probes(), 0.4);
    const glClustered = new ClusteredLightingSystem(false, 'competitive-120hz', 0.1, 120, true);

    const glScene = new THREE.Scene();
    glScene.add(glClustered.lightMarker);
    const sun = new THREE.DirectionalLight(0xfff7ed, 2.5);
    sun.position.set(20, 40, 20);
    sun.castShadow = true;
    const csm = new CSMShadowNode(sun, { cascades: 2, maxFar: 180, mode: 'practical' });
    sun.shadow.shadowNode = csm;
    glScene.add(sun, sun.target);
    const glLights = new LightsNode().setLights([glClustered.lightMarker, sun]);

    const emissiveTex = new THREE.DataTexture(new Uint8Array([32, 64, 128, 255]), 1, 1);
    emissiveTex.colorSpace = THREE.SRGBColorSpace;
    emissiveTex.needsUpdate = true;

    // 1. StaticWorldChunkBuilder with sh9Probes + lodCrossFade overrides
    const worldBuilder = new StaticWorldChunkBuilder('competitive-120hz', glClustered, false, probeSet);
    const srcMatA = new THREE.MeshStandardMaterial({
      name: 'WallLodA',
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveMap: emissiveTex,
      transparent: true,
    });
    const srcMatB = new THREE.MeshStandardMaterial({
      name: 'WallLodB',
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveMap: emissiveTex,
    });
    const root = new THREE.Group();
    root.add(new THREE.Mesh(geom, srcMatA), new THREE.Mesh(geom, srcMatB));

    const chunk = worldBuilder.buildChunk(root, {
      chunkId: 'sprint3-probes-lod',
      materialPreset: 'concrete',
      materialOverrides: {
        WallLodA: {
          lodCrossFade: { lodDistStart: 22, lodDistEnd: 30, mode: 'fade-out' },
        },
        WallLodB: {
          lodCrossFade: { lodDistStart: 22, lodDistEnd: 30, mode: 'fade-in' },
        },
      },
    });
    expect(chunk.drawCallCount).toBe(2);
    for (const mat of chunk.materials) {
      expect(mat.transparent).toBe(false);
      expect(mat.lightMapNode).not.toBeNull();
      expect(mat.maskNode).not.toBeNull();

      const builtGlsl = buildShader(
        GLSLNodeBuilder,
        false,
        true,
        glScene,
        mat,
        Object.assign(new THREE.Mesh(geom, mat), { receiveShadow: true }),
        { lightsNode: glLights, withCsm: true },
      );
      const samplers = countActiveGlslSamplers(builtGlsl.fragmentShader);
      expect(samplers.length).toBeLessThanOrEqual(15);
      expect(builtGlsl.fragmentShader).toContain('discard');
    }

    // Direct buildStandardUvPbrNodeMaterial sampler count parity check
    const baselinePbr = buildStandardUvPbrNodeMaterial(srcMatB, 'competitive-120hz', glClustered, {
      isWebGPU: false,
      materialPreset: 'concrete',
    });
    const baseGlsl = buildShader(
      GLSLNodeBuilder,
      false,
      true,
      glScene,
      baselinePbr.material,
      Object.assign(new THREE.Mesh(geom, baselinePbr.material), { receiveShadow: true }),
      { lightsNode: glLights, withCsm: true },
    );
    const probedGlsl = buildShader(
      GLSLNodeBuilder,
      false,
      true,
      glScene,
      chunk.materials[0]!,
      Object.assign(new THREE.Mesh(geom, chunk.materials[0]!), { receiveShadow: true }),
      { lightsNode: glLights, withCsm: true },
    );
    expect(countActiveGlslSamplers(probedGlsl.fragmentShader).length).toBe(
      countActiveGlslSamplers(baseGlsl.fragmentShader).length,
    );
    baselinePbr.material.dispose();

    // 2. CohortMaterialSpec + createCohortNodeMaterial + createCohortShell
    const glStorage = createDualTierStorageResources(false);
    const cohortSpec: CohortMaterialSpec = {
      name: 'CohortS3',
      materialPreset: 'painted-steel',
      sh9Probes: probeSet,
      lodCrossFade: { lodDistStart: 25, lodDistEnd: 35, mode: 'fade-out' },
    };
    const cohortMatRes = createCohortNodeMaterial(
      cohortSpec,
      glStorage,
      null,
      glClustered,
      null,
      'competitive-120hz',
    );
    expect(cohortMatRes.material.transparent).toBe(false);
    expect(cohortMatRes.material.lightMapNode).not.toBeNull();
    expect(cohortMatRes.material.maskNode).not.toBeNull();
    const cohortGlsl = buildShader(
      GLSLNodeBuilder,
      false,
      true,
      glScene,
      cohortMatRes.material,
      Object.assign(new THREE.Mesh(geom, cohortMatRes.material), { receiveShadow: true }),
      { lightsNode: glLights, withCsm: true },
    );
    expect(countActiveGlslSamplers(cohortGlsl.fragmentShader).length).toBeLessThanOrEqual(15);
    expect(cohortGlsl.fragmentShader).toContain('discard');
    cohortMatRes.material.dispose();

    const shell = createCohortShell(
      1,
      2,
      geom,
      { name: 'CohortS3Args', materialPreset: 'brushed-metal' },
      glStorage,
      true,
      true,
      null,
      glClustered,
      null,
      'high-60hz',
      probeSet,
      { lodDistStart: 20, lodDistEnd: 28, mode: 'fade-in' },
    );
    expect(shell.material.transparent).toBe(false);
    expect(shell.material.lightMapNode).not.toBeNull();
    expect(shell.material.maskNode).not.toBeNull();
    shell.instancedGeometry.dispose();
    shell.material.dispose();

    glStorage.dispose();
    worldBuilder.dispose();
    srcMatA.dispose();
    srcMatB.dispose();
    emissiveTex.dispose();
    csm.dispose();
    glClustered.dispose();
    probeSet.dispose();
    geom.dispose();
  });

  it('integrates EngineRenderer Sprint 3 lifecycle: sh9Probes, mobile-balanced guard, desktop modes, renderCurrentScene sync, and dispose', async () => {
    // 1. Desktop high-60hz WebGPU: probes start at intensity=0, foundry-breach turns on raymarch + probes + RCAS
    const gpuHigh = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
    expect(gpuHigh.sh9ProbeSet).toBeInstanceOf(Sh9ProbeVolumeSet);
    expect(gpuHigh.sh9ProbeSet!.intensity).toBe(0);
    expect(gpuHigh.postProcessingPipeline!.isGodraysEnabled).toBe(false);
    expect(gpuHigh.postProcessingPipeline!.rcasSharpness).toBe(0);

    // StaticWorldChunkBuilder & Cohort shell created by EngineRenderer both receive sh9ProbeSet
    const chunkRoot = new THREE.Group();
    const boxGeom = new THREE.BoxGeometry(2, 2, 2);
    const boxMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    chunkRoot.add(new THREE.Mesh(boxGeom, boxMat));
    const chunk = gpuHigh.addStaticWorldChunk(chunkRoot, {
      chunkId: 's3-eng-chunk',
      materialPreset: 'concrete',
    });
    expect(chunk.materials[0]!.lightMapNode).not.toBeNull();

    const wasmMem = new WebAssembly.Memory({ initial: 64, maximum: 64 });
    const dv = new DataView(wasmMem.buffer);
    const bktOff = RENDER_FRAME_HEADER_BYTES;
    const instOff = bktOff + 256 * 16;
    const hdrU32 = new Uint32Array(wasmMem.buffer, 0, 32);
    const hdrF32 = new Float32Array(wasmMem.buffer, 0, 32);
    hdrU32[0] = RENDER_FRAME_MAGIC;
    hdrU32[1] = GERRY_ABI_VERSION;
    hdrU32[2] = 1;
    hdrU32[4] = 1;
    hdrU32[5] = 1;
    hdrU32[8] = instOff;
    hdrU32[9] = bktOff;
    hdrF32[15] = 1000;
    hdrF32[19] = 1;
    dv.setUint32(bktOff, 0, true);
    dv.setUint32(bktOff + 4, 0, true);
    dv.setUint32(bktOff + 8, 1, true);
    dv.setUint32(bktOff + 12, 0, true);
    new Float32Array(wasmMem.buffer, instOff, 8).set([0, 0, -5, 1, 0, 0, 0, 1]);
    gpuHigh.renderFromWasm(wasmMem, 0, { syncCamera: false });
    const activeCohortMat = (
      gpuHigh as unknown as { activeShellsPrevFrame: Array<{ material: MeshStandardNodeMaterial }> }
    ).activeShellsPrevFrame[0]!.material;
    expect(activeCohortMat.lightMapNode).not.toBeNull();

    // Apply foundry-breach -> raymarch godrays + probes + RCAS
    const compileSpy = vi.spyOn(gpuHigh.renderer, 'compileAsync');
    compileSpy.mockClear();
    await gpuHigh.applyLookDevAsync({ preset: 'foundry-breach' });
    expect(gpuHigh.sh9ProbeSet!.intensity).toBeCloseTo(0.35, 5);
    expect(gpuHigh.postProcessingPipeline!.isGodraysEnabled).toBe(true);
    expect(gpuHigh.postProcessingPipeline!.godraysMode).toBe('raymarch');
    expect(gpuHigh.postProcessingPipeline!.rcasSharpness).toBeCloseTo(0.15, 5);
    expect(compileSpy).toHaveBeenCalledTimes(1);

    // Zero-recompile uniform tweak (probes intensity + godrays intensity + sharpen within > 0)
    compileSpy.mockClear();
    gpuHigh.postProcessingPipeline!.renderPipeline.needsUpdate = false;
    const prevMatVer = activeCohortMat.version;
    await gpuHigh.applyLookDevAsync({
      probes: { intensity: 0.72 },
      post: {
        godrays: { intensity: 0.6 },
        sharpen: 0.42,
      },
    });
    expect(gpuHigh.sh9ProbeSet!.intensity).toBeCloseTo(0.72, 5);
    expect(gpuHigh.postProcessingPipeline!.getDebugPassNodes().godraysNode!.intensity.value).toBeCloseTo(0.6, 5);
    expect(gpuHigh.postProcessingPipeline!.rcasSharpness).toBeCloseTo(0.42, 5);
    expect(gpuHigh.postProcessingPipeline!.renderPipeline.needsUpdate).toBe(false);
    expect(activeCohortMat.version).toBe(prevMatVer);
    expect(compileSpy).not.toHaveBeenCalled();

    // Enable localVolumetric and verify renderCurrentScene syncs nearest lights from clusteredLighting
    await gpuHigh.applyLookDevAsync({
      post: {
        localVolumetric: { enabled: true, intensity: 0.9, fogDensity: 0.02, maxDistance: 70 },
      },
    });
    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(gpuHigh.postProcessingPipeline!.isLocalVolumetricEnabled).toBe(true);

    gpuHigh.setDynamicLights([
      { type: 'point', position: [0, 2, -6], color: [1, 0.5, 0.2], intensity: 4, radius: 10 },
      { type: 'point', position: [0, 2, -80], color: 0x38bdf8, intensity: 2, radius: 8 },
      { type: 'point', position: [3, 2, -10], color: 0xffaa33, intensity: 3, radius: 9 },
      { type: 'point', position: [-3, 2, -12], color: 0x44ff88, intensity: 2.5, radius: 9 },
      { type: 'point', position: [5, 2, -15], color: 0xffffff, intensity: 1.5, radius: 8 },
    ]);
    gpuHigh.camera.position.set(0, 2, 0);
    gpuHigh.camera.lookAt(0, 2, -10);
    gpuHigh.renderCurrentScene();
    const lvNode = gpuHigh.postProcessingPipeline!.getDebugPassNodes().localVolumetricNode!;
    expect(lvNode.uLocalLightCount.value).toBe(4);
    expect(lvNode.lightPosRadiusVec4s[0]!.z).toBeCloseTo(-6, 5);

    await gpuHigh.dispose();
    expect(gpuHigh.sh9ProbeSet).toBeNull();
    boxGeom.dispose();
    boxMat.dispose();

    // 2. Desktop competitive-120hz WebGPU & WebGL2 run 'radial' godrays
    const gpu120 = await initMockEngineRenderer({ isWebGPU: true, quality: 'competitive-120hz' });
    gpu120.applyLookDev({ preset: 'foundry-breach' });
    expect(gpu120.postProcessingPipeline!.isGodraysEnabled).toBe(true);
    expect(gpu120.postProcessingPipeline!.godraysMode).toBe('radial');
    await gpu120.dispose();

    // 3. WebGL2 SH9 probe gate + mobile-balanced perf guard:
    //    SH9 UBO probes are strictly gated off on WebGL2 & mobile-balanced (protects ANGLE D3D11 PS 5.0 UBO limit)
    const glHigh = await initMockEngineRenderer({ isWebGPU: false, quality: 'high-60hz' });
    expect(glHigh.sh9ProbeSet).toBeNull();
    glHigh.applyLookDev({ preset: 'foundry-breach' });
    expect(glHigh.getLookDev().probes).toEqual({ enabled: true, intensity: 0.35 });
    await glHigh.dispose();

    const glMobile = await initMockEngineRenderer({ isWebGPU: false, quality: 'mobile-balanced' });
    expect(glMobile.sh9ProbeSet).toBeNull();
    glMobile.applyLookDev({ preset: 'foundry-breach' });
    expect(glMobile.postProcessingPipeline!.isGodraysEnabled).toBe(false);
    expect(glMobile.postProcessingPipeline!.isLocalVolumetricEnabled).toBe(false);
    expect(glMobile.postProcessingPipeline!.rcasSharpness).toBe(0);
    expect(glMobile.postProcessingPipeline!.getDebugPassNodes().rcasNode).toBeNull();

    // Explicit non-preset toggle works cleanly on mobile if requested
    glMobile.applyLookDev({ post: { godrays: { enabled: true }, sharpen: 0.25 } });
    expect(glMobile.postProcessingPipeline!.isGodraysEnabled).toBe(true);
    expect(glMobile.postProcessingPipeline!.godraysMode).toBe('radial');
    expect(glMobile.postProcessingPipeline!.rcasSharpness).toBeCloseTo(0.25, 5);

    // Re-applying preset clears explicit overrides back to mobile-safe OFF
    glMobile.applyLookDev({ preset: 'golden-hour' });
    expect(glMobile.postProcessingPipeline!.isGodraysEnabled).toBe(false);
    expect(glMobile.postProcessingPipeline!.rcasSharpness).toBe(0);

    await glMobile.dispose();
  });
});
