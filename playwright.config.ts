import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const isWindows = process.platform === 'win32';
const usePreviewServer = Boolean(process.env.CI || process.env.PLAYWRIGHT_USE_PREVIEW === '1');
const sandboxPort = process.env.PLAYWRIGHT_SANDBOX_PORT || '4173';
const harnessPort = process.env.PLAYWRIGHT_HARNESS_PORT || '4174';
const sandboxUrl = process.env.PLAYWRIGHT_SANDBOX_URL || `http://127.0.0.1:${sandboxPort}`;
const harnessUrl = process.env.PLAYWRIGHT_BENCH_URL || `http://127.0.0.1:${harnessPort}`;
const hasBenchHarnessDist = existsSync(
  resolve(import.meta.dirname, 'apps/bench-harness/dist/index.html'),
);
const includeBenchHarnessServer = !usePreviewServer || hasBenchHarnessDist;

const hardwareGpuArgs = [
  '--headless=new',
  '--enable-unsafe-webgpu',
  '--ignore-gpu-blocklist',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=LocalNetworkAccessChecks',
  ...(isWindows
    ? ['--use-angle=d3d11']
    : ['--use-angle=vulkan', '--enable-features=Vulkan', '--no-sandbox']),
];

const ciSoftwareArgs = [
  '--headless=new',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=LocalNetworkAccessChecks',
  ...(isWindows ? [] : ['--no-sandbox']),
];

export default defineConfig({
  testDir: './apps/bench-harness/e2e',
  timeout: process.env.CI ? 240_000 : 120_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: sandboxUrl,
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: usePreviewServer
        ? `pnpm --filter @gerry-engine/sandbox preview --port ${sandboxPort} --host 127.0.0.1 --strictPort`
        : `pnpm --filter @gerry-engine/sandbox dev --port ${sandboxPort} --host 127.0.0.1 --strictPort`,
      url: sandboxUrl,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    ...(includeBenchHarnessServer
      ? [
          {
            command: usePreviewServer
              ? `pnpm --filter @gerry-engine/bench-harness preview --port ${harnessPort} --host 127.0.0.1 --strictPort`
              : `pnpm --filter @gerry-engine/bench-harness dev --port ${harnessPort} --host 127.0.0.1 --strictPort`,
            url: harnessUrl,
            reuseExistingServer: !process.env.CI,
            timeout: 60_000,
          },
        ]
      : []),
  ],
  projects: [
    {
      name: 'hardware-gpu',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 1,
        launchOptions: {
          args: hardwareGpuArgs,
        },
      },
    },
    {
      name: 'ci-software',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 1,
        launchOptions: {
          args: ciSoftwareArgs,
        },
      },
    },
  ],
});
