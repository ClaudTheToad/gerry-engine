import type {
  AudioCommandTransport,
  AudioTelemetrySnapshot,
  SlabAllocatorStats,
} from '@gerry-engine/audio-host';
import type { InputTransport } from '@gerry-engine/platform-input';
import type {
  BootWarmupCohortSpec,
  CameraProjectionMode,
  CameraProjectionOptions,
  DynamicLightDesc,
  EngineRenderer,
  EngineSceneGraphSummary,
  NavDebugLayerOptions,
  NavInfoSnapshot,
  ProjectWorldAabbResult,
  ProjectedDecalDesc,
  QualityPreset,
  RenderBackendKind,
  RendererOverlaysVisibility,
  VfxStats,
  VisualDebugMode,
  VisualDebugOptions,
  VisualProofCapabilityResult,
} from '@gerry-engine/renderer-webgpu';
import type { LookAaMode, LookDevConfig, LookDevPatch, LookPresetName } from './look';
import type { SimDiagnosticsSnapshot } from './errors';

export type EngineHostMode = 'worker-sab' | 'main-fallback';
export type EngineSimdTier = 'relaxed-simd' | 'simd128';
export type AiQualityTierName = 'auto' | 'mobile' | 'balanced' | 'desktop' | 'ultra';
export type PolishGovernorModeName = 'off' | 'auto-mobile-only' | 'auto-all';
export type PolishBootPhaseName =
  | 'idle'
  | 'bootstrap'
  | 'wasm-device'
  | 'scene-decode'
  | 'pre-instantiate'
  | 'pipeline-warmup'
  | 'ready';
export type PolishBoundClassification = 'balanced' | 'gpu' | 'cpu';

export interface PolishGovernorConfig {
  readonly mode?: PolishGovernorModeName;
  readonly targetFps?: number;
  readonly targetFrameMs?: number;
  readonly renderScaleMin?: number;
  readonly lodBiasMin?: number;
  readonly lodBiasMax?: number;
  readonly vfxBudgetMin?: number;
  readonly downgradeFrames?: number;
  readonly upgradeFrames?: number;
  readonly cooldownFrames?: number;
  readonly deterministicLock?: boolean;
}

export interface PolishConfig {
  readonly enabled?: boolean;
  readonly governorMode?: PolishGovernorModeName;
  readonly governor?: PolishGovernorConfig;
  readonly targetFps?: number;
  readonly isMobile?: boolean;
  readonly vfxPrewarm?: boolean;
  readonly declaredVfxCount?: number;
  readonly declaredCohorts?: readonly BootWarmupCohortSpec[];
  readonly warmupBudgetMs?: number;
  readonly subpixelCull?: boolean;
  readonly subpixelMinPx?: number;
  readonly perEntityLod?: boolean;
  readonly hysteresisRatio?: number;
  readonly minDwellFrames?: number;
  readonly lockCull?: boolean;
  readonly maxInFlightUploads?: number;
}

export interface BootProgressInfo {
  readonly phase: PolishBootPhaseName;
  readonly phaseCode: number;
  readonly progressBps: number;
  readonly label?: string;
  readonly curtainDropped?: boolean;
}

export interface LoadingScreenOptions {
  readonly enabled?: boolean;
  readonly title?: string;
  readonly label?: string;
}

/** Raw zero-glue `extern "C"` exports from `crates/gerry-sim` (`gerry_sim_*.wasm`). */
export interface SimWasmExports {
  readonly memory: WebAssembly.Memory;
  sim_init(): void;
  sim_input_ptr(): number;
  sim_input_state_ptr(): number;
  sim_render_header_ptr(): number;
  sim_audio_outbox_ptr(): number;
  sim_audio_outbox_len(): number;
  sim_step_frame(dtSeconds: number): number;
  sim_step(dtSeconds: number): number;
  sim_set_camera_projection(
    fovYRadians: number,
    aspectRatio: number,
    nearPlane: number,
    farPlane: number,
  ): void;
  sim_total_entity_count(): number;
  sim_awake_body_count(): number;
  sim_tick_count(): number;
  sim_visible_instance_count(): number;
  sim_active_bucket_count(): number;
  sim_static_collider_ptr(): number;
  sim_static_collider_count(): number;
  sim_frame_arena_used_bytes(): number;
  sim_last_acoustic_rays_cast(): number;

  // Optional v0.2 ABI / feature table / configured world / GCOL scene / anim / nav / slice / AI exports
  sim_abi_version?(): number;
  sim_abi_layout_hash_lo?(): number;
  sim_abi_layout_hash_hi?(): number;
  sim_build_caps?(): number;
  sim_diagnostics_ptr?(): number;
  sim_feature_table_ptr?(): number;
  sim_feature_table_len?(): number;
  sim_config_ptr?(): number;
  sim_build_tables_ptr?(): number;
  sim_init_configured?(): number | void;
  sim_scene_stage_alloc?(byteLen: number): number;
  sim_scene_commit?(byteLen: number): number;
  sim_scene_clear?(): void;
  sim_scene_info_ptr?(): number;
  sim_scene_hash_lo?(): number;
  sim_scene_hash_hi?(): number;
  sim_scene_group_set?(groupId: number, enabled: number, gainQ8: number): void;
  sim_audio_outbox_dropped?(): number;
  sim_cmd_ptr?(): number;
  sim_event_ptr?(): number;
  sim_ui_state_ptr?(): number;
  sim_entity_alloc?(): number;
  sim_entity_alive?(id: number): number;
  sim_entity_pose?(id: number, outPtr: number): number;
  sim_scratch_ptr?(): number;
  sim_anim_header_ptr?(): number;
  sim_hero_table_ptr?(): number;
  sim_slice_state_ptr?(): number;
  sim_slice_restart?(): void;
  sim_step_ticks?(ticks: number): number;
  sim_state_hash_lo?(): number;
  sim_state_hash_hi?(): number;
  sim_set_seed?(seed: number): void;
  sim_nav_configure?(
    originX: number,
    originZ: number,
    cellM: number,
    w: number,
    h: number,
  ): number;
  sim_nav_set_goal?(slot: number, x: number, z: number, flags: number): number;
  sim_nav_goal_add?(slot: number, x: number, z: number): number;
  sim_nav_release?(slot: number): void;
  sim_nav_assign?(firstEntity: number, count: number, slot: number, speedQ: number): void;
  sim_nav_assign_bucket?(bucketId: number, slot: number, speed: number): void;
  sim_nav_stamp_circle?(id: number, x: number, z: number, r: number, cost: number): void;
  sim_nav_unstamp?(id: number): void;
  sim_nav_set_avoidance?(nearRadius: number, maxAgents: number, flags: number): void;
  sim_nav_info_ptr?(): number;
  sim_nav_stats_ptr?(): number;
  sim_nav_debug_layer_ptr?(slot: number, layer: number): number;
  sim_nav_sample?(slot: number, x: number, z: number, outPtr: number): number;
  sim_nav_sample_batch?(slot: number, xzInPtr: number, n: number, outPtr: number): number;

