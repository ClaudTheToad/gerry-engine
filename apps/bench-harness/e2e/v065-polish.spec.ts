import type { GameHandle, VfxStats } from '@gerry-engine/gameplay';
import type {
  EngineInspectorController,
  EngineRuntimeMetrics,
  EngineStateProbe,
} from '@gerry-engine/runtime';
import { expect, test, type Page } from '@playwright/test';
import type { FoundryManifest } from '../../sandbox/src/showcase/foundry.manifest';
import { assertRenderContract } from './helpers/agent-oracle';
import { analyzeVfxScreenshot } from './helpers/png-stats';

interface PolishTestWindow {
  __ENGINE__?: GameHandle<FoundryManifest>;
  __ENGINE_BOOT_ERROR__?: string;
  __ENGINE_RUNTIME_ERRORS__?: string[];
  __GERRY_STATE_PROBE__?: EngineStateProbe;
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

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

interface ErrorTracker {
  readonly errors: string[];
  readonly failedUrls: string[];
}

const SANDBOX_PORT = process.env.PLAYWRIGHT_SANDBOX_PORT || '4173';
const SANDBOX_URL = process.env.PLAYWRIGHT_SANDBOX_URL || `http://127.0.0.1:${SANDBOX_PORT}`;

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
    () => (window as unknown as PolishTestWindow).__ENGINE_RUNTIME_ERRORS__ ?? [],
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
    (timeoutMs) => (window as unknown as PolishTestWindow).__ENGINE__!.requestMetrics(timeoutMs),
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

async function countInlineStyleAttrs(page: Page, rootSelector?: string): Promise<number> {
  return page.evaluate((sel) => {
    const scope: ParentNode = sel ? document.querySelector(sel) ?? document : document;
    const nodes: Element[] = [];
    if (sel) {
      const rootEl = document.querySelector(sel);
      if (rootEl?.hasAttribute('style')) nodes.push(rootEl);
    }
    for (const n of Array.from(scope.querySelectorAll('[style]'))) {
      nodes.push(n);
    }
    return nodes.filter(
      (n) => !(n.tagName === 'INPUT' && n.getAttribute('style') === ''),
    ).length;
  }, rootSelector ?? null);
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

async function readProbeMetrics(page: Page, timeoutMs = 90_000): Promise<EngineRuntimeMetrics> {
  return page.evaluate(async (rpcTimeoutMs) => {
    const w = window as unknown as PolishTestWindow;
    if (w.__GERRY_STATE_PROBE__?.refresh) {
      const snap = await w.__GERRY_STATE_PROBE__.refresh();
      return snap.metrics;
    }
    return await w.__ENGINE__!.requestMetrics(rpcTimeoutMs);
  }, timeoutMs);
}

async function getRenderBreakdown(
  page: Page,
  timeoutMs = 30_000,
): Promise<RenderBreakdownSnapshot> {
  return page.evaluate(async (rpcTimeoutMs) => {
    const insp = (window as unknown as PolishTestWindow).__GERRY_INSPECTOR__;
    if (!insp) throw new Error('Missing __GERRY_INSPECTOR__');
    return await insp.executeInspectQuery<RenderBreakdownSnapshot>(
      { type: 'renderBreakdown' },
      rpcTimeoutMs,
    );
  }, timeoutMs);
}

function assertPolishTelemetry(metrics: EngineRuntimeMetrics): void {
  expect(metrics.shaderErrors ?? 0).toBe(0);
  expect(metrics.compileDrawMiss).toBe(0);
  expect(metrics.memoryGrowCount).toBe(0);

  expect(typeof metrics.directDrawCalls).toBe('number');
  expect(Number.isFinite(metrics.directDrawCalls)).toBe(true);
  expect(metrics.directDrawCalls!).toBeGreaterThanOrEqual(0);

  expect(typeof metrics.indirectDrawCalls).toBe('number');
  expect(Number.isFinite(metrics.indirectDrawCalls)).toBe(true);
  expect(metrics.indirectDrawCalls!).toBeGreaterThanOrEqual(0);
  if (metrics.backend === 'webgl2') {
    expect(metrics.indirectDrawCalls).toBe(0);
  }

  expect(typeof metrics.totalDrawCalls).toBe('number');
  expect(Number.isFinite(metrics.totalDrawCalls)).toBe(true);
  expect(metrics.totalDrawCalls!).toBeGreaterThanOrEqual(1);
  expect(metrics.totalDrawCalls).toBe(
    metrics.directDrawCalls! + metrics.indirectDrawCalls!,
  );

  expect(typeof metrics.frameP50Ms).toBe('number');
  expect(Number.isFinite(metrics.frameP50Ms)).toBe(true);
  expect(metrics.frameP50Ms!).toBeGreaterThan(0);

  expect(typeof metrics.frameP95Ms).toBe('number');
  expect(Number.isFinite(metrics.frameP95Ms)).toBe(true);
  expect(metrics.frameP95Ms!).toBeGreaterThan(0);
  expect(metrics.frameP95Ms!).toBeGreaterThanOrEqual(metrics.frameP50Ms!);

  expect(typeof metrics.hitchCount).toBe('number');
  expect(Number.isFinite(metrics.hitchCount)).toBe(true);
  expect(metrics.hitchCount!).toBeGreaterThanOrEqual(0);

  expect(typeof metrics.polishVramUsedKiB).toBe('number');
  expect(Number.isFinite(metrics.polishVramUsedKiB)).toBe(true);
  expect(metrics.polishVramUsedKiB!).toBeGreaterThanOrEqual(0);
}

async function bootFoundryAndVerifyCurtain(
  page: Page,
  url: string,
  isCiSoftware: boolean,
): Promise<EngineRuntimeMetrics> {
  await page.goto(url);
  await page.waitForFunction(
    () => {
      const w = window as unknown as PolishTestWindow;
      return Boolean(
        (w.__ENGINE__ && w.__GERRY_STATE_PROBE__ && w.__GERRY_INSPECTOR__) ||
          w.__ENGINE_BOOT_ERROR__,
      );
    },
    { timeout: isCiSoftware ? 90_000 : 45_000 },
  );
  expect(
    await page.evaluate(() => (window as unknown as PolishTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
  ).toBeNull();

  const curtain = page.locator('#ge-boot-curtain');
  await expect(curtain).toHaveAttribute('data-ready', 'true', {
    timeout: isCiSoftware ? 60_000 : 20_000,
  });
  await expect(curtain).toHaveAttribute('aria-hidden', 'true');
  await expect(curtain).toBeHidden();
  const curtainDisplay = await curtain.evaluate((el) => window.getComputedStyle(el).display);
  expect(curtainDisplay).toBe('none');

  await expect(page.locator('#ge-foundry-hud')).toBeVisible();
  expect(await hasAnyBackdropFilter(page)).toBe(false);
  expect(await countInlineStyleAttrs(page, '#ge-boot-curtain')).toBe(0);
  expect(await countInlineStyleAttrs(page, '#ge-foundry-hud')).toBe(0);
  expect(await countInlineStyleAttrs(page)).toBe(0);

  const minWarmupFrames = isCiSoftware ? 4 : 8;
  await expect
    .poll(
      async () => {
        const m = await readProbeMetrics(page);
        return (
          m.frameIndex >= minWarmupFrames &&
          typeof m.frameP95Ms === 'number' &&
          Number.isFinite(m.frameP95Ms) &&
          m.frameP95Ms > 0
        );
      },
      pollOpts(isCiSoftware, 30_000, 90_000),
    )
    .toBe(true);

  return await readProbeMetrics(page);
}

test.describe('Foundry v0.6.5 — Polish Boot Curtain, Telemetry, Zero Reflow & ?lockCull', () => {
  test('Polish 01 — Boot Curtain, Zero Compile Miss, Frame Pacing Telemetry & Zero Active-Gameplay CDP Reflows', async ({
    page,
    context,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 360_000 : 180_000);
    const tracker = await attachErrorTracker(page);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    const targetUrl = `${SANDBOX_URL}/?probe=1&tour=1${
      isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''
    }`;
    const bootMetrics = await bootFoundryAndVerifyCurtain(page, targetUrl, isCiSoftware);
    await assertRenderContract(page);
    assertPolishTelemetry(bootMetrics);

    // Wait for initial boot caption auto-hide timer (4.2s) to settle before measuring steady-state LayoutCount
    await expect(page.locator('.ge-caption-box')).toHaveAttribute('data-visible', 'false', {
      timeout: 15_000,
    });
    await waitForNextFrames(page, isCiSoftware ? 2 : 4, isCiSoftware);

    const getLayoutCount = async (): Promise<number> => {
      const perf = await cdp.send('Performance.getMetrics');
      return perf.metrics.find((entry) => entry.name === 'LayoutCount')?.value ?? 0;
    };

    const layoutBefore = await getLayoutCount();
    await waitForNextFrames(page, isCiSoftware ? 4 : 15, isCiSoftware);
    const layoutAfter = await getLayoutCount();
    const layoutDelta = layoutAfter - layoutBefore;
    expect(layoutDelta).toBe(0);

    const steadyProbeMetrics = await readProbeMetrics(page);
    const steadyDirectMetrics = await page.evaluate(
      () => (window as unknown as PolishTestWindow).__ENGINE__!.requestMetrics(),
    );
    assertPolishTelemetry(steadyProbeMetrics);
    assertPolishTelemetry(steadyDirectMetrics);

    console.log(
      `[Polish 01] (${testInfo.project.name}/${steadyProbeMetrics.backend}): ` +
        `P50=${steadyProbeMetrics.frameP50Ms!.toFixed(2)}ms P95=${steadyProbeMetrics.frameP95Ms!.toFixed(2)}ms ` +
        `hitch=${steadyProbeMetrics.hitchCount} miss=${steadyProbeMetrics.compileDrawMiss} ` +
        `draws=${steadyProbeMetrics.directDrawCalls}+${steadyProbeMetrics.indirectDrawCalls}=${steadyProbeMetrics.totalDrawCalls} ` +
        `polishVramKiB=${steadyProbeMetrics.polishVramUsedKiB} layoutDelta=${layoutDelta} ` +
        `shaderErrors=${steadyProbeMetrics.shaderErrors ?? 0} wasmGrow=${steadyProbeMetrics.memoryGrowCount}`,
    );

    // Verify Inspector telemetry readout stays paused while closed and surfaces Polish metrics when opened
    await expect(page.locator('#ge-foundry-inspector-telemetry')).toContainText('Telemetry paused');
    await page.click('#ge-foundry-inspector-btn');
    await expect(page.locator('#ge-foundry-inspector-drawer')).toHaveAttribute('data-open', 'true');
    await expect(page.locator('#ge-foundry-inspector-telemetry')).toContainText(/P95 \d+\.\d+ms/);
    await expect(page.locator('#ge-foundry-inspector-telemetry')).toContainText(/Hitch \d+/);
    await expect(page.locator('#ge-foundry-inspector-telemetry')).toContainText(/Draws \d+/);
    await expect(page.locator('#ge-foundry-inspector-telemetry')).toContainText('Miss 0');
    await page.click('#ge-foundry-inspector-btn');
    await expect(page.locator('#ge-foundry-inspector-drawer')).toHaveAttribute('data-open', 'false');

    expect(await hasAnyBackdropFilter(page)).toBe(false);
    expect(await countInlineStyleAttrs(page)).toBe(0);
    await assertCleanRuntime(page, tracker);

    await page
      .evaluate(() => (window as unknown as PolishTestWindow).__ENGINE__?.dispose())
      .catch(() => {});
  });

  test('Polish 02 — ?lockCull=1 URL Flag Boot/Render & VFX Pipeline Non-Regression', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const breakdownTimeoutMs = isCiSoftware ? 45_000 : 20_000;
    test.setTimeout(isCiSoftware ? 360_000 : 180_000);
    const tracker = await attachErrorTracker(page);

    const lockCullUrl = `${SANDBOX_URL}/?probe=1&tour=1&lockCull=1${
      isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''
    }`;
    const bootMetrics = await bootFoundryAndVerifyCurtain(page, lockCullUrl, isCiSoftware);
    await assertRenderContract(page);
    assertPolishTelemetry(bootMetrics);

    const lockCullEnabled = await page.evaluate(
      () => (window as unknown as PolishTestWindow).__ENGINE__!.getLockCull(),
    );
    expect(lockCullEnabled).toBe(true);

    // Move camera via Tour Stop 2 under ?lockCull=1 and confirm clean rendering with zero errors
    await page.click('#ge-foundry-stop-2');
    await waitForNextFrames(page, isCiSoftware ? 2 : 4, isCiSoftware);
    const lockCullPng = await page.screenshot({ type: 'png' });
    const lockCullStats = analyzeVfxScreenshot(lockCullPng);
    expect(lockCullStats.width).toBe(1280);
    expect(lockCullStats.height).toBe(720);
    expect(lockCullStats.meanLuma).toBeGreaterThan(5);
    expect(lockCullStats.nonBlackRatio).toBeGreaterThan(0.15);

    const postMoveMetrics = await readProbeMetrics(page);
    assertPolishTelemetry(postMoveMetrics);

    // Unlock culling and verify VFX lazy-init + spawn + clear non-regression under Polish
    await page.evaluate(() => (window as unknown as PolishTestWindow).__ENGINE__!.setLockCull(false));
    expect(
      await page.evaluate(() => (window as unknown as PolishTestWindow).__ENGINE__!.getLockCull()),
    ).toBe(false);

    const bdLazy = await getRenderBreakdown(page, breakdownTimeoutMs);
    expect(bdLazy.shaderErrors).toBe(0);
    expect(bdLazy.vfx).toBeDefined();
    expect(bdLazy.vfx).not.toBeNull();
    expect(bdLazy.vfx!.initialized).toBe(false);
    expect(bdLazy.vfx!.vramBytes).toBe(0);
    expect(bdLazy.vfx!.computeDispatches).toBe(0);
    expect(bdLazy.vfx!.activeEstimate).toBe(0);

    await page.click('#ge-foundry-stop-3');
    await waitForNextFrames(page, isCiSoftware ? 2 : 4, isCiSoftware);
    const pngBeforeVfx = await page.screenshot({ type: 'png' });

    const demoRes = await page.evaluate(
      () => (window as unknown as PolishTestWindow).__ENGINE__!.call('triggerVfxDemo'),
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
    expect(bdActive.shaderErrors).toBe(0);
    const pngAfterVfx = await page.screenshot({ type: 'png' });
    const vfxStats = analyzeVfxScreenshot(pngAfterVfx, pngBeforeVfx);
    expect(vfxStats.diffPixelsVsPrev).toBeGreaterThan(1_000);

    const cleared = await page.evaluate(
      () => (window as unknown as PolishTestWindow).__ENGINE__!.call('clearVfxDemo'),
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

    const finalMetrics = await readProbeMetrics(page);
    assertPolishTelemetry(finalMetrics);
    console.log(
      `[Polish 02] (${testInfo.project.name}/${finalMetrics.backend}): ` +
        `lockCullBoot=true postMoveMeanLuma=${lockCullStats.meanLuma.toFixed(1)} ` +
        `vfxDiffPx=${vfxStats.diffPixelsVsPrev} miss=${finalMetrics.compileDrawMiss} ` +
        `draws=${finalMetrics.totalDrawCalls} shaderErrors=${finalMetrics.shaderErrors ?? 0}`,
    );
    await assertCleanRuntime(page, tracker);

    await page
      .evaluate(() => (window as unknown as PolishTestWindow).__ENGINE__?.dispose())
      .catch(() => {});
  });
});
