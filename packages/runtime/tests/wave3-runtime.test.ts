// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioBusId, GERRY_ABI_VERSION, GcolStatus, WASM_SIMD128_PROBE_BYTES } from '@gerry-engine/abi';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  attachEngineWorkerSession,
  bootstrapEngine,
  loadSimWasmModule,
  resolveSceneUrl,
  type EngineAudioUploadRequest,
  type EngineGameHost,
  type EngineRuntimeMetrics,
  type SimWasmExports,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '../src/index';

function makeStubOffscreenCanvas(): OffscreenCanvas {
  return {
    width: 640,
    height: 360,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => null,
  } as unknown as OffscreenCanvas;
}

function makeFakeMetrics(): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 1.5,
    gpuEncodeMs: 0.9,
    inputDrainUs: 30,
    gameplayUs: 120,
    simStepUs: 1100,
    audioFlushUs: 25,
    gpuSyncUs: 40,
    gpuEncodeUs: 900,
    p50SimStepMs: 1.5,
    p95SimStepMs: 2.0,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.2,
    frameIndex: 1,
    simTickCount: 1,
    totalEntities: 10,
    visibleInstances: 10,
    activeBuckets: 1,
    awakeBodies: 5,
    frameArenaUsedBytes: 256,
    simHeapUsedBytes: 4096,
    lastAcousticRaysCast: 4,
    lastVoiceOcclusion: 0.25,
    wasmMemoryBytes: 33_554_432,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 0,
    audioQuantumUs: 100,
    audioUnderruns: 0,
    uploadBytesPerFrame: 1280,
    vramTexturesBytes: 0,
    cameraPosition: [0, 5, 10],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
  };
}

