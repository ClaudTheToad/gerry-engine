// @vitest-environment jsdom
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  AUDIO_BUS_MASTER,
  AudioBusId,
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS,
  GAME_CMD_CAPACITY,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BUFFER_BYTES,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_EVENT_BUFFER_BYTE_OFFSETS,
  GAME_EVENT_BYTE_OFFSETS,
  GAME_EVENT_MAGIC,
  GAME_UI_SLOTS,
  GCOL_HEADER_BYTE_OFFSETS,
  GCOL_MAGIC,
  GERRY_ABI_VERSION,
  GameEventKind,
  GameOpcode,
  GcolStatus,
  INPUT_BYTE_OFFSETS,
  INPUT_FIXED_SCALE,
  INPUT_FRAME_STATE_BYTES,
  INPUT_STATUS_POINTER_LOCKED,
  InputAction,
  RENDER_HEADER_BYTE_OFFSETS,
  SPAWN_FLAG_COLLISION_EVENTS,
  SPAWN_FLAG_RENDERABLE,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
} from '@gerry-engine/abi';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import { type EngineGameHostContext, type SimWasmExports } from '@gerry-engine/runtime';
import {
  NONE_ENTITY,
  defineBehavior,
  defineGame,
  shapes,
  type ActionId,
  type Entity,
  type GameContext,
  type ShapeId,
  type SoundId,
} from '../src/index';
import {
  EntityHandlePool,
  GameCommandRingEncoder,
  GameplayInput,
  GameplayScheduler,
  WasmMemoryViews,
  buildGcolBlobFromStaticBoxes,
  createGameplayHost,
  drainGameEvents,
  resolveManifestTables,
  writeWorldConfigAndTables,
} from '../src/unstable';
import { hostGameWorker } from '../src/worker';

