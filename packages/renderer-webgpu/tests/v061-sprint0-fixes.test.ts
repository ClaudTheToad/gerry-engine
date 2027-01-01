import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
  type StorageBufferAttribute,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { float, uv } from 'three/tsl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_MAGIC,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTES,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTES,
  RENDER_HERO_TABLE_MAGIC,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import {
  ClusteredLightingSystem,
  CohortIndirectCuller,
  EngineRenderer,
  HeroSkinningManager,
  StaticWorldChunkBuilder,
  STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS,
  acquireProceduralMaterialPreset,
  applyAnimVariationAndFxToMaterial,
  applyGeometricSpecularAA,
  createCohortNodeMaterial,
  createCohortShell,
  createDualTierStorageResources,
  createLut3DTextureFromCubeBytes,
  createLut3DTextureFromCubeText,
  createProceduralMaterialPreset,
  encodeAnimClipPhase,
  getProceduralMaterialPresetPoolRefCount,
  isDesktopWebGpuHexAllowed,
  parseCubeLutBytes,
  parseCubeLutText,
  releaseProceduralMaterialPreset,
  sampleHexTiledNormalTexture,
  sampleHexTiledPbrTriplet,
} from '../src/index.js';
import { buildStandardUvPbrNodeMaterial } from '../src/static-world.js';
import { WasmRenderArenaSync } from '../src/wasm-arena-sync.js';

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

