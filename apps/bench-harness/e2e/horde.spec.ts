import { expect, test, type Page } from '@playwright/test';

interface HordeSnapshot {
  readonly hostMode: string;
  readonly backend: string;
  readonly vatLoaded: boolean;
  readonly heroLoaded: boolean;
  readonly vatClipCount: number;
  readonly heroClipCount: number;
  readonly navConfigured: boolean;
  readonly navDebugRequested: boolean;
  readonly collisionDebugRequested: boolean;
  readonly totalEntities: number;
  readonly visibleInstances: number;
  readonly navCellsExpanded: number;
  readonly navFlowCells: number;
  readonly navNearAgents: number;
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

async function analyzeTwoFrames(page: Page, pngA: Buffer, pngB: Buffer) {
  return page.evaluate(
    async ({ aB64, bB64 }) => {
      const decode = async (b64: string) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const width = bmp.width;
        const height = bmp.height;
        const cvs = document.createElement('canvas');
        cvs.width = width;
        cvs.height = height;
        const ctx = cvs.getContext('2d')!;
        ctx.drawImage(bmp, 0, 0);
        const img = ctx.getImageData(0, 0, width, height).data;
        bmp.close();
        return { width, height, img };
      };
      const [a, b] = await Promise.all([decode(aB64), decode(bB64)]);
      let nonBlack = 0;
      let diff = 0;
      let lumaSum = 0;
      const total = a.width * a.height;
      for (let i = 0; i < total; i++) {
        const p = i << 2;
        const y = 0.2126 * a.img[p]! + 0.7152 * a.img[p + 1]! + 0.0722 * a.img[p + 2]!;
        lumaSum += y;
        if (y > 6) nonBlack++;
        if (
          Math.abs(a.img[p]! - b.img[p]!) +
            Math.abs(a.img[p + 1]! - b.img[p + 1]!) +
            Math.abs(a.img[p + 2]! - b.img[p + 2]!) >
          12
        ) {
          diff++;
        }
      }
      return { meanLuma: lumaSum / total, nonBlackRatio: nonBlack / total, diffPixels: diff };
    },
    { aB64: pngA.toString('base64'), bB64: pngB.toString('base64') },
  );
}

test('Horde Mode (?mode=horde&navdebug=1&debug=collision) — VAT + Hero Skinning + Flow Field + Visual Motion', async ({
  page,
}, testInfo) => {
  const isCiSoftware = testInfo.project.name === 'ci-software';
  const errors = await attachErrorCollectors(page);

  const query = new URLSearchParams({
    mode: 'horde',
    navdebug: '1',
    debug: 'collision',
  });
  if (isCiSoftware) {
    query.set('forceWebGL', '1');
    query.set('preset', 'mobile');
  }

  await page.goto(`/?${query.toString()}`);
  try {
    await page.waitForFunction(
      () =>
        Boolean(
          (window as unknown as { __ENGINE__?: unknown }).__ENGINE__ &&
            (window as unknown as { __HORDE_TEST__?: unknown }).__HORDE_TEST__,
        ) ||
        Boolean((window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__),
      { timeout: 45_000 },
    );
    expect(
      await page.evaluate(
        () => (window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__ ?? null,
      ),
    ).toBeNull();

    await expect
      .poll(async () => {
        const m = await page.evaluate(() =>
          (
            window as unknown as {
              __ENGINE__: { requestMetrics(): Promise<{ frameIndex: number }> };
            }
          ).__ENGINE__.requestMetrics(),
        );
        return m.frameIndex;
      }, framePollOpts(isCiSoftware, 25_000, 60_000))
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const snap = await page.evaluate(() =>
      (
        window as unknown as { __HORDE_TEST__: { getSnapshot(): Promise<HordeSnapshot> } }
      ).__HORDE_TEST__.getSnapshot(),
    );
    expect(snap.vatLoaded).toBe(true);
    expect(snap.heroLoaded).toBe(true);
    expect(snap.vatClipCount).toBeGreaterThanOrEqual(3);
    expect(snap.heroClipCount).toBeGreaterThanOrEqual(3);
    expect(snap.navDebugRequested).toBe(true);
    expect(snap.collisionDebugRequested).toBe(true);

    const pngA = await page.screenshot({ type: 'png' });
    const startFrame = await page.evaluate(async () => {
      const m = await (
        window as unknown as {
          __ENGINE__: { requestMetrics(): Promise<{ frameIndex: number }> };
        }
      ).__ENGINE__.requestMetrics();
      return m.frameIndex;
    });

    await page.keyboard.down('KeyW');
    try {
      await expect
        .poll(async () => {
          const m = await page.evaluate(() =>
            (
              window as unknown as {
                __ENGINE__: { requestMetrics(): Promise<{ frameIndex: number }> };
              }
            ).__ENGINE__.requestMetrics(),
          );
          return m.frameIndex;
        }, framePollOpts(isCiSoftware, 15_000, 45_000))
        .toBeGreaterThanOrEqual(startFrame + (isCiSoftware ? 4 : 8));
    } finally {
      await page.keyboard.up('KeyW');
    }

    const pngB = await page.screenshot({ type: 'png' });
    const motion = await analyzeTwoFrames(page, pngA, pngB);
    expect(motion.meanLuma).toBeGreaterThan(8);
    expect(motion.nonBlackRatio).toBeGreaterThan(0.15);
    expect(motion.diffPixels).toBeGreaterThan(200);

    const csp = await page.evaluate(
      () => (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ ?? [],
    );
    expect([...errors, ...csp]).toEqual([]);
  } finally {
    await page
      .evaluate(() =>
        (window as unknown as { __ENGINE__?: { dispose(): Promise<void> } }).__ENGINE__?.dispose(),
      )
      .catch(() => {});
    await page.goto('about:blank').catch(() => {});
  }
});
