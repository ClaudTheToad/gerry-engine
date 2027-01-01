// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_ABI_VERSION,
  AI_DEBUG_MAGIC,
  DEBUG_DRAW_BUFFER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTES,
  DebugPrimitiveKind,
  GAME_EVENT_BUFFER_BYTE_OFFSETS,
  GAME_EVENT_BUFFER_HEADER_BYTES,
  GAME_EVENT_BYTE_OFFSETS,
  GAME_EVENT_BYTES,
  GAME_EVENT_MAGIC,
  GERRY_ABI_VERSION,
  INPUT_BYTE_OFFSETS,
  INPUT_FRAME_STATE_BYTES,
  NAV_AT_GOAL,
  NAV_UNREACHED,
  PHYSICS_QUERY_BUFFER_BYTE_OFFSETS,
  PHYSICS_QUERY_HEADER_BYTE_OFFSETS,
  PHYSICS_QUERY_HEADER_BYTES,
  PHYSICS_QUERY_HIT_BYTE_OFFSETS,
  PHYSICS_QUERY_HIT_BYTES,
  PHYSICS_QUERY_HIT_CAP,
  PHYSICS_QUERY_MAGIC,
  PHYSICS_QUERY_REQUEST_BYTE_OFFSETS,
  PHYSICS_QUERY_REQUEST_BYTES,
  PhysicsQueryKind,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_MAX_BUCKETS,
} from '@gerry-engine/abi';
import { AudioEngineHost, SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  attachEngineWorkerSession,
  bootstrapEngine,
  type EngineGameHost,
  type EngineRuntimeMetrics,
  type SimWasmExports,
  type WorkerIncomingMessage,
  type WorkerManifestMeta,
  type WorkerOutgoingMessage,
} from '../src/index';
import { EngineInspectorController } from '../src/inspector';

function makeFakeMetrics(overrides?: Partial<EngineRuntimeMetrics>): EngineRuntimeMetrics {
  return {
    fps: 120,
    frameTimeMs: 8.33,
    simStepMs: 1.5,
    gpuEncodeMs: 0.8,
    inputDrainUs: 25,
    gameplayUs: 100,
    simStepUs: 1000,
    audioFlushUs: 20,
    gpuSyncUs: 30,
    gpuEncodeUs: 800,
    p50SimStepMs: 1.5,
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
    drawCalls: 12,
    triangles: 4800,
    staticWorldDrawCalls: 5,
    activeLights: 3,
    activeDecals: 2,
    shaderErrors: 0,
    cameraPosition: [0, 5, 10],
    cameraQuat: [0, 0, 0, 1],
    backend: 'webgpu',
    simdTier: 'simd128',
    hostMode: 'worker-sab',
    paused: false,
    ...overrides,
  };
}

function makeStubOffscreenCanvas(): OffscreenCanvas {
  return {
    width: 640,
    height: 360,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => null,
  } as unknown as OffscreenCanvas;
}

interface MockSimHarness {
  exports: SimWasmExports;
  memory: WebAssembly.Memory;
  emitTickEvent: (kind: number, entityA: number, v0: number) => void;
  setCharState: (entity: number, pos: [number, number, number], grounded: boolean) => void;
}

