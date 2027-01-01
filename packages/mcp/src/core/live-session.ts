import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  assertLoopbackUrl,
  isLoopbackUrl,
  redactSecrets,
  sanitizeChildEnv,
  WorkspaceRootRegistry,
} from '../security/sandbox.js';
import {
  acquireConcurrencySlot,
  allocateEphemeralLoopbackPort,
  ProcessReaper,
  reapProcessTree,
  registerSlotChildPid,
  waitForChildExit,
  type AcquiredSlotHandle,
} from '../session/reaper.js';
import type { LookPresetName } from '../tools/schemas.js';

export type LiveMode = 'dev' | 'preview' | 'url';
export type { LookPresetName };
export type GpuProfile = 'hardware' | 'software';
export type VisualDebugMode =
  | 'pbr'
  | 'wireframe'
  | 'collider-mismatch'
  | 'spatial-oracle'
  | 'nav-ai'
  | 'frustum-lod-cull'
  | 'gbuffer-isolation'
  | 'audio-spheres';

export interface LiveSessionLaunchOptions {
  readonly sessionId?: string;
  readonly workspaceDir: string;
  readonly appDir?: string;
  readonly mode?: LiveMode;
  readonly url?: string;
  readonly gpu?: GpuProfile;
  readonly dim?: 2 | 3;
  readonly seed?: number;
  readonly visualProof?: boolean | VisualDebugMode;
  readonly forceModeB?: boolean;
  readonly forceWebGL?: boolean;
  readonly allowSilentAudioFallback?: boolean;
  readonly queryParams?: Readonly<Record<string, string>>;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface LiveConsoleBuffers {
  readonly consoleErrors: readonly string[];
  readonly consoleWarnings: readonly string[];
  readonly pageErrors: readonly string[];
  readonly cspViolations: readonly string[];
  readonly failedRequests: readonly string[];
}

export interface LiveSessionStatus {
  readonly sessionId: string;
  readonly mode: LiveMode;
  readonly gpu: GpuProfile;
  readonly url: string;
  readonly dim?: 2 | 3;
  readonly crossOriginIsolated: boolean;
  readonly hostMode: string;
  readonly backend: string;
  readonly simdTier: string;
  readonly audioHostAvailable: boolean;
  readonly audioContextState: string;
  readonly coopCoepHeaders: {
    readonly coop: string | null;
    readonly coep: string | null;
  };
  readonly crashed: boolean;
  readonly deviceLost: boolean;
  readonly respawnCount: number;
  readonly buffers: LiveConsoleBuffers;
}

export class LiveSessionError extends Error {
  public readonly code: string;
  public readonly fix?: string;

  public constructor(code: string, message: string, fix?: string) {
    super(message);
    this.name = 'LiveSessionError';
    this.code = code;
    this.fix = fix;
  }
}

export interface PlaywrightPageLike {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  evaluate<R, A = void>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  addInitScript(fn: () => void): Promise<void>;
  waitForFunction<A = void>(
    fn: (arg: A) => unknown,
    arg?: A,
    opts?: { timeout?: number },
  ): Promise<unknown>;
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  viewportSize(): { width: number; height: number } | null;
  route?(
    url: string | RegExp | ((u: URL) => boolean),
    handler: (route: {
      request(): { url(): string };
      continue(): Promise<void>;
      abort(errorCode?: string): Promise<void>;
    }) => Promise<void> | void,
  ): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): void;
  close(): Promise<void>;
  isClosed(): boolean;
  keyboard?: {
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  mouse?: {
    click(x: number, y: number): Promise<void>;
    move(x: number, y: number): Promise<void>;
  };
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(opts?: Record<string, unknown>): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
  process?(): ChildProcess | null;
}

export interface PlaywrightModuleLike {
  readonly chromium: {
    launch(opts: Record<string, unknown>): Promise<PlaywrightBrowserLike>;
  };
}

export function isCiOrContainerEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  existsFn: (path: string) => boolean = existsSync,
): boolean {
  const ci = env.CI?.trim().toLowerCase();
  if (ci && ci !== '0' && ci !== 'false') {
    return true;
  }
  if (typeof env.container === 'string' && env.container.trim().length > 0) {
    return true;
  }
  try {
    return existsFn('/.dockerenv') || existsFn('/.containerenv');
  } catch {
    return false;
  }
}

/**
 * Exact Chromium launch args matching `playwright.config.ts` (`hardware-gpu` vs `ci-software`).
 * Gates `--no-sandbox` strictly behind CI / container environments rather than enabling it
 * unconditionally on macOS/Linux desktops.
 */
export function buildChromiumLaunchArgs(
  gpu: GpuProfile,
  platform: NodeJS.Platform = process.platform,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly inContainer?: boolean;
    readonly existsFn?: (path: string) => boolean;
  } = {},
): string[] {
  const isWindows = platform === 'win32';
  const useNoSandbox =
    !isWindows &&
    (options.inContainer ??
      isCiOrContainerEnvironment(options.env ?? process.env, options.existsFn ?? existsSync));
  const sandboxFlags = useNoSandbox ? ['--no-sandbox'] : [];
  const common = [
    '--headless=new',
    '--ignore-gpu-blocklist',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=LocalNetworkAccessChecks',
  ];
  if (gpu === 'hardware') {
    return [
      ...common.slice(0, 1),
      '--enable-unsafe-webgpu',
      ...common.slice(1),
      ...(isWindows
        ? ['--use-angle=d3d11']
        : ['--use-angle=vulkan', '--enable-features=Vulkan', ...sandboxFlags]),
    ];
  }
  return [
    ...common.slice(0, 1),
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    ...common.slice(1),
    ...sandboxFlags,
  ];
}