  // Optional AI & DebugDraw feature inspection exports (may also be discovered via SimFeatureTable)
  sim_ai_info_ptr?(): number;
  sim_ai_stats_ptr?(): number;
  sim_ai_flight_ptr?(): number;
  sim_debug_draw_ptr?(): number;

  // Optional Wave 2 v0.3 physics query, character controller, tiled nav, acoustics & heap telemetry exports
  sim_physics_query_ptr?(): number;
  sim_physics_query_exec?(count: number): number;
  sim_physics_raycast?(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxToi: number,
    flags: number,
    groupsU32: number,
    excludeEntity: number,
    outPtr: number,
  ): number;
  sim_char_state?(entity: number, outPtr: number): number;
  sim_nav_are_connected?(x0: number, z0: number, x1: number, z1: number): number;
  sim_nav_sample_tiled?(
    goalId: number,
    gx: number,
    gz: number,
    ax: number,
    az: number,
    outPtr: number,
  ): number;
  sim_voice_occlusion?(voiceTokenOrId: number): number;
  sim_heap_used_bytes?(): number;

  // Optional v0.6.5 Polish boot warmup, telemetry, governor, LOD & residency exports
  polish_snapshot_ptr?(): number;
  polish_cmd_ring_ptr?(): number;
  polish_boot_advance?(phase: number, progressBps: number, curtainDropped: number): number;
  polish_record_compile_stage?(stage: number, count: number): number;
  polish_record_frame_timing?(frameUs: number, simUs: number, gpuUs: number): number;
  polish_residency_configure?(
    vramBudgetKib: number,
    isMobile: number,
    maxInFlight: number,
  ): number;
  polish_residency_touch_and_plan?(
    assetId: number,
    estBytes: number,
    flags: number,
    targetTier: number,
    priorityQ16: number,
    flushFrame: number,
  ): number;
  polish_residency_complete?(
    assetId: number,
    actualBytes: number,
    targetTier: number,
    flags: number,
    ok: number,
  ): number;
}

export interface SimFeatureEntry {
  readonly featureId: number;
  readonly version: number;
  readonly ptr: number;
  readonly len: number;
}

export interface EngineNavStatsSnapshot {
  readonly cellsExpanded: number;
  readonly flowCells: number;
  /** Pending slice cells for slot 0 (backward-compatible scalar). */
  readonly slicesPending: number;
  /** Pending slice cells across all 4 flow-field slots (`[slot0, slot1, slot2, slot3]`). */
  readonly slicesPendingAll: readonly [number, number, number, number];
  readonly nearAgents: number;
  readonly hashCandidates: number;
  readonly arenaPeakBytes: number;
  readonly tick: number;
  readonly ringOverflowDropped: number;
  readonly cmdQueueDropped: number;
}

export interface EngineNavSnapshot {
  readonly info: NavInfoSnapshot | null;
  readonly stats: EngineNavStatsSnapshot | null;
}

export interface EngineAiBudgetSnapshot {
  readonly qualityTier: number;
  readonly losRaysPerTick: number;
  readonly aiThinkPerTick: number;
  readonly astarExpansionsPerTick: number;
  readonly navSliceCells: number;
  readonly avoidMaxNear: number;
  readonly avoidKCand: number;
  readonly maxAgents: number;
  readonly noiseEventsPerTick: number;
  readonly attackTokens: number;
  readonly lodFullRadiusM: number;
  readonly lodReducedRadiusM: number;
  readonly lodCrowdRadiusM: number;
  readonly lodPeriodTicks: readonly [number, number, number, number];
  readonly debugMask: number;
}

export interface EngineAiStatsSnapshot {
  readonly activeAgents: number;
  readonly targetableEntities: number;
  readonly thinksThisTick: number;
  readonly losRaysThisTick: number;
  readonly noiseEventsThisTick: number;
  readonly astarExpansionsThisTick: number;
  readonly attackTokensActive: number;
  readonly tick: number;
  readonly lodCounts: readonly [number, number, number, number];
  readonly flightRecordCursor: number;
  readonly debugPrimitivesWritten: number;
  readonly thinksDeferred: number;
}

export interface EngineAiInfoSnapshot {
  readonly magic: number;
  readonly version: number;
  readonly flags: number;
  readonly agentCapacity: number;
  readonly factionCount: number;
  readonly archetypeCount: number;
  readonly debugMask: number;
  readonly flightRecordCapacity: number;
  readonly budget: EngineAiBudgetSnapshot;
  readonly stats: EngineAiStatsSnapshot;
}

export interface EngineAiFlightRecord {
  readonly tick: number;
  readonly entity: number;
  readonly kind: number;
  readonly brainKind: number;
  readonly fromState: number;
  readonly toState: number;
  readonly target: number;
  readonly pos: readonly [number, number, number];
  readonly value: number;
}

export interface EngineAiSnapshot {
  readonly info: EngineAiInfoSnapshot | null;
  readonly stats: EngineAiStatsSnapshot | null;
  readonly flightRecords: readonly EngineAiFlightRecord[];
}

export interface EngineRuntimeUiEventPayload {
  readonly a: number;
  readonly b: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly magnitude: number;
  readonly flags?: number;
  readonly aux16?: number;
  readonly tick?: number;
}

export interface EngineSliceStateSnapshot {
  readonly magic: number;
  readonly tick: number;
  readonly phase: number;
  readonly hp: number;
  readonly hpMax: number;
  readonly score: number;
  readonly kills: number;
  readonly bulletsAlive: number;
  readonly wave: number;
  readonly bossHp: number;
  readonly bossHpMax: number;
  readonly pulseCdS: number;
  readonly dashCdS: number;
  readonly doorProgress: number;
  readonly flags: number;
  readonly enemiesAlive: number;
}