function createMockSimWasm(): MockSimHarness {
  const memory = new WebAssembly.Memory({ initial: 64, maximum: 64 });
  const dv = new DataView(memory.buffer);

  const renderPtr = 1024;
  const bucketPtr = renderPtr + RENDER_FRAME_HEADER_BYTES;
  const instPtr = bucketPtr + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;
  const inputPtr = instPtr + 4096;
  const physQueryPtr = inputPtr + INPUT_FRAME_STATE_BYTES + 512;
  const scratchPtr =
    physQueryPtr +
    PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.hits +
    PHYSICS_QUERY_HIT_BYTES * PHYSICS_QUERY_HIT_CAP;
  const debugDrawPtr = scratchPtr + 512;
  const eventPtr = debugDrawPtr + DEBUG_DRAW_BUFFER_BYTE_OFFSETS.prims + 256;
  const staticColliderPtr = eventPtr + GAME_EVENT_BUFFER_HEADER_BYTES + GAME_EVENT_BYTES * 64;
  const featureTablePtr = staticColliderPtr + 512;

  dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.magicVersion, RENDER_FRAME_MAGIC, true);
  dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.wasmMemoryPages, 64, true);
  dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.instanceBufByteOffset, instPtr, true);
  dv.setUint32(renderPtr + RENDER_HEADER_BYTE_OFFSETS.bucketBufByteOffset, bucketPtr, true);

  // Initialize debug draw buffer with 1 line primitive
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic, AI_DEBUG_MAGIC, true);
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.capacity, 16, true);
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.count, 1, true);
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.dropped, 0, true);
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.categoryMask, 0x0f, true);
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.frameEpoch, 7, true);
  dv.setUint32(debugDrawPtr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.tick, 1, true);
  const p0Off = debugDrawPtr + DEBUG_DRAW_BUFFER_BYTE_OFFSETS.prims;
  dv.setUint8(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.kind, DebugPrimitiveKind.Line);
  dv.setUint16(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.category, 2, true);
  dv.setUint32(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.colorRgba8, 0xff00ff00, true);
  dv.setFloat32(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0, 1, true);
  dv.setFloat32(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 4, 2, true);
  dv.setFloat32(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 8, 3, true);
  dv.setFloat32(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1, 4, true);
  dv.setFloat32(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 4, 5, true);
  dv.setFloat32(p0Off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 8, 6, true);

  // Initialize game event buffer header
  dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.magic, GAME_EVENT_MAGIC, true);
  dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
  dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.capacity, 32, true);
  dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.count, 0, true);
  dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.frameEpoch, 0, true);

  // Initialize 1 static collider
  dv.setFloat32(staticColliderPtr, 5, true);
  dv.setFloat32(staticColliderPtr + 4, 1, true);
  dv.setFloat32(staticColliderPtr + 8, -3, true);
  dv.setFloat32(staticColliderPtr + 12, 2, true);
  dv.setFloat32(staticColliderPtr + 16, 1, true);
  dv.setFloat32(staticColliderPtr + 20, 4, true);
  dv.setFloat32(staticColliderPtr + 24, 3, true);
  dv.setFloat32(staticColliderPtr + 28, 0.45, true);

  let ticks = 0;
  let frameEpoch = 0;
  let pendingTickEvent: { kind: number; entityA: number; v0: number } | null = null;
  const charStates = new Map<number, { pos: [number, number, number]; grounded: boolean }>();

  const exports: SimWasmExports = {
    memory,
    sim_abi_version: () => GERRY_ABI_VERSION,
    sim_feature_table_ptr: () => featureTablePtr,
    sim_init: () => {},
    sim_step: () => 0,
    sim_set_camera_projection: () => {},
    sim_step_frame: (dt: number) => {
      if (dt === 0) {
        // Mirrors real Rust world_sim.rs: sim_step_frame(0) clears GAME_EVENT_BUFFER!
        frameEpoch += 1;
        dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.count, 0, true);
        dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.frameEpoch, frameEpoch, true);
      } else {
        ticks += 1;
      }
      return 0;
    },
    sim_step_ticks: (n: number) => {
      ticks += n;
      frameEpoch += 1;
      if (pendingTickEvent) {
        dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.count, 1, true);
        dv.setUint32(eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.frameEpoch, frameEpoch, true);
        const slot = eventPtr + GAME_EVENT_BUFFER_BYTE_OFFSETS.slots;
        dv.setUint8(slot + GAME_EVENT_BYTE_OFFSETS.kind, pendingTickEvent.kind);
        dv.setUint8(slot + GAME_EVENT_BYTE_OFFSETS.flags, 1);
        dv.setUint32(slot + GAME_EVENT_BYTE_OFFSETS.tick, ticks, true);
        dv.setUint32(slot + GAME_EVENT_BYTE_OFFSETS.a, pendingTickEvent.entityA, true);
        dv.setUint32(slot + GAME_EVENT_BYTE_OFFSETS.b, 0, true);
        dv.setFloat32(slot + GAME_EVENT_BYTE_OFFSETS.magnitude, pendingTickEvent.v0, true);
        pendingTickEvent = null;
      }
      return 0;
    },
    sim_tick_count: () => ticks,
    sim_input_ptr: () => inputPtr,
    sim_input_state_ptr: () => inputPtr,
    sim_render_header_ptr: () => renderPtr,
    sim_audio_outbox_ptr: () => 0,
    sim_audio_outbox_len: () => 0,
    sim_total_entity_count: () => 25,
    sim_visible_instance_count: () => 12,
    sim_active_bucket_count: () => 2,
    sim_awake_body_count: () => 5,
    sim_frame_arena_used_bytes: () => 512,
    sim_heap_used_bytes: () => 4096,
    sim_static_collider_ptr: () => staticColliderPtr,
    sim_static_collider_count: () => 1,
    sim_physics_query_ptr: () => physQueryPtr,
    sim_physics_query_exec: () => {
      const reqPtr = physQueryPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.requests;
      const kind = dv.getUint8(reqPtr + PHYSICS_QUERY_REQUEST_BYTE_OFFSETS.kind);
      if (kind !== PhysicsQueryKind.RayClosest) return 0;
      const hitOff = physQueryPtr + PHYSICS_QUERY_BUFFER_BYTE_OFFSETS.hits;
      dv.setUint32(physQueryPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.hitCount, 1, true);
      dv.setUint32(physQueryPtr + PHYSICS_QUERY_HEADER_BYTE_OFFSETS.droppedHits, 2, true);
      dv.setUint32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.entityHandle, 77, true);
      dv.setFloat32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.toi, 3.5, true);
      dv.setFloat32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point, 0, true);
      dv.setFloat32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point + 4, 1.5, true);
      dv.setFloat32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.point + 8, -3.5, true);
      dv.setFloat32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal, 0, true);
      dv.setFloat32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal + 4, 1, true);
      dv.setFloat32(hitOff + PHYSICS_QUERY_HIT_BYTE_OFFSETS.normal + 8, 0, true);
      return 1;
    },
    sim_nav_are_connected: (fx, fz, tx, tz) => (Math.hypot(tx - fx, tz - fz) < 50 ? 1 : 0),
    sim_nav_sample: (_slot, x, z, outPtr) => {
      dv.setFloat32(outPtr, x > 0 ? -1 : 1, true);
      dv.setFloat32(outPtr + 4, z > 0 ? -1 : 1, true);
      return x >= 0 ? NAV_AT_GOAL : NAV_UNREACHED;
    },
    sim_char_state: (entityId, outPtr) => {
      const st = charStates.get(entityId >>> 0);
      if (!st) return 0;
      dv.setFloat32(outPtr, st.pos[0], true);
      dv.setFloat32(outPtr + 4, st.pos[1], true);
      dv.setFloat32(outPtr + 8, st.pos[2], true);
      dv.setFloat32(outPtr + 12, 0.25, true);
      dv.setFloat32(outPtr + 16, 0, true);
      dv.setFloat32(outPtr + 20, -0.5, true);
      dv.setFloat32(outPtr + 24, st.grounded ? 1 : 0, true);
      dv.setFloat32(outPtr + 28, 0, true);
      return 1;
    },
    sim_debug_draw_ptr: () => debugDrawPtr,
    sim_event_ptr: () => eventPtr,
    sim_scratch_ptr: () => scratchPtr,
    sim_last_acoustic_rays_cast: () => 4,
    sim_voice_occlusion: () => 0.125,
    sim_entity_pose: () => 0,
    sim_state_hash_lo: () => 0x5678,
    sim_state_hash_hi: () => 0x1234,
  };

  return {
    exports,
    memory,
    emitTickEvent(kind, entityA, v0) {
      pendingTickEvent = { kind, entityA, v0 };
    },
    setCharState(entity, pos, grounded) {
      charStates.set(entity >>> 0, { pos, grounded });
    },
  };
}

