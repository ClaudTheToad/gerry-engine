import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GameHandle } from '@gerry-engine/gameplay';
import type { EngineInspectorController, EngineStateProbe } from '@gerry-engine/runtime';
import { LOOK_PRESET_NAMES, type LookPresetName } from '@gerry-engine/runtime/look';
import { expect, test, type Page } from '@playwright/test';
import { assertRenderContract } from './helpers/agent-oracle';

interface LookDevTestWindow {
  __ENGINE__?: GameHandle;
  __ENGINE_BOOT_ERROR__?: string;
  __ENGINE_RUNTIME_ERRORS__?: string[];
  __GERRY_STATE_PROBE__?: EngineStateProbe;
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SANDBOX_PORT = process.env.PLAYWRIGHT_SANDBOX_PORT || '4173';
const SANDBOX_URL = process.env.PLAYWRIGHT_SANDBOX_URL || `http://127.0.0.1:${SANDBOX_PORT}`;
const SCREENSHOT_DIR = process.env.LOOKDEV_SCREENSHOT_DIR
  ? resolve(process.env.LOOKDEV_SCREENSHOT_DIR)
  : resolve(REPO_ROOT, 'test-results/lookdev-screenshots');

interface ErrorTracker {
  readonly errors: string[];
  readonly failedUrls: string[];
}

async function attachErrorTracker(page: Page): Promise<ErrorTracker> {
  const errors: string[] = [];
  const failedUrls: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      failedUrls.push(`${res.status()} ${res.url()}`);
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
  return { errors, failedUrls };
}

async function assertCleanRuntime(page: Page, tracker: ErrorTracker): Promise<void> {
  const csp = await page.evaluate(
    () =>
      (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ ?? [],
  );
  const runtimeErrors = await page.evaluate(
    () => (window as unknown as LookDevTestWindow).__ENGINE_RUNTIME_ERRORS__ ?? [],
  );
  expect(csp).toEqual([]);
  expect(runtimeErrors).toEqual([]);
  expect(tracker.failedUrls).toEqual([]);
  expect(tracker.errors).toEqual([]);
}

function pollOpts(
  isCiSoftware: boolean,
  hwTimeoutMs: number,
  ciTimeoutMs = Math.max(hwTimeoutMs * 2, 60_000),
): { timeout: number; intervals: number[] } {
  return {
    timeout: isCiSoftware ? ciTimeoutMs : hwTimeoutMs,
    intervals: isCiSoftware ? [300, 500, 750] : [50, 100, 150],
  };
}

interface CanvasHistogramStats {
  readonly width: number;
  readonly height: number;
  readonly meanLuma: number;
  readonly nonBlackRatio: number;
  readonly nonClippedRatio: number;
  readonly uniqueBucketColors: number;
  readonly diffPixelsVsPrev: number;
}

async function analyzeScreenshotHistogram(
  page: Page,
  pngCurrent: Buffer,
  pngPrevious?: Buffer,
): Promise<CanvasHistogramStats> {
  const b64Curr = pngCurrent.toString('base64');
  const b64Prev = pngPrevious ? pngPrevious.toString('base64') : null;
  return page.evaluate(
    async ({ curr, prev }) => {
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
      const total = imgA.width * imgA.height;

      let lumaSum = 0;
      let nonBlack = 0;
      let nonClipped = 0;
      let diffPixels = 0;
      const colorBuckets = new Set<number>();

      for (let i = 0; i < dataA.length; i += 4) {
        const r = dataA[i]!;
        const g = dataA[i + 1]!;
        const b = dataA[i + 2]!;
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        lumaSum += luma;
        if (luma > 4) nonBlack += 1;
        if (luma < 252) nonClipped += 1;
        colorBuckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
        if (imgB) {
          const dr = Math.abs(r - imgB.data[i]!);
          const dg = Math.abs(g - imgB.data[i + 1]!);
          const db = Math.abs(b - imgB.data[i + 2]!);
          if (dr + dg + db > 18) diffPixels += 1;
        }
      }

      return {
        width: imgA.width,
        height: imgA.height,
        meanLuma: lumaSum / Math.max(1, total),
        nonBlackRatio: nonBlack / Math.max(1, total),
        nonClippedRatio: nonClipped / Math.max(1, total),
        uniqueBucketColors: colorBuckets.size,
        diffPixelsVsPrev: diffPixels,
      };
    },
    { curr: b64Curr, prev: b64Prev },
  );
}

async function waitForNextFrames(
  page: Page,
  deltaFrames: number,
  isCiSoftware: boolean,
): Promise<number> {
  const start = await page.evaluate(
    () => (window as unknown as LookDevTestWindow).__ENGINE__!.requestMetrics(),
  );
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE__!.requestMetrics()))
          .frameIndex,
      pollOpts(isCiSoftware, 12_000, 60_000),
    )
    .toBeGreaterThanOrEqual(start.frameIndex + deltaFrames);
  return start.frameIndex + deltaFrames;
}

