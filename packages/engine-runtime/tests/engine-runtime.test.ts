import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SabSpscAudioTransport } from '@3engine/audio-host';
import { LocalBufferInputTransport } from '@3engine/platform-input';
import {
  ENGINE_RUNTIME_INPUT_BYTES,
  EngineRuntimeCore,
  detectEngineHostCapabilities,
  parseEngineUrlFlags,
  resolveWasmBaseUrl,
} from '../src/index';

describe('@3engine/engine-runtime isometric core & URL configuration', () => {
  it('parses URL query overrides for WebGL2, Mode B, SIMD128, and quality presets', () => {
    expect(parseEngineUrlFlags('')).toEqual({
      forceWebGL: false,
      forceModeB: false,
      forceSimd128: false,
      quality: 'competitive-120hz',
      disablePostProcessing: false,
      disableHud: false,
    });

    expect(
      parseEngineUrlFlags('?forceWebGL=1&forceModeB=true&forceSimd128=1&preset=high'),
    ).toEqual({
      forceWebGL: true,
      forceModeB: true,
      forceSimd128: true,
      quality: 'high-60hz',
      disablePostProcessing: false,
      disableHud: false,
    });
  });

  it('resolves base-aware Wasm URLs safely for root and GitHub Pages subpath deployments', () => {
    const rootWin = { location: { href: 'http://127.0.0.1:4173/' } } as unknown as Window;
    expect(resolveWasmBaseUrl(rootWin)).toBe('http://127.0.0.1:4173/wasm');

    const ghPagesWin = {
      location: { href: 'https://owner.github.io/3.engine/' },
    } as unknown as Window;
    expect(resolveWasmBaseUrl(ghPagesWin, './wasm')).toBe('https://owner.github.io/3.engine/wasm');
    expect(resolveWasmBaseUrl(ghPagesWin, 'wasm/')).toBe('https://owner.github.io/3.engine/wasm');
  });

  it('detects Mode A vs Mode B capabilities accurately from global scope', () => {
    expect(ENGINE_RUNTIME_INPUT_BYTES).toBe(64);

    const mockIsolatedScope = {
      crossOriginIsolated: true,
      navigator: { gpu: {} },
    } as unknown as typeof globalThis;
    const caps = detectEngineHostCapabilities(mockIsolatedScope);
    expect(caps.crossOriginIsolated).toBe(true);
    expect(caps.supportsWebGPU).toBe(true);
    expect(caps.supportsRelaxedSimd).toBe(true);

    const nonIsolatedScope = {
      crossOriginIsolated: false,
      navigator: {},
    } as unknown as typeof globalThis;
    const fallbackCaps = detectEngineHostCapabilities(nonIsolatedScope);
    expect(fallbackCaps.crossOriginIsolated).toBe(false);
    expect(fallbackCaps.mode).toBe('mode-b-mainthread-fallback');
  });

  it('enforces zero DOM (window/document) coupling inside isometric runtime-core.ts', () => {
    const coreSource = readFileSync(
      resolve(import.meta.dirname, '../src/runtime-core.ts'),
      'utf8',
    );
    // Strip comments before checking identifier tokens
    const codeOnly = coreSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bwindow\b/);
    expect(codeOnly).not.toMatch(/\bdocument\b/);
  });

  it('increments memoryGrowCount exactly once per Wasm memory growth and awaits async renderer dispose', async () => {
    const offscreenStub = {
      width: 640,
      height: 360,
      addEventListener: () => {},
      removeEventListener: () => {},
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    const core = new EngineRuntimeCore({
      canvas: offscreenStub,
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      forceWebGL: true,
    });

    const wasmMem = new WebAssembly.Memory({ initial: 2, maximum: 8 });
    const fakeSim = {
      memory: wasmMem,
      sim_init: vi.fn(),
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 64,
      sim_audio_outbox_ptr: () => 128,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: vi.fn(() => 0),
      sim_step: vi.fn(() => 0),
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 10,
      sim_awake_body_count: () => 2,
      sim_tick_count: () => 1,
      sim_visible_instance_count: () => 0,
      sim_active_bucket_count: () => 0,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
    };

    const internal = core as unknown as {
      simExports: typeof fakeSim;
      lastWasmBuffer: ArrayBufferLike;
      lastWasmBytes: number;
    };
    internal.simExports = fakeSim;
    internal.lastWasmBuffer = wasmMem.buffer;
    internal.lastWasmBytes = wasmMem.buffer.byteLength;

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
    const disposeSpy = vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);

    core.stepSingleFrame(0.016);
    expect(core.getMetricsSnapshot().memoryGrowCount).toBe(0);

    // Grow Wasm memory once -> memoryGrowCount increments to 1, and stays 1 on subsequent frames!
    wasmMem.grow(1);
    core.stepSingleFrame(0.016);
    core.stepSingleFrame(0.016);
    core.stepSingleFrame(0.016);
    expect(core.getMetricsSnapshot().memoryGrowCount).toBe(1);
    expect(renderSpy).toHaveBeenCalledTimes(4);

    await core.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('skips cold startup warmup frames (< 6) and normalizes multi-tick catch-up simStepMs per tick', () => {
    const offscreenStub = {
      width: 640,
      height: 360,
      addEventListener: () => {},
      removeEventListener: () => {},
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    const core = new EngineRuntimeCore({
      canvas: offscreenStub,
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      forceWebGL: true,
    });

    const wasmMem = new WebAssembly.Memory({ initial: 2, maximum: 2 });
    let tickCounter = 0;
    let fakeNowMs = 0;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNowMs);

    const fakeSim = {
      memory: wasmMem,
      sim_init: vi.fn(),
      sim_input_ptr: () => 0,
      sim_input_state_ptr: () => 0,
      sim_render_header_ptr: () => 64,
      sim_audio_outbox_ptr: () => 128,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: vi.fn((dt: number) => {
        if (dt >= 0.05) {
          // Simulate a 3-tick catch-up taking 9.0 ms total -> 3.0 ms per tick
          tickCounter += 3;
          fakeNowMs += 9.0;
        } else {
          tickCounter += 1;
          fakeNowMs += 2.5;
        }
        return 0;
      }),
      sim_step: vi.fn(() => 0),
      sim_set_camera_projection: vi.fn(),
      sim_total_entity_count: () => 10,
      sim_awake_body_count: () => 2,
      sim_tick_count: () => tickCounter,
      sim_visible_instance_count: () => 0,
      sim_active_bucket_count: () => 0,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
    };

    const internal = core as unknown as {
      simExports: typeof fakeSim;
      lastWasmBuffer: ArrayBufferLike;
      lastWasmBytes: number;
    };
    internal.simExports = fakeSim;
    internal.lastWasmBuffer = wasmMem.buffer;
    internal.lastWasmBytes = wasmMem.buffer.byteLength;

    vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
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

    try {
      // Cold warmup frames 0..5 (including heavy 9ms startup catch-up) MUST NOT populate oddTickSampleCount
      for (let f = 0; f < 6; f++) {
        core.stepSingleFrame(0.051);
      }
      expect(core.getMetricsSnapshot().oddTickSampleCount).toBe(0);

      // Frame 6: 3-tick catch-up taking 9.0 ms -> normalized to 3.0 ms/tick
      core.stepSingleFrame(0.051);
      const m = core.getMetricsSnapshot();
      expect(m.oddTickSampleCount).toBe(1);
      expect(m.p95SimStepMs).toBeCloseTo(3.0, 4);
    } finally {
      perfSpy.mockRestore();
    }
  });
});
