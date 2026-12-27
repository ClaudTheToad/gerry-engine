import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SANDBOX_URL = 'http://127.0.0.1:4173';
const DOCS_SCREENSHOT_DIR = resolve(import.meta.dirname, '../../../docs/screenshots');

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
    () =>
      (window as unknown as { __ENGINE_RUNTIME_ERRORS__?: string[] }).__ENGINE_RUNTIME_ERRORS__ ??
      [],
  );
  expect(csp).toEqual([]);
  expect(runtimeErrors).toEqual([]);
  expect(tracker.failedUrls).toEqual([]);
  expect(tracker.errors).toEqual([]);
}

async function sampleCanvasLuma(page: Page, pngBuffer: Buffer): Promise<{
  width: number;
  height: number;
  meanLuma: number;
  nonBlackRatio: number;
}> {
  const b64 = pngBuffer.toString('base64');
  return page.evaluate(async (pngB64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${pngB64}`;
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error('Failed to decode PNG screenshot'));
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Missing 2d canvas context');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    let sum = 0;
    let nonBlack = 0;
    const pixels = img.width * img.height;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
      sum += luma;
      if (luma > 4) nonBlack += 1;
    }
    return {
      width: img.width,
      height: img.height,
      meanLuma: sum / Math.max(1, pixels),
      nonBlackRatio: nonBlack / Math.max(1, pixels),
    };
  }, b64);
}

test.describe('The Foundry Breach Showcase (apps/sandbox)', () => {
  test('Foundry 01 — Showcase Boot, Vault Breach, Shockwave, FPS Control & Credits Modal', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);
    mkdirSync(DOCS_SCREENSHOT_DIR, { recursive: true });

    await page.goto(`${SANDBOX_URL}/?tour=1${isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''}`);
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 60_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 60_000 : 30_000 },
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const mBoot = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(mBoot.memoryGrowCount).toBe(0);
    expect(mBoot.totalEntities).toBeGreaterThanOrEqual(4_000);
    expect(mBoot.visibleInstances).toBeGreaterThan(0);

    const hud = page.locator('#ge-foundry-hud');
    await expect(hud).toBeVisible();
    await expect(hud).toHaveAttribute('data-tour', 'true');

    // Open Vault Door breach & verify occlusion drops while door animates
    await page.click('#ge-foundry-breach-btn');
    await expect(hud).toHaveAttribute('data-door', 'open');
    await expect
      .poll(
        async () => Number(await hud.getAttribute('data-occlusion')),
        { timeout: 10_000 },
      )
      .toBeLessThan(35);

    // Wait until Vault Door finishes opening so the Breach Reveal is crisp
    await expect
      .poll(
        async () => Number(await hud.getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 25_000 : 10_000 },
      )
      .toBeLessThan(20);

    // Jump to Prospect Overview (`data-waypoint="2"`) for the hero cathedral showcase capture
    await page.evaluate(() => {
      const btn = document.getElementById('ge-foundry-nextcam-btn');
      const h = document.getElementById('ge-foundry-hud');
      while (btn && h && h.getAttribute('data-waypoint') !== '2') {
        btn.click();
        break;
      }
    });
    for (let step = 0; step < 4; step++) {
      const wp = await hud.getAttribute('data-waypoint');
      if (wp === '2') break;
      await page.click('#ge-foundry-nextcam-btn');
      await page.waitForTimeout(80);
    }

    const beforePulseCount = await page.evaluate(
      () => window.__ENGINE__!.game.readUiState()[6] ?? 0,
    );
    await page.click('#ge-foundry-pulse-btn');
    await expect
      .poll(
        async () =>
          await page.evaluate(() => window.__ENGINE__!.game.readUiState()[6] ?? 0),
        { timeout: 10_000 },
      )
      .toBeGreaterThan(beforePulseCount);

    // Wait a few frames so door slide & shockwave debris settle into frame
    const frameAtReveal = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(frameAtReveal + (isCiSoftware ? 4 : 18));

    const shotOpts = !isCiSoftware
      ? { path: resolve(DOCS_SCREENSHOT_DIR, 'foundry-webgpu-showcase.png'), type: 'png' as const }
      : { type: 'png' as const };
    const pngShowcase = await page.screenshot(shotOpts);
    const stats = await sampleCanvasLuma(page, pngShowcase);
    expect(stats.width).toBe(1280);
    expect(stats.height).toBe(720);
    expect(stats.meanLuma).toBeGreaterThan(5);
    expect(stats.nonBlackRatio).toBeGreaterThan(0.15);

    // Verify CC-BY Attribution modal opens and closes cleanly (display: none when closed)
    await page.click('#ge-foundry-credits-btn');
    const creditsScrim = page.locator('#ge-foundry-credits-scrim');
    await expect(creditsScrim).toHaveAttribute('data-open', 'true');
    await expect(creditsScrim).toBeVisible();
    await expect(creditsScrim).toContainText('MilchFrische');
    await expect(creditsScrim).toContainText('lebedeventerprise');
    await page.click('#ge-foundry-credits-close');
    await expect(creditsScrim).toHaveAttribute('data-open', 'false');
    await expect(creditsScrim).toBeHidden();

    // Switch to Free FPS mode & verify WASD displacement
    await page.click('#ge-foundry-mode-btn');
    await expect(hud).toHaveAttribute('data-tour', 'false');
    const beforePos = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).cameraPosition;
    await page.keyboard.down('KeyW');
    try {
      await expect
        .poll(
          async () => {
            const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
            return Math.hypot(
              m.cameraPosition[0] - beforePos[0],
              m.cameraPosition[1] - beforePos[1],
              m.cameraPosition[2] - beforePos[2],
            );
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0.15);
    } finally {
      await page.keyboard.up('KeyW');
    }

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });

  test('Foundry 02 — WebGL 2 Fallback (?forceWebGL=1) & Mode B Execution (?forceModeB=1)', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);
    mkdirSync(DOCS_SCREENSHOT_DIR, { recursive: true });

    await page.goto(`${SANDBOX_URL}/?forceWebGL=1&tour=1${isCiSoftware ? '&preset=mobile' : ''}`);
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 60_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 60_000 : 30_000 },
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const mWebgl = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(mWebgl.backend).toBe('webgl2');
    expect(mWebgl.memoryGrowCount).toBe(0);
    expect(mWebgl.totalEntities).toBeGreaterThanOrEqual(4_000);

    await page.click('#ge-foundry-breach-btn');
    await expect(page.locator('#ge-foundry-hud')).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 15_000 : 5_000,
    });
    await page.click('#ge-foundry-nextcam-btn');
    await expect
      .poll(
        async () => Number(await page.locator('#ge-foundry-hud').getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 25_000 : 10_000 },
      )
      .toBeLessThan(20);
    const f0 = mWebgl.frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: 20_000 },
      )
      .toBeGreaterThanOrEqual(f0 + (isCiSoftware ? 4 : 12));

    const pngWebgl = await page.screenshot(
      !isCiSoftware
        ? { path: resolve(DOCS_SCREENSHOT_DIR, 'foundry-webgl2-fallback.png'), type: 'png' }
        : { type: 'png' },
    );
    const statsWebgl = await sampleCanvasLuma(page, pngWebgl);
    expect(statsWebgl.meanLuma).toBeGreaterThan(5);
    expect(statsWebgl.nonBlackRatio).toBeGreaterThan(0.15);

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});

    // Verify Main-Thread Mode B fallback cleanly (`?forceModeB=1`)
    const trackerModeB = await attachErrorTracker(page);
    await page.goto(`${SANDBOX_URL}/?forceModeB=1${isCiSoftware ? '&forceWebGL=1&preset=mobile' : ''}`);
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 60_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();
    const mModeB = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(mModeB.hostMode).toBe('main-fallback');
    expect(mModeB.memoryGrowCount).toBe(0);
    expect(mModeB.totalEntities).toBeGreaterThanOrEqual(4_000);
    await assertCleanRuntime(page, trackerModeB);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });

  test('Foundry 03 — Mobile Preset (?preset=mobile), TouchControls & Tier-1 Pause UI', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);
    mkdirSync(DOCS_SCREENSHOT_DIR, { recursive: true });

    await page.goto(`${SANDBOX_URL}/?preset=mobile${isCiSoftware ? '&forceWebGL=1' : ''}`);
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 60_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 60_000 : 30_000 },
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 6);

    const mMobile = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(mMobile.totalEntities).toBeGreaterThanOrEqual(4_000);
    expect(mMobile.memoryGrowCount).toBe(0);
    await expect(page.locator('.ge-touch-controls')).toBeVisible();

    await page.click('#ge-foundry-pause-btn');
    const pauseScrim = page.locator('.ge-pause-scrim');
    await expect(pauseScrim).toHaveAttribute('data-open', 'true');
    await expect(pauseScrim).toBeVisible();
    await expect(page.locator('#ge-foundry-hud')).toBeHidden();

    const hasBackdropFilter = await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll('*'))) {
        const s = window.getComputedStyle(el);
        const bf = s.getPropertyValue('backdrop-filter');
        const wbf = s.getPropertyValue('-webkit-backdrop-filter');
        if ((bf && bf !== 'none') || (wbf && wbf !== 'none')) return true;
      }
      return false;
    });
    expect(hasBackdropFilter).toBe(false);

    await page.waitForFunction(() => {
      const scrim = document.querySelector('.ge-pause-scrim');
      return Boolean(scrim && parseFloat(window.getComputedStyle(scrim).opacity) >= 0.99);
    });

    await page.screenshot(
      !isCiSoftware
        ? { path: resolve(DOCS_SCREENSHOT_DIR, 'foundry-pause-mobile-ui.png'), type: 'png' }
        : { type: 'png' },
    );

    await page.keyboard.press('Escape');
    await expect(pauseScrim).toHaveAttribute('data-open', 'false');
    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });
});
