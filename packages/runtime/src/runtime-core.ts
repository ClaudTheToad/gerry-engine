import {
  AI_ABI_VERSION,
  AI_BUDGET_CONFIG_BYTE_OFFSETS,
  AI_DEBUG_MAGIC,
  AI_FLIGHT_RECORD_BYTE_OFFSETS,
  AI_FLIGHT_RECORD_BYTES,
  AI_FLIGHT_RECORD_CAPACITY,
  AI_INFO_BYTE_OFFSETS,
  AI_INFO_BYTES,
  AI_INFO_MAGIC,
  AI_STATS_BYTE_OFFSETS,
  AI_STATS_BYTES,
  AiFlightRecordKind,
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  COHORT_ARCHETYPE_BYTES,
  DEBUG_DRAW_BUFFER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTES,
  DEBUG_DRAW_MAX_PRIMITIVES,
  DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTES,
  DEBUG_MASK_ALL,
  GAME_CMD_CAPACITY,
  GAME_CMD_MAGIC,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_COMMAND_BYTES,
  GAME_EVENT_BUFFER_BYTE_OFFSETS,
  GAME_EVENT_BUFFER_HEADER_BYTES,
  GAME_EVENT_BYTE_OFFSETS,
  GAME_EVENT_BYTES,
  GAME_EVENT_MAGIC,
  GAME_MAX_COHORTS,
  GAME_NONE_ENTITY,
  GAME_UI_SLOTS,
  GERRY_ABI_LAYOUT_HASH_HEX,
  GERRY_ABI_LAYOUT_HASH_HI,
  GERRY_ABI_LAYOUT_HASH_LO,
  GERRY_ABI_VERSION,
  GcolStatus,
  GameOpcode,
  INPUT_BYTE_OFFSETS,
  INPUT_FIXED_INV_SCALE,
  INPUT_FRAME_STATE_BYTES,
  InputAction,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_MAX_SLOTS,
  NAV_STATS_BYTE_OFFSETS,
  NAV_STATS_BYTES,
  NAV_STATS_EXT_BYTE_OFFSETS,
  NavDebugLayer,
  NavSampleStatus,
  PHYSICS_QUERY_BUFFER_BYTE_OFFSETS,
  PHYSICS_QUERY_HEADER_BYTE_OFFSETS,
  PHYSICS_QUERY_HEADER_BYTES,
  PHYSICS_QUERY_HIT_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_BYTES,
  PHYSICS_QUERY_HIT_CAP,
  PHYSICS_QUERY_MAGIC,
  PHYSICS_QUERY_REQ_CAP,
  PHYSICS_QUERY_REQUEST_BYTE_OFFSETS,
  POLISH_ABI_VERSION,
  POLISH_BOOT_PHASE_BOOTSTRAP,
  POLISH_BOOT_PHASE_PIPELINE_WARMUP,
  POLISH_BOOT_PHASE_PRE_INSTANTIATE,
  POLISH_BOOT_PHASE_READY,
  POLISH_BOOT_PHASE_SCENE_DECODE,
  POLISH_BOOT_PHASE_WASM_DEVICE,
  POLISH_BOUND_CPU,
  POLISH_BOUND_GPU,
  POLISH_CMD_RING_BUFFER_BYTE_OFFSETS,
  POLISH_CMD_RING_HEADER_BYTE_OFFSETS,
  POLISH_CMD_RING_MAGIC,
  POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS,
  POLISH_CULL_COMMAND_BYTE_OFFSETS,
  POLISH_CULL_POLICY_FLAG_FORCE_EVAL,
  POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD,
  POLISH_CULL_POLICY_FLAG_SUBPIXEL,
  POLISH_GOVERNOR_CFG_FLAG_DETERMINISTIC_LOCK,
  POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS,
  POLISH_GOVERNOR_MODE_AUTO_ALL,
  POLISH_GOVERNOR_MODE_AUTO_MOBILE_ONLY,
  POLISH_GOVERNOR_MODE_OFF,
  POLISH_LOD_COMMAND_BYTE_OFFSETS,
  POLISH_MAGIC,
  POLISH_MAX_BUCKET_SPECS,
  POLISH_MAX_RESIDENCY_CMDS,
  POLISH_RESIDENCY_CMD_BYTE_OFFSETS,
  POLISH_RESIDENCY_CMD_BYTES,
  POLISH_RESIDENCY_FLAG_CHUNK_LOD,
  POLISH_RESIDENCY_FLAG_GLB_MESH,
  POLISH_RESIDENCY_FLAG_KTX2_TEX,
  POLISH_RESIDENCY_FLAG_PINNED,
  POLISH_RESIDENCY_OP_DOWNGRADE_LOD,
  POLISH_RESIDENCY_OP_EVICT,
  POLISH_RESIDENCY_OP_LOAD,
  POLISH_RESIDENCY_OP_RETIRE_DISPOSE,
  POLISH_RESIDENCY_OP_UPGRADE_LOD,
  POLISH_SNAPSHOT_BYTE_OFFSETS,
  POLISH_SNAPSHOT_BYTES,
  POLISH_SNAPSHOT_FLAG_ENABLED,
  PQ_FLAG_SOLID,
  PQ_HIT_DYNAMIC,
  PQ_HIT_SENSOR,
  PQ_HIT_STARTED_INSIDE,
  PQ_HIT_STATIC,
  PhysicsQueryKind,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_HEADER_BYTES,
  RENDER_ANIM_MAGIC,
  RENDER_BUCKET_BYTE_OFFSETS,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_FLAG_HASH_VALID,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_HERO_MAX_COUNT,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTES,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTES,
  RENDER_HERO_TABLE_MAGIC,
  SCENE_INFO_BYTE_OFFSETS,
  SCENE_INFO_BYTES,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SIM_FEATURE_TABLE_MAX_ENTRIES,
  SLICE_STATE_HEADER_BYTE_OFFSETS,
  SLICE_STATE_HEADER_BYTES,
  SLICE_STATE_MAGIC,
  STATIC_BOX_COLLIDER_DESC_FLOATS,
  SimFeatureId,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_BUILTIN_PLAYER,
  WORLD_FLAG_POLISH_ENABLED,
  decodeSnorm16,
  encodeQ24_8,
  encodeSnorm16,
  supportsWasmRelaxedSimd,
  supportsWasmSimd128,
} from '@gerry-engine/abi';
import {
  type AudioCommandTransport,
  AudioPacketScratchEncoder,
  createEmptyAudioTelemetry,
} from '@gerry-engine/audio-host';
import type { InputTransport } from '@gerry-engine/platform-input';
import {
  type BootWarmupCohortSpec,
  type CameraProjectionMode,
  type CameraProjectionOptions,
  type CohortLodSpecSnapshot,
  type DecalAtlasConfig,
  type DynamicLightDesc,
  type EngineFrameStats,
  type EngineRenderDiagnostics,
  EngineRenderer,
  type HudTelemetrySnapshot,
  type NavDebugLayerOptions,
  type NavInfoSnapshot,
  type PolishGovernorControls,
  type ProjectWorldAabbResult,
  type ProjectedDecalDesc,
  type QualityPreset,
  type RenderBackendKind,
  type RenderEntityMetaSource,
  type RendererOverlaysVisibility,
  type ResidencyPlannerAdapter,
  type ResidencyPlannerCommand,
  type ResidencyPlannerOp,
  type StaticWorldChunkHandle,
  type StaticWorldChunkOptions,
  type VisualDebugMode,
  type VisualDebugOptions,
  type VisualProofCapabilityResult,
} from '@gerry-engine/renderer-webgpu';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type * as THREE from 'three';
import type {
  AssetStreamingProbeRequest,
  AssetStreamingProbeResult,
  BugReportRuntimeCapture,
  BugReportTraceCheckpoint,
  BugReportTraceTickEntry,
  DeviceLostTelemetryEvent,
  EngineAiBridgeApi,
  EngineAiBudgetSnapshot,
  EngineAiFlightRecord,
  EngineAiInfoSnapshot,
  EngineAiSnapshot,
  EngineAiStatsSnapshot,
  EngineEntityPoseRecord,
  EngineGameBridgeApi,
  EngineGameHostContext,
  EngineHostMode,
  EngineNavApi,
  EngineNavSnapshot,
  EngineNavStatsSnapshot,
  EngineRuntimeCoreOptions,
  EngineRuntimeMetrics,
  EngineSimdTier,
  EngineSliceStateSnapshot,
  InspectCharStateResult,
  InspectDebugDrawPrimitive,
  InspectDebugDrawResult,
  InspectDiagnosticsResult,
  InspectEntitiesResult,
  InspectEventsResult,
  InspectGameEventRecord,
  InspectNavCellsResult,
  InspectNavQueryResult,
  InspectNavTiledSampleResult,
  InspectPhysicsHit,
  InspectPhysicsQueryRequest,
  InspectPhysicsQueryResult,
  InspectRenderAnimSummary,
  InspectRenderBreakdownResult,
  InspectRenderBucketEntry,
  InspectRenderHeroEntry,
  InspectSceneGraphResult,
  InspectSceneInfoSummary,
  InspectSimQuery,
  InspectStaticColliderRecord,
  InspectStaticCollidersResult,
  InspectorInputInjection,
  PolishBootPhaseName,
  PolishBoundClassification,
  PolishGovernorModeName,
  SimFeatureEntry,
  SimWasmExports,
  StepTicksResult,
  WorkerManifestMeta,
} from './types';
import {
  hasGcolMagic,
  hasGscnbMagic,
  isGscnbUrl,
  unpackRuntimeSceneBundle,
} from './scene-bundle';
import { loadSimWasmModule } from './wasm-loader';
import {
  assertFeatureEntryVersion,
  assertNoPrototypePollution,
  assertSimAbiCompatible,
  assertSimInitStatus,
  decodeSimDiagnostics,
} from './errors';
import {
  LOOK_DEV_PRESETS,
  resolveLookDev,
  type LookAaMode,
  type LookDevConfig,
  type LookDevPatch,
  type LookPresetName,
} from './look';

const SAMPLE_RING_CAPACITY = 512;
const RECENT_EVENTS_RING_CAPACITY = 512;
const BUG_REPORT_RING_CAPACITY = 1800;
const BUG_REPORT_CHECKPOINT_CAPACITY = 64;
const BUG_REPORT_LOG_LIMIT = 32;
const ENGINE_RUNTIME_VERSION = '0.6.6';
const CORE_STAMP_ID_NAMESPACE = 0xc000_0000;
const FIXED_STEP_DT = 1 / 60;
const MAX_FIXED_TICKS_PER_FRAME = 3;

const INPUT_ACTION_NAMES_BY_BIT: readonly string[] = (() => {
  const names: string[] = [];
  for (const [name, bit] of Object.entries(InputAction)) {
    if (typeof bit === 'number' && bit >= 0 && bit < 64) {
      names[bit] = name;
    }
  }
  return names;
})();

interface PendingStepTickRequest {
  readonly ticks: number;
  readonly resolve: (res: StepTicksResult) => void;
  readonly reject: (err: Error) => void;
}

interface NormalizedInjectedInputState {
  heldLo: number;
  heldHi: number;
  pressedLo: number;
  pressedHi: number;
  releasedLo: number;
  releasedHi: number;
  mouseDx: number;
  mouseDy: number;
  wheel: number;
  readonly axes: [number, number, number, number, number, number];
  statusFlags: number | undefined;
  remainingTicks: number | null;
}

function optionsOrDefaultBackend(forceWebGL?: boolean): RenderBackendKind {
  return forceWebGL ? 'webgl2' : 'webgpu';
}

function mapPhysicsQueryKind(kind: InspectPhysicsQueryRequest['kind']): number {
  switch (kind) {
    case 'rayClosest':
      return PhysicsQueryKind.RayClosest;
    case 'rayAny':
      return PhysicsQueryKind.RayAny;
    case 'sphereCast':
      return PhysicsQueryKind.SphereCast;
    case 'capsuleCast':
      return PhysicsQueryKind.CapsuleCast;
    case 'boxCast':
      return PhysicsQueryKind.BoxCast;
    case 'sphereOverlap':
      return PhysicsQueryKind.SphereOverlap;
    case 'pointProject':
      return PhysicsQueryKind.PointProject;
  }
}

function readPhysicsHitAt(dv: DataView, hitPtr: number): InspectPhysicsHit {
  const flags = dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.flags, true);
  return {
    entity: dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.entityHandle, true),
    staticShapeIdx: dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.staticShapeIdx, true),
    toi: dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.toi, true),
    flags,
    isStatic: (flags & PQ_HIT_STATIC) !== 0,
    isDynamic: (flags & PQ_HIT_DYNAMIC) !== 0,
    isSensor: (flags & PQ_HIT_SENSOR) !== 0,
    startedInside: (flags & PQ_HIT_STARTED_INSIDE) !== 0,
    point: [
      dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point, true),
      dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point + 4, true),
      dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point + 8, true),
    ],
    materialId: dv.getUint32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.materialId, true),
    normal: [
      dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal, true),
      dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal + 4, true),
      dv.getFloat32(hitPtr + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal + 8, true),
    ],
  };
}

function computePercentileFromRing(
  ring: Float32Array,
  validCount: number,
  percentile: number,
): number {
  const n = Math.min(validCount, ring.length);
  if (n <= 0) return 0;
  const sorted = Array.from(ring.subarray(0, n)).sort((a, b) => a - b);
  const idx = Math.min(n - 1, Math.max(0, Math.floor(percentile * (n - 1))));
  return sorted[idx] ?? 0;
}

function resolveRuntimeAssetUrl(relOrAbs: string, baseUrl?: string): string {
  if (/^(?:data:|blob:|https?:)/i.test(relOrAbs)) {
    return relOrAbs;
  }
  const locHref =
    typeof globalThis.location === 'object' &&
    typeof globalThis.location?.href === 'string' &&
    /^https?:/i.test(globalThis.location.href)
      ? globalThis.location.href
      : undefined;
  if (baseUrl) {
    try {
      const absBase = /^(?:data:|blob:|https?:)/i.test(baseUrl)
        ? baseUrl
        : locHref
          ? new URL(baseUrl, locHref).href
          : new URL(baseUrl, 'http://__rel__/').href;
      const resolved = new URL(relOrAbs, absBase);
      if (
        !locHref &&
        !/^(?:data:|blob:|https?:)/i.test(baseUrl) &&
        resolved.origin === 'http://__rel__'
      ) {
        return `${resolved.pathname}${resolved.search}${resolved.hash}`;
      }
      return resolved.href;
    } catch {
      return relOrAbs;
    }
  }
  if (locHref) {
    try {
      return new URL(relOrAbs, locHref).href;
    } catch {
      return relOrAbs;
    }
  }
  return relOrAbs;
}

/**
 * Isometric Engine Execution Core (`EngineRuntimeCore`).
 *
 * ZERO `window` or `document` dependencies: runs identically inside `engine.worker.ts` on an
 * `OffscreenCanvas` (Mode A `crossOriginIsolated === true`) AND directly on the Main Thread
 * `HTMLCanvasElement` (Mode B fallback when `SharedArrayBuffer` / COOP-COEP is absent).
 */
export class EngineRuntimeCore {
  public renderer: EngineRenderer;
  public readonly inputTransport: InputTransport;
  public readonly audioTransport: AudioCommandTransport;
  public readonly hostMode: EngineHostMode;
  private _simdTier: EngineSimdTier;

  private readonly options: EngineRuntimeCoreOptions;
  private readonly audioEncoder = new AudioPacketScratchEncoder();
  private readonly audioTelemetry = createEmptyAudioTelemetry();

  private simExports: SimWasmExports | null = null;
  private simWasmUrl = '';
  private abiVersion: number = GERRY_ABI_VERSION;
  private readonly featureTable = new Map<number, SimFeatureEntry>();
  private gcolSceneBytesCache: Uint8Array | undefined = undefined;
  private bootCurtainDropped = false;
  private prevReportedShaderErrors = 0;
  private recoveringDevice = false;
  private disposed = false;
  private deviceLostCount = 0;
  private deviceRecoveryCount = 0;
  private residencyAdapter:
    | (ResidencyPlannerAdapter & {
        registerDeferredChunkLod?: (entry: {
          readonly chunkId: string;
          readonly lodIndex: number;
          readonly lodUrl: string;
          readonly estBytes?: number;
          readonly priorityQ16?: number;
        }) => void;
        completeUpload?: (key: string, actualBytes?: number, ok?: boolean) => void;
      })
    | null = null;
  private lastResidencyAdvanceFrame = -1;
  private readonly encodeSamplesUs = new Uint32Array(SAMPLE_RING_CAPACITY);
  private encodeSampleCount = 0;
  private lastJsEncodeP95Us = 0;

  // Pre-allocated 1,800-tick circular bug-repro trace & telemetry ring (0 B Wasm .bss)
  private readonly bugTickRing = new Uint32Array(BUG_REPORT_RING_CAPACITY);
  private readonly bugDtRing = new Float32Array(BUG_REPORT_RING_CAPACITY);
  private readonly bugHeldLoRing = new Uint32Array(BUG_REPORT_RING_CAPACITY);
  private readonly bugHeldHiRing = new Uint32Array(BUG_REPORT_RING_CAPACITY);
  private readonly bugAxesRing = new Int16Array(BUG_REPORT_RING_CAPACITY * 6);
  private readonly bugLookDxRing = new Float32Array(BUG_REPORT_RING_CAPACITY);
  private readonly bugLookDyRing = new Float32Array(BUG_REPORT_RING_CAPACITY);
  private readonly bugCmdRing: Array<Array<{ name: string; payload?: unknown }> | null> = new Array(
    BUG_REPORT_RING_CAPACITY,
  ).fill(null);
  private bugRingCursor = 0;
  private bugRingCount = 0;
  private readonly bugCheckpoints: Array<BugReportTraceCheckpoint | undefined> = new Array(
    BUG_REPORT_CHECKPOINT_CAPACITY,
  );
  private bugCheckpointCursor = 0;
  private bugCheckpointCount = 0;
  private bugLastCheckpointTick = -1;
  private readonly pendingCommandsForBugRing: Array<{ name: string; payload?: unknown }> = [];
  private readonly recentErrorsLog: string[] = [];
  private readonly recentDeviceLostLog: DeviceLostTelemetryEvent[] = [];
  private gameContext: EngineGameHostContext | null = null;
  private readonly uiStateScratch = new Float32Array(GAME_UI_SLOTS);
  private lastUiEmitMs = -1;
  private lastNavEmitMs = -1;
  private lastAiEmitMs = -1;
  private navDebugSlot = 0;
  private navDebugLayer: number = NavDebugLayer.Flow;
  private debugDrawMask: number = DEBUG_MASK_ALL;
  private lastWasmBuffer: ArrayBufferLike | null = null;
  private lastWasmBytes = 0;
  private cachedMagicBuffer: ArrayBufferLike | null = null;
  private cachedMagicDv: DataView | null = null;
  private memoryGrowCount = 0;

  private rafHandle: number | null = null;
  private loopTickFn: ((nowMs: number) => void) | null = null;
  private running = false;
  private paused = false;
  private hidden = false;
  private hudEnabled = true;
  private readonly headless: boolean;
  private needsStaticRenderWhilePaused = false;
  private needsPausedFrustumRecull = false;
  private savedGameplayCamera: {
    readonly pos: [number, number, number];
    readonly quat: [number, number, number, number];
    readonly fovYRad: number;
    readonly aspect: number;
    readonly near: number;
    readonly far: number;
    readonly builtin: boolean;
  } | null = null;
  private readonly pendingStepTickQueue: PendingStepTickRequest[] = [];
  private microtaskStepDrainScheduled = false;
  private injectedInputFrame: NormalizedInjectedInputState | null = null;
  private pendingResize: { width: number; height: number; pixelRatio: number } | null = null;
  private lastFrameTimestampMs: number | null = null;
  private hasFpsSample = false;
  private smoothedFps = 60;
  private lastFrameTimeMs = 16.67;
  private lastSimStepMs = 0;
  private lastGpuEncodeMs = 0;
  private lastInputDrainUs = 0;
  private lastGameplayUs = 0;
  private lastSimStepUs = 0;
  private lastAudioFlushUs = 0;
  private lastGpuSyncUs = 0;
  private lastGpuEncodeUs = 0;
  private lastVoiceProbeId = 0;
  private lastVoiceOcclusion = 0;
  private fixedAccumulatorS = 0;
  private lastUploadBytes = 0;
  private emittedAudioPacketsTotal = 0;
  private renderedFrameCount = 0;
  private nextNavStampId = 1;

  private readonly renderDiagnostics: {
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
  } = {
    drawCalls: 0,
    triangles: 0,
    staticWorldDrawCalls: 0,
    activeLights: 0,
    activeDecals: 0,
    vramTexturesBytes: 0,
    shaderErrors: 0,
  };

  private readonly recentEventsRing: Array<InspectGameEventRecord | undefined> = new Array(
    RECENT_EVENTS_RING_CAPACITY,
  );
  private recentEventsWriteCursor = 0;
  private recentEventsCount = 0;
  private lastEventBufferCapacity = 512;
  private lastEventBufferDropped = 0;
  private lastEventBufferFrameEpoch = 0;
  private lastEventSigEpoch = -1;
  private lastEventSigCount = -1;
  private lastEventSigFirstTick = -1;

  // Pre-allocated zero-GC telemetry rings for odd (60Hz tick+cull) and even (interp+cull) frames
  private readonly oddSimStepRing = new Float32Array(SAMPLE_RING_CAPACITY);
  private oddSimStepCount = 0;
  private readonly evenInterpRing = new Float32Array(SAMPLE_RING_CAPACITY);
  private evenInterpCount = 0;

