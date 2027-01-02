import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { GameHandle, VfxStats } from '@gerry-engine/gameplay';
import type { EngineInspectorController, EngineStateProbe } from '@gerry-engine/runtime';
import { expect, test, type Page } from '@playwright/test';
import type { FoundryManifest } from '../../sandbox/src/showcase/foundry.manifest';
import { assertRenderContract } from './helpers/agent-oracle';
import { analyzeVfxScreenshot } from './helpers/png-stats';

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
  ciTimeoutMs = Math.max(hwTimeoutMs * 2, 90_000),
): { timeout: number; intervals: number[] } {
  return {
    timeout: isCiSoftware ? ciTimeoutMs : hwTimeoutMs,
    intervals: isCiSoftware ? [300, 500, 750] : [50, 100, 150],
  };
}

async function safeRequestMetrics(page: Page, isCiSoftware: boolean) {
  const rpcTimeoutMs = isCiSoftware ? 90_000 : 12_000;
  return page.evaluate(
    (timeoutMs) => (window as unknown as VfxTestWindow).__ENGINE__!.requestMetrics(timeoutMs),
    rpcTimeoutMs,
  );
}

async function waitForNextFrames(
  page: Page,
  deltaFrames: number,
  isCiSoftware: boolean,
): Promise<number> {
  let startFrame = -1;
  await expect
    .poll(
      async () => {
        try {
          const metrics = await safeRequestMetrics(page, isCiSoftware);
          startFrame = metrics.frameIndex;
          return true;
        } catch {
          return false;
        }
      },
      pollOpts(isCiSoftware, 15_000, 90_000),
    )
    .toBe(true);
  await expect
    .poll(
      async () => {
        try {
          return (await safeRequestMetrics(page, isCiSoftware)).frameIndex;
        } catch {
          return -1;
        }
      },
      pollOpts(isCiSoftware, 15_000, 90_000),
    )
    .toBeGreaterThanOrEqual(startFrame + deltaFrames);
  return startFrame + deltaFrames;
}

async function getRenderBreakdown(
  page: Page,
  timeoutMs = 30_000,
): Promise<RenderBreakdownSnapshot> {
  return page.evaluate(async (rpcTimeoutMs) => {
    const insp = (window as unknown as VfxTestWindow).__GERRY_INSPECTOR__;
    if (!insp) throw new Error('Missing __GERRY_INSPECTOR__');
    return await insp.executeInspectQuery<RenderBreakdownSnapshot>(
      { type: 'renderBreakdown' },
      rpcTimeoutMs,
    );
  }, timeoutMs);
}

test.describe('Foundry v0.6.1 GPU/CPU Particles, Ribbons, Lazy Init & Pause Freeze', () => {
  test('VFX 01 — Lazy Boot, triggerVfxDemo Spawn/Trails, Canvas Delta, Pause Freeze & clearVfxDemo', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const breakdownTimeoutMs = isCiSoftware ? 45_000 : 20_000;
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
    const bdLazy = await getRenderBreakdown(page, breakdownTimeoutMs);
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
          const bd = await getRenderBreakdown(page, breakdownTimeoutMs);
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

    await waitForNextFrames(page, isCiSoftware ? 1 : 4, isCiSoftware);

    const bdActive = await getRenderBreakdown(page, breakdownTimeoutMs);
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
    const afterStats = analyzeVfxScreenshot(pngAfter, pngBefore);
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
    const bdPaused0 = await getRenderBreakdown(page, breakdownTimeoutMs);
    await page.waitForTimeout(isCiSoftware ? 350 : 180);
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    const bdPaused1 = await getRenderBreakdown(page, breakdownTimeoutMs);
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
          const bd = await getRenderBreakdown(page, breakdownTimeoutMs);
          return (
            bd.vfx?.activeEstimate === 0 &&
            bd.vfx?.activeEmitters === 0 &&
            bd.vfx?.activeTrails === 0
          );
        },
        pollOpts(isCiSoftware, 12_000, 60_000),
      )
      .toBe(true);

    const bdCleared = await getRenderBreakdown(page, breakdownTimeoutMs);
    expect(bdCleared.shaderErrors).toBe(0);

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => (window as unknown as VfxTestWindow).__ENGINE__?.dispose()).catch(() => {});
  });
});
