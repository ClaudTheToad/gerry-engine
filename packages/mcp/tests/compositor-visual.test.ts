import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Compositor,
  analyzeFrameQuality,
  computeWindowedSsimAndHeatmap,
  cropRoiFromImage,
  decodePngPureNode,
  encodePngPureNode,
} from '../src/core/compositor.js';
import type { LiveSessionHandle } from '../src/core/live-session.js';
import {
  captureFilmstripProof,
  captureVisualProof,
  determineFidelityTier,
  diffVisualProof,
  proveVisualContract,
} from '../src/core/visual-proof.js';
import { SandboxSecurityError, WorkspaceRootRegistry } from '../src/security/sandbox.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        lastErr = undefined;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        lastErr = err;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (lastErr) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

function makeGradientRgba(w: number, h: number, shift = 0): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      rgba[o] = (x * 4 + shift) & 0xff;
      rgba[o + 1] = (y * 6) & 0xff;
      rgba[o + 2] = 120;
      rgba[o + 3] = 255;
    }
  }
  return rgba;
}

function makeSolidRgba(
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = b;
    rgba[o + 3] = a;
  }
  return rgba;
}

describe('Compositor Pixel Gates, SSIM, Contact Sheets, ROI & Visual Proof', () => {
  it('encodes/decodes PNGs in pure Node and detects black, flat, magenta, and NaN/transparent frames', () => {
    const w = 32;
    const h = 32;
    const goodRgba = makeGradientRgba(w, h);
    const png = encodePngPureNode(w, h, goodRgba);
    const decoded = decodePngPureNode(png);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    expect(decoded.rgba[0]).toBe(goodRgba[0]);

    const goodReport = analyzeFrameQuality(decoded.rgba, w, h);
    expect(goodReport.passed).toBe(true);

    const blackReport = analyzeFrameQuality(makeSolidRgba(w, h, 0, 0, 0, 255), w, h);
    expect(blackReport.isBlack).toBe(true);
    expect(blackReport.passed).toBe(false);

    const flatReport = analyzeFrameQuality(makeSolidRgba(w, h, 90, 90, 90, 255), w, h);
    expect(flatReport.isFlat).toBe(true);
    expect(flatReport.passed).toBe(false);

    const magentaReport = analyzeFrameQuality(makeSolidRgba(w, h, 255, 0, 255, 255), w, h);
    expect(magentaReport.hasMagentaError).toBe(true);
    expect(magentaReport.passed).toBe(false);

    const holeReport = analyzeFrameQuality(makeSolidRgba(w, h, 100, 100, 100, 0), w, h);
    expect(holeReport.hasTransparentHoles).toBe(true);
    expect(holeReport.passed).toBe(false);
  });

  it('computes windowed 8x8 SSIM, changed bbox, heatmap PNG, +16% ROI crop, and 3x2/4x2 contact sheets', async () => {
    const w = 32;
    const h = 32;
    const imgA = { width: w, height: h, rgba: makeGradientRgba(w, h, 0) };
    const identicalDiff = computeWindowedSsimAndHeatmap(imgA, imgA);
    expect(identicalDiff.ssim).toBeCloseTo(1, 5);
    expect(identicalDiff.changedPixels).toBe(0);
    expect(identicalDiff.changedBbox).toBeNull();

    const modifiedRgba = new Uint8ClampedArray(imgA.rgba);
    for (let y = 8; y < 16; y++) {
      for (let x = 10; x < 20; x++) {
        const o = (y * w + x) * 4;
        modifiedRgba[o] = 250;
        modifiedRgba[o + 1] = 20;
        modifiedRgba[o + 2] = 20;
      }
    }
    const diff = computeWindowedSsimAndHeatmap(imgA, { width: w, height: h, rgba: modifiedRgba });
    expect(diff.ssim).toBeLessThan(1);
    expect(diff.changedPixels).toBe(80);
    expect(diff.changedBbox).toEqual({ x: 10, y: 8, width: 10, height: 8 });
    const decodedHeatmap = decodePngPureNode(diff.heatmapPng);
    expect(decodedHeatmap.width).toBe(w);

    const roi = cropRoiFromImage(imgA, { x: 10, y: 10, width: 10, height: 10 }, 0.16);
    expect(roi.cropRect.width).toBeGreaterThanOrEqual(12);
    expect(roi.cropRect.height).toBeGreaterThanOrEqual(12);

    const pngTile = encodePngPureNode(w, h, imgA.rgba);
    const compositor = new Compositor();
    const sheet6 = await compositor.buildContactSheet(
      Array.from({ length: 6 }, (_, i) => ({ png: pngTile, label: `T${i}`, telemetryLine: 'OK' })),
      { cellWidth: 64, cellHeight: 36, headerText: 'TEST 3X2' },
    );
    expect(sheet6.columns).toBe(3);
    expect(sheet6.rows).toBe(2);
    expect(sheet6.backend).toBe('pure-node');
    expect(decodePngPureNode(sheet6.png).width).toBe(sheet6.width);

    const sheet8 = await compositor.buildContactSheet(
      Array.from({ length: 8 }, (_, i) => ({ png: pngTile, label: `T${i}` })),
      { cellWidth: 48, cellHeight: 32 },
    );
    expect(sheet8.columns).toBe(4);
    expect(sheet8.rows).toBe(2);
  });

  it('produces gerry.visual-proof/1 with autoFrame anti-wall raycast, orbit6, mobile HUD check, and INSUFFICIENT_EVIDENCE gating', async () => {
    const ws = makeTempDir('gerry-mcp-vproof-');
    const pngA = encodePngPureNode(32, 32, makeGradientRgba(32, 32, 0));
    const pngB = encodePngPureNode(32, 32, makeGradientRgba(32, 32, 40));
    let frameToggle = 0;

    const setCameraPoseSpy = vi.fn(
      async (
        _pos: readonly [number, number, number] | null,
        _target?: readonly [number, number, number] | readonly [number, number, number, number],
      ) => {},
    );
    const setCameraProjSpy = vi.fn(async () => {});
    let activeDebugMode = 'pbr';
    let hudClipped = false;
    let viewport = { width: 1280, height: 720 };

    const mockSession = {
      sessionId: 'mock-live',
      mode: 'dev',
      gpu: 'software',
      workspaceDir: ws,
      url: 'http://127.0.0.1:4173/?inspector=1',
      ensureHealthy: vi.fn(async () => {}),
      setOverlaysVisible: vi.fn(async () => {}),
      setVisualDebugMode: vi.fn(async (mode: string) => {
        activeDebugMode = mode;
        if (mode === 'gbuffer-isolation') {
          return { supported: false, mode, reason: 'Requires WebGPU prepass', drawCallsAdded: 0 };
        }
        return { supported: true, mode, drawCallsAdded: 1 };
      }),
      setCameraPose: setCameraPoseSpy,
      setCameraProjection: setCameraProjSpy,
      setPaused: vi.fn(async () => {}),
      stepTicks: vi.fn(async () => ({ tickCount: 10 })),
      injectInput: vi.fn(async () => {}),
      queryPhysics: vi.fn(async () => ({
        available: true,
        hits: [{ toi: 2.0, isStatic: true }],
      })),
      projectWorldAabb: vi.fn(async () => ({
        inFrustum: true,
        ndcMin: [-0.4, -0.4, 0.2] as [number, number, number],
        ndcMax: [0.4, 0.4, 0.8] as [number, number, number],
      })),
      captureScreenshot: vi.fn(async () => (frameToggle++ % 2 === 0 ? pngA : pngB)),
      snapshot: vi.fn(async () => ({
        backend: 'webgl2',
        hostMode: 'worker-sab',
        metrics: { drawCalls: 12, visibleInstances: 8, activeBuckets: 2, frameTimeMs: 4.5 },
      })),
      requestMetrics: vi.fn(async () => ({ drawCalls: 12, frameTimeMs: 4.5 })),
      requestWorldStateHash: vi.fn(async () => `0xhash${frameToggle}`),
      getBuffers: vi.fn(async () => ({
        consoleErrors: [],
        consoleWarnings: [],
        pageErrors: [],
        cspViolations: [],
        failedRequests: [],
      })),
      inspect: vi.fn(async () => ({
        visibleInstances: 8,
        activeBuckets: 2,
        deviceLost: false,
        shaderErrors: 0,
      })),
      setViewportSize: vi.fn(async (w: number, h: number) => {
        viewport = { width: w, height: h };
      }),
      getViewportSize: vi.fn(async () => viewport),
      flushGpuWork: vi.fn(async () => {}),
      toggleHud: vi.fn(async () => ({ ok: true, hudEnabled: false, paused: false })),
      inspectHudLayout: vi.fn(async () => ({
        viewport,
        elementsChecked: 3,
        clippedElements: hudClipped ? ['hud-btn (outside 390x844)'] : [],
        overlappingPairs: [],
        touchControlsPresent: true,
      })),
      getCompositorHelperPage: vi.fn(async () => {
        throw new Error('no helper in unit test');
      }),
    } as unknown as LiveSessionHandle;

    // 1. autoFrame pulls camera inward on raycast hit, defaults inlineImage: false
    const cap = await captureVisualProof(mockSession, {
      cameraMode: 'autoFrame',
      targetBounds: { min: [-1, 0, -1], max: [1, 2, 1] },
      minScreenCoverage: 0.1,
    });
    expect(cap.schema).toBe('gerry.visual-proof/1');
    expect(cap.verdict).toBe('PASS');
    expect(cap.fidelityTier).toBe('software-webgl2');
    expect(cap.inlineImageBase64).toBeUndefined();
    expect(cap.telemetry.screenCoverage).toBeGreaterThanOrEqual(0.1);
    expect(setCameraPoseSpy).toHaveBeenCalled();
    const firstPose = setCameraPoseSpy.mock.calls[0]?.[0] as [number, number, number];
    expect(Math.hypot(firstPose[0], firstPose[1] - 1, firstPose[2])).toBeLessThan(2.0);
    expect(existsSync(cap.artifacts[0]!.path)).toBe(true);
    expect(readFileSync(cap.artifacts[0]!.path).length).toBeGreaterThan(0);

    // 2. Unsupported debug pass -> INSUFFICIENT_EVIDENCE
    const unsupported = await captureVisualProof(mockSession, { debugMode: 'gbuffer-isolation' });
    expect(unsupported.verdict).toBe('INSUFFICIENT_EVIDENCE');
    expect(unsupported.debugSupported).toBe(false);
    expect(activeDebugMode).toBe('pbr');

    // 3. Filmstrip 6x contact sheet
    const strip = await captureFilmstripProof(mockSession, { frameCount: 6, ticksPerFrame: 5 });
    expect(strip.verdict).toBe('PASS');
    expect(strip.filmstripQualities).toHaveLength(6);

    // 4. Diff visual proof
    const diffRes = await diffVisualProof(pngA, pngB, {
      workspaceDir: ws,
      minChangedFraction: 0.01,
    });
    expect(diffRes.verdict).toBe('PASS');
    expect(diffRes.counterfactualDelta?.changed).toBe(true);

    // 5. proveVisualContract with Desktop + Mobile 390x844 check (PASS then FAIL when HUD clips)
    const proveOk = await proveVisualContract(mockSession, {
      checkMobileHud: true,
      counterfactualAction: async () => {
        await mockSession.stepTicks(5);
      },
      expectCounterfactualChange: true,
    });
    expect(proveOk.verdict).toBe('PASS');
    expect(proveOk.mobileHudCheck?.passed).toBe(true);
    expect(viewport).toEqual({ width: 1280, height: 720 });

    hudClipped = true;
    const proveClipped = await proveVisualContract(mockSession, { checkMobileHud: true });
    expect(proveClipped.verdict).toBe('FAIL');
    expect(proveClipped.mobileHudCheck?.passed).toBe(false);
  });

  it('routes artifacts to dataDir/visual-proof, avoids falsifying unknown backend as hardware-webgpu, and restores paused & HUD state', async () => {
    const ws = makeTempDir('gerry-mcp-vproof-dd-');
    const dataDir = makeTempDir('gerry-mcp-custom-data-');
    const pngA = encodePngPureNode(32, 32, makeGradientRgba(32, 32, 0));
    const pngB = encodePngPureNode(32, 32, makeGradientRgba(32, 32, 20));

    expect(determineFidelityTier('unknown', 'hardware')).toBe('headless-sim-only');
    expect(determineFidelityTier('headless', 'software')).toBe('software-webgl2');

    let pausedState = false;
    let hudState = true;
    const setPausedCalls: boolean[] = [];
    const setOverlaysCalls: Array<{ hud?: boolean; debug?: boolean }> = [];

    const mockSession = {
      sessionId: 'mock-restore',
      mode: 'dev',
      gpu: 'software',
      workspaceDir: ws,
      url: 'http://127.0.0.1:4173/?inspector=1',
      ensureHealthy: vi.fn(async () => {}),
      setOverlaysVisible: vi.fn(async (opts: { hud?: boolean; debug?: boolean }) => {
        setOverlaysCalls.push(opts);
        if (opts.hud !== undefined) hudState = opts.hud;
      }),
      setVisualDebugMode: vi.fn(async (mode: string) => ({
        supported: true,
        mode,
        drawCallsAdded: 0,
      })),
      setCameraPose: vi.fn(async () => {}),
      setCameraProjection: vi.fn(async () => {}),
      setPaused: vi.fn(async (paused: boolean) => {
        pausedState = paused;
        setPausedCalls.push(paused);
      }),
      stepTicks: vi.fn(async () => ({ tickCount: 5 })),
      injectInput: vi.fn(async () => {}),
      captureScreenshot: vi.fn(async () => pngA),
      snapshot: vi.fn(async () => ({
        backend: 'webgl2',
        hostMode: 'worker-sab',
        paused: pausedState,
        hudEnabled: hudState,
        metrics: { drawCalls: 4, visibleInstances: 2, activeBuckets: 1, frameTimeMs: 2.0 },
      })),
      requestMetrics: vi.fn(async () => ({ drawCalls: 4, frameTimeMs: 2.0 })),
      requestWorldStateHash: vi.fn(async () => '0xabc'),
      getBuffers: vi.fn(async () => ({
        consoleErrors: [],
        consoleWarnings: [],
        pageErrors: [],
        cspViolations: [],
        failedRequests: [],
      })),
      inspect: vi.fn(async () => ({ visibleInstances: 2, activeBuckets: 1, deviceLost: false, shaderErrors: 0 })),
      flushGpuWork: vi.fn(async () => {}),
      getCompositorHelperPage: vi.fn(async () => {
        throw new Error('no helper');
      }),
    } as unknown as LiveSessionHandle;

    const cap = await captureVisualProof(mockSession, {
      dataDir,
      hideHud: true,
      prefix: 'custom-cap',
    });
    expect(cap.artifacts[0]!.path.replace(/\\/g, '/')).toContain(
      `${dataDir.replace(/\\/g, '/')}/visual-proof`,
    );
    expect(existsSync(join(ws, '.gerry'))).toBe(false);
    expect(hudState).toBe(true);
    expect(setOverlaysCalls).toEqual([{ hud: false }, { hud: true }]);

    setPausedCalls.length = 0;
    const strip = await captureFilmstripProof(mockSession, {
      dataDir,
      frameCount: 2,
      ticksPerFrame: 2,
    });
    expect(strip.artifacts[0]!.path.replace(/\\/g, '/')).toContain(
      `${dataDir.replace(/\\/g, '/')}/visual-proof`,
    );
    expect(pausedState).toBe(false);
    expect(setPausedCalls[0]).toBe(true);
    expect(setPausedCalls[setPausedCalls.length - 1]).toBe(false);

    const diffRes = await diffVisualProof(pngA, pngB, { workspaceDir: ws, dataDir });
    expect(diffRes.artifacts[0]!.path.replace(/\\/g, '/')).toContain(
      `${dataDir.replace(/\\/g, '/')}/visual-proof`,
    );
    expect(existsSync(join(ws, '.gerry'))).toBe(false);
  });

  it('allows proveVisualContract with external dataDir outside workspaceDir while rejecting untrusted artifactDir escapes', async () => {
    const ws = makeTempDir('gerry-mcp-prove-ws-');
    const externalDataDir = makeTempDir('gerry-mcp-prove-extdata-');
    const untrustedOutsideDir = makeTempDir('gerry-mcp-prove-outside-');
    const pngA = encodePngPureNode(32, 32, makeGradientRgba(32, 32, 0));
    const pngB = encodePngPureNode(32, 32, makeGradientRgba(32, 32, 48));
    let captureIdx = 0;
    let viewport = { width: 1280, height: 720 };

    const sandbox = new WorkspaceRootRegistry({ workspaces: [ws] });

    const mockSession = {
      sessionId: 'mock-ext-prove',
      mode: 'dev',
      gpu: 'software',
      workspaceDir: ws,
      url: 'http://127.0.0.1:4173/?inspector=1',
      ensureHealthy: vi.fn(async () => {}),
      setOverlaysVisible: vi.fn(async () => {}),
      setVisualDebugMode: vi.fn(async (mode: string) => ({
        supported: true,
        mode,
        drawCallsAdded: 0,
      })),
      setCameraPose: vi.fn(async () => {}),
      setCameraProjection: vi.fn(async () => {}),
      setPaused: vi.fn(async () => {}),
      stepTicks: vi.fn(async () => ({ tickCount: 3 })),
      injectInput: vi.fn(async () => {}),
      captureScreenshot: vi.fn(async () => (captureIdx++ === 0 ? pngA : pngB)),
      snapshot: vi.fn(async () => ({
        backend: 'webgl2',
        hostMode: 'worker-sab',
        paused: false,
        hudEnabled: true,
        metrics: { drawCalls: 8, visibleInstances: 4, activeBuckets: 1, frameTimeMs: 3.1 },
      })),
      requestMetrics: vi.fn(async () => ({ drawCalls: 8, frameTimeMs: 3.1 })),
      requestWorldStateHash: vi.fn(async () => `0xhash${captureIdx}`),
      getBuffers: vi.fn(async () => ({
        consoleErrors: [],
        consoleWarnings: [],
        pageErrors: [],
        cspViolations: [],
        failedRequests: [],
      })),
      inspect: vi.fn(async () => ({
        visibleInstances: 4,
        activeBuckets: 1,
        deviceLost: false,
        shaderErrors: 0,
      })),
      setViewportSize: vi.fn(async (w: number, h: number) => {
        viewport = { width: w, height: h };
      }),
      getViewportSize: vi.fn(async () => viewport),
      flushGpuWork: vi.fn(async () => {}),
      inspectHudLayout: vi.fn(async () => ({
        viewport,
        elementsChecked: 2,
        clippedElements: [],
        overlappingPairs: [],
        touchControlsPresent: true,
      })),
      getCompositorHelperPage: vi.fn(async () => {
        throw new Error('no helper');
      }),
    } as unknown as LiveSessionHandle;

    const extVisualRoot = `${externalDataDir.replace(/\\/g, '/')}/visual-proof`;
    const proveRes = await proveVisualContract(
      mockSession,
      {
        dataDir: externalDataDir,
        checkMobileHud: true,
        counterfactualAction: async () => {
          await mockSession.stepTicks(1);
        },
        expectCounterfactualChange: true,
        prefix: 'ext-prove',
      },
      { sandbox },
    );

    expect(proveRes.verdict).toBe('PASS');
    expect(proveRes.artifacts.length).toBeGreaterThanOrEqual(4);
    expect(proveRes.artifacts.some((a) => a.role === 'diff-heatmap')).toBe(true);
    for (const art of proveRes.artifacts) {
      expect(art.path.replace(/\\/g, '/')).toContain(extVisualRoot);
      expect(existsSync(art.path)).toBe(true);
    }
    expect(existsSync(join(ws, '.gerry'))).toBe(false);

    // Untrusted relative or outside artifactDir is still blocked even when external dataDir is set
    for (const badDir of ['../outside-escape', resolve(untrustedOutsideDir, 'evil')]) {
      await expect(
        proveVisualContract(
          mockSession,
          { artifactDir: badDir, dataDir: externalDataDir },
          { sandbox },
        ),
      ).rejects.toThrow(SandboxSecurityError);
      await expect(
        captureVisualProof(
          mockSession,
          { artifactDir: badDir, dataDir: externalDataDir },
          { sandbox },
        ),
      ).rejects.toThrow(SandboxSecurityError);
      await expect(
        diffVisualProof(
          pngA,
          pngB,
          { workspaceDir: ws, artifactDir: badDir, dataDir: externalDataDir },
          { sandbox },
        ),
      ).rejects.toThrow(SandboxSecurityError);
    }
  });
});
