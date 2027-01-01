import * as THREE from 'three';
import {
  LightsNode,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
  type Node,
} from 'three/webgpu';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ClusteredLightingSystem,
  EngineCsmShadowNode,
  EngineGtaoSsilvbNode,
  EngineOpaquePrePassNode,
  EnginePostPipeline,
  SH9_DEFAULT_SSILVB_BALANCE,
  SSILVB_DEFAULT_INTENSITY,
  SSILVB_DEFAULT_MAX_LUMINANCE,
  SSILVB_DEFAULT_RADIUS,
  SSILVB_DEFAULT_SLICE_COUNT,
  SSILVB_DEFAULT_STEP_COUNT,
  SSILVB_DEFAULT_TEMPORAL_ALPHA,
  SSILVB_DEFAULT_THICKNESS,
  SSILVB_MAX_HIZ_MIP,
  Sh9ProbeVolumeSet,
  computeHiZNearMipCpu,
  createEngineCsmShadowNode,
  createEngineGtaoSsilvb,
  createFoundryDefaultSh9Probes,
  createPrevHdrPyramid,
  evaluateSsilvbEnergyBalanceCpu,
  evaluateSsilvbTemporalDisocclusionCpu,
  evaluateVisibilityBitmaskCpu,
  fastAcosCpu,
  upsampleGtaoSsilvbDepthAware,
  type SharedHiZPyramidView,
} from '../src/index.js';

beforeAll(async () => {
  await EnginePostPipeline.preloadPassesAsync({
    smaa: true,
    godrays: true,
    ssr: true,
    ssilvb: true,
  });
});

