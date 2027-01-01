import {
  DSP_ABI_VERSION,
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  supportsWasmRelaxedSimd,
} from '@gerry-engine/abi';
import type {
  AudioCommandTransport,
  AudioEngineHost,
  AudioSampleFormat,
  SabSpscAudioTransport,
  TransferableMessagePortLike,
  TransferablePoolAudioTransport,
} from '@gerry-engine/audio-host/host';
import {
  GamepadPoller,
  type InputTransport,
  KeybindRegistry,
  LocalBufferInputTransport,
  PointerKeyboardController,
  SabAtomicInputTransport,
  TouchInputController,
  type WebHidDualSenseModule,
} from '@gerry-engine/platform-input';
import type {
  CameraProjectionMode,
  CameraProjectionOptions,
  DynamicLightDesc,
  NavDebugLayerOptions,
  ProjectedDecalDesc,
  ProjectWorldAabbResult,
  QualityPreset,
  RenderBackendKind,
  RendererOverlaysVisibility,
  VisualDebugMode,
  VisualDebugOptions,
  VisualProofCapabilityResult,
} from '@gerry-engine/renderer-webgpu';
import type {
  EngineUiOverlay,
  EngineUiOverlayOptions,
  TouchControls,
} from '@gerry-engine/ui-layer';
import {
  createLoadingCurtain,
  type LoadingCurtain,
} from '@gerry-engine/ui-layer/loading-curtain';
import {
  type EngineDifficultyPreset,
  type EngineRunMode,
  type ParsedEngineUrlFlags,
  normalizeDirectoryHref,
  parseEngineUrlFlags,
  resolveSceneUrl,
  resolveWasmBaseUrl,
} from './flags';
import type { EngineInspectorController, EngineInspectorDebugState } from './inspector';
import type { GerryBugReportV1 } from './bugreport';
import { assertNoPrototypePollution } from './errors';
import {
  LOOK_DEV_PRESETS,
  resolveLookDev,
  type LookDevConfig,
  type LookDevPatch,
  type LookPresetName,
} from './look';
import type { EngineRuntimeCore } from './runtime-core';
import type {
  AiQualityTierName,
  AssetStreamingProbeRequest,
  AssetStreamingProbeResult,
  BootProgressInfo,
  BugReportRuntimeCapture,
  CspViolationTelemetryEvent,
  EngineAiBridgeApi,
  EngineAiSnapshot,
  EngineAnimMarkerPayload,
  EngineAudioUploadRequest,
  EngineEntityPoseRecord,
  EngineGameBridgeApi,
  EngineGameHost,
  EngineHostMode,
  EngineInspectorAudioTelemetry,
  EngineNavApi,
  EngineNavSnapshot,
  EngineRuntimeMetrics,
  EngineRuntimeUiEventPayload,
  EngineSimdTier,
  EngineStateProbe,
  EngineStateProbeSnapshot,
  InspectCharStateResult,
  InspectDebugDrawResult,
  InspectEventsResult,
  InspectNavQueryResult,
  InspectPhysicsQueryRequest,
  InspectPhysicsQueryResult,
  InspectSimQuery,
  InspectStaticCollidersResult,
  InspectorInputInjection,
  LoadingScreenOptions,
  PolishConfig,
  StepTicksResult,
  WorkerIncomingMessage,
  WorkerManifestMeta,
  WorkerOutgoingMessage,
} from './types';

export {
  type EngineDifficultyPreset,
  type EngineRunMode,
  type ParsedEngineUrlFlags,
  parseEngineUrlFlags,
  resolveSceneUrl,
  resolveWasmBaseUrl,
} from './flags';

export interface BootstrapEngineOptions {
  readonly canvas: HTMLCanvasElement;
  readonly uiMount: HTMLElement;
  readonly wasmBaseUrl?: string;
  readonly audioWasmUrl?: string;
  readonly maxTextureVramBytes?: number;
  readonly dim?: 2 | 3;
  readonly probe?: boolean;
  readonly inspector?: boolean;
  readonly forceWebGL?: boolean;
  readonly forceModeB?: boolean;
  readonly forceSimd128?: boolean;
  readonly quality?: QualityPreset;
  readonly aiQuality?: AiQualityTierName;
  readonly seed?: number;
  readonly tour?: boolean;
  readonly enablePostProcessing?: boolean;
  readonly enableHud?: boolean;
  readonly autoLockOnCanvasClick?: boolean;
  /** Optional custom Worker factory for Mode A (`hostGameWorker`). */
  readonly workerFactory?: () => Worker;
  /** Optional TS Gameplay host (runs in Mode B when `workerFactory` is omitted). */
  readonly gameHost?: EngineGameHost;
  /** Optional lazy Mode B Gameplay host factory (never invoked in Mode A). */
  readonly gameHostFactory?: () => EngineGameHost | Promise<EngineGameHost>;
  /** Optional `.gcol`, `.gscene.json`, or binary `.gscnb` URL staged/committed before `sim_init_configured()`. */
  readonly sceneUrl?: string;
  /** Optional raw `.gcol` bytes staged/committed before `sim_init_configured()`. */
  readonly sceneGcolBytes?: Uint8Array;
  /** Optional raw `.gscnb` container bytes unpacked once before `sim_init_configured()`. */
  readonly sceneBundleBytes?: ArrayBuffer | Uint8Array;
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
  readonly loadingScreen?: boolean | LoadingScreenOptions;
  readonly replay?: string | boolean | null;
  readonly deterministic?: boolean;
  readonly onBootProgress?: (progress: BootProgressInfo) => void;
  /** Receives `g.ui.state` Float32Array snapshots (`<= 30 Hz` in Mode A worker bridge). */
  readonly onUiState?: (slots: Float32Array) => void;
  /** Receives structured `UI_EVENT` notifications posted by Mode A workers or Mode B hosts. */
  readonly onUiEvent?: (
    kind: number | string,
    payload?: EngineRuntimeUiEventPayload | unknown,
  ) => void;
  /** Receives structured `ANIM_MARKER` events posted by Mode A workers or Mode B hosts. */
  readonly onAnimMarker?: (marker: EngineAnimMarkerPayload) => void;
  /** Receives optional game-host manifest metadata emitted once the worker/core is ready. */
  readonly onManifestMeta?: (meta: WorkerManifestMeta) => void;
  /** Maximum milliseconds to await Mode A Engine Worker `READY` handshake (default `30_000`). */
  readonly initTimeoutMs?: number;
  readonly onRuntimeError?: (err: Error) => void;
}

export interface EngineBootstrapHandle {
  readonly hostMode: EngineHostMode;
  readonly backend: RenderBackendKind;
  readonly simdTier: EngineSimdTier;
  readonly crossOriginIsolated: boolean;
  readonly inputTransport: InputTransport;
  readonly keybinds: KeybindRegistry;
  readonly pointerKeyboard: PointerKeyboardController;
  readonly gamepadPoller: GamepadPoller;
  readonly touchController: TouchInputController;
  readonly touchControls: TouchControls;
  readonly webHidDualSense: WebHidDualSenseModule;
  readonly uiOverlay: EngineUiOverlay;
  readonly audioHost: AudioEngineHost | null;
  readonly game: EngineGameBridgeApi;
  readonly nav: EngineNavApi;
  readonly ai: EngineAiBridgeApi;
  readonly probe: EngineStateProbe;
  readonly inspector?: EngineInspectorController;
  readonly manifestMeta?: WorkerManifestMeta;
  requestMetrics(timeoutMs?: number): Promise<EngineRuntimeMetrics>;
  requestNavSnapshot(timeoutMs?: number): Promise<EngineNavSnapshot>;
  requestAiSnapshot(timeoutMs?: number): Promise<EngineAiSnapshot>;
  probeAssetStreaming(request: AssetStreamingProbeRequest): Promise<AssetStreamingProbeResult>;
  resumeAudio(): Promise<void>;
  setPaused(paused: boolean): void;
  toggleHud(): void;
  setBusGain(busId: number, linearGain: number): void;
  setCollisionDebug(enabled: boolean): void;
  setNavDebug(config: boolean | NavDebugLayerOptions): void;
  setDebugDraw(enabled: boolean, categoryMask?: number): void;
  setAutoLockOnCanvasClick(enabled: boolean): void;
  setGtaoEnabled(enabled: boolean): void;
  setLook(patch: LookDevPatch | LookPresetName): LookDevConfig;
  applyLookPreset(preset: LookPresetName): LookDevConfig;
  getLook(): LookDevConfig;
  setDynamicLights(lights: readonly DynamicLightDesc[]): void;
  setProjectedDecals(decals: readonly ProjectedDecalDesc[]): void;
  readWorldStateHash(timeoutMs?: number): string | Promise<string>;
  sendGameCommand(name: string, payload?: unknown): void;
  callGameRpc<T = unknown>(name: string, payload?: unknown, timeoutMs?: number): Promise<T>;
  setCameraProjection?: (
    mode: CameraProjectionMode,
    options?: CameraProjectionOptions,
  ) => void;
  setLockCull(locked: boolean): void;
  getLockCull(): boolean;
  exportBugReport(): Promise<GerryBugReportV1>;
  dispose(): Promise<void>;
}

export type BootstrapEngineHandle = EngineBootstrapHandle;

interface SilentFallbackAudioResources {
  readonly transport: AudioCommandTransport;
  close(): void;
}

function createSilentFallbackAudioTransport(
  useSab: boolean,
  audioHostMod: {
    readonly SabSpscAudioTransport: typeof SabSpscAudioTransport;
    readonly TransferablePoolAudioTransport: typeof TransferablePoolAudioTransport;
  },
): SilentFallbackAudioResources {
  if (useSab && typeof SharedArrayBuffer !== 'undefined') {
    return {
      transport: new audioHostMod.SabSpscAudioTransport(),
      close() {},
    };
  }
  const ch = new MessageChannel();
  ch.port2.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) {
      ch.port2.postMessage(e.data, [e.data]);
    }
  };
  return {
    transport: new audioHostMod.TransferablePoolAudioTransport(
      ch.port1 as unknown as TransferableMessagePortLike,
    ),
    close() {
      ch.port2.onmessage = null;
      ch.port1.close();
      ch.port2.close();
    },
  };
}

/**
 * Unified Browser Host Bootstrapper (`bootstrapEngine`).
 *
 * Automatically selects:
 * - **Mode A (`worker-sab`)**: Main Thread captures input & UI -> `64 B` `SharedArrayBuffer` ->
 *   Dedicated Engine Worker (`engine.worker.ts`) running `gerry_sim_*.wasm` + `EngineRenderer`
 *   on `OffscreenCanvas` -> `66,048 B` `SharedArrayBuffer` SPSC -> `AudioWorklet` (`gerry_audio_dsp.wasm`).
 * - **Mode B (`main-fallback`)**: Graceful degradation when `!crossOriginIsolated` or `?forceModeB=1`,
 *   mounting the exact same `EngineRuntimeCore` on Main Thread with `LocalBufferInputTransport`
 *   and `4 × 4,224 B` `TransferablePoolAudioTransport` (`0` code duplication).
 */
const GAB_MAGIC_U32 = 0x31424147;
const GAB_VERSION_U16 = 1;
const GAB_HEADER_LEN = 16;
const GAB_ENTRY_LEN = 36;

function parseProbeUrlFlag(search = ''): boolean {
  if (!search) return false;
  const val = new URLSearchParams(search).get('probe');
  return val === '1' || val === 'true';
}

function parseInspectorUrlFlag(search = ''): boolean {
  if (!search) return false;
  const val = new URLSearchParams(search).get('inspector');
  return val === '1' || val === 'true';
}

function parseVisualProofUrlFlag(search = ''): VisualDebugMode | undefined {
  if (!search) return undefined;
  const val = new URLSearchParams(search).get('visualProof');
  if (!val || val === '0' || val === 'false') return undefined;
  if (val === '1' || val === 'true') return 'collider-mismatch';
  switch (val) {
    case 'pbr':
    case 'wireframe':
    case 'collider-mismatch':
    case 'spatial-oracle':
    case 'nav-ai':
    case 'frustum-lod-cull':
    case 'gbuffer-isolation':
    case 'audio-spheres':
      return val;
    default:
      return undefined;
  }
}

interface LoadedBootstrapBundle {
  readonly manifest?: Record<string, unknown>;
  readonly gcolBytes?: Uint8Array;
  readonly entries?: Record<string, Uint8Array>;
  readonly audioEntries?: Record<string, Uint8Array>;
  readonly rawBuffer?: ArrayBuffer | null;
}

