import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GerryMcpContext } from '../src/context.js';
import {
  LiveSessionError,
  LiveSessionManager,
  buildChromiumLaunchArgs,
  type PlaywrightModuleLike,
  type PlaywrightPageLike,
} from '../src/core/live-session.js';
import { WorkspaceRootRegistry } from '../src/security/sandbox.js';
import { ProcessReaper } from '../src/session/reaper.js';
import { handleLiveControl } from '../src/tools/handlers-live.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        lastErr = undefined;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        lastErr = err;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (lastErr) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

function createStubHttpServer(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((res) => {
    const srv = createServer((_req, resp) => {
      resp.writeHead(200, {
        'content-type': 'text/html',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
      });
      resp.end('<html><body>ok</body></html>');
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      res({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

describe('LiveSessionManager & Chromium Profiles', () => {
  it('builds exact hardware and software Chromium args matching playwright.config.ts', () => {
    const hwWin = buildChromiumLaunchArgs('hardware', 'win32');
    expect(hwWin).toContain('--enable-unsafe-webgpu');
    expect(hwWin).toContain('--use-angle=d3d11');
    expect(hwWin).not.toContain('--no-sandbox');

    const hwLinuxDesktop = buildChromiumLaunchArgs('hardware', 'linux', {
      env: {},
      inContainer: false,
    });
    expect(hwLinuxDesktop).toContain('--use-angle=vulkan');
    expect(hwLinuxDesktop).toContain('--enable-features=Vulkan');
    expect(hwLinuxDesktop).not.toContain('--no-sandbox');

    const hwLinuxCi = buildChromiumLaunchArgs('hardware', 'linux', {
      env: { CI: 'true' },
      existsFn: () => false,
    });
    expect(hwLinuxCi).toContain('--use-angle=vulkan');
    expect(hwLinuxCi).toContain('--no-sandbox');

    const swMacContainer = buildChromiumLaunchArgs('software', 'darwin', {
      env: {},
      existsFn: (p) => p === '/.dockerenv',
    });
    expect(swMacContainer).toContain('--no-sandbox');

    const swWin = buildChromiumLaunchArgs('software', 'win32', { inContainer: true });
    expect(swWin).toContain('--use-gl=angle');
    expect(swWin).toContain('--use-angle=swiftshader');
    expect(swWin).toContain('--enable-unsafe-swiftshader');
    expect(swWin).not.toContain('--no-sandbox');
  });

  it('verifies COOP/COEP, worker-sab, audioHost, and respawns cleanly on 3D<->2D or deviceLost', async () => {
    const ws = makeTempDir('gerry-mcp-live-');
    const dataDir = makeTempDir('gerry-mcp-live-data-');
    const srv = await createStubHttpServer();

    try {
      const sandbox = new WorkspaceRootRegistry({ workspaces: [ws] });
      const reaper = new ProcessReaper(dataDir);

      let simDeviceLost = false;
      let simIsolated = true;
      let simAudioAvailable = true;
      let pageCounter = 0;

      const makeMockPage = (): PlaywrightPageLike => {
        const myId = ++pageCounter;
        let closed = false;
        return {
          goto: vi.fn(async () => {}),
          addInitScript: vi.fn(async () => {}),
          waitForFunction: vi.fn(async () => {}),
          evaluate: vi.fn(async (fn: any, arg?: any) => {
            const src = fn.toString();
            if (src.includes('__MCP_CSP_VIOLATIONS__')) return [];
            if (src.includes('crossOriginIsolated')) {
              return {
                ok: true,
                crossOriginIsolated: simIsolated,
                hostMode: simIsolated ? 'worker-sab' : 'main-fallback',
                backend: 'webgl2',
                simdTier: 'simd128',
                audioAvailable: simAudioAvailable,
                audioHostAvailable: simAudioAvailable,
                audioContextState: simAudioAvailable ? 'running' : 'unavailable',
              };
            }
            if (src.includes('executeInspectQuery') || arg?.type === 'renderBreakdown') {
              return { deviceLost: simDeviceLost, visibleInstances: 4, activeBuckets: 1 };
            }
            return { pageId: myId };
          }) as unknown as PlaywrightPageLike['evaluate'],
          screenshot: vi.fn(async () => Buffer.from([1, 2, 3])),
          setViewportSize: vi.fn(async () => {}),
          viewportSize: () => ({ width: 1280, height: 720 }),
          on: vi.fn(),
          close: vi.fn(async () => {
            closed = true;
          }),
          isClosed: () => closed,
        };
      };

      const mockPlaywright: PlaywrightModuleLike = {
        chromium: {
          launch: vi.fn(async () => ({
            newContext: vi.fn(async () => ({
              newPage: vi.fn(async () => makeMockPage()),
              close: vi.fn(async () => {}),
            })),
            close: vi.fn(async () => {}),
          })),
        },
      };

      const mgr = new LiveSessionManager({
        sandbox,
        reaper,
        loadPlaywrightImpl: async () => mockPlaywright,
      });

      const session = await mgr.start({
        sessionId: 'live-test-1',
        workspaceDir: ws,
        mode: 'url',
        url: srv.url,
        gpu: 'software',
        dim: 3,
      });

      const status1 = await session.getStatus();
      expect(status1.crossOriginIsolated).toBe(true);
      expect(status1.hostMode).toBe('worker-sab');
      expect(status1.audioHostAvailable).toBe(true);
      expect(status1.respawnCount).toBe(0);

      // Simulate deviceLost -> ensureHealthy respawns tab cleanly
      simDeviceLost = true;
      await session.ensureHealthy(3);
      simDeviceLost = false;
      const status2 = await session.getStatus();
      expect(status2.respawnCount).toBe(1);

      // Simulate 3D -> 2D dim switch -> respawns tab cleanly
      await session.ensureHealthy(2);
      const status3 = await session.getStatus();
      expect(status3.respawnCount).toBe(2);
      expect(status3.dim).toBe(2);

      // Rejects non-loopback URLs
      await expect(
        mgr.start({
          sessionId: 'bad-url',
          workspaceDir: ws,
          mode: 'url',
          url: 'http://example.com:8080/',
        }),
      ).rejects.toThrow(/non-loopback/i);

      // Rejects missing COOP/COEP when not forceModeB
      simIsolated = false;
      await expect(
        mgr.start({
          sessionId: 'no-coop',
          workspaceDir: ws,
          mode: 'url',
          url: srv.url,
        }),
      ).rejects.toThrow(LiveSessionError);
      simIsolated = true;

      // Rejects silent audio fallback unless allowSilentAudioFallback
      simAudioAvailable = false;
      await expect(
        mgr.start({
          sessionId: 'no-audio',
          workspaceDir: ws,
          mode: 'url',
          url: srv.url,
        }),
      ).rejects.toThrow(/silent transport/i);
      simAudioAvailable = true;

      await mgr.stopAll();
      expect(mgr.list()).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  it('resolves Vite 8 bin via vite/package.json even when exports omits ./bin/vite.js, and toggle_hud calls session.toggleHud()', async () => {
    const ws = makeTempDir('gerry-mcp-vite8-');
    const dataDir = makeTempDir('gerry-mcp-vite8-data-');
    const appDir = join(ws, 'app');
    const viteDir = join(ws, 'node_modules', 'vite');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(viteDir, 'bin'), { recursive: true });
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'vite8-ws', private: true }));
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'vite8-app', private: true }));
    writeFileSync(
      join(viteDir, 'package.json'),
      JSON.stringify({
        name: 'vite',
        version: '8.4.6',
        type: 'module',
        bin: { vite: 'bin/vite.js' },
        exports: {
          '.': './index.js',
          './package.json': './package.json',
        },
      }),
    );
    writeFileSync(join(viteDir, 'index.js'), 'export default {};\n');
    // Fake Vite CLI that listens on --port and serves COOP/COEP
    writeFileSync(
      join(viteDir, 'bin', 'vite.js'),
      `import { createServer } from 'node:http';
const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const port = Number(portIdx >= 0 ? args[portIdx + 1] : 0);
const srv = createServer((_req, res) => {
  res.writeHead(200, {
    'content-type': 'text/html',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
  });
  res.end('<html><body>vite8</body></html>');
});
srv.listen(port, '127.0.0.1');
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`,
    );

    const toggleHudSpy = vi.fn(() => ({ ok: true, hudEnabled: false, paused: false }));
    const setOverlaysSpy = vi.fn();

    const makeMockPage = (): PlaywrightPageLike => {
      let closed = false;
      return {
        goto: vi.fn(async () => {}),
        addInitScript: vi.fn(async () => {}),
        route: vi.fn(async () => {}),
        waitForFunction: vi.fn(async () => {}),
        evaluate: vi.fn(async (fn: any, arg?: any) => {
          const src = fn.toString();
          if (src.includes('__MCP_CSP_VIOLATIONS__')) return [];
          if (src.includes('crossOriginIsolated')) {
            return {
              ok: true,
              crossOriginIsolated: true,
              hostMode: 'worker-sab',
              backend: 'webgl2',
              simdTier: 'simd128',
              audioAvailable: true,
              audioHostAvailable: true,
              audioContextState: 'running',
            };
          }
          if (src.includes('toggleHud')) return toggleHudSpy();
          if (src.includes('setOverlaysVisible')) {
            setOverlaysSpy(arg);
            return undefined;
          }
          if (src.includes('executeInspectQuery') || arg?.type === 'renderBreakdown') {
            return { deviceLost: false, visibleInstances: 4, activeBuckets: 1 };
          }
          return {};
        }) as unknown as PlaywrightPageLike['evaluate'],
        screenshot: vi.fn(async () => Buffer.from([1, 2, 3])),
        setViewportSize: vi.fn(async () => {}),
        viewportSize: () => ({ width: 1280, height: 720 }),
        on: vi.fn(),
        close: vi.fn(async () => {
          closed = true;
        }),
        isClosed: () => closed,
      };
    };

    const mockPlaywright: PlaywrightModuleLike = {
      chromium: {
        launch: vi.fn(async () => ({
          newContext: vi.fn(async () => ({
            newPage: vi.fn(async () => makeMockPage()),
            close: vi.fn(async () => {}),
          })),
          close: vi.fn(async () => {}),
        })),
      },
    };

    const ctx = new GerryMcpContext({ workspaces: [ws], cwd: ws, dataDir });
    // Replace liveManager via ctx constructor? Better: start on liveManager created with mock or directly test handleLiveControl with mocked ctx
    const mgr = new LiveSessionManager({
      sandbox: ctx.workspaceRoots,
      reaper: ctx.reaper,
      loadPlaywrightImpl: async () => mockPlaywright,
    });
    const session = await mgr.start({
      sessionId: 'vite8-dev',
      workspaceDir: ws,
      appDir,
      mode: 'dev',
      gpu: 'software',
    });
    expect(session.sessionId).toBe('vite8-dev');

    try {
      // Attach session handle via liveManager mock lookup for handleLiveControl
      const fakeCtx = Object.create(ctx) as GerryMcpContext;
      Object.defineProperty(fakeCtx, 'liveManager', { value: mgr });

      const toggleRes = await handleLiveControl(fakeCtx, {
        op: 'toggle_hud',
        sessionId: 'vite8-dev',
      });
      expect(toggleRes.isError).toBeUndefined();
      expect(toggleHudSpy).toHaveBeenCalledTimes(1);
      expect((toggleRes.structuredContent as { summary: { hudEnabled?: boolean } }).summary.hudEnabled).toBe(false);

      const explicitRes = await handleLiveControl(fakeCtx, {
        op: 'toggle_hud',
        sessionId: 'vite8-dev',
        hud: false,
      });
      expect(explicitRes.isError).toBeUndefined();
      expect(setOverlaysSpy).toHaveBeenCalledWith({ hud: false });
    } finally {
      await mgr.stopAll();
      await ctx.dispose();
    }
  }, 15_000);
});

interface StubLaunchRecord {
  readonly tag: string;
  readonly selfPath: string;
  readonly opts: Record<string, unknown>;
}

async function startLoopbackCoopCoepServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const srv = createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      Connection: 'close',
    });
    res.end('<!doctype html><html><body>stub</body></html>');
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    srv.once('error', rejectReady);
    srv.listen(0, '127.0.0.1', () => resolveReady());
  });
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () =>
      new Promise<void>((resolveClose) => {
        srv.close(() => resolveClose());
        srv.closeAllConnections?.();
      }),
  };
}

