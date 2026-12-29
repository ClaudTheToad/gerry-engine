import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const HARNESS_PORT = process.env.PLAYWRIGHT_HARNESS_PORT || '4174';
const BENCH_URL = process.env.PLAYWRIGHT_BENCH_URL || `http://127.0.0.1:${HARNESS_PORT}`;

const USE_PREVIEW_SERVER = Boolean(process.env.CI || process.env.PLAYWRIGHT_USE_PREVIEW === '1');
const BENCH_HARNESS_SERVER_AVAILABLE =
  !USE_PREVIEW_SERVER ||
  existsSync(resolve(import.meta.dirname, '../../../apps/bench-harness/dist/index.html'));

interface StandaloneAudioSnapshot {
  readonly crossOriginIsolated: boolean;
  readonly activeVoices: number;
  readonly activeVoiceCount: number;
  readonly probedOcclusion: number;
  readonly probedObstruction: number;
  readonly backendFrameCount: number;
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

test('Standalone @gerry-engine/audio + @gerry-engine/audio-three boots in Mode B without COOP/COEP', async ({
  context,
}) => {
  test.skip(
    !BENCH_HARNESS_SERVER_AVAILABLE,
    'bench-harness preview dist/index.html absent in isolated sandbox preview mode',
  );

  const page = await context.newPage();
  // Strip COOP/COEP headers so `window.crossOriginIsolated === false` (Mode B TransferablePoolAudioTransport)
  await context.route(`${BENCH_URL}/**`, async (route) => {
    const resp = await route.fetch();
    const headers = { ...resp.headers() };
    delete headers['cross-origin-opener-policy'];
    delete headers['cross-origin-embedder-policy'];
    await route.fulfill({ response: resp, headers });
  });

  try {
    const errors = await attachErrorCollectors(page);
    await page.goto(`${BENCH_URL}/?standaloneAudio=1`);

    await page.waitForFunction(
      () =>
        Boolean((window as unknown as { __STANDALONE_AUDIO_TEST__?: unknown }).__STANDALONE_AUDIO_TEST__) ||
        Boolean((window as unknown as { __STANDALONE_AUDIO_ERROR__?: string }).__STANDALONE_AUDIO_ERROR__),
      { timeout: 30_000 },
    );
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __STANDALONE_AUDIO_ERROR__?: string }).__STANDALONE_AUDIO_ERROR__ ??
          null,
      ),
    ).toBeNull();

    await page.mouse.click(640, 360);
    await page.evaluate(async () => {
      const api = (
        window as unknown as {
          __STANDALONE_AUDIO_TEST__: { resume(): Promise<void> };
        }
      ).__STANDALONE_AUDIO_TEST__;
      await api.resume();
    });

    // Emitter at (0, 1.7, -3.0) is occluded by wall at z=1.5 relative to camera at z=5.0
    const behindWall = await page.evaluate(async () => {
      const api = (
        window as unknown as {
          __STANDALONE_AUDIO_TEST__: {
            setEmitterPosition(x: number, y: number, z: number): Promise<StandaloneAudioSnapshot>;
          };
        }
      ).__STANDALONE_AUDIO_TEST__;
      return api.setEmitterPosition(0, 1.7, -3.0);
    });
    expect(behindWall.crossOriginIsolated).toBe(false);
    expect(behindWall.activeVoiceCount).toBeGreaterThanOrEqual(1);
    expect(behindWall.probedOcclusion).toBeGreaterThan(0.5);

    // Move emitter to (0, 1.7, 3.0) in front of the wall -> clear acoustic line of sight
    const inFront = await page.evaluate(async () => {
      const api = (
        window as unknown as {
          __STANDALONE_AUDIO_TEST__: {
            setEmitterPosition(x: number, y: number, z: number): Promise<StandaloneAudioSnapshot>;
          };
        }
      ).__STANDALONE_AUDIO_TEST__;
      return api.setEmitterPosition(0, 1.7, 3.0);
    });
    expect(inFront.probedOcclusion).toBeLessThan(0.05);
    expect(inFront.backendFrameCount).toBeGreaterThan(behindWall.backendFrameCount);

    const csp = await page.evaluate(
      () => (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ ?? [],
    );
    expect([...errors, ...csp]).toEqual([]);
  } finally {
    await page
      .evaluate(() =>
        (
          window as unknown as {
            __STANDALONE_AUDIO_TEST__?: { dispose(): Promise<void> };
          }
        ).__STANDALONE_AUDIO_TEST__?.dispose(),
      )
      .catch(() => {});
    await context.unroute(`${BENCH_URL}/**`);
    await page.close();
  }
});
