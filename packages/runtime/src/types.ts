import type { AudioCommandTransport } from '@gerry-engine/audio-host';
import type { InputTransport } from '@gerry-engine/platform-input';
import type {
  EngineRenderer,
  NavInfoSnapshot,
  QualityPreset,
  RenderBackendKind,
} from '@gerry-engine/renderer-webgpu';

export type EngineHostMode = 'worker-sab' | 'main-fallback';
export type EngineSimdTier = 'relaxed-simd' | 'simd128';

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

  // Optional v0.2 ABI / feature table / configured world / GCOL scene / anim / nav / slice exports
  sim_abi_version?(): number;
  sim_feature_table_ptr?(): number;
  sim_feature_table_len?(): number;
  sim_config_ptr?(): number;
  sim_build_tables_ptr?(): number;
  sim_init_configured?(): void;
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
  readonly slicesPending: number;
  readonly nearAgents: number;
  readonly hashCandidates: number;
  readonly arenaPeakBytes: number;
  readonly tick: number;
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
  stampCircle(cx: number, cz: number, r: number, cost: number, id?: number): void;
  unstamp(id: number): void;
  setAvoidance(enabled: boolean, nearRadius?: number, maxAgents?: number): void;
  readInfo(): NavInfoSnapshot | null;
  readStats(): EngineNavStatsSnapshot | null;
}

export interface EngineGameBridgeApi {
  readonly sim: SimWasmExports | null;
  readonly abiVersion: number;
  readonly features: ReadonlyMap<number, SimFeatureEntry>;
  readUiState(out?: Float32Array): Float32Array;
  readSliceState(): EngineSliceStateSnapshot | null;
}

export interface EngineGameHostContext {
  readonly sim: SimWasmExports;
  readonly renderer: EngineRenderer;
  readonly inputTransport: InputTransport;
  readonly audioTransport: AudioCommandTransport;
  readonly hostMode: EngineHostMode;
  readonly abiVersion: number;
  readonly features: ReadonlyMap<number, SimFeatureEntry>;
}

export interface EngineGameHost {
  onBeforeInit?(ctx: EngineGameHostContext): void | Promise<void>;
  onInit?(ctx: EngineGameHostContext): void | Promise<void>;
  beforeStep?(dtSeconds: number, ctx: EngineGameHostContext): void;
  afterStep?(dtSeconds: number, ctx: EngineGameHostContext): void;
  readUiState?(ctx: EngineGameHostContext, outSlots: Float32Array): boolean | void;
  dispose?(): void | Promise<void>;
}

export interface EngineRuntimeCoreOptions {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio?: number;
  readonly inputTransport: InputTransport;
  readonly audioTransport: AudioCommandTransport;
  readonly hostMode: EngineHostMode;
  readonly simWasmBaseUrl?: string;
  readonly simWasmBytesOverride?: BufferSource;
  readonly forceSimd128?: boolean;
  readonly forceWebGL?: boolean;
  readonly quality?: QualityPreset;
  readonly enablePostProcessing?: boolean;
  readonly enableHud?: boolean;
  readonly audioSuspended?: boolean;
  readonly sceneUrl?: string;
  readonly sceneGcolBytes?: Uint8Array;
  readonly useConfiguredInit?: boolean;
  readonly collisionDebug?: boolean;
  readonly navDebug?: boolean;
  readonly skipDefaultStaticArchitectureMesh?: boolean;
  readonly gameHost?: EngineGameHost;
  readonly onUiStateSnapshot?: (slots: Float32Array) => void;
  /** Optional per-frame hook invoked immediately before `stepSingleFrame` (used by Mode B gamepad polling). */
  readonly onBeforeFrame?: () => void;
  /** Optional runtime error & GPU device-loss callback. */
  readonly onRuntimeError?: (err: Error) => void;
}

export interface EngineRuntimeMetrics {
  fps: number;
  frameTimeMs: number;
  simStepMs: number;
  gpuEncodeMs: number;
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
  lastAcousticRaysCast: number;
  wasmMemoryBytes: number;
  memoryGrowCount: number;
  emittedAudioPacketsTotal: number;
  activeAudioVoices: number;
  audioQuantumUs: number;
  audioUnderruns: number;
  uploadBytesPerFrame: number;
  vramTexturesBytes: number;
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
      readonly forceSimd128: boolean;
      readonly forceWebGL: boolean;
      readonly quality: QualityPreset;
      readonly enablePostProcessing: boolean;
      readonly enableHud: boolean;
      readonly audioSuspended: boolean;
      readonly sceneUrl?: string;
      readonly sceneGcolBytes?: Uint8Array;
      readonly useConfiguredInit?: boolean;
      readonly collisionDebug?: boolean;
      readonly navDebug?: boolean;
      readonly skipDefaultStaticArchitectureMesh?: boolean;
    }
  | {
      readonly type: 'SET_COLLISION_DEBUG';
      readonly enabled: boolean;
    }
  | {
      readonly type: 'SET_NAV_DEBUG';
      readonly enabled: boolean;
    }
  | {
      readonly type: 'NAV_COMMAND';
      readonly op:
        | 'configure'
        | 'setGoal'
        | 'addGoal'
        | 'releaseGoal'
        | 'stampCircle'
        | 'unstamp'
        | 'setAvoidance';
      readonly args: readonly number[];
    }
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
      readonly type: 'PROBE_ASSET_STREAMING';
      readonly requestId: number;
      readonly request: AssetStreamingProbeRequest;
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
    }
  | {
      readonly type: 'METRICS';
      readonly requestId: number;
      readonly metrics: EngineRuntimeMetrics;
    }
  | {
      readonly type: 'UI_STATE';
      readonly slots: Float32Array;
    }
  | {
      readonly type: 'ASSET_STREAMING_PROBE';
      readonly requestId: number;
      readonly result: AssetStreamingProbeResult;
    }
  | {
      readonly type: 'DISPOSED';
    }
  | {
      readonly type: 'ERROR';
      readonly message: string;
      readonly requestId?: number;
    };
