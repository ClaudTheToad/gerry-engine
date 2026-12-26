import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// Never dirty tracked `docs/screenshots/*.png` during normal E2E runs; only write there when explicitly requested.
const SCREENSHOT_DIR =
  process.env.UPDATE_DOCS_SCREENSHOTS === '1'
    ? resolve(import.meta.dirname, '../../../docs/screenshots')
    : resolve(import.meta.dirname, '../../../test-results/e2e-screenshots');

// Top-left ZeroGcTelemetryHud bounds (12..396 x 12..108, padded by 8 px).
const HUD_EXCLUSION_RECT = { x: 0, y: 0, width: 404, height: 116 } as const;
const HUD_PANEL_RECT = { x: 12, y: 12, width: 384, height: 96 } as const;

interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface AnalyzeScreenshotOptions {
  readonly excludeRect?: PixelRect;
  readonly includeRect?: PixelRect;
}

interface DecodedImageStats {
  width: number;
  height: number;
  analyzedPixels: number;
  meanLuma: number;
  medianLuma: number;
  nonBlackRatio: number;
  uniqueBucketColors: number;
  diffPixelsVsPrev: number;
}

async function attachErrorCollectors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ =
      violations;
    document.addEventListener('securitypolicyviolation', (ev) => {
      violations.push(
        `csp:${ev.effectiveDirective || ev.violatedDirective} blocked ${ev.blockedURI || 'inline'}`,
      );
    });
  });
  return errors;
}

async function expectZeroErrorsAndCspViolations(page: Page, errors: string[]): Promise<void> {
  const cspViolations = await page.evaluate(
    () =>
      (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ ?? [],
  );
  const runtimeErrors = await page.evaluate(
    () =>
      (window as unknown as { __ENGINE_RUNTIME_ERRORS__?: string[] }).__ENGINE_RUNTIME_ERRORS__ ??
      [],
  );
  expect(cspViolations).toEqual([]);
  expect(runtimeErrors).toEqual([]);
  expect(errors).toEqual([]);
}

async function analyzePngScreenshotsInBrowser(
  page: Page,
  pngCurrent: Buffer,
  pngPrevious?: Buffer,
  options?: AnalyzeScreenshotOptions,
): Promise<DecodedImageStats> {
  const b64Curr = pngCurrent.toString('base64');
  const b64Prev = pngPrevious ? pngPrevious.toString('base64') : null;

  return page.evaluate(
    async ({ curr, prev, opts }) => {
      // Decode PNG strictly in-memory via `atob` + `Blob` (zero `fetch('data:...')` so strict `connect-src 'self'` CSP passes!).
      async function decodeRgba(b64: string): Promise<{
        width: number;
        height: number;
        data: Uint8ClampedArray;
      }> {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const off = new OffscreenCanvas(bmp.width, bmp.height);
        const ctx = off.getContext('2d')!;
        ctx.drawImage(bmp, 0, 0);
        const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
        bmp.close();
        return { width: img.width, height: img.height, data: img.data };
      }

      const imgA = await decodeRgba(curr);
      const imgB = prev ? await decodeRgba(prev) : null;

      const dataA = imgA.data;
      const w = imgA.width;
      const h = imgA.height;
      const inc = opts?.includeRect;
      const exc = opts?.excludeRect;

      const minX = inc ? Math.max(0, Math.floor(inc.x)) : 0;
      const maxX = inc ? Math.min(w, Math.ceil(inc.x + inc.width)) : w;
      const minY = inc ? Math.max(0, Math.floor(inc.y)) : 0;
      const maxY = inc ? Math.min(h, Math.ceil(inc.y + inc.height)) : h;

      let analyzedPixels = 0;
      let lumaSum = 0;
      const lumaHist = new Uint32Array(256);
      let nonBlack = 0;
      let diffPixels = 0;
      const colorBuckets = new Set<number>();

      for (let y = minY; y < maxY; y++) {
        const rowOffset = y * w;
        for (let x = minX; x < maxX; x++) {
          if (
            exc &&
            x >= exc.x &&
            x < exc.x + exc.width &&
            y >= exc.y &&
            y < exc.y + exc.height
          ) {
            continue;
          }
          analyzedPixels++;
          const i = (rowOffset + x) * 4;
          const r = dataA[i]!;
          const g = dataA[i + 1]!;
          const b = dataA[i + 2]!;
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lumaSum += luma;
          const lumaBin = Math.min(255, Math.max(0, Math.round(luma)));
          lumaHist[lumaBin] = (lumaHist[lumaBin] ?? 0) + 1;
          if (r > 12 || g > 18 || b > 28) {
            nonBlack++;
          }
          // Quantize RGB to 4-bit per channel (4096 buckets) to verify rich shaded palette
          colorBuckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));

          if (imgB) {
            const dr = Math.abs(r - imgB.data[i]!);
            const dg = Math.abs(g - imgB.data[i + 1]!);
            const db = Math.abs(b - imgB.data[i + 2]!);
            if (dr + dg + db > 18) {
              diffPixels++;
            }
          }
        }
      }

      const medianTarget = Math.floor(analyzedPixels / 2);
      let cumulative = 0;
      let medianLuma = 0;
      for (let bin = 0; bin < 256; bin++) {
        cumulative += lumaHist[bin]!;
        if (cumulative >= medianTarget) {
          medianLuma = bin;
          break;
        }
      }

      return {
        width: w,
        height: h,
        analyzedPixels,
        meanLuma: lumaSum / Math.max(1, analyzedPixels),
        medianLuma,
        nonBlackRatio: nonBlack / Math.max(1, analyzedPixels),
        uniqueBucketColors: colorBuckets.size,
        diffPixelsVsPrev: diffPixels,
      };
    },
    { curr: b64Curr, prev: b64Prev, opts: options ?? null },
  );
}

