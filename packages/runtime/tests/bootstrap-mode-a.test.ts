// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { AudioBusId } from '@gerry-engine/abi';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { GamepadPoller } from '@gerry-engine/platform-input';
import {
  bootstrapEngine,
  type EngineRuntimeMetrics,
  type WorkerIncomingMessage,
} from '../src/index';

function createZeroMetrics(): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 2.5,
    gpuEncodeMs: 1.2,
    inputDrainUs: 50,
    gameplayUs: 200,
    simStepUs: 1800,
    audioFlushUs: 40,
    gpuSyncUs: 80,
    gpuEncodeUs: 1200,
    p50SimStepMs: 2.5,
    p95SimStepMs: 3.5,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.4,
    frameIndex: 1,
    simTickCount: 1,
    totalEntities: 50_000,
    visibleInstances: 20_000,
    activeBuckets: 16,
    awakeBodies: 1_500,
    frameArenaUsedBytes: 4_096,
    simHeapUsedBytes: 8_192,
    lastAcousticRaysCast: 32,
    lastVoiceOcclusion: 0,
    wasmMemoryBytes: 33_554_432,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 0,
    audioQuantumUs: 0,
    audioUnderruns: 0,
    uploadBytesPerFrame: 640_000,
    vramTexturesBytes: 0,
    cameraPosition: [0, 7.5, 30],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
  };
}

interface MockAudioContextLike {
  state: AudioContextState;
  listeners: Map<string, Set<() => void>>;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
  emit(type: string): void;
}