function setupModeAEnv(WorkerCtor: unknown): () => void {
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

function mountCanvas(suffix: string): { canvas: HTMLCanvasElement; uiMount: HTMLElement } {
  document.body.innerHTML = `<canvas id="c-${suffix}"></canvas><div id="u-${suffix}"></div>`;
  const canvas = document.getElementById(`c-${suffix}`) as HTMLCanvasElement;
  const uiMount = document.getElementById(`u-${suffix}`) as HTMLElement;
  (
    canvas as unknown as { transferControlToOffscreen: () => OffscreenCanvas }
  ).transferControlToOffscreen = () => ({ width: 1280, height: 720 }) as OffscreenCanvas;
  return { canvas, uiMount };
}

describe('v0.5.0 Runtime Protocol: stepTicks, injectInput, inspect queries, GAME_CMD/RPC, manifestMeta & Mode A budget hygiene', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as { __GERRY_STATE_PROBE__?: unknown }).__GERRY_STATE_PROBE__;
    delete (window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__;
  });

  it('headless EngineRuntimeCore executes race-free stepTicks(), preserves tick events across sim_step_frame(0), applies 1-tick edge injectInput, and executes all inspect queries', async () => {
    const sim = createMockSimWasm();
    sim.setCharState(42, [3, 1.5, -7], true);

    const instantiateSpy = vi.spyOn(WebAssembly, 'instantiate') as unknown as {
      mockResolvedValue: (val: unknown) => void;
    };
    instantiateSpy.mockResolvedValue({
      instance: { exports: sim.exports },
      module: {},
    });

    const lifecycleOrder: string[] = [];
    let observedHeadlessCtx: { headless?: boolean; renderer: unknown } | null = null;
    const host: EngineGameHost = {
      getManifestMeta: () => ({
        actions: { fire: { keys: ['Space'], mouse: [0] } },
        world: { dim: 3, seed: 77, quality: 'high' },
      }),
      enqueueCommand: (name, payload) => {
        lifecycleOrder.push(`cmd:${name}:${JSON.stringify(payload)}`);
      },
      handleRpc: async (name, payload) => {
        if (name === 'fail') throw new Error('rpc-boom');
        return { echo: name, payload };
      },
      onBeforeInit: (ctx) => {
        observedHeadlessCtx = { headless: ctx.headless, renderer: ctx.renderer };
      },
      onBeforeFrame: (_dt) => {
        lifecycleOrder.push('onBeforeFrame');
      },
      onBeforeFixedTick: (_dt, tick) => {
        lifecycleOrder.push(`onBeforeFixedTick:${tick}`);
      },
      stepFixedTick: (_dt, tick) => {
        lifecycleOrder.push(`stepFixedTick:${tick}`);
        if (tick === 1) {
          sim.emitTickEvent(9, 42, 3.25);
        }
      },
      onAfterFixedTick: (_dt, tick) => {
        lifecycleOrder.push(`onAfterFixedTick:${tick}`);
      },
      onAfterFrame: (_dt, ticksExec) => {
        lifecycleOrder.push(`onAfterFrame:${ticksExec}`);
      },
    };

    const transport = new LocalBufferInputTransport();
    const audioTransport = new SabSpscAudioTransport();
    const core = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 640,
      height: 360,
      headless: true,
      simWasmBytesOverride: new Uint8Array([0, 97, 115, 109]),
      inputTransport: transport,
      audioTransport,
      hostMode: 'main-fallback',
      gameHost: host,
    });

    await core.init();
    expect(observedHeadlessCtx).toEqual({ headless: true, renderer: null });
    expect(core.getManifestMeta()?.world?.seed).toBe(77);
    expect(lifecycleOrder).toEqual(['onBeforeFrame', 'onAfterFrame:0']);
    lifecycleOrder.length = 0;

    core.enqueueGameCommand('spawn', { count: 2 });
    await expect(core.handleGameRpc('ping', { ok: true })).resolves.toEqual({
      echo: 'ping',
      payload: { ok: true },
    });
    await expect(core.handleGameRpc('fail')).rejects.toThrow('rpc-boom');

    // Inject held button (id=1) + 1-tick pressed edge (id=2), unpaused at start -> auto-pauses cleanly
    core.injectInput({
      heldActions: [1],
      pressedActions: [2],
      mouseDx: 2.5,
      axes: [0.5],
    });

    const stepRes = await core.stepTicks(3);
    expect(stepRes.tickCount).toBe(3);
    expect(stepRes.metrics.paused).toBe(true);
    expect(stepRes.metrics.simTickCount).toBe(3);
    expect(stepRes.metrics.shaderErrors).toBe(0);

    // Check full fixed lifecycle ordering
    expect(lifecycleOrder).toEqual([
      'cmd:spawn:{"count":2}',
      'onBeforeFrame',
      'onBeforeFixedTick:0',
      'stepFixedTick:0',
      'onAfterFixedTick:0',
      'onBeforeFixedTick:1',
      'stepFixedTick:1',
      'onAfterFixedTick:1',
      'onBeforeFixedTick:2',
      'stepFixedTick:2',
      'onAfterFixedTick:2',
      'onAfterFrame:3',
    ]);

    // First drain wrote held=bit1, pressed=bit2; second step drains held=bit1, pressed=0
    const dv = new DataView(sim.memory.buffer);
    const inPtr = sim.exports.sim_input_ptr();
    expect(dv.getUint32(inPtr + INPUT_BYTE_OFFSETS.buttonsHeld, true)).toBe(1 << 1);
    expect(dv.getUint32(inPtr + INPUT_BYTE_OFFSETS.buttonsPressedLatch, true)).toBe(1 << 2);

    await core.stepTicks(1);
    expect(dv.getUint32(inPtr + INPUT_BYTE_OFFSETS.buttonsHeld, true)).toBe(1 << 1);
    expect(dv.getUint32(inPtr + INPUT_BYTE_OFFSETS.buttonsPressedLatch, true)).toBe(0);

    // Recent events buffer preserved event emitted during tick 1 despite sim_step_frame(0) clearing Wasm buffer
    const events = core.executeInspectQuery({ type: 'events' }) as {
      available: boolean;
      events: Array<{ kind: number; a: number; magnitude: number }>;
    };
    expect(events.available).toBe(true);
    expect(events.events.length).toBe(1);
    expect(events.events[0]).toMatchObject({ kind: 9, a: 42, magnitude: 3.25 });

    // Physics, Nav, CharState, DebugDraw, StaticColliders inspect queries
    const phys = core.executeInspectQuery({
      type: 'physics',
      request: { kind: 'rayClosest', origin: [0, 2, 0], dirOrExtents: [0, 0, -1], maxToi: 20 },
    }) as { available: boolean; hitCount: number; droppedHits: number; hits: Array<{ entity: number }> };
    expect(phys.available).toBe(true);
    expect(phys.hitCount).toBe(1);
    expect(phys.droppedHits).toBe(2);
    expect(phys.hits[0]?.entity).toBe(77);

    const nav = core.executeInspectQuery({
      type: 'nav',
      from: [1, 0, 2],
      to: [-2, 0, 3],
      slot: 1,
    }) as { available: boolean; connected: boolean; from: { status: number }; to: { status: number } };
    expect(nav.available).toBe(true);
    expect(nav.connected).toBe(true);
    expect(nav.from.status).toBe(NAV_AT_GOAL);
    expect(nav.to.status).toBe(NAV_UNREACHED);

    const ch = core.executeInspectQuery({ type: 'charState', entity: 42 }) as {
      available: boolean;
      found: boolean;
      pos: [number, number, number];
      grounded: boolean;
    };
    expect(ch).toMatchObject({ available: true, found: true, pos: [3, 1.5, -7], grounded: true });

    const dd = core.executeInspectQuery({ type: 'debugDraw' }) as {
      available: boolean;
      count: number;
      primitives: Array<{ kind: number; category: number }>;
    };
    expect(dd.available).toBe(true);
    expect(dd.count).toBe(1);
    expect(dd.primitives[0]).toMatchObject({ kind: DebugPrimitiveKind.Line, category: 2 });

    const sc = core.executeInspectQuery({ type: 'staticColliders' }) as {
      available: boolean;
      count: number;
      colliders: Array<{ center: [number, number, number]; materialTag: number }>;
    };
    expect(sc.available).toBe(true);
    expect(sc.count).toBe(1);
    expect(sc.colliders[0]).toMatchObject({ center: [5, 1, -3], materialTag: 3 });

    await core.dispose();
  });

  it('attaches Mode A worker session wiring manifestMeta, GAME_CMD, GAME_RPC_REQ/RES, STEP_TICKS, INJECT_INPUT, SET_CAMERA_POSE, SET_OVERLAYS_VISIBLE, INSPECT_SIM_QUERY, and PROJECT_WORLD_AABB', async () => {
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

    const meta: WorkerManifestMeta = {
      actions: { jump: { keys: ['Space'], pad: [0] } },
      world: { dim: 3, seed: 9, quality: 'medium' },
    };
    const fakeMetrics = makeFakeMetrics({ simTickCount: 5, paused: true });
    vi.spyOn(EngineRuntimeCore.prototype, 'init').mockResolvedValue('webgpu');
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);
    vi.spyOn(EngineRuntimeCore.prototype, 'getMetricsSnapshot').mockReturnValue(fakeMetrics);
    vi.spyOn(EngineRuntimeCore.prototype, 'getNavSnapshot').mockReturnValue({
      info: {} as never,
      stats: {} as never,
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'getAiSnapshot').mockReturnValue({
      info: {} as never,
      stats: {} as never,
      flightRecords: [],
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'getManifestMeta').mockReturnValue(meta);
    const enqueueCmdSpy = vi.spyOn(EngineRuntimeCore.prototype, 'enqueueGameCommand').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'handleGameRpc').mockImplementation(async (name: string) => {
      if (name === 'bad') throw new Error('bad rpc');
      return { ok: true, name };
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'stepTicks').mockImplementation(async (ticks: number) => ({
      tickCount: ticks,
      metrics: fakeMetrics,
    }));
    const injectInputSpy = vi.spyOn(EngineRuntimeCore.prototype, 'injectInput').mockImplementation(() => {});
    const setCameraSpy = vi.spyOn(EngineRuntimeCore.prototype, 'setCameraPoseOverride').mockImplementation(() => {});
    const setOverlaysSpy = vi.spyOn(EngineRuntimeCore.prototype, 'setOverlaysVisible').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'executeInspectQuery').mockImplementation(
      (q) => ({ echoedQuery: q }) as never,
    );
    vi.spyOn(EngineRuntimeCore.prototype, 'projectWorldAabb').mockReturnValue({
      inFrustum: true,
      ndcMin: [-0.2, -0.2, 0.1],
      ndcMax: [0.2, 0.2, 0.5],
    });

    try {
      attachEngineWorkerSession({
        createGameHost: () => ({
          getManifestMeta: () => meta,
        }),
      });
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
        },
      } as unknown as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(outgoing.some((m) => m.type === 'READY')).toBe(true);
      });

      const ready = outgoing.find((m) => m.type === 'READY') as Extract<
        WorkerOutgoingMessage,
        { type: 'READY' }
      >;
      expect(ready?.manifestMeta).toEqual(meta);

      onMsg({
        data: { type: 'GAME_CMD', name: 'give', payload: { ammo: 20 } },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(enqueueCmdSpy).toHaveBeenCalledWith('give', { ammo: 20 });
      });

      onMsg({
        data: { type: 'GAME_RPC_REQ', requestId: 10, name: 'status', payload: { x: 1 } },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'GAME_RPC_REQ', requestId: 11, name: 'bad' },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(outgoing).toContainEqual({
          type: 'GAME_RPC_RES',
          requestId: 10,
          ok: true,
          result: { ok: true, name: 'status' },
        });
        expect(outgoing).toContainEqual({
          type: 'GAME_RPC_RES',
          requestId: 11,
          ok: false,
          error: 'bad rpc',
        });
      });

      onMsg({
        data: { type: 'STEP_TICKS', requestId: 12, ticks: 5 },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(outgoing).toContainEqual({
          type: 'STEP_TICKS_DONE',
          requestId: 12,
          tickCount: 5,
          metrics: fakeMetrics,
        });
      });

      onMsg({
        data: { type: 'INJECT_INPUT', frame: { heldActions: [1], mouseDx: 4 } },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'SET_CAMERA_POSE', pos: [1, 2, 3], targetOrQuat: [0, 0, 0] },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'SET_OVERLAYS_VISIBLE', hud: false, debug: false },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'INSPECT_SIM_QUERY', requestId: 13, query: { type: 'debugDraw' } },
      } as unknown as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'PROJECT_WORLD_AABB', requestId: 14, min: [-1, -1, -1], max: [1, 1, 1] },
      } as unknown as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(injectInputSpy).toHaveBeenCalledWith({ heldActions: [1], mouseDx: 4 });
        expect(setCameraSpy).toHaveBeenCalledWith([1, 2, 3], [0, 0, 0]);
        expect(setOverlaysSpy).toHaveBeenCalledWith({ hud: false, debug: false });
        expect(outgoing).toContainEqual({
          type: 'INSPECT_SIM_RESULT',
          requestId: 13,
          data: { echoedQuery: { type: 'debugDraw' } },
        });
        expect(outgoing).toContainEqual({
          type: 'PROJECT_WORLD_AABB_RESULT',
          requestId: 14,
          result: { inFrustum: true, ndcMin: [-0.2, -0.2, 0.1], ndcMax: [0.2, 0.2, 0.5] },
        });
      });
    } finally {
      origScope.onmessage = prevOnMsg;
      origScope.postMessage = prevPostMsg;
    }
  });

  it('Mode A bootstrapEngine + inspector + probe wire manifestMeta, RPC, stepTicks, BroadcastChannel & keep bootstrap.ts Mode A eager budget clean', async () => {
    const manifestMeta: WorkerManifestMeta = {
      actions: { primary: { mouse: [0] } },
      world: { dim: 3, seed: 404, quality: 'high' },
    };
    const postedToWorker: WorkerIncomingMessage[] = [];
    const metricsAfterStep = makeFakeMetrics({ simTickCount: 4, paused: true });

    class MockWorker {
      onmessage: ((ev: MessageEvent<WorkerOutgoingMessage>) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      terminate = vi.fn();
      postMessage(msg: WorkerIncomingMessage): void {
        postedToWorker.push(msg);
        queueMicrotask(() => {
          if (msg.type === 'INIT') {
            this.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                metrics: makeFakeMetrics(),
                manifestMeta,
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          } else if (msg.type === 'GAME_RPC_REQ') {
            this.onmessage?.({
              data: {
                type: 'GAME_RPC_RES',
                requestId: msg.requestId,
                ok: msg.name !== 'rejectMe',
                result: { ack: msg.name, payload: msg.payload },
                error: msg.name === 'rejectMe' ? 'rpc rejected' : undefined,
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          } else if (msg.type === 'STEP_TICKS') {
            this.onmessage?.({
              data: {
                type: 'STEP_TICKS_DONE',
                requestId: msg.requestId,
                tickCount: msg.ticks,
                metrics: metricsAfterStep,
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          } else if (msg.type === 'PROJECT_WORLD_AABB') {
            this.onmessage?.({
              data: {
                type: 'PROJECT_WORLD_AABB_RESULT',
                requestId: msg.requestId,
                result: { inFrustum: true, ndcMin: [-0.5, -0.5, 0.2], ndcMax: [0.5, 0.5, 0.8] },
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          } else if (msg.type === 'INSPECT_SIM_QUERY') {
            this.onmessage?.({
              data: {
                type: 'INSPECT_SIM_RESULT',
                requestId: msg.requestId,
                data: { kind: msg.query.type, available: true },
              },
            } as MessageEvent<WorkerOutgoingMessage>);
          } else if (msg.type === 'DISPOSE') {
            this.onmessage?.({
              data: { type: 'DISPOSED' },
            } as MessageEvent<WorkerOutgoingMessage>);
          }
        });
      }
    }

    const restoreEnv = setupModeAEnv(MockWorker);
    try {
      const transport = new SabSpscAudioTransport();
      vi.spyOn(AudioEngineHost, 'create').mockResolvedValue({
        transport,
        profile: 'full',
        context: {
          state: 'running',
          sampleRate: 48_000,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          decodeAudioData: vi.fn(),
        } as unknown as AudioContext,
        uploader: null,
        ensureUploader: vi.fn(async () => null),
        detachSabProducer: vi.fn(),
        resume: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      } as unknown as AudioEngineHost);

      const { canvas, uiMount } = mountCanvas('v050');
      const onManifestMeta = vi.fn();
      const channelSent: unknown[] = [];
      const mockChannel = {
        onmessage: null as ((ev: MessageEvent<unknown>) => void) | null,
        postMessage: (p: unknown) => {
          channelSent.push(p);
        },
        close: vi.fn(),
      };

      const handle = await bootstrapEngine({
        canvas,
        uiMount,
        workerFactory: () => new MockWorker() as unknown as Worker,
        probe: true,
        inspector: true,
        onManifestMeta,
      });

      expect(handle.manifestMeta).toEqual(manifestMeta);
      expect(onManifestMeta).toHaveBeenCalledWith(manifestMeta);

      handle.sendGameCommand('waveStart', { wave: 2 });
      expect(postedToWorker.some((m) => m.type === 'GAME_CMD' && m.name === 'waveStart')).toBe(true);

      await expect(handle.callGameRpc('spawn', { id: 9 })).resolves.toEqual({
        ack: 'spawn',
        payload: { id: 9 },
      });
      await expect(handle.callGameRpc('rejectMe')).rejects.toThrow('rpc rejected');

      // Probe inspection methods
      await expect(handle.probe.queryPhysics!({ kind: 'rayClosest', origin: [0, 0, 0], dirOrExtents: [0, 0, -1], maxToi: 10 })).resolves.toMatchObject({ kind: 'physics', available: true });
      await expect(handle.probe.navQuery!([0, 0], [1, 1])).resolves.toMatchObject({ kind: 'nav', available: true });
      await expect(handle.probe.charState!(1)).resolves.toMatchObject({ kind: 'charState', available: true });
      await expect(handle.probe.readDebugDraw!()).resolves.toMatchObject({ kind: 'debugDraw', available: true });
      await expect(handle.probe.readRecentEvents!()).resolves.toMatchObject({ kind: 'events', available: true });
      await expect(handle.probe.projectWorldAabb!([-1, -1, -1], [1, 1, 1])).resolves.toMatchObject({ inFrustum: true });

      // Inspector controller methods
      const stepRes = await handle.inspector!.stepTicks(4);
      expect(stepRes.tickCount).toBe(4);
      expect(handle.probe.metrics.simTickCount).toBe(4);

      handle.inspector!.injectInput({ heldActions: [0], pressedActions: [1] });
      handle.inspector!.setCameraPose([1, 2, 3], [0, 0, 0]);
      handle.inspector!.clearCameraPose();
      handle.inspector!.setOverlaysVisible({ hud: false, debug: false });
      await expect(handle.inspector!.staticColliders()).resolves.toMatchObject({ kind: 'staticColliders', available: true });

      expect(postedToWorker.some((m) => m.type === 'INJECT_INPUT')).toBe(true);
      expect(postedToWorker.some((m) => m.type === 'SET_CAMERA_POSE' && m.pos === null)).toBe(true);
      expect(postedToWorker.some((m) => m.type === 'SET_OVERLAYS_VISIBLE' && m.hud === false && m.debug === false)).toBe(true);

      // BroadcastChannel roundtrip via direct controller instance
      const directInspector = new EngineInspectorController({
        probe: handle.probe,
        hostMode: handle.hostMode,
        getBackend: () => handle.backend,
        getSimdTier: () => handle.simdTier,
        isPaused: () => true,
        isHudEnabled: () => false,
        getDebugState: () => ({ collisionDebug: false, navDebug: false, debugDraw: { enabled: false } }),
        requestMetrics: handle.requestMetrics,
        requestNavSnapshot: handle.requestNavSnapshot,
        requestAiSnapshot: handle.requestAiSnapshot,
        setPaused: handle.setPaused,
        setDebugDraw: handle.setDebugDraw,
        setNavDebug: handle.setNavDebug,
        setCollisionDebug: handle.setCollisionDebug,
        setBusGain: handle.setBusGain,
        toggleHud: handle.toggleHud,
        stepTicks: (n) => handle.inspector!.stepTicks(n),
        projectWorldAabb: (min, max) => handle.probe.projectWorldAabb!(min, max),
        executeInspectQuery: (q) => {
          if (q.type === 'staticColliders') return handle.inspector!.staticColliders() as never;
          return { kind: q.type, available: true } as never;
        },
        broadcastChannel: mockChannel as unknown as BroadcastChannel,
      });

      mockChannel.onmessage?.({
        data: { type: 'INSPECTOR_STEP_TICKS', requestId: 51, ticks: 2 },
      } as MessageEvent<unknown>);
      mockChannel.onmessage?.({
        data: { type: 'INSPECTOR_STATIC_COLLIDERS', requestId: 52 },
      } as MessageEvent<unknown>);
      await new Promise((r) => setTimeout(r, 20));
      expect(channelSent).toContainEqual(
        expect.objectContaining({ type: 'INSPECTOR_STEP_TICKS_DONE', requestId: 51 }),
      );
      expect(channelSent).toContainEqual(
        expect.objectContaining({ type: 'INSPECTOR_STATIC_COLLIDERS_RESULT', requestId: 52 }),
      );
      directInspector.dispose();

      // Mode A bundle hygiene assertions on bootstrap.ts source
      const bootstrapSrc = readFileSync(resolve(__dirname, '../src/bootstrap.ts'), 'utf8');
      expect(bootstrapSrc).toContain('66,048 B');
      expect(bootstrapSrc).toContain('4,224 B');
      expect(bootstrapSrc).not.toMatch(/from\s+['"]three/);
      expect(bootstrapSrc).not.toMatch(/^\s*import\s+[^t].*['"]\.\/runtime-core['"]/m);
      expect(bootstrapSrc).not.toMatch(/^\s*import\s+[^t].*['"]\.\/inspector['"]/m);

      await handle.dispose();
    } finally {
      restoreEnv();
    }
  });

  it('steps synchronously inside active startLoop() rAF paused branch and supports Mode B manifestMeta, sendGameCommand, and callGameRpc', async () => {
    const sim = createMockSimWasm();
    const instantiateSpy = vi.spyOn(WebAssembly, 'instantiate') as unknown as {
      mockResolvedValue: (val: unknown) => void;
    };
    instantiateSpy.mockResolvedValue({
      instance: { exports: sim.exports },
      module: {},
    });

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const receivedCmds: Array<{ name: string; payload: unknown }> = [];
    const meta: WorkerManifestMeta = {
      actions: { fire: { keys: ['KeyF'], mouse: [0] } },
      world: { dim: 3, seed: 314, quality: 'low' },
    };

    const transport = new LocalBufferInputTransport();
    const audioTransport = new SabSpscAudioTransport();
    const core = new EngineRuntimeCore({
      canvas: makeStubOffscreenCanvas(),
      width: 640,
      height: 360,
      headless: true,
      simWasmBytesOverride: new Uint8Array([0, 97, 115, 109]),
      inputTransport: transport,
      audioTransport,
      hostMode: 'main-fallback',
      gameHost: {
        getManifestMeta: () => meta,
        enqueueCommand: (name, payload) => {
          receivedCmds.push({ name, payload });
        },
        handleRpc: async (name, payload) => ({ modeB: true, name, payload }),
      },
    });

    await core.init();
    core.startLoop();

    // Queue stepTicks while running -> deferred until next rAF tick fires inside paused branch
    let settled = false;
    const pendingStep = core.stepTicks(2).then((res) => {
      settled = true;
      return res;
    });
    expect(settled).toBe(false);
    expect(rafCallbacks.length).toBeGreaterThan(0);

    // Flush queued rAF frames synchronously
    const cb = rafCallbacks.shift()!;
    cb(16.67);
    const stepRes = await pendingStep;
    expect(stepRes.tickCount).toBe(2);
    expect(stepRes.metrics.simTickCount).toBe(2);
    await core.dispose();

    // Mode B bootstrapEngine wrapper check (forceModeB=true -> mainThreadCore)
    vi.spyOn(EngineRuntimeCore.prototype, 'init').mockResolvedValue('webgl2');
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);
    vi.spyOn(EngineRuntimeCore.prototype, 'getManifestMeta').mockReturnValue(meta);
    vi.spyOn(EngineRuntimeCore.prototype, 'enqueueGameCommand').mockImplementation((name, payload) => {
      receivedCmds.push({ name, payload });
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'handleGameRpc').mockImplementation(async (name, payload) => ({
      modeB: true,
      name,
      payload,
    }));

    const { canvas, uiMount } = mountCanvas('v050-mode-b');
    const onManifestMeta = vi.fn();
    const handle = await bootstrapEngine({
      canvas,
      uiMount,
      forceModeB: true,
      onManifestMeta,
      gameHost: {
        getManifestMeta: () => meta,
      },
    });
    expect(handle.hostMode).toBe('main-fallback');
    expect(handle.manifestMeta).toEqual(meta);
    expect(onManifestMeta).toHaveBeenCalledWith(meta);
    handle.sendGameCommand('modeBCmd', { level: 3 });
    expect(receivedCmds).toContainEqual({ name: 'modeBCmd', payload: { level: 3 } });
    await expect(handle.callGameRpc('modeBRpc', { ping: 1 })).resolves.toEqual({
      modeB: true,
      name: 'modeBRpc',
      payload: { ping: 1 },
    });
    await handle.dispose();
  });
});
