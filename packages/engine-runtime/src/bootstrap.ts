import { supportsWasmRelaxedSimd } from '@3engine/abi';
import {
  type AudioCommandTransport,
  AudioEngineHost,
  SabSpscAudioTransport,
  type TransferableMessagePortLike,
  TransferablePoolAudioTransport,
} from '@3engine/audio-host';
import {
  GamepadPoller,
  type InputTransport,
  KeybindRegistry,
  LocalBufferInputTransport,
  PointerKeyboardController,
  SabAtomicInputTransport,
  WebHidDualSenseModule,
} from '@3engine/platform-input';
import type { QualityPreset, RenderBackendKind } from '@3engine/renderer-webgpu';
import { EngineUiOverlay } from '@3engine/ui-layer';
import { EngineRuntimeCore } from './runtime-core';
import type {
  EngineHostMode,
  EngineRuntimeMetrics,
  EngineSimdTier,
  WorkerIncomingMessage,
  WorkerOutgoingMessage,
} from './types';

export interface ParsedEngineUrlFlags {
  readonly forceWebGL: boolean;
  readonly forceModeB: boolean;
  readonly forceSimd128: boolean;
  readonly quality: QualityPreset;
  readonly disablePostProcessing: boolean;
  readonly disableHud: boolean;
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

