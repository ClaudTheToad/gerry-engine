// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { bootstrapEngine } from '@gerry-engine/runtime/bootstrap';
import { parseEngineUrlFlags } from '@gerry-engine/runtime/flags';
import { EngineInspectorController } from '@gerry-engine/runtime/inspector';
import { EngineRuntimeCore } from '../src/runtime-core';
import type { EngineRuntimeMetrics, WorkerIncomingMessage } from '../src/types';

function createZeroMetrics(
  hostMode: 'worker-sab' | 'main-fallback' = 'worker-sab',
): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 2.0,
    gpuEncodeMs: 1.0,
    inputDrainUs: 30,
    gameplayUs: 100,
    simStepUs: 1500,
    audioFlushUs: 25,
    gpuSyncUs: 50,
    gpuEncodeUs: 900,
    p50SimStepMs: 2.0,
    p95SimStepMs: 2.8,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.3,
    frameIndex: 1,
    simTickCount: 1,
    totalEntities: 100,
    visibleInstances: 100,
    activeBuckets: 2,
    awakeBodies: 10,
    frameArenaUsedBytes: 1024,
    simHeapUsedBytes: 2048,
    lastAcousticRaysCast: 8,
    lastVoiceOcclusion: 0,
    wasmMemoryBytes: 16_777_216,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 0,
    audioQuantumUs: 0,
    audioUnderruns: 0,
    uploadBytesPerFrame: 4096,
    vramTexturesBytes: 0,
    cameraPosition: [0, 6, 26],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode,
    paused: false,
  };
}

