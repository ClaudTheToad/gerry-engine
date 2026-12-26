// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { AudioEngineHost, SabSpscAudioTransport } from '@3engine/audio-host';
import { bootstrapEngine, type EngineRuntimeMetrics, type WorkerIncomingMessage } from '../src/index';

function createZeroMetrics(): EngineRuntimeMetrics {
  return {
    hostMode: 'worker-sab',
    backend: 'webgpu',
    simdTier: 'simd128',
    frameIndex: 1,
    totalEntities: 50_000,
    awakeBodies: 1_500,
    visibleInstances: 20_000,
    activeBuckets: 16,
    wasmMemoryBytes: 33_554_432,
    memoryGrowCount: 0,
    p50SimStepMs: 2.5,
    p95SimStepMs: 3.5,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    lastFrameTimeMs: 8.33,
    smoothedFps: 120,
    lastUploadBytes: 640_000,
    activeAudioVoices: 0,
    audioQuantumUs: 0,
    emittedAudioPacketsTotal: 0,
    cameraPosition: [0, 7.5, 30],
    cameraQuat: [0, 0, 0, 1],
  };
}

describe('@3engine/engine-runtime Mode A SPSC SAB producer ownership handoff', () => {
  it('detaches Main Thread SAB producer BEFORE posting Worker INIT (both AudioEngineHost and silent fallback)', async () => {
    const origCrossOriginIsolated = (window as { crossOriginIsolated?: boolean })
      .crossOriginIsolated;
    const origOffscreenCanvas = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    const origWorker = (globalThis as { Worker?: unknown }).Worker;

    const callOrder: string[] = [];
    let lastInitMsg: WorkerIncomingMessage | null = null;
    let sabAtPostMessageDetached = false;

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;

      public postMessage(msg: WorkerIncomingMessage): void {
        if (msg.type === 'INIT') {
          lastInitMsg = msg;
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

    let activeTransport = new SabSpscAudioTransport();
    const detachHostSpy = vi.fn(() => {
      callOrder.push('audioHost.detachSabProducer');
      activeTransport.detachProducer();
    });
    const closeHostSpy = vi.fn().mockResolvedValue(undefined);

    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockImplementation(async () => {
      return {
        transport: activeTransport,
        detachSabProducer: detachHostSpy,
        resume: vi.fn().mockResolvedValue(undefined),
        suspend: vi.fn().mockResolvedValue(undefined),
        close: closeHostSpy,
      } as unknown as AudioEngineHost;
    });

    Object.defineProperty(window, 'crossOriginIsolated', {
      value: true,
      configurable: true,
    });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class MockOffscreenCanvas {};
    (globalThis as { Worker?: unknown }).Worker = MockWorker;

    try {
      // 1. Primary AudioEngineHost Mode A handoff
      document.body.innerHTML = '<canvas id="c1"></canvas><div id="u1"></div>';
      const canvas1 = document.getElementById('c1') as HTMLCanvasElement;
      const ui1 = document.getElementById('u1') as HTMLElement;
      (
        canvas1 as unknown as { transferControlToOffscreen: () => OffscreenCanvas }
      ).transferControlToOffscreen = () => ({ width: 1280, height: 720 }) as OffscreenCanvas;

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
      expect(lastInitMsg?.type).toBe('INIT');
      if (lastInitMsg?.type === 'INIT') {
        expect(lastInitMsg.audioRingSab).toBe(activeTransport.sharedRingBuffer);
      }
      await handle1.dispose();

      // 2. Silent-fallback SabSpscAudioTransport Mode A handoff (when AudioEngineHost.create rejects)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      createAudioSpy.mockRejectedValueOnce(new Error('Simulated AudioWorklet failure'));
      const detachProtoSpy = vi.spyOn(SabSpscAudioTransport.prototype, 'detachProducer');
      callOrder.length = 0;

      document.body.innerHTML = '<canvas id="c2"></canvas><div id="u2"></div>';
      const canvas2 = document.getElementById('c2') as HTMLCanvasElement;
      const ui2 = document.getElementById('u2') as HTMLElement;
      (
        canvas2 as unknown as { transferControlToOffscreen: () => OffscreenCanvas }
      ).transferControlToOffscreen = () => ({ width: 1280, height: 720 }) as OffscreenCanvas;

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
      Object.defineProperty(window, 'crossOriginIsolated', {
        value: origCrossOriginIsolated,
        configurable: true,
      });
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreenCanvas;
      (globalThis as { Worker?: unknown }).Worker = origWorker;
    }
  });
});
