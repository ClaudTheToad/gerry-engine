import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type { GameHandle } from '@gerry-engine/gameplay';
import type { EngineInspectorController, EngineStateProbe } from '@gerry-engine/runtime';
import { expect, test, type Page } from '@playwright/test';
import { build as viteBuild } from 'vite';
import { createBasisEsmShimPlugin, gerryEngine } from '../../../packages/vite-plugin/src/index.mjs';

interface SandboxTestWindow {
  __ENGINE__?: GameHandle;
  __ENGINE_BOOT_ERROR__?: string;
  __GERRY_STATE_PROBE__?: EngineStateProbe;
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SANDBOX_URL = 'http://127.0.0.1:4173';
const DOCS_SCREENSHOT_DIR = resolve(REPO_ROOT, 'docs/screenshots');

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

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

async function startStaticDistServer(distDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
    const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const absPath = resolve(distDir, relPath);
    if (!absPath.startsWith(resolve(distDir)) || !existsSync(absPath)) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    const ext = extname(absPath).toLowerCase();
    res.setHeader('Content-Type', MIME_BY_EXT[ext] ?? 'application/octet-stream');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.end(readFileSync(absPath));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral scaffold preview server');
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

test.describe('The Foundry Breach Showcase (apps/sandbox)', () => {
  test('Foundry 01 — Showcase Boot, .gscnb 1-Fetch, Audio Unlock/Radar, Zero-Reload Inspector, Occlusion & FPS Control', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 420_000 : 180_000);
    const tracker = await attachErrorTracker(page);
    mkdirSync(DOCS_SCREENSHOT_DIR, { recursive: true });

    const assetRequests: string[] = [];
    page.on('request', (req) => {
      const pathname = new URL(req.url()).pathname.toLowerCase();
      if (
        pathname.endsWith('.gscnb') ||
        pathname.endsWith('.gcol') ||
        pathname.endsWith('.glb') ||
        pathname.endsWith('.vat.json') ||
        pathname.endsWith('.ktx2') ||
        pathname.endsWith('.f16z') ||
        pathname.endsWith('.gscene.json') ||
        pathname.endsWith('.gab')
      ) {
        assetRequests.push(pathname);
      }
    });

    await page.goto(
      `${SANDBOX_URL}/?probe=1&tour=1${isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''}`,
    );
    await page.waitForFunction(
      () => {
        const w = window as unknown as SandboxTestWindow;
        return Boolean(
          (w.__ENGINE__ && w.__GERRY_STATE_PROBE__ && w.__GERRY_INSPECTOR__) ||
            w.__ENGINE_BOOT_ERROR__,
        );
      },
      { timeout: 60_000 },
    );
    expect(await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    // Zero-JS boot curtain hides once ready, and default 3D loads via single-fetch .gscnb
    await expect(page.locator('#ge-boot-curtain')).toHaveAttribute('data-ready', 'true');
    await expect(page.locator('#ge-boot-curtain')).toBeHidden();
    const gscnbReqs = assetRequests.filter((p) => p.endsWith('foundry-breach.gscnb'));
    const looseAssetReqs = assetRequests.filter((p) => !p.endsWith('.gscnb'));
    expect(gscnbReqs).toHaveLength(1);
    expect(looseAssetReqs).toEqual([]);

    await expect
      .poll(
        async () => (await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 60_000 : 30_000 },
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const mBoot = await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE__!.requestMetrics());
    expect(mBoot.hostMode).toBe('worker-sab');
    expect(mBoot.memoryGrowCount).toBe(0);
    expect(mBoot.totalEntities).toBeGreaterThanOrEqual(isCiSoftware ? 4_000 : 12_000);
    expect(mBoot.visibleInstances).toBeGreaterThan(0);

    // Before first user gesture: Audio Unlock pill & SoundRadar auto-visible; zero inline styles; <10% HUD area
    const hud = page.locator('#ge-foundry-hud');
    await expect(hud).toBeVisible();
    await expect(hud).toHaveAttribute('data-tour', 'true');
    const audioPill = page.locator('#ge-foundry-audio-btn');
    await expect(audioPill).toBeVisible();
    await expect(audioPill).toHaveAttribute('data-unlocked', 'false');
    await expect(page.locator('.ge-sound-radar')).toHaveAttribute('data-enabled', 'true');
    await expect(page.locator('.ge-sound-radar')).toBeVisible();
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[style]')).filter(
          (n) => !(n.tagName === 'INPUT' && n.getAttribute('style') === ''),
        ).length,
      ),
    ).toBe(0);
    const hudBox = await hud.boundingBox();
    expect(hudBox).not.toBeNull();
    expect(hudBox!.width * hudBox!.height).toBeLessThan(1280 * 720 * 0.1);

    // Verify StateProbe (`?probe=1`), non-zero active AI agents, NavWorld, closed-door BVH occlusion >= 0.80, and uiState[8..24]
    const closedProbe = await page.evaluate(() => (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__!.refresh!());
    expect(closedProbe.aiSnapshot.stats?.activeAgents).toBeGreaterThan(0);
    expect(closedProbe.navSnapshot.info?.width).toBe(64);
    expect(closedProbe.navSnapshot.info?.height).toBe(64);
    expect(closedProbe.uiState[3]).toBe(isCiSoftware ? 4096 : 12288);
    expect(closedProbe.uiState[4]).toBe(18);
    expect(closedProbe.uiState[5]).toBeGreaterThanOrEqual(0.8);
    expect(closedProbe.uiState[7]).toBe(0);
    expect(closedProbe.uiState[10]).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(closedProbe.uiState[14])).toBe(true);
    expect(closedProbe.uiState[21]).toBeGreaterThan(0);
    expect(closedProbe.uiState[24]).toBeGreaterThan(0);

    await expect
      .poll(
        async () => Number(await hud.getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeGreaterThanOrEqual(80);

    // Open Vault Door breach: first-gesture resumes audio, occlusion drops <= 0.15, and Nav island connects
    await page.click('#ge-foundry-breach-btn');
    await expect(audioPill).toHaveAttribute('data-unlocked', 'true');
    await expect(hud).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 30_000 : 8_000,
    });
    await expect
      .poll(
        async () => Number(await hud.getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeLessThanOrEqual(15);

    const openProbe = await page.evaluate(() => (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__!.refresh!());
    expect(openProbe.uiState[5]).toBeLessThanOrEqual(0.15);
    expect(openProbe.uiState[7]).toBe(1);
    expect(openProbe.uiState[8]).toBe(1);

    // Jump to Prospect Overview (`data-waypoint="2"`) for the hero cathedral showcase capture
    for (let step = 0; step < 4; step++) {
      const wp = await hud.getAttribute('data-waypoint');
      if (wp === '2') break;
      await page.click('#ge-foundry-nextcam-btn');
      await page.waitForTimeout(isCiSoftware ? 250 : 80);
    }

    const beforePulseCount = await page.evaluate(
      () => (window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()[6] ?? 0,
    );
    await page.click('#ge-foundry-pulse-btn');
    await expect
      .poll(
        async () => await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()[6] ?? 0),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeGreaterThan(beforePulseCount);

    // Wait a few frames so door slide & shockwave debris settle into frame
    const frameAtReveal = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 30_000 : 15_000 },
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
    await expect(creditsScrim).toContainText('Gerry Engine');
    await page.click('#ge-foundry-credits-close');
    await expect(creditsScrim).toHaveAttribute('data-open', 'false');
    await expect(creditsScrim).toBeHidden();

    // Verify v0.4.0 capability strip & navigation controls
    await expect(hud.locator('.ge-foundry-cap-row')).toContainText(
      isCiSoftware ? 'WebGL2 UBO' : 'WebGPU Indirect',
    );
    await expect(hud.locator('.ge-foundry-cap-row')).toContainText('Mode A · SAB Worker');
    await expect(hud.locator('.ge-foundry-cap-row')).toContainText('Spot Shadow 2048²');
    await expect(hud.locator('.ge-foundry-cap-row')).toContainText('.gscnb 1-Fetch');
    await expect(page.locator('#ge-foundry-dim2-btn')).toHaveText('2D Tiled');
    await expect(page.locator('#ge-foundry-bundle-btn')).toHaveText('Loader: .gscnb ✓');
    await expect(page.locator('#ge-foundry-inspector-btn')).toHaveText('Inspector ▾');

    // Zero-Reload 3-Tab Live Inspector Drawer (open -> 0x7ff debug draw -> tabs -> close)
    const inspDrawer = page.locator('#ge-foundry-inspector-drawer');
    await expect(inspDrawer).toHaveAttribute('data-open', 'false');
    await expect(inspDrawer).toBeHidden();
    const urlBeforeInspector = page.url();
    await page.click('#ge-foundry-inspector-btn');
    expect(page.url()).toBe(urlBeforeInspector);
    await expect(inspDrawer).toHaveAttribute('data-open', 'true');
    await expect(inspDrawer).toBeVisible();
    await expect(page.locator('#ge-foundry-inspector-telemetry')).toContainText('FPS');

    await page.click('#ge-inspector-nav-btn');
    await page.click('#ge-inspector-col-btn');
    await page.click('#ge-inspector-ai-btn');
    const uiDebugOn = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_INSPECTOR__!.snapshot().debug,
    );
    expect(uiDebugOn.navDebug).toBe(true);
    expect(uiDebugOn.collisionDebug).toBe(true);
    expect(uiDebugOn.debugDraw.enabled).toBe(true);
    expect(uiDebugOn.debugDraw.categoryMask).toBe(0x7ff);

    const uiToggleFrame = (
      await page.evaluate(() => window.__ENGINE__!.requestMetrics())
    ).frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeGreaterThanOrEqual(uiToggleFrame + 2);

    await page.click('#ge-inspector-nav-btn');
    await page.click('#ge-inspector-col-btn');
    await page.click('#ge-inspector-ai-btn');
    const uiDebugReset = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_INSPECTOR__!.snapshot().debug,
    );
    expect(uiDebugReset.navDebug).toBe(false);
    expect(uiDebugReset.collisionDebug).toBe(false);
    expect(uiDebugReset.debugDraw.enabled).toBe(false);

    await page.click('#ge-inspector-tab-ai');
    await expect(inspDrawer).toHaveAttribute('data-tab', 'ai');
    await expect(page.locator('#ge-inspector-island-status')).toContainText('CONNECTED');
    await expect(page.locator('#ge-inspector-tokens-slider')).toBeVisible();
    await expect(page.locator('#ge-inspector-flight-feed')).toBeVisible();

    await page.click('#ge-inspector-tab-audio');
    await expect(inspDrawer).toHaveAttribute('data-tab', 'audio');
    await expect(page.locator('#ge-inspector-hash-val')).toContainText('0x');

    await page.click('#ge-foundry-inspector-btn');
    await expect(inspDrawer).toHaveAttribute('data-open', 'false');
    await expect(inspDrawer).toBeHidden();

    // Switch to Free FPS mode & verify WASD displacement
    await page.click('#ge-foundry-mode-btn');
    await expect(hud).toHaveAttribute('data-tour', 'false', {
      timeout: isCiSoftware ? 30_000 : 8_000,
    });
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
          { timeout: isCiSoftware ? 30_000 : 10_000 },
        )
        .toBeGreaterThan(0.15);
    } finally {
      await page.keyboard.up('KeyW');
    }
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[style]')).filter(
          (n) => !(n.tagName === 'INPUT' && n.getAttribute('style') === ''),
        ).length,
      ),
    ).toBe(0);

    // Navigate 3D -> 2D preserving active engine flags
    await Promise.all([
      page.waitForURL((u) => u.searchParams.get('dim') === '2'),
      page.click('#ge-foundry-dim2-btn'),
    ]);
    await page.waitForFunction(
      () => {
        const w = window as unknown as SandboxTestWindow;
        return Boolean((w.__ENGINE__ && w.__GERRY_INSPECTOR__) || w.__ENGINE_BOOT_ERROR__);
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(
        () => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null,
      ),
    ).toBeNull();
    const dim2NavUrl = new URL(page.url());
    expect(dim2NavUrl.searchParams.get('probe')).toBe('1');
    await expect(page.locator('#ge-sector2d-hud')).toBeVisible();

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });

  test('Foundry 02 — WebGL 2 Fallback, Mode B Fallback (?forceModeB=1 & Non-Isolated) & Mode A/B Parity', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);
    mkdirSync(DOCS_SCREENSHOT_DIR, { recursive: true });

    // 1. Mode A + WebGL 2 Fallback (`?forceWebGL=1&probe=1`)
    const webglBootStartMs = performance.now();
    await page.goto(
      `${SANDBOX_URL}/?forceWebGL=1&probe=1&tour=1${isCiSoftware ? '&preset=mobile' : ''}`,
    );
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
    const webglBootMs = Math.round(performance.now() - webglBootStartMs);
    testInfo.annotations.push({ type: 'webgl2-boot-ms', description: `${webglBootMs}ms` });
    console.log(
      `[Foundry 02] WebGL 2 boot latency (${testInfo.project.name}): ${webglBootMs} ms`,
    );

    const mWebgl = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(mWebgl.backend).toBe('webgl2');
    expect(mWebgl.hostMode).toBe('worker-sab');
    expect(mWebgl.memoryGrowCount).toBe(0);
    expect(mWebgl.totalEntities).toBeGreaterThanOrEqual(4_000);

    const aiModeA = await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE__!.requestAiSnapshot());
    expect(aiModeA.stats?.activeAgents).toBeGreaterThan(0);

    await expect
      .poll(
        async () => Number(await page.locator('#ge-foundry-hud').getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeGreaterThanOrEqual(80);
    const modeAClosedUi = await page.evaluate(() => Array.from((window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()));

    await page.click('#ge-foundry-breach-btn');
    await expect(page.locator('#ge-foundry-hud')).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 30_000 : 8_000,
    });
    await page.click('#ge-foundry-nextcam-btn');
    await expect
      .poll(
        async () => Number(await page.locator('#ge-foundry-hud').getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeLessThanOrEqual(15);
    const modeAOpenUi = await page.evaluate(() => Array.from((window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()));

    const f0 = mWebgl.frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 30_000 : 20_000 },
      )
      .toBeGreaterThanOrEqual(f0 + (isCiSoftware ? 4 : 12));

    const pngWebgl = await page.screenshot(
      !isCiSoftware
        ? { path: resolve(DOCS_SCREENSHOT_DIR, 'foundry-webgl2-fallback.png'), type: 'png' as const }
        : { type: 'png' as const },
    );
    const statsWebgl = await sampleCanvasLuma(page, pngWebgl);
    expect(statsWebgl.meanLuma).toBeGreaterThan(5);
    expect(statsWebgl.nonBlackRatio).toBeGreaterThan(0.15);

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});

    // 2. Main-Thread Mode B (`?forceModeB=1&probe=1`) & Mode A/B Parity Verification
    const trackerModeB = await attachErrorTracker(page);
    await page.goto(
      `${SANDBOX_URL}/?forceModeB=1&probe=1&tour=1${isCiSoftware ? '&forceWebGL=1&preset=mobile' : ''}`,
    );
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

    const mModeB = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(mModeB.hostMode).toBe('main-fallback');
    expect(mModeB.memoryGrowCount).toBe(0);
    expect(mModeB.totalEntities).toBeGreaterThanOrEqual(4_000);
    expect(await page.evaluate(() => window.__ENGINE__!.inputTransport.isShared)).toBe(false);

    const modeBProbe = await page.evaluate(() => (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__!.refresh!());
    expect(modeBProbe.aiSnapshot.stats?.activeAgents).toBeGreaterThan(0);
    // Parity across Mode A and Mode B (`droneCount`, `propsCount`, closed occlusion, doorOpen)
    expect(modeBProbe.uiState[3]).toBe(modeAClosedUi[3]);
    expect(modeBProbe.uiState[4]).toBe(modeAClosedUi[4]);
    expect(modeBProbe.uiState[5]).toBeGreaterThanOrEqual(0.8);
    expect(modeBProbe.uiState[7]).toBe(modeAClosedUi[7]);

    await page.click('#ge-foundry-breach-btn');
    await expect
      .poll(
        async () => Number(await page.locator('#ge-foundry-hud').getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeLessThanOrEqual(15);
    const modeBOpenUi = await page.evaluate(() => Array.from((window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()));
    expect(modeBOpenUi[5]!).toBeLessThanOrEqual(0.15);
    expect(modeBOpenUi[7]).toBe(modeAOpenUi[7]);

    await assertCleanRuntime(page, trackerModeB);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});

    // 3. True Non-COOP/COEP (`window.crossOriginIsolated === false`) Auto-Fallback without `?forceModeB=1`
    const trackerNonIso = await attachErrorTracker(page);
    await page.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') {
        await route.continue();
        return;
      }
      const resp = await route.fetch();
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(resp.headers())) {
        const lower = k.toLowerCase();
        if (lower === 'cross-origin-opener-policy' || lower === 'cross-origin-embedder-policy') {
          continue;
        }
        headers[k] = v;
      }
      await route.fulfill({ response: resp, headers });
    });

    await page.goto(
      `${SANDBOX_URL}/?tour=1${isCiSoftware ? '&forceWebGL=1&preset=mobile' : ''}`,
    );
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 60_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(false);
    expect(await page.evaluate(() => window.__ENGINE__!.hostMode)).toBe('main-fallback');
    await expect(page.locator('#ge-foundry-hud .ge-foundry-cap-row')).toContainText(
      'Mode B · Static Pages (Main Thread)',
    );
    await assertCleanRuntime(page, trackerNonIso);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });

  test('Foundry 03 — Mobile Preset (?preset=mobile), TouchControls, Active AI & Tier-1 Pause UI', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);
    mkdirSync(DOCS_SCREENSHOT_DIR, { recursive: true });

    await page.goto(`${SANDBOX_URL}/?preset=mobile&probe=1${isCiSoftware ? '&forceWebGL=1' : ''}`);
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
    const aiMobile = await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE__!.requestAiSnapshot());
    expect(aiMobile.stats?.activeAgents).toBeGreaterThan(0);

    await expect(page.locator('.ge-touch-controls')).toBeVisible();
    const touchBox = await page.locator('.ge-touch-btn').first().boundingBox();
    expect(touchBox).not.toBeNull();
    expect(touchBox!.width).toBeGreaterThanOrEqual(48);
    expect(touchBox!.height).toBeGreaterThanOrEqual(48);
    const pauseTouchBox = await page.locator('.ge-touch-btn--pause').boundingBox();
    expect(pauseTouchBox).not.toBeNull();
    expect(pauseTouchBox!.y >= 112 || pauseTouchBox!.x >= 400).toBe(true);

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
        ? { path: resolve(DOCS_SCREENSHOT_DIR, 'foundry-pause-mobile-ui.png'), type: 'png' as const }
        : { type: 'png' as const },
    );

    await page.keyboard.press('Escape');
    await expect(pauseScrim).toHaveAttribute('data-open', 'false');
    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });

  test('Foundry 04 — Offline create-gerry-game Scaffold Build, Doctor & Mode A Browser Smoke E2E', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tmpRoot = mkdtempSync(join(tmpdir(), 'gerry-scaffold-e2e-'));
    const projectDir = join(tmpRoot, 'scaffold-smoke');
    const threeJunction = join(projectDir, 'node_modules/three');
    const wasmDir = existsSync(resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm'))
      ? resolve(REPO_ROOT, 'packages/abi/wasm')
      : resolve(REPO_ROOT, 'apps/sandbox/dist/wasm');
    let previewServer: { url: string; close: () => Promise<void> } | null = null;

    try {
      const scaffoldProc = spawnSync(
        process.execPath,
        [
          resolve(REPO_ROOT, 'packages/create-gerry-game/bin/create-gerry-game.mjs'),
          projectDir,
          '--yes',
          '--pm',
          'pnpm',
          '--mode',
          '3d',
          '--no-install',
          '--no-git',
          '--quiet',
        ],
        { encoding: 'utf8' },
      );
      if (scaffoldProc.status !== 0) {
        console.error(
          `[Foundry 04] create-gerry-game failed (status=${scaffoldProc.status}, error=${scaffoldProc.error?.message ?? 'none'}):\nstdout:\n${scaffoldProc.stdout}\nstderr:\n${scaffoldProc.stderr}`,
        );
      }
      expect(scaffoldProc.status).toBe(0);

      const wasmProc = spawnSync(
        process.execPath,
        [resolve(REPO_ROOT, 'packages/cli/bin/gerry.mjs'), 'wasm', 'ensure', '--allow-unattested'],
        {
          cwd: projectDir,
          env: { ...process.env, GERRY_WASM_DIR: wasmDir },
          encoding: 'utf8',
        },
      );
      if (wasmProc.status !== 0) {
        console.error(
          `[Foundry 04] gerry wasm ensure failed (status=${wasmProc.status}, wasmDir=${wasmDir}, error=${wasmProc.error?.message ?? 'none'}):\nstdout:\n${wasmProc.stdout}\nstderr:\n${wasmProc.stderr}`,
        );
      }
      expect(wasmProc.status).toBe(0);

      mkdirSync(join(projectDir, 'node_modules'), { recursive: true });
      symlinkSync(
        resolve(REPO_ROOT, 'packages/renderer-webgpu/node_modules/three'),
        threeJunction,
        'junction',
      );

      const prevWasmEnv = process.env.GERRY_WASM_DIR;
      process.env.GERRY_WASM_DIR = wasmDir;
      try {
        await viteBuild({
          root: projectDir,
          configFile: false,
          logLevel: 'silent',
          plugins: gerryEngine({ namePrefix: 'scaffold-e2e', projectRoot: projectDir }),
          worker: {
            format: 'es',
            plugins: () => [createBasisEsmShimPlugin('scaffold-e2e-worker')],
          },
          resolve: {
            alias: {
              '@gerry-engine/abi': resolve(REPO_ROOT, 'packages/abi/src/index.ts'),
              '@gerry-engine/platform-input': resolve(REPO_ROOT, 'packages/platform-input/src/index.ts'),
              '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/src/index.ts'),
              '@gerry-engine/renderer-webgpu': resolve(
                REPO_ROOT,
                'packages/renderer-webgpu/src/index.ts',
              ),
              '@gerry-engine/audio-host/worklet-entry': resolve(
                REPO_ROOT,
                'packages/audio-host/src/worklet-entry.ts',
              ),
              '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
              '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
              '@gerry-engine/runtime/bootstrap': resolve(REPO_ROOT, 'packages/runtime/src/bootstrap.ts'),
              '@gerry-engine/runtime/inspector': resolve(REPO_ROOT, 'packages/runtime/src/inspector.ts'),
              '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
              '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/src/worker.ts'),
              '@gerry-engine/gameplay': resolve(REPO_ROOT, 'packages/gameplay/src/index.ts'),
            },
          },
        });
        await viteBuild({
          root: projectDir,
          configFile: false,
          logLevel: 'silent',
          plugins: gerryEngine({ namePrefix: 'scaffold-e2e-dist', projectRoot: projectDir }),
          worker: {
            format: 'es',
            plugins: () => [createBasisEsmShimPlugin('scaffold-e2e-dist-worker')],
          },
          build: { outDir: 'dist-pkg', emptyOutDir: true },
          resolve: {
            alias: {
              '@gerry-engine/abi': resolve(REPO_ROOT, 'packages/abi/dist/index.js'),
              '@gerry-engine/platform-input': resolve(REPO_ROOT, 'packages/platform-input/dist/index.js'),
              '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/dist/index.js'),
              '@gerry-engine/renderer-webgpu': resolve(
                REPO_ROOT,
                'packages/renderer-webgpu/dist/index.js',
              ),
              '@gerry-engine/audio-host/worklet-entry': resolve(
                REPO_ROOT,
                'packages/audio-host/dist/worklet-entry.js',
              ),
              '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/dist/index.js'),
              '@gerry-engine/audio': resolve(REPO_ROOT, 'packages/audio/dist/index.js'),
              '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/dist/flags.js'),
              '@gerry-engine/runtime/bootstrap': resolve(REPO_ROOT, 'packages/runtime/dist/bootstrap.js'),
              '@gerry-engine/runtime/inspector': resolve(REPO_ROOT, 'packages/runtime/dist/inspector.js'),
              '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/dist/index.js'),
              '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/dist/worker.js'),
              '@gerry-engine/gameplay': resolve(REPO_ROOT, 'packages/gameplay/dist/index.js'),
            },
          },
        });
      } finally {
        if (prevWasmEnv === undefined) delete process.env.GERRY_WASM_DIR;
        else process.env.GERRY_WASM_DIR = prevWasmEnv;
      }

      const srcMainPath = join(projectDir, 'src/main.ts');
      const srcMainTs = readFileSync(srcMainPath, 'utf8');
      expect(Buffer.byteLength(srcMainTs, 'utf8')).toBeLessThanOrEqual(102_400);
      expect(/\bfrom\s+['"]three\b/.test(srcMainTs)).toBe(false);
      expect(
        /^\s*import\s+(?!type\b)[^\n;]*?from\s+['"]@gerry-engine\/(?:gameplay|runtime|renderer-webgpu)['"]/m.test(
          srcMainTs,
        ),
      ).toBe(false);

      const distDir = join(projectDir, 'dist');
      const distPkgDir = join(projectDir, 'dist-pkg');
      type DoctorReport = {
        readonly checks: ReadonlyArray<{
          readonly name: string;
          readonly status: string;
          readonly data?: { readonly totalEntryBytes?: number; readonly violations?: ReadonlyArray<string> };
        }>;
      };
      const runDoctorBundleGate = (bundleDir: string, label: string): number => {
        const doctorProc = spawnSync(
          process.execPath,
          [
            resolve(REPO_ROOT, 'packages/cli/bin/gerry.mjs'),
            'doctor',
            '--bundle',
            bundleDir,
            '--max-entry-bytes',
            '102400',
            '--json',
          ],
          { cwd: projectDir, encoding: 'utf8' },
        );
        const doctorReport = JSON.parse(doctorProc.stdout) as DoctorReport;
        const entrySizeCheck = doctorReport.checks.find((c) => c.name === 'bundle-entry-size');
        const noThreeCheck = doctorReport.checks.find((c) => c.name === 'bundle-no-three');
        expect(entrySizeCheck?.status).toBe('pass');
        const bytes = entrySizeCheck?.data?.totalEntryBytes ?? Number.POSITIVE_INFINITY;
        expect(bytes).toBeLessThanOrEqual(102_400);
        expect(noThreeCheck?.status).toBe('pass');
        expect(noThreeCheck?.data?.violations ?? []).toHaveLength(0);
        console.log(`[Foundry 04] create-gerry-game (${label}) Mode A eager entry: ${bytes} B (<= 102400 B)`);
        return bytes;
      };
      runDoctorBundleGate(distDir, 'src');
      runDoctorBundleGate(distPkgDir, 'dist');

      previewServer = await startStaticDistServer(distDir);
      const tracker = await attachErrorTracker(page);
      const wasmStatuses: number[] = [];
      page.on('response', (res) => {
        if (res.url().endsWith('.wasm')) {
          wasmStatuses.push(res.status());
        }
      });

      await page.goto(
        isCiSoftware ? `${previewServer.url}/?forceWebGL=1&preset=mobile` : `${previewServer.url}/`,
      );
      await expect(page.locator('#engine-canvas')).toBeVisible();
      await page.waitForFunction(
        () => (window as unknown as { __ENGINE_READY__?: boolean }).__ENGINE_READY__ === true,
        null,
        { timeout: 45_000 },
      );

      expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);
      expect(wasmStatuses.length).toBeGreaterThan(0);
      for (const st of wasmStatuses) expect(st).toBe(200);
      await assertCleanRuntime(page, tracker);
    } finally {
      await previewServer?.close().catch(() => {});
      try {
        lstatSync(threeJunction);
        if (process.platform === 'win32') {
          rmdirSync(threeJunction);
        } else {
          unlinkSync(threeJunction);
        }
      } catch {
        // Ignore if the junction/symlink was never created or already removed.
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Foundry 05 — Binary .gscnb Single-Fetch Boot (?bundle=1)', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);
    const assetRequests: string[] = [];
    const bundleResponses: Array<{ url: string; status: number }> = [];

    page.on('request', (req) => {
      const pathname = new URL(req.url()).pathname.toLowerCase();
      if (
        pathname.endsWith('.gscnb') ||
        pathname.endsWith('.gcol') ||
        pathname.endsWith('.glb') ||
        pathname.endsWith('.vat.json') ||
        pathname.endsWith('.ktx2') ||
        pathname.endsWith('.f16z') ||
        pathname.endsWith('.gscene.json')
      ) {
        assetRequests.push(pathname);
      }
    });
    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname.toLowerCase();
      if (pathname.endsWith('.gscnb')) {
        bundleResponses.push({ url: pathname, status: res.status() });
      }
    });

    await page.goto(
      `${SANDBOX_URL}/?bundle=1&probe=1&tour=1${isCiSoftware ? '&preset=mobile&forceWebGL=1' : ''}`,
    );
    await page.waitForFunction(
      () => {
        const w = window as unknown as SandboxTestWindow;
        return Boolean((w.__ENGINE__ && w.__GERRY_STATE_PROBE__) || w.__ENGINE_BOOT_ERROR__);
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
    ).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 60_000 : 30_000 },
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const gscnbReqs = assetRequests.filter((p) => p.endsWith('foundry-breach.gscnb'));
    const separateAssetReqs = assetRequests.filter((p) => !p.endsWith('.gscnb'));
    expect(gscnbReqs).toHaveLength(1);
    expect(separateAssetReqs).toEqual([]);
    expect(bundleResponses).toEqual([{ url: expect.stringContaining('foundry-breach.gscnb'), status: 200 }]);

    const mBundle = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(mBundle.hostMode).toBe('worker-sab');
    expect(mBundle.memoryGrowCount).toBe(0);
    expect(mBundle.totalEntities).toBeGreaterThanOrEqual(isCiSoftware ? 4_000 : 12_000);
    expect(mBundle.visibleInstances).toBeGreaterThan(0);

    const closedProbe = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__!.refresh!(),
    );
    expect(closedProbe.aiSnapshot.stats?.activeAgents).toBeGreaterThan(0);
    expect(closedProbe.navSnapshot.info?.width).toBe(64);
    expect(closedProbe.navSnapshot.info?.height).toBe(64);
    expect(closedProbe.uiState[3]).toBe(isCiSoftware ? 4096 : 12288);
    expect(closedProbe.uiState[4]).toBe(18);
    expect(closedProbe.uiState[5]).toBeGreaterThanOrEqual(0.8);
    expect(closedProbe.uiState[7]).toBe(0);

    const hud = page.locator('#ge-foundry-hud');
    await page.click('#ge-foundry-breach-btn');
    await expect(hud).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 30_000 : 8_000,
    });
    await expect
      .poll(
        async () => Number(await hud.getAttribute('data-occlusion')),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeLessThanOrEqual(15);

    const pngBundle = await page.screenshot({ type: 'png' });
    const statsBundle = await sampleCanvasLuma(page, pngBundle);
    expect(statsBundle.meanLuma).toBeGreaterThan(5);
    expect(statsBundle.nonBlackRatio).toBeGreaterThan(0.15);

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });

  test('Dim2 01 — Interactive 2D Tiled Showcase (?dim=2)', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const tracker = await attachErrorTracker(page);
    const wasmResponses: Array<{ path: string; status: number }> = [];

    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname;
      if (pathname.endsWith('.wasm')) {
        wasmResponses.push({ path: pathname, status: res.status() });
      }
    });

    await page.goto(
      `${SANDBOX_URL}/?dim=2&probe=1${isCiSoftware ? '&forceWebGL=1' : ''}`,
    );
    await page.waitForFunction(
      () => {
        const w = window as unknown as SandboxTestWindow;
        return Boolean((w.__ENGINE__ && w.__GERRY_STATE_PROBE__) || w.__ENGINE_BOOT_ERROR__);
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null),
    ).toBeNull();

    const sim2dWasm = wasmResponses.find((r) => /gerry_sim_2d_[^/]+\.wasm$/i.test(r.path));
    expect(sim2dWasm).toBeDefined();
    expect(sim2dWasm?.status).toBe(200);
    for (const r of wasmResponses) {
      expect(r.status).toBe(200);
    }

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 60_000 : 30_000 },
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const m0 = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(m0.hostMode).toBe('worker-sab');
    expect(m0.memoryGrowCount).toBe(0);
    expect(m0.visibleInstances).toBeGreaterThan(0);

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeGreaterThan(m0.frameIndex);

    const probe0 = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__!.refresh!(),
    );
    expect(probe0.aiSnapshot.stats?.activeAgents).toBeGreaterThan(0);
    expect(probe0.navSnapshot.info?.width).toBe(64);
    expect(probe0.navSnapshot.info?.height).toBe(40);
    expect(probe0.uiState[1]).toBe(0);
    expect(probe0.uiState[2]).toBeGreaterThanOrEqual(0.7);

    await expect(page.locator('#ge-sector2d-hud')).toBeVisible();
    await page.click('#ge-sector2d-breach-btn');
    await expect(page.locator('#ge-sector2d-stat-door')).toContainText('OPEN', {
      timeout: isCiSoftware ? 30_000 : 8_000,
    });
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()[2] ?? 1,
          ),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeLessThan(0.25);

    await page.click('#ge-sector2d-pulse-btn');
    await expect
      .poll(
        async () =>
          Math.round(
            await page.evaluate(
              () => (window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()[3] ?? 0,
            ),
          ),
        { timeout: isCiSoftware ? 30_000 : 10_000 },
      )
      .toBeGreaterThanOrEqual(1);
    await expect(page.locator('#ge-sector2d-stat-pulse')).toHaveText('1');

    const png2d = await page.screenshot({ type: 'png' });
    const stats2d = await sampleCanvasLuma(page, png2d);
    expect(stats2d.meanLuma).toBeGreaterThan(5);
    expect(stats2d.nonBlackRatio).toBeGreaterThan(0.1);

    // Verify Sector 2D flex stat separation, capability strip, default .gscnb, and navigation controls
    const hud2d = page.locator('#ge-sector2d-hud');
    await expect(hud2d.locator('.ge-foundry-cap-row')).toContainText(
      isCiSoftware ? 'WebGL2 UBO' : 'WebGPU Render',
    );
    await expect(hud2d.locator('.ge-foundry-cap-row')).toContainText('Rapier2D · Tiled .tmj');
    await expect(hud2d.locator('.ge-foundry-cap-row')).toContainText('.gscnb 1-Fetch');
    await expect(page.locator('#ge-sector2d-dim3-btn')).toHaveText('3D Foundry');
    await expect(page.locator('#ge-sector2d-bundle-btn')).toHaveText('Loader: .gscnb ✓');
    await expect(page.locator('#ge-sector2d-inspector-btn')).toHaveText('Inspector ▾');
    const inlineStyleCount2d = await hud2d.evaluate(
      (el) =>
        Array.from(el.querySelectorAll('[style]')).filter(
          (n) => !(n.tagName === 'INPUT' && n.getAttribute('style') === ''),
        ).length,
    );
    expect(inlineStyleCount2d).toBe(0);
    expect(probe0.uiState[8]).toBeGreaterThanOrEqual(1);
    expect(probe0.uiState[15]).toBeGreaterThan(0);

    const doorRowBoxes = await hud2d.locator('.ge-foundry-stat').first().evaluate((row) => {
      const label = row.querySelector('span')?.getBoundingClientRect();
      const value = row.querySelector('strong')?.getBoundingClientRect();
      return label && value
        ? {
            labelRight: label.right,
            valueLeft: value.left,
          }
        : null;
    });
    expect(doorRowBoxes).not.toBeNull();
    expect(doorRowBoxes!.valueLeft - doorRowBoxes!.labelRight).toBeGreaterThanOrEqual(8);

    // Zero-reload Inspector check in 2D
    await page.click('#ge-sector2d-inspector-btn');
    await expect(page.locator('#ge-sector2d-inspector-drawer')).toHaveAttribute('data-open', 'true');
    await page.click('#ge-inspector-nav-btn');
    await page.click('#ge-inspector-col-btn');
    await page.click('#ge-inspector-ai-btn');
    const secDebug = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_INSPECTOR__!.snapshot().debug,
    );
    expect(secDebug.navDebug).toBe(true);
    expect(secDebug.collisionDebug).toBe(true);
    expect(secDebug.debugDraw.enabled).toBe(true);
    expect(secDebug.debugDraw.categoryMask).toBe(0x7ff);
    await page.click('#ge-inspector-nav-btn');
    await page.click('#ge-inspector-col-btn');
    await page.click('#ge-inspector-ai-btn');
    await page.click('#ge-sector2d-inspector-btn');

    await assertCleanRuntime(page, tracker);

    // Verify 2D ?bundle=0 loose toggle -> .gscnb toggle -> back to 3D Foundry preserving all engine flags
    await page.goto(
      `${SANDBOX_URL}/?dim=2&preset=mobile&forceWebGL=1&forceModeB=1&noPost=1&forceSimd128=1`,
    );
    await page.waitForFunction(
      () => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__),
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(
        () => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null,
      ),
    ).toBeNull();

    await Promise.all([
      page.waitForURL((u) => u.searchParams.get('bundle') === '0'),
      page.click('#ge-sector2d-bundle-btn'),
    ]);
    await page.waitForFunction(
      () => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__),
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(
        () => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null,
      ),
    ).toBeNull();
    await expect(page.locator('#ge-sector2d-bundle-btn')).toHaveText('Use .gscnb (1-Fetch)');
    await expect(page.locator('#ge-sector2d-hud .ge-foundry-cap-row')).toContainText('.gscene/1');

    await Promise.all([
      page.waitForURL((u) => u.searchParams.get('bundle') === '1'),
      page.click('#ge-sector2d-bundle-btn'),
    ]);
    await page.waitForFunction(
      () => {
        const w = window as unknown as SandboxTestWindow;
        return Boolean((w.__ENGINE__ && w.__GERRY_INSPECTOR__) || w.__ENGINE_BOOT_ERROR__);
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(
        () => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null,
      ),
    ).toBeNull();
    await expect(page.locator('#ge-sector2d-bundle-btn')).toHaveText('Loader: .gscnb ✓');

    await Promise.all([
      page.waitForURL((u) => !u.searchParams.has('dim')),
      page.click('#ge-sector2d-dim3-btn'),
    ]);
    await page.waitForFunction(
      () => {
        const w = window as unknown as SandboxTestWindow;
        return Boolean((w.__ENGINE__ && w.__GERRY_INSPECTOR__) || w.__ENGINE_BOOT_ERROR__);
      },
      { timeout: 60_000 },
    );
    expect(
      await page.evaluate(
        () => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null,
      ),
    ).toBeNull();
    const back3dUrl = new URL(page.url());
    expect(back3dUrl.searchParams.get('bundle')).toBe('1');
    expect(back3dUrl.searchParams.get('preset')).toBe('mobile');
    expect(back3dUrl.searchParams.get('forceWebGL')).toBe('1');
    expect(back3dUrl.searchParams.get('forceModeB')).toBe('1');
    expect(back3dUrl.searchParams.get('noPost')).toBe('1');
    expect(back3dUrl.searchParams.get('forceSimd128')).toBe('1');
    await expect(page.locator('#ge-foundry-hud')).toBeVisible();
    await expect(page.locator('#ge-foundry-bundle-btn')).toHaveText('Loader: .gscnb ✓');

    await assertCleanRuntime(page, tracker);
    await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });
});
