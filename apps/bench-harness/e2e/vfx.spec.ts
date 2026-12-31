import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GameHandle, VfxStats } from '@gerry-engine/gameplay';
import type { EngineInspectorController, EngineStateProbe } from '@gerry-engine/runtime';
import { expect, test, type Page } from '@playwright/test';
import type { FoundryManifest } from '../../sandbox/src/showcase/foundry.manifest';
import { assertRenderContract } from './helpers/agent-oracle';

interface RenderBreakdownSnapshot {
  readonly available: boolean;
  readonly frameIndex: number;
  readonly visibleInstances: number;
  readonly activeBuckets: number;
  readonly vfx?: VfxStats | null;
  readonly deviceLost: boolean;
  readonly shaderErrors: number;
  readonly recentGpuErrors: readonly string[];
}

interface VfxTestWindow {
  __ENGINE__?: GameHandle<FoundryManifest>;
  __ENGINE_BOOT_ERROR__?: string;
  __ENGINE_RUNTIME_ERRORS__?: string[];
  __GERRY_STATE_PROBE__?: EngineStateProbe;
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SANDBOX_PORT = process.env.PLAYWRIGHT_SANDBOX_PORT || '4173';
const SANDBOX_URL = process.env.PLAYWRIGHT_SANDBOX_URL || `http://127.0.0.1:${SANDBOX_PORT}`;
const SCREENSHOT_DIR = process.env.VFX_SCREENSHOT_DIR
  ? resolve(process.env.VFX_SCREENSHOT_DIR)
  : resolve(REPO_ROOT, 'test-results/vfx-screenshots');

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
    () => (window as unknown as VfxTestWindow).__ENGINE_RUNTIME_ERRORS__ ?? [],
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

async function waitForNextFrames(
  page: Page,
  deltaFrames: number,
  isCiSoftware: boolean,
): Promise<number> {
  const start = await page.evaluate(
    () => (window as unknown as VfxTestWindow).__ENGINE__!.requestMetrics(),
  );
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__!.requestMetrics()))
          .frameIndex,
      pollOpts(isCiSoftware, 12_000, 60_000),
    )
    .toBeGreaterThanOrEqual(start.frameIndex + deltaFrames);
  return start.frameIndex + deltaFrames;
}

async function getRenderBreakdown(page: Page): Promise<RenderBreakdownSnapshot> {
  return page.evaluate(async () => {
    const insp = (window as unknown as VfxTestWindow).__GERRY_INSPECTOR__;
    if (!insp) throw new Error('Missing __GERRY_INSPECTOR__');
    return await insp.executeInspectQuery<RenderBreakdownSnapshot>({
      type: 'renderBreakdown',
    });
  });
}

async function analyzeScreenshotHistogram(
  page: Page,
  pngCurrent: Buffer,
  pngPrevious?: Buffer,
): Promise<{
  readonly width: number;
  readonly height: number;
  readonly meanLuma: number;
  readonly nonBlackRatio: number;
  readonly diffPixelsVsPrev: number;
  readonly centerDiffPixels: number;
  readonly centerLumaDelta: number;
}> {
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
      const w = imgA.width;
      const h = imgA.height;
      const total = w * h;
      const cx0 = Math.floor(w * 0.36);
      const cx1 = Math.ceil(w * 0.64);
      const cy0 = Math.floor(h * 0.30);
      const cy1 = Math.ceil(h * 0.64);

      let lumaSum = 0;
      let nonBlack = 0;
      let diffPixels = 0;
      let centerDiffPixels = 0;
      let centerLumaSumA = 0;
      let centerLumaSumB = 0;
      let centerCount = 0;

      for (let y = 0; y < h; y++) {
        const inCy = y >= cy0 && y < cy1;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const r = dataA[i]!;
          const g = dataA[i + 1]!;
          const b = dataA[i + 2]!;
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lumaSum += luma;
          if (luma > 4) nonBlack += 1;
          const inCenter = inCy && x >= cx0 && x < cx1;
          if (inCenter) {
            centerLumaSumA += luma;
            centerCount += 1;
          }
          if (imgB) {
            const rb = imgB.data[i]!;
            const gb = imgB.data[i + 1]!;
            const bb = imgB.data[i + 2]!;
            const dr = Math.abs(r - rb);
            const dg = Math.abs(g - gb);
            const db = Math.abs(b - bb);
            if (dr + dg + db > 18) {
              diffPixels += 1;
              if (inCenter) centerDiffPixels += 1;
            }
            if (inCenter) {
              centerLumaSumB += 0.2126 * rb + 0.7152 * gb + 0.0722 * bb;
            }
          }
        }
      }

      const denomCenter = Math.max(1, centerCount);
      return {
        width: w,
        height: h,
        meanLuma: lumaSum / Math.max(1, total),
        nonBlackRatio: nonBlack / Math.max(1, total),
        diffPixelsVsPrev: diffPixels,
        centerDiffPixels,
        centerLumaDelta: (centerLumaSumA - centerLumaSumB) / denomCenter,
      };
    },
    { curr: b64Curr, prev: b64Prev },
  );
}

