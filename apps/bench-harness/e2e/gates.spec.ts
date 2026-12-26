import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// Never dirty tracked `docs/screenshots/*.png` during normal E2E runs; only write there when explicitly requested.
const SCREENSHOT_DIR =
  process.env.UPDATE_DOCS_SCREENSHOTS === '1'
    ? resolve(import.meta.dirname, '../../../docs/screenshots')
    : resolve(import.meta.dirname, '../../../test-results/e2e-screenshots');

interface DecodedImageStats {
  width: number;
  height: number;
  meanLuma: number;
  nonBlackRatio: number;
  uniqueBucketColors: number;
  diffPixelsVsPrev: number;
}

async function analyzePngScreenshotsInBrowser(
  page: Page,
  pngCurrent: Buffer,
  pngPrevious?: Buffer,
): Promise<DecodedImageStats> {
  const b64Curr = pngCurrent.toString('base64');
  const b64Prev = pngPrevious ? pngPrevious.toString('base64') : null;

  return page.evaluate(
    async ({ curr, prev }) => {
      async function decodeRgba(b64: string): Promise<{
        width: number;
        height: number;
        data: Uint8ClampedArray;
      }> {
        const resp = await fetch(`data:image/png;base64,${b64}`);
        const bmp = await createImageBitmap(await resp.blob());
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
      const totalPixels = imgA.width * imgA.height;
      let lumaSum = 0;
      let nonBlack = 0;
      let diffPixels = 0;
      const colorBuckets = new Set<number>();

      for (let i = 0; i < dataA.length; i += 4) {
        const r = dataA[i]!;
        const g = dataA[i + 1]!;
        const b = dataA[i + 2]!;
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lumaSum += luma;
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

      return {
        width: imgA.width,
        height: imgA.height,
        meanLuma: lumaSum / Math.max(1, totalPixels),
        nonBlackRatio: nonBlack / Math.max(1, totalPixels),
        uniqueBucketColors: colorBuckets.size,
        diffPixelsVsPrev: diffPixels,
      };
    },
    { curr: b64Curr, prev: b64Prev },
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
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
      }
    });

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
        const bf = cs.getPropertyValue('backdrop-filter') || cs.getPropertyValue('-webkit-backdrop-filter');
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

    // 5. Gate 0.3A — Stationary-camera live 50k entity animation proof (NO camera movement!)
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
    const stationaryStats = await analyzePngScreenshotsInBrowser(page, pngStaticA, pngStaticB);
    expect(stationaryStats.width).toBe(1280);
    expect(stationaryStats.height).toBe(720);
    expect(stationaryStats.meanLuma).toBeGreaterThan(10);
    expect(stationaryStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(stationaryStats.uniqueBucketColors).toBeGreaterThan(40);
    // Proves 50k dynamic entities are actively animating even while camera stays completely still!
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

    // 7. Real keyboard interaction (`F3` prevented cleanly, `Escape` opens Tier-1 Pause UI)
    await page.keyboard.press('F3');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.e3-pause-scrim[data-open="true"]', { state: 'visible' });

    const pauseShotPath = resolve(SCREENSHOT_DIR, 'sandbox-webgpu-pause-ui.png');
    const pngPause = await page.screenshot({ path: pauseShotPath, type: 'png' });
    const pauseStats = await analyzePngScreenshotsInBrowser(page, pngPause, pngAfterLook);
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
    expect(errors).toEqual([]);
  });

  test('Gate 0.3B — Forced WebGL 2 Fallback (?forceWebGL=1) 2048x64 RGBA32F DataTexture Animates Past Frame 1', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
      }
    });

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
    const pngWebGl1 = await page.screenshot({ path: webglShotPath, type: 'png' });

    // Real Playwright mouse drag + deterministic frame poll to prove `getPBO()` bug is bypassed past Frame 1!
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(740, 345, { steps: 5 });
    await page.mouse.up({ button: 'left' });

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 20_000, intervals: [50, 100, 150] },
      )
      .toBeGreaterThanOrEqual(m1.frameIndex + 8);

    const pngWebGl2 = await page.screenshot({ type: 'png' });
    const webglStats = await analyzePngScreenshotsInBrowser(page, pngWebGl1, pngWebGl2);

    expect(webglStats.width).toBe(1280);
    expect(webglStats.height).toBe(720);
    expect(webglStats.meanLuma).toBeGreaterThan(10);
    expect(webglStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(webglStats.uniqueBucketColors).toBeGreaterThan(40);
    expect(webglStats.diffPixelsVsPrev).toBeGreaterThan(1_000);
    expect(errors).toEqual([]);
  });

  test('Gate 0.1B — Forced Mode B Main-Thread Non-SAB Fallback (?forceModeB=1) Isometric Parity', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
      }
    });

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
    expect(errors).toEqual([]);
  });

  test('Gate 0.4 — Real Chromium AudioWorklet #![no_std] 64-Voice Spatial Occluded DSP & Subnormal Decay', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
      }
    });

    await page.goto(isCiSoftware ? '/?forceWebGL=1' : '/');
    await page.waitForFunction(() => typeof window.__RUN_AUDIO_GATE_04__ === 'function');

    const audioGate = await page.evaluate(() => window.__RUN_AUDIO_GATE_04__!());

    expect(audioGate.renderedFrames).toBe(57_600);
    expect(audioGate.hasNonFinite).toBe(false);
    expect(audioGate.peakActiveVoices).toBe(64);
    expect(audioGate.sampledQuantaCount).toBeGreaterThanOrEqual(20);
    expect(audioGate.activeRmsL).toBeGreaterThan(0.005);
    expect(audioGate.activeRmsR).toBeGreaterThan(0.005);
    expect(audioGate.stereoDiffEnergy).toBeGreaterThan(0.0005);
    expect(audioGate.maxAbsSample).toBeLessThanOrEqual(0.97);
    expect(audioGate.decayRmsL).toBeLessThan(audioGate.activeRmsL * 0.25);
    if (!isCiSoftware) {
      expect(audioGate.p95QuantumUs).toBeLessThanOrEqual(450);
    }
    expect(audioGate.underruns).toBe(0);
    expect(errors).toEqual([]);
  });
});
