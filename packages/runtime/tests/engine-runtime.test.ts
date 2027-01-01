import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  DEBUG_MASK_ALL,
  INPUT_FRAME_STATE_BYTES,
  supportsWasmRelaxedSimd,
  supportsWasmSimd128,
} from '@gerry-engine/abi';
import {
  ENGINE_RUNTIME_INPUT_BYTES,
  EngineRuntimeCore,
  detectEngineHostCapabilities,
  parseEngineUrlFlags,
  resolveAiBudgetPreset,
  resolveAiQualityTier,
  resolveWasmBaseUrl,
} from '../src/index';

describe('@gerry-engine/runtime isometric core & URL configuration', () => {
  it('parses URL query overrides for WebGL2, Mode B, SIMD128, and quality presets', () => {
    expect(parseEngineUrlFlags('')).toEqual({
      forceWebGL: false,
      forceModeB: false,
      forceSimd128: false,
      quality: 'competitive-120hz',
      aiQuality: 'auto',
      disablePostProcessing: false,
      disableHud: false,
      noBoot: false,
      mode: 'stress',
      difficulty: 'normal',
      seed: null,
      nav: false,
      navdebug: false,
      debugDraw: false,
      debugMask: DEBUG_MASK_ALL,
      debug: null,
      replay: null,
      e2e: false,
      inspector: false,
      lockCull: false,
      polish: true,
      governor: 'auto-mobile-only',
    });

    expect(
      parseEngineUrlFlags(
        '?forceWebGL=1&forceModeB=true&forceSimd128=1&preset=high&noBoot=1&mode=slice&difficulty=stress&seed=42&nav=1&navdebug=1&debug=collision&replay=run1&e2e=1',
      ),
    ).toEqual({
      forceWebGL: true,
      forceModeB: true,
      forceSimd128: true,
      quality: 'high-60hz',
      aiQuality: 'desktop',
      disablePostProcessing: false,
      disableHud: false,
      noBoot: true,
      mode: 'slice',
      difficulty: 'stress',
      seed: 42,
      nav: true,
      navdebug: true,
      debugDraw: false,
      debugMask: DEBUG_MASK_ALL,
      debug: 'collision',
      replay: 'run1',
      e2e: true,
      inspector: false,
      lockCull: false,
      polish: true,
      governor: 'auto-mobile-only',
    });

    expect(
      parseEngineUrlFlags('?lockCull=1&polish=0&governor=off'),
    ).toMatchObject({
      lockCull: true,
      polish: false,
      governor: 'off',
    });

    expect(
      parseEngineUrlFlags('?lockCull=true&polish=off&governor=all'),
    ).toMatchObject({
      lockCull: true,
      polish: false,
      governor: 'auto-all',
    });

    expect(parseEngineUrlFlags('?governor=mobile').governor).toBe('auto-mobile-only');

    const mobileFlags = parseEngineUrlFlags('?preset=mobile&debug=ai&debugMask=17');
    expect(mobileFlags.quality).toBe('mobile-balanced');
    expect(mobileFlags.aiQuality).toBe('mobile');
    expect(mobileFlags.debugDraw).toBe(true);
    expect(mobileFlags.debugMask).toBe(17);

    const ultraFlags = parseEngineUrlFlags('?preset=ultra&aiQuality=ultra');
    expect(ultraFlags.aiQuality).toBe('ultra');
    expect(resolveAiBudgetPreset('mobile').preset.maxAgents).toBe(2048);
    expect(resolveAiBudgetPreset('ultra').preset.maxAgents).toBe(51200);
    expect(
      resolveAiQualityTier('auto', 'competitive-120hz', {
        navigator: { hardwareConcurrency: 32 },
      } as unknown as typeof globalThis),
    ).toBe('ultra');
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
      abiVersion: 0x0004_0000,
      frameIndex: 0,
      frameEpoch: 0,
      simTick: 0,
      totalEntityCount: 0,
      frameFlags: 0,
      entityMetaByteOffset: 0,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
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

    // Load real simd128 Wasm while forcing relaxed Wasm URL to 404 -> verifies automatic simd128 fallback!
    const simdWasmBytes = readFileSync(
      resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
    );
    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('gerry_sim_relaxed.wasm')) {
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
      expect(requestedUrls.some((u) => u.endsWith('gerry_sim_simd128.wasm'))).toBe(true);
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
    const sessionSrc = readFileSync(
      resolve(import.meta.dirname, '../src/worker-session.ts'),
      'utf8',
    );
    expect(workerSrc).toContain('attachEngineWorkerSession');
    expect(sessionSrc).toContain('messageQueue');
    expect(sessionSrc).toContain('sessionGeneration');
    expect(sessionSrc).toContain("case 'TOGGLE_HUD'");
    expect(sessionSrc).toContain("case 'AUDIO_SUSPENDED'");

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
      resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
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
      abiVersion: 0x0004_0000,
      frameIndex: 0,
      frameEpoch: 0,
      simTick: 0,
      totalEntityCount: 0,
      frameFlags: 0,
      entityMetaByteOffset: 0,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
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
      abiVersion: 0x0004_0000,
      frameIndex: 2,
      frameEpoch: 2,
      simTick: 2,
      totalEntityCount: 0,
      frameFlags: 0,
      entityMetaByteOffset: 0,
      interpAlpha: 0,
      visibleInstanceCount: 12_345,
      activeBucketCount: 12,
      bufferRebound: false,
      uploadedBytes: 1024,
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
    const renderCurrentSpy = vi
      .spyOn(core.renderer, 'renderCurrentScene')
      .mockImplementation(() => {});

    try {
      core.setPaused(true);
      core.startLoop();
      vi.advanceTimersByTime(25);
      expect(renderCurrentSpy).toHaveBeenCalledTimes(1);
      expect(fakeSim.sim_step_frame).not.toHaveBeenCalled();

      // Resize while paused -> zeroes Wasm InputFrameState, updates projection, runs dt=0 frustum cull, and renders via renderFromWasm
      new Uint8Array(wasmMem.buffer, 0, 64).fill(0xab);
      core.resize(1920, 800, 1);
      vi.advanceTimersByTime(25);

      expect(fakeSim.sim_set_camera_projection).toHaveBeenCalled();
      expect(fakeSim.sim_step_frame).toHaveBeenCalledWith(0);
      expect(Array.from(new Uint8Array(wasmMem.buffer, 0, 64)).every((b) => b === 0)).toBe(true);
      expect(renderFromWasmSpy).toHaveBeenCalledTimes(1);
    } finally {
      core.stopLoop();
      vi.useRealTimers();
    }
  });

  it('seeds smoothedFps from first valid rAF sample without 120-FPS bias, clamps >=250ms hitches, and uses rAF timestamp domain', () => {
    const rafCallbacks: Array<(ts: number) => void> = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();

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
    const stepSpy = vi.spyOn(core, 'stepSingleFrame').mockImplementation(() => {});

    try {
      core.startLoop();
      // Frame 0: rAF timestamp (even if behind performance.now()) seeds clock cleanly with dt = 0
      rafCallbacks.shift()!(1000);
      expect(stepSpy).toHaveBeenLastCalledWith(0);

      // Frame 1: 16.667ms later -> smoothedFps seeds directly at ~60 FPS (NOT 114/84 FPS!)
      rafCallbacks.shift()!(1016.6667);
      const m60 = core.getMetricsSnapshot();
      expect(m60.fps).toBeCloseTo(60, 0);
      expect(m60.frameTimeMs).toBeCloseTo(16.6667, 2);

      // Frame 2: 400ms hitch -> recorded as clamped 250ms (NOT dropped silently!)
      rafCallbacks.shift()!(1416.6667);
      const mHitch = core.getMetricsSnapshot();
      expect(mHitch.frameTimeMs).toBe(250);
    } finally {
      core.stopLoop();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('exercises engine.worker.ts sessionGeneration mid-INIT DISPOSE cancellation and RESIZE/PAUSE/VISIBILITY/SET_BUS_GAIN/TOGGLE_HUD handlers', async () => {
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
      const runtimeCoreMod = await import('../src/runtime-core');
      let resolveFirstInit!: (b: 'webgl2') => void;
      const initSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'init')
        .mockImplementationOnce(
          () =>
            new Promise<'webgl2'>((r) => {
              resolveFirstInit = r;
            }),
        )
        .mockResolvedValueOnce('webgl2');
      const startLoopSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'startLoop')
        .mockImplementation(() => {});
      const resizeSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'resize')
        .mockImplementation(() => {});
      const pauseSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setPaused')
        .mockImplementation(() => {});
      const visSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setVisibilityHidden')
        .mockImplementation(() => {});
      const busSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setBusGain')
        .mockImplementation(() => {});
      const toggleHudSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'toggleHud')
        .mockReturnValue(false);
      const setHudSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'setHudEnabled')
        .mockImplementation(() => {});
      const probeSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'probeAssetStreaming')
        .mockResolvedValue({
          loadersInitialized: true,
          ktx2: {
            width: 4,
            height: 4,
            format: 1023,
            mipLevels: 1,
            streamedVramBytes: 64,
          },
        });
      const disposeSpy = vi
        .spyOn(runtimeCoreMod.EngineRuntimeCore.prototype, 'dispose')
        .mockResolvedValue(undefined);

      await import('../src/engine.worker');

      const dummyCanvas = {
        width: 640,
        height: 360,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as OffscreenCanvas;
      const inputSab = new SharedArrayBuffer(64);

      // 1. Mid-INIT DISPOSE increments sessionGeneration -> cancels INIT without posting READY and disposes nextCore
      g.onmessage!({
        data: {
          type: 'INIT',
          canvas: dummyCanvas,
          width: 640,
          height: 360,
          pixelRatio: 1,
          inputSab,
          audioRingSab: null,
          simWasmBaseUrl: 'http://127.0.0.1/wasm',
          forceSimd128: true,
          forceWebGL: true,
          quality: 'competitive-120hz',
          enablePostProcessing: true,
          enableHud: true,
          audioSuspended: false,
        },
      } as MessageEvent);

      await vi.waitFor(() => expect(initSpy).toHaveBeenCalledTimes(1));
      g.onmessage!({ data: { type: 'DISPOSE' } } as MessageEvent);
      resolveFirstInit('webgl2');

      await vi.waitFor(() =>
        expect(posted.some((m) => (m as { type?: string }).type === 'DISPOSED')).toBe(true),
      );
      expect(posted.some((m) => (m as { type?: string }).type === 'READY')).toBe(false);
      expect(disposeSpy).toHaveBeenCalledTimes(1);

      // 2. Clean second INIT + all runtime control messages
      g.onmessage!({
        data: {
          type: 'INIT',
          canvas: dummyCanvas,
          width: 640,
          height: 360,
          pixelRatio: 1,
          inputSab,
          audioRingSab: null,
          simWasmBaseUrl: 'http://127.0.0.1/wasm',
          forceSimd128: true,
          forceWebGL: true,
          quality: 'competitive-120hz',
          enablePostProcessing: true,
          enableHud: true,
          audioSuspended: false,
        },
      } as MessageEvent);

      await vi.waitFor(() =>
        expect(posted.some((m) => (m as { type?: string }).type === 'READY')).toBe(true),
      );
      expect(startLoopSpy).toHaveBeenCalledTimes(1);

      g.onmessage!({ data: { type: 'RESIZE', width: 1280, height: 720, pixelRatio: 1.5 } } as MessageEvent);
      g.onmessage!({ data: { type: 'PAUSE', paused: true } } as MessageEvent);
      g.onmessage!({ data: { type: 'VISIBILITY', hidden: true } } as MessageEvent);
      g.onmessage!({ data: { type: 'SET_BUS_GAIN', busId: 2, linearGain: 0.5 } } as MessageEvent);
      g.onmessage!({ data: { type: 'TOGGLE_HUD' } } as MessageEvent);
      g.onmessage!({ data: { type: 'TOGGLE_HUD', enabled: true } } as MessageEvent);
      g.onmessage!({ data: { type: 'REQUEST_METRICS', requestId: 99 } } as MessageEvent);
      g.onmessage!({
        data: {
          type: 'PROBE_ASSET_STREAMING',
          requestId: 100,
          request: { ktx2Url: 'http://127.0.0.1/e2e-assets/test.ktx2' },
        },
      } as MessageEvent);

      await vi.waitFor(() =>
        expect(
          posted.some(
            (m) =>
              (m as { type?: string; requestId?: number }).type === 'ASSET_STREAMING_PROBE' &&
              (m as { requestId?: number }).requestId === 100,
          ),
        ).toBe(true),
      );

      g.onmessage!({ data: { type: 'DISPOSE' } } as MessageEvent);
      await vi.waitFor(() => expect(disposeSpy).toHaveBeenCalledTimes(2));

      expect(resizeSpy).toHaveBeenCalledWith(1280, 720, 1.5);
      expect(pauseSpy).toHaveBeenCalledWith(true);
      expect(visSpy).toHaveBeenCalledWith(true);
      expect(busSpy).toHaveBeenCalledWith(2, 0.5);
      expect(toggleHudSpy).toHaveBeenCalledOnce();
      expect(setHudSpy).toHaveBeenCalledWith(true);
      expect(probeSpy).toHaveBeenCalledWith({ ktx2Url: 'http://127.0.0.1/e2e-assets/test.ktx2' });
    } finally {
      g.onmessage = prevOnMessage;
      g.postMessage = prevPostMessage;
    }
  });

  it('forwards renderer onDeviceLost (recoverable/destroyed) & onContextRestored (requiresReinit) to onRuntimeError and cleans up probeAssetStreaming', async () => {
    const errors: Error[] = [];
    const deviceLostEvents: Array<{ recovered: boolean; reason?: string; api: string }> = [];
    const canvasListeners = new Map<string, () => void>();
    const mockCanvas = {
      width: 640,
      height: 360,
      addEventListener: (type: string, fn: () => void) => {
        canvasListeners.set(type, fn);
      },
      removeEventListener: (type: string) => {
        canvasListeners.delete(type);
      },
    } as unknown as HTMLCanvasElement;

    const core = new EngineRuntimeCore({
      canvas: mockCanvas,
      width: 640,
      height: 360,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      forceWebGL: true,
      onDeviceLost: (ev) => deviceLostEvents.push(ev),
      onRuntimeError: (err) => errors.push(err),
    });

    // Recoverable device.lost triggers in-worker renderer reconstruction instead of stopping unconditionally
    const origRebuiltInit = vi
      .spyOn(core.renderer, 'dispose')
      .mockResolvedValue(undefined);
    const rendererCtor = core.renderer.constructor as {
      prototype: { init: (opts?: unknown) => Promise<'webgpu' | 'webgl2'> };
    };
    const rebuiltInitSpy = vi
      .spyOn(rendererCtor.prototype, 'init')
      .mockResolvedValue('webgl2');

    const innerRenderer = core.renderer.renderer as unknown as {
      onDeviceLost?: (info: { api?: string; message?: string; reason?: string | null }) => void;
    };
    innerRenderer.onDeviceLost?.({
      api: 'webgl2',
      message: 'Context lost by GPU reset',
      reason: 'unknown',
    });
    await vi.waitFor(() => expect(deviceLostEvents.length).toBeGreaterThanOrEqual(1));
    expect(deviceLostEvents[0]?.recovered).toBe(true);
    expect(errors.length).toBe(0);
    expect(core.getMetricsSnapshot().gpuDeviceRecoveryCount).toBe(1);

    // WebGL context restored triggers recovery cleanly as well
    canvasListeners.get('webglcontextrestored')?.();
    await vi.waitFor(() => expect(deviceLostEvents.length).toBeGreaterThanOrEqual(2));
    expect(deviceLostEvents[1]?.reason).toBe('context-restored');
    expect(deviceLostEvents[1]?.recovered).toBe(true);

    // Non-recoverable ('destroyed') device.lost stops loop and surfaces fatal onRuntimeError
    innerRenderer.onDeviceLost?.({
      api: 'webgpu',
      message: 'Explicitly destroyed',
      reason: 'destroyed',
    });
    expect(errors[0]?.message).toContain('GPU device lost (webgpu)');
    expect(errors[0]?.message).toContain('GPU device destroyed');
    origRebuiltInit.mockRestore();
    rebuiltInitSpy.mockRestore();

    // Exercise probeAssetStreaming() across both KTX2 & GLB paths and verify resource disposal
    const closeBitmapSpy = vi.fn();
    const disposeTexSpy = vi.fn();
    const disposeMatSpy = vi.fn();
    const disposeGeomSpy = vi.fn();
    vi.spyOn(core.renderer.streamer, 'enqueueKtx2Stream').mockResolvedValue({
      image: { width: 4, height: 4 },
      format: 1023,
      mipmaps: [{ width: 4, height: 4 }],
    } as never);
    vi.spyOn(core.renderer.streamer, 'streamedVramBytes', 'get').mockReturnValue(64);
    vi.spyOn(core.renderer.streamer, 'isLoadersInitialized', 'get').mockReturnValue(true);
    vi.spyOn(core.renderer.streamer, 'loadGltf').mockResolvedValue({
      scene: {
        traverse(cb: (obj: unknown) => void) {
          cb({
            isMesh: true,
            geometry: { dispose: disposeGeomSpy },
            material: {
              map: {
                isTexture: true,
                image: { width: 2, height: 2, close: closeBitmapSpy },
                dispose: disposeTexSpy,
              },
              dispose: disposeMatSpy,
            },
          });
        },
      },
    } as never);

    const probe = await core.probeAssetStreaming({
      ktx2Url: 'http://127.0.0.1/e2e-assets/test.ktx2',
      glbUrl: 'http://127.0.0.1/e2e-assets/test.glb',
    });
    expect(probe.loadersInitialized).toBe(true);
    expect(probe.ktx2).toEqual({
      width: 4,
      height: 4,
      format: 1023,
      mipLevels: 1,
      streamedVramBytes: 64,
    });
    expect(probe.glb).toEqual({
      meshCount: 1,
      textureWidth: 2,
      textureHeight: 2,
      hasImageBitmap: false,
    });
    expect(disposeGeomSpy).toHaveBeenCalledOnce();
    expect(disposeMatSpy).toHaveBeenCalledOnce();
    expect(disposeTexSpy).toHaveBeenCalledOnce();
    expect(closeBitmapSpy).toHaveBeenCalledOnce();

    await core.dispose();
  });
});