function writeStubPlaywrightCorePackage(
  pkgDir: string,
  options: { readonly format: 'cjs' | 'esm'; readonly markerKey: string; readonly tag: string },
): void {
  mkdirSync(pkgDir, { recursive: true });
  const entryName = options.format === 'esm' ? 'index.mjs' : 'index.cjs';
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      name: 'playwright-core',
      version: '1.59.1',
      main: `./${entryName}`,
      exports: { '.': `./${entryName}` },
    }),
    'utf8',
  );

  const factorySrc = `(markerKey, tag, selfPath) => ({
    async launch(opts) {
      const g = globalThis;
      const list = Array.isArray(g[markerKey]) ? g[markerKey] : (g[markerKey] = []);
      list.push({ tag, selfPath, opts });
      const fakePage = {
        async goto() { return null; },
        async evaluate() {
          return {
            ok: true,
            crossOriginIsolated: true,
            hostMode: 'worker-sab',
            backend: 'webgpu',
            simdTier: 'relaxed-simd',
            audioAvailable: true,
            audioContextState: 'running',
          };
        },
        async addInitScript() {},
        async waitForFunction() { return true; },
        async screenshot() { return Buffer.from([0x89, 0x50, 0x4e, 0x47]); },
        async setViewportSize() {},
        viewportSize() { return { width: 1280, height: 720 }; },
        on() {},
        async close() {},
        isClosed() { return false; },
      };
      const fakeContext = {
        async newPage() { return fakePage; },
        async close() {},
      };
      return {
        async newContext() { return fakeContext; },
        async close() {},
        process() { return null; },
      };
    },
  })`;

  const body =
    options.format === 'esm'
      ? `import { fileURLToPath } from 'node:url';\nexport const chromium = (${factorySrc})(${JSON.stringify(options.markerKey)}, ${JSON.stringify(options.tag)}, fileURLToPath(import.meta.url));\n`
      : `'use strict';\nmodule.exports = { chromium: (${factorySrc})(${JSON.stringify(options.markerKey)}, ${JSON.stringify(options.tag)}, __filename) };\n`;
  writeFileSync(join(pkgDir, entryName), body, 'utf8');
}

