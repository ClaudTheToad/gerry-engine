import { expect, test, type Page } from '@playwright/test';

interface GameplaySnapshot {
  readonly hostMode: string;
  readonly crossOriginIsolated: boolean;
  readonly totalEntities: number;
  readonly activeAudioVoices: number;
  readonly emittedAudioPacketsTotal: number;
  readonly lastOcclusion: number;
  readonly maxOcclusion: number;
  readonly minOcclusion: number;
  readonly lastObstruction: number;
  readonly lastVoiceId: number;
  readonly totalVoicePackets: number;
  readonly wasmSupportsGameplay: boolean;
}

function framePollOpts(isCiSoftware: boolean, hwMs = 15_000, ciMs = 45_000) {
  return {
    timeout: isCiSoftware ? ciMs : hwMs,
    intervals: isCiSoftware ? [400, 750, 1_000] : [50, 100, 150],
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

async function expectZeroErrors(page: Page, errors: readonly string[]): Promise<void> {
  const csp = await page.evaluate(
    () => (window as unknown as { __E2E_CSP_VIOLATIONS__?: string[] }).__E2E_CSP_VIOLATIONS__ ?? [],
  );
  const inlineStyles = await page.evaluate(() => document.querySelectorAll('style').length);
  expect(inlineStyles).toBe(0);
  expect([...errors, ...csp]).toEqual([]);
}

async function readSnapshot(page: Page): Promise<GameplaySnapshot> {
  return page.evaluate(async () => {
    const api = (
      window as unknown as { __GAMEPLAY_TEST__?: { getSnapshot(): Promise<GameplaySnapshot> } }
    ).__GAMEPLAY_TEST__;
    if (!api) throw new Error('Missing __GAMEPLAY_TEST__');
    return api.getSnapshot();
  });
}

test.describe('Gate 10 — Quickstart Declarative Gameplay SDK (Mode A & Mode B)', () => {
  for (const variant of ['mode-a', 'mode-b'] as const) {
    test(`Quickstart (${variant}): KeyG spawns crate, emits active 3D voice, and triggers wall occlusion`, async ({
      page,
    }, testInfo) => {
      const isCiSoftware = testInfo.project.name === 'ci-software';
      const errors = await attachErrorCollectors(page);

      const query = new URLSearchParams({ mode: 'quickstart' });
      if (variant === 'mode-b') query.set('forceModeB', '1');
      if (isCiSoftware) {
        query.set('forceWebGL', '1');
        query.set('preset', 'mobile');
        query.set('noPost', '1');
      }

      await page.goto(`/?${query.toString()}`);
      try {
        await page.waitForFunction(
          () =>
            Boolean(
              (window as unknown as { __ENGINE__?: unknown; __ENGINE_BOOT_ERROR__?: string })
                .__ENGINE__ &&
                (window as unknown as { __GAMEPLAY_TEST__?: unknown }).__GAMEPLAY_TEST__,
            ) ||
            Boolean(
              (window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__,
            ),
          { timeout: 45_000 },
        );
        expect(
          await page.evaluate(
            () =>
              (window as unknown as { __ENGINE_BOOT_ERROR__?: string }).__ENGINE_BOOT_ERROR__ ??
              null,
          ),
        ).toBeNull();

        // Resume AudioContext via real user click and ensure initial frames advance
        await page.mouse.click(640, 360);
        await page.keyboard.press('Escape').catch(() => {});
        await page.locator('button[data-action="resume"]').click().catch(() => {});
        await page
          .evaluate(() =>
            (
              window as unknown as { __ENGINE__?: { resumeAudio?: () => Promise<void> } }
            ).__ENGINE__?.resumeAudio?.(),
          )
          .catch(() => {});

        const before = await readSnapshot(page);
        expect(before.hostMode).toBe(variant === 'mode-a' ? 'worker-sab' : 'main-fallback');

        // Rotate toward +X static wall `(8, 2, -6)`, strafe briefly, then toss crates while polling
        // so the 0.85s procedural Explosion voice cannot decay before slow SwiftShader poll ticks.
        await page.mouse.move(640, 360);
        await page.mouse.down({ button: 'left' });
        await page.mouse.move(880, 300, { steps: 8 });
        await page.mouse.up({ button: 'left' });

        await page.keyboard.down('KeyD');
        await page.waitForTimeout(220);
        await page.keyboard.up('KeyD');

        let peakActiveAudioVoices = 0;
        let lastTossMs = 0;
        await expect
          .poll(
            async () => {
              const now = Date.now();
              if (now - lastTossMs >= 700) {
                lastTossMs = now;
                await page.keyboard.down('KeyG');
                await page.waitForTimeout(80);
                await page.keyboard.up('KeyG');
              }
              const snap = await readSnapshot(page);
              peakActiveAudioVoices = Math.max(peakActiveAudioVoices, snap.activeAudioVoices);
              return snap.totalEntities > before.totalEntities && snap.activeAudioVoices >= 1;
            },
            {
              timeout: isCiSoftware ? 45_000 : 15_000,
              intervals: isCiSoftware ? [150] : [50],
            },
          )
          .toBe(true);

        await expect
          .poll(async () => (await readSnapshot(page)).maxOcclusion, framePollOpts(isCiSoftware, 15_000, 45_000))
          .toBeGreaterThan(0);

        const after = await readSnapshot(page);
        expect(after.totalEntities).toBeGreaterThan(before.totalEntities);
        expect(peakActiveAudioVoices).toBeGreaterThanOrEqual(1);
        expect(after.totalVoicePackets).toBeGreaterThan(before.totalVoicePackets);
        expect(after.emittedAudioPacketsTotal).toBeGreaterThan(before.emittedAudioPacketsTotal);
        expect(after.maxOcclusion).toBeGreaterThan(0);

        await expectZeroErrors(page, errors);
      } finally {
        await page
          .evaluate(() =>
            (window as unknown as { __ENGINE__?: { dispose(): Promise<void> } }).__ENGINE__?.dispose(),
          )
          .catch(() => {});
        await page.goto('about:blank').catch(() => {});
      }
    });
  }
});
