import * as THREE from 'three';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import {
  GPUTimer,
  PMREMGenerator,
  WebGPURenderer,
  type MeshStandardNodeMaterial,
} from 'three/webgpu';
import type { EngineCsmShadowNode } from './tsl-pcss-shadow.js';
import {
  PCSS_DEFAULT_LIGHT_SIZE,
  PCSS_DEFAULT_MAX_PENUMBRA_TEXELS,
  SH9_DEFAULT_SSILVB_BALANCE,
} from './tsl-pass-defaults.js';
import {
  POLISH_COMPILE_STAGE_ASYNC_SPEC,
  POLISH_COMPILE_STAGE_CANVAS_2D,
  POLISH_COMPILE_STAGE_MESH_LOAD,
  POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS,
  POLISH_COMPILE_STAGE_SURFACE_ADD,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_BYTES,
  RENDER_ANIM_RECORD_FLOATS,
  RENDER_INSTANCE_FLOATS,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_WIDTH,
} from '@gerry-engine/abi';
import {
  AssetStreamer,
  rebindEvictedTextureInObject,
} from './asset-streamer.js';
import {
  CLUSTER_MAX_LIGHTS,
  CLUSTER_Z_MAX,
  CLUSTER_Z_NEAR,
  ClusteredLightingSystem,
  type DecalAtlasConfig,
  type DynamicLightDesc,
  type ProjectedDecalDesc,
} from './clustered-lighting.js';
import { DebugDrawOverlay } from './debug-draw.js';
import {
  HeroSkinningManager,
  type HeroArchetypeDescriptor,
} from './hero-skinning.js';
import { NavDebugOverlay, type NavDebugLayerOptions } from './nav-debug.js';
import {
  LOOK_DEV_PRESETS,
  resolveLookDev,
  type LookAaMode,
  type LookDevConfig,
  type LookDevPatch,
  type LookSkyConfig,
  type LookToneMapping,
} from './look.js';
import {
  EnginePostPipeline,
  type AaMode,
  type BloomMode,
} from './post-pipeline.js';
import { createLut3DTextureFromCubeBytes } from './lut-cube-loader.js';
import {
  SkyAtmosphereController,
  computeSunDirection,
  createBranchlessAtmosphereFog,
  type BranchlessAtmosphereFogHandle,
} from './tsl-atmosphere.js';
import type { GodraysLocalLightInput, GodraysMode } from './tsl-godrays.js';
import {
  Sh9ProbeVolumeSet,
  createFoundryDefaultSh9Probes,
} from './tsl-sh9-probes.js';
import {
  ProceduralPbrAssetCatalog,
  createProceduralEnvironmentTexture,
} from './procedural-pbr-assets.js';
import {
  CollisionDebugOverlay,
  StaticArchitectureBuilder,
  createDefaultStressArenaSpecs,
} from './static-architecture.js';
import {
  StaticWorldChunkBuilder,
  type CookedMeshBoundsDescriptor,
  type CookedMeshLodDescriptor,
  type StaticWorldChunkHandle,
  type StaticWorldChunkOptions,
} from './static-world.js';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { ZeroGcTelemetryHud } from './telemetry-hud.js';
import {
  CohortEntityHistorySystem,
  CohortIndirectCuller,
  HIZ_DEFAULT_MIN_INSTANCES,
  createCohortShell,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  packCohortKey,
  type CohortIndirectBinding,
  type CohortShellHandle,
  type DualTierAnimStorageResources,
  type DualTierStorageResources,
} from './tsl-cohort-material.js';
import {
  createLodFadeFrameSeedUniform,
  updateLodFadeFrameSeedUniform,
} from './tsl-lod-fade.js';
import {
  validateIndexedVatGeometry,
  type VatMaterialBinding,
} from './tsl-vat.js';
import type { RenderEntityMetaSource } from './wasm-arena-sync.js';
import type {
  BootWarmupOptions,
  BootWarmupReport,
  BucketDrawCommand,
  CohortLodSelectionConfig,
  CohortLodSpecSnapshot,
  EngineFrameStats,
  EngineRenderDiagnostics,
  EngineRendererOptions,
  IndirectCullStats,
  HudTelemetrySnapshot,
  PbrMaterialSpec,
  PolishGovernorControls,
  ProjectWorldAabbResult,
  QualityPreset,
  RenderBackendKind,
  RendererOverlaysVisibility,
  StaticBlockSpec,
  WasmRenderSyncResult,
} from './types.js';
import {
  RENDER_ANIM_WEBGL2_TEX_HEIGHT,
  WasmRenderArenaSync,
} from './wasm-arena-sync.js';
import { VfxSystem } from './vfx-system.js';
import type { VfxStats } from './vfx-types.js';
import type {
  VisualDebugMode,
  VisualDebugOptions,
  VisualProofCapabilityResult,
  VisualProofColliderEntityInput,
  VisualProofColliderStaticInput,
  VisualProofDebugController,
  VisualProofLodSampleInput,
} from './visual-proof-debug.js';

export type CameraProjectionMode = 'perspective' | 'orthographic';

export interface CameraProjectionOptions {
  readonly orthoHalfHeight?: number;
  readonly fov?: number;
  readonly near?: number;
  readonly far?: number;
}

export interface EngineSceneGraphNodeSummary {
  readonly name: string;
  readonly type: string;
  readonly visible: boolean;
  readonly childCount: number;
}

export interface EngineSceneGraphSummary {
  readonly sceneName: string;
  readonly staticBlockCount: number;
  readonly staticWorldChunkCount: number;
  readonly staticWorldDrawCalls: number;
  readonly activeCohortShellCount: number;
  readonly activeLights: number;
  readonly activeDecals: number;
  readonly rootChildren: readonly EngineSceneGraphNodeSummary[];
}

const GPU_ERROR_RING_CAPACITY = 32 as const;
const DEFAULT_PROCEDURAL_BG_COLOR = 0x0b101b as const;
const MAX_CACHED_LUT_TEXTURES = 16 as const;

type PcssShadowModule = typeof import('./tsl-pcss-shadow.js');
let cachedPcssShadowModule: PcssShadowModule | null = null;
let pendingPcssShadowLoad: Promise<PcssShadowModule> | null = null;

function loadPcssShadowModuleAsync(): Promise<PcssShadowModule> {
  if (cachedPcssShadowModule) return Promise.resolve(cachedPcssShadowModule);
  pendingPcssShadowLoad ??= import('./tsl-pcss-shadow.js').then(
    (mod) => {
      cachedPcssShadowModule = mod;
      return mod;
    },
    (err) => {
      pendingPcssShadowLoad = null;
      throw err;
    },
  );
  return pendingPcssShadowLoad;
}

function isEngineCsmShadowNode(
  node: EngineCsmShadowNode | CSMShadowNode,
): node is EngineCsmShadowNode {
  return 'setPcssEnabled' in node && typeof node.setPcssEnabled === 'function';
}

const LOOK_TONE_MAPPING_MAP: Readonly<Record<LookToneMapping, THREE.ToneMapping>> = {
  agx: THREE.AgXToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  neutral: THREE.NeutralToneMapping,
};

function hasSkyConfigChanged(a: LookSkyConfig, b: LookSkyConfig): boolean {
  return (
    a.enabled !== b.enabled ||
    a.sunElevationDeg !== b.sunElevationDeg ||
    a.sunAzimuthDeg !== b.sunAzimuthDeg ||
    a.rayleigh !== b.rayleigh ||
    a.mieCoefficient !== b.mieCoefficient ||
    a.mieDirectionalG !== b.mieDirectionalG ||
    a.cloudCoverage !== b.cloudCoverage ||
    a.cloudDensity !== b.cloudDensity ||
    a.cloudElevation !== b.cloudElevation ||
    a.bakePmrem !== b.bakePmrem
  );
}

/**
 * SOTA Dual-Tier WebGPU / WebGL 2 Engine Renderer (`three@0.188.0` / `r188`).
 *
 * Designed to execute identically on an `OffscreenCanvas` inside the Dedicated Engine Worker
 * (Mode A) or an `HTMLCanvasElement` on the Main Thread (Mode B):
 * - Native Reversed-Z (`reversedDepthBuffer: true`) + `HalfFloatType` HDR + `AgXToneMapping`
 * - CSM directional shadows (`CSMShadowNode`) + procedural Split-Sum `PMREMGenerator` IBL
 * - `THREE.BatchedMesh` static architecture (400m ground, 16 acoustic pillars, occlusion chamber)
 * - Reconciled `THREE.Mesh` + `THREE.InstancedBufferGeometry` dynamic cohorts (`#17`) pulling
 *   32-byte `RenderInstanceRecord`s from Wasm linear memory via `StorageBufferAttribute(..., 4)`
 *   on WebGPU and an engine-owned `2048 x 64` `RGBA32F DataTexture` (`texelFetch`) on WebGL 2
 * - `THREE.RenderPipeline` post-processing (`pass` -> `bloom` -> `renderOutput` AgX -> `fxaa`)
 * - Zero-GC Tier-2 bitmap telemetry & crosshair HUD pass
 */
export class EngineRenderer {
  public readonly scene = new THREE.Scene();
  public readonly camera: THREE.PerspectiveCamera;
  public renderer: WebGPURenderer;
  public readonly catalog: ProceduralPbrAssetCatalog;
  public readonly staticArchitecture = new StaticArchitectureBuilder();
  public readonly staticWorld: StaticWorldChunkBuilder;
  public readonly heroSkinning = new HeroSkinningManager(this.scene);
  public readonly collisionDebug = new CollisionDebugOverlay();
  public readonly navDebug: NavDebugOverlay;
  public readonly debugDraw = new DebugDrawOverlay();
  public readonly streamer: AssetStreamer;
  public readonly arenaSync = new WasmRenderArenaSync(
    RENDER_MAX_INSTANCES,
    RENDER_MAX_BUCKETS,
  );

  private readonly options: EngineRendererOptions;
  private readonly dim: 2 | 3;
  private readonly quality: QualityPreset;
  private width: number;
  private height: number;
  private pixelRatio: number;
  private basePixelRatio: number;
  private governorRenderScale = 1.0;
  private governorLodBias = 1.0;
  private polishBucketLodTiers: Uint8Array | null = null;
  private gpuTimer: GPUTimer | null = null;
  private gpuTimerSupported = false;
  private lastGpuPassUs = 0;
  private isSoftwareRenderer = false;
  private bootCurtainDropped = false;
  private runtimeCompileStageListener: ((stage: number, count: number) => void) | null = null;
  private runtimeDrawMissCount = 0;
  private postRebuildMissCount = 0;

  private initialized = false;
  private deviceLost = false;
  private reconstructing = false;
  private desiredGtaoEnabled?: boolean;
  private desiredHudVisible?: boolean;
  private lastDrawCalls = 0;
  private lastDirectDrawCalls = 0;
  private lastIndirectDrawCalls = 0;
  private lastTotalDrawCalls = 0;
  private lastTriangles = 0;
  private hasRenderedFrame = false;
  private readonly scratchFrameStats: EngineFrameStats = {
    directDrawCalls: 0,
    indirectDrawCalls: 0,
    totalDrawCalls: 0,
    triangles: 0,
    gpuPassUs: 0,
    gpuTimerSupported: false,
  };
  private shaderErrorCount = 0;
  private readonly gpuErrorRing: Array<string | undefined> = new Array(
    GPU_ERROR_RING_CAPACITY,
  );
  private gpuErrorRingCursor = 0;
  private gpuErrorRingCount = 0;
  private cameraPoseOverrideActive = false;
  private cameraProjectionMode: CameraProjectionMode = 'perspective';
  private orthoHalfHeight = 20;
  private readonly baseUpdateProjectionMatrix: () => void;
  private visualProofMode = false;
  private visualProofController: VisualProofDebugController | null = null;
  private readonly cameraOverridePos = new THREE.Vector3();
  private readonly cameraOverrideQuat = new THREE.Quaternion();
  private readonly scratchLookTarget = new THREE.Vector3();
  private readonly scratchLookUp = new THREE.Vector3(0, 1, 0);
  private readonly scratchLookMat = new THREE.Matrix4();
  private readonly scratchProjScreenMat = new THREE.Matrix4();
  private readonly scratchFrustum = new THREE.Frustum();
  private readonly scratchBox3 = new THREE.Box3();
  private suppressedDebugOverlays: {
    collision: boolean;
    nav: boolean;
    debugDraw: boolean;
  } | null = null;
  private backendKind: RenderBackendKind;
  private storageResources: DualTierStorageResources | null = null;
  private animStorageResources: DualTierAnimStorageResources | null = null;
  private indirectCullerInstance: CohortIndirectCuller | null = null;
  private clusteredLighting: ClusteredLightingSystem | null = null;
  private sh9Probes: Sh9ProbeVolumeSet | null = null;
  private postPipeline: EnginePostPipeline | null = null;
  private hud: ZeroGcTelemetryHud | null = null;
  private vfxSystem: VfxSystem | null = null;
  private readonly volumetricLightPool: Array<{
    position: [number, number, number];
    color: [number, number, number];
    intensity: number;
    radius: number;
  }> = Array.from({ length: CLUSTER_MAX_LIGHTS }, () => ({
    position: [0, 0, 0] as [number, number, number],
    color: [0, 0, 0] as [number, number, number],
    intensity: 0,
    radius: 0,
  }));
  private readonly volumetricLightScratch: GodraysLocalLightInput[] = [];
  private mobileGodraysOverride: boolean | undefined = undefined;
  private mobileLocalVolumetricOverride: boolean | undefined = undefined;
  private mobileSharpenOverride: number | undefined = undefined;
  private pcssOverride: boolean | undefined = undefined;
  private ssrOverride: boolean | undefined = undefined;
  private giOverride: boolean | undefined = undefined;
  private godraysOverride: boolean | undefined = undefined;
  private localVolumetricOverride: boolean | undefined = undefined;

  private entityHistorySystem: CohortEntityHistorySystem | null = null;
  private readonly uLodFadeFrameSeed = createLodFadeFrameSeedUniform(0.0);
  private entityMetaSource: RenderEntityMetaSource | null = null;
  private lastVisibleInstanceCount = 0;
  private lastFrameIndex = 0;
  private lastAnimFirstInstance = 0;
  private lastAnimInstanceCount = 0;
  private entityHistoryPrevFrame = -1;
  private lastEnqueuedIndirectInstances = 0;
  private readonly lastIndirectCullStatsScratch: IndirectCullStats = {
    activeSlots: 0,
    totalInputInstances: 0,
    dispatches: 0,
    occludedInstances: 0,
  };
  private lastIndirectActiveSlots = 0;

  private pendingDynamicLights: DynamicLightDesc[] | null = null;
  private pendingProjectedDecals: ProjectedDecalDesc[] | null = null;
  private pendingDecalAtlas: DecalAtlasConfig | null = null;
  private pendingLegacyFog: THREE.Fog | THREE.FogExp2 | null | undefined = undefined;
  private lastTrackedHeroBoneBytes = 0;
  private lastTrackedVfxVramBytes = 0;
  private warnedUnsetVatHash = false;