function createDirLink(targetDir: string, linkPath: string): void {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(resolve(targetDir), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

async function withIsolatedNodePath<T>(fn: () => Promise<T>): Promise<T> {
  const modBuiltin = (await import('node:module')).default as unknown as {
    _initPaths?: () => void;
  };
  const hadNodePath = Object.prototype.hasOwnProperty.call(process.env, 'NODE_PATH');
  const prevNodePath = process.env.NODE_PATH;
  delete process.env.NODE_PATH;
  modBuiltin._initPaths?.();
  try {
    return await fn();
  } finally {
    if (hadNodePath && prevNodePath !== undefined) {
      process.env.NODE_PATH = prevNodePath;
    } else {
      delete process.env.NODE_PATH;
    }
    modBuiltin._initPaths?.();
  }
}

describe('loadPlaywright pnpm transitive resolution', () => {
  it('resolves playwright-core transitively via @playwright/test -> playwright in a pnpm .pnpm store without root playwright-core', async () => {
    const ws = makeTempDir('gerry-pw-pnpm-');
    const dataDir = makeTempDir('gerry-pw-pnpm-data-');
    const markerKey = `__GERRY_PW_MARKER_${Date.now()}_${Math.random().toString(36).slice(2)}__`;

    // Root package.json only depends on @playwright/test; playwright and playwright-core are NOT direct deps at root.
    writeFileSync(
      join(ws, 'package.json'),
      JSON.stringify({
        name: 'pnpm-pw-workspace',
        private: true,
        devDependencies: { '@playwright/test': '1.59.1' },
      }),
      'utf8',
    );

    const pnpmRoot = join(ws, 'node_modules', '.pnpm');
    const pwTestStorePkg = join(pnpmRoot, '@playwright+test@1.59.1', 'node_modules', '@playwright', 'test');
    const pwStorePkg = join(pnpmRoot, 'playwright@1.59.1', 'node_modules', 'playwright');
    const pwCoreStorePkg = join(pnpmRoot, 'playwright-core@1.59.1', 'node_modules', 'playwright-core');

    mkdirSync(pwTestStorePkg, { recursive: true });
    writeFileSync(
      join(pwTestStorePkg, 'package.json'),
      JSON.stringify({
        name: '@playwright/test',
        version: '1.59.1',
        main: './index.cjs',
        exports: { '.': './index.cjs', './package.json': './package.json' },
      }),
      'utf8',
    );
    writeFileSync(join(pwTestStorePkg, 'index.cjs'), 'module.exports = {};\n', 'utf8');

    mkdirSync(pwStorePkg, { recursive: true });
    writeFileSync(
      join(pwStorePkg, 'package.json'),
      JSON.stringify({
        name: 'playwright',
        version: '1.59.1',
        main: './index.cjs',
        exports: { '.': './index.cjs', './package.json': './package.json' },
      }),
      'utf8',
    );
    writeFileSync(join(pwStorePkg, 'index.cjs'), 'module.exports = {};\n', 'utf8');

    writeStubPlaywrightCorePackage(pwCoreStorePkg, {
      format: 'cjs',
      markerKey,
      tag: 'pnpm-at-playwright-test-transitive-core',
    });

    // Strict pnpm store links:
    // - ws/node_modules/@playwright/test -> .pnpm/@playwright+test/node_modules/@playwright/test
    // - .pnpm/@playwright+test/node_modules/playwright -> .pnpm/playwright/node_modules/playwright (NO playwright-core sibling here)
    // - .pnpm/playwright/node_modules/playwright-core -> .pnpm/playwright-core/node_modules/playwright-core
    createDirLink(pwTestStorePkg, join(ws, 'node_modules', '@playwright', 'test'));
    createDirLink(
      pwStorePkg,
      join(pnpmRoot, '@playwright+test@1.59.1', 'node_modules', 'playwright'),
    );
    createDirLink(
      pwCoreStorePkg,
      join(pnpmRoot, 'playwright@1.59.1', 'node_modules', 'playwright-core'),
    );

    const srv = await startLoopbackCoopCoepServer();
    const reaper = new ProcessReaper(dataDir);
    const mgr = new LiveSessionManager({
      sandbox: new WorkspaceRootRegistry({ workspaces: [ws] }),
      reaper,
      // Explicitly omit loadPlaywrightImpl so real loadPlaywright(workspaceDir, appDir) executes.
    });

    try {
      const handle = await withIsolatedNodePath(() =>
        mgr.start({
          sessionId: 'pnpm-transitive-pw',
          workspaceDir: ws,
          mode: 'url',
          url: srv.url,
          gpu: 'software',
          timeoutMs: 2_000,
        }),
      );
      expect(handle.sessionId).toBe('pnpm-transitive-pw');

      const records = (globalThis as Record<string, unknown>)[markerKey] as
        | StubLaunchRecord[]
        | undefined;
      expect(records).toBeDefined();
      expect(records).toHaveLength(1);
      expect(records?.[0]?.tag).toBe('pnpm-at-playwright-test-transitive-core');
      expect(records?.[0]?.selfPath).toContain('playwright-core@1.59.1');
      expect(records?.[0]?.opts).toEqual({
        headless: true,
        args: buildChromiumLaunchArgs('software'),
      });
    } finally {
      delete (globalThis as Record<string, unknown>)[markerKey];
      await mgr.stopAll();
      await reaper.reapAll('test-end');
      await srv.close();
    }
  });

  it('prefers appDir playwright -> playwright-core ESM export when workspace root has no playwright deps', async () => {
    const ws = makeTempDir('gerry-pw-appdir-');
    const appDir = join(ws, 'apps', 'game');
    const dataDir = makeTempDir('gerry-pw-appdir-data-');
    const markerKey = `__GERRY_PW_APPDIR_MARKER_${Date.now()}_${Math.random().toString(36).slice(2)}__`;

    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'root-no-pw', private: true }), 'utf8');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'package.json'),
      JSON.stringify({ name: 'app-with-pw', private: true, dependencies: { playwright: '1.59.1' } }),
      'utf8',
    );

    const pwDir = join(appDir, 'node_modules', 'playwright');
    mkdirSync(pwDir, { recursive: true });
    writeFileSync(
      join(pwDir, 'package.json'),
      JSON.stringify({
        name: 'playwright',
        version: '1.59.1',
        main: './index.mjs',
        exports: { '.': './index.mjs', './package.json': './package.json' },
      }),
      'utf8',
    );
    writeFileSync(join(pwDir, 'index.mjs'), 'export default {};\n', 'utf8');

    writeStubPlaywrightCorePackage(join(pwDir, 'node_modules', 'playwright-core'), {
      format: 'esm',
      markerKey,
      tag: 'appdir-playwright-esm-core',
    });

    const srv = await startLoopbackCoopCoepServer();
    const reaper = new ProcessReaper(dataDir);
    const mgr = new LiveSessionManager({
      sandbox: new WorkspaceRootRegistry({ workspaces: [ws] }),
      reaper,
    });

    try {
      const handle = await withIsolatedNodePath(() =>
        mgr.start({
          sessionId: 'appdir-esm-pw',
          workspaceDir: ws,
          appDir,
          mode: 'url',
          url: srv.url,
          gpu: 'software',
          timeoutMs: 2_000,
        }),
      );
      expect(handle.sessionId).toBe('appdir-esm-pw');

      const records = (globalThis as Record<string, unknown>)[markerKey] as
        | StubLaunchRecord[]
        | undefined;
      expect(records).toBeDefined();
      expect(records).toHaveLength(1);
      expect(records?.[0]?.tag).toBe('appdir-playwright-esm-core');
      expect(records?.[0]?.selfPath).toContain(join('apps', 'game'));
    } finally {
      delete (globalThis as Record<string, unknown>)[markerKey];
      await mgr.stopAll();
      await reaper.reapAll('test-end');
      await srv.close();
    }
  });
});
