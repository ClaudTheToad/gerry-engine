// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  GcolStatus,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_STATS_BYTE_OFFSETS,
  NAV_STATS_BYTES,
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

  const dv = new DataView(mem.buffer, featureTableOff, 2 * SIM_FEATURE_TABLE_ENTRY_BYTES);
  dv.setUint32(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId, SimFeatureId.Game, true);
  dv.setUint32(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version, 1, true);
  dv.setUint32(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, uiStateOff, true);
  dv.setUint32(SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, GAME_UI_SLOTS * 4, true);

  dv.setUint32(
    SIM_FEATURE_TABLE_ENTRY_BYTES + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId,
    SimFeatureId.Nav,
    true,
  );
  dv.setUint32(
    SIM_FEATURE_TABLE_ENTRY_BYTES + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
    1,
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

  const navU32 = new Uint32Array(mem.buffer, navInfoOff, NAV_INFO_BYTES >>> 2);
  const navF32 = new Float32Array(mem.buffer, navInfoOff, NAV_INFO_BYTES >>> 2);
  navU32[NAV_INFO_BYTE_OFFSETS.magic >>> 2] = NAV_INFO_MAGIC;
  navF32[NAV_INFO_BYTE_OFFSETS.originX >>> 2] = -32;
  navF32[NAV_INFO_BYTE_OFFSETS.originZ >>> 2] = -32;
  navF32[NAV_INFO_BYTE_OFFSETS.cellM >>> 2] = 1;
  navU32[NAV_INFO_BYTE_OFFSETS.w >>> 2] = 64;
  navU32[NAV_INFO_BYTE_OFFSETS.h >>> 2] = 64;
  navU32[NAV_INFO_BYTE_OFFSETS.slotsLive >>> 2] = 2;

  const statsU32 = new Uint32Array(mem.buffer, navStatsOff, NAV_STATS_BYTES >>> 2);
  statsU32[NAV_STATS_BYTE_OFFSETS.cellsExpanded >>> 2] = 1234;
  statsU32[NAV_STATS_BYTE_OFFSETS.flowCells >>> 2] = 4096;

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
    sim_feature_table_len: () => 2,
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

  return { sim, order, uiStateOff, sceneStageOff, animHdrOff, navInfoOff, navLayerOff };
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
      frameIndex: 1,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 0, 0],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1],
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
      'onBeforeInit:2',
      'onInit',
      'beforeStep:0.000',
      'afterStep',
    ]);

    // renderFromWasm receives v0.2 anim & nav offsets
    expect(renderSpy.mock.calls[0]?.[2]?.animHeaderByteOffset).toBe(fake.animHdrOff);
    expect(renderSpy.mock.calls[0]?.[2]?.navInfoByteOffset).toBe(fake.navInfoOff);
    expect(renderSpy.mock.calls[0]?.[2]?.navLayerByteOffset).toBe(fake.navLayerOff);

    // UI state emitted & handle.game / handle.nav bridges read live Wasm memory
    expect(uiSnapshots.length).toBe(1);
    expect(uiSnapshots[0]?.[0]).toBe(77.5);
    expect(core.getGameBridgeApi().readUiState()[0]).toBe(77.5);
    expect(core.getGameBridgeApi().readSliceState()?.bulletsAlive).toBe(4200);
    expect(core.getNavApi().readInfo()?.width).toBe(64);
    expect(core.getNavApi().readStats()?.cellsExpanded).toBe(1234);
    core.getNavApi().setGoal(10, -20);
    expect(fake.sim.sim_nav_set_goal).toHaveBeenCalledWith(0, 10, -20, 0);
    core.getNavApi().addGoal(1, 5, 8);
    expect(fake.sim.sim_nav_goal_add).toHaveBeenCalledWith(1, 5, 8);
    core.getNavApi().stampCircle(2, 3, 1.5, 255);
    expect(fake.sim.sim_nav_stamp_circle).toHaveBeenCalledWith(1, 2, 3, 1.5, 255);
    core.getNavApi().setAvoidance(true);
    expect(fake.sim.sim_nav_set_avoidance).toHaveBeenCalledWith(38, 4096, 1);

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
      frameIndex: 1,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 0, 0],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1],
    });
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);

    await core.init();
    expect(core.getGameBridgeApi().features.size).toBe(2);
    expect(renderSpy.mock.calls[0]?.[2]?.animHeaderByteOffset).toBeUndefined();
    expect(renderSpy.mock.calls[0]?.[2]?.navInfoByteOffset).toBeUndefined();
    expect(renderSpy.mock.calls[0]?.[2]?.navLayerByteOffset).toBeUndefined();
    await core.dispose();
  });

  it('supports Mode A workerFactory with UI_STATE & NAV_COMMAND messages cleanly', async () => {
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
        const m = msg as { type?: string };
        if (m.type === 'INIT') {
          queueMicrotask(() => {
            mockWorker.onmessage?.({
              data: {
                type: 'READY',
                backend: 'webgpu',
                simdTier: 'simd128',
                hostMode: 'worker-sab',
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
    const handle = await bootstrapEngine({
      canvas,
      uiMount,
      workerFactory: () => mockWorker as unknown as Worker,
      onUiState: (slots) => {
        uiUpdates.push(slots[0]!);
      },
    });

    expect(handle.hostMode).toBe('worker-sab');
    const slots = new Float32Array(GAME_UI_SLOTS);
    slots[0] = 99;
    mockWorker.onmessage?.({ data: { type: 'UI_STATE', slots } } as MessageEvent);
    expect(uiUpdates).toEqual([99]);
    expect(handle.game.readUiState()[0]).toBe(99);

    handle.nav.setGoal(12, -8);
    expect(posted.some((m) => (m as { type?: string }).type === 'NAV_COMMAND')).toBe(true);

    await handle.dispose();
    vi.stubGlobal('Worker', origWorker);
    vi.unstubAllGlobals();
  });
});
