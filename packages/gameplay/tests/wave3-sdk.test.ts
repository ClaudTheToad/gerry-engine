// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_PACKET_BYTE_OFFSETS,
  AUDIO_PARAM_REVERB_DAMPING,
  AUDIO_PARAM_REVERB_PRE_DELAY_MS,
  AUDIO_PARAM_REVERB_RETURN_GAIN,
  AUDIO_PARAM_REVERB_RT60_DC,
  AUDIO_PARAM_REVERB_RT60_HF,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_UI_SLOTS,
  GCOL_HEADER_BYTE_OFFSETS,
  GERRY_ABI_VERSION,
  GcolSectionTag,
  GameOpcode,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_FLAG_TILED_CACHE,
  NAV_INFO_MAGIC,
  packCollisionGroups,
} from '@gerry-engine/abi';
import {
  AudioEngineHost,
  AudioPacketScratchEncoder,
  SabSpscAudioTransport,
  type AudioCommandTransport,
} from '@gerry-engine/audio-host';
import { KeybindRegistry, LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  type EngineAudioUploadRequest,
  type EngineGameHost,
  type EngineGameHostContext,
  type EngineRuntimeMetrics,
  type SimWasmExports,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '@gerry-engine/runtime';
import {
  NONE_ENTITY,
  createGame,
  defineGame,
  shapes,
  type Entity,
  type GerrySceneV1,
  type RayHit,
} from '../src/index';
import { registerManifestAssets, resolveAssetUrl } from '../src/assets';
import {
  GameCommandRingEncoder,
  buildGcolBlobFromStaticBoxes,
  mergeStaticBoxesIntoGcol,
} from '../src/commands';
import { GameplayAudio } from '../src/audio';
import { createGameplayHost } from '../src/host';
import { resolveManifestTables } from '../src/manifest';
import { GameplayScene, computeLookAtQuaternion } from '../src/scene';
import { hostGameWorker } from '../src/worker';

async function loadRealSimWasm(): Promise<SimWasmExports> {
  const bytes = readFileSync(
    resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
  );
  const res = await WebAssembly.instantiate(bytes, {});
  return res.instance.exports as unknown as SimWasmExports;
}

function makeFakeRenderer(extra?: Record<string, unknown>) {
  return {
    backend: 'webgpu' as const,
    scene: { add: vi.fn(), fog: null, environment: null },
    camera: { fov: 60, near: 0.1, far: 1000 },
    directionalSunLight: null,
    streamer: {
      vramUsedBytes: 0,
      isLoadersInitialized: false,
      loadGltf: vi.fn(),
    },
    staticArchitecture: { buildFromWasmBoxes: vi.fn() },
    collisionDebug: { buildFromWasmBoxes: vi.fn(), setVisible: vi.fn(), lineSegmentCount: 0 },
    navDebug: { setVisible: vi.fn(), setLayerConfig: vi.fn() },
    debugDraw: { setVisible: vi.fn(), setCategoryMask: vi.fn() },
    registerCohortMaterial: vi.fn(),
    registerCohortShadowPolicy: vi.fn(),
    registerCohortGeometry: vi.fn(),
    registerCohortMeshLods: vi.fn(),
    registerDecalAtlas: vi.fn(),
    setDynamicLights: vi.fn(),
    setProjectedDecals: vi.fn(),
    setEnvironmentTexture: vi.fn(),
    setFog: vi.fn(),
    setAmbientFill: vi.fn(),
    loadStaticWorldChunk: vi.fn(async () => ({
      chunkId: 'chunk0',
      group: {},
      batches: [],
      materials: [{ name: 'WallMat', roughness: 0.8 }],
      drawCallCount: 1,
      maxTextureTapsPerFragment: 1,
      instanceCount: 4,
      dispose: vi.fn(),
    })),
    init: vi.fn(async () => 'webgpu' as const),
    dispose: vi.fn(async () => {}),
    resize: vi.fn(),
    renderFromWasm: vi.fn(() => ({
      frameIndex: 1,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 0, 0] as [number, number, number],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1] as [number, number, number, number],
    })),
    ...extra,
  };
}

function makeStubMetrics(): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 1,
    gpuEncodeMs: 0.5,
    inputDrainUs: 20,
    gameplayUs: 80,
    simStepUs: 900,
    audioFlushUs: 20,
    gpuSyncUs: 30,
    gpuEncodeUs: 500,
    p50SimStepMs: 1,
    p95SimStepMs: 1.2,
    oddTickSampleCount: 1,
    evenInterpSampleCount: 1,
    p95EvenInterpMs: 0.2,
    frameIndex: 1,
    simTickCount: 1,
    totalEntities: 0,
    visibleInstances: 0,
    activeBuckets: 0,
    awakeBodies: 0,
    frameArenaUsedBytes: 0,
    simHeapUsedBytes: 1024,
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
    cameraPosition: [0, 0, 0],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
  };
}