  // Pre-allocated HUD telemetry & Feature 11 entity-meta source wrapper (0 per-frame heap allocs)
  private readonly entityMetaSourceRef: { simExports: SimWasmExports | null } = {
    simExports: null,
  };
  private readonly hudTelemetry: HudTelemetrySnapshot;
  private lastCameraPos: [number, number, number] = [0, 7.5, 30];
  private lastCameraQuat: [number, number, number, number] = [0, 0, 0, 1];
  private currentLook: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];
  private lastRendererLookRef: LookDevConfig | null = null;

  // Stage 3B Polish runtime state (strictly zero-alloc per frame)
  private readonly polishEnabled: boolean;
  private readonly isMobileDevice: boolean;
  private governorMode: PolishGovernorModeName;
  private isDeterministicLock: boolean;
  private lockCullEnabled: boolean;
  private currentViewportWidth: number;
  private currentViewportHeight: number;
  private currentPixelRatio: number;
  private readonly effectiveMaxTextureVramBytes: number;
  private cachedPolishBucketBuffer: ArrayBufferLike | null = null;
  private cachedPolishBucketOffset = -1;
  private cachedPolishBucketTiers: Uint8Array | null = null;
  private lastSyncedCohortLodSpecs: readonly CohortLodSpecSnapshot[] | null = null;
  private polishSnapshotValid = false;
  private lastTtffMs = -1;
  private lastTtiMs = -1;
  private lastWarmupMs = -1;
  private readonly compileCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  private readonly frameStatsScratch: EngineFrameStats = {
    directDrawCalls: 0,
    indirectDrawCalls: 0,
    totalDrawCalls: 0,
    triangles: 0,
    gpuPassUs: 0,
    gpuTimerSupported: false,
  };
  private readonly governorControlsScratch: {
    renderScale: number;
    lodBias: number;
    vfxBudgetScale: number;
  } = {
    renderScale: 1,
    lodBias: 1,
    vfxBudgetScale: 1,
  };
  private readonly polishMetricsScratch: {
    frameP50Ms: number;
    frameP95Ms: number;
    frameP99Ms: number;
    frameMaxMs: number;
    gpuP95Ms: number;
    hitchCount: number;
    compileCanvas2d: number;
    compileMeshLoad: number;
    compileSurfaceAdd: number;
    compileDrawMiss: number;
    compileAsyncSpec: number;
    polishGovernorTier: number;
    polishRenderScale: number;
    polishLodBias: number;
    polishVfxBudgetScale: number;
    polishBoundClassification: PolishBoundClassification;
    polishVramUsedKiB: number;
    polishVramBudgetKiB: number;
    polishEvictions: number;
    polishSubpixelCulled: number;
    polishResidencyInFlight: number;
    simP95Us: number;
    encodeP95Us: number;
    postRebuildMissCount: number;
  } = {
    frameP50Ms: 0,
    frameP95Ms: 0,
    frameP99Ms: 0,
    frameMaxMs: 0,
    gpuP95Ms: 0,
    hitchCount: 0,
    compileCanvas2d: 0,
    compileMeshLoad: 0,
    compileSurfaceAdd: 0,
    compileDrawMiss: 0,
    compileAsyncSpec: 0,
    polishGovernorTier: 0,
    polishRenderScale: 1,
    polishLodBias: 1,
    polishVfxBudgetScale: 1,
    polishBoundClassification: 'balanced',
    polishVramUsedKiB: 0,
    polishVramBudgetKiB: 0,
    polishEvictions: 0,
    polishSubpixelCulled: 0,
    polishResidencyInFlight: 0,
    simP95Us: 0,
    encodeP95Us: 0,
    postRebuildMissCount: 0,
  };

  private createEngineRenderer(): EngineRenderer {
    const options = this.options;
    const effectiveQuality = options.quality ?? 'competitive-120hz';
    return new EngineRenderer({
      canvas: options.canvas,
      width: this.currentViewportWidth,
      height: this.currentViewportHeight,
      pixelRatio: this.currentPixelRatio,
      dim: options.dim ?? 3,
      forceWebGL: options.forceWebGL ?? false,
      quality: effectiveQuality,
      maxTextureVramBytes: this.effectiveMaxTextureVramBytes,
      enablePostProcessing: options.enablePostProcessing ?? true,
      enableHud: this.hudEnabled,
      buildDefaultStaticArena: false, // Built directly from Wasm static collider table below!
      ...(options.enableIndirectCulling !== undefined
        ? { enableIndirectCulling: options.enableIndirectCulling }
        : {}),
      ...(options.indirectCullingMinInstances !== undefined
        ? { indirectCullingMinInstances: options.indirectCullingMinInstances }
        : {}),
      onDeviceLost: (info) => {
        this.deviceLostCount += 1;
        const canRecover = Boolean(info.recoverable && info.reason !== 'destroyed' && !this.disposed);
        if (!canRecover) {
          this.stopLoop();
          const fatalEvent: DeviceLostTelemetryEvent = {
            timestampMs: Date.now(),
            api: info.api,
            message: info.message,
            ...(info.reason ? { reason: info.reason } : {}),
            recoverable: info.recoverable,
            recovered: false,
          };
          this.pushDeviceLostLog(fatalEvent);
          this.options.onDeviceLost?.(fatalEvent);
          this.reportRuntimeError(
            new Error(
              `GPU device lost (${info.api}): ${info.message}${info.reason ? ` [reason: ${info.reason}]` : ''} — GPU device destroyed`,
            ),
          );
          return;
        }
        void this.recoverFromDeviceLost({
          api: info.api,
          message: info.message,
          ...(info.reason ? { reason: info.reason } : {}),
          recoverable: true,
        });
      },
      onContextRestored: (info) => {
        if (info.requiresReinit && !this.recoveringDevice && !this.disposed) {
          void this.recoverFromDeviceLost({
            api: info.api,
            message: 'GPU context restored — re-initializing rendering pipeline',
            reason: 'context-restored',
            recoverable: true,
          });
        }
      },
      onError: (info) => {
        this.reportRuntimeError(
          new Error(`Uncaptured GPU ${info.type} (${info.api}): ${info.message}`),
        );
      },
    });
  }

  public constructor(options: EngineRuntimeCoreOptions) {
    this.options = options;
    this.headless = Boolean(options.headless);
    this.inputTransport = options.inputTransport;
    this.audioTransport = options.audioTransport;
    this.hostMode = options.hostMode;
    this.hudEnabled = options.enableHud ?? true;
    this.polishEnabled = options.polish?.enabled !== false;
    this.currentViewportWidth = Math.max(1, options.width);
    this.currentViewportHeight = Math.max(1, options.height);
    this.currentPixelRatio = options.pixelRatio ?? 1;
    this.lockCullEnabled = Boolean(options.lockCull ?? options.polish?.lockCull);
    this.governorMode =
      options.polish?.governorMode ?? options.polish?.governor?.mode ?? 'auto-mobile-only';
    const explicitGovernorMode =
      options.polish?.governorMode ?? options.polish?.governor?.mode;
    this.isMobileDevice = Boolean(
      options.polish?.isMobile ?? (options.quality === 'mobile-balanced'),
    );
    this.isDeterministicLock = Boolean(
      this.headless ||
        options.deterministic ||
        options.replay ||
        options.polish?.governor?.deterministicLock ||
        this.governorMode === 'off' ||
        (options.seed !== undefined && explicitGovernorMode === undefined),
    );
    if (options.audioSuspended !== undefined) {
      this.audioTransport.setSuspended?.(options.audioSuspended);
    }

    const useRelaxed = !options.forceSimd128 && supportsWasmRelaxedSimd();
    this._simdTier = useRelaxed ? 'relaxed-simd' : 'simd128';

    const effectiveQuality = options.quality ?? 'competitive-120hz';
    const effectiveMaxTextureVramBytes =
      options.maxTextureVramBytes ??
      (effectiveQuality === 'mobile-balanced' ? 256 * 1024 * 1024 : 512 * 1024 * 1024);
    this.effectiveMaxTextureVramBytes = effectiveMaxTextureVramBytes;

    this.renderer = this.createEngineRenderer();

    this.hudTelemetry = {
      fps: 60,
      frameTimeMs: 16.67,
      simTimeMs: 0,
      gpuEncodeMs: 0,
      backend: 'webgpu',
      runtimeMode: options.hostMode,
      totalEntities: 0,
      visibleInstances: 0,
      activeBuckets: 0,
      awakeBodies: 0,
      activeAudioVoices: 0,
      audioQuantumUs: 0,
      uploadBytesPerFrame: 0,
      vramTexturesBytes: 0,
    };
  }

  public get simdTier(): EngineSimdTier {
    return this._simdTier;
  }

  public get backend(): RenderBackendKind {
    return this.renderer.backend;
  }

  public get wasmExports(): SimWasmExports | null {
    return this.simExports;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public isHudEnabled(): boolean {
    return this.renderer.telemetryHud ? this.renderer.telemetryHud.enabled : this.hudEnabled;
  }

  public setHudEnabled(enabled: boolean): void {
    const prev = this.isHudEnabled();
    this.hudEnabled = enabled;
    const hud = this.renderer.telemetryHud;
    if (hud) {
      hud.enabled = enabled;
      hud.syncEnabledUniform();
    }
    if (prev !== enabled && this.paused) {
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public toggleHud(): boolean {
    const next = !this.isHudEnabled();
    this.setHudEnabled(next);
    return next;
  }

  public setAudioSuspended(suspended: boolean): void {
    this.audioTransport.setSuspended?.(suspended);
  }

  public async init(): Promise<RenderBackendKind> {
    if (!supportsWasmSimd128()) {
      throw new Error(
        'WebAssembly Fixed-Width SIMD128 is required by Gerry Engine simulation Wasm but is not supported by this browser/runtime. Upgrade to a browser with WebAssembly SIMD128 enabled.',
      );
    }

    const bootStartMs = performance.now();
    this.lastTtffMs = -1;
    this.lastTtiMs = -1;
    this.lastWarmupMs = -1;
    this.compileCounts.fill(0);
    this.polishSnapshotValid = false;
    this.lastSyncedCohortLodSpecs = null;
    this.emitBootProgress('bootstrap', POLISH_BOOT_PHASE_BOOTSTRAP, 500, 'Initializing engine...');

    const loadSimWasm = async (): Promise<SimWasmExports> => {
      const loaded = await loadSimWasmModule({
        simWasmBaseUrl: this.options.simWasmBaseUrl,
        simWasmBytesOverride: this.options.simWasmBytesOverride,
        dim: this.options.dim ?? 3,
        simdTier: this._simdTier,
      });
      this._simdTier = loaded.simdTier;
      this.simWasmUrl = loaded.simUrl;
      return loaded.sim;
    };

    const initRenderer = () =>
      (
        this.renderer.init as (opts?: {
          readonly skipInitialWarmup?: boolean;
        }) => Promise<RenderBackendKind>
      )({ skipInitialWarmup: true });

    const [simOutcome, rendererOutcome] = await Promise.allSettled([
      loadSimWasm(),
      this.headless
        ? Promise.resolve((optionsOrDefaultBackend(this.options.forceWebGL)))
        : initRenderer(),
    ]);
    if (simOutcome.status === 'rejected' || rendererOutcome.status === 'rejected') {
      await this.dispose().catch(() => {});
      throw simOutcome.status === 'rejected'
        ? simOutcome.reason
        : rendererOutcome.status === 'rejected'
          ? rendererOutcome.reason
          : new Error('EngineRuntimeCore initialization failed');
    }

    const simExports = simOutcome.value;
    const backend = rendererOutcome.value;

    try {
      if (!this.headless && this.renderer.telemetryHud) {
        this.renderer.telemetryHud.enabled = this.hudEnabled;
        this.renderer.telemetryHud.syncEnabledUniform();
      }

      this.simExports = simExports;
      this.featureTable.clear();
      this.abiVersion = assertSimAbiCompatible({
        reportedAbi:
          typeof simExports.sim_abi_version === 'function'
            ? simExports.sim_abi_version()
            : undefined,
        layoutHashLo:
          typeof simExports.sim_abi_layout_hash_lo === 'function'
            ? simExports.sim_abi_layout_hash_lo()
            : undefined,
        layoutHashHi:
          typeof simExports.sim_abi_layout_hash_hi === 'function'
            ? simExports.sim_abi_layout_hash_hi()
            : undefined,
        wasmUrl: this.simWasmUrl || undefined,
        phase: 'runtime-init',
      });

      this.refreshFeatureTable(simExports);
      const entityMetaSource = this.syncEntityMetaSource(simExports);
      if (!this.headless) {
        this.renderer.setEntityMetaSource?.(entityMetaSource);
      }

      this.lastWasmBuffer = simExports.memory.buffer;
      this.lastWasmBytes = simExports.memory.buffer.byteLength;
      this.memoryGrowCount = 0;

      this.emitBootProgress(
        'wasm-device',
        POLISH_BOOT_PHASE_WASM_DEVICE,
        2000,
        'Simulation & GPU device ready',
      );

      // Load optional GCOL, `.gscene.json`, or `.gscnb` container BEFORE `onBeforeInit`,
      // and defer `sim_scene_commit` until AFTER `onBeforeInit` so `addStaticBox()` never silently
      // overwrites `sceneUrl`/`sceneGcolBytes`.
      let gcolBytes = this.options.sceneGcolBytes;
      let sceneData: unknown = this.options.sceneData;
      let sceneBundleEntries = this.options.sceneBundleEntries;
      const resolvedSceneUrl = this.options.sceneUrl
        ? resolveRuntimeAssetUrl(this.options.sceneUrl)
        : undefined;
      if (resolvedSceneUrl && !sceneBundleEntries && sceneData === undefined) {
        const cleanPath = resolvedSceneUrl.split(/[?#]/)[0]?.toLowerCase() ?? '';
        const applyUnpackedBundle = (rawBuf: ArrayBuffer): void => {
          const unpacked = unpackRuntimeSceneBundle(rawBuf);
          sceneData = unpacked.manifest;
          sceneBundleEntries = unpacked.entries;
          if (!gcolBytes && unpacked.gcolBytes) {
            gcolBytes = unpacked.gcolBytes;
          }
        };

        if (isGscnbUrl(resolvedSceneUrl)) {
          const bundleResp = await fetch(resolvedSceneUrl);
          if (!bundleResp.ok) {
            throw new Error(
              `Failed to fetch scene bundle ${resolvedSceneUrl}: HTTP ${bundleResp.status}`,
            );
          }
          applyUnpackedBundle(await bundleResp.arrayBuffer());
        } else if (cleanPath.endsWith('.gcol')) {
          if (!gcolBytes) {
            const resp = await fetch(resolvedSceneUrl);
            if (!resp.ok) {
              throw new Error(`Failed to fetch GCOL scene ${resolvedSceneUrl}: HTTP ${resp.status}`);
            }
            gcolBytes = new Uint8Array(await resp.arrayBuffer());
          }
        } else {
          const resp = await fetch(resolvedSceneUrl);
          if (!resp.ok) {
            throw new Error(`Failed to fetch scene ${resolvedSceneUrl}: HTTP ${resp.status}`);
          }
          interface ParsedBootSceneJson {
            collision?: {
              gcolUrl?: string;
              gcol?: string;
              url?: string;
              path?: string;
              file?: string;
            };
            gcol?: string;
          }
          let parsedJson: ParsedBootSceneJson | null = null;
          if (typeof resp.arrayBuffer === 'function') {
            const rawBuf = await resp.arrayBuffer();
            if (hasGscnbMagic(rawBuf)) {
              applyUnpackedBundle(rawBuf);
            } else if (!cleanPath.endsWith('.gscene.json') && !gcolBytes && hasGcolMagic(rawBuf)) {
              gcolBytes = new Uint8Array(rawBuf);
            } else {
              const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
              if (cleanPath.endsWith('.gscene.json') || text.trimStart().startsWith('{')) {
                parsedJson = JSON.parse(text) as ParsedBootSceneJson;
                assertNoPrototypePollution(parsedJson, resolvedSceneUrl);
                sceneData = parsedJson;
              } else if (!gcolBytes) {
                gcolBytes = new Uint8Array(rawBuf);
              }
            }
          } else if (typeof resp.json === 'function') {
            parsedJson = (await resp.json()) as ParsedBootSceneJson;
            assertNoPrototypePollution(parsedJson, resolvedSceneUrl);
            sceneData = parsedJson;
          }
          if (parsedJson && !gcolBytes) {
            const gcolRef =
              parsedJson.collision?.gcolUrl ??
              parsedJson.collision?.gcol ??
              parsedJson.collision?.url ??
              parsedJson.collision?.path ??
              parsedJson.collision?.file ??
              parsedJson.gcol;
            if (typeof gcolRef === 'string' && gcolRef.length > 0) {
              const resolvedGcolUrl = resolveRuntimeAssetUrl(gcolRef, resolvedSceneUrl);
              const gcolResp = await fetch(resolvedGcolUrl);
              if (!gcolResp.ok) {
                throw new Error(
                  `Failed to fetch GCOL scene ${resolvedGcolUrl}: HTTP ${gcolResp.status}`,
                );
              }
              gcolBytes = new Uint8Array(await gcolResp.arrayBuffer());
            }
          }
        }
      }

      let stagedGcolBytes: Uint8Array | undefined = gcolBytes;
      let initAudioOutboxDrained = false;
      let initAudioOutboxDrainedCount = 0;
      this.gameContext = {
        sim: simExports,
        renderer: this.headless ? null : this.renderer,
        headless: this.headless,
        ...(this.options.readAssetBytes ? { readAssetBytes: this.options.readAssetBytes } : {}),
        inputTransport: this.inputTransport,
        audioTransport: this.audioTransport,
        hostMode: this.hostMode,
        abiVersion: this.abiVersion,
        features: this.featureTable,
        dim: this.options.dim ?? 3,
        quality: this.options.quality ?? 'competitive-120hz',
        seed: this.options.seed,
        tour: this.options.tour,
        audioSampleRateHz: this.options.audioSampleRateHz ?? 48_000,
        sceneUrl: resolvedSceneUrl,
        sceneGcolBytes: gcolBytes,
        sceneData,
        sceneBundleEntries,
        enableIndirectCulling: this.options.enableIndirectCulling,
        indirectCullingMinInstances: this.options.indirectCullingMinInstances,
        ...(this.options.polish !== undefined ? { polish: this.options.polish } : {}),
        ...(this.lockCullEnabled ? { lockCull: true } : {}),
        setStagedSceneGcolBytes: (bytes: Uint8Array | undefined) => {
          stagedGcolBytes = bytes;
        },
        markInitAudioOutboxDrained: (count: number) => {
          initAudioOutboxDrained = true;
          initAudioOutboxDrainedCount += Math.max(0, count | 0);
        },
        uploadSounds: this.options.uploadSounds,
        registerDeferredChunkLod: (entry) => {
          this.residencyAdapter?.registerDeferredChunkLod?.(entry);
        },
      };

      await this.options.gameHost?.onBeforeInit?.(this.gameContext);

      if (
        stagedGcolBytes &&
        stagedGcolBytes.byteLength > 0 &&
        typeof simExports.sim_scene_stage_alloc === 'function' &&
        typeof simExports.sim_scene_commit === 'function'
      ) {
        const stagePtr = simExports.sim_scene_stage_alloc(stagedGcolBytes.byteLength);
        if (stagePtr === 0) {
          throw new Error(`sim_scene_stage_alloc(${stagedGcolBytes.byteLength}) failed`);
        }
        new Uint8Array(simExports.memory.buffer, stagePtr, stagedGcolBytes.byteLength).set(
          stagedGcolBytes,
        );
        const commitStatus = simExports.sim_scene_commit(stagedGcolBytes.byteLength);
        if (commitStatus !== GcolStatus.Ok) {
          throw new Error(`sim_scene_commit rejected GCOL scene (status=${commitStatus})`);
        }
        this.checkWasmMemoryGrowth(simExports);
        gcolBytes = stagedGcolBytes;
      }
      this.gcolSceneBytesCache = gcolBytes;

      // 1. Initialize world (`sim_init_configured` when game/scene configured and exported, else back-compatible `sim_init`)
      const useConfigured =
        typeof simExports.sim_init_configured === 'function' &&
        (this.options.useConfiguredInit ||
          stagedGcolBytes !== undefined ||
          this.options.gameHost !== undefined);
      if (useConfigured) {
        this.syncWorldConfigPolishFlag(simExports);
        const initStatus = simExports.sim_init_configured!();
        assertSimInitStatus(
          initStatus,
          simExports,
          this.simWasmUrl || undefined,
          'runtime-init',
        );
      } else {
        simExports.sim_init();
      }
      this.checkWasmMemoryGrowth(simExports);
      if (this.polishEnabled) {
        simExports.polish_boot_advance?.(POLISH_BOOT_PHASE_SCENE_DECODE, 3500, 0);
        const maxInFlight = Math.max(
          1,
          Math.min(
            this.isMobileDevice ? 1 : 2,
            this.options.polish?.maxInFlightUploads ?? (this.isMobileDevice ? 1 : 2),
          ),
        );
        const vramBudgetKib = Math.max(1, Math.floor(this.effectiveMaxTextureVramBytes / 1024));
        simExports.polish_residency_configure?.(
          vramBudgetKib,
          this.isMobileDevice ? 1 : 0,
          maxInFlight,
        );
        this.residencyAdapter = this.createPolishResidencyAdapter(simExports);
        if (!this.headless) {
          this.renderer.streamer?.setResidencyPlanner?.(this.residencyAdapter);
        }
      }
      this.refreshFeatureTable(simExports);
      this.emitBootProgress(
        'scene-decode',
        POLISH_BOOT_PHASE_SCENE_DECODE,
        3500,
        'Decoding scene & assets...',
      );

      await this.options.gameHost?.onInit?.(this.gameContext);

      // 2. Build static `BatchedMesh` architecture directly from Wasm's static box colliders
      const staticCount = simExports.sim_static_collider_count();
      if (!this.headless) {
        if (staticCount > 0 && !this.options.skipDefaultStaticArchitectureMesh) {
          const staticBatch = this.renderer.staticArchitecture.buildFromWasmBoxes(
            simExports.memory,
            simExports.sim_static_collider_ptr(),
            staticCount,
            8,
          );
          this.renderer.scene.add(staticBatch);
        }

        if (this.options.collisionDebug) {
          if (gcolBytes) {
            this.renderer.setCollisionDebug(true, gcolBytes);
          } else {
            if (staticCount > 0) {
              this.renderer.collisionDebug.buildFromWasmBoxes(
                simExports.memory,
                simExports.sim_static_collider_ptr(),
                staticCount,
                8,
              );
            }
            this.renderer.setCollisionDebug(true);
          }
        }
        if (
          this.options.navDebug ||
          this.options.navDebugSlot !== undefined ||
          this.options.navDebugLayer !== undefined ||
          this.options.navDebugYOffset !== undefined
        ) {
          this.setNavDebug({
            enabled: this.options.navDebug ?? false,
            ...(this.options.navDebugSlot !== undefined ? { slot: this.options.navDebugSlot } : {}),
            ...(this.options.navDebugLayer !== undefined
              ? { layer: this.options.navDebugLayer }
              : {}),
            ...(this.options.navDebugYOffset !== undefined
              ? { yOffset: this.options.navDebugYOffset }
              : {}),
          });
        }
        if (this.options.debugDraw || this.options.debugDrawMask !== undefined) {
          this.setDebugDraw(this.options.debugDraw ?? false, this.options.debugDrawMask);
        }
      }

      // 3. Apply any resize that arrived during async init, then sync camera frustum to Wasm
      const effectiveW = this.pendingResize ? this.pendingResize.width : this.options.width;
      const effectiveH = this.pendingResize ? this.pendingResize.height : this.options.height;
      const effectivePixelRatio = this.pendingResize
        ? this.pendingResize.pixelRatio
        : this.currentPixelRatio;
      this.currentViewportWidth = effectiveW;
      this.currentViewportHeight = effectiveH;
      this.currentPixelRatio = effectivePixelRatio;
      if (this.pendingResize) {
        const pr = this.pendingResize;
        this.pendingResize = null;
        if (!this.headless) {
          this.renderer.resize(pr.width, pr.height, pr.pixelRatio);
        }
      }
      this.syncCameraProjectionToWasm(effectiveW, effectiveH);

      if (this.polishEnabled) {
        if (!this.residencyAdapter) {
          const maxInFlight = Math.max(
            1,
            Math.min(
              this.isMobileDevice ? 1 : 2,
              this.options.polish?.maxInFlightUploads ?? (this.isMobileDevice ? 1 : 2),
            ),
          );
          const vramBudgetKib = Math.max(1, Math.floor(this.effectiveMaxTextureVramBytes / 1024));
          simExports.polish_residency_configure?.(
            vramBudgetKib,
            this.isMobileDevice ? 1 : 0,
            maxInFlight,
          );
          this.residencyAdapter = this.createPolishResidencyAdapter(simExports);
        }
        if (!this.headless && this.renderer.streamer?.setResidencyPlanner) {
          this.renderer.streamer.setResidencyPlanner(this.residencyAdapter);
        }
        this.syncPolishGovernorConfigToWasm(simExports);
        this.syncPolishCullPolicyToWasm(simExports, effectiveW, effectiveH, effectivePixelRatio, true);
        this.syncPolishCohortLodSpecsToWasm(simExports);
        if (this.lockCullEnabled) {
          this.enqueuePolishLockCullCommand(simExports, true);
        }
        simExports.polish_boot_advance?.(POLISH_BOOT_PHASE_PRE_INSTANTIATE, 5000, 0);
        this.refreshFeatureTable(simExports);
      } else if (!this.headless) {
        this.renderer.setPolishBucketLodTiers?.(null);
        this.renderer.streamer?.setResidencyPlanner?.(null);
      }
      this.emitBootProgress(
        'pre-instantiate',
        POLISH_BOOT_PHASE_PRE_INSTANTIATE,
        5000,
        'Preparing scene cohorts...',
      );

      // Warm up shader/compute pipelines behind the boot curtain after onInit + chunks/cohorts registration
      this.emitBootProgress(
        'pipeline-warmup',
        POLISH_BOOT_PHASE_PIPELINE_WARMUP,
        5500,
        'Compiling render pipelines...',
        false,
        this.polishEnabled,
      );
      const warmupStartMs = performance.now();
      if (!this.headless) {
        if (this.polishEnabled && typeof this.renderer.warmupBootPipelinesAsync === 'function') {
          const declaredCohorts = this.resolveBootWarmupCohorts(simExports);
          const vfxPrewarm = this.shouldPrewarmBootVfx(sceneData);
          await this.renderer.warmupBootPipelinesAsync({
            ...(declaredCohorts.length > 0 ? { declaredCohorts } : {}),
            vfxPrewarm,
            ...(this.options.polish?.warmupBudgetMs !== undefined
              ? { budgetMs: this.options.polish.warmupBudgetMs }
              : {}),
            wasmMemory: simExports.memory,
            renderHeaderByteOffset: simExports.sim_render_header_ptr(),
            onProgress: (progress01) => {
              const clamped = Math.max(0, Math.min(1, Number.isFinite(progress01) ? progress01 : 0));
              const bps = Math.round(5500 + clamped * 4000);
              this.emitBootProgress(
                'pipeline-warmup',
                POLISH_BOOT_PHASE_PIPELINE_WARMUP,
                bps,
                'Compiling render pipelines...',
                false,
                true,
              );
            },
            onCompileStage: (stage, count) => {
              this.recordCompileStage(simExports, stage, count);
            },
          });
        } else {
          await this.renderer.warmupScenePipelinesAsync?.();
        }
      }
      this.lastWarmupMs = Math.max(0, performance.now() - warmupStartMs);

      // 4. Forward Frame-0 seeded spatial audio emitter `PlayVoice` packets to AudioWorklet
      //    (skip re-reading Wasm outbox when flushInitCommands() already drained during onInit())
      if (initAudioOutboxDrained) {
        if (initAudioOutboxDrainedCount > 0) {
          this.audioTransport.flush(0);
          this.emittedAudioPacketsTotal += initAudioOutboxDrainedCount;
        }
      } else {
        const seedAudioPackets = simExports.sim_audio_outbox_len();
        if (seedAudioPackets > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            simExports.memory.buffer,
            simExports.sim_audio_outbox_ptr(),
            seedAudioPackets,
          );
          this.audioTransport.flush(0);
          this.emittedAudioPacketsTotal += seedAudioPackets;
        }
      }

      // 5. Render initial Frame 0 immediately so canvas swapchain is populated before rAF tick 1
      this.stepSingleFrame(0);
      this.lastTtffMs = Math.max(0, performance.now() - bootStartMs);
      if (!this.headless && this.options.visualProofMode) {
        await this.renderer.setVisualDebugMode(
          this.options.visualProofMode,
          this.options.visualProofOptions,
        );
        if (this.paused) {
          this.needsStaticRenderWhilePaused = true;
        }
      }

      if (!this.headless) {
        this.renderer.markBootCurtainDropped?.(
          this.polishEnabled
            ? (stage, count) => {
                this.recordCompileStage(simExports, stage, count);
              }
            : null,
        );
      }
      if (this.polishEnabled) {
        simExports.polish_boot_advance?.(POLISH_BOOT_PHASE_READY, 10_000, 1);
        this.bootCurtainDropped = true;
        this.refreshFeatureTable(simExports);
        this.refreshPolishSnapshotAndLodTiers(simExports);
      }
      this.prevReportedShaderErrors = this.renderDiagnostics.shaderErrors;
      this.lastTtiMs = Math.max(0, performance.now() - bootStartMs);
      this.emitBootProgress('ready', POLISH_BOOT_PHASE_READY, 10_000, 'Ready', true, false);
      return backend;
    } catch (err) {
      await this.dispose().catch(() => {});
      throw err;
    }
  }

  public startLoop(): void {
    if (this.running) return;
    this.running = true;
    // Seed frame clock from the first `rAF(nowMs)` callback to avoid `performance.now()` vs
    // document/worker rAF timeline skew on the first frame after boot, resume, or tab unhide.
    this.lastFrameTimestampMs = null;

    const tick = (nowMs: number): void => {
      this.rafHandle = null;
      if (!this.running) return;
      const rawDtMs =
        this.lastFrameTimestampMs === null ? 0 : Math.max(0, nowMs - this.lastFrameTimestampMs);
      this.lastFrameTimestampMs = nowMs;

      if (this.hidden && this.pendingStepTickQueue.length === 0) {
        // Suspend timer/rAF scheduling completely while tab is hidden (zero busy spin)
        return;
      }

      if (this.paused) {
        if (this.pendingStepTickQueue.length > 0) {
          this.drainPendingStepTicks();
        }
        if (this.needsStaticRenderWhilePaused && !this.headless) {
          this.needsStaticRenderWhilePaused = false;
          const doRecull = this.needsPausedFrustumRecull;
          this.needsPausedFrustumRecull = false;
          try {
            if (doRecull && this.simExports) {
              // Zero stale Wasm `InputFrameState` before paused `dt = 0` recull so pre-pause
              // analog triggers / held latches can never re-trigger during viewport resize.
              const inputPtr = this.simExports.sim_input_ptr();
              const memBuf = this.simExports.memory.buffer;
              if (inputPtr >= 0 && inputPtr + INPUT_FRAME_STATE_BYTES <= memBuf.byteLength) {
                new Uint8Array(memBuf, inputPtr, INPUT_FRAME_STATE_BYTES).fill(0);
              }
              this.syncOverrideAndStepFrameZero(this.simExports);
              this.checkWasmMemoryGrowth(this.simExports);
              this.refreshPolishSnapshotAndLodTiers(this.simExports);
              this.hudTelemetry.visibleInstances = this.simExports.sim_visible_instance_count();
              this.hudTelemetry.activeBuckets = this.simExports.sim_active_bucket_count();
              const animHeaderByteOffset = this.getValidAnimHeaderOffset(this.simExports);
              const navOffsets = this.getValidNavDebugOffsets(this.simExports);
              const debugDrawByteOffset = this.getValidDebugDrawOffset(this.simExports);
              const syncRes = this.renderer.renderFromWasm(
                this.simExports.memory,
                this.simExports.sim_render_header_ptr(),
                {
                  syncCamera: !this.renderer.isCameraPoseOverrideActive(),
                  telemetry: this.hudTelemetry,
                  metaSource: this.syncEntityMetaSource(this.simExports),
                  polishBucketLodTiers: this.polishEnabled
                    ? this.cachedPolishBucketTiers
                    : null,
                  ...(animHeaderByteOffset !== undefined ? { animHeaderByteOffset } : {}),
                  ...(navOffsets ?? {}),
                  ...(debugDrawByteOffset !== undefined
                    ? { debugDrawByteOffset, debugCategoryMask: this.debugDrawMask }
                    : {}),
                },
              );
              this.lastUploadBytes = syncRes.uploadedBytes;
              if (this.renderer.isCameraPoseOverrideActive()) {
                const ov = this.renderer.getCameraOverridePose();
                this.lastCameraPos[0] = ov.position[0];
                this.lastCameraPos[1] = ov.position[1];
                this.lastCameraPos[2] = ov.position[2];
                this.lastCameraQuat[0] = ov.quaternion[0];
                this.lastCameraQuat[1] = ov.quaternion[1];
                this.lastCameraQuat[2] = ov.quaternion[2];
                this.lastCameraQuat[3] = ov.quaternion[3];
              } else {
                this.lastCameraPos[0] = syncRes.cameraPosition[0];
                this.lastCameraPos[1] = syncRes.cameraPosition[1];
                this.lastCameraPos[2] = syncRes.cameraPosition[2];
                this.lastCameraQuat[0] = syncRes.cameraQuat[0];
                this.lastCameraQuat[1] = syncRes.cameraQuat[1];
                this.lastCameraQuat[2] = syncRes.cameraQuat[2];
                this.lastCameraQuat[3] = syncRes.cameraQuat[3];
              }
              this.refreshRenderDiagnostics();
            } else {
              this.renderer.renderCurrentScene(this.hudTelemetry);
              this.refreshRenderDiagnostics();
            }
          } catch (err) {
            this.running = false;
            this.reportRuntimeError(err);
            return;
          }
        }
        if (this.pendingStepTickQueue.length > 0) {
          this.ensureLoopScheduled();
        }
        // Suspend scheduling while paused until resumed, resized, HUD toggled, or stepTicks queued
        return;
      }

      if (rawDtMs > 0.1) {
        const clampedFrameMs = Math.min(250, rawDtMs);
        this.lastFrameTimeMs = clampedFrameMs;
        const instFps = 1000 / clampedFrameMs;
        if (!this.hasFpsSample) {
          this.smoothedFps = instFps;
          this.hasFpsSample = true;
        } else {
          this.smoothedFps = this.smoothedFps * 0.9 + instFps * 0.1;
        }
      }

      const dtSeconds = Math.min(0.1, rawDtMs * 0.001);
      try {
        this.options.onBeforeFrame?.();
        this.stepSingleFrame(dtSeconds);
      } catch (err) {
        this.running = false;
        this.reportRuntimeError(err);
        return;
      }
      this.ensureLoopScheduled();
    };

    this.loopTickFn = tick;
    this.ensureLoopScheduled();
  }

  public stopLoop(): void {
    this.running = false;
    this.loopTickFn = null;
    if (this.rafHandle !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.rafHandle);
      } else {
        clearTimeout(this.rafHandle);
      }
      this.rafHandle = null;
    }
  }

  private ensureLoopScheduled(): void {
    if (
      !this.running ||
      this.rafHandle !== null ||
      this.loopTickFn === null ||
      (this.hidden && this.pendingStepTickQueue.length === 0) ||
      (this.paused &&
        !this.needsStaticRenderWhilePaused &&
        this.pendingStepTickQueue.length === 0)
    ) {
      return;
    }
    this.scheduleNextFrame(this.loopTickFn);
  }

  private checkWasmMemoryGrowth(sim: SimWasmExports): void {
    const currentBuf = sim.memory.buffer;
    if (
      this.lastWasmBuffer !== null &&
      (currentBuf !== this.lastWasmBuffer || currentBuf.byteLength !== this.lastWasmBytes)
    ) {
      this.memoryGrowCount += 1;
      this.lastWasmBuffer = currentBuf;
      this.lastWasmBytes = currentBuf.byteLength;
    }
  }

  /**
   * Executes one deterministic zero-GC engine frame:
   * Input 64B Drain -> Wasm `sim_step_frame` -> Audio SPSC/Pool Enqueue -> WebGPU/WebGL2 Render + HUD.
   */
  public stepSingleFrame(dtSeconds: number): void {
    const sim = this.simExports;
    if (!sim) return;

    // Detect any unexpected Wasm linear memory growth / ArrayBuffer detachment before stepping
    this.checkWasmMemoryGrowth(sim);
    if (!this.paused && this.savedGameplayCamera !== null) {
      this.savedGameplayCamera = null;
    }

    // 1. Atomically drain 64-byte `InputFrameState` into `gerry-sim.wasm`
    const tInputStart = performance.now();
    this.inputTransport.drainIntoWasm(sim.memory.buffer, sim.sim_input_ptr());
    this.applyInjectedInputIfActive(sim);
    this.lastInputDrainUs = Math.max(0, Math.round((performance.now() - tInputStart) * 1000));
    const preStepHeldLo = this.readInputHeldLo(sim);
    const preStepHeldHi = this.readInputHeldHi(sim);
    const preStepLookDx = this.readInputLookDx(sim);
    const preStepLookDy = this.readInputLookDy(sim);
    const axesSnapshot = this.readInputAxesScratch(sim);

    // 2. Pre-step TS gameplay hook + Wasm sim step (lockstep canonical accumulator OR legacy `sim_step_frame(dt)`)
    const prevTickCount = sim.sim_tick_count();
    const gameHost = this.options.gameHost;
    const primaryFixedHook = gameHost?.stepFixedTick ?? gameHost?.fixedUpdate;
    const fixedHook = gameHost?.onBeforeFixedTick ?? primaryFixedHook;
    const useLockstep = Boolean(
      fixedHook &&
        this.gameContext &&
        typeof sim.sim_step_ticks === 'function',
    );

    let gameplayMsAcc = 0;
    let simMsAcc = 0;
    let audioMsAcc = 0;
    let emittedAudioPackets = 0;

    if (!this.paused && this.gameContext) {
      if (useLockstep && fixedHook) {
        const tFramePre = performance.now();
        if (gameHost?.onBeforeFrame) {
          gameHost.onBeforeFrame(dtSeconds, this.gameContext);
        } else {
          gameHost?.beforeStep?.(dtSeconds, this.gameContext);
        }
        gameplayMsAcc += performance.now() - tFramePre;

        const clampedDt = dtSeconds > 0.1 ? 0.1 : dtSeconds < 0 ? 0 : dtSeconds;
        this.fixedAccumulatorS += clampedDt;
        let ticksTaken = 0;

        while (
          this.fixedAccumulatorS >= FIXED_STEP_DT &&
          ticksTaken < MAX_FIXED_TICKS_PER_FRAME
        ) {
          const tGp = performance.now();
          if (gameHost?.onBeforeFixedTick && primaryFixedHook) {
            gameHost.onBeforeFixedTick(FIXED_STEP_DT, ticksTaken, this.gameContext);
            primaryFixedHook(FIXED_STEP_DT, ticksTaken, this.gameContext);
          } else {
            fixedHook(FIXED_STEP_DT, ticksTaken, this.gameContext);
          }
          gameplayMsAcc += performance.now() - tGp;

          const tSim = performance.now();
          sim.sim_step_ticks!(1);
          simMsAcc += performance.now() - tSim;
          this.checkWasmMemoryGrowth(sim);
          this.captureRecentEventsFromWasm(sim);

          const tAud = performance.now();
          const tickAudioCount = sim.sim_audio_outbox_len();
          if (tickAudioCount > 0) {
            this.audioTransport.enqueueBatchFromWasmMemory(
              sim.memory.buffer,
              sim.sim_audio_outbox_ptr(),
              tickAudioCount,
            );
            emittedAudioPackets += tickAudioCount;
            this.emittedAudioPacketsTotal += tickAudioCount;
          }
          audioMsAcc += performance.now() - tAud;

          if (gameHost?.onAfterFixedTick) {
            const tPostTick = performance.now();
            gameHost.onAfterFixedTick(FIXED_STEP_DT, ticksTaken, this.gameContext);
            gameplayMsAcc += performance.now() - tPostTick;
          }

          this.fixedAccumulatorS -= FIXED_STEP_DT;
          ticksTaken += 1;
        }
        if (ticksTaken === MAX_FIXED_TICKS_PER_FRAME && this.fixedAccumulatorS >= FIXED_STEP_DT) {
          this.fixedAccumulatorS = 0;
        }

        const tPresSim = performance.now();
        const presAudioCount = sim.sim_step_frame(0);
        simMsAcc += performance.now() - tPresSim;
        this.checkWasmMemoryGrowth(sim);
        this.captureRecentEventsFromWasm(sim);

        const tPresAud = performance.now();
        if (presAudioCount > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            presAudioCount,
          );
          emittedAudioPackets += presAudioCount;
          this.emittedAudioPacketsTotal += presAudioCount;
        }
        this.audioTransport.flush(sim.sim_tick_count());
        audioMsAcc += performance.now() - tPresAud;

        const tFramePost = performance.now();
        if (gameHost?.onAfterFrame) {
          gameHost.onAfterFrame(dtSeconds, ticksTaken, this.gameContext);
        } else {
          gameHost?.afterStep?.(dtSeconds, this.gameContext);
        }
        gameplayMsAcc += performance.now() - tFramePost;
      } else {
        const tGpBefore = performance.now();
        gameHost?.beforeStep?.(dtSeconds, this.gameContext);
        gameplayMsAcc += performance.now() - tGpBefore;

        const tSim = performance.now();
        emittedAudioPackets = sim.sim_step_frame(dtSeconds);
        simMsAcc += performance.now() - tSim;
        this.checkWasmMemoryGrowth(sim);
        this.captureRecentEventsFromWasm(sim);

        const tGpAfter = performance.now();
        gameHost?.afterStep?.(dtSeconds, this.gameContext);
        gameplayMsAcc += performance.now() - tGpAfter;

        const tAud = performance.now();
        if (emittedAudioPackets > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            emittedAudioPackets,
          );
          this.emittedAudioPacketsTotal += emittedAudioPackets;
        }
        this.audioTransport.flush(sim.sim_tick_count());
        audioMsAcc += performance.now() - tAud;
      }
    } else if (!this.paused) {
      const tSim = performance.now();
      emittedAudioPackets = sim.sim_step_frame(dtSeconds);
      simMsAcc += performance.now() - tSim;
      this.checkWasmMemoryGrowth(sim);
      this.captureRecentEventsFromWasm(sim);

      const tAud = performance.now();
      if (emittedAudioPackets > 0) {
        this.audioTransport.enqueueBatchFromWasmMemory(
          sim.memory.buffer,
          sim.sim_audio_outbox_ptr(),
          emittedAudioPackets,
        );
        this.emittedAudioPacketsTotal += emittedAudioPackets;
      }
      this.audioTransport.flush(sim.sim_tick_count());
      audioMsAcc += performance.now() - tAud;
    } else {
      const tAud = performance.now();
      this.audioTransport.flush(prevTickCount);
      audioMsAcc += performance.now() - tAud;
    }

    const simStepMs = gameplayMsAcc + simMsAcc;
    this.lastSimStepMs = simStepMs;
    this.lastGameplayUs = Math.max(0, Math.round(gameplayMsAcc * 1000));
    this.lastSimStepUs = Math.max(0, Math.round(simMsAcc * 1000));
    this.lastAudioFlushUs = Math.max(0, Math.round(audioMsAcc * 1000));

    const newTickCount = sim.sim_tick_count();
    if (!this.paused && (dtSeconds > 0 || newTickCount !== prevTickCount)) {
      this.recordTickToBugReportRing(
        sim,
        newTickCount,
        dtSeconds,
        preStepHeldLo,
        preStepHeldHi,
        axesSnapshot,
        preStepLookDx,
        preStepLookDy,
      );
    }
    // Skip cold startup pipeline-compile frames (`renderedFrameCount < 6`) and normalize multi-tick
    // catch-up frames by `ticksExecuted` so `p95SimStepMs` tracks steady-state single-tick cost.
    if (!this.paused && dtSeconds > 0 && this.renderedFrameCount >= 6) {
      const ticksExecuted = (newTickCount - prevTickCount) >>> 0;
      if (ticksExecuted > 0) {
        this.oddSimStepRing[this.oddSimStepCount % SAMPLE_RING_CAPACITY] =
          simStepMs / ticksExecuted;
        this.oddSimStepCount += 1;
      } else {
        this.evenInterpRing[this.evenInterpCount % SAMPLE_RING_CAPACITY] = simStepMs;
        this.evenInterpCount += 1;
      }
    }

    // 4. Sample lock-free AudioWorklet telemetry & update Zero-GC HUD snapshot in-place
    this.audioTransport.readTelemetry(this.audioTelemetry);

    const hud = this.hudTelemetry;
    hud.fps = this.smoothedFps;
    hud.frameTimeMs = this.lastFrameTimeMs;
    hud.simTimeMs = simStepMs;
    hud.gpuEncodeMs = this.lastGpuEncodeMs;
    hud.backend = this.renderer.backend;
    hud.runtimeMode = this.hostMode;
    hud.totalEntities = sim.sim_total_entity_count();
    hud.visibleInstances = sim.sim_visible_instance_count();
    hud.activeBuckets = sim.sim_active_bucket_count();
    hud.awakeBodies = sim.sim_awake_body_count();
    hud.activeAudioVoices = this.audioTelemetry.activeVoices;
    hud.audioQuantumUs = this.audioTelemetry.quantumUs;
    hud.uploadBytesPerFrame = this.lastUploadBytes;
    hud.vramTexturesBytes = this.renderer.streamer.vramUsedBytes;

    // 5. Refresh Polish snapshot & O(1) bucket LOD tiers, then execute zero-copy Wasm arena sync + render
    if (this.polishEnabled) {
      if (!this.headless) {
        const curSpecs = this.renderer.getCohortLodSpecs?.();
        if (curSpecs && curSpecs !== this.lastSyncedCohortLodSpecs) {
          this.syncPolishCohortLodSpecsToWasm(sim);
        }
      }
      this.refreshPolishSnapshotAndLodTiers(sim);
    }

    if (!this.headless) {
      if (!this.paused) {
        this.renderer.staticWorld?.updateAnimations?.(dtSeconds);
      }
      const vfxUpdateFn = (
        this.renderer as unknown as { updateVfx?: (dt: number) => unknown }
      ).updateVfx;
      vfxUpdateFn?.call(this.renderer, this.paused ? 0 : dtSeconds);
      const tGpuSyncStart = performance.now();
      const animHeaderByteOffset = this.getValidAnimHeaderOffset(sim);
      const navOffsets = this.getValidNavDebugOffsets(sim);
      const debugDrawByteOffset = this.getValidDebugDrawOffset(sim);
      const tGpuEncodeStart = performance.now();
      const syncRes = this.renderer.renderFromWasm(
        sim.memory,
        sim.sim_render_header_ptr(),
        {
          syncCamera: !this.renderer.isCameraPoseOverrideActive(),
          telemetry: hud,
          metaSource: this.syncEntityMetaSource(sim),
          polishBucketLodTiers: this.polishEnabled ? this.cachedPolishBucketTiers : null,
          ...(animHeaderByteOffset !== undefined ? { animHeaderByteOffset } : {}),
          ...(navOffsets ?? {}),
          ...(debugDrawByteOffset !== undefined
            ? { debugDrawByteOffset, debugCategoryMask: this.debugDrawMask }
            : {}),
        },
      );
      const tGpuEnd = performance.now();
      this.lastGpuSyncUs = Math.max(0, Math.round((tGpuEncodeStart - tGpuSyncStart) * 1000));
      this.lastGpuEncodeUs = Math.max(0, Math.round((tGpuEnd - tGpuEncodeStart) * 1000));
      this.lastGpuEncodeMs = tGpuEnd - tGpuEncodeStart;
      this.recordEncodeSampleUs(this.lastGpuEncodeUs);
      this.lastUploadBytes = syncRes.uploadedBytes;
      if (this.renderer.isCameraPoseOverrideActive()) {
        const ov = this.renderer.getCameraOverridePose();
        this.lastCameraPos[0] = ov.position[0];
        this.lastCameraPos[1] = ov.position[1];
        this.lastCameraPos[2] = ov.position[2];
        this.lastCameraQuat[0] = ov.quaternion[0];
        this.lastCameraQuat[1] = ov.quaternion[1];
        this.lastCameraQuat[2] = ov.quaternion[2];
        this.lastCameraQuat[3] = ov.quaternion[3];
      } else {
        this.lastCameraPos[0] = syncRes.cameraPosition[0];
        this.lastCameraPos[1] = syncRes.cameraPosition[1];
        this.lastCameraPos[2] = syncRes.cameraPosition[2];
        this.lastCameraQuat[0] = syncRes.cameraQuat[0];
        this.lastCameraQuat[1] = syncRes.cameraQuat[1];
        this.lastCameraQuat[2] = syncRes.cameraQuat[2];
        this.lastCameraQuat[3] = syncRes.cameraQuat[3];
      }
      this.refreshRenderDiagnostics();
      if (this.polishEnabled && this.bootCurtainDropped) {
        const curErrs = this.renderDiagnostics.shaderErrors;
        if (curErrs > this.prevReportedShaderErrors) {
          this.recordCompileStage(
            sim,
            POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS,
            curErrs - this.prevReportedShaderErrors,
          );
          this.prevReportedShaderErrors = curErrs;
        }
      }
    }

    if (this.polishEnabled && !this.paused && dtSeconds > 0) {
      if (
        this.residencyAdapter &&
        this.lastResidencyAdvanceFrame !== this.renderedFrameCount
      ) {
        this.lastResidencyAdvanceFrame = this.renderedFrameCount;
        this.residencyAdapter.advanceFrame?.(this.renderedFrameCount);
      }
      const frameMs = this.hasFpsSample
        ? this.lastFrameTimeMs
        : Math.max(dtSeconds * 1000, simStepMs + this.lastGpuEncodeMs);
      const frameUs = Math.max(1, Math.round(frameMs * 1000));
      const simUs = Math.max(0, Math.round(simStepMs * 1000));
      const gpuUs = Math.max(0, Math.round(this.frameStatsScratch.gpuPassUs));
      sim.polish_record_frame_timing?.(frameUs, simUs, gpuUs);
      this.refreshPolishSnapshotAndLodTiers(sim);
      this.applyPolishGovernorToRenderer();
    }
    this.renderedFrameCount += 1;

    // 6. Optional <=30 Hz UI state & <=15 Hz Nav/AI snapshot emissions (Mode A worker bridge / host callbacks)
    if (this.options.onUiStateSnapshot || this.options.onNavSnapshot || this.options.onAiSnapshot) {
      const nowMs = performance.now();
      if (
        this.options.onUiStateSnapshot &&
        (this.lastUiEmitMs < 0 || nowMs - this.lastUiEmitMs >= 33.3)
      ) {
        this.lastUiEmitMs = nowMs;
        this.readUiStateInto(this.uiStateScratch);
        this.options.onUiStateSnapshot(new Float32Array(this.uiStateScratch));
      }
      if (
        this.options.onNavSnapshot &&
        (this.lastNavEmitMs < 0 || nowMs - this.lastNavEmitMs >= 66.7)
      ) {
        this.lastNavEmitMs = nowMs;
        const navSnap = this.getNavSnapshot();
        if (navSnap.info !== null || navSnap.stats !== null) {
          this.options.onNavSnapshot(navSnap);
        }
      }
      if (
        this.options.onAiSnapshot &&
        (this.lastAiEmitMs < 0 || nowMs - this.lastAiEmitMs >= 66.7)
      ) {
        this.lastAiEmitMs = nowMs;
        const aiSnap = this.getAiSnapshot();
        if (aiSnap.info !== null || aiSnap.stats !== null) {
          this.options.onAiSnapshot(aiSnap);
        }
      }
    }
  }

  public setCollisionDebug(enabled: boolean): void {
    if (enabled && this.simExports && this.renderer.collisionDebug.lineSegmentCount === 0) {
      const count = this.simExports.sim_static_collider_count();
      if (count > 0) {
        this.renderer.collisionDebug.buildFromWasmBoxes(
          this.simExports.memory,
          this.simExports.sim_static_collider_ptr(),
          count,
          8,
        );
      }
    }
    this.renderer.setCollisionDebug(enabled);
  }

  public setNavDebug(config: boolean | NavDebugLayerOptions): void {
    if (typeof config !== 'boolean') {
      if (config.slot !== undefined) {
        this.navDebugSlot = Math.max(0, Math.min(3, config.slot | 0));
      }
      if (config.layer !== undefined) {
        this.navDebugLayer = Math.max(
          NavDebugLayer.Cost,
          Math.min(NavDebugLayer.Overlay, config.layer | 0),
        );
      }
    }
    this.renderer.setNavDebug(config);
  }

  public setDebugDraw(enabled: boolean, categoryMask?: number): void {
    if (categoryMask !== undefined) {
      this.debugDrawMask = categoryMask >>> 0;
    }
    this.renderer.setDebugDraw(enabled, categoryMask);
  }

  public readUiStateInto(out: Float32Array = new Float32Array(GAME_UI_SLOTS)): Float32Array {
    if (
      this.gameContext &&
      this.options.gameHost?.readUiState?.(this.gameContext, out) === true
    ) {
      return out;
    }
    const sim = this.simExports;
    if (!sim) return out;
    let uiPtr = typeof sim.sim_ui_state_ptr === 'function' ? sim.sim_ui_state_ptr() : 0;
    if (uiPtr === 0) {
      uiPtr = this.featureTable.get(SimFeatureId.Game)?.ptr ?? 0;
    }
    if (uiPtr > 0 && uiPtr + GAME_UI_SLOTS * 4 <= sim.memory.buffer.byteLength) {
      out.set(new Float32Array(sim.memory.buffer, uiPtr, GAME_UI_SLOTS));
    }
    return out;
  }

  private readAiBudgetAt(dv: DataView, budgetOff: number): EngineAiBudgetSnapshot {
    const pOff = budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodPeriodTicks;
    return {
      qualityTier: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.qualityTier, true),
      losRaysPerTick: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.losRaysPerTick, true),
      aiThinkPerTick: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.aiThinkPerTick, true),
      astarExpansionsPerTick: dv.getUint32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.astarExpansionsPerTick,
        true,
      ),
      navSliceCells: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.navSliceCells, true),
      avoidMaxNear: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.avoidMaxNear, true),
      avoidKCand: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.avoidKCand, true),
      maxAgents: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.maxAgents, true),
      noiseEventsPerTick: dv.getUint32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.noiseEventsPerTick,
        true,
      ),
      attackTokens: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.attackTokens, true),
      lodFullRadiusM: dv.getFloat32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodFullRadiusM, true),
      lodReducedRadiusM: dv.getFloat32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodReducedRadiusM,
        true,
      ),
      lodCrowdRadiusM: dv.getFloat32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodCrowdRadiusM,
        true,
      ),
      lodPeriodTicks: [
        dv.getUint8(pOff),
        dv.getUint8(pOff + 1),
        dv.getUint8(pOff + 2),
        dv.getUint8(pOff + 3),
      ],
      debugMask: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.debugMask, true),
    };
  }

  private readAiStatsAt(dv: DataView, statsOff: number): EngineAiStatsSnapshot {
    const lOff = statsOff + AI_STATS_BYTE_OFFSETS.lodCounts;
    return {
      activeAgents: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.activeAgents, true),
      targetableEntities: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.targetableEntities, true),
      thinksThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.thinksThisTick, true),
      losRaysThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.losRaysThisTick, true),
      noiseEventsThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.noiseEventsThisTick, true),
      astarExpansionsThisTick: dv.getUint32(
        statsOff + AI_STATS_BYTE_OFFSETS.astarExpansionsThisTick,
        true,
      ),
      attackTokensActive: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.attackTokensActive, true),
      tick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.tick, true),
      lodCounts: [
        dv.getUint32(lOff, true),
        dv.getUint32(lOff + 4, true),
        dv.getUint32(lOff + 8, true),
        dv.getUint32(lOff + 12, true),
      ],
      flightRecordCursor: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.flightRecordCursor, true),
      debugPrimitivesWritten: dv.getUint32(
        statsOff + AI_STATS_BYTE_OFFSETS.debugPrimitivesWritten,
        true,
      ),
      thinksDeferred: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.thinksDeferred, true),
    };
  }

  private resolveAiInfoPtr(sim: SimWasmExports): number {
    const directPtr = typeof sim.sim_ai_info_ptr === 'function' ? sim.sim_ai_info_ptr() >>> 0 : 0;
    if (directPtr > 0) return directPtr;
    return this.featureTable.get(SimFeatureId.Ai)?.ptr ?? 0;
  }

  public readAiInfo(): EngineAiInfoSnapshot | null {
    const sim = this.simExports;
    if (!sim) return null;
    const ptr = this.resolveAiInfoPtr(sim);
    const memBuf = sim.memory.buffer;
    if (ptr <= 0 || ptr + AI_INFO_BYTES > memBuf.byteLength) return null;
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.magic, true);
    const version = dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.version, true);
    if (magic !== AI_INFO_MAGIC || version !== AI_ABI_VERSION) return null;
    return {
      magic,
      version,
      flags: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.flags, true),
      agentCapacity: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.agentCapacity, true),
      factionCount: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.factionCount, true),
      archetypeCount: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.archetypeCount, true),
      debugMask: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.debugMask, true),
      flightRecordCapacity: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.flightRecordCapacity, true),
      budget: this.readAiBudgetAt(dv, ptr + AI_INFO_BYTE_OFFSETS.budget),
      stats: this.readAiStatsAt(dv, ptr + AI_INFO_BYTE_OFFSETS.stats),
    };
  }

  public readAiStats(): EngineAiStatsSnapshot | null {
    const sim = this.simExports;
    if (!sim) return null;
    const memBuf = sim.memory.buffer;
    const directStatsPtr =
      typeof sim.sim_ai_stats_ptr === 'function' ? sim.sim_ai_stats_ptr() >>> 0 : 0;
    if (directStatsPtr > 0 && directStatsPtr + AI_STATS_BYTES <= memBuf.byteLength) {
      return this.readAiStatsAt(this.getMemoryDataView(memBuf), directStatsPtr);
    }
    const info = this.readAiInfo();
    return info ? info.stats : null;
  }

  public readFlightRecords(out: EngineAiFlightRecord[] = []): EngineAiFlightRecord[] {
    out.length = 0;
    const sim = this.simExports;
    if (!sim) return out;
    const memBuf = sim.memory.buffer;
    const aiInfo = this.readAiInfo();
    const aiStats = aiInfo?.stats ?? this.readAiStats();

    let ringPtr = typeof sim.sim_ai_flight_ptr === 'function' ? sim.sim_ai_flight_ptr() >>> 0 : 0;
    let ringCap = Math.min(
      aiInfo && aiInfo.flightRecordCapacity > 0
        ? aiInfo.flightRecordCapacity
        : AI_FLIGHT_RECORD_CAPACITY,
      AI_FLIGHT_RECORD_CAPACITY,
    );

    if (ringPtr === 0) {
      const feature = this.featureTable.get(SimFeatureId.Ai);
      if (
        feature &&
        feature.ptr > 0 &&
        feature.len >= AI_INFO_BYTES + AI_FLIGHT_RECORD_BYTES
      ) {
        ringPtr = feature.ptr + AI_INFO_BYTES;
        ringCap = Math.min(
          ringCap,
          Math.floor((feature.len - AI_INFO_BYTES) / AI_FLIGHT_RECORD_BYTES),
        );
      }
    }

    if (ringPtr <= 0 || ringCap <= 0 || ringPtr + ringCap * AI_FLIGHT_RECORD_BYTES > memBuf.byteLength) {
      return out;
    }

    const dv = this.getMemoryDataView(memBuf);
    const cursor = aiStats ? aiStats.flightRecordCursor >>> 0 : ringCap;
    const validCount = Math.min(cursor, ringCap);
    const startIdx = cursor - validCount;

    for (let i = 0; i < validCount; i++) {
      const slot = (startIdx + i) % ringCap;
      const off = ringPtr + slot * AI_FLIGHT_RECORD_BYTES;
      const kind = dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.kind);
      if (kind === AiFlightRecordKind.None) continue;
      const posOff = off + AI_FLIGHT_RECORD_BYTE_OFFSETS.pos;
      out.push({
        tick: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.tick, true),
        entity: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.entity, true),
        kind,
        brainKind: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.brainKind),
        fromState: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.fromState),
        toState: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.toState),
        target: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.target, true),
        pos: [
          dv.getFloat32(posOff, true),
          dv.getFloat32(posOff + 4, true),
          dv.getFloat32(posOff + 8, true),
        ],
        value: dv.getFloat32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.value, true),
      });
    }
    return out;
  }

  public getAiSnapshot(): EngineAiSnapshot {
    const info = this.readAiInfo();
    const stats = info?.stats ?? this.readAiStats();
    const flightRecords = stats !== null ? this.readFlightRecords() : [];
    return { info, stats, flightRecords };
  }

  public getAiApi(): EngineAiBridgeApi {
    return {
      readInfo: () => this.readAiInfo(),
      readStats: () => this.readAiStats(),
      readFlightRecords: (out) => this.readFlightRecords(out),
    };
  }

  public getNavSnapshot(): EngineNavSnapshot {
    const nav = this.getNavApi();
    return {
      info: nav.readInfo(),
      stats: nav.readStats(),
    };
  }

  public getGameBridgeApi(): EngineGameBridgeApi {
    return {
      sim: this.simExports,
      abiVersion: this.abiVersion,
      features: this.featureTable,
      readUiState: (out) => this.readUiStateInto(out),
      readAiInfo: () => this.readAiInfo(),
      readAiStats: () => this.readAiStats(),
      readFlightRecords: (out) => this.readFlightRecords(out),
      readSliceState: (): EngineSliceStateSnapshot | null => {
        const sim = this.simExports;
        if (!sim || typeof sim.sim_slice_state_ptr !== 'function') return null;
        const ptr = sim.sim_slice_state_ptr();
        if (ptr <= 0 || ptr + SLICE_STATE_HEADER_BYTES > sim.memory.buffer.byteLength) {
          return null;
        }
        const u32 = new Uint32Array(sim.memory.buffer, ptr, SLICE_STATE_HEADER_BYTES >>> 2);
        const f32 = new Float32Array(sim.memory.buffer, ptr, SLICE_STATE_HEADER_BYTES >>> 2);
        const magic = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.magic >>> 2] ?? 0;
        if (magic !== SLICE_STATE_MAGIC) return null;
        return {
          magic,
          tick: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.tick >>> 2] ?? 0,
          phase: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.phase >>> 2] ?? 0,
          hp: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.hp >>> 2] ?? 0,
          hpMax: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.hpMax >>> 2] ?? 0,
          score: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.score >>> 2] ?? 0,
          kills: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.kills >>> 2] ?? 0,
          bulletsAlive: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.bulletsAlive >>> 2] ?? 0,
          wave: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.wave >>> 2] ?? 0,
          bossHp: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.bossHp >>> 2] ?? 0,
          bossHpMax: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.bossHpMax >>> 2] ?? 0,
          pulseCdS: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.pulseCdS >>> 2] ?? 0,
          dashCdS: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.dashCdS >>> 2] ?? 0,
          doorProgress: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.doorProgress >>> 2] ?? 0,
          flags: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.flags >>> 2] ?? 0,
          enemiesAlive: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.enemiesAlive >>> 2] ?? 0,
        };
      },
    };
  }

  public getNavApi(): EngineNavApi {
    return {
      configure: (originX, originZ, cellM, w, h) =>
        this.simExports?.sim_nav_configure?.(originX, originZ, cellM, w, h) ?? 0,
      setGoal: (x, z, slot = 0, flags = 0) =>
        this.simExports?.sim_nav_set_goal?.(slot, x, z, flags) ?? 0,
      addGoal: (slot, x, z) =>
        this.simExports?.sim_nav_goal_add?.(slot, x, z) ?? 0,
      releaseGoal: (slot) => {
        this.simExports?.sim_nav_release?.(slot);
      },
      stampCircle: (cx, cz, r, cost, id): number => {
        let stampId: number;
        if (id !== undefined) {
          stampId = id >>> 0;
        } else {
          const seq = this.nextNavStampId;
          this.nextNavStampId = seq >= 0x3fff_ffff ? 1 : seq + 1;
          stampId = (CORE_STAMP_ID_NAMESPACE | seq) >>> 0;
        }
        this.simExports?.sim_nav_stamp_circle?.(stampId, cx, cz, r, cost);
        return stampId;
      },
      unstamp: (id) => {
        this.simExports?.sim_nav_unstamp?.(id);
      },
      setAvoidance: (enabled, nearRadius = 38, maxAgents = 4096) => {
        this.simExports?.sim_nav_set_avoidance?.(
          nearRadius,
          enabled ? maxAgents : 0,
          enabled ? 1 : 0,
        );
      },
      readInfo: (): NavInfoSnapshot | null => {
        const sim = this.simExports;
        if (!sim) return null;
        const ptr =
          (typeof sim.sim_nav_info_ptr === 'function' ? sim.sim_nav_info_ptr() >>> 0 : 0) ||
          (this.featureTable.get(SimFeatureId.Nav)?.ptr ?? 0);
        if (ptr <= 0 || ptr + NAV_INFO_BYTES > sim.memory.buffer.byteLength) return null;
        const dv = this.getMemoryDataView(sim.memory.buffer);
        const magic = dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.magic, true);
        const version = dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.version, true);
        if (magic !== NAV_INFO_MAGIC || version !== GERRY_ABI_VERSION) return null;
        return {
          width: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.w, true),
          height: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.h, true),
          cellMeters: dv.getFloat32(ptr + NAV_INFO_BYTE_OFFSETS.cellM, true),
          originX: dv.getFloat32(ptr + NAV_INFO_BYTE_OFFSETS.originX, true),
          originZ: dv.getFloat32(ptr + NAV_INFO_BYTE_OFFSETS.originZ, true),
          slotsLive: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.slotsLive, true),
          flags: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.flags, true),
          version,
          gridHashLo: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.gridHashLo, true),
          gridHashHi: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.gridHashHi, true),
        };
      },
      readStats: (): EngineNavStatsSnapshot | null => {
        const sim = this.simExports;
        if (!sim || typeof sim.sim_nav_stats_ptr !== 'function') return null;
        const ptr = sim.sim_nav_stats_ptr() >>> 0;
        if (ptr <= 0 || ptr + NAV_STATS_BYTES > sim.memory.buffer.byteLength) return null;
        const dv = this.getMemoryDataView(sim.memory.buffer);
        const slicesBase = ptr + NAV_STATS_BYTE_OFFSETS.slicesPending;
        const slicesPendingAll: readonly [number, number, number, number] = [
          dv.getUint32(slicesBase, true),
          dv.getUint32(slicesBase + 4, true),
          dv.getUint32(slicesBase + 8, true),
          dv.getUint32(slicesBase + 12, true),
        ];
        return {
          cellsExpanded: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.cellsExpanded, true),
          flowCells: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.flowCells, true),
          slicesPending: slicesPendingAll[0],
          slicesPendingAll,
          nearAgents: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.nearAgents, true),
          hashCandidates: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.hashCandidates, true),
          arenaPeakBytes: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.arenaPeakBytes, true),
          tick: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.tick, true),
          ringOverflowDropped: dv.getUint32(
            ptr + NAV_STATS_EXT_BYTE_OFFSETS.ringOverflowDropped,
            true,
          ),
          cmdQueueDropped: dv.getUint32(ptr + NAV_STATS_EXT_BYTE_OFFSETS.cmdQueueDropped, true),
        };
      },
    };
  }

  public setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.needsStaticRenderWhilePaused = true;
    } else {
      this.needsStaticRenderWhilePaused = false;
      this.needsPausedFrustumRecull = false;
      this.lastFrameTimestampMs = null;
    }
    this.ensureLoopScheduled();
  }

  public setVisibilityHidden(hidden: boolean): void {
    this.hidden = hidden;
    if (!hidden) {
      this.lastFrameTimestampMs = null;
      if (this.paused) {
        this.needsStaticRenderWhilePaused = true;
      }
      this.ensureLoopScheduled();
    }
  }

  /** Sole-producer audio bus gain dispatch (preserves SPSC single-writer invariant). */
  public setBusGain(busId: number, linearGain: number): void {
    const words = this.audioEncoder.encodeSetBusGain(busId, linearGain);
    this.audioTransport.enqueuePacketWords(words, 0);
    const tick = this.simExports ? this.simExports.sim_tick_count() : 0;
    this.audioTransport.flush(tick);
  }

  public resize(width: number, height: number, pixelRatio = 1): void {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    this.currentViewportWidth = safeW;
    this.currentViewportHeight = safeH;
    this.currentPixelRatio = pixelRatio;
    if (!this.headless && (!this.renderer.isInitialized || !this.simExports)) {
      this.pendingResize = { width: safeW, height: safeH, pixelRatio };
    }
    if (!this.headless) {
      this.renderer.resize(safeW, safeH, pixelRatio);
    }
    this.syncCameraProjectionToWasm(safeW, safeH);
    if (this.polishEnabled && this.simExports) {
      this.syncPolishCullPolicyToWasm(this.simExports, safeW, safeH, pixelRatio, true);
    }
    if (this.paused) {
      if (this.simExports) {
        this.needsPausedFrustumRecull = true;
      }
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public isLockCullEnabled(): boolean {
    return this.lockCullEnabled;
  }

  public setLockCull(locked: boolean): void {
    const next = Boolean(locked);
    this.lockCullEnabled = next;
    if (this.polishEnabled && this.simExports) {
      this.enqueuePolishLockCullCommand(this.simExports, next);
      if (this.paused) {
        this.needsPausedFrustumRecull = true;
        this.needsStaticRenderWhilePaused = true;
        this.ensureLoopScheduled();
      }
    }
  }

  public setPolishGovernorMode(mode: PolishGovernorModeName): void {
    this.governorMode = mode;
    const explicitDeterministic = Boolean(
      this.headless ||
        this.options.deterministic ||
        this.options.replay ||
        this.options.polish?.governor?.deterministicLock,
    );
    this.isDeterministicLock = explicitDeterministic || mode === 'off';
    if (this.polishEnabled && this.simExports) {
      this.syncPolishGovernorConfigToWasm(this.simExports);
      this.applyPolishGovernorToRenderer();
    }
  }

  public getMetricsSnapshot(): EngineRuntimeMetrics {
    const sim = this.simExports;
    this.audioTransport.readTelemetry(this.audioTelemetry);
    if (!this.headless) {
      this.refreshRenderDiagnostics();
    }
    if (sim && this.polishEnabled) {
      this.refreshPolishSnapshotFields(sim);
    }
    const simHeapUsedBytes =
      sim && typeof sim.sim_heap_used_bytes === 'function'
        ? sim.sim_heap_used_bytes() >>> 0
        : 0;
    if (sim && typeof sim.sim_voice_occlusion === 'function') {
      const sampled = sim.sim_voice_occlusion(this.lastVoiceProbeId);
      if (Number.isFinite(sampled)) {
        this.lastVoiceOcclusion = sampled;
      }
    }
    const pm = this.polishMetricsScratch;
    const hasPolishSnap = this.polishEnabled && this.polishSnapshotValid;
    return {
      fps: this.smoothedFps,
      frameTimeMs: this.lastFrameTimeMs,
      simStepMs: this.lastSimStepMs,
      gpuEncodeMs: this.lastGpuEncodeMs,
      inputDrainUs: this.lastInputDrainUs,
      gameplayUs: this.lastGameplayUs,
      simStepUs: this.lastSimStepUs,
      audioFlushUs: this.lastAudioFlushUs,
      gpuSyncUs: this.lastGpuSyncUs,
      gpuEncodeUs: this.lastGpuEncodeUs,
      p50SimStepMs: computePercentileFromRing(this.oddSimStepRing, this.oddSimStepCount, 0.5),
      p95SimStepMs: computePercentileFromRing(this.oddSimStepRing, this.oddSimStepCount, 0.95),
      oddTickSampleCount: this.oddSimStepCount,
      evenInterpSampleCount: this.evenInterpCount,
      p95EvenInterpMs: computePercentileFromRing(this.evenInterpRing, this.evenInterpCount, 0.95),
      frameIndex: this.renderedFrameCount,
      simTickCount: sim ? sim.sim_tick_count() : 0,
      totalEntities: sim ? sim.sim_total_entity_count() : 0,
      visibleInstances: sim ? sim.sim_visible_instance_count() : 0,
      activeBuckets: sim ? sim.sim_active_bucket_count() : 0,
      awakeBodies: sim ? sim.sim_awake_body_count() : 0,
      frameArenaUsedBytes: sim ? sim.sim_frame_arena_used_bytes() : 0,
      simHeapUsedBytes,
      lastAcousticRaysCast: sim ? sim.sim_last_acoustic_rays_cast() : 0,
      lastVoiceOcclusion: this.lastVoiceOcclusion,
      wasmMemoryBytes: sim ? sim.memory.buffer.byteLength : 0,
      memoryGrowCount: this.memoryGrowCount,
      emittedAudioPacketsTotal: this.emittedAudioPacketsTotal,
      activeAudioVoices: this.audioTelemetry.activeVoices,
      audioQuantumUs: this.audioTelemetry.quantumUs,
      audioUnderruns: this.audioTelemetry.underrunCount,
      uploadBytesPerFrame: this.lastUploadBytes,
      vramTexturesBytes: this.renderer.streamer.vramUsedBytes,
      drawCalls: this.renderDiagnostics.drawCalls,
      triangles: this.renderDiagnostics.triangles,
      staticWorldDrawCalls: this.renderDiagnostics.staticWorldDrawCalls,
      activeLights: this.renderDiagnostics.activeLights,
      activeDecals: this.renderDiagnostics.activeDecals,
      shaderErrors: this.renderDiagnostics.shaderErrors,
      directDrawCalls: this.frameStatsScratch.directDrawCalls,
      indirectDrawCalls: this.frameStatsScratch.indirectDrawCalls,
      totalDrawCalls: this.frameStatsScratch.totalDrawCalls,
      ...(this.lastTtffMs >= 0 ? { ttffMs: this.lastTtffMs } : {}),
      ...(this.lastTtiMs >= 0 ? { ttiMs: this.lastTtiMs } : {}),
      ...(this.lastWarmupMs >= 0 ? { warmupMs: this.lastWarmupMs } : {}),
      compileCanvas2d: hasPolishSnap ? pm.compileCanvas2d : this.compileCounts[0],
      compileMeshLoad: hasPolishSnap ? pm.compileMeshLoad : this.compileCounts[1],
      compileSurfaceAdd: hasPolishSnap ? pm.compileSurfaceAdd : this.compileCounts[2],
      compileDrawMiss: hasPolishSnap ? pm.compileDrawMiss : this.compileCounts[3],
      compileAsyncSpec: hasPolishSnap ? pm.compileAsyncSpec : this.compileCounts[4],
      ...(hasPolishSnap
        ? {
            frameP50Ms: pm.frameP50Ms,
            frameP95Ms: pm.frameP95Ms,
            frameP99Ms: pm.frameP99Ms,
            frameMaxMs: pm.frameMaxMs,
            gpuP95Ms: pm.gpuP95Ms,
            hitchCount: pm.hitchCount,
            polishGovernorTier: pm.polishGovernorTier,
            polishRenderScale: pm.polishRenderScale,
            polishLodBias: pm.polishLodBias,
            polishVfxBudgetScale: pm.polishVfxBudgetScale,
            polishBoundClassification: pm.polishBoundClassification,
            polishVramUsedKiB: pm.polishVramUsedKiB,
            polishVramBudgetKiB: pm.polishVramBudgetKiB,
            polishEvictions: pm.polishEvictions,
            polishSubpixelCulled: pm.polishSubpixelCulled,
            polishResidencyInFlight: pm.polishResidencyInFlight,
            simP95Us: pm.simP95Us,
            encodeP95Us: pm.encodeP95Us,
            postRebuildMissCount: pm.postRebuildMissCount,
          }
        : {}),
      gpuDeviceLostCount: this.deviceLostCount,
      gpuDeviceRecoveryCount: this.deviceRecoveryCount,
      ...this.pickOptionalRenderDiagnostics(),
      cameraPosition: [...this.lastCameraPos],
      cameraQuat: [...this.lastCameraQuat],
      backend: this.renderer.backend,
      simdTier: this.simdTier,
      hostMode: this.hostMode,
      paused: this.paused,
    };
  }

  public getManifestMeta(): WorkerManifestMeta | undefined {
    return this.options.gameHost?.getManifestMeta?.();
  }

  public enqueueGameCommand(name: string, payload?: unknown): void {
    if (this.pendingCommandsForBugRing.length < 64) {
      this.pendingCommandsForBugRing.push(
        payload !== undefined ? { name, payload } : { name },
      );
    }
    this.options.gameHost?.enqueueCommand?.(name, payload);
  }

  public async handleGameRpc(name: string, payload?: unknown): Promise<unknown> {
    const handler = this.options.gameHost?.handleRpc;
    if (typeof handler !== 'function') {
      throw new Error(`Game host does not implement handleRpc() (name=${name})`);
    }
    return await handler.call(this.options.gameHost, name, payload);
  }

  public injectInput(frame: InspectorInputInjection | null): void {
    if (frame === null) {
      this.injectedInputFrame = null;
      return;
    }
    let heldLo = 0;
    let heldHi = 0;
    if (frame.heldActions) {
      for (let i = 0; i < frame.heldActions.length; i++) {
        const id = frame.heldActions[i]! | 0;
        if (id >= 0 && id < 32) heldLo = (heldLo | (1 << id)) >>> 0;
        else if (id >= 32 && id < 64) heldHi = (heldHi | (1 << (id - 32))) >>> 0;
      }
    }
    let pressedLo = 0;
    let pressedHi = 0;
    if (frame.pressedActions) {
      for (let i = 0; i < frame.pressedActions.length; i++) {
        const id = frame.pressedActions[i]! | 0;
        if (id >= 0 && id < 32) pressedLo = (pressedLo | (1 << id)) >>> 0;
        else if (id >= 32 && id < 64) pressedHi = (pressedHi | (1 << (id - 32))) >>> 0;
      }
    }
    let releasedLo = 0;
    let releasedHi = 0;
    if (frame.releasedActions) {
      for (let i = 0; i < frame.releasedActions.length; i++) {
        const id = frame.releasedActions[i]! | 0;
        if (id >= 0 && id < 32) releasedLo = (releasedLo | (1 << id)) >>> 0;
        else if (id >= 32 && id < 64) releasedHi = (releasedHi | (1 << (id - 32))) >>> 0;
      }
    }
    this.injectedInputFrame = {
      heldLo,
      heldHi,
      pressedLo,
      pressedHi,
      releasedLo,
      releasedHi,
      mouseDx: frame.mouseDx ?? 0,
      mouseDy: frame.mouseDy ?? 0,
      wheel: frame.wheel ?? 0,
      axes: [
        frame.axes?.[0] ?? 0,
        frame.axes?.[1] ?? 0,
        frame.axes?.[2] ?? 0,
        frame.axes?.[3] ?? 0,
        frame.axes?.[4] ?? 0,
        frame.axes?.[5] ?? 0,
      ],
      statusFlags: frame.statusFlags,
      remainingTicks:
        frame.durationTicks !== undefined && Number.isFinite(frame.durationTicks)
          ? Math.max(1, Math.trunc(frame.durationTicks))
          : null,
    };
  }

  public setCameraPoseOverride(
    pos: readonly [number, number, number] | null,
    targetOrQuat?: readonly [number, number, number] | readonly [number, number, number, number],
  ): void {
    if (pos === null) {
      this.renderer.clearCameraPoseOverride();
      if (this.simExports && this.savedGameplayCamera !== null) {
        const g = this.savedGameplayCamera;
        this.simExports.sim_set_camera_projection(g.fovYRad, g.aspect, g.near, g.far);
        this.enqueueWasmCameraCommand(this.simExports, g.pos, g.quat, g.builtin);
        this.savedGameplayCamera = null;
      }
      if (this.paused) {
        if (this.simExports) {
          this.needsPausedFrustumRecull = true;
        }
        this.needsStaticRenderWhilePaused = true;
        this.ensureLoopScheduled();
      }
      return;
    }
    this.renderer.setCameraPoseOverride(pos, targetOrQuat ?? [0, 0, 0, 1]);
    if (this.paused) {
      if (this.simExports) {
        this.needsPausedFrustumRecull = true;
      }
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public setCameraProjection(
    mode: CameraProjectionMode,
    options?: CameraProjectionOptions,
  ): void {
    this.renderer.setCameraProjection(mode, options);
    this.syncCameraProjectionToWasm(
      this.currentViewportWidth,
      this.currentViewportHeight,
    );
    if (this.polishEnabled && this.simExports) {
      this.syncPolishCullPolicyToWasm(
        this.simExports,
        this.currentViewportWidth,
        this.currentViewportHeight,
        this.currentPixelRatio,
        true,
      );
    }
    if (this.paused) {
      if (this.simExports) {
        this.needsPausedFrustumRecull = true;
      }
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public async setVisualDebugMode(
    mode: VisualDebugMode | null,
    options?: VisualDebugOptions,
  ): Promise<VisualProofCapabilityResult> {
    if (this.headless) {
      return {
        supported: false,
        mode: mode ?? 'pbr',
        reason: 'Visual debug modes require a non-headless renderer',
        drawCallsAdded: 0,
      };
    }
    const result = await this.renderer.setVisualDebugMode(mode, options);
    if (this.paused && result.supported) {
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
    return result;
  }

  public flushGpuWork(): Promise<void> {
    if (this.headless) return Promise.resolve();
    return this.renderer.flushGpuWork();
  }

  public setOverlaysVisible(opts: RendererOverlaysVisibility): void {
    if (opts.hud !== undefined) {
      this.setHudEnabled(opts.hud);
    }
    if (opts.debug !== undefined && !this.headless) {
      this.renderer.setOverlaysVisible({ debug: opts.debug });
      if (this.paused) {
        this.needsStaticRenderWhilePaused = true;
        this.ensureLoopScheduled();
      }
    }
  }

  public projectWorldAabb(
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ): ProjectWorldAabbResult {
    return this.renderer.projectWorldAabb(min, max);
  }

  /**
   * Race-free deterministic fixed-tick stepping while paused.
   * Queues `pendingStepTicks` and drains synchronously inside the paused `rAF` branch
   * (or via microtask when `startLoop()` is inactive), resetting `fixedAccumulatorS = 0`.
   */
  public stepTicks(ticks: number): Promise<StepTicksResult> {
    const sim = this.simExports;
    if (!sim) {
      return Promise.reject(
        new Error('EngineRuntimeCore is not initialized or already disposed'),
      );
    }
    const count = Math.trunc(ticks);
    if (!Number.isFinite(ticks) || count < 0) {
      return Promise.reject(new RangeError(`stepTicks(ticks) must be >= 0 (got ${ticks})`));
    }
    if (!this.paused) {
      this.setPaused(true);
    }
    this.fixedAccumulatorS = 0;

    if (count === 0) {
      return Promise.resolve({
        tickCount: sim.sim_tick_count(),
        metrics: this.getMetricsSnapshot(),
      });
    }

    return new Promise<StepTicksResult>((resolve, reject) => {
      this.pendingStepTickQueue.push({ ticks: count, resolve, reject });
      if (this.running) {
        this.ensureLoopScheduled();
      } else if (!this.microtaskStepDrainScheduled) {
        this.microtaskStepDrainScheduled = true;
        queueMicrotask(() => {
          this.microtaskStepDrainScheduled = false;
          this.drainPendingStepTicks();
        });
      }
    });
  }

  private drainPendingStepTicks(): void {
    while (this.pendingStepTickQueue.length > 0) {
      const req = this.pendingStepTickQueue.shift()!;
      try {
        const res = this.executePausedStepTicks(req.ticks);
        req.resolve(res);
      } catch (err) {
        req.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private executePausedStepTicks(ticks: number): StepTicksResult {
    const sim = this.simExports;
    if (!sim) {
      throw new Error('EngineRuntimeCore is not initialized or already disposed');
    }
    this.fixedAccumulatorS = 0;
    this.needsStaticRenderWhilePaused = false;
    this.needsPausedFrustumRecull = false;
    this.checkWasmMemoryGrowth(sim);

    if (this.savedGameplayCamera !== null) {
      sim.sim_step_frame(0);
      this.checkWasmMemoryGrowth(sim);
      this.savedGameplayCamera = null;
    }

    const tInputStart = performance.now();
    this.inputTransport.drainIntoWasm(sim.memory.buffer, sim.sim_input_ptr());
    this.applyInjectedInputIfActive(sim);
    this.lastInputDrainUs = Math.max(0, Math.round((performance.now() - tInputStart) * 1000));

    const gameHost = this.options.gameHost;
    const primaryFixedHook = gameHost?.stepFixedTick ?? gameHost?.fixedUpdate;
    const fixedHook = gameHost?.onBeforeFixedTick ?? primaryFixedHook;
    const dtSeconds = ticks * FIXED_STEP_DT;

    let gameplayMsAcc = 0;
    let simMsAcc = 0;
    let audioMsAcc = 0;

    if (this.gameContext) {
      const tFramePre = performance.now();
      if (gameHost?.onBeforeFrame) {
        gameHost.onBeforeFrame(dtSeconds, this.gameContext);
      } else {
        gameHost?.beforeStep?.(dtSeconds, this.gameContext);
      }
      gameplayMsAcc += performance.now() - tFramePre;

      for (let t = 0; t < ticks; t++) {
        if (fixedHook) {
          const tGp = performance.now();
          if (gameHost?.onBeforeFixedTick && primaryFixedHook) {
            gameHost.onBeforeFixedTick(FIXED_STEP_DT, t, this.gameContext);
            primaryFixedHook(FIXED_STEP_DT, t, this.gameContext);
          } else {
            fixedHook(FIXED_STEP_DT, t, this.gameContext);
          }
          gameplayMsAcc += performance.now() - tGp;
        }

        const tSim = performance.now();
        if (typeof sim.sim_step_ticks === 'function') {
          sim.sim_step_ticks(1);
        } else {
          sim.sim_step_frame(FIXED_STEP_DT);
        }
        simMsAcc += performance.now() - tSim;
        this.checkWasmMemoryGrowth(sim);
        this.captureRecentEventsFromWasm(sim);

        const tAud = performance.now();
        const tickAudioCount = sim.sim_audio_outbox_len();
        if (tickAudioCount > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            tickAudioCount,
          );
          this.emittedAudioPacketsTotal += tickAudioCount;
        }
        audioMsAcc += performance.now() - tAud;

        if (gameHost?.onAfterFixedTick) {
          const tPostTick = performance.now();
          gameHost.onAfterFixedTick(FIXED_STEP_DT, t, this.gameContext);
          gameplayMsAcc += performance.now() - tPostTick;
        }
      }

      const tPresSim = performance.now();
      let presAudioCount = 0;
      if (
        this.renderer.isCameraPoseOverrideActive() ||
        this.renderer.getCameraProjectionMode() === 'orthographic'
      ) {
        const preAudioCount = sim.sim_step_frame(0);
        if (preAudioCount > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            preAudioCount,
          );
          this.emittedAudioPacketsTotal += preAudioCount;
        }
        presAudioCount = this.syncOverrideAndStepFrameZero(sim);
      } else {
        presAudioCount = sim.sim_step_frame(0);
      }
      simMsAcc += performance.now() - tPresSim;
      this.checkWasmMemoryGrowth(sim);
      this.captureRecentEventsFromWasm(sim);

      const tPresAud = performance.now();
      if (presAudioCount > 0) {
        this.audioTransport.enqueueBatchFromWasmMemory(
          sim.memory.buffer,
          sim.sim_audio_outbox_ptr(),
          presAudioCount,
        );
        this.emittedAudioPacketsTotal += presAudioCount;
      }
      this.audioTransport.flush(sim.sim_tick_count());
      audioMsAcc += performance.now() - tPresAud;

      const tFramePost = performance.now();
      if (gameHost?.onAfterFrame) {
        gameHost.onAfterFrame(dtSeconds, ticks, this.gameContext);
      } else {
        gameHost?.afterStep?.(dtSeconds, this.gameContext);
      }
      gameplayMsAcc += performance.now() - tFramePost;
    } else {
      for (let t = 0; t < ticks; t++) {
        const tSim = performance.now();
        if (typeof sim.sim_step_ticks === 'function') {
          sim.sim_step_ticks(1);
        } else {
          sim.sim_step_frame(FIXED_STEP_DT);
        }
        simMsAcc += performance.now() - tSim;
        this.checkWasmMemoryGrowth(sim);
        this.captureRecentEventsFromWasm(sim);

        const tAud = performance.now();
        const tickAudioCount = sim.sim_audio_outbox_len();
        if (tickAudioCount > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            tickAudioCount,
          );
          this.emittedAudioPacketsTotal += tickAudioCount;
        }
        audioMsAcc += performance.now() - tAud;
      }

      const tPresSim = performance.now();
      let presAudioCount = 0;
      if (
        this.renderer.isCameraPoseOverrideActive() ||
        this.renderer.getCameraProjectionMode() === 'orthographic'
      ) {
        const preAudioCount = sim.sim_step_frame(0);
        if (preAudioCount > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            preAudioCount,
          );
          this.emittedAudioPacketsTotal += preAudioCount;
        }
        presAudioCount = this.syncOverrideAndStepFrameZero(sim);
      } else {
        presAudioCount = sim.sim_step_frame(0);
      }
      simMsAcc += performance.now() - tPresSim;
      this.checkWasmMemoryGrowth(sim);
      this.captureRecentEventsFromWasm(sim);

      const tPresAud = performance.now();
      if (presAudioCount > 0) {
        this.audioTransport.enqueueBatchFromWasmMemory(
          sim.memory.buffer,
          sim.sim_audio_outbox_ptr(),
          presAudioCount,
        );
        this.emittedAudioPacketsTotal += presAudioCount;
      }
      this.audioTransport.flush(sim.sim_tick_count());
      audioMsAcc += performance.now() - tPresAud;
    }

    this.fixedAccumulatorS = 0;
    const simStepMs = gameplayMsAcc + simMsAcc;
    this.lastSimStepMs = simStepMs;
    this.lastGameplayUs = Math.max(0, Math.round(gameplayMsAcc * 1000));
    this.lastSimStepUs = Math.max(0, Math.round(simMsAcc * 1000));
    this.lastAudioFlushUs = Math.max(0, Math.round(audioMsAcc * 1000));

    this.audioTransport.readTelemetry(this.audioTelemetry);
    const hud = this.hudTelemetry;
    hud.fps = this.smoothedFps;
    hud.frameTimeMs = this.lastFrameTimeMs;
    hud.simTimeMs = simStepMs;
    hud.gpuEncodeMs = this.lastGpuEncodeMs;
    hud.backend = this.renderer.backend;
    hud.runtimeMode = this.hostMode;
    hud.totalEntities = sim.sim_total_entity_count();
    hud.visibleInstances = sim.sim_visible_instance_count();
    hud.activeBuckets = sim.sim_active_bucket_count();
    hud.awakeBodies = sim.sim_awake_body_count();
    hud.activeAudioVoices = this.audioTelemetry.activeVoices;
    hud.audioQuantumUs = this.audioTelemetry.quantumUs;
    hud.uploadBytesPerFrame = this.lastUploadBytes;
    hud.vramTexturesBytes = this.renderer.streamer.vramUsedBytes;

    if (this.polishEnabled) {
      this.refreshPolishSnapshotAndLodTiers(sim);
    }

    if (!this.headless) {
      this.renderer.staticWorld?.updateAnimations?.(dtSeconds);
      const vfxUpdateFn = (
        this.renderer as unknown as { updateVfx?: (dt: number) => unknown }
      ).updateVfx;
      vfxUpdateFn?.call(this.renderer, dtSeconds);
      const tGpuSyncStart = performance.now();
      const animHeaderByteOffset = this.getValidAnimHeaderOffset(sim);
      const navOffsets = this.getValidNavDebugOffsets(sim);
      const debugDrawByteOffset = this.getValidDebugDrawOffset(sim);
      const tGpuEncodeStart = performance.now();
      const syncRes = this.renderer.renderFromWasm(
        sim.memory,
        sim.sim_render_header_ptr(),
        {
          syncCamera: !this.renderer.isCameraPoseOverrideActive(),
          telemetry: hud,
          metaSource: this.syncEntityMetaSource(sim),
          polishBucketLodTiers: this.polishEnabled ? this.cachedPolishBucketTiers : null,
          ...(animHeaderByteOffset !== undefined ? { animHeaderByteOffset } : {}),
          ...(navOffsets ?? {}),
          ...(debugDrawByteOffset !== undefined
            ? { debugDrawByteOffset, debugCategoryMask: this.debugDrawMask }
            : {}),
        },
      );
      const tGpuEnd = performance.now();
      this.lastGpuSyncUs = Math.max(0, Math.round((tGpuEncodeStart - tGpuSyncStart) * 1000));
      this.lastGpuEncodeUs = Math.max(0, Math.round((tGpuEnd - tGpuEncodeStart) * 1000));
      this.lastGpuEncodeMs = tGpuEnd - tGpuEncodeStart;
      this.recordEncodeSampleUs(this.lastGpuEncodeUs);
      this.lastUploadBytes = syncRes.uploadedBytes;
      if (this.renderer.isCameraPoseOverrideActive()) {
        const ov = this.renderer.getCameraOverridePose();
        this.lastCameraPos[0] = ov.position[0];
        this.lastCameraPos[1] = ov.position[1];
        this.lastCameraPos[2] = ov.position[2];
        this.lastCameraQuat[0] = ov.quaternion[0];
        this.lastCameraQuat[1] = ov.quaternion[1];
        this.lastCameraQuat[2] = ov.quaternion[2];
        this.lastCameraQuat[3] = ov.quaternion[3];
      } else {
        this.lastCameraPos[0] = syncRes.cameraPosition[0];
        this.lastCameraPos[1] = syncRes.cameraPosition[1];
        this.lastCameraPos[2] = syncRes.cameraPosition[2];
        this.lastCameraQuat[0] = syncRes.cameraQuat[0];
        this.lastCameraQuat[1] = syncRes.cameraQuat[1];
        this.lastCameraQuat[2] = syncRes.cameraQuat[2];
        this.lastCameraQuat[3] = syncRes.cameraQuat[3];
      }
      this.refreshRenderDiagnostics();
    }
    this.renderedFrameCount += 1;

    if (this.options.onUiStateSnapshot) {
      this.readUiStateInto(this.uiStateScratch);
      this.options.onUiStateSnapshot(new Float32Array(this.uiStateScratch));
    }
    if (this.options.onNavSnapshot) {
      const navSnap = this.getNavSnapshot();
      if (navSnap.info !== null || navSnap.stats !== null) {
        this.options.onNavSnapshot(navSnap);
      }
    }
    if (this.options.onAiSnapshot) {
      const aiSnap = this.getAiSnapshot();
      if (aiSnap.info !== null || aiSnap.stats !== null) {
        this.options.onAiSnapshot(aiSnap);
      }
    }

    return {
      tickCount: sim.sim_tick_count(),
      metrics: this.getMetricsSnapshot(),
    };
  }

  public executeInspectQuery(query: InspectSimQuery): unknown {
    switch (query.type) {
      case 'physics':
        return this.inspectPhysics(query.request);
      case 'nav':
        return this.inspectNav(query.from, query.to, query.slot ?? 0);
      case 'charState':
        return this.inspectCharState(query.entity);
      case 'debugDraw':
        return this.inspectDebugDraw();
      case 'events':
        return this.inspectRecentEvents();
      case 'staticColliders':
        return this.inspectStaticColliders();
      case 'entities':
        return this.inspectEntities(query);
      case 'renderBreakdown':
        return this.inspectRenderBreakdown();
      case 'sceneGraph':
        return this.inspectSceneGraph();
      case 'diagnostics':
        return this.inspectDiagnostics();
      case 'navCells':
        return this.inspectNavCells(query);
      case 'navTiledSample':
        return this.inspectNavTiledSample(query);
    }
  }

  private inspectPhysics(req: InspectPhysicsQueryRequest): InspectPhysicsQueryResult {
    const sim = this.simExports;
    if (!sim) {
      return { available: false, tick: 0, hitCount: 0, droppedHits: 0, hits: [] };
    }
    const kindCode = mapPhysicsQueryKind(req.kind);
    const flags = req.flags ?? PQ_FLAG_SOLID;
    const groupsU32 = req.groupsU32 ?? 0;
    const excludeEntity =
      req.excludeEntity !== undefined ? req.excludeEntity >>> 0 : GAME_NONE_ENTITY;
    const maxToi = req.maxToi ?? 1000;
    const maxHits = Math.max(
      1,
      Math.min(
        PHYSICS_QUERY_HIT_CAP,
        req.maxHits ?? (req.kind === 'sphereOverlap' ? 32 : 1),
      ),
    );
    const ox = req.origin[0] ?? 0;
    const oy = req.origin[1] ?? 0;
    const oz = req.origin[2] ?? 0;

    if (
      typeof sim.sim_physics_query_ptr === 'function' &&
      typeof sim.sim_physics_query_exec === 'function'
    ) {
      const bufPtr = sim.sim_physics_query_ptr() >>> 0;
      if (
        bufPtr > 0 &&
        bufPtr + PHYSICS_QUERY_HEADER_BYTES <= sim.memory.buffer.byteLength
      ) {
        const dv = this.getMemoryDataView(sim.memory.buffer);
        dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.magic, PHYSICS_QUERY_MAGIC, true);
        dv.setUint32(
          bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.abiVersion,
          this.abiVersion,
          true,
        );
        dv.setUint32(
          bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.reqCap,
          PHYSICS_QUERY_REQ_CAP,
          true,
        );
        dv.setUint32(
          bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCap,
          PHYSICS_QUERY_HIT_CAP,
          true,
        );
        dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.reqCount, 1, true);
        dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCount, 0, true);
        dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.droppedHits, 0, true);

        const reqPtr = bufPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.requests;
        dv.setUint8(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.kind, kindCode);
        dv.setUint8(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.flags, flags & 0xff);
        dv.setUint16(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.maxHits, maxHits & 0xffff, true);
        dv.setUint32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.groupsU32, groupsU32 >>> 0, true);
        dv.setUint32(
          reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.excludeEntity,
          excludeEntity,
          true,
        );
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.maxToi, maxToi, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin, ox, true);
        dv.setUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin + 4, oy, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.origin + 8, oz, true);

        const hx =
          req.kind === 'boxCast'
            ? (req.halfExtents?.[0] ?? req.radius ?? 0.5)
            : (req.radius ?? 0);
        const hy =
          req.kind === 'capsuleCast'
            ? (req.halfHeight ?? 0.5)
            : req.kind === 'boxCast'
              ? (req.halfExtents?.[1] ?? req.halfHeight ?? hx)
              : 0;
        const hz =
          req.kind === 'boxCast' ? (req.halfExtents?.[2] ?? req.halfExtents?.[0] ?? hx) : 0;
        const dir = req.dirOrExtents ?? [0, 0, -1];
        const quat = req.quat;
        dv.setUint32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.userTag, 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir, dir[0] ?? 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir + 4, dir[1] ?? 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.dir + 8, dir[2] ?? 0, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents, hx, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents + 4, hy, true);
        dv.setFloat32(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.shapeExtents + 8, hz, true);
        dv.setInt16(
          reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16,
          quat ? encodeSnorm16(quat[0]) : 0,
          true,
        );
        dv.setInt16(
          reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 2,
          quat ? encodeSnorm16(quat[1]) : 0,
          true,
        );
        dv.setInt16(
          reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 4,
          quat ? encodeSnorm16(quat[2]) : 0,
          true,
        );
        dv.setInt16(
          reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.quatSnorm16 + 6,
          quat ? encodeSnorm16(quat[3]) : 0,
          true,
        );

        const execHits = sim.sim_physics_query_exec(1) >>> 0;
        const postDv = this.getMemoryDataView(sim.memory.buffer);
        const headerHitCount = postDv.getUint32(
          bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCount,
          true,
        );
        const hitCount = Math.min(
          PHYSICS_QUERY_HIT_CAP,
          Math.max(execHits, headerHitCount),
        );
        const droppedHits = postDv.getUint32(
          bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.droppedHits,
          true,
        );
        const tick = postDv.getUint32(bufPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.tick, true);
        const hits: InspectPhysicsHit[] = [];
        const hitsBase = bufPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.hits;
        for (let i = 0; i < hitCount; i++) {
          const hp = hitsBase + i * PHYSICS_QUERY_HIT_BYTES;
          if (hp + PHYSICS_QUERY_HIT_BYTES > sim.memory.buffer.byteLength) break;
          hits.push(readPhysicsHitAt(postDv, hp));
        }
        return {
          available: true,
          tick,
          hitCount: hits.length,
          droppedHits,
          hits,
        };
      }
    }

    if (
      req.kind === 'rayClosest' &&
      typeof sim.sim_physics_raycast === 'function' &&
      typeof sim.sim_scratch_ptr === 'function'
    ) {
      const scratchPtr = sim.sim_scratch_ptr() >>> 0;
      if (scratchPtr > 0 && scratchPtr + PHYSICS_QUERY_HIT_BYTES <= sim.memory.buffer.byteLength) {
        const dir = req.dirOrExtents ?? [0, 0, -1];
        const hit = sim.sim_physics_raycast(
          ox,
          oy,
          oz,
          dir[0] ?? 0,
          dir[1] ?? 0,
          dir[2] ?? -1,
          maxToi,
          flags,
          groupsU32,
          excludeEntity,
          scratchPtr,
        );
        if (hit === 0) {
          return {
            available: true,
            tick: sim.sim_tick_count(),
            hitCount: 0,
            droppedHits: 0,
            hits: [],
          };
        }
        const dv = this.getMemoryDataView(sim.memory.buffer);
        return {
          available: true,
          tick: sim.sim_tick_count(),
          hitCount: 1,
          droppedHits: 0,
          hits: [readPhysicsHitAt(dv, scratchPtr)],
        };
      }
    }

    return { available: false, tick: 0, hitCount: 0, droppedHits: 0, hits: [] };
  }

  private inspectNav(
    from: readonly [number, number] | readonly [number, number, number],
    to: readonly [number, number] | readonly [number, number, number],
    slot = 0,
  ): InspectNavQueryResult {
    const sim = this.simExports;
    const is2d = this.options.dim === 2;
    const fx = from[0] ?? 0;
    const fz = from.length >= 3 ? (is2d ? from[1] ?? 0 : from[2] ?? 0) : (from[1] ?? 0);
    const tx = to[0] ?? 0;
    const tz = to.length >= 3 ? (is2d ? to[1] ?? 0 : to[2] ?? 0) : (to[1] ?? 0);

    if (!sim) {
      return {
        available: false,
        connected: false,
        from: { x: fx, z: fz, status: NavSampleStatus.Unreached, dx: 0, dz: 0 },
        to: { x: tx, z: tz, status: NavSampleStatus.Unreached, dx: 0, dz: 0 },
      };
    }

    const hasNavConnected = typeof sim.sim_nav_are_connected === 'function';
    const hasNavSample =
      typeof sim.sim_nav_sample === 'function' &&
      typeof sim.sim_scratch_ptr === 'function';
    const available = hasNavConnected || hasNavSample;
    const connected = hasNavConnected
      ? sim.sim_nav_are_connected!(fx, fz, tx, tz) !== 0
      : false;

    let fromStatus: number = NavSampleStatus.Unreached;
    let fromDx = 0;
    let fromDz = 0;
    let toStatus: number = NavSampleStatus.Unreached;
    let toDx = 0;
    let toDz = 0;

    if (hasNavSample) {
      const scratchPtr = sim.sim_scratch_ptr!() >>> 0;
      if (scratchPtr > 0 && scratchPtr + 8 <= sim.memory.buffer.byteLength) {
        const clampedSlot = Math.max(0, Math.min(3, slot | 0));
        fromStatus = sim.sim_nav_sample!(clampedSlot, fx, fz, scratchPtr);
        let dv = this.getMemoryDataView(sim.memory.buffer);
        fromDx = dv.getFloat32(scratchPtr, true);
        fromDz = dv.getFloat32(scratchPtr + 4, true);

        toStatus = sim.sim_nav_sample!(clampedSlot, tx, tz, scratchPtr);
        dv = this.getMemoryDataView(sim.memory.buffer);
        toDx = dv.getFloat32(scratchPtr, true);
        toDz = dv.getFloat32(scratchPtr + 4, true);
      }
    }

    return {
      available,
      connected,
      from: { x: fx, z: fz, status: fromStatus, dx: fromDx, dz: fromDz },
      to: { x: tx, z: tz, status: toStatus, dx: toDx, dz: toDz },
    };
  }

  private inspectCharState(entity: number): InspectCharStateResult {
    const sim = this.simExports;
    const entityId = entity >>> 0;
    if (
      !sim ||
      entityId === GAME_NONE_ENTITY ||
      typeof sim.sim_char_state !== 'function' ||
      typeof sim.sim_scratch_ptr !== 'function'
    ) {
      return {
        available: Boolean(sim && typeof sim.sim_char_state === 'function'),
        entity: entityId,
        found: false,
        pos: [0, 0, 0],
        translation: [0, 0, 0],
        grounded: false,
        sliding: false,
      };
    }
    const scratchPtr = sim.sim_scratch_ptr() >>> 0;
    if (scratchPtr === 0 || scratchPtr + 32 > sim.memory.buffer.byteLength) {
      return {
        available: false,
        entity: entityId,
        found: false,
        pos: [0, 0, 0],
        translation: [0, 0, 0],
        grounded: false,
        sliding: false,
      };
    }
    const ok = sim.sim_char_state(entityId, scratchPtr);
    if (ok === 0) {
      return {
        available: true,
        entity: entityId,
        found: false,
        pos: [0, 0, 0],
        translation: [0, 0, 0],
        grounded: false,
        sliding: false,
      };
    }
    const dv = this.getMemoryDataView(sim.memory.buffer);
    return {
      available: true,
      entity: entityId,
      found: true,
      pos: [
        dv.getFloat32(scratchPtr, true),
        dv.getFloat32(scratchPtr + 4, true),
        dv.getFloat32(scratchPtr + 8, true),
      ],
      translation: [
        dv.getFloat32(scratchPtr + 12, true),
        dv.getFloat32(scratchPtr + 16, true),
        dv.getFloat32(scratchPtr + 20, true),
      ],
      grounded: dv.getFloat32(scratchPtr + 24, true) > 0.5,
      sliding: dv.getFloat32(scratchPtr + 28, true) > 0.5,
    };
  }

  private inspectDebugDraw(): InspectDebugDrawResult {
    const sim = this.simExports;
    if (!sim) {
      return {
        available: false,
        tick: 0,
        frameEpoch: 0,
        capacity: 0,
        count: 0,
        dropped: 0,
        categoryMask: this.debugDrawMask,
        primitives: [],
      };
    }
    const ptr =
      (typeof sim.sim_debug_draw_ptr === 'function' ? sim.sim_debug_draw_ptr() >>> 0 : 0) ||
      (this.featureTable.get(SimFeatureId.DebugDraw)?.ptr ?? 0);
    const memBuf = sim.memory.buffer;
    if (ptr === 0 || ptr + DEBUG_DRAW_BUFFER_HEADER_BYTES > memBuf.byteLength) {
      return {
        available: false,
        tick: 0,
        frameEpoch: 0,
        capacity: 0,
        count: 0,
        dropped: 0,
        categoryMask: this.debugDrawMask,
        primitives: [],
      };
    }
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic, true);
    const version = dv.getUint32(ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version, true);
    if (magic !== AI_DEBUG_MAGIC || version !== AI_ABI_VERSION) {
      return {
        available: false,
        tick: 0,
        frameEpoch: 0,
        capacity: 0,
        count: 0,
        dropped: 0,
        categoryMask: this.debugDrawMask,
        primitives: [],
      };
    }
    const rawCap = dv.getUint32(ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.capacity, true);
    const capacity = Math.min(
      rawCap > 0 ? rawCap : DEBUG_DRAW_MAX_PRIMITIVES,
      DEBUG_DRAW_MAX_PRIMITIVES,
    );
    const rawCount = dv.getUint32(ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.count, true);
    const dropped = dv.getUint32(ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.dropped, true);
    const categoryMask = dv.getUint32(
      ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.categoryMask,
      true,
    );
    const frameEpoch = dv.getUint32(ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.frameEpoch, true);
    const tick = dv.getUint32(ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.tick, true);

    const primCount = Math.min(rawCount, capacity);
    const primsBase = ptr + DEBUG_DRAW_BUFFER_BYTE_OFFSETS.prims;
    const primitives: InspectDebugDrawPrimitive[] = [];
    for (let i = 0; i < primCount; i++) {
      const off = primsBase + i * DEBUG_DRAW_PRIMITIVE_BYTES;
      if (off + DEBUG_DRAW_PRIMITIVE_BYTES > memBuf.byteLength) break;
      primitives.push({
        kind: dv.getUint8(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.kind),
        flags: dv.getUint8(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.flags),
        category: dv.getUint16(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.category, true),
        colorRgba8: dv.getUint32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.colorRgba8, true),
        p0: [
          dv.getFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0, true),
          dv.getFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 4, true),
          dv.getFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 8, true),
        ],
        p1: [
          dv.getFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1, true),
          dv.getFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 4, true),
          dv.getFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 8, true),
        ],
      });
    }
    return {
      available: true,
      tick,
      frameEpoch,
      capacity,
      count: rawCount,
      dropped,
      categoryMask,
      primitives,
    };
  }

  private inspectRecentEvents(): InspectEventsResult {
    const sim = this.simExports;
    if (!sim) {
      return {
        available: false,
        capacity: 0,
        count: 0,
        dropped: 0,
        frameEpoch: 0,
        events: [],
      };
    }
    this.captureRecentEventsFromWasm(sim);
    const hasExport = typeof sim.sim_event_ptr === 'function';
    const events: InspectGameEventRecord[] = [];
    const total = this.recentEventsCount;
    const start =
      (this.recentEventsWriteCursor - total + RECENT_EVENTS_RING_CAPACITY) %
      RECENT_EVENTS_RING_CAPACITY;
    for (let i = 0; i < total; i++) {
      const rec = this.recentEventsRing[(start + i) % RECENT_EVENTS_RING_CAPACITY];
      if (rec) events.push(rec);
    }
    return {
      available: hasExport,
      capacity: this.lastEventBufferCapacity,
      count: events.length,
      dropped: this.lastEventBufferDropped,
      frameEpoch: this.lastEventBufferFrameEpoch,
      events,
    };
  }

  private inspectStaticColliders(): InspectStaticCollidersResult {
    const sim = this.simExports;
    if (!sim) {
      return { available: false, count: 0, colliders: [] };
    }
    const count = sim.sim_static_collider_count() >>> 0;
    const ptr = sim.sim_static_collider_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (count === 0 || ptr === 0) {
      return { available: true, count: 0, colliders: [] };
    }
    const strideBytes = STATIC_BOX_COLLIDER_DESC_FLOATS * 4;
    const maxReadable = Math.min(count, Math.floor((memBuf.byteLength - ptr) / strideBytes));
    const dv = this.getMemoryDataView(memBuf);
    const colliders: InspectStaticColliderRecord[] = [];
    for (let i = 0; i < maxReadable; i++) {
      const off = ptr + i * strideBytes;
      colliders.push({
        index: i,
        center: [
          dv.getFloat32(off, true),
          dv.getFloat32(off + 4, true),
          dv.getFloat32(off + 8, true),
        ],
        halfExtents: [
          dv.getFloat32(off + 12, true),
          dv.getFloat32(off + 16, true),
          dv.getFloat32(off + 20, true),
        ],
        materialTag: dv.getFloat32(off + 24, true),
        acousticAbsorption: dv.getFloat32(off + 28, true),
      });
    }
    return {
      available: true,
      count: colliders.length,
      colliders,
    };
  }

  private inspectEntities(query: {
    readonly entityIds?: readonly number[];
    readonly offset?: number;
    readonly limit?: number;
  }): InspectEntitiesResult {
    const sim = this.simExports;
    const offset = Math.max(0, Math.trunc(query.offset ?? 0));
    const limit = Math.max(1, Math.min(1024, Math.trunc(query.limit ?? 128)));
    if (!sim) {
      return {
        available: false,
        totalCount: 0,
        offset,
        limit,
        entities: [],
      };
    }
    const totalCount = sim.sim_total_entity_count() >>> 0;
    if (query.entityIds && query.entityIds.length > 0) {
      const poses = this.readEntityPoses(query.entityIds);
      return {
        available: true,
        totalCount,
        offset: 0,
        limit: poses.length,
        entities: poses,
      };
    }

    const canProbePose =
      typeof sim.sim_entity_pose === 'function' &&
      typeof sim.sim_scratch_ptr === 'function';
    if (!canProbePose) {
      return {
        available: false,
        totalCount,
        offset,
        limit,
        entities: [],
      };
    }

    const scratchPtr = sim.sim_scratch_ptr!() >>> 0;
    if (scratchPtr === 0 || scratchPtr + 28 > sim.memory.buffer.byteLength) {
      return {
        available: false,
        totalCount,
        offset,
        limit,
        entities: [],
      };
    }

    const entities: EngineEntityPoseRecord[] = [];
    const maxScan = Math.min(65536, offset + Math.max(limit * 4, 1024));
    const dv = this.getMemoryDataView(sim.memory.buffer);
    const hasAlive = typeof sim.sim_entity_alive === 'function';

    for (let idx = offset; idx < maxScan && entities.length < limit; idx++) {
      const gen1Handle = ((1 << 16) | (idx & 0xffff)) >>> 0;
      let handle = gen1Handle;
      if (hasAlive) {
        if (sim.sim_entity_alive!(gen1Handle) !== 0) {
          handle = gen1Handle;
        } else if (sim.sim_entity_alive!(idx >>> 0) !== 0) {
          handle = idx >>> 0;
        } else {
          continue;
        }
      }
      if (sim.sim_entity_pose!(handle, scratchPtr) === 0) {
        if (hasAlive || idx === 0) continue;
        if (sim.sim_entity_pose!(idx >>> 0, scratchPtr) === 0) continue;
        handle = idx >>> 0;
      }
      entities.push({
        entity: handle,
        alive: true,
        x: dv.getFloat32(scratchPtr, true),
        y: dv.getFloat32(scratchPtr + 4, true),
        z: dv.getFloat32(scratchPtr + 8, true),
        qx: dv.getFloat32(scratchPtr + 12, true),
        qy: dv.getFloat32(scratchPtr + 16, true),
        qz: dv.getFloat32(scratchPtr + 20, true),
        qw: dv.getFloat32(scratchPtr + 24, true),
      });
    }

    return {
      available: true,
      totalCount,
      offset,
      limit,
      entities,
    };
  }

  private inspectRenderBreakdown(): InspectRenderBreakdownResult {
    if (!this.headless) {
      this.refreshRenderDiagnostics();
    }
    const sim = this.simExports;
    const streamer = this.renderer.streamer;
    const streamerStats = {
      vramUsedBytes: streamer.vramUsedBytes,
      baseVramBytes: streamer.baseVramBytes,
      streamedVramBytes: streamer.streamedVramBytes,
      vramBudgetBytes: streamer.vramBudgetBytes,
      cachedCount: streamer.cachedCount,
      cachedGltfCount: streamer.cachedGltfCount,
      loadersInitialized: streamer.isLoadersInitialized,
    };
    const recentGpuErrors = this.renderer.getRecentGpuErrors();

    if (!sim) {
      return {
        available: false,
        frameIndex: 0,
        visibleInstances: 0,
        activeBuckets: 0,
        buckets: [],
        animHeader: null,
        heroes: [],
        vfx: this.renderer.getVfxStats?.() ?? null,
        streamer: streamerStats,
        deviceLost: this.renderer.isDeviceLost,
        shaderErrors: this.renderDiagnostics.shaderErrors,
        recentGpuErrors,
        ...this.pickOptionalRenderDiagnostics(),
      };
    }

    const memBuf = sim.memory.buffer;
    const dv = this.getMemoryDataView(memBuf);
    const hdrPtr = sim.sim_render_header_ptr() >>> 0;
    let frameIndex = 0;
    let visibleInstances = sim.sim_visible_instance_count() >>> 0;
    let activeBuckets = sim.sim_active_bucket_count() >>> 0;
    const buckets: InspectRenderBucketEntry[] = [];

    if (
      hdrPtr + RENDER_FRAME_HEADER_BYTES <= memBuf.byteLength &&
      dv.getUint32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.magic, true) === RENDER_FRAME_MAGIC
    ) {
      frameIndex = dv.getUint32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.simTick, true);
      visibleInstances = dv.getUint32(
        hdrPtr + RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount,
        true,
      );
      activeBuckets = dv.getUint32(
        hdrPtr + RENDER_HEADER_BYTE_OFFSETS.activeBucketCount,
        true,
      );
      const bucketBufPtr = dv.getUint32(
        hdrPtr + RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset,
        true,
      );
      const maxReadable = Math.min(
        activeBuckets,
        bucketBufPtr > 0 && bucketBufPtr < memBuf.byteLength
          ? Math.floor((memBuf.byteLength - bucketBufPtr) / RENDER_BUCKET_DESCRIPTOR_BYTES)
          : 0,
      );
      for (let i = 0; i < maxReadable; i++) {
        const bOff = bucketBufPtr + i * RENDER_BUCKET_DESCRIPTOR_BYTES;
        const meshAndMaterial = dv.getUint32(
          bOff + RENDER_BUCKET_BYTE_OFFSETS.meshAndMaterial,
          true,
        );
        buckets.push({
          meshId: (meshAndMaterial >>> 16) & 0xffff,
          materialId: meshAndMaterial & 0xffff,
          firstInstance: dv.getUint32(bOff + RENDER_BUCKET_BYTE_OFFSETS.firstInstance, true),
          instanceCount: dv.getUint32(bOff + RENDER_BUCKET_BYTE_OFFSETS.instanceCount, true),
        });
      }
    }

    let animHeader: InspectRenderAnimSummary | null = null;
    const heroes: InspectRenderHeroEntry[] = [];
    const animPtr = this.getValidAnimHeaderOffset(sim);
    let heroTablePtr =
      typeof sim.sim_hero_table_ptr === 'function' ? sim.sim_hero_table_ptr() >>> 0 : 0;

    if (animPtr !== undefined) {
      const heroCountHdr = dv.getUint32(
        animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount,
        true,
      );
      const tblPtrFromHdr = dv.getUint32(
        animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset,
        true,
      );
      if (tblPtrFromHdr > 0) {
        heroTablePtr = tblPtrFromHdr;
      }
      animHeader = {
        flags: dv.getUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.flags, true),
        animFirstInstance: dv.getUint32(
          animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animFirstInstance,
          true,
        ),
        animInstanceCount: dv.getUint32(
          animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animInstanceCount,
          true,
        ),
        clipTableHash: dv.getUint32(
          animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.clipTableHash,
          true,
        ),
        heroCount: heroCountHdr,
      };
    }

    if (
      heroTablePtr > 0 &&
      heroTablePtr + RENDER_HERO_TABLE_BYTES <= memBuf.byteLength &&
      dv.getUint32(heroTablePtr + RENDER_HERO_TABLE_BYTE_OFFSETS.magic, true) ===
        RENDER_HERO_TABLE_MAGIC
    ) {
      const count = Math.min(
        RENDER_HERO_MAX_COUNT,
        dv.getUint32(heroTablePtr + RENDER_HERO_TABLE_BYTE_OFFSETS.count, true),
      );
      for (let i = 0; i < count; i++) {
        const hOff =
          heroTablePtr +
          RENDER_HERO_TABLE_BYTE_OFFSETS.heroes +
          i * RENDER_HERO_RECORD_BYTES;
        heroes.push({
          entityId: dv.getUint32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.entityId, true),
          archetypeId: dv.getUint32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId, true),
          flags: dv.getUint32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.flags, true),
          posScale: [
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.posScale, true),
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.posScale + 4, true),
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.posScale + 8, true),
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.posScale + 12, true),
          ],
          rotQuat: [
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.rotQuat, true),
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.rotQuat + 4, true),
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.rotQuat + 8, true),
            dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.rotQuat + 12, true),
          ],
          clipPhaseA: dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.anim, true),
          clipBlendB: dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.anim + 4, true),
          variation: dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.anim + 8, true),
          fx: dv.getFloat32(hOff + RENDER_HERO_RECORD_BYTE_OFFSETS.anim + 12, true),
        });
      }
    }

    return {
      available: true,
      frameIndex,
      visibleInstances,
      activeBuckets,
      buckets,
      animHeader,
      heroes,
      vfx: this.renderer.getVfxStats?.() ?? null,
      streamer: streamerStats,
      deviceLost: this.renderer.isDeviceLost,
      shaderErrors: this.renderDiagnostics.shaderErrors,
      recentGpuErrors,
      ...this.pickOptionalRenderDiagnostics(),
    };
  }

  private inspectSceneGraph(): InspectSceneGraphResult {
    const sim = this.simExports;
    let sceneInfo: InspectSceneInfoSummary | null = null;
    if (sim && typeof sim.sim_scene_info_ptr === 'function') {
      const ptr = sim.sim_scene_info_ptr() >>> 0;
      const memBuf = sim.memory.buffer;
      if (ptr > 0 && ptr + SCENE_INFO_BYTES <= memBuf.byteLength) {
        const dv = this.getMemoryDataView(memBuf);
        sceneInfo = {
          status: dv.getUint32(ptr + SCENE_INFO_BYTE_OFFSETS.status, true),
          shapeCount: dv.getUint32(ptr + SCENE_INFO_BYTE_OFFSETS.shapeCount, true),
          triCount: dv.getUint32(ptr + SCENE_INFO_BYTE_OFFSETS.triCount, true),
          hullCount: dv.getUint16(ptr + SCENE_INFO_BYTE_OFFSETS.hullCount, true),
          boxCount: dv.getUint16(ptr + SCENE_INFO_BYTE_OFFSETS.boxCount, true),
          heapEstBytes: dv.getUint32(ptr + SCENE_INFO_BYTE_OFFSETS.heapEstBytes, true),
          hashLo: dv.getUint32(ptr + SCENE_INFO_BYTE_OFFSETS.hashLo, true),
          hashHi: dv.getUint32(ptr + SCENE_INFO_BYTE_OFFSETS.hashHi, true),
          epoch: dv.getUint32(ptr + SCENE_INFO_BYTE_OFFSETS.epoch, true),
        };
      }
    }
    const sceneGraph = this.headless ? null : this.renderer.getSceneGraphSummary();
    return {
      available: sim !== null || sceneGraph !== null,
      sceneInfo,
      sceneGraph,
    };
  }

  private inspectDiagnostics(): InspectDiagnosticsResult {
    const sim = this.simExports;
    const diagnostics = [...(this.options.gameHost?.getDiagnostics?.() ?? [])];
    const audioOutboxDropped =
      sim && typeof sim.sim_audio_outbox_dropped === 'function'
        ? sim.sim_audio_outbox_dropped() >>> 0
        : 0;
    let commandBufferDropped = 0;
    let commandBufferAppliedTotal = 0;
    if (sim && typeof sim.sim_cmd_ptr === 'function') {
      const cmdPtr = sim.sim_cmd_ptr() >>> 0;
      const memBuf = sim.memory.buffer;
      if (
        cmdPtr > 0 &&
        cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots <= memBuf.byteLength
      ) {
        const dv = this.getMemoryDataView(memBuf);
        if (dv.getUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, true) === GAME_CMD_MAGIC) {
          commandBufferDropped = dv.getUint32(
            cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.dropped,
            true,
          );
          commandBufferAppliedTotal = dv.getUint32(
            cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.appliedTotal,
            true,
          );
        }
      }
    }
    return {
      available: sim !== null,
      diagnostics,
      audioOutboxDropped,
      commandBufferDropped,
      commandBufferAppliedTotal,
      eventBufferDropped: this.lastEventBufferDropped,
      recentGpuErrors: this.renderer.getRecentGpuErrors(),
    };
  }

  private inspectNavCells(query: {
    readonly slot?: number;
    readonly layer?: number;
    readonly x?: number;
    readonly z?: number;
    readonly w?: number;
    readonly h?: number;
  }): InspectNavCellsResult {
    const slot = Math.max(0, Math.min(NAV_MAX_SLOTS - 1, Math.trunc(query.slot ?? this.navDebugSlot)));
    const layer = Math.max(
      NavDebugLayer.Cost,
      Math.min(NavDebugLayer.Overlay, Math.trunc(query.layer ?? this.navDebugLayer)),
    );
    const sim = this.simExports;
    const info = this.getNavApi().readInfo();
    if (!sim || !info || typeof sim.sim_nav_debug_layer_ptr !== 'function') {
      return {
        available: false,
        width: 0,
        height: 0,
        cellMeters: 1,
        originX: 0,
        originZ: 0,
        slot,
        layer,
        offsetX: 0,
        offsetZ: 0,
        sliceW: 0,
        sliceH: 0,
        cells: [],
      };
    }
    const layerPtr = sim.sim_nav_debug_layer_ptr(slot, layer) >>> 0;
    const totalCells = info.width * info.height;
    const memBuf = sim.memory.buffer;
    if (layerPtr === 0 || totalCells === 0 || layerPtr + totalCells > memBuf.byteLength) {
      return {
        available: false,
        width: info.width,
        height: info.height,
        cellMeters: info.cellMeters,
        originX: info.originX,
        originZ: info.originZ,
        slot,
        layer,
        offsetX: 0,
        offsetZ: 0,
        sliceW: 0,
        sliceH: 0,
        cells: [],
      };
    }

    const offsetX = Math.max(0, Math.min(info.width - 1, Math.trunc(query.x ?? 0)));
    const offsetZ = Math.max(0, Math.min(info.height - 1, Math.trunc(query.z ?? 0)));
    const reqW = Math.max(1, Math.trunc(query.w ?? info.width - offsetX));
    const reqH = Math.max(1, Math.trunc(query.h ?? info.height - offsetZ));
    const sliceW = Math.min(info.width - offsetX, reqW);
    let sliceH = Math.min(info.height - offsetZ, reqH);
    const maxCells = 4096;
    if (sliceW * sliceH > maxCells) {
      sliceH = Math.max(1, Math.floor(maxCells / Math.max(1, sliceW)));
    }

    const raw = new Uint8Array(memBuf, layerPtr, totalCells);
    const cells: number[] = [];
    for (let z = 0; z < sliceH; z++) {
      const rowOff = (offsetZ + z) * info.width + offsetX;
      for (let x = 0; x < sliceW; x++) {
        cells.push(raw[rowOff + x] ?? 0);
      }
    }

    return {
      available: true,
      width: info.width,
      height: info.height,
      cellMeters: info.cellMeters,
      originX: info.originX,
      originZ: info.originZ,
      slot,
      layer,
      offsetX,
      offsetZ,
      sliceW,
      sliceH,
      cells,
    };
  }

  private inspectNavTiledSample(query: {
    readonly goalId: number;
    readonly gx: number;
    readonly gz: number;
    readonly ax: number;
    readonly az: number;
  }): InspectNavTiledSampleResult {
    const sim = this.simExports;
    if (
      !sim ||
      typeof sim.sim_nav_sample_tiled !== 'function' ||
      typeof sim.sim_scratch_ptr !== 'function'
    ) {
      return {
        available: false,
        goalId: query.goalId,
        gx: query.gx,
        gz: query.gz,
        ax: query.ax,
        az: query.az,
        status: NavSampleStatus.Unreached,
        dx: 0,
        dz: 0,
      };
    }
    const scratchPtr = sim.sim_scratch_ptr() >>> 0;
    if (scratchPtr === 0 || scratchPtr + 8 > sim.memory.buffer.byteLength) {
      return {
        available: false,
        goalId: query.goalId,
        gx: query.gx,
        gz: query.gz,
        ax: query.ax,
        az: query.az,
        status: NavSampleStatus.Unreached,
        dx: 0,
        dz: 0,
      };
    }
    const status = sim.sim_nav_sample_tiled(
      query.goalId >>> 0,
      query.gx,
      query.gz,
      query.ax,
      query.az,
      scratchPtr,
    );
    const dv = this.getMemoryDataView(sim.memory.buffer);
    return {
      available: true,
      goalId: query.goalId,
      gx: query.gx,
      gz: query.gz,
      ax: query.ax,
      az: query.az,
      status,
      dx: dv.getFloat32(scratchPtr, true),
      dz: dv.getFloat32(scratchPtr + 4, true),
    };
  }

  private applyInjectedInputIfActive(sim: SimWasmExports): void {
    const inj = this.injectedInputFrame;
    if (!inj) return;
    const inputPtr = sim.sim_input_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (inputPtr + INPUT_FRAME_STATE_BYTES > memBuf.byteLength) return;

    const dv = this.getMemoryDataView(memBuf);
    dv.setUint32(inputPtr + INPUT_BYTE_OFFSETS.buttonsHeld, inj.heldLo, true);
    dv.setUint32(inputPtr + INPUT_BYTE_OFFSETS.buttonsHeld + 4, inj.heldHi, true);
    dv.setUint32(inputPtr + INPUT_BYTE_OFFSETS.buttonsPressedLatch, inj.pressedLo, true);
    dv.setUint32(inputPtr + INPUT_BYTE_OFFSETS.buttonsPressedLatch + 4, inj.pressedHi, true);
    dv.setUint32(inputPtr + INPUT_BYTE_OFFSETS.buttonsReleasedLatch, inj.releasedLo, true);
    dv.setUint32(inputPtr + INPUT_BYTE_OFFSETS.buttonsReleasedLatch + 4, inj.releasedHi, true);
    dv.setInt32(inputPtr + INPUT_BYTE_OFFSETS.mouseDxAccum, encodeQ24_8(inj.mouseDx), true);
    dv.setInt32(inputPtr + INPUT_BYTE_OFFSETS.mouseDyAccum, encodeQ24_8(inj.mouseDy), true);
    dv.setInt32(inputPtr + INPUT_BYTE_OFFSETS.wheelAccum, encodeQ24_8(inj.wheel), true);
    if (inj.statusFlags !== undefined) {
      dv.setUint32(inputPtr + INPUT_BYTE_OFFSETS.statusFlags, inj.statusFlags >>> 0, true);
    }
    for (let i = 0; i < 6; i++) {
      dv.setInt16(
        inputPtr + INPUT_BYTE_OFFSETS.gamepadAxesSnorm16 + i * 2,
        encodeSnorm16(inj.axes[i] ?? 0),
        true,
      );
    }

    inj.pressedLo = 0;
    inj.pressedHi = 0;
    inj.releasedLo = 0;
    inj.releasedHi = 0;
    if (inj.remainingTicks !== null) {
      inj.remainingTicks -= 1;
      if (inj.remainingTicks <= 0) {
        this.injectedInputFrame = null;
      }
    }
  }

  private captureRecentEventsFromWasm(sim: SimWasmExports): void {
    if (typeof sim.sim_event_ptr !== 'function') return;
    const evPtr = sim.sim_event_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (evPtr === 0 || evPtr + GAME_EVENT_BUFFER_HEADER_BYTES > memBuf.byteLength) {
      return;
    }
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(evPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.magic, true);
    if (magic !== GAME_EVENT_MAGIC) return;

    const capacity = dv.getUint32(evPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.capacity, true) || 512;
    const rawCount = dv.getUint32(evPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.count, true);
    const count = Math.min(rawCount, capacity);
    const dropped = dv.getUint32(evPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.dropped, true);
    const frameEpoch = dv.getUint32(evPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.frameEpoch, true);

    this.lastEventBufferCapacity = capacity;
    this.lastEventBufferDropped = dropped;
    this.lastEventBufferFrameEpoch = frameEpoch;

    if (count === 0) return;

    const slotsBase = evPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.slots;
    if (slotsBase + GAME_EVENT_BYTES > memBuf.byteLength) return;
    const firstTick = dv.getUint32(slotsBase + GAME_EVENT_BYTE_OFFSETS.tick, true);
    if (
      frameEpoch === this.lastEventSigEpoch &&
      count === this.lastEventSigCount &&
      firstTick === this.lastEventSigFirstTick
    ) {
      return;
    }
    this.lastEventSigEpoch = frameEpoch;
    this.lastEventSigCount = count;
    this.lastEventSigFirstTick = firstTick;

    for (let i = 0; i < count; i++) {
      const off = slotsBase + i * GAME_EVENT_BYTES;
      if (off + GAME_EVENT_BYTES > memBuf.byteLength) break;
      this.recentEventsRing[this.recentEventsWriteCursor] = {
        kind: dv.getUint8(off + GAME_EVENT_BYTE_OFFSETS.kind),
        flags: dv.getUint8(off + GAME_EVENT_BYTE_OFFSETS.flags),
        aux16: dv.getUint16(off + GAME_EVENT_BYTE_OFFSETS.aux16, true),
        a: dv.getUint32(off + GAME_EVENT_BYTE_OFFSETS.a, true),
        b: dv.getUint32(off + GAME_EVENT_BYTE_OFFSETS.b, true),
        pos: [
          dv.getFloat32(off + GAME_EVENT_BYTE_OFFSETS.pos, true),
          dv.getFloat32(off + GAME_EVENT_BYTE_OFFSETS.pos + 4, true),
          dv.getFloat32(off + GAME_EVENT_BYTE_OFFSETS.pos + 8, true),
        ],
        magnitude: dv.getFloat32(off + GAME_EVENT_BYTE_OFFSETS.magnitude, true),
        tick: dv.getUint32(off + GAME_EVENT_BYTE_OFFSETS.tick, true),
      };
      this.recentEventsWriteCursor =
        (this.recentEventsWriteCursor + 1) % RECENT_EVENTS_RING_CAPACITY;
      if (this.recentEventsCount < RECENT_EVENTS_RING_CAPACITY) {
        this.recentEventsCount += 1;
      }
    }
  }

  private pickOptionalRenderDiagnostics(): {
    readonly pcssActive?: boolean;
    readonly ssrActive?: boolean;
    readonly ssilvbActive?: boolean;
    readonly ssilvbVramBytes?: number;
    readonly sh9EffectiveIntensity?: number;
    readonly hiZActive?: boolean;
    readonly aaModeResolved?: LookAaMode;
    readonly taaRenderScale?: number;
    readonly occludedInstances?: number;
  } {
    const rd = this.renderDiagnostics;
    return {
      ...(rd.pcssActive !== undefined ? { pcssActive: rd.pcssActive } : {}),
      ...(rd.ssrActive !== undefined ? { ssrActive: rd.ssrActive } : {}),
      ...(rd.ssilvbActive !== undefined ? { ssilvbActive: rd.ssilvbActive } : {}),
      ...(rd.ssilvbVramBytes !== undefined ? { ssilvbVramBytes: rd.ssilvbVramBytes } : {}),
      ...(rd.sh9EffectiveIntensity !== undefined
        ? { sh9EffectiveIntensity: rd.sh9EffectiveIntensity }
        : {}),
      ...(rd.hiZActive !== undefined ? { hiZActive: rd.hiZActive } : {}),
      ...(rd.aaModeResolved !== undefined ? { aaModeResolved: rd.aaModeResolved } : {}),
      ...(rd.taaRenderScale !== undefined ? { taaRenderScale: rd.taaRenderScale } : {}),
      ...(rd.occludedInstances !== undefined ? { occludedInstances: rd.occludedInstances } : {}),
    };
  }

  private refreshRenderDiagnostics(): void {
    const rendererAny = this.renderer as unknown as {
      getRenderDiagnostics?: (
        out?: EngineRenderDiagnostics,
      ) => EngineRenderDiagnostics & { readonly occludedInstances?: number };
      getIndirectCullStats?: () => { readonly occludedInstances?: number } | null;
      indirectCuller?: {
        readonly lastStats?: { readonly occludedInstances?: number } | null;
        getStats?: () => { readonly occludedInstances?: number } | null;
      } | null;
    };
    let diagOccluded: number | undefined;
    if (typeof rendererAny.getRenderDiagnostics === 'function') {
      const diag = rendererAny.getRenderDiagnostics(this.renderDiagnostics);
      if (diag && diag !== this.renderDiagnostics) {
        this.renderDiagnostics.drawCalls = diag.drawCalls;
        this.renderDiagnostics.triangles = diag.triangles;
        this.renderDiagnostics.staticWorldDrawCalls = diag.staticWorldDrawCalls;
        this.renderDiagnostics.activeLights = diag.activeLights;
        this.renderDiagnostics.activeDecals = diag.activeDecals;
        this.renderDiagnostics.vramTexturesBytes = diag.vramTexturesBytes;
        this.renderDiagnostics.shaderErrors = diag.shaderErrors;
        this.renderDiagnostics.pcssActive = diag.pcssActive;
        this.renderDiagnostics.ssrActive = diag.ssrActive;
        this.renderDiagnostics.ssilvbActive = diag.ssilvbActive;
        this.renderDiagnostics.ssilvbVramBytes = diag.ssilvbVramBytes;
        this.renderDiagnostics.sh9EffectiveIntensity = diag.sh9EffectiveIntensity;
        this.renderDiagnostics.hiZActive = diag.hiZActive;
        this.renderDiagnostics.aaModeResolved = diag.aaModeResolved;
        this.renderDiagnostics.taaRenderScale = diag.taaRenderScale;
      }
      if (typeof diag?.occludedInstances === 'number') {
        diagOccluded = diag.occludedInstances;
      }
    }
    const cullStats =
      typeof rendererAny.getIndirectCullStats === 'function'
        ? rendererAny.getIndirectCullStats()
        : typeof rendererAny.indirectCuller?.getStats === 'function'
          ? rendererAny.indirectCuller.getStats()
          : rendererAny.indirectCuller?.lastStats;
    if (typeof cullStats?.occludedInstances === 'number') {
      this.renderDiagnostics.occludedInstances = cullStats.occludedInstances;
    } else if (diagOccluded !== undefined) {
      this.renderDiagnostics.occludedInstances = diagOccluded;
    } else {
      this.renderDiagnostics.occludedInstances = undefined;
    }
    this.renderer.getFrameStats?.(this.frameStatsScratch);
  }

  public getRenderer(): EngineRenderer {
    return this.renderer;
  }

  public setDynamicLights(lights: readonly DynamicLightDesc[]): void {
    this.renderer.setDynamicLights(lights);
  }

  public setProjectedDecals(decals: readonly ProjectedDecalDesc[]): void {
    this.renderer.setProjectedDecals(decals);
  }

  public async setGtaoEnabled(enabled: boolean): Promise<void> {
    await this.renderer.setGtaoEnabled(enabled);
    this.currentLook = resolveLookDev(
      { post: { gtao: { enabled: Boolean(enabled) } } },
      this.getLook(),
    );
    if (this.paused) {
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public getLook(): LookDevConfig {
    if (!this.headless) {
      const rendererAny = this.renderer as unknown as {
        getLookDev?: () => LookDevConfig;
      };
      if (typeof rendererAny?.getLookDev === 'function') {
        const rendererLook = rendererAny.getLookDev();
        if (rendererLook !== this.lastRendererLookRef) {
          this.lastRendererLookRef = rendererLook;
          this.currentLook = rendererLook;
        }
      }
    }
    return this.currentLook;
  }

  public async setLook(patch: LookDevPatch | LookPresetName): Promise<LookDevConfig> {
    const patchObj: LookDevPatch = typeof patch === 'string' ? { preset: patch } : patch;
    const next = resolveLookDev(patchObj, this.getLook());
    this.currentLook = next;
    if (!this.headless) {
      const rendererAny = this.renderer as unknown as {
        applyLookDevAsync?: (p: LookDevPatch) => Promise<LookDevConfig>;
        applyLookDev?: (p: LookDevPatch) => LookDevConfig;
      };
      if (typeof rendererAny?.applyLookDevAsync === 'function') {
        const applied = await rendererAny.applyLookDevAsync(patchObj);
        this.lastRendererLookRef = applied;
        this.currentLook = applied;
      } else if (typeof rendererAny?.applyLookDev === 'function') {
        const applied = rendererAny.applyLookDev(patchObj);
        this.lastRendererLookRef = applied;
        this.currentLook = applied;
      }
      if (this.paused) {
        this.needsStaticRenderWhilePaused = true;
        this.ensureLoopScheduled();
      }
    }
    return this.currentLook;
  }

  public applyLookPreset(preset: LookPresetName): Promise<LookDevConfig> {
    return this.setLook({ preset });
  }

  public readWorldStateHash(): string {
    const sim = this.simExports;
    if (
      !sim ||
      typeof sim.sim_state_hash_lo !== 'function' ||
      typeof sim.sim_state_hash_hi !== 'function'
    ) {
      return '0x0000000000000000';
    }
    const hi = (sim.sim_state_hash_hi() >>> 0).toString(16).padStart(8, '0');
    const lo = (sim.sim_state_hash_lo() >>> 0).toString(16).padStart(8, '0');
    return `0x${hi}${lo}`;
  }

  public registerDecalAtlas(atlas: DecalAtlasConfig): void {
    this.renderer.registerDecalAtlas(atlas);
  }

  public addStaticWorldChunk(
    source: THREE.Object3D | GLTF,
    options?: StaticWorldChunkOptions,
  ): StaticWorldChunkHandle {
    return this.renderer.addStaticWorldChunk(source, options);
  }

  public loadStaticWorldChunk(
    url: string,
    options?: StaticWorldChunkOptions,
  ): Promise<StaticWorldChunkHandle> {
    return this.renderer.loadStaticWorldChunk(url, options);
  }

  public readVoiceOcclusion(voiceId: number): number {
    const id = voiceId >>> 0;
    this.lastVoiceProbeId = id;
    const sim = this.simExports;
    if (!sim || typeof sim.sim_voice_occlusion !== 'function') {
      return 0;
    }
    const occ = sim.sim_voice_occlusion(id);
    const safe = Number.isFinite(occ) ? occ : 0;
    this.lastVoiceOcclusion = safe;
    return safe;
  }

  public readEntityPoses(entityIds: readonly number[]): EngineEntityPoseRecord[] {
    const sim = this.simExports;
    const out: EngineEntityPoseRecord[] = [];
    if (
      !sim ||
      typeof sim.sim_entity_pose !== 'function' ||
      typeof sim.sim_scratch_ptr !== 'function'
    ) {
      for (let i = 0; i < entityIds.length; i++) {
        out.push({
          entity: entityIds[i]! >>> 0,
          alive: false,
          x: 0,
          y: 0,
          z: 0,
          qx: 0,
          qy: 0,
          qz: 0,
          qw: 1,
        });
      }
      return out;
    }
    const scratchPtr = sim.sim_scratch_ptr() >>> 0;
    const dv = scratchPtr > 0 ? this.getMemoryDataView(sim.memory.buffer) : null;
    for (let i = 0; i < entityIds.length; i++) {
      const id = entityIds[i]! >>> 0;
      const ok = dv !== null ? sim.sim_entity_pose(id, scratchPtr) !== 0 : false;
      if (!ok || dv === null) {
        out.push({
          entity: id,
          alive: false,
          x: 0,
          y: 0,
          z: 0,
          qx: 0,
          qy: 0,
          qz: 0,
          qw: 1,
        });
      } else {
        out.push({
          entity: id,
          alive: true,
          x: dv.getFloat32(scratchPtr, true),
          y: dv.getFloat32(scratchPtr + 4, true),
          z: dv.getFloat32(scratchPtr + 8, true),
          qx: dv.getFloat32(scratchPtr + 12, true),
          qy: dv.getFloat32(scratchPtr + 16, true),
          qz: dv.getFloat32(scratchPtr + 20, true),
          qw: dv.getFloat32(scratchPtr + 24, true),
        });
      }
    }
    return out;
  }

  /**
   * Exercises the real CSP-safe KTX2 (`CspSafeKTX2Loader` + `basis-transcoder.worker.ts`)
   * and embedded-image GLB (`GLTFLoader` + `registerCspSafeGlbImagePlugin`) streaming paths
   * on the active renderer backend without leaking temporary GLTF GPU resources.
   */
  public async probeAssetStreaming(
    req: AssetStreamingProbeRequest,
  ): Promise<AssetStreamingProbeResult> {
    let ktx2Result: AssetStreamingProbeResult['ktx2'];
    let glbResult: AssetStreamingProbeResult['glb'];

    if (req.ktx2Bytes || req.ktx2Url) {
      const key = req.ktx2Key ?? req.ktx2Url ?? '__probe_ktx2__';
      const tex = req.ktx2Bytes
        ? await this.renderer.streamer.parseKtx2Buffer(key, req.ktx2Bytes)
        : await this.renderer.streamer.enqueueKtx2Stream({
            key,
            url: req.ktx2Url!,
            boundingRadius: 1,
            distanceSq: 1,
          });
      const img = tex.image as { width?: number; height?: number } | undefined;
      const mipmaps = (tex as { mipmaps?: Array<{ width?: number; height?: number }> }).mipmaps;
      const mip0 = Array.isArray(mipmaps) ? mipmaps[0] : undefined;
      ktx2Result = {
        width: img?.width ?? mip0?.width ?? 0,
        height: img?.height ?? mip0?.height ?? 0,
        format: Number(tex.format),
        mipLevels: Array.isArray(mipmaps) ? mipmaps.length : 0,
        streamedVramBytes: this.renderer.streamer.streamedVramBytes,
      };
    }

    if (req.glbBytes || req.glbUrl) {
      const gltf = req.glbBytes
        ? await this.renderer.streamer.parseGltf(req.glbBytes, '', { cache: false })
        : await this.renderer.streamer.loadGltf(req.glbUrl!, { cache: false });
      let meshCount = 0;
      let textureWidth = 0;
      let textureHeight = 0;
      let hasImageBitmap = false;
      const disposedTextures = new Set<object>();

      gltf.scene?.traverse((obj) => {
        const mesh = obj as {
          isMesh?: boolean;
          geometry?: { dispose?: () => void };
          material?: unknown;
        };
        if (mesh.isMesh) {
          meshCount += 1;
        }
        const mats = Array.isArray(mesh.material)
          ? mesh.material
          : mesh.material
            ? [mesh.material]
            : [];
        for (const mat of mats) {
          if (!mat || typeof mat !== 'object') continue;
          const rec = mat as Record<string, unknown>;
          const primaryMap = rec.map as
            | { image?: { width?: number; height?: number } }
            | undefined;
          if (textureWidth === 0 && primaryMap?.image) {
            textureWidth = primaryMap.image.width ?? 0;
            textureHeight = primaryMap.image.height ?? 0;
            hasImageBitmap =
              typeof ImageBitmap !== 'undefined' && primaryMap.image instanceof ImageBitmap;
          }
          for (const val of Object.values(rec)) {
            if (val && typeof val === 'object' && (val as { isTexture?: boolean }).isTexture) {
              if (!disposedTextures.has(val)) {
                disposedTextures.add(val);
                const texObj = val as {
                  image?: { close?: () => void };
                  dispose?: () => void;
                };
                texObj.dispose?.();
                if (typeof texObj.image?.close === 'function') {
                  texObj.image.close();
                }
              }
            }
          }
          (mat as { dispose?: () => void }).dispose?.();
        }
        mesh.geometry?.dispose?.();
      });

      glbResult = {
        meshCount,
        textureWidth,
        textureHeight,
        hasImageBitmap,
      };
    }

    return {
      loadersInitialized: this.renderer.streamer.isLoadersInitialized,
      ...(ktx2Result ? { ktx2: ktx2Result } : {}),
      ...(glbResult ? { glb: glbResult } : {}),
    };
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.residencyAdapter = null;
    this.gcolSceneBytesCache = undefined;
    this.stopLoop();
    while (this.pendingStepTickQueue.length > 0) {
      const pending = this.pendingStepTickQueue.shift()!;
      pending.reject(new Error('EngineRuntimeCore disposed while stepTicks pending'));
    }
    await this.options.gameHost?.dispose?.();
    this.gameContext = null;
    this.syncEntityMetaSource(null);
    this.cachedPolishBucketBuffer = null;
    this.cachedPolishBucketOffset = -1;
    this.cachedPolishBucketTiers = null;
    this.cachedMagicBuffer = null;
    this.cachedMagicDv = null;
    this.lastSyncedCohortLodSpecs = null;
    this.polishSnapshotValid = false;
    if (!this.headless) {
      this.renderer.setEntityMetaSource?.(null);
      this.renderer.setPolishBucketLodTiers?.(null);
      this.renderer.markBootCurtainDropped?.(null);
      this.renderer.streamer?.setResidencyPlanner?.(null);
      await this.renderer.dispose();
    }
    this.simExports = null;
  }

  private emitBootProgress(
    phase: PolishBootPhaseName,
    phaseCode: number,
    progressBps: number,
    label?: string,
    curtainDropped = false,
    advanceWasm = false,
  ): void {
    const clampedBps = Math.max(0, Math.min(10_000, Math.round(progressBps)));
    if (advanceWasm && this.polishEnabled && this.simExports) {
      this.simExports.polish_boot_advance?.(phaseCode, clampedBps, curtainDropped ? 1 : 0);
    }
    this.options.onBootProgress?.({
      phase,
      phaseCode,
      progressBps: clampedBps,
      ...(label !== undefined ? { label } : {}),
      ...(curtainDropped ? { curtainDropped: true } : {}),
    });
  }

  private recordCompileStage(sim: SimWasmExports, stage: number, count: number): void {
    if (stage < 0 || stage > 4 || count <= 0) return;
    const safeCount = Math.max(0, Math.trunc(count));
    this.compileCounts[stage] = (this.compileCounts[stage] ?? 0) + safeCount;
    if (this.polishEnabled) {
      sim.polish_record_compile_stage?.(stage, safeCount);
    }
  }

  private syncWorldConfigPolishFlag(sim: SimWasmExports): void {
    if (typeof sim.sim_config_ptr !== 'function') return;
    const cfgPtr = sim.sim_config_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (cfgPtr === 0 || cfgPtr + WORLD_CONFIG_BYTES > memBuf.byteLength) return;
    const dv = this.getMemoryDataView(memBuf);
    const curFlags = dv.getUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.flags, true);
    const nextFlags = this.polishEnabled
      ? (curFlags | WORLD_FLAG_POLISH_ENABLED) >>> 0
      : (curFlags & ~WORLD_FLAG_POLISH_ENABLED) >>> 0;
    dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.flags, nextFlags, true);
  }

  private resolveBootWarmupCohorts(sim: SimWasmExports): BootWarmupCohortSpec[] {
    if (this.options.polish?.declaredCohorts && this.options.polish.declaredCohorts.length > 0) {
      return [...this.options.polish.declaredCohorts];
    }
    const out: BootWarmupCohortSpec[] = [];
    const seen = new Set<string>();
    const cfgPtr = typeof sim.sim_config_ptr === 'function' ? sim.sim_config_ptr() >>> 0 : 0;
    const tblPtr =
      typeof sim.sim_build_tables_ptr === 'function' ? sim.sim_build_tables_ptr() >>> 0 : 0;
    const memBuf = sim.memory.buffer;
    if (
      cfgPtr > 0 &&
      tblPtr > 0 &&
      cfgPtr + WORLD_CONFIG_BYTES <= memBuf.byteLength &&
      tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + GAME_MAX_COHORTS * COHORT_ARCHETYPE_BYTES <=
        memBuf.byteLength
    ) {
      const dv = this.getMemoryDataView(memBuf);
      const cohortCount = Math.min(
        GAME_MAX_COHORTS,
        dv.getUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cohortCount, true),
      );
      for (let i = 0; i < cohortCount; i++) {
        const cOff =
          tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + i * COHORT_ARCHETYPE_BYTES;
        const meshId = dv.getUint32(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId, true);
        const materialId = dv.getUint32(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.materialId, true);
        const key = `${meshId}:${materialId}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ meshId, materialId, includeIndirect: true });
        }
      }
    }
    return out;
  }

  private shouldPrewarmBootVfx(sceneData: unknown): boolean {
    if (this.options.polish?.vfxPrewarm !== undefined) {
      return Boolean(this.options.polish.vfxPrewarm);
    }
    if ((this.options.polish?.declaredVfxCount ?? 0) > 0) {
      return true;
    }
    if (sceneData && typeof sceneData === 'object') {
      const rec = sceneData as Record<string, unknown>;
      if (
        (Array.isArray(rec.vfx) && rec.vfx.length > 0) ||
        (Array.isArray(rec.emitters) && rec.emitters.length > 0)
      ) {
        return true;
      }
    }
    const vfxStats = this.renderer.getVfxStats?.();
    if (
      vfxStats &&
      (vfxStats.initialized ||
        vfxStats.activeEmitters > 0 ||
        vfxStats.activeTrails > 0 ||
        vfxStats.activeEstimate > 0)
    ) {
      return true;
    }
    return false;
  }

  private enqueuePolishGameCommand(
    sim: SimWasmExports,
    fillFn: (dv: DataView, slotOff: number) => void,
  ): boolean {
    if (typeof sim.sim_cmd_ptr !== 'function') return false;
    const cmdBufPtr = sim.sim_cmd_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (
      cmdBufPtr === 0 ||
      cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + GAME_COMMAND_BYTES > memBuf.byteLength
    ) {
      return false;
    }
    const dv = this.getMemoryDataView(memBuf);
    if (dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, true) !== GAME_CMD_MAGIC) {
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, GAME_CMD_MAGIC, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.abiVersion, this.abiVersion, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity, GAME_CMD_CAPACITY, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.dropped, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.appliedTotal, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameEpoch, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameDtBits, 0, true);
    }
    const cap = Math.min(
      GAME_CMD_CAPACITY,
      dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity, true) || GAME_CMD_CAPACITY,
    );
    const count = dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, true);
    if (count >= cap) return false;
    const slotOff = cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + count * GAME_COMMAND_BYTES;
    if (slotOff + GAME_COMMAND_BYTES > memBuf.byteLength) return false;
    new Uint8Array(memBuf, slotOff, GAME_COMMAND_BYTES).fill(0);
    fillFn(dv, slotOff);
    dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, count + 1, true);
    return true;
  }

  private syncPolishCohortLodSpecsToWasm(sim: SimWasmExports): void {
    const specs = this.renderer.getCohortLodSpecs?.();
    if (!specs || specs.length === 0) {
      this.lastSyncedCohortLodSpecs = specs ?? null;
      return;
    }

    const meshToBuckets = new Map<number, number[]>();
    const cfgPtr = typeof sim.sim_config_ptr === 'function' ? sim.sim_config_ptr() >>> 0 : 0;
    const tblPtr =
      typeof sim.sim_build_tables_ptr === 'function' ? sim.sim_build_tables_ptr() >>> 0 : 0;
    const memBuf = sim.memory.buffer;
    if (
      cfgPtr > 0 &&
      tblPtr > 0 &&
      cfgPtr + WORLD_CONFIG_BYTES <= memBuf.byteLength &&
      tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + GAME_MAX_COHORTS * COHORT_ARCHETYPE_BYTES <=
        memBuf.byteLength
    ) {
      const dv = this.getMemoryDataView(memBuf);
      const cohortCount = Math.min(
        GAME_MAX_COHORTS,
        dv.getUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cohortCount, true),
      );
      for (let b = 0; b < cohortCount; b++) {
        const cOff =
          tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + b * COHORT_ARCHETYPE_BYTES;
        const meshId = dv.getUint32(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId, true);
        let list = meshToBuckets.get(meshId);
        if (!list) {
          list = [];
          meshToBuckets.set(meshId, list);
        }
        list.push(b);
      }
    }

    const hystRatio = this.options.polish?.hysteresisRatio;
    const auxHyst =
      hystRatio !== undefined && Number.isFinite(hystRatio) && hystRatio > 0
        ? Math.max(1, Math.min(9000, Math.round(hystRatio * 10_000)))
        : 0;

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      const mapped = meshToBuckets.get(spec.meshId);
      if (mapped && mapped.length > 0) {
        for (let m = 0; m < mapped.length; m++) {
          const bucket = mapped[m]!;
          this.enqueuePolishGameCommand(sim, (dv, off) => {
            dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.PolishSetBucketLodSpec);
            dv.setUint16(off + GAME_COMMAND_BYTE_OFFSETS.aux16, auxHyst, true);
            dv.setUint32(off + GAME_COMMAND_BYTE_OFFSETS.target, bucket >>> 0, true);
            dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.boundRadius, spec.boundRadius, true);
            dv.setFloat32(
              off + POLISH_LOD_COMMAND_BYTE_OFFSETS.simplifyScale,
              spec.simplifyScale,
              true,
            );
            dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.lod1Error, spec.lod1Error, true);
            dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.lod2Error, spec.lod2Error, true);
            dv.setFloat32(
              off + POLISH_LOD_COMMAND_BYTE_OFFSETS.subpixelMinPx,
              spec.subpixelMinPx,
              true,
            );
            dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.maxDistance, spec.maxDistance, true);
          });
        }
      } else if (spec.meshId >= 0 && spec.meshId < POLISH_MAX_BUCKET_SPECS) {
        this.enqueuePolishGameCommand(sim, (dv, off) => {
          dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.PolishSetBucketLodSpec);
          dv.setUint16(off + GAME_COMMAND_BYTE_OFFSETS.aux16, auxHyst, true);
          dv.setUint32(off + GAME_COMMAND_BYTE_OFFSETS.target, spec.meshId >>> 0, true);
          dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.boundRadius, spec.boundRadius, true);
          dv.setFloat32(
            off + POLISH_LOD_COMMAND_BYTE_OFFSETS.simplifyScale,
            spec.simplifyScale,
            true,
          );
          dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.lod1Error, spec.lod1Error, true);
          dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.lod2Error, spec.lod2Error, true);
          dv.setFloat32(
            off + POLISH_LOD_COMMAND_BYTE_OFFSETS.subpixelMinPx,
            spec.subpixelMinPx,
            true,
          );
          dv.setFloat32(off + POLISH_LOD_COMMAND_BYTE_OFFSETS.maxDistance, spec.maxDistance, true);
        });
      }
    }
    this.lastSyncedCohortLodSpecs = specs;
  }

  private syncPolishGovernorConfigToWasm(sim: SimWasmExports): void {
    const gov = this.options.polish?.governor;
    const rawMode =
      this.governorMode === 'off' || this.isDeterministicLock
        ? POLISH_GOVERNOR_MODE_OFF
        : this.governorMode === 'auto-all'
          ? POLISH_GOVERNOR_MODE_AUTO_ALL
          : this.isMobileDevice
            ? POLISH_GOVERNOR_MODE_AUTO_ALL
            : POLISH_GOVERNOR_MODE_AUTO_MOBILE_ONLY;
    const flags = this.isDeterministicLock ? POLISH_GOVERNOR_CFG_FLAG_DETERMINISTIC_LOCK : 0;
    const targetFps = gov?.targetFps ?? this.options.polish?.targetFps;
    const targetFrameUs =
      gov?.targetFrameMs && gov.targetFrameMs > 0
        ? Math.round(gov.targetFrameMs * 1000)
        : targetFps && targetFps > 0
          ? Math.round(1_000_000 / targetFps)
          : (this.options.quality ?? 'competitive-120hz') === 'competitive-120hz'
            ? 8_333
            : 16_667;
    const renderScaleMinQ8 =
      gov?.renderScaleMin !== undefined && Number.isFinite(gov.renderScaleMin)
        ? Math.max(171, Math.min(256, Math.round(gov.renderScaleMin * 256)))
        : 0;
    const lodBiasMinQ8 =
      gov?.lodBiasMin !== undefined && Number.isFinite(gov.lodBiasMin)
        ? Math.max(192, Math.min(256, Math.round(gov.lodBiasMin * 256)))
        : 0;
    const lodBiasMaxQ8 =
      gov?.lodBiasMax !== undefined && Number.isFinite(gov.lodBiasMax)
        ? Math.max(256, Math.min(384, Math.round(gov.lodBiasMax * 256)))
        : 0;
    const vfxBudgetMinQ8 =
      gov?.vfxBudgetMin !== undefined && Number.isFinite(gov.vfxBudgetMin)
        ? Math.max(64, Math.min(256, Math.round(gov.vfxBudgetMin * 256)))
        : 0;
    const vramBudgetKib = Math.max(1, Math.floor(this.effectiveMaxTextureVramBytes / 1024));

    this.enqueuePolishGameCommand(sim, (dv, off) => {
      dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.PolishSetGovernorCfg);
      dv.setUint8(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.mode, rawMode);
      dv.setUint8(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.flags, flags);
      dv.setUint16(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.renderScaleMinQ8, renderScaleMinQ8, true);
      dv.setUint32(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.targetFrameUs, targetFrameUs, true);
      dv.setUint16(
        off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.downgradeFrames,
        gov?.downgradeFrames ?? 0,
        true,
      );
      dv.setUint16(
        off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.upgradeFrames,
        gov?.upgradeFrames ?? 0,
        true,
      );
      dv.setUint16(
        off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.cooldownFrames,
        gov?.cooldownFrames ?? 0,
        true,
      );
      dv.setUint16(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.lodBiasMinQ8, lodBiasMinQ8, true);
      dv.setUint16(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.lodBiasMaxQ8, lodBiasMaxQ8, true);
      dv.setUint16(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.vfxBudgetMinQ8, vfxBudgetMinQ8, true);
      dv.setUint32(off + POLISH_GOVERNOR_COMMAND_BYTE_OFFSETS.vramBudgetKib, vramBudgetKib, true);
    });
  }

  private syncPolishCullPolicyToWasm(
    sim: SimWasmExports,
    width: number,
    height: number,
    pixelRatio: number,
    forceEval = false,
  ): void {
    const cull = this.computeWasmCullingCameraForRenderer(width, height);
    const viewportHeightPx = Math.max(1, height * Math.max(0.25, pixelRatio));
    const tanHalfFovY = Math.max(1e-4, Math.tan(cull.fovYRad * 0.5));
    const subpixelMinPx = this.options.polish?.subpixelMinPx ?? 1.5;
    const hysteresisRatio = this.options.polish?.hysteresisRatio ?? 0.2;
    const minDwellFrames = this.options.polish?.minDwellFrames ?? 16;
    const policyFlags =
      (this.options.polish?.subpixelCull !== false ? POLISH_CULL_POLICY_FLAG_SUBPIXEL : 0) |
      (this.options.polish?.perEntityLod !== false ? POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD : 0) |
      (forceEval ? POLISH_CULL_POLICY_FLAG_FORCE_EVAL : 0);

    this.enqueuePolishGameCommand(sim, (dv, off) => {
      dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.PolishSetCullPolicy);
      dv.setFloat32(
        off + POLISH_CULL_COMMAND_BYTE_OFFSETS.viewportHeightPx,
        viewportHeightPx,
        true,
      );
      dv.setFloat32(off + POLISH_CULL_COMMAND_BYTE_OFFSETS.tanHalfFovY, tanHalfFovY, true);
      dv.setFloat32(off + POLISH_CULL_COMMAND_BYTE_OFFSETS.subpixelMinPx, subpixelMinPx, true);
      dv.setFloat32(
        off + POLISH_CULL_COMMAND_BYTE_OFFSETS.hysteresisRatio,
        hysteresisRatio,
        true,
      );
      dv.setUint32(off + POLISH_CULL_COMMAND_BYTE_OFFSETS.policyFlags, policyFlags >>> 0, true);
      dv.setUint32(off + POLISH_CULL_COMMAND_BYTE_OFFSETS.minDwellFrames, minDwellFrames >>> 0, true);
    });
  }

  private enqueuePolishLockCullCommand(sim: SimWasmExports, locked: boolean): void {
    const val = locked ? 1 : 0;
    this.enqueuePolishGameCommand(sim, (dv, off) => {
      dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.PolishLockCull);
      dv.setUint16(off + GAME_COMMAND_BYTE_OFFSETS.aux16, val, true);
      dv.setUint32(off + GAME_COMMAND_BYTE_OFFSETS.target, val, true);
    });
  }

  private resolvePolishSnapshotPtr(sim: SimWasmExports): number {
    const featPtr = this.featureTable.get(SimFeatureId.Polish)?.ptr ?? 0;
    if (featPtr > 0) return featPtr;
    return typeof sim.polish_snapshot_ptr === 'function' ? sim.polish_snapshot_ptr() >>> 0 : 0;
  }

  private refreshPolishSnapshotFields(sim: SimWasmExports): number {
    const ptr = this.resolvePolishSnapshotPtr(sim);
    const memBuf = sim.memory.buffer;
    if (ptr === 0 || ptr + POLISH_SNAPSHOT_BYTES > memBuf.byteLength) {
      this.polishSnapshotValid = false;
      return 0;
    }
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.magic, true);
    const version = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.version, true);
    if (magic !== POLISH_MAGIC || version !== POLISH_ABI_VERSION) {
      this.polishSnapshotValid = false;
      return 0;
    }
    const flags = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.flags, true);
    const featPresent = this.featureTable.has(SimFeatureId.Polish);
    if ((flags & POLISH_SNAPSHOT_FLAG_ENABLED) === 0 && !featPresent) {
      this.polishSnapshotValid = false;
      return 0;
    }

    this.polishSnapshotValid = true;
    const pm = this.polishMetricsScratch;
    pm.compileCanvas2d = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.compileCanvas2d, true);
    pm.compileMeshLoad = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.compileMeshLoad, true);
    pm.compileSurfaceAdd = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.compileSurfaceAdd, true);
    pm.compileDrawMiss = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.compileDrawMiss, true);
    pm.compileAsyncSpec = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.compileAsyncSpec, true);
    pm.frameP50Ms = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.frameP50Us, true) * 0.001;
    pm.frameP95Ms = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.frameP95Us, true) * 0.001;
    pm.frameP99Ms = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.frameP99Us, true) * 0.001;
    pm.frameMaxMs = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.frameMaxUs, true) * 0.001;
    pm.gpuP95Ms = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.gpuP95Us, true) * 0.001;
    pm.hitchCount = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.hitchCount, true);
    pm.polishRenderScale =
      dv.getUint16(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.renderScaleQ8, true) / 256;
    pm.polishLodBias = dv.getUint16(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.lodBiasQ8, true) / 256;
    pm.polishVfxBudgetScale =
      dv.getUint16(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.vfxBudgetQ8, true) / 256;
    pm.polishGovernorTier = dv.getUint8(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.governorTier);
    const boundCode = dv.getUint8(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.boundClassification);
    pm.polishBoundClassification =
      boundCode === POLISH_BOUND_CPU
        ? 'cpu'
        : boundCode === POLISH_BOUND_GPU
          ? 'gpu'
          : 'balanced';
    pm.polishVramUsedKiB = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.vramUsedKib, true);
    pm.polishVramBudgetKiB = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.vramBudgetKib, true);
    pm.polishEvictions = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.residencyEvictions, true);
    pm.polishSubpixelCulled = dv.getUint32(
      ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.subpixelCulledCount,
      true,
    );
    pm.polishResidencyInFlight = dv.getUint32(
      ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.residencyInFlight,
      true,
    );
    pm.simP95Us = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.simP95Us, true);
    const snapEncodeP95 = dv.getUint32(ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.encodeP95Us, true);
    pm.encodeP95Us = Math.max(snapEncodeP95, this.lastJsEncodeP95Us);
    pm.postRebuildMissCount = dv.getUint32(
      ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.postRebuildMissCount,
      true,
    );
    return ptr;
  }

  private refreshPolishSnapshotAndLodTiers(sim: SimWasmExports): void {
    const ptr = this.refreshPolishSnapshotFields(sim);
    if (ptr === 0) {
      if (this.cachedPolishBucketTiers !== null) {
        this.cachedPolishBucketTiers = null;
        this.cachedPolishBucketBuffer = null;
        this.cachedPolishBucketOffset = -1;
      }
      if (!this.headless) {
        this.renderer.setPolishBucketLodTiers?.(null);
      }
      return;
    }
    const memBuf = sim.memory.buffer;
    if (
      this.cachedPolishBucketBuffer !== memBuf ||
      this.cachedPolishBucketOffset !== ptr ||
      this.cachedPolishBucketTiers === null
    ) {
      this.cachedPolishBucketBuffer = memBuf;
      this.cachedPolishBucketOffset = ptr;
      this.cachedPolishBucketTiers = new Uint8Array(
        memBuf,
        ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.bucketLodTier,
        POLISH_MAX_BUCKET_SPECS,
      );
    }
    if (!this.headless) {
      this.renderer.setPolishBucketLodTiers?.(this.cachedPolishBucketTiers);
    }
  }

  private applyPolishGovernorToRenderer(): void {
    if (this.headless || typeof this.renderer.applyPolishGovernorControls !== 'function') {
      return;
    }
    const shouldApply =
      !this.isDeterministicLock &&
      (this.governorMode === 'auto-all' ||
        (this.governorMode === 'auto-mobile-only' && this.isMobileDevice));
    if (!shouldApply || !this.polishSnapshotValid) {
      return;
    }
    const pm = this.polishMetricsScratch;
    this.governorControlsScratch.renderScale = pm.polishRenderScale;
    this.governorControlsScratch.lodBias = pm.polishLodBias;
    this.governorControlsScratch.vfxBudgetScale = pm.polishVfxBudgetScale;
    this.renderer.applyPolishGovernorControls(this.governorControlsScratch);
  }

  private createPolishResidencyAdapter(sim: SimWasmExports): ResidencyPlannerAdapter & {
    registerDeferredChunkLod: (entry: {
      readonly chunkId: string;
      readonly lodIndex: number;
      readonly lodUrl: string;
      readonly estBytes?: number;
      readonly priorityQ16?: number;
    }) => void;
    completeUpload: (key: string, actualBytes?: number, ok?: boolean) => void;
  } {
    const keyToId = new Map<string, number>();
    const idToKey = new Map<number, string>();
    const residentFlags = new Map<number, number>();
    const chunkLodMeta = new Map<
      string,
      { readonly chunkId: string; readonly lodIndex: number; readonly lodUrl: string; readonly estBytes: number }
    >();
    const inFlightChunkKeys = new Set<string>();
    const cmdScratch: ResidencyPlannerCommand[] = [];
    const cmdMetaScratch: Array<{ readonly assetId: number; readonly flags: number }> = [];
    const evictKeysScratch: string[] = [];
    let nextAssetId = 1;
    let internalEvicting = false;

    const getOrAllocateAssetId = (key: string): number => {
      let id = keyToId.get(key);
      if (id === undefined) {
        id = nextAssetId++;
        keyToId.set(key, id);
        idToKey.set(id, key);
      }
      return id;
    };

    const completeAssetUpload = (
      id: number,
      actualBytes: number,
      targetTier: number,
      flags: number,
      ok: boolean,
    ): void => {
      if (ok) {
        residentFlags.set(id, flags);
      } else {
        residentFlags.delete(id);
      }
      sim.polish_residency_complete?.(id, Math.max(0, Math.floor(actualBytes)) >>> 0, targetTier, flags, ok ? 1 : 0);
    };

    const mapOp = (opCode: number): ResidencyPlannerOp => {
      switch (opCode) {
        case POLISH_RESIDENCY_OP_LOAD:
          return 'load';
        case POLISH_RESIDENCY_OP_UPGRADE_LOD:
          return 'upgrade-lod';
        case POLISH_RESIDENCY_OP_DOWNGRADE_LOD:
          return 'downgrade-lod';
        case POLISH_RESIDENCY_OP_EVICT:
          return 'evict';
        case POLISH_RESIDENCY_OP_RETIRE_DISPOSE:
          return 'retire-dispose';
        default:
          return 'none';
      }
    };

    const readRingCommands = (
      expectedCount: number,
      collectEvicts: boolean,
    ): ResidencyPlannerCommand[] => {
      cmdScratch.length = 0;
      cmdMetaScratch.length = 0;
      evictKeysScratch.length = 0;
      if (expectedCount <= 0 || typeof sim.polish_cmd_ring_ptr !== 'function') {
        return cmdScratch;
      }
      const ringPtr = sim.polish_cmd_ring_ptr() >>> 0;
      const memBuf = sim.memory.buffer;
      if (ringPtr === 0 || ringPtr + POLISH_CMD_RING_BUFFER_BYTE_OFFSETS.cmds > memBuf.byteLength) {
        return cmdScratch;
      }
      const dv = this.getMemoryDataView(memBuf);
      const magic = dv.getUint32(ringPtr + POLISH_CMD_RING_HEADER_BYTE_OFFSETS.magic, true);
      if (magic !== POLISH_CMD_RING_MAGIC) {
        return cmdScratch;
      }
      const count = Math.min(
        POLISH_MAX_RESIDENCY_CMDS,
        expectedCount,
        dv.getUint32(ringPtr + POLISH_CMD_RING_HEADER_BYTE_OFFSETS.count, true),
      );
      const cmdsBase = ringPtr + POLISH_CMD_RING_BUFFER_BYTE_OFFSETS.cmds;
      for (let i = 0; i < count; i++) {
        const cOff = cmdsBase + i * POLISH_RESIDENCY_CMD_BYTES;
        if (cOff + POLISH_RESIDENCY_CMD_BYTES > memBuf.byteLength) break;
        const assetId = dv.getUint32(cOff + POLISH_RESIDENCY_CMD_BYTE_OFFSETS.assetId, true);
        const opCode = dv.getUint8(cOff + POLISH_RESIDENCY_CMD_BYTE_OFFSETS.op);
        const targetTier = dv.getUint8(cOff + POLISH_RESIDENCY_CMD_BYTE_OFFSETS.targetTier);
        const flags = dv.getUint16(cOff + POLISH_RESIDENCY_CMD_BYTE_OFFSETS.flags, true);
        const estBytes = dv.getUint32(cOff + POLISH_RESIDENCY_CMD_BYTE_OFFSETS.estBytes, true);
        const assetKey = idToKey.get(assetId) ?? '';
        const op = mapOp(opCode);
        if (op === 'evict' && assetKey) {
          residentFlags.delete(assetId);
          if (collectEvicts) {
            evictKeysScratch.push(assetKey);
          }
        }
        cmdScratch.push({
          assetKey,
          assetId,
          op,
          targetTier,
          estBytes,
        });
        cmdMetaScratch.push({ assetId, flags });
      }
      return cmdScratch;
    };

    return {
      registerDeferredChunkLod: (entry) => {
        const key = `chunk_lod:${entry.chunkId}:${entry.lodIndex}`;
        const id = getOrAllocateAssetId(key);
        const estBytes = Math.max(1024, Math.floor(entry.estBytes ?? 256 * 1024)) >>> 0;
        const flags = POLISH_RESIDENCY_FLAG_CHUNK_LOD | POLISH_RESIDENCY_FLAG_GLB_MESH;
        const tier = Math.max(0, Math.min(2, entry.lodIndex | 0));
        chunkLodMeta.set(key, {
          chunkId: entry.chunkId,
          lodIndex: entry.lodIndex,
          lodUrl: entry.lodUrl,
          estBytes,
        });
        residentFlags.set(id, flags);
        sim.polish_residency_touch_and_plan?.(
          id,
          estBytes,
          flags,
          tier,
          entry.priorityQ16 ?? 0x10000,
          0,
        );
      },
      touchOrInsert: (
        key,
        estBytes,
        pinned,
        kind,
        uploadPromise?: Promise<unknown>,
      ) => {
        const id = getOrAllocateAssetId(key);
        const kindFlag =
          kind === 'ktx2' ? POLISH_RESIDENCY_FLAG_KTX2_TEX : POLISH_RESIDENCY_FLAG_GLB_MESH;
        const flags = (pinned ? POLISH_RESIDENCY_FLAG_PINNED : 0) | kindFlag;
        const bytesU32 = Math.max(0, Math.floor(estBytes)) >>> 0;
        residentFlags.set(id, flags);
        // Queue / touch only; completion is deferred strictly until async upload settle.
        sim.polish_residency_touch_and_plan?.(id, bytesU32, flags, 0, 0x10000, 0);
        if (
          uploadPromise &&
          typeof (uploadPromise as PromiseLike<unknown>).then === 'function'
        ) {
          void uploadPromise.then(
            () => {
              completeAssetUpload(id, bytesU32, 0, flags, true);
            },
            () => {
              completeAssetUpload(id, 0, 0, flags, false);
            },
          );
        }
      },
      completeUpload: (key, actualBytes, ok = true) => {
        const id = keyToId.get(key);
        if (id === undefined) return;
        const prevFlags = residentFlags.get(id) ?? POLISH_RESIDENCY_FLAG_KTX2_TEX;
        completeAssetUpload(id, actualBytes ?? 0, 0, prevFlags, ok);
      },
      selectEvictionVictims: (_neededBytes, visitor) => {
        const count = sim.polish_residency_touch_and_plan?.(0, 0, 0, 0, 0, 1) ?? 0;
        if (count <= 0) return;
        const cmds = readRingCommands(count, true);
        for (let i = 0; i < cmds.length; i++) {
          const c = cmds[i]!;
          if (c.op === 'evict' && c.assetKey) {
            internalEvicting = true;
            try {
              if (!visitor(c.assetKey)) break;
            } finally {
              internalEvicting = false;
            }
          }
        }
      },
      onEvicted: (key) => {
        const id = keyToId.get(key);
        if (id === undefined) return;
        const prevFlags = residentFlags.get(id) ?? 0;
        residentFlags.delete(id);
        if (!internalEvicting) {
          sim.polish_residency_complete?.(id, 0, 0, prevFlags, 0);
        }
      },
      advanceFrame: (_frameIndex) => {
        const count = sim.polish_residency_touch_and_plan?.(0, 0, 0, 0, 0, 1) ?? 0;
        if (count <= 0) return cmdScratch.length ? cmdScratch : undefined;
        const cmds = readRingCommands(count, true);
        for (let i = 0; i < cmds.length; i++) {
          const c = cmds[i]!;
          const cMeta = cmdMetaScratch[i] ?? {
            assetId: keyToId.get(c.assetKey ?? '') ?? 0,
            flags: 0,
          };
          if (c.op === 'evict' && c.assetKey) {
            internalEvicting = true;
            try {
              this.renderer.streamer?.evictByKey?.(c.assetKey);
            } finally {
              internalEvicting = false;
            }
          } else if ((c.op === 'load' || c.op === 'upgrade-lod') && c.assetKey) {
            const lodMeta = chunkLodMeta.get(c.assetKey);
            if (
              lodMeta &&
              (cMeta.flags & POLISH_RESIDENCY_FLAG_CHUNK_LOD) !== 0 &&
              typeof this.options.gameHost?.streamChunkLod === 'function'
            ) {
              if (!inFlightChunkKeys.has(c.assetKey)) {
                inFlightChunkKeys.add(c.assetKey);
                void this.options.gameHost
                  .streamChunkLod(lodMeta.chunkId, lodMeta.lodIndex, { swap: true })
                  .then(
                    (ok) => {
                      inFlightChunkKeys.delete(c.assetKey);
                      completeAssetUpload(
                        cMeta.assetId,
                        ok ? lodMeta.estBytes : 0,
                        c.targetTier ?? lodMeta.lodIndex,
                        cMeta.flags,
                        ok,
                      );
                    },
                    () => {
                      inFlightChunkKeys.delete(c.assetKey);
                      completeAssetUpload(
                        cMeta.assetId,
                        0,
                        c.targetTier ?? lodMeta.lodIndex,
                        cMeta.flags,
                        false,
                      );
                    },
                  );
              }
            } else if (c.op === 'upgrade-lod' && c.targetTier !== undefined) {
              this.renderer.staticWorld?.swapChunkLod?.(c.assetKey, c.targetTier);
            }
          } else if (c.op === 'downgrade-lod' && c.assetKey && c.targetTier !== undefined) {
            const lodMeta = chunkLodMeta.get(c.assetKey);
            const targetId = lodMeta ? lodMeta.chunkId : c.assetKey;
            this.renderer.staticWorld?.swapChunkLod?.(targetId, c.targetTier);
          }
        }
        return cmds;
      },
      canStartUpload: () => {
        const maxInFlight = Math.max(
          1,
          Math.min(
            this.isMobileDevice ? 1 : 2,
            this.options.polish?.maxInFlightUploads ?? (this.isMobileDevice ? 1 : 2),
          ),
        );
        const snapPtr = this.resolvePolishSnapshotPtr(sim);
        const memBuf = sim.memory.buffer;
        if (snapPtr > 0 && snapPtr + POLISH_SNAPSHOT_BYTES <= memBuf.byteLength) {
          const dv = this.getMemoryDataView(memBuf);
          const inFlight = dv.getUint32(
            snapPtr + POLISH_SNAPSHOT_BYTE_OFFSETS.residencyInFlight,
            true,
          );
          return inFlight < maxInFlight;
        }
        return true;
      },
    };
  }

  /**
   * Updates the pre-allocated Feature 11 (`SimFeatureId.RenderEntityMeta`) source wrapper
   * without heap allocations on the per-frame render path.
   */
  private syncEntityMetaSource(simExports: SimWasmExports | null): RenderEntityMetaSource | null {
    this.entityMetaSourceRef.simExports = simExports;
    return simExports ? this.entityMetaSourceRef : null;
  }

  private refreshFeatureTable(simExports: SimWasmExports): void {
    this.featureTable.clear();
    if (
      typeof simExports.sim_feature_table_ptr !== 'function' ||
      typeof simExports.sim_feature_table_len !== 'function'
    ) {
      return;
    }
    const tablePtr = simExports.sim_feature_table_ptr() >>> 0;
    const tableLen = Math.min(
      SIM_FEATURE_TABLE_MAX_ENTRIES,
      simExports.sim_feature_table_len() >>> 0,
    );
    const memBuf = simExports.memory.buffer;
    if (
      tablePtr > 0 &&
      tableLen > 0 &&
      tablePtr + tableLen * SIM_FEATURE_TABLE_ENTRY_BYTES <= memBuf.byteLength
    ) {
      const dv = this.getMemoryDataView(memBuf);
      for (let i = 0; i < tableLen; i++) {
        const base = tablePtr + i * SIM_FEATURE_TABLE_ENTRY_BYTES;
        const featureId = dv.getUint32(
          base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId,
          true,
        );
        const version = dv.getUint32(
          base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
          true,
        );
        assertFeatureEntryVersion(
          featureId,
          version,
          this.simWasmUrl || undefined,
          'runtime-feature-table',
        );
        const ptr = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, true);
        const len = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, true);
        this.featureTable.set(featureId, { featureId, version, ptr, len });
      }
    }
  }

  private getMemoryDataView(memBuf: ArrayBufferLike): DataView {
    if (this.cachedMagicBuffer !== memBuf || this.cachedMagicDv === null) {
      this.cachedMagicBuffer = memBuf;
      this.cachedMagicDv = new DataView(memBuf);
    }
    return this.cachedMagicDv;
  }

  private getValidAnimHeaderOffset(sim: SimWasmExports): number | undefined {
    if (typeof sim.sim_anim_header_ptr !== 'function') return undefined;
    const ptr = sim.sim_anim_header_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (ptr === 0 || ptr + RENDER_ANIM_HEADER_BYTES > memBuf.byteLength) {
      return undefined;
    }
    const magic = this.getMemoryDataView(memBuf).getUint32(
      ptr + RENDER_ANIM_HEADER_BYTE_OFFSETS.magic,
      true,
    );
    return magic === RENDER_ANIM_MAGIC ? ptr : undefined;
  }

  private getValidNavDebugOffsets(
    sim: SimWasmExports,
  ):
    | {
        navInfoByteOffset: number;
        navLayerByteOffset: number;
        navSlot: number;
        navLayer: number;
      }
    | undefined {
    if (typeof sim.sim_nav_debug_layer_ptr !== 'function') {
      return undefined;
    }
    const navInfoPtr =
      (typeof sim.sim_nav_info_ptr === 'function' ? sim.sim_nav_info_ptr() >>> 0 : 0) ||
      (this.featureTable.get(SimFeatureId.Nav)?.ptr ?? 0);
    const memBuf = sim.memory.buffer;
    if (navInfoPtr === 0 || navInfoPtr + NAV_INFO_BYTES > memBuf.byteLength) {
      return undefined;
    }
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.magic, true);
    const version = dv.getUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.version, true);
    if (magic !== NAV_INFO_MAGIC || version !== GERRY_ABI_VERSION) {
      return undefined;
    }
    const navLayerPtr = sim.sim_nav_debug_layer_ptr(this.navDebugSlot, this.navDebugLayer) >>> 0;
    if (navLayerPtr === 0 || navLayerPtr >= memBuf.byteLength) {
      return undefined;
    }
    return {
      navInfoByteOffset: navInfoPtr,
      navLayerByteOffset: navLayerPtr,
      navSlot: this.navDebugSlot,
      navLayer: this.navDebugLayer,
    };
  }

  private getValidDebugDrawOffset(sim: SimWasmExports): number | undefined {
    const ptr =
      (typeof sim.sim_debug_draw_ptr === 'function' ? sim.sim_debug_draw_ptr() >>> 0 : 0) ||
      (this.featureTable.get(SimFeatureId.DebugDraw)?.ptr ?? 0);
    const memBuf = sim.memory.buffer;
    if (ptr === 0 || ptr + DEBUG_DRAW_BUFFER_HEADER_BYTES > memBuf.byteLength) {
      return undefined;
    }
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(
      ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic,
      true,
    );
    const version = dv.getUint32(
      ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version,
      true,
    );
    return magic === AI_DEBUG_MAGIC && version === AI_ABI_VERSION ? ptr : undefined;
  }

  private pushDeviceLostLog(event: DeviceLostTelemetryEvent): void {
    if (this.recentDeviceLostLog.length >= BUG_REPORT_LOG_LIMIT) {
      this.recentDeviceLostLog.shift();
    }
    this.recentDeviceLostLog.push(event);
  }

  private async recoverFromDeviceLost(info: {
    readonly api: string;
    readonly message: string;
    readonly reason?: string;
    readonly recoverable: boolean;
  }): Promise<void> {
    if (this.recoveringDevice || this.disposed) return;
    this.recoveringDevice = true;
    const tStart = performance.now();
    const sim = this.simExports;
    try {
      let backend: RenderBackendKind = this.renderer.backend;
      const rendererWithRecover = this.renderer as unknown as {
        reconstructRenderer?: () => Promise<RenderBackendKind>;
      };
      if (typeof rendererWithRecover.reconstructRenderer === 'function') {
        backend = await rendererWithRecover.reconstructRenderer();
      } else {
        const oldRenderer = this.renderer;
        try {
          await oldRenderer.dispose();
        } catch {
          // Old GPU context already lost; ignore disposal cleanup errors
        }
        const rebuilt = this.createEngineRenderer();
        backend = await (
          rebuilt.init as (opts?: {
            readonly skipInitialWarmup?: boolean;
          }) => Promise<RenderBackendKind>
        )({ skipInitialWarmup: true });
        this.renderer = rebuilt;
        if (this.gameContext) {
          this.gameContext = {
            ...this.gameContext,
            renderer: rebuilt,
          };
        }
      }

      if (this.disposed) return;

      if (sim && !this.headless) {
        this.renderer.setEntityMetaSource?.(this.syncEntityMetaSource(sim));
        if (this.polishEnabled && this.residencyAdapter) {
          this.renderer.streamer?.setResidencyPlanner?.(this.residencyAdapter);
          this.refreshPolishSnapshotAndLodTiers(sim);
        }
        const staticCount = sim.sim_static_collider_count();
        if (
          staticCount > 0 &&
          !this.options.skipDefaultStaticArchitectureMesh &&
          this.renderer.staticArchitecture.buildFromWasmBoxes
        ) {
          const staticBatch = this.renderer.staticArchitecture.buildFromWasmBoxes(
            sim.memory,
            sim.sim_static_collider_ptr(),
            staticCount,
            8,
          );
          this.renderer.scene.add(staticBatch);
        }
        if (this.options.collisionDebug) {
          if (this.gcolSceneBytesCache) {
            this.renderer.setCollisionDebug(true, this.gcolSceneBytesCache);
          } else if (staticCount > 0) {
            this.renderer.collisionDebug.buildFromWasmBoxes(
              sim.memory,
              sim.sim_static_collider_ptr(),
              staticCount,
              8,
            );
            this.renderer.setCollisionDebug(true);
          }
        }
        if (this.renderer.telemetryHud) {
          this.renderer.telemetryHud.enabled = this.hudEnabled;
          this.renderer.telemetryHud.syncEnabledUniform();
        }
        this.lastRendererLookRef = null;
        await this.setLook(this.currentLook).catch(() => {});
        if (this.polishEnabled && typeof this.renderer.warmupBootPipelinesAsync === 'function') {
          await this.renderer.warmupBootPipelinesAsync({
            declaredCohorts: this.resolveBootWarmupCohorts(sim),
            vfxPrewarm: this.shouldPrewarmBootVfx(this.options.sceneData),
            wasmMemory: sim.memory,
            renderHeaderByteOffset: sim.sim_render_header_ptr(),
          });
        } else {
          await this.renderer.warmupScenePipelinesAsync?.();
        }
      }

      this.deviceRecoveryCount += 1;
      const recoveredEvent: DeviceLostTelemetryEvent = {
        timestampMs: Date.now(),
        api: `${info.api} -> ${backend}`,
        message: info.message,
        ...(info.reason ? { reason: info.reason } : {}),
        recoverable: info.recoverable,
        recovered: true,
        recoveryDurationMs: Math.max(0, Math.round(performance.now() - tStart)),
      };
      this.pushDeviceLostLog(recoveredEvent);
      this.options.onDeviceLost?.(recoveredEvent);
      if (this.running) {
        this.ensureLoopScheduled();
      }
    } catch (err) {
      this.stopLoop();
      const failedEvent: DeviceLostTelemetryEvent = {
        timestampMs: Date.now(),
        api: info.api,
        message: info.message,
        ...(info.reason ? { reason: info.reason } : {}),
        recoverable: info.recoverable,
        recovered: false,
        recoveryDurationMs: Math.max(0, Math.round(performance.now() - tStart)),
      };
      this.pushDeviceLostLog(failedEvent);
      this.options.onDeviceLost?.(failedEvent);
      this.reportRuntimeError(
        err instanceof Error
          ? err
          : new Error(`GPU recovery failed after device.lost (${info.api}): ${String(err)}`),
      );
    } finally {
      this.recoveringDevice = false;
    }
  }

  private reportRuntimeError(err: unknown): void {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    if (this.recentErrorsLog.length >= BUG_REPORT_LOG_LIMIT) {
      this.recentErrorsLog.shift();
    }
    this.recentErrorsLog.push(errorObj.message);
    if (this.options.onRuntimeError) {
      this.options.onRuntimeError(errorObj);
    } else {
      console.error('[EngineRuntimeCore runtime error]', errorObj);
    }
  }

  private recordEncodeSampleUs(encodeUs: number): void {
    const clamped = Math.max(0, Math.round(encodeUs)) >>> 0;
    this.encodeSamplesUs[this.encodeSampleCount % SAMPLE_RING_CAPACITY] = clamped;
    this.encodeSampleCount += 1;
    const n = Math.min(SAMPLE_RING_CAPACITY, this.encodeSampleCount);
    if (n <= 0) return;
    const sorted = Array.from(this.encodeSamplesUs.subarray(0, n)).sort((a, b) => a - b);
    const idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.95) - 1));
    this.lastJsEncodeP95Us = sorted[idx] ?? 0;
  }

  private readInputHeldLo(sim: SimWasmExports): number {
    const ptr = sim.sim_input_ptr() >>> 0;
    const mem = sim.memory.buffer;
    if (ptr === 0 || ptr + INPUT_FRAME_STATE_BYTES > mem.byteLength) return 0;
    return this.getMemoryDataView(mem).getUint32(ptr + INPUT_BYTE_OFFSETS.buttonsHeld, true);
  }

  private readInputHeldHi(sim: SimWasmExports): number {
    const ptr = sim.sim_input_ptr() >>> 0;
    const mem = sim.memory.buffer;
    if (ptr === 0 || ptr + INPUT_FRAME_STATE_BYTES > mem.byteLength) return 0;
    return this.getMemoryDataView(mem).getUint32(ptr + INPUT_BYTE_OFFSETS.buttonsHeld + 4, true);
  }

  private readInputLookDx(sim: SimWasmExports): number {
    const ptr = sim.sim_input_ptr() >>> 0;
    const mem = sim.memory.buffer;
    if (ptr === 0 || ptr + INPUT_FRAME_STATE_BYTES > mem.byteLength) return 0;
    return (
      this.getMemoryDataView(mem).getInt32(ptr + INPUT_BYTE_OFFSETS.mouseDxAccum, true) *
      INPUT_FIXED_INV_SCALE
    );
  }

  private readInputLookDy(sim: SimWasmExports): number {
    const ptr = sim.sim_input_ptr() >>> 0;
    const mem = sim.memory.buffer;
    if (ptr === 0 || ptr + INPUT_FRAME_STATE_BYTES > mem.byteLength) return 0;
    return (
      this.getMemoryDataView(mem).getInt32(ptr + INPUT_BYTE_OFFSETS.mouseDyAccum, true) *
      INPUT_FIXED_INV_SCALE
    );
  }

  private readonly bugAxesScratch = new Int16Array(6);

  private readInputAxesScratch(sim: SimWasmExports): Int16Array {
    this.bugAxesScratch.fill(0);
    const ptr = sim.sim_input_ptr() >>> 0;
    const mem = sim.memory.buffer;
    if (ptr === 0 || ptr + INPUT_FRAME_STATE_BYTES > mem.byteLength) return this.bugAxesScratch;
    const dv = this.getMemoryDataView(mem);
    for (let i = 0; i < 6; i++) {
      this.bugAxesScratch[i] = dv.getInt16(
        ptr + INPUT_BYTE_OFFSETS.gamepadAxesSnorm16 + i * 2,
        true,
      );
    }
    return this.bugAxesScratch;
  }

  private recordTickToBugReportRing(
    sim: SimWasmExports,
    tick: number,
    dtSeconds: number,
    heldLo: number,
    heldHi: number,
    axesSnorm16: Int16Array,
    lookDx: number,
    lookDy: number,
  ): void {
    const idx = this.bugRingCursor;
    this.bugTickRing[idx] = tick >>> 0;
    this.bugDtRing[idx] = dtSeconds;
    this.bugHeldLoRing[idx] = heldLo >>> 0;
    this.bugHeldHiRing[idx] = heldHi >>> 0;
    const axBase = idx * 6;
    for (let i = 0; i < 6; i++) {
      this.bugAxesRing[axBase + i] = axesSnorm16[i] ?? 0;
    }
    this.bugLookDxRing[idx] = lookDx;
    this.bugLookDyRing[idx] = lookDy;
    if (this.pendingCommandsForBugRing.length > 0) {
      let arr = this.bugCmdRing[idx];
      if (!arr) {
        arr = [];
        this.bugCmdRing[idx] = arr;
      } else {
        arr.length = 0;
      }
      for (let i = 0; i < this.pendingCommandsForBugRing.length; i++) {
        arr.push(this.pendingCommandsForBugRing[i]!);
      }
      this.pendingCommandsForBugRing.length = 0;
    } else if (this.bugCmdRing[idx] !== null) {
      this.bugCmdRing[idx]!.length = 0;
    }

    this.bugRingCursor = (idx + 1) % BUG_REPORT_RING_CAPACITY;
    if (this.bugRingCount < BUG_REPORT_RING_CAPACITY) {
      this.bugRingCount += 1;
    }

    const tickU32 = tick >>> 0;
    if (this.bugLastCheckpointTick < 0 || tickU32 - this.bugLastCheckpointTick >= 30) {
      let stateHash = this.readWorldStateHash();
      const hdrPtr = sim.sim_render_header_ptr() >>> 0;
      const memBuf = sim.memory.buffer;
      if (hdrPtr + RENDER_FRAME_HEADER_BYTES <= memBuf.byteLength) {
        const dv = this.getMemoryDataView(memBuf);
        if (dv.getUint32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.magic, true) === RENDER_FRAME_MAGIC) {
          const flags = dv.getUint32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.frameFlags, true);
          if ((flags & RENDER_FRAME_FLAG_HASH_VALID) !== 0) {
            const hLo = dv.getUint32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.stateHashLo, true);
            const hHi = dv.getUint32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.stateHashHi, true);
            stateHash = `0x${(hHi >>> 0).toString(16).padStart(8, '0')}${(hLo >>> 0).toString(16).padStart(8, '0')}`;
          }
        }
      }
      this.bugCheckpoints[this.bugCheckpointCursor] = {
        tick: tickU32,
        stateHash,
        entityCount: sim.sim_total_entity_count() >>> 0,
        awakeBodies: sim.sim_awake_body_count() >>> 0,
      };
      this.bugCheckpointCursor = (this.bugCheckpointCursor + 1) % BUG_REPORT_CHECKPOINT_CAPACITY;
      if (this.bugCheckpointCount < BUG_REPORT_CHECKPOINT_CAPACITY) {
        this.bugCheckpointCount += 1;
      }
      this.bugLastCheckpointTick = tickU32;
    }
  }

  /**
   * Captures the bounded 1,800-tick input/command ring, periodic state-hash checkpoints,
   * SimDiagnostics (F13), Polish P95 telemetry, and recent error / deviceLost logs without mutating state.
   */
  public captureBugReportData(): BugReportRuntimeCapture {
    const sim = this.simExports;
    const ticks: BugReportTraceTickEntry[] = [];
    const total = this.bugRingCount;
    const startIdx =
      total < BUG_REPORT_RING_CAPACITY ? 0 : this.bugRingCursor;
    for (let n = 0; n < total; n++) {
      const idx = (startIdx + n) % BUG_REPORT_RING_CAPACITY;
      const heldLo = this.bugHeldLoRing[idx] ?? 0;
      const heldHi = this.bugHeldHiRing[idx] ?? 0;
      const actions: string[] = [];
      for (let bit = 0; bit < 32; bit++) {
        if ((heldLo & (1 << bit)) !== 0) {
          actions.push(INPUT_ACTION_NAMES_BY_BIT[bit] ?? `action_${bit}`);
        }
      }
      for (let bit = 0; bit < 32; bit++) {
        if ((heldHi & (1 << bit)) !== 0) {
          const id = bit + 32;
          actions.push(INPUT_ACTION_NAMES_BY_BIT[id] ?? `action_${id}`);
        }
      }
      const axBase = idx * 6;
      const moveX = decodeSnorm16(this.bugAxesRing[axBase] ?? 0);
      const moveY = decodeSnorm16(this.bugAxesRing[axBase + 1] ?? 0);
      const lookX = decodeSnorm16(this.bugAxesRing[axBase + 2] ?? 0);
      const lookY = decodeSnorm16(this.bugAxesRing[axBase + 3] ?? 0);
      const triggerL = decodeSnorm16(this.bugAxesRing[axBase + 4] ?? 0);
      const triggerR = decodeSnorm16(this.bugAxesRing[axBase + 5] ?? 0);
      const hasAxes =
        moveX !== 0 ||
        moveY !== 0 ||
        lookX !== 0 ||
        lookY !== 0 ||
        triggerL !== 0 ||
        triggerR !== 0;
      const dx = this.bugLookDxRing[idx] ?? 0;
      const dy = this.bugLookDyRing[idx] ?? 0;
      const cmds = this.bugCmdRing[idx];
      ticks.push({
        tick: this.bugTickRing[idx] ?? 0,
        ...(Number.isFinite(this.bugDtRing[idx]) && (this.bugDtRing[idx] ?? 0) > 0
          ? { dt: this.bugDtRing[idx] }
          : {}),
        ...(actions.length > 0 ? { actions } : {}),
        ...(hasAxes
          ? { axes: { moveX, moveY, lookX, lookY, triggerL, triggerR } }
          : {}),
        ...(dx !== 0 || dy !== 0 ? { lookDelta: [dx, dy] as const } : {}),
        ...(cmds && cmds.length > 0
          ? { commands: cmds.map((c) => (c.payload !== undefined ? { name: c.name, payload: c.payload } : { name: c.name })) }
          : {}),
      });
    }

    const checkpoints: BugReportTraceCheckpoint[] = [];
    const cpTotal = this.bugCheckpointCount;
    const cpStart =
      cpTotal < BUG_REPORT_CHECKPOINT_CAPACITY ? 0 : this.bugCheckpointCursor;
    for (let i = 0; i < cpTotal; i++) {
      const cp = this.bugCheckpoints[(cpStart + i) % BUG_REPORT_CHECKPOINT_CAPACITY];
      if (cp) checkpoints.push(cp);
    }

    const truthHash = sim ? this.readWorldStateHash() : undefined;
    if (sim) {
      const latestTick = sim.sim_tick_count() >>> 0;
      if (
        truthHash &&
        (checkpoints.length === 0 || checkpoints[checkpoints.length - 1]!.tick !== latestTick)
      ) {
        checkpoints.push({
          tick: latestTick,
          stateHash: truthHash,
          entityCount: sim.sim_total_entity_count() >>> 0,
          awakeBodies: sim.sim_awake_body_count() >>> 0,
        });
      }
    }

    let sceneHash: string | null = null;
    if (
      sim &&
      typeof sim.sim_scene_hash_lo === 'function' &&
      typeof sim.sim_scene_hash_hi === 'function'
    ) {
      const lo = sim.sim_scene_hash_lo() >>> 0;
      const hi = sim.sim_scene_hash_hi() >>> 0;
      if (lo !== 0 || hi !== 0) {
        sceneHash = `0x${hi.toString(16).padStart(8, '0')}${lo.toString(16).padStart(8, '0')}`;
      }
    }

    const simDiagnostics =
      sim && typeof sim.sim_diagnostics_ptr === 'function'
        ? decodeSimDiagnostics(sim.memory.buffer, sim.sim_diagnostics_ptr())
        : null;
    if (sim && this.polishEnabled) {
      this.refreshPolishSnapshotFields(sim);
    }
    const pm = this.polishMetricsScratch;
    const polish = this.polishSnapshotValid
      ? {
          simP95Us: pm.simP95Us,
          encodeP95Us: pm.encodeP95Us,
          postRebuildMissCount: pm.postRebuildMissCount,
          frameP50Ms: pm.frameP50Ms,
          frameP95Ms: pm.frameP95Ms,
          frameP99Ms: pm.frameP99Ms,
          frameMaxMs: pm.frameMaxMs,
          gpuP95Ms: pm.gpuP95Ms,
          hitchCount: pm.hitchCount,
          residencyInFlight: pm.polishResidencyInFlight,
          vramUsedKiB: pm.polishVramUsedKiB,
          vramBudgetKiB: pm.polishVramBudgetKiB,
          evictions: pm.polishEvictions,
          subpixelCulled: pm.polishSubpixelCulled,
          boundClassification: pm.polishBoundClassification,
        }
      : null;

    const layoutHash =
      sim &&
      typeof sim.sim_abi_layout_hash_lo === 'function' &&
      typeof sim.sim_abi_layout_hash_hi === 'function'
        ? `0x${(sim.sim_abi_layout_hash_hi() >>> 0).toString(16).padStart(8, '0')}${(sim.sim_abi_layout_hash_lo() >>> 0).toString(16).padStart(8, '0')}`
        : GERRY_ABI_LAYOUT_HASH_HEX;

    const rendererAny = this.renderer as unknown as {
      getAdapterInfo?: () => { readonly description?: string; readonly vendor?: string } | null;
      adapterDescription?: string;
    };
    const adapterInfo = rendererAny.getAdapterInfo?.();
    const rendererInfo =
      rendererAny.adapterDescription ??
      (adapterInfo?.description || adapterInfo?.vendor || undefined);

    return {
      engineVersion: ENGINE_RUNTIME_VERSION,
      abiVersion: this.abiVersion,
      layoutHash,
      buildCaps:
        sim && typeof sim.sim_build_caps === 'function'
          ? sim.sim_build_caps() >>> 0
          : (simDiagnostics?.buildCaps ?? 0),
      deterministicWasm: Boolean(this.options.deterministic),
      dim: this.options.dim ?? 3,
      seed: (this.options.seed ?? 1) >>> 0,
      sceneHash,
      backend: this.renderer.backend,
      ...(rendererInfo ? { rendererInfo } : {}),
      hostMode: this.hostMode,
      simUrl: this.simWasmUrl,
      simDiagnostics,
      polish,
      ...(truthHash ? { truthHash } : {}),
      errors: [...this.recentErrorsLog],
      deviceLostEvents: [...this.recentDeviceLostLog],
      ticks,
      checkpoints,
    };
  }

  private syncCameraProjectionToWasm(width: number, height: number): void {
    if (!this.simExports) return;
    const cull = this.computeWasmCullingCameraForRenderer(width, height);
    this.simExports.sim_set_camera_projection(
      cull.fovYRad,
      cull.aspect,
      cull.near,
      cull.far,
    );
  }

  private isBuiltinCameraMode(sim: SimWasmExports): boolean {
    if (typeof sim.sim_config_ptr === 'function') {
      const cfgPtr = sim.sim_config_ptr() >>> 0;
      const memBuf = sim.memory.buffer;
      if (cfgPtr > 0 && cfgPtr + WORLD_CONFIG_BYTES <= memBuf.byteLength) {
        const dv = this.getMemoryDataView(memBuf);
        const abiVer = dv.getUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.abiVersion, true);
        if (abiVer === GERRY_ABI_VERSION) {
          const flags = dv.getUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.flags, true);
          return (flags & WORLD_FLAG_BUILTIN_PLAYER) !== 0;
        }
      }
    }
    return this.options.gameHost === undefined;
  }

  private enqueueWasmCameraCommand(
    sim: SimWasmExports,
    pos: readonly [number, number, number],
    quat: readonly [number, number, number, number],
    builtinMode?: boolean,
  ): boolean {
    if (typeof sim.sim_cmd_ptr !== 'function') return false;
    const cmdBufPtr = sim.sim_cmd_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (
      cmdBufPtr === 0 ||
      cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + GAME_COMMAND_BYTES * 2 >
        memBuf.byteLength
    ) {
      return false;
    }
    const dv = this.getMemoryDataView(memBuf);
    if (dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, true) !== GAME_CMD_MAGIC) {
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, GAME_CMD_MAGIC, true);
      dv.setUint32(
        cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.abiVersion,
        this.abiVersion,
        true,
      );
      dv.setUint32(
        cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity,
        GAME_CMD_CAPACITY,
        true,
      );
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.dropped, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.appliedTotal, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameEpoch, 0, true);
      dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameDtBits, 0, true);
    }
    const cap = Math.min(
      GAME_CMD_CAPACITY,
      dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity, true) ||
        GAME_CMD_CAPACITY,
    );
    let count = dv.getUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, true);
    const needed = builtinMode !== undefined ? 2 : 1;
    if (count + needed > cap) return false;

    const qLen = Math.hypot(quat[0], quat[1], quat[2], quat[3]) || 1;
    const qx = quat[0] / qLen;
    const qy = quat[1] / qLen;
    const qz = quat[2] / qLen;
    const qw = quat[3] / qLen;

    const pOff =
      cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + count * GAME_COMMAND_BYTES;
    new Uint8Array(memBuf, pOff, GAME_COMMAND_BYTES).fill(0);
    dv.setUint8(pOff + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.SetCameraPose);
    dv.setFloat32(pOff + GAME_COMMAND_BYTE_OFFSETS.posePos, pos[0], true);
    dv.setFloat32(pOff + GAME_COMMAND_BYTE_OFFSETS.posePos + 4, pos[1], true);
    dv.setFloat32(pOff + GAME_COMMAND_BYTE_OFFSETS.posePos + 8, pos[2], true);
    dv.setInt16(pOff + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16, encodeSnorm16(qx), true);
    dv.setInt16(pOff + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16 + 2, encodeSnorm16(qy), true);
    dv.setInt16(pOff + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16 + 4, encodeSnorm16(qz), true);
    dv.setInt16(pOff + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16 + 6, encodeSnorm16(qw), true);
    count += 1;

    if (builtinMode !== undefined) {
      const mOff =
        cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + count * GAME_COMMAND_BYTES;
      new Uint8Array(memBuf, mOff, GAME_COMMAND_BYTES).fill(0);
      dv.setUint8(mOff + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.SetCameraMode);
      dv.setUint8(mOff + GAME_COMMAND_BYTE_OFFSETS.flags, builtinMode ? 1 : 0);
      dv.setUint32(mOff + GAME_COMMAND_BYTE_OFFSETS.flagsSetMask, builtinMode ? 1 : 0, true);
      count += 1;
    }

    dv.setUint32(cmdBufPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, count, true);
    return true;
  }

  private computeWasmCullingCameraForRenderer(
    widthOverride?: number,
    heightOverride?: number,
  ): {
    readonly pos: [number, number, number];
    readonly quat: [number, number, number, number];
    readonly fovYRad: number;
    readonly aspect: number;
    readonly near: number;
    readonly far: number;
  } {
    const cam = this.renderer.camera;
    const ov = this.renderer.getCameraOverridePose();
    const pos: [number, number, number] = ov.active
      ? [...ov.position]
      : [cam.position.x, cam.position.y, cam.position.z];
    const quat: [number, number, number, number] = ov.active
      ? [...ov.quaternion]
      : [cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w];

    const aspect =
      widthOverride !== undefined && heightOverride !== undefined
        ? Math.max(0.1, widthOverride / Math.max(1, heightOverride))
        : Math.max(0.1, cam.aspect);

    if (this.renderer.getCameraProjectionMode() === 'orthographic') {
      const fovYRad = Math.PI / 3;
      const halfH = Math.max(0.5, this.renderer.getOrthoHalfHeight());
      const pullback = halfH / Math.tan(fovYRad * 0.5);
      const qLen = Math.hypot(quat[0], quat[1], quat[2], quat[3]) || 1;
      const qx = quat[0] / qLen;
      const qy = quat[1] / qLen;
      const qz = quat[2] / qLen;
      const qw = quat[3] / qLen;
      const fx = -2 * (qx * qz + qw * qy);
      const fy = -2 * (qy * qz - qw * qx);
      const fz = -(1 - 2 * (qx * qx + qy * qy));
      const near = Math.max(0.05, cam.near);
      const far = Number.isFinite(cam.far)
        ? Math.max(near + 15, cam.far + pullback)
        : Infinity;
      return {
        pos: [pos[0] - fx * pullback, pos[1] - fy * pullback, pos[2] - fz * pullback],
        quat,
        fovYRad,
        aspect,
        near,
        far,
      };
    }

    const near = Math.max(0.05, cam.near);
    const far = Number.isFinite(cam.far) ? Math.max(near + 15, cam.far) : Infinity;
    return {
      pos,
      quat,
      fovYRad: (cam.fov * Math.PI) / 180,
      aspect,
      near,
      far,
    };
  }

  private readGameplayCameraFromHeader(sim: SimWasmExports): {
    readonly pos: [number, number, number];
    readonly quat: [number, number, number, number];
    readonly fovYRad: number;
    readonly aspect: number;
    readonly near: number;
    readonly far: number;
    readonly builtin: boolean;
  } {
    const cam = this.renderer.camera;
    const fovYRad = (cam.fov * Math.PI) / 180;
    const aspect = Math.max(0.1, cam.aspect);
    const near = Math.max(0.05, cam.near);
    let far = Number.isFinite(cam.far) ? Math.max(near + 15, cam.far) : Infinity;
    let pos: [number, number, number] = [cam.position.x, cam.position.y, cam.position.z];
    let quat: [number, number, number, number] = [
      cam.quaternion.x,
      cam.quaternion.y,
      cam.quaternion.z,
      cam.quaternion.w,
    ];

    const hdrPtr = sim.sim_render_header_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (hdrPtr + RENDER_FRAME_HEADER_BYTES <= memBuf.byteLength) {
      const dv = this.getMemoryDataView(memBuf);
      if (dv.getUint32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.magic, true) === RENDER_FRAME_MAGIC) {
        const px = dv.getFloat32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar, true);
        const py = dv.getFloat32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 4, true);
        const pz = dv.getFloat32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 8, true);
        const hdrFar = dv.getFloat32(
          hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 12,
          true,
        );
        const qx = dv.getFloat32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat, true);
        const qy = dv.getFloat32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 4, true);
        const qz = dv.getFloat32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 8, true);
        const qw = dv.getFloat32(hdrPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 12, true);
        if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
          pos = [px, py, pz];
        }
        if (
          Number.isFinite(qx) &&
          Number.isFinite(qy) &&
          Number.isFinite(qz) &&
          Number.isFinite(qw) &&
          Math.hypot(qx, qy, qz, qw) > 1e-6
        ) {
          quat = [qx, qy, qz, qw];
        }
        if (hdrFar === Infinity || (Number.isFinite(hdrFar) && hdrFar > near + 10)) {
          far = hdrFar;
        }
      }
    }

    return {
      pos,
      quat,
      fovYRad,
      aspect,
      near,
      far,
      builtin: this.isBuiltinCameraMode(sim),
    };
  }

  private syncOverrideAndStepFrameZero(sim: SimWasmExports): number {
    const overridePoseActive = this.renderer.isCameraPoseOverrideActive();
    const isOrtho = this.renderer.getCameraProjectionMode() === 'orthographic';
    if (!overridePoseActive && !isOrtho) {
      return sim.sim_step_frame(0);
    }

    if (this.savedGameplayCamera === null) {
      this.savedGameplayCamera = this.readGameplayCameraFromHeader(sim);
    }
    const cull = this.computeWasmCullingCameraForRenderer();
    this.enqueueWasmCameraCommand(sim, cull.pos, cull.quat);
    sim.sim_set_camera_projection(cull.fovYRad, cull.aspect, cull.near, cull.far);
    const audioCount = sim.sim_step_frame(0);

    const g = this.savedGameplayCamera;
    sim.sim_set_camera_projection(g.fovYRad, g.aspect, g.near, g.far);
    this.enqueueWasmCameraCommand(sim, g.pos, g.quat, g.builtin);
    return audioCount;
  }

  private scheduleNextFrame(cb: (nowMs: number) => void): void {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      this.rafHandle = globalThis.requestAnimationFrame(cb);
    } else {
      this.rafHandle = setTimeout(() => cb(performance.now()), 8) as unknown as number;
    }
  }
}
