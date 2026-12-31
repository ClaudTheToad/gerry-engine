import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  PMREMGenerator,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import {
  EnginePostPipeline,
  DEFAULT_BLOOM_SMOOTH_WIDTH,
  resizeBloomNodeSafely,
  replaceGtaoNoiseTexture,
  setPassContextNode,
} from '../src/post-pipeline.js';
import {
  SKY_ELEVATION_MAX_DEG,
  SKY_ELEVATION_MIN_DEG,
  SkyAtmosphereController,
  clampSunElevationDeg,
  computeSunDirection,
  createBranchlessAtmosphereFog,
} from '../src/tsl-atmosphere.js';
import { ZeroGcTelemetryHud } from '../src/telemetry-hud.js';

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
  (r as unknown as { _initialized: boolean; hasFeature: () => boolean; _bindings: unknown })._initialized =
    true;
  (r as unknown as { hasFeature: () => boolean }).hasFeature = () => true;
  (r as unknown as { _bindings: unknown })._bindings = {
    getSharedBindGroup: (bg: unknown) => bg,
  };
  realBackend.hasFeature = () => true;
  if (!realBackend.utils) {
    realBackend.utils = {
      getTextureSampleData: () => ({ filterable: true, sampleType: 'float', primarySamples: 1 }),
    };
  }
  if (!realBackend.get) {
    realBackend.get = () => ({});
  }
  return r;
}

function countActiveFragmentSamplers(frag: string): string[] {
  const decls =
    frag.match(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?[ui]?sampler\w+\s+\w+\s*;/g) ?? [];
  return decls.filter((decl) => {
    const name = decl.replace(/;\s*$/, '').split(/\s+/).pop()!;
    const refs = frag.match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
    return refs.length > 1;
  });
}

function buildMaterialShader(
  BuilderCls: typeof WGSLNodeBuilder | typeof GLSLNodeBuilder,
  isWebGPU: boolean,
  reversedDepthBuffer: boolean,
  scene: THREE.Scene,
  mat: THREE.Material,
  mesh: THREE.Mesh,
): string {
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversedDepthBuffer);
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
  builder.lightsNode = new LightsNode();
  builder.fogNode = scene.fogNode ?? null;
  builder.context.material = mat;
  builder.build();
  return builder.fragmentShader;
}

function makeStubPostRenderer(isWebGPU = true) {
  return {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    dithering: false,
    samples: 0,
    backend: { isWebGPUBackend: isWebGPU, isWebGLBackend: !isWebGPU },
    getOutputBufferType: () => THREE.HalfFloatType,
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(1280, 720),
  } as unknown as ConstructorParameters<typeof EnginePostPipeline>[0];
}

