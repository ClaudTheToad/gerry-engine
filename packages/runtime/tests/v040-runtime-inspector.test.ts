// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioBusId, GERRY_ABI_VERSION, GcolStatus, WASM_SIMD128_PROBE_BYTES } from '@gerry-engine/abi';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import { buildSceneBundle } from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';
import {
  EngineRuntimeCore,
  bootstrapEngine,
  parseEngineUrlFlags,
  type EngineAudioUploadRequest,
  type EngineRuntimeMetrics,
  type SimWasmExports,
  type WorkerIncomingMessage,
} from '../src/index';
import { EngineInspectorController } from '../src/inspector';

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

function buildTestGabBytes(pcmSamples: Float32Array): Uint8Array {
  const headerBytes = 16;
  const entryBytes = 36;
  const dataOffset = headerBytes + entryBytes;
  const out = new Uint8Array(dataOffset + pcmSamples.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x31424147, true); // GAB1
  dv.setUint16(4, 1, true);
  dv.setUint16(6, 1, true);
  dv.setUint32(headerBytes + 8, dataOffset, true);
  dv.setUint32(headerBytes + 12, pcmSamples.byteLength, true);
  dv.setUint32(headerBytes + 16, pcmSamples.length, true);
  dv.setUint32(headerBytes + 20, 48_000, true);
  dv.setUint32(headerBytes + 24, 0, true);
  dv.setUint32(headerBytes + 28, pcmSamples.length, true);
  dv.setUint16(headerBytes + 32, 1, true);
  dv.setUint16(headerBytes + 34, 0, true); // PCM F32
  out.set(new Uint8Array(pcmSamples.buffer, pcmSamples.byteOffset, pcmSamples.byteLength), dataOffset);
  return out;
}

function buildMinimalGcolBytes(): Uint8Array {
  const out = new Uint8Array(96);
  out[0] = 0x47;
  out[1] = 0x43;
  out[2] = 0x4f;
  out[3] = 0x4c;
  return out;
}

function buildSampleGscnb(): {
  bundleBytes: Uint8Array;
  gcolBytes: Uint8Array;
  gabBytes: Uint8Array;
  glbBytes: Uint8Array;
} {
  const gcolBytes = buildMinimalGcolBytes();
  const gabBytes = buildTestGabBytes(new Float32Array([0.1, -0.1, 0.25, -0.25]));
  const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);
  const vatJson = JSON.stringify({ version: 1 });
  const ktx2Bytes = new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb]);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const f16zBytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x00, 0x00]);

  const bundleBytes = buildSceneBundle({
    manifest: {
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcolUrl: 'collision.gcol' },
      staticChunks: [{ id: 'arena', url: 'meshes/arena.glb' }],
      assets: {
        sounds: { laser: 'audio/laser.gab' },
      },
    },
    entries: [
      { path: 'collision.gcol', role: 'collision', data: gcolBytes },
      { path: 'meshes/arena.glb', role: 'mesh', data: glbBytes },
      { path: 'vat/drone.vat.json', role: 'vat-json', data: vatJson },
      { path: 'vat/drone.pos.ktx2', role: 'texture', data: ktx2Bytes },
      { path: 'textures/albedo.png', role: 'texture', data: pngBytes },
      { path: 'env/sky.f16z', role: 'environment', data: f16zBytes },
      { path: 'audio/laser.gab', role: 'audio', data: gabBytes },
    ],
  });

  return { bundleBytes, gcolBytes, gabBytes, glbBytes };
}