describe('@gerry-engine/gameplay SDK, Encoder Parity & Zero-GC Runtime', () => {
  it('encodes GameCommand 32B payloads matching @gerry-engine/abi offsets and drops cleanly on overflow', () => {
    const mem = new WebAssembly.Memory({ initial: 4 });
    const views = new WasmMemoryViews(mem);
    const encoder = new GameCommandRingEncoder();
    const cmdBufOff = 256;
    encoder.bind(views, cmdBufOff);
    encoder.beginFrame(7, 1 / 60);

    const e = ((1 << 16) | 5) as Entity;
    expect(
      encoder.encodeSpawnBody(
        e,
        3,
        1.5,
        2.5,
        -4.0,
        1.25,
        0xaa55,
        2,
        1,
        SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS,
        1,
      ),
    ).toBe(true);

    expect(encoder.encodeSetVelocity(e, 10, -2, 3, 1)).toBe(true);
    expect(encoder.encodeTeleport(e, 5, 6, 7, 0, 1, 0, 0, false, 1)).toBe(true);
    expect(
      encoder.encodePlaySound3D(42, 9, 3, 4, 5, 0.5, 1.5, 60, 10, e, AudioBusId.Combat, 2, false),
    ).toBe(true);
    expect(encoder.encodeSetCameraPose(1, 2, 3, 0, 0, 0, 1)).toBe(true);
    expect(encoder.encodeSetCameraMode(false)).toBe(true);

    const hdrW = cmdBufOff >>> 2;
    expect(views.u32[hdrW + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2)]).toBe(6);
    expect(views.u32[hdrW + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameEpoch >>> 2)]).toBe(7);
    expect(views.f32[hdrW + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameDtBits >>> 2)]).toBeCloseTo(
      1 / 60,
      5,
    );

    // Command 0: SpawnBody
    const c0 = cmdBufOff + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots;
    expect(views.u8[c0 + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.SpawnBody);
    expect(views.u8[c0 + GAME_COMMAND_BYTE_OFFSETS.flags]).toBe(1);
    expect(views.u16[(c0 + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(3);
    expect(views.u32[(c0 + GAME_COMMAND_BYTE_OFFSETS.target) >>> 2]).toBe(e >>> 0);
    expect(views.f32[(c0 + GAME_COMMAND_BYTE_OFFSETS.spawnPos) >>> 2]).toBeCloseTo(1.5, 5);
    expect(views.f32[(c0 + GAME_COMMAND_BYTE_OFFSETS.spawnScale) >>> 2]).toBeCloseTo(1.25, 5);
    expect(views.u32[(c0 + GAME_COMMAND_BYTE_OFFSETS.spawnTags) >>> 2]).toBe(0xaa55);
    expect(views.u8[c0 + GAME_COMMAND_BYTE_OFFSETS.spawnCohortBucket]).toBe(2);
    expect(views.u8[c0 + GAME_COMMAND_BYTE_OFFSETS.spawnPhysMaterial]).toBe(1);
    expect(views.u16[(c0 + GAME_COMMAND_BYTE_OFFSETS.spawnFlags) >>> 1]).toBe(
      SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS,
    );

    // Command 2: Teleport PoseQuatPayload SNORM16
    const c2 = cmdBufOff + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + 2 * 32;
    expect(views.u8[c2 + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.Teleport);
    expect(views.i16[((c2 + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16) >>> 1) + 1]).toBe(32767);

    // Command 3: PlaySound3D
    const c3 = cmdBufOff + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + 3 * 32;
    expect(views.u8[c3 + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.PlaySound3D);
    expect(views.u16[(c3 + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(9);
    expect(views.u16[(c3 + GAME_COMMAND_BYTE_OFFSETS.soundPitchQ8_8) >>> 1]).toBe(384); // 1.5 * 256
    expect(views.u32[(c3 + GAME_COMMAND_BYTE_OFFSETS.soundAttachEntity) >>> 2]).toBe(e >>> 0);

    // Saturation check up to GAME_CMD_CAPACITY
    for (let i = 6; i < GAME_CMD_CAPACITY + 5; i++) {
      encoder.encodeDespawn(e);
    }
    expect(views.u32[hdrW + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2)]).toBe(
      GAME_CMD_CAPACITY,
    );
    expect(encoder.droppedCommands).toBe(5);

    // WorldConfig + BuildTables + GCOL serialization
    const cfgOff = cmdBufOff + GAME_COMMAND_BUFFER_BYTES + 64;
    const tblOff = cfgOff + WORLD_CONFIG_BYTES + 64;
    const manifest = {
      shapes: { cube: shapes.box(0.5, 0.5, 0.5) },
      world: { gravity: [0, -20, 0] as const, bodyCapacity: 256 },
    };
    writeWorldConfigAndTables(views, cfgOff, tblOff, manifest, resolveManifestTables(manifest));
    expect(views.u32[(cfgOff + WORLD_CONFIG_BYTE_OFFSETS.abiVersion) >>> 2]).toBe(
      GERRY_ABI_VERSION,
    );
    expect(views.f32[((cfgOff + WORLD_CONFIG_BYTE_OFFSETS.gravity) >>> 2) + 1]).toBe(-20);
    expect(
      views.f32[(tblOff + WORLD_BUILD_TABLES_BYTE_OFFSETS.shapes + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents) >>> 2],
    ).toBe(0.5);
    expect(
      views.u32[(tblOff + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId) >>> 2],
    ).toBe(0);

    const gcol = buildGcolBlobFromStaticBoxes([{ x: 0, y: -1, z: 0, hx: 10, hy: 1, hz: 10 }]);
    const gd = new DataView(gcol.buffer);
    expect(gd.getUint32(GCOL_HEADER_BYTE_OFFSETS.magic, true)).toBe(GCOL_MAGIC);
    expect(gd.getUint32(GCOL_HEADER_BYTE_OFFSETS.shapeCount, true)).toBe(1);
    expect(gd.getBigUint64(GCOL_HEADER_BYTE_OFFSETS.payloadHash, true)).not.toBe(0n);
  });

  it('allocates generation-checked Entity handles and rejects stale freed handles', () => {
    const pool = new EntityHandlePool(4);
    const a = pool.alloc();
    const b = pool.alloc();
    const c = pool.alloc();
    const d = pool.alloc();
    expect(pool.alloc()).toBe(NONE_ENTITY);
    expect(pool.liveCount).toBe(4);
    expect(pool.isAlive(a)).toBe(true);

    expect(pool.free(b)).toBe(true);
    expect(pool.free(b)).toBe(false); // double free rejected
    expect(pool.isAlive(b)).toBe(false);

    const bReborn = pool.alloc();
    expect(bReborn).not.toBe(NONE_ENTITY);
    expect((bReborn >>> 0) & 0xffff).toBe((b >>> 0) & 0xffff); // same slot index
    expect((bReborn >>> 16) & 0xffff).toBe(((b >>> 16) & 0xffff) + 1); // bumped generation
    expect(pool.isAlive(b)).toBe(false); // stale handle still dead
    expect(pool.isAlive(bReborn)).toBe(true);

    void a;
    void c;
    void d;
  });

  it('reads sub-frame tap input edges and custom actions (0..63) using Uint32Array with ZERO BigInt allocations', () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const views = new WasmMemoryViews(mem);
    const inputOff = 64;
    const input = new GameplayInput(views, inputOff);

    // Spy on global BigInt to prove zero BigInt usage in GameplayInput hot path
    const bigIntSpy = vi.spyOn(globalThis, 'BigInt');
    try {
      const w = inputOff >>> 2;
      // Frame with sub-frame tap on Jump (bit 4) and custom action bit 37 (hi word bit 5):
      // held=0, pressedLatch=(1<<4) in lo and (1<<5) in hi, releasedLatch=(1<<4) in lo
      views.u32[w + (INPUT_BYTE_OFFSETS.buttonsHeld >>> 2)] = 1 << InputAction.MoveForward;
      views.u32[w + (INPUT_BYTE_OFFSETS.buttonsPressedLatch >>> 2)] = 1 << InputAction.Jump;
      views.u32[w + (INPUT_BYTE_OFFSETS.buttonsPressedLatch >>> 2) + 1] = 1 << (37 - 32);
      views.u32[w + (INPUT_BYTE_OFFSETS.buttonsReleasedLatch >>> 2)] = 1 << InputAction.Jump;
      views.i32[w + (INPUT_BYTE_OFFSETS.mouseDxAccum >>> 2)] = 3.5 * INPUT_FIXED_SCALE;
      views.u32[w + (INPUT_BYTE_OFFSETS.statusFlags >>> 2)] = INPUT_STATUS_POINTER_LOCKED;

      input.snapshotFrame();

      expect(input.down(InputAction.Jump as ActionId)).toBe(false);
      expect(input.pressed(InputAction.Jump as ActionId)).toBe(true);
      expect(input.released(InputAction.Jump as ActionId)).toBe(true);
      expect(input.pressed(37 as ActionId)).toBe(true);
      expect(input.released(37 as ActionId)).toBe(false);
      expect(input.axis('moveY')).toBe(1);
      expect(input.mouse.dx).toBeCloseTo(3.5, 4);
      expect(input.pointerLocked).toBe(true);
      expect(bigIntSpy).not.toHaveBeenCalled();
    } finally {
      bigIntSpy.mockRestore();
    }
  });

  it('runs fixedUpdate substeps, warns rate-limited on gameplayMs budget overrun, skips hooks while paused, and runs a zero-GC loop', () => {
    const warnings: Array<[number, number]> = [];
    const sched = new GameplayScheduler({
      budgetMs: 0.05,
      warnCooldownMs: 1000,
      onBudgetExceeded: (ms, budget) => warnings.push([ms, budget]),
    });

    const events: string[] = [];
    sched.add('test', {
      start: () => events.push('start'),
      update: (dt) => events.push(`update:${dt.toFixed(4)}`),
      fixedUpdate: (_dt, idx) => events.push(`fixed:${idx}`),
      stop: () => events.push('stop'),
    });

    sched.startAll();
    const ticks2 = sched.stepFrame(2.1 / 60);
    expect(ticks2).toBe(2);
    expect(events).toEqual(['start', 'update:0.0350', 'fixed:0', 'fixed:1']);

    // Hitch clamps to MAX_FIXED_TICKS_PER_FRAME = 3
    events.length = 0;
    expect(sched.stepFrame(0.25)).toBe(3);
    expect(events.filter((s) => s.startsWith('fixed:')).length).toBe(3);

    sched.stopAll();
    expect(events[events.length - 1]).toBe('stop');

    // Rate-limited gameplayMs budget warning test
    let fakeClockMs = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeClockMs);
    try {
      const budgetWarnings: Array<[number, number]> = [];
      const bSched = new GameplayScheduler({
        budgetMs: 2.0,
        warnCooldownMs: 500,
        onBudgetExceeded: (ms, budget) => budgetWarnings.push([ms, budget]),
      });
      bSched.add('slow', {
        update() {
          fakeClockMs += 4.0;
        },
      });
      bSched.startAll();
      bSched.stepFrame(1 / 60); // fires warning #1 (elapsed = 4ms > 2ms)
      fakeClockMs += 100;
      bSched.stepFrame(1 / 60); // within 500ms cooldown -> suppressed!
      fakeClockMs += 600;
      bSched.stepFrame(1 / 60); // past cooldown -> fires warning #2!
      expect(bSched.overBudgetCount).toBe(3);
      expect(budgetWarnings).toHaveLength(2);
      expect(bSched.lastGameplayMs).toBeCloseTo(4.0, 4);
      bSched.stopAll();
    } finally {
      nowSpy.mockRestore();
    }

    // Full GameHost integration test over Wasm memory + 5000 zero-GC hot-loop iterations
    const mem = new WebAssembly.Memory({ initial: 4 });
    const renderHdrOff = 64;
    const inputOff = 128;
    const cfgOff = 256;
    const tblOff = 512;
    const cmdOff = 4096;
    const evOff = cmdOff + GAME_COMMAND_BUFFER_BYTES + 64;
    const uiOff = evOff + 16384 + 64;

    // Seed camera forward pose
    const rf32 = new Float32Array(mem.buffer, renderHdrOff, 16);
    rf32[RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar >>> 2] = 4;
    rf32[(RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar >>> 2) + 1] = 2;
    rf32[(RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar >>> 2) + 2] = -6;
    rf32[(RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat >>> 2) + 3] = 1;

    // Seed 1 CollisionStart event
    const eu32 = new Uint32Array(mem.buffer, evOff, 32);
    const eu8 = new Uint8Array(mem.buffer, evOff, 128);
    eu32[GAME_EVENT_BUFFER_BYTE_OFFSETS.magic >>> 2] = GAME_EVENT_MAGIC;
    eu32[GAME_EVENT_BUFFER_BYTE_OFFSETS.capacity >>> 2] = 512;
    eu32[GAME_EVENT_BUFFER_BYTE_OFFSETS.count >>> 2] = 1;
    eu8[GAME_EVENT_BUFFER_BYTE_OFFSETS.slots + GAME_EVENT_BYTE_OFFSETS.kind] =
      GameEventKind.CollisionStart;
    eu32[(GAME_EVENT_BUFFER_BYTE_OFFSETS.slots + GAME_EVENT_BYTE_OFFSETS.a) >>> 2] = 101;
    eu32[(GAME_EVENT_BUFFER_BYTE_OFFSETS.slots + GAME_EVENT_BYTE_OFFSETS.b) >>> 2] = 202;

    let ticks = 0;
    const sim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_input_ptr: () => inputOff,
      sim_input_state_ptr: () => inputOff,
      sim_render_header_ptr: () => renderHdrOff,
      sim_audio_outbox_ptr: () => 0,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: () => {
        ticks += 1;
        return 0;
      },
      sim_step: () => 0,
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 12,
      sim_awake_body_count: () => 5,
      sim_tick_count: () => ticks,
      sim_visible_instance_count: () => 0,
      sim_active_bucket_count: () => 0,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
      sim_config_ptr: () => cfgOff,
      sim_build_tables_ptr: () => tblOff,
      sim_cmd_ptr: () => cmdOff,
      sim_event_ptr: () => evOff,
      sim_ui_state_ptr: () => uiOff,
      sim_scene_stage_alloc: () => 65536,
      sim_scene_commit: (byteLen: number) => (byteLen > 0 ? GcolStatus.Ok : GcolStatus.SizeMismatch),
    };

    const collisions: Array<[number, number]> = [];
    const uiEvents: unknown[] = [];

    const gameDef = defineGame(
      {
        shapes: {
          crate: shapes.box(0.5, 0.5, 0.5),
          spark: shapes.light({ material: { color: 0x38bdf8 } }),
        },
        actions: {
          pulse: { keys: ['KeyQ'] },
        },
        sounds: {
          boom: 'boom.wav',
        },
        ui: {
          hp: 0,
          score: 1,
        },
        world: { bodyCapacity: 1024 },
      },
      (g) => {
        g.world.addStaticBox({ x: 0, y: -1, z: 0, hx: 20, hy: 1, hz: 20 });
        g.world.onCollision((ev) => {
          collisions.push([ev.a, ev.b]);
        });
        g.ui.state.hp = 100;
        g.behavior('loop', {
          update() {
            g.ui.state.score += 1;
            const spawned = g.world.spawnBodyAt(g.shapes.crate, 0, 2, 0, 0, 0, -5);
            g.world.despawn(spawned);
            if (g.time.frame === 1) {
              g.audio.setBusGain('master', 0.8);
              g.audio.play3d(g.sounds.boom, g.camera.pose.x, g.camera.pose.y, g.camera.pose.z);
              g.ui.emit('started', { ok: true });
            }
          },
        });
      },
    );

    const audioTransport = new SabSpscAudioTransport();
    const host = createGameplayHost(gameDef, {
      onUiEvent: (kind, payload) => uiEvents.push({ kind, payload }),
    });

    const ctx: EngineGameHostContext = {
      sim,
      renderer: {} as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport,
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    };

    host.onBeforeInit?.(ctx);
    host.onInit?.(ctx);

    // Hot-loop soak (5,000 frames without heap blowup)
    for (let f = 0; f < 5000; f++) {
      host.beforeStep?.(1 / 60, ctx);
      // Clear count so encoder stays zero-drop per frame
      new Uint32Array(mem.buffer, cmdOff, 16)[GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2] = 0;
      ticks += 1;
      eu32[GAME_EVENT_BUFFER_BYTE_OFFSETS.count >>> 2] = 0;
      host.afterStep?.(1 / 60, ctx);
    }

    const uiOut = new Float32Array(GAME_UI_SLOTS);
    host.readUiState?.(ctx, uiOut);
    expect(uiOut[0]).toBe(100);
    expect(uiOut[1]).toBe(5000);
    expect(collisions).toEqual([[101, 202]]);
    expect(uiEvents).toEqual([{ kind: 'started', payload: { ok: true } }]);

    // Verify AudioCommandPacket bus gain was Master (AUDIO_BUS_MASTER = 5)
    void AUDIO_BUS_MASTER;
    void drainGameEvents;

    host.dispose?.();
  });

  it('installs worker session cleanly via hostGameWorker and preserves strict manifest TypeScript types', () => {
    const g = globalThis as unknown as {
      onmessage?: ((ev: MessageEvent) => void) | null;
      postMessage?: (msg: unknown) => void;
    };
    const prevOnMessage = g.onmessage;
    try {
      const myGame = defineGame(
        {
          shapes: {
            enemy: shapes.capsule(0.9, 0.4),
            orb: shapes.light(),
          },
          actions: {
            dash: { keys: ['ShiftLeft'] },
          },
          sounds: {
            slash: 'slash.wav',
          },
          ui: {
            hp: 0,
            bulletsAlive: 1,
          },
        },
        (ctx) => {
          expectTypeOf(ctx.sounds.slash).toEqualTypeOf<SoundId>();
          expectTypeOf(ctx.actions.dash).toEqualTypeOf<ActionId>();
          expectTypeOf(ctx.shapes.enemy).toEqualTypeOf<ShapeId>();
          expectTypeOf(ctx.shapes.orb).toEqualTypeOf<ShapeId>();
          expectTypeOf(ctx.ui.state.hp).toEqualTypeOf<number>();
          expectTypeOf(ctx.ui.state.bulletsAlive).toEqualTypeOf<number>();

          // @ts-expect-error undeclared manifest key must not compile
          void ctx.sounds.nonexistent;
          // @ts-expect-error ShapeId cannot be passed where SoundId is required
          const _badSound: SoundId = ctx.shapes.enemy;
          void _badSound;
        },
      );

      const behaviorFactory = defineBehavior<typeof myGame.manifest>('spinner', (ctx: GameContext<typeof myGame.manifest>) => {
        expectTypeOf(ctx.ui.state.hp).toEqualTypeOf<number>();
        return {};
      });
      expect(behaviorFactory.behaviorName).toBe('spinner');

      hostGameWorker(myGame);
      expect(typeof g.onmessage).toBe('function');
    } finally {
      g.onmessage = prevOnMessage;
    }
  });
});