  return {
    forceWebGL: flag('forceWebGL'),
    forceModeB: flag('forceModeB'),
    forceSimd128: flag('forceSimd128'),
    quality,
    disablePostProcessing: flag('noPost'),
    disableHud: flag('noHud'),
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
  requestMetrics(): Promise<EngineRuntimeMetrics>;
  resumeAudio(): Promise<void>;
  setPaused(paused: boolean): void;
  setBusGain(busId: number, linearGain: number): void;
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

/**
 * Resolves a base-aware absolute Wasm directory URL safe for subpath deployments (e.g. GitHub Pages)
 * and Dedicated Workers bundled under `/assets/`.
 */
export function resolveWasmBaseUrl(win: Window, explicit?: string): string {
  const originHref = win.location?.href ?? 'http://localhost/';
  if (explicit) {
    return new URL(explicit, originHref).href.replace(/\/+$/, '');
  }
  const viteBase =
    (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? './';
  const baseHref = new URL(viteBase, originHref).href;
  return new URL('wasm', baseHref).href.replace(/\/+$/, '');
}

/**
 * Unified Browser Host Bootstrapper (`bootstrapEngine`).
 *
 * Automatically selects:
 * - **Mode A (`worker-sab`)**: Main Thread captures input & UI -> `64 B` `SharedArrayBuffer` ->
 *   Dedicated Engine Worker (`engine.worker.ts`) running `engine_sim_*.wasm` + `EngineRenderer`
 *   on `OffscreenCanvas` -> `65,792 B` `SharedArrayBuffer` SPSC -> `AudioWorklet` (`engine_audio_dsp.wasm`).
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

  const reportRuntimeError = (err: Error): void => {
    if (options.onRuntimeError) {
      options.onRuntimeError(err);
    } else {
      console.error('[3.engine runtime error]', err);
    }
  };

  const isIsolated = Boolean(
    (win as { crossOriginIsolated?: boolean }).crossOriginIsolated &&
      typeof SharedArrayBuffer !== 'undefined',
  );
  const canTransferOffscreen = typeof canvas.transferControlToOffscreen === 'function';
  const useModeA = isIsolated && !forceModeB && canTransferOffscreen;
  const hostMode: EngineHostMode = useModeA ? 'worker-sab' : 'main-fallback';

  // 1. Initialize AudioEngineHost (`AudioContext` + `#![no_std]` `AudioWorkletNode`) on Main Thread
  let audioHost: AudioEngineHost | null = null;
  let silentAudioFallback: SilentFallbackAudioResources | null = null;
  let audioTransport: AudioCommandTransport;
  try {
    audioHost = await AudioEngineHost.create({
      wasmUrlOrSource: `${wasmBaseUrl}/engine_audio_dsp.wasm`,
      sampleRate: 48_000,
      latencyHint: 'interactive',
      forceTransferableFallback: !useModeA,
    });
    audioTransport = audioHost.transport;
  } catch {
    silentAudioFallback = createSilentFallbackAudioTransport(useModeA);
    audioTransport = silentAudioFallback.transport;
  }

  const suspendAudioSafe = (): void => {
    const host = audioHost as unknown as {
      suspend?: () => Promise<void>;
      context?: { state?: string; suspend?: () => Promise<void> };
    } | null;
    if (!host) return;
    if (typeof host.suspend === 'function') {
      void host.suspend().catch(() => {});
    } else if (host.context?.state === 'running' && typeof host.context.suspend === 'function') {
      void host.context.suspend().catch(() => {});
    }
  };

  const resumeAudioSafe = (): void => {
    if (!audioHost) return;
    void audioHost.resume().catch(() => {});
  };

  // 2. Initialize Tier-1 & Tier-2 Input Controllers on Main Thread
  const inputTransport: InputTransport = useModeA
    ? new SabAtomicInputTransport()
    : new LocalBufferInputTransport();
  const keybinds = new KeybindRegistry();

  let worker: Worker | null = null;
  let mainThreadCore: EngineRuntimeCore | null = null;
  let workerDisposedResolve: (() => void) | null = null;
  let nextMetricsReqId = 1;
  const pendingMetrics = new Map<
    number,
    { resolve: (m: EngineRuntimeMetrics) => void; reject: (err: Error) => void }
  >();

  const rejectAllPendingMetrics = (err: Error): void => {
    for (const [, waiter] of pendingMetrics) {
      waiter.reject(err);
    }
    pendingMetrics.clear();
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
    if (worker) {
      const msg: WorkerIncomingMessage = { type: 'PAUSE', paused };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setPaused(paused);
    }
  };

  const setEngineBusGain = (busId: number, linearGain: number): void => {
    if (worker) {
      const msg: WorkerIncomingMessage = { type: 'SET_BUS_GAIN', busId, linearGain };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setBusGain(busId, linearGain);
    }
  };

  const pointerKeyboard = new PointerKeyboardController({
    transport: inputTransport,
    keybinds,
    onPauseToggleRequested: () => {
      uiOverlay.togglePause();
    },
  });
  pointerKeyboard.attach(win, canvas);

  const gamepadPoller = new GamepadPoller({
    transport: inputTransport,
    onPauseToggleRequested: () => {
      uiOverlay.togglePause();
    },
  });
  const webHidDualSense = new WebHidDualSenseModule(inputTransport);

  const initialSimdTier: EngineSimdTier =
    !forceSimd128 && supportsWasmRelaxedSimd() ? 'relaxed-simd' : 'simd128';

  const uiOverlay = new EngineUiOverlay({
    mountNode: uiMount,
    keybinds,
    initialPaused: false,
    initialStatus: {
      graphicsBackend: forceWebGL ? 'webgl2' : 'webgpu',
      threadingMode:
        hostMode === 'worker-sab' ? 'mode-a-worker-sab' : 'mode-b-mainthread-fallback',
      simdTier: initialSimdTier,
      webHidAvailable: webHidDualSense.isSupported(),
      webHidConnected: false,
    },
    onPauseChange: (paused) => setEnginePaused(paused),
    onAudioBusGainChange: (busId, gain) => setEngineBusGain(busId, gain),
    onConnectWebHidRequested: () => webHidDualSense.requestAndConnect(),
  });

  // 3. Measure initial physical viewport dimensions
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(2, win.devicePixelRatio || 1);
  const initCssW = Math.max(1, Math.round(rect.width || canvas.clientWidth || 1280));
  const initCssH = Math.max(1, Math.round(rect.height || canvas.clientHeight || 720));

  let negotiatedBackend: RenderBackendKind = 'webgpu';
  let negotiatedSimd: EngineSimdTier = initialSimdTier;

  // 4. Boot either Mode A (Dedicated Engine Worker + OffscreenCanvas) or Mode B (Main Thread)
  if (useModeA) {
    const offscreen = canvas.transferControlToOffscreen();
    worker = new Worker(new URL('./engine.worker.ts', import.meta.url), {
      type: 'module',
      name: '3engine-sim-render-worker',
    });

    let bootSettled = false;
    const readyPromise = new Promise<{
      backend: RenderBackendKind;
      simdTier: EngineSimdTier;
    }>((resolve, reject) => {
      if (!worker) return;
      worker.onmessage = (ev: MessageEvent<WorkerOutgoingMessage>): void => {
        const data = ev.data;
        if (data.type === 'READY') {
          bootSettled = true;
          resolve({ backend: data.backend, simdTier: data.simdTier });
        } else if (data.type === 'METRICS') {
          const waiter = pendingMetrics.get(data.requestId);
          if (waiter) {
            pendingMetrics.delete(data.requestId);
            waiter.resolve(data.metrics);
          }
        } else if (data.type === 'DISPOSED') {
          workerDisposedResolve?.();
          workerDisposedResolve = null;
        } else if (data.type === 'ERROR') {
          const err = new Error(data.message);
          rejectAllPendingMetrics(err);
          if (!bootSettled) {
            bootSettled = true;
            reject(err);
          } else {
            reportRuntimeError(err);
          }
        }
      };
      worker.onerror = (ev) => {
        const err = new Error(ev.message || 'Engine Worker uncaught error');
        rejectAllPendingMetrics(err);
        if (!bootSettled) {
          bootSettled = true;
          reject(err);
        } else {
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
    };
    worker.postMessage(initMsg, [offscreen]);

    const ready = await readyPromise;
    negotiatedBackend = ready.backend;
    negotiatedSimd = ready.simdTier;
  } else {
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
      onBeforeFrame: () => {
        if (!uiOverlay.isPaused()) {
          gamepadPoller.poll();
        }
      },
      onRuntimeError: reportRuntimeError,
    });
    negotiatedBackend = await mainThreadCore.init();
    negotiatedSimd = mainThreadCore.simdTier;
    mainThreadCore.startLoop();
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

  const dispatchViewportResize = (cssW: number, cssH: number, nextDpr: number): void => {
    const safeW = Math.max(1, Math.round(cssW));
    const safeH = Math.max(1, Math.round(cssH));
    if (safeW === lastCssW && safeH === lastCssH && nextDpr === lastDpr) return;
    lastCssW = safeW;
    lastCssH = safeH;
    lastDpr = nextDpr;

    if (worker) {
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

      const deviceBox = Array.isArray(entry.devicePixelContentBoxSize)
        ? entry.devicePixelContentBoxSize[0]
        : undefined;
      const contentBox = Array.isArray(entry.contentBoxSize)
        ? entry.contentBoxSize[0]
        : (entry.contentBoxSize as unknown as ResizeObserverSize | undefined);

      if (deviceBox && deviceBox.inlineSize > 0 && deviceBox.blockSize > 0) {
        cssW = deviceBox.inlineSize / rawDpr;
        cssH = deviceBox.blockSize / rawDpr;
      } else if (contentBox && contentBox.inlineSize > 0 && contentBox.blockSize > 0) {
        cssW = contentBox.inlineSize;
        cssH = contentBox.blockSize;
      } else if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
        cssW = entry.contentRect.width;
        cssH = entry.contentRect.height;
      }

      dispatchViewportResize(cssW, cssH, curDpr);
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

  // 5b. Tab visibility lifecycle: suspend audio & reset worker/core dt accumulator on hide/show
  const onVisibilityChange = (): void => {
    const hidden = Boolean(win.document.hidden);
    if (hidden) {
      suspendAudioSafe();
    } else if (!uiOverlay.isPaused()) {
      resumeAudioSafe();
    }
    if (worker) {
      const msg: WorkerIncomingMessage = { type: 'VISIBILITY', hidden };
      worker.postMessage(msg);
    } else if (mainThreadCore) {
      mainThreadCore.setVisibilityHidden(hidden);
    }
  };
  win.document.addEventListener('visibilitychange', onVisibilityChange);

  // 6. Lightweight Main-Thread Gamepad Poll Loop ONLY in Mode A (Mode B polls inside EngineRuntimeCore rAF!)
  let gamepadPollActive = useModeA;
  let gamepadRafId = 0;
  if (useModeA) {
    const pollGamepadLoop = (): void => {
      if (!gamepadPollActive) return;
      if (!uiOverlay.isPaused() && !win.document.hidden) {
        gamepadPoller.poll();
      }
      gamepadRafId = win.requestAnimationFrame(pollGamepadLoop);
    };
    gamepadRafId = win.requestAnimationFrame(pollGamepadLoop);
  }

  // 7. Canvas User Activation -> Raw Pointer Lock + AudioContext Resume
  const onCanvasClick = (): void => {
    if (uiOverlay.isPaused()) return;
    void audioHost?.resume();
    if (options.autoLockOnCanvasClick ?? true) {
      if (win.document.pointerLockElement !== canvas) {
        void pointerKeyboard.requestRawPointerLock(canvas);
      }
    }
  };
  canvas.addEventListener('click', onCanvasClick);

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
    async requestMetrics(): Promise<EngineRuntimeMetrics> {
      if (mainThreadCore) {
        return mainThreadCore.getMetricsSnapshot();
      }
      if (!worker) {
        throw new Error('Engine runtime has been disposed');
      }
      const requestId = nextMetricsReqId++;
      return new Promise<EngineRuntimeMetrics>((resolve, reject) => {
        pendingMetrics.set(requestId, { resolve, reject });
        const msg: WorkerIncomingMessage = { type: 'REQUEST_METRICS', requestId };
        worker!.postMessage(msg);
      });
    },
    async resumeAudio(): Promise<void> {
      await audioHost?.resume();
    },
    setPaused(paused: boolean): void {
      if (paused) {
        uiOverlay.pause();
      } else {
        uiOverlay.resume();
      }
    },
    setBusGain(busId: number, linearGain: number): void {
      setEngineBusGain(busId, linearGain);
    },
    async dispose(): Promise<void> {
      gamepadPollActive = false;
      if (gamepadRafId) {
        win.cancelAnimationFrame(gamepadRafId);
        gamepadRafId = 0;
      }
      win.document.removeEventListener('visibilitychange', onVisibilityChange);
      cleanupDprWatch?.();
      cleanupDprWatch = null;
      canvas.removeEventListener('click', onCanvasClick);
      resizeObserver?.disconnect();
      pointerKeyboard.detach();
      await webHidDualSense.disconnect();
      uiOverlay.dispose();

      rejectAllPendingMetrics(new Error('Engine runtime has been disposed'));

      if (worker) {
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
    },
  };
}