async function maybeLoadBootstrapSceneBundle(
  resolvedSceneUrl?: string,
  explicitBundleBytes?: ArrayBuffer | Uint8Array,
): Promise<LoadedBootstrapBundle | null> {
  if (explicitBundleBytes) {
    const { unpackRuntimeSceneBundle } = await import('./scene-bundle');
    const unpacked = unpackRuntimeSceneBundle(explicitBundleBytes);
    return {
      manifest: unpacked.manifest,
      gcolBytes: unpacked.gcolBytes,
      entries: unpacked.entries,
      audioEntries: unpacked.audioEntries,
      rawBuffer: unpacked.rawBuffer,
    };
  }
  if (!resolvedSceneUrl) return null;
  const cleanPath = resolvedSceneUrl.split(/[?#]/)[0]?.toLowerCase() ?? '';
  if (cleanPath.endsWith('.gscene.json') || cleanPath.endsWith('.gcol')) {
    return null;
  }

  const resp = await fetch(resolvedSceneUrl);
  if (!resp.ok) {
    throw new Error(`Failed to fetch scene ${resolvedSceneUrl}: HTTP ${resp.status}`);
  }
  if (typeof resp.arrayBuffer !== 'function') {
    if (typeof resp.json === 'function') {
      return { manifest: (await resp.json()) as Record<string, unknown> };
    }
    return null;
  }
  const rawBuf = await resp.arrayBuffer();
  const {
    hasGcolMagic,
    hasGscnbMagic,
    isGscnbUrl,
    unpackRuntimeSceneBundle,
  } = await import('./scene-bundle');

  if (isGscnbUrl(resolvedSceneUrl) || hasGscnbMagic(rawBuf)) {
    const unpacked = unpackRuntimeSceneBundle(rawBuf);
    return {
      manifest: unpacked.manifest,
      gcolBytes: unpacked.gcolBytes,
      entries: unpacked.entries,
      audioEntries: unpacked.audioEntries,
      rawBuffer: unpacked.rawBuffer,
    };
  }
  if (hasGcolMagic(rawBuf)) {
    return { gcolBytes: new Uint8Array(rawBuf), rawBuffer: rawBuf };
  }
  const text = new TextDecoder('utf-8').decode(rawBuf).trim();
  if (text.startsWith('{')) {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    assertNoPrototypePollution(parsed, resolvedSceneUrl);
    return { manifest: parsed };
  }
  return { gcolBytes: new Uint8Array(rawBuf), rawBuffer: rawBuf };
}

interface AudioUploaderLike {
  uploadPcmAsset: AudioEngineHost['uploader']['uploadPcmAsset'];
  uploadImaAdpcmAsset: AudioEngineHost['uploader']['uploadImaAdpcmAsset'];
}

function toExactArrayBuffer(src: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (src instanceof ArrayBuffer) return src;
  return src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength) as ArrayBuffer;
}

function interleaveAudioBufferF32(buffer: AudioBuffer): {
  pcmData: Float32Array;
  channels: 1 | 2;
  sampleRateHz: number;
} {
  const ch: 1 | 2 = buffer.numberOfChannels >= 2 ? 2 : 1;
  const frames = buffer.length;
  const c0 = buffer.getChannelData(0);
  if (ch === 1) {
    return {
      pcmData: new Float32Array(c0),
      channels: 1,
      sampleRateHz: buffer.sampleRate,
    };
  }
  const c1 = buffer.getChannelData(1);
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    out[i * 2] = c0[i]!;
    out[i * 2 + 1] = c1[i]!;
  }
  return {
    pcmData: out,
    channels: 2,
    sampleRateHz: buffer.sampleRate,
  };
}

