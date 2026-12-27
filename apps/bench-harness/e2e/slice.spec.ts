import { expect, test, type Page } from '@playwright/test';

interface SliceTestBridge {
  getState(): Promise<{
    readonly hostMode: string;
    readonly backend: string;
    readonly crossOriginIsolated: boolean;
    readonly slice: {
      readonly tick: number;
      readonly phase: number;
      readonly hp: number;
      readonly doorProgress: number;
      readonly flags: number;
      readonly wasmSliceSupported: boolean;
    };
    readonly titleOpen: boolean;
    readonly endOpen: boolean;
    readonly touchVisible: boolean;
    readonly bestScore: number;
  }>;
  getAudioTap(): Promise<{
    readonly latestOcclusion: number;
    readonly maxOcclusion: number;
    readonly minOcclusion: number;
    readonly totalVoicePackets: number;
  }>;
  play(): void;
  openDoor(): void;
  runDeterministicReplay(
    ticks?: number,
    seed?: number,
  ): Promise<{
    readonly ticks: number;
    readonly seed: number;
    readonly hashRunA: number;
    readonly hashRunB: number;
    readonly deterministicMatch: boolean;
    readonly p50SimStepMs: number;
    readonly p95SimStepMs: number;
  }>;
}

function framePollOpts(isCiSoftware: boolean, hwMs = 20_000, ciMs = 55_000) {
  return {
    timeout: isCiSoftware ? ciMs : hwMs,
    intervals: isCiSoftware ? [400, 750, 1_000] : [60, 120, 200],
  };
}

async function attachErrorCollectors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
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

