// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_ABI_VERSION,
  AI_BUDGET_CONFIG_BYTE_OFFSETS,
  AI_BUDGET_PRESETS,
  AI_DEBUG_MAGIC,
  AI_FLIGHT_RECORD_BYTE_OFFSETS,
  AI_FLIGHT_RECORD_BYTES,
  AI_INFO_BYTE_OFFSETS,
  AI_INFO_BYTES,
  AI_INFO_MAGIC,
  AI_STATS_BYTE_OFFSETS,
  AiFlightRecordKind,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTES,
  DEBUG_MASK_LOS,
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  GcolStatus,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_STATS_BYTE_OFFSETS,
  NAV_STATS_BYTES,
  NAV_STATS_EXT_BYTE_OFFSETS,
  NavDebugLayer,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_HEADER_BYTES,
  RENDER_ANIM_MAGIC,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SLICE_STATE_HEADER_BYTE_OFFSETS,
  SLICE_STATE_HEADER_BYTES,
  SLICE_STATE_MAGIC,
  SimFeatureId,
  WASM_SIMD128_PROBE_BYTES,
} from '@gerry-engine/abi';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  bootstrapEngine,
  dispatchNavCommand,
  parseEngineUrlFlags,
  type SimWasmExports,
} from '../src/index';

function makeStubCanvas(): OffscreenCanvas {
  return {
    width: 640,
    height: 360,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => null,
  } as unknown as OffscreenCanvas;
}