export interface EngineNavApi {
  configure(originX: number, originZ: number, cellM: number, w: number, h: number): number;
  setGoal(x: number, z: number, slot?: number, flags?: number): number;
  addGoal(slot: number, x: number, z: number): number;
  releaseGoal(slot: number): void;
  /** Stamps a circular nav cost modifier and returns the allocated (or explicit) stamp ID. */
  stampCircle(cx: number, cz: number, r: number, cost: number, id?: number): number;
  unstamp(id: number): void;
  setAvoidance(enabled: boolean, nearRadius?: number, maxAgents?: number): void;
  readInfo(): NavInfoSnapshot | null;
  readStats(): EngineNavStatsSnapshot | null;
}

export interface EngineAiBridgeApi {
  readInfo(): EngineAiInfoSnapshot | null;
  readStats(): EngineAiStatsSnapshot | null;
  readFlightRecords(out?: EngineAiFlightRecord[]): EngineAiFlightRecord[];
}

export interface EngineGameBridgeApi {
  readonly sim: SimWasmExports | null;
  readonly abiVersion: number;
  readonly features: ReadonlyMap<number, SimFeatureEntry>;
  readUiState(out?: Float32Array): Float32Array;
  readSliceState(): EngineSliceStateSnapshot | null;
  readAiInfo(): EngineAiInfoSnapshot | null;
  readAiStats(): EngineAiStatsSnapshot | null;
  readFlightRecords(out?: EngineAiFlightRecord[]): EngineAiFlightRecord[];
}

export interface EngineAudioUploadRequest {
  readonly assetId: number;
  readonly format: 'pcm-f32' | 'pcm-i16' | 'ima-adpcm' | 'encoded-url';
  readonly data?: ArrayBuffer | Uint8Array | Float32Array | Int16Array;
  readonly url?: string;
  readonly channels?: 1 | 2;
  readonly sampleRateHz?: number;
  readonly sampleFrames?: number;
  readonly loopStartFrame?: number;
  readonly loopEndFrame?: number;
  readonly timeoutMs?: number;
}

export interface EngineAnimMarkerPayload {
  readonly entity: number;
  readonly clip: number;
  readonly marker: number;
  readonly aux16: number;
  readonly flags: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly magnitude: number;
  readonly tick: number;
}

export interface EngineEntityPoseRecord {
  readonly entity: number;
  readonly alive: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly qx: number;
  readonly qy: number;
  readonly qz: number;
  readonly qw: number;
}

export interface EngineStateProbeSnapshot {
  readonly metrics: EngineRuntimeMetrics;
  readonly aiSnapshot: EngineAiSnapshot;
  readonly navSnapshot: EngineNavSnapshot;
  readonly uiState: Float32Array;
}

export interface WorkerManifestActionMeta {
  readonly keys?: readonly string[];
  readonly mouse?: readonly number[];
  readonly pad?: readonly number[];
  readonly axis?: {
    readonly index: number;
    readonly threshold?: number;
  };
}

export interface WorkerManifestMeta {
  readonly actions?: Readonly<Record<string, WorkerManifestActionMeta>>;
  readonly world?: {
    readonly dim?: 2 | 3;
    readonly seed?: number;
    readonly quality?: string;
  };
}

export interface InspectorInputInjection {
  readonly heldActions?: readonly number[];
  readonly pressedActions?: readonly number[];
  readonly releasedActions?: readonly number[];
  readonly mouseDx?: number;
  readonly mouseDy?: number;
  readonly wheel?: number;
  readonly axes?: readonly [number?, number?, number?, number?, number?, number?];
  readonly statusFlags?: number;
  readonly durationTicks?: number;
}

export interface StepTicksResult {
  readonly tickCount: number;
  readonly metrics: EngineRuntimeMetrics;
}

export interface InspectPhysicsQueryRequest {
  readonly kind:
    | 'rayClosest'
    | 'rayAny'
    | 'sphereCast'
    | 'capsuleCast'
    | 'boxCast'
    | 'sphereOverlap'
    | 'pointProject';
  readonly origin: readonly [number, number, number];
  readonly dirOrExtents?: readonly [number, number, number];
  readonly maxToi?: number;
  readonly radius?: number;
  readonly halfHeight?: number;
  readonly halfExtents?: readonly [number, number, number];
  readonly quat?: readonly [number, number, number, number];
  readonly maxHits?: number;
  readonly flags?: number;
  readonly groupsU32?: number;
  readonly excludeEntity?: number;
}

export interface InspectPhysicsHit {
  readonly entity: number;
  readonly staticShapeIdx: number;
  readonly toi: number;
  readonly flags: number;
  readonly isStatic: boolean;
  readonly isDynamic: boolean;
  readonly isSensor: boolean;
  readonly startedInside: boolean;
  readonly point: [number, number, number];
  readonly materialId: number;
  readonly normal: [number, number, number];
}

export interface InspectPhysicsQueryResult {
  readonly available: boolean;
  readonly tick: number;
  readonly hitCount: number;
  readonly droppedHits: number;
  readonly hits: readonly InspectPhysicsHit[];
}

export interface InspectNavQueryResult {
  readonly available: boolean;
  readonly connected: boolean;
  readonly from: {
    readonly x: number;
    readonly z: number;
    readonly status: number;
    readonly dx: number;
    readonly dz: number;
  };
  readonly to: {
    readonly x: number;
    readonly z: number;
    readonly status: number;
    readonly dx: number;
    readonly dz: number;
  };
}

export interface InspectCharStateResult {
  readonly available: boolean;
  readonly entity: number;
  readonly found: boolean;
  readonly pos: [number, number, number];
  readonly translation: [number, number, number];
  readonly grounded: boolean;
  readonly sliding: boolean;
}

export interface InspectDebugDrawPrimitive {
  readonly kind: number;
  readonly flags: number;
  readonly category: number;
  readonly colorRgba8: number;
  readonly p0: [number, number, number];
  readonly p1: [number, number, number];
}

export interface InspectDebugDrawResult {
  readonly available: boolean;
  readonly tick: number;
  readonly frameEpoch: number;
  readonly capacity: number;
  readonly count: number;
  readonly dropped: number;
  readonly categoryMask: number;
  readonly primitives: readonly InspectDebugDrawPrimitive[];
}

export interface InspectGameEventRecord {
  readonly kind: number;
  readonly flags: number;
  readonly aux16: number;
  readonly a: number;
  readonly b: number;
  readonly pos: [number, number, number];
  readonly magnitude: number;
  readonly tick: number;
}

