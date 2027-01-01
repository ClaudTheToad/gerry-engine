import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GERRY_ABI_VERSION } from '@gerry-engine/abi';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  type BootProgressInfo,
  type EngineGameHost,
  type EngineGameHostContext,
  type EngineRuntimeMetrics,
  type SimWasmExports,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '@gerry-engine/runtime';
import * as bootstrapMod from '@gerry-engine/runtime/bootstrap';
import { GameCommandRingEncoder } from '../src/commands';
import { GameplayAi } from '../src/ai';
import { GameplayAudio } from '../src/audio';
import { GameplayCamera } from '../src/camera';
import { createGameplayHost } from '../src/host';
import { createHeadlessGame } from '../src/headless';
import { createGame, defineGame, shapes } from '../src/index';
import { GameplayScene } from '../src/scene';
import { WasmMemoryViews } from '../src/views';
import { hostGameWorker } from '../src/worker';
import { GameplayWorld } from '../src/world';

function createPolishMetricsFixture(): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 1.1,
    gpuEncodeMs: 0.5,
    inputDrainUs: 18,
    gameplayUs: 90,
    simStepUs: 850,
    audioFlushUs: 15,
    gpuSyncUs: 20,
    gpuEncodeUs: 500,
    p50SimStepMs: 1.1,
    p95SimStepMs: 1.5,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.15,
    frameIndex: 42,
    simTickCount: 42,
    totalEntities: 64,
    visibleInstances: 48,
    activeBuckets: 3,
    awakeBodies: 12,
    frameArenaUsedBytes: 512,
    simHeapUsedBytes: 2048,
    lastAcousticRaysCast: 0,
    lastVoiceOcclusion: 0,
    wasmMemoryBytes: 33_554_432,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 0,
    audioQuantumUs: 0,
    audioUnderruns: 0,
    uploadBytesPerFrame: 0,
    vramTexturesBytes: 1_048_576,
    frameP50Ms: 8.1,
    frameP95Ms: 8.9,
    frameP99Ms: 9.4,
    frameMaxMs: 10.2,
    gpuP95Ms: 2.4,
    hitchCount: 0,
    directDrawCalls: 4,
    indirectDrawCalls: 2,
    totalDrawCalls: 6,
    ttffMs: 95,
    ttiMs: 140,
    warmupMs: 32,
    compileCanvas2d: 1,
    compileMeshLoad: 2,
    compileSurfaceAdd: 1,
    compileDrawMiss: 0,
    compileAsyncSpec: 4,
    polishGovernorTier: 1,
    polishRenderScale: 0.9,
    polishLodBias: 0.25,
    polishVfxBudgetScale: 0.85,
    polishBoundClassification: 'gpu',
    polishVramUsedKiB: 4096,
    polishVramBudgetKiB: 524_288,
    polishEvictions: 1,
    polishSubpixelCulled: 5,
    cameraPosition: [0, 3, 8],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
  };
}

