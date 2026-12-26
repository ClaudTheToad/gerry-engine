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
      noBoot: false,
    });

    expect(
      parseEngineUrlFlags('?forceWebGL=1&forceModeB=true&forceSimd128=1&preset=high&noBoot=1'),
    ).toEqual({
      forceWebGL: true,
      forceModeB: true,
      forceSimd128: true,
      quality: 'high-60hz',
      disablePostProcessing: false,
      disableHud: false,
      noBoot: true,
    });
  });

  it('resolves base-aware Wasm URLs safely for root and GitHub Pages subpath deployments (with & without trailing slash)', () => {
    const rootWin = { location: { href: 'http://127.0.0.1:4173/' } } as unknown as Window;
    expect(resolveWasmBaseUrl(rootWin)).toBe('http://127.0.0.1:4173/wasm');

    const ghPagesWin = {
      location: { href: 'https://owner.github.io/3.engine/' },
    } as unknown as Window;
    expect(resolveWasmBaseUrl(ghPagesWin, './wasm')).toBe('https://owner.github.io/3.engine/wasm');
    expect(resolveWasmBaseUrl(ghPagesWin, 'wasm/')).toBe('https://owner.github.io/3.engine/wasm');

    // Repo subpath with a dot (`3.engine`) and NO trailing slash MUST NOT drop `/3.engine`!
    const noTrailingSlashWin = {
      location: { href: 'https://owner.github.io/3.engine' },
    } as unknown as Window;
    expect(resolveWasmBaseUrl(noTrailingSlashWin, undefined, './')).toBe(
      'https://owner.github.io/3.engine/wasm',
    );
    expect(resolveWasmBaseUrl(noTrailingSlashWin, undefined, '/3.engine')).toBe(
      'https://owner.github.io/3.engine/wasm',
    );

    const indexHtmlWin = {
      location: { href: 'https://owner.github.io/3.engine/index.html?forceWebGL=1' },
    } as unknown as Window;
    expect(resolveWasmBaseUrl(indexHtmlWin, undefined, './')).toBe(
      'https://owner.github.io/3.engine/wasm',
    );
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
    expect(caps.supportsSimd128).toBe(true);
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

    // Grow Wasm memory *during* sim_step_frame -> detected immediately on that SAME frame (zero 1-frame lag)!
    fakeSim.sim_step_frame.mockImplementationOnce(() => {
      wasmMem.grow(1);
      return 0;
    });
    core.stepSingleFrame(0.016);
    expect(core.getMetricsSnapshot().memoryGrowCount).toBe(2);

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

  it('queues pre-init resizes, toggles HUD, suspends loop while hidden/paused, and falls back from relaxed to simd128 Wasm', async () => {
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
      simWasmBaseUrl: 'http://127.0.0.1/wasm',
      forceWebGL: true,
      enableHud: true,
    });

    // HUD toggling updates persisted pre-init state and propagates cleanly
    expect(core.isHudEnabled()).toBe(true);
    expect(core.toggleHud()).toBe(false);
    expect(core.isHudEnabled()).toBe(false);
    core.setHudEnabled(true);
    expect(core.isHudEnabled()).toBe(true);

    // Pre-init resize is buffered and applied cleanly inside init()
    core.resize(1920, 1080, 1.5);
    const resizeSpy = vi.spyOn(core.renderer, 'resize');
    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
    vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
      frameIndex: 0,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 7.5, 30],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1],
    });

    // Load real simd128 Wasm while forcing relaxed Wasm URL to 404 -> verifies automatic simd128 fallback!
    const simdWasmBytes = readFileSync(
      resolve(import.meta.dirname, '../../abi/wasm/engine_sim_simd128.wasm'),
    );
    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('engine_sim_relaxed.wasm')) {
        return new Response(null, { status: 404, statusText: 'Not Found' });
      }
      return new Response(simdWasmBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/wasm' },
      });
    }) as unknown as typeof fetch;

    try {
      const backend = await core.init();
      expect(backend).toBe('webgl2');
      expect(core.simdTier).toBe('simd128');
      expect(requestedUrls.some((u) => u.endsWith('engine_sim_simd128.wasm'))).toBe(true);
      expect(resizeSpy).toHaveBeenCalledWith(1920, 1080, 1.5);

      // Loop suspension while hidden: startLoop() with hidden=true must NOT schedule spin timers
      vi.useFakeTimers();
      try {
        const stepSpy = vi.spyOn(core, 'stepSingleFrame').mockImplementation(() => {});
        core.setVisibilityHidden(true);
        core.startLoop();
        vi.advanceTimersByTime(100);
        expect(stepSpy).not.toHaveBeenCalled();

        // Unhiding kicks the loop back on immediately
        core.setVisibilityHidden(false);
        vi.advanceTimersByTime(25);
        expect(stepSpy).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      globalThis.fetch = origFetch;
      vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);
      await core.dispose();
    }
  });

  it('serializes worker messages and replies with ERROR (with requestId) if REQUEST_METRICS arrives before INIT', async () => {
    const workerSrc = readFileSync(
      resolve(import.meta.dirname, '../src/engine.worker.ts'),
      'utf8',
    );
    expect(workerSrc).toContain('messageQueue');
    expect(workerSrc).toContain('sessionGeneration');
    expect(workerSrc).toContain("case 'TOGGLE_HUD'");
    expect(workerSrc).toContain("case 'AUDIO_SUSPENDED'");

    // Dynamically import worker against globalThis worker scope (`workerSelf = globalThis`)
    const posted: unknown[] = [];
    const g = globalThis as unknown as {
      onmessage?: ((ev: MessageEvent) => void) | null;
      postMessage?: (msg: unknown) => void;
    };
    const prevOnMessage = g.onmessage;
    const prevPostMessage = g.postMessage;
    g.onmessage = null;
    g.postMessage = (msg: unknown) => {
      posted.push(msg);
    };

    try {
      vi.resetModules();
      await import('../src/engine.worker');
      expect(typeof g.onmessage).toBe('function');

      g.onmessage!({
        data: { type: 'REQUEST_METRICS', requestId: 77 },
      } as MessageEvent);

      await vi.waitFor(() => expect(posted.length).toBe(1));
      expect(posted[0]).toMatchObject({
        type: 'ERROR',
        requestId: 77,
      });
    } finally {
      g.onmessage = prevOnMessage;
      g.postMessage = prevPostMessage;
    }
  });

  it('fails fast before fetching Wasm when supportsWasmSimd128() is false', async () => {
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
      simWasmBaseUrl: 'http://127.0.0.1/wasm',
      forceWebGL: true,
    });

    const validateSpy = vi.spyOn(WebAssembly, 'validate').mockReturnValue(false);
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      await expect(core.init()).rejects.toThrow(/SIMD128/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      validateSpy.mockRestore();
      globalThis.fetch = origFetch;
    }
  });

  it('fetches simulation Wasm at most once per URL (even on 404 or non-wasm MIME) and disposes renderer on partial init failure', async () => {
    const offscreenStub = {
      width: 640,
      height: 360,
      addEventListener: () => {},
      removeEventListener: () => {},
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    const simdWasmBytes = readFileSync(
      resolve(import.meta.dirname, '../../abi/wasm/engine_sim_simd128.wasm'),
    );

    // 1. Non-`application/wasm` MIME response succeeds with exactly ONE fetch (no duplicate fallback fetch)
    const coreOk = new EngineRuntimeCore({
      canvas: offscreenStub,
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBaseUrl: 'http://127.0.0.1/wasm',
      forceSimd128: true,
      forceWebGL: true,
    });

    vi.spyOn(coreOk.renderer, 'init').mockResolvedValue('webgl2');
    vi.spyOn(coreOk.renderer, 'renderFromWasm').mockReturnValue({
      frameIndex: 0,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 7.5, 30],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1],
    });
    vi.spyOn(coreOk.renderer, 'dispose').mockResolvedValue(undefined);

    const origFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async () => {
      return new Response(simdWasmBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      await coreOk.init();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      await coreOk.dispose();
    }

    // 2. HTTP 404 on forced simd128 triggers exactly ONE fetch and disposes initialized renderer cleanly
    const coreFail = new EngineRuntimeCore({
      canvas: offscreenStub,
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBaseUrl: 'http://127.0.0.1/wasm',
      forceSimd128: true,
      forceWebGL: true,
    });

    vi.spyOn(coreFail.renderer, 'init').mockResolvedValue('webgl2');
    const disposeFailSpy = vi.spyOn(coreFail.renderer, 'dispose').mockResolvedValue(undefined);
    const fetch404Spy = vi.fn(async () => new Response(null, { status: 404, statusText: 'Not Found' }));
    globalThis.fetch = fetch404Spy as unknown as typeof fetch;

    try {
      await expect(coreFail.init()).rejects.toThrow(/HTTP 404/);
      expect(fetch404Spy).toHaveBeenCalledTimes(1);
      expect(disposeFailSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('re-culls visible instances via sim_step_frame(0) when resized while paused', () => {
    vi.useFakeTimers();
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
      sim_total_entity_count: () => 50_000,
      sim_awake_body_count: () => 100,
      sim_tick_count: () => 10,
      sim_visible_instance_count: () => 12_345,
      sim_active_bucket_count: () => 12,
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

    const renderFromWasmSpy = vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
      frameIndex: 2,
      interpAlpha: 0,
      visibleInstanceCount: 12_345,
      activeBucketCount: 12,
      bufferRebound: false,
      uploadedBytes: 1024,
      activeWebGL2Rows: 1,
      cameraPosition: [0, 7.5, 30],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1],
    });
    const renderCurrentSpy = vi
      .spyOn(core.renderer, 'renderCurrentScene')
      .mockImplementation(() => {});

    try {
      core.setPaused(true);
      core.startLoop();
      vi.advanceTimersByTime(25);
      expect(renderCurrentSpy).toHaveBeenCalledTimes(1);
      expect(fakeSim.sim_step_frame).not.toHaveBeenCalled();

      // Resize while paused -> updates Wasm projection, runs dt=0 frustum cull, and renders via renderFromWasm
      core.resize(1920, 800, 1);
      vi.advanceTimersByTime(25);

      expect(fakeSim.sim_set_camera_projection).toHaveBeenCalled();
      expect(fakeSim.sim_step_frame).toHaveBeenCalledWith(0);
      expect(renderFromWasmSpy).toHaveBeenCalledTimes(1);
    } finally {
      core.stopLoop();
      vi.useRealTimers();
    }
  });
});
