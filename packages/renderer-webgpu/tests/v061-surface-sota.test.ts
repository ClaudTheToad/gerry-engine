import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { float, normalView } from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';
import {
  ClusteredLightingSystem,
  CohortIndirectCuller,
  PROCEDURAL_MATERIAL_PRESETS,
  PROCEDURAL_MATERIAL_PRESET_NAMES,
  ProceduralPbrAssetCatalog,
  STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS,
  StaticWorldChunkBuilder,
  VAT_ASSET_FORMAT,
  acquireProceduralMaterialPreset,
  createCohortNodeMaterial,
  createCohortShell,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  createProceduralMaterialPreset,
  createProceduralPbrTextureSet,
  createVatAssetFromArrays,
  createVatBindingFromAsset,
  getProceduralMaterialPresetPoolRefCount,
  parseVatMetadata,
  releaseProceduralMaterialPreset,
} from '../src/index.js';
import { buildStandardUvPbrNodeMaterial } from '../src/static-world.js';
import {
  applyAnimVariationAndFxToMaterial,
  applyCurvatureWearAndCavity,
  applyMicroDetailSurfaceGradient,
  applyWorldMacroBreakup,
} from '../src/tsl-surface-quality.js';
import type { AnimFxMode, ProceduralMaterialPresetName } from '../src/types.js';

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

