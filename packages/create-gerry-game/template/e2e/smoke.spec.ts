import { expect, test } from '@playwright/test';

test('boots Gerry Engine game in Mode A (worker-sab) with crossOriginIsolated and 0 CSP violations', async ({
  page,
}) => {
  const errors: string[] = [];
  const wasmStatuses: number[] = [];

  await page.addInitScript(() => {
    (window as unknown as { __GERRY_CSP_VIOLATIONS__?: unknown[] }).__GERRY_CSP_VIOLATIONS__ = [];
    window.addEventListener('securitypolicyviolation', (ev) => {
      (window as unknown as { __GERRY_CSP_VIOLATIONS__: unknown[] }).__GERRY_CSP_VIOLATIONS__.push({
        blockedURI: ev.blockedURI,
        violatedDirective: ev.violatedDirective,
        effectiveDirective: ev.effectiveDirective,
      });
    });
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on('response', (res) => {
    if (res.url().endsWith('.wasm')) {
      wasmStatuses.push(res.status());
    }
  });

  await page.goto('/');
  await expect(page.locator('#engine-canvas')).toBeVisible();

  await page.waitForFunction(
    () => (window as unknown as { __ENGINE_READY__?: boolean }).__ENGINE_READY__ === true,
    null,
    { timeout: 25_000 },
  );

  const runtimeState = await page.evaluate(() => {
    const w = window as unknown as {
      __ENGINE__?: { hostMode?: string };
      __GERRY_CSP_VIOLATIONS__?: unknown[];
    };
    return {
      crossOriginIsolated: window.crossOriginIsolated,
      hostMode: w.__ENGINE__?.hostMode ?? null,
      cspViolations: w.__GERRY_CSP_VIOLATIONS__ ?? [],
    };
  });

  expect(runtimeState.crossOriginIsolated).toBe(true);
  expect(runtimeState.hostMode).toBe('worker-sab');
  expect(runtimeState.cspViolations).toEqual([]);

  expect(wasmStatuses.length).toBeGreaterThan(0);
  for (const status of wasmStatuses) {
    expect(status).toBe(200);
  }
  expect(errors).toEqual([]);
});
