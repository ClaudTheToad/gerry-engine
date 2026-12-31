import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import {
  Fn,
  bool,
  float,
  normalWorld,
  positionWorld,
  uniform,
  vec4,
} from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';
import { ClusteredLightingSystem } from '../src/clustered-lighting.js';
import { buildStandardUvPbrNodeMaterial } from '../src/static-world.js';
import {
  SH9_C1,
  SH9_C2,
  SH9_C3,
  SH9_C4,
  SH9_C5,
  SH9_MAX_PROBES,
  SH9_Y00,
  Sh9ProbeVolumeSet,
  createFoundryDefaultSh9Probes,
  evaluateSh9IrradianceCpu,
  packSh9SloanMatrices,
  projectDirectionalAndHemiToSh9,
  type Sh9Coeffs9Rgb,
} from '../src/tsl-sh9-probes.js';
import {
  applyIgnLodCrossFadeNode,
  computeLodCrossFadeCoverage,
  createIgnLodCrossFadeMaskNode,
  createLodFadeBandUniform,
  evalIgnCpu,
  shouldKeepLodCrossFadePixelCpu,
} from '../src/tsl-lod-fade.js';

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
  mesh: THREE.Object3D,
  material: THREE.Material,
  isWebGPU: boolean,
  options?: {
    scene?: THREE.Scene;
    lightsNode?: LightsNode;
    withCsm?: boolean;
  },
): { vertexShader: string; fragmentShader: string } {
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1200);
  const scene = options?.scene ?? new THREE.Scene();
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, true) as unknown as {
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
    context: Record<string, unknown>;
    build: () => void;
    vertexShader: string;
    fragmentShader: string;
  };
  builder.scene = scene;
  builder.material = material;
  builder.camera = camera;
  builder.lightsNode = options?.lightsNode ?? new LightsNode();
  builder.context.material = material;
  builder.build();
  return {
    vertexShader: builder.vertexShader,
    fragmentShader: builder.fragmentShader,
  };
}

function countActiveGlslSamplers(frag: string): string[] {
  const decls =
    frag.match(
      /uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?[ui]?sampler\w+\s+\w+\s*;/g,
    ) ?? [];
  return decls.filter((decl) => {
    const name = decl.replace(/;\s*$/, '').split(/\s+/).pop()!;
    const refs = frag.match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
    return refs.length > 1;
  });
}

function countWgslTextureBindings(frag: string): number {
  const textures = frag.match(/\btexture_(?:2d|3d|cube|depth|multisampled)\w*\b/g) ?? [];
  const samplers = frag.match(/:\s*sampler(?:_comparison)?\b/g) ?? [];
  return textures.length + samplers.length;
}

function makeIndexedQuadGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
      3,
    ),
  );
  geom.setAttribute(
    'normal',
    new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
  );
  geom.setAttribute(
    'uv',
    new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2),
  );
  geom.setIndex([0, 1, 2, 2, 3, 0]);
  return geom;
}

