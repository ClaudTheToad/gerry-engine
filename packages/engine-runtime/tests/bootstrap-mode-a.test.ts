// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { AudioBusId } from '@3engine/abi';
import { AudioEngineHost, SabSpscAudioTransport } from '@3engine/audio-host';
import { GamepadPoller } from '@3engine/platform-input';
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
    lastAcousticRaysCast: 32,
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

describe('@3engine/engine-runtime Mode A SPSC SAB producer ownership & lifecycle', () => {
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
      capturedOnProcessorError = opts.onProcessorError;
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
});