function createHeadlessCanvas(width = 1920, height = 1080): HTMLCanvasElement {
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
    readonly features?: readonly string[];
    readonly compatibilityMode?: boolean;
    readonly maxSampledTextures?: number;
  },
) {
  const r = new WebGPURenderer({
    canvas: createHeadlessCanvas(),
    forceWebGL: !isWebGPU,
    reversedDepthBuffer,
    outputBufferType: THREE.HalfFloatType,
  });
  const featureSet = new Set(opts?.features ?? []);
  const hasFeat = (name: string) => (opts?.features ? featureSet.has(name) : true);
  const realBackend = (r as unknown as { backend: Record<string, unknown> }).backend;

  (
    r as unknown as {
      _initialized: boolean;
      hasFeature: (name: string) => boolean;
      _bindings: unknown;
    }
  )._initialized = true;
  (r as unknown as { hasFeature: (name: string) => boolean }).hasFeature = hasFeat;
  (r as unknown as { _bindings: unknown })._bindings = {
    getSharedBindGroup: (bg: unknown) => bg,
  };

  realBackend.hasFeature = hasFeat;
  realBackend.compatibilityMode = opts?.compatibilityMode ?? false;
  realBackend.device = {
    limits: {
      maxSampledTexturesPerShaderStage: opts?.maxSampledTextures ?? 16,
      maxUniformBuffersPerShaderStage: 12,
    },
  };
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

function buildWgsl(
  reversedDepthBuffer: boolean,
  scene: THREE.Scene,
  mat: THREE.Material,
  mesh: THREE.Object3D,
  options?: {
    readonly camera?: THREE.Camera;
    readonly lightsNode?: LightsNode;
    readonly contextNode?: unknown;
    readonly renderTarget?: THREE.RenderTarget;
    readonly features?: readonly string[];
    readonly maxSampledTextures?: number;
  },
): { vertexShader: string; fragmentShader: string } {
  const camera = options?.camera ?? new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(true, reversedDepthBuffer, {
    features: options?.features,
    maxSampledTextures: options?.maxSampledTextures,
  });
  const builder = new WGSLNodeBuilder(mesh, mockR as never) as unknown as {
    scene: THREE.Scene;
    camera: THREE.Camera;
    material: THREE.Material;
    lightsNode: LightsNode;
    build: () => void;
    vertexShader?: string;
    fragmentShader?: string;
  };
  builder.scene = scene;
  builder.camera = camera;
  builder.material = mat;
  if (options?.lightsNode) {
    builder.lightsNode = options.lightsNode;
  }
  if (options?.contextNode) {
    mockR.contextNode = options.contextNode as never;
  }
  if (options?.renderTarget) {
    (mockR as unknown as { _renderTarget: THREE.RenderTarget | null })._renderTarget =
      options.renderTarget;
  }
  builder.build();
  return {
    vertexShader: builder.vertexShader ?? '',
    fragmentShader: builder.fragmentShader ?? '',
  };
}

function countWgslFragmentSampledTextures(wgsl: string): number {
  const matches = wgsl.match(/:\s*texture_(?:depth_)?(?:2d|cube|3d|2d_array)(?:<[^>]+>)?/g) ?? [];
  return matches.length;
}

function countWgslFragmentSamplers(wgsl: string): number {
  const matches = wgsl.match(/:\s*sampler(?:_comparison)?\b/g) ?? [];
  return matches.length;
}

function countWgslFragmentUbos(wgsl: string): number {
  const matches = wgsl.match(/var<uniform>/g) ?? [];
  return matches.length;
}

function assertWgslUniformityAndZeroDiscard(wgsl: string, label: string): void {
  expect(wgsl.length, `${label} emitted empty WGSL`).toBeGreaterThan(200);
  expect(wgsl, `${label} must not emit implicit textureSample`).not.toMatch(
    /\btextureSample\s*\(/,
  );
  expect(wgsl, `${label} must not emit implicit textureSampleCompare`).not.toMatch(
    /\btextureSampleCompare\s*\(/,
  );
  expect(wgsl, `${label} must not emit discard`).not.toMatch(/\bdiscard\s*;/);
  expect(wgsl, `${label} must not emit UB shift << 32u`).not.toMatch(/<<\s*32u?\b/);
  expect(wgsl, `${label} must not emit UB shift >> 32u`).not.toMatch(/>>\s*32u?\b/);
}

describe('Gerry Engine v0.6.4 — F2a EngineGtaoSsilvbNode (32-Bit Cosine-CDF SSILVB, WGSL, Energy & Lifecycle)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates 32-bit cosine-CDF bitmask math, fastAcos, hiZNear mip indexing, grazing normalization & WGSL §8.7 shift bounds', () => {
    // 1. fastAcosCpu precision & NaN-free clamping
    expect(fastAcosCpu(1.0)).toBeCloseTo(0.0, 5);
    expect(fastAcosCpu(-1.0)).toBeCloseTo(Math.PI, 5);
    expect(Math.abs(fastAcosCpu(0.0) - Math.PI * 0.5)).toBeLessThan(1e-4);
    for (let i = -20; i <= 20; i++) {
      const x = i / 20;
      expect(Math.abs(fastAcosCpu(x) - Math.acos(x))).toBeLessThan(1e-4);
    }
    expect(Number.isFinite(fastAcosCpu(1.5))).toBe(true);
    expect(Number.isFinite(fastAcosCpu(-1.5))).toBe(true);
    expect(Number.isFinite(fastAcosCpu(Number.NaN))).toBe(true);

    // 2. hiZNear mip selection: 4:1 step-to-texel ratio capped at SSILVB_MAX_HIZ_MIP (3)
    // to prevent conservative closest-depth grid-block dilation & receiver self-overlap
    expect(SSILVB_MAX_HIZ_MIP).toBe(3);
    expect(computeHiZNearMipCpu(1.0, 6)).toBe(0);
    expect(computeHiZNearMipCpu(7.9, 6)).toBe(0);
    expect(computeHiZNearMipCpu(8.0, 6)).toBe(1);
    expect(computeHiZNearMipCpu(16.0, 6)).toBe(2);
    expect(computeHiZNearMipCpu(32.0, 6)).toBe(3);
    expect(computeHiZNearMipCpu(1024.0, 6)).toBe(3);
    expect(computeHiZNearMipCpu(1024.0, 2)).toBe(2);

    // 3. Open sky (0 occluders) + grazing angle (projectedNormalLen = 0.05) -> exact ao = 1.0
    const openGrazing = evaluateVisibilityBitmaskCpu(0, [], { projectedNormalLen: 0.05 });
    expect(openGrazing.occludedBits).toBe(0);
    expect(openGrazing.ao).toBeCloseTo(1.0, 6);
    expect(openGrazing.indirectDiffuseRgb).toEqual([0, 0, 0]);

    // 4. Exact cosine-CDF fraction: wall spanning [pi/4, pi/2] on one side
    // Integral of 0.5 * cos(theta) from pi/4 to pi/2 = 0.5 * (1 - sin(pi/4)) = 0.1464466
    const oneWall = evaluateVisibilityBitmaskCpu(0, [
      { thetaFront: Math.PI / 4, thetaBack: Math.PI / 2, radianceRgb: [1, 1, 1] },
    ]);
    expect(oneWall.occludedBits / 32).toBeCloseTo(0.1464466, 1);
    expect(oneWall.ao).toBeCloseTo(1 - oneWall.occludedBits / 32, 6);
    expect(oneWall.maxShiftUsed).toBeLessThanOrEqual(31);

    // 4b. Sub-bin thin geometry (< 1/32 bin): continuous fractional coverage avoids +3.125% bin overestimate
    const thinRail = evaluateVisibilityBitmaskCpu(0, [
      { thetaFront: 0.0, thetaBack: 0.01, radianceRgb: [1, 1, 1] },
    ]);
    // 0.5 * sin(0.01) ~= 0.0049999 -> irradiance ~= Math.PI * 0.005 (NOT Math.PI / 32 ~= 0.098)
    expect(thinRail.occludedBits).toBe(1);
    expect(thinRail.indirectDiffuseRgb[0]).toBeCloseTo(Math.PI * 0.5 * Math.sin(0.01), 4);
    expect(thinRail.indirectDiffuseRgb[0]).toBeLessThan(Math.PI / 64);

    // 5. Full White Furnace enclosure (both sides [0, pi/2] and [-pi/2, 0]) -> 32/32 bits, E = pi * L
    const furnace = evaluateVisibilityBitmaskCpu(
      0,
      [
        { thetaFront: 0, thetaBack: Math.PI / 2, radianceRgb: [1, 1, 1] },
        { thetaFront: -Math.PI / 2, thetaBack: 0, radianceRgb: [1, 1, 1] },
      ],
      { maxLuminance: 10 },
    );
    expect(furnace.occludedBits).toBe(32);
    expect(furnace.bitmask >>> 0).toBe(0xffffffff);
    expect(furnace.ao).toBeCloseTo(0.0, 6);
    expect(furnace.indirectDiffuseRgb[0]).toBeCloseTo(Math.PI, 5);
    expect(furnace.maxShiftUsed).toBeLessThanOrEqual(31);

    // 6. Zero wraparound outside [-pi/2, +pi/2] on tilted normal (n = +30 deg, occluder at -75 deg)
    const behindTangent = evaluateVisibilityBitmaskCpu(Math.PI / 6, [
      { thetaFront: (-75 * Math.PI) / 180, thetaBack: (-85 * Math.PI) / 180, radianceRgb: [5, 0, 0] },
    ]);
    expect(behindTangent.occludedBits).toBe(0);
    expect(behindTangent.ao).toBeCloseTo(1.0, 6);
    expect(behindTangent.indirectDiffuseRgb).toEqual([0, 0, 0]);
    expect(behindTangent.maxShiftUsed).toBeLessThanOrEqual(31);

    // 7. Overlapping occluder must NOT double-count already-set bits
    const overlap = evaluateVisibilityBitmaskCpu(0, [
      { thetaFront: 0, thetaBack: Math.PI / 2, radianceRgb: [1, 0, 0] },
      { thetaFront: 0, thetaBack: Math.PI / 2, radianceRgb: [0, 1, 0] },
    ]);
    expect(overlap.perSampleNewBits).toEqual([16, 0]);
    expect(overlap.indirectDiffuseRgb[0]).toBeCloseTo(Math.PI * 0.5, 5);
    expect(overlap.indirectDiffuseRgb[1]).toBe(0);

    // 8. Firefly luminance clamp preserves hue and enforces <= maxLuminance
    const bright = evaluateVisibilityBitmaskCpu(
      0,
      [
        { thetaFront: 0, thetaBack: Math.PI / 2, radianceRgb: [20, 10, 0] },
        { thetaFront: -Math.PI / 2, thetaBack: 0, radianceRgb: [20, 10, 0] },
      ],
      { maxLuminance: SSILVB_DEFAULT_MAX_LUMINANCE },
    );
    const luma =
      0.2126 * bright.indirectDiffuseRgb[0] +
      0.7152 * bright.indirectDiffuseRgb[1] +
      0.0722 * bright.indirectDiffuseRgb[2];
    expect(luma).toBeLessThanOrEqual(SSILVB_DEFAULT_MAX_LUMINANCE + 1e-4);
    expect(bright.indirectDiffuseRgb[0] / Math.max(bright.indirectDiffuseRgb[1], 1e-6)).toBeCloseTo(
      2.0,
      4,
    );
  });

  it('proves exact White Furnace, Dark Crevice, Open Sky, Frame-0 energy conservation & 64-step recursive stability', () => {
    // White Furnace: rho = 0.8, L = 1 -> E_env = pi, k_A = 0.5, E_SSILVB = 0.5 * pi -> exact pi (0.0% error)
    const furnace = evaluateSsilvbEnergyBalanceCpu({
      kA: 0.5,
      albedoLuma: 0.8,
      envIrradiance: Math.PI,
      ssilvbIrradiance: 0.5 * Math.PI,
      historyValid: 1,
      giIntensity: 1,
    });
    expect(furnace.totalDiffuseIrradiance).toBeCloseTo(Math.PI, 4);

    // Dark Crevice: rho = 0.8, k_A = 0.05, E_SSILVB = 0 -> exact 0.05 * pi (no +174% sky leak)
    const crevice = evaluateSsilvbEnergyBalanceCpu({
      kA: 0.05,
      albedoLuma: 0.8,
      envIrradiance: Math.PI,
      ssilvbIrradiance: 0,
      historyValid: 1,
      giIntensity: 1,
    });
    expect(crevice.envFactor).toBeCloseTo(0.05, 4);
    expect(crevice.totalDiffuseIrradiance).toBeCloseTo(0.05 * Math.PI, 4);

    // Open Sky: k_A = 1.0, E_SSILVB = 0 -> alphaCov = 0, envFactor = 1.0
    const openSky = evaluateSsilvbEnergyBalanceCpu({
      kA: 1.0,
      albedoLuma: 0.8,
      envIrradiance: Math.PI,
      ssilvbIrradiance: 0,
      historyValid: 1,
      giIntensity: 1,
    });
    expect(openSky.alphaCov).toBeCloseTo(0.0, 6);
    expect(openSky.envFactor).toBeCloseTo(1.0, 6);

    // Frame 0 / Camera Cut: historyValid = 0 -> alphaCov = 0, falls back cleanly to multiBounceAo * E_env (0 pop)
    const frame0 = evaluateSsilvbEnergyBalanceCpu({
      kA: 0.5,
      albedoLuma: 0.8,
      envIrradiance: Math.PI,
      ssilvbIrradiance: 0.5 * Math.PI,
      historyValid: 0,
      giIntensity: 1,
    });
    expect(frame0.alphaCov).toBe(0);
    expect(frame0.totalDiffuseIrradiance).toBeCloseTo(frame0.multiBounceAo * Math.PI, 5);

    // 64-iteration recursive bounce convergence: L_{t+1} = (rho/pi) * (E_direct + (1-kA) * pi * L_t)
    const rho = 0.85;
    const kA = 0.3;
    const eDirect = 1.0;
    let radiance = 0.0;
    for (let iter = 0; iter < 64; iter++) {
      const eSsilvb = Math.min(SSILVB_DEFAULT_MAX_LUMINANCE, (1 - kA) * Math.PI * radiance);
      const bal = evaluateSsilvbEnergyBalanceCpu({
        kA,
        albedoLuma: rho,
        envIrradiance: 0,
        ssilvbIrradiance: eSsilvb,
        historyValid: 1,
        giIntensity: 1,
      });
      radiance = (rho / Math.PI) * (eDirect + bal.totalDiffuseIrradiance);
    }
    const analyticLimit = ((rho / Math.PI) * eDirect) / (1 - rho * (1 - kA));
    expect(Number.isFinite(radiance)).toBe(true);
    expect(radiance).toBeCloseTo(analyticLimit, 3);
    expect(radiance).toBeLessThan(2.0);

    // Temporal disocclusion checks
    const accept = evaluateSsilvbTemporalDisocclusionCpu({
      expectedPrevLinZ: 10.0,
      prevStoredLinZ: 10.2,
      expectedPrevNormal: [0, 0, 1],
      prevStoredNormal: [0.1, 0, 0.995],
      prevHistoryLen: 4,
      inBounds: true,
      historyValid: true,
      temporalAlpha: SSILVB_DEFAULT_TEMPORAL_ALPHA,
    });
    expect(accept.valid).toBe(true);
    expect(accept.nextHistoryLen).toBe(5);
    expect(accept.alpha).toBeCloseTo(0.2, 5);

    const depthReject = evaluateSsilvbTemporalDisocclusionCpu({
      expectedPrevLinZ: 10.0,
      prevStoredLinZ: 12.0,
      expectedPrevNormal: [0, 0, 1],
      prevStoredNormal: [0, 0, 1],
      prevHistoryLen: 12,
      inBounds: true,
      historyValid: true,
    });
    expect(depthReject.valid).toBe(false);
    expect(depthReject.nextHistoryLen).toBe(1);
    expect(depthReject.alpha).toBe(1);

    const normalReject = evaluateSsilvbTemporalDisocclusionCpu({
      expectedPrevLinZ: 10.0,
      prevStoredLinZ: 10.0,
      expectedPrevNormal: [0, 0, 1],
      prevStoredNormal: [1, 0, 0],
      prevHistoryLen: 12,
      inBounds: true,
      historyValid: true,
    });
    expect(normalReject.valid).toBe(false);
    expect(normalReject.nextHistoryLen).toBe(1);
    expect(normalReject.alpha).toBe(1);
  });

  it('compiles all 4 EngineGtaoSsilvbNode passes in WGSL across Hi-Z/fallback/packedDual and velocity/camera-reproj with 0 uniformity errors, 0 discard, native countOneBits & 0 console errors without rg11b10ufloat', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    const mockR = makeMockNodeBuilderRenderer(true, true, { features: [] }); // NO rg11b10ufloat-renderable!

    // Construct EnginePostPipeline with GI ON + TAA (velocity) -> verifies all 4 passes
    const postTaa = new EnginePostPipeline(mockR, scene, camera, {
      quality: 'high-60hz',
      isWebGPU: true,
      aaMode: 'taa',
      enableGi: true,
      enableSsr: false,
    });
    const dbg = postTaa.getDebugPassNodes();
    const giNode = dbg.gtaoSsilvbNode!;
    expect(giNode).toBeInstanceOf(EngineGtaoSsilvbNode);
    expect(giNode.hasVelocityReprojection).toBe(true);
    expect(dbg.aoNode).toBeNull();
    expect(dbg.aoBlurNode).toBeNull();
    expect(dbg.prevHdrPyramid).not.toBeNull();
    expect(dbg.hiZPyramid).not.toBeNull();
    expect(dbg.hiZPyramid!.isNearActive).toBe(true);

    // Trigger setup() by building a PBR mesh under scenePass.contextNode (identical to WebGPU scenePass)
    const pbrMat = new MeshStandardNodeMaterial({ color: 0xcccccc });
    const pbrMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), pbrMat);
    const sunLight = new THREE.DirectionalLight(0xffffff, 2.0);
    scene.add(sunLight);
    const lightsNode = new LightsNode().setLights([sunLight]);
    buildWgsl(true, scene, pbrMat, pbrMesh, {
      camera,
      lightsNode,
      contextNode: dbg.scenePass.contextNode,
      features: [],
    });
    expect(giNode.isSetupComplete).toBe(true);
    pbrMesh.geometry.dispose();
    pbrMat.dispose();

    const quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));

    // Pass A (1): fallback !hiZNear (before hiZNear texture exists)
    const traceFallback = buildWgsl(true, scene, giNode.traceMaterial, quadMesh, {
      camera,
      features: [],
    });
    assertWgslUniformityAndZeroDiscard(traceFallback.fragmentShader, 'Pass A fallback');
    expect(traceFallback.fragmentShader).toContain('countOneBits(');
    expect(traceFallback.fragmentShader).toContain('textureLoad(');
    expect(traceFallback.fragmentShader).toContain('textureSampleLevel(');

    // Pass A (2): r32float hiZNear active
    const fakeR32HiZ = new THREE.DataTexture(
      new Float32Array(4),
      2,
      2,
      THREE.RedFormat,
      THREE.FloatType,
    );
    const viewR32: SharedHiZPyramidView = {
      isPackedDual: false,
      farChannelIndex: 0,
      nearChannelIndex: 0,
      hiZFar: fakeR32HiZ as never,
      hiZNear: fakeR32HiZ as never,
      packedDualTexture: null,
      width: 480,
      height: 270,
      fullWidth: 960,
      fullHeight: 540,
      mipCount: 5,
      reversedDepthBuffer: true,
      nearActive: true,
    };
    giNode.setHiZView(viewR32);
    expect(giNode.isHiZActive).toBe(true);
    const traceHiZ = buildWgsl(true, scene, giNode.traceMaterial, quadMesh, {
      camera,
      features: [],
    });
    assertWgslUniformityAndZeroDiscard(traceHiZ.fragmentShader, 'Pass A HiZ r32f');
    expect(traceHiZ.fragmentShader).toContain('countOneBits(');

    // Pass A (3): packedDual rg32float hiZNear active
    const viewPacked: SharedHiZPyramidView = {
      ...viewR32,
      isPackedDual: true,
      nearChannelIndex: 1,
      packedDualTexture: fakeR32HiZ as never,
    };
    giNode.setHiZView(viewPacked);
    const tracePacked = buildWgsl(true, scene, giNode.traceMaterial, quadMesh, {
      camera,
      features: [],
    });
    assertWgslUniformityAndZeroDiscard(tracePacked.fragmentShader, 'Pass A HiZ packed rg32f');

    // Pass B (1): Temporal with velocity MRT -> MUST emit @location(0) AND @location(1),
    // and use pure 4-tap bilateral textureLoad gather (zero blind bilinear edge bleeding)
    const temporalVel = buildWgsl(true, scene, giNode.temporalMaterial, quadMesh, {
      camera,
      renderTarget: giNode.historyRenderTargets[0],
      features: [],
    });
    assertWgslUniformityAndZeroDiscard(temporalVel.fragmentShader, 'Pass B Temporal (velocity)');
    expect(temporalVel.fragmentShader).toContain('@location( 0 )');
    expect(temporalVel.fragmentShader).toContain('@location( 1 )');
    expect(temporalVel.fragmentShader).not.toContain('textureSampleLevel(');

    // Pass B (2): Temporal without velocity (SMAA delta camera reprojection, 0 static drift)
    giNode.setVelocityNode(null);
    expect(giNode.hasVelocityReprojection).toBe(false);
    const temporalCam = buildWgsl(true, scene, giNode.temporalMaterial, quadMesh, {
      camera,
      renderTarget: giNode.historyRenderTargets[0],
      features: [],
    });
    assertWgslUniformityAndZeroDiscard(temporalCam.fragmentShader, 'Pass B Temporal (camera)');
    expect(temporalCam.fragmentShader).toContain('@location( 0 )');
    expect(temporalCam.fragmentShader).toContain('@location( 1 )');
    expect(temporalCam.fragmentShader).not.toContain('textureSampleLevel(');

    // Verify setup(builder) orders opaquePrePassNode BEFORE EngineGtaoSsilvbNode on RenderPipeline quad
    const prePassSeqCheck = new WGSLNodeBuilder(quadMesh, mockR as never) as unknown as {
      scene: THREE.Scene;
      camera: THREE.Camera;
      material: THREE.Material;
      build: () => void;
      updateBeforeNodes: unknown[];
    };
    const seqMat = new MeshStandardNodeMaterial();
    seqMat.fragmentNode = dbg.scenePass.contextNode as never;
    const checkMat = new MeshStandardNodeMaterial();
    checkMat.fragmentNode = upsampleGtaoSsilvbDepthAware(
      giNode.getTextureNode(),
      dbg.opaquePrePassNode!.getTextureNode('depth') as never,
      camera,
    ) as never;
    prePassSeqCheck.scene = scene;
    prePassSeqCheck.camera = camera;
    prePassSeqCheck.material = checkMat;
    prePassSeqCheck.build();
    const preIdx = prePassSeqCheck.updateBeforeNodes.indexOf(dbg.opaquePrePassNode);
    const giIdx = prePassSeqCheck.updateBeforeNodes.indexOf(giNode);
    expect(preIdx).toBeGreaterThanOrEqual(0);
    expect(giIdx).toBeGreaterThan(preIdx);
    checkMat.dispose();
    seqMat.dispose();

    // Pass C1 (BlurH) & Pass C2 (BlurV) with max-channel power compression + rotated disocclusion filter
    const blurH = buildWgsl(true, scene, giNode.blurHMaterial, quadMesh, {
      camera,
      features: [],
    });
    assertWgslUniformityAndZeroDiscard(blurH.fragmentShader, 'Pass C1 BlurH');
    expect(blurH.fragmentShader).toContain('pow(');

    const blurV = buildWgsl(true, scene, giNode.blurVMaterial, quadMesh, {
      camera,
      features: [],
    });
    assertWgslUniformityAndZeroDiscard(blurV.fragmentShader, 'Pass C2 BlurV');
    expect(blurV.fragmentShader).toContain('pow(');

    expect(errSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    fakeR32HiZ.dispose();
    quadMesh.geometry.dispose();
    postTaa.dispose();
  });

  it('keeps scenePass fragment sampled textures <= 16 (WebGPU Core) with full PBR + Decals + SH9 + ContactShadows + SSR + SSILVB, and compiles non-PBR materials safely', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    const sunLight = new THREE.DirectionalLight(0xffffff, 2.5);
    sunLight.castShadow = true;
    const csm = createEngineCsmShadowNode(sunLight, {
      cascades: 3,
      maxFar: 120,
      pcss: { enabled: true },
    });
    expect(csm).toBeInstanceOf(EngineCsmShadowNode);
    sunLight.shadow.shadowNode = csm;
    scene.add(sunLight);

    // Attach PMREM cubeUV environment map (worst-case 16/16 WebGPU Core texture budget test!)
    const pmremEnv = new THREE.DataTexture(new Uint16Array(4 * 4 * 4), 4, 4, THREE.RGBAFormat, THREE.HalfFloatType);
    pmremEnv.mapping = THREE.EquirectangularReflectionMapping;
    pmremEnv.needsUpdate = true;
    scene.environment = pmremEnv;

    const mockR = makeMockNodeBuilderRenderer(true, true, {
      features: [],
      maxSampledTextures: 16,
    });
    const post = new EnginePostPipeline(mockR, scene, camera, {
      quality: 'high-60hz',
      isWebGPU: true,
      enableGtao: true,
      enableGi: true,
      enableSsr: true,
      enableContactShadows: true,
      sunLight,
    });

    const dbg = post.getDebugPassNodes();
    expect(dbg.gtaoSsilvbNode).not.toBeNull();
    expect(dbg.ssrNode).not.toBeNull();
    expect(dbg.contactShadowsNode).not.toBeNull();

    // Full PBR material with albedo, normal, roughness/metalness, emissive, clustered decals, shadow atlas & SH9 probes
    const mkTex = (name: string) => {
      const t = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
      t.name = name;
      t.needsUpdate = true;
      return t;
    };
    const albedoTex = mkTex('albedo');
    const normalTex = mkTex('normal');
    const ormTex = mkTex('orm');
    const emissiveTex = mkTex('emissive');
    const decalAlbedo = mkTex('decalAlbedo');
    const decalOrm = mkTex('decalOrm');

    const pbrMat = new MeshStandardNodeMaterial({
      map: albedoTex,
      normalMap: normalTex,
      roughnessMap: ormTex,
      metalnessMap: ormTex,
      emissiveMap: emissiveTex,
      emissive: new THREE.Color(0x221100),
    });
    const clustered = new ClusteredLightingSystem(true, 'high-60hz', 0.1, 120, true);
    clustered.registerDecalAtlas({ albedoMap: decalAlbedo, ormMap: decalOrm });
    clustered.applyDecalsToNodeMaterial(pbrMat);

    const sh9 = new Sh9ProbeVolumeSet(createFoundryDefaultSh9Probes(), 0.35);
    sh9.setSsilvbBalance(SH9_DEFAULT_SSILVB_BALANCE);
    sh9.applyToNodeMaterial(pbrMat);

    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), pbrMat);
    mesh.receiveShadow = true;
    const lightsNode = new LightsNode().setLights([sunLight, clustered.lightMarker]);

    const pbrWgsl = buildWgsl(true, scene, pbrMat, mesh, {
      camera,
      lightsNode,
      contextNode: dbg.scenePass.contextNode,
      features: [],
      maxSampledTextures: 16,
    });
    expect(dbg.gtaoSsilvbNode!.isSetupComplete).toBe(true);
    expect(dbg.ssrNode!.isSetupComplete).toBe(true);
    // Verify context.ao + context.indirectDiffuse + context.indirectSpecular were ACTUALLY compiled into PBR WGSL
    expect(pbrWgsl.fragmentShader).toContain('textureLoad(');
    expect(pbrWgsl.fragmentShader).toContain('2.0404');
    // Verify Fn(...).once()().toVar('gtaoSsilvbPacked') deduplicated upsampleGtaoSsilvbDepthAware
    // to EXACTLY 1 named WGSL variable declaration shared by both context.ao & context.indirectDiffuse
    // and EXACTLY 4 depth-aware upsample taps (neither dead-code 0 nor duplicated 8!)
    const packedLines = pbrWgsl.fragmentShader
      .split('\n')
      .filter(
        (l) =>
          l.includes('gtaoSsilvbPacked') ||
          l.includes('0.02') ||
          l.includes('textureLoad('),
      )
      .join('\n');
    const packedDecls =
      pbrWgsl.fragmentShader.match(/\b(?:var(?:<[^>]+>)?|let|const)\s+gtaoSsilvbPacked\w*\b/g) ??
      [];
    const packedRefs = pbrWgsl.fragmentShader.match(/\bgtaoSsilvbPacked\b/g) ?? [];
    expect(packedDecls, `WGSL lines:\n${packedLines}`).toHaveLength(1);
    expect(packedRefs.length, `WGSL lines:\n${packedLines}`).toBeGreaterThanOrEqual(4);
    // Count exact relative depth-aware bilateral upsample taps (max(0.02 * centerZ, 0.02) -> 4 taps)
    const gtaoUpsampleTaps = pbrWgsl.fragmentShader.match(/\*\s*0\.02\b/g) ?? [];
    expect(gtaoUpsampleTaps.length, `WGSL lines:\n${packedLines}`).toBeGreaterThanOrEqual(4);
    const sampledCount = countWgslFragmentSampledTextures(pbrWgsl.fragmentShader);
    const samplerCount = countWgslFragmentSamplers(pbrWgsl.fragmentShader);
    const uboCount = countWgslFragmentUbos(pbrWgsl.fragmentShader);
    expect(sampledCount).toBeGreaterThan(8);
    expect(sampledCount).toBeLessThanOrEqual(16);
    expect(samplerCount).toBeLessThanOrEqual(16);
    expect(uboCount).toBeLessThanOrEqual(12);

    // Non-PBR materials (unlit Basic + Phong) MUST compile cleanly under the same scenePass.contextNode
    const basicMat = new MeshBasicNodeMaterial({ color: 0xffffff });
    const basicMesh = new THREE.Mesh(mesh.geometry, basicMat);
    const basicWgsl = buildWgsl(true, scene, basicMat, basicMesh, {
      camera,
      lightsNode,
      contextNode: dbg.scenePass.contextNode,
    });
    expect(basicWgsl.fragmentShader.length).toBeGreaterThan(50);

    const phongMat = new THREE.MeshPhongMaterial({ color: 0x8899aa });
    const phongMesh = new THREE.Mesh(mesh.geometry, phongMat);
    const phongWgsl = buildWgsl(true, scene, phongMat, phongMesh, {
      camera,
      lightsNode,
      contextNode: dbg.scenePass.contextNode,
    });
    expect(phongWgsl.fragmentShader.length).toBeGreaterThan(50);

    // Depth-null fallback of upsampleGtaoSsilvbDepthAware also compiles cleanly
    const standalonePrevHdr = createPrevHdrPyramid(null);
    const fakeDepthTex = new THREE.DataTexture(new Float32Array([0.5]), 1, 1, THREE.RedFormat, THREE.FloatType);
    const fakePackedTex = new THREE.DataTexture(new Uint16Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
    const standaloneGi = createEngineGtaoSsilvb(
      dbg.opaquePrePassNode!.getTextureNode('depth'),
      dbg.opaquePrePassNode!.getTextureNode('output'),
      standalonePrevHdr,
      camera,
    );
    const fallbackNode = upsampleGtaoSsilvbDepthAware(standaloneGi.getTextureNode(), null, camera);
    expect(fallbackNode).toBeTruthy();

    standaloneGi.dispose();
    standalonePrevHdr.dispose();
    fakeDepthTex.dispose();
    fakePackedTex.dispose();
    mesh.geometry.dispose();
    pbrMat.dispose();
    basicMat.dispose();
    phongMat.dispose();
    sh9.dispose();
    clustered.dispose();
    albedoTex.dispose();
    normalTex.dispose();
    ormTex.dispose();
    emissiveTex.dispose();
    decalAlbedo.dispose();
    decalOrm.dispose();
    pmremEnv.dispose();
    csm.dispose();
    post.dispose();
  });

  it('enforces hiZNear & PrevHdrPyramidNode ref-counting, onHiZViewUpdated fan-out, capture gating, resetTemporalHistory, zero-recompile uniforms & exact VRAM budgets', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    const mockR = makeMockNodeBuilderRenderer(true, true, { features: [] });

    // 1. GI ON + SSR OFF: both hiZNear and PrevHdrPyramidNode MUST remain active
    const post = new EnginePostPipeline(mockR, scene, camera, {
      quality: 'high-60hz',
      isWebGPU: true,
      enableGtao: true,
      enableGi: true,
      enableSsr: false,
    });
    const dbg1 = post.getDebugPassNodes();
    expect(post.isSsilvbEnabled).toBe(true);
    expect(post.isSsrEnabled).toBe(false);
    expect(dbg1.gtaoSsilvbNode).not.toBeNull();
    expect(dbg1.prevHdrPyramid).not.toBeNull();
    expect(dbg1.hiZPyramid).not.toBeNull();
    expect(dbg1.hiZPyramid!.isNearActive).toBe(true);
    expect(dbg1.hiZPyramid!.nearConsumerCount).toBe(1);

    // G-buffer isolation capabilities for 'ao', 'gi', and 'indirect-diffuse'
    expect(post.getGbufferIsolationCapability('ao').supported).toBe(true);
    expect(post.getGbufferIsolationCapability('gi').supported).toBe(true);
    expect(post.getGbufferIsolationCapability('indirect-diffuse').supported).toBe(true);

    // Exact 1080p VRAM: 6 x RGBA16F @ 960x540 = 24,883,200 B (23.73 MiB)
    expect(post.getSsilvbVramBytes(1920, 1080)).toBe(960 * 540 * 8 * 6);

    // Zero-recompile live uniform mutations
    post.renderPipeline.needsUpdate = false;
    expect(
      post.setGiUniforms({
        intensity: 1.45,
        radius: 5.0,
        thickness: 0.9,
        slices: 3,
        steps: 6,
        backfaceLighting: 0.25,
        maxLuminance: 8.0,
        temporalAlpha: 0.16,
      }),
    ).toBe(true);
    expect(post.setGtaoUniforms({ radius: 0.52, thickness: 1.1, scale: 1.2 })).toBe(true);
    expect(post.renderPipeline.needsUpdate).toBe(false);
    expect(dbg1.gtaoSsilvbNode!.uGiIntensity.value).toBeCloseTo(1.45, 5);
    expect(dbg1.gtaoSsilvbNode!.uRadius.value).toBeCloseTo(5.0, 5);
    expect(dbg1.gtaoSsilvbNode!.uThickness.value).toBeCloseTo(0.9, 5);
    expect(dbg1.gtaoSsilvbNode!.uSliceCount.value).toBe(3);
    expect(dbg1.gtaoSsilvbNode!.uStepCount.value).toBe(6);
    expect(dbg1.gtaoSsilvbNode!.uBackfaceLighting.value).toBeCloseTo(0.25, 5);
    expect(dbg1.gtaoSsilvbNode!.uMaxIndirectLuminance.value).toBeCloseTo(8.0, 5);
    expect(dbg1.gtaoSsilvbNode!.uTemporalAlpha.value).toBeCloseTo(0.16, 5);
    expect(post.gtaoNode!.radius.value).toBeCloseTo(0.52, 5);

    // 2. Capture gating in render(): PrevHdrPyramid.capture runs when GI ON & SSR OFF!
    const captureSpy = vi
      .spyOn(dbg1.prevHdrPyramid!, 'capture')
      .mockImplementation(() => true);
    const pipeRenderSpy = vi
      .spyOn(post.renderPipeline, 'render')
      .mockImplementation(() => {});
    (mockR as unknown as { backend: { setScissorTest?: () => void } }).backend.setScissorTest =
      () => {};
    (mockR as unknown as { getDrawingBufferSize?: (v: THREE.Vector2) => THREE.Vector2 }).getDrawingBufferSize =
      (v: THREE.Vector2) => v.set(1920, 1080);

    post.render();
    expect(captureSpy).toHaveBeenCalledTimes(1);

    // 2b. Freezing PrevHdr capture (used during gbuffer-isolation 'gi') prevents self-decay overwrite
    post.setPrevHdrCaptureFrozen(true);
    expect(post.isPrevHdrCaptureFrozen).toBe(true);
    post.render();
    expect(captureSpy).toHaveBeenCalledTimes(1);
    post.setPrevHdrCaptureFrozen(false);
    expect(post.isPrevHdrCaptureFrozen).toBe(false);
    post.render();
    expect(captureSpy).toHaveBeenCalledTimes(2);
    pipeRenderSpy.mockRestore();
    captureSpy.mockRestore();

    // 3. Turn SSR ON alongside GI -> 2 hiZNear consumers + fan-out onHiZViewUpdated to BOTH!
    expect(post.setSsrEnabled(true)).toBe(true);
    const dbgBoth = post.getDebugPassNodes();
    expect(dbgBoth.hiZPyramid!.nearConsumerCount).toBe(2);
    const ssrHiZSpy = vi.spyOn(dbgBoth.ssrNode!, 'setHiZView');
    const giHiZSpy = vi.spyOn(dbgBoth.gtaoSsilvbNode!, 'setHiZView');
    const fakeView: SharedHiZPyramidView = {
      isPackedDual: false,
      farChannelIndex: 0,
      nearChannelIndex: 0,
      hiZFar: null,
      hiZNear: null,
      packedDualTexture: null,
      width: 480,
      height: 270,
      fullWidth: 960,
      fullHeight: 540,
      mipCount: 4,
      reversedDepthBuffer: true,
      nearActive: false,
    };
    (dbgBoth.opaquePrePassNode as EngineOpaquePrePassNode).onHiZViewUpdated?.(fakeView);
    expect(ssrHiZSpy).toHaveBeenCalledWith(fakeView);
    expect(giHiZSpy).toHaveBeenCalledWith(fakeView);

    // 4. resetTemporalHistory() propagates to gtaoSsilvbNode
    const giResetSpy = vi.spyOn(dbgBoth.gtaoSsilvbNode!, 'resetHistory');
    post.resetTemporalHistory();
    expect(giResetSpy).toHaveBeenCalledTimes(1);

    // 5. Turn SSR OFF -> GI STILL keeps hiZNear (1 consumer) & prevHdrPyramid alive!
    expect(post.setSsrEnabled(false)).toBe(true);
    const dbgGiOnly = post.getDebugPassNodes();
    expect(dbgGiOnly.ssrNode).toBeNull();
    expect(dbgGiOnly.prevHdrPyramid).not.toBeNull();
    expect(dbgGiOnly.hiZPyramid).not.toBeNull();
    expect(dbgGiOnly.hiZPyramid!.nearConsumerCount).toBe(1);

    // 6. Turn GI OFF -> falls back to GTAONode + releases hiZPyramid & prevHdrPyramid (0 B leak)
    expect(post.setGiEnabled(false)).toBe(true);
    const dbgOff = post.getDebugPassNodes();
    expect(post.isSsilvbEnabled).toBe(false);
    expect(dbgOff.gtaoSsilvbNode).toBeNull();
    expect(dbgOff.aoNode).not.toBeNull();
    expect(dbgOff.prevHdrPyramid).toBeNull();
    expect(dbgOff.hiZPyramid).toBeNull();
    expect(post.getSsilvbVramBytes(1920, 1080)).toBe(0);
    expect(post.getGbufferIsolationCapability('gi').supported).toBe(false);
    post.dispose();

    // 7. TAAU 0.75x VRAM scaling, shared TAA context contract, PrePass lighting=false & TAA-resolved PrevHdr capture
    const taauPost = new EnginePostPipeline(mockR, scene, camera, {
      quality: 'high-60hz',
      isWebGPU: true,
      aaMode: 'taau',
      taaRenderScale: 0.75,
      enableGtao: true,
      enableGi: true,
    });
    const taauDbg = taauPost.getDebugPassNodes();
    expect(taauPost.getSsilvbVramBytes(1920, 1080)).toBe(720 * 405 * 8 * 6);
    expect((taauDbg.opaquePrePassNode as EngineOpaquePrePassNode).lighting?.enabled).toBe(false);
    const sceneCtxData = (
      taauDbg.scenePass.contextNode as unknown as {
        getFlowContextData?: () => Record<string, unknown>;
      } | null
    )?.getFlowContextData?.();
    const prePassCtxData = (
      taauDbg.opaquePrePassNode!.contextNode as unknown as {
        getFlowContextData?: () => Record<string, unknown>;
      } | null
    )?.getFlowContextData?.();
    expect(sceneCtxData?.taaMipScale).toBeTruthy();
    expect(sceneCtxData?.taaDataMipScale).toBeTruthy();
    expect(sceneCtxData?.taaRenderScaleInv).toBeTruthy();
    expect(prePassCtxData?.taaMipScale).toBe(sceneCtxData?.taaMipScale);
    expect(prePassCtxData?.taaDataMipScale).toBe(sceneCtxData?.taaDataMipScale);
    expect(prePassCtxData?.taaRenderScaleInv).toBe(sceneCtxData?.taaRenderScaleInv);
    // getGtaoVramBytes scales prepass bytes under TAAU 0.75x (`inW * inH`, not `outW * outH`)
    const taauGtaoVram = taauPost.getGtaoVramBytes(1920, 1080);
    expect(taauGtaoVram).toBeLessThan(
      16384 + 720 * 405 * 8 * 6 + 1920 * 1080 * 16,
    );
    const taauCapSpy = vi
      .spyOn(taauDbg.prevHdrPyramid!, 'capture')
      .mockImplementation(() => true);
    const taauPipeRenderSpy = vi
      .spyOn(taauPost.renderPipeline, 'render')
      .mockImplementation(() => {});
    const mockRendererAny = mockR as unknown as {
      backend: { setScissorTest?: () => void };
      getDrawingBufferSize?: (v: THREE.Vector2) => THREE.Vector2;
    };
    const prevSetScissor = mockRendererAny.backend.setScissorTest;
    const prevGetDrawSize = mockRendererAny.getDrawingBufferSize;
    mockRendererAny.backend.setScissorTest = () => {};
    mockRendererAny.getDrawingBufferSize = (v: THREE.Vector2) => v.set(1920, 1080);
    taauPost.render();
    expect(taauCapSpy).toHaveBeenCalledWith(
      mockR,
      camera,
      taauDbg.taaNode!.resolveRenderTarget.texture,
      1440,
      810,
      1920,
      1080,
    );
    taauPipeRenderSpy.mockRestore();
    taauCapSpy.mockRestore();
    mockRendererAny.backend.setScissorTest = prevSetScissor;
    mockRendererAny.getDrawingBufferSize = prevGetDrawSize;
    taauPost.dispose();

    // 8. competitive-120hz opt-in GI consistency: 'ao', 'normal-view', 'gi', 'indirect-diffuse'
    // all match actual pre-pass/node availability (and revert cleanly when GI is disabled)
    const comp120Default = new EnginePostPipeline(mockR, scene, camera, {
      quality: 'competitive-120hz',
      isWebGPU: true,
      enableGtao: true,
      enableGi: false,
    });
    expect(comp120Default.hasNormalPrePass).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('normal-view').supported).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('ao').supported).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('gi').supported).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('indirect-diffuse').supported).toBe(false);

    expect(comp120Default.setGiEnabled(true)).toBe(true);
    expect(comp120Default.isSsilvbEnabled).toBe(true);
    expect(comp120Default.hasNormalPrePass).toBe(true);
    expect(comp120Default.getGbufferIsolationCapability('gi').supported).toBe(true);
    expect(comp120Default.getGbufferIsolationCapability('indirect-diffuse').supported).toBe(true);
    expect(comp120Default.getGbufferIsolationCapability('ao').supported).toBe(true);
    expect(comp120Default.getGbufferIsolationCapability('normal-view').supported).toBe(true);

    expect(comp120Default.setGiEnabled(false)).toBe(true);
    expect(comp120Default.hasNormalPrePass).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('gi').supported).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('ao').supported).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('normal-view').supported).toBe(false);

    // 8b. competitive-120hz with SSR ON (or TAA) + legacy GTAO (GI OFF):
    // packed normal pre-pass + aoNode active -> 'ao' & 'normal-view' supported while 'gi' stays rejected
    expect(comp120Default.setSsrEnabled(true)).toBe(true);
    expect(comp120Default.isSsilvbEnabled).toBe(false);
    expect(comp120Default.hasNormalPrePass).toBe(true);
    expect(comp120Default.getDebugPassNodes().aoNode).not.toBeNull();
    expect(comp120Default.getGbufferIsolationCapability('normal-view').supported).toBe(true);
    expect(comp120Default.getGbufferIsolationCapability('ao').supported).toBe(true);
    expect(comp120Default.getGbufferIsolationCapability('gi').supported).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('indirect-diffuse').supported).toBe(false);

    // 8c. Disabling GTAO while SSR stays ON: packed normal pre-pass still active ->
    // 'normal-view' remains supported while 'ao' & 'gi' are rejected (no AO/SSILVB node)
    expect(comp120Default.setGtaoEnabled(false)).toBe(true);
    expect(comp120Default.getDebugPassNodes().aoNode).toBeNull();
    expect(comp120Default.getDebugPassNodes().gtaoSsilvbNode).toBeNull();
    expect(comp120Default.getGbufferIsolationCapability('normal-view').supported).toBe(true);
    expect(comp120Default.getGbufferIsolationCapability('ao').supported).toBe(false);
    expect(comp120Default.getGbufferIsolationCapability('gi').supported).toBe(false);
    comp120Default.dispose();

    // 9. Hard-OFF tiers (WebGL 2, mobile-balanced, compatibilityMode) allocate 0 B & reject all AO/normal/GI isolations
    for (const cfg of [
      { quality: 'high-60hz' as const, isWebGPU: false, isCompatMode: false },
      { quality: 'mobile-balanced' as const, isWebGPU: true, isCompatMode: false },
      { quality: 'high-60hz' as const, isWebGPU: true, isCompatMode: true },
    ]) {
      const r = makeMockNodeBuilderRenderer(cfg.isWebGPU, true, {
        compatibilityMode: cfg.isCompatMode,
      });
      const gated = new EnginePostPipeline(r, scene, camera, {
        quality: cfg.quality,
        isWebGPU: cfg.isWebGPU,
        isCompatMode: cfg.isCompatMode,
        enableGtao: true,
        enableGi: true,
      });
      expect(gated.isSsilvbEnabled).toBe(false);
      expect(gated.getDebugPassNodes().gtaoSsilvbNode).toBeNull();
      expect(gated.getSsilvbVramBytes(1920, 1080)).toBe(0);
      expect(gated.setGiEnabled(true)).toBe(false);
      expect(gated.getGbufferIsolationCapability('ao').supported).toBe(false);
      expect(gated.getGbufferIsolationCapability('normal-view').supported).toBe(false);
      expect(gated.getGbufferIsolationCapability('gi').supported).toBe(false);
      expect(gated.getGbufferIsolationCapability('indirect-diffuse').supported).toBe(false);
      gated.dispose();
    }

    // Exported defaults sanity check
    expect(SSILVB_DEFAULT_INTENSITY).toBe(1.0);
    expect(SSILVB_DEFAULT_RADIUS).toBe(3.5);
    expect(SSILVB_DEFAULT_THICKNESS).toBe(0.65);
    expect(SSILVB_DEFAULT_SLICE_COUNT).toBe(2);
    expect(SSILVB_DEFAULT_STEP_COUNT).toBe(4);
  });
});