describe('Gerry Engine v0.6.1 Sprint 3 — SOTA-5 SH9 UBO Probes & SOTA-4 IGN LOD Cross-Fade', () => {
  describe('1. SOTA-5 Sloan SH9 Light Probes (Pure UBO, Zero Samplers)', () => {
    it('satisfies uniform white sphere DC invariance (pi * L00 * Y00 within 1e-4) and matches THREE.SphericalHarmonics3', () => {
      const l00Values = [0.5, 1.0, 2.0 / Math.sqrt(Math.PI), 2.0 * Math.sqrt(Math.PI), 3.25];
      const testNormals: readonly [number, number, number][] = [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
        [0, 0, 1],
        [0, 0, -1],
        [1, 1, 1],
        [-2, 3, -1],
      ];

      for (const l00 of l00Values) {
        const dcCoeffs: Sh9Coeffs9Rgb = [
          [l00, l00, l00],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
        ];
        const sloan = packSh9SloanMatrices(dcCoeffs);
        const expected = Math.PI * l00 * SH9_Y00;

        for (const n of testNormals) {
          const irr = evaluateSh9IrradianceCpu(sloan, n);
          expect(Math.abs(irr[0] - expected)).toBeLessThan(1e-4);
          expect(Math.abs(irr[1] - expected)).toBeLessThan(1e-4);
          expect(Math.abs(irr[2] - expected)).toBeLessThan(1e-4);
        }
      }

      // Uniform unit hemisphere sky = ground = [1, 1, 1] -> irradiance === 1.0 and pi * L00 * Y00
      const uniformHemi = projectDirectionalAndHemiToSh9(
        [0, 1, 0],
        [0, 0, 0],
        [1, 1, 1],
        [1, 1, 1],
      );
      const hemiSloan = packSh9SloanMatrices(uniformHemi);
      const expectedFromL00 = Math.PI * uniformHemi[0][0] * SH9_Y00;
      expect(expectedFromL00).toBeCloseTo(1.0, 5);
      for (const n of testNormals) {
        const irr = evaluateSh9IrradianceCpu(hemiSloan, n);
        expect(Math.abs(irr[0] - expectedFromL00)).toBeLessThan(1e-4);
        expect(Math.abs(irr[1] - expectedFromL00)).toBeLessThan(1e-4);
        expect(Math.abs(irr[2] - expectedFromL00)).toBeLessThan(1e-4);
      }

      // Parity against THREE.SphericalHarmonics3.getIrradianceAt for general 9-band SH
      const generalCoeffs: Sh9Coeffs9Rgb = [
        [1.4, 1.1, 0.9],
        [0.35, -0.15, 0.25],
        [-0.2, 0.4, -0.1],
        [0.5, 0.2, -0.3],
        [0.18, -0.09, 0.04],
        [-0.12, 0.22, 0.08],
        [0.24, -0.14, 0.05],
        [-0.07, 0.11, -0.19],
        [0.15, 0.06, -0.12],
      ];
      const sh3 = new THREE.SphericalHarmonics3().set(
        generalCoeffs.map(([r, g, b]) => new THREE.Vector3(r, g, b)),
      );
      const packed = packSh9SloanMatrices(generalCoeffs);
      const target = new THREE.Vector3();

      for (const rawN of testNormals) {
        const nVec = new THREE.Vector3(rawN[0], rawN[1], rawN[2]).normalize();
        sh3.getIrradianceAt(nVec, target);
        const sloanIrr = evaluateSh9IrradianceCpu(packed, nVec);
        expect(sloanIrr[0]).toBeCloseTo(Math.max(0, target.x), 5);
        expect(sloanIrr[1]).toBeCloseTo(Math.max(0, target.y), 5);
        expect(sloanIrr[2]).toBeCloseTo(Math.max(0, target.z), 5);
      }
    });

    it('aligns directional sun + hemisphere lobes accurately and provides Foundry bounce probes preset', () => {
      const sunDir: readonly [number, number, number] = [0.6, 0.8, 0.0];
      const sunOnly = projectDirectionalAndHemiToSh9(
        sunDir,
        [2.0, 1.0, 0.4],
        [0, 0, 0],
        [0, 0, 0],
      );
      const sloanSun = packSh9SloanMatrices(sunOnly);

      const towardSun = evaluateSh9IrradianceCpu(sloanSun, sunDir);
      const orthoSun = evaluateSh9IrradianceCpu(sloanSun, [-0.8, 0.6, 0.0]);
      const awaySun = evaluateSh9IrradianceCpu(sloanSun, [-0.6, -0.8, 0.0]);

      expect(towardSun[0]).toBeGreaterThan(2.0);
      expect(towardSun[0]).toBeGreaterThan(orthoSun[0] * 5.0);
      expect(towardSun[0]).toBeGreaterThan(awaySun[0] * 10.0);
      // Channel color ratio matches [2.0, 1.0, 0.4]
      expect(towardSun[0] / towardSun[1]).toBeCloseTo(2.0, 5);
      expect(towardSun[2] / towardSun[1]).toBeCloseTo(0.4, 5);

      // Hemisphere sky vs ground contrast
      const hemi = projectDirectionalAndHemiToSh9(
        [0, 1, 0],
        [0, 0, 0],
        [0.2, 0.5, 0.9],
        [0.6, 0.3, 0.1],
      );
      const sloanHemi = packSh9SloanMatrices(hemi);
      const upIrr = evaluateSh9IrradianceCpu(sloanHemi, [0, 1, 0]);
      const downIrr = evaluateSh9IrradianceCpu(sloanHemi, [0, -1, 0]);
      const sideIrr = evaluateSh9IrradianceCpu(sloanHemi, [1, 0, 0]);

      expect(upIrr[2]).toBeCloseTo(0.9, 5);
      expect(downIrr[0]).toBeCloseTo(0.6, 5);
      expect(sideIrr[0]).toBeCloseTo(0.4, 5);

      // Foundry preset produces deterministic bounce zones clamped <= SH9_MAX_PROBES
      const foundryProbes = createFoundryDefaultSh9Probes();
      expect(foundryProbes.length).toBeGreaterThanOrEqual(4);
      expect(foundryProbes.length).toBeLessThanOrEqual(SH9_MAX_PROBES);
      const probeSet = new Sh9ProbeVolumeSet(foundryProbes, 1.0);
      expect(probeSet.activeCount).toBe(foundryProbes.length);
      expect(probeSet.probeBounds).toHaveLength(SH9_MAX_PROBES);
      expect(probeSet.probeAr).toHaveLength(SH9_MAX_PROBES);
      expect(probeSet.probeC).toHaveLength(SH9_MAX_PROBES);

      // Interior occlusion chamber probe at (30, 2.6, -30) is dimmer & cooler than south forge
      const chamberIrr = probeSet.evaluateCpu([30, 2.6, -30], [0, 1, 0]);
      const yardIrr = probeSet.evaluateCpu([0, 3.0, 0], [0, 1, 0]);
      expect(yardIrr[0] + yardIrr[1] + yardIrr[2]).toBeGreaterThan(
        chamberIrr[0] + chamberIrr[1] + chamberIrr[2],
      );
      probeSet.dispose();
    });

    it('blends smoothly across overlapping probes, respects radius cutoff & activeCount=0 early-out, and clamps >= 0', () => {
      const probeA = packSh9SloanMatrices(
        projectDirectionalAndHemiToSh9([0, 1, 0], [0, 0, 0], [1, 0, 0], [1, 0, 0]),
      );
      const probeB = packSh9SloanMatrices(
        projectDirectionalAndHemiToSh9([0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 0, 1]),
      );

      const volumeSet = new Sh9ProbeVolumeSet([
        { id: 'red', center: [-10, 0, 0], radius: 20, sloan: probeA },
        { id: 'blue', center: [10, 0, 0], radius: 20, sloan: probeB },
      ]);

      // Probe A center dominates red; midpoint (0, 0, 0) is exact 50/50; Probe B center dominates blue
      const atA = volumeSet.evaluateCpu([-10, 0, 0], [0, 1, 0]);
      const atMid = volumeSet.evaluateCpu([0, 0, 0], [0, 1, 0]);
      const atB = volumeSet.evaluateCpu([10, 0, 0], [0, 1, 0]);

      expect(atA[0]).toBeGreaterThan(0.95);
      expect(atA[2]).toBeLessThan(0.05);
      expect(atMid[0]).toBeCloseTo(0.5, 5);
      expect(atMid[2]).toBeCloseTo(0.5, 5);
      expect(atB[2]).toBeGreaterThan(0.95);
      expect(atB[0]).toBeLessThan(0.05);

      // Walk smoothly from x = -10 -> x = +10: red monotonically decreases, blue monotonically increases, max step < 0.08
      let prevRed = atA[0];
      let prevBlue = atA[2];
      const steps = 40;
      for (let i = 1; i <= steps; i++) {
        const x = -10 + (20 * i) / steps;
        const irr = volumeSet.evaluateCpu([x, 0, 0], [0, 1, 0]);
        expect(irr[0]).toBeLessThanOrEqual(prevRed + 1e-6);
        expect(irr[2]).toBeGreaterThanOrEqual(prevBlue - 1e-6);
        expect(Math.abs(irr[0] - prevRed)).toBeLessThan(0.08);
        expect(Math.abs(irr[2] - prevBlue)).toBeLessThan(0.08);
        prevRed = irr[0];
        prevBlue = irr[2];
      }

      // Smooth fade to 0 at boundary of single probe without sudden pop
      const singleSet = new Sh9ProbeVolumeSet([
        { id: 'only', center: [0, 0, 0], radius: 10, sloan: probeA },
      ]);
      const insideCore = singleSet.evaluateCpu([4.5, 0, 0], [0, 1, 0]);
      const outerEdge = singleSet.evaluateCpu([9.5, 0, 0], [0, 1, 0]);
      const outside = singleSet.evaluateCpu([10.5, 0, 0], [0, 1, 0]);
      expect(insideCore[0]).toBeCloseTo(1.0, 5);
      expect(outerEdge[0]).toBeGreaterThan(0);
      expect(outerEdge[0]).toBeLessThan(0.15);
      expect(outside).toEqual([0, 0, 0]);

      // Intensity scaling & activeCount=0 early out
      volumeSet.setIntensity(0);
      expect(volumeSet.evaluateCpu([0, 0, 0], [0, 1, 0])).toEqual([0, 0, 0]);
      volumeSet.setIntensity(2.5);
      expect(volumeSet.evaluateCpu([0, 0, 0], [0, 1, 0])[0]).toBeCloseTo(1.25, 5);
      volumeSet.setProbes([]);
      expect(volumeSet.activeCount).toBe(0);
      expect(volumeSet.evaluateCpu([0, 0, 0], [0, 1, 0])).toEqual([0, 0, 0]);

      // Exceeding SH9_MAX_PROBES clamps cleanly to 8
      const tenProbes = Array.from({ length: 10 }, (_, idx) => ({
        id: `p${idx}`,
        center: [idx * 2, 0, 0] as const,
        radius: 5,
        sloan: probeA,
      }));
      expect(volumeSet.setProbes(tenProbes)).toBe(SH9_MAX_PROBES);
      expect(volumeSet.activeCount).toBe(SH9_MAX_PROBES);

      singleSet.dispose();
      volumeSet.dispose();
    });

    it('compiles sampleIrradianceNode on MeshStandardNodeMaterial in WGSL & GLSL with 0 added texture samplers (< 16 WebGL2 ceiling)', () => {
      const geom = makeIndexedQuadGeometry();
      const probeSet = new Sh9ProbeVolumeSet(createFoundryDefaultSh9Probes(), 1.0);

      for (const [BuilderCls, isWebGPU] of [
        [WGSLNodeBuilder, true],
        [GLSLNodeBuilder, false],
      ] as const) {
        const scene = new THREE.Scene();
        const sun = new THREE.DirectionalLight(0xfff7ed, 2.0);
        sun.position.set(10, 20, 10);
        scene.add(sun);
        const lightsNode = new LightsNode().setLights([sun]);

        const baseMat = new MeshStandardNodeMaterial({
          color: 0xc0c8d0,
          roughness: 0.65,
          metalness: 0.1,
        });
        const baseMesh = new THREE.Mesh(geom, baseMat);
        const baseShader = buildShader(BuilderCls, baseMesh, baseMat, isWebGPU, {
          scene,
          lightsNode,
        });

        const probeMat = new MeshStandardNodeMaterial({
          color: 0xc0c8d0,
          roughness: 0.65,
          metalness: 0.1,
        });
        probeSet.applyToNodeMaterial(
          probeMat,
          positionWorld as never,
          normalWorld as never,
        );
        // Idempotency guard
        const lmAfterFirst = probeMat.lightMapNode;
        probeSet.applyToNodeMaterial(probeMat);
        expect(probeMat.lightMapNode).toBe(lmAfterFirst);

        const probeMesh = new THREE.Mesh(geom, probeMat);
        const probeShader = buildShader(BuilderCls, probeMesh, probeMat, isWebGPU, {
          scene,
          lightsNode,
        });

        expect(probeShader.fragmentShader.length).toBeGreaterThan(
          baseShader.fragmentShader.length,
        );

        if (isWebGPU) {
          expect(countWgslTextureBindings(probeShader.fragmentShader)).toBe(
            countWgslTextureBindings(baseShader.fragmentShader),
          );
          expect(probeShader.fragmentShader).toMatch(/array<\s*vec4<f32>,\s*64\s*>/);
          // Single UBO binding added (stays safely beneath WebGPU maxUniformBuffersPerShaderStage=12)
          const baseUboCount = (baseShader.fragmentShader.match(/var<uniform>/g) ?? []).length;
          const probeUboCount = (probeShader.fragmentShader.match(/var<uniform>/g) ?? []).length;
          expect(probeUboCount - baseUboCount).toBe(1);
          expect(probeUboCount).toBeLessThanOrEqual(4);
        } else {
          expect(countActiveGlslSamplers(probeShader.fragmentShader).length).toBe(
            countActiveGlslSamplers(baseShader.fragmentShader).length,
          );
          expect(probeShader.fragmentShader).toMatch(/\[\s*64\s*\]/);
        }

        baseMat.dispose();
        probeMat.dispose();
      }

      // Worst-case WebGL2 & WebGPU PBR + Clustered Lighting + CSM + SH9 Probes + IGN LOD stays < 16 samplers & <= 12 UBOs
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
      const pbrSrc = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        emissive: 0xffffff,
        emissiveMap: emissiveTex,
      });

      const basePbr = buildStandardUvPbrNodeMaterial(pbrSrc, 'competitive-120hz', glClustered, {
        isWebGPU: false,
        materialPreset: 'concrete',
      });
      const baseGlsl = buildShader(
        GLSLNodeBuilder,
        Object.assign(new THREE.Mesh(geom, basePbr.material), { receiveShadow: true }),
        basePbr.material,
        false,
        { scene: glScene, lightsNode: glLights, withCsm: true },
      );
      const baseSamplers = countActiveGlslSamplers(baseGlsl.fragmentShader);

      const probedPbr = buildStandardUvPbrNodeMaterial(pbrSrc, 'competitive-120hz', glClustered, {
        isWebGPU: false,
        materialPreset: 'concrete',
      });
      probeSet.applyToNodeMaterial(probedPbr.material);
      applyIgnLodCrossFadeNode(probedPbr.material, {
        lodDistStart: 25,
        lodDistEnd: 35,
        mode: 'fade-out',
      });
      const probedGlsl = buildShader(
        GLSLNodeBuilder,
        Object.assign(new THREE.Mesh(geom, probedPbr.material), { receiveShadow: true }),
        probedPbr.material,
        false,
        { scene: glScene, lightsNode: glLights, withCsm: true },
      );
      const probedSamplers = countActiveGlslSamplers(probedGlsl.fragmentShader);

      expect(probedSamplers.length).toBe(baseSamplers.length);
      expect(probedSamplers.length).toBeLessThan(16);

      // WebGPU stacked UBO ceiling check (Clustered + CSM + SH9 + IGN LOD)
      const gpuClustered = new ClusteredLightingSystem(true, 'high-60hz', 0.1, 120, true);
      const gpuScene = new THREE.Scene();
      gpuScene.add(gpuClustered.lightMarker, sun, sun.target);
      const gpuLights = new LightsNode().setLights([gpuClustered.lightMarker, sun]);
      const gpuPbr = buildStandardUvPbrNodeMaterial(pbrSrc, 'high-60hz', gpuClustered, {
        isWebGPU: true,
        materialPreset: 'concrete',
      });
      probeSet.applyToNodeMaterial(gpuPbr.material);
      applyIgnLodCrossFadeNode(gpuPbr.material, {
        lodDistStart: 25,
        lodDistEnd: 35,
        mode: 'fade-in',
      });
      const gpuWgsl = buildShader(
        WGSLNodeBuilder,
        Object.assign(new THREE.Mesh(geom, gpuPbr.material), { receiveShadow: true }),
        gpuPbr.material,
        true,
        { scene: gpuScene, lightsNode: gpuLights, withCsm: true },
      );
      const gpuUboCount = (gpuWgsl.fragmentShader.match(/var<uniform>/g) ?? []).length;
      expect(gpuUboCount).toBeLessThanOrEqual(12);
      gpuPbr.material.dispose();
      gpuClustered.dispose();

      csm.dispose();
      basePbr.material.dispose();
      probedPbr.material.dispose();
      emissiveTex.dispose();
      pbrSrc.dispose();
      glClustered.dispose();
      probeSet.dispose();
      geom.dispose();

      // Silence unused constant lint if any
      expect(SH9_C1 + SH9_C2 + SH9_C3 + SH9_C4 + SH9_C5).toBeGreaterThan(2.5);
    });
  });

  describe('2. SOTA-4 IGN Dithered LOD Cross-Fade (Pure ALU, Depth Prepass Safe)', () => {
    it('evaluates deterministic IGN in [0, 1) and monotonic complementary [0, 1] LOD coverage', () => {
      // IGN values over 64x64 grid lie strictly in [0, 1) with mean near 0.5
      let ignSum = 0;
      const samples = 64 * 64;
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          const n = evalIgnCpu(x + 0.5, y + 0.5);
          expect(n).toBeGreaterThanOrEqual(0);
          expect(n).toBeLessThan(1);
          ignSum += n;
        }
      }
      expect(ignSum / samples).toBeGreaterThan(0.45);
      expect(ignSum / samples).toBeLessThan(0.55);

      // Coverage endpoints & monotonicity across [20, 30]
      expect(computeLodCrossFadeCoverage(10, 20, 30, 'fade-out')).toBe(1);
      expect(computeLodCrossFadeCoverage(20, 20, 30, 'fade-out')).toBe(1);
      expect(computeLodCrossFadeCoverage(25, 20, 30, 'fade-out')).toBeCloseTo(0.5, 6);
      expect(computeLodCrossFadeCoverage(30, 20, 30, 'fade-out')).toBe(0);
      expect(computeLodCrossFadeCoverage(45, 20, 30, 'fade-out')).toBe(0);

      expect(computeLodCrossFadeCoverage(10, 20, 30, 'fade-in')).toBe(0);
      expect(computeLodCrossFadeCoverage(20, 20, 30, 'fade-in')).toBe(0);
      expect(computeLodCrossFadeCoverage(25, 20, 30, 'fade-in')).toBeCloseTo(0.5, 6);
      expect(computeLodCrossFadeCoverage(30, 20, 30, 'fade-in')).toBe(1);
      expect(computeLodCrossFadeCoverage(45, 20, 30, 'fade-in')).toBe(1);

      let prevOut = 1.0;
      let prevIn = 0.0;
      for (let d = 18; d <= 32; d += 0.5) {
        const cOut = computeLodCrossFadeCoverage(d, 20, 30, 'fade-out');
        const cIn = computeLodCrossFadeCoverage(d, 20, 30, 'fade-in');
        expect(cOut).toBeGreaterThanOrEqual(0);
        expect(cOut).toBeLessThanOrEqual(1);
        expect(cIn).toBeGreaterThanOrEqual(0);
        expect(cIn).toBeLessThanOrEqual(1);
        expect(cOut).toBeLessThanOrEqual(prevOut + 1e-12);
        expect(cIn).toBeGreaterThanOrEqual(prevIn - 1e-12);
        expect(cOut + cIn).toBeCloseTo(1.0, 6);
        prevOut = cOut;
        prevIn = cIn;
      }

      // Complementary screen-door partition: LOD0 (fade-out) + LOD1 (fade-in) cover 100% of pixels with 0 overlap
      for (const dist of [19, 20, 22.5, 25, 27.5, 30, 31]) {
        let keptOutCount = 0;
        let keptInCount = 0;
        for (let y = 0; y < 32; y++) {
          for (let x = 0; x < 32; x++) {
            const keep0 = shouldKeepLodCrossFadePixelCpu(dist, 20, 30, 'fade-out', x, y);
            const keep1 = shouldKeepLodCrossFadePixelCpu(dist, 20, 30, 'fade-in', x, y);
            expect(keep0 !== keep1).toBe(true);
            if (keep0) keptOutCount++;
            if (keep1) keptInCount++;
          }
        }
        expect(keptOutCount + keptInCount).toBe(1024);
      }

      // keepOutsideZone avoids discarding outside [20, 30]
      expect(
        shouldKeepLodCrossFadePixelCpu(35, 20, 30, 'fade-out', 0, 0, { keepOutsideZone: true }),
      ).toBe(true);
      expect(
        shouldKeepLodCrossFadePixelCpu(15, 20, 30, 'fade-in', 0, 0, { keepOutsideZone: true }),
      ).toBe(true);
      expect(
        shouldKeepLodCrossFadePixelCpu(35, 20, 30, 'fade-out', 0, 0, { keepOutsideZone: false }),
      ).toBe(false);
    });

    it('preserves transparent=false, adds 0 texture samplers, and compiles cleanly in WGSL & GLSL', () => {
      const geom = makeIndexedQuadGeometry();
      const scene = new THREE.Scene();
      const sun = new THREE.DirectionalLight(0xffffff, 1.8);
      scene.add(sun);
      const lightsNode = new LightsNode().setLights([sun]);

      const uBand = createLodFadeBandUniform(24, 32);

      for (const [BuilderCls, isWebGPU] of [
        [WGSLNodeBuilder, true],
        [GLSLNodeBuilder, false],
      ] as const) {
        const baseMat = new MeshStandardNodeMaterial({ color: 0x90a0b0, roughness: 0.5 });
        const baseShader = buildShader(
          BuilderCls,
          new THREE.Mesh(geom, baseMat),
          baseMat,
          isWebGPU,
          { scene, lightsNode },
        );

        for (const mode of ['fade-out', 'fade-in'] as const) {
          const lodMat = new MeshStandardNodeMaterial({ color: 0x90a0b0, roughness: 0.5 });
          const returned = applyIgnLodCrossFadeNode(lodMat, {
            lodDistStart: 24,
            lodDistEnd: 32,
            mode,
            uFadeBand: uBand,
          });
          expect(returned).toBe(lodMat);
          expect(lodMat.transparent).toBe(false);
          expect(lodMat.alphaTest).toBe(0);
          expect(lodMat.maskNode).not.toBeNull();

          // Idempotency guard
          const maskRef = lodMat.maskNode;
          applyIgnLodCrossFadeNode(lodMat, {
            lodDistStart: 10,
            lodDistEnd: 15,
            mode: 'fade-in',
          });
          expect(lodMat.maskNode).toBe(maskRef);

          const lodShader = buildShader(
            BuilderCls,
            new THREE.Mesh(geom, lodMat),
            lodMat,
            isWebGPU,
            { scene, lightsNode },
          );

          expect(lodShader.fragmentShader).toContain('discard');
          // Exact Jimenez IGN constants present in shader
          expect(lodShader.fragmentShader).toContain('52.9829189');
          expect(lodShader.fragmentShader).toContain('0.06711056');
          expect(lodShader.fragmentShader).toContain('0.00583715');
          // Safe smoothstep ordering (min / max guard against lo >= hi UB)
          expect(lodShader.fragmentShader).toContain('smoothstep');

          if (isWebGPU) {
            expect(countWgslTextureBindings(lodShader.fragmentShader)).toBe(
              countWgslTextureBindings(baseShader.fragmentShader),
            );
          } else {
            expect(countActiveGlslSamplers(lodShader.fragmentShader).length).toBe(
              countActiveGlslSamplers(baseShader.fragmentShader).length,
            );
          }

          lodMat.dispose();
        }

        // keepOutsideZone variant compiles cleanly in both backends
        const keepOutsideMat = new MeshStandardNodeMaterial({ color: 0xffffff });
        applyIgnLodCrossFadeNode(keepOutsideMat, {
          lodDistStart: 18,
          lodDistEnd: 26,
          mode: 'fade-out',
          keepOutsideZone: true,
        });
        expect(keepOutsideMat.transparent).toBe(false);
        const keepShader = buildShader(
          BuilderCls,
          new THREE.Mesh(geom, keepOutsideMat),
          keepOutsideMat,
          isWebGPU,
          { scene, lightsNode },
        );
        expect(keepShader.fragmentShader).toContain('discard');
        keepOutsideMat.dispose();

        baseMat.dispose();
      }

      // Live band uniform mutation works without throwing or recompiling
      const uBandVal = (uBand as unknown as { value: THREE.Vector2 }).value;
      uBandVal.set(30, 40);
      expect(uBandVal.x).toBe(30);
      expect(uBandVal.y).toBe(40);

      // Mask node standalone factory check
      const maskOnly = createIgnLodCrossFadeMaskNode({
        lodDistStart: 12,
        lodDistEnd: 18,
        mode: 'fade-in',
      });
      expect(maskOnly).toBeDefined();

      // Vector4 uFadeBand + existing maskNode composition + MeshPhysicalNodeMaterial (concrete EON) + shadow mask check
      const customVec4Band = uniform(new THREE.Vector4(15, 25, 0, 0));
      const physSrc = new THREE.MeshStandardMaterial({ color: 0xffffff });
      const physPbr = buildStandardUvPbrNodeMaterial(physSrc, 'competitive-120hz', null, {
        isWebGPU: false,
        materialPreset: 'concrete',
      });
      physPbr.material.maskNode = float(1.0).greaterThan(float(0.5)) as never;
      applyIgnLodCrossFadeNode(physPbr.material, {
        lodDistStart: 15,
        lodDistEnd: 25,
        mode: 'fade-out',
        uFadeBand: customVec4Band as never,
      });
      expect(physPbr.material.transparent).toBe(false);
      expect(physPbr.material.maskShadowNode).not.toBeNull();
      const physGlsl = buildShader(
        GLSLNodeBuilder,
        new THREE.Mesh(geom, physPbr.material),
        physPbr.material,
        false,
        { scene, lightsNode },
      );
      expect(physGlsl.fragmentShader).toContain('discard');
      expect(countActiveGlslSamplers(physGlsl.fragmentShader).length).toBeLessThan(16);
      const physWgsl = buildShader(
        WGSLNodeBuilder,
        new THREE.Mesh(geom, physPbr.material),
        physPbr.material,
        true,
        { scene, lightsNode },
      );
      expect(physWgsl.fragmentShader).toContain('discard');

      // Direct maskShadowNode execution check (simulates shadow pass evaluation)
      const shadowMat = new MeshStandardNodeMaterial({ color: 0x000000 });
      shadowMat.colorNode = Fn(() => {
        bool(physPbr.material.maskShadowNode as never)
          .not()
          .discard();
        return vec4(0, 0, 0, 1);
      })() as never;
      expect(() =>
        buildShader(WGSLNodeBuilder, new THREE.Mesh(geom, shadowMat), shadowMat, true, {
          scene,
          lightsNode,
        }),
      ).not.toThrow();
      expect(() =>
        buildShader(GLSLNodeBuilder, new THREE.Mesh(geom, shadowMat), shadowMat, false, {
          scene,
          lightsNode,
        }),
      ).not.toThrow();

      // Direct sampleIrradianceNode emissiveNode wiring check
      const emissiveProbeSet = new Sh9ProbeVolumeSet(createFoundryDefaultSh9Probes(), 1.0);
      const directProbeMat = new MeshStandardNodeMaterial({ color: 0xffffff });
      directProbeMat.emissiveNode = emissiveProbeSet.sampleIrradianceNode(
        positionWorld as never,
        normalWorld as never,
      ) as never;
      expect(() =>
        buildShader(WGSLNodeBuilder, new THREE.Mesh(geom, directProbeMat), directProbeMat, true, {
          scene,
          lightsNode,
        }),
      ).not.toThrow();
      expect(() =>
        buildShader(GLSLNodeBuilder, new THREE.Mesh(geom, directProbeMat), directProbeMat, false, {
          scene,
          lightsNode,
        }),
      ).not.toThrow();
      directProbeMat.dispose();
      emissiveProbeSet.dispose();

      // Degenerate / inverted / NaN input guards on CPU helpers
      expect(computeLodCrossFadeCoverage(25, 30, 20, 'fade-out')).toBeCloseTo(0.5, 6);
      expect(computeLodCrossFadeCoverage(Number.NaN, 10, 20, 'fade-in')).toBe(0);
      expect(computeLodCrossFadeCoverage(20, 20, 20, 'fade-in')).toBe(0);
      expect(computeLodCrossFadeCoverage(20.01, 20, 20, 'fade-in')).toBe(1);
      expect(evalIgnCpu(Number.NaN, Number.POSITIVE_INFINITY)).toBe(0);

      shadowMat.dispose();
      physPbr.material.dispose();
      physSrc.dispose();
      geom.dispose();
    });
  });
});
