import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
  type StorageBufferAttribute,
} from 'three/webgpu';
import { context, float, normalView, texture, uniform, uv } from 'three/tsl';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DynamicShapeKind,
  GAME_CMD_CAPACITY,
  GAME_CMD_MAGIC,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_COMMAND_BYTES,
  GAME_NONE_ENTITY,
  GERRY_ABI_VERSION,
  GameOpcode,
  GameWorldMode,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_MAGIC,
  RENDER_ENTITY_META_EPOCH_SHIFT,
  RENDER_ENTITY_META_INDEX_MASK,
  RENDER_ENTITY_META_MAX_ENTRIES,
  RENDER_FRAME_MAGIC,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTES,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTES,
  RENDER_HERO_TABLE_MAGIC,
  RENDER_MAX_INSTANCES,
  RENDER_META_ABI_VERSION,
  SHAPE_FLAG_KINEMATIC_POS,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SPAWN_FLAG_RENDERABLE,
  SimFeatureId,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_CONFIG_MAGIC,
  WORLD_FLAG_BUILTIN_PLAYER,
} from '@gerry-engine/abi';
import {
  LOOK_DEV_PRESETS,
  resolveLookDev,
  serializeLookDevToGSceneEnvironment,
  type LookDevPatch,
} from '../src/look.js';
import {
  COHORT_ENTITY_HISTORY_BYTES,
  COHORT_ENTITY_HISTORY_MAX_ENTITIES,
  COHORT_ENTITY_META_BYTES,
  COHORT_ENTITY_META_MAX_ENTRIES,
  COHORT_HISTORY_VALID_BIT,
  ClusteredLightingSystem,
  CohortEntityHistorySystem,
  DualKawaseBloomNode,
  EnginePostPipeline,
  EngineRenderer,
  EngineTaaNode,
  EngineVelocityNode,
  HeroSkinningManager,
  LOD_FADE_GOLDEN_RATIO,
  StaticArchitectureBuilder,
  TAAU_DEFAULT_HISTORY_WEIGHT,
  TAAU_DEFAULT_RENDER_SCALE,
  TAAU_HALTON_COUNT,
  TAA_DEFAULT_HISTORY_WEIGHT,
  TAA_HALTON_COUNT,
  TAA_REACTIVE_MRT_NAME,
  VFX_REACTIVE_MASK_SCALE,
  VfxParticlesCpu,
  VfxParticlesGpu,
  VfxRibbons,
  WasmRenderArenaSync,
  applyGeometricSpecularAA,
  applyIgnLodCrossFadeNode,
  applyMicroDetailSurfaceGradient,
  applyProjectionJitter,
  catmullRom5TapCpu,
  clearProjectionJitter,
  computeLodFadeTemporalSeed,
  computeTaaTextureMipBias,
  createCohortNodeMaterial,
  createDefaultStressArenaSpecs,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  createEngineTaa,
  createLodFadeFrameSeedUniform,
  createProceduralPbrTextureSet,
  createReactiveBlendMode,
  createVatAssetFromArrays,
  createVatBindingFromAsset,
  createVatPositionDeltaNode,
  createVfxReactiveMaskNode,
  createVfxReactiveMrtNode,
  decodeRenderEntityIndex,
  decodeRenderEntityPoseEpoch,
  encodeAnimClipPhase,
  evalIgnCpu,
  evaluateEntityHistoryMotionCpu,
  getCohortHistoryVramBytes,
  getUnjitteredProjectionMatrix,
  halton23Cpu,
  halton23OffsetCpu,
  resolveRenderEntityMetaFromFeatureTable,
  sampleHexTiledPbrTriplet,
  shouldKeepLodCrossFadePixelCpu,
  updateLodFadeFrameSeedUniform,
  ycocgVarianceClipCpu,
  type EntityHistoryCpuSlot,
} from '../src/index.js';
import { taauReconWeightCpu } from '../src/tsl-taa.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SIM_SIMD128_WASM_PATH = resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm');

interface SimWasmExports {
  readonly memory: WebAssembly.Memory;
  sim_init(): void;
  sim_scene_clear?(): void;
  sim_config_ptr(): number;
  sim_build_tables_ptr(): number;
  sim_init_configured(): void;
  sim_entity_alloc(): number;
  sim_cmd_ptr(): number;
  sim_render_header_ptr(): number;
  sim_visible_instance_count(): number;
  sim_step_frame(dt: number): number;
  sim_feature_table_ptr(): number;
  sim_feature_table_len(): number;
}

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
    readonly features?: readonly string[];
    readonly compatibilityMode?: boolean;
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
    readonly contextNode?: unknown;
    readonly mrt?: unknown;
    readonly renderTarget?: THREE.RenderTarget;
  },
): { vertexShader: string; fragmentShader: string } {
  const camera = options?.camera ?? new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversedDepthBuffer);
  if (options?.mrt !== undefined) {
    vi.spyOn(mockR, 'getMRT').mockReturnValue(options.mrt as never);
    vi.spyOn(mockR, 'getRenderTarget').mockReturnValue(
      (options.renderTarget ?? {
        textures: [{ name: 'output' }, { name: 'velocity' }, { name: 'reactive' }],
        texture: { name: 'output' },
      }) as never,
    );
  }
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
  if (options?.contextNode && typeof options.contextNode === 'object') {
    const flowCtx = (
      options.contextNode as { getFlowContextData?: () => Record<string, unknown> }
    ).getFlowContextData?.();
    if (flowCtx) {
      Object.assign(builder.context, flowCtx);
    }
  }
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

