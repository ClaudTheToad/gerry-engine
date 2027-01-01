// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GERRY_ABI_LAYOUT_HASH_HEX, GERRY_ABI_VERSION } from '@gerry-engine/abi';
import { AudioEngineHost } from '@gerry-engine/audio-host/host';
import { bootstrapEngine } from '@gerry-engine/runtime/bootstrap';
import type {
  BugReportRuntimeCapture,
  EngineRuntimeMetrics,
  WorkerIncomingMessage,
} from '../src/types';

function makeFakeMetrics(overrides: Partial<EngineRuntimeMetrics> = {}): EngineRuntimeMetrics {
  return {
    fps: 60,
    frameTimeMs: 16.67,
    simStepMs: 1.2,
    gpuEncodeMs: 0.9,
    inputDrainUs: 15,
    gameplayUs: 110,
    simStepUs: 1200,
    audioFlushUs: 40,
    gpuSyncUs: 90,
    gpuEncodeUs: 900,
    p50SimStepMs: 1.1,
    frameIndex: 0,
    simTickCount: 0,
    p95SimStepMs: 1.4,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.3,
    totalEntities: 4,
    visibleInstances: 4,
    activeBuckets: 1,
    awakeBodies: 1,
    frameArenaUsedBytes: 2048,
    simHeapUsedBytes: 4096,
    lastAcousticRaysCast: 8,
    lastVoiceOcclusion: 0,
    wasmMemoryBytes: 33_554_432,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 0,
    audioQuantumUs: 0,
    audioUnderruns: 0,
    uploadBytesPerFrame: 0,
    vramTexturesBytes: 0,
    cameraPosition: [0, 5, 10],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
    simP95Us: 1200,
    encodeP95Us: 400,
    postRebuildMissCount: 0,
    polishResidencyInFlight: 0,
    gpuDeviceLostCount: 0,
    gpuDeviceRecoveryCount: 0,
    ...overrides,
  };
}

