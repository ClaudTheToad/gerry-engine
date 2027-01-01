import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_REVERB_RT60_DC,
  AudioBusId,
  PHYSICS_QUERY_REQUEST_BYTES,
} from '@gerry-engine/abi';
import { AudioPacketScratchEncoder } from '@gerry-engine/audio-host';
import { EngineRuntimeCore, type WorkerIncomingMessage, type WorkerOutgoingMessage } from '@gerry-engine/runtime';
import { EngineInspectorController } from '@gerry-engine/runtime/inspector';
import { defineGame, shapes } from '../src/index';
import { RecordingAudioTransport, createHeadlessGame } from '../src/headless';
import { hostGameWorker } from '../src/worker';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '../../..');

describe('Phase 0 Gameplay & Audio Fixes', () => {
  it('BUG-1: SpatialOracle.checkPenetrations() detects penetrations at entity index r >= 1 using PHYSICS_QUERY_REQUEST_BYTES (64B OBB)', async () => {
    expect(PHYSICS_QUERY_REQUEST_BYTES).toBe(64);

    const game = defineGame(
      {
        shapes: {
          crate: shapes.box(0.5, 0.5, 0.5),
        },
        world: {
          dim: 3,
          builtinPlayer: false,
          gravity: [0, -9.81, 0],
          bodyCapacity: 32,
        },
      },
      (g) => {
        g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 30, hy: 0.5, hz: 30 });
        // Static wall at x = 12 for testing r >= 2 static penetration
        g.world.addStaticBox({ x: 12, y: 0.5, z: 0, hx: 0.8, hy: 0.8, hz: 0.8 });

        g.behavior('init', {
          start() {
            // r = 0: completely isolated, no penetration
            g.world.spawnBody({ shape: g.shapes.crate, x: -10, y: 0.52, z: 0 });
            // r = 1 & r = 2: mutually overlapping pair (missed completely when stride was 64)
            g.world.spawnBody({ shape: g.shapes.crate, x: 2, y: 0.52, z: 0 });
            g.world.spawnBody({ shape: g.shapes.crate, x: 2.1, y: 0.52, z: 0 });
            // r = 3: overlapping static wall
            g.world.spawnBody({ shape: g.shapes.crate, x: 12, y: 0.52, z: 0 });
          },
        });
      },
    );

    const session = await createHeadlessGame({ game, rootDir: ROOT_DIR });
    try {
      const live = session.game.world.inspectLiveEntities();
      expect(live.length).toBe(4);

      const findings = session.oracle().checkPenetrations();
      const dynamicPen = findings.find(
        (f) =>
          f.category === 'penetration' &&
          f.otherEntity !== undefined &&
          (f.index === 1 || f.index === 2),
      );
      expect(dynamicPen).toBeDefined();

      const staticPen = findings.find(
        (f) => f.category === 'penetration' && f.otherEntity === undefined && f.index === 3,
      );
      expect(staticPen).toBeDefined();
    } finally {
      await session.dispose();
    }
  });

  it('BUG-2: RecordingAudioTransport decodes SetBusLpf (u16 paramId >= 16) with exact paramId, valueF32, and smoothMs', async () => {
    const transport = new RecordingAudioTransport();
    const enc = new AudioPacketScratchEncoder();

    transport.setTick(7);
    transport.enqueuePacketWords(
      enc.encodeSetParam({
        paramId: AUDIO_PARAM_BUS_LPF_HZ_BASE + AudioBusId.Combat,
        value: 1450,
        smoothMs: 35,
      }),
    );
    transport.enqueuePacketWords(
      enc.encodeSetParam({
        paramId: AUDIO_PARAM_REVERB_RT60_DC,
        value: 2.25,
        smoothMs: 120,
      }),
    );

    expect(transport.events).toHaveLength(2);
    expect(transport.events[0]).toMatchObject({
      kind: 'busLpf',
      tick: 7,
      bus: 'combat',
      paramId: AUDIO_PARAM_BUS_LPF_HZ_BASE + AudioBusId.Combat,
      valueF32: 1450,
      smoothMs: 35,
    });
    expect(transport.events[1]).toMatchObject({
      kind: 'reverb',
      tick: 7,
      paramId: AUDIO_PARAM_REVERB_RT60_DC,
      valueF32: 2.25,
      smoothMs: 120,
    });

    // End-to-end via GameplayAudio.setBusLpf inside createHeadlessGame
    const game = defineGame(
      {
        world: { dim: 3, builtinPlayer: false },
      },
      (g) => {
        g.behavior('init', {
          start() {
            g.audio.setBusLpf('music', 900, 50);
          },
        });
      },
    );

    const session = await createHeadlessGame({ game, rootDir: ROOT_DIR });
    try {
      const lpfEv = session.audioEvents.find((e) => e.kind === 'busLpf');
      expect(lpfEv).toBeDefined();
      expect(lpfEv).toMatchObject({
        kind: 'busLpf',
        bus: 'music',
        paramId: AUDIO_PARAM_BUS_LPF_HZ_BASE + AudioBusId.Music,
        valueF32: 900,
        smoothMs: 50,
      });
    } finally {
      await session.dispose();
    }
  });

  it('BUG-3: createHeadlessGame({ audioDsp: true }) runs gerry_audio_dsp.wasm quanta, computes stereo proof metrics, and encodes valid RIFF/WAVE', async () => {
    const quietGame = defineGame(
      {
        world: { dim: 3, builtinPlayer: false },
      },
      () => {},
    );
    const defaultSession = await createHeadlessGame({ game: quietGame, rootDir: ROOT_DIR });
    try {
      defaultSession.step(4);
      const disabledProof = defaultSession.audioProof({ captureWav: true });
      expect(disabledProof.enabled).toBe(false);
      expect(disabledProof.metrics.totalFrames).toBe(0);
      expect(disabledProof.wavBase64).toBeUndefined();
    } finally {
      await defaultSession.dispose();
    }

    const audioGame = defineGame(
      {
        world: {
          dim: 3,
          builtinPlayer: false,
          gravity: [0, 0, 0],
        },
      },
      (g) => {
        g.behavior('init', {
          start() {
            g.camera.set(0, 1.7, 0, 0, 0, 0, 1);
            // Center 2D ping + strongly off-center right 3D rifle shot for ITD/ILD stereo diff
            g.audio.play2d(g.audio.builtin.ping, { bus: 'critical', gain: 0.6 });
            g.audio.play3d(g.audio.builtin.rifleShot, 8.0, 1.7, -1.5, {
              bus: 'combat',
              gain: 0.95,
            });
          },
        });
      },
    );

    const session = await createHeadlessGame({
      game: audioGame,
      rootDir: ROOT_DIR,
      audioDsp: true,
    });
    try {
      // 20 ticks @ 60 Hz = 1/3 sec = 16,000 frames @ 48 kHz = 125 * 128-sample quanta
      session.step(20);
      const proof = session.audioProof({ captureWav: true });

      expect(proof.enabled).toBe(true);
      expect(proof.telemetry.underruns).toBe(0);
      expect(proof.telemetry.droppedPackets).toBe(0);
      expect(proof.metrics.totalFrames).toBe(16_000);
      expect(proof.metrics.nonFiniteSamples).toBe(0);
      expect(proof.metrics.clippedSamples).toBe(0);
      expect(proof.metrics.rmsL).toBeGreaterThan(0);
      expect(proof.metrics.rmsR).toBeGreaterThan(0);
      expect(proof.metrics.peakL).toBeGreaterThan(0);
      expect(proof.metrics.peakR).toBeGreaterThan(0);
      expect(proof.metrics.stereoDiffEnergy).toBeGreaterThan(0);

      expect(typeof proof.wavBase64).toBe('string');
      const wavBuf = Buffer.from(proof.wavBase64!, 'base64');
      expect(wavBuf.byteLength).toBe(44 + proof.metrics.totalFrames * 4);
      expect(wavBuf.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wavBuf.readUInt32LE(4)).toBe(36 + proof.metrics.totalFrames * 4);
      expect(wavBuf.toString('ascii', 8, 12)).toBe('WAVE');
      expect(wavBuf.toString('ascii', 12, 16)).toBe('fmt ');
      expect(wavBuf.readUInt32LE(16)).toBe(16);
      expect(wavBuf.readUInt16LE(20)).toBe(1); // PCM
      expect(wavBuf.readUInt16LE(22)).toBe(2); // Stereo
      expect(wavBuf.readUInt32LE(24)).toBe(48_000);
      expect(wavBuf.readUInt32LE(28)).toBe(192_000);
      expect(wavBuf.readUInt16LE(32)).toBe(4);
      expect(wavBuf.readUInt16LE(34)).toBe(16);
      expect(wavBuf.toString('ascii', 36, 40)).toBe('data');
      expect(wavBuf.readUInt32LE(40)).toBe(proof.metrics.totalFrames * 4);
    } finally {
      await session.dispose();
    }
  });

  it('handles SET_CAMERA_PROJECTION, FLUSH_GPU_WORK, SET_VISUAL_DEBUG_MODE, INIT visualProofMode, and error requestIds in hostGameWorker', async () => {
    const scopePosted: WorkerOutgoingMessage[] = [];
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevOnMsg = scope.onmessage;
    const prevPost = scope.postMessage;
    scope.onmessage = null;
    scope.postMessage = (m: WorkerOutgoingMessage) => {
      scopePosted.push(m);
    };

    const setCameraProjectionSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'setCameraProjection')
      .mockImplementation(() => {});
    const flushGpuWorkSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'flushGpuWork')
      .mockResolvedValue(undefined);
    const setVisualDebugModeSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'setVisualDebugMode')
      .mockResolvedValue({
        supported: true,
        mode: 'wireframe',
        drawCallsAdded: 0,
      });
    const startLoopSpy = vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    const disposeSpy = vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);
    let capturedVisualProofMode: unknown;
    let capturedVisualProofOptions: unknown;
    const initSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'init')
      .mockImplementation(async function (this: EngineRuntimeCore) {
        const opts = (this as unknown as {
          options: { visualProofMode?: unknown; visualProofOptions?: unknown };
        }).options;
        capturedVisualProofMode = opts.visualProofMode;
        capturedVisualProofOptions = opts.visualProofOptions;
        return 'webgpu';
      });

    try {
      const dummyGame = defineGame({ world: { dim: 3, builtinPlayer: false } }, () => {});
      hostGameWorker(dummyGame);
      const onMsg = scope.onmessage as (ev: MessageEvent<WorkerIncomingMessage>) => void;

      // 1. Before INIT: requestId errors must still be forwarded for FLUSH_GPU_WORK / SET_VISUAL_DEBUG_MODE
      onMsg({ data: { type: 'FLUSH_GPU_WORK', requestId: 101 } } as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'SET_VISUAL_DEBUG_MODE', requestId: 102, mode: 'wireframe' },
      } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.filter((m) => m.type === 'ERROR')).toHaveLength(2);
      });
      expect(scopePosted).toContainEqual(expect.objectContaining({ type: 'ERROR', requestId: 101 }));
      expect(scopePosted).toContainEqual(expect.objectContaining({ type: 'ERROR', requestId: 102 }));

      // 2. INIT passes visualProofMode / visualProofOptions
      onMsg({
        data: {
          type: 'INIT',
          canvas: { width: 320, height: 240 } as unknown as OffscreenCanvas,
          width: 320,
          height: 240,
          pixelRatio: 1,
          inputSab: new SharedArrayBuffer(64),
          audioRingSab: null,
          simWasmBaseUrl: 'https://assets.test/wasm',
          forceSimd128: true,
          forceWebGL: false,
          quality: 'competitive-120hz',
          enablePostProcessing: true,
          enableHud: true,
          audioSuspended: true,
          visualProofMode: 'collider-mismatch',
          visualProofOptions: { depthMaxMeters: 64 },
        },
      } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'READY')).toBe(true);
      });
      expect(capturedVisualProofMode).toBe('collider-mismatch');
      expect(capturedVisualProofOptions).toEqual({ depthMaxMeters: 64 });

      // 3. SET_CAMERA_PROJECTION, FLUSH_GPU_WORK, SET_VISUAL_DEBUG_MODE happy paths
      onMsg({
        data: { type: 'SET_CAMERA_PROJECTION', mode: 'perspective', options: { fov: 72 } },
      } as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'FLUSH_GPU_WORK', requestId: 103 },
      } as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: {
          type: 'SET_VISUAL_DEBUG_MODE',
          requestId: 104,
          mode: 'wireframe',
          options: { depthMaxMeters: 50 },
        },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'GPU_WORK_FLUSHED' && m.requestId === 103)).toBe(true);
        expect(
          scopePosted.some((m) => m.type === 'VISUAL_DEBUG_MODE_RESULT' && m.requestId === 104),
        ).toBe(true);
      });
      expect(setCameraProjectionSpy).toHaveBeenCalledWith('perspective', { fov: 72 });
      expect(flushGpuWorkSpy).toHaveBeenCalledTimes(1);
      expect(setVisualDebugModeSpy).toHaveBeenCalledWith('wireframe', { depthMaxMeters: 50 });

      // 4. Runtime throw during FLUSH_GPU_WORK / SET_VISUAL_DEBUG_MODE preserves requestId on ERROR
      flushGpuWorkSpy.mockRejectedValueOnce(new Error('GPU flush fault'));
      setVisualDebugModeSpy.mockRejectedValueOnce(new Error('Debug shader fault'));
      onMsg({ data: { type: 'FLUSH_GPU_WORK', requestId: 105 } } as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'SET_VISUAL_DEBUG_MODE', requestId: 106, mode: 'pbr' },
      } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'ERROR' && m.requestId === 105)).toBe(true);
        expect(scopePosted.some((m) => m.type === 'ERROR' && m.requestId === 106)).toBe(true);
      });

      onMsg({ data: { type: 'DISPOSE' } } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'DISPOSED')).toBe(true);
      });
    } finally {
      initSpy.mockRestore();
      startLoopSpy.mockRestore();
      disposeSpy.mockRestore();
      setCameraProjectionSpy.mockRestore();
      flushGpuWorkSpy.mockRestore();
      setVisualDebugModeSpy.mockRestore();
      scope.onmessage = prevOnMsg;
      scope.postMessage = prevPost;
    }
  });

  it('exposes public executeInspectQuery on EngineInspectorController with unavailable and disposed guards', async () => {
    const baseOpts = {
      probe: {
        metrics: {} as never,
        aiSnapshot: { info: null, stats: null, flightRecords: [] },
        navSnapshot: { info: null, stats: null },
        uiState: new Float32Array(1),
        voiceOcclusion: () => 0,
        entityPoses: () => [],
        refresh: async () => ({
          metrics: {} as never,
          aiSnapshot: { info: null, stats: null, flightRecords: [] },
          navSnapshot: { info: null, stats: null },
          uiState: new Float32Array(1),
        }),
      },
      hostMode: 'worker-sab' as const,
      getBackend: () => 'webgpu' as const,
      getSimdTier: () => 'relaxed-simd' as const,
      isPaused: () => false,
      isHudEnabled: () => true,
      getDebugState: () => ({ collisionDebug: false, navDebug: false, debugDraw: { enabled: false } }),
      requestMetrics: async () => ({}) as never,
      requestNavSnapshot: async () => ({ info: null, stats: null }),
      requestAiSnapshot: async () => ({ info: null, stats: null, flightRecords: [] }),
      setPaused: () => {},
      setDebugDraw: () => {},
      setNavDebug: () => {},
      setCollisionDebug: () => {},
      setBusGain: () => {},
      toggleHud: () => {},
    };

    const noHandler = new EngineInspectorController(baseOpts);
    await expect(noHandler.executeInspectQuery({ type: 'events' })).rejects.toThrow(
      /not available/i,
    );
    noHandler.dispose();

    const executeSpy = vi.fn(async (q: { type: string }) => ({ kind: q.type, events: [{ id: 1 }] }));
    const controller = new EngineInspectorController({
      ...baseOpts,
      executeInspectQuery: executeSpy as never,
    });
    const res = await controller.executeInspectQuery<{ kind: string; events: Array<{ id: number }> }>({
      type: 'events',
    });
    expect(res).toEqual({ kind: 'events', events: [{ id: 1 }] });
    expect(executeSpy).toHaveBeenCalledWith({ type: 'events' });

    controller.dispose();
    await expect(controller.executeInspectQuery({ type: 'events' })).rejects.toThrow(/disposed/i);
  });
});
