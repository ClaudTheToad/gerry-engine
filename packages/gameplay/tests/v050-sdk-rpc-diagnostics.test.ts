import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  GAME_CMD_CAPACITY,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BUFFER_BYTES,
  GAME_NONE_ENTITY,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_BUILTIN_PLAYER,
} from '@gerry-engine/abi';
import { KeybindRegistry } from '@gerry-engine/platform-input';
import type { EngineGameHostContext, SimWasmExports } from '@gerry-engine/runtime';
import {
  GerrySdkError,
  cmd,
  defineGame,
  shapes,
  suggestClosestKey,
  resolveStrictMode,
  type GerryDiagnostic,
} from '../src/index';
import { createHeadlessGame } from '../src/headless';
import { resolveManifestTables } from '../src/manifest';
import {
  GameCommandRingEncoder,
  writeWorldConfigAndTables,
} from '../src/commands';
import { createDiagnosticState } from '../src/diagnostics';
import { GameplayWorld } from '../src/world';
import { GameplayAudio } from '../src/audio';
import { GameplayAi } from '../src/ai';
import { GameplayCamera } from '../src/camera';
import { GameplayScene, validateSceneTopologicalEntities } from '../src/scene';
import { createGameplayHost } from '../src/host';
import { WasmMemoryViews } from '../src/views';

function makeMockSimContext(overrides?: Partial<EngineGameHostContext>): {
  sim: SimWasmExports;
  ctx: EngineGameHostContext;
  mem: WebAssembly.Memory;
} {
  const mem = new WebAssembly.Memory({ initial: 8 });
  const views = new WasmMemoryViews(mem);
  const cmdOff = 1024;
  const cfgOff = cmdOff + GAME_COMMAND_BUFFER_BYTES + 64;
  const tblOff = cfgOff + WORLD_CONFIG_BYTES + 64;
  const scratchOff = tblOff + 4096;
  const uiOff = scratchOff + 256;
  const renderHdrOff = uiOff + 512;
  const inputOff = renderHdrOff + 512;
  const eventOff = inputOff + 512;

  let nextAlloc = 1;
  let entityCap = 512;
  let stepCount = 0;

  const sim: SimWasmExports = {
    memory: mem,
    sim_init: () => {},
    sim_init_configured: () => {
      entityCap = Math.max(
        1,
        views.u32[(cfgOff + WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity) >>> 2] || 512,
      );
    },
    sim_input_ptr: () => inputOff,
    sim_input_state_ptr: () => inputOff + 128,
    sim_render_header_ptr: () => renderHdrOff,
    sim_audio_outbox_ptr: () => renderHdrOff + 1024,
    sim_audio_outbox_len: () => 0,
    sim_step_frame: () => 0,
    sim_step: () => 0,
    sim_step_ticks: (n) => {
      stepCount += n;
      return 0;
    },
    sim_set_camera_projection: () => {},
    sim_total_entity_count: () => Math.min(nextAlloc - 1, entityCap),
    sim_awake_body_count: () => 0,
    sim_tick_count: () => stepCount,
    sim_visible_instance_count: () => 0,
    sim_active_bucket_count: () => 0,
    sim_static_collider_ptr: () => 0,
    sim_static_collider_count: () => 0,
    sim_frame_arena_used_bytes: () => 0,
    sim_last_acoustic_rays_cast: () => 0,
    sim_cmd_ptr: () => cmdOff,
    sim_config_ptr: () => cfgOff,
    sim_build_tables_ptr: () => tblOff,
    sim_scratch_ptr: () => scratchOff,
    sim_ui_state_ptr: () => uiOff,
    sim_event_ptr: () => eventOff,
    sim_entity_alloc: () => {
      if (nextAlloc > entityCap) return GAME_NONE_ENTITY;
      const idx = nextAlloc++;
      return ((1 << 16) | idx) >>> 0;
    },
    sim_entity_alive: (id) => ((id >>> 0) !== GAME_NONE_ENTITY ? 1 : 0),
    sim_entity_pose: () => 0,
    sim_nav_are_connected: () => 1,
    sim_nav_sample: (_slot, _x, _z, outPtr) => {
      views.f32[outPtr >>> 2] = 0.6;
      views.f32[(outPtr >>> 2) + 1] = -0.8;
      return 0;
    },
  };

  const ctx: EngineGameHostContext = {
    sim,
    renderer: null,
    headless: true,
    inputTransport: {} as EngineGameHostContext['inputTransport'],
    audioTransport: null as unknown as EngineGameHostContext['audioTransport'],
    hostMode: 'main-fallback',
    abiVersion: 2,
    features: new Map(),
    dim: 3,
    quality: 'competitive-120hz',
    seed: 1,
    tour: false,
    ...overrides,
  };

  return { sim, ctx, mem };
}