async function uploadGabEntryToAudioHost(
  uploader: AudioUploaderLike,
  req: EngineAudioUploadRequest,
  bytes: Uint8Array,
  fallbackSampleRateHz: number,
  sampleFormat: typeof AudioSampleFormat,
): Promise<void> {
  if (bytes.byteLength < GAB_HEADER_LEN) {
    throw new RangeError(`Invalid .gab container (${bytes.byteLength} B)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GAB_MAGIC_U32 || dv.getUint16(4, true) !== GAB_VERSION_U16) {
    throw new Error('Invalid .gab header magic or version');
  }
  const entryCount = dv.getUint16(6, true);
  if (entryCount === 0 || GAB_HEADER_LEN + entryCount * GAB_ENTRY_LEN > bytes.byteLength) {
    throw new RangeError(`Invalid .gab entry count (${entryCount})`);
  }
  const off = GAB_HEADER_LEN;
  const dataOffset = dv.getUint32(off + 8, true);
  const dataByteLength = dv.getUint32(off + 12, true);
  const sampleFrames = dv.getUint32(off + 16, true);
  const sampleRateHz = dv.getUint32(off + 20, true) || fallbackSampleRateHz;
  const loopStartFrame = req.loopStartFrame ?? dv.getUint32(off + 24, true);
  const loopEndFrame = req.loopEndFrame ?? dv.getUint32(off + 28, true);
  const channels = dv.getUint16(off + 32, true) as 1 | 2;
  const format = dv.getUint16(off + 34, true);
  const payload = bytes.subarray(dataOffset, dataOffset + dataByteLength);

  if (format === sampleFormat.ImaAdpcm) {
    await uploader.uploadImaAdpcmAsset({
      assetId: req.assetId,
      adpcmBlocks: payload,
      sampleFrames,
      channels,
      sampleRateHz,
      loopStartFrame,
      loopEndFrame,
      timeoutMs: req.timeoutMs,
    });
  } else if (format === sampleFormat.PcmI16) {
    const ab = toExactArrayBuffer(payload);
    await uploader.uploadPcmAsset({
      assetId: req.assetId,
      pcmData: new Int16Array(ab),
      channels,
      sampleRateHz,
      loopStartFrame,
      loopEndFrame,
      timeoutMs: req.timeoutMs,
    });
  } else {
    const ab = toExactArrayBuffer(payload);
    await uploader.uploadPcmAsset({
      assetId: req.assetId,
      pcmData: new Float32Array(ab),
      channels,
      sampleRateHz,
      loopStartFrame,
      loopEndFrame,
      timeoutMs: req.timeoutMs,
    });
  }
}

const VRAM_CANARY_STORAGE_KEY = 'ge_vram_canary';
const VRAM_CANARY_FLOOR_BYTES = 96 * 1024 * 1024;

function resolveCanaryRatchetedVramBytes(win: Window, baseBytes: number): number {
  const floorBytes = Math.min(baseBytes, VRAM_CANARY_FLOOR_BYTES);
  try {
    const raw = win.localStorage?.getItem(VRAM_CANARY_STORAGE_KEY);
    if (!raw) return baseBytes;
    let prevBudget = baseBytes;
    try {
      const parsed = JSON.parse(raw) as { budgetBytes?: unknown } | null;
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.budgetBytes === 'number' &&
        Number.isFinite(parsed.budgetBytes) &&
        parsed.budgetBytes > 0
      ) {
        prevBudget = Math.min(baseBytes, parsed.budgetBytes);
      }
    } catch {
      // Non-JSON truthy canary string (e.g. '1') ratchets down from baseBytes
    }
    return Math.max(floorBytes, Math.floor(prevBudget * 0.75));
  } catch {
    return baseBytes;
  }
}

function setVramCrashCanary(win: Window, budgetBytes: number): void {
  try {
    win.localStorage?.setItem(
      VRAM_CANARY_STORAGE_KEY,
      JSON.stringify({ budgetBytes, ts: Date.now() }),
    );
  } catch {
    // Ignore SecurityError / QuotaExceededError in private mode or sandboxed iframes
  }
}

function clearVramCrashCanary(win: Window): void {
  try {
    win.localStorage?.removeItem(VRAM_CANARY_STORAGE_KEY);
  } catch {
    // Ignore SecurityError in private mode or sandboxed iframes
  }
}

export async function bootstrapEngine(
  options: BootstrapEngineOptions,
): Promise<EngineBootstrapHandle> {
  const { canvas, uiMount } = options;
  const win = canvas.ownerDocument.defaultView ?? window;
  const urlSearch = win.location?.search ?? '';
  const urlParams = urlSearch ? new URLSearchParams(urlSearch) : null;
  const urlFlags = parseEngineUrlFlags(urlSearch);
  const wasmBaseUrl = resolveWasmBaseUrl(win, options.wasmBaseUrl);
  const resolvedSceneUrl = resolveSceneUrl(win, options.sceneUrl);
  const dim = options.dim === 2 ? 2 : 3;
  const probeEnabled =
    options.probe ?? parseProbeUrlFlag(urlSearch);
  const inspectorEnabled =
    options.inspector ?? parseInspectorUrlFlag(urlSearch);
  const visualProofMode =
    options.visualProofMode ?? parseVisualProofUrlFlag(urlSearch);
  const forceWebGL = options.forceWebGL ?? false;
  const forceModeB = options.forceModeB ?? false;
  const forceSimd128 = options.forceSimd128 ?? false;
  const quality = options.quality ?? 'competitive-120hz';
  const baseMaxTextureVramBytes =
    options.maxTextureVramBytes ??
    (quality === 'mobile-balanced' ? 256 * 1024 * 1024 : 512 * 1024 * 1024);
  const maxTextureVramBytes = resolveCanaryRatchetedVramBytes(win, baseMaxTextureVramBytes);
  const enablePostProcessing = options.enablePostProcessing ?? true;
  const enableHud = options.enableHud ?? true;
  const initTimeoutMs = options.initTimeoutMs ?? (forceWebGL ? 60_000 : 30_000);

  const hasPolishParam = urlParams?.has('polish') ?? false;
  const hasGovernorParam = urlParams?.has('governor') ?? false;
  const hasLockCullParam = urlParams?.has('lockCull') ?? false;
  let currentLockCull = Boolean(
    options.lockCull ??
      options.polish?.lockCull ??
      (hasLockCullParam ? urlFlags.lockCull : false),
  );
  const effectivePolishEnabled =
    options.polish?.enabled ?? (hasPolishParam ? urlFlags.polish : true);
  const effectiveGovernorMode =
    options.polish?.governorMode ??
    options.polish?.governor?.mode ??
    (hasGovernorParam ? urlFlags.governor : undefined);
  const isCoarseOnlyMobile = Boolean(
    typeof win.matchMedia === 'function' &&
      win.matchMedia('(pointer: coarse)').matches &&
      !win.matchMedia('(pointer: fine)').matches,
  );
  const effectiveIsMobile = Boolean(
    options.polish?.isMobile ?? (quality === 'mobile-balanced' || isCoarseOnlyMobile),
  );
  const resolvedPolish: PolishConfig = {
    ...options.polish,
    enabled: effectivePolishEnabled,
    ...(effectiveGovernorMode !== undefined ? { governorMode: effectiveGovernorMode } : {}),
    isMobile: effectiveIsMobile,
    lockCull: currentLockCull,
  };
  const resolvedReplay = options.replay ?? (urlFlags.replay !== null ? urlFlags.replay : undefined);

  const showLoadingCurtain =
    options.loadingScreen !== false &&
    !(typeof options.loadingScreen === 'object' && options.loadingScreen.enabled === false);
  let loadingCurtain: LoadingCurtain | null = null;
  if (showLoadingCurtain) {
    try {
      const curtainOpts =
        typeof options.loadingScreen === 'object' ? options.loadingScreen : undefined;
      loadingCurtain = createLoadingCurtain({
        mountNode: uiMount,
        document: win.document,
        title: curtainOpts?.title,
        label: curtainOpts?.label ?? 'Initializing engine...',
        phase: 'bootstrap',
      });
    } catch {
      loadingCurtain = null;
    }
  }
  let readyProgressEmitted = false;
  const emitBootProgress = (progress: BootProgressInfo): void => {
    loadingCurtain?.setProgress(progress.phase, progress.progressBps, progress.label);
    if (progress.curtainDropped || progress.phase === 'ready') {
      readyProgressEmitted = true;
      loadingCurtain?.markReady();
    }
    options.onBootProgress?.(progress);
  };

  const reportRuntimeError = (err: Error): void => {
    if (options.onRuntimeError) {
      options.onRuntimeError(err);
    } else {
      console.error('[Gerry Engine runtime error]', err);
    }
    onRuntimeFaultTelemetry?.(err);
  };
  let onRuntimeFaultTelemetry: ((err: Error) => void) | null = null;
  const CANARY_STEADY_FRAMES = 60;
  let canaryBaselineFrame: number | null = null;
  let canaryCleared = false;
  let canaryRafId: number | null = null;
  let canaryRafFrameCount = 0;
  let canaryMainFrameCount = 0;
  let errorBannerShown = false;

  const isIsolated = Boolean(
    (win as { crossOriginIsolated?: boolean }).crossOriginIsolated &&
      typeof SharedArrayBuffer !== 'undefined',
  );
  const hasOffscreenCanvas = typeof OffscreenCanvas !== 'undefined';
  const hasWorker = typeof Worker !== 'undefined';
  const canTransferOffscreen = typeof canvas.transferControlToOffscreen === 'function';
  const useModeA =
    isIsolated &&
    !forceModeB &&
    ((!options.gameHost && !options.gameHostFactory) || Boolean(options.workerFactory)) &&
    hasOffscreenCanvas &&
    hasWorker &&
    canTransferOffscreen;
  const hostMode: EngineHostMode = useModeA ? 'worker-sab' : 'main-fallback';
  const latestUiState = new Float32Array(GAME_UI_SLOTS);
  let latestNavSnapshot: EngineNavSnapshot = { info: null, stats: null };
  let latestAiSnapshot: EngineAiSnapshot = { info: null, stats: null, flightRecords: [] };
  let latestMetrics: EngineRuntimeMetrics | null = null;
  let latestLook: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];
  let inspectorController: EngineInspectorController | undefined;

  // 1. Concurrently load `@gerry-engine/audio-host/host`, `@gerry-engine/ui-layer`, and optional `.gscnb` bundle
  const [audioHostMod, uiLayerMod, loadedBootBundle] = await Promise.all([
    import('@gerry-engine/audio-host/host'),
    import('@gerry-engine/ui-layer'),
    maybeLoadBootstrapSceneBundle(resolvedSceneUrl, options.sceneBundleBytes),
  ]);
  const effectiveSceneGcolBytes = options.sceneGcolBytes ?? loadedBootBundle?.gcolBytes;
  const effectiveSceneData = loadedBootBundle?.manifest;
  const effectiveBundleEntries = loadedBootBundle?.entries;

  const mainThreadAudioEntries = new Map<string, Uint8Array>();
  if (loadedBootBundle?.audioEntries) {
    for (const [entryPath, bytes] of Object.entries(loadedBootBundle.audioEntries)) {
      // Clone audio entries before transferring rawBuffer in Mode A so Main Thread audio decoding never sees a detached buffer
      mainThreadAudioEntries.set(entryPath, useModeA ? bytes.slice() : bytes);
    }
  }
  const sceneDirHref = (() => {
    if (!resolvedSceneUrl) return undefined;
    const lastSlash = resolvedSceneUrl.lastIndexOf('/');
    return lastSlash >= 0 ? resolvedSceneUrl.slice(0, lastSlash + 1) : '';
  })();
  const locationBaseDirHref = (() => {
    try {
      const rawLoc = win.location?.href;
      return rawLoc && /^https?:/i.test(rawLoc) ? new URL('.', rawLoc).href : undefined;
    } catch {
      return undefined;
    }
  })();
  const pageDirHref = win.location?.href ? normalizeDirectoryHref(win.location.href) : undefined;
  const pageOriginHref = (() => {
    try {
      const base = locationBaseDirHref ?? pageDirHref;
      return base ? `${new URL(base).origin}/` : undefined;
    } catch {
      return undefined;
    }
  })();
  const resolveBundleAudioBytes = (rawOrResolvedUrl: string): Uint8Array | undefined => {
    if (mainThreadAudioEntries.size === 0) return undefined;
    const clean = (rawOrResolvedUrl.split(/[?#]/)[0] ?? '').replace(/\\/g, '/');
    const candidates: string[] = [];
    if (sceneDirHref && clean.startsWith(sceneDirHref)) {
      candidates.push(clean.slice(sceneDirHref.length));
    }
    if (locationBaseDirHref && clean.startsWith(locationBaseDirHref)) {
      candidates.push(clean.slice(locationBaseDirHref.length));
    }
    if (pageDirHref && clean.startsWith(pageDirHref)) {
      candidates.push(clean.slice(pageDirHref.length));
    }
    if (pageOriginHref && clean.startsWith(pageOriginHref)) {
      candidates.push(clean.slice(pageOriginHref.length));
    }
    candidates.push(clean);
    for (const candidate of candidates) {
      const rel = candidate.replace(/^\.\//, '').replace(/^\/+/, '');
      const hit = mainThreadAudioEntries.get(rel);
      if (hit) return hit;
    }
    return undefined;
  };

  let audioHost: AudioEngineHost | null = null;
  let silentAudioFallback: SilentFallbackAudioResources | null = null;
  let audioTransport: AudioCommandTransport;
  try {
    if (options.audioWasmUrl) {
      audioHost = await audioHostMod.AudioEngineHost.create({
        wasmUrlOrSource: options.audioWasmUrl,
        workletModuleUrl: audioHostMod.AUDIO_WORKLET_MODULE_URL,
        sampleRate: 48_000,
        latencyHint: 'interactive',
        forceTransferableFallback: !useModeA,
        onProcessorError: (err) => reportRuntimeError(err),
      });
    } else if (quality === 'mobile-balanced') {
      try {
        audioHost = await audioHostMod.AudioEngineHost.create({
          wasmUrlOrSource: `${wasmBaseUrl}/gerry_audio_dsp.lite.wasm`,
          workletModuleUrl: audioHostMod.AUDIO_WORKLET_MODULE_URL,
          profile: 'lite',
          sampleRate: 48_000,
          latencyHint: 'interactive',
          forceTransferableFallback: !useModeA,
          onProcessorError: (err) => reportRuntimeError(err),
        });
      } catch {
        audioHost = await audioHostMod.AudioEngineHost.create({
          wasmUrlOrSource: `${wasmBaseUrl}/gerry_audio_dsp.wasm`,
          workletModuleUrl: audioHostMod.AUDIO_WORKLET_MODULE_URL,
          profile: 'full',
          sampleRate: 48_000,
          latencyHint: 'interactive',
          forceTransferableFallback: !useModeA,
          onProcessorError: (err) => reportRuntimeError(err),
        });
      }
    } else {
      audioHost = await audioHostMod.AudioEngineHost.create({
        wasmUrlOrSource: `${wasmBaseUrl}/gerry_audio_dsp.wasm`,
        workletModuleUrl: audioHostMod.AUDIO_WORKLET_MODULE_URL,
        sampleRate: 48_000,
        latencyHint: 'interactive',
        forceTransferableFallback: !useModeA,
        onProcessorError: (err) => reportRuntimeError(err),
      });
    }
    audioTransport = audioHost.transport;
  } catch (err) {
    console.warn(
      '[Gerry Engine] AudioEngineHost initialization failed; continuing with silent audio transport:',
      err,
    );
    silentAudioFallback = createSilentFallbackAudioTransport(useModeA, audioHostMod);
    audioTransport = silentAudioFallback.transport;
  }

  const audioSampleRateHz = audioHost?.context?.sampleRate ?? 48_000;

  const uploadAudioRequests = async (
    requests: readonly EngineAudioUploadRequest[],
  ): Promise<void> => {
    if (requests.length === 0 || !audioHost) return;
    const uploader = (await audioHost.ensureUploader?.()) ?? audioHost.uploader;
    if (!uploader) return;
    const baseHref = win.location?.href ?? 'http://localhost/';
    for (const req of requests) {
      if (req.format === 'encoded-url') {
        if (!req.url && !req.data) {
          throw new Error(`Audio upload request for asset ${req.assetId} missing url`);
        }
        const resolvedUrl = req.url ? new URL(req.url, baseHref).href : '';
        let rawBuf: ArrayBuffer;
        if (req.data) {
          rawBuf = toExactArrayBuffer(req.data as ArrayBuffer | Uint8Array);
        } else {
          const bundledAudio = req.url
            ? (resolveBundleAudioBytes(resolvedUrl) ?? resolveBundleAudioBytes(req.url))
            : undefined;
          if (bundledAudio) {
            rawBuf = toExactArrayBuffer(bundledAudio);
          } else {
            const resp = await fetch(resolvedUrl);
            if (!resp.ok) {
              throw new Error(`Failed to fetch audio asset ${resolvedUrl}: HTTP ${resp.status}`);
            }
            rawBuf = await resp.arrayBuffer();
          }
        }
        const u8 = new Uint8Array(rawBuf);
        if (
          u8.byteLength >= 4 &&
          u8[0] === 0x47 &&
          u8[1] === 0x41 &&
          u8[2] === 0x42 &&
          u8[3] === 0x31
        ) {
          await uploadGabEntryToAudioHost(
            uploader,
            req,
            u8,
            audioSampleRateHz,
            audioHostMod.AudioSampleFormat,
          );
        } else {
          if (typeof audioHost.context?.decodeAudioData !== 'function') {
            throw new Error(
              `AudioContext.decodeAudioData unavailable while loading ${resolvedUrl}`,
            );
          }
          const decoded = await audioHost.context.decodeAudioData(rawBuf.slice(0));
          const interleaved = interleaveAudioBufferF32(decoded);
          await uploader.uploadPcmAsset({
            assetId: req.assetId,
            pcmData: interleaved.pcmData,
            channels: interleaved.channels,
            sampleRateHz: interleaved.sampleRateHz,
            loopStartFrame: req.loopStartFrame,
            loopEndFrame: req.loopEndFrame,
            timeoutMs: req.timeoutMs,
          });
        }
      } else if (req.format === 'ima-adpcm') {
        if (!req.data || !req.sampleFrames) {
          throw new Error(`IMA-ADPCM upload request for asset ${req.assetId} missing data/sampleFrames`);
        }
        const adpcmBlocks =
          req.data instanceof Uint8Array
            ? req.data
            : new Uint8Array(toExactArrayBuffer(req.data as ArrayBuffer));
        await uploader.uploadImaAdpcmAsset({
          assetId: req.assetId,
          adpcmBlocks,
          sampleFrames: req.sampleFrames,
          channels: req.channels ?? 1,
          sampleRateHz: req.sampleRateHz ?? audioSampleRateHz,
          loopStartFrame: req.loopStartFrame,
          loopEndFrame: req.loopEndFrame,
          timeoutMs: req.timeoutMs,
        });
      } else if (req.format === 'pcm-i16') {
        if (!req.data) {
          throw new Error(`PCM-I16 upload request for asset ${req.assetId} missing data`);
        }
        const pcmData =
          req.data instanceof Int16Array
            ? req.data
            : req.data instanceof ArrayBuffer
              ? new Int16Array(req.data)
              : new Int16Array(
                  req.data.buffer,
                  req.data.byteOffset,
                  req.data.byteLength >>> 1,
                );
        await uploader.uploadPcmAsset({
          assetId: req.assetId,
          pcmData,
          channels: req.channels ?? 1,
          sampleRateHz: req.sampleRateHz ?? audioSampleRateHz,
          loopStartFrame: req.loopStartFrame,
          loopEndFrame: req.loopEndFrame,
          timeoutMs: req.timeoutMs,
        });
      } else {
        if (!req.data) {
          throw new Error(`PCM-F32 upload request for asset ${req.assetId} missing data`);
        }
        const pcmData =
          req.data instanceof Float32Array
            ? req.data
            : req.data instanceof ArrayBuffer
              ? new Float32Array(req.data)
              : new Float32Array(
                  req.data.buffer,
                  req.data.byteOffset,
                  req.data.byteLength >>> 2,
                );
        await uploader.uploadPcmAsset({
          assetId: req.assetId,
          pcmData,
          channels: req.channels ?? 1,
          sampleRateHz: req.sampleRateHz ?? audioSampleRateHz,
          loopStartFrame: req.loopStartFrame,
          loopEndFrame: req.loopEndFrame,
          timeoutMs: req.timeoutMs,
        });
      }
    }
  };

  let worker: Worker | null = null;
  let workerFailed = false;
  let workerFailureError: Error | null = null;
  let mainThreadCore: EngineRuntimeCore | null = null;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const isAudioContextSuspended = (): boolean => {
    const state = audioHost?.context?.state as string | undefined;
    return state !== undefined && state !== 'running';
  };

  const syncAudioSuspendedToRuntime = (): void => {
    if (disposed || workerFailed) return;
    const suspended = isAudioContextSuspended();
    if (worker) {
      const msg: WorkerIncomingMessage = { type: 'AUDIO_SUSPENDED', suspended };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setAudioSuspended(suspended);
    }
  };

  const onAudioContextStateChange = (): void => {
    const curState = audioHost?.context?.state as string | undefined;
    if (
      curState === 'interrupted' &&
      !disposed &&
      !win.document.hidden &&
      !uiOverlay?.isPaused()
    ) {
      resumeAudioSafe();
    }
    syncAudioSuspendedToRuntime();
  };
  let audioStateListenerAttached = false;
  if (audioHost?.context && typeof audioHost.context.addEventListener === 'function') {
    audioHost.context.addEventListener('statechange', onAudioContextStateChange);
    audioStateListenerAttached = true;
  }

  // W2-2: Capture-phase audio unlock runs BEFORE touch.ts e.preventDefault() so mobile gestures
  // always unlock WebAudio and recover iOS Safari 'interrupted' AudioContexts.
  const AUDIO_UNLOCK_EVENTS = ['pointerdown', 'touchstart', 'keydown', 'click'] as const;
  const onCaptureAudioUnlock = (): void => {
    const curState = audioHost?.context?.state as string | undefined;
    if (curState !== undefined && curState !== 'running') {
      resumeAudioSafe();
    }
  };
  const captureUnlockOpts: AddEventListenerOptions = { capture: true, passive: true };
  if (audioHost?.context && typeof win.addEventListener === 'function') {
    for (const evtName of AUDIO_UNLOCK_EVENTS) {
      win.addEventListener(evtName, onCaptureAudioUnlock, captureUnlockOpts);
    }
  }

  const detachAudioStateListener = (): void => {
    if (
      audioStateListenerAttached &&
      audioHost?.context &&
      typeof audioHost.context.removeEventListener === 'function'
    ) {
      audioHost.context.removeEventListener('statechange', onAudioContextStateChange);
    }
    audioStateListenerAttached = false;
    if (typeof win.removeEventListener === 'function') {
      for (const evtName of AUDIO_UNLOCK_EVENTS) {
        win.removeEventListener(evtName, onCaptureAudioUnlock, captureUnlockOpts);
      }
    }
  };

  const cspViolationsLog: CspViolationTelemetryEvent[] = [];
  const onSecurityPolicyViolation = (ev: Event): void => {
    const cspEv = ev as unknown as {
      blockedURI?: string;
      violatedDirective?: string;
      effectiveDirective?: string;
    };
    if (cspViolationsLog.length >= 32) {
      cspViolationsLog.shift();
    }
    cspViolationsLog.push({
      timestampMs: Date.now(),
      blockedUri: cspEv.blockedURI ?? '',
      violatedDirective: cspEv.violatedDirective ?? '',
      ...(cspEv.effectiveDirective ? { effectiveDirective: cspEv.effectiveDirective } : {}),
    });
  };
  win.document?.addEventListener?.('securitypolicyviolation', onSecurityPolicyViolation, {
    passive: true,
  });

  const suspendAudioSafe = (): void => {
    if (disposed) return;
    const host = audioHost as unknown as {
      suspend?: () => Promise<void>;
      context?: { state?: string; suspend?: () => Promise<void> };
    } | null;
    if (!host) return;
    if (typeof host.suspend === 'function') {
      void host
        .suspend()
        .then(() => syncAudioSuspendedToRuntime())
        .catch(() => {});
    } else if (host.context?.state === 'running' && typeof host.context.suspend === 'function') {
      void host.context
        .suspend()
        .then(() => syncAudioSuspendedToRuntime())
        .catch(() => {});
    }
  };

  const resumeAudioSafe = (): void => {
    if (disposed || !audioHost) return;
    void audioHost
      .resume()
      .then(() => syncAudioSuspendedToRuntime())
      .catch(() => {});
  };

  // 2. Initialize Tier-1 & Tier-2 Input Controllers on Main Thread
  const inputTransport: InputTransport = useModeA
    ? new SabAtomicInputTransport()
    : new LocalBufferInputTransport();
  const keybinds = new KeybindRegistry();

  let workerDisposedResolve: (() => void) | null = null;
  let nextMetricsReqId = 1;
  const pendingBusGains = new Map<number, number>();
  let pendingHudEnabled: boolean | null = null;
  const pendingWorkerRpcs = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let resolvedManifestMeta: WorkerManifestMeta | undefined;

  const postWorkerMsg = (msg: WorkerIncomingMessage): boolean => {
    if (worker && !workerFailed) {
      worker.postMessage(msg);
      return true;
    }
    return false;
  };

  const resolveWorkerRpc = (requestId: number | undefined, value: unknown): void => {
    if (requestId === undefined) return;
    const waiter = pendingWorkerRpcs.get(requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pendingWorkerRpcs.delete(requestId);
    waiter.resolve(value);
  };

  const rejectWorkerRpc = (requestId: number | undefined, err: Error): void => {
    if (requestId === undefined) return;
    const waiter = pendingWorkerRpcs.get(requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pendingWorkerRpcs.delete(requestId);
    waiter.reject(err);
  };

  const rejectAllPendingMetrics = (err: Error): void => {
    for (const [, waiter] of pendingWorkerRpcs) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pendingWorkerRpcs.clear();
  };

  let syncGamepadLoopState = (): void => {};

  const markWorkerFailed = (err: Error): void => {
    if (workerFailed) return;
    workerFailed = true;
    workerFailureError = err;
    const deadWorker = worker;
    worker = null;
    if (deadWorker) {
      deadWorker.onmessage = null;
      deadWorker.onerror = null;
      deadWorker.onmessageerror = null;
      deadWorker.terminate();
    }
    workerDisposedResolve?.();
    workerDisposedResolve = null;
    rejectAllPendingMetrics(err);
    syncGamepadLoopState();
  };

  let touchController!: TouchInputController;

  let currentHudEnabled = enableHud;
  let overlaysSuppressed = false;
  let currentCollisionDebug = Boolean(options.collisionDebug);
  let currentNavDebug: boolean | NavDebugLayerOptions =
    options.navDebug ||
    options.navDebugSlot !== undefined ||
    options.navDebugLayer !== undefined ||
    options.navDebugYOffset !== undefined
      ? {
          enabled: options.navDebug ?? false,
          ...(options.navDebugSlot !== undefined ? { slot: options.navDebugSlot } : {}),
          ...(options.navDebugLayer !== undefined ? { layer: options.navDebugLayer } : {}),
          ...(options.navDebugYOffset !== undefined ? { yOffset: options.navDebugYOffset } : {}),
        }
      : false;
  let currentDebugDraw: { enabled: boolean; categoryMask?: number } = {
    enabled: Boolean(options.debugDraw),
    ...(options.debugDrawMask !== undefined ? { categoryMask: options.debugDrawMask } : {}),
  };

  const setEnginePaused = (paused: boolean): void => {
    pointerKeyboard.setUiInputCaptured(paused);
    touchController?.setUiInputCaptured(paused);
    if (paused) {
      if (win.document.pointerLockElement === canvas) {
        win.document.exitPointerLock?.();
      }
      suspendAudioSafe();
    } else if (!win.document.hidden) {
      resumeAudioSafe();
    }
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'PAUSE', paused };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setPaused(paused);
    }
    syncGamepadLoopState();
    inspectorController?.notify();
  };

  const setEngineHudEnabled = (enabled: boolean): void => {
    currentHudEnabled = enabled;
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'TOGGLE_HUD', enabled };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setHudEnabled(enabled);
    } else {
      pendingHudEnabled = enabled;
    }
    inspectorController?.notify();
  };

  const toggleEngineHud = (): void => {
    if (worker && !workerFailed) {
      currentHudEnabled = !currentHudEnabled;
      const msg: WorkerIncomingMessage = { type: 'TOGGLE_HUD' };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      currentHudEnabled = mainThreadCore.toggleHud();
    } else {
      pendingHudEnabled = !(pendingHudEnabled ?? currentHudEnabled);
      currentHudEnabled = pendingHudEnabled;
    }
    inspectorController?.notify();
  };

  const setEngineBusGain = (busId: number, linearGain: number): void => {
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'SET_BUS_GAIN', busId, linearGain };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setBusGain(busId, linearGain);
    } else {
      pendingBusGains.set(busId, linearGain);
    }
    inspectorController?.notify();
  };

  const initialSimdTier: EngineSimdTier =
    !forceSimd128 && supportsWasmRelaxedSimd() ? 'relaxed-simd' : 'simd128';
  let negotiatedBackend: RenderBackendKind = forceWebGL ? 'webgl2' : 'webgpu';
  let negotiatedSimd: EngineSimdTier = initialSimdTier;

  let autoLockOnCanvasClick = options.autoLockOnCanvasClick ?? true;

  const pointerKeyboard = new PointerKeyboardController({
    transport: inputTransport,
    keybinds,
    onPauseToggleRequested: () => {
      uiOverlay.togglePause();
    },
    onDebugOverlayToggleRequested: () => {
      toggleEngineHud();
    },
    onPointerLockLost: () => {
      if (autoLockOnCanvasClick && !uiOverlay.isPaused()) {
        uiOverlay.pause();
      }
    },
  });
  pointerKeyboard.attach(win, canvas);

  const gamepadPoller = new GamepadPoller({
    transport: inputTransport,
    keybinds,
    onPauseToggleRequested: () => {
      uiOverlay.togglePause();
    },
  });

  touchController = new TouchInputController({
    transport: inputTransport,
    onPauseToggleRequested: () => {
      uiOverlay.togglePause();
    },
  });
  touchController.attachSurface(canvas, win);
  const isTouchDevice = Boolean(
    (win.navigator?.maxTouchPoints ?? 0) > 0 ||
      (typeof win.matchMedia === 'function' && win.matchMedia('(pointer: coarse)').matches),
  );
  const touchControls = new uiLayerMod.TouchControls({
    mountNode: uiMount,
    controller: touchController,
    initialVisible: isTouchDevice,
  });

  // W2-4: Lazy DualSense WebHID controller — avoids eager HID module instantiation/listeners
  // unless navigator.hid is supported AND user connects HID.
  let hidInstance: WebHidDualSenseModule | null = null;
  let hidInitPromise: Promise<WebHidDualSenseModule | null> | null = null;
  const isHidHardwareSupported = (): boolean =>
    Boolean(win.navigator && 'hid' in win.navigator && win.navigator.hid);
  const ensureHidInstance = async (): Promise<WebHidDualSenseModule | null> => {
    if (!isHidHardwareSupported()) return null;
    if (hidInstance) return hidInstance;
    if (!hidInitPromise) {
      hidInitPromise = import('@gerry-engine/platform-input')
        .then(({ WebHidDualSenseModule: HidCtor }) => {
          const inst = new HidCtor(inputTransport, undefined, {
            onDisconnect: () => {
              uiOverlay.updatePlatformStatus({
                graphicsBackend: negotiatedBackend,
                threadingMode:
                  hostMode === 'worker-sab' ? 'mode-a-worker-sab' : 'mode-b-mainthread-fallback',
                simdTier: negotiatedSimd,
                webHidAvailable: isHidHardwareSupported(),
                webHidConnected: false,
              });
            },
          });
          hidInstance = inst;
          return inst;
        })
        .catch(() => null);
    }
    return hidInitPromise;
  };

  const webHidDualSense = {
    isSupported: () => (hidInstance ? hidInstance.isSupported() : isHidHardwareSupported()),
    isConnected: () => hidInstance?.isConnected() ?? false,
    requestAndConnect: async () => {
      const mod = await ensureHidInstance();
      return mod ? mod.requestAndConnect() : false;
    },
    setAdaptiveTriggers: async (
      ...args: Parameters<WebHidDualSenseModule['setAdaptiveTriggers']>
    ) => {
      if (!hidInstance || !hidInstance.isConnected()) return false;
      return hidInstance.setAdaptiveTriggers(...args);
    },
    disconnect: async () => {
      if (!hidInstance) return;
      await hidInstance.disconnect();
    },
  } as unknown as WebHidDualSenseModule;

  const uiOverlayOpts: EngineUiOverlayOptions = {
    mountNode: uiMount,
    keybinds,
    initialPaused: false,
    initialStatus: {
      graphicsBackend: negotiatedBackend,
      threadingMode:
        hostMode === 'worker-sab' ? 'mode-a-worker-sab' : 'mode-b-mainthread-fallback',
      simdTier: initialSimdTier,
      webHidAvailable: webHidDualSense.isSupported(),
      webHidConnected: false,
    },
    onPauseChange: (paused: boolean) => setEnginePaused(paused),
    onAudioBusGainChange: (busId: number, gain: number) => setEngineBusGain(busId, gain),
    onMouseSensitivityChange: (sens: number) => {
      pointerKeyboard.setMouseSensitivity(sens);
      touchController.setLookSensitivity(sens);
    },
    onInvertYChange: (invertY: boolean) => {
      pointerKeyboard.setInvertY(invertY);
      touchController.setInvertY(invertY);
    },
    onConnectWebHidRequested: () => webHidDualSense.requestAndConnect(),
    onExportBugReport: () => {
      void exportAndDownloadBugReportFn();
    },
  };
  const uiOverlay = new uiLayerMod.EngineUiOverlay(uiOverlayOpts);

  const hasDocFocus = (): boolean =>
    !win.document.hidden &&
    (typeof win.document.hasFocus === 'function' ? win.document.hasFocus() : true);
  let windowFocused = hasDocFocus();

  const onWindowBlur = (): void => {
    windowFocused = false;
    gamepadPoller.poll(uiOverlay.isPaused(), false);
    inputTransport.flushAllHeldActions(
      typeof performance !== 'undefined' ? performance.now() * 1000 : Date.now() * 1000,
    );
  };
  const onWindowFocus = (): void => {
    windowFocused = !win.document.hidden;
  };
  win.addEventListener('blur', onWindowBlur);
  win.addEventListener('focus', onWindowFocus);

  // 3. Measure initial physical viewport dimensions
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(2, win.devicePixelRatio || 1);
  const initCssW = Math.max(1, Math.round(rect.width || canvas.clientWidth || 1280));
  const initCssH = Math.max(1, Math.round(rect.height || canvas.clientHeight || 720));

  // 4. Boot either Mode A (Dedicated Engine Worker + OffscreenCanvas) or Mode B (Main Thread),
  //    rolling back all allocated resources cleanly if boot fails.
  try {
    if (useModeA) {
      const offscreen = canvas.transferControlToOffscreen();
      worker = options.workerFactory
        ? options.workerFactory()
        : new Worker(new URL('./engine.worker.ts', import.meta.url), {
            type: 'module',
            name: 'gerry-engine-sim-render-worker',
          });

      let bootSettled = false;
      const readyPromise = new Promise<{
        backend: RenderBackendKind;
        simdTier: EngineSimdTier;
      }>((resolve, reject) => {
        if (!worker) return;
        let readyTimer: ReturnType<typeof setTimeout> | undefined;
        const clearReadyTimer = (): void => {
          if (readyTimer !== undefined) {
            clearTimeout(readyTimer);
            readyTimer = undefined;
          }
        };
        if (initTimeoutMs > 0 && Number.isFinite(initTimeoutMs)) {
          readyTimer = setTimeout(() => {
            if (!bootSettled) {
              bootSettled = true;
              const err = new Error(
                `Timed out after ${initTimeoutMs}ms waiting for Engine Worker READY handshake`,
              );
              rejectAllPendingMetrics(err);
              reject(err);
            }
          }, initTimeoutMs);
        }

        worker.onmessage = (ev: MessageEvent<WorkerOutgoingMessage>): void => {
          const data = ev.data;
          if (data.type === 'READY') {
            latestMetrics = data.metrics;
            if (data.nav) {
              latestNavSnapshot = data.nav;
            }
            if (data.ai) {
              latestAiSnapshot = data.ai;
            }
            if (data.manifestMeta !== undefined) {
              resolvedManifestMeta = data.manifestMeta;
              options.onManifestMeta?.(data.manifestMeta);
            }
            if (data.look !== undefined) {
              latestLook = data.look;
            }
            if (!bootSettled) {
              bootSettled = true;
              clearReadyTimer();
              resolve({ backend: data.backend, simdTier: data.simdTier });
            } else {
              inspectorController?.notify();
            }
          } else if (data.type === 'METRICS') {
            latestMetrics = data.metrics;
            evaluateCanaryMetrics(data.metrics);
            resolveWorkerRpc(data.requestId, data.metrics);
          } else if (data.type === 'DEVICE_LOST_EVENT') {
            rearmVramCanary();
            if (!data.event.recovered) {
              void maybeShowFatalErrorBanner(
                new Error(
                  `GPU device lost (${data.event.api}): ${data.event.message}${data.event.reason ? ` [reason: ${data.event.reason}]` : ''}`,
                ),
              );
            }
          } else if (data.type === 'BUG_REPORT_CAPTURE') {
            resolveWorkerRpc(data.requestId, data.capture);
          } else if (data.type === 'NAV_SNAPSHOT') {
            const snap: EngineNavSnapshot = { info: data.info, stats: data.stats };
            latestNavSnapshot = snap;
            if (data.requestId !== undefined) {
              resolveWorkerRpc(data.requestId, snap);
            } else {
              inspectorController?.notify();
            }
          } else if (data.type === 'AI_SNAPSHOT') {
            const snap: EngineAiSnapshot = {
              info: data.info,
              stats: data.stats,
              flightRecords: data.flightRecords,
            };
            latestAiSnapshot = snap;
            if (data.requestId !== undefined) {
              resolveWorkerRpc(data.requestId, snap);
            } else {
              inspectorController?.notify();
            }
          } else if (data.type === 'ASSET_STREAMING_PROBE') {
            resolveWorkerRpc(data.requestId, data.result);
          } else if (data.type === 'UI_STATE') {
            latestUiState.set(data.slots.subarray(0, GAME_UI_SLOTS));
            options.onUiState?.(latestUiState);
            inspectorController?.notify();
          } else if (data.type === 'UI_EVENT') {
            options.onUiEvent?.(data.kind, data.payload);
          } else if (data.type === 'ANIM_MARKER') {
            options.onAnimMarker?.(data.marker);
          } else if (data.type === 'UPLOAD_SOUNDS') {
            void uploadAudioRequests(data.requests)
              .then(() => {
                if (!disposed && !workerFailed && worker) {
                  const ack: WorkerIncomingMessage = {
                    type: 'SOUNDS_UPLOADED',
                    requestId: data.requestId,
                    ok: true,
                  };
                  worker.postMessage(ack);
                }
              })
              .catch((err) => {
                if (!disposed && !workerFailed && worker) {
                  const msgErr =
                    err instanceof Error ? err.message : String(err);
                  const ack: WorkerIncomingMessage = {
                    type: 'SOUNDS_UPLOADED',
                    requestId: data.requestId,
                    ok: false,
                    error: msgErr,
                  };
                  worker.postMessage(ack);
                }
              });
          } else if (data.type === 'VOICE_OCCLUSION') {
            resolveWorkerRpc(data.requestId, data.occlusion);
          } else if (data.type === 'ENTITY_POSES') {
            resolveWorkerRpc(data.requestId, [...data.poses]);
          } else if (data.type === 'WORLD_STATE_HASH') {
            resolveWorkerRpc(data.requestId, data.hash);
          } else if (data.type === 'GAME_RPC_RES') {
            if (data.ok) {
              resolveWorkerRpc(data.requestId, data.result);
            } else {
              rejectWorkerRpc(data.requestId, new Error(data.error ?? 'Game RPC failed'));
            }
          } else if (data.type === 'STEP_TICKS_DONE') {
            latestMetrics = data.metrics;
            resolveWorkerRpc(data.requestId, { tickCount: data.tickCount, metrics: data.metrics });
          } else if (data.type === 'INSPECT_SIM_RESULT') {
            resolveWorkerRpc(data.requestId, data.data);
          } else if (data.type === 'PROJECT_WORLD_AABB_RESULT') {
            resolveWorkerRpc(data.requestId, data.result);
          } else if (data.type === 'GPU_WORK_FLUSHED') {
            resolveWorkerRpc(data.requestId, undefined);
          } else if (data.type === 'VISUAL_DEBUG_MODE_RESULT') {
            resolveWorkerRpc(data.requestId, data.result);
          } else if (data.type === 'LOOK_STATE') {
            latestLook = data.config;
            if (data.requestId !== undefined) {
              resolveWorkerRpc(data.requestId, data.config);
            }
            inspectorController?.notify();
          } else if (data.type === 'BOOT_PROGRESS') {
            emitBootProgress(data.progress);
          } else if (data.type === 'DISPOSED') {
            workerDisposedResolve?.();
            workerDisposedResolve = null;
          } else if (data.type === 'ERROR') {
            const err = new Error(data.message);
            if (data.requestId !== undefined) {
              rejectWorkerRpc(data.requestId, err);
              return;
            }
            if (!bootSettled) {
              bootSettled = true;
              clearReadyTimer();
              rejectAllPendingMetrics(err);
              reject(err);
            } else {
              markWorkerFailed(err);
              reportRuntimeError(err);
            }
          }
        };
        worker.onerror = (ev) => {
          const err = new Error(ev.message || 'Engine Worker uncaught error');
          if (!bootSettled) {
            bootSettled = true;
            clearReadyTimer();
            rejectAllPendingMetrics(err);
            reject(err);
          } else {
            markWorkerFailed(err);
            reportRuntimeError(err);
          }
        };
        worker.onmessageerror = () => {
          const err = new Error('Engine Worker message deserialization failed (onmessageerror)');
          if (!bootSettled) {
            bootSettled = true;
            clearReadyTimer();
            rejectAllPendingMetrics(err);
            reject(err);
          } else {
            markWorkerFailed(err);
            reportRuntimeError(err);
          }
        };
      });

      const initMsg: WorkerIncomingMessage = {
        type: 'INIT',
        canvas: offscreen,
        width: initCssW,
        height: initCssH,
        pixelRatio: dpr,
        inputSab: inputTransport.buffer as SharedArrayBuffer,
        audioRingSab: audioTransport.sharedRingBuffer,
        simWasmBaseUrl: wasmBaseUrl,
        dim,
        audioSampleRateHz,
        forceSimd128,
        forceWebGL,
        quality,
        maxTextureVramBytes,
        ...(options.aiQuality ? { aiQuality: options.aiQuality } : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        ...(options.tour !== undefined ? { tour: options.tour } : {}),
        enablePostProcessing,
        enableHud,
        audioSuspended: isAudioContextSuspended(),
        ...(resolvedSceneUrl ? { sceneUrl: resolvedSceneUrl } : {}),
        ...(effectiveSceneGcolBytes ? { sceneGcolBytes: effectiveSceneGcolBytes } : {}),
        ...(effectiveSceneData !== undefined ? { sceneData: effectiveSceneData } : {}),
        ...(effectiveBundleEntries ? { sceneBundleEntries: effectiveBundleEntries } : {}),
        ...(options.useConfiguredInit ? { useConfiguredInit: true } : {}),
        ...(options.collisionDebug ? { collisionDebug: true } : {}),
        ...(options.navDebug ? { navDebug: true } : {}),
        ...(options.navDebugSlot !== undefined ? { navDebugSlot: options.navDebugSlot } : {}),
        ...(options.navDebugLayer !== undefined ? { navDebugLayer: options.navDebugLayer } : {}),
        ...(options.navDebugYOffset !== undefined
          ? { navDebugYOffset: options.navDebugYOffset }
          : {}),
        ...(options.debugDraw ? { debugDraw: true } : {}),
        ...(options.debugDrawMask !== undefined ? { debugDrawMask: options.debugDrawMask } : {}),
        ...(options.skipDefaultStaticArchitectureMesh
          ? { skipDefaultStaticArchitectureMesh: true }
          : {}),
        ...(options.enableIndirectCulling !== undefined
          ? { enableIndirectCulling: options.enableIndirectCulling }
          : {}),
        ...(options.indirectCullingMinInstances !== undefined
          ? { indirectCullingMinInstances: options.indirectCullingMinInstances }
          : {}),
        ...(visualProofMode !== undefined ? { visualProofMode } : {}),
        ...(options.visualProofOptions !== undefined
          ? { visualProofOptions: options.visualProofOptions }
          : {}),
        polish: resolvedPolish,
        lockCull: currentLockCull,
        ...(resolvedReplay !== undefined ? { replay: resolvedReplay } : {}),
        ...(options.deterministic !== undefined ? { deterministic: options.deterministic } : {}),
      };
      // Transfer exclusive SPSC SAB producer ownership to `engine.worker.ts` BEFORE posting `INIT`,
      // so Main Thread AudioContext resume/statechange can never race writes to SAB `head`.
      audioHost?.detachSabProducer();
      if (audioTransport instanceof audioHostMod.SabSpscAudioTransport) {
        audioTransport.detachProducer();
      }
      const initTransferSet = new Set<Transferable>([offscreen]);
      if (loadedBootBundle?.rawBuffer instanceof ArrayBuffer) {
        initTransferSet.add(loadedBootBundle.rawBuffer);
      }
      if (effectiveSceneGcolBytes?.buffer instanceof ArrayBuffer) {
        initTransferSet.add(effectiveSceneGcolBytes.buffer);
      }
      if (effectiveBundleEntries) {
        for (const bytes of Object.values(effectiveBundleEntries)) {
          if (bytes.buffer instanceof ArrayBuffer) {
            initTransferSet.add(bytes.buffer);
          }
        }
      }
      setVramCrashCanary(win, maxTextureVramBytes);
      worker.postMessage(initMsg, Array.from(initTransferSet));

      const ready = await readyPromise;
      armCanaryStabilityWatcher();
      if (!readyProgressEmitted) {
        emitBootProgress({
          phase: 'ready',
          phaseCode: 6,
          progressBps: 10_000,
          label: 'Ready',
          curtainDropped: true,
        });
      }
      loadingCurtain?.markReady();
      negotiatedBackend = ready.backend;
      negotiatedSimd = ready.simdTier;
    } else {
      // Lazy-load `EngineRuntimeCore` (and Three.js WebGPU renderer) + optional `gameHostFactory`
      // ONLY on the Mode B Main-Thread path so Mode A keeps the Main Thread entry lightweight.
      const [{ EngineRuntimeCore }, resolvedGameHost] = await Promise.all([
        import('./runtime-core'),
        options.gameHost
          ? Promise.resolve(options.gameHost)
          : options.gameHostFactory
            ? Promise.resolve(options.gameHostFactory())
            : Promise.resolve(undefined),
      ]);
      mainThreadCore = new EngineRuntimeCore({
        canvas,
        width: initCssW,
        height: initCssH,
        pixelRatio: dpr,
        inputTransport,
        audioTransport,
        hostMode: 'main-fallback',
        dim,
        audioSampleRateHz,
        simWasmBaseUrl: wasmBaseUrl,
        forceSimd128,
        forceWebGL,
        quality,
        maxTextureVramBytes,
        aiQuality: options.aiQuality,
        seed: options.seed,
        tour: options.tour,
        enablePostProcessing,
        enableHud,
        audioSuspended: isAudioContextSuspended(),
        sceneUrl: resolvedSceneUrl,
        sceneGcolBytes: effectiveSceneGcolBytes,
        sceneData: effectiveSceneData,
        sceneBundleEntries: effectiveBundleEntries,
        useConfiguredInit: options.useConfiguredInit,
        collisionDebug: options.collisionDebug,
        navDebug: options.navDebug,
        navDebugSlot: options.navDebugSlot,
        navDebugLayer: options.navDebugLayer,
        navDebugYOffset: options.navDebugYOffset,
        debugDraw: options.debugDraw,
        debugDrawMask: options.debugDrawMask,
        skipDefaultStaticArchitectureMesh: options.skipDefaultStaticArchitectureMesh,
        enableIndirectCulling: options.enableIndirectCulling,
        indirectCullingMinInstances: options.indirectCullingMinInstances,
        ...(visualProofMode !== undefined ? { visualProofMode } : {}),
        ...(options.visualProofOptions !== undefined
          ? { visualProofOptions: options.visualProofOptions }
          : {}),
        polish: resolvedPolish,
        lockCull: currentLockCull,
        ...(resolvedReplay !== undefined ? { replay: resolvedReplay } : {}),
        ...(options.deterministic !== undefined ? { deterministic: options.deterministic } : {}),
        onBootProgress: emitBootProgress,
        probe: probeEnabled,
        gameHost: resolvedGameHost,
        uploadSounds: uploadAudioRequests,
        onUiStateSnapshot: (slots) => {
          latestUiState.set(slots.subarray(0, GAME_UI_SLOTS));
          options.onUiState?.(latestUiState);
        },
        onBeforeFrame: () => {
          gamepadPoller.poll(uiOverlay.isPaused(), windowFocused);
          checkCanaryMainThreadFrame();
        },
        onDeviceLost: (event) => {
          rearmVramCanary();
          if (!event.recovered) {
            void maybeShowFatalErrorBanner(
              new Error(
                `GPU device lost (${event.api}): ${event.message}${event.reason ? ` [reason: ${event.reason}]` : ''}`,
              ),
            );
          }
        },
        onRuntimeError: reportRuntimeError,
      });
      setVramCrashCanary(win, maxTextureVramBytes);
      negotiatedBackend = await mainThreadCore.init();
      armCanaryStabilityWatcher();
      loadingCurtain?.markReady();
      negotiatedSimd = mainThreadCore.simdTier;
      latestLook = mainThreadCore.getLook();
      const meta = mainThreadCore.getManifestMeta();
      if (meta !== undefined) {
        resolvedManifestMeta = meta;
        options.onManifestMeta?.(meta);
      }
      mainThreadCore.startLoop();
    }
  } catch (bootErr) {
    const errMsg = bootErr instanceof Error ? bootErr.message : String(bootErr);
    if (!/oom|out of memory|allocation/i.test(errMsg)) {
      clearVramCrashCanary(win);
    }
    loadingCurtain?.dispose();
    loadingCurtain = null;
    win.removeEventListener('blur', onWindowBlur);
    win.removeEventListener('focus', onWindowFocus);
    detachAudioStateListener();
    pointerKeyboard.detach();
    touchControls.dispose();
    touchController.detachSurface();
    await webHidDualSense.disconnect();
    uiOverlay.dispose();
    if (worker) {
      worker.terminate();
      worker = null;
    }
    if (mainThreadCore) {
      await mainThreadCore.dispose().catch(() => {});
      mainThreadCore = null;
    }
    if (silentAudioFallback) {
      silentAudioFallback.close();
      silentAudioFallback = null;
    }
    if (audioHost) {
      await audioHost.close().catch(() => {});
      audioHost = null;
    }
    throw bootErr;
  }

  // Replay initial UI mixer slider bus gains (including Master) & any user adjustments made during boot
  const initialSliderGains = new Map<number, number>();
  for (const slider of uiMount.querySelectorAll<HTMLInputElement>('input[data-bus-id]')) {
    const busId = Number(slider.getAttribute('data-bus-id'));
    const pct = Number(slider.value);
    if (Number.isInteger(busId) && Number.isFinite(pct)) {
      initialSliderGains.set(busId, Math.max(0, Math.min(1, pct / 100)));
    }
  }
  for (const [busId, gain] of pendingBusGains) {
    initialSliderGains.set(busId, gain);
  }
  pendingBusGains.clear();
  for (const [busId, gain] of initialSliderGains) {
    setEngineBusGain(busId, gain);
  }
  if (pendingHudEnabled !== null) {
    const bufferedHud = pendingHudEnabled;
    pendingHudEnabled = null;
    setEngineHudEnabled(bufferedHud);
  }
  if (uiOverlay.isPaused()) {
    setEnginePaused(true);
  }

  uiOverlay.updatePlatformStatus({
    graphicsBackend: negotiatedBackend,
    threadingMode:
      hostMode === 'worker-sab' ? 'mode-a-worker-sab' : 'mode-b-mainthread-fallback',
    simdTier: negotiatedSimd,
    webHidAvailable: webHidDualSense.isSupported(),
    webHidConnected: webHidDualSense.isConnected(),
  });

  // 5. HiDPI ResizeObserver (Chromium/Firefox `devicePixelContentBoxSize` + Safari DPR fallback)
  //    + `matchMedia` DPR change listener for cross-monitor window moves.
  // NOTE: Never touch `canvas.width` on Main Thread after `transferControlToOffscreen()`!
  let lastCssW = initCssW;
  let lastCssH = initCssH;
  let lastDpr = dpr;
  let resizeObserver: ResizeObserver | null = null;

  const dispatchViewportResize = (
    cssW: number,
    cssH: number,
    nextDpr: number,
    exactFractionalCss = false,
  ): void => {
    const safeW = exactFractionalCss ? Math.max(1, cssW) : Math.max(1, Math.round(cssW));
    const safeH = exactFractionalCss ? Math.max(1, cssH) : Math.max(1, Math.round(cssH));
    if (
      Math.abs(safeW - lastCssW) < 1e-4 &&
      Math.abs(safeH - lastCssH) < 1e-4 &&
      nextDpr === lastDpr
    ) {
      return;
    }
    lastCssW = safeW;
    lastCssH = safeH;
    lastDpr = nextDpr;

    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = {
        type: 'RESIZE',
        width: safeW,
        height: safeH,
        pixelRatio: nextDpr,
      };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.resize(safeW, safeH, nextDpr);
    }
  };

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const rawDpr = win.devicePixelRatio || 1;
      const curDpr = Math.min(2, rawDpr);
      let cssW = lastCssW;
      let cssH = lastCssH;
      let exactFractional = false;

      const deviceBox = Array.isArray(entry.devicePixelContentBoxSize)
        ? entry.devicePixelContentBoxSize[0]
        : undefined;
      const contentBox = Array.isArray(entry.contentBoxSize)
        ? entry.contentBoxSize[0]
        : (entry.contentBoxSize as unknown as ResizeObserverSize | undefined);

      if (deviceBox && deviceBox.inlineSize > 0 && deviceBox.blockSize > 0) {
        // Preserve exact physical pixel counts at 125%/150% fractional Windows DPR without double-rounding blur
        cssW = (deviceBox.inlineSize + 1e-4) / rawDpr;
        cssH = (deviceBox.blockSize + 1e-4) / rawDpr;
        exactFractional = true;
      } else if (contentBox && contentBox.inlineSize > 0 && contentBox.blockSize > 0) {
        cssW = contentBox.inlineSize;
        cssH = contentBox.blockSize;
      } else if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
        cssW = entry.contentRect.width;
        cssH = entry.contentRect.height;
      }

      dispatchViewportResize(cssW, cssH, curDpr, exactFractional);
    });
    try {
      resizeObserver.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      resizeObserver.observe(canvas);
    }
  }

  let cleanupDprWatch: (() => void) | null = null;
  const watchDevicePixelRatio = (): void => {
    cleanupDprWatch?.();
    cleanupDprWatch = null;
    if (typeof win.matchMedia !== 'function') return;
    const mql = win.matchMedia(`(resolution: ${win.devicePixelRatio || 1}dppx)`);
    const onDprChange = (): void => {
      const curDpr = Math.min(2, win.devicePixelRatio || 1);
      const nextRect = canvas.getBoundingClientRect();
      dispatchViewportResize(
        nextRect.width || lastCssW,
        nextRect.height || lastCssH,
        curDpr,
      );
      watchDevicePixelRatio();
    };
    mql.addEventListener('change', onDprChange, { once: true });
    cleanupDprWatch = () => mql.removeEventListener('change', onDprChange);
  };
  watchDevicePixelRatio();

  // 6. Main-Thread Gamepad Poll Loop:
  //    - Active in Mode A whenever `!document.hidden` & worker healthy (passes `uiOverlay.isPaused()` so Start unpauses!)
  //    - Active in Mode B ONLY while paused & `!document.hidden` (active Mode B polls in `onBeforeFrame`)
  //    - Suspended completely while `document.hidden` or after worker crash/dispose (zero background rAF spin!)
  let gamepadRafId = 0;

  const shouldRunStandaloneGamepadLoop = (): boolean =>
    !disposed && !workerFailed && !win.document.hidden && (useModeA || uiOverlay.isPaused());

  const pollGamepadLoop = (): void => {
    gamepadRafId = 0;
    if (!shouldRunStandaloneGamepadLoop()) return;
    gamepadPoller.poll(uiOverlay.isPaused(), windowFocused);
    if (shouldRunStandaloneGamepadLoop()) {
      gamepadRafId = win.requestAnimationFrame(pollGamepadLoop);
    }
  };

  syncGamepadLoopState = (): void => {
    if (shouldRunStandaloneGamepadLoop()) {
      if (!gamepadRafId) {
        gamepadRafId = win.requestAnimationFrame(pollGamepadLoop);
      }
    } else if (gamepadRafId) {
      win.cancelAnimationFrame(gamepadRafId);
      gamepadRafId = 0;
    }
  };
  syncGamepadLoopState();

  // 5b. Tab visibility lifecycle: suspend audio, gamepad loop, & worker/core dt accumulator on hide/show
  const onVisibilityChange = (): void => {
    const hidden = Boolean(win.document.hidden);
    windowFocused = !hidden && hasDocFocus();
    if (hidden) {
      gamepadPoller.poll(uiOverlay.isPaused(), false);
      suspendAudioSafe();
    } else if (!uiOverlay.isPaused()) {
      resumeAudioSafe();
    }
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'VISIBILITY', hidden };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setVisibilityHidden(hidden);
    }
    syncGamepadLoopState();
  };
  win.document.addEventListener('visibilitychange', onVisibilityChange);
  // Propagate initial background-tab state immediately at boot instead of waiting for first toggle
  if (win.document.hidden) {
    onVisibilityChange();
  }

  // 7. Canvas User Activation -> Raw Pointer Lock + AudioContext Resume
  const onCanvasClick = (): void => {
    if (uiOverlay.isPaused()) return;
    resumeAudioSafe();
    if (autoLockOnCanvasClick) {
      if (win.document.pointerLockElement !== canvas) {
        void pointerKeyboard.requestRawPointerLock(canvas);
      }
    }
  };
  canvas.addEventListener('click', onCanvasClick);

  const workerFeaturesFallback = new Map();
  const gameApi: EngineGameBridgeApi = mainThreadCore
    ? mainThreadCore.getGameBridgeApi()
    : {
        sim: null,
        abiVersion: GERRY_ABI_VERSION,
        features: workerFeaturesFallback,
        readUiState: (out = new Float32Array(GAME_UI_SLOTS)) => {
          out.set(latestUiState.subarray(0, out.length));
          return out;
        },
        readSliceState: () => null,
        readAiInfo: () => latestAiSnapshot.info,
        readAiStats: () => latestAiSnapshot.stats,
        readFlightRecords: (out = []) => {
          out.length = 0;
          for (let i = 0; i < latestAiSnapshot.flightRecords.length; i++) {
            out.push(latestAiSnapshot.flightRecords[i]!);
          }
          return out;
        },
      };

  const aiApi: EngineAiBridgeApi = mainThreadCore
    ? mainThreadCore.getAiApi()
    : {
        readInfo: () => latestAiSnapshot.info,
        readStats: () => latestAiSnapshot.stats,
        readFlightRecords: (out = []) => {
          out.length = 0;
          for (let i = 0; i < latestAiSnapshot.flightRecords.length; i++) {
            out.push(latestAiSnapshot.flightRecords[i]!);
          }
          return out;
        },
      };

  const postNavMsg = (msg: Extract<WorkerIncomingMessage, { type: 'NAV_COMMAND' }>): void => {
    if (worker && !workerFailed) {
      worker.postMessage(msg);
    }
  };

  let nextNavStampSeq = 1;
  const allocateModeAStampId = (): number => {
    const seq = nextNavStampSeq;
    nextNavStampSeq = nextNavStampSeq >= 0x3fff_ffff ? 1 : nextNavStampSeq + 1;
    return (0x8000_0000 | seq) >>> 0;
  };

  const navApi: EngineNavApi = mainThreadCore
    ? mainThreadCore.getNavApi()
    : {
        configure: (originX, originZ, cellM, w, h) => {
          postNavMsg({
            type: 'NAV_COMMAND',
            op: 'configure',
            originX,
            originZ,
            cellM,
            w,
            h,
            args: [originX, originZ, cellM, w, h],
          });
          return 0;
        },
        setGoal: (x, z, slot = 0, flags = 0) => {
          postNavMsg({
            type: 'NAV_COMMAND',
            op: 'setGoal',
            x,
            z,
            slot,
            flags,
            args: [slot, x, z, flags],
          });
          return 0;
        },
        addGoal: (slot, x, z) => {
          postNavMsg({
            type: 'NAV_COMMAND',
            op: 'addGoal',
            slot,
            x,
            z,
            args: [slot, x, z],
          });
          return 0;
        },
        releaseGoal: (slot) =>
          postNavMsg({
            type: 'NAV_COMMAND',
            op: 'releaseGoal',
            slot,
            args: [slot],
          }),
        stampCircle: (cx, cz, r, cost, id): number => {
          const stampId = id !== undefined ? id >>> 0 : allocateModeAStampId();
          postNavMsg({
            type: 'NAV_COMMAND',
            op: 'stampCircle',
            id: stampId,
            cx,
            cz,
            r,
            cost,
            args: [stampId, cx, cz, r, cost],
          });
          return stampId;
        },
        unstamp: (id) =>
          postNavMsg({
            type: 'NAV_COMMAND',
            op: 'unstamp',
            id,
            args: [id],
          }),
        setAvoidance: (enabled, nearRadius = 38, maxAgents = 4096) =>
          postNavMsg({
            type: 'NAV_COMMAND',
            op: 'setAvoidance',
            enabled,
            nearRadius,
            maxAgents,
            args: [nearRadius, enabled ? maxAgents : 0, enabled ? 1 : 0],
          }),
        readInfo: () => latestNavSnapshot.info,
        readStats: () => latestNavSnapshot.stats,
      };

  const postWorkerRpc = <T>(
    buildMsg: (requestId: number) => WorkerIncomingMessage,
    timeoutMs = 10_000,
    transferables?: Transferable[],
  ): Promise<T> => {
    if (workerFailed) {
      return Promise.reject(workerFailureError ?? new Error('Engine worker crashed'));
    }
    if (!worker || disposed) {
      return Promise.reject(new Error('Engine runtime has been disposed'));
    }
    const safeMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000;
    const requestId = nextMetricsReqId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWorkerRpcs.delete(requestId);
        reject(new Error(`Timed out waiting for worker RPC (requestId=${requestId})`));
      }, safeMs);
      pendingWorkerRpcs.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      const msg = buildMsg(requestId);
      if (transferables && transferables.length > 0) {
        worker!.postMessage(msg, transferables);
      } else {
        worker!.postMessage(msg);
      }
    });
  };

  const requestMetricsFn = (timeoutMs = 30_000): Promise<EngineRuntimeMetrics> =>
    mainThreadCore
      ? Promise.resolve(mainThreadCore.getMetricsSnapshot()).then((m) => {
          evaluateCanaryMetrics(m);
          return m;
        })
      : postWorkerRpc<EngineRuntimeMetrics>(
          (requestId) => ({ type: 'REQUEST_METRICS', requestId }),
          timeoutMs,
        );

  // W2-2: Keep ge_vram_canary armed across the first 60 steady frames, clearing only after
  // 60+ frames complete cleanly and re-arming if deviceLost or OOM happens (0 setInterval timers).
  const stopCanaryWatcher = (): void => {
    if (canaryRafId !== null) {
      try {
        win.cancelAnimationFrame?.(canaryRafId);
      } catch {
        // Ignore non-DOM timer cleanup failures
      }
      canaryRafId = null;
    }
  };

  function evaluateCanaryMetrics(m: EngineRuntimeMetrics): void {
    if (canaryCleared || canaryBaselineFrame === null || disposed) return;
    if ((m.frameIndex | 0) - canaryBaselineFrame >= CANARY_STEADY_FRAMES) {
      canaryCleared = true;
      clearVramCrashCanary(win);
      stopCanaryWatcher();
    }
  }

  function checkCanaryMainThreadFrame(): void {
    if (canaryCleared || canaryBaselineFrame === null || disposed || !mainThreadCore) return;
    canaryMainFrameCount += 1;
    if (canaryMainFrameCount < CANARY_STEADY_FRAMES) return;
    if (canaryMainFrameCount === CANARY_STEADY_FRAMES || canaryMainFrameCount % 15 === 0) {
      evaluateCanaryMetrics(mainThreadCore.getMetricsSnapshot());
    }
  }

  function scheduleCanaryRafTick(): void {
    if (
      canaryRafId !== null ||
      canaryCleared ||
      disposed ||
      mainThreadCore ||
      typeof win.requestAnimationFrame !== 'function'
    ) {
      return;
    }
    const tick = (): void => {
      canaryRafId = null;
      if (disposed || canaryCleared || mainThreadCore) return;
      if (!win.document?.hidden) {
        canaryRafFrameCount += 1;
        if (canaryRafFrameCount >= CANARY_STEADY_FRAMES) {
          canaryRafFrameCount = 0;
          if (worker && !workerFailed) {
            void requestMetricsFn(1000).catch(() => {});
          }
        }
      }
      if (!disposed && !canaryCleared && typeof win.requestAnimationFrame === 'function') {
        canaryRafId = win.requestAnimationFrame(tick);
      }
    };
    canaryRafId = win.requestAnimationFrame(tick);
  }

  function armCanaryStabilityWatcher(): void {
    canaryCleared = false;
    canaryBaselineFrame = latestMetrics?.frameIndex ?? 0;
    canaryRafFrameCount = 0;
    canaryMainFrameCount = 0;
    if (latestMetrics) {
      evaluateCanaryMetrics(latestMetrics);
    }
    if (!canaryCleared && !disposed) {
      scheduleCanaryRafTick();
    }
  }

  function rearmVramCanary(): void {
    if (disposed) return;
    setVramCrashCanary(win, maxTextureVramBytes);
    armCanaryStabilityWatcher();
  }

  const exportBugReportFn = async (): Promise<GerryBugReportV1> => {
    const capture = mainThreadCore
      ? mainThreadCore.captureBugReportData()
      : await postWorkerRpc<BugReportRuntimeCapture>(
          (requestId) => ({ type: 'EXPORT_BUG_REPORT', requestId }),
          10_000,
        );
    const { buildBugReportV1 } = await import('./bugreport');
    return buildBugReportV1({
      capture,
      crossOriginIsolated: isIsolated,
      userAgent: win.navigator?.userAgent ?? '',
      viewport: {
        width: lastCssW,
        height: lastCssH,
        pixelRatio: lastDpr,
      },
      ...(audioHost ? { dspAbiVersion: DSP_ABI_VERSION } : {}),
      cspViolations: cspViolationsLog,
    });
  };

  const exportAndDownloadBugReportFn = async (): Promise<GerryBugReportV1 | null> => {
    try {
      const report = await exportBugReportFn();
      const doc = win.document;
      if (
        doc &&
        typeof Blob === 'function' &&
        typeof URL?.createObjectURL === 'function' &&
        typeof URL?.revokeObjectURL === 'function'
      ) {
        const json = `${JSON.stringify(report, null, 2)}\n`;
        const blob = new Blob([json], { type: 'application/json' });
        const href = URL.createObjectURL(blob);
        try {
          const anchor = doc.createElement('a');
          anchor.href = href;
          anchor.download = `gerry-bugreport-${report.createdAt.replace(/[:.]/g, '-')}.json`;
          doc.body?.appendChild(anchor);
          anchor.click();
          anchor.remove();
        } finally {
          URL.revokeObjectURL(href);
        }
      }
      return report;
    } catch (exportErr) {
      console.error('[Gerry Engine] Failed to export bug report:', exportErr);
      return null;
    }
  };

  async function maybeShowFatalErrorBanner(err: Error): Promise<void> {
    if (disposed || errorBannerShown) return;
    const msg = err.message || String(err);
    const isFatalGpuOrAbi =
      /device lost|destroyed|out of memory|oom|webglcontextlost|abi (version )?mismatch|ge_abi_mismatch/i.test(
        msg,
      );
    if (!isFatalGpuOrAbi) return;
    errorBannerShown = true;
    try {
      const { showRuntimeErrorBanner } = await import('@gerry-engine/ui-layer/error-banner');
      if (disposed) return;
      showRuntimeErrorBanner({
        mountNode: uiMount,
        title: 'Graphics / Runtime Error',
        code: (err as { code?: string }).code,
        message: msg,
        onExportBugReport: () => {
          void exportAndDownloadBugReportFn();
        },
        onReload: () => win.location?.reload?.(),
      });
    } catch {
      // Ignore if DOM or lazy error-banner chunk fails to mount
    }
  }

  onRuntimeFaultTelemetry = (err: Error): void => {
    const msg = err.message || String(err);
    if (/out of memory|oom|device lost|webglcontextlost/i.test(msg)) {
      rearmVramCanary();
    }
    void maybeShowFatalErrorBanner(err);
  };

  const requestNavSnapshotFn = (timeoutMs = 20_000): Promise<EngineNavSnapshot> =>
    mainThreadCore
      ? Promise.resolve(mainThreadCore.getNavSnapshot())
      : postWorkerRpc<EngineNavSnapshot>(
          (requestId) => ({ type: 'REQUEST_NAV_SNAPSHOT', requestId }),
          timeoutMs,
        );

  const requestAiSnapshotFn = (timeoutMs = 20_000): Promise<EngineAiSnapshot> =>
    mainThreadCore
      ? Promise.resolve(mainThreadCore.getAiSnapshot())
      : postWorkerRpc<EngineAiSnapshot>(
          (requestId) => ({ type: 'REQUEST_AI_SNAPSHOT', requestId }),
          timeoutMs,
        );

  const projectWorldAabbFn = (
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ): Promise<ProjectWorldAabbResult> =>
    mainThreadCore
      ? Promise.resolve(mainThreadCore.projectWorldAabb(min, max))
      : postWorkerRpc<ProjectWorldAabbResult>((requestId) => ({
          type: 'PROJECT_WORLD_AABB',
          requestId,
          min,
          max,
        }));

  const executeInspectQueryFn = <T>(
    query: InspectSimQuery,
    timeoutMs = 30_000,
  ): Promise<T> =>
    mainThreadCore
      ? Promise.resolve(mainThreadCore.executeInspectQuery(query) as T)
      : postWorkerRpc<T>(
          (requestId) => ({
            type: 'INSPECT_SIM_QUERY',
            requestId,
            query,
          }),
          timeoutMs,
        );

  const emptyMetricsFallback = (): EngineRuntimeMetrics => ({
    fps: 0,
    frameTimeMs: 0,
    simStepMs: 0,
    gpuEncodeMs: 0,
    inputDrainUs: 0,
    gameplayUs: 0,
    simStepUs: 0,
    audioFlushUs: 0,
    gpuSyncUs: 0,
    gpuEncodeUs: 0,
    p50SimStepMs: 0,
    p95SimStepMs: 0,
    oddTickSampleCount: 0,
    evenInterpSampleCount: 0,
    p95EvenInterpMs: 0,
    frameIndex: 0,
    simTickCount: 0,
    totalEntities: 0,
    visibleInstances: 0,
    activeBuckets: 0,
    awakeBodies: 0,
    frameArenaUsedBytes: 0,
    simHeapUsedBytes: 0,
    lastAcousticRaysCast: 0,
    lastVoiceOcclusion: 0,
    wasmMemoryBytes: 0,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 0,
    audioQuantumUs: 0,
    audioUnderruns: 0,
    uploadBytesPerFrame: 0,
    vramTexturesBytes: 0,
    cameraPosition: [0, 0, 0],
    cameraQuat: [0, 0, 0, 1],
    backend: negotiatedBackend,
    simdTier: negotiatedSimd,
    hostMode,
    paused: uiOverlay.isPaused(),
  });

  const probeObj = {
    voiceOcclusion(voiceId: number): number | Promise<number> {
      return mainThreadCore
        ? mainThreadCore.readVoiceOcclusion(voiceId)
        : postWorkerRpc<number>((requestId) => ({
            type: 'PROBE_VOICE_OCCLUSION',
            requestId,
            voiceId: voiceId >>> 0,
          }));
    },
    entityPoses(
      entityIds: readonly number[],
    ): EngineEntityPoseRecord[] | Promise<EngineEntityPoseRecord[]> {
      return mainThreadCore
        ? mainThreadCore.readEntityPoses(entityIds)
        : postWorkerRpc<EngineEntityPoseRecord[]>((requestId) => ({
            type: 'PROBE_ENTITY_POSES',
            requestId,
            entityIds: [...entityIds],
          }));
    },
    async refresh(): Promise<EngineStateProbeSnapshot> {
      const [metrics, aiSnapshot, navSnapshot] = await Promise.all([
        requestMetricsFn(),
        requestAiSnapshotFn(),
        requestNavSnapshotFn(),
      ]);
      const uiState = new Float32Array(GAME_UI_SLOTS);
      if (mainThreadCore) {
        mainThreadCore.readUiStateInto(uiState);
      } else {
        uiState.set(latestUiState.subarray(0, GAME_UI_SLOTS));
      }
      return { metrics, aiSnapshot, navSnapshot, uiState };
    },
    queryPhysics(req: InspectPhysicsQueryRequest): Promise<InspectPhysicsQueryResult> {
      return executeInspectQueryFn({ type: 'physics', request: req });
    },
    navQuery(
      from: readonly [number, number] | readonly [number, number, number],
      to: readonly [number, number] | readonly [number, number, number],
      slot?: number,
    ): Promise<InspectNavQueryResult> {
      return executeInspectQueryFn({
        type: 'nav',
        from,
        to,
        ...(slot !== undefined ? { slot } : {}),
      });
    },
    charState(entity: number): Promise<InspectCharStateResult> {
      return executeInspectQueryFn({ type: 'charState', entity });
    },
    readDebugDraw(): Promise<InspectDebugDrawResult> {
      return executeInspectQueryFn({ type: 'debugDraw' });
    },
    readRecentEvents(): Promise<InspectEventsResult> {
      return executeInspectQueryFn({ type: 'events' });
    },
    projectWorldAabb(
      min: readonly [number, number, number],
      max: readonly [number, number, number],
    ): Promise<ProjectWorldAabbResult> {
      return projectWorldAabbFn(min, max);
    },
  } as Record<string, unknown>;

  Object.defineProperties(probeObj, {
    metrics: {
      enumerable: true,
      get: (): EngineRuntimeMetrics =>
        mainThreadCore
          ? mainThreadCore.getMetricsSnapshot()
          : latestMetrics ?? emptyMetricsFallback(),
    },
    aiSnapshot: {
      enumerable: true,
      get: (): EngineAiSnapshot =>
        mainThreadCore ? mainThreadCore.getAiSnapshot() : latestAiSnapshot,
    },
    navSnapshot: {
      enumerable: true,
      get: (): EngineNavSnapshot =>
        mainThreadCore ? mainThreadCore.getNavSnapshot() : latestNavSnapshot,
    },
    uiState: {
      enumerable: true,
      get: (): Float32Array => {
        if (mainThreadCore) {
          return mainThreadCore.readUiStateInto();
        }
        return new Float32Array(latestUiState);
      },
    },
  });
  const stateProbe = Object.freeze(probeObj) as unknown as EngineStateProbe;
  const winProbeHost = win as unknown as {
    __GERRY_STATE_PROBE__?: EngineStateProbe;
  };
  let installedWindowProbe = false;
  if (probeEnabled) {
    winProbeHost.__GERRY_STATE_PROBE__ = stateProbe;
    installedWindowProbe = true;
  }

  const setPausedFn = (paused: boolean): void => {
    if (paused) {
      uiOverlay.pause();
    } else {
      uiOverlay.resume();
    }
  };

  const setCollisionDebugFn = (enabled: boolean): void => {
    overlaysSuppressed = false;
    currentCollisionDebug = enabled;
    postWorkerMsg({ type: 'SET_COLLISION_DEBUG', enabled }) ||
      mainThreadCore?.setCollisionDebug(enabled);
    inspectorController?.notify();
  };

  const setNavDebugFn = (config: boolean | NavDebugLayerOptions): void => {
    overlaysSuppressed = false;
    currentNavDebug = typeof config === 'boolean' ? config : { ...config };
    if (
      !postWorkerMsg(
        typeof config === 'boolean'
          ? { type: 'SET_NAV_DEBUG', enabled: config }
          : {
              type: 'SET_NAV_DEBUG',
              enabled: config.enabled ?? true,
              ...(config.slot !== undefined ? { slot: config.slot } : {}),
              ...(config.layer !== undefined ? { layer: config.layer } : {}),
              ...(config.yOffset !== undefined ? { yOffset: config.yOffset } : {}),
            },
      )
    ) {
      mainThreadCore?.setNavDebug(config);
    }
    inspectorController?.notify();
  };

  const setDebugDrawFn = (enabled: boolean, categoryMask?: number): void => {
    overlaysSuppressed = false;
    currentDebugDraw = {
      enabled,
      ...(categoryMask !== undefined
        ? { categoryMask }
        : currentDebugDraw.categoryMask !== undefined
          ? { categoryMask: currentDebugDraw.categoryMask }
          : {}),
    };
    postWorkerMsg({
      type: 'SET_DEBUG_DRAW',
      enabled,
      ...(categoryMask !== undefined ? { categoryMask } : {}),
    }) || mainThreadCore?.setDebugDraw(enabled, categoryMask);
    inspectorController?.notify();
  };

  const setAutoLockOnCanvasClickFn = (enabled: boolean): void => {
    autoLockOnCanvasClick = Boolean(enabled);
    if (!autoLockOnCanvasClick && pointerKeyboard.isPointerLocked()) {
      try {
        (win.document as unknown as { exitPointerLock?: () => void }).exitPointerLock?.();
      } catch {
        // Ignore environments without Document.exitPointerLock
      }
    }
  };

  const getLookFn = (): LookDevConfig => {
    if (mainThreadCore) {
      latestLook = mainThreadCore.getLook();
    }
    return latestLook;
  };

  const setLookFn = (patch: LookDevPatch | LookPresetName): LookDevConfig => {
    const patchObj: LookDevPatch = typeof patch === 'string' ? { preset: patch } : patch;
    latestLook = resolveLookDev(patchObj, getLookFn());
    if (worker && !workerFailed) {
      postWorkerMsg({ type: 'SET_LOOK', patch: patchObj });
    } else if (mainThreadCore) {
      void mainThreadCore
        .setLook(patchObj)
        .then((cfg) => {
          latestLook = cfg;
          inspectorController?.notify();
        })
        .catch((err) => {
          reportRuntimeError(err instanceof Error ? err : new Error(String(err)));
        });
    }
    inspectorController?.notify();
    return latestLook;
  };

  const applyLookPresetFn = (preset: LookPresetName): LookDevConfig =>
    setLookFn({ preset });

  const setGtaoEnabledFn = (enabled: boolean): void => {
    const nextEnabled = Boolean(enabled);
    latestLook = resolveLookDev({ post: { gtao: { enabled: nextEnabled } } }, getLookFn());
    if (worker && !workerFailed) {
      postWorkerMsg({ type: 'SET_GTAO_ENABLED', enabled: nextEnabled });
    } else if (mainThreadCore) {
      void mainThreadCore
        .setGtaoEnabled(nextEnabled)
        .then(() => {
          if (mainThreadCore) {
            latestLook = mainThreadCore.getLook();
          }
          inspectorController?.notify();
        })
        .catch((err) => {
          reportRuntimeError(err instanceof Error ? err : new Error(String(err)));
        });
    }
    inspectorController?.notify();
  };

  const setDynamicLightsFn = (lights: readonly DynamicLightDesc[]): void => {
    postWorkerMsg({ type: 'SET_DYNAMIC_LIGHTS', lights }) ||
      mainThreadCore?.setDynamicLights(lights);
  };

  const setProjectedDecalsFn = (decals: readonly ProjectedDecalDesc[]): void => {
    postWorkerMsg({ type: 'SET_PROJECTED_DECALS', decals }) ||
      mainThreadCore?.setProjectedDecals(decals);
  };

  const readWorldStateHashFn = (timeoutMs = 20_000): string | Promise<string> =>
    mainThreadCore
      ? mainThreadCore.readWorldStateHash()
      : postWorkerRpc<string>(
          (requestId) => ({ type: 'REQUEST_WORLD_STATE_HASH', requestId }),
          timeoutMs,
        );

  const sendGameCommandFn = (name: string, payload?: unknown): void => {
    postWorkerMsg({ type: 'GAME_CMD', name, payload }) ||
      mainThreadCore?.enqueueGameCommand(name, payload);
  };

  const callGameRpcFn = <T = unknown>(
    name: string,
    payload?: unknown,
    timeoutMs?: number,
  ): Promise<T> =>
    mainThreadCore
      ? (mainThreadCore.handleGameRpc(name, payload) as Promise<T>)
      : postWorkerRpc<T>(
          (requestId) => ({ type: 'GAME_RPC_REQ', requestId, name, payload }),
          timeoutMs,
        );

  const stepTicksFn = (ticks: number): Promise<StepTicksResult> => {
    if (!uiOverlay.isPaused()) {
      uiOverlay.pause();
    }
    return mainThreadCore
      ? mainThreadCore.stepTicks(ticks)
      : postWorkerRpc<StepTicksResult>(
          (requestId) => ({ type: 'STEP_TICKS', requestId, ticks }),
          30_000,
        );
  };

  const injectInputFn = (frame: InspectorInputInjection | null): void => {
    postWorkerMsg({ type: 'INJECT_INPUT', frame }) || mainThreadCore?.injectInput(frame);
  };

  const setCameraPoseFn = (
    pos: readonly [number, number, number] | null,
    targetOrQuat?:
      | readonly [number, number, number]
      | readonly [number, number, number, number],
  ): void => {
    postWorkerMsg({
      type: 'SET_CAMERA_POSE',
      pos,
      ...(targetOrQuat !== undefined ? { targetOrQuat } : {}),
    }) || mainThreadCore?.setCameraPoseOverride(pos, targetOrQuat);
  };

  const setOverlaysVisibleFn = (opts: RendererOverlaysVisibility): void => {
    if (opts.hud !== undefined) currentHudEnabled = opts.hud;
    if (opts.debug === false) {
      overlaysSuppressed = true;
    } else if (opts.debug === true) {
      overlaysSuppressed = false;
    }
    postWorkerMsg({
      type: 'SET_OVERLAYS_VISIBLE',
      ...(opts.hud !== undefined ? { hud: opts.hud } : {}),
      ...(opts.debug !== undefined ? { debug: opts.debug } : {}),
    }) || mainThreadCore?.setOverlaysVisible(opts);
    inspectorController?.notify();
  };

  const resumeAudioFn = async (): Promise<void> => {
    if (disposed) return;
    await audioHost?.resume();
    syncAudioSuspendedToRuntime();
  };

  const readAudioTelemetryFn = async (
    voiceId = 0,
  ): Promise<EngineInspectorAudioTelemetry> => {
    const telemetry = audioHost ? audioHost.readTelemetry() : null;
    const contextState = audioHost?.context?.state ?? 'unavailable';
    const slabStats = audioHost?.uploader?.getSlabStats?.() ?? null;
    const voiceOcclusion = await Promise.resolve(stateProbe.voiceOcclusion(voiceId));
    return {
      available: audioHost !== null,
      contextState,
      telemetry,
      slabStats,
      voiceId: voiceId >>> 0,
      voiceOcclusion,
    };
  };

  const flushGpuWorkFn = (): Promise<void> =>
    mainThreadCore
      ? mainThreadCore.flushGpuWork()
      : postWorkerRpc<void>((requestId) => ({ type: 'FLUSH_GPU_WORK', requestId }));

  const setCameraProjectionFn = (
    mode: CameraProjectionMode,
    projOpts?: CameraProjectionOptions,
  ): void => {
    postWorkerMsg({
      type: 'SET_CAMERA_PROJECTION',
      mode,
      ...(projOpts !== undefined ? { options: projOpts } : {}),
    }) || mainThreadCore?.setCameraProjection(mode, projOpts);
    inspectorController?.notify();
  };

  const setVisualDebugModeFn = (
    mode: VisualDebugMode | null,
    debugOpts?: VisualDebugOptions,
  ): Promise<VisualProofCapabilityResult> =>
    mainThreadCore
      ? mainThreadCore.setVisualDebugMode(mode, debugOpts)
      : postWorkerRpc<VisualProofCapabilityResult>((requestId) => ({
          type: 'SET_VISUAL_DEBUG_MODE',
          requestId,
          mode,
          ...(debugOpts !== undefined ? { options: debugOpts } : {}),
        }));

  if (inspectorEnabled) {
    const { EngineInspectorController } = await import('./inspector');
    inspectorController = new EngineInspectorController({
      window: win,
      probe: stateProbe,
      hostMode,
      getBackend: () => negotiatedBackend,
      getSimdTier: () => negotiatedSimd,
      isPaused: () => uiOverlay.isPaused(),
      isHudEnabled: () =>
        mainThreadCore ? mainThreadCore.isHudEnabled() : currentHudEnabled,
      getDebugState: (): EngineInspectorDebugState => ({
        collisionDebug: overlaysSuppressed ? false : currentCollisionDebug,
        navDebug: overlaysSuppressed
          ? false
          : typeof currentNavDebug === 'boolean'
            ? currentNavDebug
            : { ...currentNavDebug },
        debugDraw: overlaysSuppressed
          ? {
              enabled: false,
              ...(currentDebugDraw.categoryMask !== undefined
                ? { categoryMask: currentDebugDraw.categoryMask }
                : {}),
            }
          : currentDebugDraw,
        overlaysSuppressed,
      }),
      requestMetrics: requestMetricsFn,
      requestNavSnapshot: requestNavSnapshotFn,
      requestAiSnapshot: requestAiSnapshotFn,
      requestWorldStateHash: readWorldStateHashFn,
      setPaused: setPausedFn,
      setDebugDraw: setDebugDrawFn,
      setNavDebug: setNavDebugFn,
      setCollisionDebug: setCollisionDebugFn,
      setGtaoEnabled: setGtaoEnabledFn,
      setLook: setLookFn,
      applyLookPreset: applyLookPresetFn,
      getLook: getLookFn,
      setBusGain: setEngineBusGain,
      toggleHud: toggleEngineHud,
      stepTicks: stepTicksFn,
      injectInput: injectInputFn,
      setCameraPose: setCameraPoseFn,
      setOverlaysVisible: setOverlaysVisibleFn,
      projectWorldAabb: projectWorldAabbFn,
      executeInspectQuery: executeInspectQueryFn,
      sendGameCommand: sendGameCommandFn,
      callGameRpc: callGameRpcFn,
      audioTelemetry: readAudioTelemetryFn,
      resumeAudio: resumeAudioFn,
      flushGpuWork: flushGpuWorkFn,
      entityPoses: stateProbe.entityPoses,
      setCameraProjection: setCameraProjectionFn,
      setVisualDebugMode: setVisualDebugModeFn,
      exportBugReport: exportBugReportFn,
    });
  }

  return {
    hostMode,
    backend: negotiatedBackend,
    simdTier: negotiatedSimd,
    crossOriginIsolated: isIsolated,
    inputTransport,
    keybinds,
    pointerKeyboard,
    gamepadPoller,
    touchController,
    touchControls,
    webHidDualSense,
    uiOverlay,
    audioHost,
    game: gameApi,
    nav: navApi,
    ai: aiApi,
    probe: stateProbe,
    ...(inspectorController ? { inspector: inspectorController } : {}),
    get manifestMeta(): WorkerManifestMeta | undefined {
      return resolvedManifestMeta;
    },
    requestMetrics: requestMetricsFn,
    requestNavSnapshot: requestNavSnapshotFn,
    requestAiSnapshot: requestAiSnapshotFn,
    async probeAssetStreaming(
      request: AssetStreamingProbeRequest,
    ): Promise<AssetStreamingProbeResult> {
      const baseHref = win.location?.href ?? 'http://localhost/';
      const normalizedRequest: AssetStreamingProbeRequest = {
        ...request,
        ...(request.ktx2Url ? { ktx2Url: new URL(request.ktx2Url, baseHref).href } : {}),
        ...(request.glbUrl ? { glbUrl: new URL(request.glbUrl, baseHref).href } : {}),
      };
      if (mainThreadCore) {
        return mainThreadCore.probeAssetStreaming(normalizedRequest);
      }
      const transferables: Transferable[] = [];
      if (normalizedRequest.ktx2Bytes instanceof ArrayBuffer) {
        transferables.push(normalizedRequest.ktx2Bytes);
      }
      if (normalizedRequest.glbBytes instanceof ArrayBuffer) {
        transferables.push(normalizedRequest.glbBytes);
      }
      return postWorkerRpc<AssetStreamingProbeResult>(
        (requestId) => ({
          type: 'PROBE_ASSET_STREAMING',
          requestId,
          request: normalizedRequest,
        }),
        30_000,
        transferables,
      );
    },
    async resumeAudio(): Promise<void> {
      await resumeAudioFn();
    },
    setPaused: setPausedFn,
    toggleHud(): void {
      toggleEngineHud();
    },
    setBusGain(busId: number, linearGain: number): void {
      setEngineBusGain(busId, linearGain);
    },
    setCollisionDebug: setCollisionDebugFn,
    setNavDebug: setNavDebugFn,
    setDebugDraw: setDebugDrawFn,
    setAutoLockOnCanvasClick: setAutoLockOnCanvasClickFn,
    setGtaoEnabled: setGtaoEnabledFn,
    setLook: setLookFn,
    applyLookPreset: applyLookPresetFn,
    getLook: getLookFn,
    setDynamicLights: setDynamicLightsFn,
    setProjectedDecals: setProjectedDecalsFn,
    readWorldStateHash: readWorldStateHashFn,
    sendGameCommand: sendGameCommandFn,
    callGameRpc: callGameRpcFn,
    setLockCull(locked: boolean): void {
      currentLockCull = Boolean(locked);
      if (!postWorkerMsg({ type: 'SET_LOCK_CULL', locked: currentLockCull })) {
        mainThreadCore?.setLockCull(currentLockCull);
      }
    },
    getLockCull(): boolean {
      return currentLockCull;
    },
    exportBugReport: exportBugReportFn,
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        disposed = true;
        stopCanaryWatcher();
        loadingCurtain?.dispose();
        loadingCurtain = null;
        syncGamepadLoopState();
        win.removeEventListener('blur', onWindowBlur);
        win.removeEventListener('focus', onWindowFocus);
        win.document.removeEventListener('visibilitychange', onVisibilityChange);
        win.document?.removeEventListener?.(
          'securitypolicyviolation',
          onSecurityPolicyViolation,
        );
        detachAudioStateListener();
        cleanupDprWatch?.();
        cleanupDprWatch = null;
        canvas.removeEventListener('click', onCanvasClick);
        resizeObserver?.disconnect();
        pointerKeyboard.detach();
        touchControls.dispose();
        touchController.detachSurface();
        await webHidDualSense.disconnect();
        uiOverlay.dispose();
        inspectorController?.dispose();
        inspectorController = undefined;
        if (installedWindowProbe && winProbeHost.__GERRY_STATE_PROBE__ === stateProbe) {
          delete winProbeHost.__GERRY_STATE_PROBE__;
        }

        rejectAllPendingMetrics(new Error('Engine runtime has been disposed'));

        if (worker && !workerFailed) {
          const activeWorker = worker;
          worker = null;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              workerDisposedResolve = null;
              resolve();
            }, 500);
            workerDisposedResolve = () => {
              clearTimeout(timer);
              resolve();
            };
            const msg: WorkerIncomingMessage = { type: 'DISPOSE' };
            activeWorker.postMessage(msg);
          });
          activeWorker.terminate();
        } else if (worker) {
          const deadWorker = worker;
          worker = null;
          deadWorker.terminate();
        }
        if (mainThreadCore) {
          await mainThreadCore.dispose();
          mainThreadCore = null;
        }
        if (silentAudioFallback) {
          silentAudioFallback.close();
          silentAudioFallback = null;
        }
        if (audioHost) {
          await audioHost.close();
          audioHost = null;
        }
      })();
      return disposePromise;
    },
  };
}