function makeFakeSim(memory = new WebAssembly.Memory({ initial: 2 })): SimWasmExports {
  return {
    memory,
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
}

function createSceneHarness() {
  const views = new WasmMemoryViews();
  views.refresh(new WebAssembly.Memory({ initial: 2 }));
  const encoder = new GameCommandRingEncoder();
  const world = new GameplayWorld(encoder, views);
  const camera = new GameplayCamera(encoder, views);
  const audio = new GameplayAudio(encoder, null);
  const ai = new GameplayAi(encoder, views);
  const scene = new GameplayScene({
    encoder,
    world,
    audio,
    camera,
    ai,
    shapeIds: { box: 0 as never },
    soundIds: {},
    disposables: [],
  });
  return { scene };
}

describe('v0.6.5 Polish Gameplay SDK Integration (Stage 3C)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('defers secondary chunk.lodUrls[1..] during scene.load() under Polish streaming and streams/swaps lazily via streamer + staticWorld', async () => {
    const { scene } = createSceneHarness();
    const loadGltfMock = vi.fn(async (url: string) => ({ scene: { name: url }, animations: [] }));
    const enqueueUpgradeMock = vi.fn(async (_key: string, run: () => Promise<unknown>) => run());
    const prepareChunkLodChainsMock = vi.fn(async () => 1);
    const swapChunkLodMock = vi.fn(() => true);
    const loadStaticWorldChunkMock = vi.fn(async (url: string) => ({
      chunkId: 'arena',
      group: {},
      batches: [],
      materials: [],
      drawCallCount: 1,
      maxTextureTapsPerFragment: 1,
      instanceCount: 1,
      dispose: vi.fn(),
      loadedUrl: url,
    }));

    const mockRenderer = {
      streamer: {
        loadGltf: loadGltfMock,
        enqueueUpgrade: enqueueUpgradeMock,
      },
      staticWorld: {
        prepareChunkLodChains: prepareChunkLodChainsMock,
        swapChunkLod: swapChunkLodMock,
      },
      loadStaticWorldChunk: loadStaticWorldChunkMock,
    };

    scene.bindContext({ renderer: mockRenderer } as never);

    // 1. Default Polish streaming: loads ONLY base lodUrls[0], defers lodUrls[1..]
    await scene.load({
      schema: 'gerry.scene/1',
      staticChunks: [
        {
          id: 'arena',
          url: 'https://cdn.test/arena_lod0.glb',
          lodUrls: [
            'https://cdn.test/arena_lod0.glb',
            'https://cdn.test/arena_lod1.glb',
            'https://cdn.test/arena_lod2.glb',
          ],
        },
      ],
    });

    expect(loadStaticWorldChunkMock).toHaveBeenCalledTimes(1);
    expect(loadStaticWorldChunkMock).toHaveBeenCalledWith(
      'https://cdn.test/arena_lod0.glb',
      expect.objectContaining({ chunkId: 'arena' }),
    );
    expect(loadGltfMock).not.toHaveBeenCalled();
    expect(enqueueUpgradeMock).not.toHaveBeenCalled();
    expect(scene.getChunkLodUrls('arena')).toEqual([
      'https://cdn.test/arena_lod0.glb',
      'https://cdn.test/arena_lod1.glb',
      'https://cdn.test/arena_lod2.glb',
    ]);
    expect(scene.getDeferredChunkLodUrls('arena')).toEqual([
      'https://cdn.test/arena_lod1.glb',
      'https://cdn.test/arena_lod2.glb',
    ]);

    // Lazy stream of LOD 1 routes through streamer.enqueueUpgrade + staticWorld.prepareChunkLodChains + swapChunkLod
    expect(await scene.streamChunkLod('arena', 1, { swap: true })).toBe(true);
    expect(enqueueUpgradeMock).toHaveBeenCalledWith(
      'chunk_lod:arena:https://cdn.test/arena_lod1.glb',
      expect.any(Function),
    );
    expect(loadGltfMock).toHaveBeenCalledTimes(1);
    expect(loadGltfMock).toHaveBeenCalledWith('https://cdn.test/arena_lod1.glb');
    expect(prepareChunkLodChainsMock).toHaveBeenCalledWith('arena', {
      scene: { name: 'https://cdn.test/arena_lod1.glb' },
      animations: [],
    });
    expect(swapChunkLodMock).toHaveBeenCalledWith('arena', {
      scene: { name: 'https://cdn.test/arena_lod1.glb' },
      animations: [],
    });

    // 2. Backward-compatible eager preload when preloadAllLods === true
    loadStaticWorldChunkMock.mockClear();
    loadGltfMock.mockClear();
    prepareChunkLodChainsMock.mockClear();
    await scene.load({
      schema: 'gerry.scene/1',
      staticChunks: [
        {
          id: 'eagerChunk',
          url: 'https://cdn.test/eager_lod0.glb',
          lodUrls: ['https://cdn.test/eager_lod0.glb', 'https://cdn.test/eager_lod1.glb'],
          preloadAllLods: true,
        },
      ],
    });
    expect(loadGltfMock).toHaveBeenCalledTimes(1);
    expect(loadGltfMock).toHaveBeenCalledWith('https://cdn.test/eager_lod1.glb');
    expect(prepareChunkLodChainsMock).toHaveBeenCalledTimes(1);

    // 3. Backward-compatible eager preload when ctx.polish.enabled === false
    loadStaticWorldChunkMock.mockClear();
    loadGltfMock.mockClear();
    prepareChunkLodChainsMock.mockClear();
    scene.bindContext({ renderer: mockRenderer, polish: { enabled: false } } as never);
    await scene.load({
      schema: 'gerry.scene/1',
      staticChunks: [
        {
          id: 'legacyChunk',
          url: 'https://cdn.test/legacy_lod0.glb',
          lodUrls: ['https://cdn.test/legacy_lod0.glb', 'https://cdn.test/legacy_lod1.glb'],
        },
      ],
    });
    expect(loadGltfMock).toHaveBeenCalledTimes(1);
    expect(loadGltfMock).toHaveBeenCalledWith('https://cdn.test/legacy_lod1.glb');
  });

  it('forwards polish, lockCull, loadingScreen, onBootProgress, manifest.vfx, setLockCull, getLockCull, and getMetrics cleanly in Mode A client.ts', async () => {
    const metricsFixture = createPolishMetricsFixture();
    let lockCullState = true;
    const setLockCullSpy = vi.fn((locked: boolean) => {
      lockCullState = locked;
    });
    const getLockCullSpy = vi.fn(() => lockCullState);
    const bootProgressCalls: BootProgressInfo[] = [];
    const seenBootstrapOpts: Array<Record<string, unknown>> = [];

    vi.spyOn(bootstrapMod, 'bootstrapEngine').mockImplementation(async (opts) => {
      seenBootstrapOpts.push(opts as unknown as Record<string, unknown>);
      opts.onBootProgress?.({
        phase: 'ready',
        phaseCode: 6,
        progressBps: 10_000,
        label: 'Ready',
        curtainDropped: true,
      });
      return {
        hostMode: 'worker-sab',
        backend: 'webgpu',
        simdTier: 'simd128',
        crossOriginIsolated: true,
        inputTransport: {} as never,
        keybinds: { registerAction: vi.fn(() => 22) } as never,
        pointerKeyboard: {} as never,
        gamepadPoller: { triggerDualRumble: vi.fn(async () => true) } as never,
        touchController: {} as never,
        touchControls: {} as never,
        webHidDualSense: { setAdaptiveTriggers: vi.fn(async () => true) } as never,
        uiOverlay: {} as never,
        audioHost: null,
        game: { readUiState: () => new Float32Array(64) } as never,
        nav: {} as never,
        ai: {} as never,
        probe: { metrics: metricsFixture } as never,
        requestMetrics: vi.fn(async () => metricsFixture),
        requestNavSnapshot: vi.fn(),
        requestAiSnapshot: vi.fn(),
        probeAssetStreaming: vi.fn(),
        resumeAudio: vi.fn(async () => {}),
        setPaused: vi.fn(),
        toggleHud: vi.fn(),
        setBusGain: vi.fn(),
        setCollisionDebug: vi.fn(),
        setNavDebug: vi.fn(),
        setDebugDraw: vi.fn(),
        setAutoLockOnCanvasClick: vi.fn(),
        setGtaoEnabled: vi.fn(),
        setLook: vi.fn(),
        applyLookPreset: vi.fn(),
        getLook: vi.fn(),
        setDynamicLights: vi.fn(),
        setProjectedDecals: vi.fn(),
        readWorldStateHash: vi.fn(async () => '0x0'),
        sendGameCommand: vi.fn(),
        callGameRpc: vi.fn(),
        setLockCull: setLockCullSpy,
        getLockCull: getLockCullSpy,
        exportBugReport: vi.fn(async () => ({}) as never),
        dispose: vi.fn(async () => {}),
      };
    });

    const origWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { location: { search: '' } };
    try {
      const fakeCanvas = { ownerDocument: {} } as unknown as HTMLCanvasElement;
      const fakeUiMount = {} as unknown as HTMLElement;
      const manifest = {
        actions: { fire: { keys: ['Space'] } },
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        polish: {
          governorMode: 'auto-mobile-only' as const,
          warmupBudgetMs: 3000,
        },
        vfx: ['spark', 'muzzle'],
      };

      const handle = await createGame({
        canvas: fakeCanvas,
        uiMount: fakeUiMount,
        manifest,
        game: defineGame(manifest, () => {}),
        worker: () => ({}) as Worker,
        polish: { targetFps: 90 },
        lockCull: true,
        loadingScreen: { title: 'Polish Boot', label: 'Loading arena...' },
        onBootProgress: (info) => bootProgressCalls.push(info),
      });

      expect(seenBootstrapOpts[0]).toMatchObject({
        polish: {
          governorMode: 'auto-mobile-only',
          warmupBudgetMs: 3000,
          targetFps: 90,
          declaredVfxCount: 2,
          lockCull: true,
        },
        lockCull: true,
        loadingScreen: { title: 'Polish Boot', label: 'Loading arena...' },
      });
      expect(bootProgressCalls).toEqual([
        {
          phase: 'ready',
          phaseCode: 6,
          progressBps: 10_000,
          label: 'Ready',
          curtainDropped: true,
        },
      ]);

      expect(handle.getLockCull()).toBe(true);
      handle.setLockCull(false);
      expect(setLockCullSpy).toHaveBeenCalledWith(false);
      expect(handle.getLockCull()).toBe(false);

      const m = handle.getMetrics();
      expect(m.frameP95Ms).toBe(8.9);
      expect(m.hitchCount).toBe(0);
      expect(m.directDrawCalls).toBe(4);
      expect(m.indirectDrawCalls).toBe(2);
      expect(m.totalDrawCalls).toBe(6);
      expect(m.polishGovernorTier).toBe(1);
      expect(m.polishRenderScale).toBe(0.9);
      expect(m.polishVramUsedKiB).toBe(4096);
      expect(m.polishSubpixelCulled).toBe(5);

      // Explicit polish.vfxPrewarm=false suppresses manifest.vfx auto-prewarm; omitting VFX leaves declaredVfxCount undefined
      const manifestNoPrewarm = { actions: { fire: { keys: ['Space'] } }, vfx: ['spark'] };
      await createGame({
        canvas: fakeCanvas,
        uiMount: fakeUiMount,
        manifest: manifestNoPrewarm,
        game: defineGame(manifestNoPrewarm, () => {}),
        worker: () => ({}) as Worker,
        polish: { vfxPrewarm: false },
      });
      expect(seenBootstrapOpts[1]?.polish).toEqual({ vfxPrewarm: false });

      await createGame({
        canvas: fakeCanvas,
        uiMount: fakeUiMount,
        manifest: { actions: { fire: { keys: ['Space'] } } },
        game: defineGame({ actions: { fire: { keys: ['Space'] } } }, () => {}),
        worker: () => ({}) as Worker,
      });
      expect(seenBootstrapOpts[2]?.polish).toBeUndefined();
    } finally {
      (globalThis as { window?: unknown }).window = origWin;
    }
  });

  it('keeps Mode A client.ts bundle free of three, ./host, and full @gerry-engine/ui-layer', async () => {
    const clientSrc = readFileSync(resolve(import.meta.dirname, '../src/client.ts'), 'utf8');
    expect(clientSrc).not.toMatch(/from\s+['"]three['"]/);
    expect(clientSrc).not.toMatch(/from\s+['"]\.\/host['"]/);
    expect(clientSrc).not.toMatch(/from\s+['"]@gerry-engine\/ui-layer['"]/);

    const rootDir = resolve(import.meta.dirname, '../../..');
    const virtualEntryId = '\0virtual-v065-mode-a.ts';
    const result = await viteBuild({
      root: rootDir,
      logLevel: 'silent',
      resolve: {
        alias: {
          '@gerry-engine/abi': resolve(rootDir, 'packages/abi/src/index.ts'),
          '@gerry-engine/platform-input': resolve(rootDir, 'packages/platform-input/src/index.ts'),
          '@gerry-engine/ui-layer/loading-curtain': resolve(
            rootDir,
            'packages/ui-layer/src/loading-curtain.ts',
          ),
          '@gerry-engine/ui-layer/error-banner': resolve(
            rootDir,
            'packages/ui-layer/src/error-banner.ts',
          ),
          '@gerry-engine/ui-layer': resolve(rootDir, 'packages/ui-layer/src/index.ts'),
          '@gerry-engine/renderer-webgpu/look': resolve(rootDir, 'packages/renderer-webgpu/src/look.ts'),
          '@gerry-engine/renderer-webgpu': resolve(rootDir, 'packages/renderer-webgpu/src/index.ts'),
          '@gerry-engine/audio-host/host': resolve(rootDir, 'packages/audio-host/src/host.ts'),
          '@gerry-engine/audio-host/worklet-entry': resolve(
            rootDir,
            'packages/audio-host/src/worklet-entry.ts',
          ),
          '@gerry-engine/audio-host': resolve(rootDir, 'packages/audio-host/src/index.ts'),
          '@gerry-engine/runtime/flags': resolve(rootDir, 'packages/runtime/src/flags.ts'),
          '@gerry-engine/runtime/bootstrap': resolve(rootDir, 'packages/runtime/src/bootstrap.ts'),
          '@gerry-engine/runtime/inspector': resolve(rootDir, 'packages/runtime/src/inspector.ts'),
          '@gerry-engine/runtime/look': resolve(rootDir, 'packages/runtime/src/look.ts'),
          '@gerry-engine/runtime/bugreport': resolve(rootDir, 'packages/runtime/src/bugreport.ts'),
          '@gerry-engine/runtime/errors': resolve(rootDir, 'packages/runtime/src/errors.ts'),
          '@gerry-engine/runtime': resolve(rootDir, 'packages/runtime/src/index.ts'),
          '@gerry-engine/gameplay/headless': resolve(rootDir, 'packages/gameplay/src/headless.ts'),
          '@gerry-engine/gameplay/worker': resolve(rootDir, 'packages/gameplay/src/worker.ts'),
          '@gerry-engine/gameplay/scene': resolve(rootDir, 'packages/gameplay/src/scene.ts'),
          '@gerry-engine/gameplay/unstable': resolve(rootDir, 'packages/gameplay/src/unstable.ts'),
          '@gerry-engine/gameplay': resolve(rootDir, 'packages/gameplay/src/index.ts'),
        },
      },
      plugins: [
        {
          name: 'virtual-v065-mode-a',
          resolveId(id) {
            return id === virtualEntryId ? id : null;
          },
          load(id) {
            if (id === virtualEntryId) {
              return `
                import { createGame, defineGame, shapes } from '@gerry-engine/gameplay';
                export const manifest = {
                  shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
                  polish: { governorMode: 'auto-mobile-only' },
                };
                export function boot(canvas: HTMLCanvasElement, worker: () => Worker) {
                  return createGame({
                    canvas,
                    manifest,
                    game: async () => defineGame(manifest, () => {}),
                    worker,
                    lockCull: true,
                    loadingScreen: { title: 'Boot' },
                  });
                }
              `;
            }
            return null;
          },
        },
      ],
      build: {
        write: false,
        rollupOptions: { input: virtualEntryId },
      },
    });

    const outputs = Array.isArray(result) ? result : [result];
    const chunks = outputs.flatMap((o) => ('output' in o ? o.output : []));
    const entryChunk = chunks.find((c) => c.type === 'chunk' && c.isEntry);
    expect(entryChunk).toBeDefined();
    if (entryChunk && entryChunk.type === 'chunk') {
      expect(entryChunk.code.length).toBeLessThanOrEqual(163_840);
      expect(entryChunk.code).not.toMatch(/__THREE__|WebGPURenderer|createGameplayHost/);
    }
  });

  it('handles SET_LOCK_CULL, SET_POLISH_GOVERNOR_MODE, and INIT Polish/BOOT_PROGRESS forwarding in worker.ts', async () => {
    const scopePosted: WorkerOutgoingMessage[] = [];
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevOnMsg = scope.onmessage;
    const prevPost = scope.postMessage;
    scope.onmessage = null;
    scope.postMessage = (m: WorkerOutgoingMessage) => {
      scopePosted.push(m);
    };

    const fakeSim = makeFakeSim();
    let capturedCoreOpts: Record<string, unknown> | null = null;
    const setLockCullSpy = vi.spyOn(EngineRuntimeCore.prototype, 'setLockCull').mockImplementation(() => {});
    const setGovModeSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'setPolishGovernorMode')
      .mockImplementation(() => {});

    vi.spyOn(EngineRuntimeCore.prototype, 'init').mockImplementation(async function (
      this: EngineRuntimeCore,
    ) {
      const opts = (this as unknown as {
        options: {
          polish?: unknown;
          lockCull?: boolean;
          replay?: string | boolean | null;
          deterministic?: boolean;
          onBootProgress?: (p: BootProgressInfo) => void;
          gameHost?: EngineGameHost;
        };
      }).options;
      capturedCoreOpts = opts as unknown as Record<string, unknown>;
      opts.onBootProgress?.({
        phase: 'pipeline-warmup',
        phaseCode: 5,
        progressBps: 7500,
        label: 'Warming up...',
      });
      await opts.gameHost?.onBeforeInit?.({
        sim: fakeSim,
        renderer: null,
        headless: true,
        inputTransport: this.inputTransport,
        audioTransport: this.audioTransport,
        hostMode: 'worker-sab',
        abiVersion: GERRY_ABI_VERSION,
        features: new Map(),
      });
      (this as unknown as { simExports: SimWasmExports }).simExports = fakeSim;
      return 'webgl2';
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    const game = defineGame(
      {
        shapes: { cube: shapes.box(0.5, 0.5, 0.5) },
        vfx: ['spark'],
      },
      () => {},
    );

    try {
      hostGameWorker(game);
      const onMsg = scope.onmessage as (ev: MessageEvent<WorkerIncomingMessage>) => void;
      onMsg({
        data: {
          type: 'INIT',
          canvas: { width: 640, height: 360 } as unknown as OffscreenCanvas,
          width: 640,
          height: 360,
          pixelRatio: 1,
          inputSab: new SharedArrayBuffer(64),
          audioRingSab: null,
          simWasmBaseUrl: 'https://assets.test/wasm',
          forceSimd128: true,
          forceWebGL: true,
          quality: 'competitive-120hz',
          enablePostProcessing: true,
          enableHud: false,
          audioSuspended: true,
          polish: { enabled: true, governorMode: 'auto-mobile-only' },
          lockCull: true,
          replay: 'trace-check',
          deterministic: true,
        },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'READY')).toBe(true);
      });

      expect(capturedCoreOpts).toMatchObject({
        polish: {
          enabled: true,
          governorMode: 'auto-mobile-only',
          declaredVfxCount: 1,
          lockCull: true,
        },
        lockCull: true,
        replay: 'trace-check',
        deterministic: true,
      });
      expect(scopePosted).toContainEqual({
        type: 'BOOT_PROGRESS',
        progress: {
          phase: 'pipeline-warmup',
          phaseCode: 5,
          progressBps: 7500,
          label: 'Warming up...',
        },
      });

      onMsg({ data: { type: 'SET_LOCK_CULL', locked: true } } as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'SET_POLISH_GOVERNOR_MODE', mode: 'auto-all' },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(setLockCullSpy).toHaveBeenCalledWith(true);
        expect(setGovModeSpy).toHaveBeenCalledWith('auto-all');
      });

      onMsg({ data: { type: 'DISPOSE' } } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'DISPOSED')).toBe(true);
      });
    } finally {
      scope.onmessage = prevOnMsg;
      scope.postMessage = prevPost;
    }
  });

  it('keeps defineGame(), host.ts, scene.ts, and worker.ts 100% DOM-free (GE_E012) and prewarms VFX only when used', async () => {
    for (const fileName of ['host.ts', 'scene.ts', 'worker.ts', 'manifest.ts']) {
      const src = readFileSync(resolve(import.meta.dirname, `../src/${fileName}`), 'utf8');
      expect(src).not.toMatch(/\b(?:window|document)\b/);
    }

    const rootDir = resolve(import.meta.dirname, '../../..');
    const cleanGame = defineGame(
      {
        shapes: { b: shapes.box(0.5, 0.5, 0.5) },
        polish: { enabled: true, governorMode: 'auto-all' },
        vfx: ['spark'],
      },
      (g) => {
        g.behavior('spawn', {
          start() {
            g.world.spawnBody({ shape: g.shapes.b, x: 0, y: 1, z: 0 });
          },
        });
      },
    );
    const session = await createHeadlessGame({ game: cleanGame, rootDir });
    session.step(2);
    expect(session.snapshot().tick).toBe(2);
    await session.dispose();

    const domGame = defineGame({ shapes: { b: shapes.box(0.5, 0.5, 0.5) } }, () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      void (document as any).createElement('div');
    });
    let caughtDomErr: unknown;
    try {
      const badSession = await createHeadlessGame({ game: domGame, rootDir, strict: 'throw' });
      await badSession.dispose();
    } catch (err) {
      caughtDomErr = err;
    }
    expect(caughtDomErr).toMatchObject({ code: 'GE_E012' });

    // host.ts auto-VFX prewarm: skips when unused, runs when manifest.vfx is declared without runtime declaredVfxCount
    const sim = makeFakeSim();
    const prewarmUnusedSpy = vi.fn(() => true);
    const hostUnused = createGameplayHost(defineGame({ shapes: { b: shapes.box(0.5, 0.5, 0.5) } }, () => {}));
    const unusedCtx: EngineGameHostContext = {
      sim,
      renderer: {
        getVfxStats: () => ({ initialized: false }),
        getVfxSystem: () => ({ prewarm: prewarmUnusedSpy }),
      } as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    };
    await hostUnused.onBeforeInit?.(unusedCtx);
    await hostUnused.onInit?.(unusedCtx);
    expect(prewarmUnusedSpy).not.toHaveBeenCalled();

    const prewarmUsedSpy = vi.fn(() => true);
    const hostUsed = createGameplayHost(
      defineGame({ shapes: { b: shapes.box(0.5, 0.5, 0.5) }, vfx: ['spark'] }, () => {}),
    );
    const usedCtx: EngineGameHostContext = {
      ...unusedCtx,
      renderer: {
        getVfxStats: () => ({ initialized: false }),
        getVfxSystem: () => ({ prewarm: prewarmUsedSpy }),
      } as never,
    };
    await hostUsed.onBeforeInit?.(usedCtx);
    await hostUsed.onInit?.(usedCtx);
    expect(prewarmUsedSpy).toHaveBeenCalledTimes(1);
  });
});