export function resolveViteBinPath(appDir: string, workspaceDir: string): string {
  const pkgAnchorCandidates = [
    resolve(appDir, 'package.json'),
    resolve(workspaceDir, 'package.json'),
    resolve(process.cwd(), 'package.json'),
  ];

  const tryResolveFromRequire = (req: ReturnType<typeof createRequire>): string | null => {
    try {
      const vitePkgJsonPath = req.resolve('vite/package.json');
      if (existsSync(vitePkgJsonPath)) {
        const pkgDir = dirname(vitePkgJsonPath);
        try {
          const pkg = JSON.parse(readFileSync(vitePkgJsonPath, 'utf8')) as {
            bin?: string | Record<string, string>;
          };
          const binRel =
            typeof pkg.bin === 'string'
              ? pkg.bin
              : pkg.bin && typeof pkg.bin === 'object'
                ? pkg.bin.vite
                : undefined;
          if (binRel) {
            const candidate = resolve(pkgDir, binRel);
            if (existsSync(candidate)) return candidate;
          }
        } catch {
          // fallback to default bin path below
        }
        const defaultBin = resolve(pkgDir, 'bin/vite.js');
        if (existsSync(defaultBin)) return defaultBin;
      }
    } catch {
      // ignore and try direct/fallback resolution below
    }
    try {
      const resolvedMain = req.resolve('vite');
      let cur = dirname(resolvedMain);
      for (let i = 0; i < 6; i++) {
        const pkgJson = resolve(cur, 'package.json');
        if (existsSync(pkgJson)) {
          try {
            const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
              name?: string;
              bin?: string | Record<string, string>;
            };
            if (pkg.name === 'vite') {
              const binRel =
                typeof pkg.bin === 'string'
                  ? pkg.bin
                  : pkg.bin && typeof pkg.bin === 'object'
                    ? pkg.bin.vite
                    : 'bin/vite.js';
              const candidate = resolve(cur, binRel ?? 'bin/vite.js');
              if (existsSync(candidate)) return candidate;
            }
          } catch {
            // keep walking up
          }
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    } catch {
      // ignore
    }
    try {
      const legacy = req.resolve('vite/bin/vite.js');
      if (existsSync(legacy)) return legacy;
    } catch {
      // ignore
    }
    return null;
  };

  for (const pkgPath of pkgAnchorCandidates) {
    if (!existsSync(pkgPath)) continue;
    try {
      const hit = tryResolveFromRequire(createRequire(pkgPath));
      if (hit) return hit;
    } catch {
      // try next candidate
    }
  }
  try {
    const hit = tryResolveFromRequire(createRequire(import.meta.url));
    if (hit) return hit;
  } catch {
    // ignore
  }
  throw new LiveSessionError(
    'GE_MCP_VITE_NOT_FOUND',
    `Could not resolve Vite CLI binary ('vite/package.json' -> bin) from '${appDir}' or '${workspaceDir}'.`,
    'Ensure Vite is installed in the workspace or pass mode="url" with an already-running loopback server.',
  );
}

function isAllowedBrowserRequestUrl(rawUrl: string): boolean {
  if (
    rawUrl.startsWith('about:') ||
    rawUrl.startsWith('data:') ||
    rawUrl.startsWith('blob:')
  ) {
    return true;
  }
  if (rawUrl.startsWith('http://')) {
    return isLoopbackUrl(rawUrl);
  }
  return false;
}

async function installLoopbackRouteGuard(
  page: PlaywrightPageLike,
  onBlocked: (url: string) => void,
): Promise<void> {
  if (typeof page.route !== 'function') return;
  await page.route('**/*', (route) => {
    const reqUrl = route.request().url();
    if (isAllowedBrowserRequestUrl(reqUrl)) {
      return route.continue();
    }
    onBlocked(reqUrl);
    return route.abort('blockedbyclient');
  });
}

async function waitForLoopbackHttpReady(
  url: string,
  child: ChildProcess | null,
  timeoutMs: number,
  stderrTail: () => string,
): Promise<{ coop: string | null; coep: string | null }> {
  assertLoopbackUrl(url);
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new LiveSessionError(
        'GE_MCP_VITE_EXITED',
        `Vite server exited prematurely with code ${child.exitCode}: ${stderrTail()}`,
      );
    }
    try {
      let currentUrl = url;
      let resp: Response | null = null;
      for (let hop = 0; hop < 4; hop++) {
        assertLoopbackUrl(currentUrl);
        resp = await fetch(currentUrl, { method: 'GET', redirect: 'manual' });
        if (resp.status >= 300 && resp.status < 400) {
          const location = resp.headers.get('location');
          if (!location) {
            throw new LiveSessionError(
              'GE_SANDBOX_URL_INVALID',
              `Redirect (${resp.status}) missing Location header.`,
            );
          }
          currentUrl = assertLoopbackUrl(new URL(location, currentUrl).toString()).toString();
          continue;
        }
        break;
      }
      if (resp && resp.status >= 200 && resp.status < 400) {
        return {
          coop: resp.headers.get('cross-origin-opener-policy'),
          coep: resp.headers.get('cross-origin-embedder-policy'),
        };
      }
      lastError = resp ? `HTTP ${resp.status}` : 'no response';
    } catch (err) {
      if (err instanceof Error && err.name === 'SandboxSecurityError') {
        throw err;
      }
      lastError = err instanceof Error ? err.message : String(err);
    }
    await delay(150);
  }
  throw new LiveSessionError(
    'GE_MCP_VITE_TIMEOUT',
    `Timed out waiting for Vite server at ${url} (${lastError}). Tail: ${stderrTail()}`,
  );
}

function buildInspectorUrl(baseUrl: string, opts: LiveSessionLaunchOptions): string {
  const parsed = assertLoopbackUrl(baseUrl);
  parsed.searchParams.set('inspector', '1');
  if (opts.visualProof === true) {
    parsed.searchParams.set('visualProof', '1');
  } else if (typeof opts.visualProof === 'string') {
    parsed.searchParams.set('visualProof', opts.visualProof);
  }
  if (opts.dim !== undefined) {
    parsed.searchParams.set('dim', String(opts.dim));
  }
  if (opts.seed !== undefined) {
    parsed.searchParams.set('seed', String(opts.seed >>> 0));
  }
  if (opts.forceModeB) {
    parsed.searchParams.set('forceModeB', '1');
  }
  if (opts.forceWebGL) {
    parsed.searchParams.set('forceWebGL', '1');
  }
  if (opts.queryParams) {
    for (const [k, v] of Object.entries(opts.queryParams)) {
      parsed.searchParams.set(k, v);
    }
  }
  return parsed.toString();
}

