import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';

const SANDBOX_PORT = process.env.PLAYWRIGHT_SANDBOX_PORT || '4173';
const HARNESS_PORT = process.env.PLAYWRIGHT_HARNESS_PORT || '4174';
const SANDBOX_URL = process.env.PLAYWRIGHT_SANDBOX_URL || `http://127.0.0.1:${SANDBOX_PORT}`;
const BENCH_URL = process.env.PLAYWRIGHT_BENCH_URL || `http://127.0.0.1:${HARNESS_PORT}`;
const BENCH_SCREENSHOT_DIR = resolve(import.meta.dirname, '../../../test-results/e2e-screenshots');

const USE_PREVIEW_SERVER = Boolean(process.env.CI || process.env.PLAYWRIGHT_USE_PREVIEW === '1');
const BENCH_HARNESS_SERVER_AVAILABLE =
  !USE_PREVIEW_SERVER ||
  existsSync(resolve(import.meta.dirname, '../../../apps/bench-harness/dist/index.html'));

/**
 * Polling helper that keeps tight intervals on hardware GPUs while avoiding
 * flooding slow 2-core SwiftShader software workers with high-frequency metrics IPC.
 */
function framePollOpts(
  isCiSoftware: boolean,
  hwTimeoutMs: number,
  ciTimeoutMs = Math.max(hwTimeoutMs * 2, 60_000),
): { timeout: number; intervals: number[] } {
  return {
    timeout: isCiSoftware ? ciTimeoutMs : hwTimeoutMs,
    intervals: isCiSoftware ? [400, 750, 1_000] : [50, 100, 150],
  };
}

/** Synthesizes a minimal 176-byte spec-compliant 4x4 Basis UASTC KTX2 container (verified with basis_transcoder.wasm). */
function buildMinimalValidUastcKtx2(): Buffer {
  const buf = Buffer.alloc(176);
  const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < magic.length; i++) buf[i] = magic[i]!;

  // 80-byte KTX2 header: vkFormat=0 (Basis Universal), typeSize=1, 4x4, faceCount=1, levelCount=1
  buf.writeUInt32LE(0, 12);
  buf.writeUInt32LE(1, 16);
  buf.writeUInt32LE(4, 20);
  buf.writeUInt32LE(4, 24);
  buf.writeUInt32LE(0, 28);
  buf.writeUInt32LE(0, 32);
  buf.writeUInt32LE(1, 36);
  buf.writeUInt32LE(1, 40);
  buf.writeUInt32LE(0, 44); // supercompressionScheme = NONE
  buf.writeUInt32LE(104, 48); // dfdByteOffset
  buf.writeUInt32LE(44, 52); // dfdByteLength

  // 24-byte level-0 index at offset 80 -> 16-byte UASTC block at offset 160
  buf.writeBigUInt64LE(160n, 80);
  buf.writeBigUInt64LE(16n, 88);
  buf.writeBigUInt64LE(16n, 96);

  // 44-byte Khronos DFD for UASTC (colorModel=0xa6, BT709, sRGB, 4x4 block, 16 bytesPlane0)
  buf.writeUInt32LE(44, 104); // dfdTotalSize
  buf.writeUInt16LE(0, 108); // vendorId
  buf.writeUInt16LE(0, 110); // descriptorType = BASICFORMAT
  buf.writeUInt16LE(2, 112); // versionNumber
  buf.writeUInt16LE(40, 114); // descriptorBlockSize
  buf[116] = 0xa6; // KHR_DF_MODEL_UASTC
  buf[117] = 1; // KHR_DF_PRIMARIES_BT709
  buf[118] = 2; // KHR_DF_TRANSFER_SRGB
  buf[119] = 0; // flags
  buf[120] = 3; // texelBlockDimension0 = 4-1
  buf[121] = 3; // texelBlockDimension1 = 4-1
  buf[122] = 0;
  buf[123] = 0;
  buf[124] = 16; // bytesPlane0
  // Single 128-bit UASTC sample descriptor at offset 132
  buf.writeUInt16LE(0, 132); // bitOffset
  buf[134] = 127; // bitLength (128 - 1)
  buf[135] = 0; // channelType = RGB
  buf.writeUInt32LE(0, 140); // lower
  buf.writeUInt32LE(0xffffffff, 144); // upper

  // 16-byte UASTC Mode 8 solid-color block (r=96, g=240, b=208, a=255)
  const r = 96;
  const g = 240;
  const b = 208;
  const a = 255;
  buf[160] = 8 | ((r & 7) << 5);
  buf[161] = (r >> 3) | ((g & 7) << 5);
  buf[162] = (g >> 3) | ((b & 7) << 5);
  buf[163] = (b >> 3) | ((a & 7) << 5);
  buf[164] = a >> 3;
  return buf;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let k = 0; k < 8; k++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function buildMinimal2x2RgbaPng(): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rawScanlines = Buffer.from([
    0, 255, 64, 32, 255, 32, 255, 128, 255,
    0, 32, 128, 255, 255, 255, 224, 64, 255,
  ]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(rawScanlines)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Synthesizes a valid glTF 2.0 binary (.glb) containing 1 textured triangle + embedded 2x2 RGBA PNG bufferView. */
function buildMinimalEmbeddedPngGlb(): Buffer {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const png = buildMinimal2x2RgbaPng();
  const binRaw = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(uv.buffer), png]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = binPad > 0 ? Buffer.concat([binRaw, Buffer.alloc(binPad)]) : binRaw;

  const jsonObj = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
        },
      },
    ],
    textures: [{ source: 0 }],
    images: [{ bufferView: 2, mimeType: 'image/png' }],
    buffers: [{ byteLength: binRaw.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 24, target: 34962 },
      { buffer: 0, byteOffset: 60, byteLength: png.length },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
    ],
  };

  let jsonBuf = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad > 0) {
    jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  }

  const totalLen = 12 + 8 + jsonBuf.length + 8 + binChunk.length;
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(0x46546c67, 0); // "glTF"
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16); // "JSON"
  jsonBuf.copy(out, 20);
  const binOff = 20 + jsonBuf.length;
  out.writeUInt32LE(binChunk.length, binOff);
  out.writeUInt32LE(0x004e4942, binOff + 4); // "BIN\0"
  binChunk.copy(out, binOff + 8);
  return out;
}