function makeRichFakeSim(mem: WebAssembly.Memory, abiVersion: number = GERRY_ABI_VERSION) {
  const order: string[] = [];
  const featureTableOff = 1024;
  const uiStateOff = 2048;
  const sliceStateOff = 3072;
  const navInfoOff = 4096;
  const navStatsOff = 5120;
  const navLayerOff = 6144;
  const sceneStageOff = 16384;
  const animHdrOff = 8192;
  const aiInfoOff = 9216;
  const aiFlightOff = aiInfoOff + AI_INFO_BYTES;
  const debugDrawOff = 10240;

  const dv = new DataView(mem.buffer, featureTableOff, 4 * SIM_FEATURE_TABLE_ENTRY_BYTES);
  dv.setUint32(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId, SimFeatureId.Game, true);
  dv.setUint32(
    SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
    GERRY_ABI_VERSION,
    true,
  );
  dv.setUint32(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, uiStateOff, true);
  dv.setUint32(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, GAME_UI_SLOTS * 4, true);

  dv.setUint32(
    SIM_FEATURE_TABLE_ENTRY_BYTES + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId,
    SimFeatureId.Nav,
    true,
  );
  dv.setUint32(
    SIM_FEATURE_TABLE_ENTRY_BYTES + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
    GERRY_ABI_VERSION,
    true,
  );
  dv.setUint32(
    SIM_FEATURE_TABLE_ENTRY_BYTES + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr,
    navInfoOff,
    true,
  );
  dv.setUint32(
    SIM_FEATURE_TABLE_ENTRY_BYTES + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len,
    NAV_INFO_BYTES,
    true,
  );

  const aiEntryOff = 2 * SIM_FEATURE_TABLE_ENTRY_BYTES;
  dv.setUint32(aiEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId, SimFeatureId.Ai, true);
  dv.setUint32(aiEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
  dv.setUint32(aiEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, aiInfoOff, true);
  dv.setUint32(
    aiEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len,
    AI_INFO_BYTES + 8 * AI_FLIGHT_RECORD_BYTES,
    true,
  );

  const dbgEntryOff = 3 * SIM_FEATURE_TABLE_ENTRY_BYTES;
  dv.setUint32(
    dbgEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId,
    SimFeatureId.DebugDraw,
    true,
  );
  dv.setUint32(dbgEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
  dv.setUint32(dbgEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, debugDrawOff, true);
  dv.setUint32(
    dbgEntryOff + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len,
    DEBUG_DRAW_BUFFER_HEADER_BYTES,
    true,
  );

  const navU32 = new Uint32Array(mem.buffer, navInfoOff, NAV_INFO_BYTES >>> 2);
  const navF32 = new Float32Array(mem.buffer, navInfoOff, NAV_INFO_BYTES >>> 2);
  navU32[NAV_INFO_BYTE_OFFSETS.magic >>> 2] = NAV_INFO_MAGIC;
  navU32[NAV_INFO_BYTE_OFFSETS.version >>> 2] = GERRY_ABI_VERSION;
  navF32[NAV_INFO_BYTE_OFFSETS.originX >>> 2] = -32;
  navF32[NAV_INFO_BYTE_OFFSETS.originZ >>> 2] = -32;
  navF32[NAV_INFO_BYTE_OFFSETS.cellM >>> 2] = 1;
  navU32[NAV_INFO_BYTE_OFFSETS.w >>> 2] = 64;
  navU32[NAV_INFO_BYTE_OFFSETS.h >>> 2] = 64;
  navU32[NAV_INFO_BYTE_OFFSETS.slotsLive >>> 2] = 2;

  const statsU32 = new Uint32Array(mem.buffer, navStatsOff, NAV_STATS_BYTES >>> 2);
  statsU32[NAV_STATS_BYTE_OFFSETS.cellsExpanded >>> 2] = 1234;
  statsU32[NAV_STATS_BYTE_OFFSETS.flowCells >>> 2] = 4096;
  statsU32[(NAV_STATS_BYTE_OFFSETS.slicesPending >>> 2) + 0] = 10;
  statsU32[(NAV_STATS_BYTE_OFFSETS.slicesPending >>> 2) + 1] = 20;
  statsU32[(NAV_STATS_BYTE_OFFSETS.slicesPending >>> 2) + 2] = 30;
  statsU32[(NAV_STATS_BYTE_OFFSETS.slicesPending >>> 2) + 3] = 40;
  statsU32[NAV_STATS_EXT_BYTE_OFFSETS.ringOverflowDropped >>> 2] = 2;
  statsU32[NAV_STATS_EXT_BYTE_OFFSETS.cmdQueueDropped >>> 2] = 3;

  const aiDv = new DataView(mem.buffer);
  aiDv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.magic, AI_INFO_MAGIC, true);
  aiDv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
  aiDv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.flags, 1, true);
  aiDv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.agentCapacity, 2048, true);
  aiDv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.factionCount, 4, true);
  aiDv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.archetypeCount, 8, true);
  aiDv.setUint32(aiInfoOff + AI_INFO_BYTE_OFFSETS.flightRecordCapacity, 8, true);
  const aiBudgetOff = aiInfoOff + AI_INFO_BYTE_OFFSETS.budget;
  aiDv.setUint32(
    aiBudgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.maxAgents,
    AI_BUDGET_PRESETS.Balanced.maxAgents,
    true,
  );
  aiDv.setFloat32(
    aiBudgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodFullRadiusM,
    AI_BUDGET_PRESETS.Balanced.lodFullRadiusM,
    true,
  );
  const aiStatsOff = aiInfoOff + AI_INFO_BYTE_OFFSETS.stats;
  aiDv.setUint32(aiStatsOff + AI_STATS_BYTE_OFFSETS.activeAgents, 42, true);
  aiDv.setUint32(aiStatsOff + AI_STATS_BYTE_OFFSETS.flightRecordCursor, 1, true);
  aiDv.setUint32(aiFlightOff + AI_FLIGHT_RECORD_BYTE_OFFSETS.tick, 7, true);
  aiDv.setUint32(aiFlightOff + AI_FLIGHT_RECORD_BYTE_OFFSETS.entity, 1001, true);
  aiDv.setUint8(aiFlightOff + AI_FLIGHT_RECORD_BYTE_OFFSETS.kind, AiFlightRecordKind.StateChange);

  aiDv.setUint32(
    debugDrawOff + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic,
    AI_DEBUG_MAGIC,
    true,
  );
  aiDv.setUint32(
    debugDrawOff + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version,
    AI_ABI_VERSION,
    true,
  );

  const sliceU32 = new Uint32Array(mem.buffer, sliceStateOff, SLICE_STATE_HEADER_BYTES >>> 2);
  const sliceF32 = new Float32Array(mem.buffer, sliceStateOff, SLICE_STATE_HEADER_BYTES >>> 2);
  sliceU32[SLICE_STATE_HEADER_BYTE_OFFSETS.magic >>> 2] = SLICE_STATE_MAGIC;
  sliceF32[SLICE_STATE_HEADER_BYTE_OFFSETS.hp >>> 2] = 85;
  sliceF32[SLICE_STATE_HEADER_BYTE_OFFSETS.hpMax >>> 2] = 100;
  sliceU32[SLICE_STATE_HEADER_BYTE_OFFSETS.bulletsAlive >>> 2] = 4200;

  const animHdrU32 = new Uint32Array(mem.buffer, animHdrOff, RENDER_ANIM_HEADER_BYTES >>> 2);
  animHdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.magic >>> 2] = RENDER_ANIM_MAGIC;

  let ticks = 0;
  const sim: SimWasmExports = {
    memory: mem,
    sim_init: vi.fn(() => {
      order.push('sim_init');
    }),
    sim_input_ptr: () => 0,
    sim_input_state_ptr: () => 0,
    sim_render_header_ptr: () => 128,
    sim_audio_outbox_ptr: () => 256,
    sim_audio_outbox_len: () => 0,
    sim_step_frame: vi.fn(() => {
      ticks += 1;
      order.push('sim_step_frame');
      return 0;
    }),
    sim_step: vi.fn(() => 0),
    sim_set_camera_projection: vi.fn(),
    sim_total_entity_count: () => 100,
    sim_awake_body_count: () => 10,
    sim_tick_count: () => ticks,
    sim_visible_instance_count: () => 50,
    sim_active_bucket_count: () => 2,
    sim_static_collider_ptr: () => 0,
    sim_static_collider_count: () => 0,
    sim_frame_arena_used_bytes: () => 0,
    sim_last_acoustic_rays_cast: () => 0,
    sim_abi_version: () => abiVersion,
    sim_feature_table_ptr: () => featureTableOff,
    sim_feature_table_len: () => 4,
    sim_scene_stage_alloc: vi.fn((_len: number) => {
      order.push('sim_scene_stage_alloc');
      return sceneStageOff;
    }),
    sim_scene_commit: vi.fn((_len: number) => {
      order.push('sim_scene_commit');
      return GcolStatus.Ok;
    }),
    sim_init_configured: vi.fn(() => {
      order.push('sim_init_configured');
    }),
    sim_ui_state_ptr: () => uiStateOff,
    sim_slice_state_ptr: () => sliceStateOff,
    sim_anim_header_ptr: () => animHdrOff,
    sim_nav_info_ptr: () => navInfoOff,
    sim_nav_stats_ptr: () => navStatsOff,
    sim_nav_debug_layer_ptr: vi.fn((_slot: number, _layer: number) => navLayerOff),
    sim_nav_configure: vi.fn(() => 1),
    sim_nav_set_goal: vi.fn(() => 0),
    sim_nav_goal_add: vi.fn(() => 0),
    sim_nav_release: vi.fn(),
    sim_nav_stamp_circle: vi.fn(),
    sim_nav_unstamp: vi.fn(),
    sim_nav_set_avoidance: vi.fn(),
  };

  return {
    sim,
    order,
    uiStateOff,
    sceneStageOff,
    animHdrOff,
    navInfoOff,
    navLayerOff,
    aiInfoOff,
    debugDrawOff,
  };
}