function createMockAudioContext(initialState: AudioContextState = 'running'): MockAudioContextLike {
  const listeners = new Map<string, Set<() => void>>();
  return {
    state: initialState,
    listeners,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
}

function setupModeAEnvironment(
  WorkerCtor: unknown,
): () => void {
  const origCrossOriginIsolated = (window as { crossOriginIsolated?: boolean })
    .crossOriginIsolated;
  const origOffscreenCanvas = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  const origWorker = (globalThis as { Worker?: unknown }).Worker;

  Object.defineProperty(window, 'crossOriginIsolated', {
    value: true,
    configurable: true,
  });
  (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class MockOffscreenCanvas {};
  (globalThis as { Worker?: unknown }).Worker = WorkerCtor;

  return () => {
    Object.defineProperty(window, 'crossOriginIsolated', {
      value: origCrossOriginIsolated,
      configurable: true,
    });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreenCanvas;
    (globalThis as { Worker?: unknown }).Worker = origWorker;
  };
}

function mountCanvas(idSuffix: string): { canvas: HTMLCanvasElement; uiMount: HTMLElement } {
  document.body.innerHTML = `<canvas id="c-${idSuffix}"></canvas><div id="u-${idSuffix}"></div>`;
  const canvas = document.getElementById(`c-${idSuffix}`) as HTMLCanvasElement;
  const uiMount = document.getElementById(`u-${idSuffix}`) as HTMLElement;
  (
    canvas as unknown as { transferControlToOffscreen: () => OffscreenCanvas }
  ).transferControlToOffscreen = () => ({ width: 1280, height: 720 }) as OffscreenCanvas;
  return { canvas, uiMount };
}

describe('@gerry-engine/runtime Mode A SPSC SAB producer ownership & lifecycle', () => {
  it('detaches Main Thread SAB producer BEFORE posting Worker INIT (both AudioEngineHost and silent fallback)', async () => {
    const callOrder: string[] = [];
    const postedMessages: WorkerIncomingMessage[] = [];
    let sabAtPostMessageDetached = false;

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;

      public postMessage(msg: WorkerIncomingMessage): void {
        postedMessages.push(msg);
        if (msg.type === 'INIT') {
          callOrder.push('worker.postMessage(INIT)');
          sabAtPostMessageDetached = activeTransport.isProducerDetached;
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: createZeroMetrics(),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }

      public terminate(): void {}
    }

    const activeTransport = new SabSpscAudioTransport();
    const detachHostSpy = vi.fn(() => {
      callOrder.push('audioHost.detachSabProducer');
      activeTransport.detachProducer();
    });
    const closeHostSpy = vi.fn().mockResolvedValue(undefined);

    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockImplementation(async () => {
      return {
        context: createMockAudioContext('running'),
        transport: activeTransport,
        detachSabProducer: detachHostSpy,
        resume: vi.fn().mockResolvedValue(undefined),
        suspend: vi.fn().mockResolvedValue(undefined),
        close: closeHostSpy,
      } as unknown as AudioEngineHost;
    });

    const restoreEnv = setupModeAEnvironment(MockWorker);

    try {
      // 1. Primary AudioEngineHost Mode A handoff
      const { canvas: canvas1, uiMount: ui1 } = mountCanvas('1');
      const handle1 = await bootstrapEngine({
        canvas: canvas1,
        uiMount: ui1,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });

      expect(handle1.hostMode).toBe('worker-sab');
      expect(detachHostSpy).toHaveBeenCalledOnce();
      expect(sabAtPostMessageDetached).toBe(true);
      expect(activeTransport.isProducerDetached).toBe(true);
      expect(callOrder).toEqual(['audioHost.detachSabProducer', 'worker.postMessage(INIT)']);
      const initMsg = postedMessages.find((m) => m.type === 'INIT');
      expect(initMsg?.type).toBe('INIT');
      if (initMsg?.type === 'INIT') {
        expect(initMsg.audioRingSab).toBe(activeTransport.sharedRingBuffer);
        expect(initMsg.audioSuspended).toBe(false);
      }
      // Initial UI mixer bus gains (including Master bus = 5) are replayed cleanly after READY
      const busGainMsgs = postedMessages.filter((m) => m.type === 'SET_BUS_GAIN');
      expect(busGainMsgs.some((m) => m.busId === AudioBusId.Master && m.linearGain === 1)).toBe(
        true,
      );
      expect(busGainMsgs.some((m) => m.busId === AudioBusId.Music && m.linearGain === 0.75)).toBe(
        true,
      );
      await handle1.dispose();

      // 2. Silent-fallback SabSpscAudioTransport Mode A handoff (when AudioEngineHost.create rejects)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      createAudioSpy.mockRejectedValueOnce(new Error('Simulated AudioWorklet failure'));
      const detachProtoSpy = vi.spyOn(SabSpscAudioTransport.prototype, 'detachProducer');
      callOrder.length = 0;

      const { canvas: canvas2, uiMount: ui2 } = mountCanvas('2');
      const handle2 = await bootstrapEngine({
        canvas: canvas2,
        uiMount: ui2,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });

      expect(handle2.hostMode).toBe('worker-sab');
      expect(handle2.audioHost).toBeNull();
      expect(detachProtoSpy).toHaveBeenCalledTimes(1);
      await handle2.dispose();
      detachProtoSpy.mockRestore();
      warnSpy.mockRestore();
    } finally {
      createAudioSpy.mockRestore();
      restoreEnv();
    }
  });

  it('propagates Mode A AUDIO_SUSPENDED on INIT & context statechange, wires onProcessorError, and cleans up listener on dispose', async () => {
    const posted: WorkerIncomingMessage[] = [];
    const runtimeErrors: Error[] = [];
    let capturedOnProcessorError: ((err: Error) => void) | undefined;

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;

      public postMessage(msg: WorkerIncomingMessage): void {
        posted.push(msg);
        if (msg.type === 'INIT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: createZeroMetrics(),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }

      public terminate(): void {}
    }

    const mockCtx = createMockAudioContext('suspended');
    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockImplementation(async (opts) => {
      capturedOnProcessorError = opts?.onProcessorError;
      return {
        context: mockCtx,
        transport,
        detachSabProducer: () => transport.detachProducer(),
        resume: vi.fn(async () => {
          mockCtx.state = 'running';
          mockCtx.emit('statechange');
        }),
        suspend: vi.fn(async () => {
          mockCtx.state = 'suspended';
          mockCtx.emit('statechange');
        }),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as AudioEngineHost;
    });

    const restoreEnv = setupModeAEnvironment(MockWorker);

    try {
      const { canvas, uiMount } = mountCanvas('audio-susp');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
        onRuntimeError: (err) => runtimeErrors.push(err),
      });

      const initMsg = posted.find((m) => m.type === 'INIT');
      expect(initMsg?.type === 'INIT' && initMsg.audioSuspended).toBe(true);

      // Context transitions to running -> worker receives AUDIO_SUSPENDED { suspended: false }
      mockCtx.state = 'running';
      mockCtx.emit('statechange');
      expect(posted.some((m) => m.type === 'AUDIO_SUSPENDED' && m.suspended === false)).toBe(true);

      // Context transitions back to suspended -> worker receives AUDIO_SUSPENDED { suspended: true }
      mockCtx.state = 'suspended';
      mockCtx.emit('statechange');
      expect(posted.some((m) => m.type === 'AUDIO_SUSPENDED' && m.suspended === true)).toBe(true);

      // Fatal AudioWorklet processor error propagates cleanly to onRuntimeError
      expect(typeof capturedOnProcessorError).toBe('function');
      capturedOnProcessorError!(new Error('AudioWorklet fatal trap'));
      expect(runtimeErrors.map((e) => e.message)).toContain('AudioWorklet fatal trap');

      await handle.dispose();
      expect(mockCtx.listeners.get('statechange')?.size ?? 0).toBe(0);
    } finally {
      createAudioSpy.mockRestore();
      restoreEnv();
    }
  });

  it('enforces initTimeoutMs on Mode A worker READY handshake, terminates worker, and rolls back resources', async () => {
    vi.useFakeTimers();
    const terminateSpy = vi.fn();
    const closeHostSpy = vi.fn().mockResolvedValue(undefined);
    const mockCtx = createMockAudioContext('running');

    class HangingWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      public postMessage(): void {
        // Intentionally never replies with READY
      }
      public terminate = terminateSpy;
    }

    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: mockCtx,
      transport,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn().mockResolvedValue(undefined),
      suspend: vi.fn().mockResolvedValue(undefined),
      close: closeHostSpy,
    } as unknown as AudioEngineHost);

    const restoreEnv = setupModeAEnvironment(HangingWorker);

    try {
      const { canvas, uiMount } = mountCanvas('timeout');
      const bootPromise = bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
        initTimeoutMs: 250,
      });
      const rejection = expect(bootPromise).rejects.toThrow(/Timed out after 250ms/i);

      await vi.advanceTimersByTimeAsync(260);
      await rejection;

      expect(terminateSpy).toHaveBeenCalledOnce();
      expect(closeHostSpy).toHaveBeenCalledOnce();
      expect(mockCtx.listeners.get('statechange')?.size ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
      createAudioSpy.mockRestore();
      restoreEnv();
    }
  });

  it('propagates initial document.hidden === true at boot and gates gamepad polling on window blur/focus', async () => {
    const posted: WorkerIncomingMessage[] = [];
    const origHiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;

      public postMessage(msg: WorkerIncomingMessage): void {
        posted.push(msg);
        if (msg.type === 'INIT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: createZeroMetrics(),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }

      public terminate(): void {}
    }

    const mockCtx = createMockAudioContext('running');
    const suspendSpy = vi.fn().mockResolvedValue(undefined);
    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: mockCtx,
      transport,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn().mockResolvedValue(undefined),
      suspend: suspendSpy,
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioEngineHost);

    const pollSpy = vi.spyOn(GamepadPoller.prototype, 'poll');
    const restoreEnv = setupModeAEnvironment(MockWorker);

    try {
      // Simulate opening tab in background (`document.hidden === true` at boot)
      Object.defineProperty(document, 'hidden', {
        value: true,
        configurable: true,
      });

      const { canvas, uiMount } = mountCanvas('hidden-blur');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });

      // Initial hidden state MUST be sent to worker immediately at boot without waiting for visibilitychange
      expect(posted.some((m) => m.type === 'VISIBILITY' && m.hidden === true)).toBe(true);
      expect(suspendSpy).toHaveBeenCalled();

      // Now unhide and focus, then blur window -> gamepad poll must receive windowFocused === false & flush actions
      Object.defineProperty(document, 'hidden', {
        value: false,
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));

      const flushSpy = vi.spyOn(handle.inputTransport, 'flushAllHeldActions');
      pollSpy.mockClear();
      window.dispatchEvent(new Event('blur'));

      expect(pollSpy).toHaveBeenCalledWith(false, false);
      expect(flushSpy).toHaveBeenCalled();

      await handle.dispose();
    } finally {
      pollSpy.mockRestore();
      createAudioSpy.mockRestore();
      if (origHiddenDesc) {
        Object.defineProperty(document, 'hidden', origHiddenDesc);
      } else {
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      }
      restoreEnv();
    }
  });

  it('handles post-READY worker crash cleanly (stops gamepad rAF, terminates worker, fast-fails requestMetrics & skips 500ms dispose wait, idempotent dispose)', async () => {
    const terminateSpy = vi.fn();
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame');
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 42);
    const runtimeErrors: Error[] = [];
    let workerInstance!: {
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: ((ev: ErrorEvent) => void) | null;
      onmessageerror: (() => void) | null;
    };

    class CrashableWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;

      public constructor() {
        workerInstance = this;
      }

      public postMessage(msg: WorkerIncomingMessage): void {
        if (msg.type === 'INIT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: createZeroMetrics(),
              },
            } as MessageEvent);
          });
        }
      }

      public terminate = terminateSpy;
    }

    const mockCtx = createMockAudioContext('running');
    const closeHostSpy = vi.fn().mockResolvedValue(undefined);
    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: mockCtx,
      transport,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn().mockResolvedValue(undefined),
      suspend: vi.fn().mockResolvedValue(undefined),
      close: closeHostSpy,
    } as unknown as AudioEngineHost);

    const restoreEnv = setupModeAEnvironment(CrashableWorker);

    try {
      const { canvas, uiMount } = mountCanvas('worker-crash');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
        onRuntimeError: (err) => runtimeErrors.push(err),
      });

      expect(rafSpy).toHaveBeenCalled();

      // Trigger post-READY fatal worker error
      workerInstance.onmessage?.({
        data: { type: 'ERROR', message: 'GPU device lost (WebGPU): TDR reset' },
      } as MessageEvent);

      expect(terminateSpy).toHaveBeenCalledOnce();
      expect(cancelRafSpy).toHaveBeenCalledWith(42);
      expect(runtimeErrors.map((e) => e.message)).toContain(
        'GPU device lost (WebGPU): TDR reset',
      );

      // requestMetrics and probeAssetStreaming fast-fail immediately without 5s/15s hang
      await expect(handle.requestMetrics()).rejects.toThrow(/GPU device lost/i);
      await expect(
        handle.probeAssetStreaming({ ktx2Url: '/e2e-assets/test.ktx2' }),
      ).rejects.toThrow(/GPU device lost/i);

      // dispose() resolves immediately (no 500ms DISPOSED timeout) and is idempotent under concurrent calls
      const t0 = performance.now();
      const [r1, r2] = [handle.dispose(), handle.dispose()];
      expect(r1).toBe(r2);
      await Promise.all([r1, r2]);
      expect(performance.now() - t0).toBeLessThan(250);
      expect(closeHostSpy).toHaveBeenCalledOnce();
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      createAudioSpy.mockRestore();
      restoreEnv();
    }
  });

  it('forwards ResizeObserver fractional DPR & matchMedia DPR changes, auto-pauses on pointer lock loss, and exits pointer lock on pause', async () => {
    const posted: WorkerIncomingMessage[] = [];
    const hooks: {
      resizeCb: ResizeObserverCallback | null;
      mqlChangeListener: (() => void) | null;
    } = { resizeCb: null, mqlChangeListener: null };

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;

      public postMessage(msg: WorkerIncomingMessage): void {
        posted.push(msg);
        if (msg.type === 'INIT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: createZeroMetrics(),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }

      public terminate(): void {}
    }

    const origRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    const origMatchMedia = window.matchMedia;
    const origDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    const origPlEl = Object.getOwnPropertyDescriptor(document, 'pointerLockElement');
    const origExitPl = document.exitPointerLock;

    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class MockRO {
      public constructor(cb: ResizeObserverCallback) {
        hooks.resizeCb = cb;
      }
      public observe(): void {}
      public disconnect(): void {}
    };
    Object.defineProperty(window, 'devicePixelRatio', { value: 1.25, configurable: true });
    window.matchMedia = vi.fn(() => ({
      matches: true,
      media: '',
      onchange: null,
      addEventListener: (_type: string, fn: () => void) => {
        hooks.mqlChangeListener = fn;
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    const exitPointerLockSpy = vi.fn();
    document.exitPointerLock = exitPointerLockSpy;

    const mockCtx = createMockAudioContext('running');
    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: mockCtx,
      transport,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn().mockResolvedValue(undefined),
      suspend: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioEngineHost);

    const restoreEnv = setupModeAEnvironment(MockWorker);

    try {
      const { canvas, uiMount } = mountCanvas('ro-pl');
      canvas.getBoundingClientRect = () =>
        ({ width: 1280, height: 720, top: 0, left: 0, bottom: 720, right: 1280, x: 0, y: 0, toJSON: () => {} }) as DOMRect;

      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });

      // 1. ResizeObserver fractional Windows 125% DPR (1601x901 physical = 1280.8x720.8 CSS)
      //    preserves exact physical pixel counts without double-rounding blur
      hooks.resizeCb?.(
        [
          {
            devicePixelContentBoxSize: [{ inlineSize: 1601, blockSize: 901 }],
            contentBoxSize: [{ inlineSize: 1280.8, blockSize: 720.8 }],
            contentRect: { width: 1280.8, height: 720.8 },
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
      const roMsg = posted.filter((m) => m.type === 'RESIZE').at(-1);
      expect(roMsg?.type).toBe('RESIZE');
      if (roMsg?.type === 'RESIZE') {
        expect(Math.floor(roMsg.width * roMsg.pixelRatio)).toBe(1601);
        expect(Math.floor(roMsg.height * roMsg.pixelRatio)).toBe(901);
      }

      // 2. matchMedia DPR change (e.g. moving window to 2x display) dispatches updated pixelRatio
      Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
      hooks.mqlChangeListener?.();
      const dprMsg = posted.filter((m) => m.type === 'RESIZE').at(-1);
      expect(dprMsg?.type === 'RESIZE' && dprMsg.pixelRatio).toBe(2);

      // 3. Pointer lock loss auto-pauses UI & notifies worker
      Object.defineProperty(document, 'pointerLockElement', { value: canvas, configurable: true });
      document.dispatchEvent(new Event('pointerlockchange'));
      Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
      document.dispatchEvent(new Event('pointerlockchange'));
      expect(handle.uiOverlay.isPaused()).toBe(true);
      expect(posted.some((m) => m.type === 'PAUSE' && m.paused === true)).toBe(true);

      // 4. Pausing while pointer-locked invokes document.exitPointerLock()
      handle.setPaused(false);
      Object.defineProperty(document, 'pointerLockElement', { value: canvas, configurable: true });
      document.dispatchEvent(new Event('pointerlockchange'));
      handle.setPaused(true);
      expect(exitPointerLockSpy).toHaveBeenCalledOnce();

      await handle.dispose();
    } finally {
      createAudioSpy.mockRestore();
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = origRO;
      window.matchMedia = origMatchMedia;
      if (origDpr) {
        Object.defineProperty(window, 'devicePixelRatio', origDpr);
      }
      if (origPlEl) {
        Object.defineProperty(document, 'pointerLockElement', origPlEl);
      } else {
        Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
      }
      document.exitPointerLock = origExitPl;
      restoreEnv();
    }
  });

  it('boots Mode B (main-fallback), buffers F3 HUD toggle during async init, and rolls back cleanly on Mode B init failure', async () => {
    const runtimeCoreMod = await import('../src/runtime-core');
    const mockCtx = createMockAudioContext('running');
    const closeHostSpy = vi.fn().mockResolvedValue(undefined);
    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: mockCtx,
      transport,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn().mockResolvedValue(undefined),
      suspend: vi.fn().mockResolvedValue(undefined),
      close: closeHostSpy,
    } as unknown as AudioEngineHost);

    // 1. Successful Mode B boot + buffered F3 HUD toggle while init() is awaiting
    let resolveInit!: (b: 'webgl2') => void;
    const initSpy = vi
      .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'init')
      .mockImplementationOnce(
        () =>
          new Promise<'webgl2'>((r) => {
            resolveInit = r;
          }),
      );
    const startLoopSpy = vi
      .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'startLoop')
      .mockImplementation(() => {});
    const setHudSpy = vi
      .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setHudEnabled')
      .mockImplementation(() => {});
    const setBusSpy = vi
      .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setBusGain')
      .mockImplementation(() => {});
    const coreDisposeSpy = vi
      .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'dispose')
      .mockResolvedValue(undefined);

    try {
      const { canvas, uiMount } = mountCanvas('mode-b-ok');
      const bootPromise = bootstrapEngine({
        canvas,
        uiMount,
        forceModeB: true,
        forceWebGL: true,
        enableHud: true,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });

      // Wait until EngineRuntimeCore.init() is pending, then dispatch F3 before boot completes
      await vi.waitFor(() => expect(initSpy).toHaveBeenCalledTimes(1));
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F3', bubbles: true }));

      resolveInit('webgl2');
      const handle = await bootPromise;
      expect(handle.hostMode).toBe('main-fallback');
      expect(handle.backend).toBe('webgl2');
      expect(startLoopSpy).toHaveBeenCalledOnce();
      expect(setBusSpy).toHaveBeenCalled();
      expect(setHudSpy).toHaveBeenCalledWith(false);
      await handle.dispose();
      expect(coreDisposeSpy).toHaveBeenCalledOnce();

      // 2. Mode B init() rejection rolls back audioHost, UI overlay, and runtimeCore cleanly
      initSpy.mockRejectedValueOnce(new Error('Simulated WebGL2 failure'));
      const { canvas: cFail, uiMount: uFail } = mountCanvas('mode-b-fail');
      await expect(
        bootstrapEngine({
          canvas: cFail,
          uiMount: uFail,
          forceModeB: true,
          forceWebGL: true,
          wasmBaseUrl: 'http://127.0.0.1/wasm',
        }),
      ).rejects.toThrow(/Simulated WebGL2 failure/);
      expect(closeHostSpy).toHaveBeenCalledTimes(2);
      expect(uFail.querySelector('.ge-pause-scrim')).toBeNull();
      expect(mockCtx.listeners.get('statechange')?.size ?? 0).toBe(0);
    } finally {
      initSpy.mockRestore();
      startLoopSpy.mockRestore();
      setHudSpy.mockRestore();
      setBusSpy.mockRestore();
      coreDisposeSpy.mockRestore();
      createAudioSpy.mockRestore();
    }
  });
});