describe('Gerry Engine v0.6.1 Feat D Surface SOTA & 3 New Presets', () => {
  it('synthesizes all 9 presets deterministically (seenAlbedos.size === 9), enforces Toksvig roughness floor, and preserves ref-counting', () => {
    expect(PROCEDURAL_MATERIAL_PRESET_NAMES).toHaveLength(9);
    expect(PROCEDURAL_MATERIAL_PRESET_NAMES).toEqual([
      'concrete',
      'wet-asphalt',
      'brushed-metal',
      'industrial-grate',
      'painted-steel',
      'matte-ceramic',
      'terracotta',
      'anodized-metal',
      'weathered-concrete',
    ]);

    expect(PROCEDURAL_MATERIAL_PRESETS.concrete.diffuseRoughness).toBeCloseTo(0.72, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS['matte-ceramic'].diffuseRoughness).toBeCloseTo(0.55, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS['wet-asphalt'].diffuseRoughness).toBeCloseTo(0.75, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS.terracotta.roughness).toBeCloseTo(0.78, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS.terracotta.diffuseRoughness).toBeCloseTo(0.82, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS['anodized-metal'].roughness).toBeCloseTo(0.32, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS['anodized-metal'].metalness).toBeCloseTo(0.94, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS['anodized-metal'].diffuseRoughness).toBe(0);
    expect(PROCEDURAL_MATERIAL_PRESETS['weathered-concrete'].roughness).toBeCloseTo(0.86, 5);
    expect(PROCEDURAL_MATERIAL_PRESETS['weathered-concrete'].diffuseRoughness).toBeCloseTo(0.85, 5);

    const catalog = new ProceduralPbrAssetCatalog(64);
    const seenAlbedos = new Set<string>();

    for (const preset of PROCEDURAL_MATERIAL_PRESET_NAMES) {
      const a = acquireProceduralMaterialPreset(preset, 64);
      const b = createProceduralMaterialPreset(preset, 64);
      expect(getProceduralMaterialPresetPoolRefCount(preset, 64)).toBe(2);
      expect(a.albedoMap).toBe(b.albedoMap);
      expect(a.normalMap).toBe(b.normalMap);
      expect(a.ormMap).toBe(b.ormMap);

      const spec = catalog.getPresetMaterialSpec(preset);
      expect(spec.diffuseRoughness).toBeCloseTo(
        PROCEDURAL_MATERIAL_PRESETS[preset].diffuseRoughness,
        5,
      );

      seenAlbedos.add(
        Array.from((a.albedoMap.image.data as Uint8Array).subarray(0, 64)).join(','),
      );
      a.dispose();
      releaseProceduralMaterialPreset(b);
      // `catalog` still holds 1 refCount for its cached preset spec until `catalog.dispose()`
      expect(getProceduralMaterialPresetPoolRefCount(preset, 64)).toBe(1);
    }
    expect(seenAlbedos.size).toBe(9);
    catalog.dispose();
    for (const preset of PROCEDURAL_MATERIAL_PRESET_NAMES) {
      expect(getProceduralMaterialPresetPoolRefCount(preset, 64)).toBe(0);
    }

    // Physical sanity checks across wet-asphalt, brushed-metal, terracotta, anodized-metal, weathered-concrete
    const wet = createProceduralMaterialPreset('wet-asphalt', 64);
    const wetOrm = wet.ormMap.image.data as Uint8Array;
    let minR = 255;
    let maxR = 0;
    for (let i = 1; i < wetOrm.length; i += 4) {
      if (wetOrm[i]! < minR) minR = wetOrm[i]!;
      if (wetOrm[i]! > maxR) maxR = wetOrm[i]!;
    }
    expect(minR / 255).toBeLessThan(0.25);
    expect(maxR / 255).toBeGreaterThan(0.65);
    wet.dispose();

    const brushed = createProceduralMaterialPreset('brushed-metal', 32);
    expect((brushed.ormMap.image.data as Uint8Array)[2]! / 255).toBeGreaterThan(0.8);
    brushed.dispose();

    const terra = createProceduralMaterialPreset('terracotta', 64);
    const terraRgb = terra.albedoMap.image.data as Uint8Array;
    // Warm clay: average R > G > B
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let i = 0; i < terraRgb.length; i += 4) {
      sumR += terraRgb[i]!;
      sumG += terraRgb[i + 1]!;
      sumB += terraRgb[i + 2]!;
    }
    expect(sumR).toBeGreaterThan(sumG);
    expect(sumG).toBeGreaterThan(sumB);
    terra.dispose();

    const anod = createProceduralMaterialPreset('anodized-metal', 64);
    const anodOrm = anod.ormMap.image.data as Uint8Array;
    expect(anodOrm[6]! / 255).toBeGreaterThan(0.85);
    anod.dispose();

    const wConcrete = createProceduralMaterialPreset('weathered-concrete', 64);
    const wcOrm = wConcrete.ormMap.image.data as Uint8Array;
    let wcRoughSum = 0;
    for (let i = 1; i < wcOrm.length; i += 4) wcRoughSum += wcOrm[i]!;
    expect(wcRoughSum / (wcOrm.length / 4) / 255).toBeGreaterThan(0.75);
    wConcrete.dispose();

    // Toksvig pre-bake: strong height bumps raise ORM roughness & enforce >= 0.045 floor
    const flatSet = createProceduralPbrTextureSet({
      size: 32,
      baseRgb: [160, 160, 160],
      roughness: 0.0,
      metalness: 0.0,
      bumpStrength: 0.0,
      seed: 12,
    });
    const bumpySet = createProceduralPbrTextureSet({
      size: 32,
      baseRgb: [160, 160, 160],
      roughness: 0.15,
      metalness: 0.0,
      bumpStrength: 4.5,
      seed: 12,
    });
    const flatOrm = flatSet.ormMap.image.data as Uint8Array;
    const bumpyOrm = bumpySet.ormMap.image.data as Uint8Array;
    let flatMin = 255;
    let bumpyAvg = 0;
    for (let i = 1; i < flatOrm.length; i += 4) {
      if (flatOrm[i]! < flatMin) flatMin = flatOrm[i]!;
      bumpyAvg += bumpyOrm[i]!;
    }
    expect(flatMin / 255).toBeGreaterThanOrEqual(0.043);
    expect(bumpyAvg / (bumpyOrm.length / 4) / 255).toBeGreaterThan(0.22);
    flatSet.dispose();
    bumpySet.dispose();
    catalog.dispose();
  });

  it('gates BRDF_EON MeshPhysicalNodeMaterial strictly to diffuseRoughness > 0, drives wet-asphalt roughness-linked EON, and keeps WebGL2 < 16 samplers & mobile <= 3 taps', () => {
    const geom = makeIndexedQuadGeometry();
    const gpuStore = createDualTierStorageResources(true);
    const glStore = createDualTierStorageResources(false);

    // 1. Cohort gating: smooth/metallic -> MeshStandardNodeMaterial; rough matte -> MeshPhysicalNodeMaterial
    const metalCohort = createCohortNodeMaterial(
      { name: 'AnodizedMetal', materialPreset: 'anodized-metal' },
      gpuStore,
      null,
      null,
      null,
      'high-60hz',
    );
    expect(metalCohort.material).toBeInstanceOf(MeshStandardNodeMaterial);
    expect(
      (metalCohort.material as unknown as { isMeshPhysicalNodeMaterial?: boolean })
        .isMeshPhysicalNodeMaterial,
    ).toBeUndefined();
    metalCohort.material.dispose();

    const terraCohort = createCohortNodeMaterial(
      { name: 'TerracottaEon', materialPreset: 'terracotta' },
      gpuStore,
      null,
      null,
      null,
      'high-60hz',
    );
    expect(terraCohort.material).toBeInstanceOf(MeshPhysicalNodeMaterial);
    expect(
      (terraCohort.material as unknown as { isMeshStandardNodeMaterial?: boolean })
        .isMeshStandardNodeMaterial,
    ).toBe(true);
    expect(
      (terraCohort.material as unknown as { diffuseRoughness: number }).diffuseRoughness,
    ).toBeCloseTo(0.82, 5);
    terraCohort.material.dispose();

    const wetCohort = createCohortNodeMaterial(
      { name: 'WetAsphaltEon', materialPreset: 'wet-asphalt' },
      glStore,
      null,
      null,
      null,
      'competitive-120hz',
    );
    expect(wetCohort.material).toBeInstanceOf(MeshPhysicalNodeMaterial);
    expect(
      (wetCohort.material as unknown as { diffuseRoughnessNode: unknown }).diffuseRoughnessNode,
    ).not.toBeNull();
    wetCohort.material.dispose();

    // 2. Static world gating + WebGL2 worst-case sampler ceiling (< 16) + Mobile tap ceiling (<= 3)
    const stdSrc = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const brushedStatic = buildStandardUvPbrNodeMaterial(stdSrc, 'high-60hz', null, {
      isWebGPU: true,
      materialPreset: 'brushed-metal',
    });
    expect(
      (brushedStatic.material as unknown as { isMeshPhysicalNodeMaterial?: boolean })
        .isMeshPhysicalNodeMaterial,
    ).toBeUndefined();
    brushedStatic.material.dispose();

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
    const glEonSrc = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveMap: emissiveTex,
    });
    const glEonStatic = buildStandardUvPbrNodeMaterial(glEonSrc, 'competitive-120hz', glClustered, {
      isWebGPU: false,
      materialPreset: 'weathered-concrete',
      antiTiling: 'hex',
    });
    expect(glEonStatic.material).toBeInstanceOf(MeshPhysicalNodeMaterial);
    const glEonMesh = new THREE.Mesh(geom, glEonStatic.material);
    glEonMesh.receiveShadow = true;
    const glEonGlsl = buildShader(GLSLNodeBuilder, glEonMesh, glEonStatic.material, false, {
      scene: glScene,
      lightsNode: glLights,
      withCsm: true,
    });
    expect(countActiveGlslSamplers(glEonGlsl.fragmentShader).length).toBeLessThan(16);
    expect(glEonGlsl.fragmentShader).toContain('0.0714429953');
    // Macro breakup + micro-detail + curvature active on Desktop WebGL2 (0 extra samplers!)
    expect(glEonGlsl.fragmentShader).toContain('0.12');
    expect(glEonGlsl.fragmentShader).toMatch(/\b30\.0\b/);
    expect(glEonGlsl.fragmentShader).toContain('v_normalWorldGeometry');
    // Normal map + micro-detail compose cleanly without dropping normalMap
    expect(glEonGlsl.fragmentShader).toContain('TBNViewMatrix');

    // WebGPU EON compilation check
    const gpuScene = new THREE.Scene();
    gpuScene.add(sun);
    const gpuEonStatic = buildStandardUvPbrNodeMaterial(stdSrc, 'high-60hz', null, {
      isWebGPU: true,
      materialPreset: 'terracotta',
      antiTiling: 'hex',
    });
    const gpuEonWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, gpuEonStatic.material),
      gpuEonStatic.material,
      true,
      { scene: gpuScene, lightsNode: new LightsNode().setLights([sun]) },
    );
    expect(gpuEonWgsl.fragmentShader).toContain('0.0714429953');
    expect((gpuEonWgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBe(9);
    expect(gpuEonWgsl.fragmentShader).toMatch(/\b30\.0\b/);
    gpuEonStatic.material.dispose();

    // wet-asphalt static world drives diffuseRoughnessNode proportionally
    const wetStatic = buildStandardUvPbrNodeMaterial(stdSrc, 'competitive-120hz', null, {
      isWebGPU: false,
      materialPreset: 'wet-asphalt',
    });
    expect(wetStatic.material).toBeInstanceOf(MeshPhysicalNodeMaterial);
    expect(
      (wetStatic.material as unknown as { diffuseRoughnessNode: unknown }).diffuseRoughnessNode,
    ).not.toBeNull();
    wetStatic.material.dispose();

    // Mobile-balanced static world: <= 3 taps, EON compiles cleanly, skips microDetail & curvature by default
    const mobStatic = buildStandardUvPbrNodeMaterial(stdSrc, 'mobile-balanced', null, {
      isWebGPU: true,
      materialPreset: 'terracotta',
      antiTiling: 'hex',
    });
    expect(mobStatic.tapsPerFragment).toBeLessThanOrEqual(STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS);
    const mobWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, mobStatic.material),
      mobStatic.material,
      true,
      { scene: gpuScene, lightsNode: new LightsNode().setLights([sun]) },
    );
    expect(mobWgsl.fragmentShader).not.toContain('textureSampleGrad');
    expect(mobWgsl.fragmentShader).toContain('0.12');
    expect(mobWgsl.fragmentShader).not.toMatch(/\b30\.0\b/);
    expect(mobWgsl.fragmentShader).not.toContain('v_normalWorldGeometry');
    mobStatic.material.dispose();

    csm.dispose();
    glEonStatic.material.dispose();
    emissiveTex.dispose();
    glEonSrc.dispose();
    stdSrc.dispose();
    glClustered.dispose();
    gpuStore.dispose();
    glStore.dispose();
    geom.dispose();
  });

  it('compiles applyMicroDetailSurfaceGradient, applyWorldMacroBreakup, and applyCurvatureWearAndCavity in WGSL & GLSL with 0 samplers and silhouette/attribute guards', () => {
    const geom = makeIndexedQuadGeometry();
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight(0xffffff, 1.5);
    scene.add(sun);
    const lightsNode = new LightsNode().setLights([sun]);

    const mat = new MeshStandardNodeMaterial({ color: 0x8090a0, roughness: 0.5 });
    applyWorldMacroBreakup(mat, 1.0);
    // Idempotency guard
    const colorNodeAfterFirstMacro = mat.colorNode;
    applyWorldMacroBreakup(mat, 1.0);
    expect(mat.colorNode).toBe(colorNodeAfterFirstMacro);

    mat.normalNode = applyMicroDetailSurfaceGradient(normalView, 16.0, 0.16) as never;
    applyCurvatureWearAndCavity(mat, {
      wearStrength: 0.35,
      cavityAoStrength: 0.4,
      wearColor: 0xd0d8e0,
    });
    // Cavity AO populates mat.aoNode so r188 Lagarde Specular Occlusion is compiled
    expect(mat.aoNode).not.toBeNull();

    const mesh = new THREE.Mesh(geom, mat);
    const wgsl = buildShader(WGSLNodeBuilder, mesh, mat, true, { scene, lightsNode });
    const glsl = buildShader(GLSLNodeBuilder, mesh, mat, false, { scene, lightsNode });

    for (const [label, frag] of [
      ['wgsl', wgsl.fragmentShader],
      ['glsl', glsl.fragmentShader],
    ] as const) {
      expect(frag, `${label}: macro freq`).toContain('0.12');
      expect(frag, `${label}: micro hermite deriv`).toMatch(/\b30\.0\b/);
      expect(frag, `${label}: nyquist fade`).toContain('0.25');
      expect(frag, `${label}: nyquist fade`).toContain('0.85');
      expect(frag, `${label}: curvature world normal`).toContain('v_normalWorldGeometry');
      expect(frag, `${label}: cavity clamp`).toContain('0.45');
      expect(frag, `${label}: silhouette guard`).toContain('0.28');
      // Lagarde Specular Occlusion activated by mat.aoNode
      expect(frag, `${label}: Lagarde SO`).toContain('-16.0');
    }
    expect(countActiveGlslSamplers(glsl.fragmentShader).length).toBeLessThan(16);

    // Zero-strength micro-detail passes through cleanly without noise ALU
    const zeroMicroMat = new MeshStandardNodeMaterial();
    zeroMicroMat.normalNode = applyMicroDetailSurfaceGradient(normalView, 14.0, 0.0) as never;
    const zeroMicroWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, zeroMicroMat),
      zeroMicroMat,
      true,
      { scene, lightsNode },
    );
    expect(zeroMicroWgsl.fragmentShader).not.toMatch(/\b30\.0\b/);
    zeroMicroMat.dispose();

    // StaticWorldChunkBuilder override separation: differing microDetail/curvature/macroBreakup do not merge buckets
    const sw = new StaticWorldChunkBuilder('high-60hz', null, false);
    const mA = new THREE.MeshStandardMaterial({ name: 'MatA', color: 0x888888 });
    const mB = new THREE.MeshStandardMaterial({ name: 'MatB', color: 0x888888 });
    const grp = new THREE.Group();
    grp.add(new THREE.Mesh(geom, mA), new THREE.Mesh(geom, mB));
    const chunk = sw.buildChunk(grp, {
      chunkId: 'sota-overrides',
      materialOverrides: {
        MatA: {
          materialPreset: 'terracotta',
          microDetail: true,
          curvatureWear: true,
          macroBreakup: true,
        },
        MatB: {
          materialPreset: 'terracotta',
          microDetail: false,
          curvatureWear: false,
          macroBreakup: false,
        },
      },
    });
    expect(chunk.drawCallCount).toBe(2);
    expect(chunk.materials[0]!.normalNode).not.toBeNull();
    expect(chunk.materials[0]!.aoNode).not.toBeNull();
    expect(chunk.materials[1]!.normalNode).toBeNull();
    sw.dispose();
    mA.dispose();
    mB.dispose();

    // Missing normal attribute safety on applyCurvatureWearAndCavity
    const noNormGeom = new THREE.BufferGeometry();
    noNormGeom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3),
    );
    const noNormMat = new MeshStandardNodeMaterial({ color: 0xffffff });
    applyCurvatureWearAndCavity(noNormMat, { wearStrength: 0.3, cavityAoStrength: 0.3 });
    expect(() =>
      buildShader(WGSLNodeBuilder, new THREE.Mesh(noNormGeom, noNormMat), noNormMat, true, {
        scene,
        lightsNode,
      }),
    ).not.toThrow();

    noNormMat.dispose();
    noNormGeom.dispose();
    mat.dispose();
    geom.dispose();
  });

  it('compiles all 4 AnimFxModes (hit-flash, dissolve, damage-scorch, emissive-pulse) in WGSL & GLSL with 0 extra SSBO reads and < 16 WebGL2 samplers', () => {
    const geom = makeIndexedQuadGeometry();
    const meta = parseVatMetadata({
      format: VAT_ASSET_FORMAT,
      vertexCount: 4,
      texWidth: 4,
      texHeight: 8,
      posScale: 1,
      clips: [{ id: 0, name: 'idle', firstFrame: 0, frameCount: 4, loop: true }],
    });
    const vatAsset = createVatAssetFromArrays(
      meta,
      new Float32Array(4 * 8 * 4),
      new Uint8Array(4 * 8 * 2),
      THREE.RGFormat,
    );
    const vatBinding = createVatBindingFromAsset(vatAsset);
    const modes: readonly AnimFxMode[] = [
      'hit-flash',
      'dissolve',
      'damage-scorch',
      'emissive-pulse',
    ];

    for (const fxMode of modes) {
      for (const [BuilderCls, isWebGPU] of [
        [WGSLNodeBuilder, true],
        [GLSLNodeBuilder, false],
      ] as const) {
        const storageRes = createDualTierStorageResources(isWebGPU);
        const animRes = createDualTierAnimStorageResources(isWebGPU);
        const clustered = new ClusteredLightingSystem(isWebGPU, 'high-60hz');
        const culler = isWebGPU ? new CohortIndirectCuller(storageRes, 8, 256) : null;
        const scene = new THREE.Scene();
        scene.add(clustered.lightMarker);
        const lightsNode = new LightsNode().setLights([clustered.lightMarker]);

        const shell = createCohortShell(
          0,
          0,
          geom,
          {
            name: `FxMode_${fxMode}`,
            vat: vatBinding,
            materialPreset: 'painted-steel',
            fxMode,
            dissolveScale: 5.0,
            fxFlashColor: 0xff6622,
            fxFlashIntensity: 3.5,
          },
          storageRes,
          true,
          true,
          animRes,
          clustered,
          culler?.binding ?? null,
          'high-60hz',
        );

        if (fxMode === 'dissolve') {
          expect(shell.material.maskNode).not.toBeNull();
          expect(shell.material.maskShadowNode).not.toBeNull();
        } else {
          expect(shell.material.maskNode).toBeNull();
        }

        const { vertexShader, fragmentShader } = buildShader(
          BuilderCls,
          shell.mesh,
          shell.material,
          isWebGPU,
          { scene, lightsNode },
        );

        // Strictly 1 RenderAnimRecord read in vertex shader, 0 in fragment shader
        const animAssigns = vertexShader.match(/cohortAnimRec\s*=\s*([^;]+);/g) ?? [];
        expect(animAssigns).toHaveLength(1);
        expect(fragmentShader).not.toContain('cohortAnimRec');
        expect(fragmentShader).not.toContain('vCohortShadowDissolveFx');

        if (fxMode === 'hit-flash') {
          expect(fragmentShader).toContain('0.65');
          expect(fragmentShader).toContain('0.35');
        } else if (fxMode === 'dissolve') {
          expect(fragmentShader).toContain('discard');
          expect(fragmentShader).toContain('0.12');
        } else if (fxMode === 'damage-scorch') {
          expect(fragmentShader).toContain('0.95');
          expect(fragmentShader).toContain('0.55');
        } else if (fxMode === 'emissive-pulse') {
          expect(fragmentShader).toContain('vCohortAnimVarFx');
        }

        if (!isWebGPU) {
          expect(countActiveGlslSamplers(fragmentShader).length).toBeLessThan(16);
        }

        shell.instancedGeometry.dispose();
        shell.material.dispose();
        clustered.dispose();
        culler?.dispose();
        animRes.dispose();
        storageRes.dispose();
      }
    }

    // Standalone applyAnimVariationAndFxToMaterial preserves default 'hit-flash' backwards-compat
    const standalone = new MeshStandardNodeMaterial({ color: 0xffffff });
    applyAnimVariationAndFxToMaterial(standalone, float(5), float(0.4));
    expect(standalone.maskNode).toBeNull();
    expect(standalone.userData.animVariationFxApplied).toBe(true);
    standalone.dispose();

    vatAsset.dispose();
    geom.dispose();
  });
});
