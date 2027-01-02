import type { GameHandle } from '@gerry-engine/gameplay';
import type { EngineInspectorController, EngineStateProbe } from '@gerry-engine/runtime';
import type { LookAaMode } from '@gerry-engine/runtime/look';
import { expect, test, type Page } from '@playwright/test';
import { assertRenderContract } from './helpers/agent-oracle';

interface SotaTestWindow {
  __ENGINE__?: GameHandle;
  __ENGINE_BOOT_ERROR__?: string;
  __ENGINE_RUNTIME_ERRORS__?: string[];
  __GERRY_STATE_PROBE__?: EngineStateProbe;
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

const SANDBOX_PORT = process.env.PLAYWRIGHT_SANDBOX_PORT || '4173';
const SANDBOX_URL = process.env.PLAYWRIGHT_SANDBOX_URL || `http://127.0.0.1:${SANDBOX_PORT}`;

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
    () => (window as unknown as SotaTestWindow).__ENGINE_RUNTIME_ERRORS__ ?? [],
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
    (timeoutMs) => (window as unknown as SotaTestWindow).__ENGINE__!.requestMetrics(timeoutMs),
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

test.describe('Foundry v0.6.3 Track B — PCSS, Hi-Z, SSR & TAA/TAAU', () => {
  test('SOTA-B 01 — Inspector Look-Dev toggles (shadowPcss, ssr.enabled, taa, taau 0.75x), zero errors, zero reflows & backend fallbacks', async ({
    page,
    context,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 480_000 : 180_000);
    const tracker = await attachErrorTracker(page);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    const targetUrl = isCiSoftware
      ? `${SANDBOX_URL}/?inspector=1&probe=1&tour=1&forceWebGL=1`
      : `${SANDBOX_URL}/?inspector=1&probe=1&tour=1&preset=high`;
    await page.goto(targetUrl);

    await page.waitForFunction(
      () => {
        const w = window as unknown as SotaTestWindow;
        return Boolean(
          (w.__ENGINE__ && w.__GERRY_STATE_PROBE__ && w.__GERRY_INSPECTOR__) ||
            w.__ENGINE_BOOT_ERROR__,
        );
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as SotaTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
    ).toBeNull();

    await expect
      .poll(
        async () => {
          try {
            return (await safeRequestMetrics(page, isCiSoftware)).frameIndex;
          } catch {
            return -1;
          }
        },
        pollOpts(isCiSoftware, 30_000, 90_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const initialMetrics = await assertRenderContract(page);
    expect(initialMetrics.drawCalls ?? 0).toBeGreaterThan(0);

    // Wait for initial boot/tour DOM state to settle, then assert zero LayoutCount reflow delta while drawer stays closed
    await waitForNextFrames(page, isCiSoftware ? 4 : 10, isCiSoftware);
    const getLayoutCount = async (): Promise<number> => {
      const m = await cdp.send('Performance.getMetrics');
      return m.metrics.find((entry) => entry.name === 'LayoutCount')?.value ?? 0;
    };
    const layoutBefore = await getLayoutCount();
    await waitForNextFrames(page, isCiSoftware ? 3 : 10, isCiSoftware);
    const layoutAfter = await getLayoutCount();
    expect(layoutAfter - layoutBefore).toBe(0);

    // Open Inspector drawer -> switch to Look-Dev tab
    await page.click('#ge-foundry-inspector-btn');
    const drawer = page.locator('#ge-foundry-inspector-drawer');
    await expect(drawer).toHaveAttribute('data-open', 'true');
    await page.click('#ge-inspector-tab-look');
    await expect(drawer).toHaveAttribute('data-tab', 'look');

    await expect(page.locator('#ge-look-shadow-pcss')).toBeVisible();
    await expect(page.locator('#ge-look-ssr-enabled')).toBeVisible();
    await expect(page.locator('#ge-look-aa-mode')).toBeVisible();
    await expect(page.locator('#ge-look-taa-render-scale')).toBeVisible();
    await expect(page.locator('#ge-look-diagnostics')).toBeVisible();

    // 1. Toggle shadowPcss via Inspector UI
    const initialPcss = await page.evaluate(
      () => (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().sun.shadowPcss ?? true,
    );
    await page.click('#ge-look-shadow-pcss');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().sun.shadowPcss ?? true,
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(!initialPcss);
    await page.click('#ge-look-shadow-pcss');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().sun.shadowPcss ?? true,
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(initialPcss);

    // 2. Toggle ssr.enabled via Inspector UI
    const initialSsrPref = await page.evaluate(
      () => Boolean((window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().post.ssr?.enabled),
    );
    await page.click('#ge-look-ssr-enabled');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () =>
              Boolean(
                (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().post.ssr?.enabled,
              ),
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(!initialSsrPref);
    // Toggle back to initial state via Inspector UI
    await page.click('#ge-look-ssr-enabled');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () =>
              Boolean(
                (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().post.ssr?.enabled,
              ),
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(initialSsrPref);

    // 3. Switch aaMode -> 'taa' and then 'taau' (renderScale 0.75) via Inspector UI
    await page.selectOption('#ge-look-aa-mode', 'taa');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().post.aaMode,
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe('taa');
    await waitForNextFrames(page, isCiSoftware ? 1 : 5, isCiSoftware);

    const metricsTaa = await assertRenderContract(page);
    if (metricsTaa.backend === 'webgl2') {
      expect(metricsTaa.aaModeResolved).not.toBe('taa');
      expect(metricsTaa.aaModeResolved).not.toBe('taau');
      expect(metricsTaa.ssrActive).toBe(false);
      expect(metricsTaa.pcssActive).toBe(false);
    } else {
      expect(metricsTaa.aaModeResolved).toBe('taa');
      expect(metricsTaa.taaRenderScale).toBeCloseTo(1.0, 2);
      expect(metricsTaa.ssrActive).toBe(true);
      expect(metricsTaa.pcssActive).toBe(true);
    }

    await page.selectOption('#ge-look-aa-mode', 'taau');
    await page.locator('#ge-look-taa-render-scale').fill('0.75');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().post.aaMode,
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe('taau');

    // 4. Re-apply canonical Track B LookDev configuration via setLook() and verify live telemetry
    await page.evaluate(async () => {
      await (window as unknown as SotaTestWindow).__ENGINE__!.setLook({
        sun: { shadowPcss: true },
        post: {
          aaMode: 'taau' as LookAaMode,
          taa: { renderScale: 0.75 },
          ssr: { enabled: true },
        },
      });
    });
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as SotaTestWindow).__GERRY_INSPECTOR__!.getLook().post.aaMode,
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe('taau');
    await waitForNextFrames(page, isCiSoftware ? 1 : 6, isCiSoftware);

    const metricsTaau = await assertRenderContract(page);
    expect(metricsTaau.drawCalls ?? 0).toBeGreaterThan(0);
    expect(metricsTaau.shaderErrors ?? 0).toBe(0);
    if (metricsTaau.backend === 'webgl2') {
      expect(metricsTaau.aaModeResolved).not.toBe('taa');
      expect(metricsTaau.aaModeResolved).not.toBe('taau');
      expect(metricsTaau.ssrActive).toBe(false);
      expect(metricsTaau.pcssActive).toBe(false);
    } else {
      expect(metricsTaau.aaModeResolved).toBe('taau');
      expect(metricsTaau.taaRenderScale).toBeCloseTo(0.75, 2);
      expect(metricsTaau.ssrActive).toBe(true);
      expect(metricsTaau.pcssActive).toBe(true);
      expect(metricsTaau.hiZActive).toBe(true);
    }

    // Verify diagnostics readout renders Track B fields inside UI without inline styles or backdrop-filter
    await expect(page.locator('#ge-look-diagnostics')).toContainText('AA:');
    await expect(page.locator('#ge-look-diagnostics')).toContainText('PCSS:');
    await expect(page.locator('#ge-look-diagnostics')).toContainText('SSR:');

    // Close drawer and verify zero steady-state LayoutCount reflows resume
    await page.click('#ge-foundry-inspector-btn');
    await expect(drawer).toHaveAttribute('data-open', 'false');
    const closedLayoutBefore = await getLayoutCount();
    await waitForNextFrames(page, isCiSoftware ? 2 : 8, isCiSoftware);
    const closedLayoutAfter = await getLayoutCount();
    expect(closedLayoutAfter - closedLayoutBefore).toBe(0);

    expect(await countInlineStyleAttrs(page)).toBe(0);
    expect(await hasAnyBackdropFilter(page)).toBe(false);
    await assertCleanRuntime(page, tracker);

    await page.evaluate(() => (window as unknown as SotaTestWindow).__ENGINE__?.dispose()).catch(() => {});
  });
});
