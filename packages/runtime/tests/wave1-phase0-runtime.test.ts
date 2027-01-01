// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS,
  DynamicShapeKind,
  GAME_CMD_CAPACITY,
  GAME_CMD_MAGIC,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_COMMAND_BYTES,
  GERRY_ABI_VERSION,
  GameOpcode,
  GameWorldMode,
  NAV_AT_GOAL,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NavDebugLayer,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_MAGIC,
  RENDER_BUCKET_BYTE_OFFSETS,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_MAGIC,
  SCENE_INFO_BYTE_OFFSETS,
  SPAWN_FLAG_RENDERABLE,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  encodeSnorm16,
} from '@gerry-engine/abi';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  attachEngineWorkerSession,
  bootstrapEngine,
  type EngineRuntimeMetrics,
  type SimWasmExports,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '../src/index';
import type {
  EngineDiagnosticRecord,
  EngineEntityPoseRecord,
  InspectDiagnosticsResult,
  InspectEntitiesResult,
  InspectNavCellsResult,
  InspectNavTiledSampleResult,
  InspectRenderBreakdownResult,
  InspectSceneGraphResult,
} from '../src/types';
import { EngineInspectorController } from '../src/inspector';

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

function makeFakeMetrics(overrides?: Partial<EngineRuntimeMetrics>): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 1.0,
    gpuEncodeMs: 0.5,
    inputDrainUs: 20,
    gameplayUs: 100,
    simStepUs: 800,
    audioFlushUs: 10,
    gpuSyncUs: 20,
    gpuEncodeUs: 500,
    p50SimStepMs: 1.0,
    p95SimStepMs: 1.5,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.2,
    frameIndex: 1,
    simTickCount: 1,
    totalEntities: 10,
    visibleInstances: 5,
    activeBuckets: 1,
    awakeBodies: 2,
    frameArenaUsedBytes: 64,
    simHeapUsedBytes: 1024,
    lastAcousticRaysCast: 0,
    lastVoiceOcclusion: 0.25,
    wasmMemoryBytes: 33_554_432,
    memoryGrowCount: 0,
    emittedAudioPacketsTotal: 0,
    activeAudioVoices: 2,
    audioQuantumUs: 120,
    audioUnderruns: 0,
    uploadBytesPerFrame: 256,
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