describe('@gerry-engine/runtime v0.2 ABI, GCOL staging, GameHost, Nav & Mode A/B bridge', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses all v0.2 URL flags (mode, difficulty, seed, nav, navdebug, debug, replay, e2e)', () => {
    const flags = parseEngineUrlFlags(
      '?mode=horde&difficulty=mobile&seed=1337&nav=1&navdebug=true&debug=collision&replay=demo&e2e=1',
    );
    expect(flags.mode).toBe('horde');
    expect(flags.difficulty).toBe('mobile');
    expect(flags.seed).toBe(1337);
    expect(flags.nav).toBe(true);
    expect(flags.navdebug).toBe(true);
    expect(flags.debug).toBe('collision');
    expect(flags.replay).toBe('demo');
    expect(flags.e2e).toBe(true);
  });

  it('validates sim_abi_version, inspects feature table, stages GCOL before sim_init_configured, skips hooks when paused, and forwards anim/nav pointers', async () => {
    // 1. ABI mismatch fails fast
    const badMem = new WebAssembly.Memory({ initial: 2 });
    const badFake = makeRichFakeSim(badMem, GERRY_ABI_VERSION + 1);
    const badInstSpy = vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: badFake.sim } })) as never);

    const coreBad = new EngineRuntimeCore({
      canvas: makeStubCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
      forceWebGL: true,
    });
    vi.spyOn(coreBad.renderer, 'init').mockResolvedValue('webgl2');
    vi.spyOn(coreBad.renderer, 'dispose').mockResolvedValue(undefined);
    await expect(coreBad.init()).rejects.toThrow(/ABI version mismatch/i);
    badInstSpy.mockRestore();

    // 2. Clean boot with GCOL scene + gameHost + anim/nav pointers + paused hook skipping
    const mem = new WebAssembly.Memory({ initial: 2 });
    const fake = makeRichFakeSim(mem);
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: fake.sim } })) as never);

    const hooksCalled: string[] = [];
    const uiSnapshots: Float32Array[] = [];
    const gcolBytes = new Uint8Array([0x47, 0x43, 0x4f, 0x4c, 1, 2, 3, 4]);

    const core = new EngineRuntimeCore({
      canvas: makeStubCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
      forceWebGL: true,
      sceneGcolBytes: gcolBytes,
      navDebug: true,
      debugDraw: true,
      debugDrawMask: DEBUG_MASK_LOS,
      gameHost: {
        onBeforeInit: (ctx) => {
          hooksCalled.push(`onBeforeInit:${ctx.features.size}`);
        },
        onInit: () => {
          hooksCalled.push('onInit');
        },
        beforeStep: (dt) => {
          hooksCalled.push(`beforeStep:${dt.toFixed(3)}`);
        },
        afterStep: (_dt, ctx) => {
          new Float32Array(ctx.sim.memory.buffer, fake.uiStateOff, GAME_UI_SLOTS)[0] = 77.5;
          hooksCalled.push('afterStep');
        },
      },
      onUiStateSnapshot: (slots) => {
        uiSnapshots.push(slots);
      },
    });

    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgpu');
    vi.spyOn(core.renderer, 'setNavDebug').mockImplementation(() => {});
    const renderSpy = vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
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

    await core.init();

    // Staging + commit happened BEFORE sim_init_configured, and copied bytes cleanly
    expect(fake.order.slice(0, 3)).toEqual([
      'sim_scene_stage_alloc',
      'sim_scene_commit',
      'sim_init_configured',
    ]);
    expect(fake.sim.sim_scene_commit).toHaveBeenCalledWith(gcolBytes.byteLength);
    expect(fake.sim.sim_nav_debug_layer_ptr).toHaveBeenCalledWith(0, NavDebugLayer.Flow);
    expect(new Uint8Array(mem.buffer, fake.sceneStageOff, gcolBytes.length)).toEqual(gcolBytes);
    expect(hooksCalled).toEqual([
      'onBeforeInit:4',
      'onInit',
      'beforeStep:0.000',
      'afterStep',
    ]);

    // renderFromWasm receives v0.2 anim & nav & debugDraw offsets
    expect(renderSpy.mock.calls[0]?.[2]?.animHeaderByteOffset).toBe(fake.animHdrOff);
    expect(renderSpy.mock.calls[0]?.[2]?.navInfoByteOffset).toBe(fake.navInfoOff);
    expect(renderSpy.mock.calls[0]?.[2]?.navLayerByteOffset).toBe(fake.navLayerOff);
    expect(renderSpy.mock.calls[0]?.[2]?.debugDrawByteOffset).toBe(fake.debugDrawOff);
    expect(renderSpy.mock.calls[0]?.[2]?.debugCategoryMask).toBe(DEBUG_MASK_LOS);

    // UI state emitted & handle.game / handle.nav / handle.ai bridges read live Wasm memory
    expect(uiSnapshots.length).toBe(1);
    expect(uiSnapshots[0]?.[0]).toBe(77.5);
    expect(core.getGameBridgeApi().readUiState()[0]).toBe(77.5);
    expect(core.getGameBridgeApi().readSliceState()?.bulletsAlive).toBe(4200);
    expect(core.getNavApi().readInfo()?.width).toBe(64);
    expect(core.getNavApi().readInfo()?.version).toBe(GERRY_ABI_VERSION);
    const navStats = core.getNavApi().readStats();
    expect(navStats?.cellsExpanded).toBe(1234);
    expect(navStats?.slicesPending).toBe(10);
    expect(navStats?.slicesPendingAll).toEqual([10, 20, 30, 40]);
    expect(navStats?.ringOverflowDropped).toBe(2);
    expect(navStats?.cmdQueueDropped).toBe(3);

    expect(core.readAiInfo()?.agentCapacity).toBe(2048);
    expect(core.readAiStats()?.activeAgents).toBe(42);
    expect(core.readFlightRecords()[0]?.entity).toBe(1001);

    core.getNavApi().setGoal(10, -20);
    expect(fake.sim.sim_nav_set_goal).toHaveBeenCalledWith(0, 10, -20, 0);
    core.getNavApi().addGoal(1, 5, 8);
    expect(fake.sim.sim_nav_goal_add).toHaveBeenCalledWith(1, 5, 8);
    const coreStampId = core.getNavApi().stampCircle(2, 3, 1.5, 255);
    expect(coreStampId).toBe(0xc000_0001);
    expect(fake.sim.sim_nav_stamp_circle).toHaveBeenCalledWith(0xc000_0001, 2, 3, 1.5, 255);
    core.getNavApi().setAvoidance(true);
    expect(fake.sim.sim_nav_set_avoidance).toHaveBeenCalledWith(38, 4096, 1);

    // Worker typed NAV_COMMAND dispatcher handles every op cleanly without args.length sniffing
    dispatchNavCommand(core, {
      type: 'NAV_COMMAND',
      op: 'configure',
      originX: -16,
      originZ: -16,
      cellM: 0.5,
      w: 64,
      h: 64,
      args: [-16, -16, 0.5, 64, 64],
    });
    expect(fake.sim.sim_nav_configure).toHaveBeenCalledWith(-16, -16, 0.5, 64, 64);

    // NavInfo version mismatch fails validation cleanly
    new Uint32Array(mem.buffer, fake.navInfoOff, NAV_INFO_BYTES >>> 2)[
      NAV_INFO_BYTE_OFFSETS.version >>> 2
    ] = GERRY_ABI_VERSION + 1;
    expect(core.getNavApi().readInfo()).toBeNull();

    // Paused frame skips BOTH beforeStep, sim_step_frame, and afterStep!
    hooksCalled.length = 0;
    core.setPaused(true);
    core.stepSingleFrame(0.016);
    expect(hooksCalled).toEqual([]);
    expect(fake.sim.sim_step_frame).toHaveBeenCalledTimes(1); // Only initial frame 0

    await core.dispose();
  });

  it('omits invalid-magic anim/nav headers and refreshes featureTable after sim_init_configured()', async () => {
    const mem = new WebAssembly.Memory({ initial: 2 });
    const fake = makeRichFakeSim(mem);

    // Start with uninitialized (0-magic) anim/nav headers and empty feature table pre-init
    new Uint32Array(mem.buffer, fake.animHdrOff, RENDER_ANIM_HEADER_BYTES >>> 2).fill(0);
    new Uint32Array(mem.buffer, fake.navInfoOff, NAV_INFO_BYTES >>> 2).fill(0);
    let featureLen = 0;
    fake.sim.sim_feature_table_len = () => featureLen;
    fake.sim.sim_init_configured = vi.fn(() => {
      featureLen = 2;
    });

    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: fake.sim } })) as never);

    const core = new EngineRuntimeCore({
      canvas: makeStubCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
      forceWebGL: true,
      useConfiguredInit: true,
      gameHost: {
        onBeforeInit: (ctx) => {
          expect(ctx.features.size).toBe(0);
        },
        onInit: (ctx) => {
          expect(ctx.features.size).toBe(2);
        },
      },
    });

    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
    const renderSpy = vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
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

    await core.init();
    expect(core.getGameBridgeApi().features.size).toBe(2);
    expect(renderSpy.mock.calls[0]?.[2]?.animHeaderByteOffset).toBeUndefined();
    expect(renderSpy.mock.calls[0]?.[2]?.navInfoByteOffset).toBeUndefined();
    expect(renderSpy.mock.calls[0]?.[2]?.navLayerByteOffset).toBeUndefined();
    await core.dispose();
  });

  it('supports Mode A workerFactory with UI_STATE, UI_EVENT, typed NAV_COMMAND, disjoint stamps & NAV_SNAPSHOT/AI_SNAPSHOT cleanly', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    if (typeof SharedArrayBuffer === 'undefined') {
      return;
    }
    vi.stubGlobal(
      'OffscreenCanvas',
      class MockOffscreenCanvas {},
    );
    const posted: unknown[] = [];
    const mockWorker = {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
      onmessageerror: null as ((ev: MessageEvent) => void) | null,
      postMessage: vi.fn((msg: unknown) => {
        posted.push(msg);
        const m = msg as { type?: string; requestId?: number };
        if (m.type === 'INIT') {
          queueMicrotask(() => {
            mockWorker.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
                nav: {
                  info: {
                    width: 64,
                    height: 64,
                    cellMeters: 1,
                    originX: -32,
                    originZ: -32,
                    slotsLive: 1,
                    flags: 0,
                  },
                  stats: {
                    cellsExpanded: 10,
                    flowCells: 100,
                    slicesPending: 0,
                    slicesPendingAll: [0, 0, 0, 0],
                    nearAgents: 0,
                    hashCandidates: 0,
                    arenaPeakBytes: 0,
                    tick: 1,
                    ringOverflowDropped: 0,
                    cmdQueueDropped: 0,
                  },
                },
              },
            } as MessageEvent);
          });
        } else if (m.type === 'REQUEST_NAV_SNAPSHOT') {
          queueMicrotask(() => {
            mockWorker.onmessage?.({
              data: {
                type: 'NAV_SNAPSHOT',
                requestId: m.requestId,
                info: {
                  width: 64,
                  height: 64,
                  cellMeters: 1,
                  originX: -32,
                  originZ: -32,
                  slotsLive: 2,
                  flags: 1,
                },
                stats: {
                  cellsExpanded: 320,
                  flowCells: 4096,
                  slicesPending: 4,
                  slicesPendingAll: [4, 2, 1, 0],
                  nearAgents: 12,
                  hashCandidates: 33,
                  arenaPeakBytes: 4096,
                  tick: 5,
                  ringOverflowDropped: 0,
                  cmdQueueDropped: 0,
                },
              },
            } as MessageEvent);
          });
        } else if (m.type === 'REQUEST_AI_SNAPSHOT') {
          queueMicrotask(() => {
            mockWorker.onmessage?.({
              data: {
                type: 'AI_SNAPSHOT',
                requestId: m.requestId,
                info: null,
                stats: {
                  activeAgents: 64,
                  targetableEntities: 3,
                  thinksThisTick: 16,
                  losRaysThisTick: 8,
                  noiseEventsThisTick: 1,
                  astarExpansionsThisTick: 12,
                  attackTokensActive: 2,
                  tick: 5,
                  lodCounts: [8, 16, 20, 20],
                  flightRecordCursor: 1,
                  debugPrimitivesWritten: 5,
                  thinksDeferred: 0,
                },
                flightRecords: [
                  {
                    tick: 5,
                    entity: 99,
                    kind: AiFlightRecordKind.StateChange,
                    brainKind: 2,
                    fromState: 0,
                    toState: 1,
                    target: 1,
                    pos: [1, 0, 2],
                    value: 0.9,
                  },
                ],
              },
            } as MessageEvent);
          });
        } else if (m.type === 'DISPOSE') {
          queueMicrotask(() => {
            mockWorker.onmessage?.({ data: { type: 'DISPOSED' } } as MessageEvent);
          });
        }
      }),
      terminate: vi.fn(),
    };

    const origWorker = globalThis.Worker;
    vi.stubGlobal('Worker', vi.fn());

    const canvas = document.createElement('canvas');
    (canvas as unknown as { transferControlToOffscreen: () => OffscreenCanvas }).transferControlToOffscreen =
      () => ({}) as OffscreenCanvas;
    const uiMount = document.createElement('div');
    document.body.append(canvas, uiMount);

    const uiUpdates: number[] = [];
    const uiEvents: Array<{ kind: number | string; a: number }> = [];
    const handle = await bootstrapEngine({
      canvas,
      uiMount,
      workerFactory: () => mockWorker as unknown as Worker,
      onUiState: (slots) => {
        uiUpdates.push(slots[0]!);
      },
      onUiEvent: (kind, payload) => {
        uiEvents.push({ kind, a: (payload as { a: number }).a });
      },
    });

    expect(handle.hostMode).toBe('worker-sab');
    expect(handle.nav.readInfo()?.slotsLive).toBe(1);

    const slots = new Float32Array(GAME_UI_SLOTS);
    slots[0] = 99;
    mockWorker.onmessage?.({ data: { type: 'UI_STATE', slots } } as MessageEvent);
    expect(uiUpdates).toEqual([99]);
    expect(handle.game.readUiState()[0]).toBe(99);

    mockWorker.onmessage?.({
      data: { type: 'UI_EVENT', kind: 162, payload: { a: 7, b: 2, x: 0, y: 0, z: 0, magnitude: 1 } },
    } as MessageEvent);
    expect(uiEvents).toEqual([{ kind: 162, a: 7 }]);

    handle.nav.setGoal(12, -8, 1, 2);
    const stampId = handle.nav.stampCircle(4, 5, 2, 200);
    expect(stampId).toBe(0x8000_0001);
    const stampCmd = posted.find(
      (m) => (m as { type?: string; op?: string }).op === 'stampCircle',
    ) as { type: string; op: string; id: number; cx: number; cz: number; r: number; cost: number };
    expect(stampCmd).toMatchObject({
      type: 'NAV_COMMAND',
      op: 'stampCircle',
      id: 0x8000_0001,
      cx: 4,
      cz: 5,
      r: 2,
      cost: 200,
    });

    const navSnap = await handle.requestNavSnapshot(2000);
    expect(navSnap.stats?.slicesPendingAll).toEqual([4, 2, 1, 0]);
    expect(handle.nav.readStats()?.cellsExpanded).toBe(320);

    const aiSnap = await handle.requestAiSnapshot(2000);
    expect(aiSnap.stats?.activeAgents).toBe(64);
    expect(handle.ai.readStats()?.activeAgents).toBe(64);
    expect(handle.game.readFlightRecords()[0]?.entity).toBe(99);

    handle.setNavDebug({ enabled: true, slot: 2, layer: NavDebugLayer.Overlay, yOffset: 0.2 });
    handle.setDebugDraw(true, DEBUG_MASK_LOS);
    expect(posted.some((m) => (m as { type?: string }).type === 'SET_DEBUG_DRAW')).toBe(true);

    await handle.dispose();
    vi.stubGlobal('Worker', origWorker);
    vi.unstubAllGlobals();
  });
});
