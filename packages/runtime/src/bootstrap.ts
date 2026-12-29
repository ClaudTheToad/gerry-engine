import {
  DEBUG_MASK_ALL,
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
} from '@gerry-engine/audio-host';
import {
  GamepadPoller,
  type InputTransport,
  KeybindRegistry,
  LocalBufferInputTransport,
  PointerKeyboardController,
  SabAtomicInputTransport,
  TouchInputController,
  WebHidDualSenseModule,
} from '@gerry-engine/platform-input';
import type {
  NavDebugLayerOptions,
  QualityPreset,
  RenderBackendKind,
} from '@gerry-engine/renderer-webgpu';
import type { EngineUiOverlay, TouchControls } from '@gerry-engine/ui-layer';
import type { EngineInspectorController, EngineInspectorDebugState } from './inspector';
import type { EngineRuntimeCore } from './runtime-core';
import type {
  AiQualityTierName,
  AssetStreamingProbeRequest,
  AssetStreamingProbeResult,
  EngineAiBridgeApi,
  EngineAiSnapshot,
  EngineAnimMarkerPayload,
  EngineAudioUploadRequest,
  EngineEntityPoseRecord,
  EngineGameBridgeApi,
  EngineGameHost,
  EngineHostMode,
  EngineNavApi,
  EngineNavSnapshot,
  EngineRuntimeMetrics,
  EngineRuntimeUiEventPayload,
  EngineSimdTier,
  EngineStateProbe,
  EngineStateProbeSnapshot,
  WorkerIncomingMessage,
  WorkerOutgoingMessage,
} from './types';

export type EngineRunMode = 'stress' | 'slice' | 'horde';
export type EngineDifficultyPreset = 'story' | 'normal' | 'stress' | 'mobile';

export interface ParsedEngineUrlFlags {
  readonly forceWebGL: boolean;
  readonly forceModeB: boolean;
  readonly forceSimd128: boolean;
  readonly quality: QualityPreset;
  readonly aiQuality: AiQualityTierName;
  readonly disablePostProcessing: boolean;
  readonly disableHud: boolean;
  readonly noBoot: boolean;
  readonly mode: EngineRunMode;
  readonly difficulty: EngineDifficultyPreset;
  readonly seed: number | null;
  readonly nav: boolean;
  readonly navdebug: boolean;
  readonly debugDraw: boolean;
  readonly debugMask: number;
  readonly debug: string | null;
  readonly replay: string | null;
  readonly e2e: boolean;
  readonly inspector: boolean;
}

