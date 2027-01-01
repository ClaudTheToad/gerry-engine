// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  LOOK_DEV_PRESETS,
  resolveLookDev,
  type LookDevConfig,
} from '@gerry-engine/runtime/look';
import {
  EngineRuntimeCore,
  attachEngineWorkerSession,
  bootstrapEngine,
  type EngineRuntimeMetrics,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '../src/index';
import { EngineInspectorController } from '../src/inspector';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function makeStubOffscreenCanvas(): OffscreenCanvas {
  return {
    width: 640,
    height: 360,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => null,
  } as unknown as OffscreenCanvas;
}

function makeFakeMetrics(overrides?: Partial<EngineRuntimeMetrics>): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 1.4,
    gpuEncodeMs: 0.8,
    inputDrainUs: 25,
    gameplayUs: 100,
    simStepUs: 1000,
    audioFlushUs: 20,
    gpuSyncUs: 30,
    gpuEncodeUs: 800,
    p50SimStepMs: 1.4,
    p95SimStepMs: 2.0,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.2,
    frameIndex: 2,
    simTickCount: 2,
    totalEntities: 10,
    visibleInstances: 10,
    activeBuckets: 1,
    awakeBodies: 4,
    frameArenaUsedBytes: 128,
    simHeapUsedBytes: 2048,
    lastAcousticRaysCast: 2,
    lastVoiceOcclusion: 0.1,
    wasmMemoryBytes: 33_554_432,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 1,
    audioQuantumUs: 100,
    audioUnderruns: 0,
    uploadBytesPerFrame: 640,
    vramTexturesBytes: 4096,
    cameraPosition: [0, 5, 10],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
    ...overrides,
  };
}

