import { GAME_UI_SLOTS, GERRY_ABI_VERSION, supportsWasmRelaxedSimd } from '@gerry-engine/abi';
import {
  type AudioCommandTransport,
  AudioEngineHost,
  SabSpscAudioTransport,
  type TransferableMessagePortLike,
  TransferablePoolAudioTransport,
} from '@gerry-engine/audio-host';
import {
  GamepadPoller,
  type InputTransport,
  KeybindRegistry,
  LocalBufferInputTransport,
  PointerKeyboardController,
  SabAtomicInputTransport,
  WebHidDualSenseModule,
} from '@gerry-engine/platform-input';
import type { QualityPreset, RenderBackendKind } from '@gerry-engine/renderer-webgpu';
import { EngineUiOverlay } from '@gerry-engine/ui-layer';
import type { EngineRuntimeCore } from './runtime-core';
import type {
  AssetStreamingProbeRequest,
  AssetStreamingProbeResult,
  EngineGameBridgeApi,
  EngineGameHost,
  EngineHostMode,
  EngineNavApi,
  EngineRuntimeMetrics,
  EngineSimdTier,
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
  readonly disablePostProcessing: boolean;
  readonly disableHud: boolean;
  readonly noBoot: boolean;
  readonly mode: EngineRunMode;
  readonly difficulty: EngineDifficultyPreset;
  readonly seed: number | null;
  readonly nav: boolean;
  readonly navdebug: boolean;
  readonly debug: string | null;
  readonly replay: string | null;
  readonly e2e: boolean;
}

export function parseEngineUrlFlags(search = ''): ParsedEngineUrlFlags {
  const params = new URLSearchParams(search);
  const flag = (key: string): boolean => {
    const val = params.get(key);
    return val === '1' || val === 'true';
  };
  const presetRaw = (params.get('preset') ?? '120hz').toLowerCase();
  const quality: QualityPreset =
    presetRaw === 'high' || presetRaw === 'high-60hz'
      ? 'high-60hz'
      : presetRaw === 'mobile' || presetRaw === 'mobile-balanced'
        ? 'mobile-balanced'
        : 'competitive-120hz';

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

  return {
    forceWebGL: flag('forceWebGL'),
    forceModeB: flag('forceModeB'),
    forceSimd128: flag('forceSimd128'),
    quality,
    disablePostProcessing: flag('noPost'),
    disableHud: flag('noHud'),
    noBoot: flag('noBoot'),
    mode,
    difficulty,
    seed,
    nav: flag('nav'),
    navdebug: flag('navdebug'),
    debug: params.get('debug'),
    replay: params.get('replay'),
    e2e: flag('e2e'),
  };
}

export interface BootstrapEngineOptions {
  readonly canvas: HTMLCanvasElement;
  readonly uiMount: HTMLElement;
  readonly wasmBaseUrl?: string;
  readonly forceWebGL?: boolean;
  readonly forceModeB?: boolean;
  readonly forceSimd128?: boolean;
  readonly quality?: QualityPreset;
  readonly enablePostProcessing?: boolean;
  readonly enableHud?: boolean;
  readonly autoLockOnCanvasClick?: boolean;
  /** Optional custom Worker factory for Mode A (`hostGameWorker`). */
  readonly workerFactory?: () => Worker;
  /** Optional TS Gameplay host (runs in Mode B when `workerFactory` is omitted). */
  readonly gameHost?: EngineGameHost;
  /** Optional `.gcol` collision blob URL staged/committed before `sim_init_configured()`. */
  readonly sceneUrl?: string;
  /** Optional raw `.gcol` bytes staged/committed before `sim_init_configured()`. */
  readonly sceneGcolBytes?: Uint8Array;
  readonly useConfiguredInit?: boolean;
  readonly collisionDebug?: boolean;
  readonly navDebug?: boolean;
  readonly skipDefaultStaticArchitectureMesh?: boolean;
  /** Receives `g.ui.state` Float32Array snapshots (`<= 30 Hz` in Mode A worker bridge). */
  readonly onUiState?: (slots: Float32Array) => void;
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
  readonly webHidDualSense: WebHidDualSenseModule;
  readonly uiOverlay: EngineUiOverlay;
  readonly audioHost: AudioEngineHost | null;
  readonly game: EngineGameBridgeApi;
  readonly nav: EngineNavApi;
  requestMetrics(timeoutMs?: number): Promise<EngineRuntimeMetrics>;
  probeAssetStreaming(request: AssetStreamingProbeRequest): Promise<AssetStreamingProbeResult>;
  resumeAudio(): Promise<void>;
  setPaused(paused: boolean): void;
  toggleHud(): void;
  setBusGain(busId: number, linearGain: number): void;
  setCollisionDebug(enabled: boolean): void;
  setNavDebug(enabled: boolean): void;
  dispose(): Promise<void>;
}

