import type { AudioCommandTransport } from '@gerry-engine/audio-host';
import type { InputTransport } from '@gerry-engine/platform-input';
import type { QualityPreset, RenderBackendKind } from '@gerry-engine/renderer-webgpu';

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