export function parseEngineUrlFlags(search = ''): ParsedEngineUrlFlags {
  const params = new URLSearchParams(search);
  const flag = (key: string): boolean => {
    const val = params.get(key);
    return val === '1' || val === 'true';
  };
  const presetRaw = (params.get('preset') ?? '120hz').toLowerCase();
  const quality: QualityPreset =
    presetRaw === 'high' || presetRaw === 'high-60hz' || presetRaw === 'ultra'
      ? 'high-60hz'
      : presetRaw === 'mobile' || presetRaw === 'mobile-balanced'
        ? 'mobile-balanced'
        : 'competitive-120hz';

  const aiQualityRaw = (params.get('aiQuality') ?? params.get('ai_quality') ?? '').toLowerCase();
  let aiQuality: AiQualityTierName = 'auto';
  if (
    aiQualityRaw === 'mobile' ||
    aiQualityRaw === 'balanced' ||
    aiQualityRaw === 'desktop' ||
    aiQualityRaw === 'ultra' ||
    aiQualityRaw === 'auto'
  ) {
    aiQuality = aiQualityRaw;
  } else if (params.has('preset')) {
    if (presetRaw === 'mobile' || presetRaw === 'mobile-balanced') {
      aiQuality = 'mobile';
    } else if (presetRaw === 'ultra' || presetRaw === '9950x3d') {
      aiQuality = 'ultra';
    } else if (presetRaw === 'high' || presetRaw === 'high-60hz' || presetRaw === 'desktop') {
      aiQuality = 'desktop';
    } else if (presetRaw === 'balanced') {
      aiQuality = 'balanced';
    }
  }

  const modeRaw = (params.get('mode') ?? 'stress').toLowerCase();
  const mode: EngineRunMode =
    modeRaw === 'slice' ? 'slice' : modeRaw === 'horde' ? 'horde' : 'stress';

  const diffRaw = (params.get('difficulty') ?? 'normal').toLowerCase();
  const difficulty: EngineDifficultyPreset =
    diffRaw === 'story' || diffRaw === 'stress' || diffRaw === 'mobile' ? diffRaw : 'normal';

  const seedRaw = params.get('seed');
  let seed: number | null = null;
  if (seedRaw !== null && seedRaw.trim() !== '') {
    const parsed = Number(seedRaw);
    if (Number.isInteger(parsed) && parsed >= 0) {
      seed = parsed >>> 0;
    }
  }

  const debugRaw = params.get('debug');
  const debugDraw =
    flag('debugDraw') || (debugRaw !== null && debugRaw.toLowerCase().split(',').includes('ai'));
  const maskRaw = params.get('debugMask');
  let debugMask: number = DEBUG_MASK_ALL;
  if (maskRaw !== null && maskRaw.trim() !== '') {
    const parsedMask = Number(maskRaw);
    if (Number.isFinite(parsedMask) && parsedMask >= 0) {
      debugMask = parsedMask >>> 0;
    }
  }

  return {
    forceWebGL: flag('forceWebGL'),
    forceModeB: flag('forceModeB'),
    forceSimd128: flag('forceSimd128'),
    quality,
    aiQuality,
    disablePostProcessing: flag('noPost'),
    disableHud: flag('noHud'),
    noBoot: flag('noBoot'),
    mode,
    difficulty,
    seed,
    nav: flag('nav'),
    navdebug: flag('navdebug'),
    debugDraw,
    debugMask,
    debug: debugRaw,
    replay: params.get('replay'),
    e2e: flag('e2e'),
    inspector: flag('inspector'),
  };
}

export interface BootstrapEngineOptions {
  readonly canvas: HTMLCanvasElement;
  readonly uiMount: HTMLElement;
  readonly wasmBaseUrl?: string;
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
  /** Receives `g.ui.state` Float32Array snapshots (`<= 30 Hz` in Mode A worker bridge). */
  readonly onUiState?: (slots: Float32Array) => void;
  /** Receives structured `UI_EVENT` notifications posted by Mode A workers or Mode B hosts. */
  readonly onUiEvent?: (
    kind: number | string,
    payload?: EngineRuntimeUiEventPayload | unknown,
  ) => void;
  /** Receives structured `ANIM_MARKER` events posted by Mode A workers or Mode B hosts. */
  readonly onAnimMarker?: (marker: EngineAnimMarkerPayload) => void;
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
  dispose(): Promise<void>;
}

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

const DOCUMENT_FILE_EXT_RE = /\.(?:html?|xhtml|php|aspx?)$/i;

function normalizeDirectoryHref(rawHref: string): string {
  const url = new URL(rawHref);
  url.search = '';
  url.hash = '';
  const lastSeg = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
  if (DOCUMENT_FILE_EXT_RE.test(lastSeg)) {
    url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);
  } else if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url.href;
}

/**
 * Resolves a base-aware absolute Wasm directory URL safe for subpath deployments
 * (including repo subpaths with dots like `/3.engine` without a trailing slash)
 * and Dedicated Workers bundled under `/assets/`.
 */