interface SilentFallbackAudioResources {
  readonly transport: AudioCommandTransport;
  close(): void;
}

function createSilentFallbackAudioTransport(useSab: boolean): SilentFallbackAudioResources {
  if (useSab && typeof SharedArrayBuffer !== 'undefined') {
    return {
      transport: new SabSpscAudioTransport(),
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
    transport: new TransferablePoolAudioTransport(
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
export async function bootstrapEngine(
  options: BootstrapEngineOptions,
): Promise<EngineBootstrapHandle> {
  const { canvas, uiMount } = options;
  const win = canvas.ownerDocument.defaultView ?? window;
  const wasmBaseUrl = resolveWasmBaseUrl(win, options.wasmBaseUrl);
  const forceWebGL = options.forceWebGL ?? false;
  const forceModeB = options.forceModeB ?? false;
  const forceSimd128 = options.forceSimd128 ?? false;
  const quality = options.quality ?? 'competitive-120hz';
  const enablePostProcessing = options.enablePostProcessing ?? true;
  const enableHud = options.enableHud ?? true;
  const initTimeoutMs = options.initTimeoutMs ?? 30_000;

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
    (!options.gameHost || Boolean(options.workerFactory)) &&
    hasOffscreenCanvas &&
    hasWorker &&
    canTransferOffscreen;
  const hostMode: EngineHostMode = useModeA ? 'worker-sab' : 'main-fallback';
  const latestUiState = new Float32Array(GAME_UI_SLOTS);

  // 1. Initialize AudioEngineHost (`AudioContext` + `#![no_std]` `AudioWorkletNode`) on Main Thread
  let audioHost: AudioEngineHost | null = null;
  let silentAudioFallback: SilentFallbackAudioResources | null = null;
  let audioTransport: AudioCommandTransport;
  try {
    audioHost = await AudioEngineHost.create({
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
    silentAudioFallback = createSilentFallbackAudioTransport(useModeA);
    audioTransport = silentAudioFallback.transport;
  }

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

  const setEnginePaused = (paused: boolean): void => {
    pointerKeyboard.setUiInputCaptured(paused);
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
  };

  const setEngineHudEnabled = (enabled: boolean): void => {
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'TOGGLE_HUD', enabled };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setHudEnabled(enabled);
    } else {
      pendingHudEnabled = enabled;
    }
  };

  const toggleEngineHud = (): void => {
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'TOGGLE_HUD' };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.toggleHud();
    } else {
      pendingHudEnabled = !(pendingHudEnabled ?? enableHud);
    }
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
    onPauseToggleRequested: () => {
      uiOverlay.togglePause();
    },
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

  const uiOverlay = new EngineUiOverlay({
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
    onMouseSensitivityChange: (sens) => pointerKeyboard.setMouseSensitivity(sens),
    onInvertYChange: (invertY) => pointerKeyboard.setInvertY(invertY),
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
            if (!bootSettled) {
              bootSettled = true;
              clearReadyTimer();
              resolve({ backend: data.backend, simdTier: data.simdTier });
            }
          } else if (data.type === 'METRICS') {
            const waiter = pendingMetrics.get(data.requestId);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingMetrics.delete(data.requestId);
              waiter.resolve(data.metrics);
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
              const probeWaiter = pendingAssetProbes.get(data.requestId);
              if (probeWaiter) {
                clearTimeout(probeWaiter.timer);
                pendingAssetProbes.delete(data.requestId);
                probeWaiter.reject(err);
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
        forceSimd128,
        forceWebGL,
        quality,
        enablePostProcessing,
        enableHud,
        audioSuspended: isAudioContextSuspended(),
        ...(options.sceneUrl ? { sceneUrl: options.sceneUrl } : {}),
        ...(options.sceneGcolBytes ? { sceneGcolBytes: options.sceneGcolBytes } : {}),
        ...(options.useConfiguredInit ? { useConfiguredInit: true } : {}),
        ...(options.collisionDebug ? { collisionDebug: true } : {}),
        ...(options.navDebug ? { navDebug: true } : {}),
        ...(options.skipDefaultStaticArchitectureMesh
          ? { skipDefaultStaticArchitectureMesh: true }
          : {}),
      };
      // Transfer exclusive SPSC SAB producer ownership to `engine.worker.ts` BEFORE posting `INIT`,
      // so Main Thread AudioContext resume/statechange can never race writes to SAB `head`.
      audioHost?.detachSabProducer();
      if (audioTransport instanceof SabSpscAudioTransport) {
        audioTransport.detachProducer();
      }
      worker.postMessage(initMsg, [offscreen]);

      const ready = await readyPromise;
      negotiatedBackend = ready.backend;
      negotiatedSimd = ready.simdTier;
    } else {
      // Lazy-load `EngineRuntimeCore` (and Three.js WebGPU renderer) ONLY on the Mode B Main-Thread path
      // so Mode A keeps the Main Thread entry bundle lightweight.
      const { EngineRuntimeCore } = await import('./runtime-core');
      mainThreadCore = new EngineRuntimeCore({
        canvas,
        width: initCssW,
        height: initCssH,
        pixelRatio: dpr,
        inputTransport,
        audioTransport,
        hostMode: 'main-fallback',
        simWasmBaseUrl: wasmBaseUrl,
        forceSimd128,
        forceWebGL,
        quality,
        enablePostProcessing,
        enableHud,
        audioSuspended: isAudioContextSuspended(),
        sceneUrl: options.sceneUrl,
        sceneGcolBytes: options.sceneGcolBytes,
        useConfiguredInit: options.useConfiguredInit,
        collisionDebug: options.collisionDebug,
        navDebug: options.navDebug,
        skipDefaultStaticArchitectureMesh: options.skipDefaultStaticArchitectureMesh,
        gameHost: options.gameHost,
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
      };

  const postNavCommand = (
    op: Extract<WorkerIncomingMessage, { type: 'NAV_COMMAND' }>['op'],
    args: readonly number[],
  ): void => {
    if (worker && !workerFailed) {
      const msg: WorkerIncomingMessage = { type: 'NAV_COMMAND', op, args };
      worker.postMessage(msg);
    }
  };

  let nextNavStampId = 1;
  const navApi: EngineNavApi = mainThreadCore
    ? mainThreadCore.getNavApi()
    : {
        configure: (originX, originZ, cellM, w, h) => {
          postNavCommand('configure', [originX, originZ, cellM, w, h]);
          return 0;
        },
        setGoal: (x, z, slot = 0, flags = 0) => {
          postNavCommand('setGoal', [slot, x, z, flags]);
          return 0;
        },
        addGoal: (slot, x, z) => {
          postNavCommand('addGoal', [slot, x, z]);
          return 0;
        },
        releaseGoal: (slot) => postNavCommand('releaseGoal', [slot]),
        stampCircle: (cx, cz, r, cost, id) => {
          const stampId = id ?? nextNavStampId++;
          postNavCommand('stampCircle', [stampId, cx, cz, r, cost]);
        },
        unstamp: (id) => postNavCommand('unstamp', [id]),
        setAvoidance: (enabled, nearRadius = 38, maxAgents = 4096) =>
          postNavCommand('setAvoidance', [
            nearRadius,
            enabled ? maxAgents : 0,
            enabled ? 1 : 0,
          ]),
        readInfo: () => null,
        readStats: () => null,
      };

  return {
    hostMode,
    backend: negotiatedBackend,
    simdTier: negotiatedSimd,
    crossOriginIsolated: isIsolated,
    inputTransport,
    keybinds,
    pointerKeyboard,
    gamepadPoller,
    webHidDualSense,
    uiOverlay,
    audioHost,
    game: gameApi,
    nav: navApi,
    async requestMetrics(timeoutMs = 20_000): Promise<EngineRuntimeMetrics> {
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
    },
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
    setPaused(paused: boolean): void {
      if (paused) {
        uiOverlay.pause();
      } else {
        uiOverlay.resume();
      }
    },
    toggleHud(): void {
      toggleEngineHud();
    },
    setBusGain(busId: number, linearGain: number): void {
      setEngineBusGain(busId, linearGain);
    },
    setCollisionDebug(enabled: boolean): void {
      if (worker && !workerFailed) {
        const msg: WorkerIncomingMessage = { type: 'SET_COLLISION_DEBUG', enabled };
        worker.postMessage(msg);
      } else if (mainThreadCore) {
        mainThreadCore.setCollisionDebug(enabled);
      }
    },
    setNavDebug(enabled: boolean): void {
      if (worker && !workerFailed) {
        const msg: WorkerIncomingMessage = { type: 'SET_NAV_DEBUG', enabled };
        worker.postMessage(msg);
      } else if (mainThreadCore) {
        mainThreadCore.setNavDebug(enabled);
      }
    },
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
        await webHidDualSense.disconnect();
        uiOverlay.dispose();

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