function pushBounded(arr: string[], item: string, maxLen = 200): void {
  arr.push(redactSecrets(item));
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

export class LiveSessionHandle {
  public readonly sessionId: string;
  public readonly mode: LiveMode;
  public readonly gpu: GpuProfile;
  public readonly workspaceDir: string;
  private currentUrl: string;
  private currentDim: 2 | 3 | undefined;
  private readonly launchOpts: LiveSessionLaunchOptions;
  private readonly browser: PlaywrightBrowserLike;
  private readonly context: PlaywrightContextLike;
  private page: PlaywrightPageLike;
  private helperPage: PlaywrightPageLike | null = null;
  private readonly viteProc: ChildProcess | null;
  private readonly slotHandle: AcquiredSlotHandle;
  private readonly reaper: ProcessReaper;
  private readonly consoleErrors: string[] = [];
  private readonly consoleWarnings: string[] = [];
  private readonly pageErrors: string[] = [];
  private readonly cspViolations: string[] = [];
  private readonly failedRequests: string[] = [];
  private readonly onClosed?: () => void;
  private coopCoepHeaders: { coop: string | null; coep: string | null };
  private crashed = false;
  private respawnCount = 0;
  private disposed = false;

  public constructor(params: {
    sessionId: string;
    mode: LiveMode;
    gpu: GpuProfile;
    workspaceDir: string;
    url: string;
    dim?: 2 | 3;
    launchOpts: LiveSessionLaunchOptions;
    browser: PlaywrightBrowserLike;
    context: PlaywrightContextLike;
    page?: PlaywrightPageLike;
    viteProc: ChildProcess | null;
    slotHandle: AcquiredSlotHandle;
    reaper: ProcessReaper;
    coopCoepHeaders: { coop: string | null; coep: string | null };
    initialFailedRequests?: readonly string[];
    onClosed?: () => void;
  }) {
    this.sessionId = params.sessionId;
    this.mode = params.mode;
    this.gpu = params.gpu;
    this.workspaceDir = params.workspaceDir;
    this.currentUrl = params.url;
    this.currentDim = params.dim;
    this.launchOpts = params.launchOpts;
    this.browser = params.browser;
    this.context = params.context;
    this.page = params.page!;
    this.viteProc = params.viteProc;
    this.slotHandle = params.slotHandle;
    this.reaper = params.reaper;
    this.coopCoepHeaders = params.coopCoepHeaders;
    this.onClosed = params.onClosed;
    if (params.initialFailedRequests) {
      for (const reqItem of params.initialFailedRequests) {
        pushBounded(this.failedRequests, reqItem);
      }
    }
    this.attachPageListeners(this.page);
  }

  public recordFailedRequest(entry: string): void {
    pushBounded(this.failedRequests, entry);
  }

  private touch(): void {
    this.slotHandle.touch();
    this.reaper.touchSession(this.sessionId);
    if (this.viteProc?.pid) {
      this.reaper.touchSession(`${this.sessionId}-vite`);
    }
  }

  private attachPageListeners(page: PlaywrightPageLike): void {
    page.on('pageerror', (err: Error) => {
      pushBounded(this.pageErrors, `pageerror: ${err?.message ?? String(err)}`);
    });
    page.on('console', (msg: { type(): string; text(): string }) => {
      const kind = msg.type();
      const text = msg.text();
      if (kind === 'error') {
        pushBounded(this.consoleErrors, text);
      } else if (kind === 'warning') {
        pushBounded(this.consoleWarnings, text);
      }
    });
    page.on('response', (res: { status(): number; url(): string }) => {
      if (res.status() >= 400) {
        pushBounded(this.failedRequests, `${res.status()} ${res.url()}`);
      }
    });
    page.on('crash', () => {
      this.crashed = true;
      pushBounded(this.pageErrors, 'pageerror: Renderer tab crashed');
    });
  }

  public get url(): string {
    return this.currentUrl;
  }

  public get dim(): 2 | 3 | undefined {
    return this.currentDim;
  }

  public async getBuffers(): Promise<LiveConsoleBuffers> {
    if (!this.page.isClosed()) {
      try {
        const pageCsp = await this.page.evaluate(() => {
          const w = window as unknown as { __MCP_CSP_VIOLATIONS__?: string[] };
          return Array.isArray(w.__MCP_CSP_VIOLATIONS__) ? [...w.__MCP_CSP_VIOLATIONS__] : [];
        });
        for (const item of pageCsp) {
          if (!this.cspViolations.includes(item)) {
            pushBounded(this.cspViolations, item);
          }
        }
      } catch {
        // page may have navigated or closed
      }
    }
    return {
      consoleErrors: [...this.consoleErrors],
      consoleWarnings: [...this.consoleWarnings],
      pageErrors: [...this.pageErrors],
      cspViolations: [...this.cspViolations],
      failedRequests: [...this.failedRequests],
    };
  }

  public clearBuffers(): void {
    this.consoleErrors.length = 0;
    this.consoleWarnings.length = 0;
    this.pageErrors.length = 0;
    this.cspViolations.length = 0;
    this.failedRequests.length = 0;
  }

  /**
   * Returns (and lazily creates) an isolated `about:blank` Playwright helper page
   * in the same browser context for `Compositor` canvas/PNG operations.
   */
  public async getCompositorHelperPage(): Promise<PlaywrightPageLike> {
    if (this.disposed) {
      throw new LiveSessionError('GE_MCP_SESSION_DISPOSED', 'Live session has been disposed.');
    }
    if (this.helperPage && !this.helperPage.isClosed()) {
      return this.helperPage;
    }
    const helper = await this.context.newPage();
    await helper.goto('about:blank');
    this.helperPage = helper;
    return helper;
  }

  public async respawnTab(options: {
    readonly url?: string;
    readonly dim?: 2 | 3;
    readonly seed?: number;
    readonly visualProof?: boolean | VisualDebugMode;
    readonly timeoutMs?: number;
  } = {}): Promise<LiveSessionStatus> {
    if (this.disposed) {
      throw new LiveSessionError('GE_MCP_SESSION_DISPOSED', 'Live session has been disposed.');
    }
    this.touch();
    const nextDim = options.dim ?? this.currentDim;
    const nextOpts: LiveSessionLaunchOptions = {
      ...this.launchOpts,
      ...(nextDim !== undefined ? { dim: nextDim } : {}),
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      ...(options.visualProof !== undefined ? { visualProof: options.visualProof } : {}),
    };
    const nextUrl = buildInspectorUrl(options.url ?? this.currentUrl, nextOpts);

    if (!this.page.isClosed()) {
      await this.page.close().catch(() => {});
    }
    this.clearBuffers();
    this.crashed = false;
    this.respawnCount += 1;

    const freshPage = await this.context.newPage();
    await installLoopbackRouteGuard(freshPage, (blockedUrl) => {
      pushBounded(this.failedRequests, `blocked-non-loopback ${blockedUrl}`);
    });
    await freshPage.addInitScript(() => {
      const cspList: string[] = [];
      (window as unknown as { __MCP_CSP_VIOLATIONS__?: string[] }).__MCP_CSP_VIOLATIONS__ =
        cspList;
      document.addEventListener('securitypolicyviolation', (ev) => {
        cspList.push(
          `csp:${ev.effectiveDirective || ev.violatedDirective} blocked ${ev.blockedURI || 'inline'}`,
        );
      });
    });
    this.attachPageListeners(freshPage);
    this.page = freshPage;
    this.currentUrl = nextUrl;
    this.currentDim = nextDim;

    await this.navigateAndVerify(nextUrl, options.timeoutMs ?? this.launchOpts.timeoutMs ?? 30_000);
    return this.getStatus();
  }

  public async navigateAndVerify(url: string, timeoutMs = 30_000): Promise<void> {
    assertLoopbackUrl(url);
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await this.page.waitForFunction(
      () => {
        const w = window as unknown as {
          __GERRY_INSPECTOR__?: unknown;
          __ENGINE_BOOT_ERROR__?: string;
        };
        if (w.__ENGINE_BOOT_ERROR__) {
          throw new Error(`Engine boot error: ${w.__ENGINE_BOOT_ERROR__}`);
        }
        return Boolean(w.__GERRY_INSPECTOR__);
      },
      undefined,
      { timeout: timeoutMs },
    );

    const verification = await this.page.evaluate(async () => {
      const w = window as unknown as {
        crossOriginIsolated: boolean;
        __GERRY_INSPECTOR__?: {
          snapshot(): { hostMode: string; backend: string; simdTier: string };
          audioTelemetry(voiceId?: number): Promise<{ available: boolean; contextState: string }>;
        };
      };
      const insp = w.__GERRY_INSPECTOR__;
      if (!insp) {
        return { ok: false, reason: 'Missing window.__GERRY_INSPECTOR__' };
      }
      const snap = insp.snapshot();
      const audio = await insp.audioTelemetry(0);
      return {
        ok: true,
        crossOriginIsolated: w.crossOriginIsolated === true,
        hostMode: snap.hostMode,
        backend: snap.backend,
        simdTier: snap.simdTier,
        audioAvailable: audio.available,
        audioContextState: audio.contextState,
      };
    });

    if (!verification.ok) {
      throw new LiveSessionError(
        'GE_MCP_INSPECTOR_MISSING',
        verification.reason ?? 'window.__GERRY_INSPECTOR__ did not initialize.',
      );
    }

    if (!this.launchOpts.forceModeB) {
      if (!verification.crossOriginIsolated) {
        throw new LiveSessionError(
          'GE_RUNTIME_COOP_COEP',
          `Live page at '${url}' is not crossOriginIsolated (COOP/COEP headers missing).`,
          'Ensure Vite serves Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.',
        );
      }
      if (verification.hostMode !== 'worker-sab') {
        throw new LiveSessionError(
          'GE_MCP_MODE_A_REQUIRED',
          `Expected Mode A hostMode='worker-sab', got '${verification.hostMode}'.`,
        );
      }
    }

    if (!this.launchOpts.allowSilentAudioFallback && !verification.audioAvailable) {
      throw new LiveSessionError(
        'GE_RUNTIME_AUDIO_SILENT_FALLBACK',
        'AudioEngineHost fell back to silent transport (audioHost === null).',
        'Check AudioWorklet / gerry_audio_dsp.wasm loading and autoplay policy flags.',
      );
    }
  }

  public async ensureHealthy(expectedDim?: 2 | 3): Promise<void> {
    if (this.disposed) {
      throw new LiveSessionError('GE_MCP_SESSION_DISPOSED', 'Live session has been disposed.');
    }
    const needDimRespawn =
      expectedDim !== undefined && this.currentDim !== undefined && expectedDim !== this.currentDim;
    let deviceLost = false;
    if (!this.crashed && !this.page.isClosed()) {
      try {
        const rb = await this.inspect<{ deviceLost?: boolean }>({ type: 'renderBreakdown' });
        deviceLost = Boolean(rb?.deviceLost);
      } catch {
        deviceLost = false;
      }
    }
    if (this.crashed || this.page.isClosed() || needDimRespawn || deviceLost) {
      await this.respawnTab({ ...(expectedDim !== undefined ? { dim: expectedDim } : {}) });
    }
  }

  public async getStatus(): Promise<LiveSessionStatus> {
    this.touch();
    const buffers = await this.getBuffers();
    if (this.crashed || this.page.isClosed()) {
      return {
        sessionId: this.sessionId,
        mode: this.mode,
        gpu: this.gpu,
        url: this.currentUrl,
        dim: this.currentDim,
        crossOriginIsolated: false,
        hostMode: 'unknown',
        backend: 'unknown',
        simdTier: 'unknown',
        audioHostAvailable: false,
        audioContextState: 'unavailable',
        coopCoepHeaders: this.coopCoepHeaders,
        crashed: true,
        deviceLost: false,
        respawnCount: this.respawnCount,
        buffers,
      };
    }

    const probe = await this.page.evaluate(async () => {
      const w = window as unknown as {
        crossOriginIsolated: boolean;
        __GERRY_INSPECTOR__?: {
          snapshot(): { hostMode: string; backend: string; simdTier: string };
          audioTelemetry(voiceId?: number): Promise<{ available: boolean; contextState: string }>;
          executeInspectQuery?: unknown;
        };
      };
      const insp = w.__GERRY_INSPECTOR__;
      const snap = insp?.snapshot();
      const audio = insp ? await insp.audioTelemetry(0) : { available: false, contextState: 'unavailable' };
      return {
        crossOriginIsolated: w.crossOriginIsolated === true,
        hostMode: snap?.hostMode ?? 'unknown',
        backend: snap?.backend ?? 'unknown',
        simdTier: snap?.simdTier ?? 'unknown',
        audioHostAvailable: audio.available,
        audioContextState: audio.contextState,
      };
    });

    const rb = await this.inspect<{ deviceLost?: boolean }>({ type: 'renderBreakdown' }).catch(
      () => ({ deviceLost: false }),
    );

    return {
      sessionId: this.sessionId,
      mode: this.mode,
      gpu: this.gpu,
      url: this.currentUrl,
      dim: this.currentDim,
      crossOriginIsolated: probe.crossOriginIsolated,
      hostMode: probe.hostMode,
      backend: probe.backend,
      simdTier: probe.simdTier,
      audioHostAvailable: probe.audioHostAvailable,
      audioContextState: probe.audioContextState,
      coopCoepHeaders: this.coopCoepHeaders,
      crashed: this.crashed,
      deviceLost: Boolean(rb?.deviceLost),
      respawnCount: this.respawnCount,
      buffers,
    };
  }

  public async snapshot(): Promise<Record<string, unknown>> {
    this.touch();
    return this.page.evaluate(() => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: { snapshot(): unknown } })
        .__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      const snap = insp.snapshot() as Record<string, unknown> & { uiState?: Float32Array };
      return {
        ...snap,
        uiState: snap.uiState ? Array.from(snap.uiState) : [],
      };
    });
  }

  public async requestMetrics(timeoutMs?: number): Promise<Record<string, unknown>> {
    this.touch();
    return this.page.evaluate(async (t) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      return insp.requestMetrics(t);
    }, timeoutMs);
  }

  public async requestWorldStateHash(timeoutMs?: number): Promise<string> {
    this.touch();
    return this.page.evaluate(async (t) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      return insp.requestWorldStateHash(t);
    }, timeoutMs);
  }

  public async stepTicks(ticks: number): Promise<Record<string, unknown>> {
    this.touch();
    return this.page.evaluate(async (n) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      return insp.stepTicks(n);
    }, ticks);
  }

  public async setPaused(paused: boolean): Promise<void> {
    this.touch();
    await this.page.evaluate((p) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      insp.setPaused(p);
    }, paused);
  }

  public async injectInput(frame: Record<string, unknown> | null): Promise<void> {
    this.touch();
    await this.page.evaluate((f) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      insp.injectInput(f);
    }, frame);
  }

  public async setCameraPose(
    pos: readonly [number, number, number] | null,
    targetOrQuat?:
      | readonly [number, number, number]
      | readonly [number, number, number, number],
  ): Promise<void> {
    this.touch();
    await this.page.evaluate(
      (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        if (args.pos === null) {
          insp.clearCameraPose();
        } else {
          insp.setCameraPose(args.pos, args.targetOrQuat);
        }
      },
      { pos, targetOrQuat },
    );
  }

  public async setCameraProjection(
    mode: 'perspective' | 'orthographic',
    options?: Record<string, unknown>,
  ): Promise<void> {
    this.touch();
    await this.page.evaluate(
      (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        insp.setCameraProjection(args.mode, args.options);
      },
      { mode, options },
    );
  }

  public async setOverlaysVisible(opts: { readonly hud?: boolean; readonly debug?: boolean }): Promise<void> {
    this.touch();
    await this.page.evaluate((o) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      insp.setOverlaysVisible(o);
    }, opts);
  }

  public async toggleHud(): Promise<Record<string, unknown>> {
    this.touch();
    return this.page.evaluate(() => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      insp.toggleHud();
      const snap = typeof insp.snapshot === 'function' ? insp.snapshot() : undefined;
      return {
        ok: true,
        ...(snap && typeof snap.hudEnabled === 'boolean' ? { hudEnabled: snap.hudEnabled } : {}),
        ...(snap && typeof snap.paused === 'boolean' ? { paused: snap.paused } : {}),
      };
    });
  }

  public async setVisualDebugMode(
    mode: VisualDebugMode | null,
    options?: Record<string, unknown>,
  ): Promise<{
    readonly supported: boolean;
    readonly mode: string;
    readonly subMode?: string;
    readonly reason?: string;
    readonly drawCallsAdded: number;
  }> {
    this.touch();
    return this.page.evaluate(
      async (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        return insp.setVisualDebugMode(args.mode, args.options);
      },
      { mode, options },
    );
  }

  public async setLook(patch: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    this.touch();
    return this.page.evaluate(async (lookPatch) => {
      const insp = (
        window as unknown as {
          __GERRY_INSPECTOR__?: {
            setLook?: (patch: Record<string, unknown>) => unknown;
            getLook?: () => unknown;
          };
        }
      ).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      if (typeof insp.setLook !== 'function') {
        throw new Error(
          'window.__GERRY_INSPECTOR__.setLook is unavailable; Look-Dev control is not exposed by this runtime.',
        );
      }
      const next = await insp.setLook(lookPatch);
      if (next && typeof next === 'object') {
        return next as Record<string, unknown>;
      }
      if (typeof insp.getLook === 'function') {
        const current = await insp.getLook();
        return current && typeof current === 'object' ? (current as Record<string, unknown>) : null;
      }
      return null;
    }, patch);
  }

  public async applyLookPreset(preset: LookPresetName): Promise<Record<string, unknown> | null> {
    this.touch();
    return this.page.evaluate(async (presetName) => {
      const insp = (
        window as unknown as {
          __GERRY_INSPECTOR__?: {
            applyLookPreset?: (preset: string) => unknown;
            getLook?: () => unknown;
          };
        }
      ).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      if (typeof insp.applyLookPreset !== 'function') {
        throw new Error(
          'window.__GERRY_INSPECTOR__.applyLookPreset is unavailable; Look-Dev control is not exposed by this runtime.',
        );
      }
      const next = await insp.applyLookPreset(presetName);
      if (next && typeof next === 'object') {
        return next as Record<string, unknown>;
      }
      if (typeof insp.getLook === 'function') {
        const current = await insp.getLook();
        return current && typeof current === 'object' ? (current as Record<string, unknown>) : null;
      }
      return null;
    }, preset);
  }

  public async getLook(): Promise<Record<string, unknown> | null> {
    this.touch();
    return this.page.evaluate(async () => {
      const insp = (
        window as unknown as {
          __GERRY_INSPECTOR__?: {
            getLook?: () => unknown;
          };
        }
      ).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      if (typeof insp.getLook !== 'function') {
        return null;
      }
      const current = await insp.getLook();
      return current && typeof current === 'object' ? (current as Record<string, unknown>) : null;
    });
  }

  public async projectWorldAabb(
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ): Promise<{
    readonly inFrustum: boolean;
    readonly ndcMin: [number, number, number];
    readonly ndcMax: [number, number, number];
  }> {
    this.touch();
    return this.page.evaluate(
      async (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        return insp.projectWorldAabb(args.min, args.max);
      },
      { min, max },
    );
  }

  public async entityPoses(entityIds: readonly number[]): Promise<readonly Record<string, unknown>[]> {
    this.touch();
    return this.page.evaluate(async (ids) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      return insp.entityPoses(ids);
    }, entityIds);
  }

  public async queryPhysics(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.touch();
    return this.page.evaluate(async (r) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      return insp.queryPhysics(r);
    }, req);
  }

  public async navQuery(
    from: readonly [number, number] | readonly [number, number, number],
    to: readonly [number, number] | readonly [number, number, number],
    slot?: number,
  ): Promise<Record<string, unknown>> {
    this.touch();
    return this.page.evaluate(
      async (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        return insp.navQuery(args.from, args.to, args.slot);
      },
      { from, to, slot },
    );
  }

  public async charState(entity: number): Promise<Record<string, unknown>> {
    this.touch();
    return this.page.evaluate(async (e) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      return insp.charState(e);
    }, entity);
  }

  public async inspect<T = Record<string, unknown>>(
    query:
      | { readonly type: 'debugDraw' }
      | { readonly type: 'events' }
      | { readonly type: 'staticColliders' }
      | { readonly type: 'entities'; readonly entityIds?: readonly number[]; readonly offset?: number; readonly limit?: number }
      | { readonly type: 'renderBreakdown' }
      | { readonly type: 'sceneGraph' }
      | { readonly type: 'diagnostics' }
      | { readonly type: 'navCells'; readonly slot?: number; readonly layer?: number; readonly x?: number; readonly z?: number; readonly w?: number; readonly h?: number }
      | { readonly type: 'navTiledSample'; readonly goalId: number; readonly gx: number; readonly gz: number; readonly ax: number; readonly az: number },
  ): Promise<T> {
    this.touch();
    return this.page.evaluate(async (q) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      switch (q.type) {
        case 'debugDraw':
          return insp.readDebugDraw();
        case 'events':
          return insp.readRecentEvents();
        case 'staticColliders':
          return insp.staticColliders();
        default: {
          if (typeof insp.executeInspectQuery === 'function') {
            return insp.executeInspectQuery(q);
          }
          if (insp.opts?.executeInspectQuery) {
            return insp.opts.executeInspectQuery(q);
          }
          throw new Error(`Inspect query '${q.type}' requires inspector executeInspectQuery support.`);
        }
      }
    }, query);
  }

  public async sendGameCommand(name: string, payload?: unknown): Promise<void> {
    this.touch();
    await this.page.evaluate(
      (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        insp.sendGameCommand(args.name, args.payload);
      },
      { name, payload },
    );
  }

  public async callGameRpc<T = unknown>(
    name: string,
    payload?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    this.touch();
    return this.page.evaluate(
      async (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        return insp.callGameRpc(args.name, args.payload, args.timeoutMs);
      },
      { name, payload, timeoutMs },
    );
  }

  public async audioTelemetry(voiceId = 0): Promise<{
    readonly available: boolean;
    readonly contextState: string;
    readonly telemetry: Record<string, unknown> | null;
    readonly slabStats: Record<string, unknown> | null;
    readonly voiceId: number;
    readonly voiceOcclusion: number;
  }> {
    this.touch();
    return this.page.evaluate(async (vid) => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      return insp.audioTelemetry(vid);
    }, voiceId);
  }

  public async resumeAudio(): Promise<void> {
    this.touch();
    await this.page.evaluate(async () => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
      await insp.resumeAudio();
    });
  }

  public async setBusGain(busId: number, linearGain: number): Promise<void> {
    this.touch();
    await this.page.evaluate(
      (args) => {
        const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
        if (!insp) throw new Error('window.__GERRY_INSPECTOR__ is unavailable');
        insp.setBusGain(args.busId, args.linearGain);
      },
      { busId, linearGain },
    );
  }

  public async flushGpuWork(): Promise<void> {
    this.touch();
    await this.page.evaluate(async () => {
      const insp = (window as unknown as { __GERRY_INSPECTOR__?: any }).__GERRY_INSPECTOR__;
      if (insp && typeof insp.flushGpuWork === 'function') {
        await insp.flushGpuWork();
      }
      await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
    });
  }

  public async setViewportSize(width: number, height: number): Promise<void> {
    this.touch();
    await this.page.setViewportSize({ width, height });
  }

  public async getViewportSize(): Promise<{ width: number; height: number } | null> {
    return this.page.viewportSize();
  }

  public async inspectHudLayout(): Promise<{
    readonly viewport: { readonly width: number; readonly height: number };
    readonly elementsChecked: number;
    readonly clippedElements: readonly string[];
    readonly overlappingPairs: readonly string[];
    readonly touchControlsPresent: boolean;
  }> {
    this.touch();
    return this.page.evaluate(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const candidates = Array.from(
        document.querySelectorAll('#ui-layer button, #ui-layer [role="slider"], #ui-layer [data-hud], .ge-hud-panel, .ge-touch-controls button'),
      );
      const rects: Array<{ label: string; rect: DOMRect }> = [];
      const clippedElements: string[] = [];
      for (const el of candidates) {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const label =
          el.id ||
          el.getAttribute('aria-label') ||
          el.getAttribute('data-action') ||
          el.className ||
          el.tagName;
        if (rect.left < -2 || rect.top < -2 || rect.right > vw + 2 || rect.bottom > vh + 2) {
          clippedElements.push(`${label} (${Math.round(rect.left)},${Math.round(rect.top)}..${Math.round(rect.right)},${Math.round(rect.bottom)} outside ${vw}x${vh})`);
        }
        rects.push({ label: String(label), rect });
      }
      const overlappingPairs: string[] = [];
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i]!;
          const b = rects[j]!;
          const ox = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
          const oy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
          if (ox > 4 && oy > 4) {
            overlappingPairs.push(`${a.label} <-> ${b.label}`);
          }
        }
      }
      const touchControlsPresent = Boolean(
        document.querySelector('.ge-touch-controls, [data-touch-controls]'),
      );
      return {
        viewport: { width: vw, height: vh },
        elementsChecked: rects.length,
        clippedElements,
        overlappingPairs,
        touchControlsPresent,
      };
    });
  }

  public async captureScreenshot(options: { readonly flushGpu?: boolean } = {}): Promise<Buffer> {
    this.touch();
    if (options.flushGpu !== false) {
      await this.flushGpuWork();
    }
    return this.page.screenshot({ type: 'png' });
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.onClosed?.();
    await this.helperPage?.close().catch(() => {});
    await this.page.close().catch(() => {});
    await this.context.close().catch(() => {});
    await this.browser.close().catch(() => {});
    const browserPid = this.browser.process?.()?.pid;
    if (browserPid && browserPid > 0) {
      reapProcessTree(browserPid);
    }
    this.slotHandle.release();
    this.reaper.unregisterSession(this.sessionId);
    if (this.viteProc?.pid) {
      await this.reaper.reapSession(`${this.sessionId}-vite`, 'session-dispose');
      await waitForChildExit(this.viteProc, 500);
    }
  }
}