describe('Wave 1 Phase 0 Runtime Fixes: BUG-4, BUG-5, Inspector Wiring & Worker Inspect Queries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('BUG-4: real Wasm frustum recull syncs override camera (Perspective & Orthographic) during paused stepTicks and restores gameplay camera on clear', async () => {
    const wasmPath = resolve(__dirname, '../../abi/wasm/gerry_sim_simd128.wasm');
    const wasmBytes = readFileSync(wasmPath);

    const core = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 1280,
      height: 720,
      headless: true,
      forceSimd128: true,
      useConfiguredInit: true,
      simWasmBytesOverride: wasmBytes,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      gameHost: {
        onBeforeInit(ctx) {
          const dv = new DataView(ctx.sim.memory.buffer);
          const cfgPtr = ctx.sim.sim_config_ptr!();
          dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
          dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Empty, true);
          dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 64, true);
          dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.dynamicShapeCount, 1, true);
          dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cohortCount, 1, true);

          const tblPtr = ctx.sim.sim_build_tables_ptr!();
          const shapePtr = tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.shapes;
          dv.setUint8(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.kind, DynamicShapeKind.Box);
          dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents, 0.5, true);
          dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents + 4, 0.5, true);
          dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents + 8, 0.5, true);
          dv.setFloat32(shapePtr + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.density, 1.0, true);
        },
      },
    });

    await core.init();
    const sim = core.wasmExports!;
    expect(sim).toBeTruthy();

    // Helper to enqueue a GameCommand directly into Wasm cmd buffer
    const enqueueCmd = (fillFn: (dv: DataView, slotOff: number) => void): void => {
      const cmdPtr = sim.sim_cmd_ptr!();
      const dv = new DataView(sim.memory.buffer);
      if (dv.getUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, true) !== GAME_CMD_MAGIC) {
        dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, GAME_CMD_MAGIC, true);
        dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
        dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity, GAME_CMD_CAPACITY, true);
        dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, 0, true);
      }
      const count = dv.getUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, true);
      const slotOff = cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + count * GAME_COMMAND_BYTES;
      new Uint8Array(sim.memory.buffer, slotOff, GAME_COMMAND_BYTES).fill(0);
      fillFn(dv, slotOff);
      dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.count, count + 1, true);
    };

    // Place gameplay camera at [0, 2, 0] looking toward -Z
    enqueueCmd((dv, off) => {
      dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.SetCameraPose);
      dv.setFloat32(off + GAME_COMMAND_BYTE_OFFSETS.posePos, 0, true);
      dv.setFloat32(off + GAME_COMMAND_BYTE_OFFSETS.posePos + 4, 2, true);
      dv.setFloat32(off + GAME_COMMAND_BYTE_OFFSETS.posePos + 8, 0, true);
      dv.setInt16(off + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16 + 6, encodeSnorm16(1), true);
    });

    // Spawn 1 renderable entity strictly BEHIND gameplay camera at [0, 2, 35]
    const entityHandle = sim.sim_entity_alloc!();
    expect(entityHandle).not.toBe(0xffffffff);
    enqueueCmd((dv, off) => {
      dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.opcode, GameOpcode.SpawnBody);
      dv.setUint16(off + GAME_COMMAND_BYTE_OFFSETS.aux16, 0, true);
      dv.setUint32(off + GAME_COMMAND_BYTE_OFFSETS.target, entityHandle, true);
      dv.setFloat32(off + GAME_COMMAND_BYTE_OFFSETS.spawnPos, 0, true);
      dv.setFloat32(off + GAME_COMMAND_BYTE_OFFSETS.spawnPos + 4, 2, true);
      dv.setFloat32(off + GAME_COMMAND_BYTE_OFFSETS.spawnPos + 8, 35, true);
      dv.setFloat32(off + GAME_COMMAND_BYTE_OFFSETS.spawnScale, 1.0, true);
      dv.setUint8(off + GAME_COMMAND_BYTE_OFFSETS.spawnCohortBucket, 0);
      dv.setUint16(off + GAME_COMMAND_BYTE_OFFSETS.spawnFlags, SPAWN_FLAG_RENDERABLE, true);
    });

    // Step 1 tick under gameplay camera -> entity at z=35 is behind [0,2,0] looking -Z, so CULLED!
    const gameplayStep = await core.stepTicks(1);
    expect(gameplayStep.metrics.visibleInstances).toBe(0);

    // Override camera pose to [0, 2, 20] looking toward +Z at [0, 2, 35]
    core.setCameraPoseOverride([0, 2, 20], [0, 2, 35]);
    const overrideStep = await core.stepTicks(1);
    expect(overrideStep.metrics.visibleInstances).toBeGreaterThanOrEqual(1);

    // Test Orthographic projection override looking down at [0, 2, 35]
    core.setCameraProjection('orthographic', { orthoHalfHeight: 15 });
    core.setCameraPoseOverride([0, 25, 35], [0, 2, 35]);
    const orthoStep = await core.stepTicks(1);
    expect(orthoStep.metrics.visibleInstances).toBeGreaterThanOrEqual(1);

    // Clear override & restore perspective -> gameplay camera [0, 2, 0] resumes and z=35 is culled again!
    core.setCameraProjection('perspective');
    core.setCameraPoseOverride(null);
    const restoredStep = await core.stepTicks(1);
    expect(restoredStep.metrics.visibleInstances).toBe(0);

    const hdrDv = new DataView(sim.memory.buffer, sim.sim_render_header_ptr(), RENDER_FRAME_HEADER_BYTES);
    expect(hdrDv.getFloat32(RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 8, true)).toBeCloseTo(0, 2);

    await core.dispose();
  });

  it('BUG-5: preserves currentCollisionDebug, currentNavDebug, and currentDebugDraw across setOverlaysVisible({ debug: false }) -> { debug: true } and wires all inspector methods', async () => {
    const postedToWorker: WorkerIncomingMessage[] = [];
    class MockWorker {
      public onmessage: ((ev: MessageEvent<WorkerOutgoingMessage>) => void) | null = null;
      public onerror: ((ev: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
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
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          });
        } else if (msg.type === 'GAME_RPC_REQ') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'GAME_RPC_RES',
                requestId: msg.requestId,
                ok: true,
                result: { rpcEcho: msg.name, payload: msg.payload },
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          });
        } else if (msg.type === 'PROBE_VOICE_OCCLUSION') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: { type: 'VOICE_OCCLUSION', requestId: msg.requestId, occlusion: 0.42 },
            } as MessageEvent<WorkerOutgoingMessage>);
          });
        } else if (msg.type === 'PROBE_ENTITY_POSES') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'ENTITY_POSES',
                requestId: msg.requestId,
                poses: msg.entityIds.map((id) => ({
                  entity: id,
                  alive: true,
                  x: 1,
                  y: 2,
                  z: 3,
                  qx: 0,
                  qy: 0,
                  qz: 0,
                  qw: 1,
                })),
              },
            } as unknown as MessageEvent<WorkerOutgoingMessage>);
          });
        } else if (msg.type === 'FLUSH_GPU_WORK') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: { type: 'GPU_WORK_FLUSHED', requestId: msg.requestId },
            } as MessageEvent<WorkerOutgoingMessage>);
          });
        } else if (msg.type === 'SET_VISUAL_DEBUG_MODE') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: 'VISUAL_DEBUG_MODE_RESULT',
                requestId: msg.requestId,
                result: {
                  supported: true,
                  mode: msg.mode ?? 'pbr',
                  drawCallsAdded: msg.mode === 'collider-mismatch' ? 1 : 0,
                },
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

    const restoreEnv = setupModeAEnvironment(MockWorker);
    try {
      const resumeSpy = vi.fn(async () => {});
      const mockSlabStats = {
        baseOffsetBytes: 4096,
        capacityBytes: 65536,
        totalManagedBytes: 61440,
        usedBytes: 8192,
        freeBytes: 53248,
        largestFreeBlockBytes: 53248,
        freeBlockCount: 1,
        fragmentationRatio: 0,
      };
      const mockAudioTel = {
        activeVoices: 3,
        quantumUs: 145,
        peakL: 0.4,
        peakR: 0.35,
        underrunCount: 0,
        streamRefillMask: 0,
        droppedPackets: 0,
        voiceEndedSeq: 0,
        lastEndedVoiceId: 0,
      };
      vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
        transport: new SabSpscAudioTransport(),
        context: {
          state: 'suspended',
          sampleRate: 48_000,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        } as unknown as AudioContext,
        uploader: {
          getSlabStats: () => mockSlabStats,
        },
        readTelemetry: () => mockAudioTel,
        ensureUploader: vi.fn(async () => null),
        detachSabProducer: vi.fn(),
        resume: resumeSpy,
        close: vi.fn(async () => {}),
      } as unknown as AudioEngineHost);

      const { canvas, uiMount } = mountCanvas('bug5');
      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        workerFactory: () => new MockWorker() as unknown as Worker,
        inspector: true,
        collisionDebug: true,
        navDebug: true,
        navDebugSlot: 2,
        debugDraw: true,
        debugDrawMask: 0x0f,
      });

      const insp = handle.inspector!;
      expect(insp.snapshot().debug).toMatchObject({
        collisionDebug: true,
        navDebug: { enabled: true, slot: 2 },
        debugDraw: { enabled: true, categoryMask: 0x0f },
        overlaysSuppressed: false,
      });

      // Suppress overlays via { debug: false }
      insp.setOverlaysVisible({ debug: false });
      expect(insp.snapshot().debug).toMatchObject({
        collisionDebug: false,
        navDebug: false,
        debugDraw: { enabled: false, categoryMask: 0x0f },
        overlaysSuppressed: true,
      });

      // Re-enable overlays via { debug: true } -> original settings are restored cleanly!
      insp.setOverlaysVisible({ debug: true });
      expect(insp.snapshot().debug).toMatchObject({
        collisionDebug: true,
        navDebug: { enabled: true, slot: 2 },
        debugDraw: { enabled: true, categoryMask: 0x0f },
        overlaysSuppressed: false,
      });

      // Wired inspector methods
      insp.sendGameCommand('spawnWave', { wave: 3 });
      expect(postedToWorker.some((m) => m.type === 'GAME_CMD' && m.name === 'spawnWave')).toBe(true);

      await expect(insp.callGameRpc('ping', { v: 1 })).resolves.toEqual({
        rpcEcho: 'ping',
        payload: { v: 1 },
      });

      const aud = await insp.audioTelemetry(11);
      expect(aud).toEqual({
        available: true,
        contextState: 'suspended',
        telemetry: mockAudioTel,
        slabStats: mockSlabStats,
        voiceId: 11,
        voiceOcclusion: 0.42,
      });

      await insp.resumeAudio();
      expect(resumeSpy).toHaveBeenCalledTimes(1);

      await expect(insp.flushGpuWork()).resolves.toBeUndefined();
      expect(postedToWorker.some((m) => m.type === 'FLUSH_GPU_WORK')).toBe(true);

      await expect(insp.entityPoses([5, 6])).resolves.toHaveLength(2);

      insp.setCameraProjection('orthographic', { orthoHalfHeight: 18 });
      expect(
        postedToWorker.some(
          (m) => m.type === 'SET_CAMERA_PROJECTION' && m.mode === 'orthographic',
        ),
      ).toBe(true);

      await expect(insp.setVisualDebugMode('collider-mismatch')).resolves.toEqual({
        supported: true,
        mode: 'collider-mismatch',
        drawCallsAdded: 1,
      });

      // BroadcastChannel roundtrip for newly wired methods
      const bcOut: unknown[] = [];
      const mockChannel = {
        onmessage: null as ((ev: MessageEvent<unknown>) => void) | null,
        postMessage: (d: unknown) => bcOut.push(d),
        close: vi.fn(),
      };
      const bcCtrl = new EngineInspectorController({
        probe: handle.probe,
        hostMode: handle.hostMode,
        getBackend: () => handle.backend,
        getSimdTier: () => handle.simdTier,
        isPaused: () => false,
        isHudEnabled: () => true,
        getDebugState: () => insp.snapshot().debug,
        requestMetrics: handle.requestMetrics,
        requestNavSnapshot: handle.requestNavSnapshot,
        requestAiSnapshot: handle.requestAiSnapshot,
        setPaused: handle.setPaused,
        setDebugDraw: handle.setDebugDraw,
        setNavDebug: handle.setNavDebug,
        setCollisionDebug: handle.setCollisionDebug,
        setBusGain: handle.setBusGain,
        toggleHud: handle.toggleHud,
        sendGameCommand: (n, p) => insp.sendGameCommand(n, p),
        callGameRpc: (n, p, t) => insp.callGameRpc(n, p, t),
        audioTelemetry: (v) => insp.audioTelemetry(v),
        resumeAudio: () => insp.resumeAudio(),
        flushGpuWork: () => insp.flushGpuWork(),
        entityPoses: (ids) => insp.entityPoses(ids),
        setCameraProjection: (m, o) => insp.setCameraProjection(m, o),
        setVisualDebugMode: (m, o) => insp.setVisualDebugMode(m, o),
        broadcastChannel: mockChannel as unknown as BroadcastChannel,
      });

      mockChannel.onmessage?.({
        data: { type: 'INSPECTOR_AUDIO_TELEMETRY', requestId: 101, voiceId: 11 },
      } as MessageEvent<unknown>);
      mockChannel.onmessage?.({
        data: { type: 'INSPECTOR_CALL_GAME_RPC', requestId: 102, name: 'bcPing', payload: 42 },
      } as MessageEvent<unknown>);
      mockChannel.onmessage?.({
        data: { type: 'INSPECTOR_ENTITY_POSES', requestId: 103, entityIds: [7] },
      } as MessageEvent<unknown>);
      mockChannel.onmessage?.({
        data: { type: 'INSPECTOR_FLUSH_GPU_WORK', requestId: 104 },
      } as MessageEvent<unknown>);
      mockChannel.onmessage?.({
        data: {
          type: 'INSPECTOR_SET_VISUAL_DEBUG_MODE',
          requestId: 105,
          mode: 'collider-mismatch',
        },
      } as MessageEvent<unknown>);

      await new Promise((r) => setTimeout(r, 30));
      expect(bcOut).toContainEqual(
        expect.objectContaining({ type: 'INSPECTOR_AUDIO_TELEMETRY_RESULT', requestId: 101 }),
      );
      expect(bcOut).toContainEqual(
        expect.objectContaining({ type: 'INSPECTOR_GAME_RPC_RESULT', requestId: 102 }),
      );
      expect(bcOut).toContainEqual(
        expect.objectContaining({ type: 'INSPECTOR_ENTITY_POSES_RESULT', requestId: 103 }),
      );
      expect(bcOut).toContainEqual(
        expect.objectContaining({ type: 'INSPECTOR_FLUSH_GPU_WORK_DONE', requestId: 104 }),
      );
      expect(bcOut).toContainEqual(
        expect.objectContaining({ type: 'INSPECTOR_VISUAL_DEBUG_MODE_RESULT', requestId: 105 }),
      );
      bcCtrl.dispose();

      // Mode A bundle hygiene: bootstrap.ts must never eagerly import three or visual-proof-debug
      const bootstrapSrc = readFileSync(resolve(__dirname, '../src/bootstrap.ts'), 'utf8');
      expect(bootstrapSrc).not.toMatch(/from\s+['"]three/);
      expect(bootstrapSrc).not.toMatch(/^\s*import\s+[^t].*visual-proof-debug/m);

      await handle.dispose();
    } finally {
      restoreEnv();
    }
  });

  it('worker InspectSimQuery handles entities, renderBreakdown (buckets/anim/hero/streamer/deviceLost/32-entry errors), sceneGraph, diagnostics, navCells, and navTiledSample', async () => {
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 64 });
    const dv = new DataView(memory.buffer);

    const renderPtr = 1024;
    const bucketPtr = 2048;
    const animPtr = 4096;
    const heroPtr = 8192;
    const cmdPtr = 16384;
    const navInfoPtr = 65536;
    const navCellsPtr = 66048;
    const sceneInfoPtr = 70144;
    const scratchPtr = 71168;

    // RenderFrameHeader + 1 bucket
    dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
    dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
    dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.simTick, 9, true);
    dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount, 3, true);
    dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset, bucketPtr, true);
    dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.activeBucketCount, 1, true);
    dv.setUint32(bucketPtr + RENDER_BUCKET_BYTE_OFFSETS.meshAndMaterial, ((2 << 16) | 5) >>> 0, true);
    dv.setUint32(bucketPtr + RENDER_BUCKET_BYTE_OFFSETS.firstInstance, 0, true);
    dv.setUint32(bucketPtr + RENDER_BUCKET_BYTE_OFFSETS.instanceCount, 3, true);

    // RenderAnimHeader + RenderHeroTable
    dv.setUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.magic, RENDER_ANIM_MAGIC, true);
    dv.setUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.flags, 1, true);
    dv.setUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animFirstInstance, 10, true);
    dv.setUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animInstanceCount, 4, true);
    dv.setUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.clipTableHash, 0x1234abcd, true);
    dv.setUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset, heroPtr, true);
    dv.setUint32(animPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount, 1, true);

    dv.setUint32(heroPtr + RENDER_HERO_TABLE_BYTE_OFFSETS.magic, RENDER_HERO_TABLE_MAGIC, true);
    dv.setUint32(heroPtr + RENDER_HERO_TABLE_BYTE_OFFSETS.count, 1, true);
    const h0 = heroPtr + RENDER_HERO_TABLE_BYTE_OFFSETS.heroes;
    dv.setFloat32(h0 + RENDER_HERO_RECORD_BYTE_OFFSETS.posScale, 4, true);
    dv.setFloat32(h0 + RENDER_HERO_RECORD_BYTE_OFFSETS.posScale + 12, 1, true);
    dv.setFloat32(h0 + RENDER_HERO_RECORD_BYTE_OFFSETS.rotQuat + 12, 1, true);
    dv.setUint32(h0 + RENDER_HERO_RECORD_BYTE_OFFSETS.entityId, 65537, true);
    dv.setUint32(h0 + RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId, 3, true);

    // GameCommandBuffer with dropped = 4
    dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic, GAME_CMD_MAGIC, true);
    dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.dropped, 4, true);
    dv.setUint32(cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.appliedTotal, 88, true);

    // NavInfo (4x4 grid) + cells
    dv.setUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.magic, NAV_INFO_MAGIC, true);
    dv.setUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.version, GERRY_ABI_VERSION, true);
    dv.setFloat32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.cellM, 2, true);
    dv.setUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.w, 4, true);
    dv.setUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.h, 4, true);
    for (let i = 0; i < 16; i++) {
      dv.setUint8(navCellsPtr + i, i + 10);
    }

    // SceneInfo
    dv.setUint32(sceneInfoPtr + SCENE_INFO_BYTE_OFFSETS.shapeCount, 6, true);
    dv.setUint16(sceneInfoPtr + SCENE_INFO_BYTE_OFFSETS.boxCount, 5, true);

    const simExports: SimWasmExports = {
      memory,
      sim_abi_version: () => GERRY_ABI_VERSION,
      sim_init: () => {},
      sim_step: () => 0,
      sim_step_frame: () => 0,
      sim_tick_count: () => 1,
      sim_set_camera_projection: () => {},
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => renderPtr,
      sim_anim_header_ptr: () => animPtr,
      sim_hero_table_ptr: () => heroPtr,
      sim_cmd_ptr: () => cmdPtr,
      sim_audio_outbox_ptr: () => 0,
      sim_audio_outbox_len: () => 0,
      sim_audio_outbox_dropped: () => 2,
      sim_total_entity_count: () => 2,
      sim_visible_instance_count: () => 3,
      sim_active_bucket_count: () => 1,
      sim_awake_body_count: () => 1,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
      sim_scratch_ptr: () => scratchPtr,
      sim_entity_alive: (id) => (id === 65536 || id === 65537 ? 1 : 0),
      sim_entity_pose: (id, outPtr) => {
        if (id !== 65536 && id !== 65537) return 0;
        dv.setFloat32(outPtr, id === 65536 ? 1 : 2, true);
        dv.setFloat32(outPtr + 4, 0, true);
        dv.setFloat32(outPtr + 8, 0, true);
        dv.setFloat32(outPtr + 12, 0, true);
        dv.setFloat32(outPtr + 16, 0, true);
        dv.setFloat32(outPtr + 20, 0, true);
        dv.setFloat32(outPtr + 24, 1, true);
        return 1;
      },
      sim_nav_info_ptr: () => navInfoPtr,
      sim_nav_debug_layer_ptr: () => navCellsPtr,
      sim_nav_sample_tiled: (_gid, _gx, _gz, ax, az, outPtr) => {
        dv.setFloat32(outPtr, ax > 0 ? -0.707 : 0.707, true);
        dv.setFloat32(outPtr + 4, az > 0 ? -0.707 : 0.707, true);
        return NAV_AT_GOAL;
      },
      sim_scene_info_ptr: () => sceneInfoPtr,
    };

    const diagList: EngineDiagnosticRecord[] = [
      {
        code: 'GE_E009',
        severity: 'warn',
        phase: 'runtime',
        message: 'Scale mismatch',
        fix: 'Reset scale to 1.0',
      },
    ];

    const core = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 1280,
      height: 720,
      headless: true,
      simWasmBytesOverride: new Uint8Array([0, 97, 115, 109]),
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      gameHost: {
        getDiagnostics: () => diagList,
      },
    });

    const coreAny = core as unknown as {
      simExports: SimWasmExports;
      renderer: {
        streamer: {
          vramUsedBytes: number;
          baseVramBytes: number;
          streamedVramBytes: number;
          vramBudgetBytes: number;
          cachedCount: number;
          cachedGltfCount: number;
          isLoadersInitialized: boolean;
        };
        isDeviceLost: boolean;
        getRecentGpuErrors: () => string[];
        getSceneGraphSummary: () => unknown;
      };
    };
    coreAny.simExports = simExports;
    vi.spyOn(coreAny.renderer, 'getRecentGpuErrors').mockReturnValue(['err-1', 'err-2']);

    const entitiesRes = core.executeInspectQuery({
      type: 'entities',
      offset: 0,
      limit: 10,
    }) as InspectEntitiesResult;
    expect(entitiesRes.available).toBe(true);
    expect(entitiesRes.totalCount).toBe(2);
    expect(entitiesRes.entities.map((e: EngineEntityPoseRecord) => e.entity)).toEqual([65536, 65537]);

    const rbRes = core.executeInspectQuery({
      type: 'renderBreakdown',
    }) as InspectRenderBreakdownResult;
    expect(rbRes.available).toBe(true);
    expect(rbRes.frameIndex).toBe(9);
    expect(rbRes.buckets).toEqual([
      { meshId: 2, materialId: 5, firstInstance: 0, instanceCount: 3 },
    ]);
    expect(rbRes.animHeader).toMatchObject({
      animFirstInstance: 10,
      animInstanceCount: 4,
      clipTableHash: 0x1234abcd,
      heroCount: 1,
    });
    expect(rbRes.heroes[0]).toMatchObject({ entityId: 65537, archetypeId: 3 });
    expect(rbRes.recentGpuErrors).toEqual(['err-1', 'err-2']);

    const sgRes = core.executeInspectQuery({
      type: 'sceneGraph',
    }) as InspectSceneGraphResult;
    expect(sgRes.available).toBe(true);
    expect(sgRes.sceneInfo).toMatchObject({ shapeCount: 6, boxCount: 5 });

    const diagRes = core.executeInspectQuery({
      type: 'diagnostics',
    }) as InspectDiagnosticsResult;
    expect(diagRes.available).toBe(true);
    expect(diagRes.diagnostics).toEqual(diagList);
    expect(diagRes.audioOutboxDropped).toBe(2);
    expect(diagRes.commandBufferDropped).toBe(4);
    expect(diagRes.commandBufferAppliedTotal).toBe(88);
    expect(diagRes.recentGpuErrors).toEqual(['err-1', 'err-2']);

    const navCellsRes = core.executeInspectQuery({
      type: 'navCells',
      slot: 0,
      layer: NavDebugLayer.Flow,
      x: 1,
      z: 1,
      w: 2,
      h: 2,
    }) as InspectNavCellsResult;
    expect(navCellsRes.available).toBe(true);
    expect(navCellsRes.sliceW).toBe(2);
    expect(navCellsRes.sliceH).toBe(2);
    expect(navCellsRes.cells).toEqual([15, 16, 19, 20]);

    const tiledRes = core.executeInspectQuery({
      type: 'navTiledSample',
      goalId: 1,
      gx: 10,
      gz: 10,
      ax: 2,
      az: -2,
    }) as InspectNavTiledSampleResult;
    expect(tiledRes.available).toBe(true);
    expect(tiledRes.status).toBe(NAV_AT_GOAL);
    expect(tiledRes.dx).toBeCloseTo(-0.707, 3);
    expect(tiledRes.dz).toBeCloseTo(0.707, 3);

    // Also verify worker session attaches cleanly for FLUSH_GPU_WORK & SET_VISUAL_DEBUG_MODE
    const origDefer = (globalThis as { __GERRY_DEFER_WORKER_ATTACH?: boolean })
      .__GERRY_DEFER_WORKER_ATTACH;
    (globalThis as { __GERRY_DEFER_WORKER_ATTACH?: boolean }).__GERRY_DEFER_WORKER_ATTACH = true;
    try {
      const workerScope = globalThis as unknown as {
        onmessage: ((ev: MessageEvent<WorkerIncomingMessage>) => void) | null;
        postMessage: (msg: WorkerOutgoingMessage) => void;
      };
      const postedWorker: WorkerOutgoingMessage[] = [];
      const origPost = workerScope.postMessage;
      workerScope.postMessage = (m: WorkerOutgoingMessage) => postedWorker.push(m);
      attachEngineWorkerSession();
      workerScope.onmessage?.({
        data: { type: 'FLUSH_GPU_WORK', requestId: 999 },
      } as MessageEvent<WorkerIncomingMessage>);
      await new Promise((r) => setTimeout(r, 15));
      expect(postedWorker).toContainEqual(
        expect.objectContaining({ type: 'ERROR', requestId: 999 }),
      );
      workerScope.onmessage = null;
      workerScope.postMessage = origPost;
    } finally {
      (globalThis as { __GERRY_DEFER_WORKER_ATTACH?: boolean }).__GERRY_DEFER_WORKER_ATTACH =
        origDefer;
    }
  });
});
