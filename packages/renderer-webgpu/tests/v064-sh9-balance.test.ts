import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import {
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOOK_DEV_PRESETS,
  resolveLookDev,
  serializeLookDevToGSceneEnvironment,
  type LookDevPatch,
} from '../src/look.js';
import {
  ClusteredLightingSystem,
  EngineRenderer,
  HeroSkinningManager,
  SH9_DEFAULT_SSILVB_BALANCE,
  Sh9ProbeVolumeSet,
  StaticArchitectureBuilder,
  createDefaultStressArenaSpecs,
  createFoundryDefaultSh9Probes,
} from '../src/index.js';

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

function makeMockNodeBuilderRenderer(isWebGPU: boolean, reversedDepthBuffer = true) {
  const r = new WebGPURenderer({
    canvas: createHeadlessCanvas(),
    forceWebGL: !isWebGPU,
    reversedDepthBuffer,
    outputBufferType: THREE.HalfFloatType,
  });
  const realBackend = (r as unknown as { backend: Record<string, unknown> }).backend;
  (r as unknown as { _initialized: boolean; _bindings: unknown })._initialized = true;
  (r as unknown as { hasFeature: (name: string) => boolean }).hasFeature = () => false;
  (r as unknown as { _bindings: unknown })._bindings = {
    getSharedBindGroup: (bg: unknown) => bg,
  };
  realBackend.hasFeature = () => false;
  realBackend.compatibilityMode = false;
  realBackend.device = {
    limits: {
      maxSampledTexturesPerShaderStage: 16,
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

async function initMockEngineRenderer(opts: {
  readonly isWebGPU: boolean;
  readonly quality: 'high-60hz' | 'competitive-120hz' | 'mobile-balanced';
  readonly compatMode?: boolean;
}): Promise<EngineRenderer> {
  const eng = new EngineRenderer({
    canvas: createHeadlessCanvas(1920, 1080),
    width: 1920,
    height: 1080,
    forceWebGL: !opts.isWebGPU,
    quality: opts.quality,
    enablePostProcessing: true,
    enableHud: false,
  });
  const rAny = eng.renderer as unknown as {
    init: () => Promise<void>;
    compileAsync: () => Promise<void>;
    renderAsync: () => Promise<void>;
    backend?: { isWebGPUBackend?: boolean; compatibilityMode?: boolean; hasFeature?: () => boolean };
    hasFeature?: () => boolean;
  };
  rAny.init = vi.fn().mockResolvedValue(undefined);
  rAny.compileAsync = vi.fn().mockResolvedValue(undefined);
  rAny.renderAsync = vi.fn().mockResolvedValue(undefined);
  if (rAny.backend) {
    rAny.backend.isWebGPUBackend = opts.isWebGPU;
    rAny.backend.compatibilityMode = opts.compatMode ?? false;
    rAny.backend.hasFeature = () => false;
  }
  rAny.hasFeature = () => false;
  await eng.init();
  return eng;
}

function makeSimpleSkinnedHeroSource(): THREE.Group {
  const group = new THREE.Group();
  const geom = new THREE.BoxGeometry(1, 2, 1);
  const posCount = geom.attributes.position!.count;
  const skinIndices = new Uint16Array(posCount * 4);
  const skinWeights = new Float32Array(posCount * 4);
  for (let i = 0; i < posCount; i++) {
    skinWeights[i * 4] = 1.0;
  }
  geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));

  const rootBone = new THREE.Bone();
  const childBone = new THREE.Bone();
  childBone.position.set(0, 1, 0);
  rootBone.add(childBone);
  const skeleton = new THREE.Skeleton([rootBone, childBone]);

  const mat = new THREE.MeshStandardMaterial({ color: 0xccaa88, roughness: 0.5, metalness: 0.2 });
  const sm = new THREE.SkinnedMesh(geom, mat);
  sm.add(rootBone);
  sm.bind(skeleton);
  group.add(sm);
  return group;
}

describe('Gerry Engine v0.6.4 — SH9 Probe Coverage (StaticArchitecture + HeroSkinning), Live SSILVB Balancing & Look/Schema/CLI Parity', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches Sh9ProbeVolumeSet to StaticArchitectureBuilder & HeroSkinningManager (<= 12 UBOs, 0 extra samplers, distinct _sh9 cache key)', () => {
    const sh9 = new Sh9ProbeVolumeSet(createFoundryDefaultSh9Probes(), 0.35);
    const clustered = new ClusteredLightingSystem(true, 'high-60hz', 0.1, 120, true);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    const sunLight = new THREE.DirectionalLight(0xffffff, 2.0);
    scene.add(sunLight);
    const lightsNode = new LightsNode().setLights([sunLight, clustered.lightMarker]);

    // 1. StaticArchitectureBuilder with SH9 attached
    const arch = new StaticArchitectureBuilder(clustered);
    arch.attachSh9Probes(sh9);
    const batch = arch.build(createDefaultStressArenaSpecs());
    const archMat = arch.nodeMaterial!;
    expect(archMat.lightMapNode).not.toBeNull();
    expect(archMat.userData.sh9ProbesApplied).toBe(true);

    const mockR = makeMockNodeBuilderRenderer(true, true);
    const archBuilder = new WGSLNodeBuilder(batch, mockR as never) as unknown as {
      scene: THREE.Scene;
      camera: THREE.Camera;
      material: THREE.Material;
      lightsNode: LightsNode;
      build: () => void;
      fragmentShader: string;
    };
    archBuilder.scene = scene;
    archBuilder.camera = camera;
    archBuilder.material = archMat;
    archBuilder.lightsNode = lightsNode;
    archBuilder.build();
    const archUboCount = (archBuilder.fragmentShader.match(/var<uniform>/g) ?? []).length;
    const archTexCount = (
      archBuilder.fragmentShader.match(/texture_(?:depth_)?(?:2d|cube|3d|2d_array)(?:<[^>]+>)?/g) ??
      []
    ).length;
    expect(archUboCount).toBeLessThanOrEqual(12);
    expect(archTexCount).toBeLessThanOrEqual(16);

    // 2. HeroSkinningManager with & without SH9 -> distinct cache keys & valid WGSL <= 12 UBOs
    const heroSource = makeSimpleSkinnedHeroSource();
    const heroMgrWithSh9 = new HeroSkinningManager(scene, 4);
    heroMgrWithSh9.setSh9Probes(sh9);
    heroMgrWithSh9.registerArchetype({ archetypeId: 1, source: heroSource, clips: [] });

    const heroMgrNoSh9 = new HeroSkinningManager(scene, 4);
    heroMgrNoSh9.registerArchetype({ archetypeId: 1, source: heroSource, clips: [] });

    const fakeArenaSync = {
      readHero: (_idx: number, out: Record<string, unknown>) => {
        out.posScale = [0, 0, -5, 1];
        out.rotQuat = [0, 0, 0, 1];
        out.clipPhaseA = 0;
        out.clipBlendB = 0;
        out.variation = 0.2;
        out.fx = 0;
        out.entityId = 42;
        out.archetypeId = 1;
        out.flags = 1;
      },
    };
    expect(heroMgrWithSh9.syncFromArena(fakeArenaSync as never, 1)).toBe(1);
    expect(heroMgrNoSh9.syncFromArena(fakeArenaSync as never, 1)).toBe(1);

    const getSkinnedMesh = (root: THREE.Object3D): THREE.SkinnedMesh => {
      let found: THREE.SkinnedMesh | null = null;
      root.traverse((o) => {
        if ((o as THREE.SkinnedMesh).isSkinnedMesh) found = o as THREE.SkinnedMesh;
      });
      return found!;
    };
    const heroSmSh9 = getSkinnedMesh(heroMgrWithSh9.getActiveInstances(1)[0]!);
    const heroSmNoSh9 = getSkinnedMesh(heroMgrNoSh9.getActiveInstances(1)[0]!);
    const matSh9 = heroSmSh9.material as MeshStandardNodeMaterial;
    const matNoSh9 = heroSmNoSh9.material as MeshStandardNodeMaterial;

    expect(matSh9.lightMapNode).not.toBeNull();
    expect(matSh9.userData.sh9ProbesApplied).toBe(true);
    expect(matNoSh9.lightMapNode).toBeNull();
    expect(matSh9.customProgramCacheKey()).toContain('_sh9');
    expect(matSh9.customProgramCacheKey()).not.toBe(matNoSh9.customProgramCacheKey());

    const heroBuilder = new WGSLNodeBuilder(heroSmSh9, mockR as never) as unknown as {
      scene: THREE.Scene;
      camera: THREE.Camera;
      material: THREE.Material;
      lightsNode: LightsNode;
      build: () => void;
      fragmentShader: string;
    };
    heroBuilder.scene = scene;
    heroBuilder.camera = camera;
    heroBuilder.material = matSh9;
    heroBuilder.lightsNode = lightsNode;
    heroBuilder.build();
    const heroUboCount = (heroBuilder.fragmentShader.match(/var<uniform>/g) ?? []).length;
    expect(heroUboCount).toBeLessThanOrEqual(12);

    heroMgrWithSh9.dispose();
    heroMgrNoSh9.dispose();
    arch.dispose();
    sh9.dispose();
    clustered.dispose();
  });

  it('dynamically balances Sh9ProbeVolumeSet with SSILVB live (0 recompiles) across high-60hz, competitive-120hz, mobile-balanced & WebGL 2', async () => {
    // Pure CPU/GPU balance scalar check
    const probes = new Sh9ProbeVolumeSet(createFoundryDefaultSh9Probes(), 0.5);
    const fullIrr = probes.evaluateCpu([0, 2, 0], [0, 1, 0]);
    expect(fullIrr[0] + fullIrr[1] + fullIrr[2]).toBeGreaterThan(0);

    probes.setSsilvbBalance(SH9_DEFAULT_SSILVB_BALANCE);
    expect(probes.intensity).toBeCloseTo(0.5, 6);
    expect(probes.ssilvbBalance).toBeCloseTo(0.6, 6);
    expect(probes.effectiveIntensity).toBeCloseTo(0.3, 6);
    const balancedIrr = probes.evaluateCpu([0, 2, 0], [0, 1, 0]);
    expect(balancedIrr[0]).toBeCloseTo(fullIrr[0] * 0.6, 5);
    expect(balancedIrr[1]).toBeCloseTo(fullIrr[1] * 0.6, 5);
    expect(balancedIrr[2]).toBeCloseTo(fullIrr[2] * 0.6, 5);
    probes.dispose();

    // 1. Desktop WebGPU high-60hz: SSILVB ON by default, SH9 attached to staticArch + heroSkinning, live balance = 0.60
    const gpuHigh = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
    expect(gpuHigh.staticArchitecture.nodeMaterial?.lightMapNode).not.toBeNull();
    gpuHigh.applyLookDev({ preset: 'foundry-breach' });
    const dHigh = gpuHigh.getRenderDiagnostics();
    expect(dHigh.ssilvbActive).toBe(true);
    expect(dHigh.ssilvbVramBytes).toBe(960 * 540 * 8 * 6);
    expect(gpuHigh.sh9ProbeSet!.intensity).toBeCloseTo(0.35, 5);
    expect(gpuHigh.sh9ProbeSet!.ssilvbBalance).toBeCloseTo(0.6, 5);
    expect(dHigh.sh9EffectiveIntensity).toBeCloseTo(0.35 * 0.6, 5);

    // Zero-recompile live ssilvbBalance slider update
    gpuHigh.postProcessingPipeline!.renderPipeline.needsUpdate = false;
    gpuHigh.applyLookDev({ probes: { ssilvbBalance: 0.45 } });
    expect(gpuHigh.postProcessingPipeline!.renderPipeline.needsUpdate).toBe(false);
    expect(gpuHigh.sh9ProbeSet!.effectiveIntensity).toBeCloseTo(0.35 * 0.45, 5);

    // Disabling GI restores SH9 balance back to 1.0 automatically
    gpuHigh.applyLookDev({ post: { gi: { enabled: false } } });
    const dGiOff = gpuHigh.getRenderDiagnostics();
    expect(dGiOff.ssilvbActive).toBe(false);
    expect(dGiOff.ssilvbVramBytes).toBe(0);
    expect(gpuHigh.sh9ProbeSet!.ssilvbBalance).toBeCloseTo(1.0, 5);
    expect(dGiOff.sh9EffectiveIntensity).toBeCloseTo(0.35, 5);

    // Regression: simultaneous gtao + gi toggles via applyLookDevAsync MUST honor requested gi state
    // Case A: (gtao=false, gi=true) -> (gtao=true, gi=false) must stay GTAO-only (ssilvbActive=false)
    await gpuHigh.applyLookDevAsync({ post: { gtao: { enabled: false }, gi: { enabled: true } } });
    expect(gpuHigh.getRenderDiagnostics().ssilvbActive).toBe(false);
    await gpuHigh.applyLookDevAsync({ post: { gtao: { enabled: true }, gi: { enabled: false } } });
    expect(gpuHigh.getRenderDiagnostics().ssilvbActive).toBe(false);
    expect(gpuHigh.sh9ProbeSet!.ssilvbBalance).toBeCloseTo(1.0, 5);

    // Case B: (gtao=false, gi=false) -> (gtao=true, gi=true) must enable SSILVB cleanly & restore authored 0.45 balance
    await gpuHigh.applyLookDevAsync({ post: { gtao: { enabled: false }, gi: { enabled: false } } });
    expect(gpuHigh.getRenderDiagnostics().ssilvbActive).toBe(false);
    await gpuHigh.applyLookDevAsync({ post: { gtao: { enabled: true }, gi: { enabled: true } } });
    expect(gpuHigh.getRenderDiagnostics().ssilvbActive).toBe(true);
    expect(gpuHigh.sh9ProbeSet!.ssilvbBalance).toBeCloseTo(0.45, 5);

    // Regression: gbuffer-isolation freezes PrevHdr capture so 'gi' isolation does not self-decay to black
    const isoGiRes = await gpuHigh.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' });
    expect(isoGiRes.supported).toBe(true);
    expect(gpuHigh.postProcessingPipeline!.isPrevHdrCaptureFrozen).toBe(true);
    await gpuHigh.setVisualDebugMode(null);
    expect(gpuHigh.postProcessingPipeline!.isPrevHdrCaptureFrozen).toBe(false);
    await gpuHigh.dispose();

    // 2. Desktop WebGPU competitive-120hz: GTAO-only by default (SSILVB OFF, opt-in works)
    const gpu120 = await initMockEngineRenderer({ isWebGPU: true, quality: 'competitive-120hz' });
    gpu120.applyLookDev({ preset: 'foundry-breach' });
    expect(gpu120.getRenderDiagnostics().ssilvbActive).toBe(false);
    expect(gpu120.sh9ProbeSet!.ssilvbBalance).toBeCloseTo(1.0, 5);

    gpu120.applyLookDev({ post: { gi: { enabled: true } } });
    expect(gpu120.getRenderDiagnostics().ssilvbActive).toBe(true);
    expect(gpu120.sh9ProbeSet!.ssilvbBalance).toBeCloseTo(0.6, 5);
    await gpu120.dispose();

    // 3. WebGL 2 & mobile-balanced: SH9 null & SSILVB strictly hard-OFF (0 B)
    for (const opts of [
      { isWebGPU: false, quality: 'high-60hz' as const },
      { isWebGPU: true, quality: 'mobile-balanced' as const },
      { isWebGPU: true, quality: 'high-60hz' as const, compatMode: true },
    ]) {
      const eng = await initMockEngineRenderer(opts);
      eng.applyLookDev({ preset: 'foundry-breach', post: { gi: { enabled: true } } });
      const d = eng.getRenderDiagnostics();
      expect(d.ssilvbActive).toBe(false);
      expect(d.ssilvbVramBytes).toBe(0);
      if (!opts.isWebGPU || opts.quality === 'mobile-balanced') {
        expect(eng.sh9ProbeSet).toBeNull();
      }
      await eng.dispose();
    }
  });

  it('preserves zero-Three/zero-DOM look.ts, round-trips post.gi + probes.ssilvbBalance, validates generated schema & verifies DSP_ABI_VERSION decoupling in CLI', async () => {
    const lookSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/renderer-webgpu/src/look.ts'),
      'utf8',
    );
    expect(lookSrc).not.toMatch(/\bfrom\s+['"]three(?:\/[^'"]*)?['"]/);
    expect(lookSrc).not.toMatch(/\bimport\s*\(/);
    expect(lookSrc).not.toMatch(/\b(?:window|document)\b/);

    expect(LOOK_DEV_PRESETS['foundry-breach'].post.gi?.enabled).toBe(true);
    expect(LOOK_DEV_PRESETS['golden-hour'].post.gi?.enabled).toBe(true);
    expect(LOOK_DEV_PRESETS['neon-cyber'].post.gi?.enabled).toBe(true);

    const cfg = resolveLookDev({
      preset: 'foundry-breach',
      post: {
        gi: {
          enabled: true,
          intensity: 1.35,
          radius: 4.5,
          thickness: 0.8,
          slices: 3,
          steps: 6,
          backfaceLighting: 0.2,
          maxLuminance: 7.5,
          temporalAlpha: 0.14,
        },
      },
      probes: {
        enabled: true,
        intensity: 0.4,
        ssilvbBalance: 0.55,
      },
    });
    const roundTripped = resolveLookDev(
      JSON.parse(JSON.stringify(serializeLookDevToGSceneEnvironment(cfg))) as LookDevPatch,
    );
    expect(roundTripped).toEqual(cfg);

    // Clamping checks
    const clamped = resolveLookDev({
      post: {
        gi: { intensity: 99, radius: 0.01, slices: 99, steps: 1, temporalAlpha: 0.001 },
      },
      probes: { ssilvbBalance: 5.0 },
    });
    expect(clamped.post.gi?.intensity).toBe(3.0);
    expect(clamped.post.gi?.radius).toBe(0.25);
    expect(clamped.post.gi?.slices).toBe(4);
    expect(clamped.post.gi?.steps).toBe(2);
    expect(clamped.post.gi?.temporalAlpha).toBe(0.04);
    expect(clamped.probes?.ssilvbBalance).toBe(1.0);

    // Generated schema includes LookGiPatch and ssilvbBalance
    const schema = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'packages/cli/schemas/gerry-scene.v1.schema.json'), 'utf8'),
    ) as { $defs?: Record<string, { properties?: Record<string, unknown> }> };
    expect(schema.$defs?.LookGiPatch).toBeDefined();
    expect(schema.$defs?.LookPostPatch?.properties?.gi).toBeDefined();
    expect(schema.$defs?.LookProbesPatch?.properties?.ssilvbBalance).toBeDefined();

    // CLI DSP_ABI_VERSION decoupling trap check: a future v5 manifest without dspAbiVersion
    // MUST NOT poison dspAbiVersion with 0x00050000!
    const cliLockMod = await import('../../../packages/cli/src/lock.mjs');
    const cliConstMod = await import('../../../packages/cli/src/constants.mjs');
    const expectedDspWord = cliConstMod.EXPECTED_DSP_ABI_VERSION;
    const expectedDspHex = cliConstMod.formatAbiVersionHex(expectedDspWord);
    const futureV5Lock = cliLockMod.buildLockFromManifest({
      engine: '0.7.0',
      abiVersion: '0x00050000',
      files: [],
    });
    expect(futureV5Lock.abiVersion).toBe('0x00050000');
    expect(futureV5Lock.dspAbiVersion).toBe(expectedDspHex);
    expect(
      cliLockMod.parseAbiVersionWord('', cliConstMod.EXPECTED_DSP_ABI_VERSION),
    ).toBe(expectedDspWord);
    expect(
      cliLockMod.parseAbiVersionWord('invalid', cliConstMod.EXPECTED_DSP_ABI_VERSION),
    ).toBe(expectedDspWord);
  });
});