function buildIdentityCubeLutText(size: number, title = 'IdentityTest'): string {
  const lines = [`TITLE "${title}"`, '# Generated test .cube LUT', `LUT_3D_SIZE ${size}`];
  const denom = Math.max(1, size - 1);
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        lines.push(
          `${(r / denom).toFixed(6)} ${(g / denom).toFixed(6)} ${(b / denom).toFixed(6)}`,
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

describe('Gerry Engine v0.6.1 Sprint 0 Defect Fixes & Invariants (DEF-03..09)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('B1: propagates backend isWebGPU into StaticWorldChunkBuilder in init() & addStaticWorldChunk()', async () => {
    // 1. Desktop WebGPU EngineRenderer -> static chunk with antiTiling:'hex' emits textureSampleGrad
    const gpuEng = await initMockEngineRenderer({
      isWebGPU: true,
      quality: 'competitive-120hz',
    });
    const chunkRoot = new THREE.Group();
    chunkRoot.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(4, 1, 4),
        new THREE.MeshStandardMaterial({ name: 'ArenaFloor' }),
      ),
    );
    const gpuChunk = gpuEng.addStaticWorldChunk(chunkRoot, {
      chunkId: 'b1-webgpu',
      materialPreset: 'concrete',
      antiTiling: 'hex',
    });
    const gpuWgsl = buildShader(
      WGSLNodeBuilder,
      gpuChunk.batches[0]!,
      gpuChunk.materials[0]!,
      true,
      {
        scene: gpuEng.scene,
        lightsNode: new LightsNode().setLights([gpuEng.directionalSunLight!]),
      },
    );
    expect((gpuWgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBeGreaterThanOrEqual(9);

    // Direct staticWorld.buildChunk() after init() also sees setWebGPU(true)
    const directChunk = gpuEng.staticWorld.buildChunk(chunkRoot, {
      chunkId: 'b1-direct',
      materialPreset: 'wet-asphalt',
      antiTiling: 'hex',
    });
    expect(directChunk.maxTextureTapsPerFragment).toBe(9);
    await gpuEng.dispose();

    // 2. WebGL 2 EngineRenderer -> skips hex-tiling even when antiTiling:'hex'
    const glEng = await initMockEngineRenderer({
      isWebGPU: false,
      quality: 'competitive-120hz',
    });
    const glChunk = glEng.addStaticWorldChunk(chunkRoot, {
      chunkId: 'b1-webgl2',
      materialPreset: 'concrete',
      antiTiling: 'hex',
    });
    const quadGeom = makeIndexedQuadGeometry();
    const glSl = buildShader(
      GLSLNodeBuilder,
      new THREE.Mesh(quadGeom, glChunk.materials[0]!),
      glChunk.materials[0]!,
      false,
      {
        scene: glEng.scene,
        lightsNode: new LightsNode().setLights([glEng.directionalSunLight!]),
      },
    );
    quadGeom.dispose();
    // Only clustered decals use textureGrad; base PBR has 0 hex textureGrad calls
    expect((glSl.fragmentShader.match(/textureGrad\s*\(/g) ?? []).length).toBe(3);
    expect(countActiveGlslSamplers(glSl.fragmentShader).length).toBeLessThan(16);

    chunkRoot.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) {
        (o as THREE.Mesh).geometry.dispose();
        ((o as THREE.Mesh).material as THREE.Material).dispose();
      }
    });
    await glEng.dispose();
  });

  it('B2: resolves StaticWorldChunkBuilder materialOverrides BEFORE bucketing and node-graph construction', () => {
    const builder = new StaticWorldChunkBuilder('high-60hz', null, true);

    // Two meshes with IDENTICAL base material values, differing only in material.name
    const matFloor = new THREE.MeshStandardMaterial({
      name: 'FloorMat',
      color: 0xffffff,
      roughness: 0.5,
      metalness: 0.0,
    });
    const matWall = new THREE.MeshStandardMaterial({
      name: 'WallMat',
      color: 0xffffff,
      roughness: 0.5,
      metalness: 0.0,
    });
    const geom = new THREE.BoxGeometry(2, 2, 2);
    const floorMesh = new THREE.Mesh(geom, matFloor);
    const wallMesh = new THREE.Mesh(geom, matWall);
    const dynGate = new THREE.Mesh(geom, matFloor);
    dynGate.name = 'GateDynamic';

    const root = new THREE.Group();
    root.add(floorMesh, wallMesh, dynGate);

    const handle = builder.buildChunk(root, {
      chunkId: 'b2-overrides',
      isWebGPU: true,
      materialPreset: 'concrete',
      antiTiling: 'none',
      specularAa: true,
      dynamicNodes: ['GateDynamic'],
      materialOverrides: {
        FloorMat: {
          materialPreset: 'wet-asphalt',
          antiTiling: 'hex',
          specularAa: false,
          color: '#336699',
          emissive: '0x112233',
          emissiveIntensity: 0.5,
          roughness: 0.85,
          metalness: 0.15,
          transparent: true,
          opacity: 0.9,
          alphaTest: 0.25,
          depthWrite: false,
          depthTest: true,
          polygonOffset: true,
          polygonOffsetFactor: 2,
          polygonOffsetUnits: 4,
          toneMapped: false,
        },
      },
    });

    // Overridden FloorMat must NOT merge into un-overridden WallMat bucket
    expect(handle.drawCallCount).toBe(2);

    const builtFloor = handle.materials.find((m) => m.name === 'FloorMat')!;
    const builtWall = handle.materials.find((m) => m.name === 'WallMat')!;
    expect(builtFloor).toBeDefined();
    expect(builtWall).toBeDefined();

    expect(builtFloor.userData).toMatchObject({
      materialPreset: 'wet-asphalt',
      antiTiling: 'hex',
      specularAa: false,
    });
    expect(builtFloor.color.getHexString()).toBe('336699');
    expect(builtFloor.emissive.getHexString()).toBe('112233');
    expect(builtFloor.emissiveIntensity).toBeCloseTo(0.5, 5);
    expect(builtFloor.transparent).toBe(true);
    expect(builtFloor.opacity).toBeCloseTo(0.9, 5);
    expect(builtFloor.alphaTest).toBeCloseTo(0.25, 5);
    expect(builtFloor.depthWrite).toBe(false);
    expect(builtFloor.polygonOffset).toBe(true);
    expect(builtFloor.polygonOffsetFactor).toBe(2);
    expect(builtFloor.polygonOffsetUnits).toBe(4);
    expect(builtFloor.toneMapped).toBe(false);

    expect(builtWall.userData).toMatchObject({
      materialPreset: 'concrete',
      antiTiling: 'none',
      specularAa: true,
    });

    // Compiled FloorMat shader reflects build-time hex-tiling AND specularAa:false!
    const scene = new THREE.Scene();
    const light = new THREE.DirectionalLight(0xffffff, 1.0);
    scene.add(light);
    const floorWgsl = buildShader(
      WGSLNodeBuilder,
      handle.batches[0]!,
      builtFloor,
      true,
      { scene, lightsNode: new LightsNode().setLights([light]) },
    );
    expect((floorWgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBeGreaterThanOrEqual(9);
    expect(floorWgsl.fragmentShader).not.toContain('0.18');

    // Dynamic node material also received FloorMat override
    const dynMat = (handle.dynamicNodes.get('GateDynamic') as THREE.Mesh)
      .material as MeshStandardNodeMaterial;
    expect(dynMat.userData.materialPreset).toBe('wet-asphalt');
    expect(dynMat.userData.antiTiling).toBe('hex');

    geom.dispose();
    matFloor.dispose();
    matWall.dispose();
    builder.dispose();
  });

  it('B3/B4: fuses sampleHexTiledPbrTriplet into 1 lattice, uses Rec.709 + coherent ORM weights, Mikkelsen Listing 3/9 normal derivatives, and PCG hash', () => {
    const geom = makeIndexedQuadGeometry();
    const scene = new THREE.Scene();
    const light = new THREE.DirectionalLight(0xffffff, 1.0);
    scene.add(light);
    const lightsNode = new LightsNode().setLights([light]);

    const texA = new THREE.DataTexture(new Uint8Array([200, 150, 100, 255]), 1, 1);
    const texN = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    const texO = new THREE.DataTexture(new Uint8Array([240, 140, 20, 255]), 1, 1);
    for (const t of [texA, texN, texO]) {
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = true;
      t.needsUpdate = true;
    }

    // 1. Fused triplet vs standalone: single lattice dpdx(uv) + Rec.709 + tspaceNormalToDerivative(1/128 = 0.0078125)
    const tripletMat = new MeshStandardNodeMaterial({ color: 0xffffff });
    const triplet = sampleHexTiledPbrTriplet(
      { albedoMap: texA, normalMap: texN, ormMap: texO },
      uv(),
      { isDesktopWebGPU: true },
    );
    tripletMat.colorNode = triplet.albedoNode as never;
    tripletMat.normalNode = triplet.normal01Node as never;
    tripletMat.roughnessNode = triplet.ormNode!.g as never;

    const tripletWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, tripletMat),
      tripletMat,
      true,
      { scene, lightsNode },
    );
    // 3 textures * 3 taps = 9 textureSampleGrad calls
    expect((tripletWgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBe(9);
    // Fused lattice computes screen-space UV derivatives ONCE (1 hex dpdx + 1 r188 getGeometryRoughness dpdx = 2, NOT 4!)
    expect((tripletWgsl.fragmentShader.match(/\bdpdx\s*\(/g) ?? []).length).toBe(2);
    expect((tripletWgsl.fragmentShader.match(/\bdpdy\s*\(/g) ?? []).length).toBe(2);
    // Strictly 1x buildHexLattice (3 tile rotations -> 3 sin() calls, 0 fract(sin) hashes!)
    expect((tripletWgsl.fragmentShader.match(/\bsin\s*\(/g) ?? []).length).toBe(3);
    // Rec.709 linear luminance weights
    expect(tripletWgsl.fragmentShader).toContain('0.2126');
    expect(tripletWgsl.fragmentShader).toContain('0.7152');
    expect(tripletWgsl.fragmentShader).toContain('0.0722');
    // Mikkelsen Listing 9 derivative clamp (1/128 = 0.0078125)
    expect(tripletWgsl.fragmentShader).toContain('0.0078125');
    // PCG hash (no fract(sin) hash in hex lattice!)
    expect(tripletWgsl.fragmentShader).toContain('747796405');
    expect(tripletWgsl.fragmentShader).toContain('2891336453');
    // normalContrast=0.5 skips Gain3 pow on normal weights (only 1 pow for albedo barycentric + 1 for Gain3 + 1 for normal barycentric = <= 3 pow calls)
    expect((tripletWgsl.fragmentShader.match(/\bpow\s*\(/g) ?? []).length).toBeLessThanOrEqual(3);

    // 2. Standalone sampleHexTiledNormalTexture defaults contrast = 0.5 (0 Gain3 pow) + tspaceNormalToDerivative
    const normOnlyMat = new MeshStandardNodeMaterial({ color: 0xffffff });
    normOnlyMat.normalNode = sampleHexTiledNormalTexture(texN, uv(), 1.0, 1.0, {
      isWebGPU: true,
    });
    const normOnlyWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, normOnlyMat),
      normOnlyMat,
      true,
      { scene, lightsNode },
    );
    expect(normOnlyWgsl.fragmentShader).toContain('0.0078125');
    const normOnlyPowCount = (normOnlyWgsl.fragmentShader.match(/\bpow\s*\(/g) ?? []).length;

    // Explicit contrast > 0.5 still enables Gain3 backwards-compatibly (+1 pow call from hexGain3)
    const normGainMat = new MeshStandardNodeMaterial({ color: 0xffffff });
    normGainMat.normalNode = sampleHexTiledNormalTexture(texN, uv(), 1.0, 1.0, {
      isWebGPU: true,
      contrast: 0.7,
    });
    const normGainWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, normGainMat),
      normGainMat,
      true,
      { scene, lightsNode },
    );
    const normGainPowCount = (normGainWgsl.fragmentShader.match(/\bpow\s*\(/g) ?? []).length;
    expect(normGainPowCount).toBe(normOnlyPowCount + 1);

    // 3. applyAnimVariationAndFxToMaterial uses PCG hash (NO sin() in fragment shader!)
    const varMat = new MeshStandardNodeMaterial({ color: 0xffffff });
    applyAnimVariationAndFxToMaterial(varMat, float(17), float(0.5));
    const varWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, varMat),
      varMat,
      true,
      { scene, lightsNode },
    );
    expect(varWgsl.fragmentShader).toContain('747796405');
    expect(varWgsl.fragmentShader).not.toMatch(/\bsin\s*\(/);

    const varGlsl = buildShader(
      GLSLNodeBuilder,
      new THREE.Mesh(geom, varMat),
      varMat,
      false,
      { scene, lightsNode },
    );
    expect(varGlsl.fragmentShader).toContain('747796405');
    expect(varGlsl.fragmentShader).not.toMatch(/\bsin\s*\(/);
    expect(countActiveGlslSamplers(varGlsl.fragmentShader).length).toBeLessThan(16);

    tripletMat.dispose();
    normOnlyMat.dispose();
    normGainMat.dispose();
    varMat.dispose();
    texA.dispose();
    texN.dispose();
    texO.dispose();
    geom.dispose();
  });

  it('B5: gates cohort hex-tiling strictly to Desktop WebGPU (mobile-balanced WebGPU skips hex-tiling)', async () => {
    expect(isDesktopWebGpuHexAllowed(true, 'competitive-120hz')).toBe(true);
    expect(isDesktopWebGpuHexAllowed(true, 'high-60hz')).toBe(true);
    expect(isDesktopWebGpuHexAllowed(true, 'mobile-balanced')).toBe(false);
    expect(isDesktopWebGpuHexAllowed(false, 'high-60hz')).toBe(false);
    expect(isDesktopWebGpuHexAllowed(false, 'mobile-balanced')).toBe(false);

    const geom = makeIndexedQuadGeometry();
    const scene = new THREE.Scene();
    const light = new THREE.DirectionalLight(0xffffff, 1.0);
    scene.add(light);
    const lightsNode = new LightsNode().setLights([light]);

    const gpuStore = createDualTierStorageResources(true);
    const mobCohort = createCohortNodeMaterial(
      {
        name: 'MobileHexSkippedCohort',
        materialPreset: 'concrete',
        antiTiling: 'hex',
      },
      gpuStore,
      null,
      null,
      null,
      'mobile-balanced',
    );
    const mobWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, mobCohort.material),
      mobCohort.material,
      true,
      { scene, lightsNode },
    );
    expect(mobWgsl.fragmentShader).not.toContain('textureSampleGrad');
    mobCohort.material.dispose();

    const deskCohort = createCohortNodeMaterial(
      {
        name: 'DesktopHexCohort',
        materialPreset: 'concrete',
        antiTiling: 'hex',
      },
      gpuStore,
      null,
      null,
      null,
      'high-60hz',
    );
    const deskWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, deskCohort.material),
      deskCohort.material,
      true,
      { scene, lightsNode },
    );
    expect((deskWgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBe(9);
    deskCohort.material.dispose();
    gpuStore.dispose();

    // EngineRenderer mobile-balanced WebGPU also propagates quality into allocateCohortShellIntoPool
    const mobEng = await initMockEngineRenderer({
      isWebGPU: true,
      quality: 'mobile-balanced',
    });
    mobEng.registerCohortMaterial(91, {
      name: 'MobEngHexMat',
      materialPreset: 'brushed-metal',
      antiTiling: 'hex',
    });
    // Bind Wasm arena so EngineRenderer allocates the real cohort shell via renderFromWasm()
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
    dv.setUint32(bktOff, 0, true); // bucketId=0, lodTier=0, flags=0
    dv.setUint32(bktOff + 4, 0, true); // firstInstance=0
    dv.setUint32(bktOff + 8, 1, true); // instanceCount=1
    dv.setUint32(bktOff + 12, (0 << 16) | 91, true); // meshId=0, materialId=91
    const instF32 = new Float32Array(wasmMem.buffer, instOff, 8);
    instF32.set([0, 0, -5, 1, 0, 0, 0, 1]);
    mobEng.renderFromWasm(wasmMem, 0, { syncCamera: false });

    const mobShells = (
      mobEng as unknown as {
        activeShellsPrevFrame: Array<ReturnType<typeof createCohortShell>>;
      }
    ).activeShellsPrevFrame;
    expect(mobShells).toHaveLength(1);
    const shellWgsl = buildShader(
      WGSLNodeBuilder,
      mobShells[0]!.mesh,
      mobShells[0]!.material,
      true,
      { scene, lightsNode },
    );
    expect(shellWgsl.fragmentShader).not.toContain('hexTiledPbrTriplet');
    // Only <= 2 clustered decal textureSampleGrad calls (albedo + orm); hex-tiling skipped!
    expect((shellWgsl.fragmentShader.match(/textureSampleGrad\s*\(/g) ?? []).length).toBeLessThanOrEqual(2);

    await mobEng.dispose();
    geom.dispose();
  });

  it('B6: HeroSkinningManager updates uHeroVariation/uHeroFx with 1 shared shader key & non-VAT instanceVariation compiles with 0 extra reads', () => {
    // 1. HeroSkinningManager material cloning, uniform updates, and shared customProgramCacheKey
    const scene = new THREE.Scene();
    const heroMgr = new HeroSkinningManager(scene, 32);

    const geom = new THREE.BoxGeometry(1, 2, 1);
    const posCount = geom.getAttribute('position').count;
    const skinIdx = new Uint16Array(posCount * 4);
    const skinWts = new Float32Array(posCount * 4);
    for (let i = 0; i < posCount; i++) {
      skinIdx[i * 4] = 0;
      skinWts[i * 4] = 1;
    }
    geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIdx, 4));
    geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWts, 4));

    const rootBone = new THREE.Bone();
    rootBone.name = 'HeroRootBone';
    const heroTex = new THREE.DataTexture(new Uint8Array([180, 180, 180, 255]), 1, 1);
    heroTex.colorSpace = THREE.SRGBColorSpace;
    heroTex.needsUpdate = true;
    const heroSrcMat = new THREE.MeshStandardMaterial({
      name: 'HeroArmor',
      color: 0xffffff,
      map: heroTex,
      roughness: 0.45,
      metalness: 0.3,
    });
    const heroMesh = new THREE.SkinnedMesh(geom, heroSrcMat);
    heroMesh.add(rootBone);
    const skel = new THREE.Skeleton([rootBone]);
    heroMesh.bind(skel);

    const idleClip = new THREE.AnimationClip('idle', 1.0, [
      new THREE.VectorKeyframeTrack('HeroRootBone.position', [0, 1], [0, 0, 0, 0, 0, 0]),
    ]);
    heroMgr.registerArchetype({
      archetypeId: 7,
      source: heroMesh,
      clips: [idleClip],
      maxPoolSize: 32,
    });

    const mem = new WebAssembly.Memory({ initial: 4 });
    const animHdrOff = 64;
    const animBufOff = 256;
    const heroTblOff = 256 + 40960 * 16;
    mem.grow(Math.ceil((heroTblOff + RENDER_HERO_TABLE_BYTES) / 65536));

    const hdrU32 = new Uint32Array(mem.buffer, animHdrOff, 16);
    hdrU32[0] = RENDER_ANIM_MAGIC;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset >>> 2] = animBufOff;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset >>> 2] = heroTblOff;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount >>> 2] = 2;

    const hU32 = new Uint32Array(mem.buffer, heroTblOff, RENDER_HERO_TABLE_BYTES >>> 2);
    const hF32 = new Float32Array(mem.buffer, heroTblOff, RENDER_HERO_TABLE_BYTES >>> 2);
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.magic >>> 2] = RENDER_HERO_TABLE_MAGIC;
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.count >>> 2] = 2;
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.maxHeroes >>> 2] = 32;

    const writeHero = (slot: number, entityId: number, variation: number, fx: number) => {
      const w = (RENDER_HERO_TABLE_BYTE_OFFSETS.heroes + slot * RENDER_HERO_RECORD_BYTES) >>> 2;
      hF32[w] = slot * 3;
      hF32[w + 3] = 1;
      hF32[w + 7] = 1;
      hF32[w + 8] = encodeAnimClipPhase(0, 0.25);
      hF32[w + 10] = variation;
      hF32[w + 11] = fx;
      hU32[w + (RENDER_HERO_RECORD_BYTE_OFFSETS.entityId >>> 2)] = entityId;
      hU32[w + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] = 7;
    };

    writeHero(0, 101, 29, 0.85);
    writeHero(1, 102, 144, 0.15);

    const sync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);
    const ssbo = {
      array: new Float32Array(RENDER_ANIM_MAX_INSTANCES * 4),
      itemSize: 4,
      count: RENDER_ANIM_MAX_INSTANCES,
      clearUpdateRanges: () => {},
      addUpdateRange: () => {},
      needsUpdate: false,
    } as unknown as StorageBufferAttribute;

    const animRes = sync.syncAnim(mem, animHdrOff, {
      isWebGPU: true,
      renderer: null,
      animSsboAttr: ssbo,
      animWebglDataTex: null,
    });
    expect(heroMgr.syncFromArena(sync, animRes.heroCount)).toBe(2);

    const active = heroMgr.getActiveInstances(7);
    expect(active).toHaveLength(2);
    const sm0 = active[0]!.getObjectByProperty('isSkinnedMesh', true) as THREE.SkinnedMesh;
    const sm1 = active[1]!.getObjectByProperty('isSkinnedMesh', true) as THREE.SkinnedMesh;
    const mat0 = sm0.material as MeshStandardNodeMaterial;
    const mat1 = sm1.material as MeshStandardNodeMaterial;

    expect(mat0).not.toBe(heroSrcMat);
    expect(mat0).not.toBe(mat1);
    expect(mat0.isMeshStandardNodeMaterial).toBe(true);
    expect(mat0.map).toBe(heroTex);
    // Shared customProgramCacheKey guarantees 1 compiled shader program for all <=32 hero slots
    expect(mat0.customProgramCacheKey()).toBe(mat1.customProgramCacheKey());

    const poolEntry0 = (
      heroMgr as unknown as {
        entityToInstance: Map<number, { uHeroVariation: { value: number }; uHeroFx: { value: number } }>;
      }
    ).entityToInstance.get(101)!;
    const poolEntry1 = (
      heroMgr as unknown as {
        entityToInstance: Map<number, { uHeroVariation: { value: number }; uHeroFx: { value: number } }>;
      }
    ).entityToInstance.get(102)!;
    expect(poolEntry0.uHeroVariation.value).toBe(29);
    expect(poolEntry0.uHeroFx.value).toBeCloseTo(0.85, 5);
    expect(poolEntry1.uHeroVariation.value).toBe(144);
    expect(poolEntry1.uHeroFx.value).toBeCloseTo(0.15, 5);

    // Subsequent frame updates uniforms in-place without replacing materials
    writeHero(0, 101, 29, 0.0);
    sync.syncAnim(mem, animHdrOff, {
      isWebGPU: true,
      renderer: null,
      animSsboAttr: ssbo,
      animWebglDataTex: null,
    });
    heroMgr.syncFromArena(sync, 2);
    expect(sm0.material).toBe(mat0);
    expect(poolEntry0.uHeroFx.value).toBe(0);

    // Hero SkinnedMesh NodeMaterial compiles cleanly in both WGSL & GLSL (< 16 samplers)
    const lightScene = new THREE.Scene();
    const dirLight = new THREE.DirectionalLight(0xffffff, 1);
    lightScene.add(dirLight);
    const lights = new LightsNode().setLights([dirLight]);
    const heroWgsl = buildShader(WGSLNodeBuilder, sm0, mat0, true, {
      scene: lightScene,
      lightsNode: lights,
    });
    expect(heroWgsl.fragmentShader).toContain('747796405');
    const heroGlsl = buildShader(GLSLNodeBuilder, sm0, mat0, false, {
      scene: lightScene,
      lightsNode: lights,
    });
    expect(countActiveGlslSamplers(heroGlsl.fragmentShader).length).toBeLessThan(16);

    // 2. Non-VAT cohort with instanceVariation: true
    const quad = makeIndexedQuadGeometry();
    for (const [BuilderCls, isWebGPU] of [
      [WGSLNodeBuilder, true],
      [GLSLNodeBuilder, false],
    ] as const) {
      const store = createDualTierStorageResources(isWebGPU);
      const culler = isWebGPU ? new CohortIndirectCuller(store, 16, 1024) : null;
      const clustered = new ClusteredLightingSystem(isWebGPU, 'competitive-120hz');
      const cScene = new THREE.Scene();
      cScene.add(clustered.lightMarker);
      const cLights = new LightsNode().setLights([clustered.lightMarker]);

      const cohort = createCohortNodeMaterial(
        {
          name: 'PropVariationCohort',
          materialPreset: 'painted-steel',
          instanceVariation: true,
        },
        store,
        null,
        clustered,
        culler?.binding ?? null,
        'competitive-120hz',
      );
      const built = buildShader(
        BuilderCls,
        new THREE.Mesh(quad, cohort.material),
        cohort.material,
        isWebGPU,
        { scene: cScene, lightsNode: cLights },
      );
      expect(built.vertexShader).toContain('vCohortInstSeed');
      expect(built.fragmentShader).toContain('vCohortInstSeed');
      expect(built.fragmentShader).toContain('747796405');
      expect(built.fragmentShader).not.toContain('cohortAnimRec');
      if (!isWebGPU) {
        expect(countActiveGlslSamplers(built.fragmentShader).length).toBeLessThan(16);
      }

      cohort.material.dispose();
      clustered.dispose();
      culler?.dispose();
      store.dispose();
    }

    quad.dispose();
    heroMgr.dispose();
    heroSrcMat.dispose();
    heroTex.dispose();
    skel.dispose();
    geom.dispose();
  });

  it('B7: ref-counts procedural preset pool (shares textures until final dispose) and calibrates Specular AA without double-counting', () => {
    // 1. Ref-counted pool deduplicates and releases only at refCount === 0
    const a = acquireProceduralMaterialPreset('concrete', 48);
    const b = acquireProceduralMaterialPreset('concrete', 48);
    expect(getProceduralMaterialPresetPoolRefCount('concrete', 48)).toBe(2);
    expect(a.albedoMap).toBe(b.albedoMap);
    expect(a.normalMap).toBe(b.normalMap);
    expect(a.ormMap).toBe(b.ormMap);

    const albedoDisposeSpy = vi.spyOn(a.albedoMap, 'dispose');
    const normalDisposeSpy = vi.spyOn(a.normalMap, 'dispose');
    const ormDisposeSpy = vi.spyOn(a.ormMap, 'dispose');

    a.dispose();
    // Idempotent second call on `a` must NOT decrement refCount below 1
    a.dispose();
    expect(getProceduralMaterialPresetPoolRefCount('concrete', 48)).toBe(1);
    expect(albedoDisposeSpy).not.toHaveBeenCalled();
    expect(normalDisposeSpy).not.toHaveBeenCalled();
    expect(ormDisposeSpy).not.toHaveBeenCalled();

    // `createProceduralMaterialPreset` shares the exact same pool
    const c = createProceduralMaterialPreset('concrete', 48);
    expect(c.albedoMap).toBe(b.albedoMap);
    expect(getProceduralMaterialPresetPoolRefCount('concrete', 48)).toBe(2);

    releaseProceduralMaterialPreset(b);
    expect(getProceduralMaterialPresetPoolRefCount('concrete', 48)).toBe(1);
    expect(albedoDisposeSpy).not.toHaveBeenCalled();

    c.dispose();
    expect(getProceduralMaterialPresetPoolRefCount('concrete', 48)).toBe(0);
    expect(albedoDisposeSpy).toHaveBeenCalledTimes(1);
    expect(normalDisposeSpy).toHaveBeenCalledTimes(1);
    expect(ormDisposeSpy).toHaveBeenCalledTimes(1);

    // Re-acquiring after refCount=0 yields fresh textures
    const fresh = acquireProceduralMaterialPreset('concrete', 48);
    expect(fresh.albedoMap).not.toBe(a.albedoMap);
    releaseProceduralMaterialPreset('concrete', 48);
    expect(getProceduralMaterialPresetPoolRefCount('concrete', 48)).toBe(0);

    // StaticWorldChunkBuilder duplicate concrete chunks share preset textures cleanly
    const sw = new StaticWorldChunkBuilder('competitive-120hz', null, false);
    const box = new THREE.BoxGeometry(1, 1, 1);
    const g1 = new THREE.Group();
    g1.add(new THREE.Mesh(box, new THREE.MeshStandardMaterial()));
    const g2 = new THREE.Group();
    g2.add(new THREE.Mesh(box, new THREE.MeshStandardMaterial()));
    const ch1 = sw.buildChunk(g1, { chunkId: 'pool-1', materialPreset: 'painted-steel' });
    const ch2 = sw.buildChunk(g2, { chunkId: 'pool-2', materialPreset: 'painted-steel' });
    expect(ch1.materials[0]!.map).toBe(ch2.materials[0]!.map);
    expect(getProceduralMaterialPresetPoolRefCount('painted-steel', 128)).toBe(2);
    ch1.dispose();
    expect(getProceduralMaterialPresetPoolRefCount('painted-steel', 128)).toBe(1);
    ch2.dispose();
    expect(getProceduralMaterialPresetPoolRefCount('painted-steel', 128)).toBe(0);
    box.dispose();
    sw.dispose();

    // 2. Calibrated Specular AA: normalView - normalViewGeometry when normalMap/normalNode set,
    //    normalWorld fallback when neither is set, < 16 WebGL2 samplers
    const geom = makeIndexedQuadGeometry();
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight(0xffffff, 1.5);
    sun.position.set(10, 20, 10);
    sun.castShadow = true;
    const csm = new CSMShadowNode(sun, { cascades: 2, maxFar: 180, mode: 'practical' });
    sun.shadow.shadowNode = csm;
    scene.add(sun, sun.target);
    const clustered = new ClusteredLightingSystem(false, 'competitive-120hz', 0.1, 120, true);
    scene.add(clustered.lightMarker);
    const lightsNode = new LightsNode().setLights([clustered.lightMarker, sun]);

    const normalTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    normalTex.needsUpdate = true;

    const withNormalMat = new MeshStandardNodeMaterial({ color: 0xffffff, normalMap: normalTex });
    withNormalMat.roughnessNode = applyGeometricSpecularAA(float(0.25));
    const withNormalWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, withNormalMat),
      withNormalMat,
      true,
      { scene, lightsNode },
    );
    expect(withNormalWgsl.fragmentShader).toContain('0.18');
    expect(withNormalWgsl.fragmentShader).toContain('v_normalViewGeometry');
    expect(withNormalWgsl.fragmentShader).not.toContain('v_normalWorld');

    // Full PBR + normalMap + emissiveMap + 2-cascade CSM + Clustered + Decals + calibrated Specular AA < 16 samplers on WebGL2
    const fullMat = new MeshStandardNodeMaterial({
      color: 0xffffff,
      map: normalTex,
      normalMap: normalTex,
      roughnessMap: normalTex,
      metalnessMap: normalTex,
      emissive: 0xffffff,
      emissiveMap: normalTex,
    });
    clustered.applyDecalsToNodeMaterial(fullMat);
    fullMat.roughnessNode = applyGeometricSpecularAA(fullMat.roughnessNode);
    const fullGlMesh = new THREE.Mesh(geom, fullMat);
    fullGlMesh.receiveShadow = true;
    const fullGlsl = buildShader(GLSLNodeBuilder, fullGlMesh, fullMat, false, {
      scene,
      lightsNode,
      withCsm: true,
    });
    expect(fullGlsl.fragmentShader).toContain('0.18');
    expect(fullGlsl.fragmentShader).toContain('v_normalViewGeometry');
    expect(countActiveGlslSamplers(fullGlsl.fragmentShader).length).toBeLessThan(16);

    // Without normalMap/normalNode -> preserves standalone normalWorld fallback
    const noNormalMat = new MeshStandardNodeMaterial({ color: 0xffffff });
    noNormalMat.roughnessNode = applyGeometricSpecularAA(float(0.25));
    const noNormalWgsl = buildShader(
      WGSLNodeBuilder,
      new THREE.Mesh(geom, noNormalMat),
      noNormalMat,
      true,
      { scene, lightsNode },
    );
    expect(noNormalWgsl.fragmentShader).toContain('0.18');
    expect(noNormalWgsl.fragmentShader).toContain('normalWorld');

    withNormalMat.dispose();
    fullMat.dispose();
    noNormalMat.dispose();
    normalTex.dispose();
    csm.dispose();
    clustered.dispose();
    geom.dispose();
  });

  it('D4: parses Adobe .cube LUTs (2..64, DOMAIN_MIN/MAX, malformed rejections) and binds/unbinds race-freely in EngineRenderer', async () => {
    // 1. Synchronous .cube text & bytes parsing + Data3DTexture creation
    const cube2 = buildIdentityCubeLutText(2, 'StudioWarm');
    const parsed2 = parseCubeLutText(cube2);
    expect(parsed2.title).toBe('StudioWarm');
    expect(parsed2.size).toBe(2);
    expect(parsed2.domainMin).toEqual([0, 0, 0]);
    expect(parsed2.domainMax).toEqual([1, 1, 1]);
    expect(parsed2.data).toHaveLength(2 * 2 * 2 * 3);

    const parsedBytes = parseCubeLutBytes(new TextEncoder().encode(cube2));
    expect(parsedBytes.data).toEqual(parsed2.data);

    const tex2 = createLut3DTextureFromCubeText(cube2);
    expect(tex2).toBeInstanceOf(THREE.Data3DTexture);
    expect(tex2.minFilter).toBe(THREE.LinearFilter);
    expect(tex2.magFilter).toBe(THREE.LinearFilter);
    expect(tex2.wrapS).toBe(THREE.ClampToEdgeWrapping);
    expect(tex2.wrapT).toBe(THREE.ClampToEdgeWrapping);
    expect(tex2.wrapR).toBe(THREE.ClampToEdgeWrapping);
    expect(tex2.colorSpace).toBe(THREE.NoColorSpace);
    expect(tex2.image.width).toBe(2);
    expect(tex2.image.height).toBe(2);
    expect(tex2.image.depth).toBe(2);
    tex2.dispose();

    // DOMAIN_MIN / DOMAIN_MAX resampling check
    const domainCube = [
      'LUT_3D_SIZE 2',
      'DOMAIN_MIN 0.0 0.0 0.0',
      'DOMAIN_MAX 0.5 0.5 0.5',
      '0 0 0',
      '1 0 0',
      '0 1 0',
      '1 1 0',
      '0 0 1',
      '1 0 1',
      '0 1 1',
      '1 1 1',
    ].join('\n');
    const domainTex = createLut3DTextureFromCubeText(domainCube);
    // Corner (1,1,1) clamped to domainMax=0.5 saturates to 255
    const dataU8 = domainTex.image.data as Uint8Array;
    expect(dataU8[dataU8.length - 4]).toBe(255);
    domainTex.dispose();

    // Malformed .cube rejections
    expect(() => parseCubeLutText('LUT_1D_SIZE 16\n0 0 0\n')).toThrow(/1D/i);
    expect(() => parseCubeLutText('LUT_3D_SIZE 1\n0 0 0\n')).toThrow(/LUT_3D_SIZE/);
    expect(() => parseCubeLutText('LUT_3D_SIZE 65\n')).toThrow(/LUT_3D_SIZE/);
    expect(() => parseCubeLutText('TITLE "MissingSize"\n')).toThrow(/missing LUT_3D_SIZE/i);
    expect(() => parseCubeLutText('TITLE "MissingSize"\n0 0 0\n')).toThrow(/before LUT_3D_SIZE/i);
    expect(() => parseCubeLutText('LUT_3D_SIZE 2\n0 0 0\n')).toThrow(/expected 8/i);
    expect(() => parseCubeLutText('LUT_3D_SIZE 2\n0 0 NaN\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n0 0 0\n')).toThrow(/non-finite/i);
    expect(() => parseCubeLutText('LUT_3D_SIZE 2\nDOMAIN_MIN 1 0 0\nDOMAIN_MAX 0 1 1\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n')).toThrow(/DOMAIN_MAX/i);
    expect(() => parseCubeLutText('LUT_3D_SIZE 2\nUNKNOWN_KW 1\n')).toThrow(/Unknown .cube/i);
    expect(() => createLut3DTextureFromCubeBytes(new TextEncoder().encode('BAD\n'))).toThrow();

    // 2. EngineRenderer registerLutCubeBytes (sync 0-fetch), remote fetch, race-free generation counter, unbind, dispose
    const eng = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const embeddedBytes = new TextEncoder().encode(buildIdentityCubeLutText(4, 'Embedded'));
    eng.registerLutCubeBytes('/assets/luts/embedded.cube', embeddedBytes);
    eng.applyLookDev({
      post: {
        grade: {
          lutUrl: '/assets/luts/embedded.cube',
          lutIntensity: 0.75,
        },
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(eng.postProcessingPipeline!.isLutBound).toBe(true);
    expect(eng.postProcessingPipeline!.lookUniforms.uLutIntensity.value).toBeCloseTo(0.75, 5);

    // Intensity slider update stays zero-recompile / does not re-fetch
    eng.postProcessingPipeline!.renderPipeline.needsUpdate = false;
    eng.applyLookDev({ post: { grade: { lutIntensity: 0.4 } } });
    expect(eng.postProcessingPipeline!.renderPipeline.needsUpdate).toBe(false);
    expect(eng.postProcessingPipeline!.lookUniforms.uLutIntensity.value).toBeCloseTo(0.4, 5);

    // Clearing lutUrl unbinds cleanly
    eng.applyLookDev({ post: { grade: { lutUrl: '' } } });
    expect(eng.postProcessingPipeline!.isLutBound).toBe(false);

    // Race-free async fetch: slow /slow.cube superseded by fast /fast.cube
    let resolveSlow!: (res: Response) => void;
    const slowCubeBytes = new TextEncoder().encode(buildIdentityCubeLutText(2, 'Slow'));
    const fastCubeBytes = new TextEncoder().encode(buildIdentityCubeLutText(4, 'Fast'));
    fetchSpy.mockImplementation((url: string) => {
      if (url === '/assets/luts/slow.cube') {
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (url === '/assets/luts/fast.cube') {
        return Promise.resolve({
          ok: true,
          arrayBuffer: async () => fastCubeBytes.buffer.slice(0),
        } as Response);
      }
      return Promise.resolve({ ok: false, status: 404 } as Response);
    });

    const pSlow = eng.applyLookDevAsync({
      post: { grade: { lutUrl: '/assets/luts/slow.cube', lutIntensity: 0.8 } },
    });
    const pFast = eng.applyLookDevAsync({
      post: { grade: { lutUrl: '/assets/luts/fast.cube', lutIntensity: 0.6 } },
    });
    await pFast;
    resolveSlow({
      ok: true,
      arrayBuffer: async () => slowCubeBytes.buffer.slice(0),
    } as Response);
    await pSlow;

    // Fast LUT remains active (slow response did NOT overwrite fast!)
    expect(eng.getLookDev().post.grade.lutUrl).toBe('/assets/luts/fast.cube');
    expect(eng.postProcessingPipeline!.isLutBound).toBe(true);
    expect(
      (eng as unknown as { activeLutUrl: string | undefined }).activeLutUrl,
    ).toBe('/assets/luts/fast.cube');

    // Refuses fetch('data:...') cleanly
    fetchSpy.mockClear();
    await expect(
      eng.applyLookDevAsync({
        post: { grade: { lutUrl: 'data:text/plain;base64,QQ==' } },
      }),
    ).rejects.toThrow(/data:/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Dispose cleans up cached LUT Data3DTextures
    const lutCache = (
      eng as unknown as { lutCache: Map<string, { texture: THREE.Data3DTexture }> }
    ).lutCache;
    const disposeSpies = Array.from(lutCache.values()).map((entry) =>
      vi.spyOn(entry.texture, 'dispose'),
    );
    await eng.dispose();
    expect(lutCache.size).toBe(0);
    for (const spy of disposeSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });
});
