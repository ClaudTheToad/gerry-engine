import * as THREE from 'three';
import { MeshStandardNodeMaterial, PMREMGenerator } from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import { LOOK_PRESET_NAMES } from '../src/look.js';
import {
  EngineRenderer,
  PROCEDURAL_MATERIAL_PRESETS,
  SkyAtmosphereController,
  createBranchlessAtmosphereFog,
  type BranchlessAtmosphereFogHandle,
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

  opts?.preInitHook?.(eng);
  await eng.init();
  return eng;
}

describe('Gerry Engine v0.6.0 EngineRenderer Look-Dev Integration', () => {
  it('re-exports v0.6 atmosphere, post-pipeline, and surface-quality APIs cleanly from index.ts', () => {
    expect(Object.keys(PROCEDURAL_MATERIAL_PRESETS)).toHaveLength(6);
    expect(SkyAtmosphereController).toBeTypeOf('function');
    expect(createBranchlessAtmosphereFog).toBeTypeOf('function');
  });

  it('preserves v0.5 defaults when applyLookDev() is never called and applies all 6 presets cleanly', async () => {
    const fromSceneSpy = vi
      .spyOn(PMREMGenerator.prototype, 'fromScene')
      .mockImplementation(() => {
        throw new Error('headless Node test without GPU backend');
      });

    const eng = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });

    // Default v0.5 scene calibration stays intact until applyLookDev() is explicitly invoked
    expect(eng.directionalSunLight!.intensity).toBeCloseTo(2.8, 5);
    expect(eng.scene.fogNode).toBeTruthy();
    const priv = eng as unknown as {
      atmosphereFog: BranchlessAtmosphereFogHandle | null;
      skyController: SkyAtmosphereController | null;
      csmShadowNode: {
        lights: Array<{ shadow: { bias: number; normalBias: number } }>;
      } | null;
    };
    expect(priv.atmosphereFog!.getModeName()).toBe('none');
    expect(priv.skyController!.isAllocated).toBe(false);

    for (const preset of LOOK_PRESET_NAMES) {
      const cfg = eng.applyLookDev({ preset });
      expect(cfg.preset).toBe(preset);
      expect(eng.getLookDev()).toBe(cfg);
      expect(eng.directionalSunLight!.intensity).toBeCloseTo(cfg.sun.intensity, 5);
      expect(priv.atmosphereFog!.getModeName()).toBe(cfg.fog.mode);
      expect(priv.skyController!.isEnabled).toBe(cfg.sky.enabled);
      expect(Number.isFinite(eng.directionalSunLight!.position.x)).toBe(true);
      expect(Number.isFinite(eng.directionalSunLight!.position.y)).toBe(true);
      expect(Number.isFinite(eng.directionalSunLight!.position.z)).toBe(true);
    }

    fromSceneSpy.mockRestore();
    await eng.dispose();
    expect(eng.scene.fogNode).toBeNull();
    expect(eng.scene.environment).toBeNull();
  });

  it('clamps sunElevationDeg to [-5, 85] (zero CSM zenith NaN) and propagates live bias/normalBias to all CSM cascade lights', async () => {
    const eng = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
    const priv = eng as unknown as {
      csmShadowNode: {
        lights: Array<{ shadow: THREE.DirectionalLightShadow }>;
      } | null;
    };

    // Simulate initialized CSM cascade lights (normally populated during first shader setup)
    const cascadeLights = [0, 1, 2].map(() => {
      const l = new THREE.DirectionalLight();
      l.shadow = eng.directionalSunLight!.shadow.clone();
      return l;
    });
    priv.csmShadowNode!.lights = cascadeLights;

    const cfgHigh = eng.applyLookDev({
      sky: { enabled: false, sunElevationDeg: 90, sunAzimuthDeg: 45 },
      sun: { shadowBias: -0.0004, shadowNormalBias: 0.045 },
    });
    expect(cfgHigh.sky.sunElevationDeg).toBe(85);
    const sunPos = eng.directionalSunLight!.position;
    expect(Number.isFinite(sunPos.x)).toBe(true);
    expect(Number.isFinite(sunPos.y)).toBe(true);
    expect(Number.isFinite(sunPos.z)).toBe(true);
    // Clamped at 85 deg -> sun is NOT strictly collinear with (0, 1, 0), avoiding lookAt NaN
    expect(Math.hypot(sunPos.x, sunPos.z)).toBeGreaterThan(5);

    // CSM cascade biases scale by (i + 1) and propagate live
    for (let i = 0; i < cascadeLights.length; i++) {
      expect(cascadeLights[i]!.shadow.bias).toBeCloseTo(-0.0004 * (i + 1), 6);
      expect(cascadeLights[i]!.shadow.normalBias).toBeCloseTo(0.045, 6);
    }

    const cfgLow = eng.applyLookDev({
      sky: { sunElevationDeg: -25 },
    });
    expect(cfgLow.sky.sunElevationDeg).toBe(-5);
    expect(eng.directionalSunLight!.position.y).toBeLessThan(0);

    await eng.dispose();
  });

  it('keeps 0 scene shader recompiles & skips PMREM re-bake on non-sky slider updates and preserves procedural IBL when disabling sky', async () => {
    const fakeIblTex = new THREE.CubeTexture();
    const fakeSkyRtTex = new THREE.CubeTexture();
    const fakeSkyRtDispose = vi.fn();
    const fakeSkyRt = {
      texture: fakeSkyRtTex,
      dispose: fakeSkyRtDispose,
    } as unknown as ReturnType<PMREMGenerator['fromScene']>;

    const fromSceneSpy = vi
      .spyOn(PMREMGenerator.prototype, 'fromScene')
      .mockImplementation(() => fakeSkyRt);

    const eng = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
    const priv = eng as unknown as {
      iblRenderTarget: THREE.RenderTarget | null;
      atmosphereFog: BranchlessAtmosphereFogHandle;
    };
    priv.iblRenderTarget = {
      texture: fakeIblTex,
      dispose: vi.fn(),
    } as unknown as THREE.RenderTarget;
    eng.scene.environment = fakeIblTex;

    const testMat = new MeshStandardNodeMaterial({ color: 0xffffff });
    const initialMatVersion = testMat.version;
    const initialFogKey = priv.atmosphereFog.node.getCacheKey();
    eng.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), testMat));

    // Enable sky once -> bakes PMREM once and binds sky IBL
    eng.applyLookDev({ preset: 'golden-hour' });
    expect(fromSceneSpy).toHaveBeenCalledTimes(1);
    expect(eng.scene.environment).toBe(fakeSkyRtTex);

    // Clear pipeline needsUpdate after discrete setup; continuous slider drags must NOT trigger rebuilds or PMREM!
    const pipeline = eng.postProcessingPipeline!;
    pipeline.renderPipeline.needsUpdate = false;

    eng.applyLookDev({
      fog: { density: 0.03, heightFalloff: 0.22, color: '#112233', inscatterPower: 10 },
      sun: { intensity: 3.6, color: '#ffe8c2', shadowBias: -0.0002, shadowNormalBias: 0.03 },
      hemisphere: { intensity: 0.72 },
      ibl: { envIntensity: 0.9 },
      post: {
        exposure: 1.28,
        whiteBalance: [1.05, 1.0, 0.94],
        bloom: { enabled: true, strength: 0.45, radius: 0.5, threshold: 0.8, smoothWidth: 0.25 },
        grade: {
          slope: [1.08, 1.02, 0.96],
          offset: [0.01, 0, -0.01],
          power: [1.02, 1.0, 0.98],
          saturation: 1.15,
          vignette: 0.3,
          vignetteSmoothness: 0.5,
        },
        gtao: { radius: 0.52, thickness: 0.9, scale: 1.1 },
      },
    });

    expect(fromSceneSpy).toHaveBeenCalledTimes(1); // No PMREM re-bake on non-sky updates!
    expect(testMat.version).toBe(initialMatVersion); // 0 scene material recompilations!
    expect(priv.atmosphereFog.node.getCacheKey()).toBe(initialFogKey);
    expect(pipeline.renderPipeline.needsUpdate).toBe(false);
    expect(pipeline.lookUniforms.uVignette.value).toBeCloseTo(0.3, 6);
    expect(pipeline.gtaoNode!.radius.value).toBeCloseTo(0.52, 6);

    // Switching back to indoor/sky-off preset restores procedural/custom iblRenderTarget.texture
    eng.applyLookDev({ preset: 'foundry-breach' });
    expect(eng.scene.environment).toBe(fakeIblTex);
    expect(fromSceneSpy).toHaveBeenCalledTimes(1);

    // Changing toneMapping marks pipeline.needsUpdate = true ONLY for the output pass
    eng.applyLookDev({ post: { toneMapping: 'aces' } });
    expect(eng.renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(pipeline.renderPipeline.needsUpdate).toBe(true);

    fromSceneSpy.mockRestore();
    testMat.dispose();
    await eng.dispose();
  });

  it('maintains setFog() backward compatibility (pre-init & post-init) and supports applyLookDev pre-init / ?noPost=1 / async GTAO', async () => {
    // 1. Pre-init setFog() + pre-init applyLookDev() flush cleanly on init()
    const eng = await initMockEngineRenderer({
      isWebGPU: true,
      quality: 'competitive-120hz',
      preInitHook: (r) => {
        r.setFog(new THREE.FogExp2(0x112233, 0.02));
      },
    });
    const priv = eng as unknown as {
      atmosphereFog: BranchlessAtmosphereFogHandle;
    };
    expect(eng.scene.fog).toBeNull();
    expect(priv.atmosphereFog.getModeName()).toBe('exp2');
    expect(priv.atmosphereFog.uniforms.uDensity.value).toBeCloseTo(0.02, 6);

    // Post-init setFog() updates permanent fogNode without setting scene.fog
    eng.setFog(new THREE.Fog(0x223344, 15, 210));
    expect(eng.scene.fog).toBeNull();
    expect(priv.atmosphereFog.getModeName()).toBe('linear');
    expect(priv.atmosphereFog.uniforms.uNear.value).toBe(15);
    expect(priv.atmosphereFog.uniforms.uFar.value).toBe(210);

    eng.setFog(null);
    expect(priv.atmosphereFog.getModeName()).toBe('none');

    // applyLookDevAsync toggles GTAO on/off cleanly
    await eng.applyLookDevAsync({ post: { gtao: { enabled: false } } });
    expect(eng.postProcessingPipeline!.isGtaoEnabled).toBe(false);
    await eng.applyLookDevAsync({ post: { gtao: { enabled: true, radius: 0.48 } } });
    expect(eng.postProcessingPipeline!.isGtaoEnabled).toBe(true);
    expect(eng.postProcessingPipeline!.gtaoNode!.radius.value).toBeCloseTo(0.48, 6);
    await eng.dispose();

    // 2. ?noPost=1 (enablePostProcessing: false) + pre-init applyLookDev()
    const noPostEng = await initMockEngineRenderer({
      isWebGPU: false,
      quality: 'mobile-balanced',
      enablePostProcessing: false,
      preInitHook: (r) => {
        r.applyLookDev({
          preset: 'studio-clean',
          post: { toneMapping: 'neutral', exposure: 1.18 },
        });
      },
    });
    expect(noPostEng.postProcessingPipeline).toBeNull();
    expect(noPostEng.renderer.toneMapping).toBe(THREE.NeutralToneMapping);
    expect(noPostEng.renderer.toneMappingExposure).toBeCloseTo(1.18, 6);
    noPostEng.applyLookDev({ post: { toneMapping: 'aces', exposure: 0.92 } });
    expect(noPostEng.renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(noPostEng.renderer.toneMappingExposure).toBeCloseTo(0.92, 6);
    await noPostEng.dispose();
  });
});
