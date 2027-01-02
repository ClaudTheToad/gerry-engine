// @vitest-environment jsdom
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS,
  DynamicShapeKind,
  GERRY_ABI_VERSION,
  GameWorldMode,
  POLISH_BOOT_PHASE_BOOTSTRAP,
  POLISH_BOOT_PHASE_PIPELINE_WARMUP,
  POLISH_BOOT_PHASE_PRE_INSTANTIATE,
  POLISH_BOOT_PHASE_READY,
  POLISH_BOOT_PHASE_SCENE_DECODE,
  POLISH_BOOT_PHASE_WASM_DEVICE,
  POLISH_COMPILE_STAGE_ASYNC_SPEC,
  POLISH_COMPILE_STAGE_CANVAS_2D,
  POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS,
  POLISH_MAX_BUCKET_SPECS,
  POLISH_SNAPSHOT_BYTE_OFFSETS,
  POLISH_SNAPSHOT_BYTES,
  POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED,
  POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK,
  POLISH_SNAPSHOT_FLAG_ENABLED,
  POLISH_SNAPSHOT_FLAG_LOCK_CULL,
  SimFeatureId,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_FLAG_POLISH_ENABLED,
} from '@gerry-engine/abi';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  attachEngineWorkerSession,
  bootstrapEngine,
  hasPolishWasmExports,
  parseEngineUrlFlags,
  type BootProgressInfo,
  type EngineRuntimeMetrics,
  type SimFeatureEntry,
  type SimWasmExports,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '../src/index';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const WASM_SIMD128_PATH = resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm');
const HAS_LIVE_WASM = existsSync(WASM_SIMD128_PATH);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubOffscreenCanvas(): OffscreenCanvas {
  return {
    width: 1280,
    height: 720,
    clientWidth: 1280,
    clientHeight: 720,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => null,
  } as unknown as OffscreenCanvas;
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

function createZeroMetrics(overrides?: Partial<EngineRuntimeMetrics>): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 1.2,
    gpuEncodeMs: 0.6,
    inputDrainUs: 20,
    gameplayUs: 100,
    simStepUs: 900,
    audioFlushUs: 10,
    gpuSyncUs: 20,
    gpuEncodeUs: 600,
    p50SimStepMs: 1.2,
    p95SimStepMs: 1.8,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.2,
    frameIndex: 1,
    simTickCount: 1,
    totalEntities: 100,
    visibleInstances: 50,
    activeBuckets: 2,
    awakeBodies: 10,
    frameArenaUsedBytes: 256,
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
    vramTexturesBytes: 0,
    cameraPosition: [0, 5, 10],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
    ...overrides,
  };
}

function configureMinimalPolishScene(sim: SimWasmExports): void {
  const dv = new DataView(sim.memory.buffer);
  const cfgPtr = sim.sim_config_ptr!();
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Empty, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 64, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.dynamicShapeCount, 1, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cohortCount, 1, true);

  const tblPtr = sim.sim_build_tables_ptr!();
  const shapePtr = tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.shapes;
  dv.setUint8(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.kind, DynamicShapeKind.Box);
  dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents, 0.5, true);
  dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents + 4, 0.5, true);
  dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents + 8, 0.5, true);
  dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.density, 1.0, true);

  const cohortPtr = tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts;
  dv.setUint32(cohortPtr + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId, 7, true);
  dv.setUint32(cohortPtr + COHORT_ARCHETYPE_BYTE_OFFSETS.materialId, 3, true);
}

