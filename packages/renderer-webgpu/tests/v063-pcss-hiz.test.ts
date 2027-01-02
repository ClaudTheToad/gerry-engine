import * as THREE from 'three';
import {
  Compatibility,
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CohortIndirectCuller,
  EngineCsmShadowNode,
  EngineOpaquePrePassNode,
  EnginePostPipeline,
  EngineRenderer,
  HIZ_CORE_MAX_STORAGE_TEXTURES,
  HIZ_DEFAULT_MIN_INSTANCES,
  HIZ_MAX_MIPS,
  HiZPyramidSystem,
  PCSS_CASCADE0_EDGE_MIN_TEXELS,
  PCSS_CASCADE0_FADE_START_RATIO,
  PCSS_DEFAULT_BLOCKER_SAMPLES,
  PCSS_DEFAULT_LIGHT_SIZE,
  PCSS_DEFAULT_MAX_PENUMBRA_TEXELS,
  PCSS_DEFAULT_PCF_SAMPLES,
  PCSS_DEFAULT_SLOPE_BIAS,
  PCSS_MIN_PENUMBRA_TEXELS,
  STATIC_OCCLUDER_LAYER,
  StaticArchitectureBuilder,
  StaticWorldChunkBuilder,
  createCascade0PcssFilter,
  createDefaultStressArenaSpecs,
  createDualTierStorageResources,
  createEngineCsmShadowNode,
  cullBucketInstancesHiZCpu,
  evaluateOrthoPcssPenumbraCpu,
  extractFrustumPlanes6,
  reduceHiZMipCpu,
  testSphereHiZOcclusionCpu,
  testSphereHiZOcclusionMaraMcGuireCpu,
  type SharedHiZPyramidView,
} from '../src/index.js';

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

function makeMockNodeBuilderRenderer(
  isWebGPU: boolean,
  reversedDepthBuffer = true,
  opts?: {
    readonly textureCompareSupported?: boolean;
    readonly features?: readonly string[];
    readonly maxStorageTexturesPerShaderStage?: number;
  },
) {
  const r = new WebGPURenderer({
    canvas: createHeadlessCanvas(),
    forceWebGL: !isWebGPU,
    reversedDepthBuffer,
    outputBufferType: THREE.HalfFloatType,
  });
  const featureSet = new Set(opts?.features ?? []);
  const hasTextureCompare = opts?.textureCompareSupported ?? true;
  const realBackend = (r as unknown as { backend: Record<string, unknown> }).backend;

  (r as unknown as { _initialized: boolean })._initialized = true;
  (r as unknown as { hasFeature: (name: string) => boolean }).hasFeature = (name: string) =>
    opts?.features ? featureSet.has(name) : true;
  (r as unknown as Record<string, unknown>).hasCompatibility = (compat: unknown) =>
    compat === Compatibility.TEXTURE_COMPARE ? hasTextureCompare : true;
  (r as unknown as { _bindings: unknown })._bindings = {
    getSharedBindGroup: (bg: unknown) => bg,
  };

  realBackend.hasFeature = (name: string) => (opts?.features ? featureSet.has(name) : true);
  realBackend.hasCompatibility = (compat: unknown) =>
    compat === Compatibility.TEXTURE_COMPARE ? hasTextureCompare : true;
  if (isWebGPU && opts?.maxStorageTexturesPerShaderStage !== undefined) {
    realBackend.device = {
      limits: {
        maxStorageTexturesPerShaderStage: opts.maxStorageTexturesPerShaderStage,
      },
    };
  }
  realBackend.utils = {
    getTextureSampleData: () => ({
      filterable: true,
      sampleType: 'float',
      primarySamples: 1,
    }),
  };
  if (!realBackend.get) {
    realBackend.get = () => ({});
  }
  return r;
}

function buildRenderShader(
  BuilderCls: typeof WGSLNodeBuilder | typeof GLSLNodeBuilder,
  isWebGPU: boolean,
  reversedDepthBuffer: boolean,
  scene: THREE.Scene,
  mat: THREE.Material,
  mesh: THREE.Object3D,
  options?: {
    readonly camera?: THREE.Camera;
    readonly lightsNode?: LightsNode;
    readonly enableShadows?: boolean;
    readonly textureCompareSupported?: boolean;
  },
): { vertexShader: string; fragmentShader: string } {
  const camera = options?.camera ?? new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversedDepthBuffer, {
    textureCompareSupported: options?.textureCompareSupported,
  });
  mockR.shadowMap.enabled = options?.enableShadows ?? true;

  const builder = new BuilderCls(mesh, mockR as never) as unknown as {
    scene: THREE.Scene;
    material: THREE.Material;
    camera: THREE.Camera;
    lightsNode: LightsNode;
    fogNode: unknown;
    context: Record<string, unknown>;
    build: () => void;
    vertexShader: string;
    fragmentShader: string;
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

function buildComputeWgsl(computeNode: unknown, reversedDepthBuffer = true): string {
  const mockR = makeMockNodeBuilderRenderer(true, reversedDepthBuffer);
  const builder = new WGSLNodeBuilder(null as never, mockR as never) as unknown as {
    compute: unknown;
    build: () => void;
    computeShader: string;
  };
  builder.compute = computeNode;
  builder.build();
  return builder.computeShader;
}

async function initMockEngineRenderer(opts?: {
  isWebGPU?: boolean;
  quality?: 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';
  compatMode?: boolean;
}) {
  const isWebGPU = opts?.isWebGPU ?? true;
  const eng = new EngineRenderer({
    canvas: createHeadlessCanvas(),
    width: 1280,
    height: 720,
    forceWebGL: !isWebGPU,
    quality: opts?.quality ?? 'high-60hz',
    enablePostProcessing: true,
    enableHud: false,
    buildDefaultStaticArena: false,
  });

  if (isWebGPU) {
    (eng.renderer as unknown as { backend: Record<string, unknown> }).backend = {
      isWebGPUBackend: true,
      isWebGLBackend: false,
      compatibilityMode: opts?.compatMode ?? false,
    };
  }
  vi.spyOn(eng.renderer, 'init').mockResolvedValue(eng.renderer);
  vi.spyOn(eng.renderer, 'setPixelRatio').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'setSize').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'compileAsync').mockResolvedValue(undefined);
  vi.spyOn(eng.renderer, 'render').mockImplementation(() => {});
  (eng.renderer as unknown as { compute: ReturnType<typeof vi.fn> }).compute = vi.fn();

  await eng.init();
  return eng;
}

