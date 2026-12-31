import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
  type Node,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { float, pass, rtt, uniform, vec4 } from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';
import {
  EngineGodraysNode,
  GODRAYS_RADIAL_STEPS,
  GODRAYS_RAYMARCH_STEPS,
  GODRAYS_RESOLUTION_SCALE,
  MAX_VOLUMETRIC_LOCAL_LIGHTS,
  MacklinLocalVolumetricNode,
  applyGodraysAdditive,
  createEngineGodrays,
  createMacklinLocalVolumetricNode,
  evaluateHenyeyGreensteinPhase,
  evaluateMacklinLineIntegral,
  selectNearestVolumetricLightsCpu,
} from '../src/tsl-godrays.js';
import {
  EngineRcasNode,
  RCAS_MAX_NEGATIVE_LOBE,
  RCAS_MAX_SHARPEN,
  applyRcasSharpenNode,
  createRcasPassNode,
  evaluateRcasContrastWeightCpu,
} from '../src/tsl-rcas.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(THIS_DIR, '../src');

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

function buildShader(
  BuilderCls: typeof WGSLNodeBuilder | typeof GLSLNodeBuilder,
  isWebGPU: boolean,
  reversedDepthBuffer: boolean,
  scene: THREE.Scene,
  mat: THREE.Material,
  mesh: THREE.Object3D,
  camera: THREE.Camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000),
): { vertexShader: string; fragmentShader: string } {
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

describe('Gerry Engine v0.6.1 Sprint 3 — Atmosphere, Godrays, Macklin Scatter & RCAS', () => {
  describe('1. Henyey-Greenstein Phase Function (`evaluateHenyeyGreensteinPhase`)', () => {
    it('exhibits forward-scatter peak, exact anisotropy symmetry, strict positivity, and unit sphere normalization', () => {
      for (const g of [0.25, 0.65, 0.76, 0.88]) {
        const forward = evaluateHenyeyGreensteinPhase(1.0, g);
        const side = evaluateHenyeyGreensteinPhase(0.0, g);
        const backward = evaluateHenyeyGreensteinPhase(-1.0, g);

        expect(Number.isFinite(forward)).toBe(true);
        expect(Number.isFinite(side)).toBe(true);
        expect(Number.isFinite(backward)).toBe(true);
        expect(forward).toBeGreaterThan(side);
        expect(side).toBeGreaterThan(backward);
        expect(backward).toBeGreaterThan(0);

        // Phase symmetry: p(cosTheta, g) === p(-cosTheta, -g)
        for (const mu of [-0.9, -0.35, 0.0, 0.45, 0.95]) {
          expect(evaluateHenyeyGreensteinPhase(mu, g)).toBeCloseTo(
            evaluateHenyeyGreensteinPhase(-mu, -g),
            12,
          );
        }
      }

      // Isotropic limit g = 0 => 1 / (4*pi) everywhere
      const iso = 1 / (4 * Math.PI);
      expect(evaluateHenyeyGreensteinPhase(-1, 0)).toBeCloseTo(iso, 12);
      expect(evaluateHenyeyGreensteinPhase(0, 0)).toBeCloseTo(iso, 12);
      expect(evaluateHenyeyGreensteinPhase(1, 0)).toBeCloseTo(iso, 12);

      // Sphere energy normalization: integral_{-1..1} 2*pi*p(mu, g) dmu === 1
      const g = 0.76;
      const steps = 4096;
      const dMu = 2 / steps;
      let integral = 0;
      for (let i = 0; i < steps; i++) {
        const mu = -1 + (i + 0.5) * dMu;
        integral += 2 * Math.PI * evaluateHenyeyGreensteinPhase(mu, g) * dMu;
      }
      expect(integral).toBeCloseTo(1.0, 4);

      // Extreme / NaN input safety
      expect(Number.isFinite(evaluateHenyeyGreensteinPhase(1, 1))).toBe(true);
      expect(Number.isFinite(evaluateHenyeyGreensteinPhase(-1, -1))).toBe(true);
      expect(evaluateHenyeyGreensteinPhase(Number.NaN, Number.POSITIVE_INFINITY)).toBeGreaterThan(
        0,
      );
    });
  });

  describe('2. SOTA-7 Macklin Analytical Local-Light Volumetric Scattering', () => {
    it('stays finite near r -> 0, decays monotonically with distance, and clamps behind-camera & occluded lights', () => {
      // Ray passing directly through light center (r = 0) at (0, 0, -10)
      const directHit = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 0, 0, -10, 8);
      expect(Number.isFinite(directHit)).toBe(true);
      expect(directHit).toBeGreaterThan(0);

      // Camera standing directly inside light center (origin == lightPos, r -> 0)
      const insideLight = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 50, 0, 0, 0, 8);
      expect(Number.isFinite(insideLight)).toBe(true);
      expect(insideLight).toBeGreaterThan(0);

      // Monotonic transverse falloff with perpendicular distance h
      const h05 = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 0.5, 0, -15, 8);
      const h20 = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 2.0, 0, -15, 8);
      const h50 = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 5.0, 0, -15, 8);
      const hOutside = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 8.5, 0, -15, 8);
      expect(h05).toBeGreaterThan(h20);
      expect(h20).toBeGreaterThan(h50);
      expect(h50).toBeGreaterThan(0);
      expect(hOutside).toBeCloseTo(0, 10);

      // Behind-camera clamping: strictly 0 when completely behind camera (z = +10, radius = 8)
      const behindFar = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 0, 0, 10, 8);
      expect(behindFar).toBe(0);

      // Light slightly behind camera within radius still smaller than symmetric light in front
      const behindNear = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 1, 0, 2, 10);
      const inFrontNear = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 1, 0, -2, 10);
      expect(behindNear).toBeLessThan(inFrontNear);

      // Wall occlusion: light at z = -30, radius = 5, sceneDist = 10 -> strictly 0
      const occluded = evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 10, 0, 0, -30, 5);
      expect(occluded).toBe(0);

      // Degenerate / NaN inputs
      expect(evaluateMacklinLineIntegral(0, 0, 0, 0, 0, 0, 100, 0, 0, -5, 5)).toBe(0);
      expect(evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, -5, 0, 0, -5, 5)).toBe(0);
      expect(evaluateMacklinLineIntegral(0, 0, 0, 0, 0, -1, 100, 0, 0, -5, 0)).toBe(0);
    });

    it('selects at most 4 nearest active lights and compiles pure ALU Macklin node in WGSL & GLSL with 0 samplers', () => {
      const posArr = Array.from({ length: MAX_VOLUMETRIC_LOCAL_LIGHTS }, () => new THREE.Vector4());
      const colArr = Array.from({ length: MAX_VOLUMETRIC_LOCAL_LIGHTS }, () => new THREE.Vector4());
      const selected = selectNearestVolumetricLightsCpu(
        [
          { position: [0, 0, -50], color: 0xff0000, intensity: 2, radius: 5 },
          { position: [0, 0, -3], color: 0x00ff00, intensity: 3, radius: 4 },
          { position: [0, 0, -12], color: 0x0000ff, intensity: 1.5, radius: 6 },
          { position: [0, 0, -1], color: 0xffffff, intensity: 0, radius: 10 }, // inactive (0 intensity)
          { position: [0, 0, -6], color: 0xffaa00, intensity: 2.5, radius: 5 },
          { position: [0, 0, -20], color: 0xaa00ff, intensity: 1, radius: 4 },
        ],
        new THREE.Vector3(0, 0, 0),
        posArr,
        colArr,
      );
      expect(selected).toBe(4);
      // Closest active light (-3) must be slot 0, farthest (-50) dropped
      expect(posArr[0]!.z).toBe(-3);
      expect(posArr.some((v) => v.z === -50)).toBe(false);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      camera.updateMatrixWorld();

      for (const [BuilderCls, isWebGPU, reversed] of [
        [WGSLNodeBuilder, true, true],
        [GLSLNodeBuilder, false, true],
        [GLSLNodeBuilder, false, false],
      ] as const) {
        const macklin = createMacklinLocalVolumetricNode(null, camera, {
          fogDensity: 0.02,
          intensity: 1.0,
          maxDistance: 80,
        });
        expect(macklin).toBeInstanceOf(MacklinLocalVolumetricNode);
        macklin.setLocalLights([{ position: [0, 2, -10], color: '#ffaa44', intensity: 4, radius: 10 }]);
        expect(macklin.uLocalLightCount.value).toBe(1);

        const mat = new MeshStandardNodeMaterial();
        mat.fragmentNode = macklin as unknown as Node<'vec4'>;
        const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);

        const shader = buildShader(BuilderCls, isWebGPU, reversed, scene, mat, quad, camera);
        expect(shader.fragmentShader).toContain('atan(');
        expect(shader.fragmentShader).toContain('0.0001');
        if (!isWebGPU) {
          expect(countActiveGlslSamplers(shader.fragmentShader)).toHaveLength(0);
        }

        quad.geometry.dispose();
        mat.dispose();
      }
    });
  });

  describe('3. F3 Dual-Tier CSM-Safe Godrays (`EngineGodraysNode`)', () => {
    it('never imports GodraysNode.js anywhere in packages/renderer-webgpu/src', () => {
      const srcFiles = readdirSync(SRC_DIR).filter((name) => name.endsWith('.ts'));
      for (const file of srcFiles) {
        const content = readFileSync(resolve(SRC_DIR, file), 'utf8');
        expect(content).not.toMatch(/from\s+['"][^'"]*GodraysNode\.js['"]/);
      }
      const godraysSource = readFileSync(resolve(SRC_DIR, 'tsl-godrays.ts'), 'utf8');
      expect(godraysSource).not.toContain('GodraysNode.js');
    });

    it('handles CSMShadowNode with sun.shadow.map === null without throwing or NaN, and compiles both raymarch & radial modes in WGSL & GLSL', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      camera.position.set(0, 4, 15);
      camera.updateMatrixWorld();
      camera.updateProjectionMatrix();

      const sun = new THREE.DirectionalLight(0xfff7ed, 2.8);
      sun.position.set(45, 78, 43);
      sun.castShadow = true;
      const csm = new CSMShadowNode(sun, { cascades: 3, maxFar: 180, mode: 'practical' });
      sun.shadow.shadowNode = csm;
      scene.add(sun, sun.target);

      // Explicitly verify sun.shadow.map is null (the exact state that crashes r188 GodraysNode.js)
      expect(sun.shadow.map).toBeNull();

      const depthPassNode = pass(scene, camera);
      const depthTexNode = depthPassNode.getTextureNode('depth');

      for (const mode of ['raymarch', 'radial'] as const) {
        for (const [BuilderCls, isWebGPU, reversed] of [
          [WGSLNodeBuilder, true, true],
          [GLSLNodeBuilder, false, true],
          [GLSLNodeBuilder, false, false],
        ] as const) {
          const gr = createEngineGodrays(depthTexNode, camera, sun, {
            mode,
            useHalfFloat: true,
            blurEnabled: true,
          });
          expect(gr).toBeInstanceOf(EngineGodraysNode);
          expect(gr.mode).toBe(mode);
          expect(gr.resolutionScale).toBe(GODRAYS_RESOLUTION_SCALE);
          expect(gr.sunShadowMap).toBeNull();

          // Resize before setup() must never throw
          expect(() => gr.setSize(1920, 1080)).not.toThrow();

          // Quarter-res VRAM calculation (2 RTs @ HalfFloat 8 B/px when blurEnabled=true)
          const qw = Math.round(1280 * 0.25);
          const qh = Math.round(720 * 0.25);
          expect(gr.getVramBytes(1280, 720)).toBe(qw * qh * 8 * 2);

          gr.setLocalLights([{ position: [2, 3, -8], color: 0xffaa33, intensity: 3, radius: 9 }]);
          expect(gr.uLocalLightCount.value).toBe(1);

          const compMat = new MeshStandardNodeMaterial();
          const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), compMat);
          compMat.fragmentNode = applyGodraysAdditive(
            vec4(0.2, 0.2, 0.2, 1.0) as unknown as Node<'vec4'>,
            gr.getTextureNode(),
            depthTexNode,
            camera,
            0.85,
          );

          const compShader = buildShader(BuilderCls, isWebGPU, reversed, scene, compMat, quad, camera);
          expect(compShader.fragmentShader.length).toBeGreaterThan(200);
          expect(gr.isSetupComplete).toBe(true);

          const mainShader = buildShader(BuilderCls, isWebGPU, reversed, scene, gr.material, quad, camera);
          expect(mainShader.fragmentShader.length).toBeGreaterThan(200);
          expect(mainShader.fragmentShader).toContain('52.9829189'); // IGN jitter
          if (mode === 'raymarch') {
            expect(mainShader.fragmentShader).toContain(`i < ${GODRAYS_RAYMARCH_STEPS}`);
          } else {
            expect(mainShader.fragmentShader).toContain(`i < ${GODRAYS_RADIAL_STEPS}`);
            expect(mainShader.fragmentShader).toContain('smoothstep'); // sun-behind-camera fade
          }

          const blurShader = buildShader(
            BuilderCls,
            isWebGPU,
            reversed,
            scene,
            gr.blurMaterial,
            quad,
            camera,
          );
          expect(blurShader.fragmentShader).toContain('exp('); // depth-aware blur

          quad.geometry.dispose();
          compMat.dispose();
          gr.dispose();
          expect(gr.isSetupComplete).toBe(false);
        }
      }

      // Also verify injected sunShadowNode + DepthTexture shadow map compilation in raymarch mode
      const depthShadowTex = new THREE.DepthTexture(64, 64);
      depthShadowTex.compareFunction = THREE.GreaterEqualCompare;
      const shadowRt = new THREE.RenderTarget(64, 64, { depthTexture: depthShadowTex });
      const grWithShadowTex = createEngineGodrays(depthTexNode, camera, sun, {
        mode: 'raymarch',
        useHalfFloat: false,
        blurEnabled: false,
        sunShadowMap: depthShadowTex,
      });
      expect(grWithShadowTex.getVramBytes(1280, 720)).toBe(320 * 180 * 4);
      const shadowCompMat = new MeshStandardNodeMaterial();
      const shadowQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), shadowCompMat);
      shadowCompMat.fragmentNode = grWithShadowTex as unknown as Node<'vec4'>;
      const wgslShadowComp = buildShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        shadowCompMat,
        shadowQuad,
        camera,
      );
      expect(wgslShadowComp.fragmentShader.length).toBeGreaterThan(50);
      const wgslShadowRaymarch = buildShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        grWithShadowTex.material,
        shadowQuad,
        camera,
      );
      expect(wgslShadowRaymarch.fragmentShader).toContain('textureSampleCompare');

      // Also compile GLSL with DepthTexture shadow map
      const glslShadowRaymarch = buildShader(
        GLSLNodeBuilder,
        false,
        true,
        scene,
        grWithShadowTex.material,
        shadowQuad,
        camera,
      );
      expect(glslShadowRaymarch.fragmentShader.length).toBeGreaterThan(200);

      // Injected custom sunShadowNode callback
      const grWithCustomNode = createEngineGodrays(depthTexNode, camera, sun, {
        mode: 'raymarch',
        sunShadowNode: () => float(0.5),
      });
      const customMat = new MeshStandardNodeMaterial();
      customMat.fragmentNode = grWithCustomNode as unknown as Node<'vec4'>;
      buildShader(GLSLNodeBuilder, false, true, scene, customMat, shadowQuad, camera);
      const customGlsl = buildShader(
        GLSLNodeBuilder,
        false,
        true,
        scene,
        grWithCustomNode.material,
        shadowQuad,
        camera,
      );
      expect(customGlsl.fragmentShader.length).toBeGreaterThan(200);

      // Mode switching & setSunLight(null) & auto-CSM cascade shadow detection safety
      expect(grWithCustomNode.setMode('radial')).toBe(true);
      expect(grWithCustomNode.setMode('radial')).toBe(false);
      expect(() => grWithCustomNode.setSunLight(null)).not.toThrow();
      expect(grWithCustomNode.sunShadowMap).toBeNull();

      // Verify updateBefore runtime lifecycle (quarter-res RT + blur passes + CSM shadow attach transition)
      const runtimeMockRenderer = makeMockNodeBuilderRenderer(true, true);
      const renderTargetsUsed: unknown[] = [];
      (runtimeMockRenderer as unknown as { setScissorTest: ReturnType<typeof vi.fn> }).setScissorTest =
        vi.fn();
      (runtimeMockRenderer as unknown as { render: ReturnType<typeof vi.fn> }).render = vi.fn(() => {
        renderTargetsUsed.push(runtimeMockRenderer.getRenderTarget());
      });
      (runtimeMockRenderer as unknown as { getDrawingBufferSize: (v: THREE.Vector2) => THREE.Vector2 }).getDrawingBufferSize =
        (v: THREE.Vector2) => v.set(1280, 720);

      const grRuntime = createEngineGodrays(depthTexNode, camera, sun, {
        mode: 'raymarch',
        blurEnabled: true,
      });
      const rtCompMat = new MeshStandardNodeMaterial();
      const rtQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), rtCompMat);
      rtCompMat.fragmentNode = grRuntime as unknown as Node<'vec4'>;
      buildShader(WGSLNodeBuilder, true, true, scene, rtCompMat, rtQuad, camera);

      grRuntime.updateBefore({ renderer: runtimeMockRenderer } as never);
      expect(grRuntime.renderTarget.width).toBe(320);
      expect(grRuntime.renderTarget.height).toBe(180);
      // 1 main quarter-res pass + 2 separable depth-aware blur passes
      expect(renderTargetsUsed).toHaveLength(3);
      expect(renderTargetsUsed[0]).toBe(grRuntime.renderTarget);
      expect(renderTargetsUsed[1]).toBe(grRuntime.blurRenderTarget);
      expect(renderTargetsUsed[2]).toBe(grRuntime.renderTarget);

      // Attach a mock CSM cascade shadow map dynamically without throwing
      (csm as unknown as { lights: { parent: null; shadow: { map: THREE.RenderTarget; matrix: THREE.Matrix4 } }[] }).lights = [
        { parent: null, shadow: { map: shadowRt, matrix: new THREE.Matrix4() } },
        { parent: null, shadow: { map: shadowRt, matrix: new THREE.Matrix4() } },
      ];
      renderTargetsUsed.length = 0;
      grRuntime.updateBefore({ renderer: runtimeMockRenderer } as never);
      expect(grRuntime.sunShadowMap).toBe(depthShadowTex);
      expect(renderTargetsUsed).toHaveLength(3);

      rtQuad.geometry.dispose();
      rtCompMat.dispose();
      grRuntime.dispose();

      shadowQuad.geometry.dispose();
      shadowCompMat.dispose();
      customMat.dispose();
      grWithShadowTex.dispose();
      grWithCustomNode.dispose();
      shadowRt.dispose();
      depthShadowTex.dispose();
      csm.dispose();
      depthPassNode.dispose();
    });
  });

  describe('4. SOTA-8 Fused 5-Tap FidelityFX RCAS (`tsl-rcas.ts`)', () => {
    it('returns exact identity at sharpness=0, enhances mid-contrast edges, and prevents [0,1] halos on 0->1 steps', () => {
      expect(RCAS_MAX_SHARPEN).toBe(1.0);
      expect(RCAS_MAX_NEGATIVE_LOBE).toBe(-0.1875);

      // 1. sharpness = 0 -> exact identity
      const id = evaluateRcasContrastWeightCpu(
        [0.6, 0.4, 0.2],
        [0.5, 0.3, 0.1],
        [0.6, 0.4, 0.2],
        [0.4, 0.2, 0.1],
        [0.6, 0.4, 0.2],
        0.0,
      );
      expect(id.lobe).toBe(0);
      expect(id.weight).toBe(0);
      expect(id.rgb[0]).toBeCloseTo(0.6, 12);
      expect(id.rgb[1]).toBeCloseTo(0.4, 12);
      expect(id.rgb[2]).toBeCloseTo(0.2, 12);

      // 2. Mid-contrast step edge (0.4 -> 0.6): sharpens center upward cleanly inside [0, 1]
      const mid = evaluateRcasContrastWeightCpu(
        [0.6, 0.6, 0.6],
        [0.6, 0.6, 0.6],
        [0.6, 0.6, 0.6],
        [0.4, 0.4, 0.4],
        [0.6, 0.6, 0.6],
        1.0,
      );
      expect(mid.lobe).toBeLessThan(0);
      expect(mid.lobe).toBeGreaterThanOrEqual(RCAS_MAX_NEGATIVE_LOBE);
      expect(mid.weight).toBeGreaterThan(0);
      expect(mid.rgb[0]).toBeGreaterThan(0.6);
      expect(mid.rgb[0]).toBeLessThanOrEqual(1.0);

      // 3. Hard 0 -> 1 step edge: contrast limiter suppresses negative lobe to 0 -> zero halo/clip
      const stepHigh = evaluateRcasContrastWeightCpu(
        [1, 1, 1],
        [1, 1, 1],
        [1, 1, 1],
        [0, 0, 0],
        [1, 1, 1],
        1.0,
      );
      expect(stepHigh.lobe).toBe(0);
      expect(stepHigh.rgb).toEqual([1, 1, 1]);

      const stepLow = evaluateRcasContrastWeightCpu(
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
        [1, 1, 1],
        [0, 0, 0],
        1.0,
      );
      expect(stepLow.lobe).toBe(0);
      expect(stepLow.rgb).toEqual([0, 0, 0]);

      // 4. Flat black (0,0,0) and flat white (1,1,1) -> zero NaN
      const black = evaluateRcasContrastWeightCpu([0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], 1.0);
      const white = evaluateRcasContrastWeightCpu([1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1], 1.0);
      expect(black.rgb).toEqual([0, 0, 0]);
      expect(white.rgb).toEqual([1, 1, 1]);
    });

    it('compiles applyRcasSharpenNode & EngineRcasNode in WGSL and GLSL with 0 overhead at sharpness=0', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const scenePassNode = pass(scene, camera);
      const baseColor = scenePassNode.getTextureNode('output') as unknown as Node<'vec4'>;

      // Helper bypasses completely when sharpness === 0
      const bypassed = createRcasPassNode(baseColor, 0);
      expect(bypassed).toBe(baseColor);

      const inactiveRcas = new EngineRcasNode(baseColor, 0.0);
      expect(inactiveRcas.isActive).toBe(false);
      expect(inactiveRcas.renderTarget).toBeNull();
      expect(inactiveRcas.getVramBytes(1280, 720)).toBe(0);
      inactiveRcas.dispose();

      // Active RCAS allocates RGBA8 RT and compiles 5-tap Rec.709 RCAS in WGSL & GLSL
      for (const [BuilderCls, isWebGPU, reversed] of [
        [WGSLNodeBuilder, true, true],
        [GLSLNodeBuilder, false, true],
        [GLSLNodeBuilder, false, false],
      ] as const) {
        const sharpnessUniform = uniform(0.45);
        const ldrRtt = rtt(baseColor, null, null, {
          type: THREE.UnsignedByteType,
          depthBuffer: false,
        });
        const sharpenNode = applyRcasSharpenNode(ldrRtt, sharpnessUniform);

        const mat = new MeshStandardNodeMaterial();
        mat.fragmentNode = sharpenNode as unknown as Node<'vec4'>;
        const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);

        const shader = buildShader(BuilderCls, isWebGPU, reversed, scene, mat, quad, camera);
        expect(shader.fragmentShader).toContain('0.2126'); // Rec.709 R
        expect(shader.fragmentShader).toContain('0.7152'); // Rec.709 G
        expect(shader.fragmentShader).toContain('0.0722'); // Rec.709 B
        expect(shader.fragmentShader).toContain('-0.1875'); // RCAS negative lobe cap

        // EngineRcasNode active mode over non-texture post-AA Node (allocates RGBA8 RT)
        const postAaNode = vec4(baseColor.rgb, 1.0) as unknown as Node<'vec4'>;
        const activeRcas = createRcasPassNode(postAaNode, 0.35) as EngineRcasNode;
        expect(activeRcas).toBeInstanceOf(EngineRcasNode);
        expect(activeRcas.isActive).toBe(true);
        expect(activeRcas.renderTarget).not.toBeNull();
        expect(activeRcas.renderTarget!.texture.type).toBe(THREE.UnsignedByteType);
        expect(activeRcas.getVramBytes(1280, 720)).toBe(1280 * 720 * 4);

        // Zero-copy TextureNode fast path allocates 0 extra RT bytes
        const texRcas = createRcasPassNode(baseColor, 0.35) as EngineRcasNode;
        expect(texRcas).toBeInstanceOf(EngineRcasNode);
        expect(texRcas.isActive).toBe(true);
        expect(texRcas.renderTarget).toBeNull();
        expect(texRcas.getVramBytes(1280, 720)).toBe(0);
        texRcas.dispose();

        const rcasMat = new MeshStandardNodeMaterial();
        rcasMat.fragmentNode = activeRcas as unknown as Node<'vec4'>;
        const rcasShader = buildShader(BuilderCls, isWebGPU, reversed, scene, rcasMat, quad, camera);
        expect(rcasShader.fragmentShader).toContain('0.2126');
        expect(rcasShader.fragmentShader).toContain('-0.1875');

        expect(activeRcas.setSharpness(0)).toBe(true);
        expect(activeRcas.isActive).toBe(false);
        expect(activeRcas.getVramBytes(1280, 720)).toBe(0);

        // Verify updateBefore does 0 renders when sharpness=0 and 1 capture render when active
        const rcasMockRenderer = makeMockNodeBuilderRenderer(isWebGPU, reversed);
        const rcasRenderSpy = vi.fn();
        (rcasMockRenderer as unknown as { setScissorTest: ReturnType<typeof vi.fn> }).setScissorTest =
          vi.fn();
        (rcasMockRenderer as unknown as { render: ReturnType<typeof vi.fn> }).render = rcasRenderSpy;
        (rcasMockRenderer as unknown as { getDrawingBufferSize: (v: THREE.Vector2) => THREE.Vector2 }).getDrawingBufferSize =
          (v: THREE.Vector2) => v.set(1280, 720);
        activeRcas.updateBefore({ renderer: rcasMockRenderer } as never);
        expect(rcasRenderSpy).toHaveBeenCalledTimes(0);

        expect(activeRcas.setSharpness(0.5)).toBe(true);
        activeRcas.updateBefore({ renderer: rcasMockRenderer } as never);
        expect(rcasRenderSpy).toHaveBeenCalledTimes(1);

        quad.geometry.dispose();
        mat.dispose();
        rcasMat.dispose();
        ldrRtt.dispose();
        activeRcas.dispose();
      }

      scenePassNode.dispose();
    });
  });
});
