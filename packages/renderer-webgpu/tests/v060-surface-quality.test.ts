import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { float, uv, vec4 } from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';
import {
  ClusteredLightingSystem,
  ProceduralPbrAssetCatalog,
  StaticArchitectureBuilder,
  StaticWorldChunkBuilder,
  STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS,
  VAT_ASSET_FORMAT,
  createCohortNodeMaterial,
  createCohortShell,
  createDefaultStressArenaSpecs,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  createVatAssetFromArrays,
  createVatBindingFromAsset,
  parseVatMetadata,
} from '../src/index.js';
import {
  applyAnimVariationAndFxToMaterial,
  applyGeometricSpecularAA,
  sampleHexTiledNormalTexture,
  sampleHexTiledTexture,
} from '../src/tsl-surface-quality.js';
import {
  PROCEDURAL_MATERIAL_PRESETS,
  PROCEDURAL_MATERIAL_PRESET_NAMES,
  createProceduralMaterialPreset,
} from '../src/procedural-pbr-assets.js';
import { buildStandardUvPbrNodeMaterial } from '../src/static-world.js';
import type { ProceduralMaterialPresetName } from '../src/types.js';
import { cookMeshGlbBuffer } from '../../../tools/asset-cooker/gltf/cook-mesh.mjs';
import { parseCliArgs } from '../../../tools/asset-cooker/cli.mjs';
import { verifyCliCookerParity } from '../../../scripts/verify-packages.mjs';

const CLI_PATH = resolve(import.meta.dirname, '../../../tools/asset-cooker/cli.mjs');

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

function countActiveWgslTextures(frag: string): string[] {
  const decls = frag.match(/var\s+(\w+)\s*:\s*texture_2d\s*</g) ?? [];
  return decls.map((d) => d.replace(/^var\s+/, '').replace(/\s*:.*$/, ''));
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

function makePbrTestGlbWithNormalMap(roughnessFactor: number): Uint8Array {
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
    0, 0, 1,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 1, 0,
  ]);
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 1, 3, 1, 2, 3, 2, 0, 3]);

  const pngStub = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const align4 = (n: number) => (n + 3) & ~3;
  const parts = [
    new Uint8Array(positions.buffer),
    new Uint8Array(normals.buffer),
    new Uint8Array(uvs.buffer),
    new Uint8Array(indices.buffer),
    pngStub,
  ];
  const offsets: number[] = [];
  let cursor = 0;
  for (const p of parts) {
    offsets.push(cursor);
    cursor = align4(cursor + p.byteLength);
  }
  const bin = new Uint8Array(cursor);
  parts.forEach((p, i) => bin.set(p, offsets[i]!));

  const json = {
    asset: { version: '2.0', generator: 'v060-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'GlossyNode' }],
    meshes: [
      {
        name: 'GlossyMesh',
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: 'GlossyNormalMat',
        pbrMetallicRoughness: {
          baseColorFactor: [0.8, 0.85, 0.9, 1],
          metallicFactor: 0.9,
          roughnessFactor,
        },
        normalTexture: { index: 0 },
      },
      {
        name: 'MirrorNoNormalMat',
        pbrMetallicRoughness: {
          baseColorFactor: [0.95, 0.95, 0.95, 1],
          metallicFactor: 1.0,
          roughnessFactor: 0.02,
        },
      },
    ],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987 }],
    images: [{ mimeType: 'image/png', bufferView: 4 }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0]!, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[1]!, byteLength: normals.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[2]!, byteLength: uvs.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[3]!, byteLength: indices.byteLength, target: 34963 },
      { buffer: 0, byteOffset: offsets[4]!, byteLength: pngStub.byteLength },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 1],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 3, componentType: 5123, count: 12, type: 'SCALAR' },
    ],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = align4(jsonBytes.byteLength);
  const totalLen = 12 + 8 + jsonPad + 8 + bin.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPad; i++) out[20 + i] = 0x20;
  const binOff = 20 + jsonPad;
  dv.setUint32(binOff, bin.byteLength, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  out.set(bin, binOff + 8);
  return out;
}