function makeModeABootEnv() {
  const origIsolated = (window as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  const origWorker = (globalThis as { Worker?: unknown }).Worker;

  Object.defineProperty(window, 'crossOriginIsolated', { value: true, configurable: true });
  (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class MockOffscreen {};
  (globalThis as { Worker?: unknown }).Worker = class MockWorkerCtor {};

  return () => {
    Object.defineProperty(window, 'crossOriginIsolated', {
      value: origIsolated,
      configurable: true,
    });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    (globalThis as { Worker?: unknown }).Worker = origWorker;
  };
}

describe('@gerry-engine/runtime Wave 3A upgrades', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as { __GERRY_STATE_PROBE__?: unknown }).__GERRY_STATE_PROBE__;
  });

  it('defers sim_scene_commit until AFTER async onBeforeInit, runs lockstep sim_step_ticks(1), and records microsecond metrics', async () => {
    const mem = new WebAssembly.Memory({ initial: 4 });
    const callOrder: string[] = [];
    let tickCount = 0;
    let voiceOcclusionVal = 0.75;

    const fakeSim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_init_configured: vi.fn(() => {
        callOrder.push('sim_init_configured');
      }),
      sim_abi_version: () => GERRY_ABI_VERSION,
      sim_input_ptr: () => 64,
      sim_input_state_ptr: () => 64,
      sim_render_header_ptr: () => 256,
      sim_audio_outbox_ptr: () => 512,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: vi.fn((dt: number) => {
        callOrder.push(`sim_step_frame:${dt}`);
        return 0;
      }),
      sim_step: vi.fn(() => 0),
      sim_step_ticks: vi.fn((n: number) => {
        tickCount += n;
        callOrder.push(`sim_step_ticks:${n}`);
        return tickCount;
      }),
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 3,
      sim_awake_body_count: () => 2,
      sim_tick_count: () => tickCount,
      sim_visible_instance_count: () => 3,
      sim_active_bucket_count: () => 1,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 512,
      sim_last_acoustic_rays_cast: () => 5,
      sim_heap_used_bytes: () => 16_384,
      sim_voice_occlusion: (id: number) => (id === 42 ? voiceOcclusionVal : 0.1),
      sim_entity_pose: vi.fn((id: number, outPtr: number) => {
        if (id !== 7) return 0;
        const f32 = new Float32Array(mem.buffer, outPtr, 7);
        f32.set([1, 2, 3, 0, 0, 0, 1]);
        return 1;
      }),
      sim_scratch_ptr: () => 1024,
      sim_scene_stage_alloc: vi.fn(() => {
        callOrder.push('sim_scene_stage_alloc');
        return 4096;
      }),
      sim_scene_commit: vi.fn(() => {
        callOrder.push('sim_scene_commit');
        return GcolStatus.Ok;
      }),
    };

    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: fakeSim } })) as never);

    const initialGcol = new Uint8Array([1, 2, 3, 4]);
    const mergedGcol = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    let sawSampleRate = 0;

    const core = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      audioSampleRateHz: 96_000,
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
      forceWebGL: true,
      sceneGcolBytes: initialGcol,
      gameHost: {
        async onBeforeInit(ctx) {
          sawSampleRate = ctx.audioSampleRateHz ?? 0;
          await Promise.resolve();
          callOrder.push('onBeforeInit_async_done');
          expect(ctx.sceneGcolBytes).toEqual(initialGcol);
          ctx.setStagedSceneGcolBytes?.(mergedGcol);
        },
        async onInit() {
          await Promise.resolve();
          callOrder.push('onInit_async_done');
        },
        onBeforeFrame() {
          callOrder.push('onBeforeFrame');
        },
        stepFixedTick(_fixedDt, idx) {
          callOrder.push(`stepFixedTick:${idx}`);
        },
        onAfterFixedTick(_fixedDt, idx) {
          callOrder.push(`onAfterFixedTick:${idx}`);
        },
        onAfterFrame(_dt, ticks) {
          callOrder.push(`onAfterFrame:${ticks}`);
        },
      },
    });

    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);
    vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
      abiVersion: 0x0004_0000,
      frameIndex: 1,
      frameEpoch: 1,
      simTick: 1,
      totalEntityCount: 0,
      frameFlags: 0,
      entityMetaByteOffset: 0,
      interpAlpha: 0,
      visibleInstanceCount: 3,
      activeBucketCount: 1,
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
    });

    await core.init();

    expect(sawSampleRate).toBe(96_000);
    expect(callOrder.slice(0, 6)).toEqual([
      'onBeforeInit_async_done',
      'sim_scene_stage_alloc',
      'sim_scene_commit',
      'sim_init_configured',
      'onInit_async_done',
      'onBeforeFrame',
    ]);
    expect(fakeSim.sim_scene_commit).toHaveBeenCalledWith(mergedGcol.byteLength);

    callOrder.length = 0;
    // Step 2 fixed ticks (2/60 s + epsilon)
    core.stepSingleFrame(2 / 60 + 0.002);
    expect(callOrder).toEqual([
      'onBeforeFrame',
      'stepFixedTick:0',
      'sim_step_ticks:1',
      'onAfterFixedTick:0',
      'stepFixedTick:1',
      'sim_step_ticks:1',
      'onAfterFixedTick:1',
      'sim_step_frame:0',
      'onAfterFrame:2',
    ]);

    expect(core.readVoiceOcclusion(42)).toBeCloseTo(0.75, 5);
    expect(core.readEntityPoses([7, 99])).toEqual([
      { entity: 7, alive: true, x: 1, y: 2, z: 3, qx: 0, qy: 0, qz: 0, qw: 1 },
      { entity: 99, alive: false, x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 },
    ]);

    const metrics = core.getMetricsSnapshot();
    expect(metrics.simHeapUsedBytes).toBe(16_384);
    expect(metrics.lastVoiceOcclusion).toBeCloseTo(0.75, 5);
    expect(metrics.inputDrainUs).toBeGreaterThanOrEqual(0);
    expect(metrics.gameplayUs).toBeGreaterThanOrEqual(0);
    expect(metrics.simStepUs).toBeGreaterThanOrEqual(0);
    expect(metrics.audioFlushUs).toBeGreaterThanOrEqual(0);
    expect(metrics.gpuSyncUs).toBeGreaterThanOrEqual(0);
    expect(metrics.gpuEncodeUs).toBeGreaterThanOrEqual(0);

    await core.dispose();
  });

  it('loads 2D Wasm binary (gerry_sim_2d_simd128.wasm) via loadSimWasmModule when dim === 2', async () => {
    const wasm2dBytes = readFileSync(
      resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_2d_simd128.wasm'),
    );
    const fetchUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/wasm' }),
          arrayBuffer: async () =>
            wasm2dBytes.buffer.slice(
              wasm2dBytes.byteOffset,
              wasm2dBytes.byteOffset + wasm2dBytes.byteLength,
            ),
        } as unknown as Response;
      }),
    );

    const origInstantiateStreaming = WebAssembly.instantiateStreaming;
    (WebAssembly as unknown as { instantiateStreaming?: unknown }).instantiateStreaming = undefined;
    try {
      const loaded = await loadSimWasmModule({
        simWasmBaseUrl: 'https://example.test/wasm',
        dim: 2,
        simdTier: 'simd128',
      });
      expect(fetchUrls).toEqual(['https://example.test/wasm/gerry_sim_2d_simd128.wasm']);
      expect(loaded.simdTier).toBe('simd128');
      loaded.sim.sim_init();
      expect((loaded.sim.sim_abi_version?.() ?? 0) >>> 0).toBe(GERRY_ABI_VERSION);
    } finally {
      WebAssembly.instantiateStreaming = origInstantiateStreaming;
    }
  });

  it('routes Mode A worker UPLOAD_SOUNDS without queue deadlock, forwards string UI_EVENT & ANIM_MARKER, passes keybinds to GamepadPoller, and never invokes gameHostFactory', async () => {
    const restoreEnv = makeModeABootEnv();
    try {
      const postedToWorker: WorkerIncomingMessage[] = [];
      let mockWorkerInst!: {
        onmessage: ((ev: MessageEvent) => void) | null;
        postMessage: (msg: WorkerIncomingMessage) => void;
        terminate: () => void;
      };
      mockWorkerInst = {
        onmessage: null,
        postMessage: vi.fn((msg: WorkerIncomingMessage) => {
          postedToWorker.push(msg);
          if (msg.type === 'INIT') {
            queueMicrotask(() => {
              mockWorkerInst.onmessage?.({
                data: {
                  type: 'UPLOAD_SOUNDS',
                  requestId: 77,
                  requests: [
                    {
                      assetId: 8,
                      format: 'pcm-f32',
                      data: new Float32Array([0.1, -0.1, 0.2, -0.2]),
                      channels: 1,
                      sampleRateHz: 44_100,
                    },
                  ],
                },
              } as MessageEvent);
              queueMicrotask(() => {
                mockWorkerInst.onmessage?.({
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
          } else if (msg.type === 'PROBE_VOICE_OCCLUSION') {
            queueMicrotask(() => {
              mockWorkerInst.onmessage?.({
                data: { type: 'VOICE_OCCLUSION', requestId: msg.requestId, occlusion: 0.42 },
              } as MessageEvent);
            });
          } else if (msg.type === 'PROBE_ENTITY_POSES') {
            queueMicrotask(() => {
              mockWorkerInst.onmessage?.({
                data: {
                  type: 'ENTITY_POSES',
                  requestId: msg.requestId,
                  poses: [{ entity: 10, alive: true, x: 4, y: 5, z: 6, qx: 0, qy: 0, qz: 0, qw: 1 }],
                },
              } as MessageEvent);
            });
          } else if (msg.type === 'DISPOSE') {
            queueMicrotask(() => {
              mockWorkerInst.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
            });
          }
        }),
        terminate: vi.fn(),
      };

      const uploadPcmSpy = vi.fn(async () => ({
        assetId: 8,
        slabByteOffset: 0,
        byteLength: 16,
        sampleFrames: 4,
        channels: 1 as const,
        sampleRateHz: 44_100,
        format: 0,
      }));
      const fakeAudioHost = {
        context: {
          state: 'running',
          sampleRate: 44_100,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        transport: new SabSpscAudioTransport(),
        uploader: {
          uploadPcmAsset: uploadPcmSpy,
          uploadImaAdpcmAsset: vi.fn(),
        },
        detachSabProducer: vi.fn(),
        resume: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };
      vi.spyOn(AudioEngineHost, 'create').mockResolvedValue(
        fakeAudioHost as unknown as AudioEngineHost,
      );

      document.body.innerHTML = '<canvas id="c-w3"></canvas><div id="u-w3"></div>';
      const canvas = document.getElementById('c-w3') as HTMLCanvasElement;
      const uiMount = document.getElementById('u-w3') as HTMLElement;
      (
        canvas as unknown as { transferControlToOffscreen: () => OffscreenCanvas }
      ).transferControlToOffscreen = () => ({ width: 640, height: 360 }) as OffscreenCanvas;

      const gameHostFactory = vi.fn(() => ({}) as EngineGameHost);
      const uiEvents: Array<{ kind: number | string; payload: unknown }> = [];
      const markers: unknown[] = [];

      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        dim: 2,
        probe: true,
        workerFactory: () => mockWorkerInst as unknown as Worker,
        gameHostFactory,
        onUiEvent: (kind, payload) => {
          uiEvents.push({ kind, payload });
        },
        onAnimMarker: (marker) => {
          markers.push(marker);
        },
      });

      expect(handle.hostMode).toBe('worker-sab');
      expect(gameHostFactory).not.toHaveBeenCalled();
      expect(handle.gamepadPoller.keybinds).toBe(handle.keybinds);

      const initMsg = postedToWorker.find((m) => m.type === 'INIT');
      expect(initMsg?.type).toBe('INIT');
      if (initMsg?.type === 'INIT') {
        expect(initMsg.dim).toBe(2);
        expect(initMsg.audioSampleRateHz).toBe(44_100);
      }

      expect(uploadPcmSpy).toHaveBeenCalledTimes(1);
      expect(
        postedToWorker.some(
          (m) => m.type === 'SOUNDS_UPLOADED' && m.requestId === 77 && m.ok === true,
        ),
      ).toBe(true);

      // Pause/resume synchronizes TouchInputController UI capture
      handle.setPaused(true);
      expect(handle.touchController.isUiInputCaptured()).toBe(true);
      handle.setPaused(false);
      expect(handle.touchController.isUiInputCaptured()).toBe(false);

      // Forward string UI_EVENT and ANIM_MARKER
      mockWorkerInst.onmessage?.({
        data: { type: 'UI_EVENT', kind: 'door_breach', payload: { open: true } },
      } as MessageEvent);
      mockWorkerInst.onmessage?.({
        data: {
          type: 'ANIM_MARKER',
          marker: { entity: 3, clip: 1, marker: 9, aux16: 257, flags: 0, x: 1, y: 2, z: 3, magnitude: 1, tick: 12 },
        },
      } as MessageEvent);
      expect(uiEvents).toEqual([{ kind: 'door_breach', payload: { open: true } }]);
      expect(markers).toHaveLength(1);

      // StateProbe Mode A RPC
      const probe = (window as unknown as { __GERRY_STATE_PROBE__?: typeof handle.probe })
        .__GERRY_STATE_PROBE__;
      expect(probe).toBeDefined();
      expect(probe?.metrics.simHeapUsedBytes).toBe(4096);
      expect(await probe?.voiceOcclusion(5)).toBeCloseTo(0.42, 5);
      expect(await probe?.entityPoses([10])).toEqual([
        { entity: 10, alive: true, x: 4, y: 5, z: 6, qx: 0, qy: 0, qz: 0, qw: 1 },
      ]);
      expect(() => {
        (probe as unknown as Record<string, unknown>).metrics = {};
      }).toThrow();

      await handle.dispose();
      expect((window as { __GERRY_STATE_PROBE__?: unknown }).__GERRY_STATE_PROBE__).toBeUndefined();
    } finally {
      restoreEnv();
    }
  });

  it('lazily resolves gameHostFactory ONLY on Mode B fallback and serves direct StateProbe', async () => {
    document.body.innerHTML = '<canvas id="c-mb"></canvas><div id="u-mb"></div>';
    const canvas = document.getElementById('c-mb') as HTMLCanvasElement;
    const uiMount = document.getElementById('u-mb') as HTMLElement;

    const mem = new WebAssembly.Memory({ initial: 2 });
    const fakeSim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_init_configured: vi.fn(),
      sim_abi_version: () => GERRY_ABI_VERSION,
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 128,
      sim_audio_outbox_ptr: () => 256,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: () => 0,
      sim_step: () => 0,
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 1,
      sim_awake_body_count: () => 0,
      sim_tick_count: () => 5,
      sim_visible_instance_count: () => 1,
      sim_active_bucket_count: () => 1,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
      sim_voice_occlusion: () => 0.33,
      sim_scratch_ptr: () => 512,
      sim_entity_pose: (_id, ptr) => {
        new Float32Array(mem.buffer, ptr, 7).set([9, 8, 7, 0, 0, 0, 1]);
        return 1;
      },
    };
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: fakeSim } })) as never);

    vi.spyOn(EngineRuntimeCore.prototype, 'init').mockImplementation(async function (
      this: EngineRuntimeCore,
    ) {
      const factory = (this as unknown as { options: { gameHost?: EngineGameHost } }).options
        .gameHost;
      (this as unknown as { simExports: SimWasmExports }).simExports = fakeSim;
      await factory?.onBeforeInit?.({
        sim: fakeSim,
        renderer: this.renderer,
        inputTransport: this.inputTransport,
        audioTransport: this.audioTransport,
        hostMode: 'main-fallback',
        abiVersion: GERRY_ABI_VERSION,
        features: new Map(),
      });
      return 'webgl2';
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    const lazyFactory = vi.fn(async () => ({
      onBeforeInit: vi.fn(),
    }));

    const handle = await bootstrapEngine({
      canvas,
      uiMount,
      forceModeB: true,
      probe: true,
      wasmBaseUrl: 'https://example.test/wasm',
      gameHostFactory: lazyFactory,
    });

    expect(handle.hostMode).toBe('main-fallback');
    expect(lazyFactory).toHaveBeenCalledTimes(1);
    const probe = (window as unknown as { __GERRY_STATE_PROBE__?: typeof handle.probe })
      .__GERRY_STATE_PROBE__;
    expect(probe?.voiceOcclusion(1)).toBeCloseTo(0.33, 5);
    expect(probe?.entityPoses([2])).toEqual([
      { entity: 2, alive: true, x: 9, y: 8, z: 7, qx: 0, qy: 0, qz: 0, qw: 1 },
    ]);
    await handle.dispose();
  });

  it('prevents deadlock in attachEngineWorkerSession when uploadSounds resolves via SOUNDS_UPLOADED during INIT', async () => {
    const scopeMessages: WorkerOutgoingMessage[] = [];
    const workerSelf = {
      onmessage: null as ((ev: MessageEvent<WorkerIncomingMessage>) => void) | null,
      postMessage(msg: WorkerOutgoingMessage) {
        scopeMessages.push(msg);
      },
    };

    const origScope = globalThis as unknown as Record<string, unknown>;
    const prevOnMsg = origScope.onmessage;
    const prevPostMsg = origScope.postMessage;
    origScope.onmessage = null;
    origScope.postMessage = workerSelf.postMessage.bind(workerSelf);

    const mem = new WebAssembly.Memory({ initial: 2 });
    const fakeSim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_init_configured: vi.fn(),
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 128,
      sim_audio_outbox_ptr: () => 256,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: () => 0,
      sim_step: () => 0,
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

    vi.spyOn(EngineRuntimeCore.prototype, 'init').mockImplementation(async function (
      this: EngineRuntimeCore,
    ) {
      const opts = (this as unknown as {
        options: {
          uploadSounds?: (reqs: readonly EngineAudioUploadRequest[]) => Promise<void>;
        };
      }).options;
      await opts.uploadSounds?.([
        { assetId: 9, format: 'pcm-f32', data: new Float32Array([0, 0]) },
      ]);
      (this as unknown as { simExports: SimWasmExports }).simExports = fakeSim;
      return 'webgl2';
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    try {
      attachEngineWorkerSession();
      const onMsg = origScope.onmessage as (ev: MessageEvent<WorkerIncomingMessage>) => void;
      onMsg({
        data: {
          type: 'INIT',
          canvas: makeStubOffscreenCanvas(),
          width: 320,
          height: 240,
          pixelRatio: 1,
          inputSab: new SharedArrayBuffer(64),
          audioRingSab: null,
          simWasmBaseUrl: 'https://example.test/wasm',
          forceSimd128: true,
          forceWebGL: true,
          quality: 'competitive-120hz',
          enablePostProcessing: false,
          enableHud: false,
          audioSuspended: true,
        },
      } as MessageEvent<WorkerIncomingMessage>);

      // Wait until UPLOAD_SOUNDS appears, then send SOUNDS_UPLOADED while INIT is awaiting it
      await vi.waitFor(() => {
        expect(scopeMessages.some((m) => m.type === 'UPLOAD_SOUNDS')).toBe(true);
      });
      const uploadReq = scopeMessages.find((m) => m.type === 'UPLOAD_SOUNDS');
      if (uploadReq?.type === 'UPLOAD_SOUNDS') {
        onMsg({
          data: { type: 'SOUNDS_UPLOADED', requestId: uploadReq.requestId, ok: true },
        } as MessageEvent<WorkerIncomingMessage>);
      }
      await vi.waitFor(() => {
        expect(scopeMessages.some((m) => m.type === 'READY')).toBe(true);
      });
      void AudioBusId;
    } finally {
      origScope.onmessage = prevOnMsg;
      origScope.postMessage = prevPostMsg;
    }
  });

  it('resolves relative sceneUrl cleanly in bootstrapEngine and preserves sibling directory prefix for .gcol in EngineRuntimeCore', async () => {
    const fakeWin = {
      location: { href: 'https://game.example.com/subpath/index.html' },
    } as unknown as Window;
    expect(resolveSceneUrl(fakeWin, '/scenes/foundry.gscene.json')).toBe(
      'https://game.example.com/scenes/foundry.gscene.json',
    );
    expect(resolveSceneUrl(fakeWin, './levels/foundry.gscene.json')).toBe(
      'https://game.example.com/subpath/levels/foundry.gscene.json',
    );

    const fetchedUrls: string[] = [];
    const minimalGcol = new Uint8Array(64);
    const origLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const origFetch = globalThis.fetch;
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: 'https://game.example.com/app/worker.js' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetchedUrls.push(String(url));
        if (String(url).endsWith('.gscene.json')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              schema: 'gerry.scene/1',
              dim: 3,
              collision: { gcolUrl: 'foundry.gcol' },
            }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => minimalGcol.buffer.slice(0),
        } as Response;
      }),
    );

    const realWasmBytes = readFileSync(
      resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
    );
    let capturedSceneUrl: string | undefined;
    const core = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 320,
      height: 240,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      forceWebGL: true,
      enablePostProcessing: false,
      enableHud: false,
      simWasmBytesOverride: realWasmBytes,
      sceneUrl: '/scenes/foundry.gscene.json',
      gameHost: {
        onBeforeInit(ctx) {
          capturedSceneUrl = ctx.sceneUrl;
          // Clear synthetic zeroed stub before sim_scene_commit validates magic
          ctx.setStagedSceneGcolBytes?.(undefined);
        },
      },
    });
    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
    vi.spyOn(core.renderer, 'resize').mockImplementation(() => {});
    vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
      abiVersion: 0x0004_0000,
      frameIndex: 0,
      frameEpoch: 0,
      simTick: 0,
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
    });
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);
    try {
      await core.init();
      expect(capturedSceneUrl).toBe('https://game.example.com/scenes/foundry.gscene.json');
      expect(fetchedUrls).toEqual([
        'https://game.example.com/scenes/foundry.gscene.json',
        'https://game.example.com/scenes/foundry.gcol',
      ]);
    } finally {
      await core.dispose().catch(() => {});
      vi.stubGlobal('fetch', origFetch);
      if (origLoc) {
        Object.defineProperty(globalThis, 'location', origLoc);
      }
    }
  });
});