// Top-left ZeroGcTelemetryHud bounds (12..396 x 12..108, padded by 8 px).
const HUD_EXCLUSION_RECT = { x: 0, y: 0, width: 404, height: 116 } as const;
const HUD_PANEL_RECT = { x: 12, y: 12, width: 384, height: 96 } as const;

interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface AnalyzeScreenshotOptions {
  readonly excludeRect?: PixelRect;
  readonly includeRect?: PixelRect;
}

interface DecodedImageStats {
  width: number;
  height: number;
  analyzedPixels: number;
  meanLuma: number;
  medianLuma: number;
  nonBlackRatio: number;
  uniqueBucketColors: number;
  diffPixelsVsPrev: number;
}

async function attachErrorCollectors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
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
  return errors;
}

async function expectZeroErrorsAndCspViolations(page: Page, errors: string[]): Promise<void> {
  const cspViolations = await page.evaluate(
    () =>
      (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ ?? [],
  );
  const runtimeErrors = await page.evaluate(
    () =>
      (window as unknown as { __ENGINE_RUNTIME_ERRORS__?: string[] }).__ENGINE_RUNTIME_ERRORS__ ??
      [],
  );
  expect(cspViolations).toEqual([]);
  expect(runtimeErrors).toEqual([]);
  expect(errors).toEqual([]);
}

async function analyzePngScreenshotsInBrowser(
  page: Page,
  pngCurrent: Buffer,
  pngPrevious?: Buffer,
  options?: AnalyzeScreenshotOptions,
): Promise<DecodedImageStats> {
  const b64Curr = pngCurrent.toString('base64');
  const b64Prev = pngPrevious ? pngPrevious.toString('base64') : null;

  return page.evaluate(
    async ({ curr, prev, opts }) => {
      // Decode PNG strictly in-memory via `atob` + `Blob` (zero `fetch('data:...')` so strict `connect-src 'self'` CSP passes!).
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
      const inc = opts?.includeRect;
      const exc = opts?.excludeRect;

      const minX = inc ? Math.max(0, Math.floor(inc.x)) : 0;
      const maxX = inc ? Math.min(w, Math.ceil(inc.x + inc.width)) : w;
      const minY = inc ? Math.max(0, Math.floor(inc.y)) : 0;
      const maxY = inc ? Math.min(h, Math.ceil(inc.y + inc.height)) : h;

      let analyzedPixels = 0;
      let lumaSum = 0;
      const lumaHist = new Uint32Array(256);
      let nonBlack = 0;
      let diffPixels = 0;
      const colorBuckets = new Set<number>();

      for (let y = minY; y < maxY; y++) {
        const rowOffset = y * w;
        for (let x = minX; x < maxX; x++) {
          if (
            exc &&
            x >= exc.x &&
            x < exc.x + exc.width &&
            y >= exc.y &&
            y < exc.y + exc.height
          ) {
            continue;
          }
          analyzedPixels++;
          const i = (rowOffset + x) * 4;
          const r = dataA[i]!;
          const g = dataA[i + 1]!;
          const b = dataA[i + 2]!;
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lumaSum += luma;
          const lumaBin = Math.min(255, Math.max(0, Math.round(luma)));
          lumaHist[lumaBin] = (lumaHist[lumaBin] ?? 0) + 1;
          if (r > 12 || g > 18 || b > 28) {
            nonBlack++;
          }
          // Quantize RGB to 4-bit per channel (4096 buckets) to verify rich shaded palette
          colorBuckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));

          if (imgB) {
            const dr = Math.abs(r - imgB.data[i]!);
            const dg = Math.abs(g - imgB.data[i + 1]!);
            const db = Math.abs(b - imgB.data[i + 2]!);
            if (dr + dg + db > 18) {
              diffPixels++;
            }
          }
        }
      }

      const medianTarget = Math.floor(analyzedPixels / 2);
      let cumulative = 0;
      let medianLuma = 0;
      for (let bin = 0; bin < 256; bin++) {
        cumulative += lumaHist[bin]!;
        if (cumulative >= medianTarget) {
          medianLuma = bin;
          break;
        }
      }

      return {
        width: w,
        height: h,
        analyzedPixels,
        meanLuma: lumaSum / Math.max(1, analyzedPixels),
        medianLuma,
        nonBlackRatio: nonBlack / Math.max(1, analyzedPixels),
        uniqueBucketColors: colorBuckets.size,
        diffPixelsVsPrev: diffPixels,
      };
    },
    { curr: b64Curr, prev: b64Prev, opts: options ?? null },
  );
}