export class LiveSessionManager {
  private readonly sandbox: WorkspaceRootRegistry;
  private readonly reaper: ProcessReaper;
  private readonly sessions = new Map<string, LiveSessionHandle>();
  private readonly loadPlaywrightImpl?: () => Promise<PlaywrightModuleLike>;

  public constructor(options: {
    readonly sandbox: WorkspaceRootRegistry;
    readonly reaper: ProcessReaper;
    readonly loadPlaywrightImpl?: () => Promise<PlaywrightModuleLike>;
  }) {
    this.sandbox = options.sandbox;
    this.reaper = options.reaper;
    this.loadPlaywrightImpl = options.loadPlaywrightImpl;
  }

  private async loadPlaywright(
    workspaceDir?: string,
    appDir?: string,
  ): Promise<PlaywrightModuleLike> {
    if (this.loadPlaywrightImpl) {
      return this.loadPlaywrightImpl();
    }

    const tryLoadModule = async (resolvedPath: string): Promise<PlaywrightModuleLike | null> => {
      try {
        const mod = await import(pathToFileURL(resolvedPath).href);
        if (mod?.chromium) {
          return mod as unknown as PlaywrightModuleLike;
        }
        if (mod?.default?.chromium) {
          return mod.default as unknown as PlaywrightModuleLike;
        }
      } catch {
        // ignore and continue probing
      }
      return null;
    };

    const tryResolveFromAnchor = async (anchor: string): Promise<PlaywrightModuleLike | null> => {
      let req: ReturnType<typeof createRequire>;
      try {
        req = createRequire(anchor);
      } catch {
        return null;
      }

      // 1. Direct playwright-core
      try {
        const hit = await tryLoadModule(req.resolve('playwright-core'));
        if (hit) return hit;
      } catch {
        // continue
      }

      // 2. playwright -> playwright-core (or playwright itself)
      try {
        const pwPkg = req.resolve('playwright/package.json');
        const pwReq = createRequire(pwPkg);
        try {
          const hit = await tryLoadModule(pwReq.resolve('playwright-core'));
          if (hit) return hit;
        } catch {
          // continue
        }
        const hitPw = await tryLoadModule(req.resolve('playwright'));
        if (hitPw) return hitPw;
      } catch {
        // continue
      }

      // 3. @playwright/test -> playwright -> playwright-core
      try {
        const pwTestPkg = req.resolve('@playwright/test/package.json');
        const pwTestReq = createRequire(pwTestPkg);
        try {
          const hitCore = await tryLoadModule(pwTestReq.resolve('playwright-core'));
          if (hitCore) return hitCore;
        } catch {
          // continue
        }
        try {
          const pwPkg = pwTestReq.resolve('playwright/package.json');
          const pwReq = createRequire(pwPkg);
          try {
            const hitCore = await tryLoadModule(pwReq.resolve('playwright-core'));
            if (hitCore) return hitCore;
          } catch {
            // continue
          }
          const hitPw = await tryLoadModule(pwTestReq.resolve('playwright'));
          if (hitPw) return hitPw;
        } catch {
          // continue
        }
      } catch {
        // continue
      }

      return null;
    };

    const anchorCandidates: string[] = [];
    const seenAnchors = new Set<string>();
    const addAnchor = (p: string): void => {
      if (p !== import.meta.url && !existsSync(p)) return;
      if (!seenAnchors.has(p)) {
        seenAnchors.add(p);
        anchorCandidates.push(p);
      }
    };

    if (appDir) addAnchor(resolve(appDir, 'package.json'));
    if (workspaceDir) {
      let cur = resolve(workspaceDir);
      for (let i = 0; i < 4; i++) {
        addAnchor(resolve(cur, 'package.json'));
        addAnchor(resolve(cur, 'packages/mcp/package.json'));
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    addAnchor(resolve(process.cwd(), 'package.json'));
    addAnchor(resolve(process.cwd(), 'packages/mcp/package.json'));
    addAnchor(import.meta.url);
    addAnchor(resolve(import.meta.dirname, '../../packages/mcp/package.json'));
    addAnchor(resolve(import.meta.dirname, '../../../packages/mcp/package.json'));

    for (const anchor of anchorCandidates) {
      const hit = await tryResolveFromAnchor(anchor);
      if (hit) return hit;
    }

    for (const bareSpec of ['playwright-core', 'playwright'] as const) {
      try {
        const mod = await import(bareSpec);
        if (mod?.chromium) {
          return mod as unknown as PlaywrightModuleLike;
        }
        if (mod?.default?.chromium) {
          return mod.default as unknown as PlaywrightModuleLike;
        }
      } catch {
        // continue
      }
    }

    throw new LiveSessionError(
      'GE_MCP_PLAYWRIGHT_MISSING',
      `playwright-core is not available from '${appDir ?? workspaceDir ?? process.cwd()}' or plugin runtime.`,
      'Install playwright-core, playwright, or @playwright/test and Chromium (`pnpm exec playwright install chromium`).',
    );
  }

  public async start(options: LiveSessionLaunchOptions): Promise<LiveSessionHandle> {
    const workspaceDir = this.sandbox.resolvePath(options.workspaceDir, { label: 'workspaceDir' });
    const mode: LiveMode = options.mode ?? (options.url ? 'url' : 'dev');
    const gpu: GpuProfile = options.gpu ?? 'software';
    const sessionId =
      options.sessionId ??
      `live-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const timeoutMs = options.timeoutMs ?? 45_000;
    const ttlMs = options.ttlMs;

    const existing = this.sessions.get(sessionId);
    if (existing) {
      await existing.ensureHealthy(options.dim);
      return existing;
    }

    const slotHandle = acquireConcurrencySlot(this.reaper.dataDir, 'browser', sessionId, {
      ttlMs,
    });

    let viteProc: ChildProcess | null = null;
    let browser: PlaywrightBrowserLike | null = null;
    let browserPid: number | undefined;
    let context: PlaywrightContextLike | null = null;
    let page: PlaywrightPageLike | null = null;
    let handle: LiveSessionHandle | null = null;
    let resolvedAppDir: string | undefined;
    let baseUrl: string;
    let coopCoepHeaders: { coop: string | null; coep: string | null } = {
      coop: null,
      coep: null,
    };

    try {
      if (mode === 'url') {
        if (options.appDir) {
          resolvedAppDir = this.sandbox.resolvePath(options.appDir, {
            baseDir: workspaceDir,
            label: 'appDir',
          });
        }
        if (!options.url) {
          throw new LiveSessionError(
            'GE_MCP_URL_REQUIRED',
            'mode="url" requires a loopback url (http://127.0.0.1:<port> or http://localhost:<port>).',
          );
        }
        baseUrl = assertLoopbackUrl(options.url).toString();
        const probe = await waitForLoopbackHttpReady(baseUrl, null, Math.min(timeoutMs, 10_000), () => '');
        coopCoepHeaders = probe;
      } else {
        const appDir = options.appDir
          ? this.sandbox.resolvePath(options.appDir, { baseDir: workspaceDir, label: 'appDir' })
          : existsSync(resolve(workspaceDir, 'apps/sandbox/package.json'))
            ? resolve(workspaceDir, 'apps/sandbox')
            : workspaceDir;
        resolvedAppDir = appDir;
        if (!existsSync(appDir) || !statSync(appDir).isDirectory()) {
          throw new LiveSessionError(
            'GE_MCP_APP_DIR_MISSING',
            `App directory does not exist: '${appDir}'.`,
          );
        }
        const viteBin = resolveViteBinPath(appDir, workspaceDir);
        const port = await allocateEphemeralLoopbackPort();
        const viteCmd = mode === 'preview' ? 'preview' : 'dev';
        const stdoutChunks: string[] = [];
        const stderrChunks: string[] = [];
        viteProc = spawn(
          process.execPath,
          [viteBin, viteCmd, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
          {
            cwd: appDir,
            env: sanitizeChildEnv(process.env),
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true,
            detached: process.platform !== 'win32',
          },
        );
        viteProc.stdout?.on('data', (chunk: Buffer) => {
          pushBounded(stdoutChunks, chunk.toString('utf8'), 40);
        });
        viteProc.stderr?.on('data', (chunk: Buffer) => {
          pushBounded(stderrChunks, chunk.toString('utf8'), 40);
        });
        if (viteProc.pid) {
          this.reaper.registerSession({
            sessionId: `${sessionId}-vite`,
            kind: 'vite',
            pid: viteProc.pid,
            port,
            workspaceDir,
            ttlMs,
            abortSignal: options.abortSignal,
            cleanup: () => {
              // reaped by ProcessReaper via PID tree
            },
          });
        }
        baseUrl = `http://127.0.0.1:${port}/`;
        coopCoepHeaders = await waitForLoopbackHttpReady(
          baseUrl,
          viteProc,
          timeoutMs,
          () => stderrChunks.join('\n').slice(-400) || stdoutChunks.join('\n').slice(-400),
        );
      }

      const pw = await this.loadPlaywright(workspaceDir, resolvedAppDir);
      browser = await pw.chromium.launch({
        headless: true,
        args: buildChromiumLaunchArgs(gpu),
      });
      browserPid = browser.process?.()?.pid;
      if (browserPid && browserPid > 0) {
        registerSlotChildPid(slotHandle, browserPid);
      }

      const viewport = options.viewport ?? { width: 1280, height: 720 };
      context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
      });
      page = await context.newPage();
      const blockedRequests: string[] = [];
      await installLoopbackRouteGuard(page, (blockedUrl) => {
        const entry = `blocked-non-loopback ${blockedUrl}`;
        if (handle) {
          handle.recordFailedRequest(entry);
        } else {
          pushBounded(blockedRequests, entry);
        }
      });
      await page.addInitScript(() => {
        const cspList: string[] = [];
        (window as unknown as { __MCP_CSP_VIOLATIONS__?: string[] }).__MCP_CSP_VIOLATIONS__ =
          cspList;
        document.addEventListener('securitypolicyviolation', (ev) => {
          cspList.push(
            `csp:${ev.effectiveDirective || ev.violatedDirective} blocked ${ev.blockedURI || 'inline'}`,
          );
        });
      });