test.describe('Phase 0 Falsifiable Hardware & CI Software Gates (0.1 -> 0.5)', () => {
  test.beforeAll(() => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
  });

  test('Gates 0.1, 0.2, 0.3A (WebGPU/CI-WebGL2) & 0.5 (Zero DOM Reflow + Real Input + Tier-1 Pause UI) on 50k Stress Arena', async ({
    page,
    context,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(isCiSoftware ? '/?preset=120hz&forceWebGL=1' : '/?preset=120hz');

    // 1. Verify Cross-Origin Isolation (COOP + COEP) & Hardware WebGPU Adapter (!SwiftShader in hardware-gpu)
    const platformProbe = await page.evaluate(async () => {
      const isolated = window.crossOriginIsolated;
      if (!navigator.gpu) {
        return { isolated, hasGpu: false, vendor: '', description: '' };
      }
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) {
        return { isolated, hasGpu: false, vendor: '', description: '' };
      }
      const info = adapter.info ?? { vendor: '', description: '', architecture: '' };
      return {
        isolated,
        hasGpu: true,
        vendor: info.vendor ?? '',
        architecture: info.architecture ?? '',
        description: info.description ?? '',
      };
    });

    expect(platformProbe.isolated).toBe(true);
    if (!isCiSoftware) {
      expect(platformProbe.hasGpu).toBe(true);
      expect(platformProbe.description.toLowerCase()).not.toContain('swiftshader');
    }

    // 2. Wait for Mode A Worker + 50k Wasm World + Renderer boot
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    const bootErr = await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null);
    expect(bootErr).toBeNull();

    // 3. Gate 0.5 — Chromium CDP `Performance.getMetrics` Zero-Reflow Active Gameplay Trace
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    // Wait for cold Frame-1 pipeline compilation (`frameIndex >= 6`) before timing steady state
    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return m.frameIndex;
        },
        { timeout: 30_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(6);

    const mStart = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    const cdpBefore = await cdp.send('Performance.getMetrics');
    const getMetric = (list: Array<{ name: string; value: number }>, name: string): number =>
      list.find((m) => m.name === name)?.value ?? 0;

    const layoutBefore = getMetric(cdpBefore.metrics, 'LayoutCount');
    const targetFramesDelta = isCiSoftware ? 10 : 25;
    const targetOddTicks = isCiSoftware ? 8 : 15;

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return (
            m.frameIndex >= mStart.frameIndex + targetFramesDelta &&
            m.oddTickSampleCount >= targetOddTicks
          );
        },
        { timeout: 30_000, intervals: [100, 150, 200] },
      )
      .toBe(true);

    const cdpAfter = await cdp.send('Performance.getMetrics');
    const mAfterGameplay = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    const layoutAfter = getMetric(cdpAfter.metrics, 'LayoutCount');

    // Assert zero DOM layout reflows and zero CSS backdrop-filter during active gameplay!
    expect(mAfterGameplay.frameIndex).toBeGreaterThanOrEqual(mStart.frameIndex + targetFramesDelta);
    expect(layoutAfter - layoutBefore).toBe(0);

    const hasAnyBackdropFilter = await page.evaluate(() => {
      const all = document.querySelectorAll('*');
      for (const el of all) {
        const cs = window.getComputedStyle(el);
        const bf =
          cs.getPropertyValue('backdrop-filter') || cs.getPropertyValue('-webkit-backdrop-filter');
        if (bf && bf !== 'none') return true;
      }
      return false;
    });
    expect(hasAnyBackdropFilter).toBe(false);

    // 4. Gate 0.2 — In-Worker 50k AoSoA + 10k Rapier3D Timing & Fixed 32 MiB Memory Invariant
    expect(mAfterGameplay.hostMode).toBe('worker-sab');
    expect(mAfterGameplay.backend).toBe(isCiSoftware ? 'webgl2' : 'webgpu');
    expect(mAfterGameplay.totalEntities).toBe(50_000);
    expect(mAfterGameplay.awakeBodies).toBeLessThanOrEqual(2_200);
    expect(mAfterGameplay.visibleInstances).toBeGreaterThan(1_000);
    expect(mAfterGameplay.activeBuckets).toBeGreaterThan(0);
    expect(mAfterGameplay.wasmMemoryBytes).toBe(33_554_432);
    expect(mAfterGameplay.memoryGrowCount).toBe(0);
    expect(mAfterGameplay.oddTickSampleCount).toBeGreaterThanOrEqual(targetOddTicks);
    if (!isCiSoftware) {
      expect(mAfterGameplay.p95SimStepMs).toBeLessThanOrEqual(5.5);
    }

    // 5. Gate 0.3A — Stationary-camera live 50k entity animation proof (EXCLUDING top-left HUD rect!)
    const activeShotPath = resolve(SCREENSHOT_DIR, 'sandbox-webgpu-50k-active.png');
    const pngStaticA = await page.screenshot({ path: activeShotPath, type: 'png' });
    const staticStartFrame = mAfterGameplay.frameIndex;

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 15_000, intervals: [50, 100] },
      )
      .toBeGreaterThanOrEqual(staticStartFrame + 10);

    const pngStaticB = await page.screenshot({ type: 'png' });
    const stationaryStats = await analyzePngScreenshotsInBrowser(page, pngStaticA, pngStaticB, {
      excludeRect: HUD_EXCLUSION_RECT,
    });
    expect(stationaryStats.width).toBe(1280);
    expect(stationaryStats.height).toBe(720);
    expect(stationaryStats.meanLuma).toBeGreaterThan(10);
    expect(stationaryStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(stationaryStats.uniqueBucketColors).toBeGreaterThan(40);
    // Proves 50k dynamic 3D entities are actively animating outside the HUD while camera stays still!
    expect(stationaryStats.diffPixelsVsPrev).toBeGreaterThan(100);

    // 6. Gate 0.1 E2E — REAL Playwright browser mouse drag + click (bypasses mocks, exercises real DOM listeners!)
    const beforeInput = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(760, 330, { steps: 6 });
    await page.mouse.up({ button: 'left' });

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return (
            m.emittedAudioPacketsTotal > beforeInput.emittedAudioPacketsTotal &&
            Math.abs(m.cameraQuat[1] - beforeInput.cameraQuat[1]) > 1e-3
          );
        },
        { timeout: 10_000, intervals: [50, 100] },
      )
      .toBe(true);

    const pngAfterLook = await page.screenshot({ type: 'png' });
    const lookStats = await analyzePngScreenshotsInBrowser(page, pngStaticB, pngAfterLook);
    expect(lookStats.diffPixelsVsPrev).toBeGreaterThan(1_000);

    // 7. Real keyboard interaction: `F3` visibly toggles HUD OFF and back ON
    const f3StartFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 10_000, intervals: [50, 100] },
      )
      .toBeGreaterThanOrEqual(f3StartFrame + 3);
    const pngHudHidden = await page.screenshot({ type: 'png' });
    const hudHideStats = await analyzePngScreenshotsInBrowser(page, pngHudHidden, pngAfterLook, {
      includeRect: HUD_PANEL_RECT,
    });
    expect(hudHideStats.diffPixelsVsPrev).toBeGreaterThan(5_000);

    const f3RestoreFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics()))
      .frameIndex;
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 10_000, intervals: [50, 100] },
      )
      .toBeGreaterThanOrEqual(f3RestoreFrame + 3);
    const pngHudRestored = await page.screenshot({ type: 'png' });
    const hudRestoreStats = await analyzePngScreenshotsInBrowser(
      page,
      pngHudRestored,
      pngHudHidden,
      { includeRect: HUD_PANEL_RECT },
    );
    expect(hudRestoreStats.diffPixelsVsPrev).toBeGreaterThan(5_000);

    // 8. `Escape` opens Tier-1 Pause UI
    await page.keyboard.press('Escape');
    await page.waitForSelector('.e3-pause-scrim[data-open="true"]', { state: 'visible' });

    const pauseShotPath = resolve(SCREENSHOT_DIR, 'sandbox-webgpu-pause-ui.png');
    const pngPause = await page.screenshot({ path: pauseShotPath, type: 'png' });
    const pauseStats = await analyzePngScreenshotsInBrowser(page, pngPause, pngHudRestored);
    expect(pauseStats.width).toBe(1280);
    expect(pauseStats.height).toBe(720);
    expect(pauseStats.diffPixelsVsPrev).toBeGreaterThan(50_000);

    // Resume via real button click and verify `display: none` (`0` compositor layers over gameplay swapchain)
    await page.click('button[data-action="resume"]');
    const scrimDisplay = await page.evaluate(() => {
      const scrim = document.querySelector('.e3-pause-scrim')!;
      return window.getComputedStyle(scrim).display;
    });
    expect(scrimDisplay).toBe('none');
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.3B — Forced WebGL 2 Fallback (?forceWebGL=1) 2048x64 RGBA32F DataTexture Animates Past Frame 1', async ({
    page,
  }) => {
    const errors = await attachErrorCollectors(page);

    await page.goto('/?forceWebGL=1');
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    // Deterministically poll for >= 8 rendered frames on WebGLBackend
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 25_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(8);

    const m1 = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(m1.backend).toBe('webgl2');
    expect(m1.totalEntities).toBe(50_000);
    expect(m1.visibleInstances).toBeGreaterThan(1_000);

    const webglShotPath = resolve(SCREENSHOT_DIR, 'sandbox-webgl2-fallback-50k.png');
    const pngWebGlStaticA = await page.screenshot({ path: webglShotPath, type: 'png' });

    // 1. Stationary-camera two-screenshot diff (EXCLUDING top-left HUD rect) proves WebGL 2
    //    2048x64 RGBA32F DataTexture instance transforms are truly updating past Frame 1!
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 20_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(m1.frameIndex + 10);

    const pngWebGlStaticB = await page.screenshot({ type: 'png' });
    const stationaryWebglStats = await analyzePngScreenshotsInBrowser(
      page,
      pngWebGlStaticA,
      pngWebGlStaticB,
      { excludeRect: HUD_EXCLUSION_RECT },
    );
    expect(stationaryWebglStats.width).toBe(1280);
    expect(stationaryWebglStats.height).toBe(720);
    expect(stationaryWebglStats.meanLuma).toBeGreaterThan(10);
    expect(stationaryWebglStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(stationaryWebglStats.uniqueBucketColors).toBeGreaterThan(40);
    expect(stationaryWebglStats.diffPixelsVsPrev).toBeGreaterThan(100);

    // 2. Real Playwright mouse drag + deterministic frame poll verifies interactive WebGL 2 camera look
    const beforeDragFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics()))
      .frameIndex;
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(740, 345, { steps: 5 });
    await page.mouse.up({ button: 'left' });

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 20_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(beforeDragFrame + 8);

    const pngWebGlAfterLook = await page.screenshot({ type: 'png' });
    const webglLookStats = await analyzePngScreenshotsInBrowser(
      page,
      pngWebGlStaticB,
      pngWebGlAfterLook,
    );
    expect(webglLookStats.diffPixelsVsPrev).toBeGreaterThan(1_000);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.3C — No-Postprocessing Fallback HUD (?noPost=1) Renders Scene + Dark-Slate Overlay & Toggles via F3', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(isCiSoftware ? '/?noPost=1&forceWebGL=1' : '/?noPost=1');
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 25_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(6);

    const pngFallbackOn = await page.screenshot({ type: 'png' });

    // Verify 3D scene rendered cleanly outside HUD bounds under ?noPost=1
    const sceneOutsideHudStats = await analyzePngScreenshotsInBrowser(
      page,
      pngFallbackOn,
      undefined,
      { excludeRect: HUD_EXCLUSION_RECT },
    );
    expect(sceneOutsideHudStats.width).toBe(1280);
    expect(sceneOutsideHudStats.height).toBe(720);
    expect(sceneOutsideHudStats.meanLuma).toBeGreaterThan(10);
    expect(sceneOutsideHudStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(sceneOutsideHudStats.uniqueBucketColors).toBeGreaterThan(40);

    // Verify HUD panel is visibly rendered AND has crisp dark-slate background (not double-gamma washed-out grey)
    const hudVisibleStats = await analyzePngScreenshotsInBrowser(page, pngFallbackOn, undefined, {
      includeRect: HUD_PANEL_RECT,
    });
    expect(hudVisibleStats.nonBlackRatio).toBeGreaterThan(0.15);
    expect(hudVisibleStats.uniqueBucketColors).toBeGreaterThan(3);
    expect(hudVisibleStats.medianLuma).toBeLessThan(60);

    // Toggle HUD off via F3: proves the fallback orthographic HUD was actually drawn (not backface-culled!)
    const startFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 15_000, intervals: [50, 100] },
      )
      .toBeGreaterThanOrEqual(startFrame + 3);

    const pngFallbackOff = await page.screenshot({ type: 'png' });
    const hudToggleDiff = await analyzePngScreenshotsInBrowser(
      page,
      pngFallbackOff,
      pngFallbackOn,
      { includeRect: HUD_PANEL_RECT },
    );
    expect(hudToggleDiff.diffPixelsVsPrev).toBeGreaterThan(5_000);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.1B — Forced Mode B Main-Thread Non-SAB Fallback (?forceModeB=1) Visual & Input Parity', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(isCiSoftware ? '/?forceModeB=1&forceWebGL=1' : '/?forceModeB=1');
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return m.frameIndex;
        },
        { timeout: 25_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(8);

    const modeBState = await page.evaluate(async () => {
      const eng = window.__ENGINE__!;
      const metrics = await eng.requestMetrics();
      return {
        hostMode: eng.hostMode,
        isSharedInput: eng.inputTransport.isShared,
        audioMode: eng.audioHost?.transport.mode ?? 'fallback',
        metrics,
      };
    });

    expect(modeBState.hostMode).toBe('main-fallback');
    expect(modeBState.isSharedInput).toBe(false);
    expect(modeBState.audioMode).toBe('transferable-pool');
    expect(modeBState.metrics.totalEntities).toBe(50_000);
    expect(modeBState.metrics.visibleInstances).toBeGreaterThan(1_000);
    expect(modeBState.metrics.memoryGrowCount).toBe(0);
    expect(modeBState.metrics.frameIndex).toBeGreaterThan(5);

    const pngModeB1 = await page.screenshot({ type: 'png' });
    const modeB1Stats = await analyzePngScreenshotsInBrowser(page, pngModeB1);
    expect(modeB1Stats.width).toBe(1280);
    expect(modeB1Stats.height).toBe(720);
    expect(modeB1Stats.meanLuma).toBeGreaterThan(10);
    expect(modeB1Stats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(modeB1Stats.uniqueBucketColors).toBeGreaterThan(40);

    // Real mouse drag + click in Mode B verifies input -> Wasm sim -> camera + audio parity
    const beforeInput = modeBState.metrics;
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(760, 330, { steps: 6 });
    await page.mouse.up({ button: 'left' });

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return (
            m.emittedAudioPacketsTotal > beforeInput.emittedAudioPacketsTotal &&
            Math.abs(m.cameraQuat[1] - beforeInput.cameraQuat[1]) > 1e-3 &&
            m.frameIndex >= beforeInput.frameIndex + 4
          );
        },
        { timeout: 15_000, intervals: [50, 100] },
      )
      .toBe(true);

    const pngModeB2 = await page.screenshot({ type: 'png' });
    const modeBDiffStats = await analyzePngScreenshotsInBrowser(page, pngModeB2, pngModeB1);
    expect(modeBDiffStats.diffPixelsVsPrev).toBeGreaterThan(1_000);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.1C — Mode A Live Viewport Resize, Forced SIMD128 (?forceSimd128=1) & Strict CSP Zero-Inline-Style Verification', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(isCiSoftware ? '/?forceSimd128=1&forceWebGL=1' : '/?forceSimd128=1');
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 25_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(6);

    // Verify forced SIMD128 tier, Mode A worker, and zero inline `<style>` tags under strict `style-src 'self'`
    const bootState = await page.evaluate(async () => {
      const m = await window.__ENGINE__!.requestMetrics();
      return {
        hostMode: m.hostMode,
        simdTier: m.simdTier,
        frameIndex: m.frameIndex,
        inlineStyleTags: document.querySelectorAll('style').length,
      };
    });
    expect(bootState.hostMode).toBe('worker-sab');
    expect(bootState.simdTier).toBe('simd128');
    expect(bootState.inlineStyleTags).toBe(0);

    // 1. Live active Mode A viewport resize -> OffscreenCanvas swapchain & projection update cleanly
    await page.setViewportSize({ width: 960, height: 540 });
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 15_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(bootState.frameIndex + 6);

    const pngResized = await page.screenshot({ type: 'png' });
    const resizedStats = await analyzePngScreenshotsInBrowser(page, pngResized, undefined, {
      excludeRect: HUD_EXCLUSION_RECT,
    });
    expect(resizedStats.width).toBe(960);
    expect(resizedStats.height).toBe(540);
    expect(resizedStats.meanLuma).toBeGreaterThan(10);
    expect(resizedStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(resizedStats.uniqueBucketColors).toBeGreaterThan(40);

    // 2. Paused viewport resize + resume verifies paused frustum re-cull & static re-render
    await page.keyboard.press('Escape');
    await page.waitForSelector('.e3-pause-scrim[data-open="true"]', { state: 'visible' });
    await page.setViewportSize({ width: 800, height: 600 });
    await page.click('button[data-action="resume"]');
    const afterResumeStart = (await page.evaluate(() => window.__ENGINE__!.requestMetrics()))
      .frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 15_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(afterResumeStart + 4);

    const pngResumed = await page.screenshot({ type: 'png' });
    const resumedStats = await analyzePngScreenshotsInBrowser(page, pngResumed);
    expect(resumedStats.width).toBe(800);
    expect(resumedStats.height).toBe(600);
    expect(resumedStats.meanLuma).toBeGreaterThan(10);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.4 — Real Chromium AudioWorklet #![no_std] 64-Voice Spatial Occluded DSP (Mode A SAB & Mode B Transferable)', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    // Use `/?noBoot=1` so the 50k render/sim worker does not contend with microsecond DSP benchmark timing
    await page.goto('/?noBoot=1');
    await page.waitForFunction(
      () =>
        typeof window.__RUN_AUDIO_GATE_04__ === 'function' &&
        typeof window.__RUN_GATE_0_4_BROWSER_WORKLET__ === 'function',
    );
    expect(await page.evaluate(() => window.__ENGINE__ === undefined)).toBe(true);

    // 1. Mode A (SharedArrayBuffer SPSC Ring)
    const audioGateA = await page.evaluate(() => window.__RUN_AUDIO_GATE_04__!());
    expect(audioGateA.transportMode).toBe('sab-spsc');
    expect(audioGateA.renderedFrames).toBe(57_600);
    expect(audioGateA.hasNonFinite).toBe(false);
    expect(audioGateA.peakActiveVoices).toBe(64);
    expect(audioGateA.sampledQuantaCount).toBeGreaterThanOrEqual(20);
    expect(audioGateA.activeRmsL).toBeGreaterThan(0.005);
    expect(audioGateA.activeRmsR).toBeGreaterThan(0.005);
    expect(audioGateA.stereoDiffEnergy).toBeGreaterThan(0.0005);
    expect(audioGateA.maxAbsSample).toBeLessThanOrEqual(0.97);
    expect(audioGateA.decayRmsL).toBeLessThan(audioGateA.activeRmsL * 0.25);
    if (!isCiSoftware) {
      expect(audioGateA.p95QuantumUs).toBeLessThanOrEqual(450);
    }
    expect(audioGateA.underruns).toBe(0);

    // 2. Mode B (4 x 4,160 B Transferable ArrayBuffer Pool — `?forceModeB=1` parity)
    const audioGateB = await page.evaluate(() =>
      window.__RUN_GATE_0_4_BROWSER_WORKLET__!(undefined, { forceModeB: true }),
    );
    expect(audioGateB.transportMode).toBe('transferable-pool');
    expect(audioGateB.renderedFrames).toBe(57_600);
    expect(audioGateB.hasNonFinite).toBe(false);
    expect(audioGateB.peakActiveVoices).toBe(64);
    expect(audioGateB.sampledQuantaCount).toBeGreaterThanOrEqual(20);
    expect(audioGateB.activeRmsL).toBeGreaterThan(0.005);
    expect(audioGateB.activeRmsR).toBeGreaterThan(0.005);
    expect(audioGateB.stereoDiffEnergy).toBeGreaterThan(0.0005);
    expect(audioGateB.maxAbsSample).toBeLessThanOrEqual(0.97);
    expect(audioGateB.decayRmsL).toBeLessThan(audioGateB.activeRmsL * 0.25);
    if (!isCiSoftware) {
      expect(audioGateB.p95QuantumUs).toBeLessThanOrEqual(450);
    }
    expect(audioGateB.underruns).toBe(0);

    await expectZeroErrorsAndCspViolations(page, errors);
  });
});
