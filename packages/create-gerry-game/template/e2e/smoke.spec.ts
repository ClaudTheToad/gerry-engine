import { expect, test } from '@playwright/test';

test('boots Gerry Engine game without console, page, CSP, or Wasm errors', async ({ page }) => {
  const errors: string[] = [];
  const wasmStatuses: number[] = [];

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

  expect(wasmStatuses.length).toBeGreaterThan(0);
  for (const status of wasmStatuses) {
    expect(status).toBe(200);
  }
  expect(errors).toEqual([]);
});