      const targetUrl = buildInspectorUrl(baseUrl, options);
      handle = new LiveSessionHandle({
        sessionId,
        mode,
        gpu,
        workspaceDir,
        url: targetUrl,
        dim: options.dim,
        launchOpts: options,
        browser,
        context,
        page,
        viteProc,
        slotHandle,
        reaper: this.reaper,
        coopCoepHeaders,
        initialFailedRequests: blockedRequests,
        onClosed: () => {
          this.sessions.delete(sessionId);
        },
      });

      this.reaper.registerSession({
        sessionId,
        kind: 'live-browser',
        pid: browserPid,
        workspaceDir,
        ttlMs,
        abortSignal: options.abortSignal,
        cleanup: async () => {
          this.sessions.delete(sessionId);
          await handle?.dispose();
        },
      });

      await handle.navigateAndVerify(targetUrl, timeoutMs);
      this.sessions.set(sessionId, handle);
      return handle;
    } catch (err) {
      this.sessions.delete(sessionId);
      if (handle) {
        await handle.dispose().catch(() => {});
      } else {
        await page?.close().catch(() => {});
        await context?.close().catch(() => {});
        await browser?.close().catch(() => {});
        if (browserPid && browserPid > 0) {
          reapProcessTree(browserPid);
        }
        slotHandle.release();
        await this.reaper.reapSession(sessionId, 'start-failed').catch(() => {});
        if (viteProc?.pid) {
          await this.reaper.reapSession(`${sessionId}-vite`, 'start-failed').catch(() => {});
          await waitForChildExit(viteProc, 500);
        }
      }
      throw err;
    }
  }

  public get(sessionId: string): LiveSessionHandle | undefined {
    return this.sessions.get(sessionId);
  }

  public list(): readonly string[] {
    return [...this.sessions.keys()];
  }

  public async stop(sessionId: string): Promise<boolean> {
    const handle = this.sessions.get(sessionId);
    if (!handle) return false;
    this.sessions.delete(sessionId);
    await handle.dispose();
    return true;
  }

  public async stopAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      await this.stop(id);
    }
  }
}