describe('Gerry Engine v0.6 Pillar B + D Surface Quality, Presets, Variation/FX & Specular AA', () => {
  it('(a) compiles VAT cohort with variation/fx + Specular AA in WGSL & GLSL with 0 extra SSBO/DataTexture reads and preserves gbuffer-isolation outputNode', () => {
    const geom = makeIndexedQuadGeometry();
    const meta = parseVatMetadata({
      format: VAT_ASSET_FORMAT,
      vertexCount: 4,
      texWidth: 4,
      texHeight: 8,
      posScale: 1,
      clips: [
        { id: 0, name: 'idle', firstFrame: 0, frameCount: 4, loop: true },
        { id: 1, name: 'run', firstFrame: 4, frameCount: 4, loop: true },
      ],
    });
    const vatAsset = createVatAssetFromArrays(
      meta,
      new Float32Array(4 * 8 * 4),
      new Uint8Array(4 * 8 * 2),
      THREE.RGFormat,
    );
    const vatBinding = createVatBindingFromAsset(vatAsset, { enableCrossfade: true });

    for (const [BuilderCls, isWebGPU] of [
      [WGSLNodeBuilder, true],
      [GLSLNodeBuilder, false],
    ] as const) {
      const storageRes = createDualTierStorageResources(isWebGPU);
      const animRes = createDualTierAnimStorageResources(isWebGPU);
      const clustered = new ClusteredLightingSystem(isWebGPU, 'high-60hz');
      const lightScene = new THREE.Scene();
      lightScene.add(clustered.lightMarker);
      const lightsNode = new LightsNode().setLights([clustered.lightMarker]);

      const presetMaps = createProceduralMaterialPreset('painted-steel', 32);
      const emissiveTex = new THREE.DataTexture(new Uint8Array([255, 128, 0, 255]), 1, 1);
      emissiveTex.colorSpace = THREE.SRGBColorSpace;
      emissiveTex.needsUpdate = true;

      const shell = createCohortShell(
        0,
        0,
        geom,
        {
          name: 'VatEnemyCohort',
          vat: vatBinding,
          albedoMap: presetMaps.albedoMap,
          normalMap: presetMaps.normalMap,
          ormMap: presetMaps.ormMap,
          emissiveMap: emissiveTex,
          emissive: 0xffffff,
          emissiveIntensity: 1.0,
          fxFlashColor: 0xff9933,
          fxFlashIntensity: 4.0,
        },
        storageRes,
        true,
        true,
        animRes,
        clustered,
      );

      const { vertexShader, fragmentShader } = buildShader(
        BuilderCls,
        shell.mesh,
        shell.material,
        isWebGPU,
        { scene: lightScene, lightsNode },
      );

      // Varying passes (variation, fx) from vertex -> fragment
      expect(vertexShader).toContain('vCohortAnimVarFx');
      expect(fragmentShader).toContain('vCohortAnimVarFx');

      // Specular AA screen-space derivatives in fragment shader, zero extra samplers
      if (isWebGPU) {
        expect(fragmentShader).toMatch(/\bdpdx\s*\(/);
        expect(fragmentShader).toMatch(/\bdpdy\s*\(/);
      } else {
        expect(fragmentShader).toMatch(/\bdFdx\s*\(/);
        expect(fragmentShader).toMatch(/\bdFdy\s*\(/);
        expect(countActiveGlslSamplers(fragmentShader).length).toBeLessThan(16);
      }

      // Strictly 1 RenderAnimRecord read in vertex shader (0 extra SSBO/DataTexture reads!)
      if (isWebGPU) {
        const animAssigns = vertexShader.match(/cohortAnimRec\s*=\s*([^;]+);/g) ?? [];
        expect(animAssigns).toHaveLength(1);
        const animBufMatch = animAssigns[0]!.match(/\b(nodeUniform\w+)\./);
        expect(animBufMatch).not.toBeNull();
        const animBufName = animBufMatch![1]!;
        const animBufAccesses = vertexShader.match(new RegExp(`\\b${animBufName}\\.`, 'g')) ?? [];
        expect(animBufAccesses).toHaveLength(1);
        expect(fragmentShader).not.toContain('cohortAnimRec');
      } else {
        // WebGL2 DataTexture sampled strictly once via texelFetch in vertex, 0 in fragment
        expect(fragmentShader).not.toContain('cohortAnimRec');
        const animAssigns = vertexShader.match(/cohortAnimRec\s*=\s*([^;]+);/g) ?? [];
        expect(animAssigns).toHaveLength(1);
        const directTex = animAssigns[0]!.match(/texelFetch\s*\(\s*(\w+)/);
        let animTexName = directTex?.[1];
        if (!animTexName) {
          const rhsVar = animAssigns[0]!.match(/=\s*(\w+)\s*;/);
          expect(rhsVar).not.toBeNull();
          const varDef = vertexShader.match(
            new RegExp(`\\b${rhsVar![1]}\\s*=\\s*texelFetch\\s*\\(\\s*(\\w+)`),
          );
          expect(varDef).not.toBeNull();
          animTexName = varDef![1]!;
        }
        expect(
          vertexShader.match(new RegExp(`texelFetch\\s*\\(\\s*${animTexName}\\b`, 'g')) ?? [],
        ).toHaveLength(1);
      }

      // Also verify gbuffer-isolation outputNode override compiles cleanly on top of variation+fx+specularAA
      shell.material.outputNode = vec4(1.0, 0.5, 0.25, 1.0) as unknown as typeof shell.material.outputNode;
      shell.material.needsUpdate = true;
      expect(() =>
        buildShader(BuilderCls, shell.mesh, shell.material, isWebGPU, {
          scene: lightScene,
          lightsNode,
        }),
      ).not.toThrow();

      // Verify standalone applyAnimVariationAndFxToMaterial works WITHOUT map/ormMap/emissiveMap
      const bareMat = new MeshStandardNodeMaterial({ color: 0x94a3b8, roughness: 0.5 });
      applyAnimVariationAndFxToMaterial(bareMat, float(42), float(0.75));
      const bareBuilt = buildShader(BuilderCls, new THREE.Mesh(geom, bareMat), bareMat, isWebGPU);
      expect(bareBuilt.fragmentShader.length).toBeGreaterThan(200);
      bareMat.dispose();

      emissiveTex.dispose();
      presetMaps.dispose();
      shell.instancedGeometry.dispose();
      shell.material.dispose();
      clustered.dispose();
      animRes.dispose();
      storageRes.dispose();
    }

    // Verify cohort materialPreset + antiTiling: 'hex' gating (WebGPU emits 3-tap hex, WebGL2 skips)
    for (const [BuilderCls, isWebGPU] of [
      [WGSLNodeBuilder, true],
      [GLSLNodeBuilder, false],
    ] as const) {
      const cohortStore = createDualTierStorageResources(isWebGPU);
      const cohortMat = createCohortNodeMaterial(
        {
          name: 'PresetHexCohort',
          materialPreset: 'brushed-metal',
          antiTiling: 'hex',
        },
        cohortStore,
      );
      const cMesh = new THREE.Mesh(geom, cohortMat.material);
      const cLight = new THREE.DirectionalLight(0xffffff, 1.0);
      const cScene = new THREE.Scene();
      cScene.add(cLight);
      const built = buildShader(BuilderCls, cMesh, cohortMat.material, isWebGPU, {
        scene: cScene,
        lightsNode: new LightsNode().setLights([cLight]),
      });
      if (isWebGPU) {
        expect((built.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBeGreaterThanOrEqual(9);
      } else {
        expect(built.fragmentShader).not.toContain('textureGrad');
      }
      cohortMat.material.dispose();
      cohortStore.dispose();
    }

    vatAsset.dispose();
    geom.dispose();
  });

  it('(b) compiles clustered OBB decals with uniform-control-flow dFdx/dFdy, Wronski clamp, and explicit .grad() in WGSL & GLSL', () => {
    const geom = makeIndexedQuadGeometry();

    for (const [BuilderCls, isWebGPU] of [
      [WGSLNodeBuilder, true],
      [GLSLNodeBuilder, false],
    ] as const) {
      const clustered = new ClusteredLightingSystem(isWebGPU, 'high-60hz');
      const mat = new MeshStandardNodeMaterial({ color: 0xe2e8f0, roughness: 0.6 });
      clustered.applyDecalsToNodeMaterial(mat);
      const mesh = new THREE.Mesh(geom, mat);
      const { fragmentShader } = buildShader(BuilderCls, mesh, mat, isWebGPU);

      if (isWebGPU) {
        // Explicit textureSampleGrad for albedo, orm, normal inside If(inside)
        const gradCalls = fragmentShader.match(/textureSampleGrad\s*\(/g) ?? [];
        expect(gradCalls.length).toBeGreaterThanOrEqual(3);
        // No implicit textureSample on decal textures
        expect(fragmentShader).not.toMatch(/textureSample\s*\(\s*\w*decal/i);
        // dpdx/dpdy computed BEFORE the decal loop (wordIdx)
        const firstDerivIdx = fragmentShader.search(/\bdpdx\s*\(/);
        const firstLoopIdx = fragmentShader.search(/\bwordIdx\b/);
        expect(firstDerivIdx).toBeGreaterThan(-1);
        expect(firstLoopIdx).toBeGreaterThan(firstDerivIdx);
      } else {
        const gradCalls = fragmentShader.match(/textureGrad\s*\(/g) ?? [];
        expect(gradCalls.length).toBeGreaterThanOrEqual(3);
        const firstDerivIdx = fragmentShader.search(/\bdFdx\s*\(/);
        const firstLoopIdx = fragmentShader.search(/\bwordIdx\b/);
        expect(firstDerivIdx).toBeGreaterThan(-1);
        expect(firstLoopIdx).toBeGreaterThan(firstDerivIdx);
      }

      mat.dispose();
      clustered.dispose();
    }

    geom.dispose();
  });

  it('(c) gates Mikkelsen 3-tap hex-tiling strictly to Desktop WebGPU, keeps WebGL2 < 16 samplers & mobile <= 3 taps, and applies Specular AA', () => {
    const geom = makeIndexedQuadGeometry();

    // 1. Desktop WebGPU + materialPreset + antiTiling: 'hex' -> emits 3-tap .grad() hex transform with 0 extra samplers
    const gpuClustered = new ClusteredLightingSystem(true, 'high-60hz');
    const gpuScene = new THREE.Scene();
    gpuScene.add(gpuClustered.lightMarker);
    const gpuLights = new LightsNode().setLights([gpuClustered.lightMarker]);

    const srcMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const gpuBuilt = buildStandardUvPbrNodeMaterial(srcMat, 'high-60hz', gpuClustered, {
      isWebGPU: true,
      materialPreset: 'wet-asphalt',
      antiTiling: 'hex',
    });
    const gpuMesh = new THREE.Mesh(geom, gpuBuilt.material);
    const wgsl = buildShader(WGSLNodeBuilder, gpuMesh, gpuBuilt.material, true, {
      scene: gpuScene,
      lightsNode: gpuLights,
    });

    // 3 hex taps each for albedo, ORM, and normal (= 9 hex textureSampleGrad + 3 decal textureSampleGrad >= 12!)
    const wgslGradCalls = wgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? [];
    expect(wgslGradCalls.length).toBeGreaterThanOrEqual(12);
    // Still only 3 material textures (albedo + orm + normal) + 3 decal textures (0 extra samplers from hex-tiling!)
    const wgslTextures = countActiveWgslTextures(wgsl.fragmentShader);
    expect(wgslTextures.length).toBeLessThanOrEqual(8);
    expect(wgsl.fragmentShader).toMatch(/\bdpdx\s*\(/);

    gpuBuilt.material.dispose();
    gpuClustered.dispose();

    // 2. WebGL2 (even with antiTiling: 'hex' & full PBR + emissiveMap + 2-cascade CSM + Clustered + Decals + Specular AA):
    // skips hex-tiling and keeps active fragment samplers < 16!
    const glClustered = new ClusteredLightingSystem(false, 'competitive-120hz', 0.1, 120, true);
    const glScene = new THREE.Scene();
    glScene.add(glClustered.lightMarker);
    const sun = new THREE.DirectionalLight(0xfff7ed, 2.5);
    sun.position.set(40, 70, 35);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.far = 500;
    const csm = new CSMShadowNode(sun, { cascades: 2, maxFar: 180, mode: 'practical' });
    sun.shadow.shadowNode = csm;
    glScene.add(sun, sun.target);

    const emissiveTex = new THREE.DataTexture(new Uint8Array([32, 64, 128, 255]), 1, 1);
    emissiveTex.colorSpace = THREE.SRGBColorSpace;
    emissiveTex.needsUpdate = true;
    const glSrcMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveMap: emissiveTex,
    });
    const glBuilt = buildStandardUvPbrNodeMaterial(glSrcMat, 'competitive-120hz', glClustered, {
      isWebGPU: false,
      materialPreset: 'concrete',
      antiTiling: 'hex',
    });
    const glMesh = new THREE.Mesh(geom, glBuilt.material);
    glMesh.receiveShadow = true;
    const glsl = buildShader(GLSLNodeBuilder, glMesh, glBuilt.material, false, {
      scene: glScene,
      lightsNode: new LightsNode().setLights([glClustered.lightMarker, sun]),
      withCsm: true,
    });
    const activeGlSamplers = countActiveGlslSamplers(glsl.fragmentShader);
    expect(activeGlSamplers.length).toBeLessThan(16);
    // Only the 3 decal textureGrad calls exist; hex-tiling was skipped on WebGL2
    expect((glsl.fragmentShader.match(/textureGrad\s*\(/g) ?? []).length).toBe(3);
    expect(glsl.fragmentShader).toMatch(/\bdFdx\s*\(/);

    csm.dispose();
    glBuilt.material.dispose();
    emissiveTex.dispose();
    glClustered.dispose();

    // 3. Mobile-balanced (even with isWebGPU: true and antiTiling: 'hex'):
    // skips hex-tiling and keeps tapsPerFragment <= 3!
    const mobWorld = new StaticWorldChunkBuilder('mobile-balanced', null, true);
    const mobGroup = new THREE.Group();
    const mobMesh = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ color: 0xffffff }),
    );
    mobGroup.add(mobMesh);
    const mobChunk = mobWorld.buildChunk(mobGroup, {
      chunkId: 'mob-hex-skip',
      materialPreset: 'industrial-grate',
      antiTiling: 'hex',
    });
    expect(mobChunk.maxTextureTapsPerFragment).toBeLessThanOrEqual(
      STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS,
    );
    const mobLight = new THREE.DirectionalLight(0xffffff, 1.0);
    const mobScene = new THREE.Scene();
    mobScene.add(mobLight);
    const mobLights = new LightsNode().setLights([mobLight]);
    const mobWgsl = buildShader(WGSLNodeBuilder, mobChunk.batches[0]!, mobChunk.materials[0]!, true, {
      scene: mobScene,
      lightsNode: mobLights,
    });
    // No hex-tiling textureSampleGrad on mobile
    expect(mobWgsl.fragmentShader).not.toContain('textureSampleGrad');
    // Specular AA still active at 0 texture taps (emits dpdx/dpdy + sqrt variance math)
    expect(mobWgsl.fragmentShader).toMatch(/\bdpdx\s*\(/);
    expect(mobWgsl.fragmentShader).toContain('0.18');
    mobMesh.geometry.dispose();
    (mobMesh.material as THREE.Material).dispose();
    mobWorld.dispose();

    // 4. Direct sampleHexTiledTexture / sampleHexTiledNormalTexture WebGPU vs WebGL2 fallback
    const testTex = new THREE.DataTexture(new Uint8Array([180, 120, 90, 255]), 1, 1);
    testTex.minFilter = THREE.LinearMipmapLinearFilter;
    testTex.magFilter = THREE.LinearFilter;
    testTex.generateMipmaps = true;
    testTex.needsUpdate = true;
    const hexMat = new MeshStandardNodeMaterial();
    hexMat.colorNode = sampleHexTiledTexture(testTex, uv(), 2.0, 1.0);
    hexMat.normalNode = sampleHexTiledNormalTexture(testTex, uv(), 2.0, 1.0);
    hexMat.roughnessNode = applyGeometricSpecularAA(float(0.25));
    const hexMesh = new THREE.Mesh(geom, hexMat);
    const hexLight = new THREE.DirectionalLight(0xffffff, 1.0);
    const hexScene = new THREE.Scene();
    hexScene.add(hexLight);
    const hexLights = new LightsNode().setLights([hexLight]);
    const hexWgsl = buildShader(WGSLNodeBuilder, hexMesh, hexMat, true, {
      scene: hexScene,
      lightsNode: hexLights,
    });
    const hexGlsl = buildShader(GLSLNodeBuilder, hexMesh, hexMat, false, {
      scene: hexScene,
      lightsNode: hexLights,
    });
    expect((hexWgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBe(6);
    expect(hexGlsl.fragmentShader).not.toContain('textureGrad');
    expect(hexWgsl.fragmentShader).toContain('0.18');
    expect(hexGlsl.fragmentShader).toContain('0.18');
    hexMat.dispose();
    testTex.dispose();

    // Verify specularAa: false omits the Kaplanyan/Vlachos 0.25/0.18 Specular AA term
    const noAaMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const noAaBuilt = buildStandardUvPbrNodeMaterial(noAaMat, 'high-60hz', null, {
      isWebGPU: true,
      specularAa: false,
    });
    const noAaMesh = new THREE.Mesh(geom, noAaBuilt.material);
    const noAaWgsl = buildShader(WGSLNodeBuilder, noAaMesh, noAaBuilt.material, true, {
      scene: hexScene,
      lightsNode: hexLights,
    });
    expect(noAaWgsl.fragmentShader).not.toContain('0.18');
    noAaBuilt.material.dispose();
    noAaMat.dispose();

    // 5. StaticArchitectureBuilder (triplanar) does NOT stack hex-tiling
    const arch = new StaticArchitectureBuilder();
    const archBatch = arch.build(createDefaultStressArenaSpecs());
    const archWgsl = buildShader(WGSLNodeBuilder, archBatch, arch.nodeMaterial!, true);
    expect(archWgsl.fragmentShader).not.toContain('textureSampleGrad');
    arch.dispose();

    srcMat.dispose();
    glSrcMat.dispose();
    geom.dispose();
  });

  it('generates all 9 deterministic PROCEDURAL_MATERIAL_PRESETS and caches them in ProceduralPbrAssetCatalog', () => {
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
    expect(Object.keys(PROCEDURAL_MATERIAL_PRESETS).sort()).toEqual(
      [...PROCEDURAL_MATERIAL_PRESET_NAMES].sort(),
    );

    const catalog = new ProceduralPbrAssetCatalog(64);
    const seenAlbedos = new Set<string>();

    for (const preset of PROCEDURAL_MATERIAL_PRESET_NAMES) {
      const a = createProceduralMaterialPreset(preset, 32);
      const b = createProceduralMaterialPreset(preset, 32);
      expect(a.albedoMap.image.data).toEqual(b.albedoMap.image.data);
      expect(a.normalMap.image.data).toEqual(b.normalMap.image.data);
      expect(a.ormMap.image.data).toEqual(b.ormMap.image.data);
      expect(a.albedoMap.colorSpace).toBe(THREE.SRGBColorSpace);
      expect(a.normalMap.colorSpace).toBe(THREE.NoColorSpace);
      expect(a.ormMap.colorSpace).toBe(THREE.NoColorSpace);

      const spec1 = catalog.getPresetMaterialSpec(preset);
      const spec2 = catalog.getPresetMaterialSpec(preset);
      expect(spec1).toBe(spec2);
      expect(spec1.materialPreset).toBe(preset);
      expect(spec1.albedoMap).toBeDefined();
      expect(spec1.normalMap).toBeDefined();
      expect(spec1.ormMap).toBeDefined();

      const sumKey = Array.from((a.albedoMap.image.data as Uint8Array).subarray(0, 64)).join(',');
      seenAlbedos.add(sumKey);

      a.dispose();
      b.dispose();
    }

    expect(seenAlbedos.size).toBe(9);

    // Physical sanity checks: wet-asphalt has glossy puddles (min roughness < 0.25) and dry regions (> 0.65),
    // brushed-metal has high metalness (> 0.8)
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

    const metal = createProceduralMaterialPreset('brushed-metal', 32);
    const metalOrm = metal.ormMap.image.data as Uint8Array;
    expect(metalOrm[2]! / 255).toBeGreaterThan(0.8);
    metal.dispose();

    // Verify unknown preset throws cleanly
    expect(() =>
      createProceduralMaterialPreset('unknown-preset' as ProceduralMaterialPresetName),
    ).toThrow(/Unknown procedural material preset/i);

    catalog.dispose();
  });

  it('cooks GLB with --cook-mesh --specular-aa deterministically, enforces roughness >= 0.08 floor on normal-mapped PBR, and passes SHA-256 cooker parity', async () => {
    const inBytes = makePbrTestGlbWithNormalMap(0.02);

    const baseCooked = await cookMeshGlbBuffer(inBytes, { lods: [1.0, 0.5, 0.25], check: true });
    const aaRun1 = await cookMeshGlbBuffer(inBytes, {
      lods: [1.0, 0.5, 0.25],
      specularAa: true,
      check: true,
    });
    const aaRun2 = await cookMeshGlbBuffer(inBytes, {
      lods: [1.0, 0.5, 0.25],
      specularAa: true,
      check: true,
    });

    expect(aaRun1.sha256).toBe(aaRun2.sha256);
    expect(aaRun1.glbBytes).toEqual(aaRun2.glbBytes);
    expect(aaRun1.summary.vertices).toBe(baseCooked.summary.vertices);
    expect(aaRun1.summary.lod0Triangles).toBe(baseCooked.summary.lod0Triangles);

    const readJson = (glb: Uint8Array) => {
      const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
      const jsonLen = dv.getUint32(12, true);
      return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
        extras?: { gerrySpecularAa?: boolean };
        materials: Array<{
          extras?: { gerrySpecularAa?: boolean };
          pbrMetallicRoughness?: { roughnessFactor?: number };
          normalTexture?: unknown;
        }>;
        meshes: Array<{
          primitives: Array<{ attributes: { POSITION: number; NORMAL: number } }>;
        }>;
      };
    };

    const aaJson = readJson(aaRun1.glbBytes);
    const baseJson = readJson(baseCooked.glbBytes);

    expect(aaJson.extras?.gerrySpecularAa).toBe(true);
    expect(aaJson.materials[0]!.extras?.gerrySpecularAa).toBe(true);
    expect(aaJson.materials[0]!.pbrMetallicRoughness?.roughnessFactor).toBe(0.08);
    // Mirror without normalTexture keeps original 0.02 roughness
    expect(aaJson.materials[1]!.extras?.gerrySpecularAa).toBe(true);
    expect(aaJson.materials[1]!.pbrMetallicRoughness?.roughnessFactor).toBe(0.02);
    // Geometry & normal attributes untouched when --specular-aa is enabled
    expect(aaJson.meshes).toEqual(baseJson.meshes);

    // CLI argument parsing & rejection on non-cook-mesh command
    const parsed = parseCliArgs([
      '--cook-mesh',
      'a.glb',
      'b.glb',
      '--specular-aa',
      '--check',
    ]) as unknown as { command: string | null; specularAa?: boolean; check?: boolean };
    expect(parsed.command).toBe('cook-mesh');
    expect(parsed.specularAa).toBe(true);
    expect(parsed.check).toBe(true);
    const legacy = parseCliArgs(['--cook-gltf', 'a.glb', 'b.glb']);
    expect(Object.keys(legacy).sort()).toEqual([
      'colorspace',
      'command',
      'mode',
      'normalMap',
      'positionals',
      'root',
    ]);
    const badProc = spawnSync(
      process.execPath,
      [CLI_PATH, '--cook-gltf', 'a.glb', 'b.glb', '--specular-aa'],
      { encoding: 'utf8' },
    );
    expect(badProc.status).toBe(1);

    const tmp = mkdtempSync(join(tmpdir(), 'gerry-specular-aa-cli-'));
    try {
      const inPath = join(tmp, 'in.glb');
      const outPath = join(tmp, 'out.glb');
      writeFileSync(inPath, inBytes);

      const proc = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-mesh', inPath, outPath, '--specular-aa', '--check', '--json', '--root', tmp],
        { encoding: 'utf8' },
      );
      expect(proc.status).toBe(0);
      const env = JSON.parse(proc.stdout) as {
        ok: boolean;
        summary: { specularAa: boolean; checked: boolean };
      };
      expect(env.ok).toBe(true);
      expect(env.summary.specularAa).toBe(true);
      expect(env.summary.checked).toBe(true);
      expect(readFileSync(outPath)).toEqual(Buffer.from(aaRun1.glbBytes));

      // Parity check against packages/cli/cooker
      const parity = verifyCliCookerParity();
      expect(parity.ok, parity.errors.join('\n')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