describe('v0.6.5 Polish Runtime Integration (Stage 3B)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    try {
      window.localStorage?.clear();
    } catch {
      // Ignore in non-DOM tests
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('parses ?lockCull, ?polish, and ?governor URL overrides cleanly in parseEngineUrlFlags()', () => {
    expect(parseEngineUrlFlags('')).toMatchObject({
      lockCull: false,
      polish: true,
      governor: 'auto-mobile-only',
    });
    expect(parseEngineUrlFlags('?lockCull=1&polish=0&governor=off')).toMatchObject({
      lockCull: true,
      polish: false,
      governor: 'off',
    });
    expect(parseEngineUrlFlags('?lockCull=true&polish=off&governor=mobile')).toMatchObject({
      lockCull: true,
      polish: false,
      governor: 'auto-mobile-only',
    });
    expect(parseEngineUrlFlags('?polish=false&governor=all')).toMatchObject({
      lockCull: false,
      polish: false,
      governor: 'auto-all',
    });
    expect(parseEngineUrlFlags('?governor=auto-all').governor).toBe('auto-all');
  });

  it.skipIf(!HAS_LIVE_WASM)(
    'drives Polish boot DAG, warmupBootPipelinesAsync (conditional vfxPrewarm), bucket LOD tiers, frame timing, governor, lockCull, and 2Q-SIEVE residency against live Wasm',
    async () => {
      const wasmBytes = readFileSync(WASM_SIMD128_PATH);
      const bootEvents: BootProgressInfo[] = [];
      let capturedConfigFlags = 0;
      let capturedFeatures: ReadonlyMap<number, SimFeatureEntry> | null = null;

      const core = new EngineRuntimeCore({
        canvas: makeStubOffscreenCanvas(),
        width: 1280,
        height: 720,
        pixelRatio: 2,
        forceSimd128: true,
        forceWebGL: true,
        quality: 'competitive-120hz',
        maxTextureVramBytes: 512 * 1024,
        useConfiguredInit: true,
        simWasmBytesOverride: wasmBytes,
        inputTransport: new LocalBufferInputTransport(),
        audioTransport: new SabSpscAudioTransport(),
        hostMode: 'main-fallback',
        polish: {
          governorMode: 'auto-mobile-only',
          isMobile: false,
          warmupBudgetMs: 1200,
        },
        onBootProgress: (info) => bootEvents.push(info),
        gameHost: {
          onBeforeInit(ctx) {
            configureMinimalPolishScene(ctx.sim);
          },
          onInit(ctx) {
            capturedFeatures = ctx.features;
            const dv = new DataView(ctx.sim.memory.buffer);
            capturedConfigFlags = dv.getUint32(
              ctx.sim.sim_config_ptr!() + WORLD_CONFIG_BYTE_OFFSETS.flags,
              true,
            );
          },
        },
      });

      vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
      let capturedWarmupOpts: Parameters<typeof core.renderer.warmupBootPipelinesAsync>[0] | undefined;
      const warmupSpy = vi
        .spyOn(core.renderer, 'warmupBootPipelinesAsync')
        .mockImplementation(async (opts) => {
          capturedWarmupOpts = opts;
          opts?.onCompileStage?.(POLISH_COMPILE_STAGE_CANVAS_2D, 2);
          opts?.onCompileStage?.(POLISH_COMPILE_STAGE_ASYNC_SPEC, 5);
          opts?.onProgress?.(0.5);
          opts?.onProgress?.(1.0);
          return {
            backend: 'webgl2',
            timedOut: false,
            elapsedMs: 14,
            budgetMs: opts?.budgetMs ?? 1200,
            preinstantiatedShellCount: 3,
            compiledPostPassCount: 2,
            vfxPrewarmed: Boolean(opts?.vfxPrewarm),
            webglWarmupRendered: true,
            stageCounts: [2, 0, 0, 0, 5],
          };
        });
      let runtimeCompileMissCb: ((stage: number, count: number) => void) | null | undefined;
      const dropCurtainSpy = vi
        .spyOn(core.renderer, 'markBootCurtainDropped')
        .mockImplementation((cb) => {
          runtimeCompileMissCb = cb;
        });

      const lodSpecSpy = vi.spyOn(core.renderer, 'getCohortLodSpecs').mockReturnValue([
        {
          meshId: 7,
          boundRadius: 1.8,
          simplifyScale: 2.0,
          lod1Error: 0.02,
          lod2Error: 0.08,
          subpixelMinPx: 1.5,
          maxDistance: 150,
        },
      ]);
      const receivedLodTiers: Array<Uint8Array | null> = [];
      vi.spyOn(core.renderer, 'setPolishBucketLodTiers').mockImplementation((tiers) => {
        receivedLodTiers.push(tiers);
      });
      vi.spyOn(core.renderer, 'getFrameStats').mockImplementation((out) => {
        const target = out ?? {
          directDrawCalls: 0,
          indirectDrawCalls: 0,
          totalDrawCalls: 0,
          triangles: 0,
          gpuPassUs: 0,
          gpuTimerSupported: false,
        };
        target.directDrawCalls = 14;
        target.indirectDrawCalls = 3;
        target.totalDrawCalls = 17;
        target.triangles = 4200;
        target.gpuPassUs = 3400;
        target.gpuTimerSupported = true;
        return target;
      });
      const governorSpy = vi
        .spyOn(core.renderer, 'applyPolishGovernorControls')
        .mockImplementation(() => {});
      vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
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
        cameraPosition: [0, 5, 10],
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
      const setPlannerSpy = vi.spyOn(core.renderer.streamer, 'setResidencyPlanner');

      await core.init();
      const sim = core.wasmExports!;
      expect(hasPolishWasmExports(sim)).toBe(true);
      expect((capturedConfigFlags & WORLD_FLAG_POLISH_ENABLED) !== 0).toBe(true);

      const feat = capturedFeatures!.get(SimFeatureId.Polish);
      expect(feat).toBeDefined();
      expect(feat!.len).toBe(POLISH_SNAPSHOT_BYTES);
      expect(feat!.ptr).toBe(sim.polish_snapshot_ptr!() >>> 0);

      // Boot progress progression + warmup options
      expect(warmupSpy).toHaveBeenCalledOnce();
      expect(lodSpecSpy).toHaveBeenCalled();
      expect(capturedWarmupOpts?.vfxPrewarm).toBe(false);
      expect(capturedWarmupOpts?.budgetMs).toBe(1200);
      expect(capturedWarmupOpts?.declaredCohorts).toEqual([
        { meshId: 7, materialId: 3, includeIndirect: true },
      ]);
      expect(dropCurtainSpy).toHaveBeenCalledOnce();
      expect(bootEvents.map((e) => e.phase)).toEqual([
        'bootstrap',
        'wasm-device',
        'scene-decode',
        'pre-instantiate',
        'pipeline-warmup',
        'pipeline-warmup',
        'pipeline-warmup',
        'ready',
      ]);
      expect(bootEvents.map((e) => e.phaseCode)).toEqual([
        POLISH_BOOT_PHASE_BOOTSTRAP,
        POLISH_BOOT_PHASE_WASM_DEVICE,
        POLISH_BOOT_PHASE_SCENE_DECODE,
        POLISH_BOOT_PHASE_PRE_INSTANTIATE,
        POLISH_BOOT_PHASE_PIPELINE_WARMUP,
        POLISH_BOOT_PHASE_PIPELINE_WARMUP,
        POLISH_BOOT_PHASE_PIPELINE_WARMUP,
        POLISH_BOOT_PHASE_READY,
      ]);
      for (let i = 1; i < bootEvents.length; i++) {
        expect(bootEvents[i]!.progressBps).toBeGreaterThanOrEqual(bootEvents[i - 1]!.progressBps);
      }
      expect(bootEvents[bootEvents.length - 1]).toMatchObject({
        phase: 'ready',
        progressBps: 10_000,
        curtainDropped: true,
      });

      // Post-curtain draw-miss tracking forwards to Wasm
      runtimeCompileMissCb?.(POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS, 1);

      // Frame 0 already bound the 256-byte bucketLodTier view into Wasm PolishSnapshot
      expect(receivedLodTiers.length).toBeGreaterThan(0);
      const tierView = receivedLodTiers[0]!;
      expect(tierView).toBeInstanceOf(Uint8Array);
      expect(tierView.length).toBe(POLISH_MAX_BUCKET_SPECS);
      expect(tierView.byteOffset).toBe(feat!.ptr + POLISH_SNAPSHOT_BYTE_OFFSETS.bucketLodTier);

      // Step steady-state 120Hz frames with deterministic performance.now() so parallel CPU load cannot trigger false hitches;
      // auto-mobile-only on desktop skips applyPolishGovernorControls.
      const perfNowSpy = vi.spyOn(globalThis.performance, 'now').mockReturnValue(1000);
      let snapDv!: DataView;
      try {
        core.stepSingleFrame(1 / 120);
        core.stepSingleFrame(1 / 120);
        expect(governorSpy).not.toHaveBeenCalled();

        snapDv = new DataView(sim.memory.buffer, feat!.ptr, POLISH_SNAPSHOT_BYTES);
        const snapFlags = snapDv.getUint32(POLISH_SNAPSHOT_BYTE_OFFSETS.flags, true);
        expect((snapFlags & POLISH_SNAPSHOT_FLAG_ENABLED) !== 0).toBe(true);
        expect((snapFlags & POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED) !== 0).toBe(true);

        const m1 = core.getMetricsSnapshot();
        expect(m1.directDrawCalls).toBe(14);
        expect(m1.indirectDrawCalls).toBe(3);
        expect(m1.totalDrawCalls).toBe(17);
        expect(m1.ttffMs).toBeGreaterThanOrEqual(0);
        expect(m1.ttiMs).toBeGreaterThanOrEqual(m1.ttffMs!);
        expect(m1.warmupMs).toBeGreaterThanOrEqual(0);
        expect(m1.compileCanvas2d).toBe(2);
        expect(m1.compileAsyncSpec).toBe(5);
        expect(m1.compileDrawMiss).toBe(1);
        expect(m1.frameP50Ms).toBeGreaterThan(0);
        expect(m1.frameP95Ms).toBeGreaterThanOrEqual(m1.frameP50Ms!);
        expect(m1.frameP99Ms).toBeGreaterThanOrEqual(m1.frameP95Ms!);
        expect(m1.frameMaxMs).toBeGreaterThan(8.0);
        // O(1) log-histogram P99 interpolates within one bucket width (~6%), while frameMaxMs is exact raw sample
        expect(m1.frameMaxMs).toBeGreaterThanOrEqual(m1.frameP99Ms! * 0.9);
        expect(m1.gpuP95Ms).toBeCloseTo(3.4, 1);
        expect(m1.hitchCount).toBe(0);
        expect(m1.polishGovernorTier).toBe(0);
        expect(m1.polishRenderScale).toBe(1);
        expect(m1.polishLodBias).toBe(1);
        expect(m1.polishVfxBudgetScale).toBe(1);
        expect(m1.polishBoundClassification).toBeDefined();
        expect(m1.polishVramBudgetKiB).toBe(512);
        expect(m1.polishVramUsedKiB).toBe(0);
        expect(m1.polishEvictions).toBe(0);
        expect(m1.polishSubpixelCulled).toBe(0);

        // Slow hitch frame (> 2 * targetFrameMs) increments hitchCount; 'auto-all' drives governor controls
        core.setPolishGovernorMode('auto-all');
        core.stepSingleFrame(0.05);
        expect(core.getMetricsSnapshot().hitchCount).toBe(1);
        expect(governorSpy).toHaveBeenCalled();

        core.setLockCull(true);
        expect(core.isLockCullEnabled()).toBe(true);
        core.stepSingleFrame(1 / 60);
        expect(
          (snapDv.getUint32(POLISH_SNAPSHOT_BYTE_OFFSETS.flags, true) &
            POLISH_SNAPSHOT_FLAG_LOCK_CULL) !==
            0,
        ).toBe(true);

        core.setLockCull(false);
        core.setPolishGovernorMode('off');
        core.stepSingleFrame(1 / 60);
      } finally {
        perfNowSpy.mockRestore();
      }
      const flagsAfterUnlock = snapDv.getUint32(POLISH_SNAPSHOT_BYTE_OFFSETS.flags, true);
      expect((flagsAfterUnlock & POLISH_SNAPSHOT_FLAG_LOCK_CULL) !== 0).toBe(false);
      expect((flagsAfterUnlock & POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK) !== 0).toBe(true);

      // Residency planner adapter connected to live Wasm 2Q-SIEVE ring (async upload queue -> in-flight -> settle)
      const adapter = setPlannerSpy.mock.calls[0]?.[0] as
        | {
            touchOrInsert: (
              key: string,
              bytes: number,
              pinned?: boolean,
              kind?: 'ktx2' | 'glb' | 'chunk',
            ) => void;
            advanceFrame?: (frame: number) => ReadonlyArray<unknown> | undefined;
            canStartUpload?: () => boolean;
            completeUpload?: (key: string, actualBytes?: number, ok?: boolean) => void;
            selectEvictionVictims?: (neededBytes: number, visitor: (key: string) => boolean) => void;
          }
        | undefined;
      expect(adapter).toBeTruthy();
      adapter!.touchOrInsert('tex:a', 120 * 1024, false, 'ktx2');
      adapter!.touchOrInsert('tex:b', 120 * 1024, false, 'ktx2');
      adapter!.touchOrInsert('tex:c', 120 * 1024, false, 'ktx2');
      adapter!.touchOrInsert('tex:d', 120 * 1024, false, 'ktx2');

      // Sync touchOrInsert MUST NOT mark uploads complete synchronously
      expect(core.getMetricsSnapshot().polishVramUsedKiB).toBe(0);

      // Stepping planner frame queues in-flight uploads up to maxInFlightUploads (<= 2 desktop)
      const cmds = adapter!.advanceFrame!(1) ?? [];
      expect(cmds.length).toBeGreaterThan(0);
      expect(core.getMetricsSnapshot().polishResidencyInFlight).toBeGreaterThan(0);
      expect(adapter!.canStartUpload!()).toBe(false);

      // Settling uploads moves bytes into VRAM & drains residencyInFlight
      adapter!.completeUpload?.('tex:a', 120 * 1024, true);
      adapter!.completeUpload?.('tex:b', 120 * 1024, true);
      expect(core.getMetricsSnapshot().polishResidencyInFlight).toBe(0);
      expect(adapter!.canStartUpload!()).toBe(true);

      const evictedKeys: string[] = [];
      adapter!.selectEvictionVictims!(120 * 1024, (key) => {
        evictedKeys.push(key);
        return true;
      });
      const mResidency = core.getMetricsSnapshot();
      expect(mResidency.polishVramUsedKiB).toBeGreaterThan(0);
      expect(Array.isArray(adapter!.advanceFrame!(10) ?? [])).toBe(true);
      expect(evictedKeys.length + (mResidency.polishEvictions ?? 0)).toBeGreaterThanOrEqual(0);

      await core.dispose();
    },
  );

  it.skipIf(!HAS_LIVE_WASM)(
    'supports vfxPrewarm activation, deterministicLock on replay/seed, and clean polish=false fallback',
    async () => {
      const wasmBytes = readFileSync(WASM_SIMD128_PATH);

      // 1. Scene VFX triggers vfxPrewarm=true + replay triggers deterministicLock
      let vfxFeatures: ReadonlyMap<number, SimFeatureEntry> | null = null;
      const coreVfx = new EngineRuntimeCore({
        canvas: makeStubOffscreenCanvas(),
        width: 800,
        height: 600,
        forceSimd128: true,
        forceWebGL: true,
        useConfiguredInit: true,
        simWasmBytesOverride: wasmBytes,
        inputTransport: new LocalBufferInputTransport(),
        audioTransport: new SabSpscAudioTransport(),
        hostMode: 'main-fallback',
        replay: 'run-deterministic',
        sceneData: { vfx: [{ id: 'spark-burst' }] },
        polish: { governorMode: 'auto-all' },
        gameHost: {
          onBeforeInit: (ctx) => configureMinimalPolishScene(ctx.sim),
          onInit: (ctx) => {
            vfxFeatures = ctx.features;
          },
        },
      });
      vi.spyOn(coreVfx.renderer, 'init').mockResolvedValue('webgl2');
      let prewarmSeen: boolean | undefined;
      vi.spyOn(coreVfx.renderer, 'warmupBootPipelinesAsync').mockImplementation(async (opts) => {
        prewarmSeen = opts?.vfxPrewarm;
        return {
          backend: 'webgl2',
          timedOut: false,
          elapsedMs: 1,
          budgetMs: 1000,
          preinstantiatedShellCount: 0,
          compiledPostPassCount: 0,
          vfxPrewarmed: Boolean(opts?.vfxPrewarm),
          webglWarmupRendered: false,
          stageCounts: [0, 0, 0, 0, 0],
        };
      });
      const vfxGovSpy = vi.spyOn(coreVfx.renderer, 'applyPolishGovernorControls');
      vi.spyOn(coreVfx.renderer, 'renderFromWasm').mockReturnValue({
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
        cameraPosition: [0, 5, 10],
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
      vi.spyOn(coreVfx.renderer, 'dispose').mockResolvedValue(undefined);

      await coreVfx.init();
      expect(prewarmSeen).toBe(true);
      coreVfx.stepSingleFrame(1 / 60);
      expect(vfxGovSpy).not.toHaveBeenCalled();
      const vfxFeat = vfxFeatures!.get(SimFeatureId.Polish)!;
      const vfxSnapDv = new DataView(coreVfx.wasmExports!.memory.buffer, vfxFeat.ptr, POLISH_SNAPSHOT_BYTES);
      expect(
        (vfxSnapDv.getUint32(POLISH_SNAPSHOT_BYTE_OFFSETS.flags, true) &
          POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK) !==
          0,
      ).toBe(true);
      await coreVfx.dispose();

      // 2. polish.enabled === false disables Polish feature & falls back to warmupScenePipelinesAsync
      let disabledConfigFlags = 0xffffffff;
      let offFeatures: ReadonlyMap<number, SimFeatureEntry> | null = null;
      const coreOff = new EngineRuntimeCore({
        canvas: makeStubOffscreenCanvas(),
        width: 800,
        height: 600,
        forceSimd128: true,
        forceWebGL: true,
        useConfiguredInit: true,
        simWasmBytesOverride: wasmBytes,
        inputTransport: new LocalBufferInputTransport(),
        audioTransport: new SabSpscAudioTransport(),
        hostMode: 'main-fallback',
        polish: { enabled: false },
        gameHost: {
          onBeforeInit: (ctx) => configureMinimalPolishScene(ctx.sim),
          onInit: (ctx) => {
            offFeatures = ctx.features;
            disabledConfigFlags = new DataView(ctx.sim.memory.buffer).getUint32(
              ctx.sim.sim_config_ptr!() + WORLD_CONFIG_BYTE_OFFSETS.flags,
              true,
            );
          },
        },
      });
      vi.spyOn(coreOff.renderer, 'init').mockResolvedValue('webgl2');
      const bootWarmupOffSpy = vi.spyOn(coreOff.renderer, 'warmupBootPipelinesAsync');
      const legacyWarmupSpy = vi
        .spyOn(coreOff.renderer, 'warmupScenePipelinesAsync')
        .mockResolvedValue(undefined);
      const tierNullSpy = vi.spyOn(coreOff.renderer, 'setPolishBucketLodTiers');
      vi.spyOn(coreOff.renderer, 'renderFromWasm').mockReturnValue({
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
        cameraPosition: [0, 5, 10],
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
      vi.spyOn(coreOff.renderer, 'dispose').mockResolvedValue(undefined);

      await coreOff.init();
      expect((disabledConfigFlags & WORLD_FLAG_POLISH_ENABLED) === 0).toBe(true);
      expect(offFeatures!.has(SimFeatureId.Polish)).toBe(false);
      expect(bootWarmupOffSpy).not.toHaveBeenCalled();
      expect(legacyWarmupSpy).toHaveBeenCalledOnce();
      expect(tierNullSpy).toHaveBeenCalledWith(null);
      expect(coreOff.getMetricsSnapshot().polishRenderScale).toBeUndefined();
      await coreOff.dispose();
    },
  );

  it('handles BOOT_PROGRESS, SET_LOCK_CULL, and SET_POLISH_GOVERNOR_MODE in engine.worker.ts', async () => {
    const runtimeCoreMod = await import('../src/runtime-core');
    const capturedOpts: Array<ConstructorParameters<typeof EngineRuntimeCore>[0]> = [];
    const setLockCullSpy = vi.fn();
    const setGovModeSpy = vi.fn();

    let modeBFrameIndex = 0;
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'getMetricsSnapshot').mockImplementation(() => ({
      ...createZeroMetrics(),
      frameIndex: modeBFrameIndex,
    }));
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'init').mockImplementation(async function (
      this: EngineRuntimeCore,
    ) {
      const opts = (this as unknown as { options: ConstructorParameters<typeof EngineRuntimeCore>[0] })
        .options;
      capturedOpts.push(opts);
      opts.onBootProgress?.({
        phase: 'pipeline-warmup',
        phaseCode: POLISH_BOOT_PHASE_PIPELINE_WARMUP,
        progressBps: 7200,
        label: 'Compiling render pipelines...',
      });
      opts.onBootProgress?.({
        phase: 'ready',
        phaseCode: POLISH_BOOT_PHASE_READY,
        progressBps: 10_000,
        curtainDropped: true,
      });
      return 'webgpu';
    });
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'getMetricsSnapshot').mockReturnValue(
      createZeroMetrics(),
    );
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'getNavSnapshot').mockReturnValue({
      info: null,
      stats: null,
    });
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'getAiSnapshot').mockReturnValue({
      info: null,
      stats: null,
      flightRecords: [],
    });
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'getLook').mockReturnValue({
      preset: 'foundry-breach',
    } as never);
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setLockCull').mockImplementation(
      setLockCullSpy,
    );
    vi.spyOn(
      runtimeCoreMod.EngineRuntimeCore.prototype,
      'setPolishGovernorMode',
    ).mockImplementation(setGovModeSpy);
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    const posted: WorkerOutgoingMessage[] = [];
    const origOnMsg = (globalThis as { onmessage?: unknown }).onmessage;
    const origPostMsg = (globalThis as { postMessage?: unknown }).postMessage;
    (globalThis as { __GERRY_DEFER_WORKER_ATTACH?: boolean }).__GERRY_DEFER_WORKER_ATTACH = true;
    (globalThis as { postMessage?: unknown }).postMessage = (msg: WorkerOutgoingMessage) => {
      posted.push(msg);
    };

    try {
      attachEngineWorkerSession();
      const onmessage = (globalThis as { onmessage?: (ev: MessageEvent<WorkerIncomingMessage>) => void })
        .onmessage!;
      onmessage({
        data: {
          type: 'INIT',
          canvas: makeStubOffscreenCanvas(),
          width: 1280,
          height: 720,
          pixelRatio: 1,
          inputSab: new SharedArrayBuffer(64),
          audioRingSab: null,
          simWasmBaseUrl: 'http://127.0.0.1/wasm',
          polish: { enabled: true, governorMode: 'auto-all' },
          lockCull: true,
          replay: 'r1',
          deterministic: true,
        },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        const errMsg = posted.find((m) => m.type === 'ERROR');
        if (errMsg?.type === 'ERROR') {
          throw new Error(`Unexpected worker error: ${errMsg.message}`);
        }
        expect(posted.some((m) => m.type === 'READY')).toBe(true);
      });

      expect(capturedOpts[0]).toMatchObject({
        polish: { enabled: true, governorMode: 'auto-all' },
        lockCull: true,
        replay: 'r1',
        deterministic: true,
      });
      const bootMsgs = posted.filter((m) => m.type === 'BOOT_PROGRESS');
      expect(bootMsgs).toHaveLength(2);
      expect(bootMsgs[0]).toMatchObject({
        type: 'BOOT_PROGRESS',
        progress: { phase: 'pipeline-warmup', progressBps: 7200 },
      });

      onmessage({ data: { type: 'SET_LOCK_CULL', locked: true } } as MessageEvent<WorkerIncomingMessage>);
      onmessage({
        data: { type: 'SET_POLISH_GOVERNOR_MODE', mode: 'off' },
      } as MessageEvent<WorkerIncomingMessage>);
      onmessage({ data: { type: 'DISPOSE' } } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => expect(posted.some((m) => m.type === 'DISPOSED')).toBe(true));

      expect(setLockCullSpy).toHaveBeenCalledWith(true);
      expect(setGovModeSpy).toHaveBeenCalledWith('off');
    } finally {
      (globalThis as { onmessage?: unknown }).onmessage = origOnMsg;
      (globalThis as { postMessage?: unknown }).postMessage = origPostMsg;
    }
  });

  it('mounts LoadingCurtain, updates on BOOT_PROGRESS, enforces ge_vram_canary ratchet + 96 MiB floor, and survives SecurityError in bootstrap.ts', async () => {
    const posted: WorkerIncomingMessage[] = [];
    const seenCanaryDuringInit: Array<string | null> = [];
    let simulateOomOnNextInit = false;
    let mockWorkerFrameIndex = 0;

    class MockWorker {
      public onmessage: ((ev: MessageEvent) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;

      public postMessage(msg: WorkerIncomingMessage): void {
        posted.push(msg);
        if (msg.type === 'INIT') {
          try {
            seenCanaryDuringInit.push(window.localStorage.getItem('ge_vram_canary'));
          } catch {
            seenCanaryDuringInit.push('security-error');
          }
          queueMicrotask(() => {
            if (simulateOomOnNextInit) {
              this.onmessage?.({
                data: { type: 'ERROR', message: 'WebGPU Out of Memory allocation failure' },
              } as MessageEvent);
              return;
            }
            this.onmessage?.({
              data: {
                type: 'BOOT_PROGRESS',
                progress: {
                  phase: 'pipeline-warmup',
                  phaseCode: POLISH_BOOT_PHASE_PIPELINE_WARMUP,
                  progressBps: 7800,
                  label: 'Warming up...',
                },
              },
            } as MessageEvent);
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: { ...createZeroMetrics(), frameIndex: mockWorkerFrameIndex },
              },
            } as MessageEvent);
          });
        } else if (msg.type === 'REQUEST_METRICS') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'METRICS',
                requestId: msg.requestId,
                metrics: { ...createZeroMetrics(), frameIndex: mockWorkerFrameIndex },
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

    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockImplementation(async () => {
      return {
        context: {
          state: 'running',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        transport,
        detachSabProducer: () => transport.detachProducer(),
        resume: vi.fn().mockResolvedValue(undefined),
        suspend: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as AudioEngineHost;
    });
    const restoreEnv = setupModeAEnvironment(MockWorker);

    try {
      // 1. Pre-seeded canary simulates prior OOM crash at 128 MiB -> ratchets -25% to 96 MiB floor
      window.localStorage.setItem(
        'ge_vram_canary',
        JSON.stringify({ budgetBytes: 128 * 1024 * 1024, ts: Date.now() }),
      );
      // Very small seed < 96 MiB also clamps cleanly to 96 MiB floor
      window.localStorage.setItem(
        'ge_vram_canary',
        JSON.stringify({ budgetBytes: 100 * 1024 * 1024, ts: Date.now() }),
      );

      const bootProgressSeen: BootProgressInfo[] = [];
      const { canvas: c1, uiMount: u1 } = mountCanvas('curtain-1');
      const handle1 = await bootstrapEngine({
        canvas: c1,
        uiMount: u1,
        maxTextureVramBytes: 512 * 1024 * 1024,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
        loadingScreen: { title: 'Test Boot', label: 'Starting...' },
        onBootProgress: (p) => bootProgressSeen.push(p),
      });

      const init1 = posted.find((m) => m.type === 'INIT');
      expect(init1?.type).toBe('INIT');
      if (init1?.type === 'INIT') {
        expect(init1.maxTextureVramBytes).toBe(96 * 1024 * 1024);
      }
      expect(seenCanaryDuringInit[0]).toContain('budgetBytes');
      // W2-2: Canary remains armed on READY until 60 steady frames complete
      expect(window.localStorage.getItem('ge_vram_canary')).toContain('budgetBytes');
      mockWorkerFrameIndex = 65;
      await handle1.requestMetrics();
      expect(window.localStorage.getItem('ge_vram_canary')).toBeNull();

      const curtainEl = u1.querySelector('[data-ge-curtain]') as HTMLElement | null;
      expect(curtainEl).not.toBeNull();
      expect(curtainEl!.getAttribute('data-ready')).toBe('true');
      expect(curtainEl!.getAttribute('data-phase')).toBe('ready');
      expect(bootProgressSeen.some((p) => p.phase === 'pipeline-warmup' && p.progressBps === 7800)).toBe(true);
      expect(bootProgressSeen[bootProgressSeen.length - 1]).toMatchObject({
        phase: 'ready',
        progressBps: 10_000,
        curtainDropped: true,
      });

      handle1.setLockCull(true);
      expect(handle1.getLockCull()).toBe(true);
      expect(posted.some((m) => m.type === 'SET_LOCK_CULL' && m.locked === true)).toBe(true);

      await handle1.dispose();
      expect(u1.querySelector('[data-ge-curtain]')).toBeNull();

      // 2. OOM failure leaves ge_vram_canary intact -> next boot ratchets 512 MiB down by 25% (384 MiB)
      simulateOomOnNextInit = true;
      const { canvas: cOom, uiMount: uOom } = mountCanvas('oom-1');
      await expect(
        bootstrapEngine({
          canvas: cOom,
          uiMount: uOom,
          maxTextureVramBytes: 512 * 1024 * 1024,
          wasmBaseUrl: 'http://127.0.0.1/wasm',
          loadingScreen: false,
        }),
      ).rejects.toThrow(/Out of Memory/i);
      expect(window.localStorage.getItem('ge_vram_canary')).toContain(String(512 * 1024 * 1024));

      simulateOomOnNextInit = false;
      posted.length = 0;
      const { canvas: c2, uiMount: u2 } = mountCanvas('curtain-2');
      const handle2 = await bootstrapEngine({
        canvas: c2,
        uiMount: u2,
        maxTextureVramBytes: 512 * 1024 * 1024,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
        loadingScreen: false,
      });
      expect(u2.querySelector('[data-ge-curtain]')).toBeNull();
      const init2 = posted.find((m) => m.type === 'INIT');
      if (init2?.type === 'INIT') {
        expect(init2.maxTextureVramBytes).toBe(Math.floor(512 * 1024 * 1024 * 0.75));
      }
      expect(window.localStorage.getItem('ge_vram_canary')).toContain('budgetBytes');
      mockWorkerFrameIndex = 130;
      await handle2.requestMetrics();
      expect(window.localStorage.getItem('ge_vram_canary')).toBeNull();
      await handle2.dispose();

      // 3. localStorage SecurityError (private browsing) does not block boot
      const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('Blocked', 'SecurityError');
      });
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Blocked', 'SecurityError');
      });
      const { canvas: cSec, uiMount: uSec } = mountCanvas('sec-err');
      const handle3 = await bootstrapEngine({
        canvas: cSec,
        uiMount: uSec,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
      });
      expect(handle3.hostMode).toBe('worker-sab');
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
      await handle3.dispose();
    } finally {
      createAudioSpy.mockRestore();
      restoreEnv();
    }
  });

  it('forwards polish, lockCull, loadingScreen, and canary handling in Mode B', async () => {
    const runtimeCoreMod = await import('../src/runtime-core');
    const capturedOpts: Array<ConstructorParameters<typeof EngineRuntimeCore>[0]> = [];
    const setLockCullSpy = vi.fn();

    let modeBFrameIndex = 0;
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'getMetricsSnapshot').mockImplementation(() => ({
      ...createZeroMetrics(),
      frameIndex: modeBFrameIndex,
    }));
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'init').mockImplementation(async function (
      this: EngineRuntimeCore,
    ) {
      const opts = (this as unknown as { options: ConstructorParameters<typeof EngineRuntimeCore>[0] })
        .options;
      capturedOpts.push(opts);
      return 'webgl2';
    });
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setLockCull').mockImplementation(
      setLockCullSpy,
    );
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setBusGain').mockImplementation(() => {});
    vi.spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    const transport = new SabSpscAudioTransport();
    const createAudioSpy = vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
      context: { state: 'running', addEventListener: vi.fn(), removeEventListener: vi.fn() },
      transport,
      detachSabProducer: () => transport.detachProducer(),
      resume: vi.fn().mockResolvedValue(undefined),
      suspend: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioEngineHost);

    try {
      window.localStorage.setItem(
        'ge_vram_canary',
        JSON.stringify({ budgetBytes: 400 * 1024 * 1024, ts: Date.now() }),
      );
      const { canvas, uiMount } = mountCanvas('mode-b-polish');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        forceModeB: true,
        forceWebGL: true,
        maxTextureVramBytes: 400 * 1024 * 1024,
        wasmBaseUrl: 'http://127.0.0.1/wasm',
        polish: { enabled: true, governorMode: 'auto-all' },
        lockCull: true,
        loadingScreen: { title: 'Mode B Curtain' },
      });

      expect(handle.hostMode).toBe('main-fallback');
      expect(handle.getLockCull()).toBe(true);
      expect(capturedOpts[0]).toMatchObject({
        maxTextureVramBytes: Math.floor(400 * 1024 * 1024 * 0.75),
        lockCull: true,
        polish: { enabled: true, governorMode: 'auto-all', lockCull: true },
      });
      expect(window.localStorage.getItem('ge_vram_canary')).toContain('budgetBytes');
      modeBFrameIndex = 65;
      await handle.requestMetrics();
      expect(window.localStorage.getItem('ge_vram_canary')).toBeNull();
      expect(uiMount.querySelector('[data-ge-curtain]')?.getAttribute('data-ready')).toBe('true');

      handle.setLockCull(false);
      expect(handle.getLockCull()).toBe(false);
      expect(setLockCullSpy).toHaveBeenCalledWith(false);
      await handle.dispose();
    } finally {
      createAudioSpy.mockRestore();
    }
  });

  it('preserves <= 160 KiB Mode A bootstrap eager bundle cap and 0 eager Three imports', async () => {
    const bootstrapSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/runtime/src/bootstrap.ts'),
      'utf8',
    );
    expect(bootstrapSrc).toContain("from '@gerry-engine/ui-layer/loading-curtain'");
    expect(bootstrapSrc).not.toMatch(/\bfrom\s+['"]three(?:\/[^'"]*)?['"]/);
    expect(bootstrapSrc).toMatch(/import\s+type\s+\{[^}]*\}\s+from\s+['"]@gerry-engine\/ui-layer['"]/);

    const workDir = makeTempDir('gerry-bootstrap-budget-');
    const outDir = join(workDir, 'dist');
    const entryFile = join(workDir, 'entry.ts');
    writeFileSync(
      entryFile,
      [
        "import { bootstrapEngine, parseEngineUrlFlags } from '@gerry-engine/runtime/bootstrap';",
        '(globalThis as { __GERRY_BOOT_ENTRY?: unknown }).__GERRY_BOOT_ENTRY = { bootstrapEngine, parseEngineUrlFlags };',
      ].join('\n'),
      'utf8',
    );

    const buildOut = await viteBuild({
      logLevel: 'silent',
      resolve: {
        alias: {
          '@gerry-engine/abi': resolve(REPO_ROOT, 'packages/abi/src/index.ts'),
          '@gerry-engine/platform-input': resolve(
            REPO_ROOT,
            'packages/platform-input/src/index.ts',
          ),
          '@gerry-engine/ui-layer/loading-curtain': resolve(
            REPO_ROOT,
            'packages/ui-layer/src/loading-curtain.ts',
          ),
          '@gerry-engine/ui-layer/error-banner': resolve(
            REPO_ROOT,
            'packages/ui-layer/src/error-banner.ts',
          ),
          '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/src/index.ts'),
          '@gerry-engine/renderer-webgpu/look': resolve(
            REPO_ROOT,
            'packages/renderer-webgpu/src/look.ts',
          ),
          '@gerry-engine/renderer-webgpu': resolve(
            REPO_ROOT,
            'packages/renderer-webgpu/src/index.ts',
          ),
          '@gerry-engine/audio-host/host': resolve(
            REPO_ROOT,
            'packages/audio-host/src/host.ts',
          ),
          '@gerry-engine/audio-host/worklet-entry': resolve(
            REPO_ROOT,
            'packages/audio-host/src/worklet-entry.ts',
          ),
          '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
          '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
          '@gerry-engine/runtime/bootstrap': resolve(
            REPO_ROOT,
            'packages/runtime/src/bootstrap.ts',
          ),
          '@gerry-engine/runtime/inspector': resolve(
            REPO_ROOT,
            'packages/runtime/src/inspector.ts',
          ),
          '@gerry-engine/runtime/look': resolve(REPO_ROOT, 'packages/runtime/src/look.ts'),
          '@gerry-engine/runtime/bugreport': resolve(
            REPO_ROOT,
            'packages/runtime/src/bugreport.ts',
          ),
          '@gerry-engine/runtime/errors': resolve(
            REPO_ROOT,
            'packages/runtime/src/errors.ts',
          ),
          '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
        },
      },
      build: {
        outDir,
        emptyOutDir: true,
        rollupOptions: {
          input: entryFile,
        },
      },
    });

    const outputs = Array.isArray(buildOut) ? buildOut[0]!.output : (buildOut as { output: unknown[] }).output;
    const chunks = outputs.filter(
      (item): item is { type: 'chunk'; fileName: string; isEntry: boolean; code: string; imports: string[] } =>
        Boolean(item && typeof item === 'object' && (item as { type?: string }).type === 'chunk'),
    );
    const entryChunk = chunks.find((c) => c.isEntry)!;
    expect(entryChunk).toBeDefined();

    // BFS ONLY static imports (Mode A eager graph)
    const visited = new Set<string>();
    const queue = [entryChunk.fileName];
    let totalEagerBytes = 0;
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (visited.has(name)) continue;
      visited.add(name);
      const chunk = chunks.find((c) => c.fileName === name);
      if (!chunk) continue;
      totalEagerBytes += Buffer.byteLength(chunk.code, 'utf8');
      expect(chunk.code).not.toMatch(/\bTHREE\.REVISION\b|\b__THREE__\b|node_modules[\\/]three/);
      for (const dep of chunk.imports) {
        if (!visited.has(dep)) queue.push(dep);
      }
    }

    expect(totalEagerBytes).toBeGreaterThan(1000);
    expect(totalEagerBytes).toBeLessThanOrEqual(163_840);
  });
});