describe('Gerry Engine v0.6.0 Atmosphere, Sky & Canonical Post-Pipeline', () => {
  describe('1. Branchless Analytical Height Fog (`createBranchlessAtmosphereFog`)', () => {
    it('compiles scene.fogNode in WGSL and GLSL (Reversed-Z + Standard-Z) with 0 new fragment samplers', () => {
      const geom = new THREE.BoxGeometry(1, 1, 1);
      const makeTex = (srgb: boolean) => {
        const t = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.needsUpdate = true;
        return t;
      };

      const map = makeTex(true);
      const normalMap = makeTex(false);
      const roughnessMap = makeTex(false);
      const metalnessMap = makeTex(false);

      const makeMat = () => {
        const m = new MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0.2 });
        m.map = map;
        m.normalMap = normalMap;
        m.roughnessMap = roughnessMap;
        m.metalnessMap = metalnessMap;
        return m;
      };

      const fogHandle = createBranchlessAtmosphereFog({
        mode: 'height',
        color: '#8aa4c2',
        inscatterColor: '#ffd6a5',
        sunDir: [0.4, 0.7, 0.5],
        density: 0.015,
        baseHeight: 0,
        heightFalloff: 0.08,
        inscatterPower: 8,
        maxOpacity: 0.9,
      });

      const baseScene = new THREE.Scene();
      const fogScene = new THREE.Scene();
      fogScene.fogNode = fogHandle.node;

      // Verify 0 new samplers on WebGL2 GLSL (both Reversed-Z and Standard-Z) and clean WGSL compile
      for (const reversed of [true, false]) {
        const baseMat = makeMat();
        const baseMesh = new THREE.Mesh(geom, baseMat);
        const baseGlsl = buildMaterialShader(
          GLSLNodeBuilder,
          false,
          reversed,
          baseScene,
          baseMat,
          baseMesh,
        );
        const baseSamplers = countActiveFragmentSamplers(baseGlsl);

        const fogMat = makeMat();
        const fogMesh = new THREE.Mesh(geom, fogMat);
        const fogGlsl = buildMaterialShader(
          GLSLNodeBuilder,
          false,
          reversed,
          fogScene,
          fogMat,
          fogMesh,
        );
        const fogSamplers = countActiveFragmentSamplers(fogGlsl);

        expect(fogSamplers.length).toBe(baseSamplers.length);
        // Must contain singularity guard clamp & zero texture reads for depth/fog
        expect(fogGlsl).toContain('0.0001');
        expect(fogGlsl).toContain('exp(');

        const wgslMat = makeMat();
        const wgslMesh = new THREE.Mesh(geom, wgslMat);
        const fogWgsl = buildMaterialShader(
          WGSLNodeBuilder,
          true,
          reversed,
          fogScene,
          wgslMat,
          wgslMesh,
        );
        expect(fogWgsl.length).toBeGreaterThan(200);
        expect(fogWgsl).toContain('0.0001');
        expect(fogWgsl).toContain('exp(');

        baseMat.dispose();
        fogMat.dispose();
        wgslMat.dispose();
      }

      fogHandle.dispose();
      map.dispose();
      normalMap.dispose();
      roughnessMap.dispose();
      metalnessMap.dispose();
      geom.dispose();
    });

    it('switches modes 0..3 and legacy THREE.Fog/FogExp2 via uniforms with 0 shader rebuilds', () => {
      const fogHandle = createBranchlessAtmosphereFog();
      const mat = new MeshStandardNodeMaterial({ color: 0xffffff });
      const initialFogKey = fogHandle.node.getCacheKey();
      const initialMatVersion = mat.version;

      expect(fogHandle.getModeIndex()).toBe(0);
      expect(fogHandle.getModeName()).toBe('none');

      for (const [mode, expectedIdx] of [
        ['linear', 1],
        ['exp2', 2],
        ['height', 3],
        ['none', 0],
      ] as const) {
        fogHandle.setFogParams({
          mode,
          color: '#1e293b',
          inscatterColor: '#f59e0b',
          density: 0.02,
          near: 12,
          far: 180,
          baseHeight: 2,
          heightFalloff: 0.09,
          inscatterPower: 6,
          maxOpacity: 0.85,
          sunDir: [1, 2, 3],
        });
        expect(fogHandle.getModeIndex()).toBe(expectedIdx);
        expect(fogHandle.getModeName()).toBe(mode);
        expect(fogHandle.node.getCacheKey()).toBe(initialFogKey);
        expect(mat.version).toBe(initialMatVersion);
        expect(fogHandle.uniforms.uSunDir.value.length()).toBeCloseTo(1, 5);
      }

      // Legacy compatibility: THREE.Fog, THREE.FogExp2, duck-typed isFogExp2, null
      fogHandle.setLegacyFog(new THREE.Fog(0x334155, 15, 220));
      expect(fogHandle.getModeIndex()).toBe(1);
      expect(fogHandle.uniforms.uNear.value).toBe(15);
      expect(fogHandle.uniforms.uFar.value).toBe(220);
      expect(fogHandle.uniforms.uInscatterPower.value).toBe(0);
      expect(fogHandle.uniforms.uMaxOpacity.value).toBe(1);

      fogHandle.setLegacyFog(new THREE.FogExp2(0x475569, 0.025));
      expect(fogHandle.getModeIndex()).toBe(2);
      expect(fogHandle.uniforms.uDensity.value).toBeCloseTo(0.025, 6);

      fogHandle.setLegacyFog({
        isFogExp2: true,
        color: new THREE.Color(0x0b1120),
        density: 0.011,
      } as unknown as THREE.FogExp2);
      expect(fogHandle.getModeIndex()).toBe(2);
      expect(fogHandle.uniforms.uDensity.value).toBeCloseTo(0.011, 6);

      fogHandle.setLegacyFog(null);
      expect(fogHandle.getModeIndex()).toBe(0);
      expect(fogHandle.node.getCacheKey()).toBe(initialFogKey);

      mat.dispose();
      fogHandle.dispose();
    });
  });

  describe('2. Analytical Sky & In-Place PMREM (`SkyAtmosphereController`)', () => {
    it('stays unallocated when sky.enabled is false (0 VRAM / 0 compile) and clamps sunElevationDeg to [-5, 85]', () => {
      expect(clampSunElevationDeg(90)).toBe(SKY_ELEVATION_MAX_DEG);
      expect(clampSunElevationDeg(120)).toBe(85);
      expect(clampSunElevationDeg(-25)).toBe(SKY_ELEVATION_MIN_DEG);
      expect(clampSunElevationDeg(-5)).toBe(-5);
      expect(clampSunElevationDeg(Number.NaN)).toBe(35);

      const dirHigh = computeSunDirection(90, 45);
      expect(dirHigh.length()).toBeCloseTo(1, 6);
      expect(dirHigh.y).toBeCloseTo(Math.sin(THREE.MathUtils.degToRad(85)), 6);

      const scene = new THREE.Scene();
      const ctrl = new SkyAtmosphereController(null, scene, 'high-60hz');

      const sunDir = ctrl.update({
        enabled: false,
        sunElevationDeg: 95,
        sunAzimuthDeg: 30,
      });
      expect(ctrl.isAllocated).toBe(false);
      expect(ctrl.sky).toBeNull();
      expect(ctrl.sceneSky).toBeNull();
      expect(ctrl.environmentScene).toBeNull();
      expect(ctrl.environmentRenderTarget).toBeNull();
      expect(scene.children).toHaveLength(0);
      expect(sunDir.length()).toBeCloseTo(1, 6);
      expect(sunDir.y).toBeCloseTo(Math.sin(THREE.MathUtils.degToRad(85)), 6);

      ctrl.dispose();
    });

    it('never writes deprecated SkyMesh.turbidity, forces cloudCoverage=0 on mobile-balanced, compiles WGSL/GLSL, and reuses iblRenderTarget', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // 1. mobile-balanced forces cloudCoverage = 0 even when cfg.cloudCoverage > 0
      const mobScene = new THREE.Scene();
      const mobCtrl = new SkyAtmosphereController(null, mobScene, 'mobile-balanced');
      mobCtrl.update({
        enabled: true,
        sunElevationDeg: 22,
        sunAzimuthDeg: 110,
        rayleigh: 1.8,
        mieCoefficient: 0.008,
        mieDirectionalG: 0.82,
        cloudCoverage: 0.65,
        cloudDensity: 0.5,
        cloudElevation: 0.6,
      });
      expect(mobCtrl.isAllocated).toBe(true);
      expect(mobCtrl.sky!.cloudCoverage.value).toBe(0);
      expect(mobCtrl.sky!.material.fog).toBe(false);
      expect(mobCtrl.sky!.material.depthWrite).toBe(false);
      expect(mobCtrl.sceneSky!.parent).toBe(mobScene);
      mobCtrl.dispose();

      // 2. Desktop tier honors cloudCoverage, never touches turbidity, and reuses iblRenderTarget in-place
      const desktopScene = new THREE.Scene();
      const mockRenderer = makeMockNodeBuilderRenderer(true);
      const fakeRtTex = new THREE.CubeTexture();
      const fakeRtDispose = vi.fn();
      const fakeRt = {
        texture: fakeRtTex,
        dispose: fakeRtDispose,
      } as unknown as ReturnType<PMREMGenerator['fromScene']>;

      const showSunDiscDuringBake: Array<number | boolean> = [];
      const fromSceneSpy = vi
        .spyOn(PMREMGenerator.prototype, 'fromScene')
        .mockImplementation(function (
          this: PMREMGenerator,
          envSceneArg,
          _sigma,
          _near,
          _far,
          opts,
        ) {
          const envSky = envSceneArg.children[0] as unknown as {
            showSunDisc: { value: number | boolean };
          };
          showSunDiscDuringBake.push(envSky.showSunDisc.value);
          return (opts?.renderTarget as typeof fakeRt | undefined) ?? fakeRt;
        });

      const ctrl = new SkyAtmosphereController(mockRenderer, desktopScene, 'high-60hz');

      // First bake: renderTarget option is undefined -> allocates fakeRt
      ctrl.update({
        enabled: true,
        sunElevationDeg: 14,
        sunAzimuthDeg: 60,
        rayleigh: 2.2,
        mieCoefficient: 0.01,
        mieDirectionalG: 0.86,
        cloudCoverage: 0.42,
        cloudDensity: 0.45,
        cloudElevation: 0.55,
      });

      const turbidityDesc = Object.getOwnPropertyDescriptor(ctrl.sky!.turbidity, 'value');
      expect(turbidityDesc?.set).toBeTypeOf('function');
      // Verify warnOnce for turbidity was NEVER fired
      const turbidityWarns = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes('turbidity'),
      );
      expect(turbidityWarns).toHaveLength(0);

      expect(ctrl.sky!.cloudCoverage.value).toBeCloseTo(0.42, 6);
      expect(fromSceneSpy).toHaveBeenCalledTimes(1);
      expect(fromSceneSpy.mock.calls[0]![4]).toBeUndefined();
      expect(showSunDiscDuringBake[0]).toBe(false);
      expect(ctrl.sky!.showSunDisc.value).toBe(true);
      expect(ctrl.environmentRenderTarget).toBe(fakeRt);
      expect(desktopScene.environment).toBe(fakeRtTex);

      // Second bake: reuses the exact same iblRenderTarget in-place!
      ctrl.update({
        enabled: true,
        sunElevationDeg: 45,
        sunAzimuthDeg: 90,
        cloudCoverage: 0.3,
      });
      expect(fromSceneSpy).toHaveBeenCalledTimes(2);
      expect(fromSceneSpy.mock.calls[1]![4]).toEqual({ renderTarget: fakeRt });
      expect(showSunDiscDuringBake[1]).toBe(false);
      expect(ctrl.sky!.showSunDisc.value).toBe(true);
      expect(ctrl.environmentRenderTarget).toBe(fakeRt);
      expect(desktopScene.environment).toBe(fakeRtTex);

      // Compile SkyMesh in both WGSL & GLSL builders
      const skyFragWgsl = buildMaterialShader(
        WGSLNodeBuilder,
        true,
        true,
        desktopScene,
        ctrl.sky!.material,
        ctrl.sceneSky!,
      );
      const skyFragGlsl = buildMaterialShader(
        GLSLNodeBuilder,
        false,
        true,
        desktopScene,
        ctrl.sky!.material,
        ctrl.sceneSky!,
      );
      expect(skyFragWgsl.length).toBeGreaterThan(200);
      expect(skyFragGlsl.length).toBeGreaterThan(200);

      // Error fallback during PMREM bake still restores showSunDisc = true without throwing
      fromSceneSpy.mockImplementationOnce(() => {
        throw new Error('headless Node test without GPU backend');
      });
      expect(() =>
        ctrl.update({
          enabled: true,
          sunElevationDeg: 20,
          sunAzimuthDeg: 45,
        }),
      ).not.toThrow();
      expect(ctrl.sky!.showSunDisc.value).toBe(true);

      // Disabling removes sceneSky from main scene
      ctrl.update({ enabled: false, sunElevationDeg: 20, sunAzimuthDeg: 45 });
      expect(ctrl.sceneSky!.parent).toBeNull();
      expect(ctrl.sceneSky!.visible).toBe(false);

      // Dispose cleans up SkyMesh, iblRenderTarget, pmremGenerator, envScene
      ctrl.dispose();
      expect(fakeRtDispose).toHaveBeenCalledTimes(1);
      expect(desktopScene.environment).toBeNull();
      expect(ctrl.environmentScene).toBeNull();
      expect(ctrl.sky).toBeNull();

      fromSceneSpy.mockRestore();
      warnSpy.mockRestore();
    });
  });

  describe('3. Canonical `EnginePostPipeline` Upgrade (CDL + Vignette + Soft-Knee Bloom + Lazy LUT3D)', () => {
    it('compiles canonical linear->display->CDL->LUT3D->vignette->FXAA->HUD graph in WGSL and GLSL with soft-knee smoothWidth=0.20', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const hud = new ZeroGcTelemetryHud(1280, 720);

      const lutData = new Uint8Array(4 * 4 * 4 * 4);
      lutData.fill(255);
      const lutTex = new THREE.Data3DTexture(lutData, 4, 4, 4);
      lutTex.format = THREE.RGBAFormat;
      lutTex.type = THREE.UnsignedByteType;
      lutTex.minFilter = THREE.LinearFilter;
      lutTex.magFilter = THREE.LinearFilter;
      lutTex.needsUpdate = true;

      for (const [BuilderCls, isWebGPU] of [
        [WGSLNodeBuilder, true],
        [GLSLNodeBuilder, false],
      ] as const) {
        const mockR = makeMockNodeBuilderRenderer(isWebGPU);
        const post = new EnginePostPipeline(mockR, scene, camera, {
          quality: 'competitive-120hz',
          isWebGPU,
          hudOverlay: hud,
        });

        expect(post.bloomSmoothWidth).toBeCloseTo(DEFAULT_BLOOM_SMOOTH_WIDTH, 6);
        expect(post.bloomSmoothWidth).toBeCloseTo(0.2, 6);

        const pipelineAny = post.renderPipeline as unknown as {
          _update: () => void;
          _quadMesh: THREE.Mesh;
        };
        const postAny = post as unknown as {
          fxaaInputRtt: { _quadMesh: THREE.Mesh } | null;
        };
        pipelineAny._update();
        const fxaaFragNoLut = buildMaterialShader(
          BuilderCls,
          isWebGPU,
          true,
          scene,
          pipelineAny._quadMesh.material as THREE.Material,
          pipelineAny._quadMesh,
        );
        expect(fxaaFragNoLut.length).toBeGreaterThan(200);

        // Compile the RTT Look pass (renderOutput -> clamp(>=0) -> CDL -> vignette)
        const lookQuadNoLut = postAny.fxaaInputRtt!._quadMesh;
        const lookFragNoLut = buildMaterialShader(
          BuilderCls,
          isWebGPU,
          true,
          scene,
          lookQuadNoLut.material as THREE.Material,
          lookQuadNoLut,
        );
        expect(lookFragNoLut.length).toBeGreaterThan(200);
        expect(lookFragNoLut).toContain('1.414213');
        expect(lookFragNoLut).toContain('pow(');

        // Bind lazy 3D LUT -> rebuilds output node and compiles with 3D LUT sampling
        expect(post.setLutTexture(lutTex, 4, 0.7)).toBe(true);
        expect(post.isLutBound).toBe(true);
        expect(post.renderPipeline.needsUpdate).toBe(true);
        pipelineAny._update();
        const fxaaFragWithLut = buildMaterialShader(
          BuilderCls,
          isWebGPU,
          true,
          scene,
          pipelineAny._quadMesh.material as THREE.Material,
          pipelineAny._quadMesh,
        );
        expect(fxaaFragWithLut.length).toBeGreaterThan(200);

        const lookQuadWithLut = postAny.fxaaInputRtt!._quadMesh;
        const lookFragWithLut = buildMaterialShader(
          BuilderCls,
          isWebGPU,
          true,
          scene,
          lookQuadWithLut.material as THREE.Material,
          lookQuadWithLut,
        );
        expect(lookFragWithLut.length).toBeGreaterThan(lookFragNoLut.length);
        expect(lookFragWithLut).toContain('1.414213');
        expect(lookFragWithLut).toContain('pow(');
        if (isWebGPU) {
          expect(lookFragWithLut).toContain('texture_3d');
        } else {
          expect(lookFragWithLut).toContain('sampler3D');
        }

        post.dispose();
      }

      lutTex.dispose();
      hud.dispose();
    });

    it('mutates bloom, white-balance, CDL, vignette, exposure, and GTAO uniforms zero-recompile and gates needsUpdate on discrete toggles', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const stubR = makeStubPostRenderer(true);

      const post = new EnginePostPipeline(stubR, scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
      });

      // Simulate post-frame-0 steady state where pipeline is already compiled
      post.renderPipeline.needsUpdate = false;

      post.setBloomParameters(0.45, 0.5, 0.9, 0.25);
      expect(post.bloomSmoothWidth).toBeCloseTo(0.25, 6);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      post.setWhiteBalance(1.06, 1.0, 0.94);
      expect(post.lookUniforms.uWhiteBalance.value.x).toBeCloseTo(1.06, 6);
      expect(post.lookUniforms.uWhiteBalance.value.z).toBeCloseTo(0.94, 6);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      post.setColorGrading({
        slope: [1.1, 1.02, 0.96],
        offset: [0.01, 0, -0.01],
        power: [0.95, 1.0, 1.05],
        saturation: 1.12,
        vignette: 0.35,
        vignetteSmoothness: 0.55,
        lutIntensity: 0.65,
      });
      expect(post.lookUniforms.uCdlSlope.value.x).toBeCloseTo(1.1, 6);
      expect(post.lookUniforms.uCdlOffset.value.z).toBeCloseTo(-0.01, 6);
      expect(post.lookUniforms.uCdlPower.value.x).toBeCloseTo(0.95, 6);
      expect(post.lookUniforms.uCdlSaturation.value).toBeCloseTo(1.12, 6);
      expect(post.lookUniforms.uVignette.value).toBeCloseTo(0.35, 6);
      expect(post.lookUniforms.uVignetteSmoothness.value).toBeCloseTo(0.55, 6);
      expect(post.lookUniforms.uLutIntensity.value).toBeCloseTo(0.65, 6);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      // Power values <= 0 are safely clamped >= 1e-4 to prevent NaN pow()
      post.setColorGrading({ power: [0, -1, 0.5] });
      expect(post.lookUniforms.uCdlPower.value.x).toBeGreaterThan(0);
      expect(post.lookUniforms.uCdlPower.value.y).toBeGreaterThan(0);

      post.setExposure(1.35);
      expect(stubR.toneMappingExposure).toBeCloseTo(1.35, 6);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      expect(post.setGtaoUniforms({ radius: 0.55, thickness: 0.85, scale: 1.2 })).toBe(true);
      expect(post.gtaoNode!.radius.value).toBeCloseTo(0.55, 6);
      expect(post.gtaoNode!.thickness.value).toBeCloseTo(0.85, 6);
      expect(post.gtaoNode!.scale.value).toBeCloseTo(1.2, 6);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      // Tone mapping mode: same mode -> false & no needsUpdate; changed mode -> true & needsUpdate
      expect(post.setToneMappingMode('agx')).toBe(false);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      expect(post.setToneMappingMode('aces')).toBe(true);
      expect(stubR.toneMapping).toBe(THREE.ACESFilmicToneMapping);
      expect(post.renderPipeline.needsUpdate).toBe(true);

      post.renderPipeline.needsUpdate = false;
      expect(post.setToneMappingMode('neutral')).toBe(true);
      expect(stubR.toneMapping).toBe(THREE.NeutralToneMapping);
      expect(post.renderPipeline.needsUpdate).toBe(true);

      // Lazy LUT bind/swap/unbind transitions
      post.renderPipeline.needsUpdate = false;
      expect(post.setLutTexture(null)).toBe(false);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      const lutA = new THREE.Data3DTexture(new Uint8Array(8 * 8 * 8 * 4), 8, 8, 8);
      const lutB = new THREE.Data3DTexture(new Uint8Array(8 * 8 * 8 * 4), 8, 8, 8);
      expect(post.setLutTexture(lutA, 8, 0.9)).toBe(true);
      expect(post.renderPipeline.needsUpdate).toBe(true);

      post.renderPipeline.needsUpdate = false;
      expect(post.setLutTexture(lutB, 8, 0.4)).toBe(false);
      expect(post.renderPipeline.needsUpdate).toBe(false);
      expect(post.lookUniforms.uLutIntensity.value).toBeCloseTo(0.4, 6);

      expect(post.setLutTexture(null)).toBe(true);
      expect(post.isLutBound).toBe(false);
      expect(post.renderPipeline.needsUpdate).toBe(true);

      // mobile-balanced: bloom OFF, GTAO OFF, FXAA OFF -> 0 extra passes, fused CDL + vignette compiles
      const mobPost = new EnginePostPipeline(makeMockNodeBuilderRenderer(true), scene, camera, {
        quality: 'mobile-balanced',
        isWebGPU: true,
        enableFxaa: false,
      });
      expect(mobPost.isBloomEnabled).toBe(false);
      expect(mobPost.isGtaoEnabled).toBe(false);
      expect(mobPost.isFxaaEnabled).toBe(false);
      expect(mobPost.fxaaRenderTarget).toBeNull();
      expect(mobPost.setGtaoUniforms({ radius: 0.4 })).toBe(false);
      const mobPipe = mobPost.renderPipeline as unknown as {
        _update: () => void;
        _quadMesh: THREE.Mesh;
      };
      mobPipe._update();
      const mobFrag = buildMaterialShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        mobPipe._quadMesh.material as THREE.Material,
        mobPipe._quadMesh,
      );
      expect(mobFrag).toContain('pow(');

      lutA.dispose();
      lutB.dispose();
      mobPost.dispose();
      post.dispose();
    });

    it('guards r188 internal fields (_noiseTexture, _noiseNode, _contextNodeCache, _separableBlurMaterials) cleanly', () => {
      // 1. GTAO noise adapter: replaces on matching shape and no-ops safely when internal fields are absent
      const oldDispose = vi.fn();
      const nextTex = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      const mockAo = {
        _noiseTexture: { dispose: oldDispose },
        _noiseNode: { value: null as THREE.Texture | null },
      };
      expect(replaceGtaoNoiseTexture(mockAo, nextTex)).toEqual({
        replacedTexture: true,
        replacedNode: true,
      });
      expect(oldDispose).toHaveBeenCalledTimes(1);
      expect(mockAo._noiseTexture).toBe(nextTex as unknown as { dispose: () => void });
      expect(mockAo._noiseNode.value).toBe(nextTex);

      expect(replaceGtaoNoiseTexture({}, nextTex)).toEqual({
        replacedTexture: false,
        replacedNode: false,
      });
      expect(replaceGtaoNoiseTexture(null, nextTex)).toEqual({
        replacedTexture: false,
        replacedNode: false,
      });
      nextTex.dispose();

      // 2. PassNode context cache adapter
      const mockPass = {
        contextNode: null as unknown,
        _contextNodeCache: { version: 1 } as unknown,
        needsUpdate: false,
      };
      const fakeCtx = {} as Parameters<typeof setPassContextNode>[1];
      expect(setPassContextNode(mockPass, fakeCtx)).toEqual({
        updatedContextNode: true,
        clearedContextCache: true,
      });
      expect(mockPass.contextNode).toBe(fakeCtx);
      expect(mockPass._contextNodeCache).toBeNull();
      expect(mockPass.needsUpdate).toBe(true);

      const strippedPass = { contextNode: null as unknown, needsUpdate: false };
      expect(setPassContextNode(strippedPass, null)).toEqual({
        updatedContextNode: true,
        clearedContextCache: false,
      });

      // 3. BloomNode _separableBlurMaterials adapter
      const setSizeSpy = vi.fn();
      const uninitializedBloom = { _separableBlurMaterials: [], setSize: setSizeSpy };
      expect(resizeBloomNodeSafely(uninitializedBloom, 1280, 720)).toBe(false);
      expect(setSizeSpy).not.toHaveBeenCalled();

      const initializedBloom = { _separableBlurMaterials: [{}], setSize: setSizeSpy };
      expect(resizeBloomNodeSafely(initializedBloom, 1280, 720)).toBe(true);
      expect(setSizeSpy).toHaveBeenCalledWith(1280, 720);

      const upgradedBloom = { setSize: setSizeSpy };
      expect(resizeBloomNodeSafely(upgradedBloom, 1920, 1080)).toBe(true);
      expect(setSizeSpy).toHaveBeenCalledWith(1920, 1080);
    });
  });
});