test.describe('Foundry v0.6.1 GPU/CPU Particles, Ribbons, Lazy Init & Pause Freeze', () => {
  test('VFX 01 — Lazy Boot, triggerVfxDemo Spawn/Trails, Canvas Delta, Pause Freeze & clearVfxDemo', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 360_000 : 180_000);
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const tracker = await attachErrorTracker(page);

    await page.goto(
      `${SANDBOX_URL}/?probe=1&tour=1${isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''}`,
    );
    await page.waitForFunction(
      () => {
        const w = window as unknown as VfxTestWindow;
        return Boolean(
          (w.__ENGINE__ && w.__GERRY_STATE_PROBE__ && w.__GERRY_INSPECTOR__) ||
            w.__ENGINE_BOOT_ERROR__,
        );
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
    ).toBeNull();

    await expect
      .poll(
        async () =>
          (await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__!.requestMetrics()))
            .frameIndex,
        pollOpts(isCiSoftware, 30_000, 60_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    await assertRenderContract(page);

    // 1. Verify strict lazy VFX initialization on idle boot
    const bdLazy = await getRenderBreakdown(page);
    expect(bdLazy.shaderErrors).toBe(0);
    expect(bdLazy.vfx).toBeDefined();
    expect(bdLazy.vfx).not.toBeNull();
    expect(bdLazy.vfx!.initialized).toBe(false);
    expect(bdLazy.vfx!.vramBytes).toBe(0);
    expect(bdLazy.vfx!.computeDispatches).toBe(0);
    expect(bdLazy.vfx!.activeEstimate).toBe(0);
    expect(bdLazy.vfx!.activeEmitters).toBe(0);
    expect(bdLazy.vfx!.activeTrails).toBe(0);

    // 2. Frame Waypoint 2 ("AI Director, Nav & Physics Rig") overlooking [0, 1.8, 4.0] & secBotEntity
    await page.click('#ge-foundry-stop-3');
    await waitForNextFrames(page, isCiSoftware ? 2 : 5, isCiSoftware);
    const pngBefore = await page.screenshot({
      path: resolve(SCREENSHOT_DIR, 'vfx-before-demo.png'),
      type: 'png',
    });

    // 3. Trigger Foundry VFX Demo via typed command
    const demoRes = await page.evaluate(
      () => (window as unknown as VfxTestWindow).__ENGINE__!.call('triggerVfxDemo'),
    );
    expect(demoRes.emitterId).toBeGreaterThanOrEqual(1);
    expect(demoRes.trailId).toBeGreaterThanOrEqual(1);

    await expect
      .poll(
        async () => {
          const bd = await getRenderBreakdown(page);
          return Boolean(
            bd.vfx?.initialized &&
              bd.vfx.activeEstimate > 0 &&
              bd.vfx.activeEmitters > 0 &&
              bd.vfx.activeTrails > 0 &&
              bd.vfx.vramBytes > 0,
          );
        },
        pollOpts(isCiSoftware, 12_000, 60_000),
      )
      .toBe(true);

    await waitForNextFrames(page, isCiSoftware ? 2 : 4, isCiSoftware);

    const bdActive = await getRenderBreakdown(page);
    const metricsActive = await page.evaluate(
      () => (window as unknown as VfxTestWindow).__ENGINE__!.requestMetrics(),
    );
    expect(bdActive.shaderErrors).toBe(0);
    expect(bdActive.vfx!.initialized).toBe(true);
    expect(bdActive.vfx!.activeEstimate).toBeGreaterThan(0);
    expect(bdActive.vfx!.activeEmitters).toBeGreaterThan(0);
    expect(bdActive.vfx!.activeTrails).toBeGreaterThan(0);
    expect(bdActive.vfx!.vramBytes).toBeGreaterThan(0);
    if (metricsActive.backend === 'webgpu' && !isCiSoftware) {
      expect(bdActive.vfx!.computeDispatches).toBeGreaterThan(0);
    }

    const pngAfter = await page.screenshot({
      path: resolve(SCREENSHOT_DIR, 'vfx-after-demo.png'),
      type: 'png',
    });
    const afterStats = await analyzeScreenshotHistogram(page, pngAfter, pngBefore);
    expect(afterStats.meanLuma).toBeGreaterThan(5);
    expect(afterStats.nonBlackRatio).toBeGreaterThan(0.15);
    expect(afterStats.diffPixelsVsPrev).toBeGreaterThan(1_000);
    expect(afterStats.centerDiffPixels).toBeGreaterThan(1_500);
    expect(afterStats.centerLumaDelta).toBeGreaterThan(1.5);

    // 4. Pause Freeze Check: activeEstimate & computeDispatches stay frozen while paused
    await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__!.setPaused(true));
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__!.requestMetrics()))
            .paused,
        pollOpts(isCiSoftware, 8_000, 30_000),
      )
      .toBe(true);

    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    const bdPaused0 = await getRenderBreakdown(page);
    await page.waitForTimeout(isCiSoftware ? 350 : 180);
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    const bdPaused1 = await getRenderBreakdown(page);
    expect(bdPaused1.vfx!.activeEstimate).toBe(bdPaused0.vfx!.activeEstimate);
    expect(bdPaused1.vfx!.computeDispatches).toBe(bdPaused0.vfx!.computeDispatches);

    // 5. Resume & clearVfxDemo: emitters/trails/particles drop cleanly back to 0
    await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__!.setPaused(false));
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__!.requestMetrics()))
            .paused,
        pollOpts(isCiSoftware, 8_000, 30_000),
      )
      .toBe(false);

    const cleared = await page.evaluate(
      () => (window as unknown as VfxTestWindow).__ENGINE__!.call('clearVfxDemo'),
    );
    expect(cleared).toBe(true);

    await expect
      .poll(
        async () => {
          const bd = await getRenderBreakdown(page);
          return (
            bd.vfx?.activeEstimate === 0 &&
            bd.vfx?.activeEmitters === 0 &&
            bd.vfx?.activeTrails === 0
          );
        },
        pollOpts(isCiSoftware, 12_000, 60_000),
      )
      .toBe(true);

    const bdCleared = await getRenderBreakdown(page);
    expect(bdCleared.shaderErrors).toBe(0);

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__?.dispose()).catch(() => {});
  });
});