export interface InspectEventsResult {
  readonly available: boolean;
  readonly capacity: number;
  readonly count: number;
  readonly dropped: number;
  readonly frameEpoch: number;
  readonly events: readonly InspectGameEventRecord[];
}

export interface InspectStaticColliderRecord {
  readonly index: number;
  readonly center: [number, number, number];
  readonly halfExtents: [number, number, number];
  readonly materialTag: number;
  readonly acousticAbsorption: number;
}

export interface InspectStaticCollidersResult {
  readonly available: boolean;
  readonly count: number;
  readonly colliders: readonly InspectStaticColliderRecord[];
}

export interface EngineInspectorAudioTelemetry {
  readonly available: boolean;
  readonly contextState: string;
  readonly telemetry: AudioTelemetrySnapshot | null;
  readonly slabStats: SlabAllocatorStats | null;
  readonly voiceId: number;
  readonly voiceOcclusion: number;
}

export interface InspectEntitiesResult {
  readonly available: boolean;
  readonly totalCount: number;
  readonly offset: number;
  readonly limit: number;
  readonly entities: readonly EngineEntityPoseRecord[];
}

export interface InspectRenderBucketEntry {
  readonly meshId: number;
  readonly materialId: number;
  readonly firstInstance: number;
  readonly instanceCount: number;
}

export interface InspectRenderAnimSummary {
  readonly flags: number;
  readonly animFirstInstance: number;
  readonly animInstanceCount: number;
  readonly clipTableHash: number;
  readonly heroCount: number;
}

export interface InspectRenderHeroEntry {
  readonly entityId: number;
  readonly archetypeId: number;
  readonly flags: number;
  readonly posScale: [number, number, number, number];
  readonly rotQuat: [number, number, number, number];
  readonly clipPhaseA: number;
  readonly clipBlendB: number;
  readonly variation: number;
  readonly fx: number;
}

export interface InspectRenderBreakdownResult {
  readonly available: boolean;
  readonly frameIndex: number;
  readonly visibleInstances: number;
  readonly activeBuckets: number;
  readonly buckets: readonly InspectRenderBucketEntry[];
  readonly animHeader: InspectRenderAnimSummary | null;
  readonly heroes: readonly InspectRenderHeroEntry[];
  readonly vfx?: VfxStats | null;
  readonly streamer: {
    readonly vramUsedBytes: number;
    readonly baseVramBytes: number;
    readonly streamedVramBytes: number;
    readonly vramBudgetBytes: number;
    readonly cachedCount: number;
    readonly cachedGltfCount: number;
    readonly loadersInitialized: boolean;
  };
  readonly deviceLost: boolean;
  readonly shaderErrors: number;
  readonly recentGpuErrors: readonly string[];
  readonly pcssActive?: boolean;
  readonly ssrActive?: boolean;
  readonly ssilvbActive?: boolean;
  readonly ssilvbVramBytes?: number;
  readonly sh9EffectiveIntensity?: number;
  readonly hiZActive?: boolean;
  readonly aaModeResolved?: LookAaMode;
  readonly taaRenderScale?: number;
  readonly occludedInstances?: number;
}

export interface InspectSceneInfoSummary {
  readonly status: number;
  readonly shapeCount: number;
  readonly triCount: number;
  readonly hullCount: number;
  readonly boxCount: number;
  readonly heapEstBytes: number;
  readonly hashLo: number;
  readonly hashHi: number;
  readonly epoch: number;
}

export interface InspectSceneGraphResult {
  readonly available: boolean;
  readonly sceneInfo: InspectSceneInfoSummary | null;
  readonly sceneGraph: EngineSceneGraphSummary | null;
}