  private lookConfig: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];
  private lookAppliedExplicitly = false;
  private atmosphereFog: BranchlessAtmosphereFogHandle | null = null;
  private skyController: SkyAtmosphereController | null = null;
  private readonly lutCache = new Map<
    string,
    { texture: THREE.Data3DTexture; size: number }
  >();
  private pendingLutGeneration = 0;
  private activeLutUrl: string | undefined = undefined;
  private disposed = false;

  private hemiLight: THREE.HemisphereLight | null = null;
  private sunLight: THREE.DirectionalLight | null = null;
  private csmShadowNode: EngineCsmShadowNode | CSMShadowNode | null = null;
  private iblRenderTarget: THREE.RenderTarget | null = null;
  private shadowCascades = 2;
  private shadowMapSize = 2048;
  private csmMaxFar = 180;
  private csmLightMargin = 80;
  private readonly sunLightOffset = new THREE.Vector3(45, 78, 43);
  private readonly scratchForward = new THREE.Vector3();
  private readonly scratchSunDir = new THREE.Vector3();
  /**
   * Three.js r188 `Renderer._onDeviceLost` permanently latches `_isDeviceLost = true` and
   * `WebGLBackend` does not rebuild destroyed GL textures/VAOs/programs on `webglcontextrestored`.
   * Keep `deviceLost = true` so we never issue `gl.texSubImage2D` against stale GL handles,
   * reset arena GPU bindings, and notify the host with `requiresReinit: true` so it can perform
   * a clean full renderer teardown + recreation.
   */
  private readonly boundContextRestored = (): void => {
    this.deviceLost = true;
    this.arenaSync.resetGpuTargets();
    this.options.onContextRestored?.({
      api: this.backendKind,
      requiresReinit: true,
    });
  };

  private readonly cohortShells = new Map<number, CohortShellHandle[]>();
  private readonly cohortLodShells = new Map<number, CohortShellHandle[]>();
  private readonly cohortIndirectShells = new Map<number, CohortShellHandle[]>();
  private readonly cohortLodRegistry = new Map<
    number,
    {
      readonly geometries: readonly THREE.BufferGeometry[];
      readonly lod1Distance: number;
      readonly lod2Distance: number;
      readonly minSolidAngleLod0?: number;
      readonly minSolidAngleLod1?: number;
      readonly boundingRadius: number;
      readonly simplifyScale: number;
      readonly lod1Error: number;
      readonly lod2Error: number;
      readonly subpixelMinPx: number;
      readonly maxDistance: number;
    }
  >();
  private cohortLodSpecsDirty = true;
  private cachedCohortLodSpecs: CohortLodSpecSnapshot[] = [];
  private readonly registeredVatHashes = new Map<number, number>();
  private readonly cohortShadowPolicy = new Map<
    number,
    { readonly castShadow?: boolean; readonly receiveShadow?: boolean }
  >();
  private readonly activeShellsPrevFrame: CohortShellHandle[] = [];
  private readonly bucketCursorByKey = new Map<number, number>();
  private readonly deviceLostSyncResult: WasmRenderSyncResult = {
    abiVersion: 0,
    frameIndex: 0,
    frameEpoch: 0,
    simTick: 0,
    totalEntityCount: 0,
    frameFlags: 0,
    entityMetaByteOffset: 0,
    interpAlpha: 0,
    visibleInstanceCount: 0,
    activeBucketCount: 0,
    bufferRebound: false,
    uploadedBytes: 0,
    activeWebGL2Rows: 0,
    cameraPosition: [0, 0, 0],
    cameraFar: 1000,
    cameraQuat: [0, 0, 0, 1],
    stateHashLo: 0,
    stateHashHi: 0,
    cameraFovYRad: 0,
    cameraAspect: 0,
    cameraNear: 0,
    subpixelCulledCount: 0,
    cullDurationUsQ8: 0,
    physicsAwakeCount: 0,
  };
  private readonly scratchBucket: BucketDrawCommand = {
    bucketId: 0,
    lodTier: 0,
    flags: 0,
    meshId: 0,
    materialId: 0,
    firstInstance: 0,
    instanceCount: 0,
  };

  private createWebGPURenderer(forceWebGL: boolean): WebGPURenderer {
    const enablePost = this.options.enablePostProcessing ?? true;
    const antialias = this.options.antialias ?? !enablePost;
    return new WebGPURenderer({
      canvas: this.options.canvas as HTMLCanvasElement,
      forceWebGL,
      reversedDepthBuffer: this.options.reversedDepthBuffer ?? true,
      antialias,
      alpha: false,
      stencil: false,
      powerPreference: 'high-performance',
      outputBufferType: THREE.HalfFloatType,
    });
  }

  private attachRendererHooks(target: WebGPURenderer): void {
    // Hook unified Three.js r188 GPU device-loss & uncaptured error callbacks (WebGPU + WebGL 2)
    const rendererHooks = target as unknown as {
      onDeviceLost?: (info: { api?: string; message?: string; reason?: string | null }) => void;
      onError?: (info: { api?: string; type?: string; message?: string }) => void;
    };
    const defaultDeviceLost = rendererHooks.onDeviceLost?.bind(target);
    rendererHooks.onDeviceLost = (info) => {
      if (this.disposed || this.reconstructing) {
        defaultDeviceLost?.(info);
        return;
      }
      this.deviceLost = true;
      this.arenaSync.resetGpuTargets();
      defaultDeviceLost?.(info);
      const api = info?.api ?? this.backendKind;
      const reason = info?.reason ?? null;
      this.options.onDeviceLost?.({
        api,
        message: info?.message ?? 'Unknown device loss',
        reason,
        recoverable: reason !== 'destroyed',
      });
    };
    const defaultError = rendererHooks.onError?.bind(target);
    rendererHooks.onError = (info) => {
      this.shaderErrorCount += 1;
      const api = info?.api ?? this.backendKind;
      const errType = info?.type ?? 'GPUError';
      const errMessage = info?.message ?? 'Unknown uncaptured GPU error';
      this.recordGpuError(`[${api}:${errType}] ${errMessage}`);
      defaultError?.(info);
      this.options.onError?.({
        api,
        type: errType,
        message: errMessage,
      });
    };
  }

  constructor(options: EngineRendererOptions) {
    this.options = options;
    this.quality = options.quality ?? 'competitive-120hz';
    this.backendKind = options.forceWebGL ? 'webgl2' : 'webgpu';
    this.width = Math.max(1, Math.floor(options.width));
    this.height = Math.max(1, Math.floor(options.height));
    this.pixelRatio = options.pixelRatio ?? 1;
    this.basePixelRatio = this.pixelRatio;
    const dim: 2 | 3 = options.dim === 2 ? 2 : 3;
    this.dim = dim;
    this.navDebug = new NavDebugOverlay(dim === 2 ? -0.08 : 0.08, dim);

    this.camera = new THREE.PerspectiveCamera(
      75,
      this.width / this.height,
      0.1,
      1200,
    );
    this.camera.position.set(0, 6, 26);
    this.baseUpdateProjectionMatrix = this.camera.updateProjectionMatrix.bind(this.camera);
    this.camera.updateProjectionMatrix = () => {
      if (this.cameraProjectionMode === 'orthographic') {
        const aspect = Math.max(0.1, this.width / Math.max(1, this.height));
        const halfH = Math.max(0.5, this.orthoHalfHeight);
        const halfW = halfH * aspect;
        this.camera.projectionMatrix.makeOrthographic(
          -halfW,
          halfW,
          halfH,
          -halfH,
          this.camera.near,
          this.camera.far,
          this.camera.coordinateSystem,
          this.camera.reversedDepth,
        );
        this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
        return;
      }
      this.baseUpdateProjectionMatrix();
    };

    this.renderer = this.createWebGPURenderer(options.forceWebGL ?? false);

    this.catalog = new ProceduralPbrAssetCatalog(128);
    this.staticWorld = new StaticWorldChunkBuilder(this.quality);
    this.streamer = new AssetStreamer({
      maxTextureVramBytes: options.maxTextureVramBytes,
      maxConcurrentLoads: options.ktx2WorkerLimit,
      mobile: this.quality === 'mobile-balanced',
      baseUrl: options.baseUrl,
      basisTranscoderPath: options.transcoderPath,
    });
    this.streamer.addEvictionListener((evicted) => {
      const fallback = this.streamer.fallbackTexture;
      rebindEvictedTextureInObject(this.scene, evicted.texture, fallback);
      this.staticWorld.rebindEvictedTexture(evicted.texture, fallback);
      this.clusteredLighting?.rebindEvictedTexture(evicted.texture);
      this.catalog.rebindEvictedTexture(evicted.texture, fallback);
    });

    this.attachRendererHooks(this.renderer);

    const canvasEvents = options.canvas as unknown as {
      addEventListener?: (type: string, listener: () => void) => void;
    };
    canvasEvents.addEventListener?.('webglcontextrestored', this.boundContextRestored);
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get isDeviceLost(): boolean {
    return this.deviceLost;
  }

  public get backend(): RenderBackendKind {
    return this.backendKind;
  }

  public get activeCohortShellCount(): number {
    let count = 0;
    for (const pool of this.cohortShells.values()) {
      count += pool.length;
    }
    for (const pool of this.cohortIndirectShells.values()) {
      count += pool.length;
    }
    return count;
  }

  public get directionalSunLight(): THREE.DirectionalLight | null {
    return this.sunLight;
  }

  public get dualTierStorage(): DualTierStorageResources | null {
    return this.storageResources;
  }

  public get dualTierAnimStorage(): DualTierAnimStorageResources | null {
    return this.animStorageResources;
  }

  public get telemetryHud(): ZeroGcTelemetryHud | null {
    return this.hud;
  }

  public get clusteredLightingSystem(): ClusteredLightingSystem | null {
    return this.clusteredLighting;
  }

  public get sh9ProbeSet(): Sh9ProbeVolumeSet | null {
    return this.sh9Probes;
  }

  public get indirectCuller(): CohortIndirectCuller | null {
    return this.indirectCullerInstance;
  }

  public get entityHistory(): CohortEntityHistorySystem | null {
    return this.entityHistorySystem;
  }

  public get lodFadeFrameSeedUniform() {
    return this.uLodFadeFrameSeed;
  }

  public setEntityMetaSource(source: RenderEntityMetaSource | null): void {
    this.entityMetaSource = source;
  }

  public getIndirectCullStats(): IndirectCullStats | null {
    if (!this.indirectCullerInstance) return null;
    const out = this.lastIndirectCullStatsScratch as {
      activeSlots: number;
      totalInputInstances: number;
      dispatches: number;
      occludedInstances: number;
    };
    out.activeSlots = this.lastIndirectActiveSlots;
    out.totalInputInstances = this.indirectCullerInstance.currentTotalInputInstances;
    out.dispatches = this.indirectCullerInstance.dispatchCount;
    out.occludedInstances = this.indirectCullerInstance.occludedInstances;
    return out;
  }

  private isCompatMode(): boolean {
    return Boolean(
      (
        this.renderer as unknown as {
          backend?: { compatibilityMode?: boolean };
        }
      ).backend?.compatibilityMode,
    );
  }

  public get postProcessingPipeline(): EnginePostPipeline | null {
    return this.postPipeline;
  }

  public getVfxSystem(): VfxSystem | null {
    return this.vfxSystem;
  }

  public getVfxStats(): VfxStats | null {
    return this.vfxSystem ? this.vfxSystem.getStats() : null;
  }

  /**
   * Advances `VfxSystem` simulation & ribbon trails while dynamically syncing E3 soft-particle
   * opaque depth prepass demand (`wantsSoftDepth <-> EnginePostPipeline`) and VRAM telemetry.
   */
  public updateVfx(dtSeconds: number): VfxStats | null {
    if (!this.initialized || this.disposed || this.deviceLost || !this.vfxSystem) {
      return null;
    }

    if (this.postPipeline) {
      const preChanged = this.postPipeline.setSoftParticlesDepthRequested(
        this.vfxSystem.wantsSoftDepth,
      );
      this.vfxSystem.setSoftDepthNode(this.postPipeline.getOpaqueDepthTextureNode());
      if (preChanged) {
        this.updateResidentEngineVramTelemetry();
      }
    }

    const stats = this.vfxSystem.update(dtSeconds, this.camera, this.renderer);

    if (
      this.postPipeline &&
      this.postPipeline.isSoftParticlesDepthRequested !== this.vfxSystem.wantsSoftDepth
    ) {
      if (this.postPipeline.setSoftParticlesDepthRequested(this.vfxSystem.wantsSoftDepth)) {
        this.vfxSystem.setSoftDepthNode(this.postPipeline.getOpaqueDepthTextureNode());
        this.updateResidentEngineVramTelemetry();
      }
    }

    if (stats.vramBytes !== this.lastTrackedVfxVramBytes) {
      this.updateResidentEngineVramTelemetry();
    }

    return this.vfxSystem.getStats();
  }

  public setDynamicLights(lights: readonly DynamicLightDesc[]): void {
    if (this.clusteredLighting) {
      this.clusteredLighting.setDynamicLights(lights);
    } else {
      this.pendingDynamicLights = [...lights];
    }
  }

  public setProjectedDecals(decals: readonly ProjectedDecalDesc[]): void {
    if (this.clusteredLighting) {
      this.clusteredLighting.setProjectedDecals(decals);
    } else {
      this.pendingProjectedDecals = [...decals];
    }
  }

  public registerDecalAtlas(atlas: DecalAtlasConfig): void {
    if (this.clusteredLighting) {
      this.clusteredLighting.registerDecalAtlas(atlas);
    } else {
      this.pendingDecalAtlas = atlas;
    }
  }

  /**
   * Negotiates GPU adapter/device (or WebGL 2 fallback), initializes KTX2/meshopt loaders,
   * CSM shadows, procedural IBL, static `BatchedMesh`, `RenderPipeline`, and Tier-2 HUD.
   */
  public async init(): Promise<RenderBackendKind> {
    if (this.initialized) return this.backendKind;

    if (
      !this.options.forceWebGL &&
      typeof navigator !== 'undefined' &&
      'gpu' in navigator &&
      navigator.gpu &&
      typeof navigator.gpu.requestAdapter === 'function'
    ) {
      try {
        const adapter = await navigator.gpu.requestAdapter({
          powerPreference: 'high-performance',
        });
        if (adapter) {
          const backendAny = (
            this.renderer as unknown as {
              backend?: {
                isWebGPUBackend?: boolean;
                parameters?: {
                  requiredLimits?: Record<string, number>;
                  requiredFeatures?: string[];
                };
              };
            }
          ).backend;
          const adapterAny = adapter as unknown as {
            isFallbackAdapter?: boolean;
            info?: { description?: string; vendor?: string; device?: string };
            features?: { has?: (name: string) => boolean };
            limits?: GPUAdapter['limits'];
          };
          const adapterInfoStr = `${adapterAny.info?.description ?? ''} ${adapterAny.info?.device ?? ''} ${adapterAny.info?.vendor ?? ''}`;
          if (
            adapterAny.isFallbackAdapter === true ||
            /swiftshader|llvmpipe|software|basic render/i.test(adapterInfoStr)
          ) {
            this.isSoftwareRenderer = true;
          }
          if (
            backendAny &&
            backendAny.isWebGPUBackend === true &&
            adapterAny.features?.has?.('timestamp-query')
          ) {
            backendAny.parameters ??= {};
            backendAny.parameters.requiredFeatures ??= [];
            if (!backendAny.parameters.requiredFeatures.includes('timestamp-query')) {
              backendAny.parameters.requiredFeatures.push('timestamp-query');
            }
          }
          const limits = adapter.limits;
          if (limits && backendAny && backendAny.isWebGPUBackend === true) {
            backendAny.parameters ??= {};
            backendAny.parameters.requiredLimits ??= {};
            if (limits.maxSampledTexturesPerShaderStage > 16) {
              backendAny.parameters.requiredLimits.maxSampledTexturesPerShaderStage =
                Math.min(32, limits.maxSampledTexturesPerShaderStage);
            }
            if (limits.maxStorageTexturesPerShaderStage > 4) {
              backendAny.parameters.requiredLimits.maxStorageTexturesPerShaderStage =
                Math.min(8, limits.maxStorageTexturesPerShaderStage);
            }
          }
        }
      } catch {
        // Ignore adapter probe failures and fall back to default WebGPU/WebGL limits
      }
    }

    try {
      await this.renderer.init();
    } catch (initErr) {
      if (this.options.forceWebGL || this.disposed) {
        throw initErr;
      }
      const errMsg = initErr instanceof Error ? initErr.message : String(initErr);
      this.recordGpuError(
        `[webgpu:InitFallback] WebGPU init rejected (${errMsg}); falling back to WebGL2`,
      );
      try {
        await (
          this.renderer as unknown as { dispose?: () => Promise<void> | void }
        ).dispose?.();
      } catch {
        // Ignore disposal errors from failed WebGPU initializer
      }
      this.renderer = this.createWebGPURenderer(true);
      this.attachRendererHooks(this.renderer);
      this.backendKind = 'webgl2';
      await this.renderer.init();
    }

    const rawBackend = (
      this.renderer as unknown as {
        backend?: {
          isWebGPUBackend?: boolean;
          isWebGLBackend?: boolean;
          hasTimestamp?: boolean;
          beginTimer?: unknown;
          gl?: WebGL2RenderingContext;
          adapter?: {
            isFallbackAdapter?: boolean;
            info?: { description?: string; vendor?: string; device?: string };
          };
        };
      }
    ).backend;
    const isWebGPU = rawBackend?.isWebGPUBackend === true;
    this.backendKind = isWebGPU ? 'webgpu' : 'webgl2';
    this.staticWorld.setWebGPU(isWebGPU);

    if (isWebGPU && rawBackend?.adapter) {
      const adapterInfo = rawBackend.adapter.info;
      const adapterDesc = `${adapterInfo?.description ?? ''} ${adapterInfo?.device ?? ''} ${adapterInfo?.vendor ?? ''}`;
      if (
        rawBackend.adapter.isFallbackAdapter === true ||
        /swiftshader|llvmpipe|software|basic render/i.test(adapterDesc)
      ) {
        this.isSoftwareRenderer = true;
      }
    }

    if (!isWebGPU && rawBackend?.gl) {
      try {
        const gl = rawBackend.gl;
        const dbgExt = gl.getExtension?.('WEBGL_debug_renderer_info');
        const rendererStr = String(
          (dbgExt ? gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) : null) ??
            gl.getParameter(gl.RENDERER) ??
            '',
        );
        if (/swiftshader|llvmpipe|software|basic render/i.test(rendererStr)) {
          this.isSoftwareRenderer = true;
        }
      } catch {
        // Ignore GL renderer probe failures
      }
    }

    this.gpuTimer = null;
    this.gpuTimerSupported = false;
    this.lastGpuPassUs = 0;
    try {
      const hasTs = rawBackend?.hasTimestamp === true;
      if (hasTs) {
        this.gpuTimer = new GPUTimer(this.renderer);
        this.gpuTimerSupported = true;
      }
    } catch {
      this.gpuTimer = null;
      this.gpuTimerSupported = false;
    }

    this.renderer.setPixelRatio(this.pixelRatio);
    // CRITICAL: `updateStyle = false` prevents crashing on `OffscreenCanvas` (which has no `.style`)!
    this.renderer.setSize(this.width, this.height, false);

    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.scene.background = new THREE.Color(0x0b101b);
    this.atmosphereFog = createBranchlessAtmosphereFog();
    this.scene.fogNode = this.atmosphereFog.node;
    this.skyController = new SkyAtmosphereController(
      this.renderer,
      this.scene,
      this.quality,
    );
    if (this.pendingLegacyFog !== undefined && !this.lookAppliedExplicitly) {
      this.scene.fog = null;
      this.atmosphereFog.setLegacyFog(this.pendingLegacyFog);
      this.pendingLegacyFog = undefined;
    }

    // Allocate dual-tier GPU backing (StorageBufferAttribute on WebGPU, 2048x64 RGBA32F DataTexture on WebGL2)
    this.storageResources = createDualTierStorageResources(
      isWebGPU,
      undefined,
      RENDER_MAX_INSTANCES,
    );
    this.animStorageResources = createDualTierAnimStorageResources(
      isWebGPU,
      undefined,
      RENDER_ANIM_MAX_INSTANCES,
    );
    this.indirectCullerInstance =
      isWebGPU && (this.options.enableIndirectCulling ?? true)
        ? new CohortIndirectCuller(this.storageResources, undefined, undefined, {
            enableHiZOcclusion: this.options.enableHiZOcclusion ?? 'auto',
            hiZMinInstances: this.options.hiZMinInstances ?? HIZ_DEFAULT_MIN_INSTANCES,
          })
        : null;
    this.entityHistorySystem =
      isWebGPU && this.quality !== 'mobile-balanced'
        ? new CohortEntityHistorySystem(
            this.storageResources,
            this.animStorageResources,
          )
        : null;

    this.vfxSystem = new VfxSystem({
      isWebGPU,
      preferCompute: isWebGPU && this.quality !== 'mobile-balanced',
      maxParticles: this.quality === 'mobile-balanced' ? 2048 : 8192,
    });
    this.vfxSystem.attach(this.scene);

    this.clusteredLighting = new ClusteredLightingSystem(
      isWebGPU,
      this.quality,
      CLUSTER_Z_NEAR,
      CLUSTER_Z_MAX,
      this.renderer.reversedDepthBuffer,
    );
    if (this.pendingDecalAtlas) {
      this.clusteredLighting.registerDecalAtlas(this.pendingDecalAtlas);
      this.pendingDecalAtlas = null;
    }
    if (this.pendingDynamicLights) {
      this.clusteredLighting.setDynamicLights(this.pendingDynamicLights);
      this.pendingDynamicLights = null;
    }
    if (this.pendingProjectedDecals) {
      this.clusteredLighting.setProjectedDecals(this.pendingProjectedDecals);
      this.pendingProjectedDecals = null;
    }
    this.scene.add(this.clusteredLighting.lightMarker);
    // SH9 UBO probes (`vec4[64]`) exceed ANGLE D3D11 PS 5.0 MAX_FRAGMENT_UNIFORM_BLOCKS (12) when stacked
    // with ClusteredLighting + ClusteredDecals + CSMShadowNode on WebGL 2; gate strictly to Desktop WebGPU.
    const enableSh9Probes = isWebGPU && this.quality !== 'mobile-balanced';
    this.sh9Probes = enableSh9Probes
      ? new Sh9ProbeVolumeSet(createFoundryDefaultSh9Probes(), 0)
      : null;
    this.staticArchitecture.attachClusteredLighting(this.clusteredLighting);
    this.staticArchitecture.attachSh9Probes(this.sh9Probes);
    this.heroSkinning.setSh9Probes(this.sh9Probes);
    this.staticWorld.attachClusteredLighting(this.clusteredLighting);
    this.staticWorld.setSh9Probes(this.sh9Probes);
    if (this.sh9Probes) {
      this.staticWorld.attachSh9Probes(this.sh9Probes);
    }

    this.scene.add(this.collisionDebug.object3d);
    this.scene.add(this.navDebug.object3d);
    this.scene.add(this.debugDraw.object3d);

    const effPreload = this.resolveEffectivePostOptions(
      this.lookAppliedExplicitly ? this.lookConfig : null,
    );
    const enablePost = this.options.enablePostProcessing ?? true;
    const needPcssLoad =
      this.dim === 3 &&
      isWebGPU &&
      this.quality !== 'mobile-balanced' &&
      (this.options.csmCascades === undefined || this.options.csmCascades > 1);
    const preloadPost =
      enablePost && this.dim === 3
        ? EnginePostPipeline.preloadPassesAsync({
            smaa: isWebGPU || effPreload.aaMode === 'smaa',
            godrays:
              isWebGPU ||
              effPreload.godraysEnabled ||
              effPreload.localVolumetricEnabled,
            ssr: isWebGPU,
            ssilvb: isWebGPU,
          })
        : null;
    if (needPcssLoad || preloadPost) {
      await Promise.all([
        needPcssLoad ? loadPcssShadowModuleAsync() : Promise.resolve(),
        preloadPost ?? Promise.resolve(),
      ]);
    }

    this.setupLightingAndCsm();
    this.setupProceduralIbl();

    if (this.options.buildDefaultStaticArena ?? true) {
      const staticMesh = this.staticArchitecture.build(
        createDefaultStressArenaSpecs(),
      );
      this.scene.add(staticMesh);
    }

    if (this.options.enableHud ?? true) {
      this.hud = new ZeroGcTelemetryHud(this.width, this.height);
      if (this.desiredHudVisible !== undefined) {
        this.hud.enabled = this.desiredHudVisible;
        this.hud.syncEnabledUniform();
      }
    }

    if (enablePost) {
      this.postPipeline = this.createPostPipelineFromLook(
        this.lookAppliedExplicitly ? this.lookConfig : null,
      );
    } else {
      // Truly skip `RenderPipeline` when `?noPost=1` so direct swapchain + MSAA rendering runs
      // and `ZeroGcTelemetryHud.render()` executes directly onto the resolved sRGB swapchain.
      this.renderer.toneMapping = this.lookAppliedExplicitly
        ? LOOK_TONE_MAPPING_MAP[this.lookConfig.post.toneMapping]
        : THREE.AgXToneMapping;
      this.renderer.toneMappingExposure = this.lookAppliedExplicitly
        ? this.lookConfig.post.exposure
        : 1.05;
    }

    if (this.lookAppliedExplicitly) {
      const pendingLut = this.applyLookDevInternal(this.lookConfig, undefined, true);
      if (pendingLut) {
        await pendingLut.catch((err) => {
          this.recordLutError(err);
        });
      }
    }

    this.entityHistorySystem?.setEnabled(Boolean(this.postPipeline?.isTaaEnabled));
    this.governorRenderScale =
      this.postPipeline?.getAaMode() === 'taau' ? this.postPipeline.taaRenderScale : 1.0;
    this.syncSh9SsilvbBalance(this.lookAppliedExplicitly ? this.lookConfig : null);

    this.vfxSystem.setSoftDepthNode(this.postPipeline?.getOpaqueDepthTextureNode() ?? null);

    this.streamer.bindRenderer(this.renderer);
    if (this.options.transcoderPath !== undefined) {
      await this.streamer.initLoaders(
        this.renderer,
        this.options.transcoderPath,
        this.options.ktx2WorkerLimit,
      );
    }

    if (!this.options.skipInitialWarmup) {
      await this.warmupScenePipelinesAsync();
    }

    this.updateResidentEngineVramTelemetry();
    this.initialized = true;
    return this.backendKind;
  }

  /**
   * Performs a clean GPU resource teardown + `WebGPURenderer` reconstruction after `device.lost`
   * or an explicit backend downgrade while preserving registered cohorts, LOD chains, and look-dev state.
   */
  public async reconstructRenderer(opts?: { readonly forceWebGL?: boolean }): Promise<RenderBackendKind> {
    if (this.disposed) {
      throw new Error('Cannot reconstruct a disposed EngineRenderer');
    }
    this.reconstructing = true;
    this.pendingLutGeneration += 1;
    this.activeLutUrl = undefined;
    try {
      for (const pool of this.cohortShells.values()) {
        for (const shell of pool) {
          this.scene.remove(shell.mesh);
          shell.instancedGeometry.dispose();
          shell.material.dispose();
        }
      }
      this.cohortShells.clear();
      for (const pool of this.cohortLodShells.values()) {
        for (const shell of pool) {
          this.scene.remove(shell.mesh);
          shell.instancedGeometry.dispose();
          shell.material.dispose();
        }
      }
      this.cohortLodShells.clear();
      for (const pool of this.cohortIndirectShells.values()) {
        for (const shell of pool) {
          this.scene.remove(shell.mesh);
          shell.instancedGeometry.dispose();
          shell.material.dispose();
        }
      }
      this.cohortIndirectShells.clear();
      this.activeShellsPrevFrame.length = 0;
      this.bucketCursorByKey.clear();

      this.indirectCullerInstance?.dispose();
      this.indirectCullerInstance = null;
      this.entityHistorySystem?.dispose();
      this.entityHistorySystem = null;
      this.gpuTimer = null;
      this.gpuTimerSupported = false;
      this.lastGpuPassUs = 0;

      this.postPipeline?.dispose();
      this.postPipeline = null;

      for (const entry of this.lutCache.values()) {
        entry.texture.dispose();
      }
      this.lutCache.clear();

      this.visualProofController?.dispose();
      this.visualProofController = null;
      this.visualProofMode = false;

      this.hud?.dispose();
      this.hud = null;

      this.vfxSystem?.dispose();
      this.vfxSystem = null;
      this.lastTrackedVfxVramBytes = 0;

      this.staticArchitecture.attachSh9Probes(null);
      this.staticArchitecture.dispose();
      this.staticWorld.dispose();
      this.staticWorld.setSh9Probes(null);
      this.heroSkinning.setSh9Probes(null);
      this.sh9Probes?.dispose();
      this.sh9Probes = null;
      this.clusteredLighting?.dispose();
      this.clusteredLighting = null;
      this.storageResources?.dispose();
      this.storageResources = null;
      this.animStorageResources?.dispose();
      this.animStorageResources = null;

      this.skyController?.dispose();
      this.skyController = null;
      this.atmosphereFog?.dispose();
      this.atmosphereFog = null;
      this.scene.fogNode = null;

      this.iblRenderTarget?.dispose();
      this.iblRenderTarget = null;
      this.scene.environment = null;

      if (this.csmShadowNode) {
        const csmInternal = this.csmShadowNode as unknown as {
          _shadowNodes?: Array<{ dispose?: () => void }>;
          lights?: Array<{ shadow?: { map?: { dispose?: () => void } | null } }>;
        };
        if (Array.isArray(csmInternal._shadowNodes)) {
          for (const sn of csmInternal._shadowNodes) {
            sn?.dispose?.();
          }
        }
        if (Array.isArray(csmInternal.lights)) {
          for (const l of csmInternal.lights) {
            l?.shadow?.map?.dispose?.();
          }
        }
        this.csmShadowNode.dispose();
        this.csmShadowNode = null;
        if (this.sunLight) {
          (this.sunLight.shadow as unknown as { shadowNode?: unknown }).shadowNode = null;
        }
      }

      if (this.sunLight) {
        const shadowNode = (
          this.sunLight.shadow as unknown as { shadowNode?: { dispose?: () => void } | null }
        ).shadowNode;
        shadowNode?.dispose?.();
        this.sunLight.shadow.map?.dispose();
        this.scene.remove(this.sunLight);
        this.scene.remove(this.sunLight.target);
        this.sunLight = null;
      }

      if (this.hemiLight) {
        this.scene.remove(this.hemiLight);
        this.hemiLight = null;
      }

      this.arenaSync.resetGpuTargets();
      this.hasRenderedFrame = false;
      this.initialized = false;
      this.deviceLost = false;

      try {
        await this.renderer.dispose();
      } catch {
        // Ignore backend disposal errors after device/context loss
      }

      const nextForceWebGL = opts?.forceWebGL ?? this.options.forceWebGL ?? false;
      this.backendKind = nextForceWebGL ? 'webgl2' : 'webgpu';
      this.renderer = this.createWebGPURenderer(nextForceWebGL);
      this.attachRendererHooks(this.renderer);
    } finally {
      this.reconstructing = false;
    }
    return await this.init();
  }

  public getPostRebuildMissCount(): number {
    return this.postRebuildMissCount;
  }

  /** Marks that the boot loading curtain has dropped so subsequent lazy shell allocations report Stage 3 misses. */
  public markBootCurtainDropped(
    onRuntimeCompileStage?: ((stage: number, count: number) => void) | null,
  ): void {
    this.bootCurtainDropped = true;
    if (onRuntimeCompileStage !== undefined) {
      this.runtimeCompileStageListener = onRuntimeCompileStage;
    }
  }

  public getRuntimeDrawMissCount(): number {
    return this.runtimeDrawMissCount;
  }

  /**
   * Ensures WebGPU instance (`2.00 MiB`) and VAT anim (`640 KiB`) `StorageBufferAttribute`
   * backings reach full ABI byte capacity before any `compileAsync`, `compileComputeAsync`,
   * shell pre-instantiation, or render call can lock a smaller placeholder `GPUBuffer`.
   */
  private ensureWebGpuArenaSsbosReady(
    wasmMemory?: WebAssembly.Memory,
    renderHeaderByteOffset?: number,
    animHeaderByteOffset?: number,
  ): void {
    const requiredInstanceBytes = RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES;
    if (
      this.storageResources?.isWebGPU &&
      this.storageResources.ssboAttr &&
      this.storageResources.ssboAttr.array.byteLength < requiredInstanceBytes
    ) {
      if (wasmMemory && renderHeaderByteOffset !== undefined) {
        this.arenaSync.sync(wasmMemory, renderHeaderByteOffset, {
          isWebGPU: true,
          renderer: this.renderer,
          ssboAttr: this.storageResources.ssboAttr,
          webglDataTex: null,
          taaActive: Boolean(this.postPipeline?.isTaaEnabled),
          metaSsboAttr: this.entityHistorySystem?.entityMetaAttr ?? null,
          metaSource: this.entityMetaSource,
        });
      } else {
        const fullBacking = new Float32Array(RENDER_MAX_INSTANCES * RENDER_INSTANCE_FLOATS);
        this.storageResources.ssboAttr.array = fullBacking;
        (this.storageResources.ssboAttr as { count: number }).count =
          fullBacking.length / this.storageResources.ssboAttr.itemSize;
      }
    }

    const requiredAnimBytes = RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_BYTES;
    if (
      this.animStorageResources?.isWebGPU &&
      this.animStorageResources.ssboAttr &&
      this.animStorageResources.ssboAttr.array.byteLength < requiredAnimBytes
    ) {
      if (
        wasmMemory &&
        animHeaderByteOffset !== undefined &&
        animHeaderByteOffset !== 0
      ) {
        this.arenaSync.syncAnim(wasmMemory, animHeaderByteOffset, {
          isWebGPU: true,
          renderer: this.renderer,
          animSsboAttr: this.animStorageResources.ssboAttr,
          animWebglDataTex: null,
        });
      } else {
        const fullAnimBacking = new Float32Array(
          RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_FLOATS,
        );
        this.animStorageResources.ssboAttr.array = fullAnimBacking;
        (this.animStorageResources.ssboAttr as { count: number }).count =
          fullAnimBacking.length / this.animStorageResources.ssboAttr.itemSize;
      }
    }
  }

  /**
   * Pre-compiles scene shader pipelines during cold boot across both WebGPU and WebGL 2
   * to eliminate Frame-0 shader compilation stutter while safely handling mock renderers
   * lacking `compileAsync()`.
   */
  public async warmupScenePipelinesAsync(force = false): Promise<void> {
    void force;
    if (this.deviceLost) return;
    this.ensureWebGpuArenaSsbosReady();

    const rAny = this.renderer as unknown as {
      _initialized?: boolean;
      backend?: { gl?: unknown; device?: unknown };
      compileAsync?: (scene: THREE.Object3D, camera: THREE.Camera) => Promise<void>;
    };
    if (typeof rAny.compileAsync !== 'function') return;

    const hasActiveBackend = Boolean(rAny.backend?.gl || rAny.backend?.device);
    const isCustomOrSpied = rAny.compileAsync !== WebGPURenderer.prototype.compileAsync;
    if (!rAny._initialized && !hasActiveBackend && !isCustomOrSpied) {
      return;
    }

    await rAny.compileAsync.call(this.renderer, this.scene, this.camera);
  }

  /**
   * Executes full boot warmup behind the loading curtain:
   * - Pre-instantiates declared cohort shells (`0..=2`, direct & indirect)
   * - Conditionally prewarms `VfxSystem` ONLY when `opts.vfxPrewarm === true` (`0 B` otherwise)
   * - Invokes `compileAsync` + `EnginePostPipeline` passes (WebGPU) or `compileAsync` + 1 hidden
   *   render pass (WebGL 2), bounded by `budgetMs` (`8000` default / `2500` software fallback)
   * - Emits monotonic `onProgress(0..1)` and 5-stage `onCompileStage(stage, count)` telemetry.
   */
  public async warmupBootPipelinesAsync(opts?: BootWarmupOptions): Promise<BootWarmupReport> {
    const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const defaultBudgetMs = this.isSoftwareRenderer ? 2500 : 8000;
    const budgetMs =
      opts?.budgetMs !== undefined && Number.isFinite(opts.budgetMs) && opts.budgetMs > 0
        ? opts.budgetMs
        : defaultBudgetMs;
    const stageCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    let lastProgress = 0;

    const emitStage = (stage: number, count: number): void => {
      if (count <= 0 || stage < 0 || stage > 4) return;
      stageCounts[stage] = (stageCounts[stage] ?? 0) + count;
      opts?.onCompileStage?.(stage, count);
    };
    const reportProgress = (p: number): void => {
      const clamped = Math.max(lastProgress, Math.min(1, Number.isFinite(p) ? p : 0));
      lastProgress = clamped;
      opts?.onProgress?.(clamped);
    };

    reportProgress(0);

    if (!this.initialized || this.disposed || this.deviceLost) {
      const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        backend: this.backendKind,
        timedOut: false,
        elapsedMs: Math.max(0, endMs - startMs),
        budgetMs,
        preinstantiatedShellCount: 0,
        compiledPostPassCount: 0,
        vfxPrewarmed: false,
        webglWarmupRendered: false,
        stageCounts,
      };
    }

    if (this.hud) {
      this.hud.syncEnabledUniform();
      emitStage(POLISH_COMPILE_STAGE_CANVAS_2D, 1);
    }

    const meshLoadCount = this.cohortLodRegistry.size + this.staticWorld.chunkCount;
    if (meshLoadCount > 0) {
      emitStage(POLISH_COMPILE_STAGE_MESH_LOAD, meshLoadCount);
    }

    const touchedShellStates: Array<{
      readonly shell: CohortShellHandle;
      readonly prevVisible: boolean;
      readonly prevInstanceCount: number;
    }> = [];
    let preinstantiatedShellCount = 0;

    this.ensureWebGpuArenaSsbosReady(
      opts?.wasmMemory,
      opts?.renderHeaderByteOffset,
      opts?.animHeaderByteOffset,
    );

    const cohorts = opts?.declaredCohorts;
    if (cohorts && cohorts.length > 0 && this.storageResources) {

      const canIndirect =
        this.backendKind === 'webgpu' &&
        this.options.enableIndirectCulling !== false &&
        Boolean(this.indirectCullerInstance?.isSupported);
      const seenKeys = new Set<number>();

      for (let c = 0; c < cohorts.length; c++) {
        const spec = cohorts[c]!;
        const tiers =
          spec.lodTiers && spec.lodTiers.length > 0 ? spec.lodTiers : [0, 1, 2];
        const useIndirect = (spec.includeIndirect ?? true) && canIndirect;

        for (let t = 0; t < tiers.length; t++) {
          const lodTier = Math.max(0, Math.min(2, Math.floor(tiers[t]!)));
          const directKey =
            ((((packCohortKey(spec.meshId, spec.materialId) >>> 0) * 4 + lodTier) * 2) >>> 0);
          if (!seenKeys.has(directKey)) {
            seenKeys.add(directKey);
            const existed = this.hasCohortShell(spec.meshId, spec.materialId, 0, lodTier, false);
            const shell = this.getOrCreateCohortShell(
              spec.meshId,
              spec.materialId,
              0,
              lodTier,
              false,
            );
            if (!existed) preinstantiatedShellCount += 1;
            touchedShellStates.push({
              shell,
              prevVisible: shell.mesh.visible,
              prevInstanceCount: shell.instancedGeometry.instanceCount,
            });
            shell.mesh.visible = true;
          }

          if (useIndirect) {
            const indKey =
              ((((packCohortKey(spec.meshId, spec.materialId) >>> 0) * 4 + lodTier) * 2 + 1) >>>
                0);
            if (!seenKeys.has(indKey)) {
              seenKeys.add(indKey);
              const existed = this.hasCohortShell(spec.meshId, spec.materialId, 0, lodTier, true);
              const indShell = this.getOrCreateCohortShell(
                spec.meshId,
                spec.materialId,
                0,
                lodTier,
                true,
              );
              if (!existed) preinstantiatedShellCount += 1;
              touchedShellStates.push({
                shell: indShell,
                prevVisible: indShell.mesh.visible,
                prevInstanceCount: indShell.instancedGeometry.instanceCount,
              });
              indShell.mesh.visible = true;
            }
          }
        }
      }

      if (preinstantiatedShellCount > 0) {
        emitStage(POLISH_COMPILE_STAGE_SURFACE_ADD, preinstantiatedShellCount);
      }
    }

    let vfxPrewarmed = false;
    let prevSoftDepthRequested = false;
    let toggledSoftDepth = false;
    if (opts?.vfxPrewarm === true && this.vfxSystem) {
      vfxPrewarmed = this.vfxSystem.prewarm(this.renderer);
      if (this.postPipeline) {
        prevSoftDepthRequested = this.postPipeline.isSoftParticlesDepthRequested;
        if (!prevSoftDepthRequested) {
          toggledSoftDepth = this.postPipeline.setSoftParticlesDepthRequested(true);
          this.vfxSystem.setSoftDepthNode(this.postPipeline.getOpaqueDepthTextureNode());
        }
      }
      this.updateResidentEngineVramTelemetry();
    }

    reportProgress(0.25);

    let timedOut = false;
    let compiledPostPassCount = 0;
    let webglWarmupRendered = false;

    const rAny = this.renderer as unknown as {
      _initialized?: boolean;
      backend?: { gl?: unknown; device?: unknown };
      compileAsync?: (
        scene: THREE.Object3D,
        camera: THREE.Camera,
        targetScene?: THREE.Scene | null,
        onProgress?: ((event: ProgressEvent | number) => void) | null,
      ) => Promise<void>;
      compileComputeAsync?: (computeNodes: unknown[]) => Promise<void>;
      render?: (scene: THREE.Object3D, camera: THREE.Camera) => void;
    };

    const hasActiveBackend = Boolean(rAny.backend?.gl || rAny.backend?.device);
    const hasCompileAsync = typeof rAny.compileAsync === 'function';
    const isCustomOrSpiedCompile =
      hasCompileAsync && rAny.compileAsync !== WebGPURenderer.prototype.compileAsync;
    const canRunCompileAsync =
      hasCompileAsync && (Boolean(rAny._initialized) || hasActiveBackend || isCustomOrSpiedCompile);

    const runBounded = async (work: () => Promise<void>): Promise<void> => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const remaining = budgetMs - (now - startMs);
      if (remaining <= 0) {
        timedOut = true;
        return;
      }
      let timerId: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<'timeout'>((resolve) => {
        timerId = setTimeout(() => resolve('timeout'), Math.max(1, remaining));
      });
      try {
        const raceResult = await Promise.race([
          work().then(() => 'done' as const),
          timeoutPromise,
        ]);
        if (raceResult === 'timeout') {
          timedOut = true;
        }
      } finally {
        if (timerId !== null) {
          clearTimeout(timerId);
        }
      }
    };

    try {
      await runBounded(async () => {
        let asyncCompiledItems = 0;

        if (canRunCompileAsync) {
          const onCompileProgress = (ev: ProgressEvent | number): void => {
            if (typeof ev === 'number') {
              reportProgress(0.25 + 0.65 * Math.max(0, Math.min(1, ev)));
            } else if (ev && ev.total > 0) {
              reportProgress(0.25 + 0.65 * Math.max(0, Math.min(1, ev.loaded / ev.total)));
            }
          };
          await rAny.compileAsync!.call(
            this.renderer,
            this.scene,
            this.camera,
            null,
            onCompileProgress,
          );
          asyncCompiledItems += 1;
        }

        if (this.backendKind === 'webgpu') {
          const postPasses = this.postPipeline?.getActiveWarmupPasses() ?? [];
          if (postPasses.length > 0) {
            await Promise.all(
              postPasses.map((p) => p.compileAsync(this.renderer)),
            );
            compiledPostPassCount = postPasses.length;
            asyncCompiledItems += postPasses.length;
          }

          if (
            rAny.backend?.device &&
            typeof rAny.compileComputeAsync === 'function'
          ) {
            const computeNodes: unknown[] = [];
            if (this.clusteredLighting?.webGpuComputeNode) {
              computeNodes.push(this.clusteredLighting.webGpuComputeNode);
            }
            if (this.indirectCullerInstance?.isSupported) {
              computeNodes.push(
                this.indirectCullerInstance.resetComputeNode,
                this.indirectCullerInstance.cullComputeNode,
              );
            }
            if (this.entityHistorySystem?.scatterComputeNode) {
              computeNodes.push(this.entityHistorySystem.scatterComputeNode);
            }
            const gpuVfx = this.vfxSystem?.getVfxGpuBackend() as
              | { getDebugComputeNodes?: () => { spawnComputeNode?: unknown; simComputeNode?: unknown } }
              | null;
            const vfxCompute = gpuVfx?.getDebugComputeNodes?.();
            if (vfxCompute?.spawnComputeNode) computeNodes.push(vfxCompute.spawnComputeNode);
            if (vfxCompute?.simComputeNode) computeNodes.push(vfxCompute.simComputeNode);

            if (computeNodes.length > 0) {
              await rAny.compileComputeAsync.call(this.renderer, computeNodes);
              asyncCompiledItems += computeNodes.length;
            }
          }
        } else {
          // WebGL2: 1 hidden warmup render pass behind the curtain links programs before curtain drop.
          const isCustomRender =
            typeof rAny.render === 'function' &&
            rAny.render !== WebGPURenderer.prototype.render;
          if (Boolean(rAny._initialized) || hasActiveBackend || isCustomRender) {
            for (let i = 0; i < touchedShellStates.length; i++) {
              const s = touchedShellStates[i]!.shell;
              if (s.instancedGeometry.instanceCount === 0) {
                s.instancedGeometry.instanceCount = 1;
              }
            }
            try {
              if (this.postPipeline) {
                this.postPipeline.render();
              } else {
                rAny.render?.call(this.renderer, this.scene, this.camera);
              }
              webglWarmupRendered = true;
              asyncCompiledItems += 1;
            } catch {
              // Ignore headless mock render errors lacking WebGL context
            }
          }
        }

        if (asyncCompiledItems > 0) {
          emitStage(POLISH_COMPILE_STAGE_ASYNC_SPEC, asyncCompiledItems);
        }
      });
    } finally {
      for (let i = 0; i < touchedShellStates.length; i++) {
        const entry = touchedShellStates[i]!;
        entry.shell.mesh.visible = entry.prevVisible;
        entry.shell.instancedGeometry.instanceCount = entry.prevInstanceCount;
      }
      if (toggledSoftDepth && this.postPipeline) {
        this.postPipeline.setSoftParticlesDepthRequested(prevSoftDepthRequested);
        this.vfxSystem?.setSoftDepthNode(this.postPipeline.getOpaqueDepthTextureNode());
        this.updateResidentEngineVramTelemetry();
      }
    }

    reportProgress(1.0);
    const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      backend: this.backendKind,
      timedOut,
      elapsedMs: Math.max(0, endMs - startMs),
      budgetMs,
      preinstantiatedShellCount,
      compiledPostPassCount,
      vfxPrewarmed,
      webglWarmupRendered,
      stageCounts,
    };
  }

  /**
   * Computes resident GPU VRAM footprint across HDR/Depth/Bloom render targets, CSM shadow maps,
   * the `2.00 MiB` dynamic instance SSBO/`RGBA32F DataTexture`, procedural PBR maps, IBL, and HUD.
   */
  private updateResidentEngineVramTelemetry(): void {
    const pxW = Math.max(1, Math.floor(this.width * this.pixelRatio));
    const pxH = Math.max(1, Math.floor(this.height * this.pixelRatio));
    const pixelCount = pxW * pxH;

    const hdrColorBytes = pixelCount * 8;
    const depthBytes = pixelCount * 4;
    const postBytes = this.postPipeline
      ? this.postPipeline.getPostVramBytes(pxW, pxH)
      : 0;

    // 2. CSM Directional Shadow depth maps (`depth32float` = 4 B/texel per cascade)
    const shadowBytes =
      this.shadowCascades * this.shadowMapSize * this.shadowMapSize * 4;

    // 3. Fixed 2.00 MiB dynamic instance arena + 640 KiB VAT anim storage + Hero RGBA32F bone textures + Clustered 70 KiB
    const instanceArenaBytes =
      RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES;
    const animArenaBytes = this.animStorageResources?.ssboAttr
      ? this.animStorageResources.ssboAttr.array.byteLength
      : this.animStorageResources?.webglDataTex
        ? RENDER_WEBGL2_TEX_WIDTH * RENDER_ANIM_WEBGL2_TEX_HEIGHT * 16
        : RENDER_ANIM_MAX_INSTANCES * 16;
    const heroBoneBytes = this.heroSkinning.getBoneTexturesVramBytes();
    this.lastTrackedHeroBoneBytes = heroBoneBytes;
    const vfxBytes = this.vfxSystem?.getVramBytes() ?? 0;
    this.lastTrackedVfxVramBytes = vfxBytes;
    const clusteredBytes =
      (this.clusteredLighting?.getVramBytes() ?? 0) +
      (this.indirectCullerInstance?.getVramBytes() ?? 0) +
      (this.entityHistorySystem?.getCohortHistoryVramBytes() ?? 0);

    // 4. Procedural PBR texture sets + PMREM IBL + VBOs + HUD
    const fixedMapsAndBuffersBytes = Math.ceil(
      5 * 3 * 128 * 128 * 4 * (4 / 3) + 1.85 * 1024 * 1024,
    );

    this.streamer.setBaseEngineVramBytes(
      hdrColorBytes +
        depthBytes +
        postBytes +
        shadowBytes +
        instanceArenaBytes +
        animArenaBytes +
        heroBoneBytes +
        vfxBytes +
        clusteredBytes +
        fixedMapsAndBuffersBytes,
    );
  }

  private setupLightingAndCsm(): void {
    const hemi = new THREE.HemisphereLight(0x93c5fd, 0x1e293b, 0.55);
    this.scene.add(hemi);
    this.hemiLight = hemi;

    const sun = new THREE.DirectionalLight(0xfff7ed, 2.8);
    sun.position.set(45, 78, 43);
    sun.castShadow = true;

    const mapSize =
      this.options.shadowMapSize ??
      (this.quality === 'mobile-balanced' ? 1024 : 2048);
    this.shadowMapSize = mapSize;
    sun.shadow.mapSize.set(mapSize, mapSize);
    sun.shadow.camera.near = 0.5;
    // Lean constant bias (-0.0001 -> ~0.07 m at far=700) paired with world-space normalBias (0.025)
    // eliminates Cascade 1/2 Peter Panning on 1m props (*RTR4* §7.4; *Lengyel Vol. 2* §8.3.4).
    sun.shadow.bias = -0.0001;
    sun.shadow.normalBias = 0.025;

    // On WebGL 2 (ANGLE D3D11 MAX_TEXTURE_IMAGE_UNITS = 16), 3 CSM cascades push emissive PBR +
    // IBL + Clustered + Decals + Spot Shadow Atlas to 16 fragment samplers and trigger VALIDATE_STATUS
    // failure/context loss; cap default WebGL 2 CSM cascades to 2 (<= 15 samplers) while WebGPU keeps 3.
    const cascades =
      this.options.csmCascades ??
      (this.dim === 2
        ? 1
        : this.quality === 'high-60hz'
          ? this.backendKind === 'webgl2'
            ? 2
            : 3
          : this.quality === 'competitive-120hz'
            ? 2
            : 1);
    this.shadowCascades = cascades;

    const csmMaxFar = this.csmMaxFar;
    const csmLightMargin = this.csmLightMargin;
    if (cascades > 1) {
      // Compute worst-case light-space frustum diagonal + lightMargin so distant Cascade 1 corners
      // never clip across any camera yaw/aspect (Lengyel Vol. 2 Ch. 8.3.4; >= 700 m at maxFar=180).
      sun.shadow.camera.far = this.computeCsmShadowFar(csmMaxFar, csmLightMargin);
      sun.shadow.camera.updateProjectionMatrix();
      const pcssEnabled = this.resolveEffectivePcssEnabled(
        this.lookAppliedExplicitly ? this.lookConfig : null,
      );
      const useEnginePcssCsm =
        this.dim === 3 &&
        this.backendKind === 'webgpu' &&
        cachedPcssShadowModule !== null;
      const csm = useEnginePcssCsm
        ? new cachedPcssShadowModule!.EngineCsmShadowNode(
            sun,
            {
              cascades,
              maxFar: csmMaxFar,
              mode: 'practical',
              lightMargin: csmLightMargin,
            },
            {
              enabled: pcssEnabled,
              lightSize: this.lookConfig.sun.shadowLightSize ?? PCSS_DEFAULT_LIGHT_SIZE,
              maxPenumbraTexels:
                this.lookConfig.sun.shadowPcssMaxTexels ?? PCSS_DEFAULT_MAX_PENUMBRA_TEXELS,
              quality: this.quality,
            },
          )
        : new CSMShadowNode(sun, {
            cascades,
            maxFar: csmMaxFar,
            mode: 'practical',
            lightMargin: csmLightMargin,
          });
      csm.fade = this.quality === 'high-60hz' || this.quality === 'competitive-120hz';
      sun.shadow.shadowNode = csm;
      this.csmShadowNode = csm;
    } else {
      // Single-cascade mobile-balanced preset: expand orthographic bounds to 150m x 150m
      // and snap frustum target dynamically around active camera zone
      sun.shadow.camera.left = -75;
      sun.shadow.camera.right = 75;
      sun.shadow.camera.top = 75;
      sun.shadow.camera.bottom = -75;
      sun.shadow.camera.far = 360;
      sun.shadow.camera.updateProjectionMatrix();
    }

    this.scene.add(sun);
    this.scene.add(sun.target);
    this.sunLight = sun;
    if (cascades === 1) {
      this.updateMobileSingleCascadeFrustum();
    }
  }

  private updateMobileSingleCascadeFrustum(): void {
    if (!this.sunLight || this.csmShadowNode) return;
    this.camera.updateMatrixWorld();
    this.scratchForward.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const lookAhead = 20;
    let tx = this.camera.position.x + this.scratchForward.x * lookAhead;
    let ty = Math.max(0, this.camera.position.y * 0.25);
    let tz = this.camera.position.z + this.scratchForward.z * lookAhead;

    // Texel-snap shadow focus so edges do not swim across pixels while moving
    const texelSize = 150 / Math.max(1, this.shadowMapSize);
    tx = Math.round(tx / texelSize) * texelSize;
    ty = Math.round(ty / texelSize) * texelSize;
    tz = Math.round(tz / texelSize) * texelSize;

    this.sunLight.target.position.set(tx, ty, tz);
    this.sunLight.position.set(
      tx + this.sunLightOffset.x,
      ty + this.sunLightOffset.y,
      tz + this.sunLightOffset.z,
    );
    this.sunLight.target.updateMatrixWorld();
    this.sunLight.updateMatrixWorld();
    this.sunLight.shadow.camera.updateProjectionMatrix();
  }

  private computeCsmShadowFar(maxFar: number, lightMargin: number): number {
    const halfH = maxFar * Math.tan((this.camera.fov * Math.PI) / 360);
    const halfW = halfH * Math.max(1, this.camera.aspect);
    const frustumDiagonal = Math.hypot(halfW * 2, halfH * 2, maxFar);
    return Math.max(700, Math.ceil(frustumDiagonal + lightMargin + 64));
  }

  private setupProceduralIbl(): void {
    const equirect = createProceduralEnvironmentTexture(128, 64);
    let pmrem: PMREMGenerator | null = null;
    try {
      pmrem = new PMREMGenerator(this.renderer);
      this.iblRenderTarget = pmrem.fromEquirectangular(equirect);
      this.scene.environment = this.iblRenderTarget.texture;
      this.scene.environmentIntensity = 0.65;
    } catch (err) {
      const maybeProc = (globalThis as { process?: { versions?: { node?: string } } }).process;
      const isNodeTest = Boolean(maybeProc?.versions?.node);
      if (!isNodeTest) {
        console.warn('[EngineRenderer] Procedural IBL generation failed; falling back to HemisphereLight:', err);
      }
    } finally {
      equirect.dispose();
      pmrem?.dispose();
    }
  }

  /** Replaces the scene's PMREM environment map (and optionally background) from an equirectangular texture. */
  public setEnvironmentTexture(
    equirectTexture: THREE.Texture,
    options?: {
      readonly envIntensity?: number;
      readonly applyBackground?: boolean;
      readonly backgroundColor?: number;
    },
  ): void {
    let pmrem: PMREMGenerator | null = null;
    try {
      pmrem = new PMREMGenerator(this.renderer);
      const nextTarget = pmrem.fromEquirectangular(equirectTexture);
      this.iblRenderTarget?.dispose();
      this.iblRenderTarget = nextTarget;
      this.scene.environment = nextTarget.texture;
      this.scene.environmentIntensity = options?.envIntensity ?? 0.65;
      if (options?.backgroundColor !== undefined) {
        this.scene.background = new THREE.Color(options.backgroundColor);
      } else if (options?.applyBackground) {
        this.scene.background = nextTarget.texture;
      }
    } finally {
      pmrem?.dispose();
    }
  }

  /** Sets or clears scene fog (`THREE.Fog` / `THREE.FogExp2` / `null`). */
  public setFog(fog: THREE.Fog | THREE.FogExp2 | null): void {
    if (this.atmosphereFog) {
      this.scene.fog = null;
      this.atmosphereFog.setLegacyFog(fog);
      return;
    }
    this.pendingLegacyFog = fog;
    this.scene.fog = fog;
  }

  /** Returns the current resolved Look-Dev configuration snapshot. */
  public getLookDev(): LookDevConfig {
    return this.lookConfig;
  }

  private cacheLutEntry(url: string, texture: THREE.Data3DTexture): { texture: THREE.Data3DTexture; size: number } {
    const imgWidth = (texture.image as { width?: number } | undefined)?.width;
    const size = Math.max(2, Math.floor(typeof imgWidth === 'number' && Number.isFinite(imgWidth) ? imgWidth : 32));
    const prev = this.lutCache.get(url);
    if (prev && prev.texture !== texture) {
      if (this.activeLutUrl === url && this.postPipeline) {
        this.postPipeline.setLutTexture(texture, size, this.lookConfig.post.grade.lutIntensity);
      }
      prev.texture.dispose();
    }
    this.lutCache.delete(url);
    while (this.lutCache.size >= MAX_CACHED_LUT_TEXTURES) {
      let evictedKey: string | null = null;
      for (const candidateKey of this.lutCache.keys()) {
        if (candidateKey !== this.activeLutUrl) {
          evictedKey = candidateKey;
          break;
        }
      }
      if (!evictedKey) break;
      const old = this.lutCache.get(evictedKey);
      this.lutCache.delete(evictedKey);
      old?.texture.dispose();
    }
    const entry = { texture, size };
    this.lutCache.set(url, entry);
    return entry;
  }

  /**
   * Synchronously parses and caches embedded `.cube` 3D LUT bytes (e.g. from `.gscnb`)
   * so `applyLookDev()` / `applyLookDevAsync()` binds `lutUrl` with zero network fetch.
   */
  public registerLutCubeBytes(url: string, bytes: Uint8Array): void {
    const key = url.trim();
    if (key.length === 0) {
      throw new Error('registerLutCubeBytes requires a non-empty URL key');
    }
    const tex = createLut3DTextureFromCubeBytes(bytes, key);
    const entry = this.cacheLutEntry(key, tex);
    if (this.postPipeline && this.lookConfig.post.grade.lutUrl === key) {
      this.postPipeline.setLutTexture(
        entry.texture,
        entry.size,
        this.lookConfig.post.grade.lutIntensity,
      );
      this.activeLutUrl = key;
    }
  }

  private async loadAndBindLutUrl(
    url: string,
    generation: number,
    intensity: number,
  ): Promise<void> {
    if (this.disposed || generation !== this.pendingLutGeneration) return;
    if (/^data:/i.test(url.trim())) {
      throw new Error(`Refused to fetch data: URI for 3D LUT '${url.slice(0, 32)}'`);
    }
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch .cube 3D LUT '${url}': HTTP ${resp.status}`);
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (this.disposed || generation !== this.pendingLutGeneration) return;

    const tex = createLut3DTextureFromCubeBytes(bytes, url);
    if (this.disposed || generation !== this.pendingLutGeneration) {
      tex.dispose();
      return;
    }
    const entry = this.cacheLutEntry(url, tex);
    if (this.lookConfig.post.grade.lutUrl !== url || !this.postPipeline) {
      return;
    }
    this.postPipeline.setLutTexture(
      entry.texture,
      entry.size,
      this.lookConfig.post.grade.lutIntensity ?? intensity,
    );
    this.activeLutUrl = url;
  }

  private recordLutError(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.recordGpuError(`[${this.backendKind}:LutLoadError] ${msg}`);
    this.options.onError?.({
      api: this.backendKind,
      type: 'LutLoadError',
      message: msg,
    });
  }

  /**
   * Resolves and applies a declarative `LookDevPatch` (or preset switch) with zero scene
   * shader recompilations across sky, directional sun/CSM, hemisphere fill, IBL, height fog,
   * white balance, bloom, CDL color grading, vignette, and GTAO uniforms.
   */
  private updateMobileSprint3Overrides(patch: LookDevPatch): void {
    if (patch.preset !== undefined) {
      this.pcssOverride = patch.sun?.shadowPcss;
      this.ssrOverride = patch.post?.ssr?.enabled;
      this.giOverride = patch.post?.gi?.enabled;
      this.godraysOverride = patch.post?.godrays?.enabled;
      this.localVolumetricOverride = patch.post?.localVolumetric?.enabled;
    } else {
      if (patch.sun?.shadowPcss !== undefined) {
        this.pcssOverride = patch.sun.shadowPcss;
      }
      if (patch.post?.ssr?.enabled !== undefined) {
        this.ssrOverride = patch.post.ssr.enabled;
      }
      if (patch.post?.gi?.enabled !== undefined) {
        this.giOverride = patch.post.gi.enabled;
      }
      if (patch.post?.godrays?.enabled !== undefined) {
        this.godraysOverride = patch.post.godrays.enabled;
      }
      if (patch.post?.localVolumetric?.enabled !== undefined) {
        this.localVolumetricOverride = patch.post.localVolumetric.enabled;
      }
    }
    if (this.quality !== 'mobile-balanced') return;
    if (patch.preset !== undefined) {
      this.mobileGodraysOverride = patch.post?.godrays?.enabled;
      this.mobileLocalVolumetricOverride = patch.post?.localVolumetric?.enabled;
      this.mobileSharpenOverride = patch.post?.sharpen;
      return;
    }
    if (patch.post?.godrays?.enabled !== undefined) {
      this.mobileGodraysOverride = patch.post.godrays.enabled;
    }
    if (patch.post?.localVolumetric?.enabled !== undefined) {
      this.mobileLocalVolumetricOverride = patch.post.localVolumetric.enabled;
    }
    if (patch.post?.sharpen !== undefined) {
      this.mobileSharpenOverride = patch.post.sharpen;
    }
  }

  private resolveEffectivePcssEnabled(cfg: LookDevConfig | null): boolean {
    if (
      this.dim !== 3 ||
      this.backendKind !== 'webgpu' ||
      this.isCompatMode() ||
      this.quality === 'mobile-balanced'
    ) {
      return false;
    }
    if (this.isSoftwareRenderer && !this.options.forceHeavyPassesOnSoftware) {
      return this.pcssOverride === true;
    }
    if (this.quality === 'high-60hz') {
      return this.pcssOverride ?? (cfg?.sun.shadowPcss ?? true);
    }
    return this.pcssOverride ?? false;
  }

  public applyLookDev(patch: LookDevPatch): LookDevConfig {
    const prev = this.lookConfig;
    const baseCfg =
      !this.lookAppliedExplicitly && patch.preset === undefined
        ? {
            ...prev,
            probes: undefined,
            post: {
              ...prev.post,
              ssr: undefined,
              gi: undefined,
              godrays: undefined,
              localVolumetric: undefined,
              sharpen: undefined,
            },
          }
        : prev;
    const next = resolveLookDev(patch, baseCfg);
    this.updateMobileSprint3Overrides(patch);
    this.lookConfig = next;
    this.lookAppliedExplicitly = true;

    const pendingLut = this.applyLookDevInternal(next, prev, false, patch);
    this.vfxSystem?.setSoftDepthNode(this.postPipeline?.getOpaqueDepthTextureNode() ?? null);
    if (pendingLut) {
      void pendingLut.catch((err) => {
        this.recordLutError(err);
      });
    }
    return next;
  }

  private resolveEffectivePostOptions(cfg: LookDevConfig | null) {
    const isWebGPU = this.backendKind === 'webgpu';
    const isCompat = this.isCompatMode();
    const rawAaMode: AaMode =
      cfg?.post.aaMode ??
      this.options.aaMode ??
      (this.options.enableFxaa === false
        ? 'none'
        : this.quality === 'high-60hz'
          ? 'smaa'
          : 'fxaa');
    const aaMode: AaMode =
      rawAaMode === 'taa' || rawAaMode === 'taau'
        ? this.quality === 'mobile-balanced'
          ? 'fxaa'
          : !isWebGPU || isCompat
            ? 'smaa'
            : rawAaMode
        : rawAaMode;
    const bloomMode: BloomMode = cfg?.post.bloom.mode ?? this.options.bloomMode ?? 'dual';
    const gtaoEnabled =
      this.desiredGtaoEnabled !== undefined
        ? isWebGPU
          ? this.desiredGtaoEnabled
          : false
        : cfg
          ? isWebGPU && this.quality !== 'mobile-balanced'
            ? cfg.post.gtao.enabled
            : false
          : isWebGPU && this.quality !== 'mobile-balanced';
    const ssaoEnabled =
      cfg?.post.ssao?.enabled ??
      this.options.enableSsao ??
      (!isWebGPU && !gtaoEnabled && this.quality === 'high-60hz');
    const contactShadowsEnabled =
      Boolean(this.sunLight) &&
      (cfg?.post.contactShadows?.enabled ??
        this.options.enableContactShadows ??
        (isWebGPU && this.quality === 'high-60hz'));

    const softwareRestricted =
      this.isSoftwareRenderer && !this.options.forceHeavyPassesOnSoftware;
    const ssrEligible =
      this.dim === 3 && isWebGPU && !isCompat && this.quality !== 'mobile-balanced';
    const ssrEnabled = !ssrEligible
      ? false
      : softwareRestricted
        ? this.ssrOverride === true
        : this.quality === 'high-60hz'
          ? (this.ssrOverride ?? (cfg?.post.ssr?.enabled ?? true))
          : (this.ssrOverride ?? false);

    const giEligible =
      this.dim === 3 && isWebGPU && !isCompat && this.quality !== 'mobile-balanced';
    const giEnabled = !giEligible
      ? false
      : softwareRestricted
        ? this.giOverride === true
        : this.quality === 'high-60hz'
          ? (this.giOverride ?? (cfg?.post.gi?.enabled ?? true))
          : (this.giOverride ?? false);

    const godraysMode: GodraysMode =
      cfg?.post.godrays?.mode ??
      (isWebGPU && this.quality === 'high-60hz' ? 'raymarch' : 'radial');
    const godraysEnabled =
      this.quality === 'mobile-balanced'
        ? (this.mobileGodraysOverride ?? false)
        : softwareRestricted
          ? this.godraysOverride === true
          : Boolean(cfg?.post.godrays?.enabled);
    const localVolumetricEnabled =
      this.quality === 'mobile-balanced'
        ? (this.mobileLocalVolumetricOverride ?? false)
        : softwareRestricted
          ? this.localVolumetricOverride === true
          : Boolean(cfg?.post.localVolumetric?.enabled);
    const rcasSharpness =
      this.quality === 'mobile-balanced'
        ? (this.mobileSharpenOverride ?? 0)
        : (cfg?.post.sharpen ?? 0);

    return {
      aaMode,
      bloomMode,
      gtaoEnabled,
      ssaoEnabled,
      contactShadowsEnabled,
      ssrEnabled,
      ssrIntensity: cfg?.post.ssr?.intensity,
      ssrMaxDistance: cfg?.post.ssr?.maxDistance,
      ssrMaxRoughness: cfg?.post.ssr?.maxRoughness,
      ssrThickness: cfg?.post.ssr?.thickness,
      ssrMaxSteps: cfg?.post.ssr?.maxSteps,
      giEnabled,
      giIntensity: cfg?.post.gi?.intensity,
      giRadius: cfg?.post.gi?.radius,
      giThickness: cfg?.post.gi?.thickness,
      giSlices: cfg?.post.gi?.slices,
      giSteps: cfg?.post.gi?.steps,
      giBackfaceLighting: cfg?.post.gi?.backfaceLighting,
      giMaxLuminance: cfg?.post.gi?.maxLuminance,
      giTemporalAlpha: cfg?.post.gi?.temporalAlpha,
      taaRenderScale: cfg?.post.taa?.renderScale,
      taaHistoryWeight: cfg?.post.taa?.historyWeight,
      taaMipBias: cfg?.post.taa?.mipBias,
      godraysMode,
      godraysEnabled,
      localVolumetricEnabled,
      rcasSharpness,
      ssaoRadius: cfg?.post.ssao?.radius ?? this.options.ssaoRadius,
      ssaoIntensity: cfg?.post.ssao?.intensity ?? this.options.ssaoIntensity,
      ssaoBias: cfg?.post.ssao?.bias ?? this.options.ssaoBias,
      contactShadowMaxDistance:
        cfg?.post.contactShadows?.maxDistance ?? this.options.contactShadowMaxDistance,
      contactShadowThickness:
        cfg?.post.contactShadows?.thickness ?? this.options.contactShadowThickness,
      contactShadowIntensity:
        cfg?.post.contactShadows?.intensity ?? this.options.contactShadowIntensity,
    };
  }

  private createPostPipelineFromLook(
    cfg: LookDevConfig | null,
    softParticlesDepthRequested = false,
  ): EnginePostPipeline {
    const isWebGPU = this.backendKind === 'webgpu';
    const isCompat = this.isCompatMode();
    const eff = this.resolveEffectivePostOptions(cfg);
    const lookPost = cfg?.post ?? null;

    const pipeline = new EnginePostPipeline(
      this.renderer,
      this.scene,
      this.camera,
      {
        quality: this.quality,
        isWebGPU,
        isCompatMode: isCompat,
        enableFxaa: this.options.enableFxaa ?? true,
        aaMode: eff.aaMode,
        ...(eff.taaRenderScale !== undefined ? { taaRenderScale: eff.taaRenderScale } : {}),
        ...(eff.taaHistoryWeight !== undefined
          ? { taaHistoryWeight: eff.taaHistoryWeight }
          : {}),
        ...(eff.taaMipBias !== undefined ? { taaMipBias: eff.taaMipBias } : {}),
        enableSsr: eff.ssrEnabled,
        ...(eff.ssrIntensity !== undefined ? { ssrIntensity: eff.ssrIntensity } : {}),
        ...(eff.ssrMaxDistance !== undefined ? { ssrMaxDistance: eff.ssrMaxDistance } : {}),
        ...(eff.ssrMaxRoughness !== undefined ? { ssrMaxRoughness: eff.ssrMaxRoughness } : {}),
        ...(eff.ssrThickness !== undefined ? { ssrThickness: eff.ssrThickness } : {}),
        ...(eff.ssrMaxSteps !== undefined ? { ssrMaxSteps: eff.ssrMaxSteps } : {}),
        enableHiZOcclusion: this.options.enableHiZOcclusion ?? 'auto',
        hiZMinInstances: this.options.hiZMinInstances ?? HIZ_DEFAULT_MIN_INSTANCES,
        activeIndirectInstances: this.lastEnqueuedIndirectInstances,
        indirectCuller: this.indirectCullerInstance,
        onBeforeSceneRender: () => {
          this.csmShadowNode?.updateFrustums();
          if (!this.csmShadowNode) {
            this.updateMobileSingleCascadeFrustum();
          }
        },
        bloomMode: eff.bloomMode,
        enableGtao: eff.gtaoEnabled,
        enableGi: eff.giEnabled,
        ...(eff.giIntensity !== undefined ? { giIntensity: eff.giIntensity } : {}),
        ...(eff.giRadius !== undefined ? { giRadius: eff.giRadius } : {}),
        ...(eff.giThickness !== undefined ? { giThickness: eff.giThickness } : {}),
        ...(eff.giSlices !== undefined ? { giSlices: eff.giSlices } : {}),
        ...(eff.giSteps !== undefined ? { giSteps: eff.giSteps } : {}),
        ...(eff.giBackfaceLighting !== undefined
          ? { giBackfaceLighting: eff.giBackfaceLighting }
          : {}),
        ...(eff.giMaxLuminance !== undefined ? { giMaxLuminance: eff.giMaxLuminance } : {}),
        ...(eff.giTemporalAlpha !== undefined ? { giTemporalAlpha: eff.giTemporalAlpha } : {}),
        enableSsao: eff.ssaoEnabled,
        ...(eff.ssaoRadius !== undefined ? { ssaoRadius: eff.ssaoRadius } : {}),
        ...(eff.ssaoIntensity !== undefined ? { ssaoIntensity: eff.ssaoIntensity } : {}),
        ...(eff.ssaoBias !== undefined ? { ssaoBias: eff.ssaoBias } : {}),
        enableContactShadows: eff.contactShadowsEnabled,
        ...(eff.contactShadowMaxDistance !== undefined
          ? { contactShadowMaxDistance: eff.contactShadowMaxDistance }
          : {}),
        ...(eff.contactShadowThickness !== undefined
          ? { contactShadowThickness: eff.contactShadowThickness }
          : {}),
        ...(eff.contactShadowIntensity !== undefined
          ? { contactShadowIntensity: eff.contactShadowIntensity }
          : {}),
        enableGodrays: eff.godraysEnabled,
        godraysMode: eff.godraysMode,
        ...(lookPost?.godrays?.intensity !== undefined
          ? { godraysIntensity: lookPost.godrays.intensity }
          : {}),
        ...(lookPost?.godrays?.maxDistance !== undefined
          ? { godraysMaxDistance: lookPost.godrays.maxDistance }
          : {}),
        ...(lookPost?.godrays?.mieG !== undefined
          ? { godraysMieG: lookPost.godrays.mieG }
          : {}),
        ...(lookPost?.godrays?.fogDensity !== undefined
          ? { godraysFogDensity: lookPost.godrays.fogDensity }
          : {}),
        enableLocalVolumetric: eff.localVolumetricEnabled,
        ...(lookPost?.localVolumetric?.intensity !== undefined
          ? { localVolumetricIntensity: lookPost.localVolumetric.intensity }
          : {}),
        ...(lookPost?.localVolumetric?.fogDensity !== undefined
          ? { localVolumetricFogDensity: lookPost.localVolumetric.fogDensity }
          : {}),
        ...(lookPost?.localVolumetric?.maxDistance !== undefined
          ? { localVolumetricMaxDistance: lookPost.localVolumetric.maxDistance }
          : {}),
        rcasSharpness: eff.rcasSharpness,
        sunLight: this.sunLight,
        softParticlesDepthRequested,
        ...(lookPost
          ? {
              toneMapping: lookPost.toneMapping,
              exposure: lookPost.exposure,
              whiteBalance: lookPost.whiteBalance,
              enableBloom:
                this.quality === 'mobile-balanced' ? false : lookPost.bloom.enabled,
              bloomStrength: lookPost.bloom.strength,
              bloomRadius: lookPost.bloom.radius,
              bloomThreshold: lookPost.bloom.threshold,
              bloomSmoothWidth: lookPost.bloom.smoothWidth,
              colorGrading: lookPost.grade,
              gtaoRadius: lookPost.gtao.radius,
              gtaoThickness: lookPost.gtao.thickness,
              gtaoScale: lookPost.gtao.scale,
            }
          : {}),
        hudOverlay: this.hud,
        onPostRebuild: () => {
          if (this.bootCurtainDropped && !this.disposed && !this.reconstructing) {
            this.postRebuildMissCount += 1;
          }
        },
      },
    );
    pipeline.resize(
      Math.floor(this.width * this.pixelRatio),
      Math.floor(this.height * this.pixelRatio),
    );
    return pipeline;
  }

  /** Asynchronous companion to `applyLookDev()` awaiting `.cube` LUT fetch & GTAO pipeline warmup. */
  public async applyLookDevAsync(patch: LookDevPatch): Promise<LookDevConfig> {
    const prev = this.lookConfig;
    const prevEff = this.postPipeline
      ? this.resolveEffectivePostOptions(this.lookAppliedExplicitly ? prev : null)
      : null;
    const baseCfg =
      !this.lookAppliedExplicitly && patch.preset === undefined
        ? {
            ...prev,
            probes: undefined,
            post: {
              ...prev.post,
              ssr: undefined,
              gi: undefined,
              godrays: undefined,
              localVolumetric: undefined,
              sharpen: undefined,
            },
          }
        : prev;
    const next = resolveLookDev(patch, baseCfg);
    this.updateMobileSprint3Overrides(patch);
    this.lookConfig = next;
    this.lookAppliedExplicitly = true;

    const effAsyncPreload = this.resolveEffectivePostOptions(next);
    if (this.dim === 3 && this.initialized) {
      await EnginePostPipeline.preloadPassesAsync({
        smaa: effAsyncPreload.aaMode === 'smaa',
        godrays: effAsyncPreload.godraysEnabled || effAsyncPreload.localVolumetricEnabled,
        ssr: effAsyncPreload.ssrEnabled,
        ssilvb: effAsyncPreload.giEnabled && effAsyncPreload.gtaoEnabled,
      });
    }

    const pendingLut = this.applyLookDevInternal(next, prev, false, patch, false);
    const nextEff = this.postPipeline ? this.resolveEffectivePostOptions(next) : null;
    let needsWarmup = Boolean(
      prevEff &&
        nextEff &&
        (prevEff.aaMode !== nextEff.aaMode ||
          prevEff.bloomMode !== nextEff.bloomMode ||
          prevEff.ssaoEnabled !== nextEff.ssaoEnabled ||
          prevEff.contactShadowsEnabled !== nextEff.contactShadowsEnabled ||
          prevEff.ssrEnabled !== nextEff.ssrEnabled ||
          prevEff.giEnabled !== nextEff.giEnabled ||
          prevEff.godraysEnabled !== nextEff.godraysEnabled ||
          prevEff.localVolumetricEnabled !== nextEff.localVolumetricEnabled ||
          (prevEff.rcasSharpness > 1e-4) !== (nextEff.rcasSharpness > 1e-4)),
    );
    if (patch.post?.gtao?.enabled !== undefined) {
      await this.setGtaoEnabled(next.post.gtao.enabled);
      this.postPipeline?.setGtaoUniforms({
        radius: next.post.gtao.radius,
        thickness: next.post.gtao.thickness,
        scale: next.post.gtao.scale,
      });
      if (
        prevEff &&
        nextEff &&
        prevEff.aaMode === nextEff.aaMode &&
        prevEff.bloomMode === nextEff.bloomMode &&
        prevEff.ssaoEnabled === nextEff.ssaoEnabled &&
        prevEff.contactShadowsEnabled === nextEff.contactShadowsEnabled &&
        prevEff.ssrEnabled === nextEff.ssrEnabled &&
        prevEff.giEnabled === nextEff.giEnabled &&
        prevEff.godraysEnabled === nextEff.godraysEnabled &&
        prevEff.localVolumetricEnabled === nextEff.localVolumetricEnabled &&
        (prevEff.rcasSharpness > 1e-4) === (nextEff.rcasSharpness > 1e-4)
      ) {
        needsWarmup = false; // setGtaoEnabled already warmed up if GTAO changed
      }
    }
    this.vfxSystem?.setSoftDepthNode(this.postPipeline?.getOpaqueDepthTextureNode() ?? null);
    if (needsWarmup && this.initialized) {
      await this.warmupScenePipelinesAsync(true);
    }
    if (pendingLut) {
      try {
        await pendingLut;
      } catch (err) {
        this.recordLutError(err);
        throw err;
      }
    }
    return next;
  }

  private applyLookDevInternal(
    next: LookDevConfig,
    prev: LookDevConfig | undefined,
    forceSkySync: boolean,
    patch?: LookDevPatch,
    triggerAsyncGtaoToggle = true,
  ): Promise<void> | null {
    const sunDir = computeSunDirection(
      next.sky.sunElevationDeg,
      next.sky.sunAzimuthDeg,
      this.scratchSunDir,
    );

    // 1. Analytical Sky & in-place PMREM (only when sky config/enabled state changes)
    const skyChanged =
      forceSkySync ||
      prev === undefined ||
      hasSkyConfigChanged(prev.sky, next.sky) ||
      (next.sky.enabled && this.skyController !== null && !this.skyController.isAllocated);

    if (this.skyController && skyChanged) {
      this.skyController.update(next.sky);
    }

    // Preserve procedural/custom IBL environment when sky dome is disabled
    if (!next.sky.enabled && this.iblRenderTarget?.texture) {
      this.scene.environment = this.iblRenderTarget.texture;
    }

    // Scene background sync (mutate existing Color in-place when possible)
    if (next.sky.enabled) {
      if (this.scene.background !== null) {
        this.scene.background = null;
      }
    } else if (next.ibl.backgroundColor !== undefined) {
      if (this.scene.background instanceof THREE.Color) {
        this.scene.background.set(next.ibl.backgroundColor);
      } else {
        this.scene.background = new THREE.Color(next.ibl.backgroundColor);
      }
    } else if (next.ibl.applyBackground && this.iblRenderTarget?.texture) {
      this.scene.background = this.iblRenderTarget.texture;
    } else if (this.scene.background === null) {
      this.scene.background = new THREE.Color(DEFAULT_PROCEDURAL_BG_COLOR);
    }

    this.scene.environmentIntensity = next.ibl.envIntensity;

    // 2. Hemisphere fill & Directional Sun + CSM shadow bias propagation
    if (this.hemiLight) {
      this.hemiLight.color.set(next.hemisphere.skyColor);
      this.hemiLight.groundColor.set(next.hemisphere.groundColor);
      this.hemiLight.intensity = next.hemisphere.intensity;
    }

    if (this.sunLight) {
      const sunDistance = Math.max(50, this.sunLightOffset.length() || 100);
      this.sunLightOffset.copy(sunDir).multiplyScalar(sunDistance);
      this.sunLight.color.set(next.sun.color);
      this.sunLight.intensity = next.sun.intensity;
      this.sunLight.shadow.bias = next.sun.shadowBias;
      this.sunLight.shadow.normalBias = next.sun.shadowNormalBias;

      if (this.csmShadowNode) {
        this.sunLight.position.copy(this.sunLight.target.position).add(this.sunLightOffset);
        this.sunLight.updateMatrixWorld();

        if (isEngineCsmShadowNode(this.csmShadowNode)) {
          this.csmShadowNode.setPcssEnabled(this.resolveEffectivePcssEnabled(next));
          if (next.sun.shadowLightSize !== undefined) {
            this.csmShadowNode.setLightSize(next.sun.shadowLightSize);
          } else {
            this.csmShadowNode.setLightSize(PCSS_DEFAULT_LIGHT_SIZE);
          }
          if (next.sun.shadowPcssMaxTexels !== undefined) {
            this.csmShadowNode.setMaxPenumbraTexels(next.sun.shadowPcssMaxTexels);
          } else {
            this.csmShadowNode.setMaxPenumbraTexels(PCSS_DEFAULT_MAX_PENUMBRA_TEXELS);
          }
        }

        const csmLights = (
          this.csmShadowNode as unknown as {
            lights?: Array<{
              shadow?: { bias: number; normalBias: number };
            }>;
          }
        ).lights;
        if (Array.isArray(csmLights)) {
          for (let i = 0; i < csmLights.length; i++) {
            const cascadeShadow = csmLights[i]?.shadow;
            if (cascadeShadow) {
              cascadeShadow.bias = next.sun.shadowBias * (i + 1);
              cascadeShadow.normalBias = next.sun.shadowNormalBias;
            }
          }
        }
        if (skyChanged) {
          this.csmShadowNode.updateFrustums();
        }
      } else {
        this.updateMobileSingleCascadeFrustum();
      }
    }

    // 3. Branchless analytical height fog (0 shader recompiles)
    if (this.atmosphereFog) {
      this.scene.fog = null;
      this.atmosphereFog.setFogParams({
        mode: next.fog.mode,
        color: next.fog.color,
        near: next.fog.near,
        far: next.fog.far,
        density: next.fog.density,
        baseHeight: next.fog.baseHeight,
        heightFalloff: next.fog.heightFalloff,
        inscatterColor: next.fog.inscatterColor,
        inscatterPower: next.fog.inscatterPower,
        maxOpacity: next.fog.maxOpacity,
        sunDir,
      });
    }

    // 3b. Pure-UBO SH9 Probes (0 shader recompiles, 0 texture samplers)
    if (this.sh9Probes) {
      const probesEnabled = next.probes?.enabled === true;
      const probesIntensity = probesEnabled ? (next.probes?.intensity ?? 0.35) : 0;
      this.sh9Probes.setIntensity(probesIntensity);
    }

    // 4. Canonical Post-Pipeline (or fallback renderer when ?noPost=1)
    if (this.postPipeline) {
      const eff = this.resolveEffectivePostOptions(next);
      let vramDirty = false;
      let passTopologyChanged = false;
      const modeChanged =
        this.postPipeline.getAaMode() !== eff.aaMode ||
        this.postPipeline.getBloomMode() !== eff.bloomMode;

      if (patch?.post?.gtao?.enabled !== undefined) {
        this.desiredGtaoEnabled = next.post.gtao.enabled;
      }

      if (modeChanged) {
        const keepSoftParticles = this.postPipeline.isSoftParticlesDepthRequested;
        this.postPipeline.dispose();
        this.activeLutUrl = undefined;
        this.postPipeline = this.createPostPipelineFromLook(next, keepSoftParticles);
        this.entityHistorySystem?.setEnabled(Boolean(this.postPipeline.isTaaEnabled));
        if (this.bootCurtainDropped && !this.disposed && !this.reconstructing) {
          this.postRebuildMissCount += 1;
        }
        vramDirty = true;
      } else {
        if (
          patch?.post?.gtao?.enabled !== undefined &&
          triggerAsyncGtaoToggle &&
          this.initialized
        ) {
          void this.setGtaoEnabled(next.post.gtao.enabled);
        }
        if (this.postPipeline.isSsaoEnabled !== eff.ssaoEnabled) {
          if (this.postPipeline.setSsaoEnabled(eff.ssaoEnabled)) {
            vramDirty = true;
          }
        }
        if (
          this.postPipeline.isSsaoEnabled &&
          (eff.ssaoRadius !== undefined ||
            eff.ssaoIntensity !== undefined ||
            eff.ssaoBias !== undefined)
        ) {
          this.postPipeline.setSsaoUniforms({
            radius: eff.ssaoRadius,
            intensity: eff.ssaoIntensity,
            bias: eff.ssaoBias,
          });
        }
        if (this.postPipeline.isContactShadowsEnabled !== eff.contactShadowsEnabled) {
          if (this.postPipeline.setContactShadowsEnabled(eff.contactShadowsEnabled)) {
            vramDirty = true;
          }
        }
        if (
          this.postPipeline.isContactShadowsEnabled &&
          (eff.contactShadowMaxDistance !== undefined ||
            eff.contactShadowThickness !== undefined ||
            eff.contactShadowIntensity !== undefined)
        ) {
          this.postPipeline.setContactShadowsUniforms({
            maxDistance: eff.contactShadowMaxDistance,
            thickness: eff.contactShadowThickness,
            intensity: eff.contactShadowIntensity,
          });
        }
        if (this.postPipeline.isGodraysEnabled !== eff.godraysEnabled) {
          if (this.postPipeline.setGodraysEnabled(eff.godraysEnabled)) {
            vramDirty = true;
            passTopologyChanged = true;
          }
        }
        if (eff.godraysEnabled || next.post.godrays !== undefined) {
          this.postPipeline.setGodraysUniforms({
            mode: eff.godraysMode,
            ...(next.post.godrays?.intensity !== undefined
              ? { intensity: next.post.godrays.intensity }
              : {}),
            ...(next.post.godrays?.maxDistance !== undefined
              ? { maxDistance: next.post.godrays.maxDistance }
              : {}),
            ...(next.post.godrays?.mieG !== undefined
              ? { mieG: next.post.godrays.mieG }
              : {}),
            ...(next.post.godrays?.fogDensity !== undefined
              ? { fogDensity: next.post.godrays.fogDensity }
              : {}),
          });
        }
        if (this.postPipeline.isLocalVolumetricEnabled !== eff.localVolumetricEnabled) {
          if (this.postPipeline.setLocalVolumetricEnabled(eff.localVolumetricEnabled)) {
            vramDirty = true;
            passTopologyChanged = true;
          }
        }
        if (eff.localVolumetricEnabled || next.post.localVolumetric !== undefined) {
          this.postPipeline.setLocalVolumetricUniforms({
            ...(next.post.localVolumetric?.intensity !== undefined
              ? { intensity: next.post.localVolumetric.intensity }
              : {}),
            ...(next.post.localVolumetric?.fogDensity !== undefined
              ? { fogDensity: next.post.localVolumetric.fogDensity }
              : {}),
            ...(next.post.localVolumetric?.maxDistance !== undefined
              ? { maxDistance: next.post.localVolumetric.maxDistance }
              : {}),
          });
        }
        if (this.postPipeline.isSsrEnabled !== eff.ssrEnabled) {
          if (this.postPipeline.setSsrEnabled(eff.ssrEnabled)) {
            vramDirty = true;
            passTopologyChanged = true;
          }
        }
        if (
          eff.ssrEnabled ||
          eff.ssrIntensity !== undefined ||
          eff.ssrMaxDistance !== undefined ||
          eff.ssrMaxRoughness !== undefined ||
          eff.ssrThickness !== undefined ||
          eff.ssrMaxSteps !== undefined
        ) {
          this.postPipeline.setSsrUniforms({
            ...(eff.ssrIntensity !== undefined ? { intensity: eff.ssrIntensity } : {}),
            ...(eff.ssrMaxDistance !== undefined ? { maxDistance: eff.ssrMaxDistance } : {}),
            ...(eff.ssrMaxRoughness !== undefined ? { maxRoughness: eff.ssrMaxRoughness } : {}),
            ...(eff.ssrThickness !== undefined ? { thickness: eff.ssrThickness } : {}),
            ...(eff.ssrMaxSteps !== undefined ? { maxSteps: eff.ssrMaxSteps } : {}),
          });
        }
        if (this.postPipeline.setGiEnabled(eff.giEnabled)) {
          vramDirty = true;
          passTopologyChanged = true;
        }
        if (
          eff.giEnabled ||
          eff.giIntensity !== undefined ||
          eff.giRadius !== undefined ||
          eff.giThickness !== undefined ||
          eff.giSlices !== undefined ||
          eff.giSteps !== undefined ||
          eff.giBackfaceLighting !== undefined ||
          eff.giMaxLuminance !== undefined ||
          eff.giTemporalAlpha !== undefined
        ) {
          this.postPipeline.setGiUniforms({
            ...(eff.giIntensity !== undefined ? { intensity: eff.giIntensity } : {}),
            ...(eff.giRadius !== undefined ? { radius: eff.giRadius } : {}),
            ...(eff.giThickness !== undefined ? { thickness: eff.giThickness } : {}),
            ...(eff.giSlices !== undefined ? { slices: eff.giSlices } : {}),
            ...(eff.giSteps !== undefined ? { steps: eff.giSteps } : {}),
            ...(eff.giBackfaceLighting !== undefined
              ? { backfaceLighting: eff.giBackfaceLighting }
              : {}),
            ...(eff.giMaxLuminance !== undefined ? { maxLuminance: eff.giMaxLuminance } : {}),
            ...(eff.giTemporalAlpha !== undefined ? { temporalAlpha: eff.giTemporalAlpha } : {}),
          });
        }
        if (
          this.postPipeline.isTaaEnabled &&
          (eff.taaRenderScale !== undefined ||
            eff.taaHistoryWeight !== undefined ||
            eff.taaMipBias !== undefined)
        ) {
          const prevScale = this.postPipeline.taaRenderScale;
          this.postPipeline.setTaaUniforms({
            ...(eff.taaRenderScale !== undefined ? { renderScale: eff.taaRenderScale } : {}),
            ...(eff.taaHistoryWeight !== undefined
              ? { historyWeight: eff.taaHistoryWeight }
              : {}),
            ...(eff.taaMipBias !== undefined ? { mipBias: eff.taaMipBias } : {}),
          });
          if (Math.abs(this.postPipeline.taaRenderScale - prevScale) > 1e-4) {
            vramDirty = true;
          }
        }
        if (this.entityHistorySystem) {
          const prevHistEnabled = this.entityHistorySystem.isEnabled;
          const nextHistEnabled = Boolean(this.postPipeline.isTaaEnabled);
          if (prevHistEnabled !== nextHistEnabled) {
            this.entityHistorySystem.setEnabled(nextHistEnabled);
            vramDirty = true;
          }
        }
        if (this.postPipeline.setRcasSharpness(eff.rcasSharpness)) {
          vramDirty = true;
        }
        if (passTopologyChanged && triggerAsyncGtaoToggle && this.initialized) {
          void this.warmupScenePipelinesAsync(true);
        }
      }

      if (vramDirty) {
        this.vfxSystem?.setSoftDepthNode(this.postPipeline.getOpaqueDepthTextureNode());
        this.updateResidentEngineVramTelemetry();
      }
      this.syncSh9SsilvbBalance(next);

      this.postPipeline.setToneMappingMode(next.post.toneMapping);
      this.postPipeline.setExposure(next.post.exposure);
      this.postPipeline.setWhiteBalance(
        next.post.whiteBalance[0],
        next.post.whiteBalance[1],
        next.post.whiteBalance[2],
      );
      this.postPipeline.setBloomParameters(
        next.post.bloom.enabled ? next.post.bloom.strength : 0,
        next.post.bloom.radius,
        next.post.bloom.threshold,
        next.post.bloom.smoothWidth,
      );
      this.postPipeline.setColorGrading({
        slope: next.post.grade.slope,
        offset: next.post.grade.offset,
        power: next.post.grade.power,
        saturation: next.post.grade.saturation,
        vignette: next.post.grade.vignette,
        vignetteSmoothness: next.post.grade.vignetteSmoothness,
        lutIntensity: next.post.grade.lutIntensity,
      });
      this.postPipeline.setGtaoUniforms({
        radius: next.post.gtao.radius,
        thickness: next.post.gtao.thickness,
        scale: next.post.gtao.scale,
      });

      const targetLutUrl = next.post.grade.lutUrl;
      if (!targetLutUrl) {
        this.pendingLutGeneration += 1;
        if (this.activeLutUrl !== undefined || this.postPipeline.isLutBound) {
          this.postPipeline.setLutTexture(null);
        }
        this.activeLutUrl = undefined;
      } else if (
        forceSkySync ||
        targetLutUrl !== this.activeLutUrl ||
        !this.postPipeline.isLutBound
      ) {
        const gen = ++this.pendingLutGeneration;
        const cached = this.lutCache.get(targetLutUrl);
        if (cached) {
          this.lutCache.delete(targetLutUrl);
          this.lutCache.set(targetLutUrl, cached);
          this.postPipeline.setLutTexture(
            cached.texture,
            cached.size,
            next.post.grade.lutIntensity,
          );
          this.activeLutUrl = targetLutUrl;
        } else {
          return this.loadAndBindLutUrl(
            targetLutUrl,
            gen,
            next.post.grade.lutIntensity,
          );
        }
      }
    } else {
      if (patch?.post?.gtao?.enabled !== undefined) {
        this.desiredGtaoEnabled = next.post.gtao.enabled;
      }
      this.renderer.toneMapping = LOOK_TONE_MAPPING_MAP[next.post.toneMapping];
      this.renderer.toneMappingExposure = next.post.exposure;
    }
    return null;
  }

  /** Adjusts hemisphere fill intensity (and optionally directional sun intensity) for scene calibration. */
  public setAmbientFill(hemisphereIntensity: number, sunIntensity?: number): void {
    if (this.hemiLight) {
      this.hemiLight.intensity = hemisphereIntensity;
    }
    if (sunIntensity !== undefined && this.sunLight) {
      this.sunLight.intensity = sunIntensity;
    }
  }

  /** Replaces the static `BatchedMesh` architecture with custom block specs. */
  public setStaticArchitecture(specs: readonly StaticBlockSpec[]): THREE.BatchedMesh {
    const batch = this.staticArchitecture.build(specs);
    this.scene.add(batch);
    return batch;
  }

  /** Builds static architecture directly from Wasm `StaticBoxColliderDesc` boxes (`?debug=collision` aware). */
  public setStaticArchitectureFromWasm(
    wasmMemory: WebAssembly.Memory,
    byteOffset: number,
    boxCount: number,
    strideFloats?: number,
    skipIndices?: ReadonlySet<number>,
  ): THREE.BatchedMesh {
    const batch = this.staticArchitecture.buildFromWasmBoxes(
      wasmMemory,
      byteOffset,
      boxCount,
      strideFloats,
      skipIndices,
    );
    this.scene.add(batch);
    if (this.collisionDebug.isVisible()) {
      this.collisionDebug.buildFromWasmBoxes(wasmMemory, byteOffset, boxCount, strideFloats);
    }
    return batch;
  }

  /** Configures per-cohort `castShadow` / `receiveShadow` overrides (e.g. `castShadow: false` on bullets). */
  public registerCohortShadowPolicy(
    meshId: number,
    policy: { readonly castShadow?: boolean; readonly receiveShadow?: boolean },
    materialId?: number,
  ): void {
    const mId = meshId >>> 0;
    const key =
      materialId === undefined ? packCohortKey(mId, 0xffff) : packCohortKey(mId, materialId);
    this.cohortShadowPolicy.set(key, policy);
    const applyToMap = (map: Map<number, CohortShellHandle[]>): void => {
      for (const pool of map.values()) {
        for (const shell of pool) {
          if (shell.meshId !== mId) continue;
          if (materialId !== undefined && shell.materialId !== (materialId >>> 0)) continue;
          if (policy.castShadow !== undefined) shell.mesh.castShadow = policy.castShadow;
          if (policy.receiveShadow !== undefined) shell.mesh.receiveShadow = policy.receiveShadow;
        }
      }
    };
    applyToMap(this.cohortShells);
    applyToMap(this.cohortLodShells);
    applyToMap(this.cohortIndirectShells);
  }

  /** Registers an animated GLTF / SkinnedMesh hierarchy + clips for the <=32 GPU hero pool. */
  public registerHeroArchetype(desc: HeroArchetypeDescriptor): void {
    this.heroSkinning.registerArchetype(desc);
  }

  /**
   * Registers an indexed VAT crowd mesh + `gerry.vat/1` binding for `(meshId, materialId)`.
   * Enforces S1 indexed-geometry invariant (`geometry.index !== null`) and configures shadow policy.
   */
  public registerVatCohort(
    meshId: number,
    materialId: number,
    geometry: THREE.BufferGeometry,
    materialSpec: PbrMaterialSpec,
    vat: VatMaterialBinding,
  ): void {
    validateIndexedVatGeometry(geometry);
    if (vat.clipTableHash !== undefined) {
      this.registeredVatHashes.set(meshId >>> 0, vat.clipTableHash >>> 0);
    }
    this.registerCohortGeometry(meshId, geometry);
    this.registerCohortMaterial(materialId, {
      ...materialSpec,
      vat,
    });
    if (
      materialSpec.castShadow !== undefined ||
      materialSpec.receiveShadow !== undefined
    ) {
      this.registerCohortShadowPolicy(
        meshId,
        {
          castShadow: materialSpec.castShadow,
          receiveShadow: materialSpec.receiveShadow,
        },
        materialId,
      );
    }
  }

  public setCollisionDebug(enabled: boolean, gcolBytes?: Uint8Array): void {
    this.suppressedDebugOverlays = null;
    if (gcolBytes) {
      this.collisionDebug.buildFromGcolBlob(gcolBytes);
    }
    this.collisionDebug.setVisible(enabled);
  }

  public setNavDebug(config: boolean | NavDebugLayerOptions): void {
    this.suppressedDebugOverlays = null;
    if (typeof config === 'boolean') {
      this.navDebug.setVisible(config);
      return;
    }
    this.navDebug.setLayerConfig(config);
  }

  private syncSh9SsilvbBalance(cfg: LookDevConfig | null): void {
    if (!this.sh9Probes) return;
    const ssilvbActive = Boolean(this.postPipeline?.isSsilvbEnabled);
    const balance = ssilvbActive
      ? (cfg?.probes?.ssilvbBalance ?? SH9_DEFAULT_SSILVB_BALANCE)
      : 1.0;
    this.sh9Probes.setSsilvbBalance(balance);
  }

  public async setGtaoEnabled(enabled: boolean): Promise<void> {
    this.desiredGtaoEnabled = enabled;
    if (!this.postPipeline) {
      return;
    }
    const changed = this.postPipeline.setGtaoEnabled(enabled);
    this.syncSh9SsilvbBalance(this.lookAppliedExplicitly ? this.lookConfig : null);
    if (!changed) {
      return;
    }
    this.vfxSystem?.setSoftDepthNode(this.postPipeline.getOpaqueDepthTextureNode());
    this.updateResidentEngineVramTelemetry();
    await this.warmupScenePipelinesAsync(true);
  }

  public setDebugDraw(enabled: boolean, categoryMask?: number): void {
    this.suppressedDebugOverlays = null;
    if (categoryMask !== undefined) {
      this.debugDraw.setCategoryMask(categoryMask);
    }
    this.debugDraw.setVisible(enabled);
  }

  /** Toggles HUD telemetry & crosshair visibility cleanly for multi-angle captures. */
  public setHudVisible(visible: boolean): void {
    this.desiredHudVisible = visible;
    if (this.hud) {
      this.hud.enabled = visible;
      this.hud.syncEnabledUniform();
    }
  }

  /** Toggles HUD and debug wireframe/nav overlays cleanly without mutating underlying debug data. */
  public setOverlaysVisible(opts: RendererOverlaysVisibility): void {
    if (opts.hud !== undefined) {
      this.setHudVisible(opts.hud);
    }
    if (opts.debug !== undefined) {
      if (opts.debug) {
        if (this.suppressedDebugOverlays !== null) {
          const saved = this.suppressedDebugOverlays;
          this.suppressedDebugOverlays = null;
          this.collisionDebug.setVisible(saved.collision);
          this.navDebug.setVisible(saved.nav);
          this.debugDraw.setVisible(saved.debugDraw);
        } else {
          this.collisionDebug.setVisible(true);
          this.navDebug.setVisible(true);
          this.debugDraw.setVisible(true);
        }
      } else {
        if (this.suppressedDebugOverlays === null) {
          this.suppressedDebugOverlays = {
            collision: this.collisionDebug.isVisible(),
            nav: this.navDebug.isVisible(),
            debugDraw: this.debugDraw.isVisible(),
          };
        }
        this.collisionDebug.setVisible(false);
        this.navDebug.setVisible(false);
        this.debugDraw.setVisible(false);
      }
    }
  }

  /**
   * Overrides the active camera pose (`pos` + either `[tx, ty, tz]` lookAt target or
   * `[qx, qy, qz, qw]` quaternion) for multi-angle visual inspection without fighting gameplay once cleared.
   */
  public setCameraPoseOverride(
    pos: readonly [number, number, number],
    targetOrQuat: readonly [number, number, number] | readonly [number, number, number, number],
  ): void {
    this.cameraOverridePos.set(pos[0], pos[1], pos[2]);
    if (targetOrQuat.length === 4) {
      this.cameraOverrideQuat.set(
        targetOrQuat[0],
        targetOrQuat[1],
        targetOrQuat[2],
        targetOrQuat[3],
      );
      if (this.cameraOverrideQuat.lengthSq() < 1e-8) {
        this.cameraOverrideQuat.identity();
      } else {
        this.cameraOverrideQuat.normalize();
      }
    } else {
      this.scratchLookTarget.set(targetOrQuat[0], targetOrQuat[1], targetOrQuat[2]);
      const dx = this.scratchLookTarget.x - this.cameraOverridePos.x;
      const dy = this.scratchLookTarget.y - this.cameraOverridePos.y;
      const dz = this.scratchLookTarget.z - this.cameraOverridePos.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq < 1e-10) {
        this.cameraOverrideQuat.identity();
      } else {
        const invDist = 1 / Math.sqrt(distSq);
        if (Math.abs(dy * invDist) > 0.999) {
          this.scratchLookUp.set(0, 0, 1);
        } else {
          this.scratchLookUp.set(0, 1, 0);
        }
        this.scratchLookMat.lookAt(
          this.cameraOverridePos,
          this.scratchLookTarget,
          this.scratchLookUp,
        );
        this.cameraOverrideQuat.setFromRotationMatrix(this.scratchLookMat);
      }
    }
    this.cameraPoseOverrideActive = true;
    this.applyCameraPoseOverride();
  }

  /** Clears any active camera pose override so normal gameplay/Wasm camera sync resumes cleanly. */
  public clearCameraPoseOverride(): void {
    this.cameraPoseOverrideActive = false;
  }

  public isCameraPoseOverrideActive(): boolean {
    return this.cameraPoseOverrideActive;
  }

  public getCameraOverridePose(): {
    readonly active: boolean;
    readonly position: [number, number, number];
    readonly quaternion: [number, number, number, number];
  } {
    return {
      active: this.cameraPoseOverrideActive,
      position: [
        this.cameraOverridePos.x,
        this.cameraOverridePos.y,
        this.cameraOverridePos.z,
      ],
      quaternion: [
        this.cameraOverrideQuat.x,
        this.cameraOverrideQuat.y,
        this.cameraOverrideQuat.z,
        this.cameraOverrideQuat.w,
      ],
    };
  }

  public getCameraProjectionMode(): CameraProjectionMode {
    return this.cameraProjectionMode;
  }

  public getOrthoHalfHeight(): number {
    return this.orthoHalfHeight;
  }

  public setCameraProjection(
    mode: CameraProjectionMode,
    options?: CameraProjectionOptions,
  ): void {
    this.cameraProjectionMode = mode;
    if (
      options?.orthoHalfHeight !== undefined &&
      Number.isFinite(options.orthoHalfHeight) &&
      options.orthoHalfHeight > 0
    ) {
      this.orthoHalfHeight = Math.max(0.5, options.orthoHalfHeight);
    }
    if (options?.fov !== undefined && Number.isFinite(options.fov) && options.fov > 1) {
      this.camera.fov = Math.min(175, Math.max(1, options.fov));
    }
    if (options?.near !== undefined && Number.isFinite(options.near) && options.near > 0) {
      this.camera.near = options.near;
    }
    if (
      options?.far !== undefined &&
      (options.far === Infinity || (Number.isFinite(options.far) && options.far > this.camera.near))
    ) {
      this.camera.far = options.far;
    }
    this.camera.aspect = Math.max(0.1, this.width / Math.max(1, this.height));
    this.camera.updateProjectionMatrix();
    this.csmShadowNode?.updateFrustums();
    if (!this.csmShadowNode) {
      this.updateMobileSingleCascadeFrustum();
    }
  }

  private recordGpuError(message: string): void {
    this.gpuErrorRing[this.gpuErrorRingCursor] = message;
    this.gpuErrorRingCursor = (this.gpuErrorRingCursor + 1) % GPU_ERROR_RING_CAPACITY;
    if (this.gpuErrorRingCount < GPU_ERROR_RING_CAPACITY) {
      this.gpuErrorRingCount += 1;
    }
  }

  public getRecentGpuErrors(): string[] {
    const out: string[] = [];
    const start =
      (this.gpuErrorRingCursor - this.gpuErrorRingCount + GPU_ERROR_RING_CAPACITY) %
      GPU_ERROR_RING_CAPACITY;
    for (let i = 0; i < this.gpuErrorRingCount; i++) {
      const msg = this.gpuErrorRing[(start + i) % GPU_ERROR_RING_CAPACITY];
      if (msg !== undefined) out.push(msg);
    }
    return out;
  }

  public async flushGpuWork(): Promise<void> {
    if (this.deviceLost) return;
    const backend = (
      this.renderer as unknown as {
        backend?: {
          device?: { queue?: { onSubmittedWorkDone?: () => Promise<void> } };
          gl?: WebGL2RenderingContext;
        };
      }
    ).backend;
    const onDone = backend?.device?.queue?.onSubmittedWorkDone;
    if (typeof onDone === 'function') {
      await onDone.call(backend!.device!.queue);
    } else if (backend?.gl && typeof backend.gl.finish === 'function') {
      backend.gl.finish();
    }
  }

  public getVisualDebugMode(): VisualDebugMode {
    return this.visualProofController?.currentMode ?? 'pbr';
  }

  public async setVisualDebugMode(
    mode: VisualDebugMode | null,
    options?: VisualDebugOptions,
  ): Promise<VisualProofCapabilityResult> {
    const targetMode: VisualDebugMode = mode ?? 'pbr';
    if (targetMode === 'pbr' && this.visualProofController === null) {
      this.visualProofMode = false;
      return {
        supported: true,
        mode: 'pbr',
        drawCallsAdded: 0,
      };
    }
    if (this.visualProofController === null) {
      const { VisualProofDebugController } = await import('./visual-proof-debug.js');
      const rendererRef = this;
      this.visualProofController = new VisualProofDebugController({
        scene: this.scene,
        camera: this.camera,
        quality: this.quality,
        backend: this.backendKind,
        get postPipeline() {
          return rendererRef.postPipeline;
        },
        getDynamicEntityColliderSnapshots: () => this.collectDynamicColliderSnapshots(),
        getStaticColliderMismatchSnapshots: () => this.collectStaticColliderMismatchSnapshots(),
        getLodCullSnapshots: () => this.collectLodCullSnapshots(),
        setAuxNavAiOverlays: (enabled) => {
          this.navDebug.setVisible(enabled);
          this.debugDraw.setVisible(enabled);
        },
      });
    }
    const result = this.visualProofController.setMode(targetMode, options);
    if (result.supported) {
      this.visualProofMode = targetMode !== 'pbr';
    }
    return result;
  }

  private collectDynamicColliderSnapshots(): VisualProofColliderEntityInput[] {
    const out: VisualProofColliderEntityInput[] = [];
    const instances = this.arenaSync.currentInstancesView;
    if (!instances) return out;
    const maxBuckets = Math.min(this.activeShellsPrevFrame.length, 32);
    const seenOffsets = new Set<number>();
    const maxSamples = 256;
    for (let i = 0; i < maxBuckets && out.length < maxSamples; i++) {
      const shell = this.activeShellsPrevFrame[i]!;
      const first = (shell.uFirstInstance as unknown as { value?: number }).value ?? 0;
      const count = shell.instancedGeometry.instanceCount;
      const geom = shell.instancedGeometry;
      if (!geom.boundingBox) geom.computeBoundingBox();
      const bb = geom.boundingBox;
      const hx = bb ? Math.max(0.1, (bb.max.x - bb.min.x) * 0.5) : 0.5;
      const hy = bb ? Math.max(0.1, (bb.max.y - bb.min.y) * 0.5) : 0.5;
      const hz = bb ? Math.max(0.1, (bb.max.z - bb.min.z) * 0.5) : 0.5;
      for (let k = 0; k < count && out.length < maxSamples; k++) {
        const idx = first + k;
        if (seenOffsets.has(idx)) continue;
        seenOffsets.add(idx);
        const f = idx * RENDER_INSTANCE_FLOATS;
        if (f + 7 >= instances.length) break;
        const scale = instances[f + 3] ?? 1;
        out.push({
          position: [instances[f] ?? 0, instances[f + 1] ?? 0, instances[f + 2] ?? 0],
          quat: [
            instances[f + 4] ?? 0,
            instances[f + 5] ?? 0,
            instances[f + 6] ?? 0,
            instances[f + 7] ?? 1,
          ],
          visualHalfExtents: [hx, hy, hz],
          colliderHalfExtents: [hx, hy, hz],
          scale,
          hasMismatchCode: Math.abs(scale - 1.0) > 0.25,
        });
      }
    }
    return out;
  }

  private collectStaticColliderMismatchSnapshots(): VisualProofColliderStaticInput[] {
    const out: VisualProofColliderStaticInput[] = [];
    const blocks = this.staticArchitecture.blocks;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      out.push({
        center: [b.position[0], b.position[1], b.position[2]],
        halfExtents: [b.halfExtents[0], b.halfExtents[1], b.halfExtents[2]],
        kind: 'matched',
      });
    }
    return out;
  }

  private collectLodCullSnapshots(): VisualProofLodSampleInput[] {
    const out: VisualProofLodSampleInput[] = [];
    const instances = this.arenaSync.currentInstancesView;
    if (!instances) return out;
    const camPos = this.camera.position;
    const maxSamples = 128;
    for (let i = 0; i < this.activeShellsPrevFrame.length && out.length < maxSamples; i++) {
      const shell = this.activeShellsPrevFrame[i]!;
      const first = (shell.uFirstInstance as unknown as { value?: number }).value ?? 0;
      const count = shell.instancedGeometry.instanceCount;
      for (let k = 0; k < count && out.length < maxSamples; k++) {
        const f = (first + k) * RENDER_INSTANCE_FLOATS;
        if (f + 3 >= instances.length) break;
        const px = instances[f] ?? 0;
        const py = instances[f + 1] ?? 0;
        const pz = instances[f + 2] ?? 0;
        const sc = Math.max(0.1, Math.abs(instances[f + 3] ?? 1));
        const dist = Math.hypot(px - camPos.x, py - camPos.y, pz - camPos.z);
        const tier = this.selectCohortLodLevel(shell.meshId, dist, sc) as 0 | 1 | 2;
        out.push({
          position: [px, py, pz],
          radius: sc * 0.5,
          lodTier: tier,
          culled: false,
        });
      }
    }
    return out;
  }

  public getSceneGraphSummary(): EngineSceneGraphSummary {
    const rootChildren: EngineSceneGraphNodeSummary[] = [];
    for (let i = 0; i < this.scene.children.length; i++) {
      const ch = this.scene.children[i]!;
      rootChildren.push({
        name: ch.name || ch.type,
        type: ch.type,
        visible: ch.visible,
        childCount: ch.children.length,
      });
    }
    const chunks =
      typeof this.staticWorld.getAllChunks === 'function'
        ? this.staticWorld.getAllChunks()
        : [];
    const staticWorldDrawCalls =
      typeof this.staticWorld.getTotalDrawCalls === 'function'
        ? this.staticWorld.getTotalDrawCalls()
        : chunks.reduce((acc, chunk) => acc + chunk.drawCallCount, 0);
    return {
      sceneName: this.scene.name || 'EngineScene',
      staticBlockCount: this.staticArchitecture.blocks.length,
      staticWorldChunkCount: chunks.length,
      staticWorldDrawCalls,
      activeCohortShellCount: this.activeShellsPrevFrame.length,
      activeLights: this.clusteredLighting?.currentActiveLightCount ?? 0,
      activeDecals: this.clusteredLighting?.currentActiveDecalCount ?? 0,
      rootChildren,
    };
  }

  public getActiveCohortShellBreakdown(): Array<{
    readonly meshId: number;
    readonly materialId: number;
    readonly firstInstance: number;
    readonly instanceCount: number;
    readonly isVatAnimated: boolean;
    readonly isIndirectEnabled: boolean;
  }> {
    return this.activeShellsPrevFrame.map((shell) => ({
      meshId: shell.meshId,
      materialId: shell.materialId,
      firstInstance: (shell.uFirstInstance as unknown as { value?: number }).value ?? 0,
      instanceCount: shell.instancedGeometry.instanceCount,
      isVatAnimated: shell.isVatAnimated,
      isIndirectEnabled: shell.isIndirectEnabled,
    }));
  }

  private applyCameraPoseOverride(): void {
    this.camera.position.copy(this.cameraOverridePos);
    this.camera.quaternion.copy(this.cameraOverrideQuat);
    this.camera.updateMatrixWorld(true);
  }

  /**
   * Projects a world-space AABB `[min, max]` against the active camera frustum, returning
   * frustum intersection and tight NDC bounds across all 8 corners.
   */
  public projectWorldAabb(
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ): ProjectWorldAabbResult {
    this.camera.updateWorldMatrix(true, false);
    this.camera.updateMatrixWorld(true);
    this.camera.updateProjectionMatrix();

    const minX = Math.min(min[0], max[0]);
    const minY = Math.min(min[1], max[1]);
    const minZ = Math.min(min[2], max[2]);
    const maxX = Math.max(min[0], max[0]);
    const maxY = Math.max(min[1], max[1]);
    const maxZ = Math.max(min[2], max[2]);

    this.scratchProjScreenMat.multiplyMatrices(
      this.camera.projectionMatrix,
      this.camera.matrixWorldInverse,
    );
    this.scratchFrustum.setFromProjectionMatrix(
      this.scratchProjScreenMat,
      this.camera.coordinateSystem,
      this.camera.reversedDepth,
    );
    this.scratchBox3.min.set(minX, minY, minZ);
    this.scratchBox3.max.set(maxX, maxY, maxZ);
    const inFrustum = this.scratchFrustum.intersectsBox(this.scratchBox3);

    const m = this.scratchProjScreenMat.elements;
    let ndcMinX = Infinity;
    let ndcMinY = Infinity;
    let ndcMinZ = Infinity;
    let ndcMaxX = -Infinity;
    let ndcMaxY = -Infinity;
    let ndcMaxZ = -Infinity;

    for (let i = 0; i < 8; i++) {
      const x = (i & 1) === 0 ? minX : maxX;
      const y = (i & 2) === 0 ? minY : maxY;
      const z = (i & 4) === 0 ? minZ : maxZ;

      const cx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
      const cy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
      const cz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
      const cw = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
      const denom = cw > 1e-6 ? cw : 1e-6;
      const nx = cx / denom;
      const ny = cy / denom;
      const nz = cz / denom;

      if (nx < ndcMinX) ndcMinX = nx;
      if (ny < ndcMinY) ndcMinY = ny;
      if (nz < ndcMinZ) ndcMinZ = nz;
      if (nx > ndcMaxX) ndcMaxX = nx;
      if (ny > ndcMaxY) ndcMaxY = ny;
      if (nz > ndcMaxZ) ndcMaxZ = nz;
    }

    return {
      inFrustum,
      ndcMin: [ndcMinX, ndcMinY, ndcMinZ],
      ndcMax: [ndcMaxX, ndcMaxY, ndcMaxZ],
    };
  }

  /**
   * Sets an active Wasm `PolishSnapshot.bucketLodTier` `Uint8Array` (`0..=2` or `>= 255` fallback)
   * so `renderFromWasm()` selects LOD tiers in O(1) without the 3-sample JS distance heuristic.
   */
  public setPolishBucketLodTiers(tiers: Uint8Array | null): void {
    this.polishBucketLodTiers = tiers;
  }

  /**
   * Applies adaptive governor presentation controls without recreating `EnginePostPipeline`
   * or mutating `aaMode`, `bloomMode`, `ssilvb`, `ssr`, or `godrays`.
   */
  public applyPolishGovernorControls(controls: PolishGovernorControls): void {
    if (this.disposed) return;

    if (controls.vfxBudgetScale !== undefined && Number.isFinite(controls.vfxBudgetScale)) {
      this.vfxSystem?.setBudgetScale(controls.vfxBudgetScale);
    }

    if (controls.lodBias !== undefined && Number.isFinite(controls.lodBias)) {
      this.governorLodBias = Math.max(0.5, Math.min(2.0, controls.lodBias));
    }

    if (controls.renderScale !== undefined && Number.isFinite(controls.renderScale)) {
      const clamped = Math.max(0.668, Math.min(1.0, controls.renderScale));
      const isTaau = this.postPipeline?.getAaMode() === 'taau';
      const currentScale = isTaau ? this.postPipeline!.taaRenderScale : this.governorRenderScale;

      if (Math.abs(clamped - currentScale) >= 0.02 - 1e-6) {
        const quantized = Math.max(0.668, Math.min(1.0, Math.round(clamped * 50) / 50));
        if (isTaau && this.postPipeline) {
          this.postPipeline.setTaaUniforms({ renderScale: quantized });
          this.governorRenderScale = this.postPipeline.taaRenderScale;
        } else {
          this.governorRenderScale = quantized;
          const nextPr = Math.max(0.25, this.basePixelRatio * quantized);
          this.pixelRatio = nextPr;
          if (this.initialized) {
            this.renderer.setPixelRatio(nextPr);
            this.renderer.setSize(this.width, this.height, false);
            this.postPipeline?.resize(
              Math.floor(this.width * nextPr),
              Math.floor(this.height * nextPr),
            );
          }
        }
        if (this.initialized) {
          this.updateResidentEngineVramTelemetry();
        }
      }
    }
  }

  public getPolishGovernorControls(): Required<PolishGovernorControls> {
    return {
      renderScale:
        this.postPipeline?.getAaMode() === 'taau'
          ? this.postPipeline.taaRenderScale
          : this.governorRenderScale,
      lodBias: this.governorLodBias,
      vfxBudgetScale: this.vfxSystem?.getBudgetScale() ?? 1.0,
    };
  }

  /**
   * Zero-GC per-frame draw split & GPU pass timing snapshot.
   */
  public getFrameStats(out?: EngineFrameStats): EngineFrameStats {
    const target = out ?? this.scratchFrameStats;
    const renderInfo = !this.hasRenderedFrame
      ? (
          this.renderer as unknown as {
            info?: { render?: { drawCalls?: number; triangles?: number } };
          }
        ).info?.render
      : undefined;
    target.directDrawCalls = this.hasRenderedFrame
      ? this.lastDirectDrawCalls
      : (renderInfo?.drawCalls ?? 0);
    target.indirectDrawCalls = this.hasRenderedFrame
      ? this.lastIndirectDrawCalls
      : (this.indirectCullerInstance?.currentActiveSlotCount ?? 0);
    target.totalDrawCalls = target.directDrawCalls + target.indirectDrawCalls;
    target.triangles = this.hasRenderedFrame
      ? this.lastTriangles
      : (renderInfo?.triangles ?? 0);
    target.gpuPassUs = this.lastGpuPassUs;
    target.gpuTimerSupported = this.gpuTimerSupported;
    return target;
  }

  /**
   * Returns per-frame render diagnostics (`info.render.drawCalls` — never cumulative `calls`).
   * Optionally writes into a pre-allocated `out` object for zero-GC polling.
   */
  public getRenderDiagnostics(
    out?: EngineRenderDiagnostics & { occludedInstances?: number },
  ): EngineRenderDiagnostics & { occludedInstances?: number } {
    const renderInfo = !this.hasRenderedFrame
      ? (
          this.renderer as unknown as {
            info?: { render?: { drawCalls?: number; triangles?: number } };
          }
        ).info?.render
      : undefined;
    const drawCalls = this.hasRenderedFrame
      ? this.lastDrawCalls
      : (renderInfo?.drawCalls ?? 0);
    const directDrawCalls = drawCalls;
    const indirectDrawCalls = this.hasRenderedFrame
      ? this.lastIndirectDrawCalls
      : (this.indirectCullerInstance?.currentActiveSlotCount ?? 0);
    const totalDrawCalls = directDrawCalls + indirectDrawCalls;
    const gpuPassUs = this.lastGpuPassUs;
    const triangles = this.hasRenderedFrame
      ? this.lastTriangles
      : (renderInfo?.triangles ?? 0);
    const staticWorldDrawCalls =
      typeof this.staticWorld.getTotalDrawCalls === 'function'
        ? this.staticWorld.getTotalDrawCalls()
        : this.staticWorld
            .getAllChunks()
            .reduce((acc, chunk) => acc + chunk.drawCallCount, 0);
    const activeLights = this.clusteredLighting?.currentActiveLightCount ?? 0;
    const activeDecals = this.clusteredLighting?.currentActiveDecalCount ?? 0;
    const vramTexturesBytes = this.streamer.vramUsedBytes;
    const shaderErrors = this.shaderErrorCount;

    const csmInitRan = Boolean(
      this.csmShadowNode &&
        ((this.csmShadowNode.lights?.length ?? 0) > 0 ||
          (isEngineCsmShadowNode(this.csmShadowNode) &&
            this.csmShadowNode.isPcssAttached)),
    );
    const pcssActive = Boolean(
      this.csmShadowNode &&
        isEngineCsmShadowNode(this.csmShadowNode) &&
        (csmInitRan
          ? this.csmShadowNode.isPcssEnabled
          : this.resolveEffectivePcssEnabled(
              this.lookAppliedExplicitly ? this.lookConfig : null,
            )),
    );
    const ssrActive = Boolean(this.postPipeline?.isSsrEnabled);
    const ssilvbActive = Boolean(this.postPipeline?.isSsilvbEnabled);
    const ssilvbVramBytes = this.postPipeline
      ? this.postPipeline.getSsilvbVramBytes(
          Math.max(1, Math.floor(this.width * this.pixelRatio)),
          Math.max(1, Math.floor(this.height * this.pixelRatio)),
        )
      : 0;
    const sh9EffectiveIntensity = this.sh9Probes ? this.sh9Probes.effectiveIntensity : 0;
    const hiZActive = Boolean(this.postPipeline?.isHiZEnabled);
    const aaModeResolved: LookAaMode = this.postPipeline
      ? this.postPipeline.getAaMode()
      : this.resolveEffectivePostOptions(this.lookAppliedExplicitly ? this.lookConfig : null)
          .aaMode;
    const taaRenderScale = this.postPipeline ? this.postPipeline.taaRenderScale : 1.0;
    const occludedInstances = this.indirectCullerInstance?.occludedInstances ?? 0;

    if (out) {
      const mutableOut = out as {
        drawCalls: number;
        triangles: number;
        staticWorldDrawCalls: number;
        activeLights: number;
        activeDecals: number;
        vramTexturesBytes: number;
        shaderErrors: number;
        pcssActive?: boolean;
        ssrActive?: boolean;
        ssilvbActive?: boolean;
        ssilvbVramBytes?: number;
        sh9EffectiveIntensity?: number;
        hiZActive?: boolean;
        aaModeResolved?: LookAaMode;
        taaRenderScale?: number;
        occludedInstances?: number;
        postRebuildMissCount?: number;
        isSoftwareRenderer?: boolean;
      };
      mutableOut.drawCalls = drawCalls;
      mutableOut.triangles = triangles;
      mutableOut.staticWorldDrawCalls = staticWorldDrawCalls;
      mutableOut.activeLights = activeLights;
      mutableOut.activeDecals = activeDecals;
      mutableOut.vramTexturesBytes = vramTexturesBytes;
      mutableOut.shaderErrors = shaderErrors;
      if (
        this.postPipeline !== null ||
        this.csmShadowNode !== null ||
        this.sunLight !== null ||
        'pcssActive' in mutableOut ||
        'ssrActive' in mutableOut ||
        'ssilvbActive' in mutableOut ||
        'ssilvbVramBytes' in mutableOut ||
        'sh9EffectiveIntensity' in mutableOut ||
        'hiZActive' in mutableOut ||
        'aaModeResolved' in mutableOut ||
        'taaRenderScale' in mutableOut ||
        'occludedInstances' in mutableOut ||
        'postRebuildMissCount' in mutableOut ||
        'isSoftwareRenderer' in mutableOut
      ) {
        mutableOut.pcssActive = pcssActive;
        mutableOut.ssrActive = ssrActive;
        mutableOut.ssilvbActive = ssilvbActive;
        mutableOut.ssilvbVramBytes = ssilvbVramBytes;
        mutableOut.sh9EffectiveIntensity = sh9EffectiveIntensity;
        mutableOut.hiZActive = hiZActive;
        mutableOut.aaModeResolved = aaModeResolved;
        mutableOut.taaRenderScale = taaRenderScale;
        mutableOut.occludedInstances = occludedInstances;
        mutableOut.postRebuildMissCount = this.postRebuildMissCount;
        mutableOut.isSoftwareRenderer = this.isSoftwareRenderer;
      }
      if ('directDrawCalls' in mutableOut) {
        (mutableOut as { directDrawCalls?: number }).directDrawCalls = directDrawCalls;
      }
      if ('indirectDrawCalls' in mutableOut) {
        (mutableOut as { indirectDrawCalls?: number }).indirectDrawCalls = indirectDrawCalls;
      }
      if ('totalDrawCalls' in mutableOut) {
        (mutableOut as { totalDrawCalls?: number }).totalDrawCalls = totalDrawCalls;
      }
      if ('gpuPassUs' in mutableOut) {
        (mutableOut as { gpuPassUs?: number }).gpuPassUs = gpuPassUs;
      }
      return mutableOut;
    }

    return {
      drawCalls,
      triangles,
      staticWorldDrawCalls,
      activeLights,
      activeDecals,
      vramTexturesBytes,
      shaderErrors,
      pcssActive,
      ssrActive,
      ssilvbActive,
      ssilvbVramBytes,
      sh9EffectiveIntensity,
      hiZActive,
      aaModeResolved,
      taaRenderScale,
      occludedInstances,
      directDrawCalls,
      indirectDrawCalls,
      totalDrawCalls,
      gpuPassUs,
      postRebuildMissCount: this.postRebuildMissCount,
      isSoftwareRenderer: this.isSoftwareRenderer,
    };
  }

  private evictCohortShellsMatching(predicate: (shell: CohortShellHandle) => boolean): void {
    const pruneMap = (map: Map<number, CohortShellHandle[]>): void => {
      for (const [key, pool] of map) {
        if (pool.length === 0 || !predicate(pool[0]!)) continue;
        for (const shell of pool) {
          this.scene.remove(shell.mesh);
          shell.instancedGeometry.dispose();
          shell.material.dispose();
          const prevIdx = this.activeShellsPrevFrame.indexOf(shell);
          if (prevIdx >= 0) {
            this.activeShellsPrevFrame.splice(prevIdx, 1);
          }
        }
        map.delete(key);
      }
    };
    pruneMap(this.cohortShells);
    pruneMap(this.cohortLodShells);
    pruneMap(this.cohortIndirectShells);
  }

  /** Registers or overrides a dynamic cohort geometry for `mesh_id`, invalidating cached shells. */
  public registerCohortGeometry(meshId: number, geometry: THREE.BufferGeometry): void {
    const id = meshId >>> 0;
    this.catalog.registerGeometry(id, geometry);
    this.evictCohortShellsMatching((shell) => shell.meshId === id);
  }

  /**
   * Registers a 3-tier `[LOD0, LOD1, LOD2]` geometry chain for cohort `meshId`.
   * Distances/solid-angles automatically select LOD0 (<28m), LOD1 (28-65m), or LOD2 (>=65m).
   * Extracts `simplifyScale` and `boundRadius` from cooked `extras.gerryLods` / `extras.gerryBounds`
   * with fallback to `boundingSphere.radius` on older GLBs.
   */
  public registerCohortMeshLods(
    meshId: number,
    lodGeoms: readonly THREE.BufferGeometry[],
    config?: CohortLodSelectionConfig,
  ): void {
    if (lodGeoms.length === 0) {
      throw new RangeError('registerCohortMeshLods requires at least 1 geometry (LOD0)');
    }
    const id = meshId >>> 0;
    const lod0 = lodGeoms[0]!;
    if (!lod0.boundingSphere) lod0.computeBoundingSphere();
    const rawSphereRadius =
      lod0.boundingSphere && Number.isFinite(lod0.boundingSphere.radius) && lod0.boundingSphere.radius > 0
        ? lod0.boundingSphere.radius
        : 1.0;

    const rawGerryLods = lod0.userData?.gerryLods as CookedMeshLodDescriptor[] | undefined;
    const sortedLods = Array.isArray(rawGerryLods)
      ? [...rawGerryLods].sort((a, b) => a.lodIndex - b.lodIndex)
      : null;
    const rawGerryBounds = lod0.userData?.gerryBounds as
      | Partial<CookedMeshBoundsDescriptor>
      | undefined;

    const posFinite = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

    const boundRadius =
      posFinite(config?.boundRadius) ??
      posFinite(sortedLods?.[0]?.boundRadius) ??
      posFinite(rawGerryBounds?.boundRadius) ??
      rawSphereRadius;
    const simplifyScale =
      posFinite(config?.simplifyScale) ??
      posFinite(sortedLods?.[1]?.simplifyScale) ??
      posFinite(sortedLods?.[0]?.simplifyScale) ??
      posFinite(rawGerryBounds?.simplifyScale) ??
      rawSphereRadius;
    const lod1Error =
      posFinite(config?.lod1Error) ?? posFinite(sortedLods?.[1]?.maxError) ?? 0;
    const lod2Error =
      posFinite(config?.lod2Error) ?? posFinite(sortedLods?.[2]?.maxError) ?? 0;
    const subpixelMinPx =
      typeof config?.subpixelMinPx === 'number' && Number.isFinite(config.subpixelMinPx)
        ? Math.max(0, config.subpixelMinPx)
        : 1.5;
    const maxDistance =
      typeof config?.maxDistance === 'number' && Number.isFinite(config.maxDistance)
        ? Math.max(0, config.maxDistance)
        : 0;

    const boundingRadius = Math.max(0.25, boundRadius);

    this.cohortLodRegistry.set(id, {
      geometries: [...lodGeoms],
      lod1Distance: config?.lod1Distance ?? 28,
      lod2Distance: config?.lod2Distance ?? 65,
      minSolidAngleLod0: config?.minSolidAngleLod0,
      minSolidAngleLod1: config?.minSolidAngleLod1,
      boundingRadius,
      simplifyScale,
      lod1Error,
      lod2Error,
      subpixelMinPx,
      maxDistance,
    });
    this.cohortLodSpecsDirty = true;
    this.registerCohortGeometry(id, lod0);
  }

  /**
   * Exposes registered cohort `PolishBucketLodSpec` parameters (`boundRadius`, `simplifyScale`,
   * `lod1Error`, `lod2Error`, `subpixelMinPx`, `maxDistance`) for runtime sync to Wasm.
   */
  public getCohortLodSpecs(): readonly CohortLodSpecSnapshot[] {
    if (this.cohortLodSpecsDirty) {
      const next: CohortLodSpecSnapshot[] = [];
      for (const [meshId, entry] of this.cohortLodRegistry) {
        next.push({
          meshId,
          boundRadius: entry.boundingRadius,
          simplifyScale: entry.simplifyScale,
          lod1Error: entry.lod1Error,
          lod2Error: entry.lod2Error,
          subpixelMinPx: entry.subpixelMinPx,
          maxDistance: entry.maxDistance,
        });
      }
      this.cachedCohortLodSpecs = next;
      this.cohortLodSpecsDirty = false;
    }
    return this.cachedCohortLodSpecs;
  }

  /** Evaluates which LOD tier (`0`, `1`, or `2`) should render for `meshId` at distance `distanceToCamera`. */
  public selectCohortLodLevel(
    meshId: number,
    distanceToCamera: number,
    scale = 1,
  ): number {
    const entry = this.cohortLodRegistry.get(meshId >>> 0);
    if (!entry || entry.geometries.length <= 1) return 0;

    const safeDist = Math.max(0.01, distanceToCamera);
    const maxTier = Math.min(2, entry.geometries.length - 1);
    const solidAngle = (entry.boundingRadius * Math.max(0.05, scale)) / safeDist;

    if (
      maxTier >= 2 &&
      (safeDist >= entry.lod2Distance ||
        (entry.minSolidAngleLod1 !== undefined && solidAngle < entry.minSolidAngleLod1))
    ) {
      return 2;
    }
    if (
      safeDist >= entry.lod1Distance ||
      (entry.minSolidAngleLod0 !== undefined && solidAngle < entry.minSolidAngleLod0)
    ) {
      return 1;
    }
    return 0;
  }

  /** Adds a static world batched chunk built from a cooked `.glb` (`GLTF`) or `THREE.Object3D`. */
  public addStaticWorldChunk(
    source: THREE.Object3D | GLTF,
    options?: StaticWorldChunkOptions,
  ): StaticWorldChunkHandle {
    const handle = this.staticWorld.buildChunk(source, {
      ...options,
      isWebGPU: options?.isWebGPU ?? (this.backendKind === 'webgpu'),
      quality: options?.quality ?? this.quality,
      clusteredLighting:
        options?.clusteredLighting !== undefined
          ? options.clusteredLighting
          : this.clusteredLighting,
    });
    this.scene.add(handle.group);
    return handle;
  }

  /** Loads and batches a cooked multi-material static world `.glb` chunk via `AssetStreamer`. */
  public async loadStaticWorldChunk(
    url: string,
    options?: StaticWorldChunkOptions,
  ): Promise<StaticWorldChunkHandle> {
    const gltf = await this.streamer.loadGltf(url);
    const handle = this.addStaticWorldChunk(gltf, options);
    this.streamer.trackMaterialSlots(handle.group);
    return handle;
  }

  /** Registers or overrides a dynamic cohort PBR material spec for `material_id`, invalidating cached shells. */
  public registerCohortMaterial(materialId: number, spec: PbrMaterialSpec): void {
    const id = materialId >>> 0;
    this.catalog.registerMaterialSpec(id, spec);
    this.evictCohortShellsMatching((shell) => shell.materialId === id);
  }

  private getCohortBaseGeometry(meshId: number, lodTier = 0): THREE.BufferGeometry {
    const clampedLod = Math.max(0, Math.min(2, lodTier));
    if (clampedLod === 0) {
      return this.catalog.getOrSynthesizeGeometry(meshId);
    }
    const lodEntry = this.cohortLodRegistry.get(meshId >>> 0);
    return (
      lodEntry?.geometries[Math.min(clampedLod, lodEntry.geometries.length - 1)] ??
      this.catalog.getOrSynthesizeGeometry(meshId)
    );
  }

  private hasCohortShell(
    meshId: number,
    materialId: number,
    slotIndex = 0,
    lodTier = 0,
    useIndirect = false,
  ): boolean {
    const clampedLod = Math.max(0, Math.min(2, lodTier));
    const indirectBinding =
      useIndirect && this.indirectCullerInstance?.isSupported
        ? this.indirectCullerInstance.binding
        : null;
    if (indirectBinding) {
      const indirectMapKey = (((packCohortKey(meshId, materialId) >>> 0) * 4 + clampedLod) >>> 0);
      return Boolean(this.cohortIndirectShells.get(indirectMapKey)?.[slotIndex]);
    }
    if (clampedLod === 0) {
      return Boolean(this.cohortShells.get(packCohortKey(meshId, materialId))?.[slotIndex]);
    }
    const lodMapKey = (((packCohortKey(meshId, materialId) >>> 0) * 4 + clampedLod) >>> 0);
    return Boolean(this.cohortLodShells.get(lodMapKey)?.[slotIndex]);
  }

  private getOrCreateCohortShell(
    meshId: number,
    materialId: number,
    slotIndex = 0,
    lodTier = 0,
    useIndirect = false,
  ): CohortShellHandle {
    const clampedLod = Math.max(0, Math.min(2, lodTier));
    const indirectBinding =
      useIndirect && this.indirectCullerInstance?.isSupported
        ? this.indirectCullerInstance.binding
        : null;

    if (indirectBinding) {
      const indirectMapKey = (((packCohortKey(meshId, materialId) >>> 0) * 4 + clampedLod) >>> 0);
      let indPool = this.cohortIndirectShells.get(indirectMapKey);
      if (!indPool) {
        indPool = [];
        this.cohortIndirectShells.set(indirectMapKey, indPool);
      }
      const existingInd = indPool[slotIndex];
      if (existingInd) return existingInd;
      return this.allocateCohortShellIntoPool(
        indPool,
        meshId,
        materialId,
        slotIndex,
        this.getCohortBaseGeometry(meshId, clampedLod),
        indirectBinding,
      );
    }

    if (clampedLod === 0) {
      const key = packCohortKey(meshId, materialId);
      let pool = this.cohortShells.get(key);
      if (!pool) {
        pool = [];
        this.cohortShells.set(key, pool);
      }
      const existing = pool[slotIndex];
      if (existing) return existing;

      return this.allocateCohortShellIntoPool(
        pool,
        meshId,
        materialId,
        slotIndex,
        this.catalog.getOrSynthesizeGeometry(meshId),
      );
    }

    const lodMapKey = (((packCohortKey(meshId, materialId) >>> 0) * 4 + clampedLod) >>> 0);
    let lodPool = this.cohortLodShells.get(lodMapKey);
    if (!lodPool) {
      lodPool = [];
      this.cohortLodShells.set(lodMapKey, lodPool);
    }
    const existingLod = lodPool[slotIndex];
    if (existingLod) return existingLod;

    return this.allocateCohortShellIntoPool(
      lodPool,
      meshId,
      materialId,
      slotIndex,
      this.getCohortBaseGeometry(meshId, clampedLod),
    );
  }

  private allocateCohortShellIntoPool(
    pool: CohortShellHandle[],
    meshId: number,
    materialId: number,
    slotIndex: number,
    baseGeom: THREE.BufferGeometry,
    indirectBinding: CohortIndirectBinding | null = null,
  ): CohortShellHandle {
    if (!this.storageResources) {
      throw new Error('EngineRenderer.init() must complete before creating cohort shells');
    }
    if (
      this.storageResources.isWebGPU &&
      this.storageResources.ssboAttr &&
      this.storageResources.ssboAttr.array.byteLength <
        RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES
    ) {
      throw new Error(
        'WebGPU instance SSBO must be bound to full Wasm render arena via WasmRenderArenaSync.sync() before creating cohort shells',
      );
    }

    const matSpec = this.catalog.getOrSynthesizeMaterialSpec(materialId);
    const exactPolicy = this.cohortShadowPolicy.get(packCohortKey(meshId, materialId));
    const meshPolicy = this.cohortShadowPolicy.get(packCohortKey(meshId, 0xffff));
    const castShadow =
      exactPolicy?.castShadow ?? meshPolicy?.castShadow ?? matSpec.castShadow ?? true;
    const receiveShadow =
      exactPolicy?.receiveShadow ?? meshPolicy?.receiveShadow ?? matSpec.receiveShadow ?? true;
    const shell = createCohortShell(
      meshId,
      materialId,
      baseGeom,
      this.visualProofMode ? { ...matSpec, visualProofMode: true } : matSpec,
      this.storageResources,
      castShadow,
      receiveShadow,
      this.animStorageResources,
      this.clusteredLighting,
      indirectBinding,
      this.quality,
      this.sh9Probes,
      undefined,
      this.entityHistorySystem,
    );
    pool[slotIndex] = shell;
    this.scene.add(shell.mesh);
    if (this.bootCurtainDropped) {
      this.runtimeDrawMissCount += 1;
      this.runtimeCompileStageListener?.(POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS, 1);
    }
    return shell;
  }

  /**
   * Executes one complete zero-GC render frame directly from `gerry-sim.wasm` linear memory:
   * 1. Detachment-safe Wasm arena sync + partial `queue.writeBuffer` / `gl.texSubImage2D` upload
   * 2. Optional camera pose synchronization from `RenderFrameHeader`
   * 3. O(activeBuckets) `THREE.InstancedBufferGeometry.instanceCount` & `uFirstInstance` dispatch
   * 4. Optional v0.2 VAT anim stream (`RenderAnimHeader`) & `HeroSkinningManager` (`RenderHeroTable`)
   * 5. `RenderPipeline` HDR -> Bloom -> AgX -> FXAA pass (or direct render)
   * 6. Optional zero-GC Tier-2 bitmap telemetry & crosshair HUD pass
   */
  public renderFromWasm(
    wasmMemory: WebAssembly.Memory,
    headerByteOffset: number,
    options?: {
      syncCamera?: boolean;
      telemetry?: HudTelemetrySnapshot;
      animHeaderByteOffset?: number;
      navInfoByteOffset?: number;
      navLayerByteOffset?: number;
      navSlot?: number;
      navLayer?: number;
      debugDrawByteOffset?: number;
      debugCategoryMask?: number;
      metaSource?: RenderEntityMetaSource | null;
      polishBucketLodTiers?: Uint8Array | null;
    },
  ): WasmRenderSyncResult {
    if (!this.initialized || !this.storageResources) {
      throw new Error('EngineRenderer.init() must be awaited before renderFromWasm()');
    }
    if (this.deviceLost) {
      return this.deviceLostSyncResult;
    }

    const taaActive = Boolean(this.postPipeline?.isTaaEnabled);
    if (this.entityHistorySystem && this.entityHistorySystem.isEnabled !== taaActive) {
      this.entityHistorySystem.setEnabled(taaActive);
    }

    const syncRes = this.arenaSync.sync(wasmMemory, headerByteOffset, {
      isWebGPU: this.storageResources.isWebGPU,
      renderer: this.renderer,
      ssboAttr: this.storageResources.ssboAttr,
      webglDataTex: this.storageResources.webglDataTex,
      taaActive,
      metaSsboAttr: this.entityHistorySystem?.entityMetaAttr ?? null,
      metaSource: options?.metaSource ?? this.entityMetaSource,
    });

    let animFirstInstance = 0;
    let animInstanceCount = 0;
    if (
      options?.animHeaderByteOffset !== undefined &&
      options.animHeaderByteOffset !== 0 &&
      this.animStorageResources
    ) {
      const animRes = this.arenaSync.syncAnim(wasmMemory, options.animHeaderByteOffset, {
        isWebGPU: this.animStorageResources.isWebGPU,
        renderer: this.renderer,
        animSsboAttr: this.animStorageResources.ssboAttr,
        animWebglDataTex: this.animStorageResources.webglDataTex,
      });

      if (this.registeredVatHashes.size > 0) {
        const wasmHash = animRes.clipTableHash >>> 0;
        const isUnsetSentinel = wasmHash === 0 || wasmHash === 0x811c9dc5;
        for (const [vatMeshId, expectedHash] of this.registeredVatHashes) {
          if (wasmHash !== expectedHash) {
            const msg = `VAT clipTableHash mismatch on meshId=${vatMeshId}: Wasm=${wasmHash}, expected=${expectedHash}`;
            if (!isUnsetSentinel || this.options.strictVatClipHash === true) {
              this.recordGpuError(`[${this.backendKind}:VatClipTableMismatch] ${msg}`);
              this.options.onError?.({
                api: this.backendKind,
                type: 'VatClipTableMismatch',
                message: msg,
              });
              throw new Error(msg);
            }
            if (!this.warnedUnsetVatHash) {
              this.warnedUnsetVatHash = true;
              console.warn(`[EngineRenderer] ${msg} (strictVatClipHash=false, continuing)`);
            }
          }
        }
      }

      animFirstInstance = animRes.animFirstInstance;
      animInstanceCount = animRes.animInstanceCount;
      this.heroSkinning.syncFromArena(this.arenaSync, animRes.heroCount);
      if (
        animRes.heroCount > 0 &&
        this.heroSkinning.getBoneTexturesVramBytes() !== this.lastTrackedHeroBoneBytes
      ) {
        this.updateResidentEngineVramTelemetry();
      }
    }

    updateLodFadeFrameSeedUniform(this.uLodFadeFrameSeed, syncRes.frameIndex, taaActive);
    const historyValid =
      syncRes.frameIndex > 0 &&
      (this.entityHistoryPrevFrame < 0 || syncRes.frameIndex > this.entityHistoryPrevFrame);
    this.entityHistoryPrevFrame = syncRes.frameIndex;
    this.entityHistorySystem?.prepareFrame(syncRes.frameIndex, historyValid);
    this.lastVisibleInstanceCount = Math.min(syncRes.visibleInstanceCount, RENDER_MAX_INSTANCES);
    this.lastFrameIndex = syncRes.frameIndex;
    this.lastAnimFirstInstance = animFirstInstance;
    this.lastAnimInstanceCount = animInstanceCount;
    this.streamer.advanceFrame(syncRes.frameIndex);

    if (
      this.navDebug.isVisible() &&
      options?.navInfoByteOffset !== undefined &&
      options.navInfoByteOffset !== 0 &&
      options?.navLayerByteOffset !== undefined &&
      options.navLayerByteOffset !== 0
    ) {
      if (options.navSlot !== undefined || options.navLayer !== undefined) {
        this.navDebug.setLayerConfig({
          slot: options.navSlot,
          layer: options.navLayer,
        });
      }
      this.navDebug.updateFromWasm(
        wasmMemory,
        options.navInfoByteOffset,
        options.navLayerByteOffset,
      );
    }

    if (
      this.debugDraw.isVisible() &&
      options?.debugDrawByteOffset !== undefined &&
      options.debugDrawByteOffset !== 0
    ) {
      this.debugDraw.updateFromWasm(
        wasmMemory,
        options.debugDrawByteOffset,
        options.debugCategoryMask,
        this.dim,
      );
    }

    if (options?.syncCamera ?? true) {
      const savedFar = this.camera.far;
      const projectionChanged = this.arenaSync.applyCameraFromHeader(this.camera);
      if (this.cameraPoseOverrideActive) {
        if (this.cameraProjectionMode === 'orthographic') {
          this.camera.far = savedFar;
          this.camera.updateProjectionMatrix();
        }
        this.applyCameraPoseOverride();
      } else if (this.cameraProjectionMode === 'orthographic') {
        this.camera.far = savedFar;
        this.camera.updateProjectionMatrix();
      }
      if (projectionChanged) {
        this.csmShadowNode?.updateFrustums();
      }
      if (!this.csmShadowNode) {
        this.updateMobileSingleCascadeFrustum();
      }
    } else if (this.cameraPoseOverrideActive) {
      this.applyCameraPoseOverride();
    }

    // Hide only shells that were active on the previous frame in O(B_prev)
    for (let i = 0; i < this.activeShellsPrevFrame.length; i++) {
      const prev = this.activeShellsPrevFrame[i]!;
      prev.instancedGeometry.instanceCount = 0;
      prev.mesh.visible = false;
    }
    this.activeShellsPrevFrame.length = 0;
    this.bucketCursorByKey.clear();
    this.indirectCullerInstance?.beginFrame();

    // Bind active buckets in O(B_curr) with bounds clamping, 3-tier LOD selection, and duplicate safety
    const maxVisible = Math.min(syncRes.visibleInstanceCount, RENDER_MAX_INSTANCES);
    const bucketCount = syncRes.activeBucketCount;
    const instancesView = this.arenaSync.currentInstancesView;
    const camX = this.camera.position.x;
    const camY = this.camera.position.y;
    const camZ = this.camera.position.z;
    const enableIndirectOpt = this.options.enableIndirectCulling;
    const canIndirect =
      this.storageResources.isWebGPU &&
      this.indirectCullerInstance !== null &&
      this.indirectCullerInstance.isSupported &&
      enableIndirectOpt !== false;

    const activeLodTiers =
      options?.polishBucketLodTiers !== undefined
        ? options.polishBucketLodTiers
        : this.polishBucketLodTiers;

    for (let b = 0; b < bucketCount; b++) {
      const cmd = this.arenaSync.readBucket(b, this.scratchBucket);
      if (cmd.instanceCount === 0 || cmd.firstInstance >= maxVisible) continue;
      const clampedCount = Math.min(cmd.instanceCount, maxVisible - cmd.firstInstance);
      if (clampedCount <= 0) continue;

      let lodTier = 0;
      const wasmTier =
        activeLodTiers !== null && b < activeLodTiers.length ? activeLodTiers[b]! : 255;
      if (wasmTier <= 2) {
        lodTier = wasmTier;
      } else if (
        cmd.lodTier !== undefined &&
        cmd.lodTier > 0 &&
        cmd.lodTier <= 2 &&
        this.cohortLodRegistry.has(cmd.meshId >>> 0)
      ) {
        lodTier = cmd.lodTier;
      } else if (this.cohortLodRegistry.has(cmd.meshId >>> 0) && instancesView) {
        const lastIdx = cmd.firstInstance + clampedCount - 1;
        const midIdx = cmd.firstInstance + (clampedCount >>> 1);
        let minDist = Infinity;
        let maxScale = 0.05;
        for (let s = 0; s < 3; s++) {
          const sampleIdx = s === 0 ? cmd.firstInstance : s === 1 ? midIdx : lastIdx;
          const baseFloat = sampleIdx * RENDER_INSTANCE_FLOATS;
          const dx = (instancesView[baseFloat] ?? 0) - camX;
          const dy = (instancesView[baseFloat + 1] ?? 0) - camY;
          const dz = (instancesView[baseFloat + 2] ?? 0) - camZ;
          const dist = Math.hypot(dx, dy, dz);
          const sc = instancesView[baseFloat + 3] ?? 1;
          if (dist < minDist) minDist = dist;
          if (sc > maxScale) maxScale = sc;
          if (clampedCount <= 1 || (s === 1 && clampedCount <= 2)) break;
        }
        lodTier = this.selectCohortLodLevel(
          cmd.meshId,
          minDist,
          maxScale * this.governorLodBias,
        );
      }

      const baseGeom = this.getCohortBaseGeometry(cmd.meshId, lodTier);
      let wantIndirect = false;
      if (canIndirect) {
        const minInst =
          this.options.indirectCullingMinInstances ??
          (enableIndirectOpt === true ? 1 : 64);
        wantIndirect =
          (baseGeom.index !== null || enableIndirectOpt === true) &&
          clampedCount >= minInst;
      }

      const lodKey =
        ((((packCohortKey(cmd.meshId, cmd.materialId) >>> 0) * 4 + lodTier) * 2 +
          (wantIndirect ? 1 : 0)) >>>
          0);
      const slotIndex = this.bucketCursorByKey.get(lodKey) ?? 0;
      this.bucketCursorByKey.set(lodKey, slotIndex + 1);

      let shell = this.getOrCreateCohortShell(
        cmd.meshId,
        cmd.materialId,
        slotIndex,
        lodTier,
        wantIndirect,
      );

      if (wantIndirect && this.indirectCullerInstance) {
        if (!baseGeom.boundingSphere) baseGeom.computeBoundingSphere();
        const boundR = Math.max(0.25, baseGeom.boundingSphere?.radius ?? 1.0);
        const enqueued = this.indirectCullerInstance.enqueueSlot(
          shell,
          cmd.firstInstance,
          clampedCount,
          boundR,
        );
        if (!enqueued) {
          const directKey = (((packCohortKey(cmd.meshId, cmd.materialId) >>> 0) * 4 + lodTier) * 2) >>> 0;
          const directSlot = this.bucketCursorByKey.get(directKey) ?? 0;
          this.bucketCursorByKey.set(directKey, directSlot + 1);
          shell = this.getOrCreateCohortShell(
            cmd.meshId,
            cmd.materialId,
            directSlot,
            lodTier,
            false,
          );
        }
      }

      shell.uFirstInstance.value = cmd.firstInstance;
      if (shell.uAnimFirst) {
        shell.uAnimFirst.value = animFirstInstance;
      }
      shell.instancedGeometry.instanceCount = clampedCount;
      shell.mesh.visible = true;
      this.activeShellsPrevFrame.push(shell);
    }

    if (this.visualProofController && this.visualProofController.currentMode !== 'pbr') {
      this.visualProofController.refreshDynamicOverlay();
    }

    const enqueuedIndirectInstances =
      this.indirectCullerInstance?.currentTotalInputInstances ?? 0;
    this.lastEnqueuedIndirectInstances = enqueuedIndirectInstances;
    this.lastIndirectActiveSlots = this.bucketCursorByKey.size;
    if (
      this.postPipeline?.setHiZDemand({
        enableHiZOcclusion: this.options.enableHiZOcclusion ?? 'auto',
        hiZMinInstances: this.options.hiZMinInstances ?? HIZ_DEFAULT_MIN_INSTANCES,
        activeIndirectInstances: enqueuedIndirectInstances,
      })
    ) {
      this.vfxSystem?.setSoftDepthNode(this.postPipeline.getOpaqueDepthTextureNode());
      this.updateResidentEngineVramTelemetry();
    }

    this.renderCurrentScene(options?.telemetry);
    return syncRes;
  }

  private syncVolumetricLocalLightsToPostPipeline(): void {
    if (!this.postPipeline || !this.clusteredLighting) return;
    const clInternal = this.clusteredLighting as unknown as {
      activeLightSlice?: ReadonlyArray<{
        readonly wx: number;
        readonly wy: number;
        readonly wz: number;
        readonly radius: number;
        readonly r: number;
        readonly g: number;
        readonly b: number;
      }>;
      submittedLights?: readonly DynamicLightDesc[];
    };

    let outCount = 0;
    const activeSlice = clInternal.activeLightSlice;
    if (Array.isArray(activeSlice)) {
      const len = Math.min(activeSlice.length, this.volumetricLightPool.length);
      for (let i = 0; i < len; i++) {
        const s = activeSlice[i]!;
        const peak = Math.max(s.r, s.g, s.b);
        if (s.radius <= 1e-4 || peak <= 1e-5) continue;
        const slot = this.volumetricLightPool[outCount]!;
        slot.position[0] = s.wx;
        slot.position[1] = s.wy;
        slot.position[2] = s.wz;
        const invPeak = 1 / peak;
        slot.color[0] = s.r * invPeak;
        slot.color[1] = s.g * invPeak;
        slot.color[2] = s.b * invPeak;
        slot.intensity = peak;
        slot.radius = s.radius;
        this.volumetricLightScratch[outCount] = slot;
        outCount += 1;
      }
    } else if (Array.isArray(clInternal.submittedLights)) {
      const lights = clInternal.submittedLights;
      const len = Math.min(lights.length, this.volumetricLightPool.length);
      for (let i = 0; i < len; i++) {
        const l = lights[i]!;
        if (l.radius <= 1e-4 || l.intensity <= 1e-5) continue;
        const slot = this.volumetricLightPool[outCount]!;
        slot.position[0] = l.position[0];
        slot.position[1] = l.position[1];
        slot.position[2] = l.position[2];
        if (typeof l.color === 'number') {
          slot.color[0] = ((l.color >> 16) & 0xff) / 255;
          slot.color[1] = ((l.color >> 8) & 0xff) / 255;
          slot.color[2] = (l.color & 0xff) / 255;
        } else {
          slot.color[0] = l.color[0];
          slot.color[1] = l.color[1];
          slot.color[2] = l.color[2];
        }
        slot.intensity = l.intensity;
        slot.radius = l.radius;
        this.volumetricLightScratch[outCount] = slot;
        outCount += 1;
      }
    }

    this.volumetricLightScratch.length = outCount;
    this.postPipeline.setLocalVolumetricLights(
      this.volumetricLightScratch,
      this.camera.position,
    );
  }

  /** Renders the currently configured scene + clustered pass + shadow atlas + indirect culling + post-pipeline + optional HUD snapshot. */
  public renderCurrentScene(telemetry?: HudTelemetrySnapshot): void {
    if (this.deviceLost) return;
    this.ensureWebGpuArenaSsbosReady();

    let timerBegan = false;
    if (this.gpuTimer && this.gpuTimerSupported) {
      const rInternal = this.renderer as unknown as { _initialized?: boolean };
      if (rInternal._initialized === true) {
        try {
          this.gpuTimer.begin();
          timerBegan = true;
        } catch {
          timerBegan = false;
        }
      }
    }

    try {
      if (this.cameraPoseOverrideActive) {
        this.applyCameraPoseOverride();
      }

      if (!this.csmShadowNode) {
        this.updateMobileSingleCascadeFrustum();
      }

      if (this.clusteredLighting) {
        const pxW = Math.max(1, Math.floor(this.width * this.pixelRatio));
        const pxH = Math.max(1, Math.floor(this.height * this.pixelRatio));
        this.clusteredLighting.prepareAndDispatch(this.camera, this.renderer, pxW, pxH);
        this.clusteredLighting.renderLocalShadowAtlas(this.scene, this.renderer);
      }

      if (this.postPipeline) {
        if (this.postPipeline.isLocalVolumetricEnabled && this.clusteredLighting) {
          this.syncVolumetricLocalLightsToPostPipeline();
        }
        if (this.postPipeline.isGodraysEnabled) {
          this.postPipeline.syncGodraysSunShadow(this.sunLight, this.csmShadowNode);
        }
      }

      if (this.indirectCullerInstance && !this.postPipeline?.isHiZOcclusionActive) {
        const stats = this.indirectCullerInstance.dispatch(this.camera, this.renderer);
        this.lastIndirectActiveSlots = stats.activeSlots;
      }

      if (this.hud) {
        this.hud.syncEnabledUniform();
        if (this.hud.enabled && telemetry) {
          this.hud.update(telemetry);
        }
      }

      if (this.postPipeline) {
        // HUD is composited directly inside `RenderPipeline.outputNode` in 0 extra passes!
        this.postPipeline.render();
      } else {
        this.renderer.render(this.scene, this.camera);
        if (this.hud && this.hud.enabled) {
          this.hud.render(this.renderer);
        }
      }

      if (this.indirectCullerInstance && this.indirectCullerInstance.isHiZActive) {
        void this.indirectCullerInstance.readbackCullStatsAsync(this.renderer);
      }

      if (
        this.entityHistorySystem &&
        this.entityHistorySystem.isEnabled &&
        this.postPipeline?.isTaaEnabled
      ) {
        this.entityHistorySystem.dispatchEntityHistoryScatter(
          this.renderer,
          this.lastVisibleInstanceCount,
          this.lastFrameIndex,
          this.lastAnimFirstInstance,
          this.lastAnimInstanceCount,
        );
      }
    } finally {
      if (timerBegan && this.gpuTimer) {
        try {
          const endPromise = this.gpuTimer.end();
          if (endPromise && typeof endPromise.then === 'function') {
            void endPromise.then(
              (timing) => {
                if (
                  !this.disposed &&
                  timing &&
                  typeof timing.delta === 'number' &&
                  Number.isFinite(timing.delta) &&
                  timing.delta >= 0
                ) {
                  this.lastGpuPassUs = Math.round(timing.delta * 1000);
                }
              },
              () => {},
            );
          }
        } catch {
          // Ignore GPU timer readback errors on mock/lost backends
        }
      }
    }

    const renderInfo = (
      this.renderer as unknown as {
        info?: { render?: { drawCalls?: number; triangles?: number } };
      }
    ).info?.render;
    const directDrawCalls = renderInfo?.drawCalls ?? 0;
    const indirectDrawCalls = this.indirectCullerInstance
      ? this.indirectCullerInstance.currentActiveSlotCount
      : 0;
    this.lastDirectDrawCalls = directDrawCalls;
    this.lastIndirectDrawCalls = indirectDrawCalls;
    this.lastTotalDrawCalls = directDrawCalls + indirectDrawCalls;
    this.lastIndirectActiveSlots = indirectDrawCalls;
    if (renderInfo) {
      this.lastDrawCalls = directDrawCalls;
      this.lastTriangles = renderInfo.triangles ?? 0;
      this.hasRenderedFrame = true;
    }
  }

  /** OffscreenCanvas-safe viewport resize (`setSize(..., false)` never touches DOM `.style`). */
  public resize(width: number, height: number, pixelRatio?: number): void {
    // Preserve fractional CSS dimensions derived from `devicePixelContentBoxSize / dpr`
    // so `Math.floor(width * pixelRatio)` reproduces exact physical pixels at 125%/150% DPR.
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    if (pixelRatio !== undefined) {
      this.basePixelRatio = pixelRatio;
      const isTaau = this.postPipeline?.getAaMode() === 'taau';
      this.pixelRatio = isTaau ? pixelRatio : Math.max(0.25, pixelRatio * this.governorRenderScale);
    }

    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();

    if (this.initialized) {
      if (this.sunLight && this.csmShadowNode) {
        const nextFar = this.computeCsmShadowFar(this.csmMaxFar, this.csmLightMargin);
        if (Math.abs(nextFar - this.sunLight.shadow.camera.far) > 1e-3) {
          this.sunLight.shadow.camera.far = nextFar;
          this.sunLight.shadow.camera.updateProjectionMatrix();
          const csmLights = (
            this.csmShadowNode as unknown as {
              lights?: Array<{ shadow?: { camera?: THREE.OrthographicCamera } }>;
            }
          ).lights;
          if (Array.isArray(csmLights)) {
            for (const l of csmLights) {
              if (l?.shadow?.camera) {
                l.shadow.camera.far = nextFar;
                l.shadow.camera.updateProjectionMatrix();
              }
            }
          }
        }
      }
      this.csmShadowNode?.updateFrustums();
      this.renderer.setPixelRatio(this.pixelRatio);
      this.renderer.setSize(this.width, this.height, false);
      this.postPipeline?.resize(
        Math.floor(this.width * this.pixelRatio),
        Math.floor(this.height * this.pixelRatio),
      );
      this.hud?.resize(this.width, this.height);
      this.updateResidentEngineVramTelemetry();
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.pendingLutGeneration += 1;
    this.activeLutUrl = undefined;

    const canvasEvents = this.options.canvas as unknown as {
      removeEventListener?: (type: string, listener: () => void) => void;
    };
    canvasEvents.removeEventListener?.('webglcontextrestored', this.boundContextRestored);

    for (const pool of this.cohortShells.values()) {
      for (const shell of pool) {
        this.scene.remove(shell.mesh);
        shell.instancedGeometry.dispose();
        shell.material.dispose();
      }
    }
    this.cohortShells.clear();
    for (const pool of this.cohortLodShells.values()) {
      for (const shell of pool) {
        this.scene.remove(shell.mesh);
        shell.instancedGeometry.dispose();
        shell.material.dispose();
      }
    }
    this.cohortLodShells.clear();
    for (const pool of this.cohortIndirectShells.values()) {
      for (const shell of pool) {
        this.scene.remove(shell.mesh);
        shell.instancedGeometry.dispose();
        shell.material.dispose();
      }
    }
    this.cohortIndirectShells.clear();
    this.indirectCullerInstance?.dispose();
    this.indirectCullerInstance = null;
    this.entityHistorySystem?.dispose();
    this.entityHistorySystem = null;
    this.cohortLodRegistry.clear();
    this.cohortLodSpecsDirty = true;
    this.cachedCohortLodSpecs = [];
    this.polishBucketLodTiers = null;
    this.gpuTimer = null;
    this.gpuTimerSupported = false;
    this.lastGpuPassUs = 0;
    this.runtimeCompileStageListener = null;
    this.registeredVatHashes.clear();
    this.activeShellsPrevFrame.length = 0;
    this.bucketCursorByKey.clear();

    this.postPipeline?.dispose();
    this.postPipeline = null;

    for (const entry of this.lutCache.values()) {
      entry.texture.dispose();
    }
    this.lutCache.clear();

    this.visualProofController?.dispose();
    this.visualProofController = null;
    this.visualProofMode = false;

    this.hud?.dispose();
    this.hud = null;

    this.vfxSystem?.dispose();
    this.vfxSystem = null;
    this.lastTrackedVfxVramBytes = 0;

    this.staticArchitecture.attachSh9Probes(null);
    this.staticArchitecture.dispose();
    this.staticWorld.dispose();
    this.staticWorld.setSh9Probes(null);
    this.heroSkinning.setSh9Probes(null);
    this.sh9Probes?.dispose();
    this.sh9Probes = null;
    this.clusteredLighting?.dispose();
    this.clusteredLighting = null;
    this.heroSkinning.dispose();
    this.collisionDebug.dispose();
    this.navDebug.dispose();
    this.debugDraw.dispose();
    this.catalog.dispose();
    this.streamer.dispose();
    this.storageResources?.dispose();
    this.storageResources = null;
    this.animStorageResources?.dispose();
    this.animStorageResources = null;

    this.skyController?.dispose();
    this.skyController = null;
    this.atmosphereFog?.dispose();
    this.atmosphereFog = null;
    this.scene.fogNode = null;

    this.iblRenderTarget?.dispose();
    this.iblRenderTarget = null;
    this.scene.environment = null;

    if (this.csmShadowNode) {
      // Dispose per-cascade ShadowNodes & depth maps (not released by CSMShadowNode.dispose() in r188)
      const csmInternal = this.csmShadowNode as unknown as {
        _shadowNodes?: Array<{ dispose?: () => void }>;
        lights?: Array<{ shadow?: { map?: { dispose?: () => void } | null } }>;
      };
      if (Array.isArray(csmInternal._shadowNodes)) {
        for (const sn of csmInternal._shadowNodes) {
          sn?.dispose?.();
        }
      }
      if (Array.isArray(csmInternal.lights)) {
        for (const l of csmInternal.lights) {
          l?.shadow?.map?.dispose?.();
        }
      }
      this.csmShadowNode.dispose();
      this.csmShadowNode = null;
      if (this.sunLight) {
        (this.sunLight.shadow as unknown as { shadowNode?: unknown }).shadowNode = null;
      }
    }

    if (this.sunLight) {
      const shadowNode = (
        this.sunLight.shadow as unknown as { shadowNode?: { dispose?: () => void } | null }
      ).shadowNode;
      shadowNode?.dispose?.();
      this.sunLight.shadow.map?.dispose();
      this.scene.remove(this.sunLight);
      this.scene.remove(this.sunLight.target);
      this.sunLight = null;
    }

    if (this.hemiLight) {
      this.scene.remove(this.hemiLight);
      this.hemiLight = null;
    }

    try {
      await this.renderer.dispose();
    } catch {
      // Ignore backend disposal errors if the GPU device/context was already lost
    }
    this.initialized = false;
  }
}
