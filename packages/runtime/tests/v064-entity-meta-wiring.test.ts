// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_ENTITY_META_MAX_ENTRIES,
  RENDER_MAX_INSTANCES,
  RENDER_META_ABI_VERSION,
  SimFeatureId,
  WASM_SIMD128_PROBE_BYTES,
} from '@gerry-engine/abi';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  WasmRenderArenaSync,
  decodeRenderEntityIndex,
  decodeRenderEntityPoseEpoch,
  resolveRenderEntityMetaSource,
  type RenderEntityMetaSource,
} from '@gerry-engine/renderer-webgpu';
import { EngineRuntimeCore, type SimWasmExports } from '../src/index';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SIM_SIMD128_WASM_PATH = resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm');

function makeStubCanvas(): OffscreenCanvas {
  return {
    width: 640,
    height: 360,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => null,
  } as unknown as OffscreenCanvas;
}

function makeFakeSim(): SimWasmExports {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2 });
  let ticks = 0;
  return {
    memory,
    sim_init: vi.fn(),
    sim_input_ptr: () => 0,
    sim_input_state_ptr: () => 0,
    sim_render_header_ptr: () => 128,
    sim_audio_outbox_ptr: () => 256,
    sim_audio_outbox_len: () => 0,
    sim_step_frame: vi.fn(() => {
      ticks += 1;
      return 0;
    }),
    sim_step: vi.fn(() => {
      ticks += 1;
      return 0;
    }),
    sim_set_camera_projection: vi.fn(),
    sim_total_entity_count: () => 16,
    sim_awake_body_count: () => 4,
    sim_tick_count: () => ticks,
    sim_visible_instance_count: () => 12,
    sim_active_bucket_count: () => 2,
    sim_static_collider_ptr: () => 0,
    sim_static_collider_count: () => 0,
    sim_frame_arena_used_bytes: () => 0,
    sim_last_acoustic_rays_cast: () => 0,
    sim_abi_version: () => GERRY_ABI_VERSION,
    sim_feature_table_ptr: () => 0,
    sim_feature_table_len: () => 0,
  };
}

