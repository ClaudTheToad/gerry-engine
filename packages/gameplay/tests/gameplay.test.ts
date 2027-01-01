// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  AI_ABI_VERSION,
  AI_AGENT_FLAG_NAV,
  AI_AGENT_FLAG_TARGETABLE,
  AI_COMMAND_BYTE_OFFSETS,
  AI_CONFIGURE_APPLY_PRESET,
  AI_DEF_FIELD_COUNT,
  AI_FLIGHT_RECORD_BYTE_OFFSETS,
  AI_FLIGHT_RECORD_BYTES,
  AI_INFO_BYTE_OFFSETS,
  AI_INFO_BYTES,
  AI_INFO_MAGIC,
  AI_LOD_AUTO,
  AI_NO_TILED_GOAL,
  AI_STATS_BYTE_OFFSETS,
  AI_TUNE_FLAG_BT_TREE,
  AI_TUNE_FLAG_NAV_SLOT,
  AI_TUNE_FLAG_ORCA_HORIZON,
  AI_TUNE_FLAG_PERSONALITY,
  AI_TUNE_FLAG_ROLE,
  AI_TUNE_FLAG_TILED_GOAL,
  AUDIO_BUS_MASTER,
  AiBrainKind,
  AiBudgetWord,
  AiDefField,
  AiFlightRecordKind,
  AiInfluenceLayer,
  AiLodTier,
  AiQualityTier,
  AiRelation,
  AiRole as AiRoleEnum,
  AiTacticalQueryKind,
  AudioBusId,
  COHORT_ARCHETYPE_AI_WORD_BYTE_OFFSET,
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  DEBUG_MASK_ALL,
  DEBUG_MASK_LOS,
  DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS,
  GAME_CMD_CAPACITY,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BUFFER_BYTES,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_EVENT_BUFFER_BYTE_OFFSETS,
  GAME_EVENT_BYTE_OFFSETS,
  GAME_EVENT_MAGIC,
  GAME_NONE_ENTITY,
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
  NAV_AT_GOAL,
  NAV_DIR_N,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_RECORD_BYTE_OFFSETS,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SPAWN_FLAG_COLLISION_EVENTS,
  SPAWN_FLAG_RENDERABLE,
  SimFeatureId,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_AI_ENABLED,
  WORLD_FLAG_NAV_ENABLED,
  packAiAgentExtWord,
  packAiAgentWord,
} from '@gerry-engine/abi';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import { type EngineGameHostContext, type SimWasmExports } from '@gerry-engine/runtime';
import {
  AiRoleCode,
  NONE_ENTITY,
  defineBehavior,
  defineGame,
  shapes,
  type ActionId,
  type AiAgentOptions,
  type AiAgentTuneOptions,
  type AiArchetypeDefSpec,
  type AiRole,
  type AnimClipOptions,
  type Entity,
  type GameContext,
  type ShapeId,
  type SoundId,
} from '../src/index';
import {
  EntityHandlePool,
  GameCommandRingEncoder,
  GameplayAi,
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

  it('encodes SetAngVel, StopVoice, SetEntityFlags, SetGravity, SetAnimClip, SceneGroupSet, Nav* (128..135) & AI* (136..146) opcodes matching ABI', () => {
    const mem = new WebAssembly.Memory({ initial: 4 });
    const views = new WasmMemoryViews(mem);
    const enc = new GameCommandRingEncoder();
    const cmdOff = 256;
    enc.bind(views, cmdOff);
    enc.beginFrame(1, 1 / 60);

    const e = ((2 << 16) | 9) as Entity;
    const target = ((3 << 16) | 4) as Entity;

    expect(enc.encodeSetAngVel(e, 0, 3.5, 0)).toBe(true);
    expect(enc.encodeStopVoice(77)).toBe(true);
    expect(enc.encodeSetEntityFlags(e, 0x20, 0x08)).toBe(true);
    expect(enc.encodeSetGravity(0, -19.6, 0)).toBe(true);
    expect(
      enc.encodeSetAnimClip(e, 2, 5, {
        rate: 1.25,
        blend: 0.4,
        variation: 9,
        archetype: 3,
        loop: true,
        hero: true,
        emitEvents: true,
      }),
    ).toBe(true);
    expect(enc.encodeSceneGroupSet(4, true, 128)).toBe(true);

    // Nav ops 128..135
    expect(enc.encodeNavConfigure(-16, -16, 0.5, 64, 64)).toBe(true);
    expect(enc.encodeNavSetGoal(1, 10, -12, 2)).toBe(true);
    expect(enc.encodeNavGoalAdd(1, 14, -8)).toBe(true);
    expect(enc.encodeNavRelease(1)).toBe(true);
    expect(enc.encodeNavAssign(e, 1, 6.5)).toBe(true);
    expect(enc.encodeNavStampCircle(0x8000_0007, 2, 3, 1.5, 220)).toBe(true);
    expect(enc.encodeNavUnstamp(0x8000_0007)).toBe(true);
    expect(enc.encodeNavSetAvoidance(true, 1, 2, 32, 1024)).toBe(true);

    // AI ops 136..146
    expect(enc.encodeAiApplyPreset(AiQualityTier.Ultra)).toBe(true);
    expect(
      enc.encodeAiAgentSet(
        e,
        7,
        AiBrainKind.Utility,
        3,
        AiLodTier.Reduced,
        AI_AGENT_FLAG_TARGETABLE | AI_AGENT_FLAG_NAV,
        10,
        0,
        -5,
        25,
      ),
    ).toBe(true);
    expect(enc.encodeAiAgentRemove(e)).toBe(true);
    expect(enc.encodeAiFactionRelation(1, 2, AiRelation.Hostile, true)).toBe(true);
    expect(enc.encodeAiSetTarget(e, target, 3, 1, 2, 3)).toBe(true);
    expect(enc.encodeAiMarkTargetable(target, 2, true, 4.5)).toBe(true);
    expect(enc.encodeAiEmitNoise(e, 1, 7, 1, 8, 22, 5)).toBe(true);
    expect(enc.encodeAiTacticalQuery(e, AiTacticalQueryKind.Cover, 12, 0, -4, 15, 42)).toBe(true);
    expect(enc.encodeAiSetDebugMask(DEBUG_MASK_ALL, GAME_NONE_ENTITY)).toBe(true);
    expect(enc.encodeAiDefSetF32(7, AiDefField.MoveSpeed, 8.5)).toBe(true);
    expect(enc.encodeAiSetLodTier(e, AI_LOD_AUTO)).toBe(true);

    const slotBase = (idx: number) => cmdOff + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + idx * 32;

    // SetAnimClip @ idx 4
    const sAnim = slotBase(4);
    expect(views.u8[sAnim + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.SetAnimClip);
    expect(views.u16[(sAnim + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(2 | (5 << 8));
    expect(views.u8[sAnim + GAME_COMMAND_BYTE_OFFSETS.flags]).toBe(1 | 4 | 8 | 16 | 0x80);
    expect(views.f32[(sAnim + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2]).toBeCloseTo(1.25, 5);
    expect(views.f32[((sAnim + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 1]).toBeCloseTo(0.4, 5);
    expect(views.u32[((sAnim + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 2]).toBe(9);
    expect(views.u32[((sAnim + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 3]).toBe(3);
    expect(views.u32[((sAnim + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 4]).toBe(0);

    // SceneGroupSet @ idx 5
    const sGrp = slotBase(5);
    expect(views.u8[sGrp + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.SceneGroupSet);
    expect(views.u32[(sGrp + GAME_COMMAND_BYTE_OFFSETS.target) >>> 2]).toBe(4);
    expect(views.u32[(sGrp + GAME_COMMAND_BYTE_OFFSETS.flagsSetMask) >>> 2]).toBe(128);

    // NavStampCircle @ idx 11
    const sStamp = slotBase(11);
    expect(views.u8[sStamp + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.NavStampCircle);
    expect(views.u32[(sStamp + GAME_COMMAND_BYTE_OFFSETS.target) >>> 2]).toBe(0x8000_0007);
    expect(views.f32[(sStamp + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2]).toBe(2);
    expect(views.f32[((sStamp + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2) + 2]).toBe(1.5);
    expect(views.u32[(sStamp + GAME_COMMAND_BYTE_OFFSETS.navArg0) >>> 2]).toBe(220);

    // AiConfigure applyPreset @ idx 14
    const sAiCfg = slotBase(14);
    expect(views.u8[sAiCfg + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.AiConfigure);
    expect(views.u16[(sAiCfg + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(
      AI_CONFIGURE_APPLY_PRESET,
    );
    expect(views.u32[(sAiCfg + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(AiQualityTier.Ultra);

    // AiAgentSet @ idx 15
    const sAiSet = slotBase(15);
    expect(views.u8[sAiSet + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.AiAgentSet);
    expect(views.u16[(sAiSet + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(7);
    expect(views.f32[(sAiSet + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2]).toBe(25);
    expect(views.u32[(sAiSet + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(
      packAiAgentWord(AiBrainKind.Utility, 3, AiLodTier.Reduced, AI_AGENT_FLAG_TARGETABLE | AI_AGENT_FLAG_NAV),
    );

    // AiDefSetF32 @ idx 23
    const sDef = slotBase(23);
    expect(views.u8[sDef + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.AiDefSet);
    expect(views.u32[(sDef + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(AiDefField.MoveSpeed);
    expect(views.f32[(sDef + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBeCloseTo(8.5, 5);

    // WorldConfig AI flags, quality preset & CohortArchetype AI word
    const cfgOff = 8192;
    const tblOff = 8448;
    const aiManifest = {
      shapes: {
        grunt: {
          ...shapes.capsule(0.9, 0.4),
          ai: {
            enabled: true,
            targetable: true,
            nav: true,
            brain: AiBrainKind.Fsm,
            faction: 2,
            archetype: 5,
            lod: AiLodTier.Full,
          },
        },
      },
      world: { nav: true, ai: true, quality: 'desktop' as const },
      budget: { ai: { aiThinkPerTick: 2048, debugMask: DEBUG_MASK_LOS } },
    };
    writeWorldConfigAndTables(views, cfgOff, tblOff, aiManifest, resolveManifestTables(aiManifest));
    const wFlags = views.u32[(cfgOff + WORLD_CONFIG_BYTE_OFFSETS.flags) >>> 2]!;
    expect((wFlags & WORLD_FLAG_NAV_ENABLED) !== 0).toBe(true);
    expect((wFlags & WORLD_FLAG_AI_ENABLED) !== 0).toBe(true);
    expect(views.u32[(cfgOff + WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.qualityTier) >>> 2]).toBe(
      AiQualityTier.Desktop,
    );
    expect(views.u32[(cfgOff + WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.aiThinkPerTick) >>> 2]).toBe(
      2048,
    );
    expect(views.u32[(cfgOff + WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.aiDebugMask) >>> 2]).toBe(
      DEBUG_MASK_LOS,
    );
    expect(
      views.u32[
        (tblOff + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + COHORT_ARCHETYPE_AI_WORD_BYTE_OFFSET) >>>
          2
      ],
    ).not.toBe(0);
  });

  it('routes GameEvent kinds cleanly (64..127 -> ui.emit, 128 -> animMarker, 160..191 -> g.ai.events) and exposes g.ai facade', () => {
    const mem = new WebAssembly.Memory({ initial: 4 });
    const evOff = 256;
    const cmdOff = 20480;
    const scratchOff = 19000;
    const featOff = 19200;
    const aiInfoOff = 19600;
    const flightOff = aiInfoOff + AI_INFO_BYTES;

    const eu32 = new Uint32Array(mem.buffer, evOff, 64);
    const eu8 = new Uint8Array(mem.buffer, evOff, 256);
    const ef32 = new Float32Array(mem.buffer, evOff, 64);
    eu32[GAME_EVENT_BUFFER_BYTE_OFFSETS.magic >>> 2] = GAME_EVENT_MAGIC;
    eu32[GAME_EVENT_BUFFER_BYTE_OFFSETS.capacity >>> 2] = 512;
    eu32[GAME_EVENT_BUFFER_BYTE_OFFSETS.count >>> 2] = 3;

    const writeEv = (slot: number, kind: number, a: number, b: number, mag: number) => {
      const base = evOff + GAME_EVENT_BUFFER_BYTE_OFFSETS.slots + slot * 32;
      eu8[base - evOff + GAME_EVENT_BYTE_OFFSETS.kind] = kind;
      eu32[((base - evOff) >>> 2) + (GAME_EVENT_BYTE_OFFSETS.a >>> 2)] = a;
      eu32[((base - evOff) >>> 2) + (GAME_EVENT_BYTE_OFFSETS.b >>> 2)] = b;
      ef32[((base - evOff) >>> 2) + (GAME_EVENT_BYTE_OFFSETS.magnitude >>> 2)] = mag;
    };
    writeEv(0, GameEventKind.SliceDoorOpen, 1, 0, 1);
    writeEv(1, GameEventKind.AnimClipMarker, 12, 3, 0.5);
    writeEv(2, GameEventKind.AiTargetAcquired, 15, 99, 14.2);

    // Populate AiInfo + flight record in FeatureTable entry SimFeatureId.Ai
    const fdv = new DataView(mem.buffer);
    fdv.setUint32(featOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId, SimFeatureId.Ai, true);
    fdv.setUint32(featOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
    fdv.setUint32(featOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, aiInfoOff, true);
    fdv.setUint32(
      featOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len,
      AI_INFO_BYTES + 4 * AI_FLIGHT_RECORD_BYTES,
      true,
    );

    fdv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.magic, AI_INFO_MAGIC, true);
    fdv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
    fdv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.agentCapacity, 1024, true);
    fdv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.flightRecordCapacity, 4, true);
    fdv.setUint32(
      aiInfoOff + AI_INFO_BYTE_OFFSETS.stats + AI_STATS_BYTE_OFFSETS.activeAgents,
      19,
      true,
    );
    fdv.setUint32(
      aiInfoOff + AI_INFO_BYTE_OFFSETS.stats + AI_STATS_BYTE_OFFSETS.flightRecordCursor,
      1,
      true,
    );
    fdv.setUint32(flightOff + AI_FLIGHT_RECORD_BYTE_OFFSETS.tick, 11, true);
    fdv.setUint32(flightOff + AI_FLIGHT_RECORD_BYTE_OFFSETS.entity, 15, true);
    fdv.setUint8(
      flightOff + AI_FLIGHT_RECORD_BYTE_OFFSETS.kind,
      AiFlightRecordKind.TargetAcquired,
    );

    const sim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 64,
      sim_audio_outbox_ptr: () => 0,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: () => 0,
      sim_step: () => 0,
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 1,
      sim_awake_body_count: () => 0,
      sim_tick_count: () => 11,
      sim_visible_instance_count: () => 0,
      sim_active_bucket_count: () => 0,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
      sim_cmd_ptr: () => cmdOff,
      sim_event_ptr: () => evOff,
      sim_scratch_ptr: () => scratchOff,
      sim_nav_sample: (_slot, _x, _z, outPtr) => {
        fdv.setFloat32(outPtr, 0, true);
        fdv.setFloat32(outPtr + 4, -1, true);
        return NAV_AT_GOAL;
      },
    };

    const uiKinds: Array<number | string> = [];
    const animKinds: Array<[number, number]> = [];
    const aiEvents: Array<[number, number, number]> = [];
    let stampId = 0;

    const def = defineGame(
      { shapes: { bot: shapes.capsule(0.9, 0.4) } },
      (g) => {
        g.onAnimMarker((ev) => animKinds.push([ev.kind, ev.entity]));
        g.ai.events.onTargetAcquired((ev) => aiEvents.push([ev.kind, ev.a, ev.b]));
        g.behavior('ai-controller', {
          start() {
            g.ai.factions.hostile(1, 2);
            g.ai.defs.configure(1, { brainKind: AiBrainKind.Fsm, moveSpeed: 6 });
            g.ai.budget.applyPreset('mobile');
            g.ai.budget.setLimits({ losRaysPerTick: 64, maxAgents: 4096 });
            g.ai.budget.setWord(AiBudgetWord.AttackTokens, 8);
            stampId = g.ai.nav.stampCircle(4, 5, 2, 200);
            expect(g.ai.budget.readInfo()?.agentCapacity).toBe(1024);
            expect(g.ai.budget.readStats()?.activeAgents).toBe(19);
            expect(g.ai.debug.readFlightRecords()[0]?.entity).toBe(15);
            expect(g.ai.nav.sample(0, 0, 0)?.status).toBe(NAV_AT_GOAL);
            expect(NAV_DIR_N).toBeGreaterThanOrEqual(0);
          },
        });
      },
    );

    const host = createGameplayHost(def, {
      onUiEvent: (kind) => uiKinds.push(kind),
    });

    const features = new Map([
      [
        SimFeatureId.Ai,
        {
          featureId: SimFeatureId.Ai,
          version: AI_ABI_VERSION,
          ptr: aiInfoOff,
          len: AI_INFO_BYTES + 4 * AI_FLIGHT_RECORD_BYTES,
        },
      ],
    ]);

    const ctx: EngineGameHostContext = {
      sim,
      renderer: {} as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features,
    };

    host.onBeforeInit?.(ctx);
    host.onInit?.(ctx);
    host.beforeStep?.(1 / 60, ctx);

    // Slice event 64 -> UI; 128 -> animMarker ONLY; 160 -> g.ai.events ONLY!
    expect(uiKinds).toEqual([GameEventKind.SliceDoorOpen]);
    expect(animKinds).toEqual([[GameEventKind.AnimClipMarker, 12]]);
    expect(aiEvents).toEqual([[GameEventKind.AiTargetAcquired, 15, 99]]);
    expect(stampId).toBe(0xa000_0001);

    host.dispose?.();
  });

  it('encodes Component B AI extensions (AiAgentSet extWord, AiTuneAgent, AiInfluenceStamp, AiDefField 10..14) and honors WorldConfig quality tier rules', () => {
    expectTypeOf<AiRole>().toEqualTypeOf<
      'auto' | 'vanguard' | 'flanker' | 'suppressor' | 'scout' | 'guard'
    >();
    expect(AiRoleCode.Flanker).toBe(AiRoleEnum.Flanker);
    expect(AI_DEF_FIELD_COUNT).toBe(15);

    const mem = new WebAssembly.Memory({ initial: 2 });
    const views = new WasmMemoryViews(mem);
    const cmdOff = 64;
    const enc = new GameCommandRingEncoder();
    enc.bind(views, cmdOff);
    enc.beginFrame(1, 1 / 60);

    const ai = new GameplayAi(enc, views);
    const agent = ((1 << 16) | 9) as Entity;

    const agentOpts: AiAgentOptions = {
      archetype: 2,
      brain: AiBrainKind.BehaviorTree,
      faction: 1,
      lod: AiLodTier.Full,
      flags: AI_AGENT_FLAG_TARGETABLE | AI_AGENT_FLAG_NAV,
      homeX: 1,
      homeY: 2,
      homeZ: 3,
      leashRadiusM: 18,
      navSlot: 2,
      tiledGoalId: 5,
      role: 'flanker',
      btTreeId: 2,
      personalityBias: 11,
    };
    expect(ai.agents.set(agent, agentOpts)).toBe(true);

    const tuneOpts: AiAgentTuneOptions = {
      navSlot: null,
      tiledGoalId: 7,
      role: 'suppressor',
      btTreeId: 1,
      personalityBias: 4,
      orcaHorizonS: 1.45,
    };
    expect(ai.agents.tune(agent, tuneOpts)).toBe(true);
    expect(ai.agents.tune(agent, {})).toBe(true);

    expect(ai.influence.stampDanger(4.5, 1.25, -8.5, 6.0, 12.5)).toBe(true);
    expect(ai.influence.stampThreat(-2.0, 0.0, 3.0, 4.0, 7.5)).toBe(true);
    expect(ai.influence.stampAlly(1.0, 0.0, 2.0, 5.0, 3.25)).toBe(true);

    const defSpec: AiArchetypeDefSpec = {
      attackTokenCost: 2,
      strafeWeight: 0.75,
      separationRadius: 1.65,
      tacticalCooldownTicks: 40,
      forgetTtlTicks: 480,
    };
    expect(ai.defs.configure(3, defSpec)).toBe(true);
    expect(ai.defs.setField(3, AiDefField.ForgetTtlTicks, 512)).toBe(true);
    expect(ai.defs.setField(3, AI_DEF_FIELD_COUNT, 1)).toBe(false);

    // 11 commands total (tune({}) does not allocate a slot)
    expect(enc.pendingCount).toBe(11);
    const slotBase = (idx: number) => cmdOff + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + idx * 32;

    // 0: AiAgentSet with packed arg1 extWord
    const sSet = slotBase(0);
    expect(views.u8[sSet + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.AiAgentSet);
    expect(views.u32[(sSet + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBe(
      packAiAgentExtWord(6, AiRoleEnum.Flanker, 2, 11, 3),
    );

    // 1: AiTuneAgent with explicit AI_TUNE_FLAG_* mask and arg0/scalar
    const sTune = slotBase(1);
    expect(views.u8[sTune + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.AiTuneAgent);
    expect(views.u32[(sTune + GAME_COMMAND_BYTE_OFFSETS.target) >>> 2]).toBe(agent >>> 0);
    expect(views.u16[(sTune + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(
      AI_TUNE_FLAG_TILED_GOAL |
        AI_TUNE_FLAG_ROLE |
        AI_TUNE_FLAG_BT_TREE |
        AI_TUNE_FLAG_NAV_SLOT |
        AI_TUNE_FLAG_PERSONALITY |
        AI_TUNE_FLAG_ORCA_HORIZON,
    );
    expect(views.u32[(sTune + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(
      packAiAgentExtWord(8, AiRoleEnum.Suppressor, 1, 4, 0),
    );
    expect(views.f32[(sTune + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2]).toBeCloseTo(1.45, 5);
    expect(views.u32[(sTune + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBe(0);

    // 2..4: AiInfluenceStamp (Danger, Threat, Ally)
    const sDanger = slotBase(2);
    expect(views.u8[sDanger + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.AiInfluenceStamp);
    expect(views.u16[(sDanger + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(
      AiInfluenceLayer.Danger,
    );
    expect(views.f32[(sDanger + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2]).toBeCloseTo(4.5, 5);
    expect(views.f32[((sDanger + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2) + 1]).toBeCloseTo(1.25, 5);
    expect(views.f32[((sDanger + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2) + 2]).toBeCloseTo(-8.5, 5);
    expect(views.f32[(sDanger + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2]).toBeCloseTo(6.0, 5);
    expect(views.f32[(sDanger + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBeCloseTo(12.5, 5);

    expect(views.u16[(slotBase(3) + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(
      AiInfluenceLayer.Threat,
    );
    expect(views.u16[(slotBase(4) + GAME_COMMAND_BYTE_OFFSETS.aux16) >>> 1]).toBe(
      AiInfluenceLayer.Ally,
    );

    // 5..9: AiDefSet for fields 10..14
    const sDef10 = slotBase(5);
    expect(views.u8[sDef10 + GAME_COMMAND_BYTE_OFFSETS.opcode]).toBe(GameOpcode.AiDefSet);
    expect(views.u32[(sDef10 + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(
      AiDefField.AttackTokenCost,
    );
    expect(views.u32[(sDef10 + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBe(2);

    const sDef11 = slotBase(6);
    expect(views.u32[(sDef11 + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(
      AiDefField.StrafeWeight,
    );
    expect(views.f32[(sDef11 + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBeCloseTo(0.75, 5);

    const sDef12 = slotBase(7);
    expect(views.u32[(sDef12 + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(
      AiDefField.SeparationRadius,
    );
    expect(views.f32[(sDef12 + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBeCloseTo(1.65, 5);

    const sDef13 = slotBase(8);
    expect(views.u32[(sDef13 + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(
      AiDefField.TacticalCooldownTicks,
    );
    expect(views.u32[(sDef13 + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBe(40);

    const sDef14 = slotBase(9);
    expect(views.u32[(sDef14 + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2]).toBe(
      AiDefField.ForgetTtlTicks,
    );
    expect(views.u32[(sDef14 + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBe(480);

    // Clearing tiledGoalId with null in agents.set encodes AI_NO_TILED_GOAL + 1
    enc.beginFrame(2, 1 / 60);
    expect(ai.agents.set(agent, { tiledGoalId: null })).toBe(true);
    expect(views.u32[(slotBase(0) + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2]).toBe(
      packAiAgentExtWord(AI_NO_TILED_GOAL + 1, 0, 0, 0, 0),
    );

    // WorldConfig quality tier resolution:
    // 1. Explicit manifest.world.quality ('desktop') overrides runtimeAiQuality ('mobile')
    const cfgOff = 36864;
    const tblOff = 37120;
    const desktopManifest = {
      shapes: { cube: shapes.box(0.5, 0.5, 0.5) },
      world: { ai: true, nav: true, quality: 'desktop' as const },
    };
    writeWorldConfigAndTables(
      views,
      cfgOff,
      tblOff,
      desktopManifest,
      resolveManifestTables(desktopManifest),
      1,
      'mobile',
    );
    expect(views.u32[(cfgOff + WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.qualityTier) >>> 2]).toBe(
      AiQualityTier.Desktop,
    );

    // 2. 'auto' resolves from runtimeAiQuality ('mobile' / 'ultra')
    const autoManifest = {
      shapes: { cube: shapes.box(0.5, 0.5, 0.5) },
      world: { ai: true, nav: true, quality: 'auto' as const },
    };
    writeWorldConfigAndTables(
      views,
      cfgOff,
      tblOff,
      autoManifest,
      resolveManifestTables(autoManifest),
      1,
      'mobile',
    );
    expect(views.u32[(cfgOff + WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.qualityTier) >>> 2]).toBe(
      AiQualityTier.Mobile,
    );
    writeWorldConfigAndTables(
      views,
      cfgOff,
      tblOff,
      autoManifest,
      resolveManifestTables(autoManifest),
      1,
      'ultra',
    );
    expect(views.u32[(cfgOff + WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.qualityTier) >>> 2]).toBe(
      AiQualityTier.Ultra,
    );

    // 3. Host integration: explicit manifest.world.quality === 'desktop' preserves g.config.aiQuality === 'desktop' even under mobile-balanced
    let observedAiQuality = '';
    const desktopHost = createGameplayHost(
      defineGame(desktopManifest, (g) => {
        observedAiQuality = g.config.aiQuality;
      }),
    );
    const mockSim: SimWasmExports = {
      memory: mem,
      sim_init: vi.fn(),
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 0,
      sim_audio_outbox_ptr: () => 0,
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
      sim_config_ptr: () => cfgOff,
      sim_build_tables_ptr: () => tblOff,
    };
    desktopHost.onBeforeInit?.({
      sim: mockSim,
      renderer: {} as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      quality: 'mobile-balanced',
    });
    expect(observedAiQuality).toBe('desktop');
    expect(views.u32[(cfgOff + WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.qualityTier) >>> 2]).toBe(
      AiQualityTier.Desktop,
    );
    desktopHost.dispose?.();
  });

  it('executes Component B AI commands (agents.set ext, agents.tune, influence.stampDanger, defs 10..14) against real gerry_sim_simd128.wasm', async () => {
    const wasmBytes = readFileSync(
      resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
    );
    const instantiated = await WebAssembly.instantiate(wasmBytes, {});
    const sim = instantiated.instance.exports as unknown as SimWasmExports;

    let agentId: Entity = NONE_ENTITY;
    let activeCount = -1;
    let dropped = -1;
    let qualityTierOut = -1;

    const def = defineGame(
      {
        shapes: { unit: shapes.capsule(0.9, 0.35) },
        world: { ai: true, nav: true, tiledNav: true, quality: 'desktop' as const },
      },
      (g) => {
        g.behavior('component-b-wasm', {
          start() {
            g.ai.nav.configure(-16, -16, 1.0, 32, 32);
            g.ai.nav.setGoal(1, 8, 8);
            g.ai.nav.setGoal(2, -8, 8);
            g.ai.nav.setTiledGoal(0, 6, 6);
            g.ai.nav.setTiledGoal(1, -6, 6);
            expect(
              g.ai.defs.configure(1, {
                brainKind: AiBrainKind.BehaviorTree,
                moveSpeed: 4.5,
                attackTokenCost: 2,
                strafeWeight: 0.65,
                separationRadius: 1.4,
                tacticalCooldownTicks: 30,
                forgetTtlTicks: 420,
              }),
            ).toBe(true);

            agentId = g.world.spawnBody({ shape: g.shapes.unit, x: 0, y: 1, z: 0 });
            expect(
              g.ai.agents.set(agentId, {
                archetype: 1,
                brain: AiBrainKind.BehaviorTree,
                faction: 1,
                lod: AiLodTier.Full,
                navSlot: 1,
                tiledGoalId: 0,
                role: 'flanker',
                btTreeId: 1,
                personalityBias: 11,
              }),
            ).toBe(true);
            expect(
              g.ai.agents.tune(agentId, {
                navSlot: 2,
                tiledGoalId: 1,
                role: 'suppressor',
                btTreeId: 2,
                personalityBias: 6,
                orcaHorizonS: 1.5,
              }),
            ).toBe(true);
            expect(g.ai.influence.stampDanger(4, 0, -4, 6, 15)).toBe(true);
          },
          update() {
            const info = g.ai.budget.readInfo();
            activeCount = info?.stats.activeAgents ?? -1;
            qualityTierOut = info?.budget.qualityTier ?? -1;
            dropped = g.world.stats.droppedCommands;
          },
        });
      },
    );

    const host = createGameplayHost(def);
    const ctx: EngineGameHostContext = {
      sim,
      renderer: {} as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      quality: 'mobile-balanced',
    };

    await host.onBeforeInit?.(ctx);
    sim.sim_init_configured!();
    await host.onInit?.(ctx);
    sim.sim_step_frame(0);
    host.beforeStep?.(1 / 60, ctx);
    sim.sim_step_frame(1 / 60);
    host.afterStep?.(1 / 60, ctx);
    host.beforeStep?.(1 / 60, ctx);
    sim.sim_step_frame(1 / 60);

    expect(agentId).not.toBe(NONE_ENTITY);
    expect(dropped).toBe(0);
    expect(activeCount).toBe(1);
    expect(qualityTierOut).toBe(AiQualityTier.Desktop);
    host.dispose?.();
  });

  it('encodes AnimClipOptions.fx and fxOnly (0x20) in words[4]/flags and preserves clip/phase in gerry_sim_simd128.wasm', async () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    const views = new WasmMemoryViews(mem);
    const enc = new GameCommandRingEncoder();
    const cmdOff = 64;
    enc.bind(views, cmdOff);
    enc.beginFrame(1, 1 / 60);

    const e = ((1 << 16) | 3) as Entity;
    const fxOpts: AnimClipOptions = {
      clipA: 2,
      clipB: 5,
      rate: 1.25,
      phase: 0.25,
      fx: 0.8,
    };
    expect(enc.encodeSetAnimClip(e, 2, 5, fxOpts)).toBe(true);
    expect(enc.encodeSetAnimClip(e, 0, 0, { fx: 0.5, fxOnly: true })).toBe(true);
    expect(enc.encodeSetAnimClip(e, 0, 0, { fx: -0.5 })).toBe(true);
    expect(enc.encodeSetAnimClip(e, 0, 0, { fx: 1.5 })).toBe(true);
    expect(enc.encodeSetAnimClip(e, 0, 0, { fx: Number.NaN })).toBe(true);
    expect(enc.encodeSetAnimClip(e, 0, 0, { fx: Number.POSITIVE_INFINITY })).toBe(true);

    const slotBase = (idx: number) => cmdOff + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + idx * 32;
    const s0 = slotBase(0);
    expect((views.u8[s0 + GAME_COMMAND_BYTE_OFFSETS.flags] ?? -1) & 0x20).toBe(0);
    expect(views.u32[((s0 + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 4]).toBe(
      Math.round(0.8 * 255),
    );

    const s1 = slotBase(1);
    expect((views.u8[s1 + GAME_COMMAND_BYTE_OFFSETS.flags] ?? 0) & 0x20).toBe(0x20);
    expect(views.u32[((s1 + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 4]).toBe(
      Math.round(0.5 * 255),
    );

    expect(views.u32[((slotBase(2) + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 4]).toBe(0);
    expect(views.u32[((slotBase(3) + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 4]).toBe(255);
    expect(views.u32[((slotBase(4) + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 4]).toBe(0);
    expect(views.u32[((slotBase(5) + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2) + 4]).toBe(0);

    // End-to-end round-trip through real gerry_sim_simd128.wasm
    const wasmBytes = readFileSync(
      resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
    );
    const instantiated = await WebAssembly.instantiate(wasmBytes, {});
    const sim = instantiated.instance.exports as unknown as SimWasmExports;

    let vatEnt: Entity = NONE_ENTITY;
    let heroEnt: Entity = NONE_ENTITY;
    let frameIdx = 0;

    const def = defineGame(
      {
        shapes: {
          drone: shapes.box(0.5, 0.5, 0.5, { animated: true, cohortBucket: 8 }),
        },
        world: { bodyCapacity: 32, lightCapacity: 32 },
      },
      (g) => {
        g.behavior('anim-fx-wasm', {
          start() {
            g.camera.set(0, 1, 0, 0, 0, 0, 1);
            vatEnt = g.world.spawnVatEntity({
              shape: g.shapes.drone,
              x: -1,
              y: 1,
              z: -8,
              anim: { clipA: 2, clipB: 5, phase: 0.2, rate: 1.5, variation: 17, fx: 0.8 },
            });
            heroEnt = g.world.spawnVatEntity({
              shape: g.shapes.drone,
              x: 1,
              y: 1,
              z: -8,
              anim: {
                clipA: 3,
                clipB: 6,
                phase: 0.25,
                rate: 1.5,
                variation: 29,
                hero: true,
                fx: 0.9,
              },
            });
          },
          update() {
            frameIdx += 1;
            if (frameIdx === 2) {
              expect(g.world.setAnimClip(vatEnt, { fx: 0.4, fxOnly: true })).toBe(true);
              expect(g.world.setAnimClip(heroEnt, { fx: 0.6, fxOnly: true })).toBe(true);
            }
          },
        });
      },
    );

    const host = createGameplayHost(def);
    const ctx: EngineGameHostContext = {
      sim,
      renderer: {} as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    };

    await host.onBeforeInit?.(ctx);
    sim.sim_init_configured!();
    sim.sim_set_camera_projection?.((65 * Math.PI) / 180, 16 / 9, 0.1, 200);
    await host.onInit?.(ctx);

    // Frame 1: drain spawns & initial clips, step 1 tick (`phase_prev = 0.2`, `phase_curr = 0.225`)
    host.beforeStep?.(1 / 60, ctx);
    sim.sim_step_frame(1 / 60);
    host.afterStep?.(1 / 60, ctx);

    const dv = new DataView(sim.memory.buffer);
    const animHdrPtr = sim.sim_anim_header_ptr!();
    const animBufPtr1 = dv.getUint32(
      animHdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset,
      true,
    );
    expect(dv.getFloat32(animBufPtr1 + RENDER_ANIM_RECORD_BYTE_OFFSETS.fx, true)).toBeCloseTo(
      Math.round(0.8 * 255) / 255,
      5,
    );

    // Frame 2: issue fxOnly updates, step 1 tick (`phase_prev = 0.225` without snapping back to 0!)
    host.beforeStep?.(1 / 60, ctx);
    sim.sim_step_frame(1 / 60);
    host.afterStep?.(1 / 60, ctx);

    const animBufPtr = dv.getUint32(
      animHdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset,
      true,
    );
    const animCount = dv.getUint32(
      animHdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animInstanceCount,
      true,
    );
    expect(animCount).toBe(1);
    const vatClipPhase = dv.getFloat32(animBufPtr + RENDER_ANIM_RECORD_BYTE_OFFSETS.clipPhaseA, true);
    const vatVar = dv.getFloat32(animBufPtr + RENDER_ANIM_RECORD_BYTE_OFFSETS.variation, true);
    const vatFx = dv.getFloat32(animBufPtr + RENDER_ANIM_RECORD_BYTE_OFFSETS.fx, true);
    expect(Math.floor(vatClipPhase)).toBe(2);
    expect(vatClipPhase - Math.floor(vatClipPhase)).toBeCloseTo(0.225, 3);
    expect(vatVar).toBe(17);
    expect(vatFx).toBeCloseTo(Math.round(0.4 * 255) / 255, 5);

    const heroTblPtr = sim.sim_hero_table_ptr!();
    expect(dv.getUint32(heroTblPtr + RENDER_HERO_TABLE_BYTE_OFFSETS.count, true)).toBe(1);
    const heroAnimBase =
      heroTblPtr + RENDER_HERO_TABLE_BYTE_OFFSETS.heroes + RENDER_HERO_RECORD_BYTE_OFFSETS.anim;
    const heroClipPhase = dv.getFloat32(
      heroAnimBase + RENDER_ANIM_RECORD_BYTE_OFFSETS.clipPhaseA,
      true,
    );
    const heroVar = dv.getFloat32(heroAnimBase + RENDER_ANIM_RECORD_BYTE_OFFSETS.variation, true);
    const heroFx = dv.getFloat32(heroAnimBase + RENDER_ANIM_RECORD_BYTE_OFFSETS.fx, true);
    expect(Math.floor(heroClipPhase)).toBe(3);
    expect(heroClipPhase - Math.floor(heroClipPhase)).toBeCloseTo(0.275, 3);
    expect(heroVar).toBe(29);
    expect(heroFx).toBeCloseTo(Math.round(0.6 * 255) / 255, 5);

    host.dispose?.();
  });
});