test.describe('Phase 0 Falsifiable Hardware & CI Software Gates (0.1 -> 0.5)', () => {
  test.beforeAll(() => {
    mkdirSync(BENCH_SCREENSHOT_DIR, { recursive: true });
  });

  test('Gates 0.1, 0.2, 0.3A (WebGPU/CI-WebGL2) & 0.5 (Zero DOM Reflow + Real Input + Tier-1 Pause UI) on 50k Stress Arena', async ({
    page,
    context,
  }, testInfo) => {
    test.skip(
      !BENCH_HARNESS_SERVER_AVAILABLE,
      'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
    );
    const isCiSoftware = testInfo.project.name === 'ci-software';
    test.setTimeout(isCiSoftware ? 360_000 : 240_000);
    const errors = await attachErrorCollectors(page);

    await page.goto(
      isCiSoftware ? `${BENCH_URL}/?preset=mobile&forceWebGL=1` : `${BENCH_URL}/?preset=120hz`,
    );
    await expect(page).toHaveTitle(/Gerry Engine/i);

    // Verify static SVG favicon on bench-harness and PWA web manifest on sandbox resolve cleanly with 200 OK
    const faviconResp = await page.request.get(`${BENCH_URL}/favicon.svg`);
    expect(faviconResp.status()).toBe(200);
    expect(faviconResp.headers()['content-type'] ?? '').toContain('svg');

    const manifestResp = await page.request.get(`${SANDBOX_URL}/manifest.webmanifest`);
    expect(manifestResp.status()).toBe(200);
    const manifestJson = (await manifestResp.json()) as {
      name?: string;
      short_name?: string;
      theme_color?: string;
    };
    expect(manifestJson.short_name).toBe('Gerry Engine');
    expect(manifestJson.theme_color).toBe('#090D16');

    // 1. Verify Cross-Origin Isolation (COOP + COEP) & Hardware WebGPU Adapter (!SwiftShader in hardware-gpu)
    const platformProbe = await page.evaluate(async () => {
      const isolated = window.crossOriginIsolated;
      if (!navigator.gpu) {
        return { isolated, hasGpu: false, vendor: '', description: '' };
      }
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) {
        return { isolated, hasGpu: false, vendor: '', description: '' };
      }
      const info = adapter.info ?? { vendor: '', description: '', architecture: '' };
      return {
        isolated,
        hasGpu: true,
        vendor: info.vendor ?? '',
        architecture: info.architecture ?? '',
        description: info.description ?? '',
      };
    });

    expect(platformProbe.isolated).toBe(true);
    if (!isCiSoftware) {
      expect(platformProbe.hasGpu).toBe(true);
      expect(platformProbe.description.toLowerCase()).not.toContain('swiftshader');
    }

    // 2. Wait for Mode A Worker + 50k Wasm World + Renderer boot
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    const bootErr = await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null);
    expect(bootErr).toBeNull();

    // 3. Gate 0.5 — Chromium CDP `Performance.getMetrics` Zero-Reflow Active Gameplay Trace
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    // Wait for cold Frame-1 pipeline compilation before timing steady state
    const warmupFrames = isCiSoftware ? 4 : 6;
    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return m.frameIndex;
        },
        framePollOpts(isCiSoftware, 30_000, 60_000),
      )
      .toBeGreaterThanOrEqual(warmupFrames);

    const mStart = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    const cdpBefore = await cdp.send('Performance.getMetrics');
    const getMetric = (list: Array<{ name: string; value: number }>, name: string): number =>
      list.find((m) => m.name === name)?.value ?? 0;

    const layoutBefore = getMetric(cdpBefore.metrics, 'LayoutCount');
    const targetFramesDelta = isCiSoftware ? 6 : 25;
    const targetOddTicks = isCiSoftware ? 6 : 15;

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return (
            m.frameIndex >= mStart.frameIndex + targetFramesDelta &&
            m.oddTickSampleCount >= targetOddTicks
          );
        },
        framePollOpts(isCiSoftware, 30_000, 90_000),
      )
      .toBe(true);

    const cdpAfter = await cdp.send('Performance.getMetrics');
    const mAfterGameplay = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    const layoutAfter = getMetric(cdpAfter.metrics, 'LayoutCount');

    // Assert zero DOM layout reflows and zero CSS backdrop-filter during active gameplay!
    expect(mAfterGameplay.frameIndex).toBeGreaterThanOrEqual(mStart.frameIndex + targetFramesDelta);
    expect(layoutAfter - layoutBefore).toBe(0);

    const hasAnyBackdropFilter = await page.evaluate(() => {
      const all = document.querySelectorAll('*');
      for (const el of all) {
        const cs = window.getComputedStyle(el);
        const bf =
          cs.getPropertyValue('backdrop-filter') || cs.getPropertyValue('-webkit-backdrop-filter');
        if (bf && bf !== 'none') return true;
      }
      return false;
    });
    expect(hasAnyBackdropFilter).toBe(false);

    // 4. Gate 0.2 — In-Worker 50k AoSoA + 10k Rapier3D Timing & Fixed 32 MiB Memory Invariant
    expect(mAfterGameplay.hostMode).toBe('worker-sab');
    expect(mAfterGameplay.backend).toBe(isCiSoftware ? 'webgl2' : 'webgpu');
    expect(mAfterGameplay.totalEntities).toBe(50_000);
    expect(mAfterGameplay.awakeBodies).toBeLessThanOrEqual(2_200);
    expect(mAfterGameplay.visibleInstances).toBeGreaterThan(1_000);
    expect(mAfterGameplay.activeBuckets).toBeGreaterThan(0);
    expect(mAfterGameplay.wasmMemoryBytes).toBe(33_554_432);
    expect(mAfterGameplay.memoryGrowCount).toBe(0);
    expect(mAfterGameplay.oddTickSampleCount).toBeGreaterThanOrEqual(targetOddTicks);
    if (!isCiSoftware) {
      expect(mAfterGameplay.p95SimStepMs).toBeLessThanOrEqual(5.5);
    } else {
      // Loose CI SwiftShader / shared-CPU sanity bound so severe regressions cannot slip through
      expect(mAfterGameplay.p95SimStepMs).toBeLessThanOrEqual(80);
    }

    // 5. Gate 0.3A — Stationary-camera live 50k entity animation proof (EXCLUDING top-left HUD rect!)
    const activeShotPath = resolve(BENCH_SCREENSHOT_DIR, 'bench-webgpu-50k-active.png');
    const pngStaticA = await page.screenshot({ path: activeShotPath, type: 'png' });
    const staticStartFrame = mAfterGameplay.frameIndex;

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 15_000, 45_000),
      )
      .toBeGreaterThanOrEqual(staticStartFrame + (isCiSoftware ? 4 : 10));

    const pngStaticB = await page.screenshot({ type: 'png' });
    const stationaryStats = await analyzePngScreenshotsInBrowser(page, pngStaticA, pngStaticB, {
      excludeRect: HUD_EXCLUSION_RECT,
    });
    expect(stationaryStats.width).toBe(1280);
    expect(stationaryStats.height).toBe(720);
    expect(stationaryStats.meanLuma).toBeGreaterThan(10);
    expect(stationaryStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(stationaryStats.uniqueBucketColors).toBeGreaterThan(40);
    // Proves 50k dynamic 3D entities are actively animating outside the HUD while camera stays still!
    expect(stationaryStats.diffPixelsVsPrev).toBeGreaterThan(100);

    // 6. Gate 0.1 E2E — REAL Playwright browser mouse drag + click (bypasses mocks, exercises real DOM listeners!)
    const beforeInput = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(760, 330, { steps: 6 });
    await page.mouse.up({ button: 'left' });

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return (
            m.emittedAudioPacketsTotal > beforeInput.emittedAudioPacketsTotal &&
            Math.abs(m.cameraQuat[1] - beforeInput.cameraQuat[1]) > 1e-3
          );
        },
        framePollOpts(isCiSoftware, 10_000, 30_000),
      )
      .toBe(true);

    const pngAfterLook = await page.screenshot({ type: 'png' });
    const lookStats = await analyzePngScreenshotsInBrowser(page, pngStaticB, pngAfterLook);
    expect(lookStats.diffPixelsVsPrev).toBeGreaterThan(1_000);

    // 6b. Real WASD locomotion (`KeyW` hold -> verifiable world-space `cameraPosition` displacement)
    const beforeMove = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    await page.keyboard.down('KeyW');
    try {
      await expect
        .poll(
          async () => {
            const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
            return Math.hypot(
              m.cameraPosition[0] - beforeMove.cameraPosition[0],
              m.cameraPosition[1] - beforeMove.cameraPosition[1],
              m.cameraPosition[2] - beforeMove.cameraPosition[2],
            );
          },
          framePollOpts(isCiSoftware, 10_000, 30_000),
        )
        .toBeGreaterThan(0.25);
    } finally {
      await page.keyboard.up('KeyW');
    }

    // 7. Real keyboard interaction: `F3` visibly toggles HUD OFF and back ON
    const f3StartFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 10_000, 30_000),
      )
      .toBeGreaterThanOrEqual(f3StartFrame + (isCiSoftware ? 2 : 3));
    const pngHudHidden = await page.screenshot({ type: 'png' });
    const hudHideStats = await analyzePngScreenshotsInBrowser(page, pngHudHidden, pngAfterLook, {
      includeRect: HUD_PANEL_RECT,
    });
    expect(hudHideStats.diffPixelsVsPrev).toBeGreaterThan(5_000);

    const f3RestoreFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics()))
      .frameIndex;
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 10_000, 30_000),
      )
      .toBeGreaterThanOrEqual(f3RestoreFrame + (isCiSoftware ? 2 : 3));
    const pngHudRestored = await page.screenshot({ type: 'png' });
    const hudRestoreStats = await analyzePngScreenshotsInBrowser(
      page,
      pngHudRestored,
      pngHudHidden,
      { includeRect: HUD_PANEL_RECT },
    );
    expect(hudRestoreStats.diffPixelsVsPrev).toBeGreaterThan(5_000);

    // 8. `Escape` opens Tier-1 Pause UI — wait for CSS opacity transition completion before screenshotting
    await page.keyboard.press('Escape');
    await page.waitForSelector('.ge-pause-scrim[data-open="true"]', { state: 'visible' });
    await page.waitForFunction(() => {
      const scrim = document.querySelector('.ge-pause-scrim');
      return Boolean(scrim && parseFloat(window.getComputedStyle(scrim).opacity) >= 0.99);
    });

    const pauseShotPath = resolve(BENCH_SCREENSHOT_DIR, 'bench-webgpu-pause-ui.png');
    const pngPause = await page.screenshot({ path: pauseShotPath, type: 'png' });
    const pauseStats = await analyzePngScreenshotsInBrowser(page, pngPause, pngHudRestored);
    expect(pauseStats.width).toBe(1280);
    expect(pauseStats.height).toBe(720);
    expect(pauseStats.diffPixelsVsPrev).toBeGreaterThan(50_000);

    // 8b. Verify WCAG ARIA wiring, live keybind remap, and audio bus slider interaction inside Pause UI
    const ariaCheck = await page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('.ge-pause-scrim[role="dialog"]');
      const labelledBy = dialog?.getAttribute('aria-labelledby') ?? '';
      const heading = labelledBy ? document.getElementById(labelledBy) : null;
      const rebindBtn = document.querySelector<HTMLButtonElement>(
        'button.ge-btn[data-rebind-action="0"]',
      );
      const sliderVal = document.querySelector<HTMLElement>(
        '.ge-slider-row > span[aria-hidden="true"]',
      );
      return {
        hasHeadingLink: Boolean(heading && heading.tagName === 'H2'),
        headingText: heading?.textContent ?? '',
        rebindAriaLabel: rebindBtn?.getAttribute('aria-label') ?? '',
        sliderValAriaHidden: sliderVal?.getAttribute('aria-hidden') ?? '',
      };
    });
    expect(ariaCheck.hasHeadingLink).toBe(true);
    expect(ariaCheck.headingText).toContain('Gerry Engine');
    expect(ariaCheck.rebindAriaLabel).toContain('Move Forward');
    expect(ariaCheck.sliderValAriaHidden).toBe('true');

    // Interactive keybind remap: rebind Move Forward (action 0) to KeyI, then restore KeyW
    const moveFwdBtn = page.locator('button.ge-btn[data-rebind-action="0"]');
    await moveFwdBtn.click();
    await page.keyboard.press('KeyI');
    await expect(moveFwdBtn).toHaveText('KeyI');
    expect(await page.evaluate(() => window.__ENGINE__!.keybinds.resolveCode('KeyI'))).toBe(0);
    await moveFwdBtn.click();
    await page.keyboard.press('KeyW');
    await expect(moveFwdBtn).toHaveText('KeyW');

    // Interactive audio slider adjustment: set Combat bus (bus 2) to 40%
    const combatSlider = page.locator('input[data-bus-id="2"]');
    await combatSlider.fill('40');
    await expect(combatSlider).toHaveAttribute('aria-valuetext', '40%');
    await expect(
      combatSlider.locator('xpath=following-sibling::span[@aria-hidden="true"]'),
    ).toHaveText('40%');

    // Resume via real button click and verify `display: none` (`0` compositor layers over gameplay swapchain)
    await page.click('button[data-action="resume"]');
    const scrimDisplay = await page.evaluate(() => {
      const scrim = document.querySelector('.ge-pause-scrim')!;
      return window.getComputedStyle(scrim).display;
    });
    expect(scrimDisplay).toBe('none');
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.3B — Forced WebGL 2 Fallback (?forceWebGL=1) 2048x64 RGBA32F DataTexture Animates Past Frame 1', async ({
    page,
  }, testInfo) => {
    test.skip(
      !BENCH_HARNESS_SERVER_AVAILABLE,
      'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
    );
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(`${BENCH_URL}/?forceWebGL=1`);
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    // Deterministically poll for rendered frames on WebGLBackend
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 25_000, 60_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const m1 = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
    expect(m1.backend).toBe('webgl2');
    expect(m1.totalEntities).toBe(50_000);
    expect(m1.visibleInstances).toBeGreaterThan(1_000);

    const webglShotPath = resolve(BENCH_SCREENSHOT_DIR, 'bench-webgl2-fallback-50k.png');
    const pngWebGlStaticA = await page.screenshot({ path: webglShotPath, type: 'png' });

    // 1. Stationary-camera two-screenshot diff (EXCLUDING top-left HUD rect) proves WebGL 2
    //    2048x64 RGBA32F DataTexture instance transforms are truly updating past Frame 1!
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 20_000, 60_000),
      )
      .toBeGreaterThanOrEqual(m1.frameIndex + (isCiSoftware ? 4 : 10));

    const pngWebGlStaticB = await page.screenshot({ type: 'png' });
    const stationaryWebglStats = await analyzePngScreenshotsInBrowser(
      page,
      pngWebGlStaticA,
      pngWebGlStaticB,
      { excludeRect: HUD_EXCLUSION_RECT },
    );
    expect(stationaryWebglStats.width).toBe(1280);
    expect(stationaryWebglStats.height).toBe(720);
    expect(stationaryWebglStats.meanLuma).toBeGreaterThan(10);
    expect(stationaryWebglStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(stationaryWebglStats.uniqueBucketColors).toBeGreaterThan(40);
    expect(stationaryWebglStats.diffPixelsVsPrev).toBeGreaterThan(100);

    // 2. Real Playwright mouse drag + deterministic frame poll verifies interactive WebGL 2 camera look
    const beforeDragFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics()))
      .frameIndex;
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(740, 345, { steps: 5 });
    await page.mouse.up({ button: 'left' });

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 20_000, 60_000),
      )
      .toBeGreaterThanOrEqual(beforeDragFrame + (isCiSoftware ? 3 : 8));

    const pngWebGlAfterLook = await page.screenshot({ type: 'png' });
    const webglLookStats = await analyzePngScreenshotsInBrowser(
      page,
      pngWebGlStaticB,
      pngWebGlAfterLook,
    );
    expect(webglLookStats.diffPixelsVsPrev).toBeGreaterThan(1_000);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.3C — No-Postprocessing Fallback HUD (?noPost=1) Renders Scene + Dark-Slate Overlay & Toggles via F3', async ({
    page,
  }, testInfo) => {
    test.skip(
      !BENCH_HARNESS_SERVER_AVAILABLE,
      'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
    );
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(
      isCiSoftware
        ? `${BENCH_URL}/?noPost=1&forceWebGL=1&preset=mobile`
        : `${BENCH_URL}/?noPost=1`,
    );
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 25_000, 60_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 3 : 6);

    const pngFallbackOn = await page.screenshot({ type: 'png' });

    // Verify 3D scene rendered cleanly outside HUD bounds under ?noPost=1
    const sceneOutsideHudStats = await analyzePngScreenshotsInBrowser(
      page,
      pngFallbackOn,
      undefined,
      { excludeRect: HUD_EXCLUSION_RECT },
    );
    expect(sceneOutsideHudStats.width).toBe(1280);
    expect(sceneOutsideHudStats.height).toBe(720);
    expect(sceneOutsideHudStats.meanLuma).toBeGreaterThan(10);
    expect(sceneOutsideHudStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(sceneOutsideHudStats.uniqueBucketColors).toBeGreaterThan(40);

    // Verify HUD panel is visibly rendered AND has crisp dark-slate background (not double-gamma washed-out grey)
    const hudVisibleStats = await analyzePngScreenshotsInBrowser(page, pngFallbackOn, undefined, {
      includeRect: HUD_PANEL_RECT,
    });
    expect(hudVisibleStats.nonBlackRatio).toBeGreaterThan(0.15);
    expect(hudVisibleStats.uniqueBucketColors).toBeGreaterThan(3);
    expect(hudVisibleStats.medianLuma).toBeLessThan(60);

    // Toggle HUD off via F3: proves the fallback orthographic HUD was actually drawn (not backface-culled!)
    const startFrame = (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex;
    await page.keyboard.press('F3');
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 15_000, 60_000),
      )
      .toBeGreaterThanOrEqual(startFrame + (isCiSoftware ? 2 : 3));

    const pngFallbackOff = await page.screenshot({ type: 'png' });
    const hudToggleDiff = await analyzePngScreenshotsInBrowser(
      page,
      pngFallbackOff,
      pngFallbackOn,
      { includeRect: HUD_PANEL_RECT },
    );
    expect(hudToggleDiff.diffPixelsVsPrev).toBeGreaterThan(5_000);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.1B — Forced Mode B Main-Thread Non-SAB Fallback (?forceModeB=1) Visual & Input Parity', async ({
    page,
  }, testInfo) => {
    test.skip(
      !BENCH_HARNESS_SERVER_AVAILABLE,
      'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
    );
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(
      isCiSoftware
        ? `${BENCH_URL}/?forceModeB=1&forceWebGL=1&preset=mobile`
        : `${BENCH_URL}/?forceModeB=1`,
    );
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return m.frameIndex;
        },
        framePollOpts(isCiSoftware, 25_000, 60_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 8);

    const modeBState = await page.evaluate(async () => {
      const eng = window.__ENGINE__!;
      const metrics = await eng.requestMetrics();
      return {
        hostMode: eng.hostMode,
        isSharedInput: eng.inputTransport.isShared,
        audioMode: eng.audioHost?.transport.mode ?? 'fallback',
        metrics,
      };
    });

    expect(modeBState.hostMode).toBe('main-fallback');
    expect(modeBState.isSharedInput).toBe(false);
    expect(modeBState.audioMode).toBe('transferable-pool');
    expect(modeBState.metrics.totalEntities).toBe(50_000);
    expect(modeBState.metrics.visibleInstances).toBeGreaterThan(1_000);
    expect(modeBState.metrics.memoryGrowCount).toBe(0);
    expect(modeBState.metrics.frameIndex).toBeGreaterThan(isCiSoftware ? 3 : 5);

    const pngModeB1 = await page.screenshot({ type: 'png' });
    const modeB1Stats = await analyzePngScreenshotsInBrowser(page, pngModeB1);
    expect(modeB1Stats.width).toBe(1280);
    expect(modeB1Stats.height).toBe(720);
    expect(modeB1Stats.meanLuma).toBeGreaterThan(10);
    expect(modeB1Stats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(modeB1Stats.uniqueBucketColors).toBeGreaterThan(40);

    // Real mouse drag + click in Mode B verifies input -> Wasm sim -> camera + audio parity
    const beforeInput = modeBState.metrics;
    await page.mouse.move(640, 360);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(760, 330, { steps: 6 });
    await page.mouse.up({ button: 'left' });

    await expect
      .poll(
        async () => {
          const m = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
          return (
            m.emittedAudioPacketsTotal > beforeInput.emittedAudioPacketsTotal &&
            Math.abs(m.cameraQuat[1] - beforeInput.cameraQuat[1]) > 1e-3 &&
            m.frameIndex >= beforeInput.frameIndex + (isCiSoftware ? 2 : 4)
          );
        },
        framePollOpts(isCiSoftware, 15_000, 45_000),
      )
      .toBe(true);

    const pngModeB2 = await page.screenshot({ type: 'png' });
    const modeBDiffStats = await analyzePngScreenshotsInBrowser(page, pngModeB2, pngModeB1);
    expect(modeBDiffStats.diffPixelsVsPrev).toBeGreaterThan(1_000);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.1C — Mode A Live Viewport Resize, Forced SIMD128 (?forceSimd128=1) & Strict CSP Zero-Inline-Style Verification', async ({
    page,
  }, testInfo) => {
    test.skip(
      !BENCH_HARNESS_SERVER_AVAILABLE,
      'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
    );
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    await page.goto(
      isCiSoftware
        ? `${BENCH_URL}/?forceSimd128=1&forceWebGL=1&preset=mobile`
        : `${BENCH_URL}/?forceSimd128=1`,
    );
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 25_000, 60_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 3 : 6);

    // Verify forced SIMD128 tier, Mode A worker, and zero inline `<style>` tags under strict `style-src 'self'`
    const bootState = await page.evaluate(async () => {
      const m = await window.__ENGINE__!.requestMetrics();
      return {
        hostMode: m.hostMode,
        simdTier: m.simdTier,
        frameIndex: m.frameIndex,
        inlineStyleTags: document.querySelectorAll('style').length,
      };
    });
    expect(bootState.hostMode).toBe('worker-sab');
    expect(bootState.simdTier).toBe('simd128');
    expect(bootState.inlineStyleTags).toBe(0);

    // 1. Live active Mode A viewport resize -> OffscreenCanvas swapchain & projection update cleanly
    await page.setViewportSize({ width: 960, height: 540 });
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 15_000, 60_000),
      )
      .toBeGreaterThanOrEqual(bootState.frameIndex + (isCiSoftware ? 3 : 6));

    const pngResized = await page.screenshot({ type: 'png' });
    const resizedStats = await analyzePngScreenshotsInBrowser(page, pngResized, undefined, {
      excludeRect: HUD_EXCLUSION_RECT,
    });
    expect(resizedStats.width).toBe(960);
    expect(resizedStats.height).toBe(540);
    expect(resizedStats.meanLuma).toBeGreaterThan(10);
    expect(resizedStats.nonBlackRatio).toBeGreaterThan(0.2);
    expect(resizedStats.uniqueBucketColors).toBeGreaterThan(40);

    // 2. Paused viewport resize + resume verifies paused frustum re-cull & static re-render
    await page.keyboard.press('Escape');
    await page.waitForSelector('.ge-pause-scrim[data-open="true"]', { state: 'visible' });
    await page.setViewportSize({ width: 800, height: 600 });
    await page.click('button[data-action="resume"]');
    const afterResumeStart = (await page.evaluate(() => window.__ENGINE__!.requestMetrics()))
      .frameIndex;
    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 15_000, 60_000),
      )
      .toBeGreaterThanOrEqual(afterResumeStart + (isCiSoftware ? 2 : 4));

    const pngResumed = await page.screenshot({ type: 'png' });
    const resumedStats = await analyzePngScreenshotsInBrowser(page, pngResumed);
    expect(resumedStats.width).toBe(800);
    expect(resumedStats.height).toBe(600);
    expect(resumedStats.meanLuma).toBeGreaterThan(10);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.4 — Real Chromium AudioWorklet #![no_std] 64-Voice Spatial Occluded DSP (Mode A SAB & Mode B Transferable)', async ({
    page,
  }, testInfo) => {
    test.skip(
      !BENCH_HARNESS_SERVER_AVAILABLE,
      'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
    );
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    // Use `/?noBoot=1` on bench-harness so the 50k render/sim worker does not contend with microsecond DSP benchmark timing
    await page.goto(`${BENCH_URL}/?noBoot=1`);
    await page.waitForFunction(
      () =>
        typeof window.__RUN_AUDIO_GATE_04__ === 'function' &&
        typeof window.__RUN_GATE_0_4_BROWSER_WORKLET__ === 'function',
    );
    expect(await page.evaluate(() => window.__ENGINE__ === undefined)).toBe(true);

    // 1. Mode A (SharedArrayBuffer SPSC Ring)
    const audioGateA = await page.evaluate(() => window.__RUN_AUDIO_GATE_04__!());
    expect(audioGateA.transportMode).toBe('sab-spsc');
    expect(audioGateA.renderedFrames).toBe(57_600);
    expect(audioGateA.hasNonFinite).toBe(false);
    expect(audioGateA.peakActiveVoices).toBe(64);
    expect(audioGateA.sampledQuantaCount).toBeGreaterThanOrEqual(20);
    expect(audioGateA.activeRmsL).toBeGreaterThan(0.005);
    expect(audioGateA.activeRmsR).toBeGreaterThan(0.005);
    expect(audioGateA.stereoDiffEnergy).toBeGreaterThan(0.0005);
    expect(audioGateA.maxAbsSample).toBeLessThanOrEqual(0.97);
    expect(audioGateA.decayRmsL).toBeLessThan(audioGateA.activeRmsL * 0.25);
    if (!isCiSoftware) {
      expect(audioGateA.p95QuantumUs).toBeLessThanOrEqual(450);
    } else {
      expect(audioGateA.p95QuantumUs).toBeLessThanOrEqual(5_000);
    }
    expect(audioGateA.underruns).toBe(0);

    // 2. Mode B (4 x 4,160 B Transferable ArrayBuffer Pool — `?forceModeB=1` parity)
    const audioGateB = await page.evaluate(() =>
      window.__RUN_GATE_0_4_BROWSER_WORKLET__!(undefined, { forceModeB: true }),
    );
    expect(audioGateB.transportMode).toBe('transferable-pool');
    expect(audioGateB.renderedFrames).toBe(57_600);
    expect(audioGateB.hasNonFinite).toBe(false);
    expect(audioGateB.peakActiveVoices).toBe(64);
    expect(audioGateB.sampledQuantaCount).toBeGreaterThanOrEqual(20);
    expect(audioGateB.activeRmsL).toBeGreaterThan(0.005);
    expect(audioGateB.activeRmsR).toBeGreaterThan(0.005);
    expect(audioGateB.stereoDiffEnergy).toBeGreaterThan(0.0005);
    expect(audioGateB.maxAbsSample).toBeLessThanOrEqual(0.97);
    expect(audioGateB.decayRmsL).toBeLessThan(audioGateB.activeRmsL * 0.25);
    if (!isCiSoftware) {
      expect(audioGateB.p95QuantumUs).toBeLessThanOrEqual(450);
    } else {
      expect(audioGateB.p95QuantumUs).toBeLessThanOrEqual(5_000);
    }
    expect(audioGateB.underruns).toBe(0);

    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.3D — Strict-CSP Real KTX2 Basis Transcoding & Embedded-PNG GLB Streaming in Mode A Worker', async ({
    page,
    context,
  }, testInfo) => {
    test.skip(
      !BENCH_HARNESS_SERVER_AVAILABLE,
      'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
    );
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);
    const ktx2Payload = buildMinimalValidUastcKtx2();
    const glbPayload = buildMinimalEmbeddedPngGlb();

    // Use `context.route` so Dedicated Worker (`engine.worker.ts`) same-origin fetches are intercepted cleanly
    await context.route('**/e2e-assets/test.ktx2', async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'image/ktx2',
          'cross-origin-resource-policy': 'same-origin',
        },
        body: ktx2Payload,
      });
    });
    await context.route('**/e2e-assets/test.glb', async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'model/gltf-binary',
          'cross-origin-resource-policy': 'same-origin',
        },
        body: glbPayload,
      });
    });

    try {
      await page.goto(isCiSoftware ? `${BENCH_URL}/?forceWebGL=1&preset=mobile` : `${BENCH_URL}/`);
      await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
        timeout: 45_000,
      });
      expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();
      expect(await page.evaluate(() => window.__ENGINE__!.hostMode)).toBe('worker-sab');

      const probe = await page.evaluate(() =>
        window.__ENGINE__!.probeAssetStreaming({
          ktx2Url: '/e2e-assets/test.ktx2',
          glbUrl: '/e2e-assets/test.glb',
        }),
      );

      expect(probe.loadersInitialized).toBe(true);
      expect(probe.ktx2).toBeDefined();
      expect(probe.ktx2!.width).toBe(4);
      expect(probe.ktx2!.height).toBe(4);
      expect(probe.ktx2!.mipLevels).toBeGreaterThanOrEqual(1);
      expect(probe.ktx2!.streamedVramBytes).toBeGreaterThan(0);

      expect(probe.glb).toBeDefined();
      expect(probe.glb!.meshCount).toBe(1);
      expect(probe.glb!.textureWidth).toBe(2);
      expect(probe.glb!.textureHeight).toBe(2);
      expect(probe.glb!.hasImageBitmap).toBe(true);

      await expectZeroErrorsAndCspViolations(page, errors);
    } finally {
      await context.unroute('**/e2e-assets/test.ktx2');
      await context.unroute('**/e2e-assets/test.glb');
    }
  });

  test('Gate 0.1D — True Non-COOP/COEP (crossOriginIsolated === false) Auto-Fallback Mode B Boot', async ({
    page,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    // Strip COOP/COEP from the document response so Chromium genuinely sets `window.crossOriginIsolated === false`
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

    // No `?forceModeB=1` flag: Mode B must activate automatically when crossOriginIsolated === false
    await page.goto(isCiSoftware ? '/?forceWebGL=1&preset=mobile' : '/');
    await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
      timeout: 45_000,
    });
    expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

    await expect
      .poll(
        async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
        framePollOpts(isCiSoftware, 25_000, 60_000),
      )
      .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 6);

    const state = await page.evaluate(async () => {
      const eng = window.__ENGINE__!;
      return {
        windowIsolated: window.crossOriginIsolated,
        hostMode: eng.hostMode,
        isSharedInput: eng.inputTransport.isShared,
        metrics: await eng.requestMetrics(),
      };
    });

    expect(state.windowIsolated).toBe(false);
    expect(state.hostMode).toBe('main-fallback');
    expect(state.isSharedInput).toBe(false);
    expect(state.metrics.hostMode).toBe('main-fallback');
    expect(state.metrics.totalEntities).toBeGreaterThan(0);
    expect(state.metrics.memoryGrowCount).toBe(0);

    const png = await page.screenshot({ type: 'png' });
    const stats = await analyzePngScreenshotsInBrowser(page, png);
    expect(stats.meanLuma).toBeGreaterThan(10);
    expect(stats.nonBlackRatio).toBeGreaterThan(0.2);
    await expectZeroErrorsAndCspViolations(page, errors);
  });

  test('Gate 0.1E — GitHub Pages /gerry-engine/ Subpath Boot & @gerry-engine/bench-harness Smoke Test', async ({
    page,
    context,
  }, testInfo) => {
    const isCiSoftware = testInfo.project.name === 'ci-software';
    const errors = await attachErrorCollectors(page);

    // 1. Subpath deployment verification (`/gerry-engine/`): proxies `/gerry-engine/*` to root server preserving COOP/COEP/CSP
    await context.route(`${SANDBOX_URL}/gerry-engine/**`, async (route) => {
      const reqUrl = new URL(route.request().url());
      reqUrl.pathname = reqUrl.pathname.replace(/^\/gerry-engine(?=\/|$)/, '') || '/';
      const resp = await route.fetch({ url: reqUrl.href });
      await route.fulfill({ response: resp });
    });

    try {
      await page.goto(
        isCiSoftware
          ? `${SANDBOX_URL}/gerry-engine/?forceWebGL=1&preset=mobile`
          : `${SANDBOX_URL}/gerry-engine/`,
      );
      await expect(page).toHaveTitle(/Gerry Engine/i);
      const subpathManifestOk = await page.evaluate(async () => {
        const res = await fetch('./manifest.webmanifest');
        if (!res.ok) return false;
        const json = (await res.json()) as { short_name?: string };
        return json.short_name === 'Gerry Engine';
      });
      expect(subpathManifestOk).toBe(true);
      await page.waitForFunction(() => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__), {
        timeout: 45_000,
      });
      expect(await page.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();

      await expect
        .poll(
          async () => (await page.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
          framePollOpts(isCiSoftware, 25_000, 60_000),
        )
        .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 6);

      const subpathMetrics = await page.evaluate(() => window.__ENGINE__!.requestMetrics());
      expect(subpathMetrics.hostMode).toBe('worker-sab');
      expect(subpathMetrics.totalEntities).toBeGreaterThan(0);
      expect(subpathMetrics.memoryGrowCount).toBe(0);
      await expectZeroErrorsAndCspViolations(page, errors);
    } finally {
      // Tear down Part 1's 50k render/sim worker completely before starting Part 2 so two active
      // SwiftShader WebGL2 OffscreenCanvas loops never contend under `--disable-renderer-backgrounding`.
      await page.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
      await page.goto('about:blank').catch(() => {});
      await context.unroute(`${SANDBOX_URL}/gerry-engine/**`);
    }

    // 2. `@gerry-engine/bench-harness` dedicated server smoke test (runs whenever bench-harness server is active)
    if (BENCH_HARNESS_SERVER_AVAILABLE) {
      const benchPage = await context.newPage();
      try {
        const benchErrors = await attachErrorCollectors(benchPage);
        const benchFavicon = await benchPage.request.get(`${BENCH_URL}/favicon.svg`);
        expect(benchFavicon.status()).toBe(200);

        await benchPage.goto(
          isCiSoftware
            ? `${BENCH_URL}/?forceWebGL=1&preset=mobile`
            : `${BENCH_URL}/`,
        );
        await expect(benchPage).toHaveTitle(/Gerry Engine/i);
        await benchPage.waitForFunction(
          () => Boolean(window.__ENGINE__ || window.__ENGINE_BOOT_ERROR__),
          { timeout: 45_000 },
        );
        expect(await benchPage.evaluate(() => window.__ENGINE_BOOT_ERROR__ ?? null)).toBeNull();
        await expect(benchPage.locator('#bench-canvas')).toBeVisible();

        await expect
          .poll(
            async () =>
              (await benchPage.evaluate(() => window.__ENGINE__!.requestMetrics())).frameIndex,
            framePollOpts(isCiSoftware, 25_000, 60_000),
          )
          .toBeGreaterThanOrEqual(isCiSoftware ? 4 : 6);

        const benchMetrics = await benchPage.evaluate(() => window.__ENGINE__!.requestMetrics());
        expect(benchMetrics.totalEntities).toBe(50_000);
        expect(benchMetrics.memoryGrowCount).toBe(0);

        const benchPng = await benchPage.screenshot({ type: 'png' });
        const benchStats = await analyzePngScreenshotsInBrowser(benchPage, benchPng);
        expect(benchStats.meanLuma).toBeGreaterThan(10);
        expect(benchStats.nonBlackRatio).toBeGreaterThan(0.2);
        await expectZeroErrorsAndCspViolations(benchPage, benchErrors);
      } finally {
        await benchPage.evaluate(() => window.__ENGINE__?.dispose()).catch(() => {});
        await benchPage.close();
      }
    }
  });
});