export interface EngineDiagnosticRecord {
  readonly code: string;
  readonly severity: string;
  readonly phase: string;
  readonly message: string;
  readonly fix: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface InspectDiagnosticsResult {
  readonly available: boolean;
  readonly diagnostics: readonly EngineDiagnosticRecord[];
  readonly audioOutboxDropped: number;
  readonly commandBufferDropped: number;
  readonly commandBufferAppliedTotal: number;
  readonly eventBufferDropped: number;
  readonly recentGpuErrors: readonly string[];
}

export interface InspectNavCellsResult {
  readonly available: boolean;
  readonly width: number;
  readonly height: number;
  readonly cellMeters: number;
  readonly originX: number;
  readonly originZ: number;
  readonly slot: number;
  readonly layer: number;
  readonly offsetX: number;
  readonly offsetZ: number;
  readonly sliceW: number;
  readonly sliceH: number;
  readonly cells: readonly number[];
}

export interface InspectNavTiledSampleResult {
  readonly available: boolean;
  readonly goalId: number;
  readonly gx: number;
  readonly gz: number;
  readonly ax: number;
  readonly az: number;
  readonly status: number;
  readonly dx: number;
  readonly dz: number;
}

export type InspectSimQuery =
  | { readonly type: 'physics'; readonly request: InspectPhysicsQueryRequest }
  | {
      readonly type: 'nav';
      readonly from: readonly [number, number] | readonly [number, number, number];
      readonly to: readonly [number, number] | readonly [number, number, number];
      readonly slot?: number;
    }
  | { readonly type: 'charState'; readonly entity: number }
  | { readonly type: 'debugDraw' }
  | { readonly type: 'events' }
  | { readonly type: 'staticColliders' }
  | {
      readonly type: 'entities';
      readonly entityIds?: readonly number[];
      readonly offset?: number;
      readonly limit?: number;
    }
  | { readonly type: 'renderBreakdown' }
  | { readonly type: 'sceneGraph' }
  | { readonly type: 'diagnostics' }
  | {
      readonly type: 'navCells';
      readonly slot?: number;
      readonly layer?: number;
      readonly x?: number;
      readonly z?: number;
      readonly w?: number;
      readonly h?: number;
    }
  | {
      readonly type: 'navTiledSample';
      readonly goalId: number;
      readonly gx: number;
      readonly gz: number;
      readonly ax: number;
      readonly az: number;
    };

export interface EngineStateProbe {
  readonly metrics: EngineRuntimeMetrics;
  readonly aiSnapshot: EngineAiSnapshot;
  readonly navSnapshot: EngineNavSnapshot;
  readonly uiState: Float32Array;
  voiceOcclusion(voiceId: number): number | Promise<number>;
  entityPoses(
    entityIds: readonly number[],
  ): EngineEntityPoseRecord[] | Promise<EngineEntityPoseRecord[]>;
  refresh?(): Promise<EngineStateProbeSnapshot>;
  queryPhysics?(req: InspectPhysicsQueryRequest): Promise<InspectPhysicsQueryResult>;
  navQuery?(
    from: readonly [number, number] | readonly [number, number, number],
    to: readonly [number, number] | readonly [number, number, number],
    slot?: number,
  ): Promise<InspectNavQueryResult>;
  charState?(entity: number): Promise<InspectCharStateResult>;
  readDebugDraw?(): Promise<InspectDebugDrawResult>;
  readRecentEvents?(): Promise<InspectEventsResult>;
  projectWorldAabb?(
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ): Promise<ProjectWorldAabbResult>;
}

export interface EngineGameHostContext {
  readonly sim: SimWasmExports;
  readonly renderer: EngineRenderer | null;
  readonly headless?: boolean;
  readonly readAssetBytes?: (ref: string) => Promise<Uint8Array>;
  readonly inputTransport: InputTransport;
  readonly audioTransport: AudioCommandTransport;
  readonly hostMode: EngineHostMode;
  readonly abiVersion: number;
  readonly features: ReadonlyMap<number, SimFeatureEntry>;
  readonly dim?: 2 | 3;
  readonly quality?: QualityPreset;
  readonly seed?: number;
  readonly tour?: boolean;
  readonly audioSampleRateHz?: number;
  readonly sceneUrl?: string;
  readonly sceneGcolBytes?: Uint8Array;
  readonly sceneData?: unknown;
  readonly sceneBundleEntries?: Readonly<Record<string, Uint8Array>>;
  readonly enableIndirectCulling?: boolean;
  readonly indirectCullingMinInstances?: number;
  readonly polish?: PolishConfig;
  readonly lockCull?: boolean;
  readonly setStagedSceneGcolBytes?: (bytes: Uint8Array | undefined) => void;
  readonly markInitAudioOutboxDrained?: (count: number) => void;
  readonly uploadSounds?: (requests: readonly EngineAudioUploadRequest[]) => Promise<void>;
  readonly registerDeferredChunkLod?: (entry: {
    readonly chunkId: string;
    readonly lodIndex: number;
    readonly lodUrl: string;
    readonly estBytes?: number;
    readonly priorityQ16?: number;
  }) => void;
}

export interface DeviceLostTelemetryEvent {
  readonly timestampMs: number;
  readonly api: string;
  readonly message: string;
  readonly reason?: string;
  readonly recoverable: boolean;
  readonly recovered: boolean;
  readonly recoveryDurationMs?: number;
}

export interface CspViolationTelemetryEvent {
  readonly timestampMs: number;
  readonly blockedUri: string;
  readonly violatedDirective: string;
  readonly effectiveDirective?: string;
}

export interface PolishSnapshotTelemetry {
  readonly simP95Us: number;
  readonly encodeP95Us: number;
  readonly postRebuildMissCount: number;
  readonly frameP50Ms: number;
  readonly frameP95Ms: number;
  readonly frameP99Ms: number;
  readonly frameMaxMs: number;
  readonly gpuP95Ms: number;
  readonly hitchCount: number;
  readonly residencyInFlight: number;
  readonly vramUsedKiB: number;
  readonly vramBudgetKiB: number;
  readonly evictions: number;
  readonly subpixelCulled: number;
  readonly boundClassification: PolishBoundClassification;
}

export interface BugReportTraceTickEntry {
  readonly tick: number;
  readonly dt?: number;
  readonly actions?: readonly string[];
  readonly axes?: {
    readonly moveX?: number;
    readonly moveY?: number;
    readonly lookX?: number;
    readonly lookY?: number;
    readonly triggerL?: number;
    readonly triggerR?: number;
  };
  readonly lookDelta?: readonly [number, number];
  readonly commands?: ReadonlyArray<{
    readonly name: string;
    readonly payload?: unknown;
  }>;
}

export interface BugReportTraceCheckpoint {
  readonly tick: number;
  readonly stateHash: string;
  readonly entityCount?: number;
  readonly awakeBodies?: number;
}

export interface BugReportRuntimeCapture {
  readonly engineVersion: string;
  readonly abiVersion: number;
  readonly layoutHash: string;
  readonly buildCaps: number;
  readonly deterministicWasm: boolean;
  readonly dim: 2 | 3;
  readonly seed: number;
  readonly sceneHash: string | null;
  readonly backend: RenderBackendKind;
  readonly rendererInfo?: string;
  readonly hostMode: EngineHostMode;
  readonly simUrl: string;
  readonly simSha256?: string;
  readonly simDiagnostics: SimDiagnosticsSnapshot | null;
  readonly polish: PolishSnapshotTelemetry | null;
  readonly truthHash?: string;
  readonly errors: readonly string[];
  readonly deviceLostEvents: readonly DeviceLostTelemetryEvent[];
  readonly ticks: readonly BugReportTraceTickEntry[];
  readonly checkpoints: readonly BugReportTraceCheckpoint[];
}

export interface EngineGameHost {
  getManifestMeta?(): WorkerManifestMeta | undefined;
  getDiagnostics?(): readonly EngineDiagnosticRecord[];
  enqueueCommand?(name: string, payload?: unknown): void;
  handleRpc?(name: string, payload?: unknown): unknown | Promise<unknown>;
  streamChunkLod?(
    chunkId: string,
    lodIndex: number,
    opts?: { readonly swap?: boolean },
  ): Promise<boolean>;
  onBeforeInit?(ctx: EngineGameHostContext): void | Promise<void>;
  onInit?(ctx: EngineGameHostContext): void | Promise<void>;
  beforeStep?(dtSeconds: number, ctx: EngineGameHostContext): void;
  afterStep?(dtSeconds: number, ctx: EngineGameHostContext): void;
  onBeforeFrame?(dtSeconds: number, ctx: EngineGameHostContext): void;
  onBeforeFixedTick?(
    fixedDtSeconds: number,
    tickIndex: number,
    ctx: EngineGameHostContext,
  ): void;
  stepFixedTick?(
    fixedDtSeconds: number,
    tickIndex: number,
    ctx: EngineGameHostContext,
  ): void;
  fixedUpdate?(
    fixedDtSeconds: number,
    tickIndex: number,
    ctx: EngineGameHostContext,
  ): void;
  onAfterFixedTick?(
    fixedDtSeconds: number,
    tickIndex: number,
    ctx: EngineGameHostContext,
  ): void;
  onAfterFrame?(
    dtSeconds: number,
    ticksExecuted: number,
    ctx: EngineGameHostContext,
  ): void;
  readUiState?(ctx: EngineGameHostContext, outSlots: Float32Array): boolean | void;
  dispose?(): void | Promise<void>;
}

export interface EngineRuntimeCoreOptions {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio?: number;
  readonly headless?: boolean;
  readonly readAssetBytes?: (ref: string) => Promise<Uint8Array>;
  readonly inputTransport: InputTransport;
  readonly audioTransport: AudioCommandTransport;
  readonly hostMode: EngineHostMode;
  readonly dim?: 2 | 3;
  readonly audioSampleRateHz?: number;
  readonly simWasmBaseUrl?: string;
  readonly simWasmBytesOverride?: BufferSource;
  readonly forceSimd128?: boolean;
  readonly forceWebGL?: boolean;
  readonly quality?: QualityPreset;
  readonly maxTextureVramBytes?: number;
  readonly aiQuality?: AiQualityTierName;
  readonly seed?: number;
  readonly tour?: boolean;
  readonly enablePostProcessing?: boolean;
  readonly enableHud?: boolean;
  readonly audioSuspended?: boolean;
  readonly sceneUrl?: string;
  readonly sceneGcolBytes?: Uint8Array;
  readonly sceneData?: unknown;
  readonly sceneBundleEntries?: Readonly<Record<string, Uint8Array>>;
  readonly useConfiguredInit?: boolean;
  readonly collisionDebug?: boolean;
  readonly navDebug?: boolean;
  readonly navDebugSlot?: number;
  readonly navDebugLayer?: number;
  readonly navDebugYOffset?: number;
  readonly debugDraw?: boolean;
  readonly debugDrawMask?: number;
  readonly skipDefaultStaticArchitectureMesh?: boolean;
  readonly enableIndirectCulling?: boolean;
  readonly indirectCullingMinInstances?: number;
  readonly visualProofMode?: VisualDebugMode;
  readonly visualProofOptions?: VisualDebugOptions;
  readonly probe?: boolean;
  readonly polish?: PolishConfig;
  readonly lockCull?: boolean;
  readonly replay?: string | boolean | null;
  readonly deterministic?: boolean;
  readonly onBootProgress?: (progress: BootProgressInfo) => void;
  readonly gameHost?: EngineGameHost;
  readonly uploadSounds?: (requests: readonly EngineAudioUploadRequest[]) => Promise<void>;
  readonly onUiStateSnapshot?: (slots: Float32Array) => void;
  readonly onNavSnapshot?: (snapshot: EngineNavSnapshot) => void;
  readonly onAiSnapshot?: (snapshot: EngineAiSnapshot) => void;
  /** Optional per-frame hook invoked immediately before `stepSingleFrame` (used by Mode B gamepad polling). */
  readonly onBeforeFrame?: () => void;
  /** Optional runtime error & GPU device-loss callback. */
  readonly onRuntimeError?: (err: Error) => void;
  /** Optional GPU device-lost / context-lost recovery telemetry callback. */
  readonly onDeviceLost?: (event: DeviceLostTelemetryEvent) => void;
}

export interface EngineRuntimeMetrics {
  fps: number;
  frameTimeMs: number;
  simStepMs: number;
  gpuEncodeMs: number;
  inputDrainUs: number;
  gameplayUs: number;
  simStepUs: number;
  audioFlushUs: number;
  gpuSyncUs: number;
  gpuEncodeUs: number;
  p50SimStepMs: number;
  p95SimStepMs: number;
  oddTickSampleCount: number;
  evenInterpSampleCount: number;
  p95EvenInterpMs: number;
  frameIndex: number;
  simTickCount: number;
  totalEntities: number;
  visibleInstances: number;
  activeBuckets: number;
  awakeBodies: number;
  frameArenaUsedBytes: number;
  simHeapUsedBytes: number;
  lastAcousticRaysCast: number;
  lastVoiceOcclusion: number;
  wasmMemoryBytes: number;
  memoryGrowCount: number;
  emittedAudioPacketsTotal: number;
  activeAudioVoices: number;
  audioQuantumUs: number;
  audioUnderruns: number;
  uploadBytesPerFrame: number;
  vramTexturesBytes: number;
  drawCalls?: number;
  triangles?: number;
  staticWorldDrawCalls?: number;
  activeLights?: number;
  activeDecals?: number;
  shaderErrors?: number;
  pcssActive?: boolean;
  ssrActive?: boolean;
  ssilvbActive?: boolean;
  ssilvbVramBytes?: number;
  sh9EffectiveIntensity?: number;
  hiZActive?: boolean;
  aaModeResolved?: LookAaMode;
  taaRenderScale?: number;
  occludedInstances?: number;
  frameP50Ms?: number;
  frameP95Ms?: number;
  frameP99Ms?: number;
  frameMaxMs?: number;
  gpuP95Ms?: number;
  hitchCount?: number;
  directDrawCalls?: number;
  indirectDrawCalls?: number;
  totalDrawCalls?: number;
  ttffMs?: number;
  ttiMs?: number;
  warmupMs?: number;
  compileCanvas2d?: number;
  compileMeshLoad?: number;
  compileSurfaceAdd?: number;
  compileDrawMiss?: number;
  compileAsyncSpec?: number;
  polishGovernorTier?: number;
  polishRenderScale?: number;
  polishLodBias?: number;
  polishVfxBudgetScale?: number;
  polishBoundClassification?: PolishBoundClassification;
  polishVramUsedKiB?: number;
  polishVramBudgetKiB?: number;
  polishEvictions?: number;
  polishSubpixelCulled?: number;
  polishResidencyInFlight?: number;
  simP95Us?: number;
  encodeP95Us?: number;
  postRebuildMissCount?: number;
  gpuDeviceLostCount?: number;
  gpuDeviceRecoveryCount?: number;
  cameraPosition: [number, number, number];
  cameraQuat: [number, number, number, number];
  backend: RenderBackendKind;
  simdTier: EngineSimdTier;
  hostMode: EngineHostMode;
  paused: boolean;
}

export interface AssetStreamingProbeRequest {
  readonly ktx2Url?: string;
  readonly ktx2Key?: string;
  readonly ktx2Bytes?: ArrayBuffer;
  readonly glbUrl?: string;
  readonly glbBytes?: ArrayBuffer;
}

export interface AssetStreamingProbeResult {
  readonly loadersInitialized: boolean;
  readonly ktx2?: {
    readonly width: number;
    readonly height: number;
    readonly format: number;
    readonly mipLevels: number;
    readonly streamedVramBytes: number;
  };
  readonly glb?: {
    readonly meshCount: number;
    readonly textureWidth: number;
    readonly textureHeight: number;
    readonly hasImageBitmap: boolean;
  };
}

export type WorkerNavCommandMessage =
  | {
      readonly type: 'NAV_COMMAND';
      readonly op: 'configure';
      readonly originX: number;
      readonly originZ: number;
      readonly cellM: number;
      readonly w: number;
      readonly h: number;
      /** @deprecated Legacy positional args retained for unmigrated workers */
      readonly args: readonly number[];
    }
  | {
      readonly type: 'NAV_COMMAND';
      readonly op: 'setGoal';
      readonly x: number;
      readonly z: number;
      readonly slot: number;
      readonly flags: number;
      /** @deprecated Legacy positional args retained for unmigrated workers */
      readonly args: readonly number[];
    }
  | {
      readonly type: 'NAV_COMMAND';
      readonly op: 'addGoal';
      readonly slot: number;
      readonly x: number;
      readonly z: number;
      /** @deprecated Legacy positional args retained for unmigrated workers */
      readonly args: readonly number[];
    }
  | {
      readonly type: 'NAV_COMMAND';
      readonly op: 'releaseGoal';
      readonly slot: number;
      /** @deprecated Legacy positional args retained for unmigrated workers */
      readonly args: readonly number[];
    }
  | {
      readonly type: 'NAV_COMMAND';
      readonly op: 'stampCircle';
      readonly id: number;
      readonly cx: number;
      readonly cz: number;
      readonly r: number;
      readonly cost: number;
      /** @deprecated Legacy positional args retained for unmigrated workers */
      readonly args: readonly number[];
    }
  | {
      readonly type: 'NAV_COMMAND';
      readonly op: 'unstamp';
      readonly id: number;
      /** @deprecated Legacy positional args retained for unmigrated workers */
      readonly args: readonly number[];
    }
  | {
      readonly type: 'NAV_COMMAND';
      readonly op: 'setAvoidance';
      readonly enabled: boolean;
      readonly nearRadius: number;
      readonly maxAgents: number;
      /** @deprecated Legacy positional args retained for unmigrated workers */
      readonly args: readonly number[];
    };

export type WorkerIncomingMessage =
  | {
      readonly type: 'INIT';
      readonly canvas: OffscreenCanvas;
      readonly width: number;
      readonly height: number;
      readonly pixelRatio: number;
      readonly inputSab: SharedArrayBuffer;
      readonly audioRingSab: SharedArrayBuffer | null;
      readonly simWasmBaseUrl: string;
      readonly dim?: 2 | 3;
      readonly audioSampleRateHz?: number;
      readonly forceSimd128: boolean;
      readonly forceWebGL: boolean;
      readonly quality: QualityPreset;
      readonly maxTextureVramBytes?: number;
      readonly aiQuality?: AiQualityTierName;
      readonly seed?: number;
      readonly tour?: boolean;
      readonly enablePostProcessing: boolean;
      readonly enableHud: boolean;
      readonly audioSuspended: boolean;
      readonly sceneUrl?: string;
      readonly sceneGcolBytes?: Uint8Array;
      readonly sceneData?: unknown;
      readonly sceneBundleEntries?: Readonly<Record<string, Uint8Array>>;
      readonly useConfiguredInit?: boolean;
      readonly collisionDebug?: boolean;
      readonly navDebug?: boolean;
      readonly navDebugSlot?: number;
      readonly navDebugLayer?: number;
      readonly navDebugYOffset?: number;
      readonly debugDraw?: boolean;
      readonly debugDrawMask?: number;
      readonly skipDefaultStaticArchitectureMesh?: boolean;
      readonly enableIndirectCulling?: boolean;
      readonly indirectCullingMinInstances?: number;
      readonly visualProofMode?: VisualDebugMode;
      readonly visualProofOptions?: VisualDebugOptions;
      readonly polish?: PolishConfig;
      readonly lockCull?: boolean;
      readonly replay?: string | boolean | null;
      readonly deterministic?: boolean;
    }
  | {
      readonly type: 'SET_COLLISION_DEBUG';
      readonly enabled: boolean;
    }
  | ({ readonly type: 'SET_NAV_DEBUG'; readonly enabled: boolean } & Omit<
      NavDebugLayerOptions,
      'enabled'
    >)
  | {
      readonly type: 'SET_DEBUG_DRAW';
      readonly enabled: boolean;
      readonly categoryMask?: number;
    }
  | WorkerNavCommandMessage
  | {
      readonly type: 'AUDIO_SUSPENDED';
      readonly suspended: boolean;
    }
  | {
      readonly type: 'RESIZE';
      readonly width: number;
      readonly height: number;
      readonly pixelRatio: number;
    }
  | {
      readonly type: 'PAUSE';
      readonly paused: boolean;
    }
  | {
      readonly type: 'VISIBILITY';
      readonly hidden: boolean;
    }
  | {
      readonly type: 'SET_BUS_GAIN';
      readonly busId: number;
      readonly linearGain: number;
    }
  | {
      readonly type: 'TOGGLE_HUD';
      readonly enabled?: boolean;
    }
  | {
      readonly type: 'REQUEST_METRICS';
      readonly requestId: number;
    }
  | {
      readonly type: 'REQUEST_NAV_SNAPSHOT';
      readonly requestId: number;
    }
  | {
      readonly type: 'REQUEST_AI_SNAPSHOT';
      readonly requestId: number;
    }
  | {
      readonly type: 'PROBE_ASSET_STREAMING';
      readonly requestId: number;
      readonly request: AssetStreamingProbeRequest;
    }
  | {
      readonly type: 'SOUNDS_UPLOADED';
      readonly requestId: number;
      readonly ok: boolean;
      readonly error?: string;
    }
  | {
      readonly type: 'PROBE_VOICE_OCCLUSION';
      readonly requestId: number;
      readonly voiceId: number;
    }
  | {
      readonly type: 'PROBE_ENTITY_POSES';
      readonly requestId: number;
      readonly entityIds: readonly number[];
    }
  | {
      readonly type: 'SET_GTAO_ENABLED';
      readonly enabled: boolean;
    }
  | {
      readonly type: 'SET_DYNAMIC_LIGHTS';
      readonly lights: readonly DynamicLightDesc[];
    }
  | {
      readonly type: 'SET_PROJECTED_DECALS';
      readonly decals: readonly ProjectedDecalDesc[];
    }
  | {
      readonly type: 'REQUEST_WORLD_STATE_HASH';
      readonly requestId: number;
    }
  | {
      readonly type: 'GAME_CMD';
      readonly name: string;
      readonly payload?: unknown;
    }
  | {
      readonly type: 'GAME_RPC_REQ';
      readonly requestId: number;
      readonly name: string;
      readonly payload?: unknown;
    }
  | {
      readonly type: 'STEP_TICKS';
      readonly requestId: number;
      readonly ticks: number;
    }
  | {
      readonly type: 'INJECT_INPUT';
      readonly frame: InspectorInputInjection | null;
    }
  | {
      readonly type: 'SET_CAMERA_POSE';
      readonly pos: readonly [number, number, number] | null;
      readonly targetOrQuat?:
        | readonly [number, number, number]
        | readonly [number, number, number, number];
    }
  | ({
      readonly type: 'SET_OVERLAYS_VISIBLE';
    } & RendererOverlaysVisibility)
  | {
      readonly type: 'INSPECT_SIM_QUERY';
      readonly requestId: number;
      readonly query: InspectSimQuery;
    }
  | {
      readonly type: 'PROJECT_WORLD_AABB';
      readonly requestId: number;
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    }
  | {
      readonly type: 'SET_CAMERA_PROJECTION';
      readonly mode: CameraProjectionMode;
      readonly options?: CameraProjectionOptions;
    }
  | {
      readonly type: 'FLUSH_GPU_WORK';
      readonly requestId: number;
    }
  | {
      readonly type: 'SET_VISUAL_DEBUG_MODE';
      readonly requestId: number;
      readonly mode: VisualDebugMode | null;
      readonly options?: VisualDebugOptions;
    }
  | {
      readonly type: 'SET_LOOK';
      readonly patch: LookDevPatch | LookPresetName;
      readonly requestId?: number;
    }
  | {
      readonly type: 'GET_LOOK';
      readonly requestId: number;
    }
  | {
      readonly type: 'SET_LOCK_CULL';
      readonly locked: boolean;
    }
  | {
      readonly type: 'SET_POLISH_GOVERNOR_MODE';
      readonly mode: PolishGovernorModeName;
    }
  | {
      readonly type: 'EXPORT_BUG_REPORT';
      readonly requestId: number;
    }
  | {
      readonly type: 'DISPOSE';
    };

export type WorkerOutgoingMessage =
  | {
      readonly type: 'READY';
      readonly backend: RenderBackendKind;
      readonly simdTier: EngineSimdTier;
      readonly hostMode: EngineHostMode;
      readonly metrics: EngineRuntimeMetrics;
      readonly nav?: EngineNavSnapshot;
      readonly ai?: EngineAiSnapshot;
      readonly manifestMeta?: WorkerManifestMeta;
      readonly look?: LookDevConfig;
    }
  | {
      readonly type: 'METRICS';
      readonly requestId: number;
      readonly metrics: EngineRuntimeMetrics;
    }
  | {
      readonly type: 'NAV_SNAPSHOT';
      readonly requestId?: number;
      readonly info: NavInfoSnapshot | null;
      readonly stats: EngineNavStatsSnapshot | null;
    }
  | {
      readonly type: 'AI_SNAPSHOT';
      readonly requestId?: number;
      readonly info: EngineAiInfoSnapshot | null;
      readonly stats: EngineAiStatsSnapshot | null;
      readonly flightRecords: readonly EngineAiFlightRecord[];
    }
  | {
      readonly type: 'UI_STATE';
      readonly slots: Float32Array;
    }
  | {
      readonly type: 'UI_EVENT';
      readonly kind: number | string;
      readonly payload: EngineRuntimeUiEventPayload | unknown;
    }
  | {
      readonly type: 'ANIM_MARKER';
      readonly marker: EngineAnimMarkerPayload;
    }
  | {
      readonly type: 'UPLOAD_SOUNDS';
      readonly requestId: number;
      readonly requests: readonly EngineAudioUploadRequest[];
    }
  | {
      readonly type: 'VOICE_OCCLUSION';
      readonly requestId: number;
      readonly occlusion: number;
    }
  | {
      readonly type: 'ENTITY_POSES';
      readonly requestId: number;
      readonly poses: readonly EngineEntityPoseRecord[];
    }
  | {
      readonly type: 'ASSET_STREAMING_PROBE';
      readonly requestId: number;
      readonly result: AssetStreamingProbeResult;
    }
  | {
      readonly type: 'WORLD_STATE_HASH';
      readonly requestId: number;
      readonly hash: string;
    }
  | {
      readonly type: 'GAME_RPC_RES';
      readonly requestId: number;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: string;
    }
  | {
      readonly type: 'STEP_TICKS_DONE';
      readonly requestId: number;
      readonly tickCount: number;
      readonly metrics: EngineRuntimeMetrics;
    }
  | {
      readonly type: 'INSPECT_SIM_RESULT';
      readonly requestId: number;
      readonly data: unknown;
    }
  | {
      readonly type: 'PROJECT_WORLD_AABB_RESULT';
      readonly requestId: number;
      readonly result: ProjectWorldAabbResult;
    }
  | {
      readonly type: 'GPU_WORK_FLUSHED';
      readonly requestId: number;
    }
  | {
      readonly type: 'VISUAL_DEBUG_MODE_RESULT';
      readonly requestId: number;
      readonly result: VisualProofCapabilityResult;
    }
  | {
      readonly type: 'LOOK_STATE';
      readonly requestId?: number;
      readonly config: LookDevConfig;
    }
  | {
      readonly type: 'BOOT_PROGRESS';
      readonly progress: BootProgressInfo;
    }
  | {
      readonly type: 'DEVICE_LOST_EVENT';
      readonly event: DeviceLostTelemetryEvent;
    }
  | {
      readonly type: 'BUG_REPORT_CAPTURE';
      readonly requestId: number;
      readonly capture: BugReportRuntimeCapture;
    }
  | {
      readonly type: 'DISPOSED';
    }
  | {
      readonly type: 'ERROR';
      readonly message: string;
      readonly requestId?: number;
    };