async function expectZeroErrorsAndZeroInlineStyles(page: Page, errors: readonly string[]): Promise<void> {
  const info = await page.evaluate(() => ({
    csp:
      (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ ?? [],
    styleTags: document.querySelectorAll('style').length,
    inlineAttrs: document.querySelectorAll('[style]').length,
  }));
  expect(info.styleTags).toBe(0);
  expect(info.inlineAttrs).toBe(0);
  expect([...errors, ...info.csp]).toEqual([]);
}

test.describe('THE VAULT DOOR — Vertical Slice (?mode=slice)', () => {
  test('Boots TitleCard -> Play, Audio Tap Occlusion Closed>=0.85 -> Open<=0.1, 10,800-tick Replay & Gate 0.6', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    if (isCiSoftware) {
      test.setTimeout(300_000);
    }
    const errors = await attachErrorCollectors(page);

    const query = new URLSearchParams({ mode: 'slice' });
    if (isCiSoftware) {
      query.set('forceWebGL', '1');
      query.set('preset', 'mobile');
      query.set('noPost', '1');
    }

    await page.goto(`/?${query.toString()}`);
    try {
      await page.waitForFunction(
        () =>
          Boolean((window as unknown as { __SLICE_TEST__?: unknown }).__SLICE_TEST__) ||
          Boolean((window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__),
        { timeout: 45_000 },
      );
      expect(
        await page.evaluate(
          () => (window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__ ?? null,
        ),
      ).toBeNull();

      // Verify TitleCard opens cleanly on initial load
      await expect(page.locator('.ge-card-scrim[data-open="true"]')).toBeVisible();
      await page.click('button[data-action="play"]');
      await expect(page.locator('.ge-hud-layer')).toHaveAttribute('data-visible', 'true');
      await expect(page.locator('.ge-sound-radar')).toHaveAttribute('data-enabled', 'true');

      if (isCiSoftware) {
        // Reduce software rasterization load 4x on 2-vCPU SwiftShader runners during corridor walk
        await page.setViewportSize({ width: 640, height: 360 });
      }

      // Walk from Hall A (-8, 36) into Corridor B (-3.1, -2.5) facing closed Door D
      // while staying strictly at x < -2.5 so SliceDirector does not auto-breach prematurely.
      await page.keyboard.down('KeyD');
      try {
        await expect
          .poll(
            async () =>
              page.evaluate(async () => {
                const m = await (
                  window as unknown as {
                    __ENGINE__: { requestMetrics(): Promise<{ cameraPosition: number[] }> };
                  }
                ).__ENGINE__.requestMetrics();
                return m.cameraPosition[0] ?? -8;
              }),
            { timeout: isCiSoftware ? 45_000 : 10_000, intervals: isCiSoftware ? [500] : [50] },
          )
          .toBeGreaterThanOrEqual(-3.1);
      } finally {
        await page.keyboard.up('KeyD');
      }

      await page.keyboard.down('ShiftLeft');
      await page.keyboard.down('KeyW');
      try {
        await expect
          .poll(
            async () =>
              page.evaluate(async () => {
                const m = await (
                  window as unknown as {
                    __ENGINE__: { requestMetrics(): Promise<{ cameraPosition: number[] }> };
                  }
                ).__ENGINE__.requestMetrics();
                return m.cameraPosition[2] ?? 36;
              }),
            { timeout: isCiSoftware ? 160_000 : 15_000, intervals: isCiSoftware ? [500] : [80] },
          )
          .toBeLessThanOrEqual(-2.0);
      } finally {
        await page.keyboard.up('KeyW');
        await page.keyboard.up('ShiftLeft');
      }

      // Poll until closed-door audio tap registers heavy acoustic occlusion (>= 0.85)
      await expect
        .poll(async () => {
          const tap = await page.evaluate(() =>
            (window as unknown as { __SLICE_TEST__: SliceTestBridge }).__SLICE_TEST__.getAudioTap(),
          );
          return tap.maxOcclusion;
        }, framePollOpts(isCiSoftware, 20_000, 60_000))
        .toBeGreaterThanOrEqual(0.85);

      // Breach / open vault_door group and verify acoustic occlusion drops <= 0.1 within 60 ticks
      const tickBeforeOpen = await page.evaluate(async () => {
        const bridge = (window as unknown as { __SLICE_TEST__: SliceTestBridge }).__SLICE_TEST__;
        const st = await bridge.getState();
        bridge.openDoor();
        return st.slice.tick;
      });

      await expect
        .poll(
          async () => {
            const res = await page.evaluate(async (startTick: number) => {
              const bridge = (window as unknown as { __SLICE_TEST__: SliceTestBridge }).__SLICE_TEST__;
              const [st, tap] = await Promise.all([bridge.getState(), bridge.getAudioTap()]);
              return {
                occ: tap.latestOcclusion,
                deltaTicks: st.slice.tick - startTick,
              };
            }, tickBeforeOpen);
            return res.occ <= 0.1 && res.deltaTicks <= 60;
          },
          { timeout: isCiSoftware ? 60_000 : 20_000, intervals: [80] },
        )
        .toBe(true);

      // 10,800-tick deterministic replay checksum + Gate 0.6 sim budget check
      const replay = await page.evaluate(() =>
        (
          window as unknown as { __SLICE_TEST__: SliceTestBridge }
        ).__SLICE_TEST__.runDeterministicReplay(10_800, 1337),
      );
      expect(replay.ticks).toBe(10_800);
      expect(replay.deterministicMatch).toBe(true);
      expect(replay.hashRunA).toBe(replay.hashRunB);
      expect(replay.p95SimStepMs).toBeLessThanOrEqual(isCiSoftware ? 25.0 : 3.0);

      await expectZeroErrorsAndZeroInlineStyles(page, errors);
    } finally {
      await page
        .evaluate(() => (window as unknown as { __ENGINE__?: { dispose(): Promise<void> } }).__ENGINE__?.dispose())
        .catch(() => {});
      await page.goto('about:blank').catch(() => {});
    }
  });

  test('Mode B Non-Isolated Preview Fallback (?mode=slice without COOP/COEP headers)', async ({
    page,
    context,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    // Strip COOP/COEP headers from document response so window.crossOriginIsolated === false
    await context.route('http://127.0.0.1:4173/**', async (route) => {
      const resp = await route.fetch();
      const headers = { ...resp.headers() };
      delete headers['cross-origin-opener-policy'];
      delete headers['cross-origin-embedder-policy'];
      await route.fulfill({ response: resp, headers });
    });

    try {
      const query = new URLSearchParams({ mode: 'slice', e2e: '1' });
      if (isCiSoftware) {
        query.set('forceWebGL', '1');
        query.set('preset', 'mobile');
      }
      await page.goto(`/?${query.toString()}`);
      await page.waitForFunction(
        () =>
          Boolean((window as unknown as { __SLICE_TEST__?: unknown }).__SLICE_TEST__) ||
          Boolean((window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__),
        { timeout: 45_000 },
      );

      const st = await page.evaluate(() =>
        (window as unknown as { __SLICE_TEST__: SliceTestBridge }).__SLICE_TEST__.getState(),
      );
      expect(st.crossOriginIsolated).toBe(false);
      expect(st.hostMode).toBe('main-fallback');
      await expectZeroErrorsAndZeroInlineStyles(page, errors);
    } finally {
      await page
        .evaluate(() => (window as unknown as { __ENGINE__?: { dispose(): Promise<void> } }).__ENGINE__?.dispose())
        .catch(() => {});
      await page.goto('about:blank').catch(() => {});
      await context.unroute('http://127.0.0.1:4173/**');
    }
  });

  test('Mobile Touch Profile renders 48px TouchControls cleanly with zero errors', async ({
    browser,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx.newPage();
    try {
      const errors = await attachErrorCollectors(page);
      const query = new URLSearchParams({
        mode: 'slice',
        difficulty: 'mobile',
        e2e: '1',
      });
      if (isCiSoftware) {
        query.set('forceWebGL', '1');
        query.set('preset', 'mobile');
      }
      await page.goto(`http://127.0.0.1:4173/?${query.toString()}`);
      await page.waitForFunction(
        () =>
          Boolean((window as unknown as { __SLICE_TEST__?: unknown }).__SLICE_TEST__) ||
          Boolean((window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__),
        { timeout: 45_000 },
      );

      const touchControls = page.locator('.ge-touch-controls');
      await expect(touchControls).toHaveAttribute('data-visible', 'true');
      const fireBox = await page.locator('.ge-touch-btn[data-touch-trigger="PrimaryFire"]').boundingBox();
      expect(fireBox).not.toBeNull();
      expect(fireBox!.width).toBeGreaterThanOrEqual(48);
      expect(fireBox!.height).toBeGreaterThanOrEqual(48);
      await expectZeroErrorsAndZeroInlineStyles(page, errors);
    } finally {
      await page
        .evaluate(() => (window as unknown as { __ENGINE__?: { dispose(): Promise<void> } }).__ENGINE__?.dispose())
        .catch(() => {});
      await page.goto('about:blank').catch(() => {});
      await ctx.close();
    }
  });
});