function setupModeAEnvironment(WorkerCtor: unknown): () => void {
  const origIsolated = (window as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  const origWorker = (globalThis as { Worker?: unknown }).Worker;

  Object.defineProperty(window, 'crossOriginIsolated', { value: true, configurable: true });
  (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class MockOffscreenCanvas {
    width = 1280;
    height = 720;
  };
  (globalThis as { Worker?: unknown }).Worker = WorkerCtor;

  return () => {
    Object.defineProperty(window, 'crossOriginIsolated', {
      value: origIsolated,
      configurable: true,
    });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    (globalThis as { Worker?: unknown }).Worker = origWorker;
  };
}

function setupCanvasForModeA(canvas: HTMLCanvasElement): {
  exitSpy: ReturnType<typeof vi.fn>;
  requestPointerLockSpy: ReturnType<typeof vi.fn>;
  setLocked: (locked: boolean) => void;
} {
  let isLocked = false;
  Object.defineProperty(document, 'pointerLockElement', {
    get: () => (isLocked ? canvas : null),
    configurable: true,
  });
  const exitSpy = vi.fn(() => {
    isLocked = false;
    document.dispatchEvent(new Event('pointerlockchange'));
  });
  Object.defineProperty(document, 'exitPointerLock', {
    value: exitSpy,
    configurable: true,
  });

  const requestPointerLockSpy = vi.fn(async () => {
    isLocked = true;
    document.dispatchEvent(new Event('pointerlockchange'));
  });
  Object.assign(canvas, {
    transferControlToOffscreen: () => ({ width: 1280, height: 720 }),
    getBoundingClientRect: () => ({
      width: 1280,
      height: 720,
      top: 0,
      left: 0,
      right: 1280,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    requestPointerLock: requestPointerLockSpy,
  });
  return {
    exitSpy,
    requestPointerLockSpy,
    setLocked: (v: boolean) => {
      isLocked = v;
    },
  };
}

describe('Wave 1 + P2 Runtime Subpaths, Mobile Lite Wasm, World State Hash & IPC', () => {
  it('keeps flags.ts completely free of runtime-core and renderer-webgpu imports', () => {
    const flagsSrc = readFileSync(resolve(import.meta.dirname, '../src/flags.ts'), 'utf8');
    expect(flagsSrc).not.toMatch(/runtime-core|renderer-webgpu|['"]three['"]/);
    const parsed = parseEngineUrlFlags('?preset=mobile&dim=2&inspector=1');
    expect(parsed.quality).toBe('mobile-balanced');
    expect(parsed.inspector).toBe(true);
  });

  it('loads gerry_audio_dsp.lite.wasm for mobile-balanced (falling back cleanly to full) and sets 256 MiB texture budget', async () => {
    const posted: WorkerIncomingMessage[] = [];
    class FakeWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      postMessage(msg: WorkerIncomingMessage) {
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
      terminate() {}
    }

    const restore = setupModeAEnvironment(FakeWorker);
    const audioCalls: Array<{ url: unknown; profile: unknown }> = [];
    vi.spyOn(AudioEngineHost, 'create').mockImplementation(async (opts) => {
      audioCalls.push({ url: opts?.wasmUrlOrSource, profile: opts?.profile });
      if (String(opts?.wasmUrlOrSource).includes('.lite.wasm')) {
        throw new Error('404 lite wasm missing');
      }
      return {
        transport: new SabSpscAudioTransport(),
        context: {
          sampleRate: 48_000,
          state: 'running',
          addEventListener: () => {},
          removeEventListener: () => {},
        },
        detachSabProducer: () => {},
        resume: async () => {},
        close: async () => {},
      } as unknown as AudioEngineHost;
    });

    try {
      const canvas = document.createElement('canvas');
      const uiMount = document.createElement('div');
      setupCanvasForModeA(canvas);

      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'https://cdn.test/wasm',
        quality: 'mobile-balanced',
        workerFactory: () => new FakeWorker() as unknown as Worker,
      });

      expect(audioCalls).toEqual([
        { url: 'https://cdn.test/wasm/gerry_audio_dsp.lite.wasm', profile: 'lite' },
        { url: 'https://cdn.test/wasm/gerry_audio_dsp.wasm', profile: 'full' },
      ]);
      const initMsg = posted.find((m) => m.type === 'INIT') as
        | Extract<WorkerIncomingMessage, { type: 'INIT' }>
        | undefined;
      expect(initMsg?.maxTextureVramBytes).toBe(256 * 1024 * 1024);

      await handle.dispose();
    } finally {
      vi.restoreAllMocks();
      restore();
    }
  });

  it('wires setAutoLockOnCanvasClick, readWorldStateHash, setGtaoEnabled, setDynamicLights, setProjectedDecals, and Inspector across Mode A worker IPC', async () => {
    const posted: WorkerIncomingMessage[] = [];
    class FakeWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      postMessage(msg: WorkerIncomingMessage) {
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
        } else if (msg.type === 'REQUEST_WORLD_STATE_HASH') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'WORLD_STATE_HASH',
                requestId: msg.requestId,
                hash: '0xdeadbeefcafebabe',
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }
      terminate() {}
    }

    const restore = setupModeAEnvironment(FakeWorker);
    vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      transport: new SabSpscAudioTransport(),
      context: {
        sampleRate: 48_000,
        state: 'running',
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      detachSabProducer: () => {},
      resume: async () => {},
      close: async () => {},
    } as unknown as AudioEngineHost);

    try {
      const canvas = document.createElement('canvas');
      const uiMount = document.createElement('div');
      const lockStub = setupCanvasForModeA(canvas);

      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'https://cdn.test/wasm',
        inspector: true,
        workerFactory: () => new FakeWorker() as unknown as Worker,
      });

      expect(handle.touchControls).toBeDefined();
      expect(handle.gamepadPoller).toBeDefined();
      expect(handle.webHidDualSense).toBeDefined();

      // Default auto-lock requests pointer lock on click
      canvas.dispatchEvent(new MouseEvent('click'));
      await new Promise((r) => setTimeout(r, 0));
      expect(lockStub.requestPointerLockSpy).toHaveBeenCalledTimes(1);

      // Disabling autoLock exits pointer lock without pausing UI and suppresses subsequent click locks
      handle.setAutoLockOnCanvasClick(false);
      expect(lockStub.exitSpy).toHaveBeenCalledTimes(1);
      expect(handle.uiOverlay.isPaused()).toBe(false);
      canvas.dispatchEvent(new MouseEvent('click'));
      await new Promise((r) => setTimeout(r, 0));
      expect(lockStub.requestPointerLockSpy).toHaveBeenCalledTimes(1);

      // Worker IPC hooks
      handle.setGtaoEnabled(false);
      handle.setDynamicLights([
        { type: 'point', position: [1, 2, 3], color: 0xffaa00, intensity: 4, radius: 10 },
      ]);
      handle.setProjectedDecals([
        { position: [0, 0, 0], halfExtents: [1, 0.5, 1] },
      ]);
      expect(await handle.readWorldStateHash()).toBe('0xdeadbeefcafebabe');

      expect(posted.some((m) => m.type === 'SET_GTAO_ENABLED' && m.enabled === false)).toBe(true);
      expect(posted.some((m) => m.type === 'SET_DYNAMIC_LIGHTS' && m.lights.length === 1)).toBe(true);
      expect(posted.some((m) => m.type === 'SET_PROJECTED_DECALS' && m.decals.length === 1)).toBe(true);

      // Inspector optional forwarding
      const inspector = handle.inspector as EngineInspectorController;
      expect(inspector).toBeDefined();
      expect(await inspector.requestWorldStateHash()).toBe('0xdeadbeefcafebabe');
      inspector.setGtaoEnabled(true);
      expect(posted.some((m) => m.type === 'SET_GTAO_ENABLED' && m.enabled === true)).toBe(true);

      await handle.dispose();
    } finally {
      vi.restoreAllMocks();
      restore();
    }
  });

  it('formats 64-bit unsigned hex world state hash from sim_state_hash_hi/lo in EngineRuntimeCore', () => {
    const fakeCore = {
      simExports: {
        sim_state_hash_hi: () => 0x0a1b2c3d,
        sim_state_hash_lo: () => 0xf0e1d2c3,
      },
    };
    const hash = EngineRuntimeCore.prototype.readWorldStateHash.call(fakeCore);
    expect(hash).toBe('0x0a1b2c3df0e1d2c3');

    const fallbackHash = EngineRuntimeCore.prototype.readWorldStateHash.call({
      simExports: {},
    });
    expect(fallbackHash).toBe('0x0000000000000000');
  });
});