describe('@gerry-engine/runtime v0.4.0 Wave 2 (.gscnb, warmup/indirect, init audio, live inspector)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__;
    delete (window as { __GERRY_STATE_PROBE__?: unknown }).__GERRY_STATE_PROBE__;
  });

  it('fetches .gscnb ONCE in Mode A, transfers deduplicated ArrayBuffers, decodes audio via lazy ensureUploader() with 0 extra fetches, and mounts UI overlay concurrently', async () => {
    const { bundleBytes, gcolBytes, glbBytes } = buildSampleGscnb();
    const postedInit: Array<{ msg: WorkerIncomingMessage; transfer?: Transferable[] }> = [];
    let workerInst!: {
      onmessage: ((ev: MessageEvent) => void) | null;
      postMessage: (msg: WorkerIncomingMessage, transfer?: Transferable[]) => void;
      terminate: () => void;
    };

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      constructor() {
        workerInst = this;
      }
      postMessage(msg: WorkerIncomingMessage, transfer?: Transferable[]): void {
        if (msg.type === 'INIT') {
          const abTransfers = (transfer ?? []).filter(
            (t): t is ArrayBuffer => t instanceof ArrayBuffer,
          );
          const { canvas: _c, inputSab: _i, audioRingSab: _a, ...rest } = msg;
          const workerReceived = structuredClone(rest, { transfer: abTransfers });
          postedInit.push({
            msg: { ...msg, ...workerReceived } as WorkerIncomingMessage,
            transfer,
          });
          queueMicrotask(() => {
            workerInst.onmessage?.({
              data: {
                type: 'UPLOAD_SOUNDS',
                requestId: 91,
                requests: [
                  {
                    assetId: 8,
                    format: 'encoded-url',
                    url: 'https://cdn.test/scenes/audio/laser.gab',
                  },
                ],
              },
            } as MessageEvent);
            queueMicrotask(() => {
              workerInst.onmessage?.({
                data: {
                  type: 'READY',
                  backend: 'webgpu',
                  simdTier: 'simd128',
                  hostMode: 'worker-sab',
                  metrics: makeFakeMetrics(),
                },
              } as MessageEvent);
            });
          });
        } else if (msg.type === 'DISPOSE') {
          queueMicrotask(() => {
            workerInst.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }
      terminate(): void {}
    }

    const fetchSpy = vi.fn(async (url: string) => {
      if (String(url).endsWith('level.gscnb')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => bundleBytes.slice().buffer,
        } as unknown as Response;
      }
      throw new Error(`Unexpected extra fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const uploadPcmSpy = vi.fn(async () => ({
      assetId: 8,
      slabByteOffset: 0,
      byteLength: 16,
      sampleFrames: 4,
      channels: 1 as const,
      sampleRateHz: 48_000,
      format: 0,
    }));
    const ensureUploaderSpy = vi.fn(async () => ({
      uploadPcmAsset: uploadPcmSpy,
      uploadImaAdpcmAsset: vi.fn(),
    }));
    const transport = new SabSpscAudioTransport();
    vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: {
        state: 'running',
        sampleRate: 48_000,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      transport,
      uploader: { uploadPcmAsset: vi.fn(), uploadImaAdpcmAsset: vi.fn() },
      ensureUploader: ensureUploaderSpy,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as unknown as AudioEngineHost);

    const restoreEnv = setupModeAEnvironment(MockWorker);
    try {
      const { canvas, uiMount } = mountCanvas('gscnb-a');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'https://cdn.test/wasm',
        sceneUrl: 'https://cdn.test/scenes/level.gscnb',
        enableIndirectCulling: false,
        indirectCullingMinInstances: 96,
      });

      // Exactly 1 HTTP fetch total (no extra fetch for audio/laser.gab or collision.gcol!)
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith('https://cdn.test/scenes/level.gscnb');
      expect(ensureUploaderSpy).toHaveBeenCalledOnce();
      expect(uploadPcmSpy).toHaveBeenCalledTimes(1);

      // Immediate availability of concurrently loaded UI overlay & TouchControls
      expect(handle.uiOverlay).toBeDefined();
      expect(handle.touchControls).toBeDefined();
      expect(handle.uiOverlay.isPaused()).toBe(false);

      // Transfer list is deduplicated (unique ArrayBuffers) and forwards sceneData/entries/gcol/indirectCulling
      const initCall = postedInit.find((c) => c.msg.type === 'INIT');
      expect(initCall).toBeDefined();
      const transfer = initCall!.transfer ?? [];
      expect(new Set(transfer).size).toBe(transfer.length);
      if (initCall!.msg.type === 'INIT') {
        expect(initCall!.msg.sceneData).toMatchObject({ schema: 'gerry.scene/1', dim: 3 });
        expect(Array.from(initCall!.msg.sceneGcolBytes!)).toEqual(Array.from(gcolBytes));
        expect(Array.from(initCall!.msg.sceneBundleEntries!['meshes/arena.glb']!)).toEqual(
          Array.from(glbBytes),
        );
        expect(initCall!.msg.enableIndirectCulling).toBe(false);
        expect(initCall!.msg.indirectCullingMinInstances).toBe(96);
      }

      // Disabled inspector leaves zero globals
      expect(handle.inspector).toBeUndefined();
      expect((window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__).toBeUndefined();

      await handle.dispose();
    } finally {
      restoreEnv();
    }
  });

  it('detects GSCN magic bytes on extensionless URLs and shares unpacked .gscnb slices in Mode B before sim_init_configured()', async () => {
    const { bundleBytes, gcolBytes } = buildSampleGscnb();
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => bundleBytes.slice().buffer,
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchSpy);

    const mem = new WebAssembly.Memory({ initial: 2 });
    const callOrder: string[] = [];
    const fakeSim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_init_configured: vi.fn(() => callOrder.push('sim_init_configured')),
      sim_abi_version: () => GERRY_ABI_VERSION,
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 128,
      sim_audio_outbox_ptr: () => 256,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: vi.fn(() => 0),
      sim_step: vi.fn(() => 0),
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 1,
      sim_awake_body_count: () => 0,
      sim_tick_count: () => 0,
      sim_visible_instance_count: () => 0,
      sim_active_bucket_count: () => 0,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
      sim_scene_stage_alloc: vi.fn(() => {
        callOrder.push('sim_scene_stage_alloc');
        return 1024;
      }),
      sim_scene_commit: vi.fn(() => {
        callOrder.push('sim_scene_commit');
        return GcolStatus.Ok;
      }),
    };
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: fakeSim } })) as never);

    const runtimeCoreMod = await import('../src/runtime-core');
    const rendererInitSpy = vi
      .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'init')
      .mockImplementation(async function (this: EngineRuntimeCore) {
        const opts = (this as unknown as {
          options: {
            sceneData?: unknown;
            sceneGcolBytes?: Uint8Array;
            sceneBundleEntries?: Readonly<Record<string, Uint8Array>>;
            gameHost?: { onBeforeInit?: (ctx: never) => Promise<void> | void };
          };
        }).options;
        expect(opts.sceneData).toMatchObject({ schema: 'gerry.scene/1' });
        expect(opts.sceneGcolBytes).toEqual(gcolBytes);
        expect(opts.sceneBundleEntries?.['vat/drone.vat.json']).toBeInstanceOf(Uint8Array);
        (this as unknown as { simExports: SimWasmExports }).simExports = fakeSim;
        await opts.gameHost?.onBeforeInit?.({
          sim: fakeSim,
          renderer: this.renderer,
          inputTransport: this.inputTransport,
          audioTransport: this.audioTransport,
          hostMode: 'main-fallback',
          abiVersion: GERRY_ABI_VERSION,
          features: new Map(),
          sceneGcolBytes: opts.sceneGcolBytes,
          sceneData: opts.sceneData,
          sceneBundleEntries: opts.sceneBundleEntries,
        } as never);
        fakeSim.sim_scene_stage_alloc!(gcolBytes.byteLength);
        fakeSim.sim_scene_commit!(gcolBytes.byteLength);
        fakeSim.sim_init_configured!();
        return 'webgl2';
      });
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    vi.spyOn(AudioEngineHost, 'create').mockRejectedValue(new Error('No WebAudio in jsdom'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const { canvas, uiMount } = mountCanvas('gscnb-magic-b');
      let sawBundleInSetup = false;
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        forceModeB: true,
        wasmBaseUrl: 'https://cdn.test/wasm',
        // Extensionless endpoint returning GSCN magic bytes
        sceneUrl: 'https://cdn.test/api/active-scene',
        gameHost: {
          onBeforeInit(ctx) {
            sawBundleInSetup =
              Boolean(ctx.sceneBundleEntries?.['env/sky.f16z']) &&
              Boolean(ctx.sceneGcolBytes);
          },
        },
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sawBundleInSetup).toBe(true);
      expect(callOrder).toEqual([
        'sim_scene_stage_alloc',
        'sim_scene_commit',
        'sim_init_configured',
      ]);
      expect(rendererInitSpy).toHaveBeenCalledOnce();
      await handle.dispose();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('forwards indirect culling options to EngineRenderer, calls warmupBootPipelinesAsync() after onInit before Frame 0, and prevents duplicate init audio enqueue', async () => {
    const mem = new WebAssembly.Memory({ initial: 2 });
    const callOrder: string[] = [];
    const packetPtr = 512;
    let outboxLen = 1; // 1 seeded audio packet from sim_init_configured()

    // Write 1 valid 32-byte audio packet at packetPtr
    new Uint32Array(mem.buffer, packetPtr, 8).set([1, 2, 3, 4, 5, 6, 7, 8]);

    const fakeSim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_init_configured: vi.fn(() => {
        callOrder.push('sim_init_configured');
      }),
      sim_abi_version: () => GERRY_ABI_VERSION,
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 128,
      sim_audio_outbox_ptr: () => packetPtr,
      sim_audio_outbox_len: () => outboxLen,
      sim_step_frame: vi.fn((dt: number) => {
        callOrder.push(`sim_step_frame:${dt}`);
        // During flushInitCommands(), emit 2 packets (and keep sim_audio_outbox_len() == 2 afterward!)
        if (callOrder.filter((s) => s === 'sim_step_frame:0').length === 1) {
          outboxLen = 2;
          return 2;
        }
        outboxLen = 0;
        return 0;
      }),
      sim_step: vi.fn(() => 0),
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 0,
      sim_awake_body_count: () => 0,
      sim_tick_count: () => 0,
      sim_visible_instance_count: () => 0,
      sim_active_bucket_count: () => 0,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
    };

    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: fakeSim } })) as never);

    const enqueuedCounts: number[] = [];
    const flushCalls: number[] = [];
    const mockTransport = {
      mode: 'sab-spsc' as const,
      sharedRingBuffer: null,
      enqueuePacketWords: vi.fn(() => true),
      enqueueBatchFromWasmMemory: vi.fn((_buf: ArrayBufferLike, _ptr: number, count: number) => {
        enqueuedCounts.push(count);
        return count;
      }),
      flush: vi.fn((tick: number) => flushCalls.push(tick)),
      readTelemetry: vi.fn(),
    };

    const core = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: mockTransport,
      hostMode: 'main-fallback',
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
      forceWebGL: true,
      enableIndirectCulling: false,
      indirectCullingMinInstances: 32,
      gameHost: {
        async onInit(ctx) {
          callOrder.push('onInit_start');
          // Simulate host draining seed + flushInitCommands() emitting 2 packets during onInit()
          const pre = ctx.sim.sim_audio_outbox_len();
          if (pre > 0) {
            ctx.audioTransport.enqueueBatchFromWasmMemory(
              ctx.sim.memory.buffer,
              ctx.sim.sim_audio_outbox_ptr(),
              pre,
            );
          }
          const emitted = ctx.sim.sim_step_frame(0);
          if (emitted > 0) {
            ctx.audioTransport.enqueueBatchFromWasmMemory(
              ctx.sim.memory.buffer,
              ctx.sim.sim_audio_outbox_ptr(),
              emitted,
            );
          }
          ctx.markInitAudioOutboxDrained?.(pre + emitted);
          callOrder.push('onInit_done');
        },
      },
    });

    const rendererOpts = (core.renderer as unknown as {
      options: { enableIndirectCulling?: boolean; indirectCullingMinInstances?: number };
    }).options;
    expect(rendererOpts.enableIndirectCulling).toBe(false);
    expect(rendererOpts.indirectCullingMinInstances).toBe(32);

    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
    const warmupSpy = vi
      .spyOn(core.renderer, 'warmupBootPipelinesAsync')
      .mockImplementation(async () => {
        callOrder.push('warmupBootPipelinesAsync');
        return {
          backend: 'webgl2',
          timedOut: false,
          elapsedMs: 0,
          budgetMs: 0,
          preinstantiatedShellCount: 0,
          compiledPostPassCount: 0,
          vfxPrewarmed: false,
          webglWarmupRendered: false,
          stageCounts: [0, 0, 0, 0, 0],
        };
      });
    vi.spyOn(core.renderer, 'renderFromWasm').mockImplementation(() => {
      callOrder.push('renderFromWasm:Frame0');
      return {
        abiVersion: 0x0004_0000,
        frameIndex: 1,
        frameEpoch: 1,
        simTick: 1,
        totalEntityCount: 0,
        frameFlags: 0,
        entityMetaByteOffset: 0,
        interpAlpha: 0,
        visibleInstanceCount: 0,
        activeBucketCount: 0,
        bufferRebound: false,
        uploadedBytes: 0,
        activeWebGL2Rows: 0,
        cameraPosition: [0, 0, 0],
        cameraFar: 1000,
        cameraQuat: [0, 0, 0, 1],
        stateHashLo: 0,
        stateHashHi: 0,
        cameraFovYRad: Math.PI / 3,
        cameraAspect: 16 / 9,
        cameraNear: 0.1,
        subpixelCulledCount: 0,
        cullDurationUsQ8: 0,
        physicsAwakeCount: 0,
      };
    });
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);

    await core.init();

    // Warmup ran right after onInit and BEFORE Frame 0 renderFromWasm
    expect(warmupSpy).toHaveBeenCalledOnce();
    const onInitIdx = callOrder.indexOf('onInit_done');
    const warmupIdx = callOrder.indexOf('warmupBootPipelinesAsync');
    const frame0Idx = callOrder.indexOf('renderFromWasm:Frame0');
    expect(onInitIdx).toBeGreaterThan(-1);
    expect(warmupIdx).toBeGreaterThan(onInitIdx);
    expect(frame0Idx).toBeGreaterThan(warmupIdx);

    // Init audio packets were enqueued ONLY ONCE (1 seed + 2 init = 3, NOT 1 + 2 + 2!)
    expect(enqueuedCounts).toEqual([1, 2]);
    expect(core.getMetricsSnapshot().emittedAudioPacketsTotal).toBe(3);

    await core.dispose();
  });

  it('keeps zero global state/timers when ?inspector=1 is disabled, and exposes full EngineInspectorController + BroadcastChannel when enabled', async () => {
    expect(parseEngineUrlFlags('').inspector).toBe(false);
    expect(parseEngineUrlFlags('?inspector=1').inspector).toBe(true);
    expect(parseEngineUrlFlags('?inspector=true').inspector).toBe(true);

    // Mock BroadcastChannel to track instantiation & messages cleanly in jsdom
    const openChannels: Array<{
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null;
      posted: unknown[];
      closed: boolean;
      postMessage: (d: unknown) => void;
      close: () => void;
    }> = [];
    class MockBroadcastChannel {
      public name: string;
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public posted: unknown[] = [];
      public closed = false;
      constructor(name: string) {
        this.name = name;
        openChannels.push(this);
      }
      postMessage(data: unknown): void {
        this.posted.push(data);
      }
      close(): void {
        this.closed = true;
      }
    }
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);

    const postedToWorker: WorkerIncomingMessage[] = [];
    let workerInst!: {
      onmessage: ((ev: MessageEvent) => void) | null;
      postMessage: (msg: WorkerIncomingMessage) => void;
      terminate: () => void;
    };
    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      constructor() {
        workerInst = this;
      }
      postMessage(msg: WorkerIncomingMessage): void {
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
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'REQUEST_METRICS') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'METRICS',
                requestId: msg.requestId,
                metrics: makeFakeMetrics({ simTickCount: 42 }),
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'REQUEST_NAV_SNAPSHOT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'NAV_SNAPSHOT',
                requestId: msg.requestId,
                info: null,
                stats: {
                  cellsExpanded: 77,
                  flowCells: 256,
                  slicesPending: 0,
                  slicesPendingAll: [0, 0, 0, 0],
                  nearAgents: 2,
                  hashCandidates: 4,
                  arenaPeakBytes: 512,
                  tick: 42,
                  ringOverflowDropped: 0,
                  cmdQueueDropped: 0,
                },
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'REQUEST_AI_SNAPSHOT') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'AI_SNAPSHOT',
                requestId: msg.requestId,
                info: null,
                stats: null,
                flightRecords: [],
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
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const restoreEnv = setupModeAEnvironment(MockWorker);

    try {
      // 1. Disabled by default: 0 globals, 0 BroadcastChannels, 0 timers
      const { canvas: c0, uiMount: u0 } = mountCanvas('insp-off');
      const handleOff = await bootstrapEngine({
        canvas: c0,
        uiMount: u0,
        workerFactory: () => new MockWorker() as unknown as Worker,
      });
      expect(handleOff.inspector).toBeUndefined();
      expect((window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__).toBeUndefined();
      expect(openChannels).toHaveLength(0);
      expect(setIntervalSpy).not.toHaveBeenCalled();
      await handleOff.dispose();

      // 2. Opt-in via inspector: true
      postedToWorker.length = 0;
      const { canvas: c1, uiMount: u1 } = mountCanvas('insp-on');
      const handleOn = await bootstrapEngine({
        canvas: c1,
        uiMount: u1,
        inspector: true,
        workerFactory: () => new MockWorker() as unknown as Worker,
      });

      const inspector = handleOn.inspector!;
      expect(inspector).toBeInstanceOf(EngineInspectorController);
      expect((window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__).toBe(inspector);
      expect(openChannels).toHaveLength(1);
      expect(openChannels[0]!.name).toBe('gerry-inspector');
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // Subscribe + control methods
      const received: Array<{ paused: boolean; hudEnabled: boolean; collision: boolean }> = [];
      const unsub = inspector.subscribe(
        (snap) => {
          received.push({
            paused: snap.paused,
            hudEnabled: snap.hudEnabled,
            collision: snap.debug.collisionDebug,
          });
        },
        { immediate: true },
      );
      expect(received).toHaveLength(1);

      inspector.setPaused(true);
      expect(received).toHaveLength(2);
      inspector.setDebugDraw(true, 0x0f);
      inspector.setNavDebug({ enabled: true, slot: 1 });
      inspector.setCollisionDebug(true);
      inspector.setBusGain(AudioBusId.Master, 0.4);
      inspector.toggleHud();
      expect(received).toHaveLength(7);

      expect(postedToWorker.some((m) => m.type === 'PAUSE' && m.paused === true)).toBe(true);
      expect(postedToWorker.some((m) => m.type === 'SET_DEBUG_DRAW' && m.categoryMask === 0x0f)).toBe(true);
      expect(postedToWorker.some((m) => m.type === 'SET_NAV_DEBUG' && m.slot === 1)).toBe(true);
      expect(postedToWorker.some((m) => m.type === 'SET_COLLISION_DEBUG' && m.enabled === true)).toBe(true);
      expect(postedToWorker.some((m) => m.type === 'SET_BUS_GAIN' && m.linearGain === 0.4)).toBe(true);
      expect(postedToWorker.some((m) => m.type === 'TOGGLE_HUD')).toBe(true);

      const snap = inspector.snapshot();
      expect(snap.paused).toBe(true);
      expect(snap.hudEnabled).toBe(false);
      expect(snap.debug.collisionDebug).toBe(true);
      expect(snap.debug.debugDraw).toEqual({ enabled: true, categoryMask: 0x0f });

      // Async RPCs
      const metrics = await inspector.requestMetrics();
      expect(metrics.simTickCount).toBe(42);
      const navSnap = await inspector.requestNavSnapshot();
      expect(navSnap.stats?.cellsExpanded).toBe(77);
      const aiSnap = await inspector.requestAiSnapshot();
      expect(aiSnap.flightRecords).toEqual([]);

      // Interval subscription allocates timer ONLY while subscribed, clears on unsubscribe
      vi.useFakeTimers();
      try {
        const timerSpy = vi.spyOn(globalThis, 'setInterval');
        const clearTimerSpy = vi.spyOn(globalThis, 'clearInterval');
        const timerHits: number[] = [];
        const unsubTimer = inspector.subscribe(
          (s) => timerHits.push(s.timestampMs),
          { intervalMs: 50 },
        );
        expect(timerSpy).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(110);
        expect(timerHits.length).toBeGreaterThanOrEqual(2);
        unsubTimer();
        expect(clearTimerSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      // BroadcastChannel RPC & command handling
      const ch = openChannels[0]!;
      ch.posted.length = 0;
      ch.onmessage?.({
        data: { type: 'INSPECTOR_GET_SNAPSHOT', requestId: 'r1' },
      } as MessageEvent);
      expect(ch.posted.some((p) => (p as { requestId?: string }).requestId === 'r1')).toBe(true);

      ch.onmessage?.({
        data: { type: 'SET_PAUSED', paused: false },
      } as MessageEvent);
      expect(inspector.snapshot().paused).toBe(false);

      ch.onmessage?.({
        data: { type: 'INSPECTOR_REQUEST_METRICS', requestId: 'r2' },
      } as MessageEvent);
      await vi.waitFor(() => {
        expect(ch.posted.some((p) => (p as { requestId?: string }).requestId === 'r2')).toBe(true);
      });

      unsub();

      // Dispose cleans up global, channel, and listeners
      await handleOn.dispose();
      expect(inspector.isDisposed).toBe(true);
      expect((window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__).toBeUndefined();
      expect(ch.closed).toBe(true);
    } finally {
      warnSpy.mockRestore();
      restoreEnv();
    }
  });

  it('resolves bundled audio from sceneBundleBytes without sceneUrl under live HTTP location.href (0 extra fetches)', async () => {
    const { bundleBytes, gcolBytes } = buildSampleGscnb();
    const origPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.history.pushState({}, '', '/assets/worker.js');
    const pageDirAudioUrl = new URL('audio/laser.gab', window.location.href).href;
    const originRootAudioUrl = `${window.location.origin}/audio/laser.gab`;

    let workerInst!: {
      onmessage: ((ev: MessageEvent) => void) | null;
      postMessage: (msg: WorkerIncomingMessage, transfer?: Transferable[]) => void;
      terminate: () => void;
    };
    const postedMsgs: WorkerIncomingMessage[] = [];

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      constructor() {
        workerInst = this;
      }
      postMessage(msg: WorkerIncomingMessage, transfer?: Transferable[]): void {
        if (msg.type === 'INIT') {
          const abTransfers = (transfer ?? []).filter(
            (t): t is ArrayBuffer => t instanceof ArrayBuffer,
          );
          const { canvas: _c, inputSab: _i, audioRingSab: _a, ...rest } = msg;
          const cloned = structuredClone(rest, { transfer: abTransfers });
          postedMsgs.push({ ...msg, ...cloned } as WorkerIncomingMessage);
          queueMicrotask(() => {
            workerInst.onmessage?.({
              data: {
                type: 'UPLOAD_SOUNDS',
                requestId: 101,
                requests: [
                  { assetId: 21, format: 'encoded-url', url: 'audio/laser.gab' },
                  { assetId: 22, format: 'encoded-url', url: pageDirAudioUrl },
                  { assetId: 23, format: 'encoded-url', url: originRootAudioUrl },
                ],
              },
            } as MessageEvent);
            queueMicrotask(() => {
              workerInst.onmessage?.({
                data: {
                  type: 'READY',
                  backend: 'webgpu',
                  simdTier: 'simd128',
                  hostMode: 'worker-sab',
                  metrics: makeFakeMetrics(),
                },
              } as MessageEvent);
            });
          });
        } else {
          postedMsgs.push(msg);
          if (msg.type === 'DISPOSE') {
            queueMicrotask(() => {
              workerInst.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
            });
          }
        }
      }
      terminate(): void {}
    }

    const fetchSpy = vi.fn(async (url: string) => {
      throw new Error(`Unexpected HTTP fetch when sceneBundleBytes provided: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const uploadPcmSpy = vi.fn(async () => ({
      assetId: 21,
      slabByteOffset: 0,
      byteLength: 16,
      sampleFrames: 4,
      channels: 1 as const,
      sampleRateHz: 48_000,
      format: 0,
    }));
    const ensureUploaderSpy = vi.fn(async () => ({
      uploadPcmAsset: uploadPcmSpy,
      uploadImaAdpcmAsset: vi.fn(),
    }));
    const transport = new SabSpscAudioTransport();
    vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: {
        state: 'running',
        sampleRate: 48_000,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      transport,
      uploader: { uploadPcmAsset: vi.fn(), uploadImaAdpcmAsset: vi.fn() },
      ensureUploader: ensureUploaderSpy,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as unknown as AudioEngineHost);

    const restoreEnv = setupModeAEnvironment(MockWorker);
    try {
      const { canvas, uiMount } = mountCanvas('gscnb-bytes-http');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        wasmBaseUrl: 'https://cdn.test/wasm',
        sceneBundleBytes: bundleBytes,
      });

      await vi.waitFor(() => {
        expect(
          postedMsgs.some((m) => m.type === 'SOUNDS_UPLOADED' && m.requestId === 101),
        ).toBe(true);
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(ensureUploaderSpy).toHaveBeenCalledOnce();
      expect(uploadPcmSpy).toHaveBeenCalledTimes(3);

      const initMsg = postedMsgs.find((m) => m.type === 'INIT');
      expect(initMsg).toBeDefined();
      if (initMsg?.type === 'INIT') {
        expect(initMsg.sceneUrl).toBeUndefined();
        expect(initMsg.sceneData).toMatchObject({ schema: 'gerry.scene/1', dim: 3 });
        expect(Array.from(initMsg.sceneGcolBytes!)).toEqual(Array.from(gcolBytes));
        expect(initMsg.sceneBundleEntries?.['audio/laser.gab']).toBeDefined();
      }
      const soundsAck = postedMsgs.find(
        (m) => m.type === 'SOUNDS_UPLOADED' && m.requestId === 101,
      );
      expect(soundsAck).toBeDefined();
      if (soundsAck?.type === 'SOUNDS_UPLOADED') {
        expect(soundsAck.error).toBeUndefined();
      }

      await handle.dispose();
    } finally {
      window.history.pushState({}, '', origPath);
      restoreEnv();
    }
  });
});
