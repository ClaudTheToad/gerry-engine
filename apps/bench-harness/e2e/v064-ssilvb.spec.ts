import type { GameHandle } from '@gerry-engine/gameplay';
import type { EngineInspectorController, EngineStateProbe } from '@gerry-engine/runtime';
import type { LookAaMode } from '@gerry-engine/runtime/look';
import { expect, test, type Page } from '@playwright/test';
import { assertRenderContract } from './helpers/agent-oracle';

interface SsilvbTestWindow {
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
    () => (window as unknown as SsilvbTestWindow).__ENGINE_RUNTIME_ERRORS__ ?? [],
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
    (timeoutMs) => (window as unknown as SsilvbTestWindow).__ENGINE__!.requestMetrics(timeoutMs),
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

test.describe('Foundry v0.6.4 — F2a EngineGtaoSsilvbNode & SH9 Balance', () => {
  test('F2a 01 — Inspector GI/SSILVB & SH9 Balance controls, SSR-OFF independence, SMAA/TAAU parity, zero errors & zero reflows', async ({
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
        const w = window as unknown as SsilvbTestWindow;
        return Boolean(
          (w.__ENGINE__ && w.__GERRY_STATE_PROBE__ && w.__GERRY_INSPECTOR__) ||
            w.__ENGINE_BOOT_ERROR__,
        );
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as SsilvbTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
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

    // Open Inspector drawer -> Look-Dev tab and verify F2a GI & SH9 Balance controls
    await page.click('#ge-foundry-inspector-btn');
    const drawer = page.locator('#ge-foundry-inspector-drawer');
    await expect(drawer).toHaveAttribute('data-open', 'true');
    await page.click('#ge-inspector-tab-look');
    await expect(drawer).toHaveAttribute('data-tab', 'look');

    await expect(page.locator('#ge-look-gi-enabled')).toBeVisible();
    await expect(page.locator('#ge-look-gi-intensity')).toBeVisible();
    await expect(page.locator('#ge-look-sh9-balance')).toBeVisible();
    await expect(page.locator('#ge-look-diagnostics')).toContainText('GI:');

    // 1. Toggle GI OFF then back ON via Inspector UI
    const initialGi = await page.evaluate(() =>
      Boolean((window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.getLook().post.gi?.enabled),
    );
    await page.click('#ge-look-gi-enabled');
    await expect
      .poll(
        async () =>
          await page.evaluate(() =>
            Boolean(
              (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.getLook().post.gi?.enabled,
            ),
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(!initialGi);
    await page.click('#ge-look-gi-enabled');
    await expect
      .poll(
        async () =>
          await page.evaluate(() =>
            Boolean(
              (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.getLook().post.gi?.enabled,
            ),
          ),
        pollOpts(isCiSoftware, 5_000, 20_000),
      )
      .toBe(initialGi);

    // 2. Verify GI works with SSR OFF & SMAA (velocity = null, camera reprojection)
    await page.evaluate(async () => {
      await (window as unknown as SsilvbTestWindow).__ENGINE__!.setLook({
        post: {
          aaMode: 'smaa' as LookAaMode,
          ssr: { enabled: false },
          gi: { enabled: true, intensity: 1.15 },
        },
        probes: { enabled: true, intensity: 0.35, ssilvbBalance: 0.55 },
      });
    });
    await waitForNextFrames(page, isCiSoftware ? 1 : 6, isCiSoftware);
    const metricsSmaaGi = await assertRenderContract(page);
    expect(metricsSmaaGi.shaderErrors ?? 0).toBe(0);
    if (metricsSmaaGi.backend === 'webgl2') {
      expect(metricsSmaaGi.ssilvbActive).toBe(false);
    } else {
      expect(metricsSmaaGi.ssilvbActive).toBe(true);
      expect(metricsSmaaGi.ssrActive).toBe(false);
      expect(metricsSmaaGi.hiZActive).toBe(true);
      expect(metricsSmaaGi.sh9EffectiveIntensity).toBeCloseTo(0.35 * 0.55, 2);
    }

    // 3. Switch to TAAU 0.75x with GI ON + SSR ON (velocity reprojection + shared hiZNear)
    await page.evaluate(async () => {
      await (window as unknown as SsilvbTestWindow).__ENGINE__!.setLook({
        post: {
          aaMode: 'taau' as LookAaMode,
          taa: { renderScale: 0.75 },
          ssr: { enabled: true },
          gi: { enabled: true, intensity: 1.0 },
        },
      });
    });
    await waitForNextFrames(page, isCiSoftware ? 1 : 6, isCiSoftware);
    const metricsTaauGi = await assertRenderContract(page);
    expect(metricsTaauGi.drawCalls ?? 0).toBeGreaterThan(0);
    expect(metricsTaauGi.shaderErrors ?? 0).toBe(0);
    if (metricsTaauGi.backend === 'webgl2') {
      expect(metricsTaauGi.ssilvbActive).toBe(false);
    } else {
      expect(metricsTaauGi.ssilvbActive).toBe(true);
      expect(metricsTaauGi.ssrActive).toBe(true);
      expect(metricsTaauGi.hiZActive).toBe(true);
      expect(metricsTaauGi.aaModeResolved).toBe('taau');
    }

    // 4. Simultaneous gtao + gi toggles (regression guard for applyLookDevAsync)
    if (metricsTaauGi.backend !== 'webgl2') {
      const toggleChecks = await page.evaluate(async () => {
        const eng = (window as unknown as SsilvbTestWindow).__ENGINE__!;
        await eng.setLook({ post: { gtao: { enabled: false }, gi: { enabled: true } } });
        const midA = await eng.requestMetrics();
        await eng.setLook({ post: { gtao: { enabled: true }, gi: { enabled: false } } });
        const afterA = await eng.requestMetrics();

        await eng.setLook({ post: { gtao: { enabled: false }, gi: { enabled: false } } });
        const midB = await eng.requestMetrics();
        await eng.setLook({ post: { gtao: { enabled: true }, gi: { enabled: true } } });
        const afterB = await eng.requestMetrics();
        return {
          midA: midA.ssilvbActive,
          afterA: afterA.ssilvbActive,
          midB: midB.ssilvbActive,
          afterB: afterB.ssilvbActive,
        };
      });
      expect(toggleChecks).toEqual({
        midA: false,
        afterA: false,
        midB: false,
        afterB: true,
      });

      // 5. G-Buffer isolation 'ao' & 'gi' live non-decay check (PrevHdr capture freeze)
      await waitForNextFrames(page, 6, isCiSoftware);
      const isoAo = await page.evaluate(() =>
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(
          'gbuffer-isolation',
          { subMode: 'ao' },
        ),
      );
      expect(isoAo.supported).toBe(true);
      await waitForNextFrames(page, 3, isCiSoftware);
      await page.evaluate(() =>
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(null),
      );
      await waitForNextFrames(page, 6, isCiSoftware);

      const isoGi = await page.evaluate(() =>
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(
          'gbuffer-isolation',
          { subMode: 'gi' },
        ),
      );
      expect(isoGi.supported).toBe(true);
      await waitForNextFrames(page, 12, isCiSoftware);
      const isoGiBuf = await page.locator('canvas').first().screenshot({ type: 'png' });
      const isoGiLuma = await page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d')!;
        ctx.drawImage(img, 0, 0);
        // Inspect center 50% band (avoids top-left/top-right UI cards)
        const x0 = Math.floor(c.width * 0.25);
        const y0 = Math.floor(c.height * 0.35);
        const w = Math.floor(c.width * 0.5);
        const h = Math.floor(c.height * 0.5);
        const data = ctx.getImageData(x0, y0, w, h).data;
        let nonZero = 0;
        let sumL = 0;
        const px = w * h;
        for (let i = 0; i < data.length; i += 4) {
          const l = 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
          sumL += l;
          if (l > 4) nonZero++;
        }
        return { meanLuma: sumL / px, nonZeroPct: (nonZero / px) * 100 };
      }, isoGiBuf.toString('base64'));
      expect(isoGiLuma.meanLuma).toBeGreaterThan(10);
      expect(isoGiLuma.nonZeroPct).toBeGreaterThan(45);

      await page.evaluate(() =>
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(null),
      );
      await waitForNextFrames(page, 4, isCiSoftware);

      // 6. Odd/NPOT viewport resize (1281x721) under TAAU 0.67x + camera teleportation (> 15m)
      await page.setViewportSize({ width: 1281, height: 721 });
      await page.evaluate(async () => {
        await (window as unknown as SsilvbTestWindow).__ENGINE__!.setLook({
          post: {
            aaMode: 'taau' as LookAaMode,
            taa: { renderScale: 0.67 },
            ssr: { enabled: true },
            gi: { enabled: true, intensity: 1.0 },
          },
        });
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setCameraPose(
          [-20, 4.0, -14],
          [0, 2.0, 0],
        );
      });
      await waitForNextFrames(page, 6, isCiSoftware);
      const metricsOddTeleport = await assertRenderContract(page);
      expect(metricsOddTeleport.shaderErrors ?? 0).toBe(0);
      expect(metricsOddTeleport.ssilvbActive).toBe(true);
      await page.setViewportSize({ width: 1280, height: 720 });
      await waitForNextFrames(page, 4, isCiSoftware);
    }

    // Close drawer and verify zero steady-state LayoutCount reflows
    await page.click('#ge-foundry-inspector-btn');
    await expect(drawer).toHaveAttribute('data-open', 'false');
    const getLayoutCount = async (): Promise<number> => {
      const m = await cdp.send('Performance.getMetrics');
      return m.metrics.find((entry) => entry.name === 'LayoutCount')?.value ?? 0;
    };
    const layoutBefore = await getLayoutCount();
    await waitForNextFrames(page, isCiSoftware ? 2 : 8, isCiSoftware);
    const layoutAfter = await getLayoutCount();
    expect(layoutAfter - layoutBefore).toBe(0);

    expect(await countInlineStyleAttrs(page)).toBe(0);
    expect(await hasAnyBackdropFilter(page)).toBe(false);
    await assertCleanRuntime(page, tracker);

    await page
      .evaluate(() => (window as unknown as SsilvbTestWindow).__ENGINE__?.dispose())
      .catch(() => {});
  });

  test('F2a 02 — competitive-120hz opt-in GI G-Buffer isolation consistency (ao, normal-view, gi) & radius sweep', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 240_000 : 120_000);
    const tracker = await attachErrorTracker(page);

    const targetUrl = isCiSoftware
      ? `${SANDBOX_URL}/?inspector=1&probe=1&tour=0&forceWebGL=1&preset=120hz`
      : `${SANDBOX_URL}/?inspector=1&probe=1&tour=0&preset=120hz`;
    await page.goto(targetUrl);

    await page.waitForFunction(
      () => {
        const w = window as unknown as SsilvbTestWindow;
        return Boolean(
          (w.__ENGINE__ && w.__GERRY_STATE_PROBE__ && w.__GERRY_INSPECTOR__) ||
            w.__ENGINE_BOOT_ERROR__,
        );
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as SsilvbTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
    ).toBeNull();

    await waitForNextFrames(page, isCiSoftware ? 2 : 8, isCiSoftware);
    const defaultMetrics = await assertRenderContract(page);
    expect(defaultMetrics.ssilvbActive).toBe(false);

    // Default competitive-120hz (GTAO depth-only, no GI/SSR/TAA): 'ao', 'normal-view', 'gi' all rejected
    const defaultCaps = await page.evaluate(async () => {
      const insp = (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!;
      const ao = await insp.setVisualDebugMode('gbuffer-isolation', { subMode: 'ao' });
      const nv = await insp.setVisualDebugMode('gbuffer-isolation', { subMode: 'normal-view' });
      const gi = await insp.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' });
      await insp.setVisualDebugMode(null);
      return { ao: ao.supported, nv: nv.supported, gi: gi.supported };
    });
    expect(defaultCaps).toEqual({ ao: false, nv: false, gi: false });

    // Opt-in GI on competitive-120hz
    await page.evaluate(async () => {
      await (window as unknown as SsilvbTestWindow).__ENGINE__!.setLook({
        post: {
          aaMode: 'smaa' as LookAaMode,
          ssr: { enabled: false },
          gtao: { enabled: true },
          gi: { enabled: true, intensity: 1.0, radius: 3.5, slices: 1, steps: 4 },
        },
      });
    });
    await waitForNextFrames(page, isCiSoftware ? 1 : 6, isCiSoftware);
    const optInMetrics = await assertRenderContract(page);

    if (optInMetrics.backend === 'webgl2') {
      expect(optInMetrics.ssilvbActive).toBe(false);
    } else {
      expect(optInMetrics.ssilvbActive).toBe(true);
      expect(optInMetrics.hiZActive).toBe(true);

      // All three isolation modes ('ao', 'normal-view', 'gi') MUST now be consistently supported
      // AND render cleanly across live frames with zero shader errors and non-black output
      for (const subMode of ['ao', 'normal-view', 'gi'] as const) {
        const res = await page.evaluate(
          (sm) =>
            (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(
              'gbuffer-isolation',
              { subMode: sm },
            ),
          subMode,
        );
        expect(res.supported, `competitive-120hz opt-in GI ${subMode}`).toBe(true);
        await waitForNextFrames(page, 3, isCiSoftware);
        const modeMetrics = await assertRenderContract(page);
        expect(modeMetrics.shaderErrors ?? 0).toBe(0);
      }
      await page.evaluate(() =>
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(null),
      );
      await waitForNextFrames(page, 3, isCiSoftware);

      // Live radius sweep (1.5 m -> 3.5 m -> 7.0 m) runs cleanly with zero shader errors
      for (const radius of [1.5, 3.5, 7.0]) {
        await page.evaluate(async (r) => {
          await (window as unknown as SsilvbTestWindow).__ENGINE__!.setLook({
            post: { gi: { enabled: true, radius: r } },
          });
        }, radius);
        await waitForNextFrames(page, 3, isCiSoftware);
        const m = await assertRenderContract(page);
        expect(m.shaderErrors ?? 0).toBe(0);
        expect(m.ssilvbActive).toBe(true);
      }

      // competitive-120hz with SSR ON + legacy GTAO (GI OFF): packed normal pre-pass + aoNode
      // active -> 'ao' & 'normal-view' supported and render cleanly while 'gi' stays rejected
      await page.evaluate(async () => {
        await (window as unknown as SsilvbTestWindow).__ENGINE__!.setLook({
          post: { ssr: { enabled: true }, gtao: { enabled: true }, gi: { enabled: false } },
        });
      });
      await waitForNextFrames(page, 4, isCiSoftware);
      const ssrGtaoMetrics = await assertRenderContract(page);
      expect(ssrGtaoMetrics.ssilvbActive).toBe(false);
      expect(ssrGtaoMetrics.ssrActive).toBe(true);
      for (const subMode of ['ao', 'normal-view'] as const) {
        const res = await page.evaluate(
          (sm) =>
            (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(
              'gbuffer-isolation',
              { subMode: sm },
            ),
          subMode,
        );
        expect(res.supported, `competitive-120hz SSR+GTAO ${subMode}`).toBe(true);
        await waitForNextFrames(page, 2, isCiSoftware);
        expect((await assertRenderContract(page)).shaderErrors ?? 0).toBe(0);
      }
      const ssrGiRejected = await page.evaluate(() =>
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(
          'gbuffer-isolation',
          { subMode: 'gi' },
        ),
      );
      expect(ssrGiRejected.supported).toBe(false);
      await page.evaluate(() =>
        (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!.setVisualDebugMode(null),
      );

      // Disabling SSR + GI cleanly reverts competitive-120hz back to depth-only pre-pass
      await page.evaluate(async () => {
        await (window as unknown as SsilvbTestWindow).__ENGINE__!.setLook({
          post: { ssr: { enabled: false }, gtao: { enabled: true }, gi: { enabled: false } },
        });
      });
      await waitForNextFrames(page, 3, isCiSoftware);
      const afterOff = await assertRenderContract(page);
      expect(afterOff.ssilvbActive).toBe(false);
      const afterOffCaps = await page.evaluate(async () => {
        const insp = (window as unknown as SsilvbTestWindow).__GERRY_INSPECTOR__!;
        const ao = await insp.setVisualDebugMode('gbuffer-isolation', { subMode: 'ao' });
        const nv = await insp.setVisualDebugMode('gbuffer-isolation', { subMode: 'normal-view' });
        const gi = await insp.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' });
        await insp.setVisualDebugMode(null);
        return { ao: ao.supported, nv: nv.supported, gi: gi.supported };
      });
      expect(afterOffCaps).toEqual({ ao: false, nv: false, gi: false });
    }

    await assertCleanRuntime(page, tracker);
    await page
      .evaluate(() => (window as unknown as SsilvbTestWindow).__ENGINE__?.dispose())
      .catch(() => {});
  });
});
