import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import {
  GCOL_HEADER_BYTE_OFFSETS,
  GCOL_SECTION_ENTRY_BYTE_OFFSETS,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SHAPE_BYTE_OFFSETS,
  GCOL_SHAPE_BYTES,
  GCOL_SHAPE_FLAG_PHYS,
  GcolSectionTag,
  NAV_INFO_FLAG_TILED_CACHE,
  NAV_INFO_FLAG_UNREACHABLE_GOAL,
} from '@gerry-engine/abi';
import type { GameHandle } from '@gerry-engine/gameplay';
import type { EngineInspectorController, EngineStateProbe } from '@gerry-engine/runtime';
import { unpackRuntimeSceneBundle } from '../../../packages/runtime/src/scene-bundle';
import { expect, test, type Page } from '@playwright/test';
import { build as viteBuild } from 'vite';
import { createBasisEsmShimPlugin, gerryEngine } from '../../../packages/vite-plugin/src/index.mjs';
import { assertNoHudOverlap, assertRenderContract } from './helpers/agent-oracle';

interface SandboxTestWindow {
  __ENGINE__?: GameHandle;
  __ENGINE_BOOT_ERROR__?: string;
  __GERRY_STATE_PROBE__?: EngineStateProbe;
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SANDBOX_PORT = process.env.PLAYWRIGHT_SANDBOX_PORT || '4173';
const SANDBOX_URL = process.env.PLAYWRIGHT_SANDBOX_URL || `http://127.0.0.1:${SANDBOX_PORT}`;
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

function foundryPollOpts(
  isCiSoftware: boolean,
  hwTimeoutMs: number,
  ciTimeoutMs = Math.max(hwTimeoutMs * 2, 60_000),
): { timeout: number; intervals: number[] } {
  return {
    timeout: isCiSoftware ? ciTimeoutMs : hwTimeoutMs,
    intervals: isCiSoftware ? [400, 750, 1_000] : [50, 100, 150],
  };
}

interface ParsedGcolShapeBounds {
  readonly nameHash: number;
  readonly kind: number;
  readonly flags: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
}

function fnv1a32Str(str: string): number {
  const bytes = new TextEncoder().encode(str);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function parseGcolShapesFromGscnb(gscnbPath: string): Map<number, ParsedGcolShapeBounds> {
  const raw = readFileSync(gscnbPath);
  const unpacked = unpackRuntimeSceneBundle(raw);
  const gcol = unpacked.gcolBytes;
  if (!gcol || gcol.byteLength < 64) {
    throw new Error(`Missing or invalid GCOL payload inside ${gscnbPath}`);
  }
  const dv = new DataView(gcol.buffer, gcol.byteOffset, gcol.byteLength);
  const sectionCount = dv.getUint16(GCOL_HEADER_BYTE_OFFSETS.sectionCount, true);
  let shapOff = 0;
  let shapCount = 0;
  for (let i = 0; i < sectionCount; i++) {
    const entryBase = 64 + i * GCOL_SECTION_ENTRY_BYTES;
    const tag = dv.getUint32(entryBase + GCOL_SECTION_ENTRY_BYTE_OFFSETS.tag, true);
    if (tag === GcolSectionTag.Shap) {
      shapOff = dv.getUint32(entryBase + GCOL_SECTION_ENTRY_BYTE_OFFSETS.offset, true);
      shapCount = dv.getUint32(entryBase + GCOL_SECTION_ENTRY_BYTE_OFFSETS.count, true);
      break;
    }
  }
  const shapes = new Map<number, ParsedGcolShapeBounds>();
  for (let i = 0; i < shapCount; i++) {
    const base = shapOff + i * GCOL_SHAPE_BYTES;
    const nameHash = dv.getUint32(base + GCOL_SHAPE_BYTE_OFFSETS.nameHash, true);
    const kind = dv.getUint8(base + GCOL_SHAPE_BYTE_OFFSETS.kind);
    const flags = dv.getUint16(base + GCOL_SHAPE_BYTE_OFFSETS.flags, true);
    const aabbMin: readonly [number, number, number] = [
      dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMin, true),
      dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 4, true),
      dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 8, true),
    ];
    const aabbMax: readonly [number, number, number] = [
      dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMax, true),
      dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 4, true),
      dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 8, true),
    ];
    shapes.set(nameHash, { nameHash, kind, flags, aabbMin, aabbMax });
  }
  return shapes;
}

