// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InputAction } from '@gerry-engine/abi';
import { attachFoundryShowcaseUi, buildSandboxModeUrl, type FoundryUiHandle } from '../src/showcase/foundry-ui';
import { createStaticBootCurtainController } from '../src/showcase/boot-curtain';
import { attachSector2dUi } from '../src/showcase/sector2d-ui';
import { formatTelemetryReadout } from '../src/showcase/showcase-controls';
import type { ParsedEngineUrlFlags } from '@gerry-engine/runtime/flags';

const SANDBOX_ROOT = resolve(import.meta.dirname, '..');

function makeDefaultFlags(inspector = true): ParsedEngineUrlFlags {
  return {
    forceWebGL: false,
    forceModeB: false,
    forceSimd128: false,
    quality: 'competitive-120hz',
    aiQuality: 'desktop',
    disablePostProcessing: false,
    disableHud: false,
    noBoot: false,
    mode: 'stress',
    difficulty: 'normal',
    seed: null,
    nav: false,
    navdebug: false,
    debugDraw: false,
    debugMask: 0x7ff,
    debug: null,
    replay: null,
    e2e: false,
    inspector,
    lockCull: false,
    polish: true,
    governor: 'auto-mobile-only',
  };
}

function makeMockFoundryHandle(inspectorOpenSpy?: ReturnType<typeof vi.fn>): {
  handle: FoundryUiHandle;
  pressedActions: number[];
  calls: Array<[string, unknown]>;
} {
  const pressedActions: number[] = [];
  const calls: Array<[string, unknown]> = [];
  const mockInspector = inspectorOpenSpy
    ? {
        isDisposed: false,
        snapshot: vi.fn(() => ({
          hostMode: 'worker-sab' as const,
          backend: 'webgpu' as const,
          simdTier: 'simd128' as const,
          paused: false,
          hudEnabled: true,
          debug: {
            navDebug: false,
            collisionDebug: false,
            debugDraw: { enabled: false, categoryMask: 0 },
          },
          metrics: {
            frameIndex: 1,
            fps: 120,
            simStepUs: 400,
            gpuEncodeUs: 300,
            vramTexturesBytes: 1024 * 1024,
            uploadBytesPerFrame: 4096,
            visibleInstances: 100,
            activeAudioVoices: 2,
            audioQuantumUs: 50,
            audioUnderruns: 0,
            lastAcousticRaysCast: 8,
            hostMode: 'worker-sab' as const,
            backend: 'webgpu' as const,
            simdTier: 'simd128' as const,
            memoryGrowCount: 0,
            totalEntities: 12288,
            awakeBodies: 18,
            activeBuckets: 4,
            wasmMemoryBytes: 33554432,
            oddTickSampleCount: 10,
            p95SimStepUs: 450,
            p95SimStepMs: 0.45,
            emittedAudioPacketsTotal: 1,
            cameraPosition: [0, 2, 20] as [number, number, number],
            cameraQuat: [0, 0, 0, 1] as [number, number, number, number],
            paused: false,
            drawCalls: 12,
            shaderErrors: 0,
          },
          navSnapshot: { info: { width: 64, height: 64, slotsLive: 15, flags: 1 } },
          aiSnapshot: { stats: { activeAgents: 16, attackTokensActive: 0, lodCounts: [4, 4, 8, 0] }, flightRecords: [] },
          uiState: new Float32Array(32),
          look: {
            preset: 'foundry-breach' as const,
            sky: { enabled: false, sunElevationDeg: 25, sunAzimuthDeg: 180, rayleigh: 1, mieCoefficient: 0.005, mieDirectionalG: 0.8, cloudCoverage: 0.3, cloudDensity: 0.5, cloudElevation: 1000, bakePmrem: false },
            sun: { color: '#ffffff', intensity: 2, shadowBias: -0.0005, shadowNormalBias: 0.02 },
            hemisphere: { skyColor: '#7dd3fc', groundColor: '#1e293b', intensity: 0.6 },
            ibl: { envIntensity: 1, applyBackground: false },
            fog: { mode: 'height' as const, color: '#0b1120', near: 10, far: 100, density: 0.01, baseHeight: 0, heightFalloff: 0.2, inscatterColor: '#38bdf8', inscatterPower: 8, maxOpacity: 0.9 },
            post: {
              toneMapping: 'agx' as const,
              exposure: 1,
              whiteBalance: [1, 1, 1] as [number, number, number],
              aaMode: 'smaa' as const,
              bloom: { enabled: true, mode: 'dual' as const, strength: 0.25, radius: 0.4, threshold: 0.9, smoothWidth: 0.2 },
              grade: { slope: [1, 1, 1] as [number, number, number], offset: [0, 0, 0] as [number, number, number], power: [1, 1, 1] as [number, number, number], saturation: 1, vignette: 0.1, vignetteSmoothness: 0.4, lutIntensity: 1 },
              gtao: { enabled: true, radius: 0.5, thickness: 1, scale: 1 },
            },
          },
        })),
        requestMetrics: vi.fn(async () => ({
          frameIndex: 1,
          fps: 120,
          simStepUs: 400,
          gpuEncodeUs: 300,
          vramTexturesBytes: 1024 * 1024,
          uploadBytesPerFrame: 4096,
          visibleInstances: 100,
          activeAudioVoices: 2,
          audioQuantumUs: 50,
          audioUnderruns: 0,
          lastAcousticRaysCast: 8,
        })),
        requestNavSnapshot: vi.fn(async () => ({ info: { width: 64, height: 64, slotsLive: 15, flags: 1 } })),
        requestAiSnapshot: vi.fn(async () => ({ stats: { activeAgents: 16, attackTokensActive: 0, lodCounts: [4, 4, 8, 0] }, flightRecords: [] })),
        requestWorldStateHash: vi.fn(async () => '0x0000000000001234'),
        subscribe: vi.fn(() => () => {}),
        setNavDebug: vi.fn(),
        setCollisionDebug: vi.fn(),
        setDebugDraw: vi.fn(),
        setGtaoEnabled: vi.fn(),
        setOverlaysVisible: vi.fn(),
        getLook: vi.fn(() => ({
          preset: 'foundry-breach',
          sky: { enabled: false, sunElevationDeg: 25, sunAzimuthDeg: 180, rayleigh: 1, mieCoefficient: 0.005, mieDirectionalG: 0.8, cloudCoverage: 0.3, cloudDensity: 0.5, cloudElevation: 1000, bakePmrem: false },
          sun: { color: '#ffffff', intensity: 2, shadowBias: -0.0005, shadowNormalBias: 0.02 },
          hemisphere: { skyColor: '#7dd3fc', groundColor: '#1e293b', intensity: 0.6 },
          ibl: { envIntensity: 1, applyBackground: false },
          fog: { mode: 'height', color: '#0b1120', near: 10, far: 100, density: 0.01, baseHeight: 0, heightFalloff: 0.2, inscatterColor: '#38bdf8', inscatterPower: 8, maxOpacity: 0.9 },
          post: {
            toneMapping: 'agx',
            exposure: 1,
            whiteBalance: [1, 1, 1],
            aaMode: 'smaa',
            bloom: { enabled: true, mode: 'dual', strength: 0.25, radius: 0.4, threshold: 0.9, smoothWidth: 0.2 },
            grade: { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], saturation: 1, vignette: 0.1, vignetteSmoothness: 0.4, lutIntensity: 1 },
            gtao: { enabled: true, radius: 0.5, thickness: 1, scale: 1 },
          },
        })),
        setLook: vi.fn(),
        applyLookPreset: vi.fn(),
        notify: vi.fn(),
        setBusGain: vi.fn(),
      }
    : undefined;

  const handle = {
    backend: 'webgpu' as const,
    hostMode: 'worker-sab' as const,
    inputTransport: {
      isShared: true,
      pressAction: vi.fn((actionId: number) => pressedActions.push(actionId)),
      releaseAction: vi.fn(),
    },
    uiOverlay: {
      isPaused: vi.fn(() => false),
    },
    touchControls: {
      setVisible: vi.fn(),
      getTriggerButton: vi.fn(() => undefined),
    },
    resumeAudio: vi.fn(async () => true),
    toggleHud: vi.fn(() => false),
    setPaused: vi.fn(),
    setGtaoEnabled: vi.fn(),
    setLook: vi.fn(),
    applyLookPreset: vi.fn(),
    getLook: vi.fn(),
    readWorldStateHash: vi.fn(() => '0x0000000000000000'),
    triggerDualRumble: vi.fn(async () => {}),
    setDualSenseTriggers: vi.fn(async () => {}),
    inspector: mockInspector,
    send: vi.fn(),
    call: vi.fn(async (name: string, payload?: unknown) => {
      calls.push([name, payload]);
      if (name === 'triggerVfxDemo') return { emitterId: 1, trailId: 1 };
      return true;
    }),
  } as unknown as FoundryUiHandle;

  return { handle, pressedActions, calls };
}