describe('@gerry-engine/gameplay Wave 3A SDK v1.0 & .gscene v1', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps Mode A Main Thread entry completely free of ./host, ./scene, ./assets, and three static imports (verified with Vite/Rollup bundle)', async () => {
    const clientSrc = readFileSync(resolve(import.meta.dirname, '../src/client.ts'), 'utf8');
    expect(clientSrc).not.toMatch(/from\s+['"]\.\/host['"]/);
    expect(clientSrc).not.toMatch(/from\s+['"]\.\/scene['"]/);
    expect(clientSrc).not.toMatch(/from\s+['"]\.\/assets['"]/);
    expect(clientSrc).not.toMatch(/from\s+['"]three['"]/);
    expect(clientSrc).not.toMatch(/from\s+['"]@gerry-engine\/renderer-webgpu['"]/);

    // Real Vite/Rollup production tree-shake check on Mode A Main Thread entry
    const rootDir = resolve(import.meta.dirname, '../../..');
    const virtualEntryId = '\0virtual-mode-a-entry.ts';
    const result = await viteBuild({
      root: rootDir,
      logLevel: 'silent',
      resolve: {
        alias: {
          '@gerry-engine/abi': resolve(rootDir, 'packages/abi/src/index.ts'),
          '@gerry-engine/platform-input': resolve(rootDir, 'packages/platform-input/src/index.ts'),
          '@gerry-engine/ui-layer/loading-curtain': resolve(rootDir, 'packages/ui-layer/src/loading-curtain.ts'),
          '@gerry-engine/ui-layer/error-banner': resolve(rootDir, 'packages/ui-layer/src/error-banner.ts'),
          '@gerry-engine/ui-layer': resolve(rootDir, 'packages/ui-layer/src/index.ts'),
          '@gerry-engine/renderer-webgpu/look': resolve(rootDir, 'packages/renderer-webgpu/src/look.ts'),
          '@gerry-engine/renderer-webgpu': resolve(rootDir, 'packages/renderer-webgpu/src/index.ts'),
          '@gerry-engine/audio-host/host': resolve(rootDir, 'packages/audio-host/src/host.ts'),
          '@gerry-engine/audio-host/uploader': resolve(rootDir, 'packages/audio-host/src/uploader.ts'),
          '@gerry-engine/audio-host/gate': resolve(rootDir, 'packages/audio-host/src/gate.ts'),
          '@gerry-engine/audio-host/worklet-entry': resolve(rootDir, 'packages/audio-host/src/worklet-entry.ts'),
          '@gerry-engine/audio-host': resolve(rootDir, 'packages/audio-host/src/index.ts'),
          '@gerry-engine/runtime/flags': resolve(rootDir, 'packages/runtime/src/flags.ts'),
          '@gerry-engine/runtime/bootstrap': resolve(rootDir, 'packages/runtime/src/bootstrap.ts'),
          '@gerry-engine/runtime/inspector': resolve(rootDir, 'packages/runtime/src/inspector.ts'),
          '@gerry-engine/runtime/look': resolve(rootDir, 'packages/runtime/src/look.ts'),
          '@gerry-engine/runtime/errors': resolve(rootDir, 'packages/runtime/src/errors.ts'),
          '@gerry-engine/runtime/bugreport': resolve(rootDir, 'packages/runtime/src/bugreport.ts'),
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
          name: 'virtual-mode-a-entry',
          resolveId(id) {
            if (id === virtualEntryId) return id;
            return null;
          },
          load(id) {
            if (id === virtualEntryId) {
              return `
                import { createGame, defineGame, shapes } from '@gerry-engine/gameplay';
                export const manifest = {
                  actions: { interact: { keys: ['KeyE'], mouse: 'right', pad: 'North' } },
                  shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
                };
                export function boot(canvas: HTMLCanvasElement, worker: () => Worker) {
                  return createGame({
                    canvas,
                    manifest,
                    game: async () => defineGame(manifest, () => {}),
                    worker,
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
        rollupOptions: {
          input: virtualEntryId,
        },
      },
    });

    const outputs = Array.isArray(result) ? result : [result];
    const chunks = outputs.flatMap((o) => ('output' in o ? o.output : []));
    const entryChunk = chunks.find(
      (c) => c.type === 'chunk' && c.isEntry,
    );
    expect(entryChunk).toBeDefined();
    if (entryChunk && entryChunk.type === 'chunk') {
      expect(entryChunk.code.length).toBeLessThanOrEqual(163_840);
      expect(entryChunk.code).not.toMatch(/__THREE__|WebGPURenderer|createGameplayHost/);
    }
  });

  it('registers ActionSpec.mouse & ActionSpec.pad cleanly and lazily invokes game loader only in Mode B', async () => {
    const manifest = {
      actions: {
        altInteract: { keys: ['KeyE'], mouse: 'right' as const, pad: 'North' as const },
        dash: { keys: ['ShiftLeft'], mouse: [0, 'middle'] as const, pad: ['LB', 1] as const },
      },
      shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
    };

    const registry = new KeybindRegistry();
    const tables = resolveManifestTables(manifest, registry);
    expect(tables.actionIds.altInteract).toBeGreaterThanOrEqual(22);
    expect(registry.resolveMouseButton(2)).toBe(tables.actionIds.altInteract);
    expect(registry.resolveGamepadButton(3)).toBe(tables.actionIds.altInteract);
    expect(registry.resolveCode('KeyE')).toBe(tables.actionIds.altInteract);
    expect(registry.resolveMouseButton(1)).toBe(tables.actionIds.dash);
    expect(registry.resolveGamepadButton(4)).toBe(tables.actionIds.dash);
    expect(registry.resolveGamepadButton(1)).toBe(tables.actionIds.dash);

    // Mode A lazy loader NEVER invoked on Main Thread
    const origIsolated = (window as { crossOriginIsolated?: boolean }).crossOriginIsolated;
    const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    const origWorker = (globalThis as { Worker?: unknown }).Worker;
    Object.defineProperty(window, 'crossOriginIsolated', { value: true, configurable: true });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class {};
    (globalThis as { Worker?: unknown }).Worker = class {};

    let workerMock!: {
      onmessage: ((e: MessageEvent) => void) | null;
      postMessage: (m: WorkerIncomingMessage) => void;
      terminate: () => void;
    };
    workerMock = {
      onmessage: null,
      postMessage: vi.fn((m: WorkerIncomingMessage) => {
        if (m.type === 'INIT') {
          queueMicrotask(() => {
            workerMock.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                metrics: makeStubMetrics(),
              },
            } as MessageEvent);
          });
        } else if (m.type === 'DISPOSE') {
          queueMicrotask(() => {
            workerMock.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }),
      terminate: vi.fn(),
    };

    const canvas = document.createElement('canvas');
    (canvas as unknown as { transferControlToOffscreen: () => OffscreenCanvas }).transferControlToOffscreen =
      () => ({ width: 640, height: 360 }) as OffscreenCanvas;
    const uiMount = document.createElement('div');
    document.body.append(canvas, uiMount);

    const lazyGame = vi.fn(async () =>
      defineGame(manifest, () => {}),
    );

    try {
      const handleA = await createGame({
        canvas,
        uiMount,
        manifest,
        game: lazyGame,
        worker: () => workerMock as unknown as Worker,
      });
      expect(handleA.hostMode).toBe('worker-sab');
      expect(lazyGame).not.toHaveBeenCalled();
      await handleA.dispose();
    } finally {
      Object.defineProperty(window, 'crossOriginIsolated', {
        value: origIsolated,
        configurable: true,
      });
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
      (globalThis as { Worker?: unknown }).Worker = origWorker;
    }
  });

  it('exercises real gerry_sim_simd128.wasm physics queries (raycast, shapecast, overlapSphere), bodyConfig, KCC, joints, hierarchy, crowdBatch, tiled nav & voice occlusion', async () => {
    const sim = await loadRealSimWasm();
    const renderer = makeFakeRenderer();
    const input = new LocalBufferInputTransport();
    const audioTransport = new SabSpscAudioTransport();

    const hitsOut: RayHit[] = [
      { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 },
      { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 },
    ];
    let rayHit!: RayHit;
    let sphereCastHit!: RayHit;
    let overlapCount = 0;
    let dynBody!: Entity;
    let kccEnt!: Entity;
    let parentEnt!: Entity;
    let childEnt!: Entity;
    let sensorEnt!: Entity;
    let jointSlot = -1;
    let voice3d = 0;
    let voiceOcc = 0;
    let kccGrounded = false;
    let kccPosX = 0;
    const childPose = new Float32Array(7);
    let crowdCount = 0;

    const gApi: Record<string, unknown> = {};
    let verifiedInUpdate = false;

    const game = defineGame(
      {
        shapes: {
          crate: {
            ...shapes.box(0.5, 0.5, 0.5),
            ccd: true,
            collisionGroups: packCollisionGroups(0x0001, 0xffff),
          },
          capsuleChar: shapes.capsule(0.5, 0.35),
          sensorSphere: { ...shapes.sphere(0.6), sensor: true },
        },
        world: {
          gravity: [0, -9.81, 0],
          bodyCapacity: 256,
          nav: true,
          hierarchy: true,
          builtinPlayer: false,
        },
      },
      (g) => {
        gApi.g = g;
        // Floor + separating acoustic wall at x=5 (thickness 1m)
        g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 40, hy: 0.5, hz: 40, absorption: 0.85 });
        g.world.addStaticBox({ x: 5, y: 2, z: 0, hx: 0.5, hy: 2, hz: 8, absorption: 0.95 });

        g.behavior('sim-test', {
          start() {
            g.camera.set(0, 1.5, 0, 0, 0, 0, 1);

            dynBody = g.world.spawnBody({
              shape: g.shapes.crate,
              x: -3,
              y: 1.0,
              z: 0,
              ccd: true,
              linearDamping: 0.2,
              lockRot: [true, false, true],
            });
            sensorEnt = g.world.spawnBody({
              shape: g.shapes.sensorSphere,
              x: -3,
              y: 1.0,
              z: 1.2,
              sensor: true,
              kinematic: 'position',
            });

            // Character controller body + KCC
            kccEnt = g.world.spawnBody({
              shape: g.shapes.capsuleChar,
              x: 0,
              y: 1.0,
              z: -4,
              kinematic: 'position',
            });
            expect(
              g.world.createCharacter(kccEnt, {
                shape: g.shapes.capsuleChar,
                autostepMaxHeight: 0.4,
                snapDistance: 0.3,
              }),
            ).toBe(true);

            // Hierarchy parent & child
            parentEnt = g.world.spawnBody({
              shape: g.shapes.crate,
              x: 10,
              y: 2,
              z: 0,
              kinematic: 'position',
            });
            childEnt = g.world.spawnBody({
              shape: g.shapes.crate,
              x: 10,
              y: 2,
              z: 0,
            });
            expect(g.world.setParent(childEnt, parentEnt)).toBe(true);
            expect(g.world.setLocalPose(childEnt, { x: 2.5, y: 0, z: 0 })).toBe(true);

            // Joint
            jointSlot = g.world.createJoint({
              kind: 'revolute',
              entityA: dynBody,
              anchorA: [0, 0, 0],
              axis: [0, 1, 0],
              motor: { targetVel: 1.5, stiffness: 8, damping: 1 },
            });
            expect(jointSlot).toBeGreaterThanOrEqual(0);

            // Crowd batch
            const crowd = g.world.spawnCrowdBatch({
              shape: g.shapes.crate,
              count: 6,
              originX: -12,
              originY: 0.5,
              originZ: -12,
              columns: 3,
            });
            crowdCount = crowd.length;

            // Spatial voice behind wall (listener at x=0, voice at x=10 through wall at x=5)
            voice3d = g.audio.play3d(g.audio.builtin.ping, 10, 1.5, 0, {
              loop: true,
              gain: 0.9,
              bus: 'combat',
            });

            // Nav configure + tiled goal
            g.ai.nav.configure(-20, -20, 1.0, 40, 40);
            g.ai.nav.setTiledGoal(1, 15, 0);
          },
          fixedUpdate(_dt, _tickIdx) {
            if (kccEnt !== NONE_ENTITY) {
              g.world.moveCharacter(kccEnt, 6.0, -3.0, 0);
            }
            if (dynBody !== NONE_ENTITY) {
              g.world.setBodyConfig(dynBody, { gravityScale: 0.5, ccd: true });
            }
            if (jointSlot >= 0) {
              g.world.setJointMotor(jointSlot, { targetVel: 2.0, stiffness: 10, damping: 1.2 });
            }
          },
          update() {
            rayHit = { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 };
            if (g.world.raycast(0, 1.5, 0, 1, 0, 0, 20, rayHit)) {
              verifiedInUpdate = true;
            }
            sphereCastHit = { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 };
            g.world.shapecast(
              { kind: 'sphere', radius: 0.25 },
              0,
              1.5,
              0,
              1,
              0,
              0,
              20,
              sphereCastHit,
            );
            overlapCount = g.world.overlapSphere(-3, 1.0, 0, 3.0, hitsOut, 8);
            const st = g.world.readCharacterState(kccEnt);
            if (st) {
              kccGrounded = st.grounded;
              kccPosX = st.posX;
            }
            g.world.readPose(childEnt, childPose);
            voiceOcc = g.audio.getVoiceOcclusion(voice3d);
          },
        });
      },
    );

    const host = createGameplayHost(game);
    let stagedBytes: Uint8Array | undefined;
    const ctx: EngineGameHostContext = {
      sim,
      renderer: renderer as never,
      inputTransport: input,
      audioTransport,
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      audioSampleRateHz: 48_000,
      setStagedSceneGcolBytes: (b) => {
        stagedBytes = b;
      },
    };

    await host.onBeforeInit?.(ctx);
    expect(stagedBytes).toBeDefined();
    const ptr = sim.sim_scene_stage_alloc!(stagedBytes!.byteLength);
    expect(ptr).toBeGreaterThan(0);
    new Uint8Array(sim.memory.buffer, ptr, stagedBytes!.byteLength).set(stagedBytes!);
    expect(sim.sim_scene_commit!(stagedBytes!.byteLength)).toBe(0);
    sim.sim_init_configured!();

    await host.onInit?.(ctx);

    for (let f = 0; f < 16; f++) {
      host.onBeforeFrame?.(1 / 60, ctx);
      host.stepFixedTick?.(1 / 60, 0, ctx);
      sim.sim_step_ticks!(1);
      host.onAfterFixedTick?.(1 / 60, 0, ctx);
      sim.sim_step_frame(0);
      host.onAfterFrame?.(1 / 60, 1, ctx);
    }

    expect(crowdCount).toBe(6);
    expect(verifiedInUpdate).toBe(true);
    expect(rayHit.toi).toBeCloseTo(4.5, 2);
    expect(rayHit.nx).toBeCloseTo(-1, 3);
    expect(sphereCastHit.toi).toBeCloseTo(4.25, 2);
    expect(overlapCount).toBeGreaterThanOrEqual(1);
    expect(kccGrounded).toBe(true);
    expect(kccPosX).toBeGreaterThan(0.5);
    expect(childPose[0]).toBeCloseTo(12.5, 2);
    expect(voiceOcc).toBeGreaterThan(0.2);

    const gHandle = gApi.g as {
      audio: GameplayAudio;
      world: { stop?: unknown; removeCharacter: (e: Entity) => boolean; removeJoint: (s: number) => boolean };
      ai: { nav: { areConnected: (x0: number, z0: number, x1: number, z1: number) => boolean; sampleTiled: (id: number, gx: number, gz: number, ax: number, az: number) => unknown } };
    };
    expect(gHandle.ai.nav.areConnected(-10, 0, -5, 0)).toBe(true);
    expect(gHandle.ai.nav.sampleTiled(1, 15, 0, 10, 0)).not.toBeNull();
    expect(gHandle.world.removeCharacter(kccEnt)).toBe(true);
    expect(gHandle.world.removeJoint(jointSlot)).toBe(true);

    // 3D stop routes through GameOpcode.StopVoice
    const cmdOff = sim.sim_cmd_ptr!();
    const viewsBefore = new Uint32Array(sim.memory.buffer, cmdOff, 16);
    const prevCount = viewsBefore[GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2] ?? 0;
    gHandle.audio.stop(voice3d as never);
    const afterCount = viewsBefore[GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2] ?? 0;
    expect(afterCount).toBe(prevCount + 1);
    const stopCmdOff = cmdOff + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + prevCount * 32;
    expect(new Uint8Array(sim.memory.buffer, stopCmdOff, 1)[0]).toBe(GameOpcode.StopVoice);

    host.dispose?.();
  });

  it('merges addStaticBox into existing box GCOL cleanly and rejects non-box MESH GCOL overwrite', () => {
    const baseGcol = buildGcolBlobFromStaticBoxes([
      { x: 0, y: -1, z: 0, hx: 10, hy: 1, hz: 10, absorption: 0.5 },
    ]);
    const merged = mergeStaticBoxesIntoGcol(baseGcol, [
      { x: 5, y: 1, z: 0, hx: 0.5, hy: 1, hz: 5, absorption: 0.9 },
    ]);
    const dv = new DataView(merged.buffer);
    expect(dv.getUint32(GCOL_HEADER_BYTE_OFFSETS.shapeCount, true)).toBe(2);

    // Forge non-box section tag (`VERT` = GcolSectionTag.Vert) and expect diagnostic error
    const fakeMeshGcol = new Uint8Array(baseGcol);
    const mDv = new DataView(fakeMeshGcol.buffer);
    mDv.setUint32(64 + 16, GcolSectionTag.Vert, true);
    expect(() =>
      mergeStaticBoxesIntoGcol(fakeMeshGcol, [
        { x: 0, y: 0, z: 0, hx: 1, hy: 1, hz: 1 },
      ]),
    ).toThrow(/non-box section/i);
  });

  it('computes sample-rate-invariant fadeSamples (44.1 / 48 / 96 kHz) and encodes reverb params in g.audio', () => {
    const encoder = new GameCommandRingEncoder();
    const sentWords: Uint32Array[] = [];
    const transport: AudioCommandTransport = {
      mode: 'sab-spsc',
      sharedRingBuffer: null,
      enqueuePacketWords(words) {
        sentWords.push(new Uint32Array(words));
        return true;
      },
      enqueueBatchFromWasmMemory: () => 0,
      flush: vi.fn(),
      readTelemetry: vi.fn(),
    };
    void AudioPacketScratchEncoder;

    const audio = new GameplayAudio(encoder, transport, 44_100);
    const v1 = audio.play2d(audio.builtin.ping, { fadeMs: 10 });
    const dv0 = new DataView(sentWords[0]!.buffer, sentWords[0]!.byteOffset, 32);
    expect(dv0.getUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16, true)).toBe(441);

    audio.setSampleRateHz(96_000);
    audio.stop(v1, 10);
    const dv1 = new DataView(sentWords[1]!.buffer, sentWords[1]!.byteOffset, 32);
    expect(dv1.getUint16(AUDIO_PACKET_BYTE_OFFSETS.voiceFadeSamplesU16, true)).toBe(960);

    sentWords.length = 0;
    audio.setReverbParams({
      rt60Dc: 2.2,
      rt60Hf: 1.4,
      damping: 0.3,
      returnGain: 0.45,
      preDelayMs: 24,
    });
    expect(sentWords.length).toBe(5);
    const paramIds = sentWords.map((w) => (w[2] ?? 0) & 0xffff);
    expect(paramIds).toEqual([
      AUDIO_PARAM_REVERB_RT60_DC,
      AUDIO_PARAM_REVERB_RT60_HF,
      AUDIO_PARAM_REVERB_DAMPING,
      AUDIO_PARAM_REVERB_RETURN_GAIN,
      AUDIO_PARAM_REVERB_PRE_DELAY_MS,
    ]);
  });

  it('normalizes ShapeSpec.mesh GLBs and uploads manifest.sounds cleanly via registerManifestAssets + hostGameWorker', async () => {
    // 1. ShapeSpec.mesh normalization
    const coords = new Float32Array([
      -2, -2, -2, 2, 2, 2, 0, 2, 0,
    ]);
    const clonedGeo = {
      name: 'Prop',
      attributes: {
        position: {
          count: 3,
          getX: (i: number) => coords[i * 3]!,
          getY: (i: number) => coords[i * 3 + 1]!,
          getZ: (i: number) => coords[i * 3 + 2]!,
        },
      },
      getAttribute: (name: string) =>
        name === 'position' ? clonedGeo.attributes.position : undefined,
      clone: () => ({ ...clonedGeo }),
      translate: vi.fn(),
      scale: vi.fn(),
      computeBoundingBox: vi.fn(),
      computeBoundingSphere: vi.fn(),
      dispose: vi.fn(),
    };
    const fakeGltf = {
      scene: {
        getObjectByName: () => null,
        traverse: (fn: (o: unknown) => void) => {
          fn({
            isMesh: true,
            geometry: clonedGeo,
            material: { name: 'Steel', roughness: 0.3, metalness: 0.8 },
          });
        },
      },
    };
    const renderer = makeFakeRenderer({
      streamer: {
        vramUsedBytes: 0,
        loadGltf: vi.fn(async () => fakeGltf),
      },
    });
    const manifest = {
      shapes: {
        barrel: {
          kind: 'box' as const,
          dims: [0.5, 0.5, 0.5] as const,
          mesh: 'https://assets.test/barrel.glb',
        },
      },
      sounds: {
        laser: 'https://assets.test/laser.wav',
      },
    };
    const resolved = resolveManifestTables(manifest);
    const uploadedReqs: EngineAudioUploadRequest[] = [];
    const ctx: EngineGameHostContext = {
      sim: {} as SimWasmExports,
      renderer: renderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      audioSampleRateHz: 48_000,
      uploadSounds: async (reqs) => {
        uploadedReqs.push(...reqs);
      },
    };

    await registerManifestAssets(ctx, resolved.shapeList);
    expect(renderer.registerCohortGeometry).toHaveBeenCalledTimes(1);
    expect(renderer.registerCohortMaterial).toHaveBeenCalledWith(
      0,
      expect.objectContaining({ name: 'Steel', roughness: 0.3, metalness: 0.8 }),
    );

    // 2. hostGameWorker Mode A UPLOAD_SOUNDS + string UI_EVENT + ANIM_MARKER
    const scopePosted: WorkerOutgoingMessage[] = [];
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevOnMsg = scope.onmessage;
    const prevPost = scope.postMessage;
    scope.onmessage = null;
    scope.postMessage = (m: WorkerOutgoingMessage) => {
      scopePosted.push(m);
    };

    const workerGame = defineGame(
      {
        sounds: { shot: 'https://assets.test/shot.gab' },
      },
      (g) => {
        g.behavior('emit-str-ui', {
          start() {
            g.ui.emit('victory_banner', { score: 100 });
          },
        });
      },
    );

    const fakeSim: SimWasmExports = {
      memory: new WebAssembly.Memory({ initial: 2 }),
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
          gameHost?: EngineGameHost;
          uploadSounds?: (r: readonly EngineAudioUploadRequest[]) => Promise<void>;
        };
      }).options;
      const wCtx: EngineGameHostContext = {
        sim: fakeSim,
        renderer: makeFakeRenderer() as never,
        inputTransport: this.inputTransport,
        audioTransport: this.audioTransport,
        hostMode: 'worker-sab',
        abiVersion: GERRY_ABI_VERSION,
        features: new Map(),
        audioSampleRateHz: 48_000,
        uploadSounds: opts.uploadSounds,
      };
      await opts.gameHost?.onBeforeInit?.(wCtx);
      await opts.gameHost?.onInit?.(wCtx);
      (this as unknown as { simExports: SimWasmExports }).simExports = fakeSim;
      return 'webgl2';
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    try {
      hostGameWorker(workerGame);
      const onMsg = scope.onmessage as (ev: MessageEvent<WorkerIncomingMessage>) => void;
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
          forceWebGL: true,
          quality: 'competitive-120hz',
          enablePostProcessing: false,
          enableHud: false,
          audioSuspended: true,
        },
      } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'UPLOAD_SOUNDS')).toBe(true);
      });
      const req = scopePosted.find((m) => m.type === 'UPLOAD_SOUNDS');
      if (req?.type === 'UPLOAD_SOUNDS') {
        expect(req.requests[0]).toMatchObject({
          assetId: 8,
          format: 'encoded-url',
          url: 'https://assets.test/shot.gab',
        });
        onMsg({
          data: { type: 'SOUNDS_UPLOADED', requestId: req.requestId, ok: true },
        } as MessageEvent<WorkerIncomingMessage>);
      }

      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'READY')).toBe(true);
      });
      const uiEv = scopePosted.find((m) => m.type === 'UI_EVENT');
      expect(uiEv).toEqual({
        type: 'UI_EVENT',
        kind: 'victory_banner',
        payload: { score: 100 },
      });
    } finally {
      scope.onmessage = prevOnMsg;
      scope.postMessage = prevPost;
    }
  });

  it('loads declarative .gscene v1 scenes (g.scene.load, setGroup, setReverbZone, entity, entitiesByTag, cameras) and validates topological order', async () => {
    const sim = await loadRealSimWasm();
    const gcolBytes = buildGcolBlobFromStaticBoxes([
      { x: 0, y: -0.5, z: 0, hx: 30, hy: 0.5, hz: 30, absorption: 0.7 },
    ]);
    const renderer = makeFakeRenderer();
    const audioTransport = new SabSpscAudioTransport();
    const encoder = new GameCommandRingEncoder();

    const sceneDoc: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      collision: {
        gcolUrl: 'https://scene.test/level.gcol',
        groups: {
          airlockDoor: { groupId: 2, enabled: true, gain: 1.0 },
        },
      },
      staticChunks: [
        {
          id: 'foundry-shell',
          url: 'https://scene.test/foundry.glb',
          lodUrls: ['foundry_lod1.glb', 'foundry_lod2.glb'],
          materialOverrides: { WallMat: { roughness: 0.42 } },
        },
      ],
      lights: [
        {
          type: 'point',
          position: [0, 4, 0],
          color: '#ffb469',
          intensity: 20,
          radius: 15,
        },
      ],
      decals: [
        {
          position: [0, 0, 2],
          halfExtents: [1, 1, 1],
          opacity: 0.85,
        },
      ],
      audio: {
        reverbZones: {
          airlock: { rt60Dc: 0.65, rt60Hf: 0.4, damping: 0.5, returnGain: 0.2, preDelayMs: 6 },
          hall: { rt60Dc: 2.6, rt60Hf: 1.7, damping: 0.25, returnGain: 0.48, preDelayMs: 28 },
        },
        defaultReverbZone: 'airlock',
        emitters: {
          ventLoop: { sound: 'builtin:ping', bus: 'ambience', gain: 0.4, loop: true },
        },
      },
      prefabs: {
        grunt: {
          shape: 'crate',
          tags: ['enemy', 2],
        },
      },
      entities: [
        {
          id: 'turretBase',
          shape: 'crate',
          position: [6, 1, 0],
          tags: ['boss'],
          collisionGroup: 'airlockDoor',
          emitter: 'ventLoop',
        },
        {
          id: 'turretHead',
          prefab: 'grunt',
          parent: 'turretBase',
          localPose: { x: 0, y: 1.5, z: 0 },
          audio: 'builtin:ping',
        },
      ],
      cameras: {
        main: { position: [0, 2, 10], lookAt: [0, 1, 0] },
        waypoints: [{ name: 'gate', position: [0, 2, 5], lookAt: [0, 1, 0], dwellSeconds: 3 }],
      },
    };

    const gcolResp = {
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        gcolBytes.buffer.slice(gcolBytes.byteOffset, gcolBytes.byteOffset + gcolBytes.byteLength),
    };
    const sceneResp = {
      ok: true,
      status: 200,
      json: async () => sceneDoc,
    };
    const fetchSpy = vi.fn(async (url: string) =>
      String(url).endsWith('.gcol') ? (gcolResp as Response) : (sceneResp as Response),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const loadGltfMock = vi.fn(async () => ({ scene: {} }));
    (renderer.streamer as unknown as Record<string, unknown>).loadGltf = loadGltfMock;

    const packetsSent: Uint32Array[] = [];
    const spyTransport: AudioCommandTransport = {
      mode: audioTransport.mode,
      sharedRingBuffer: null,
      enqueuePacketWords: (w) => {
        packetsSent.push(new Uint32Array(w));
        return true;
      },
      enqueueBatchFromWasmMemory: () => 0,
      flush: vi.fn(),
      readTelemetry: vi.fn(),
    };

    let sceneFacade!: GameplayScene;
    let tiledNavTickCmdCount = 0;
    const game = defineGame(
      {
        shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
        world: { bodyCapacity: 64, hierarchy: true, tiledNav: true },
      },
      (g) => {
        sceneFacade = g.scene as GameplayScene;
        g.behavior('tiled-check', {
          start() {
            g.ai.nav.configure(-16, -16, 1.0, 32, 32);
            tiledNavTickCmdCount += 1;
          },
        });
      },
    );
    void encoder;
    void tiledNavTickCmdCount;

    const host = createGameplayHost(game);
    const commitSpy = vi.fn((n: number) => sim.sim_scene_commit!(n));
    const initSpy = vi.fn(() => sim.sim_init_configured!());
    const trackedSim = {
      ...(sim as unknown as Record<string, unknown>),
      sim_scene_commit: commitSpy,
      sim_init_configured: initSpy,
    } as unknown as SimWasmExports;

    const ctx: EngineGameHostContext = {
      sim: trackedSim,
      renderer: renderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: spyTransport,
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      sceneUrl: 'https://scene.test/level.gscene.json',
      sceneData: sceneDoc,
      sceneGcolBytes: gcolBytes,
    };

    await host.onBeforeInit?.(ctx);
    const p = sim.sim_scene_stage_alloc!(gcolBytes.byteLength);
    new Uint8Array(sim.memory.buffer, p, gcolBytes.byteLength).set(gcolBytes);
    sim.sim_scene_commit!(gcolBytes.byteLength);
    sim.sim_init_configured!();

    commitSpy.mockClear();
    initSpy.mockClear();
    await host.onInit?.(ctx);

    // Boot path with pre-committed ctx.sceneGcolBytes MUST NOT redundantly re-fetch or re-commit GCOL
    expect(commitSpy).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls.some(([u]) => String(u).endsWith('.gcol'))).toBe(false);

    // Step 1 frame so queued nav.configure activates + tiledNav automatically engages
    host.onBeforeFrame?.(1 / 60, ctx);
    host.stepFixedTick?.(1 / 60, 0, ctx);
    sim.sim_step_ticks!(1);
    host.onAfterFixedTick?.(1 / 60, 0, ctx);
    sim.sim_step_frame(0);
    host.onAfterFrame?.(1 / 60, 1, ctx);
    host.onBeforeFrame?.(1 / 60, ctx);
    const navInfoPtr = sim.sim_nav_info_ptr?.() ?? 0;
    expect(navInfoPtr).toBeGreaterThan(0);
    const navDv = new DataView(sim.memory.buffer);
    expect(navDv.getUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.magic, true)).toBe(NAV_INFO_MAGIC);
    expect(navDv.getUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.flags, true) & NAV_INFO_FLAG_TILED_CACHE).toBe(
      NAV_INFO_FLAG_TILED_CACHE,
    );

    expect(sceneFacade.data?.schema).toBe('gerry.scene/1');
    expect(renderer.loadStaticWorldChunk).toHaveBeenCalledTimes(1);
    expect(sceneFacade.getChunkLodUrls('foundry-shell')).toEqual([
      'https://scene.test/foundry_lod1.glb',
      'https://scene.test/foundry_lod2.glb',
    ]);
    // Polish streaming defers secondary lodUrls upfront during scene.load(), then streams on demand
    expect(loadGltfMock).not.toHaveBeenCalled();
    expect(await sceneFacade.streamChunkLod('foundry-shell')).toBe(true);
    expect(loadGltfMock).toHaveBeenCalledWith('https://scene.test/foundry_lod1.glb');
    expect(loadGltfMock).toHaveBeenCalledWith('https://scene.test/foundry_lod2.glb');
    expect(renderer.setDynamicLights).toHaveBeenCalledTimes(1);
    expect(renderer.setProjectedDecals).toHaveBeenCalledTimes(1);
    expect(sceneFacade.entity('turretBase')).toBeDefined();
    expect(sceneFacade.entity('turretHead')).toBeDefined();
    expect(sceneFacade.entitiesByTag('enemy')).toHaveLength(1);
    expect(sceneFacade.entitiesByTag('boss')).toHaveLength(1);
    expect(sceneFacade.cameras.main).toBeDefined();
    expect(sceneFacade.waypoints).toHaveLength(1);

    expect(sceneFacade.setGroup('airlockDoor', false, 0.5)).toBe(true);
    expect(sceneFacade.setGroup('missing', true)).toBe(false);
    packetsSent.length = 0;
    expect(sceneFacade.setReverbZone('hall')).toBe(true);
    expect(packetsSent.length).toBe(5);
    expect(sceneFacade.setReverbZone('unknown')).toBe(false);

    // Dynamic inline g.scene.load with a new GCOL MUST fetch, commit, and call sim_init_configured
    await sceneFacade.load({
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcolUrl: 'dynamic2.gcol' },
    });
    expect(fetchSpy).toHaveBeenCalledWith('https://scene.test/dynamic2.gcol');
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(initSpy).toHaveBeenCalledTimes(1);

    // Out-of-order parent/child rejects cleanly
    await expect(
      sceneFacade.load({
        schema: 'gerry.scene/1',
        dim: 3,
        entities: [
          { id: 'child', parent: 'parent' },
          { id: 'parent' },
        ],
      }),
    ).rejects.toThrow(/topologically ordered/i);

    host.dispose?.();
    void GAME_UI_SLOTS;
    void AudioEngineHost;
    void NAV_INFO_BYTES;
  });

  it('computes exact right-handed -Z lookAt quaternions across all 4 matrix branches and preserves relative asset URLs', () => {
    const rotateNegZ = (q: readonly [number, number, number, number]): [number, number, number] => {
      const [qx, qy, qz, qw] = q;
      const tx = -2 * qy;
      const ty = 2 * qx;
      const tz = 0;
      return [
        qw * tx + (qy * tz - qz * ty),
        qw * ty + (qz * tx - qx * tz),
        -1 + (qx * ty - qy * tx),
      ];
    };

    // Identity -Z (trace > 0 branch)
    const qId = computeLookAtQuaternion([0, 0, 10], [0, 0, 0]);
    expect(qId[0]).toBeCloseTo(0, 6);
    expect(qId[1]).toBeCloseTo(0, 6);
    expect(qId[2]).toBeCloseTo(0, 6);
    expect(qId[3]).toBeCloseTo(1, 6);

    // Cardinal +Z (m11 > m22 branch)
    const qPosZ = computeLookAtQuaternion([0, 0, 0], [0, 0, 10]);
    const dirPosZ = rotateNegZ(qPosZ);
    expect(dirPosZ[0]).toBeCloseTo(0, 5);
    expect(dirPosZ[1]).toBeCloseTo(0, 5);
    expect(dirPosZ[2]).toBeCloseTo(1, 5);

    // Vertical +Y (m00 > m11 && m00 > m22 branch)
    const qUp = computeLookAtQuaternion([0, 0, 0], [0, 10, 0]);
    const dirUp = rotateNegZ(qUp);
    expect(dirUp[0]).toBeCloseTo(0, 5);
    expect(dirUp[1]).toBeCloseTo(1, 5);
    expect(dirUp[2]).toBeCloseTo(0, 5);

    // Cardinal +X, -X, and oblique pitch/yaw
    const cases: Array<{
      pos: [number, number, number];
      target: [number, number, number];
    }> = [
      { pos: [0, 0, 0], target: [10, 0, 0] },
      { pos: [0, 0, 0], target: [-10, 0, 0] },
      { pos: [0, 2, 10], target: [0, 1, 0] },
      { pos: [5, -3, 4], target: [-2, 6, -8] },
    ];
    for (const c of cases) {
      const q = computeLookAtQuaternion(c.pos, c.target);
      const len = Math.hypot(q[0], q[1], q[2], q[3]);
      expect(len).toBeCloseTo(1, 5);
      const fwd = rotateNegZ(q);
      const dx = c.target[0] - c.pos[0];
      const dy = c.target[1] - c.pos[1];
      const dz = c.target[2] - c.pos[2];
      const dLen = Math.hypot(dx, dy, dz);
      expect(fwd[0]).toBeCloseTo(dx / dLen, 4);
      expect(fwd[1]).toBeCloseTo(dy / dLen, 4);
      expect(fwd[2]).toBeCloseTo(dz / dLen, 4);
    }

    // Relative sceneUrl resolution preserves directory prefix
    const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
    try {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: { href: 'https://game.test/app/index.html' },
      });
      expect(resolveAssetUrl('foundry.gcol', '/scenes/foundry.gscene.json')).toBe(
        'https://game.test/scenes/foundry.gcol',
      );
      expect(resolveAssetUrl('./meshes/wall.glb', '/scenes/foundry.gscene.json')).toBe(
        'https://game.test/scenes/meshes/wall.glb',
      );
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: undefined,
      });
      expect(resolveAssetUrl('foundry.gcol', '/scenes/foundry.gscene.json')).toBe(
        '/scenes/foundry.gcol',
      );
    } finally {
      if (prevLoc) {
        Object.defineProperty(globalThis, 'location', prevLoc);
      }
    }
  });

  it('initializes AnimWorld from animated ShapeSpec cohorts, flushes >1024 VAT crowd spawns cleanly, and propagates g.config', async () => {
    const sim = await loadRealSimWasm();
    const renderer = makeFakeRenderer();
    const audioTransport = new SabSpscAudioTransport();

    let observedConfig: unknown;
    let spawnedCount = 0;
    let droppedCmds = -1;
    let moveOffsetOk = false;

    const game = defineGame(
      {
        shapes: {
          crate: shapes.box(0.5, 0.5, 0.5),
          drone: shapes.box(0.45, 0.45, 0.45, { animated: true, cohortBucket: 8 }),
        },
        world: { bodyCapacity: 64, lightCapacity: 4096, ai: true, nav: true },
      },
      (g) => {
        observedConfig = { ...g.config };
        g.behavior('vat-batch-test', {
          start() {
            const spawned = g.world.spawnVatCrowdBatch({
              shape: g.shapes.drone,
              count: 1400,
              originX: -12,
              originY: 0,
              originZ: -12,
              strideX: 0.6,
              strideZ: 0.6,
              columns: 40,
              phaseJitter: 1,
              variationStride: 1,
            });
            const heroDrone = g.world.spawnVatEntity({
              shape: g.shapes.drone,
              x: 0,
              y: 1,
              z: 0,
              anim: { clipA: 1, phase: 0.25, rate: 1.0, hero: true },
            });
            spawnedCount = spawned.length + (g.world.isAlive(heroDrone) ? 1 : 0);
            droppedCmds = g.world.stats.droppedCommands;
            moveOffsetOk = g.scene.setNodeOffset('MissingDynamicNode', 1, 0, 0);
          },
        });
      },
    );

    const host = createGameplayHost(game);
    const ctx: EngineGameHostContext = {
      sim,
      renderer: renderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport,
      hostMode: 'worker-sab',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      dim: 3,
      quality: 'mobile-balanced',
      seed: 4242,
      tour: false,
    };

    await host.onBeforeInit?.(ctx);
    sim.sim_init_configured!();
    await host.onInit?.(ctx);
    sim.sim_step_frame(0);

    expect(observedConfig).toEqual({
      hostMode: 'worker-sab',
      dim: 3,
      quality: 'mobile-balanced',
      aiQuality: 'mobile',
      mobilePreset: true,
      seed: 4242,
      tour: false,
    });
    expect(spawnedCount).toBe(1401);
    expect(droppedCmds).toBe(0);
    expect(moveOffsetOk).toBe(false);
    expect(sim.sim_total_entity_count()).toBe(1401);

    const animHdrPtr = sim.sim_anim_header_ptr?.() ?? 0;
    expect(animHdrPtr).toBeGreaterThan(0);
    const animMagic = new DataView(sim.memory.buffer).getUint32(animHdrPtr, true);
    expect(animMagic).toBe(0x4d4e4133);

    host.dispose?.();
  });
});