function aabbsOverlap3d(a: ParsedGcolShapeBounds, b: ParsedGcolShapeBounds, eps = 0.01): boolean {
  return (
    a.aabbMax[0] > b.aabbMin[0] + eps &&
    a.aabbMin[0] < b.aabbMax[0] - eps &&
    a.aabbMax[1] > b.aabbMin[1] + eps &&
    a.aabbMin[1] < b.aabbMax[1] - eps &&
    a.aabbMax[2] > b.aabbMin[2] + eps &&
    a.aabbMin[2] < b.aabbMax[2] - eps
  );
}

function isInsideFoundrySolidObstacle(x: number, z: number): boolean {
  if (x > -5.85 && x < 5.85 && z > -9.85 && z < 1.85) return true; // Dais_Center
  const pillarCoords: ReadonlyArray<readonly [number, number]> = [
    [-11.5, -15.0],
    [11.5, -15.0],
    [-11.5, -4.0],
    [11.5, -4.0],
    [-11.5, 8.0],
    [11.5, 8.0],
    [-25.5, 4.0],
    [25.5, 4.0],
  ];
  for (const [px, pz] of pillarCoords) {
    if (Math.abs(x - px) < 1.0 && Math.abs(z - pz) < 1.0) return true;
  }
  return false;
}