function buildSyntheticHiZPyramid(
  baseData: Float32Array,
  baseW: number,
  baseH: number,
  mode: 'far' | 'near',
  reversedDepthBuffer: boolean,
): {
  readonly mipTexels: Float32Array[];
  readonly mipDimensions: Array<readonly [number, number]>;
} {
  const mipTexels: Float32Array[] = [baseData];
  const mipDimensions: Array<readonly [number, number]> = [[baseW, baseH]];
  let curData = baseData;
  let curW = baseW;
  let curH = baseH;
  while (curW > 1 || curH > 1) {
    const next = reduceHiZMipCpu(curData, curW, curH, mode, reversedDepthBuffer);
    mipTexels.push(next.data);
    mipDimensions.push([next.width, next.height]);
    curData = next.data;
    curW = next.width;
    curH = next.height;
  }
  return { mipTexels, mipDimensions };
}

function computeExpectedHiZVramBytes(
  fullW: number,
  fullH: number,
  channelCount: 1 | 2,
): number {
  const hiZW = Math.max(1, Math.floor(fullW / 2));
  const hiZH = Math.max(1, Math.floor(fullH / 2));
  const mips = Math.min(HIZ_MAX_MIPS, Math.floor(Math.log2(Math.max(1, hiZW, hiZH))) + 1);
  let pyramidTexels = 0;
  let mw = hiZW;
  let mh = hiZH;
  for (let m = 0; m < mips; m++) {
    pyramidTexels += mw * mh;
    mw = Math.max(1, Math.floor(mw / 2));
    mh = Math.max(1, Math.floor(mh / 2));
  }
  const scratchATexels = Math.max(1, Math.floor(hiZW / 8)) * Math.max(1, Math.floor(hiZH / 8));
  const scratchBTexels = Math.max(1, Math.floor(hiZW / 64)) * Math.max(1, Math.floor(hiZH / 64));
  return (pyramidTexels + scratchATexels + scratchBTexels) * 4 * channelCount;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Gerry Engine v0.6.3 Track B — F6 PCSS Cascade-0 & SOTA-6 Hi-Z Occlusion', () => {
  describe('1. F6 Cascade-0 Orthographic PCSS (`EngineCsmShadowNode`)', () => {
    it('attaches filterNode ONLY to lights[0].shadow (lights[1..2] remain null) and emits textureLoad + textureGatherCompare without textureSampleCompare in PCSS branches', () => {
      expect(PCSS_DEFAULT_LIGHT_SIZE).toBe(0.02);
      expect(PCSS_DEFAULT_MAX_PENUMBRA_TEXELS).toBe(10.0);
      expect(PCSS_DEFAULT_SLOPE_BIAS).toBe(0.0005);
      expect(PCSS_DEFAULT_BLOCKER_SAMPLES).toBe(8);
      expect(PCSS_DEFAULT_PCF_SAMPLES).toBe(12);
      expect(PCSS_MIN_PENUMBRA_TEXELS).toBe(0.75);
      expect(PCSS_CASCADE0_EDGE_MIN_TEXELS).toBe(1.25);
      expect(PCSS_CASCADE0_FADE_START_RATIO).toBe(0.78);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const geom = new THREE.BoxGeometry(1, 1, 1);

      // 1a. 3-cascade EngineCsmShadowNode on WebGPU (Rev-Z + Std-Z)
      for (const reversed of [true, false]) {
        const sun = new THREE.DirectionalLight(0xfff7ed, 2.5);
        sun.position.set(40, 70, 35);
        sun.castShadow = true;
        sun.shadow.mapSize.set(2048, 2048);
        const csm = createEngineCsmShadowNode(
          sun,
          { cascades: 3, maxFar: 180, mode: 'practical', lightMargin: 80 },
          { enabled: true, quality: 'high-60hz' },
        );
        sun.shadow.shadowNode = csm;
        scene.add(sun, sun.target);

        const mat = new MeshStandardNodeMaterial({ color: 0xffffff });
        const mesh = new THREE.Mesh(geom, mat);
        mesh.receiveShadow = true;

        const wgsl = buildRenderShader(WGSLNodeBuilder, true, reversed, scene, mat, mesh, {
          camera,
          lightsNode: new LightsNode().setLights([sun]),
          enableShadows: true,
          textureCompareSupported: true,
        });

        expect(csm.lights).toHaveLength(3);
        expect(csm.isPcssSupported).toBe(true);
        expect(csm.isPcssAttached).toBe(true);
        expect(csm.isPcssEnabled).toBe(true);
        expect(csm.lights[0]!.shadow!.filterNode).toBeTypeOf('function');
        expect(csm.lights[1]!.shadow!.filterNode).toBeNull();
        expect(csm.lights[2]!.shadow!.filterNode).toBeNull();

        expect(wgsl.fragmentShader).toContain('textureLoad');
        expect(wgsl.fragmentShader).toContain('textureGatherCompare');

        // Runtime uniform mutation never requires shader recompilation
        const matVersionBefore = mat.version;
        csm.setPcssEnabled(false);
        expect(csm.isPcssEnabled).toBe(false);
        expect(csm.uPcssEnabled.value).toBe(0);
        csm.setPcssEnabled(true);
        csm.setLightSize(0.04);
        csm.setMaxPenumbraTexels(14);
        csm.setSlopeBias(0.001);
        expect(csm.uPcssEnabled.value).toBe(1);
        expect(csm.uLightTan.value).toBeCloseTo(0.04, 6);
        expect(csm.uMaxPenTexels.value).toBeCloseTo(14, 6);
        expect(csm.uSlopeBias.value).toBeCloseTo(0.001, 6);
        expect(mat.version).toBe(matVersionBefore);

        scene.remove(sun, sun.target);
        csm.dispose();
        mat.dispose();
      }

      // 1b. Isolate createCascade0PcssFilter (1-cascade) to prove ZERO textureSampleCompare in PCSS WGSL
      const singleSun = new THREE.DirectionalLight(0xffffff, 2.0);
      singleSun.position.set(20, 40, 20);
      singleSun.castShadow = true;
      singleSun.shadow.mapSize.set(2048, 2048);
      const singleCsm = new EngineCsmShadowNode(
        singleSun,
        { cascades: 1, maxFar: 100, lightMargin: 80 },
        { enabled: true, quality: 'high-60hz' },
      );
      singleSun.shadow.shadowNode = singleCsm;
      scene.add(singleSun, singleSun.target);

      const singleMat = new MeshStandardNodeMaterial({ color: 0xffffff });
      const singleMesh = new THREE.Mesh(geom, singleMat);
      singleMesh.receiveShadow = true;

      const singleWgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        singleMat,
        singleMesh,
        {
          camera,
          lightsNode: new LightsNode().setLights([singleSun]),
          enableShadows: true,
          textureCompareSupported: true,
        },
      );
      expect(singleWgsl.fragmentShader).toContain('textureLoad');
      expect(singleWgsl.fragmentShader).toContain('textureGatherCompare');
      expect(singleWgsl.fragmentShader).not.toContain('textureSampleCompare');

      // Direct createCascade0PcssFilter invocation sanity check
      expect(
        createCascade0PcssFilter(singleCsm, {
          uPcssEnabled: singleCsm.uPcssEnabled,
          uLightTan: singleCsm.uLightTan,
          uMaxPenTexels: singleCsm.uMaxPenTexels,
          uSlopeBias: singleCsm.uSlopeBias,
          uC0WorldSize: singleCsm.uC0WorldSize,
          uC0DepthRange: singleCsm.uC0DepthRange,
          uC0EndLinear: singleCsm.uC0EndLinear,
          uShadowFar: singleCsm.uShadowFar,
        }),
      ).toBeTypeOf('function');

      scene.remove(singleSun, singleSun.target);
      singleCsm.dispose();
      singleMat.dispose();
      geom.dispose();
    });

    it('cleanly bypasses PCSS with 0 errors on WebGL 2, mobile-balanced, and !TEXTURE_COMPARE, and gates quality tiers in EngineRenderer', async () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const geom = new THREE.BoxGeometry(1, 1, 1);

      const bypassCases = [
        {
          label: 'WebGL 2',
          BuilderCls: GLSLNodeBuilder,
          isWebGPU: false,
          quality: 'high-60hz' as const,
          textureCompareSupported: true,
        },
        {
          label: 'mobile-balanced',
          BuilderCls: WGSLNodeBuilder,
          isWebGPU: true,
          quality: 'mobile-balanced' as const,
          textureCompareSupported: true,
        },
        {
          label: '!TEXTURE_COMPARE',
          BuilderCls: WGSLNodeBuilder,
          isWebGPU: true,
          quality: 'high-60hz' as const,
          textureCompareSupported: false,
        },
      ];

      for (const tc of bypassCases) {
        const sun = new THREE.DirectionalLight(0xfff7ed, 2.5);
        sun.position.set(30, 60, 30);
        sun.castShadow = true;
        sun.shadow.mapSize.set(1024, 1024);
        const csm = new EngineCsmShadowNode(
          sun,
          { cascades: 2, maxFar: 160, lightMargin: 80 },
          { enabled: true, quality: tc.quality },
        );
        sun.shadow.shadowNode = csm;
        scene.add(sun, sun.target);

        const mat = new MeshStandardNodeMaterial({ color: 0xffffff });
        const mesh = new THREE.Mesh(geom, mat);
        mesh.receiveShadow = true;

        expect(() =>
          buildRenderShader(tc.BuilderCls, tc.isWebGPU, true, scene, mat, mesh, {
            camera,
            lightsNode: new LightsNode().setLights([sun]),
            enableShadows: true,
            textureCompareSupported: tc.textureCompareSupported,
          }),
        ).not.toThrow();

        expect(csm.isPcssSupported, tc.label).toBe(false);
        expect(csm.isPcssAttached, tc.label).toBe(false);
        expect(csm.isPcssEnabled, tc.label).toBe(false);
        expect(csm.uPcssEnabled.value, tc.label).toBe(0);
        for (const l of csm.lights) {
          expect(l.shadow?.filterNode ?? null, tc.label).toBeNull();
        }

        scene.remove(sun, sun.target);
        csm.dispose();
        mat.dispose();
      }
      geom.dispose();

      // EngineRenderer quality-tier PCSS gating
      const gpuHigh = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
      expect(gpuHigh.getRenderDiagnostics().pcssActive).toBe(true);
      gpuHigh.applyLookDev({ sun: { shadowPcss: false } });
      expect(gpuHigh.getRenderDiagnostics().pcssActive).toBe(false);
      await gpuHigh.dispose();

      const gpuComp = await initMockEngineRenderer({
        isWebGPU: true,
        quality: 'competitive-120hz',
      });
      expect(gpuComp.getRenderDiagnostics().pcssActive).toBe(false);
      gpuComp.applyLookDev({ sun: { shadowPcss: true } });
      expect(gpuComp.getRenderDiagnostics().pcssActive).toBe(true);
      await gpuComp.dispose();

      const glHigh = await initMockEngineRenderer({ isWebGPU: false, quality: 'high-60hz' });
      glHigh.applyLookDev({ sun: { shadowPcss: true } });
      expect(glHigh.getRenderDiagnostics().pcssActive).toBe(false);
      await glHigh.dispose();

      const gpuMob = await initMockEngineRenderer({ isWebGPU: true, quality: 'mobile-balanced' });
      gpuMob.applyLookDev({ sun: { shadowPcss: true } });
      expect(gpuMob.getRenderDiagnostics().pcssActive).toBe(false);
      await gpuMob.dispose();
    });

    it('CPU evaluateOrthoPcssPenumbraCpu proves lightMargin invariance (80m vs 400m), monotonic contact hardening, smooth [0.78*b0..b0] taper to 1.25, and Rev-Z/Std-Z parity', () => {
      // 1. Invariance to lightMargin (80m vs 400m) for identical physical world separation
      const baseCommon = {
        c0WorldSize: 32,
        mapSize: 2048,
        lightTan: 0.02,
        maxPenTexels: 10.0,
        slopeBias: 0.00005,
        linearDepth: 0.05,
        c0EndLinear: 0.2,
      };
      for (const deltaWorld of [1.2, 3.6, 7.5]) {
        const rangeMargin80 = 120;
        const rangeMargin400 = 440;
        const r80 = evaluateOrthoPcssPenumbraCpu({
          ...baseCommon,
          c0DepthRange: rangeMargin80,
          receiverDepth: 0.4,
          blockerDepths: [0.4 + deltaWorld / rangeMargin80],
          reversedDepthBuffer: true,
        });
        const r400 = evaluateOrthoPcssPenumbraCpu({
          ...baseCommon,
          c0DepthRange: rangeMargin400,
          receiverDepth: 0.4,
          blockerDepths: [0.4 + deltaWorld / rangeMargin400],
          reversedDepthBuffer: true,
        });
        expect(r80.deltaWorld).toBeCloseTo(deltaWorld, 5);
        expect(r400.deltaWorld).toBeCloseTo(deltaWorld, 5);
        expect(r80.penumbraTexels).toBeCloseTo(r400.penumbraTexels, 5);
      }

      // 2. Monotonic contact hardening & early-out lit path
      const earlyOut = evaluateOrthoPcssPenumbraCpu({
        ...baseCommon,
        c0DepthRange: 200,
        receiverDepth: 0.5,
        blockerDepths: [0.45, 0.5], // none closer than receiver + bias
        reversedDepthBuffer: true,
      });
      expect(earlyOut.earlyOutLit).toBe(true);
      expect(earlyOut.blockerCount).toBe(0);
      expect(earlyOut.penumbraTexels).toBe(PCSS_MIN_PENUMBRA_TEXELS);

      const separations = [0.2, 1.0, 2.5, 5.0, 10.0, 20.0];
      let prevPen = 0;
      for (const sep of separations) {
        const res = evaluateOrthoPcssPenumbraCpu({
          ...baseCommon,
          c0DepthRange: 200,
          receiverDepth: 0.5,
          blockerDepths: [0.5 + sep / 200],
          reversedDepthBuffer: true,
        });
        expect(res.earlyOutLit).toBe(false);
        expect(res.penumbraTexels).toBeGreaterThanOrEqual(prevPen);
        expect(res.penumbraTexels).toBeGreaterThanOrEqual(PCSS_MIN_PENUMBRA_TEXELS);
        expect(res.penumbraTexels).toBeLessThanOrEqual(res.maxPenTex);
        prevPen = res.penumbraTexels;
      }
      expect(prevPen).toBeGreaterThan(PCSS_MIN_PENUMBRA_TEXELS);

      // 3. Smooth [0.78 * b0 .. b0] taper down to 1.25 texels
      const b0 = 0.2;
      const beforeFade = evaluateOrthoPcssPenumbraCpu({
        ...baseCommon,
        c0DepthRange: 200,
        receiverDepth: 0.5,
        blockerDepths: [0.55],
        linearDepth: b0 * PCSS_CASCADE0_FADE_START_RATIO,
        c0EndLinear: b0,
      });
      const midFade = evaluateOrthoPcssPenumbraCpu({
        ...baseCommon,
        c0DepthRange: 200,
        receiverDepth: 0.5,
        blockerDepths: [0.55],
        linearDepth: b0 * 0.89,
        c0EndLinear: b0,
      });
      const atEdge = evaluateOrthoPcssPenumbraCpu({
        ...baseCommon,
        c0DepthRange: 200,
        receiverDepth: 0.5,
        blockerDepths: [0.55],
        linearDepth: b0,
        c0EndLinear: b0,
      });
      const pastEdge = evaluateOrthoPcssPenumbraCpu({
        ...baseCommon,
        c0DepthRange: 200,
        receiverDepth: 0.5,
        blockerDepths: [0.55],
        linearDepth: b0 * 1.15,
        c0EndLinear: b0,
      });
      expect(beforeFade.maxPenTex).toBeCloseTo(10.0, 5);
      expect(midFade.maxPenTex).toBeCloseTo(5.625, 4);
      expect(atEdge.maxPenTex).toBeCloseTo(PCSS_CASCADE0_EDGE_MIN_TEXELS, 5);
      expect(pastEdge.maxPenTex).toBeCloseTo(PCSS_CASCADE0_EDGE_MIN_TEXELS, 5);
      expect(atEdge.penumbraTexels).toBeLessThanOrEqual(PCSS_CASCADE0_EDGE_MIN_TEXELS);

      // 4. Reversed-Z vs Standard-Z parity
      const revRes = evaluateOrthoPcssPenumbraCpu({
        ...baseCommon,
        c0DepthRange: 200,
        receiverDepth: 0.4,
        blockerDepths: [0.43, 0.46, 0.39], // 2 valid blockers in Rev-Z
        reversedDepthBuffer: true,
      });
      const stdRes = evaluateOrthoPcssPenumbraCpu({
        ...baseCommon,
        c0DepthRange: 200,
        receiverDepth: 0.6,
        blockerDepths: [0.57, 0.54, 0.61], // exact mirrored depths in Std-Z
        reversedDepthBuffer: false,
      });
      expect(revRes.blockerCount).toBe(2);
      expect(stdRes.blockerCount).toBe(2);
      expect(revRes.deltaWorld).toBeCloseTo(stdRes.deltaWorld, 5);
      expect(revRes.penumbraTexels).toBeCloseTo(stdRes.penumbraTexels, 5);
    });
  });

  describe('2. SOTA-6 Dual Core r32float SPD Hi-Z Pyramid & Occlusion Culling', () => {
    it('compiles SPD compute WGSL with workgroupBarrier(), textureStore, <= 4 storage textures per Core dispatch, .mergeable = false, and Core r32float', () => {
      const hiz = new HiZPyramidSystem({ reversedDepthBuffer: true });
      const depthTex = new THREE.DepthTexture(1920, 1080);

      hiz.acquireNearPyramidConsumer('ssr');
      const farPasses = hiz.getOrBuildComputePasses('far', depthTex, 1920, 1080);
      const nearPasses = hiz.getOrBuildComputePasses('near', depthTex, 1920, 1080);

      expect(hiz.width).toBe(960);
      expect(hiz.height).toBe(540);
      expect(hiz.mipCount).toBe(10);
      expect(hiz.hiZFarTexture!.format).toBe(THREE.RedFormat);
      expect(hiz.hiZFarTexture!.type).toBe(THREE.FloatType);
      expect(hiz.hiZFarTexture!.generateMipmaps).toBe(true);
      expect(hiz.hiZFarTexture!.mipmapsAutoUpdate).toBe(false);
      expect(hiz.hiZNearTexture!.format).toBe(THREE.RedFormat);
      expect(hiz.hiZNearTexture!.type).toBe(THREE.FloatType);

      // Verify .mergeable === false on all storage texture mip nodes
      const priv = hiz as unknown as {
        _farRes: {
          mipOutNodes: Array<{ mergeable: boolean }>;
          scratchAOutNode: { mergeable: boolean };
          scratchBOutNode: { mergeable: boolean };
        };
        _nearRes: {
          mipOutNodes: Array<{ mergeable: boolean }>;
          scratchAOutNode: { mergeable: boolean };
          scratchBOutNode: { mergeable: boolean };
        };
      };
      for (const res of [priv._farRes, priv._nearRes]) {
        expect(res.scratchAOutNode.mergeable).toBe(false);
        expect(res.scratchBOutNode.mergeable).toBe(false);
        for (const node of res.mipOutNodes) {
          expect(node.mergeable).toBe(false);
        }
      }

      // Inspect every Core compute dispatch WGSL
      expect(farPasses.length).toBeGreaterThanOrEqual(3);
      expect(nearPasses.length).toBe(farPasses.length);
      for (const passNode of [...farPasses, ...nearPasses]) {
        const wgsl = buildComputeWgsl(passNode, true);
        expect(wgsl).toContain('workgroupBarrier()');
        expect(wgsl).toContain('textureStore(');
        const writeStorageMatches = wgsl.match(/texture_storage_2d<\s*r32float\s*,\s*write\s*>/g) ?? [];
        expect(writeStorageMatches.length).toBeGreaterThanOrEqual(1);
        expect(writeStorageMatches.length).toBeLessThanOrEqual(HIZ_CORE_MAX_STORAGE_TEXTURES);
      }

      // Verify dispatch strategies across Core (4), Fused (8), and Tier1 RG32F
      const runUpdateWithMock = (
        sys: HiZPyramidSystem,
        opts: { features?: string[]; maxStorageTextures?: number },
      ) => {
        const mockR = makeMockNodeBuilderRenderer(true, true, {
          features: opts.features,
          maxStorageTexturesPerShaderStage: opts.maxStorageTextures,
        });
        (mockR as unknown as { compute: ReturnType<typeof vi.fn> }).compute = vi.fn();
        return sys.updateFromDepth(depthTex, mockR as never, 1920, 1080);
      };

      const coreStats = runUpdateWithMock(hiz, { maxStorageTextures: 4 });
      expect(coreStats.usedFusedDual).toBe(false);
      expect(coreStats.dispatches).toBe(farPasses.length + nearPasses.length);

      const fusedStats = runUpdateWithMock(hiz, { maxStorageTextures: 8 });
      expect(fusedStats.usedFusedDual).toBe(true);
      expect(fusedStats.dispatches).toBe(farPasses.length);

      const tier1Hiz = new HiZPyramidSystem({ reversedDepthBuffer: true, preferPackedTier1: true });
      tier1Hiz.acquireNearPyramidConsumer('ssr');
      const tier1Stats = runUpdateWithMock(tier1Hiz, {
        features: ['texture-formats-tier1'],
        maxStorageTextures: 4,
      });
      expect(tier1Stats.usedFusedDual).toBe(true);
      expect(tier1Hiz.packedDualTexture?.format).toBe(THREE.RGFormat);

      tier1Hiz.dispose();
      hiz.dispose();
      depthTex.dispose();
    });

    it('matches reduceHiZMipCpu, testSphereHiZOcclusionCpu, and MaraMcGuire occlusion across Rev-Z & Std-Z and NPOT odd sizes (zero edge false-negatives + near guard)', () => {
      // 1. Walk NPOT chain: 1920x1080 -> 960x540 -> 480x270 -> 240x135 -> 120x67 -> 60x33 -> 30x16 -> 15x8 -> 7x4 -> 3x2 -> 1x1
      const fullSrc = new Float32Array(1920 * 1080).fill(0.5);
      const dims: Array<readonly [number, number]> = [];
      let w = 1920;
      let h = 1080;
      let cur = fullSrc;
      while (w > 1 || h > 1) {
        const reduced = reduceHiZMipCpu(cur, w, h, 'far', true);
        dims.push([reduced.width, reduced.height]);
        cur = reduced.data;
        w = reduced.width;
        h = reduced.height;
      }
      expect(dims).toEqual([
        [960, 540],
        [480, 270],
        [240, 135],
        [120, 67],
        [60, 33],
        [30, 16],
        [15, 8],
        [7, 4],
        [3, 2],
        [1, 1],
      ]);

      // 2. Odd-dimension right/bottom border texel conservation (240x135 -> 120x67)
      for (const reversed of [true, false]) {
        const farVal = reversed ? 0.05 : 0.95; // extreme farthest depth at odd bottom-right pixel
        const bgVal = reversed ? 0.8 : 0.2;
        const npot = new Float32Array(240 * 135).fill(bgVal);
        npot[134 * 240 + 239] = farVal;

        const farReduced = reduceHiZMipCpu(npot, 240, 135, 'far', reversed);
        expect(farReduced.width).toBe(120);
        expect(farReduced.height).toBe(67);
        expect(farReduced.data[66 * 120 + 119]).toBeCloseTo(farVal, 6);

        const nearVal = reversed ? 0.99 : 0.01;
        const npotNear = new Float32Array(240 * 135).fill(0.5);
        npotNear[134 * 240 + 239] = nearVal;
        const nearReduced = reduceHiZMipCpu(npotNear, 240, 135, 'near', reversed);
        expect(nearReduced.data[66 * 120 + 119]).toBeCloseTo(nearVal, 6);
      }

      // 3. Sphere Hi-Z occlusion parity (Rev-Z & Std-Z), edge conservation, and near-plane guard
      for (const reversed of [true, false]) {
        const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 200);
        cam.coordinateSystem = THREE.WebGPUCoordinateSystem;
        Object.defineProperty(cam, 'reversedDepth', { value: reversed, configurable: true });
        cam.position.set(0, 0, 0);
        cam.lookAt(0, 0, -10);
        cam.updateMatrixWorld(true);
        if (reversed) {
          cam.projectionMatrix.makePerspective(
            -Math.tan(THREE.MathUtils.degToRad(30)) * cam.near * cam.aspect,
            Math.tan(THREE.MathUtils.degToRad(30)) * cam.near * cam.aspect,
            Math.tan(THREE.MathUtils.degToRad(30)) * cam.near,
            -Math.tan(THREE.MathUtils.degToRad(30)) * cam.near,
            cam.near,
            cam.far,
            THREE.WebGPUCoordinateSystem,
            true,
          );
        } else {
          cam.updateProjectionMatrix();
        }
        const pe = cam.projectionMatrix.elements;

        // Build an occluder wall at depth ~5m (Rev-Z: ~0.1, Std-Z: ~0.9), with an odd edge gap at right border
        const wallDepth = reversed ? 0.25 : 0.75;
        const gapDepth = reversed ? 0.01 : 0.99;
        const hiZBase = new Float32Array(240 * 135).fill(wallDepth);
        hiZBase[67 * 240 + 239] = gapDepth; // rightmost odd column stays open (far away)
        const pyr = buildSyntheticHiZPyramid(hiZBase, 240, 135, 'far', reversed);

        // 3a. Sphere strictly behind the wall at z = -25 (closer depth < wallDepth in Rev-Z; > wallDepth in Std-Z) -> culled in BOTH refs!
        const occludedCenter: [number, number, number] = [0, 0, -25];
        const cpuOcc = testSphereHiZOcclusionCpu({
          centerView: occludedCenter,
          radius: 1.0,
          near: cam.near,
          proj00: pe[0]!,
          proj11: pe[5]!,
          proj22: pe[10]!,
          proj32: pe[14]!,
          hiZWidth: 240,
          hiZHeight: 135,
          mipTexels: pyr.mipTexels,
          mipDimensions: pyr.mipDimensions,
          reversedDepthBuffer: reversed,
        });
        const maraOcc = testSphereHiZOcclusionMaraMcGuireCpu({
          worldCenter: occludedCenter,
          worldRadius: 1.0,
          viewMatrix: cam.matrixWorldInverse,
          projMatrix: cam.projectionMatrix,
          cameraNear: cam.near,
          hiZWidth: 240,
          hiZHeight: 135,
          mipTexels: pyr.mipTexels,
          mipDimensions: pyr.mipDimensions,
          reversedDepthBuffer: reversed,
        });
        expect(cpuOcc.culled).toBe(true);
        expect(maraOcc.culled).toBe(true);
        expect(cpuOcc.visible).toBe(false);
        expect(maraOcc.visible).toBe(false);

        // 3b. Sphere in front of the wall at z = -2 -> visible in BOTH refs!
        const frontCenter: [number, number, number] = [0, 0, -2];
        const cpuFront = testSphereHiZOcclusionCpu({
          centerView: frontCenter,
          radius: 0.5,
          near: cam.near,
          proj00: pe[0]!,
          proj11: pe[5]!,
          proj22: pe[10]!,
          proj32: pe[14]!,
          hiZWidth: 240,
          hiZHeight: 135,
          mipTexels: pyr.mipTexels,
          mipDimensions: pyr.mipDimensions,
          reversedDepthBuffer: reversed,
        });
        const maraFront = testSphereHiZOcclusionMaraMcGuireCpu({
          worldCenter: frontCenter,
          worldRadius: 0.5,
          viewMatrix: cam.matrixWorldInverse,
          projMatrix: cam.projectionMatrix,
          cameraNear: cam.near,
          hiZWidth: 240,
          hiZHeight: 135,
          mipTexels: pyr.mipTexels,
          mipDimensions: pyr.mipDimensions,
          reversedDepthBuffer: reversed,
        });
        expect(cpuFront.visible).toBe(true);
        expect(maraFront.visible).toBe(true);

        // 3c. Edge-straddling sphere near the right odd-column gap -> zero false-negative culling!
        const edgeX = 25 * Math.tan(THREE.MathUtils.degToRad(30)) * cam.aspect * 0.99;
        const edgeMara = testSphereHiZOcclusionMaraMcGuireCpu({
          worldCenter: [edgeX, 0, -25],
          worldRadius: 1.0,
          viewMatrix: cam.matrixWorldInverse,
          projMatrix: cam.projectionMatrix,
          cameraNear: cam.near,
          hiZWidth: 240,
          hiZHeight: 135,
          mipTexels: pyr.mipTexels,
          mipDimensions: pyr.mipDimensions,
          reversedDepthBuffer: reversed,
        });
        expect(edgeMara.visible).toBe(true);
        expect(edgeMara.culled).toBe(false);

        // 3d. Near-plane guard: sphere intersecting near plane is NEVER culled
        const nearMara = testSphereHiZOcclusionMaraMcGuireCpu({
          worldCenter: [0, 0, -0.7],
          worldRadius: 0.5,
          viewMatrix: cam.matrixWorldInverse,
          projMatrix: cam.projectionMatrix,
          cameraNear: cam.near,
          hiZWidth: 240,
          hiZHeight: 135,
          mipTexels: pyr.mipTexels,
          mipDimensions: pyr.mipDimensions,
          reversedDepthBuffer: reversed,
        });
        expect(nearMara.nearGuardTriggered).toBe(true);
        expect(nearMara.visible).toBe(true);
        expect(nearMara.culled).toBe(false);

        // 3e. Bucket CPU compaction parity with frustum + Hi-Z
        const planes = extractFrustumPlanes6(cam);
        const instF32 = new Float32Array([
          0, 0, -25, 1, 0, 0, 0, 1, // behind wall -> occluded
          0, 0, -2, 1, 0, 0, 0, 1,  // in front -> visible
          500, 0, -5, 1, 0, 0, 0, 1, // out of frustum
        ]);
        const visOut = new Uint32Array(3);
        const bucketRes = cullBucketInstancesHiZCpu(
          planes,
          instF32,
          0,
          3,
          0.5,
          {
            viewMatrix: cam.matrixWorldInverse,
            projMatrix: cam.projectionMatrix,
            cameraNear: cam.near,
            hiZWidth: 240,
            hiZHeight: 135,
            mipTexels: pyr.mipTexels,
            mipDimensions: pyr.mipDimensions,
            reversedDepthBuffer: reversed,
          },
          visOut,
        );
        expect(bucketRes.visible).toBe(1);
        expect(bucketRes.occluded).toBe(1);
        expect(visOut[0]).toBe(1);
      }

      // 4. Verify CohortIndirectCuller compute WGSL emits Hi-Z textureLoad + Mara/McGuire near guard
      const gpuStore = createDualTierStorageResources(true);
      const culler = new CohortIndirectCuller(gpuStore);
      expect(culler.cullComputeNode).not.toBeNull();
      const cullWgsl = buildComputeWgsl(culler.cullComputeNode!, true);
      expect(cullWgsl).toContain('textureLoad');
      expect(cullWgsl).toContain('1.05'); // near-plane safety guard
      culler.dispose();
      gpuStore.dispose();
    });

    it('enforces demand-gating (< 128 instances -> 0 dispatches), exact 1080p/1440p VRAM, and STATIC_OCCLUDER_LAYER isolation', () => {
      // 1. Exact VRAM math at 1080p & 1440p
      const hiz = new HiZPyramidSystem({ reversedDepthBuffer: true });
      expect(hiz.getVramBytes(0, 0)).toBe(0);
      expect(hiz.getVramBytes(1920, 1080)).toBe(computeExpectedHiZVramBytes(1920, 1080, 1));
      expect(hiz.getVramBytes(2560, 1440)).toBe(computeExpectedHiZVramBytes(2560, 1440, 1));

      hiz.acquireNearPyramidConsumer('ssr');
      expect(hiz.getVramBytes(1920, 1080)).toBe(computeExpectedHiZVramBytes(1920, 1080, 2));
      expect(hiz.getVramBytes(2560, 1440)).toBe(computeExpectedHiZVramBytes(2560, 1440, 2));

      hiz.releaseNearPyramidConsumer('ssr');
      expect(hiz.isNearActive).toBe(false);
      expect(hiz.hiZNearTexture).toBeNull();
      expect(hiz.getVramBytes(1920, 1080)).toBe(computeExpectedHiZVramBytes(1920, 1080, 1));
      hiz.dispose();

      // 2. Demand gating on EnginePostPipeline
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const gpuStore = createDualTierStorageResources(true);
      const culler = new CohortIndirectCuller(gpuStore);
      const mockR = makeMockNodeBuilderRenderer(true, true);

      const post = new EnginePostPipeline(mockR, scene, camera, {
        quality: 'competitive-120hz',
        isWebGPU: true,
        enableSsr: false,
        indirectCuller: culler,
        activeIndirectInstances: HIZ_DEFAULT_MIN_INSTANCES - 1, // 127 < 128
      });

      expect(HIZ_DEFAULT_MIN_INSTANCES).toBe(128);
      expect(post.isHiZEnabled).toBe(false);
      expect(post.isHiZOcclusionActive).toBe(false);
      expect(post.getDebugPassNodes().hiZPyramid).toBeNull();
      expect((post.getDebugPassNodes().opaquePrePassNode as EngineOpaquePrePassNode).hiZPyramid).toBeNull();

      // Cross 128 threshold -> Hi-Z Far enabled
      expect(post.setHiZDemand({ activeIndirectInstances: 128 })).toBe(true);
      expect(post.isHiZEnabled).toBe(true);
      expect(post.isHiZOcclusionActive).toBe(true);
      expect(post.getDebugPassNodes().hiZPyramid).not.toBeNull();
      expect(post.getDebugPassNodes().hiZPyramid!.isNearActive).toBe(false);

      // Drop below 128 with no SSR -> disposes Hi-Z cleanly
      expect(post.setHiZDemand({ activeIndirectInstances: 64 })).toBe(true);
      expect(post.isHiZEnabled).toBe(false);
      expect(post.isHiZOcclusionActive).toBe(false);
      expect(post.getDebugPassNodes().hiZPyramid).toBeNull();

      // WebGL 2 and mobile-balanced never enable Hi-Z even above 128 instances
      const glPost = new EnginePostPipeline(makeMockNodeBuilderRenderer(false, true), scene, camera, {
        quality: 'high-60hz',
        isWebGPU: false,
        enableHiZOcclusion: true,
        activeIndirectInstances: 5000,
      });
      expect(glPost.isHiZEnabled).toBe(false);
      expect(glPost.getDebugPassNodes().hiZPyramid).toBeNull();
      glPost.dispose();

      const mobPost = new EnginePostPipeline(mockR, scene, camera, {
        quality: 'mobile-balanced',
        isWebGPU: true,
        enableHiZOcclusion: true,
        activeIndirectInstances: 5000,
      });
      expect(mobPost.isHiZEnabled).toBe(false);
      expect(mobPost.getDebugPassNodes().hiZPyramid).toBeNull();
      mobPost.dispose();

      post.dispose();
      culler.dispose();
      gpuStore.dispose();

      // 3. STATIC_OCCLUDER_LAYER on StaticArchitectureBuilder & StaticWorldChunkBuilder
      expect(STATIC_OCCLUDER_LAYER).toBe(1);
      const arch = new StaticArchitectureBuilder();
      const archMesh = arch.build(createDefaultStressArenaSpecs());
      expect(archMesh.layers.isEnabled(0)).toBe(true);
      expect(archMesh.layers.isEnabled(STATIC_OCCLUDER_LAYER)).toBe(true);
      arch.dispose();

      const worldBuilder = new StaticWorldChunkBuilder('high-60hz', null, true);
      const srcGroup = new THREE.Group();
      const boxGeom = new THREE.BoxGeometry(2, 2, 2);
      const wallMesh = new THREE.Mesh(
        boxGeom,
        new THREE.MeshStandardMaterial({ name: 'StaticWall' }),
      );
      wallMesh.name = 'StaticWallNode';
      const doorMesh = new THREE.Mesh(
        boxGeom,
        new THREE.MeshStandardMaterial({ name: 'DynamicDoorMat' }),
      );
      doorMesh.name = 'VaultDoorDynamic';
      srcGroup.add(wallMesh, doorMesh);

      const chunk = worldBuilder.buildChunk(srcGroup, {
        chunkId: 'hiz-layer-check',
        dynamicNodes: ['VaultDoorDynamic'],
      });
      expect(chunk.batches.length).toBe(1);
      expect(chunk.batches[0]!.layers.isEnabled(0)).toBe(true);
      expect(chunk.batches[0]!.layers.isEnabled(STATIC_OCCLUDER_LAYER)).toBe(true);

      const dynDoor = chunk.dynamicNodes.get('VaultDoorDynamic')!;
      expect(dynDoor).toBeDefined();
      dynDoor.traverse((o) => {
        expect(o.layers.isEnabled(0)).toBe(true);
        expect(o.layers.isEnabled(STATIC_OCCLUDER_LAYER)).toBe(false);
      });

      srcGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) {
          ((o as THREE.Mesh).material as THREE.Material).dispose();
        }
      });
      boxGeom.dispose();
      worldBuilder.dispose();
    });
  });
});