export function resolveWasmBaseUrl(
  win: Window,
  explicit?: string,
  baseUrl?: string,
): string {
  const originHref = win.location?.href ?? 'http://localhost/';
  const pageDirHref = normalizeDirectoryHref(originHref);
  if (explicit) {
    return new URL(explicit, pageDirHref).href.replace(/\/+$/, '');
  }
  const viteBase =
    baseUrl ??
    (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ??
    './';
  const resolvedBase = new URL(viteBase, pageDirHref).href;
  const baseDirHref = resolvedBase.endsWith('/') ? resolvedBase : `${resolvedBase}/`;
  return new URL('wasm', baseDirHref).href.replace(/\/+$/, '');
}

/**
 * Resolves an optional scene URL (`.gcol` or `.gscene.json`) against the Main Thread page
 * directory URL so relative paths such as `/scenes/foundry.gscene.json` or `./scenes/...`
 * keep their origin and directory prefix when forwarded into Dedicated Workers.
 */
export function resolveSceneUrl(
  win: Pick<Window, 'location'> | undefined,
  explicit?: string,
): string | undefined {
  if (!explicit) return undefined;
  if (/^(?:data:|blob:|https?:)/i.test(explicit)) {
    return explicit;
  }
  const rawLoc = win?.location?.href;
  const originHref =
    rawLoc && rawLoc !== 'about:blank' && /^https?:/i.test(rawLoc)
      ? rawLoc
      : 'http://localhost/';
  const pageDirHref = normalizeDirectoryHref(originHref);
  try {
    return new URL(explicit, pageDirHref).href;
  } catch {
    return explicit;
  }
}

/**
 * Unified Browser Host Bootstrapper (`bootstrapEngine`).
 *
 * Automatically selects:
 * - **Mode A (`worker-sab`)**: Main Thread captures input & UI -> `64 B` `SharedArrayBuffer` ->
 *   Dedicated Engine Worker (`engine.worker.ts`) running `gerry_sim_*.wasm` + `EngineRenderer`
 *   on `OffscreenCanvas` -> `65,792 B` `SharedArrayBuffer` SPSC -> `AudioWorklet` (`gerry_audio_dsp.wasm`).
 * - **Mode B (`main-fallback`)**: Graceful degradation when `!crossOriginIsolated` or `?forceModeB=1`,
 *   mounting the exact same `EngineRuntimeCore` on Main Thread with `LocalBufferInputTransport`
 *   and `4 × 4,160 B` `TransferablePoolAudioTransport` (`0` code duplication).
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
    return { manifest: JSON.parse(text) as Record<string, unknown> };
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

export async function bootstrapEngine(
  options: BootstrapEngineOptions,
): Promise<EngineBootstrapHandle> {
  const { canvas, uiMount } = options;
  const win = canvas.ownerDocument.defaultView ?? window;
  const wasmBaseUrl = resolveWasmBaseUrl(win, options.wasmBaseUrl);
  const resolvedSceneUrl = resolveSceneUrl(win, options.sceneUrl);
  const dim = options.dim === 2 ? 2 : 3;
  const probeEnabled =
    options.probe ?? parseProbeUrlFlag(win.location?.search ?? '');
  const inspectorEnabled =
    options.inspector ?? parseInspectorUrlFlag(win.location?.search ?? '');
  const forceWebGL = options.forceWebGL ?? false;
  const forceModeB = options.forceModeB ?? false;
  const forceSimd128 = options.forceSimd128 ?? false;
  const quality = options.quality ?? 'competitive-120hz';
  const enablePostProcessing = options.enablePostProcessing ?? true;
  const enableHud = options.enableHud ?? true;
  const initTimeoutMs = options.initTimeoutMs ?? (forceWebGL ? 60_000 : 30_000);

  const reportRuntimeError = (err: Error): void => {
    if (options.onRuntimeError) {
      options.onRuntimeError(err);
    } else {
      console.error('[Gerry Engine runtime error]', err);
    }
  };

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
  let inspectorController: EngineInspectorController | undefined;

  // 1. Concurrently load `@gerry-engine/audio-host`, `@gerry-engine/ui-layer`, and optional `.gscnb` bundle
  const [audioHostMod, uiLayerMod, loadedBootBundle] = await Promise.all([
    import('@gerry-engine/audio-host'),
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
  const sceneDirHref = resolvedSceneUrl
    ? resolvedSceneUrl.replace(/[^/]*$/, '')
    : undefined;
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
    audioHost = await audioHostMod.AudioEngineHost.create({
      wasmUrlOrSource: `${wasmBaseUrl}/gerry_audio_dsp.wasm`,
      sampleRate: 48_000,
      latencyHint: 'interactive',
      forceTransferableFallback: !useModeA,
      onProcessorError: (err) => reportRuntimeError(err),
    });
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
    syncAudioSuspendedToRuntime();
  };
  let audioStateListenerAttached = false;
  if (audioHost?.context && typeof audioHost.context.addEventListener === 'function') {
    audioHost.context.addEventListener('statechange', onAudioContextStateChange);
    audioStateListenerAttached = true;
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
  };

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
  const pendingMetrics = new Map<
    number,
    {
      resolve: (m: EngineRuntimeMetrics) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingAssetProbes = new Map<
    number,
    {
      resolve: (res: AssetStreamingProbeResult) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingNavSnapshots = new Map<
    number,
    {
      resolve: (res: EngineNavSnapshot) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingAiSnapshots = new Map<
    number,
    {
      resolve: (res: EngineAiSnapshot) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingVoiceOcclusions = new Map<
    number,
    {
      resolve: (occ: number) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const pendingEntityPoses = new Map<
    number,
    {
      resolve: (poses: EngineEntityPoseRecord[]) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAllPendingMetrics = (err: Error): void => {
    for (const [, waiter] of pendingMetrics) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pendingMetrics.clear();
    for (const [, waiter] of pendingAssetProbes) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pendingAssetProbes.clear();
    for (const [, waiter] of pendingNavSnapshots) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pendingNavSnapshots.clear();
    for (const [, waiter] of pendingAiSnapshots) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pendingAiSnapshots.clear();
    for (const [, waiter] of pendingVoiceOcclusions) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pendingVoiceOcclusions.clear();
    for (const [, waiter] of pendingEntityPoses) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pendingEntityPoses.clear();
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
      if (!uiOverlay.isPaused()) {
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

  const webHidDualSense = new WebHidDualSenseModule(inputTransport, undefined, {
    onDisconnect: () => {
      uiOverlay.updatePlatformStatus({
        graphicsBackend: negotiatedBackend,
        threadingMode:
          hostMode === 'worker-sab' ? 'mode-a-worker-sab' : 'mode-b-mainthread-fallback',
        simdTier: negotiatedSimd,
        webHidAvailable: webHidDualSense.isSupported(),
        webHidConnected: false,
      });
    },
  });

  const uiOverlay = new uiLayerMod.EngineUiOverlay({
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
    onPauseChange: (paused) => setEnginePaused(paused),
    onAudioBusGainChange: (busId, gain) => setEngineBusGain(busId, gain),
    onMouseSensitivityChange: (sens) => {
      pointerKeyboard.setMouseSensitivity(sens);
      touchController.setLookSensitivity(sens);
    },
    onInvertYChange: (invertY) => {
      pointerKeyboard.setInvertY(invertY);
      touchController.setInvertY(invertY);
    },
    onConnectWebHidRequested: () => webHidDualSense.requestAndConnect(),
  });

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
            if (!bootSettled) {
              bootSettled = true;
              clearReadyTimer();
              resolve({ backend: data.backend, simdTier: data.simdTier });
            } else {
              inspectorController?.notify();
            }
          } else if (data.type === 'METRICS') {
            latestMetrics = data.metrics;
            const waiter = pendingMetrics.get(data.requestId);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingMetrics.delete(data.requestId);
              waiter.resolve(data.metrics);
            }
          } else if (data.type === 'NAV_SNAPSHOT') {
            const snap: EngineNavSnapshot = { info: data.info, stats: data.stats };
            latestNavSnapshot = snap;
            if (data.requestId !== undefined) {
              const waiter = pendingNavSnapshots.get(data.requestId);
              if (waiter) {
                clearTimeout(waiter.timer);
                pendingNavSnapshots.delete(data.requestId);
                waiter.resolve(snap);
              }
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
              const waiter = pendingAiSnapshots.get(data.requestId);
              if (waiter) {
                clearTimeout(waiter.timer);
                pendingAiSnapshots.delete(data.requestId);
                waiter.resolve(snap);
              }
            } else {
              inspectorController?.notify();
            }
          } else if (data.type === 'ASSET_STREAMING_PROBE') {
            const waiter = pendingAssetProbes.get(data.requestId);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingAssetProbes.delete(data.requestId);
              waiter.resolve(data.result);
            }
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
            const waiter = pendingVoiceOcclusions.get(data.requestId);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingVoiceOcclusions.delete(data.requestId);
              waiter.resolve(data.occlusion);
            }
          } else if (data.type === 'ENTITY_POSES') {
            const waiter = pendingEntityPoses.get(data.requestId);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingEntityPoses.delete(data.requestId);
              waiter.resolve([...data.poses]);
            }
          } else if (data.type === 'DISPOSED') {
            workerDisposedResolve?.();
            workerDisposedResolve = null;
          } else if (data.type === 'ERROR') {
            const err = new Error(data.message);
            if (data.requestId !== undefined) {
              const metricsWaiter = pendingMetrics.get(data.requestId);
              if (metricsWaiter) {
                clearTimeout(metricsWaiter.timer);
                pendingMetrics.delete(data.requestId);
                metricsWaiter.reject(err);
                return;
              }
              const navWaiter = pendingNavSnapshots.get(data.requestId);
              if (navWaiter) {
                clearTimeout(navWaiter.timer);
                pendingNavSnapshots.delete(data.requestId);
                navWaiter.reject(err);
                return;
              }
              const aiWaiter = pendingAiSnapshots.get(data.requestId);
              if (aiWaiter) {
                clearTimeout(aiWaiter.timer);
                pendingAiSnapshots.delete(data.requestId);
                aiWaiter.reject(err);
                return;
              }
              const probeWaiter = pendingAssetProbes.get(data.requestId);
              if (probeWaiter) {
                clearTimeout(probeWaiter.timer);
                pendingAssetProbes.delete(data.requestId);
                probeWaiter.reject(err);
                return;
              }
              const occWaiter = pendingVoiceOcclusions.get(data.requestId);
              if (occWaiter) {
                clearTimeout(occWaiter.timer);
                pendingVoiceOcclusions.delete(data.requestId);
                occWaiter.reject(err);
                return;
              }
              const posesWaiter = pendingEntityPoses.get(data.requestId);
              if (posesWaiter) {
                clearTimeout(posesWaiter.timer);
                pendingEntityPoses.delete(data.requestId);
                posesWaiter.reject(err);
              }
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
      worker.postMessage(initMsg, Array.from(initTransferSet));

      const ready = await readyPromise;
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
        probe: probeEnabled,
        gameHost: resolvedGameHost,
        uploadSounds: uploadAudioRequests,
        onUiStateSnapshot: (slots) => {
          latestUiState.set(slots.subarray(0, GAME_UI_SLOTS));
          options.onUiState?.(latestUiState);
        },
        onBeforeFrame: () => {
          gamepadPoller.poll(uiOverlay.isPaused(), windowFocused);
        },
        onRuntimeError: reportRuntimeError,
      });
      negotiatedBackend = await mainThreadCore.init();
      negotiatedSimd = mainThreadCore.simdTier;
      mainThreadCore.startLoop();
    }
  } catch (bootErr) {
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
    if (options.autoLockOnCanvasClick ?? true) {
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

  const requestMetricsFn = async (timeoutMs = 20_000): Promise<EngineRuntimeMetrics> => {
    if (mainThreadCore) {
      return mainThreadCore.getMetricsSnapshot();
    }
    if (workerFailed) {
      throw workerFailureError ?? new Error('Engine worker crashed');
    }
    if (!worker || disposed) {
      throw new Error('Engine runtime has been disposed');
    }
    const safeTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20_000;
    const requestId = nextMetricsReqId++;
    return new Promise<EngineRuntimeMetrics>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMetrics.delete(requestId);
        reject(new Error(`Timed out waiting for worker metrics response (requestId=${requestId})`));
      }, safeTimeoutMs);
      pendingMetrics.set(requestId, { resolve, reject, timer });
      const msg: WorkerIncomingMessage = { type: 'REQUEST_METRICS', requestId };
      worker!.postMessage(msg);
    });
  };

  const requestNavSnapshotFn = async (timeoutMs = 20_000): Promise<EngineNavSnapshot> => {
    if (mainThreadCore) {
      return mainThreadCore.getNavSnapshot();
    }
    if (workerFailed) {
      throw workerFailureError ?? new Error('Engine worker crashed');
    }
    if (!worker || disposed) {
      throw new Error('Engine runtime has been disposed');
    }
    const safeTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20_000;
    const requestId = nextMetricsReqId++;
    return new Promise<EngineNavSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingNavSnapshots.delete(requestId);
        reject(new Error(`Timed out waiting for worker NAV_SNAPSHOT (requestId=${requestId})`));
      }, safeTimeoutMs);
      pendingNavSnapshots.set(requestId, { resolve, reject, timer });
      const msg: WorkerIncomingMessage = { type: 'REQUEST_NAV_SNAPSHOT', requestId };
      worker!.postMessage(msg);
    });
  };

  const requestAiSnapshotFn = async (timeoutMs = 20_000): Promise<EngineAiSnapshot> => {
    if (mainThreadCore) {
      return mainThreadCore.getAiSnapshot();
    }
    if (workerFailed) {
      throw workerFailureError ?? new Error('Engine worker crashed');
    }
    if (!worker || disposed) {
      throw new Error('Engine runtime has been disposed');
    }
    const safeTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20_000;
    const requestId = nextMetricsReqId++;
    return new Promise<EngineAiSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAiSnapshots.delete(requestId);
        reject(new Error(`Timed out waiting for worker AI_SNAPSHOT (requestId=${requestId})`));
      }, safeTimeoutMs);
      pendingAiSnapshots.set(requestId, { resolve, reject, timer });
      const msg: WorkerIncomingMessage = { type: 'REQUEST_AI_SNAPSHOT', requestId };
      worker!.postMessage(msg);
    });
  };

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
      if (mainThreadCore) {
        return mainThreadCore.readVoiceOcclusion(voiceId);
      }
      if (workerFailed) {
        return Promise.reject(workerFailureError ?? new Error('Engine worker crashed'));
      }
      if (!worker || disposed) {
        return Promise.reject(new Error('Engine runtime has been disposed'));
      }
      const requestId = nextMetricsReqId++;
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingVoiceOcclusions.delete(requestId);
          reject(new Error(`Timed out waiting for worker VOICE_OCCLUSION (requestId=${requestId})`));
        }, 10_000);
        pendingVoiceOcclusions.set(requestId, { resolve, reject, timer });
        const msg: WorkerIncomingMessage = {
          type: 'PROBE_VOICE_OCCLUSION',
          requestId,
          voiceId: voiceId >>> 0,
        };
        worker!.postMessage(msg);
      });
    },
    entityPoses(
      entityIds: readonly number[],
    ): EngineEntityPoseRecord[] | Promise<EngineEntityPoseRecord[]> {
      if (mainThreadCore) {
        return mainThreadCore.readEntityPoses(entityIds);
      }
      if (workerFailed) {
        return Promise.reject(workerFailureError ?? new Error('Engine worker crashed'));
      }
      if (!worker || disposed) {
        return Promise.reject(new Error('Engine runtime has been disposed'));
      }
      const requestId = nextMetricsReqId++;
      return new Promise<EngineEntityPoseRecord[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingEntityPoses.delete(requestId);
          reject(new Error(`Timed out waiting for worker ENTITY_POSES (requestId=${requestId})`));
        }, 10_000);
        pendingEntityPoses.set(requestId, { resolve, reject, timer });
        const msg: WorkerIncomingMessage = {
          type: 'PROBE_ENTITY_POSES',
          requestId,
          entityIds: [...entityIds],
        };
        worker!.postMessage(msg);
      });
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
    currentCollisionDebug = enabled;
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'SET_COLLISION_DEBUG', enabled };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setCollisionDebug(enabled);
    }
    inspectorController?.notify();
  };

  const setNavDebugFn = (config: boolean | NavDebugLayerOptions): void => {
    currentNavDebug = typeof config === 'boolean' ? config : { ...config };
    if (worker && !workerFailed) {
      if (typeof config === 'boolean') {
        const msg: WorkerIncomingMessage = { type: 'SET_NAV_DEBUG', enabled: config };
        worker.postMessage(msg);
      } else {
        const msg: WorkerIncomingMessage = {
          type: 'SET_NAV_DEBUG',
          enabled: config.enabled ?? true,
          ...(config.slot !== undefined ? { slot: config.slot } : {}),
          ...(config.layer !== undefined ? { layer: config.layer } : {}),
          ...(config.yOffset !== undefined ? { yOffset: config.yOffset } : {}),
        };
        worker.postMessage(msg);
      }
    } else if (mainThreadCore) {
      mainThreadCore.setNavDebug(config);
    }
    inspectorController?.notify();
  };

  const setDebugDrawFn = (enabled: boolean, categoryMask?: number): void => {
    currentDebugDraw = {
      enabled,
      ...(categoryMask !== undefined
        ? { categoryMask }
        : currentDebugDraw.categoryMask !== undefined
          ? { categoryMask: currentDebugDraw.categoryMask }
          : {}),
    };
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = {
        type: 'SET_DEBUG_DRAW',
        enabled,
        ...(categoryMask !== undefined ? { categoryMask } : {}),
      };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setDebugDraw(enabled, categoryMask);
    }
    inspectorController?.notify();
  };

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
        collisionDebug: currentCollisionDebug,
        navDebug: currentNavDebug,
        debugDraw: currentDebugDraw,
      }),
      requestMetrics: requestMetricsFn,
      requestNavSnapshot: requestNavSnapshotFn,
      requestAiSnapshot: requestAiSnapshotFn,
      setPaused: setPausedFn,
      setDebugDraw: setDebugDrawFn,
      setNavDebug: setNavDebugFn,
      setCollisionDebug: setCollisionDebugFn,
      setBusGain: setEngineBusGain,
      toggleHud: toggleEngineHud,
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
      if (workerFailed) {
        throw workerFailureError ?? new Error('Engine worker crashed');
      }
      if (!worker || disposed) {
        throw new Error('Engine runtime has been disposed');
      }
      const requestId = nextMetricsReqId++;
      return new Promise<AssetStreamingProbeResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingAssetProbes.delete(requestId);
          reject(
            new Error(
              `Timed out waiting for worker asset streaming probe (requestId=${requestId})`,
            ),
          );
        }, 30_000);
        pendingAssetProbes.set(requestId, { resolve, reject, timer });
        const transferables: Transferable[] = [];
        if (normalizedRequest.ktx2Bytes instanceof ArrayBuffer) {
          transferables.push(normalizedRequest.ktx2Bytes);
        }
        if (normalizedRequest.glbBytes instanceof ArrayBuffer) {
          transferables.push(normalizedRequest.glbBytes);
        }
        const msg: WorkerIncomingMessage = {
          type: 'PROBE_ASSET_STREAMING',
          requestId,
          request: normalizedRequest,
        };
        if (transferables.length > 0) {
          worker!.postMessage(msg, transferables);
        } else {
          worker!.postMessage(msg);
        }
      });
    },
    async resumeAudio(): Promise<void> {
      if (disposed) return;
      await audioHost?.resume();
      syncAudioSuspendedToRuntime();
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
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        disposed = true;
        syncGamepadLoopState();
        win.removeEventListener('blur', onWindowBlur);
        win.removeEventListener('focus', onWindowFocus);
        win.document.removeEventListener('visibilitychange', onVisibilityChange);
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