function setupModeAEnvironment(WorkerCtor: unknown): () => void {
  const origIsolated = (window as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  const origWorker = (globalThis as { Worker?: unknown }).Worker;

  Object.defineProperty(window, 'crossOriginIsolated', { value: true, configurable: true });
  (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class MockOffscreenCanvas {};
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

function mountCanvas(suffix: string): { canvas: HTMLCanvasElement; uiMount: HTMLElement } {
  document.body.innerHTML = `<canvas id="c-${suffix}"></canvas><div id="u-${suffix}"></div>`;
  const canvas = document.getElementById(`c-${suffix}`) as HTMLCanvasElement;
  const uiMount = document.getElementById(`u-${suffix}`) as HTMLElement;
  (
    canvas as unknown as { transferControlToOffscreen: () => OffscreenCanvas }
  ).transferControlToOffscreen = () => ({ width: 1280, height: 720 }) as OffscreenCanvas;
  return { canvas, uiMount };
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('v0.6 Runtime Look-Dev wiring (Mode A / Mode B / Worker / Inspector / Isolation)', () => {
  it('keeps bootstrap.ts & inspector.ts free of value imports from @gerry-engine/renderer-webgpu and runtime-core.ts DOM-free', () => {
    for (const rel of [
      'packages/runtime/src/bootstrap.ts',
      'packages/runtime/src/inspector.ts',
      'packages/runtime/src/look.ts',
    ]) {
      const src = stripComments(readFileSync(resolve(REPO_ROOT, rel), 'utf8'));
      // Only `import type` is permitted for @gerry-engine/renderer-webgpu main barrel
      const valueRendererImportRe =
        /import\s+(?!type\b)[^;]*\bfrom\s+['"]@gerry-engine\/renderer-webgpu['"]/;
      expect(src).not.toMatch(valueRendererImportRe);
      expect(src).not.toMatch(/\bfrom\s+['"]three(?:\/[^'"]*)?['"]/);
    }

    const runtimeCoreCode = stripComments(
      readFileSync(resolve(REPO_ROOT, 'packages/runtime/src/runtime-core.ts'), 'utf8'),
    );
    expect(runtimeCoreCode).not.toMatch(/\b(?:window|document)\b/);
  });

  it('wires EngineRuntimeCore.setLook, applyLookPreset, getLook, and setGtaoEnabled cleanly (headless & renderer-backed)', async () => {
    const audioTransport = {
      flush: vi.fn(),
      setSuspended: vi.fn(),
      enqueueBatchFromWasmMemory: vi.fn(),
    } as unknown as SabSpscAudioTransport;

    // 1. Headless mode: zero renderer calls, pure resolved LookDevConfig state
    const headlessCore = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport,
      hostMode: 'main-fallback',
      headless: true,
    });

    expect(headlessCore.getLook()).toEqual(LOOK_DEV_PRESETS['foundry-breach']);
    const golden = await headlessCore.applyLookPreset('golden-hour');
    expect(golden).toEqual(LOOK_DEV_PRESETS['golden-hour']);
    expect(headlessCore.getLook().sky.sunElevationDeg).toBe(14);

    const clamped = await headlessCore.setLook({
      sky: { sunElevationDeg: 90 },
      post: { exposure: 1.42 },
    });
    expect(clamped.sky.sunElevationDeg).toBe(85);
    expect(clamped.post.exposure).toBe(1.42);
    expect(headlessCore.getLook()).toEqual(clamped);

    // 2. Non-headless mode: forwards to renderer.applyLookDevAsync and tracks GTAO state
    const nonHeadlessCore = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport,
      hostMode: 'main-fallback',
    });

    let rendererLook: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];
    const applyLookDevAsyncSpy = vi
      .spyOn(nonHeadlessCore.renderer, 'applyLookDevAsync')
      .mockImplementation(async (patch) => {
        rendererLook = resolveLookDev(patch, rendererLook);
        return rendererLook;
      });
    vi.spyOn(nonHeadlessCore.renderer, 'getLookDev').mockImplementation(() => rendererLook);
    const setGtaoSpy = vi
      .spyOn(nonHeadlessCore.renderer, 'setGtaoEnabled')
      .mockResolvedValue(undefined);

    const cyber = await nonHeadlessCore.applyLookPreset('neon-cyber');
    expect(applyLookDevAsyncSpy).toHaveBeenCalledWith({ preset: 'neon-cyber' });
    expect(cyber.preset).toBe('neon-cyber');
    expect(nonHeadlessCore.getLook().post.toneMapping).toBe('aces');

    await nonHeadlessCore.setGtaoEnabled(false);
    expect(setGtaoSpy).toHaveBeenCalledWith(false);
    expect(nonHeadlessCore.getLook().post.gtao.enabled).toBe(false);
  });

  it('wires attachEngineWorkerSession SET_LOOK, GET_LOOK, READY.look, and SET_GTAO_ENABLED -> LOOK_STATE', async () => {
    const origScope = globalThis as unknown as {
      onmessage: ((ev: MessageEvent<WorkerIncomingMessage>) => void) | null;
      postMessage: (msg: WorkerOutgoingMessage) => void;
    };
    const prevOnMsg = origScope.onmessage;
    const prevPostMsg = origScope.postMessage;
    const outgoing: WorkerOutgoingMessage[] = [];
    origScope.postMessage = (msg: WorkerOutgoingMessage) => {
      outgoing.push(msg);
    };

    let coreLook: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];
    vi.spyOn(EngineRuntimeCore.prototype, 'init').mockResolvedValue('webgpu');
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);
    vi.spyOn(EngineRuntimeCore.prototype, 'getMetricsSnapshot').mockReturnValue(
      makeFakeMetrics(),
    );
    vi.spyOn(EngineRuntimeCore.prototype, 'getNavSnapshot').mockReturnValue({
      info: {} as never,
      stats: {} as never,
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'getAiSnapshot').mockReturnValue({
      info: {} as never,
      stats: {} as never,
      flightRecords: [],
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'getLook').mockImplementation(() => coreLook);
    const setLookSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'setLook')
      .mockImplementation(async (patch) => {
        const patchObj = typeof patch === 'string' ? { preset: patch } : patch;
        coreLook = resolveLookDev(patchObj, coreLook);
        return coreLook;
      });
    const setGtaoSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'setGtaoEnabled')
      .mockImplementation(async (enabled) => {
        coreLook = resolveLookDev({ post: { gtao: { enabled } } }, coreLook);
      });

    try {
      attachEngineWorkerSession();
      const onMsg = origScope.onmessage as (ev: MessageEvent<WorkerIncomingMessage>) => void;

      onMsg({
        data: {
          type: 'INIT',
          canvas: makeStubOffscreenCanvas(),
          width: 800,
          height: 600,
          pixelRatio: 1,
          inputSab: new SharedArrayBuffer(64),
          audioRingSab: null,
          simWasmBaseUrl: 'http://127.0.0.1/wasm',
          forceSimd128: false,
          forceWebGL: false,
          quality: 'competitive-120hz',
          enablePostProcessing: true,
          enableHud: true,
          audioSuspended: false,
        },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(outgoing.some((m) => m.type === 'READY')).toBe(true);
      });
      const ready = outgoing.find((m) => m.type === 'READY') as Extract<
        WorkerOutgoingMessage,
        { type: 'READY' }
      >;
      expect(ready.look).toEqual(LOOK_DEV_PRESETS['foundry-breach']);

      onMsg({
        data: {
          type: 'SET_LOOK',
          requestId: 101,
          patch: { preset: 'alpine-daylight', post: { exposure: 1.3 } },
        },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(
          outgoing.some((m) => m.type === 'LOOK_STATE' && m.requestId === 101),
        ).toBe(true);
      });
      expect(setLookSpy).toHaveBeenCalledWith({
        preset: 'alpine-daylight',
        post: { exposure: 1.3 },
      });
      const setLookMsg = outgoing.find(
        (m) => m.type === 'LOOK_STATE' && m.requestId === 101,
      ) as Extract<WorkerOutgoingMessage, { type: 'LOOK_STATE' }>;
      expect(setLookMsg.config.preset).toBe('alpine-daylight');
      expect(setLookMsg.config.post.exposure).toBe(1.3);

      onMsg({
        data: { type: 'GET_LOOK', requestId: 102 },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(
          outgoing.some((m) => m.type === 'LOOK_STATE' && m.requestId === 102),
        ).toBe(true);
      });
      const getLookMsg = outgoing.find(
        (m) => m.type === 'LOOK_STATE' && m.requestId === 102,
      ) as Extract<WorkerOutgoingMessage, { type: 'LOOK_STATE' }>;
      expect(getLookMsg.config).toEqual(setLookMsg.config);

      onMsg({
        data: { type: 'SET_GTAO_ENABLED', enabled: false },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(setGtaoSpy).toHaveBeenCalledWith(false);
        expect(
          outgoing.some(
            (m) =>
              m.type === 'LOOK_STATE' &&
              m.requestId === undefined &&
              m.config.post.gtao.enabled === false,
          ),
        ).toBe(true);
      });
    } finally {
      origScope.onmessage = prevOnMsg;
      origScope.postMessage = prevPostMsg;
    }
  });

  it('forwards setLook, applyLookPreset, and getLook through Mode A bootstrapEngine, window.__GERRY_INSPECTOR__, BroadcastChannel, and Mode B', async () => {
    const postedToWorker: WorkerIncomingMessage[] = [];
    let workerInstance!: {
      onmessage: ((ev: MessageEvent<WorkerOutgoingMessage>) => void) | null;
      postMessage: (msg: WorkerIncomingMessage) => void;
    };

    class MockWorker {
      public onmessage: ((ev: MessageEvent<WorkerOutgoingMessage>) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      private workerLook: LookDevConfig = LOOK_DEV_PRESETS['golden-hour'];

      public constructor() {
        workerInstance = this;
      }

      public postMessage(msg: WorkerIncomingMessage): void {
        postedToWorker.push(msg);
        if (msg.type === 'INIT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: makeFakeMetrics(),
                look: this.workerLook,
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          });
        } else if (msg.type === 'SET_LOOK') {
          const patchObj =
            typeof msg.patch === 'string' ? { preset: msg.patch } : msg.patch;
          this.workerLook = resolveLookDev(patchObj, this.workerLook);
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'LOOK_STATE',
                ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
                config: this.workerLook,
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent<WorkerOutgoingMessage>);
          });
        }
      }

      public terminate(): void {}
    }

    const openChannels: MockBroadcastChannel[] = [];
    class MockBroadcastChannel {
      public onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
      public readonly posted: unknown[] = [];
      public closed = false;
      public constructor(public readonly name: string) {
        openChannels.push(this);
      }
      public postMessage(payload: unknown): void {
        this.posted.push(payload);
      }
      public close(): void {
        this.closed = true;
      }
    }

    const origBc = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = MockBroadcastChannel;
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockImplementation(async () => {
      const transport = new SabSpscAudioTransport();
      return {
        context: { state: 'running', addEventListener: () => {}, removeEventListener: () => {} },
        transport,
        detachSabProducer: () => transport.detachProducer(),
        resume: vi.fn().mockResolvedValue(undefined),
        suspend: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as AudioEngineHost;
    });
    const restoreEnv = setupModeAEnvironment(MockWorker);

    try {
      const { canvas, uiMount } = mountCanvas('look-mode-a');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        inspector: true,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });

      // Boot READY.look initialized handle & inspector state
      expect(handle.getLook()).toEqual(LOOK_DEV_PRESETS['golden-hour']);
      const inspector = (
        window as unknown as { __GERRY_INSPECTOR__?: EngineInspectorController }
      ).__GERRY_INSPECTOR__!;
      expect(inspector).toBeInstanceOf(EngineInspectorController);
      expect(inspector.getLook()).toEqual(LOOK_DEV_PRESETS['golden-hour']);
      expect(inspector.snapshot().look).toEqual(LOOK_DEV_PRESETS['golden-hour']);

      const notifiedPresets: Array<string | undefined> = [];
      const unsub = inspector.subscribe((s) => notifiedPresets.push(s.look.preset));

      // Handle setLook -> worker SET_LOOK
      const patched = handle.setLook({ post: { exposure: 1.55 } });
      expect(patched.post.exposure).toBe(1.55);
      expect(
        postedToWorker.some(
          (m) => m.type === 'SET_LOOK' && (m.patch as { post?: { exposure?: number } }).post?.exposure === 1.55,
        ),
      ).toBe(true);

      // Inspector applyLookPreset -> worker SET_LOOK
      const noir = inspector.applyLookPreset('overcast-noir');
      expect(noir.preset).toBe('overcast-noir');
      expect(handle.getLook().preset).toBe('overcast-noir');

      // BroadcastChannel RPCs: GET_LOOK, SET_LOOK, APPLY_LOOK_PRESET, and SNAPSHOT
      const ch = openChannels[0]!;
      ch.posted.length = 0;
      ch.onmessage?.({
        data: { type: 'INSPECTOR_GET_LOOK', requestId: 'lk-1' },
      } as MessageEvent);
      expect(ch.posted).toContainEqual({
        type: 'INSPECTOR_LOOK_STATE',
        requestId: 'lk-1',
        config: LOOK_DEV_PRESETS['overcast-noir'],
      });

      ch.onmessage?.({
        data: {
          type: 'INSPECTOR_SET_LOOK',
          requestId: 'lk-2',
          look: { fog: { density: 0.03 } },
        },
      } as MessageEvent);
      expect(
        ch.posted.some(
          (m) =>
            (m as { type?: string; requestId?: string; config?: LookDevConfig }).type ===
              'INSPECTOR_LOOK_STATE' &&
            (m as { requestId?: string }).requestId === 'lk-2' &&
            (m as { config?: LookDevConfig }).config?.fog.density === 0.03,
        ),
      ).toBe(true);

      ch.onmessage?.({
        data: {
          type: 'INSPECTOR_APPLY_LOOK_PRESET',
          requestId: 'lk-3',
          preset: 'studio-clean',
        },
      } as MessageEvent);
      expect(
        ch.posted.some(
          (m) =>
            (m as { type?: string; requestId?: string; config?: LookDevConfig }).type ===
              'INSPECTOR_LOOK_STATE' &&
            (m as { requestId?: string }).requestId === 'lk-3' &&
            (m as { config?: LookDevConfig }).config?.preset === 'studio-clean',
        ),
      ).toBe(true);
      expect(notifiedPresets).toContain('studio-clean');

      // Worker-pushed LOOK_STATE updates bootstrap state cleanly
      workerInstance.onmessage?.({
        data: { type: 'LOOK_STATE', config: LOOK_DEV_PRESETS['alpine-daylight'] },
      } as MessageEvent<WorkerOutgoingMessage>);
      expect(handle.getLook().preset).toBe('alpine-daylight');

      unsub();
      await handle.dispose();

      // Mode B fallback forwards setLook / applyLookPreset / getLook to EngineRuntimeCore
      let modeBLook: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];
      vi.spyOn(EngineRuntimeCore.prototype, 'init').mockResolvedValue('webgl2');
      vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
      vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);
      vi.spyOn(EngineRuntimeCore.prototype, 'getLook').mockImplementation(() => modeBLook);
      const modeBSetLookSpy = vi
        .spyOn(EngineRuntimeCore.prototype, 'setLook')
        .mockImplementation(async (patch) => {
          const patchObj = typeof patch === 'string' ? { preset: patch } : patch;
          modeBLook = resolveLookDev(patchObj, modeBLook);
          return modeBLook;
        });

      const { canvas: cB, uiMount: uB } = mountCanvas('look-mode-b');
      const handleB = await bootstrapEngine({
        canvas: cB,
        uiMount: uB,
        forceModeB: true,
        forceWebGL: true,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });

      const studio = handleB.applyLookPreset('studio-clean');
      expect(studio.preset).toBe('studio-clean');
      await vi.waitFor(() => {
        expect(modeBSetLookSpy).toHaveBeenCalledWith({ preset: 'studio-clean' });
      });
      expect(handleB.getLook().preset).toBe('studio-clean');
      await handleB.dispose();
    } finally {
      createAudioSpy.mockRestore();
      (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = origBc;
      restoreEnv();
    }
  });
});