async function countInlineStyleAttrs(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      Array.from(document.querySelectorAll('[style]')).filter(
        (n) => !(n.tagName === 'INPUT' && n.getAttribute('style') === ''),
      ).length,
  );
}

async function hasAnyBackdropFilter(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const s = window.getComputedStyle(el);
      const bf = s.getPropertyValue('backdrop-filter');
      const wbf = s.getPropertyValue('-webkit-backdrop-filter');
      if ((bf && bf !== 'none') || (wbf && wbf !== 'none')) return true;
    }
    return false;
  });
}

test.describe('Foundry v0.6 Look-Dev Tab, Presets, Live Uniforms & Telemetry Cleanliness', () => {
  test('Look-Dev 01 — Lazy Tab, 6 Canonical Presets, Live Sliders, Copy .gscene.json, Histogram & Zero Reflows', async ({
    page,
    context,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 360_000 : 180_000);
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const tracker = await attachErrorTracker(page);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    await page.goto(
      `${SANDBOX_URL}/?probe=1&tour=1${isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''}`,
    );
    await page.waitForFunction(
      () => {
        const w = window as unknown as LookDevTestWindow;
        return Boolean(
          (w.__ENGINE__ && w.__GERRY_STATE_PROBE__ && w.__GERRY_INSPECTOR__) ||
            w.__ENGINE_BOOT_ERROR__,
        );
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
    ).toBeNull();

    await expect
      .poll(
        async () =>
          (await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE__!.requestMetrics()))
            .frameIndex,
        pollOpts(isCiSoftware, 30_000, 60_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    await assertRenderContract(page);

    // 1. Verify ?tour=1 cleanly hides ZeroGcTelemetryHud while keeping #ge-foundry-hud visible (< 10% area)
    const hud = page.locator('#ge-foundry-hud');
    await expect(hud).toBeVisible();
    await expect(hud).toHaveAttribute('data-tour', 'true');
    await expect(hud).toHaveAttribute('data-telemetry-hidden', 'true');
    const tourHudSnap = await page.evaluate(() =>
      (window as unknown as LookDevTestWindow).__GERRY_INSPECTOR__!.snapshot(),
    );
    expect(tourHudSnap.hudEnabled).toBe(false);
    expect(tourHudSnap.look.preset).toBe('foundry-breach');
    expect(tourHudSnap.look.fog.mode).toBe('height');

    // [F3] toggles ZeroGcTelemetryHud ON and back OFF cleanly
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => (window as unknown as LookDevTestWindow).__GERRY_INSPECTOR__!.snapshot()))
            .hudEnabled,
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(true);
    await expect(hud).toHaveAttribute('data-telemetry-hidden', 'false');
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => (window as unknown as LookDevTestWindow).__GERRY_INSPECTOR__!.snapshot()))
            .hudEnabled,
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(false);
    await expect(hud).toHaveAttribute('data-telemetry-hidden', 'true');

    // 2. Open Vault Door + move to Prospect Overview for vivid Foundry lighting screenshots
    await page.click('#ge-foundry-breach-btn');
    await expect(hud).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 45_000 : 8_000,
    });
    for (let step = 0; step < 4; step++) {
      const wp = await hud.getAttribute('data-waypoint');
      if (wp === '2') break;
      await page.click('#ge-foundry-nextcam-btn');
      await page.waitForTimeout(isCiSoftware ? 200 : 60);
    }
    await waitForNextFrames(page, isCiSoftware ? 3 : 10, isCiSoftware);

    // Steady-state LayoutCount === 0 check while tour plays cleanly with drawer closed
    const getLayoutCount = async (): Promise<number> => {
      const m = await cdp.send('Performance.getMetrics');
      return m.metrics.find((entry) => entry.name === 'LayoutCount')?.value ?? 0;
    };
    const layoutBefore = await getLayoutCount();
    await waitForNextFrames(page, isCiSoftware ? 3 : 12, isCiSoftware);
    const layoutAfter = await getLayoutCount();
    expect(layoutAfter - layoutBefore).toBe(0);

    // Capture full-window screenshot of default v0.6 'foundry-breach' look
    const pngFoundryBreach = await page.screenshot({
      path: resolve(SCREENSHOT_DIR, 'lookdev-foundry-breach.png'),
      type: 'png',
    });
    const foundryStats = await analyzeScreenshotHistogram(page, pngFoundryBreach);
    expect(foundryStats.width).toBe(1280);
    expect(foundryStats.height).toBe(720);
    expect(foundryStats.meanLuma).toBeGreaterThan(5);
    expect(foundryStats.meanLuma).toBeLessThan(245);
    expect(foundryStats.nonBlackRatio).toBeGreaterThan(0.15);
    expect(foundryStats.nonClippedRatio).toBeGreaterThan(0.85);
    expect(foundryStats.uniqueBucketColors).toBeGreaterThan(25);

    // Trigger Shockwave to exercise deterministic RenderAnimRecord.fx pulse & decay back to 0
    await page.click('#ge-foundry-pulse-btn');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as LookDevTestWindow).__ENGINE__!.readUiState()[6] ?? 0,
          ),
        pollOpts(isCiSoftware, 8_000, 30_000),
      )
      .toBeGreaterThanOrEqual(1);
    await waitForNextFrames(page, isCiSoftware ? 2 : 8, isCiSoftware);

    // 3. Open Inspector drawer and verify lazy Look-Dev tab creation
    await expect(page.locator('#ge-look-preset-foundry-breach')).toHaveCount(0);
    await page.click('#ge-foundry-inspector-btn');
    const drawer = page.locator('#ge-foundry-inspector-drawer');
    await expect(drawer).toHaveAttribute('data-open', 'true');
    await expect(page.locator('#ge-look-preset-foundry-breach')).toHaveCount(0);

    await page.click('#ge-inspector-tab-look');
    await expect(drawer).toHaveAttribute('data-tab', 'look');
    await expect(page.locator('#ge-inspector-tab-look')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#ge-look-preset-foundry-breach')).toHaveCount(1);
    await expect(page.locator('#ge-look-preset-foundry-breach')).toHaveAttribute('aria-pressed', 'true');

    // 4. Cycle all 6 canonical presets and check live LookDev state + canvas histogram
    const presetPngs = new Map<LookPresetName, Buffer>();
    const cycleOrder: readonly LookPresetName[] = [
      'golden-hour',
      'alpine-daylight',
      'overcast-noir',
      'neon-cyber',
      'studio-clean',
      'foundry-breach',
    ];
    for (const preset of cycleOrder) {
      await page.click(`#ge-look-preset-${preset}`);
      for (const other of LOOK_PRESET_NAMES) {
        await expect(page.locator(`#ge-look-preset-${other}`)).toHaveAttribute(
          'aria-pressed',
          other === preset ? 'true' : 'false',
        );
      }
      await expect
        .poll(
          async () =>
            await page.evaluate(
              () => (window as unknown as LookDevTestWindow).__GERRY_INSPECTOR__!.getLook().preset,
            ),
          pollOpts(isCiSoftware, 5_000, 20_000),
        )
        .toBe(preset);
      await waitForNextFrames(page, isCiSoftware ? 2 : 5, isCiSoftware);

      const shotOpts =
        preset === 'golden-hour'
          ? { path: resolve(SCREENSHOT_DIR, 'lookdev-golden-hour-tab.png'), type: 'png' as const }
          : { type: 'png' as const };
      const png = await page.screenshot(shotOpts);
      presetPngs.set(preset, png);
      const hist = await analyzeScreenshotHistogram(page, png, pngFoundryBreach);
      expect(hist.meanLuma).toBeGreaterThan(5);
      expect(hist.meanLuma).toBeLessThan(245);
      expect(hist.nonBlackRatio).toBeGreaterThan(0.15);
      expect(hist.nonClippedRatio).toBeGreaterThan(0.85);
      expect(hist.uniqueBucketColors).toBeGreaterThan(20);
      if (preset !== 'foundry-breach') {
        expect(hist.diffPixelsVsPrev).toBeGreaterThan(2_000);
      }
    }

    // 5. Switch to 'golden-hour' and adjust live uniform sliders (sun, hemisphere, fog, sky, post, grade)
    await page.click('#ge-look-preset-golden-hour');
    const setRange = async (selector: string, val: string): Promise<void> => {
      const loc = page.locator(selector);
      await loc.fill(val);
      await loc.dispatchEvent('change');
    };
    await setRange('#ge-look-sun-elev', '32');
    await setRange('#ge-look-sun-azim', '145');
    await setRange('#ge-look-sun-intensity', '2.9');
    await setRange('#ge-look-hemi-intensity', '0.7');
    await setRange('#ge-look-sky-rayleigh', '2.4');
    await setRange('#ge-look-sky-clouds', '0.42');
    await page.selectOption('#ge-look-fog-mode', 'exp2');
    await setRange('#ge-look-fog-density', '0.015');
    await page.selectOption('#ge-look-fog-mode', 'height');
    await setRange('#ge-look-fog-base-height', '1.0');
    await setRange('#ge-look-fog-falloff', '0.16');
    await setRange('#ge-look-fog-inscatter', '10');
    await page.selectOption('#ge-look-tonemap', 'aces');
    await page.selectOption('#ge-look-aa-mode', 'smaa');
    await page.selectOption('#ge-look-bloom-mode', 'dual');
    await setRange('#ge-look-exposure', '1.12');
    await setRange('#ge-look-bloom-strength', '0.32');
    await setRange('#ge-look-bloom-threshold', '0.88');
    await setRange('#ge-look-godrays-intensity', '0.44');
    await setRange('#ge-look-rcas-sharpen', '0.28');
    await setRange('#ge-look-sh9-intensity', '0.40');
    await setRange('#ge-look-grade-temp', '0.08');
    await setRange('#ge-look-grade-tint', '0.02');
    await setRange('#ge-look-grade-saturation', '1.16');
    await setRange('#ge-look-grade-contrast', '1.08');
    await setRange('#ge-look-grade-vignette', '0.20');

    const editedLook = await page.evaluate(() =>
      (window as unknown as LookDevTestWindow).__GERRY_INSPECTOR__!.getLook(),
    );
    expect(editedLook.sky.sunElevationDeg).toBe(32);
    expect(editedLook.sky.sunAzimuthDeg).toBe(145);
    expect(editedLook.sun.intensity).toBeCloseTo(2.9, 3);
    expect(editedLook.hemisphere.intensity).toBeCloseTo(0.7, 3);
    expect(editedLook.sky.rayleigh).toBeCloseTo(2.4, 3);
    expect(editedLook.sky.cloudCoverage).toBeCloseTo(0.42, 3);
    expect(editedLook.fog.mode).toBe('height');
    expect(editedLook.fog.density).toBeCloseTo(0.015, 4);
    expect(editedLook.fog.baseHeight).toBeCloseTo(1.0, 3);
    expect(editedLook.fog.heightFalloff).toBeCloseTo(0.16, 3);
    expect(editedLook.fog.inscatterPower).toBeCloseTo(10, 3);
    expect(editedLook.post.toneMapping).toBe('aces');
    expect(editedLook.post.aaMode).toBe('smaa');
    expect(editedLook.post.bloom.mode).toBe('dual');
    expect(editedLook.post.exposure).toBeCloseTo(1.12, 3);
    expect(editedLook.post.bloom.strength).toBeCloseTo(0.32, 3);
    expect(editedLook.post.bloom.threshold).toBeCloseTo(0.88, 3);
    expect(editedLook.post.godrays?.enabled).toBe(true);
    expect(editedLook.post.godrays?.intensity).toBeCloseTo(0.44, 3);
    expect(editedLook.post.sharpen).toBeCloseTo(0.28, 3);
    expect(editedLook.probes?.enabled).toBe(true);
    expect(editedLook.probes?.intensity).toBeCloseTo(0.4, 3);
    expect(editedLook.post.grade.saturation).toBeCloseTo(1.16, 3);
    expect(editedLook.post.grade.slope[0]).toBeCloseTo(1.08, 3);
    expect(editedLook.post.grade.vignette).toBeCloseTo(0.2, 3);

    // 6. Click "Copy .gscene.json" and verify serialized environment JSON output
    await page.click('#ge-look-copy-gscene-btn');
    const jsonPre = page.locator('#ge-look-gscene-json');
    await expect(jsonPre).toHaveAttribute('data-visible', 'true');
    await expect(jsonPre).toBeVisible();
    const parsedEnv = JSON.parse((await jsonPre.textContent()) ?? '{}') as {
      preset?: string;
      sky?: { sunElevationDeg?: number };
      sun?: { intensity?: number };
      fog?: { mode?: string; density?: number };
      probes?: { enabled?: boolean; intensity?: number };
      post?: {
        toneMapping?: string;
        aaMode?: string;
        exposure?: number;
        bloom?: { mode?: string };
        godrays?: { enabled?: boolean; intensity?: number };
        sharpen?: number;
        grade?: { saturation?: number };
      };
    };
    expect(parsedEnv.sky?.sunElevationDeg).toBe(32);
    expect(parsedEnv.sun?.intensity).toBeCloseTo(2.9, 3);
    expect(parsedEnv.fog?.mode).toBe('height');
    expect(parsedEnv.probes?.enabled).toBe(true);
    expect(parsedEnv.probes?.intensity).toBeCloseTo(0.4, 3);
    expect(parsedEnv.post?.toneMapping).toBe('aces');
    expect(parsedEnv.post?.aaMode).toBe('smaa');
    expect(parsedEnv.post?.bloom?.mode).toBe('dual');
    expect(parsedEnv.post?.exposure).toBeCloseTo(1.12, 3);
    expect(parsedEnv.post?.godrays?.enabled).toBe(true);
    expect(parsedEnv.post?.godrays?.intensity).toBeCloseTo(0.44, 3);
    expect(parsedEnv.post?.sharpen).toBeCloseTo(0.28, 3);
    expect(parsedEnv.post?.grade?.saturation).toBeCloseTo(1.16, 3);

    await waitForNextFrames(page, isCiSoftware ? 2 : 5, isCiSoftware);
    await page.screenshot({
      path: resolve(SCREENSHOT_DIR, 'lookdev-inspector-tab.png'),
      type: 'png',
    });

    // 7. Strict DOM/CSS invariants: 0 inline [style] attributes & 0 backdrop-filter
    expect(await countInlineStyleAttrs(page)).toBe(0);
    expect(await hasAnyBackdropFilter(page)).toBe(false);

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE__?.dispose()).catch(() => {});
  });

  test('Look-Dev 02 — WebGL2 Cold Boot Latency & ?hud=0 Cleanliness', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);

    const bootStartMs = performance.now();
    await page.goto(
      `${SANDBOX_URL}/?forceWebGL=1&probe=1&tour=1${isCiSoftware ? '&preset=mobile' : ''}`,
    );
    await page.waitForFunction(
      () =>
        Boolean(
          (window as unknown as LookDevTestWindow).__ENGINE__ ||
            (window as unknown as LookDevTestWindow).__ENGINE_BOOT_ERROR__,
        ),
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
    ).toBeNull();

    await expect
      .poll(
        async () =>
          (await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE__!.requestMetrics()))
            .frameIndex,
        pollOpts(isCiSoftware, 15_000, 45_000),
      )
      .toBeGreaterThanOrEqual(4);
    const coldBootMs = Math.round(performance.now() - bootStartMs);
    const showcaseBootMs = await page.evaluate(
      () =>
        (
          window as unknown as {
            __GERRY_SHOWCASE_BOOT__?: { assetLoadMs?: number };
          }
        ).__GERRY_SHOWCASE_BOOT__?.assetLoadMs ?? -1,
    );
    testInfo.annotations.push({ type: 'webgl2-cold-boot-ms', description: `${coldBootMs}ms` });
    console.log(
      `[Look-Dev 02] WebGL2 cold boot (${testInfo.project.name}): wall=${coldBootMs} ms, engineBoot=${showcaseBootMs} ms`,
    );
    if (!isCiSoftware) {
      expect(showcaseBootMs).toBeGreaterThan(0);
      expect(showcaseBootMs).toBeLessThanOrEqual(6_500);
      expect(coldBootMs).toBeLessThanOrEqual(10_000);
    } else {
      expect(coldBootMs).toBeLessThanOrEqual(30_000);
    }

    const mWebgl = await page.evaluate(() =>
      (window as unknown as LookDevTestWindow).__ENGINE__!.requestMetrics(),
    );
    expect(mWebgl.backend).toBe('webgl2');

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE__?.dispose()).catch(() => {});

    // Verify ?hud=0 cleanly hides both #ge-foundry-hud and ZeroGcTelemetryHud via CSS class (0 inline styles)
    const trackerHud0 = await attachErrorTracker(page);
    await page.goto(
      `${SANDBOX_URL}/?hud=0&probe=1&tour=1${isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''}`,
    );
    await page.waitForFunction(
      () =>
        Boolean(
          ((window as unknown as LookDevTestWindow).__ENGINE__ &&
            (window as unknown as LookDevTestWindow).__GERRY_INSPECTOR__) ||
            (window as unknown as LookDevTestWindow).__ENGINE_BOOT_ERROR__,
        ),
      { timeout: 60_000 },
    );
    await expect(page.locator('#ge-foundry-hud')).toBeHidden();
    await expect(page.locator('#ge-foundry-hud')).toHaveClass(/ge-foundry-panel--hud-hidden/);
    const snapHud0 = await page.evaluate(() =>
      (window as unknown as LookDevTestWindow).__GERRY_INSPECTOR__!.snapshot(),
    );
    expect(snapHud0.hudEnabled).toBe(false);
    expect(await countInlineStyleAttrs(page)).toBe(0);
    await assertCleanRuntime(page, trackerHud0);
    await page.evaluate(() => (window as unknown as LookDevTestWindow).__ENGINE__?.dispose()).catch(() => {});
  });
});