function setupModeAEnv(WorkerCtor: unknown): () => void {
  const origIso = (window as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  const origWorker = (globalThis as { Worker?: unknown }).Worker;
  Object.defineProperty(window, 'crossOriginIsolated', { value: true, configurable: true });
  (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class MockOffscreenCanvas {};
  (globalThis as { Worker?: unknown }).Worker = WorkerCtor;
  return () => {
    Object.defineProperty(window, 'crossOriginIsolated', { value: origIso, configurable: true });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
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

describe('@gerry-engine/runtime v0.6.6 Bootstrap Robustness (W2-2, W2-4, W3-2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('W2-2: capture-phase unlock survives touch.ts preventDefault/stopPropagation, recovers iOS interrupted AudioContext, and keeps ge_vram_canary armed for 60 steady frames', async () => {
    let metricFrame = 0;
    let workerInst!: {
      onmessage: ((ev: MessageEvent) => void) | null;
    };

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      constructor() {
        workerInst = this;
      }
      postMessage(msg: WorkerIncomingMessage): void {
        if (msg.type === 'INIT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: makeFakeMetrics({ frameIndex: 0 }),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'REQUEST_METRICS') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'METRICS',
                requestId: msg.requestId,
                metrics: makeFakeMetrics({ frameIndex: metricFrame }),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }
      terminate(): void {}
    }

    const listeners = new Map<string, Set<() => void>>();
    const resumeSpy = vi.fn(async () => {
      mockCtx.state = 'running';
    });
    const mockCtx = {
      state: 'suspended' as AudioContextState | 'interrupted',
      sampleRate: 48_000,
      resume: resumeSpy,
      addEventListener(type: string, fn: () => void) {
        let s = listeners.get(type);
        if (!s) {
          s = new Set();
          listeners.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
    };
    const mockAudioHost = {
      context: mockCtx as unknown as AudioContext,
      transport: {} as never,
      uploader: undefined,
      ringSharedBuffer: null,
      ensureUploader: vi.fn().mockResolvedValue(undefined),
      detachSabProducer: vi.fn(),
      setMasterGain: vi.fn(),
      resume: () => mockCtx.resume(),
      close: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(AudioEngineHost, 'create').mockResolvedValue(mockAudioHost as never);

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const restoreEnv = setupModeAEnv(MockWorker);

    try {
      const { canvas, uiMount } = mountCanvas('w22-unlock');
      // Simulate bubble-phase gesture interception before unlock listener would see bubbled events
      canvas.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });

      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        workerFactory: () => new MockWorker() as unknown as Worker,
      });

      // Zero polling intervals leaked
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // Canary MUST stay armed right after READY and before 60 steady frames
      expect(window.localStorage.getItem('ge_vram_canary')).not.toBeNull();
      metricFrame = 30;
      await handle.requestMetrics();
      expect(window.localStorage.getItem('ge_vram_canary')).not.toBeNull();

      // Reaching >= 60 steady frames clears ge_vram_canary cleanly
      metricFrame = 60;
      await handle.requestMetrics();
      expect(window.localStorage.getItem('ge_vram_canary')).toBeNull();

      // Recoverable DEVICE_LOST_EVENT re-arms canary starting from current frameIndex
      workerInst.onmessage?.({
        data: {
          type: 'DEVICE_LOST_EVENT',
          event: {
            timestampMs: Date.now(),
            api: 'webgpu',
            message: 'Transient timeout',
            reason: 'unknown',
            recoverable: true,
            recovered: true,
          },
        },
      } as MessageEvent);
      expect(window.localStorage.getItem('ge_vram_canary')).not.toBeNull();

      // Dispatch pointerdown on canvas despite preventDefault + stopPropagation -> capture unlock fires!
      canvas.dispatchEvent(new window.Event('pointerdown', { bubbles: true, cancelable: true }));
      expect(resumeSpy).toHaveBeenCalledTimes(1);

      // Simulate iOS Safari background interruption -> statechange recovers audio cleanly
      mockCtx.state = 'interrupted';
      for (const fn of listeners.get('statechange') ?? []) fn();
      expect(resumeSpy).toHaveBeenCalledTimes(2);

      await handle.dispose();
    } finally {
      restoreEnv();
    }
  });

  it('W2-4 & W3-2: lazy WebHID avoids eager activation without navigator.hid, captures CSP violations, and redacts Mode A exportBugReport()', async () => {
    const origHidDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'hid');
    // Ensure navigator.hid is absent initially
    if ('hid' in window.navigator) {
      Object.defineProperty(window.navigator, 'hid', { value: undefined, configurable: true });
    }
    try {
      const hasNativeHid = Boolean((window.navigator as { hid?: unknown }).hid);
      expect(hasNativeHid).toBe(false);
    } catch {
      // jsdom navigator.hid absent
    }

    const fakeCapture: BugReportRuntimeCapture = {
      engineVersion: '0.6.6',
      abiVersion: GERRY_ABI_VERSION,
      layoutHash: GERRY_ABI_LAYOUT_HASH_HEX,
      buildCaps: 0x03,
      deterministicWasm: true,
      dim: 3,
      seed: 7,
      sceneHash: null,
      backend: 'webgpu',
      rendererInfo: 'Three.js r188 WebGPURenderer',
      hostMode: 'worker-sab',
      simUrl: 'http://localhost/wasm/gerry_sim_simd128.wasm?token=leaked',
      simSha256: 'deadbeef',
      simDiagnostics: null,
      polish: null,
      truthHash: '0x1234abcd',
      errors: [
        'Asset fetch failed at C:\\Users\\dev\\secret\\mesh.glb?token=abc123 for dev@example.com',
      ],
      deviceLostEvents: [],
      ticks: [
        {
          tick: 0,
          dt: 1 / 60,
          actions: [],
          axes: { moveX: 0, moveY: 0, lookX: 0, lookY: 0, triggerL: 0, triggerR: 0 },
        },
      ],
      checkpoints: [{ tick: 1, stateHash: '0x1234abcd' }],
    };

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      postMessage(msg: WorkerIncomingMessage): void {
        if (msg.type === 'INIT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: makeFakeMetrics(),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'EXPORT_BUG_REPORT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'BUG_REPORT_CAPTURE',
                requestId: msg.requestId,
                capture: fakeCapture,
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }
      terminate(): void {}
    }

    vi.spyOn(AudioEngineHost, 'create').mockRejectedValue(new Error('No audio'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const restoreEnv = setupModeAEnv(MockWorker);

    try {
      const { canvas, uiMount } = mountCanvas('w24-w32');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        workerFactory: () => new MockWorker() as unknown as Worker,
      });

      // W2-4: without navigator.hid or connection, adaptive triggers return false safely
      expect(handle.webHidDualSense.isConnected()).toBe(false);
      await expect(
        handle.webHidDualSense.setAdaptiveTriggers(
          { mode: 'off' },
          { mode: 'off' },
        ),
      ).resolves.toBe(false);

      // Connect lazily when navigator.hid is enabled and user triggers requestAndConnect()
      const sendFeatureReport = vi.fn().mockResolvedValue(undefined);
      const mockHidDevice = {
        opened: false,
        productId: 0x0ce6,
        vendorId: 0x054c,
        open: vi.fn(async () => {
          mockHidDevice.opened = true;
        }),
        close: vi.fn().mockResolvedValue(undefined),
        sendFeatureReport,
        sendReport: vi.fn().mockResolvedValue(undefined),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      Object.defineProperty(window.navigator, 'hid', {
        value: {
          requestDevice: vi.fn().mockResolvedValue([mockHidDevice]),
          getDevices: vi.fn().mockResolvedValue([]),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        configurable: true,
      });
      expect(handle.webHidDualSense.isSupported()).toBe(true);
      await expect(handle.webHidDualSense.requestAndConnect()).resolves.toBe(true);
      expect(handle.webHidDualSense.isConnected()).toBe(true);

      // W3-2: CSP violation + Mode A exportBugReport() + secret redaction
      const cspEv = new window.Event('securitypolicyviolation');
      Object.assign(cspEv, {
        violatedDirective: 'script-src',
        effectiveDirective: 'script-src',
        blockedURI: 'https://cdn.example.com/plugin.js?token=secretValue',
      });
      window.document.dispatchEvent(cspEv);

      const report = await handle.exportBugReport();
      expect(report.schema).toBe('gerry.bugreport/1');
      expect(report.redacted).toBe(true);
      expect(report.wasm.simUrlBasename).toBe('gerry_sim_simd128.wasm');
      expect(report.trace.schema).toBe('gerry.trace/1');
      expect(report.trace.abiVersion).toBe(GERRY_ABI_VERSION);
      expect(report.diagnostics.errors[0]).not.toContain('Users\\dev');
      expect(report.diagnostics.errors[0]).not.toContain('abc123');
      expect(report.diagnostics.errors[0]).not.toContain('dev@example.com');
      expect(report.diagnostics.cspViolations.length).toBeGreaterThanOrEqual(1);
      expect(report.diagnostics.cspViolations[0]?.blockedUri).not.toContain('secretValue');

      await handle.dispose();
    } finally {
      restoreEnv();
      if (origHidDescriptor) {
        Object.defineProperty(window.navigator, 'hid', origHidDescriptor);
      } else {
        delete (window.navigator as { hid?: unknown }).hid;
      }
    }
  });
});
