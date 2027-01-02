import {
  INPUT_FRAME_STATE_BYTES,
  supportsWasmRelaxedSimd,
  supportsWasmSimd128,
} from '@gerry-engine/abi';

export interface EngineHostCapabilities {
  readonly crossOriginIsolated: boolean;
  readonly supportsOffscreenCanvas: boolean;
  readonly supportsTransferControlToOffscreen: boolean;
  readonly supportsWorker: boolean;
  readonly supportsWebGPU: boolean;
  readonly supportsSimd128: boolean;
  readonly supportsRelaxedSimd: boolean;
  readonly mode: 'mode-a-worker-sab' | 'mode-b-mainthread-fallback';
}

export function detectEngineHostCapabilities(
  globalScope: typeof globalThis = globalThis,
): EngineHostCapabilities {
  const scope = globalScope as {
    crossOriginIsolated?: boolean;
    OffscreenCanvas?: unknown;
    Worker?: unknown;
    HTMLCanvasElement?: { prototype?: { transferControlToOffscreen?: unknown } };
    navigator?: { gpu?: unknown };
  };
  const isolated = Boolean(
    scope.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined',
  );
  const offscreen =
    typeof scope.OffscreenCanvas !== 'undefined' ||
    typeof OffscreenCanvas !== 'undefined';
  const workerSupported =
    typeof scope.Worker !== 'undefined' || typeof Worker !== 'undefined';
  const htmlCanvasProto =
    scope.HTMLCanvasElement?.prototype ??
    (typeof HTMLCanvasElement !== 'undefined' ? HTMLCanvasElement.prototype : undefined);
  const canTransfer =
    htmlCanvasProto !== undefined
      ? typeof htmlCanvasProto.transferControlToOffscreen === 'function'
      : offscreen;
  const nav = scope.navigator;
  const webgpu = Boolean(nav && 'gpu' in nav && nav.gpu);
  const simd128 = supportsWasmSimd128();
  const relaxed = supportsWasmRelaxedSimd();
  const canModeA = isolated && offscreen && canTransfer && workerSupported;
  return {
    crossOriginIsolated: isolated,
    supportsOffscreenCanvas: offscreen,
    supportsTransferControlToOffscreen: canTransfer,
    supportsWorker: workerSupported,
    supportsWebGPU: webgpu,
    supportsSimd128: simd128,
    supportsRelaxedSimd: relaxed,
    mode: canModeA ? 'mode-a-worker-sab' : 'mode-b-mainthread-fallback',
  };
}

export const ENGINE_RUNTIME_INPUT_BYTES = INPUT_FRAME_STATE_BYTES;

export type {
  AiQualityTierName,
  AssetStreamingProbeRequest,
  AssetStreamingProbeResult,
  BootProgressInfo,
  BugReportRuntimeCapture,
  BugReportTraceCheckpoint,
  BugReportTraceTickEntry,
  CspViolationTelemetryEvent,
  DeviceLostTelemetryEvent,
  EngineAiBridgeApi,
  EngineAiBudgetSnapshot,
  EngineAiFlightRecord,
  EngineAiInfoSnapshot,
  EngineAiSnapshot,
  EngineAiStatsSnapshot,
  EngineAnimMarkerPayload,
  EngineAudioUploadRequest,
  EngineDiagnosticRecord,
  EngineEntityPoseRecord,
  EngineGameBridgeApi,
  EngineGameHost,
  EngineGameHostContext,
  EngineHostMode,
  EngineNavApi,
  EngineNavSnapshot,
  EngineNavStatsSnapshot,
  EngineRuntimeCoreOptions,
  EngineRuntimeMetrics,
  EngineRuntimeUiEventPayload,
  EngineSimdTier,
  EngineSliceStateSnapshot,
  EngineStateProbe,
  EngineStateProbeSnapshot,
  InspectCharStateResult,
  InspectDebugDrawPrimitive,
  InspectDebugDrawResult,
  InspectEventsResult,
  InspectGameEventRecord,
  InspectNavQueryResult,
  InspectPhysicsHit,
  InspectPhysicsQueryRequest,
  InspectPhysicsQueryResult,
  InspectSimQuery,
  InspectStaticColliderRecord,
  InspectStaticCollidersResult,
  InspectorInputInjection,
  LoadingScreenOptions,
  PolishBootPhaseName,
  PolishBoundClassification,
  PolishConfig,
  PolishGovernorConfig,
  PolishGovernorModeName,
  PolishSnapshotTelemetry,
  SimFeatureEntry,
  SimWasmExports,
  StepTicksResult,
  WorkerIncomingMessage,
  WorkerManifestActionMeta,
  WorkerManifestMeta,
  WorkerNavCommandMessage,
  WorkerOutgoingMessage,
} from './types';

export {
  ABI_MISMATCH_FIX_HINT,
  EXPECTED_SIM_FEATURE_VERSIONS,
  GerrySdkError,
  assertFeatureEntryVersion,
  assertNoPrototypePollution,
  assertSimAbiCompatible,
  assertSimInitStatus,
  assertTraceAbiCompatible,
  decodeSimDiagnostics,
  extractAbiMajor,
  formatAbiLayoutHashHex,
  formatAbiVersion,
  simStatusCodeName,
  type AssertSimAbiCompatibleOptions,
  type GerryDiagnostic,
  type GerryDiagnosticCode,
  type GerryDiagnosticSeverity,
  type SimDiagnosticsSnapshot,
} from './errors';

export {
  aiQualityTierToEnum,
  resolveAiBudgetPreset,
  resolveAiQualityTier,
  type ResolvedAiBudgetSelection,
} from './ai-tiers';

export { EngineRuntimeCore } from './runtime-core';

export {
  hasPolishWasmExports,
  instantiateSimWasm,
  loadSimWasmModule,
  type LoadSimWasmOptions,
  type LoadedSimWasmModule,
} from './wasm-loader';

export {
  attachEngineWorkerSession,
  dispatchNavCommand,
  sanitizeManifestMeta,
  type WorkerInitContext,
  type WorkerSessionHooks,
} from './worker-session';

export type {
  BugReportTraceV1,
  BuildBugReportOptions,
  GerryBugReportV1,
} from './bugreport';

export {
  createWorkerSoundUploader,
  type WorkerScopePortLike,
  type WorkerSoundUploaderBridge,
} from './worker-sound';

export {
  bootstrapEngine,
  type BootstrapEngineHandle,
  type BootstrapEngineOptions,
  type EngineBootstrapHandle,
} from './bootstrap';

export {
  parseEngineUrlFlags,
  resolveSceneUrl,
  resolveWasmBaseUrl,
  type EngineDifficultyPreset,
  type EngineFlagsAiQualityTier,
  type EngineFlagsPolishGovernorMode,
  type EngineFlagsQualityPreset,
  type EngineRunMode,
  type ParsedEngineUrlFlags,
} from './flags';

export type {
  EngineInspectorController,
  EngineInspectorControllerOptions,
  EngineInspectorDebugState,
  EngineInspectorListener,
  EngineInspectorSnapshot,
  EngineInspectorSubscribeOptions,
} from './inspector';

export type {
  LookColorInput,
  LookDevConfig,
  LookDevPatch,
  LookFogMode,
  LookPresetName,
  LookToneMapping,
  LookVec3,
} from './look';