describe('Sandbox Homepage & Studio UI (v0.6.6)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState({}, '', '/');
  });

  it('ships v0.6.6 index.html, manifest.webmanifest & strict-CSP zero-backdrop-filter styles.css', () => {
    const html = readFileSync(resolve(SANDBOX_ROOT, 'index.html'), 'utf8');
    const manifest = JSON.parse(
      readFileSync(resolve(SANDBOX_ROOT, 'public/manifest.webmanifest'), 'utf8'),
    ) as { name?: string; short_name?: string; theme_color?: string; description?: string };
    const css = readFileSync(resolve(SANDBOX_ROOT, 'src/styles.css'), 'utf8');

    expect(html).toContain('Gerry Engine v0.6.6');
    expect(html).toContain('id="engine-canvas"');
    expect(html).toContain('id="ui-layer"');
    expect(html).toContain('id="ge-boot-curtain"');
    expect(html).toContain('data-ready="false"');
    expect(html).toContain('Look-Dev Studio');
    expect(html).toContain('GPU/CPU VFX');
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/<script\b(?![^>]*\bsrc=)/i);

    expect(manifest.short_name).toBe('Gerry Engine');
    expect(manifest.theme_color).toBe('#090D16');
    expect(manifest.name).toContain('v0.6.6');
    expect(manifest.description).toContain('v0.6.6');

    const cssRulesOnly = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssRulesOnly).not.toMatch(/backdrop-filter/i);
    expect(css).toContain('.ge-welcome-card');
    expect(css).toContain('contain: layout style paint');
  });

  it('buildSandboxModeUrl preserves active engine flags across 3D Tour, Free FPS, Sector 2D & Mobile switches', () => {
    const base = 'http://127.0.0.1:4173/?probe=1&forceWebGL=1&forceModeB=1&noPost=1&forceSimd128=1';
    const to2d = new URL(buildSandboxModeUrl(base, { dim: 2 }));
    expect(to2d.searchParams.get('dim')).toBe('2');
    expect(to2d.searchParams.get('probe')).toBe('1');
    expect(to2d.searchParams.get('forceWebGL')).toBe('1');
    expect(to2d.searchParams.get('forceModeB')).toBe('1');
    expect(to2d.searchParams.get('noPost')).toBe('1');
    expect(to2d.searchParams.get('forceSimd128')).toBe('1');

    const toMobile = new URL(buildSandboxModeUrl(to2d.toString(), { mobile: true }));
    expect(toMobile.searchParams.get('preset')).toBe('mobile');
    expect(toMobile.searchParams.get('dim')).toBe('2');

    const back3dFps = new URL(buildSandboxModeUrl(toMobile.toString(), { dim: 3, tour: false, mobile: false }));
    expect(back3dFps.searchParams.has('dim')).toBe(false);
    expect(back3dFps.searchParams.get('tour')).toBe('0');
    expect(back3dFps.searchParams.has('preset')).toBe(false);
    expect(back3dFps.searchParams.get('forceWebGL')).toBe('1');
  });

  it('renders Foundry 3D Studio Welcome card cleanly without inline styles, opens Look-Dev tab, toggles VFX & auto-collapses in Free FPS', async () => {
    const uiMount = document.createElement('div');
    const pauseScrim = document.createElement('div');
    pauseScrim.className = 'ge-pause-scrim';
    pauseScrim.setAttribute('data-open', 'false');
    uiMount.appendChild(pauseScrim);
    document.body.appendChild(uiMount);

    const { handle, pressedActions, calls } = makeMockFoundryHandle(vi.fn());
    const ctrl = attachFoundryShowcaseUi({
      uiMount,
      handle,
      flags: makeDefaultFlags(true),
      initialTour: true,
      mobilePreset: false,
      bundleMode: true,
      inspectorMode: true,
    });

    try {
      const hud = document.getElementById('ge-foundry-hud')!;
      const card = document.getElementById('ge-welcome-card')!;
      expect(hud).not.toBeNull();
      expect(card).not.toBeNull();
      expect(card.getAttribute('data-collapsed')).toBe('false');
      expect(card.getAttribute('data-tour')).toBe('true');
      expect(card.getAttribute('data-hud-hidden')).toBe('false');

      // Zero inline style attributes across the entire document
      expect(document.querySelectorAll('[style]')).toHaveLength(0);

      // Look-Dev Quick Action opens the live inspector drawer directly to the Look-Dev tab
      const lookDevBtn = document.getElementById('ge-welcome-action-lookdev') as HTMLButtonElement;
      lookDevBtn.click();
      const drawer = document.getElementById('ge-foundry-inspector-drawer')!;
      expect(drawer.getAttribute('data-open')).toBe('true');
      expect(drawer.getAttribute('data-tab')).toBe('look');

      // VFX Demo Quick Action triggers only on explicit click (never on boot)
      expect(calls).toEqual([]);
      const vfxBtn = document.getElementById('ge-welcome-action-vfx') as HTMLButtonElement;
      vfxBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toEqual([['triggerVfxDemo', undefined]]);
      expect(vfxBtn.getAttribute('data-active')).toBe('true');

      vfxBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toEqual([
        ['triggerVfxDemo', undefined],
        ['clearVfxDemo', undefined],
      ]);
      expect(vfxBtn.getAttribute('data-active')).toBe('false');

      // Collapse & expand via Hide/Pill buttons
      (document.getElementById('ge-welcome-collapse-btn') as HTMLButtonElement).click();
      expect(card.getAttribute('data-collapsed')).toBe('true');
      (document.getElementById('ge-welcome-pill') as HTMLButtonElement).click();
      expect(card.getAttribute('data-collapsed')).toBe('false');

      // Free FPS Quick Action pulses Ability1
      (document.getElementById('ge-welcome-action-fps') as HTMLButtonElement).click();
      expect(pressedActions).toContain(InputAction.Ability1);

      // Pause scrim hides both HUD and Welcome Card
      pauseScrim.setAttribute('data-open', 'true');
      await Promise.resolve();
      expect(hud.getAttribute('data-paused')).toBe('true');
      expect(card.getAttribute('data-paused')).toBe('true');
    } finally {
      ctrl.dispose();
    }
  });

  it('starts collapsed in Mobile Mode & hides completely when ?hud=0 is active (3D & 2D)', () => {
    window.history.replaceState({}, '', '/?preset=mobile&hud=0');
    const uiMount = document.createElement('div');
    document.body.appendChild(uiMount);
    const { handle } = makeMockFoundryHandle(vi.fn());

    const ctrl3d = attachFoundryShowcaseUi({
      uiMount,
      handle,
      flags: makeDefaultFlags(true),
      initialTour: true,
      mobilePreset: true,
      bundleMode: true,
      inspectorMode: true,
    });
    const card3d = document.getElementById('ge-welcome-card')!;
    expect(card3d.getAttribute('data-mobile')).toBe('true');
    expect(card3d.getAttribute('data-collapsed')).toBe('true');
    expect(card3d.getAttribute('data-hud-hidden')).toBe('true');
    ctrl3d.dispose();

    // Sector 2D UI check
    window.history.replaceState({}, '', '/?dim=2');
    const mock2d = {
      ...handle,
      readUiState: vi.fn(() => new Float32Array(24)),
    };
    const ctrl2d = attachSector2dUi(uiMount, mock2d as unknown as Parameters<typeof attachSector2dUi>[1], true, true);
    const card2d = document.getElementById('ge-welcome-card')!;
    expect(card2d.getAttribute('data-scene-mode')).toBe('2d');
    expect(card2d.getAttribute('data-collapsed')).toBe('false');
    expect(document.getElementById('ge-welcome-action-vfx')).toBeNull();
    expect(document.querySelectorAll('[style]')).toHaveLength(0);
    ctrl2d.dispose();
  });

  it('wires dirty-checked #ge-boot-curtain progress updates without inline styles and formats Polish telemetry in Inspector only while open', () => {
    document.body.innerHTML = `
      <div id="ge-boot-curtain" class="ge-boot-curtain" data-ready="false">
        <div class="ge-boot-track"><div class="ge-boot-bar"></div></div>
        <div class="ge-boot-footer"><span class="ge-boot-hint">Initial hint</span></div>
      </div>
      <div id="ui-layer"></div>
    `;

    const curtainEl = document.getElementById('ge-boot-curtain')!;
    const bootCtrl = createStaticBootCurtainController(document);
    expect(bootCtrl.hasStaticCurtain).toBe(true);

    const setAttrSpy = vi.spyOn(curtainEl, 'setAttribute');
    bootCtrl.update({
      phase: 'pipeline-warmup',
      phaseCode: 5,
      progressBps: 7250,
      label: 'Warming up render pipelines...',
    });

    expect(curtainEl.getAttribute('data-phase')).toBe('pipeline-warmup');
    expect(curtainEl.getAttribute('data-progress-bps')).toBe('7250');
    expect(curtainEl.getAttribute('data-progress-active')).toBe('true');
    expect(curtainEl.getAttribute('data-ready')).toBe('false');
    expect(curtainEl.querySelector('.ge-boot-hint')?.textContent).toBe('Warming up render pipelines...');
    const prog = curtainEl.querySelector<HTMLProgressElement>('progress.ge-boot-progress');
    expect(prog).not.toBeNull();
    expect(prog!.max).toBe(10_000);
    expect(prog!.value).toBe(7250);
    expect(document.querySelectorAll('[style]')).toHaveLength(0);

    // Identical repeat skips redundant attribute writes
    const callsAfterFirst = setAttrSpy.mock.calls.length;
    bootCtrl.update({
      phase: 'pipeline-warmup',
      phaseCode: 5,
      progressBps: 7250,
      label: 'Warming up render pipelines...',
    });
    expect(setAttrSpy).toHaveBeenCalledTimes(callsAfterFirst);

    bootCtrl.update({
      phase: 'ready',
      phaseCode: 6,
      progressBps: 10_000,
      label: 'Ready',
      curtainDropped: true,
    });
    expect(curtainEl.getAttribute('data-ready')).toBe('true');
    expect(curtainEl.getAttribute('aria-hidden')).toBe('true');
    expect(prog!.value).toBe(10_000);

    // Telemetry formatter surfaces Polish fields cleanly
    const formatted = formatTelemetryReadout(
      {
        fps: 120,
        frameTimeMs: 8.3,
        simStepMs: 0.4,
        gpuEncodeMs: 0.3,
        inputDrainUs: 10,
        gameplayUs: 50,
        simStepUs: 400,
        audioFlushUs: 10,
        gpuSyncUs: 20,
        gpuEncodeUs: 300,
        p50SimStepMs: 0.4,
        p95SimStepMs: 0.45,
        oddTickSampleCount: 10,
        evenInterpSampleCount: 10,
        p95EvenInterpMs: 0.1,
        frameIndex: 60,
        simTickCount: 60,
        totalEntities: 12288,
        visibleInstances: 100,
        activeBuckets: 4,
        awakeBodies: 18,
        frameArenaUsedBytes: 1024,
        simHeapUsedBytes: 4096,
        lastAcousticRaysCast: 8,
        lastVoiceOcclusion: 0.5,
        wasmMemoryBytes: 33554432,
        memoryGrowCount: 0,
        emittedAudioPacketsTotal: 1,
        activeAudioVoices: 2,
        audioQuantumUs: 50,
        audioUnderruns: 0,
        uploadBytesPerFrame: 4096,
        vramTexturesBytes: 1024 * 1024,
        frameP95Ms: 8.4,
        hitchCount: 1,
        totalDrawCalls: 24,
        compileDrawMiss: 2,
        polishRenderScale: 0.85,
        cameraPosition: [0, 2, 20],
        cameraQuat: [0, 0, 0, 1],
        backend: 'webgpu',
        simdTier: 'simd128',
        hostMode: 'worker-sab',
        paused: false,
      },
      { info: { width: 64, height: 64, cellMeters: 1, originX: -32, originZ: -32, slotsLive: 1, flags: 1 }, stats: null },
      { info: null, stats: { activeAgents: 16, targetableEntities: 1, thinksThisTick: 1, losRaysThisTick: 1, noiseEventsThisTick: 0, astarExpansionsThisTick: 0, attackTokensActive: 2, tick: 60, lodCounts: [4, 4, 8, 0], flightRecordCursor: 0, debugPrimitivesWritten: 0, thinksDeferred: 0 }, flightRecords: [] },
    );
    expect(formatted).toContain('120 FPS');
    expect(formatted).toContain('P95 8.4ms');
    expect(formatted).toContain('Hitch 1');
    expect(formatted).toContain('Draws 24');
    expect(formatted).toContain('Miss 2');
    expect(formatted).toContain('Scale 0.85x');

    // Inspector telemetry remains paused when drawer is closed (zero gameplay DOM reflows)
    const uiMount = document.getElementById('ui-layer')!;
    const { handle } = makeMockFoundryHandle(vi.fn());
    const ctrl = attachFoundryShowcaseUi({
      uiMount,
      handle,
      flags: makeDefaultFlags(true),
      initialTour: true,
      mobilePreset: false,
      bundleMode: true,
      inspectorMode: true,
    });
    const inspTelemetry = document.getElementById('ge-foundry-inspector-telemetry')!;
    expect(inspTelemetry.textContent).toContain('Telemetry paused');
    (document.getElementById('ge-foundry-inspector-btn') as HTMLButtonElement).click();
    expect(inspTelemetry.textContent).toContain('120 FPS');
    expect(inspTelemetry.textContent).toContain('Draws 12');
    ctrl.dispose();
  });
});