async function sampleLiveEntityPoses(
  page: Page,
  entityHandles: readonly number[],
): Promise<Array<{ entity: number; alive: boolean; x: number; y: number; z: number }>> {
  return page.evaluate(async (ids) => {
    const probe = (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__;
    if (!probe) throw new Error('Missing __GERRY_STATE_PROBE__');
    const recs = await probe.entityPoses(ids);
    return recs.map((r) => ({ entity: r.entity, alive: r.alive, x: r.x, y: r.y, z: r.z }));
  }, entityHandles);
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
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

test.describe('The Foundry Breach Showcase (apps/sandbox)', () => {
  test('Foundry 01 — Showcase Boot, .gscnb 1-Fetch, Audio Unlock/Radar, Zero-Reload Inspector, Occlusion & FPS Control', async ({
    page,
    context,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 540_000 : 180_000);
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

    await assertRenderContract(page);
    await assertNoHudOverlap(page, [
      '#ge-foundry-hud',
      '.ge-sound-radar',
      '.ge-caption-box[data-visible="true"]',
    ]);

    // Before first user gesture: Audio Unlock pill & SoundRadar auto-visible; zero inline styles; <10% HUD area
    const hud = page.locator('#ge-foundry-hud');
    await expect(hud).toBeVisible();
    await expect(hud).toHaveAttribute('data-tour', 'true');
    await expect(hud).toMatchAriaSnapshot(`
      - region "The Foundry Breach Showcase Controls":
        - heading "THE FOUNDRY BREACH" [level=1]
        - button /Audio/
        - button /CC/
        - button /Breach \\[E\\]/
        - button "Shockwave [Space]"
        - button "Pause [Esc]"
        - button "Credits"
        - button /Tour \\[Q\\]|Free FPS \\[Q\\]/
        - button "1 Arrival"
        - button "2 Audio"
        - button "3 AI/Phys"
        - button "4 Render"
        - button "Angle [F]"
        - button "2D Tiled"
        - button /Loader.*\\.gscnb/
        - button /Inspector/
    `);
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
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
      )
      .toBeGreaterThanOrEqual(80);

    // Open Vault Door breach: first-gesture resumes audio, occlusion drops <= 0.15, and Nav island connects
    await page.click('#ge-foundry-breach-btn');
    await expect(audioPill).toHaveAttribute('data-unlocked', 'true');
    await expect(hud).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 60_000 : 8_000,
    });
    await expect
      .poll(
        async () => Number(await hud.getAttribute('data-occlusion')),
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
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
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
      )
      .toBeGreaterThan(beforePulseCount);

    // Wait a few frames so door slide & shockwave debris settle into frame
    const frameAtReveal = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        foundryPollOpts(isCiSoftware, 15_000, 60_000),
      )
      .toBeGreaterThanOrEqual(frameAtReveal + (isCiSoftware ? 3 : 18));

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
    await expect(inspDrawer).toMatchAriaSnapshot(`
      - tablist "Inspector Categories":
        - tab "Render & Bundle" [selected=true]
        - tab "AI & Nav"
        - tab "Audio & Hash"
    `);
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
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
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
    await expect(page.locator('#ge-inspector-nav-slots')).toContainText('4/4 Slots');
    await expect(page.locator('#ge-inspector-nav-slots')).toContainText('NavTileCache: ON');
    await expect(page.locator('#ge-inspector-ai-meta')).toContainText('AI:');
    await expect(page.locator('#ge-inspector-ai-dist')).toBeVisible();
    await expect(page.locator('#ge-inspector-tokens-slider')).toBeVisible();
    await expect(page.locator('#ge-inspector-tokens-slider')).toBeEnabled();
    await expect(page.locator('#ge-inspector-flight-feed')).toBeVisible();

    // Switch live Nav flow slot debug selector (`S1` -> `Off`) cleanly without reload
    await page.click('#ge-inspector-navslot-1');
    const slot1Dbg = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_INSPECTOR__!.snapshot().debug.navDebug,
    );
    expect(typeof slot1Dbg === 'object' && slot1Dbg.slot === 1 && slot1Dbg.enabled === true).toBe(true);
    await page.click('#ge-inspector-navlayer-off');

    // Drag/set attack token slider to 6 (non-legacy preset, zero-reload) and verify UI + live uiState update
    await page.locator('#ge-inspector-tokens-slider').fill('6');
    await expect(page.locator('#ge-inspector-tokens-val')).toHaveText('6/8');
    await expect
      .poll(
        async () =>
          Math.round(
            await page.evaluate(
              () => (window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()[10] ?? 0,
            ),
          ),
        foundryPollOpts(isCiSoftware, 8_000, 60_000),
      )
      .toBe(6);
    const aiAfterRpc3d = await page.evaluate(
      () => (window as unknown as SandboxTestWindow).__ENGINE__!.requestAiSnapshot(),
    );
    expect(aiAfterRpc3d.info?.budget.attackTokens).toBe(6);
    expect(page.url()).toBe(urlBeforeInspector);

    // Fire raycast laser from Render tab so noise + tactical reactions enrich AI diversity
    await page.click('#ge-inspector-tab-render');
    await page.click('#ge-inspector-ray-btn');
    await page.click('#ge-inspector-tab-ai');

    // Verify Foundry GCOL cooked bundle integrity + live 3D spawn bounds & AI diversity
    const gcolShapes = parseGcolShapesFromGscnb(
      resolve(REPO_ROOT, 'apps/sandbox/public/assets/foundry-breach.gscnb'),
    );
    const daisStepShape = gcolShapes.get(fnv1a32Str('COL_BOX_Dais_Step_S'));
    const teleporterShape = gcolShapes.get(fnv1a32Str('COL_HULL_Teleporter_Pad'));
    const pillar6Shape = gcolShapes.get(fnv1a32Str('COL_BOX_Pillar_6'));
    const pillar7Shape = gcolShapes.get(fnv1a32Str('COL_BOX_Pillar_7'));
    const ramp0Shape = gcolShapes.get(fnv1a32Str('COL_HULL_Catwalk_Ramp_0'));
    const ramp1Shape = gcolShapes.get(fnv1a32Str('COL_HULL_Catwalk_Ramp_1'));
    expect(daisStepShape).toBeDefined();
    expect((daisStepShape!.flags & GCOL_SHAPE_FLAG_PHYS) !== 0).toBe(true);
    expect(daisStepShape!.aabbMax[1]).toBeLessThanOrEqual(0.35);
    expect(teleporterShape).toBeDefined();
    expect((teleporterShape!.flags & GCOL_SHAPE_FLAG_PHYS) !== 0).toBe(true);
    expect(teleporterShape!.aabbMax[1]).toBeGreaterThanOrEqual(2.0);
    expect(pillar6Shape).toBeDefined();
    expect(pillar7Shape).toBeDefined();
    expect(ramp0Shape).toBeDefined();
    expect(ramp1Shape).toBeDefined();
    expect(aabbsOverlap3d(pillar6Shape!, ramp0Shape!)).toBe(false);
    expect(aabbsOverlap3d(pillar6Shape!, ramp1Shape!)).toBe(false);
    expect(aabbsOverlap3d(pillar7Shape!, ramp0Shape!)).toBe(false);
    expect(aabbsOverlap3d(pillar7Shape!, ramp1Shape!)).toBe(false);
    expect(Math.min(Math.abs(pillar6Shape!.aabbMin[0]), Math.abs(pillar6Shape!.aabbMax[0]))).toBeGreaterThanOrEqual(23.5);
    expect(Math.min(Math.abs(pillar7Shape!.aabbMin[0]), Math.abs(pillar7Shape!.aabbMax[0]))).toBeGreaterThanOrEqual(23.5);

    // Wait a few frames so AI scheduler populates multi-state flight records & nav slots
    const aiCheckStartFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        foundryPollOpts(isCiSoftware, 12_000, 75_000),
      )
      .toBeGreaterThanOrEqual(aiCheckStartFrame + (isCiSoftware ? 3 : 24));

    const aiCheckProbe = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__!.refresh!(),
    );
    const navFlags = aiCheckProbe.navSnapshot.info?.flags ?? 0;
    expect((aiCheckProbe.navSnapshot.info?.slotsLive ?? 0) & 0x0f).toBe(0x0f);
    expect((navFlags & NAV_INFO_FLAG_TILED_CACHE) !== 0).toBe(true);
    expect((navFlags & NAV_INFO_FLAG_UNREACHABLE_GOAL) === 0).toBe(true);
    expect(aiCheckProbe.uiState[28]).toBe(5);
    expect(aiCheckProbe.uiState[27]).toBeGreaterThan(0);
    const foundryStateMask = Math.round(aiCheckProbe.uiState[25] ?? 0);
    let foundryMaskBits = 0;
    for (let b = 0; b < 10; b++) {
      if ((foundryStateMask & (1 << b)) !== 0) foundryMaskBits += 1;
    }
    expect(foundryMaskBits).toBeGreaterThanOrEqual(3);

    const fRecs3d = aiCheckProbe.aiSnapshot.flightRecords;
    expect(fRecs3d.length).toBeGreaterThan(0);
    const distinctStates3d = new Set<number>();
    const distinctBrains3d = new Set<number>();
    for (const r of fRecs3d) {
      distinctStates3d.add(r.toState);
      distinctBrains3d.add(r.brainKind);
      if (r.pos[1] >= 4.5 && r.pos[2] < -15.0) {
        expect(Math.abs(Math.abs(r.pos[0]) - 13.5)).toBeLessThan(1.75);
        expect(Math.abs(r.pos[2] + 20.0)).toBeLessThan(2.0);
      }
    }
    expect(distinctStates3d.size).toBeGreaterThanOrEqual(3);
    expect(distinctBrains3d.size).toBeGreaterThanOrEqual(2);

    // Sample live drone poses across the swarm: 0 outside perimeter / inside solids, non-collapsed spread
    const sampleDroneHandles: number[] = [];
    for (let idx = 24; idx < 3950; idx += 25) {
      sampleDroneHandles.push(((1 << 16) | idx) >>> 0);
    }
    const dronePoses = await sampleLiveEntityPoses(page, sampleDroneHandles);
    const aliveFloorDrones = dronePoses.filter((p) => p.alive && p.y < 2.5);
    expect(aliveFloorDrones.length).toBeGreaterThan(80);
    let minX3d = Number.POSITIVE_INFINITY;
    let maxX3d = Number.NEGATIVE_INFINITY;
    let minZ3d = Number.POSITIVE_INFINITY;
    let maxZ3d = Number.NEGATIVE_INFINITY;
    const quantizedCells3d = new Set<string>();
    for (const p of aliveFloorDrones) {
      expect(p.z).toBeGreaterThanOrEqual(-30.5);
      expect(p.z).toBeLessThanOrEqual(34.5);
      expect(Math.abs(p.x)).toBeLessThanOrEqual(30.5);
      expect(isInsideFoundrySolidObstacle(p.x, p.z)).toBe(false);
      if (p.x < minX3d) minX3d = p.x;
      if (p.x > maxX3d) maxX3d = p.x;
      if (p.z < minZ3d) minZ3d = p.z;
      if (p.z > maxZ3d) maxZ3d = p.z;
      quantizedCells3d.add(`${Math.round(p.x)}:${Math.round(p.z)}`);
    }
    expect(maxX3d - minX3d).toBeGreaterThan(15.0);
    expect(maxZ3d - minZ3d).toBeGreaterThan(15.0);
    expect(quantizedCells3d.size).toBeGreaterThanOrEqual(25);

    await page.click('#ge-inspector-tab-audio');
    await expect(inspDrawer).toHaveAttribute('data-tab', 'audio');
    await expect(page.locator('#ge-inspector-hash-val')).toContainText('0x');

    await page.click('#ge-foundry-inspector-btn');
    await expect(inspDrawer).toHaveAttribute('data-open', 'false');
    await expect(inspDrawer).toBeHidden();

    // Switch to Free FPS mode & verify WASD displacement + Dais climb & Teleporter_Pad solid collision
    if (!isCiSoftware) {
      await page.click('#ge-foundry-stop-2');
      await page.waitForTimeout(80);
    }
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

    if (!isCiSoftware) {
      await page.keyboard.down('ShiftLeft');
      await page.keyboard.down('KeyW');
      try {
        await expect
          .poll(
            async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).cameraPosition[2],
            { timeout: 10_000 },
          )
          .toBeLessThanOrEqual(1.85);
        const daisMetrics = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
        const daisUi = await page.evaluate(() =>
          Array.from((window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()),
        );
        expect(daisMetrics.cameraPosition[1]).toBeGreaterThanOrEqual(1.92);
        expect(daisUi[18]).toBe(1);
        await page.waitForTimeout(550);
        const teleporterStop = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
        expect(teleporterStop.cameraPosition[2]).toBeGreaterThan(-0.35);
      } finally {
        await page.keyboard.up('KeyW');
        await page.keyboard.up('ShiftLeft');
      }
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
    const dim2NavUrl = new URL(page.url());
    expect(dim2NavUrl.searchParams.get('probe')).toBe('1');

    let targetPage = page;
    let targetTracker = tracker;
    if (!isCiSoftware) {
      // Chromium headless D3D11 WebGPU can return an invalid swapchain texture on direct
      // same-tab OffscreenCanvas 3D -> 2D handoff; finish Sector 2D in a clean tab.
      await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
      await page.close();
      targetPage = await context.newPage();
      targetTracker = await attachErrorTracker(targetPage);
      await targetPage.goto(dim2NavUrl.href);
    }

    await targetPage.waitForFunction(
      () => {
        const w = window as unknown as SandboxTestWindow;
        return Boolean((w.__ENGINE__ && w.__GERRY_INSPECTOR__) || w.__ENGINE_BOOT_ERROR__);
      },
      { timeout: 60_000 },
    );
    expect(
      await targetPage.evaluate(
        () => (window as unknown as SandboxTestWindow).__ENGINE_BOOT_ERROR__ ?? null,
      ),
    ).toBeNull();
    await expect(targetPage.locator('#ge-sector2d-hud')).toBeVisible();

    await assertCleanRuntime(targetPage, targetTracker);
    await targetPage.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
  });

  test('Foundry 02 — WebGL 2 Fallback, Mode B Fallback (?forceModeB=1 & Non-Isolated) & Mode A/B Parity', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 360_000 : 120_000);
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
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
      )
      .toBeGreaterThanOrEqual(80);
    const modeAClosedUi = await page.evaluate(() => Array.from((window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()));

    await page.click('#ge-foundry-breach-btn');
    await expect(page.locator('#ge-foundry-hud')).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 60_000 : 8_000,
    });
    await page.click('#ge-foundry-nextcam-btn');
    await expect
      .poll(
        async () => Number(await page.locator('#ge-foundry-hud').getAttribute('data-occlusion')),
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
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
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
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
    const localManifestPath = join(tmpRoot, 'local-release-manifest.json');
    let previewServer: { url: string; close: () => Promise<void> } | null = null;

    try {
      const baseManifest = JSON.parse(
        readFileSync(resolve(REPO_ROOT, 'packages/create-gerry-game/release-manifest.json'), 'utf8'),
      ) as {
        files: Array<{ role: string; name: string; sha256: string; bytes: number; optional?: boolean }>;
      };
      for (const entry of baseManifest.files) {
        const candidatePath = join(wasmDir, entry.name);
        if (existsSync(candidatePath)) {
          const buf = readFileSync(candidatePath);
          entry.sha256 = createHash('sha256').update(buf).digest('hex');
          entry.bytes = buf.byteLength;
        }
      }
      writeFileSync(localManifestPath, JSON.stringify(baseManifest, null, 2));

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
          '--manifest',
          localManifestPath,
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
              '@gerry-engine/ui-layer/loading-curtain': resolve(REPO_ROOT, 'packages/ui-layer/src/loading-curtain.ts'),
              '@gerry-engine/ui-layer/error-banner': resolve(REPO_ROOT, 'packages/ui-layer/src/error-banner.ts'),
              '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/src/index.ts'),
              '@gerry-engine/renderer-webgpu/look': resolve(
                REPO_ROOT,
                'packages/renderer-webgpu/src/look.ts',
              ),
              '@gerry-engine/renderer-webgpu': resolve(
                REPO_ROOT,
                'packages/renderer-webgpu/src/index.ts',
              ),
              '@gerry-engine/audio-host/host': resolve(
                REPO_ROOT,
                'packages/audio-host/src/host.ts',
              ),
              '@gerry-engine/audio-host/worklet-entry': resolve(
                REPO_ROOT,
                'packages/audio-host/src/worklet-entry.ts',
              ),
              '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
              '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
              '@gerry-engine/runtime/bootstrap': resolve(REPO_ROOT, 'packages/runtime/src/bootstrap.ts'),
              '@gerry-engine/runtime/inspector': resolve(REPO_ROOT, 'packages/runtime/src/inspector.ts'),
              '@gerry-engine/runtime/look': resolve(REPO_ROOT, 'packages/runtime/src/look.ts'),
              '@gerry-engine/runtime/bugreport': resolve(REPO_ROOT, 'packages/runtime/src/bugreport.ts'),
              '@gerry-engine/runtime/errors': resolve(REPO_ROOT, 'packages/runtime/src/errors.ts'),
              '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
              '@gerry-engine/gameplay/headless': resolve(REPO_ROOT, 'packages/gameplay/src/headless.ts'),
              '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/src/worker.ts'),
              '@gerry-engine/gameplay/scene': resolve(REPO_ROOT, 'packages/gameplay/src/scene.ts'),
              '@gerry-engine/gameplay/unstable': resolve(REPO_ROOT, 'packages/gameplay/src/unstable.ts'),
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
              '@gerry-engine/ui-layer/loading-curtain': resolve(REPO_ROOT, 'packages/ui-layer/dist/loading-curtain.js'),
              '@gerry-engine/ui-layer/error-banner': resolve(REPO_ROOT, 'packages/ui-layer/dist/error-banner.js'),
              '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/dist/index.js'),
              '@gerry-engine/renderer-webgpu/look': resolve(
                REPO_ROOT,
                'packages/renderer-webgpu/dist/look.js',
              ),
              '@gerry-engine/renderer-webgpu': resolve(
                REPO_ROOT,
                'packages/renderer-webgpu/dist/index.js',
              ),
              '@gerry-engine/audio-host/host': resolve(
                REPO_ROOT,
                'packages/audio-host/dist/host.js',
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
              '@gerry-engine/runtime/look': resolve(REPO_ROOT, 'packages/runtime/dist/look.js'),
              '@gerry-engine/runtime/bugreport': resolve(REPO_ROOT, 'packages/runtime/dist/bugreport.js'),
              '@gerry-engine/runtime/errors': resolve(REPO_ROOT, 'packages/runtime/dist/errors.js'),
              '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/dist/index.js'),
              '@gerry-engine/gameplay/headless': resolve(REPO_ROOT, 'packages/gameplay/dist/headless.js'),
              '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/dist/worker.js'),
              '@gerry-engine/gameplay/scene': resolve(REPO_ROOT, 'packages/gameplay/dist/scene.js'),
              '@gerry-engine/gameplay/unstable': resolve(REPO_ROOT, 'packages/gameplay/dist/unstable.js'),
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
      type DoctorCheckEntry = {
        readonly name: string;
        readonly status: string;
        readonly data?: { readonly totalEntryBytes?: number; readonly violations?: ReadonlyArray<string> };
      };
      type DoctorReport = {
        readonly checks?: ReadonlyArray<DoctorCheckEntry>;
        readonly summary?: {
          readonly checks?: ReadonlyArray<DoctorCheckEntry>;
        } | null;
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
        const checks = doctorReport.summary?.checks ?? doctorReport.checks ?? [];
        const entrySizeCheck = checks.find((c) => c.name === 'bundle-entry-size');
        const noThreeCheck = checks.find((c) => c.name === 'bundle-no-three');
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

      // Verify Mode A READY.manifestMeta custom keybind ('toss' -> 'KeyG') works out-of-the-box
      const beforeToss = await page.evaluate(
        () => (window as unknown as SandboxTestWindow).__ENGINE__!.requestMetrics(),
      );
      expect(beforeToss.hostMode).toBe('worker-sab');
      await page.keyboard.press('KeyG');
      await expect
        .poll(
          async () =>
            (
              await page.evaluate(
                () => (window as unknown as SandboxTestWindow).__ENGINE__!.requestMetrics(),
              )
            ).totalEntities,
          foundryPollOpts(isCiSoftware, 8_000, 30_000),
        )
        .toBeGreaterThan(beforeToss.totalEntities);

      await assertCleanRuntime(page, tracker);
    } finally {
      await page.goto('about:blank').catch(() => {});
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
    test.setTimeout(isCiSoftware ? 300_000 : 120_000);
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

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
      )
      .toBeGreaterThanOrEqual(mBundle.frameIndex + (isCiSoftware ? 3 : 2));

    const hud = page.locator('#ge-foundry-hud');
    await page.click('#ge-foundry-breach-btn');
    await expect(hud).toHaveAttribute('data-door', 'open', {
      timeout: isCiSoftware ? 60_000 : 8_000,
    });
    await expect
      .poll(
        async () => Number(await hud.getAttribute('data-occlusion')),
        foundryPollOpts(isCiSoftware, 10_000, 60_000),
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
    test.setTimeout(isCiSoftware ? 360_000 : 180_000);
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
    await assertRenderContract(page);
    await assertNoHudOverlap(page, [
      '#ge-sector2d-hud',
      '.ge-sound-radar',
      '.ge-caption-box[data-visible="true"]',
    ]);
    await expect(hud2d).toMatchAriaSnapshot(`
      - region "Sector 2D Showcase Controls":
        - heading "SECTOR 2D — TILED BREACH" [level=1]
        - button /Audio/
        - button /CC/
        - button /Vault Gate \\[E\\]/
        - button "Shockwave [Space]"
        - button "Pause [Esc]"
        - button "3D Foundry"
        - button /Loader.*\\.gscnb/
        - button /Inspector/
    `);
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

    // Zero-reload Inspector check in 2D + Laser Fix, Token Slider, NavTileCache & Opposing Faction Diversity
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

    // Verify Sector 2D Raycast Laser Fix (no turretBarrel toi=0 self-hit -> rayHitDistM > 0.5m)
    await page.click('#ge-inspector-ray-btn');
    await expect
      .poll(
        async () =>
          await page.evaluate(
            () => (window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()[9] ?? 0,
          ),
        { timeout: isCiSoftware ? 30_000 : 8_000 },
      )
      .toBeGreaterThan(0.5);

    // Verify AI & Nav tab in 2D: NavTileCache, tokenSlider live update (`6/8`), AI distribution & flight feed
    await page.click('#ge-inspector-tab-ai');
    await expect(page.locator('#ge-inspector-nav-slots')).toContainText('3/4 Slots');
    await expect(page.locator('#ge-inspector-nav-slots')).toContainText('NavTileCache: ON');
    await expect(page.locator('#ge-inspector-ai-dist')).toBeVisible();
    await expect(page.locator('#ge-inspector-tokens-slider')).toBeEnabled();
    await page.locator('#ge-inspector-tokens-slider').fill('6');
    await expect(page.locator('#ge-inspector-tokens-val')).toHaveText('6/8');
    await expect
      .poll(
        async () =>
          Math.round(
            await page.evaluate(
              () => (window as unknown as SandboxTestWindow).__ENGINE__!.readUiState()[8] ?? 0,
            ),
          ),
        { timeout: isCiSoftware ? 30_000 : 8_000 },
      )
      .toBe(6);
    const aiAfterRpc2d = await page.evaluate(
      () => (window as unknown as SandboxTestWindow).__ENGINE__!.requestAiSnapshot(),
    );
    expect(aiAfterRpc2d.info?.budget.attackTokens).toBe(6);

    // Verify Sector 2D AI decision diversity, opposing-faction navigation & Rapier2D pose sync
    const secStartFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        foundryPollOpts(isCiSoftware, 12_000, 60_000),
      )
      .toBeGreaterThanOrEqual(secStartFrame + (isCiSoftware ? 3 : 20));

    const secProbe1 = await page.evaluate(() =>
      (window as unknown as SandboxTestWindow).__GERRY_STATE_PROBE__!.refresh!(),
    );
    const secNavInfo = secProbe1.navSnapshot.info;
    expect((secNavInfo?.slotsLive ?? 0) & 0x07).toBe(0x07);
    expect(((secNavInfo?.flags ?? 0) & NAV_INFO_FLAG_TILED_CACHE) !== 0).toBe(true);
    expect(((secNavInfo?.flags ?? 0) & NAV_INFO_FLAG_UNREACHABLE_GOAL) === 0).toBe(true);
    expect(secProbe1.uiState[18]).toBeGreaterThan(0);
    expect(secProbe1.uiState[19]).toBe(5);

    const secRecs = secProbe1.aiSnapshot.flightRecords;
    expect(secRecs.length).toBeGreaterThan(0);
    const secStates = new Set<number>();
    const secBrains = new Set<number>();
    const secAgentHandles = new Set<number>();
    for (const r of secRecs) {
      secStates.add(r.toState);
      secBrains.add(r.brainKind);
      secAgentHandles.add(((1 << 16) | (r.entity & 0xffff)) >>> 0);
    }
    expect(secStates.size).toBeGreaterThanOrEqual(2);
    expect(secBrains.size).toBeGreaterThanOrEqual(2);

    const secHandleList = Array.from(secAgentHandles);
    const secPoses0 = await sampleLiveEntityPoses(page, secHandleList);
    const secMoveFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        foundryPollOpts(isCiSoftware, 12_000, 60_000),
      )
      .toBeGreaterThanOrEqual(secMoveFrame + (isCiSoftware ? 3 : 18));
    const secPoses1 = await sampleLiveEntityPoses(page, secHandleList);

    const alive2d = secPoses1.filter((p) => p.alive);
    expect(alive2d.length).toBeGreaterThanOrEqual(4);
    let minX2d = Number.POSITIVE_INFINITY;
    let maxX2d = Number.NEGATIVE_INFINITY;
    let minY2d = Number.POSITIVE_INFINITY;
    let maxY2d = Number.NEGATIVE_INFINITY;
    let maxMove2d = 0;
    for (let i = 0; i < secPoses1.length; i++) {
      const p1 = secPoses1[i]!;
      const p0 = secPoses0[i]!;
      if (!p1.alive) continue;
      expect(p1.x).toBeGreaterThanOrEqual(0.5);
      expect(p1.x).toBeLessThanOrEqual(31.5);
      expect(p1.y).toBeGreaterThanOrEqual(-19.5);
      expect(p1.y).toBeLessThanOrEqual(-0.5);
      if (p1.x < minX2d) minX2d = p1.x;
      if (p1.x > maxX2d) maxX2d = p1.x;
      if (p1.y < minY2d) minY2d = p1.y;
      if (p1.y > maxY2d) maxY2d = p1.y;
      if (p0.alive) {
        const d = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        if (d > maxMove2d) maxMove2d = d;
      }
    }
    expect(maxX2d - minX2d).toBeGreaterThan(6.0);
    expect(maxY2d - minY2d).toBeGreaterThan(3.0);
    expect(maxMove2d).toBeGreaterThan(0.2);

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