describe('@gerry-engine/runtime F7 Feature 11 RenderEntityMeta wiring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('wires setEntityMetaSource on init(), forwards reused metaSource across stepSingleFrame/stepTicks/paused resize, and clears on dispose()', async () => {
    const fakeSim = makeFakeSim();
    (
      vi.spyOn(WebAssembly, 'instantiate') as unknown as {
        mockResolvedValue: (v: unknown) => void;
      }
    ).mockResolvedValue({ instance: { exports: fakeSim } });

    const core = new EngineRuntimeCore({
      canvas: makeStubCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
      skipDefaultStaticArchitectureMesh: true,
    });

    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgpu');
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);
    vi.spyOn(core.renderer, 'renderCurrentScene').mockImplementation(() => {});
    const setMetaSpy = vi.spyOn(core.renderer, 'setEntityMetaSource');
    const renderSpy = vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
      abiVersion: 0x0004_0000,
      frameIndex: 1,
      frameEpoch: 1,
      simTick: 1,
      totalEntityCount: 0,
      frameFlags: 0,
      entityMetaByteOffset: 0,
      interpAlpha: 0,
      visibleInstanceCount: 12,
      activeBucketCount: 2,
      bufferRebound: false,
      uploadedBytes: 48,
      activeWebGL2Rows: 1,
      cameraPosition: [0, 7.5, 30],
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

    await core.init();
    expect(setMetaSpy).toHaveBeenCalledTimes(1);
    const initMetaSource = setMetaSpy.mock.calls[0]?.[0] as RenderEntityMetaSource | null;
    expect(initMetaSource).not.toBeNull();
    expect(initMetaSource?.simExports).toBe(fakeSim);
    expect(renderSpy).toHaveBeenCalledTimes(1); // Frame 0 in init()
    expect(renderSpy.mock.calls[0]?.[2]?.metaSource).toBe(initMetaSource);

    // Consecutive stepSingleFrame() calls reuse the exact same wrapper reference (0 per-frame alloc)
    core.stepSingleFrame(1 / 60);
    core.stepSingleFrame(1 / 60);
    expect(renderSpy).toHaveBeenCalledTimes(3);
    const frame1Meta = renderSpy.mock.calls[1]?.[2]?.metaSource;
    const frame2Meta = renderSpy.mock.calls[2]?.[2]?.metaSource;
    expect(frame1Meta).toBe(initMetaSource);
    expect(frame2Meta).toBe(initMetaSource);
    expect(frame1Meta?.simExports).toBe(fakeSim);

    // Deterministic stepTicks() path forwards metaSource cleanly
    await core.stepTicks(1);
    expect(renderSpy).toHaveBeenCalledTimes(4);
    expect(renderSpy.mock.calls[3]?.[2]?.metaSource).toBe(initMetaSource);

    // Paused resize() recull path forwards metaSource cleanly
    vi.useFakeTimers();
    try {
      core.setPaused(true);
      core.startLoop();
      vi.advanceTimersByTime(25);
      core.resize(1280, 720, 1);
      vi.advanceTimersByTime(25);
      expect(renderSpy).toHaveBeenCalledTimes(5);
      expect(renderSpy.mock.calls[4]?.[2]?.metaSource).toBe(initMetaSource);
    } finally {
      core.stopLoop();
      vi.useRealTimers();
    }

    await core.dispose();
    expect(setMetaSpy).toHaveBeenLastCalledWith(null);
  });

  it('forwards live gerry_sim_simd128.wasm Feature 11 (SimFeatureId.RenderEntityMeta = 11) through WasmRenderArenaSync', async (ctx) => {
    const requireBins =
      process.env.CI === 'true' ||
      process.env.XTASK_REQUIRE_WASM_BINARIES === '1' ||
      process.env.GERRY_REQUIRE_WASM_BINARIES === '1';
    if (!existsSync(SIM_SIMD128_WASM_PATH)) {
      if (requireBins) {
        throw new Error(`Missing Wasm binary at ${SIM_SIMD128_WASM_PATH}`);
      }
      ctx.skip('gerry_sim_simd128.wasm not present before build:wasm');
      return;
    }

    const wasmBytes = readFileSync(SIM_SIMD128_WASM_PATH);
    const core = new EngineRuntimeCore({
      canvas: makeStubCanvas(),
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: wasmBytes,
      skipDefaultStaticArchitectureMesh: true,
    });

    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgpu');
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);
    const setMetaSpy = vi.spyOn(core.renderer, 'setEntityMetaSource');

    const arenaSync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);
    const ssboAttr = {
      array: new Float32Array(RENDER_MAX_INSTANCES * 8),
      itemSize: 4,
      count: RENDER_MAX_INSTANCES * 2,
      clearUpdateRanges: vi.fn(),
      addUpdateRange: vi.fn(),
      needsUpdate: false,
    };
    const metaSsboAttr = {
      array: new Uint32Array(RENDER_ENTITY_META_MAX_ENTRIES),
      itemSize: 1,
      count: RENDER_ENTITY_META_MAX_ENTRIES,
      clearUpdateRanges: vi.fn(),
      addUpdateRange: vi.fn(),
      needsUpdate: false,
    };

    let capturedMetaSource: RenderEntityMetaSource | null | undefined;
    let lastSyncVisible = 0;
    let lastUploadedBytes = 0;

    vi.spyOn(core.renderer, 'renderFromWasm').mockImplementation((wasmMem, headerOffset, opts) => {
      capturedMetaSource = opts?.metaSource;
      const syncRes = arenaSync.sync(wasmMem, headerOffset, {
        isWebGPU: true,
        renderer: null,
        ssboAttr: ssboAttr as never,
        webglDataTex: null,
        taaActive: true,
        metaSsboAttr: metaSsboAttr as never,
        metaSource: opts?.metaSource,
      });
      lastSyncVisible = syncRes.visibleInstanceCount;
      lastUploadedBytes = syncRes.uploadedBytes;
      return syncRes;
    });

    try {
      await core.init();
      const sim = core.wasmExports!;
      expect(sim).not.toBeNull();
      expect(SimFeatureId.RenderEntityMeta).toBe(11);
      expect(setMetaSpy).toHaveBeenCalledTimes(1);

      const wiredSource = setMetaSpy.mock.calls[0]?.[0] ?? null;
      const info = resolveRenderEntityMetaSource(sim.memory, wiredSource);
      expect(info.available).toBe(true);
      expect(info.version).toBe(RENDER_META_ABI_VERSION);
      expect(info.entryCount).toBe(RENDER_ENTITY_META_MAX_ENTRIES);
      expect(info.byteOffset % 64).toBe(0);

      core.stepSingleFrame(1 / 60);
      expect(capturedMetaSource).toBe(wiredSource);
      expect(lastSyncVisible).toBeGreaterThan(0);
      expect(lastUploadedBytes).toBeGreaterThanOrEqual(lastSyncVisible * 4);
      expect(metaSsboAttr.addUpdateRange).toHaveBeenCalledWith(0, lastSyncVisible);

      const metaView = arenaSync.currentEntityMetaView!;
      expect(metaView).not.toBeNull();
      const word0 = metaView[0]!;
      expect(decodeRenderEntityIndex(word0)).toBeLessThan(51_200);
      expect(decodeRenderEntityPoseEpoch(word0)).toBeGreaterThanOrEqual(1);
    } finally {
      await core.dispose();
    }
  });
});