describe('Gerry v0.5.0 WS-1: Manifest auto-IDs, dim2 ergonomics, Diagnostics GE_E001..E012, nav2d & RPC', () => {
  it('deterministically auto-assigns cohortBucket, meshId, materialId from sorted keys with animated contiguous tail', () => {
    const manifest = {
      shapes: {
        zeta: shapes.box(0.5, 0.5, 0.5),
        walker: shapes.capsule(0.4, 0.3, { animated: true }),
        alpha: shapes.box(0.25, 0.25, 0.25),
        drone: shapes.sphere(0.3, { animated: true }),
        explicitBox: shapes.box(1, 1, 1, { cohortBucket: 4, meshId: 10, materialId: 20 }),
      },
    };

    const resolved = resolveManifestTables(manifest);
    const byKey = new Map(resolved.shapeList.map((entry) => [entry.key, entry]));

    // Declaration-order ShapeIds stay intact
    expect(resolved.shapeIds.zeta).toBe(0);
    expect(resolved.shapeIds.walker).toBe(1);
    expect(resolved.shapeIds.alpha).toBe(2);
    expect(resolved.shapeIds.drone).toBe(3);
    expect(resolved.shapeIds.explicitBox).toBe(4);

    // Explicit IDs are preserved 100%
    expect(byKey.get('explicitBox')!.spec.cohortBucket).toBe(4);
    expect(byKey.get('explicitBox')!.spec.meshId).toBe(10);
    expect(byKey.get('explicitBox')!.spec.materialId).toBe(20);

    // Non-animated sorted: alpha -> zeta (skipping explicit bucket 4)
    expect(byKey.get('alpha')!.spec.cohortBucket).toBe(0);
    expect(byKey.get('zeta')!.spec.cohortBucket).toBe(1);

    // Animated sorted: drone, walker packed contiguously AFTER maxNonAnimBucket (4) -> 5, 6
    expect(byKey.get('drone')!.spec.cohortBucket).toBe(5);
    expect(byKey.get('walker')!.spec.cohortBucket).toBe(6);
    expect(resolved.animCohortFirst).toBe(5);
    expect(resolved.animCohortCount).toBe(2);

    // All assigned meshIds / materialIds are unique and avoid explicit 10 and 20
    const meshIds = resolved.shapeList.map((s) => s.spec.meshId);
    const matIds = resolved.shapeList.map((s) => s.spec.materialId);
    expect(new Set(meshIds).size).toBe(5);
    expect(new Set(matIds).size).toBe(5);
  });

  it('supports dim2 builders (shapes.box2d, shapes.circle) and world.preset2d = "topdown" defaults', () => {
    const manifest = {
      shapes: {
        box2: shapes.box2d(1.2, 0.4),
        disc: shapes.circle(0.5),
      },
      world: {
        dim: 2 as const,
        preset2d: 'topdown' as const,
      },
    };
    expect(manifest.shapes.box2.kind).toBe('box');
    expect(manifest.shapes.box2.dims).toEqual([1.2, 0.4, 0.5]);
    expect(manifest.shapes.disc.kind).toBe('sphere');
    expect(manifest.shapes.disc.dims).toEqual([0.5, 0.5, 0.5]);

    const mem = new WebAssembly.Memory({ initial: 2 });
    const views = new WasmMemoryViews(mem);
    const cfgOff = 64;
    const tblOff = cfgOff + WORLD_CONFIG_BYTES + 64;
    writeWorldConfigAndTables(views, cfgOff, tblOff, manifest, resolveManifestTables(manifest));

    const flags = views.u32[(cfgOff + WORLD_CONFIG_BYTE_OFFSETS.flags) >>> 2]!;
    expect(flags & WORLD_FLAG_BUILTIN_PLAYER).toBe(0);
    const gw = (cfgOff + WORLD_CONFIG_BYTE_OFFSETS.gravity) >>> 2;
    expect(views.f32[gw]).toBe(0);
    expect(views.f32[gw + 1]).toBe(0);
    expect(views.f32[gw + 2]).toBe(0);
  });

  it('computes accurate Levenshtein typo suggestions and ?strict=1 mode resolution', () => {
    expect(suggestClosestKey('crat', ['floor', 'crate', 'barrel'])).toBe('crate');
    expect(suggestClosestKey('sfx_frie', ['sfx_jump', 'sfx_fire', 'sfx_hit'])).toBe('sfx_fire');
    expect(suggestClosestKey('completely_unrelated_xyz', ['a', 'b'])).toBeNull();
    expect(resolveStrictMode('throw')).toBe('throw');
    expect(resolveStrictMode('warn')).toBe('warn');
    expect(resolveStrictMode(false)).toBe(false);
  });

  it('emits GE_E003 (mutation inside setup()), GE_E004 (addStaticBox outside setup()), and GE_E011 (bodyCapacity exhausted)', () => {
    const { ctx } = makeMockSimContext();
    const diags: GerryDiagnostic[] = [];
    const game = defineGame(
      {
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        world: { bodyCapacity: 1 },
      },
      (g) => {
        g.world.spawnBody({ shape: g.shapes.box, x: 0, y: 1, z: 0 });
        g.ai.nav2d.setGoal(4, 5);
        g.audio.play3d(g.audio.builtin.ping, 0, 0, 0);

        g.behavior('init', {
          start() {
            const first = g.world.spawnBody({ shape: g.shapes.box, x: 1, y: 1, z: 0 });
            expect(first >>> 0).not.toBe(GAME_NONE_ENTITY);
            // GE_E011 on 2nd spawn inside start() when bodyCapacity: 1
            const second = g.world.spawnBody({ shape: g.shapes.box, x: 2, y: 1, z: 0 });
            expect(second >>> 0).toBe(GAME_NONE_ENTITY);
          },
        });
      },
    );

    const warnHost = createGameplayHost(game, {
      strict: 'warn',
      onDiagnostic: (d) => diags.push(d),
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      warnHost.onBeforeInit?.(ctx);
      ctx.sim.sim_init_configured?.();
      warnHost.onInit?.(ctx);
    } finally {
      warnSpy.mockRestore();
    }

    const codes = diags.map((d) => d.code);
    expect(codes).toContain('GE_E003');
    expect(codes).toContain('GE_E010');
    expect(codes).toContain('GE_E011');

    // strict: 'throw' throws GerrySdkError on GE_E003
    const throwHost = createGameplayHost(
      defineGame({ shapes: { box: shapes.box(0.5, 0.5, 0.5) } }, (g) => {
        g.world.spawnBody({ shape: g.shapes.box, x: 0, y: 1, z: 0 });
      }),
      { strict: 'throw' },
    );
    expect(() => throwHost.onBeforeInit?.(ctx)).toThrow(GerrySdkError);

    // GE_E004: addStaticBox inside start()
    const badStaticHost = createGameplayHost(
      defineGame({ shapes: { box: shapes.box(0.5, 0.5, 0.5) } }, (g) => {
        g.behavior('bad', {
          start() {
            g.world.addStaticBox({ x: 0, y: -1, z: 0, hx: 5, hy: 1, hz: 5 });
          },
        });
      }),
      { strict: 'throw' },
    );
    badStaticHost.onBeforeInit?.(ctx);
    expect(() => badStaticHost.onInit?.(ctx)).toThrow(/GE_E004/);
  });

  it('emits GE_E005 once per epoch with opcode histogram on GameCommandRingEncoder overflow', () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const views = new WasmMemoryViews(mem);
    const enc = new GameCommandRingEncoder();
    const diags: GerryDiagnostic[] = [];
    enc.setDiagnosticState(createDiagnosticState('warn', (d) => diags.push(d)));
    enc.bind(views, 64);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      enc.beginFrame(7, 1 / 60);
      for (let i = 0; i < GAME_CMD_CAPACITY + 4; i++) {
        enc.encodeDespawn((i + 1) as never);
      }
      expect(diags.filter((d) => d.code === 'GE_E005')).toHaveLength(1);
      expect(diags[0]!.context?.capacity).toBe(GAME_CMD_CAPACITY);
      expect(diags[0]!.context?.opcodeHistogram).toMatchObject({ Despawn: GAME_CMD_CAPACITY });

      // Next epoch emits once more
      enc.beginFrame(8, 1 / 60);
      for (let i = 0; i < GAME_CMD_CAPACITY + 2; i++) {
        enc.encodeDespawn((i + 1) as never);
      }
      expect(diags.filter((d) => d.code === 'GE_E005')).toHaveLength(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('emits GE_E006 (unknown shape/prefab), GE_E007 (parent/cycle), GE_E008 (unknown sound) in GameplayScene with Levenshtein hints', async () => {
    const { ctx, sim } = makeMockSimContext();
    const mem = sim.memory;
    const views = new WasmMemoryViews(mem);
    const enc = new GameCommandRingEncoder();
    enc.bind(views, sim.sim_cmd_ptr!());

    const diags: GerryDiagnostic[] = [];
    const diagState = createDiagnosticState('warn', (d) => diags.push(d));
    const world = new GameplayWorld(enc, views, 64);
    world.setDiagnosticState(diagState);
    world.bindSim(sim);
    const audio = new GameplayAudio(enc, {} as never, 48_000, diagState);
    const camera = new GameplayCamera(enc, views);
    const ai = new GameplayAi(enc, views);
    const resolved = resolveManifestTables({
      shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
      sounds: { laser_shot: '/laser.ogg' },
    });

    const scene = new GameplayScene({
      encoder: enc,
      world,
      audio,
      camera,
      ai,
      shapeIds: resolved.shapeIds,
      shapeSpecs: new Map(resolved.shapeList.map((s) => [s.id as number, s.spec])),
      soundIds: resolved.soundIds,
      disposables: [],
      diagState,
    });
    scene.bindContext(ctx);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await scene.load({
        schema: 'gerry.scene/1',
        prefabs: { enemy_guard: { shape: 'crate' } },
        entities: [
          {
            id: 'e1',
            shape: 'crat',
            prefab: 'enmy_guard',
            emitter: 'lazer_shot',
          },
        ],
      });
    } finally {
      warnSpy.mockRestore();
    }

    const e006Shape = diags.find((d) => d.code === 'GE_E006' && d.context?.shape === 'crat');
    const e006Prefab = diags.find((d) => d.code === 'GE_E006' && d.context?.prefab === 'enmy_guard');
    const e008 = diags.find((d) => d.code === 'GE_E008');
    expect(e006Shape?.fix).toContain('crate');
    expect(e006Prefab?.fix).toContain('enemy_guard');
    expect(e008?.fix).toContain('laser_shot');

    expect(() =>
      validateSceneTopologicalEntities(
        [{ id: 'child', shape: 'crate', parent: 'mising_root' }],
        diagState,
      ),
    ).toThrow(/GE_E007/);
    expect(diags.some((d) => d.code === 'GE_E007')).toBe(true);
  });

  it('emits GE_E009 once per physical shape when BodyDesc.scale != 1 unless allowVisualScaleMismatch or sensor/light', () => {
    const mem = new WebAssembly.Memory({ initial: 2 });
    const views = new WasmMemoryViews(mem);
    const enc = new GameCommandRingEncoder();
    enc.bind(views, 64);

    const diags: GerryDiagnostic[] = [];
    const diagState = createDiagnosticState('warn', (d) => diags.push(d));
    const world = new GameplayWorld(enc, views, 64);
    world.setDiagnosticState(diagState);
    const manifest = {
      shapes: {
        solidBox: shapes.box(0.5, 0.5, 0.5),
        sensorBox: shapes.box(0.5, 0.5, 0.5, { sensor: true }),
        lightDot: shapes.light(),
      },
    };
    const resolved = resolveManifestTables(manifest);
    world.registerShapeSpecs(resolved.shapeList);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Triggers GE_E009 once for solidBox
      world.spawnBody({ shape: resolved.shapeIds.solidBox!, x: 0, y: 1, z: 0, scale: 2.0 });
      world.spawnBody({ shape: resolved.shapeIds.solidBox!, x: 2, y: 1, z: 0, scale: 3.0 });
      // Does NOT trigger when allowVisualScaleMismatch: true, sensor, or light
      world.spawnBody({
        shape: resolved.shapeIds.solidBox!,
        x: 4,
        y: 1,
        z: 0,
        scale: 1.5,
        allowVisualScaleMismatch: true,
      });
      world.spawnBody({ shape: resolved.shapeIds.sensorBox!, x: 6, y: 1, z: 0, scale: 2.0 });
      world.spawnBody({ shape: resolved.shapeIds.lightDot!, x: 8, y: 1, z: 0, scale: 2.0 });

      expect(diags.filter((d) => d.code === 'GE_E009')).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('wires typed g.commands.on + enqueueCommand (drained synchronously before behaviors) + handleRpc + structured-cloneable getManifestMeta()', async () => {
    const manifest = {
      actions: {
        shoot: { keys: ['Space'], mouse: ['left' as const], pad: ['RT' as const] },
      },
      shapes: {
        crate: shapes.box(0.5, 0.5, 0.5),
      },
      commands: {
        spawnBurst: cmd<{ count: number }>(),
        getCount: cmd<void, number>(),
      },
      world: {
        dim: 2 as const,
        preset2d: 'topdown' as const,
        seed: 777,
        quality: 'desktop' as const,
      },
    };

    let burstCount = 0;
    const seenOrder: string[] = [];
    const game = defineGame(manifest, (g) => {
      g.commands.on('spawnBurst', (payload) => {
        seenOrder.push(`cmd:${payload.count}`);
        burstCount += payload.count;
      });
      g.commands.on('getCount', () => burstCount);
      g.behavior('tick', {
        update() {
          seenOrder.push('update');
        },
      });
    });

    const host = createGameplayHost(game);
    const meta = host.getManifestMeta?.();
    expect(meta).toBeDefined();
    expect(structuredClone(meta)).toEqual({
      actions: {
        shoot: { keys: ['Space'], mouse: [0], pad: [7] },
      },
      world: {
        dim: 2,
        seed: 777,
        quality: 'desktop',
      },
    });

    const { ctx } = makeMockSimContext({ dim: 2, seed: 777 });
    host.onBeforeInit?.(ctx);
    host.onInit?.(ctx);

    host.enqueueCommand?.('spawnBurst', { count: 4 });
    host.onBeforeFrame?.(1 / 60, ctx);
    expect(seenOrder).toEqual(['cmd:4', 'update']);
    expect(await host.handleRpc?.('getCount', undefined)).toBe(4);
  });

  it('registers Mode A READY.manifestMeta.actions cleanly with strict opts.manifest precedence and GE_E001/GE_E002 diagnostics', async () => {
    // Test createGame via module-mocked bootstrapEngine on Mode A behavior
    vi.resetModules();
    let mockBootstrapResult: Record<string, unknown> = {};
    vi.doMock('@gerry-engine/runtime/bootstrap', () => ({
      parseEngineUrlFlags: () => ({
        forceModeB: false,
        quality: 'competitive-120hz',
        aiQuality: 'auto',
        seed: null,
        inspector: false,
        forceWebGL: false,
        forceSimd128: false,
        disablePostProcessing: false,
        disableHud: false,
        debug: null,
        navdebug: false,
        nav: false,
        debugDraw: false,
        debugMask: undefined,
      }),
      bootstrapEngine: async (opts: { onManifestMeta?: (m: unknown) => void }) => {
        if (mockBootstrapResult.manifestMeta) {
          opts.onManifestMeta?.(mockBootstrapResult.manifestMeta);
        }
        return mockBootstrapResult;
      },
    }));

    try {
      const { createGame } = await import('../src/client');
      const fakeDoc = {
        body: { appendChild: (el: unknown) => el },
        createElement: () => ({}),
      };
      const fakeCanvas = { ownerDocument: fakeDoc } as unknown as HTMLCanvasElement;

      // Case 1: Lazy worker sends manifestMeta.actions when opts.manifest is omitted
      const kb1 = new KeybindRegistry();
      const sentCmds: Array<[string, unknown]> = [];
      mockBootstrapResult = {
        hostMode: 'worker-sab',
        backend: 'webgpu',
        inputTransport: {},
        uiOverlay: {},
        touchControls: {},
        nav: {},
        ai: {},
        probe: {},
        keybinds: kb1,
        game: { readUiState: () => new Float32Array(16) },
        gamepadPoller: { triggerDualRumble: async () => true },
        webHidDualSense: { setAdaptiveTriggers: async () => true },
        manifestMeta: {
          actions: { workerAction: { keys: ['KeyF'] } },
          world: { dim: 2, seed: 42 },
        },
        sendGameCommand: (n: string, p: unknown) => sentCmds.push([n, p]),
        callGameRpc: async (n: string, p: unknown) => ({ ok: true, n, p }),
        dispose: async () => {},
      };

      const diags1: GerryDiagnostic[] = [];
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let handle1: Awaited<ReturnType<typeof createGame>>;
      try {
        handle1 = await createGame({
          canvas: fakeCanvas,
          game: async () => defineGame({}, () => {}),
          worker: () => ({}) as Worker,
          strict: 'warn',
          onDiagnostic: (d) => diags1.push(d),
        });
      } finally {
        warnSpy.mockRestore();
      }

      expect(kb1.getActionId('workerAction')).toBeGreaterThanOrEqual(22);
      expect(diags1.some((d) => d.code === 'GE_E002')).toBe(true); // lazy world dim/seed diverged!
      expect(diags1.some((d) => d.code === 'GE_E001')).toBe(false);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (handle1 as any).send('ping', { v: 1 });
      expect(sentCmds).toEqual([['ping', { v: 1 }]]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(await (handle1 as any).call('rpc', { x: 2 })).toEqual({
        ok: true,
        n: 'rpc',
        p: { x: 2 },
      });

      // Case 2: opts.manifest.actions takes strict precedence over READY.manifestMeta.actions
      const kb2 = new KeybindRegistry();
      mockBootstrapResult = {
        ...mockBootstrapResult,
        keybinds: kb2,
        manifestMeta: { actions: { workerOnly: { keys: ['KeyZ'] } } },
      };
      await createGame({
        canvas: fakeCanvas,
        manifest: { actions: { explicitAction: { keys: ['KeyG'] } } },
        game: async () => defineGame({}, () => {}),
        worker: () => ({}) as Worker,
        strict: 'warn',
      });
      expect(kb2.getActionId('explicitAction')).toBeGreaterThanOrEqual(22);
      expect(kb2.getActionId('workerOnly')).toBeUndefined();

      // Case 3: Neither opts.manifest.actions nor manifestMeta.actions in Mode A emits GE_E001
      mockBootstrapResult = {
        ...mockBootstrapResult,
        keybinds: new KeybindRegistry(),
        manifestMeta: undefined,
      };
      const diags3: GerryDiagnostic[] = [];
      let caughtErr: unknown;
      try {
        await createGame({
          canvas: fakeCanvas,
          game: async () => defineGame({}, () => {}),
          worker: () => ({}) as Worker,
          strict: 'throw',
          onDiagnostic: (d) => diags3.push(d),
        });
      } catch (err) {
        caughtErr = err;
      }
      expect(caughtErr).toMatchObject({ name: 'GerrySdkError', code: 'GE_E001' });
      expect(diags3[0]?.code).toBe('GE_E001');
    } finally {
      vi.doUnmock('@gerry-engine/runtime/bootstrap');
      vi.resetModules();
    }
  });

  it('implements zero-GC g.ai.nav2d mapping (x, y) cleanly', () => {
    const { sim } = makeMockSimContext();
    const views = new WasmMemoryViews(sim.memory);
    const enc = new GameCommandRingEncoder();
    enc.bind(views, sim.sim_cmd_ptr!());
    const ai = new GameplayAi(enc, views);
    ai.bindSim(sim);

    expect(ai.nav2d.configure(-10, -10, 0.5, 40, 40)).toBe(true);
    expect(ai.nav2d.setGoal(3, 4)).toBe(true);
    expect(ai.nav2d.areConnected(0, 0, 5, 5)).toBe(true);
    const sampleA = ai.nav2d.sample(0, 1, 2);
    const sampleB = ai.nav2d.sample(0, 1, 2);
    expect(sampleA).not.toBeNull();
    expect(sampleA?.dx).toBeCloseTo(0.6, 5);
    expect(sampleA?.dy).toBeCloseTo(-0.8, 5);
    expect(sampleA).toBe(sampleB); // Zero-GC reused scratch result
  });

  it('wraps unguarded window/document access inside defineGame() headless mode with GE_E012', async () => {
    const diags: GerryDiagnostic[] = [];
    const domGame = defineGame({ shapes: { b: shapes.box(0.5, 0.5, 0.5) } }, () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const _w = (window as any).innerWidth;
      void _w;
    });

    const here = path.dirname(fileURLToPath(import.meta.url));
    const rootDir = path.resolve(here, '../../..');
    await expect(
      createHeadlessGame({
        game: domGame,
        rootDir,
        strict: 'throw',
        onDiagnostic: (d) => diags.push(d),
      }),
    ).rejects.toMatchObject({ code: 'GE_E012' });
    expect(diags.some((d) => d.code === 'GE_E012')).toBe(true);
  });

  it('enforces Mode A bundle hygiene: client.ts has zero static imports of ./host, ./scene, ./assets, renderer-webgpu, or three', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const clientSrc = readFileSync(path.resolve(here, '../src/client.ts'), 'utf8');
    const staticImports = [...clientSrc.matchAll(/^\s*import\s+[^'"]+from\s+['"]([^'"]+)['"]/gm)].map(
      (m) => m[1],
    );
    for (const imp of staticImports) {
      expect(imp).not.toMatch(/^\.\/(?:host|scene|assets)(?:\.ts)?$/);
      expect(imp).not.toContain('renderer-webgpu');
      expect(imp).not.toBe('three');
    }
    // Dynamic import('./host') stays lazy inside Mode B fallback factory
    expect(clientSrc).toContain("import('./host')");
  });

  it('includes READY.manifestMeta and handles GAME_CMD / GAME_RPC_REQ / STEP_TICKS / INSPECT_SIM_QUERY / PROJECT_WORLD_AABB in worker.ts', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const workerSrc = readFileSync(path.resolve(here, '../src/worker.ts'), 'utf8');
    const sharedSessionSrc = readFileSync(
      path.resolve(here, '../../runtime/src/worker-session.ts'),
      'utf8',
    );
    expect(workerSrc).toContain('attachEngineWorkerSession');
    expect(sharedSessionSrc).toContain('manifestMeta');
    for (const msgType of [
      'GAME_CMD',
      'GAME_RPC_REQ',
      'GAME_RPC_RES',
      'STEP_TICKS',
      'STEP_TICKS_DONE',
      'INJECT_INPUT',
      'SET_CAMERA_POSE',
      'SET_OVERLAYS_VISIBLE',
      'INSPECT_SIM_QUERY',
      'INSPECT_SIM_RESULT',
      'PROJECT_WORLD_AABB',
      'PROJECT_WORLD_AABB_RESULT',
    ]) {
      expect(sharedSessionSrc).toContain(msgType);
    }
  });
});