function countWgslStorageBindings(wgsl: string): number {
  const matches = wgsl.match(/var<\s*storage\b/g);
  return matches ? matches.length : 0;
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

function makeIndexedBoxGeometry(): THREE.BufferGeometry {
  return new THREE.BoxGeometry(1, 1, 1);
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Gerry Engine v0.6.3 Track B — F1 TAA/TAAU, Feature 11 & CohortEntityHistory', () => {
  describe('1. Live `gerry_sim_simd128.wasm` Feature 11 (`SimFeatureId.RenderEntityMeta = 11`)', () => {
    it('resolves RenderEntityMeta, bumps pose_epoch on spawn/teleport/despawn, and rebinds views across wasm.memory.grow()', async (ctx) => {
      const requireBins =
        process.env.CI === 'true' ||
        process.env.XTASK_REQUIRE_WASM_BINARIES === '1' ||
        process.env.GERRY_REQUIRE_WASM_BINARIES === '1';
      if (!existsSync(SIM_SIMD128_WASM_PATH)) {
        if (requireBins) {
          throw new Error(`Missing Wasm binary at ${SIM_SIMD128_WASM_PATH}`);
        }
        ctx.skip('gerry_sim_simd128.wasm not present before build:wasm');
        return;
      }

      expect(SimFeatureId.RenderEntityMeta).toBe(11);
      const wasmBytes = readFileSync(SIM_SIMD128_WASM_PATH);
      const inst = (await WebAssembly.instantiate(wasmBytes, {})).instance;
      const sim = inst.exports as unknown as SimWasmExports;

      // Initialize configured Empty world to test deterministic Spawn -> Teleport -> Despawn epoch bumps
      sim.sim_scene_clear?.();
      const cfgPtr = sim.sim_config_ptr() >>> 0;
      new Uint8Array(sim.memory.buffer, cfgPtr, WORLD_CONFIG_BYTES).fill(0);
      const dvCfg = new DataView(sim.memory.buffer);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.magic, WORLD_CONFIG_MAGIC, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.structBytes, WORLD_CONFIG_BYTES, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Empty, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.flags, WORLD_FLAG_BUILTIN_PLAYER, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 16, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.dynamicShapeCount, 1, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cohortCount, 1, true);
      dvCfg.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.seed, 7, true);
      dvCfg.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraQuat + 12, 1.0, true);

      const tblPtr = sim.sim_build_tables_ptr() >>> 0;
      new Uint8Array(sim.memory.buffer, tblPtr, 1536).fill(0);
      const dvTbl = new DataView(sim.memory.buffer);
      const shapeBase = tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.shapes;
      dvTbl.setUint8(shapeBase, DynamicShapeKind.Sphere);
      dvTbl.setUint8(shapeBase + 3, SHAPE_FLAG_KINEMATIC_POS);
      dvTbl.setFloat32(shapeBase + 4, 0.5, true);
      dvTbl.setFloat32(shapeBase + 8, 0.5, true);
      dvTbl.setFloat32(shapeBase + 12, 0.5, true);
      dvTbl.setFloat32(shapeBase + 16, 1.0, true);
      dvTbl.setFloat32(shapeBase + 20, 0.5, true);

      sim.sim_init_configured();

      const ftPtr = sim.sim_feature_table_ptr() >>> 0;
      const ftLen = sim.sim_feature_table_len() >>> 0;
      const metaInfo = resolveRenderEntityMetaFromFeatureTable(sim.memory, ftPtr, ftLen);
      expect(metaInfo.available).toBe(true);
      expect(metaInfo.version).toBe(RENDER_META_ABI_VERSION);
      expect(metaInfo.byteOffset % 64).toBe(0);
      expect(metaInfo.entryCount).toBe(RENDER_ENTITY_META_MAX_ENTRIES);

      const pushCmd = (writeFn: (dv: DataView, slotPtr: number) => void) => {
        const cmdBufPtr = sim.sim_cmd_ptr() >>> 0;
        const dv = new DataView(sim.memory.buffer);
        if (dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, true) !== GAME_CMD_MAGIC) {
          dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, GAME_CMD_MAGIC, true);
          dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
          dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity, GAME_CMD_CAPACITY, true);
          dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, 0, true);
        }
        const idx = dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, true);
        const slotPtr = cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + idx * GAME_COMMAND_BYTES;
        new Uint8Array(sim.memory.buffer, slotPtr, GAME_COMMAND_BYTES).fill(0);
        writeFn(dv, slotPtr);
        dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, idx + 1, true);
      };

      const eHandle = sim.sim_entity_alloc() >>> 0;
      expect(eHandle).not.toBe(GAME_NONE_ENTITY);

      // 1. Spawn -> epoch = 1
      pushCmd((dv, slotPtr) => {
        dv.setUint8(slotPtr + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.SpawnBody);
        dv.setUint32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.target, eHandle, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnPos, 0, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnPos + 4, 2, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnPos + 8, 0, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnScale, 1.0, true);
        dv.setUint32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnTags, 1, true);
        dv.setUint16(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnFlags, SPAWN_FLAG_RENDERABLE, true);
      });
      sim.sim_step_frame(1 / 60);
      expect(sim.sim_visible_instance_count()).toBe(1);

      const arenaSync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);
      const storageRes = createDualTierStorageResources(true);
      const metaSsboAttr = {
        array: new Uint32Array(RENDER_ENTITY_META_MAX_ENTRIES),
        itemSize: 1,
        count: RENDER_ENTITY_META_MAX_ENTRIES,
        clearUpdateRanges: vi.fn(),
        addUpdateRange: vi.fn(),
        needsUpdate: false,
      } as unknown as StorageBufferAttribute;

      const hdrPtr = sim.sim_render_header_ptr() >>> 0;
      const sync1 = arenaSync.sync(sim.memory, hdrPtr, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: storageRes.ssboAttr,
        webglDataTex: null,
        taaActive: true,
        metaSsboAttr,
        metaSource: { simExports: sim },
      });
      expect(sync1.visibleInstanceCount).toBe(1);
      const word1 = arenaSync.currentEntityMetaView![0]!;
      const entitySlot = decodeRenderEntityIndex(word1);
      expect(decodeRenderEntityPoseEpoch(word1)).toBe(1);

      // 2. Teleport -> epoch increments to 2 on same AoSoA slot
      pushCmd((dv, slotPtr) => {
        dv.setUint8(slotPtr + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.Teleport);
        dv.setUint32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.target, eHandle, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.posePos, 1.5, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.posePos + 4, 2.5, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.posePos + 8, 0, true);
        dv.setInt16(slotPtr + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16 + 6, 32767, true);
      });
      sim.sim_step_frame(1 / 60);
      arenaSync.sync(sim.memory, hdrPtr, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: storageRes.ssboAttr,
        webglDataTex: null,
        taaActive: true,
        metaSsboAttr,
        metaSource: { simExports: sim },
      });
      const word2 = arenaSync.currentEntityMetaView![0]!;
      expect(decodeRenderEntityIndex(word2)).toBe(entitySlot);
      expect(decodeRenderEntityPoseEpoch(word2)).toBe(2);

      // 3. Despawn (epoch -> 3) then re-alloc/spawn same freed AoSoA slot (epoch -> 4)
      pushCmd((dv, slotPtr) => {
        dv.setUint8(slotPtr + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.Despawn);
        dv.setUint32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.target, eHandle, true);
      });
      sim.sim_step_frame(1 / 60);
      expect(sim.sim_visible_instance_count()).toBe(0);

      const eHandle2 = sim.sim_entity_alloc() >>> 0;
      pushCmd((dv, slotPtr) => {
        dv.setUint8(slotPtr + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.SpawnBody);
        dv.setUint32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.target, eHandle2, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnPos, -1, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnPos + 4, 2, true);
        dv.setFloat32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnScale, 1.0, true);
        dv.setUint32(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnTags, 1, true);
        dv.setUint16(slotPtr + GAME_COMMAND_BYTE_OFFSETS.spawnFlags, SPAWN_FLAG_RENDERABLE, true);
      });
      sim.sim_step_frame(1 / 60);

      // Verify live sim respawn epoch bump first, then test growable WebAssembly.Memory.grow(1) detachment + SSBO rebind
      const syncAfterRespawn = arenaSync.sync(sim.memory, hdrPtr, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: storageRes.ssboAttr,
        webglDataTex: null,
        taaActive: true,
        metaSsboAttr,
        metaSource: { simExports: sim },
      });
      expect(syncAfterRespawn.visibleInstanceCount).toBe(1);
      const wordReborn = arenaSync.currentEntityMetaView![0]!;
      expect(decodeRenderEntityIndex(wordReborn)).toBe(entitySlot);
      expect(decodeRenderEntityPoseEpoch(wordReborn)).toBe(4);

      const initialPages = Math.round(sim.memory.buffer.byteLength / 65536);
      const growMem = new WebAssembly.Memory({
        initial: initialPages,
        maximum: initialPages + 4,
      });
      new Uint8Array(growMem.buffer).set(new Uint8Array(sim.memory.buffer));

      arenaSync.sync(growMem, hdrPtr, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: storageRes.ssboAttr,
        webglDataTex: null,
        taaActive: true,
        metaSsboAttr,
        metaSource: { simExports: sim },
      });
      const prevBuf = growMem.buffer;
      const oldMetaView = arenaSync.currentEntityMetaView!;
      const rebindsBefore = arenaSync.totalMetaRebinds;
      growMem.grow(1);
      expect(oldMetaView.byteLength).toBe(0); // old ArrayBuffer detached!
      expect(growMem.buffer).not.toBe(prevBuf);

      const syncAfterGrow = arenaSync.sync(growMem, hdrPtr, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: storageRes.ssboAttr,
        webglDataTex: null,
        taaActive: true,
        metaSsboAttr,
        metaSource: { simExports: sim },
      });
      expect(syncAfterGrow.bufferRebound).toBe(true);
      expect(arenaSync.totalMetaRebinds).toBe(rebindsBefore + 1);
      expect(arenaSync.currentEntityMetaView!.buffer).toBe(growMem.buffer);
      expect(metaSsboAttr.array).toBe(arenaSync.currentEntityMetaView);

      const wordPostGrow = arenaSync.currentEntityMetaView![0]!;
      expect(decodeRenderEntityIndex(wordPostGrow)).toBe(entitySlot);
      expect(decodeRenderEntityPoseEpoch(wordPostGrow)).toBe(4);

      // 5. Graceful fallback when WebGL2 / TAA-off / missing Feature 11
      const glRes = arenaSync.syncEntityMeta(
        sim.memory,
        { simExports: sim },
        { isWebGPU: false, taaActive: false, metaSsboAttr },
        1,
      );
      expect(glRes.uploaded).toBe(false);
      expect(glRes.uploadedBytes).toBe(0);

      const emptyFtMem = new WebAssembly.Memory({ initial: 1 });
      const missingMeta = resolveRenderEntityMetaFromFeatureTable(
        emptyFtMem,
        16,
        SIM_FEATURE_TABLE_ENTRY_BYTES / SIM_FEATURE_TABLE_ENTRY_BYTES,
      );
      expect(missingMeta.available).toBe(false);
      storageRes.dispose();
    });
  });

  describe('2. `CohortEntityHistorySystem` & `createVatPositionDeltaNode`', () => {
    it('enforces lazy VRAM (0 <-> 2,719,744 B), uvec4 bitcast WGSL, positionPrevious, <= 8 vertex SSBOs, 0 nrmTex fetches in t-1 VAT, and WebGL2 0 SSBO / < 16 samplers', () => {
      const gpuStore = createDualTierStorageResources(true);
      const gpuAnim = createDualTierAnimStorageResources(true);
      const hist = new CohortEntityHistorySystem(gpuStore, gpuAnim);

      expect(COHORT_ENTITY_HISTORY_MAX_ENTITIES).toBe(51_200);
      expect(COHORT_ENTITY_HISTORY_BYTES).toBe(2_457_600);
      expect(COHORT_ENTITY_META_MAX_ENTRIES).toBe(65_536);
      expect(COHORT_ENTITY_META_BYTES).toBe(262_144);
      expect(hist.isSupported).toBe(true);
      expect(hist.isAllocated).toBe(false);
      expect(getCohortHistoryVramBytes(null)).toBe(0);
      expect(getCohortHistoryVramBytes(hist)).toBe(0);

      // Enable -> exact 2,719,744 B
      expect(hist.setEnabled(true)).toBe(true);
      expect(hist.isAllocated).toBe(true);
      expect(hist.getCohortHistoryVramBytes()).toBe(2_719_744);
      expect(getCohortHistoryVramBytes(hist)).toBe(2_719_744);

      // Compile scatter compute WGSL
      const scatterWgsl = buildComputeWgsl(hist.scatterComputeNode!, true);
      expect(scatterWgsl).toContain('vec4<u32>');
      expect(scatterWgsl).toContain('bitcast<u32>');
      expect(scatterWgsl).toContain(String(COHORT_HISTORY_VALID_BIT >>> 0));

      const mockComputeR = {
        compute: vi.fn(),
      } as unknown as WebGPURenderer;
      expect(hist.dispatchEntityHistoryScatter(mockComputeR, 0, 1)).toBe(0);
      expect(hist.dispatchEntityHistoryScatter(mockComputeR, 300, 1, 100, 200)).toBe(1);
      expect(hist.dispatchCount).toBe(1);

      // Compile VAT Cohort material with entityHistory + velocity MRT (needsPreviousData() === true)
      const asset = createVatAssetFromArrays(
        {
          format: 'gerry.vat/1',
          texWidth: 64,
          texHeight: 4,
          posScale: 1.0,
          vertexCount: 24,
          clips: [{ name: 'walk', firstFrame: 0, frameCount: 4, loop: true }],
        },
        new Uint16Array(64 * 4 * 4),
        new Uint8Array(64 * 4 * 4),
      );
      const vatBinding = createVatBindingFromAsset(asset, { enableCrossfade: true });
      const geom = makeIndexedBoxGeometry();
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);

      // Build post pipeline to borrow real packed+velocity MRT for needsPreviousData() === true
      const post = new EnginePostPipeline(makeMockNodeBuilderRenderer(true, true), scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
        aaMode: 'taa',
      });
      const preMrt = post.getDebugPassNodes().opaquePrePassNode!.getMRT()!;

      const cohort = createCohortNodeMaterial(
        {
          name: 'VatHistoryCohort',
          vat: vatBinding,
          entityHistory: hist,
        },
        gpuStore,
        gpuAnim,
        null,
        null,
        'high-60hz',
      );
      const mesh = new THREE.Mesh(geom, cohort.material);
      const wgsl = buildRenderShader(WGSLNodeBuilder, true, true, scene, cohort.material, mesh, {
        camera,
        mrt: preMrt,
        renderTarget: post.getDebugPassNodes().opaquePrePassNode!.renderTarget,
      });

      expect(wgsl.vertexShader).toContain('bitcast<vec4<f32>>');
      expect(wgsl.vertexShader).toContain('positionPrevious');
      expect(countWgslStorageBindings(wgsl.vertexShader)).toBeLessThanOrEqual(8);

      // Direct createVatPositionDeltaNode check: 0 nrmTex fetches!
      const posOnlyMat = new MeshStandardNodeMaterial();
      const deltaNode = createVatPositionDeltaNode(vatBinding, float(0.25), float(0.0));
      posOnlyMat.positionNode = deltaNode as never;
      const posOnlyWgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        posOnlyMat,
        new THREE.Mesh(geom, posOnlyMat),
        { camera },
      );
      // Only posTex sampled in vertex shader -> 1 texture_2d<f32>, 0 nrmTex!
      expect((posOnlyWgsl.vertexShader.match(/texture_2d<\s*f32\s*>/g) ?? []).length).toBe(1);
      posOnlyMat.dispose();

      // Disable frees VRAM back to 0 B
      hist.setEnabled(false);
      expect(hist.isAllocated).toBe(false);
      expect(hist.getCohortHistoryVramBytes()).toBe(0);

      // CPU motion reference validation
      const map = new Map<number, EntityHistoryCpuSlot>();
      map.set(7, {
        prevPosScale: [1, 2, 3, 1],
        prevRotQuat: [0, 0, 0, 1],
        prevClipPhaseA: 0.2,
        prevClipBlendB: 0.0,
        epochTag: (5 | COHORT_HISTORY_VALID_BIT) >>> 0,
        frameIndex: 10,
      });
      // Continuous frame -> uses t-1
      const okMotion = evaluateEntityHistoryMotionCpu(map, {
        entityIndex: 7,
        poseEpoch: 5,
        currPosScale: [2, 2, 3, 1],
        currRotQuat: [0, 0, 0, 1],
        currClipPhaseA: 0.3,
        frameIndex: 11,
      });
      expect(okMotion.usedHistory).toBe(true);
      expect(okMotion.prevPosScale).toEqual([1, 2, 3, 1]);

      // Teleport (epoch bumped 5 -> 6) -> falls back to current pose (0 streak)
      const teleportMotion = evaluateEntityHistoryMotionCpu(map, {
        entityIndex: 7,
        poseEpoch: 6,
        currPosScale: [20, 2, 3, 1],
        currRotQuat: [0, 0, 0, 1],
        currClipPhaseA: 0.3,
        frameIndex: 11,
      });
      expect(teleportMotion.usedHistory).toBe(false);
      expect(teleportMotion.prevPosScale).toEqual([20, 2, 3, 1]);

      // WebGL 2: 0 SSBOs & < 16 samplers
      const glStore = createDualTierStorageResources(false);
      const glAnim = createDualTierAnimStorageResources(false);
      const glHist = new CohortEntityHistorySystem(glStore, glAnim);
      expect(glHist.isSupported).toBe(false);
      expect(glHist.setEnabled(true)).toBe(false);
      expect(glHist.getCohortHistoryVramBytes()).toBe(0);

      const glCohort = createCohortNodeMaterial(
        { name: 'WebGL2Cohort', vat: vatBinding, entityHistory: glHist },
        glStore,
        glAnim,
        null,
        null,
        'high-60hz',
      );
      const glSl = buildRenderShader(
        GLSLNodeBuilder,
        false,
        true,
        scene,
        glCohort.material,
        new THREE.Mesh(geom, glCohort.material),
        { camera },
      );
      expect(countActiveGlslSamplers(glSl.fragmentShader).length).toBeLessThan(16);

      glCohort.material.dispose();
      glHist.dispose();
      glAnim.dispose();
      glStore.dispose();
      cohort.material.dispose();
      post.dispose();
      geom.dispose();
      asset.posTex.dispose();
      asset.nrmTex?.dispose();
      hist.dispose();
      gpuAnim.dispose();
      gpuStore.dispose();
    });
  });

  describe('3. `EngineTaaNode`, `EnginePostPipeline` F1 TAA/TAAU, VFX Reactive, Skinning & Diagnostics', () => {
    beforeAll(async () => {
      await EnginePostPipeline.preloadPassesAsync({
        smaa: true,
        godrays: true,
        ssr: true,
        ssilvb: true,
      });
    });

    it('verifies Halton(2,3) jitter, YCoCg variance clipping, Catmull-Rom 5-tap, Lanczos2ApproxSq TAAU 0.75x, mipBias & createReactiveBlendMode()', () => {
      // 1. Halton(2,3) sequence & camera jitter
      expect(TAA_HALTON_COUNT).toBe(16);
      expect(TAAU_HALTON_COUNT).toBe(32);
      const h0 = halton23Cpu(0, 16);
      const h16 = halton23Cpu(16, 16);
      expect(h0).toEqual(h16);
      for (let i = 0; i < 32; i++) {
        const [ox, oy] = halton23OffsetCpu(i, 32);
        expect(ox).toBeGreaterThanOrEqual(-0.5);
        expect(ox).toBeLessThan(0.5);
        expect(oy).toBeGreaterThanOrEqual(-0.5);
        expect(oy).toBeLessThan(0.5);
      }

      const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      cam.updateProjectionMatrix();
      const origProj = cam.projectionMatrix.clone();
      applyProjectionJitter(cam, 960, 540, 1, 'taau');
      expect(cam.projectionMatrix.equals(origProj)).toBe(false);
      expect(getUnjitteredProjectionMatrix(cam).equals(origProj)).toBe(true);
      expect(clearProjectionJitter(cam)).toBe(true);
      expect(cam.projectionMatrix.equals(origProj)).toBe(true);

      // 2. Calibrated Mip bias formula: -log2(outW / inW) - 0.35 (and explicit constantOffset override)
      expect(computeTaaTextureMipBias(1280, 1280)).toBeCloseTo(-0.35, 6);
      expect(computeTaaTextureMipBias(960, 1280)).toBeCloseTo(-Math.log2(1280 / 960) - 0.35, 6);
      expect(computeTaaTextureMipBias(960, 1280, 0.5)).toBeCloseTo(
        -Math.log2(1280 / 960) - 0.5,
        6,
      );

      // 2b. Non-negative truncated Gaussian upsample weights (zero Lanczos ringing/collapse)
      expect(taauReconWeightCpu(0, 0)).toBe(1.0);
      expect(taauReconWeightCpu(1.3333, 0)).toBeGreaterThan(0);
      expect(taauReconWeightCpu(0.6667, 0.6667)).toBeGreaterThan(0);
      expect(taauReconWeightCpu(2.0, 0)).toBe(0);
      for (let dy = -2; dy <= 2; dy += 0.25) {
        for (let dx = -2; dx <= 2; dx += 0.25) {
          expect(taauReconWeightCpu(dx, dy)).toBeGreaterThanOrEqual(0);
        }
      }

      // 3. Salvi 2016 YCoCg variance clipping & Catmull-Rom 5-tap
      const flatNeighbors = Array.from({ length: 9 }, () => [0.5, 0.5, 0.5] as const);
      const clippedStatic = ycocgVarianceClipCpu(flatNeighbors, [10.0, 0.0, 0.0], 0);
      expect(clippedStatic[0]).toBeCloseTo(0.5, 3);
      expect(clippedStatic[1]).toBeCloseTo(0.5, 3);

      const noisyNeighbors = [
        [0.4, 0.4, 0.4],
        [0.6, 0.6, 0.6],
        [0.5, 0.5, 0.5],
        [0.45, 0.45, 0.45],
        [0.55, 0.55, 0.55],
      ] as const;
      const slowClip = ycocgVarianceClipCpu(noisyNeighbors, [0.9, 0.9, 0.9], 0.0);
      const fastClip = ycocgVarianceClipCpu(noisyNeighbors, [0.9, 0.9, 0.9], 40.0);
      expect(fastClip[0]).toBeLessThanOrEqual(slowClip[0] + 1e-5);

      const crConst = catmullRom5TapCpu(() => [0.25, 0.5, 0.75], 0.37, 0.63, 1280, 720);
      expect(crConst[0]).toBeCloseTo(0.25, 4);
      expect(crConst[1]).toBeCloseTo(0.5, 4);
      expect(crConst[2]).toBeCloseTo(0.75, 4);

      // 4. EngineTaaNode defaults (RGBA16F history) + SOTA Gaussian TAAU WGSL compilation
      const dummyTex = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
      const dummyNode = texture(dummyTex);
      const scene = new THREE.Scene();
      const taa = createEngineTaa(
        dummyNode,
        dummyNode,
        dummyNode,
        cam,
        { mode: 'taau', renderer: makeMockNodeBuilderRenderer(true, true) },
      );
      expect(taa).toBeInstanceOf(EngineTaaNode);
      expect(taa.renderScale).toBe(TAAU_DEFAULT_RENDER_SCALE);
      expect(taa.historyWeight).toBe(TAAU_DEFAULT_HISTORY_WEIGHT);
      expect(taa.isUsingRg11b10UFloat).toBe(false);
      expect(taa.historyRenderTarget.texture.format).toBe(THREE.RGBAFormat);
      expect(taa.historyRenderTarget.texture.type).toBe(THREE.HalfFloatType);
      expect(taa.resolveRenderTarget.texture.type).toBe(THREE.HalfFloatType);
      expect(taa.getVramBytes(1280, 720)).toBe(1280 * 720 * 8 * 2);
      const taa1x = createEngineTaa(
        dummyNode,
        dummyNode,
        dummyNode,
        cam,
        { mode: 'taa' },
      );
      expect(taa1x.renderScale).toBe(1.0);
      expect(taa1x.historyWeight).toBe(TAA_DEFAULT_HISTORY_WEIGHT);
      taa1x.dispose();

      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new MeshStandardNodeMaterial());
      const taaOutMat = new MeshStandardNodeMaterial();
      taaOutMat.fragmentNode = taa.getTextureNode() as never;
      buildRenderShader(WGSLNodeBuilder, true, true, scene, taaOutMat, quad, { camera: cam });
      const resolveWgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        taa.resolveMaterial,
        quad,
        {
          camera: cam,
        },
      );
      // Non-negative Gaussian reconstruction (1.85) + Gaussian YCoCg moments (2.29) + widened Salvi gamma (0.85, 1.5) + thin-feature lock (0.2) + velocity blend (128.0)
      expect(resolveWgsl.fragmentShader).toContain('1.85');
      expect(resolveWgsl.fragmentShader).toContain('2.29');
      expect(resolveWgsl.fragmentShader).toContain('0.85');
      expect(resolveWgsl.fragmentShader).toContain('1.5');
      expect(resolveWgsl.fragmentShader).toContain('0.2');
      expect(resolveWgsl.fragmentShader).toContain('128.0');
      expect(resolveWgsl.fragmentShader).toContain('textureSampleLevel');
      expect(resolveWgsl.fragmentShader).not.toMatch(/\btextureSample\s*\(/);

      // 5. createReactiveBlendMode() & VFX reactive MRT integration
      expect(TAA_REACTIVE_MRT_NAME).toBe('reactive');
      expect(VFX_REACTIVE_MASK_SCALE).toBe(0.85);
      const blend = createReactiveBlendMode();
      expect(blend.blending).toBe(THREE.CustomBlending);
      expect(blend.blendEquation).toBe(THREE.MaxEquation);
      expect(blend.blendEquationAlpha).toBe(THREE.MaxEquation);
      expect(blend.blendSrc).toBe(THREE.OneFactor);
      expect(blend.blendDst).toBe(THREE.OneFactor);

      const post = new EnginePostPipeline(makeMockNodeBuilderRenderer(true, true), scene, cam, {
        quality: 'high-60hz',
        isWebGPU: true,
        aaMode: 'taau',
        enableSsr: true,
        enableGodrays: true,
      });
      const dbg = post.getDebugPassNodes();
      const reactiveTex = dbg.scenePass.getTexture(TAA_REACTIVE_MRT_NAME);
      expect(reactiveTex.format).toBe(THREE.RedFormat);
      expect(reactiveTex.type).toBe(THREE.UnsignedByteType);

      // VFX GPU, CPU, and Ribbons write reactive mask and compile cleanly against scenePass MRT
      const vfxGpu = new VfxParticlesGpu({ maxParticles: 64 });
      vfxGpu.queueBurst({ preset: 'spark', count: 4 });
      expect(vfxGpu.reactiveEnabled).toBe(true);
      expect(vfxGpu.alphaMesh!.material.mrtNode).not.toBeNull();
      const vfxGpuWgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        vfxGpu.alphaMesh!.material,
        vfxGpu.alphaMesh!,
        { camera: cam, mrt: dbg.scenePass.getMRT(), renderTarget: dbg.scenePass.renderTarget },
      );
      expect(vfxGpuWgsl.fragmentShader).toContain('0.85');
      vfxGpu.setReactiveMaskEnabled(false);
      expect(vfxGpu.alphaMesh!.material.mrtNode).toBeNull();
      vfxGpu.dispose();

      const vfxCpu = new VfxParticlesCpu({ maxParticles: 32 });
      vfxCpu.queueBurst({ preset: 'smoke', count: 2 });
      expect(vfxCpu.reactiveEnabled).toBe(true);
      expect(vfxCpu.getReactiveNodes().alpha).not.toBeNull();
      vfxCpu.dispose();

      const vfxRib = new VfxRibbons({ maxTrails: 2, maxTrailPoints: 8 });
      vfxRib.spawnTrailWithId(1);
      expect(vfxRib.reactiveEnabled).toBe(true);
      expect(vfxRib.additiveMesh!.material.mrtNode).not.toBeNull();
      vfxRib.dispose();

      // Standalone reactive helpers
      expect(createVfxReactiveMaskNode(float(0.5))).toBeTruthy();
      expect(createVfxReactiveMrtNode(float(0.5)).has(TAA_REACTIVE_MRT_NAME)).toBe(true);

      // 6. (inW, inH) pre-pass sizing & DualKawaseBloom post-TAA ordering
      post.resize(1280, 720);
      expect(post.taaRenderScale).toBe(0.75);
      expect(dbg.scenePass.getResolutionScale()).toBeCloseTo(0.75, 4);
      expect(dbg.opaquePrePassNode!.getResolutionScale()).toBeCloseTo(0.75, 4);
      expect(dbg.hiZPyramid!.fullWidth).toBe(960);
      expect(dbg.hiZPyramid!.fullHeight).toBe(540);
      expect(dbg.prevHdrPyramid!.mipRenderTargets[0]!.width).toBe(480);
      expect(dbg.prevHdrPyramid!.mipRenderTargets[0]!.height).toBe(270);
      expect(dbg.ssrNode!.renderTarget.width).toBe(480);
      expect(dbg.ssrNode!.renderTarget.height).toBe(270);
      expect(dbg.taaNode!.resolveRenderTarget.width).toBe(1280);
      expect(dbg.taaNode!.resolveRenderTarget.height).toBe(720);

      const bloomNode = (post as unknown as { bloomNode: DualKawaseBloomNode }).bloomNode;
      expect(bloomNode).toBeInstanceOf(DualKawaseBloomNode);
      // Bloom runs AFTER EngineTaaNode (so bloom.inputNode pulls from taaNode output, not raw scenePass)
      expect(bloomNode.inputNode).not.toBe(dbg.scenePass.getTextureNode('output'));

      // Negative mip bias applied on fragment-stage 2D textures via scenePass.contextNode
      const tex2d = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(255), 4, 4);
      tex2d.minFilter = THREE.LinearMipmapLinearFilter;
      tex2d.magFilter = THREE.LinearFilter;
      tex2d.generateMipmaps = true;
      tex2d.needsUpdate = true;
      const pbrMat = new MeshStandardNodeMaterial({ map: tex2d });
      const pbrMesh = new THREE.Mesh(makeIndexedBoxGeometry(), pbrMat);
      const pbrWgsl = buildRenderShader(WGSLNodeBuilder, true, true, scene, pbrMat, pbrMesh, {
        camera: cam,
        contextNode: dbg.scenePass.contextNode,
      });
      expect(pbrWgsl.fragmentShader).toContain('textureSampleGrad');
      tex2d.dispose();
      pbrMat.dispose();
      pbrMesh.geometry.dispose();

      post.dispose();
      taa.dispose();
      taaOutMat.dispose();
      quad.geometry.dispose();
      (quad.material as THREE.Material).dispose();
      dummyTex.dispose();
    });

    it('verifies HeroSkinningManager velocity/swap reset, EngineVelocityNode, tsl-lod-fade temporal IGN seed, zero-three look.ts, diagnostics & auto-downgrades', async () => {
      // 1. HeroSkinningManager bone history + swap velocity reset
      const scene = new THREE.Scene();
      const heroMgr = new HeroSkinningManager(scene, 8);
      const geom = new THREE.BoxGeometry(1, 2, 1);
      const vCount = geom.getAttribute('position').count;
      const sIdx = new Uint16Array(vCount * 4);
      const sWts = new Float32Array(vCount * 4);
      for (let i = 0; i < vCount; i++) sWts[i * 4] = 1;
      geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(sIdx, 4));
      geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sWts, 4));

      const bone = new THREE.Bone();
      bone.name = 'RootBone';
      const sm = new THREE.SkinnedMesh(geom, new THREE.MeshStandardMaterial({ color: 0xffffff }));
      sm.add(bone);
      sm.bind(new THREE.Skeleton([bone]));

      const clip = new THREE.AnimationClip('move', 1.0, [
        new THREE.VectorKeyframeTrack('RootBone.position', [0, 1], [0, 0, 0, 2, 0, 0]),
      ]);
      heroMgr.registerArchetype({ archetypeId: 1, source: sm, clips: [clip] });

      const mem = new WebAssembly.Memory({ initial: 4 });
      const animHdrOff = 64;
      const animBufOff = 256;
      const heroTblOff = 256 + 40960 * 16;
      mem.grow(Math.ceil((heroTblOff + RENDER_HERO_TABLE_BYTES) / 65536));
      const hdrU32 = new Uint32Array(mem.buffer, animHdrOff, 16);
      hdrU32[0] = RENDER_ANIM_MAGIC;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset >>> 2] = animBufOff;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset >>> 2] = heroTblOff;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount >>> 2] = 1;
      const hU32 = new Uint32Array(mem.buffer, heroTblOff, RENDER_HERO_TABLE_BYTES >>> 2);
      const hF32 = new Float32Array(mem.buffer, heroTblOff, RENDER_HERO_TABLE_BYTES >>> 2);
      hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.magic >>> 2] = RENDER_HERO_TABLE_MAGIC;
      hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.count >>> 2] = 1;
      hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.maxHeroes >>> 2] = 8;

      const writeHero = (entityId: number, x: number, phase: number) => {
        const w = RENDER_HERO_TABLE_BYTE_OFFSETS.heroes >>> 2;
        hF32[w] = x;
        hF32[w + 3] = 1;
        hF32[w + 7] = 1;
        hF32[w + 8] = encodeAnimClipPhase(0, phase);
        hU32[w + (RENDER_HERO_RECORD_BYTE_OFFSETS.entityId >>> 2)] = entityId;
        hU32[w + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] = 1;
      };

      const arenaSync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);
      const ssbo = {
        array: new Float32Array(40960 * 4),
        itemSize: 4,
        count: 40960,
        clearUpdateRanges: () => {},
        addUpdateRange: () => {},
        needsUpdate: false,
      } as unknown as StorageBufferAttribute;

      // Frame 1: newly active hero entity 500 -> velocityReset = true, epoch = 1
      writeHero(500, 0, 0.0);
      arenaSync.syncAnim(mem, animHdrOff, {
        isWebGPU: true,
        renderer: null,
        animSsboAttr: ssbo,
        animWebglDataTex: null,
      });
      heroMgr.syncFromArena(arenaSync, 1);
      const instRoot = heroMgr.getInstanceForEntity(500)!;
      expect(instRoot.userData.resetVelocityFrame).toBe(true);
      expect(instRoot.userData.velocityResetEpoch).toBe(1);

      // Frame 2: same entity 500 continues -> resetVelocityFrame cleared to false, previousBoneMatrices preserves t-1
      writeHero(500, 3, 0.5);
      arenaSync.syncAnim(mem, animHdrOff, {
        isWebGPU: true,
        renderer: null,
        animSsboAttr: ssbo,
        animWebglDataTex: null,
      });
      heroMgr.syncFromArena(arenaSync, 1);
      expect(instRoot.userData.resetVelocityFrame).toBe(false);
      expect(instRoot.userData.velocityResetEpoch).toBe(1);

      // Frame 3: swap to entity 501 reusing the pooled slot -> resetVelocityFrame = true, epoch = 2
      writeHero(501, 20, 0.9);
      arenaSync.syncAnim(mem, animHdrOff, {
        isWebGPU: true,
        renderer: null,
        animSsboAttr: ssbo,
        animWebglDataTex: null,
      });
      heroMgr.syncFromArena(arenaSync, 1);
      const swappedRoot = heroMgr.getInstanceForEntity(501)!;
      expect(swappedRoot).toBe(instRoot);
      expect(swappedRoot.userData.resetVelocityFrame).toBe(true);
      expect(swappedRoot.userData.velocityResetEpoch).toBe(2);

      // EngineVelocityNode snaps previousModelWorldMatrix on resetVelocityFrame / epoch advance
      const velNode = new EngineVelocityNode();
      const movedObj = new THREE.Mesh(geom, new THREE.MeshStandardMaterial());
      movedObj.position.set(12, 3, -4);
      movedObj.updateMatrixWorld(true);
      movedObj.userData = { resetVelocityFrame: true, velocityResetEpoch: 5 };
      velNode.update({
        frameId: 10,
        camera: new THREE.PerspectiveCamera(),
        object: movedObj,
      } as never);
      expect((velNode.previousModelWorldMatrix.value as THREE.Matrix4).elements[12]).toBeCloseTo(
        12,
        5,
      );
      heroMgr.dispose();
      geom.dispose();

      // 2. tsl-lod-fade stabilized IGN seed under TAAU (prevents binary depth/YCoCg thrashing)
      expect(computeLodFadeTemporalSeed(5, false)).toBe(0);
      expect(computeLodFadeTemporalSeed(1, true)).toBe(0);
      const uSeed = createLodFadeFrameSeedUniform(0);
      expect(updateLodFadeFrameSeedUniform(uSeed, 2, true)).toBe(0);
      expect(evalIgnCpu(10, 20, 0)).not.toBeCloseTo(
        evalIgnCpu(10, 20, LOD_FADE_GOLDEN_RATIO),
        3,
      );

      // Complementary partition invariant holds for both stabilized (0) and explicit temporal seeds
      for (const seedVal of [0, LOD_FADE_GOLDEN_RATIO]) {
        for (let x = 0; x < 8; x++) {
          for (let y = 0; y < 8; y++) {
            const keepOut = shouldKeepLodCrossFadePixelCpu(15, 10, 20, 'fade-out', x, y, {
              frameSeed: seedVal,
            });
            const keepIn = shouldKeepLodCrossFadePixelCpu(15, 10, 20, 'fade-in', x, y, {
              frameSeed: seedVal,
            });
            expect(keepOut !== keepIn).toBe(true);
          }
        }
      }

      const lodMat = new MeshStandardNodeMaterial();
      applyIgnLodCrossFadeNode(lodMat, {
        lodDistStart: 10,
        lodDistEnd: 20,
        mode: 'fade-out',
        uLodFadeFrameSeed: uSeed,
      });
      expect(lodMat.userData.lodFadeFrameSeedUniform).toBe(uSeed);
      const lodWgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        lodMat,
        new THREE.Mesh(makeIndexedBoxGeometry(), lodMat),
      );
      expect(lodWgsl.fragmentShader).toContain('fract(');
      lodMat.dispose();

      // 3. Zero eager `three` in look.ts + LookDev Track B config round-trip
      const lookSrc = readFileSync(
        resolve(REPO_ROOT, 'packages/renderer-webgpu/src/look.ts'),
        'utf8',
      );
      expect(lookSrc).not.toMatch(/\bfrom\s+['"]three(?:\/[^'"]*)?['"]/);
      expect(lookSrc).not.toMatch(/\bimport\s*\(/);
      expect(lookSrc).not.toMatch(/\b(?:window|document)\b/);

      const taaLook = resolveLookDev({
        preset: 'foundry-breach',
        sun: { shadowPcss: true, shadowLightSize: 0.03, shadowPcssMaxTexels: 12 },
        post: {
          aaMode: 'taau',
          taa: { renderScale: 0.75, historyWeight: 0.04 },
          ssr: { enabled: true, intensity: 1.2, maxRoughness: 0.45 },
        },
      });
      expect(taaLook.post.aaMode).toBe('taau');
      expect(taaLook.post.taa?.renderScale).toBe(0.75);
      const rehydrated = resolveLookDev(
        JSON.parse(JSON.stringify(serializeLookDevToGSceneEnvironment(taaLook))) as LookDevPatch,
      );
      expect(rehydrated).toEqual(taaLook);

      // 4. EngineRenderer diagnostics + VRAM accounting + WebGL2/compat/mobile-balanced auto-downgrade
      const gpuHigh = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
      const dInit = gpuHigh.getRenderDiagnostics();
      expect(dInit.aaModeResolved).toBe('smaa');
      expect(dInit.pcssActive).toBe(true);
      expect(dInit.ssrActive).toBe(true); // high-60hz defaults to LOOK_DEV_PRESETS['foundry-breach']

      gpuHigh.applyLookDev({ post: { ssr: { enabled: false } } });
      expect(gpuHigh.getRenderDiagnostics().ssrActive).toBe(false);

      gpuHigh.applyLookDev({ preset: 'foundry-breach', post: { aaMode: 'taau' } });
      const dTaau = gpuHigh.getRenderDiagnostics();
      expect(dTaau.aaModeResolved).toBe('taau');
      expect(dTaau.taaRenderScale).toBe(0.75);
      expect(dTaau.ssrActive).toBe(true);
      expect(dTaau.hiZActive).toBe(true);
      expect(dTaau.pcssActive).toBe(true);
      expect(typeof dTaau.occludedInstances).toBe('number');
      expect(gpuHigh.entityHistory!.getCohortHistoryVramBytes()).toBe(2_719_744);
      await gpuHigh.dispose();

      // WebGL 2 -> auto-downgrades 'taa'/'taau' to 'smaa'
      const glEng = await initMockEngineRenderer({ isWebGPU: false, quality: 'high-60hz' });
      glEng.applyLookDev({ post: { aaMode: 'taau' } });
      expect(glEng.getRenderDiagnostics().aaModeResolved).toBe('smaa');
      expect(glEng.getRenderDiagnostics().taaRenderScale).toBe(1.0);
      expect(glEng.getRenderDiagnostics().ssrActive).toBe(false);
      expect(glEng.getRenderDiagnostics().pcssActive).toBe(false);
      await glEng.dispose();

      // Compatibility mode -> auto-downgrades 'taa' to 'smaa'
      const compatEng = await initMockEngineRenderer({
        isWebGPU: true,
        quality: 'high-60hz',
        compatMode: true,
      });
      compatEng.applyLookDev({ post: { aaMode: 'taa' } });
      expect(compatEng.getRenderDiagnostics().aaModeResolved).toBe('smaa');
      expect(compatEng.getRenderDiagnostics().ssrActive).toBe(false);
      expect(compatEng.getRenderDiagnostics().pcssActive).toBe(false);
      await compatEng.dispose();

      // mobile-balanced -> auto-downgrades 'taa'/'taau' to 'fxaa'
      const mobEng = await initMockEngineRenderer({
        isWebGPU: true,
        quality: 'mobile-balanced',
      });
      mobEng.applyLookDev({ post: { aaMode: 'taau' } });
      expect(mobEng.getRenderDiagnostics().aaModeResolved).toBe('fxaa');
      expect(mobEng.getRenderDiagnostics().taaRenderScale).toBe(1.0);
      expect(mobEng.getRenderDiagnostics().ssrActive).toBe(false);
      expect(mobEng.getRenderDiagnostics().pcssActive).toBe(false);
      await mobEng.dispose();
    });

    it('verifies v0.6.4 SOTA context mipBias propagation, Specular AA on architecture & heroes, tightened Nyquist fade, and procedural anisotropy', () => {
      const pbrSet = createProceduralPbrTextureSet({
        size: 32,
        baseRgb: [128, 128, 128],
        roughness: 0.5,
        metalness: 0.5,
      });
      expect(pbrSet.albedoMap.anisotropy).toBe(4);
      expect(pbrSet.normalMap.anisotropy).toBe(4);
      expect(pbrSet.ormMap.anisotropy).toBe(4);

      const scene = new THREE.Scene();
      const sun = new THREE.DirectionalLight(0xffffff, 2.0);
      scene.add(sun);
      const lightsNode = new LightsNode().setLights([sun]);
      const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const taaCtx = context(null as unknown as never, {
        taaMipScale: uniform(0.588),
        taaDataMipScale: uniform(0.866),
        taaRenderScaleInv: uniform(1.3333),
      });

      // 1. StaticArchitectureBuilder compiles Specular AA (0.18) + context-gated triplanar textureSampleGrad
      const arch = new StaticArchitectureBuilder();
      const archBatch = arch.build(createDefaultStressArenaSpecs());
      const archTaaWgsl = buildRenderShader(WGSLNodeBuilder, true, true, scene, arch.nodeMaterial!, archBatch, {
        camera: cam,
        lightsNode,
        contextNode: taaCtx,
      });
      expect(archTaaWgsl.fragmentShader).toContain('0.18');
      expect(archTaaWgsl.fragmentShader).toContain('textureSampleGrad');
      arch.dispose();

      // 2. HeroSkinningManager attaches Specular AA (0.18) to pooled skinned materials
      const heroGeom = new THREE.BoxGeometry(1, 2, 1);
      const vCount = heroGeom.getAttribute('position').count;
      heroGeom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(vCount * 4), 4));
      heroGeom.setAttribute(
        'skinWeight',
        new THREE.Float32BufferAttribute(Float32Array.from({ length: vCount * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)), 4),
      );
      const bone = new THREE.Bone();
      const sm = new THREE.SkinnedMesh(heroGeom, new THREE.MeshStandardMaterial({ roughness: 0.3 }));
      sm.add(bone);
      sm.bind(new THREE.Skeleton([bone]));
      const heroMgr = new HeroSkinningManager(scene, 2);
      heroMgr.registerArchetype({ archetypeId: 9, source: sm, clips: [] });
      heroMgr.syncFromArena(
        {
          readHero: (_idx: number, out: Record<string, unknown>) => {
            out.posScale = [0, 0, -5, 1];
            out.rotQuat = [0, 0, 0, 1];
            out.clipPhaseA = 0;
            out.clipBlendB = 0;
            out.variation = 0.2;
            out.fx = 0;
            out.entityId = 77;
            out.archetypeId = 9;
            out.flags = 1;
          },
        } as never,
        1,
      );
      const heroInst = heroMgr.getInstanceForEntity(77)!;
      let poolMesh!: THREE.SkinnedMesh;
      heroInst.traverse((o) => {
        if ((o as THREE.SkinnedMesh).isSkinnedMesh) poolMesh = o as THREE.SkinnedMesh;
      });
      const heroWgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        poolMesh.material as MeshStandardNodeMaterial,
        poolMesh,
        { camera: cam, lightsNode, contextNode: taaCtx },
      );
      expect(heroWgsl.fragmentShader).toContain('0.18');
      heroMgr.dispose();
      heroGeom.dispose();

      // 3. sampleHexTiledPbrTriplet + Clustered decals propagate taaMipScale / taaDataMipScale,
      //    and applyMicroDetailSurfaceGradient uses tightened [0.18, 0.45] * taaRenderScaleInv Nyquist fade
      //    while Specular AA retains both macro geometry curvature (v_normalViewGeometry) and detail variation
      const clustered = new ClusteredLightingSystem(true, 'high-60hz', 0.1, 120, true);
      const hexTriplet = sampleHexTiledPbrTriplet(
        {
          albedoMap: pbrSet.albedoMap,
          normalMap: pbrSet.normalMap,
          ormMap: pbrSet.ormMap,
        },
        uv(),
        { isDesktopWebGPU: true },
      );
      const surfMat = new MeshStandardNodeMaterial({ color: 0xffffff, normalMap: pbrSet.normalMap });
      surfMat.colorNode = hexTriplet.albedoNode as never;
      surfMat.roughnessNode = applyGeometricSpecularAA(hexTriplet.ormNode!.g) as never;
      surfMat.normalNode = applyMicroDetailSurfaceGradient(normalView, 16.0, 0.16) as never;
      clustered.applyDecalsToNodeMaterial(surfMat);

      const surfMesh = new THREE.Mesh(makeIndexedBoxGeometry(), surfMat);
      const surfWgsl = buildRenderShader(WGSLNodeBuilder, true, true, scene, surfMat, surfMesh, {
        camera: cam,
        lightsNode,
        contextNode: taaCtx,
      });
      expect(surfWgsl.fragmentShader).toContain('textureSampleGrad');
      expect(surfWgsl.fragmentShader).toContain('v_normalViewGeometry');
      expect(surfWgsl.fragmentShader).toContain('0.18');
      expect(surfWgsl.fragmentShader).toContain('0.45');

      surfMat.dispose();
      surfMesh.geometry.dispose();
      clustered.dispose();
      pbrSet.dispose();
    });

    it('synchronizes EngineTAA / PrevDepth across MRT RenderTarget resizes without partial-subresource copyTextureToTexture mismatch', () => {
      const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      cam.updateProjectionMatrix();

      // Simulate MRT pre-pass RenderTarget (textures.length = 2 > 0) + DepthTexture,
      // matching EngineOpaquePrePassNode where RenderTarget.setSize() leaves depthTexture.image stale
      // until Textures.updateRenderTarget() runs inside render().
      const srcDepthTex = new THREE.DepthTexture(960, 540, THREE.FloatType);
      const mrtPrePassRT = new THREE.RenderTarget(960, 540, {
        count: 2,
        depthBuffer: true,
        depthTexture: srcDepthTex,
      });
      const srcBeautyRT = new THREE.RenderTarget(960, 540, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
      });
      const beautyNode = texture(srcBeautyRT.texture);
      const depthNode = texture(srcDepthTex);
      const velocityNode = texture(mrtPrePassRT.textures[1]!);

      const copies: Array<{ srcW: number; srcH: number; dstW: number; dstH: number; rtW: number; rtH: number }> = [];
      let drawSize = { width: 1280, height: 720 };
      let syncDepthImageOnRender = false;
      const mockRenderer = {
        ...makeMockNodeBuilderRenderer(true, true),
        toneMapping: THREE.NoToneMapping,
        toneMappingExposure: 1,
        outputColorSpace: THREE.SRGBColorSpace,
        dithering: false,
        autoClear: true,
        autoClearColor: true,
        autoClearDepth: true,
        autoClearStencil: true,
        opaque: true,
        transparent: true,
        getRenderTarget: () => null,
        getMRT: () => null,
        getClearColor: (c: THREE.Color) => c.setRGB(0, 0, 0),
        getClearAlpha: () => 0,
        getActiveCubeFace: () => 0,
        getActiveMipmapLevel: () => 0,
        getOutputRenderTarget: () => null,
        getRenderObjectFunction: () => null,
        getPixelRatio: () => 1,
        getScissorTest: () => false,
        setRenderTarget: () => {},
        setMRT: () => {},
        setClearColor: () => {},
        setRenderObjectFunction: () => {},
        setPixelRatio: () => {},
        setScissorTest: () => {},
        getDrawingBufferSize: (t: THREE.Vector2) => t.set(drawSize.width, drawSize.height),
        render: () => {
          // Simulates Textures.updateRenderTarget updating stale depthTexture.image during render
          if (syncDepthImageOnRender) {
            srcDepthTex.image.width = mrtPrePassRT.width;
            srcDepthTex.image.height = mrtPrePassRT.height;
          }
        },
        copyTextureToTexture: (src: THREE.Texture, dst: THREE.Texture) => {
          const prevRt = (dst as unknown as { renderTarget?: THREE.RenderTarget }).renderTarget;
          copies.push({
            srcW: (src.image as { width: number }).width,
            srcH: (src.image as { height: number }).height,
            dstW: (dst.image as { width: number }).width,
            dstH: (dst.image as { height: number }).height,
            rtW: prevRt?.width ?? -1,
            rtH: prevRt?.height ?? -1,
          });
          expect(copies[copies.length - 1]!.srcW).toBe(copies[copies.length - 1]!.dstW);
          expect(copies[copies.length - 1]!.srcH).toBe(copies[copies.length - 1]!.dstH);
          expect(copies[copies.length - 1]!.rtW).toBe(copies[copies.length - 1]!.srcW);
          expect(copies[copies.length - 1]!.rtH).toBe(copies[copies.length - 1]!.srcH);
        },
      };

      const taa = createEngineTaa(beautyNode, depthNode, velocityNode, cam, {
        mode: 'taau',
        renderer: mockRenderer as never,
      });
      const scene = new THREE.Scene();
      const outMat = new MeshStandardNodeMaterial();
      outMat.fragmentNode = taa.getTextureNode() as never;
      buildRenderShader(WGSLNodeBuilder, true, true, scene, outMat, new THREE.Mesh(makeIndexedBoxGeometry(), outMat), {
        camera: cam,
      });

      // Frame 1 @ 960x540 (1280x720 * 0.75)
      taa.updateBefore({ renderer: mockRenderer } as never);
      expect(copies).toHaveLength(1);
      expect(copies[0]).toEqual({ srcW: 960, srcH: 540, dstW: 960, dstH: 540, rtW: 960, rtH: 540 });

      // Frame 2 @ 960x540 -> uPrevDepthValid becomes 1.0
      taa.updateBefore({ renderer: mockRenderer } as never);
      expect(taa.uPrevDepthValid.value).toBe(1.0);
      expect(copies).toHaveLength(2);

      // Resize #1: 1281x721 @ 0.67x -> 858x483 (mrtPrePassRT.setSize leaves srcDepthTex.image stale at 960x540!)
      drawSize = { width: 1281, height: 721 };
      srcBeautyRT.setSize(858, 483);
      mrtPrePassRT.setSize(858, 483);
      expect((srcDepthTex.image as { width: number }).width).toBe(960);
      syncDepthImageOnRender = true;
      taa.updateBefore({ renderer: mockRenderer } as never);
      expect(taa.uPrevDepthValid.value).toBe(0.0);
      expect(copies).toHaveLength(3);
      expect(copies[2]).toEqual({ srcW: 858, srcH: 483, dstW: 858, dstH: 483, rtW: 858, rtH: 483 });

      // Resize #2: 1920x1080 @ 0.75x -> 1440x810
      drawSize = { width: 1920, height: 1080 };
      srcBeautyRT.setSize(1440, 810);
      mrtPrePassRT.setSize(1440, 810);
      taa.updateBefore({ renderer: mockRenderer } as never);
      expect(copies).toHaveLength(4);
      expect(copies[3]).toEqual({ srcW: 1440, srcH: 810, dstW: 1440, dstH: 810, rtW: 1440, rtH: 810 });

      // Defensive guard: if srcDepthTex.image changes unexpectedly *after* pre-resize (mismatching prevDepthRT),
      // skip copyTextureToTexture cleanly instead of dispatching an invalid partial-subresource copy!
      syncDepthImageOnRender = false;
      srcBeautyRT.setSize(960, 540);
      mrtPrePassRT.setSize(960, 540);
      // Force post-render mismatch: srcDepthTex stays 1440x810 while targetDepthRT is 960x540
      taa.updateBefore({ renderer: mockRenderer } as never);
      expect(copies).toHaveLength(4); // skipped mismatch cleanly, synced prevDepthRT to liveSrc (1440x810)
      expect(taa.uPrevDepthValid.value).toBe(0.0);

      taa.dispose();
      outMat.dispose();
      mrtPrePassRT.dispose();
      srcBeautyRT.dispose();
    });
  });
});
