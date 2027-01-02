import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BASIS_WORKER_CSP_HEADER,
  ENGINE_CSP_HEADER,
  ENGINE_DEV_CSP_HEADER,
  EXPECTED_2D_WASM_FILES,
  EXPECTED_WASM_FILES,
  OPTIONAL_WASM_FILES,
  applySecurityAndIsolationHeaders,
  createBasisEsmShimPlugin,
  createEngineVitePlugins,
  gerryEngine,
  isBasisTranscoderWorkerPath,
  resolveEngineWasmDir,
  resolveExpectedWasmFiles,
  resolveSafeSceneBundlePath,
  resolveSafeWasmFilePath,
} from '../src/index.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('@gerry-engine/vite-plugin', () => {
  it('exports canonical EXPECTED_WASM_FILES, EXPECTED_2D_WASM_FILES, and gerryEngine() alias', () => {
    expect(EXPECTED_WASM_FILES).toEqual([
      'gerry_sim_simd128.wasm',
      'gerry_sim_relaxed.wasm',
      'gerry_audio_dsp.wasm',
    ]);
    expect(EXPECTED_2D_WASM_FILES).toEqual([
      'gerry_sim_2d_simd128.wasm',
      'gerry_sim_2d_relaxed.wasm',
      'gerry_audio_dsp.wasm',
    ]);
    const plugins = gerryEngine({ wasmDir: '/tmp/wasm' });
    expect(plugins).toHaveLength(3);
    expect(plugins.map((p) => p.name)).toEqual([
      'gerry-engine-coop-coep-csp-headers',
      'gerry-engine-shared-wasm',
      'gerry-engine-basis-esm-shim',
    ]);
  });

  it('serves dim2 wasm binaries and applies strict non-unsafe-eval CSP to opus-decoder.worker', async () => {
    const tmp2d = makeTempDir('gerry-vite-2d-');
    const wasmDir = join(tmp2d, 'wasm-2d');
    mkdirSync(wasmDir, { recursive: true });
    writeFileSync(join(tmp2d, 'gerry.config.json'), JSON.stringify({ mode: '2d' }), 'utf8');
    for (const fileName of EXPECTED_2D_WASM_FILES) {
      writeFileSync(join(wasmDir, fileName), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    }

    expect(resolveExpectedWasmFiles({}, tmp2d)).toEqual(EXPECTED_2D_WASM_FILES);

    const plugins = createEngineVitePlugins({
      projectRoot: tmp2d,
      wasmDir,
    });
    const isolation = plugins[0] as unknown as {
      configureServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
      configurePreviewServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
    };
    const sharedWasm = plugins[1] as unknown as {
      configResolved: (cfg: { root: string; build: { outDir: string } }) => Promise<void>;
      configureServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
      closeBundle: () => Promise<void>;
    };

    const devMws: Function[] = [];
    const previewMws: Function[] = [];
    isolation.configureServer({ middlewares: { use: (fn) => devMws.push(fn) } });
    isolation.configurePreviewServer({ middlewares: { use: (fn) => previewMws.push(fn) } });
    sharedWasm.configureServer({ middlewares: { use: (fn) => devMws.push(fn) } });
    await sharedWasm.configResolved({ root: tmp2d, build: { outDir: 'dist' } });

    // /wasm/gerry_sim_2d_simd128.wasm served with 200 & strict CSP
    const resHeaders = new Map<string, string>();
    const res = {
      statusCode: 0,
      setHeader: (k: string, v: string) => resHeaders.set(k, v),
      end: vi.fn(),
    };
    await devMws[1]!({ url: '/wasm/gerry_sim_2d_simd128.wasm', method: 'GET' }, res, () => {});
    expect(res.statusCode).toBe(200);
    expect(resHeaders.get('Content-Type')).toBe('application/wasm');
    expect(resHeaders.get('Content-Security-Policy')).toBe(ENGINE_DEV_CSP_HEADER);

    // opus-decoder.worker MUST NOT trigger Basis worker CSP (must stay strictly without unsafe-eval)
    expect(isBasisTranscoderWorkerPath('/assets/opus-decoder.worker-abc123.js')).toBe(false);
    expect(isBasisTranscoderWorkerPath('/subpath/assets/opus-decoder.worker-abc.js')).toBe(false);
    const opusHeaders = new Map<string, string>();
    previewMws[0]!(
      { url: '/assets/opus-decoder.worker-abc123.js' },
      { setHeader: (k: string, v: string) => opusHeaders.set(k, v) },
      () => {},
    );
    expect(opusHeaders.get('Content-Security-Policy')).toBe(ENGINE_CSP_HEADER);
    expect(opusHeaders.get('Content-Security-Policy')).not.toContain("'unsafe-eval'");
    expect(opusHeaders.get('Cross-Origin-Resource-Policy')).toBe('same-origin');

    // closeBundle succeeds for 2d projects using ONLY 2d wasm files (no 3d files required)
    const errSpy = vi.fn();
    await sharedWasm.closeBundle.call({ warn: vi.fn(), error: errSpy });
    expect(errSpy).not.toHaveBeenCalled();
    for (const f of EXPECTED_2D_WASM_FILES) {
      expect(existsSync(join(tmp2d, 'dist/wasm', f))).toBe(true);
    }
  });

  it('resolves wasmDir by priority: explicit option -> GERRY_WASM_DIR -> gerry.config.json -> ensureWasm()', async () => {
    const projectRoot = makeTempDir('gerry-vite-res-');
    const explicitDir = join(projectRoot, 'explicit-wasm');
    const envDir = join(projectRoot, 'env-wasm');
    const cfgDir = join(projectRoot, 'cfg-wasm');
    const ensureDir = join(projectRoot, 'ensured-wasm');
    mkdirSync(explicitDir, { recursive: true });
    mkdirSync(envDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(ensureDir, { recursive: true });

    writeFileSync(
      join(projectRoot, 'gerry.config.json'),
      JSON.stringify({ wasm: { dir: './cfg-wasm', cacheDir: './custom-cache', strict: true } }),
      'utf8',
    );

    const ensureSpy = vi.fn(async () => ({ wasmDir: ensureDir }));

    // 1. Explicit wasmDir beats everything
    const res1 = await resolveEngineWasmDir({
      projectRoot,
      wasmDir: explicitDir,
      wasm: { dir: './wasm-opt' },
      env: { GERRY_WASM_DIR: envDir },
      ensureWasm: ensureSpy,
    });
    expect(res1).toEqual({ wasmDir: resolve(explicitDir), source: 'option:wasmDir' });

    // 2. wasm.dir beats GERRY_WASM_DIR & config
    const res2 = await resolveEngineWasmDir({
      projectRoot,
      wasm: { dir: './wasm-opt' },
      env: { GERRY_WASM_DIR: envDir },
      ensureWasm: ensureSpy,
    });
    expect(res2).toEqual({ wasmDir: resolve(projectRoot, 'wasm-opt'), source: 'option:wasm.dir' });

    // 3. GERRY_WASM_DIR beats gerry.config.json & ensureWasm
    const res3 = await resolveEngineWasmDir({
      projectRoot,
      env: { GERRY_WASM_DIR: envDir },
      ensureWasm: ensureSpy,
    });
    expect(res3).toEqual({ wasmDir: resolve(envDir), source: 'env:GERRY_WASM_DIR' });

    // 4. gerry.config.json beats ensureWasm
    const res4 = await resolveEngineWasmDir({
      projectRoot,
      env: {},
      ensureWasm: ensureSpy,
    });
    expect(res4).toEqual({ wasmDir: resolve(cfgDir), source: 'config:gerry.config.json' });
    expect(ensureSpy).not.toHaveBeenCalled();

    // 5. Fallback to ensureWasm when config has no wasm.dir
    writeFileSync(
      join(projectRoot, 'gerry.config.json'),
      JSON.stringify({ wasm: { cacheDir: './custom-cache', strict: true } }),
      'utf8',
    );
    const res5 = await resolveEngineWasmDir({
      projectRoot,
      env: {},
      ensureWasm: ensureSpy,
    });
    expect(res5.wasmDir).toBe(resolve(ensureDir));
    expect(res5.source).toBe('cli:ensureWasm');
    expect(ensureSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectRoot: resolve(projectRoot),
        cacheDir: './custom-cache',
        strict: true,
      }),
    );
  });

  it('serves wasm binaries in dev middleware, enforces isolation/CSP headers, and copies to dist/wasm on closeBundle', async () => {
    const tmpRoot = makeTempDir('gerry-vite-serve-');
    const wasmDir = join(tmpRoot, 'wasm-src');
    const outDir = join(tmpRoot, 'dist');
    mkdirSync(wasmDir, { recursive: true });

    for (const fileName of EXPECTED_WASM_FILES) {
      writeFileSync(join(wasmDir, fileName), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    }

    const ensureSpy = vi.fn(async () => ({ wasmDir }));
    const plugins = createEngineVitePlugins({
      projectRoot: tmpRoot,
      namePrefix: 'test-game',
      env: {},
      ensureWasm: ensureSpy,
    });

    const isolation = plugins[0] as unknown as {
      configureServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
      configurePreviewServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
    };
    const sharedWasm = plugins[1] as unknown as {
      configResolved: (cfg: { root: string; build: { outDir: string } }) => Promise<void>;
      configureServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
      closeBundle: () => Promise<void>;
    };

    const devMiddlewares: Function[] = [];
    const previewMiddlewares: Function[] = [];
    isolation.configureServer({ middlewares: { use: (fn) => devMiddlewares.push(fn) } });
    isolation.configurePreviewServer({ middlewares: { use: (fn) => previewMiddlewares.push(fn) } });
    sharedWasm.configureServer({ middlewares: { use: (fn) => devMiddlewares.push(fn) } });

    await sharedWasm.configResolved({ root: tmpRoot, build: { outDir: 'dist' } });
    expect(ensureSpy).toHaveBeenCalledTimes(1);

    // Dev middleware serves valid wasm with COOP/COEP + dev CSP
    const resHeaders = new Map<string, string>();
    let endedBody: unknown = null;
    const mockRes = {
      statusCode: 0,
      setHeader(k: string, v: string) {
        resHeaders.set(k, v);
      },
      end(body?: unknown) {
        endedBody = body;
      },
    };
    await devMiddlewares[1]!({ url: '/wasm/gerry_audio_dsp.wasm', method: 'GET' }, mockRes, () => {});
    expect(mockRes.statusCode).toBe(200);
    expect(resHeaders.get('Content-Type')).toBe('application/wasm');
    expect(resHeaders.get('Content-Security-Policy')).toBe(ENGINE_DEV_CSP_HEADER);
    expect(Buffer.isBuffer(endedBody)).toBe(true);

    // Preview middleware sets production CSP and Basis worker CSP when appropriate
    const previewBasisHeaders = new Map<string, string>();
    previewMiddlewares[0]!(
      { url: '/assets/basis-transcoder.worker-123.js' },
      { setHeader: (k: string, v: string) => previewBasisHeaders.set(k, v) },
      () => {},
    );
    expect(previewBasisHeaders.get('Content-Security-Policy')).toBe(BASIS_WORKER_CSP_HEADER);

    const previewDocHeaders = new Map<string, string>();
    previewMiddlewares[0]!(
      { url: '/index.html' },
      { setHeader: (k: string, v: string) => previewDocHeaders.set(k, v) },
      () => {},
    );
    expect(previewDocHeaders.get('Content-Security-Policy')).toBe(ENGINE_CSP_HEADER);

    // closeBundle copies all expected wasm files into dist/wasm
    await sharedWasm.closeBundle.call({ warn: vi.fn(), error: vi.fn() });
    for (const fileName of EXPECTED_WASM_FILES) {
      expect(existsSync(join(outDir, 'wasm', fileName))).toBe(true);
      expect(readFileSync(join(outDir, 'wasm', fileName)).subarray(0, 4)).toEqual(
        Buffer.from([0x00, 0x61, 0x73, 0x6d]),
      );
    }

    // Missing expected wasm triggers error unless ENGINE_ALLOW_MISSING_WASM=1
    rmSync(join(wasmDir, 'gerry_sim_relaxed.wasm'));
    const errSpy = vi.fn();
    await sharedWasm.closeBundle.call({ warn: vi.fn(), error: errSpy });
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('gerry_sim_relaxed.wasm'));

    // Security header helper & path safety exported cleanly
    expect(resolveSafeWasmFilePath(wasmDir, '../x.wasm')).toBeNull();
    const h = new Map<string, string>();
    applySecurityAndIsolationHeaders({ setHeader: (k, v) => h.set(k, v) }, false);
    expect(h.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
  });

  it('transforms Three.js zstddec.module.js to CSP-safe atob() Wasm decoding without data: fetch()', async () => {
    const plugin = createBasisEsmShimPlugin('csp-zstd') as unknown as {
      transform: (code: string, id: string) => { code: string; map: null } | null;
    };

    // Exercise against the real installed Three.js zstddec.module.js source
    const zstdModulePath = resolve(
      import.meta.dirname,
      '../../renderer-webgpu/node_modules/three/examples/jsm/libs/zstddec.module.js',
    );
    expect(existsSync(zstdModulePath)).toBe(true);
    const rawZstdSource = readFileSync(zstdModulePath, 'utf8');

    expect(rawZstdSource).toContain('data:application/wasm;base64,');

    const posixRes = plugin.transform(
      rawZstdSource,
      '/repo/node_modules/three/examples/jsm/libs/zstddec.module.js?v=123',
    );
    expect(posixRes).not.toBeNull();
    expect(posixRes!.code).not.toContain('data:application/wasm;base64,');
    expect(posixRes!.code).not.toContain('fetch(`data:');
    expect(posixRes!.code).toContain(
      'Promise.resolve(Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0)).buffer)',
    );

    const winRes = plugin.transform(
      rawZstdSource,
      'C:\\repo\\node_modules\\three\\examples\\jsm\\libs\\zstddec.module.js',
    );
    expect(winRes).not.toBeNull();
    expect(winRes!.code).not.toContain('data:application/wasm;base64,');

    // Idempotent on already-transformed code & ignores unrelated modules
    expect(plugin.transform(posixRes!.code, '/libs/zstddec.module.js')).toBeNull();
    expect(plugin.transform(rawZstdSource, '/src/other.js')).toBeNull();

    // Runtime verification: transformed module instantiates ZSTDDecoder cleanly even when fetch throws
    if (existsSync(zstdModulePath)) {
      const tmpDir = makeTempDir('gerry-zstd-csp-');
      const patchedFile = join(tmpDir, 'zstddec.patched.mjs');
      writeFileSync(patchedFile, posixRes!.code, 'utf8');
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('CSP connect-src violation: fetch(data:) must never be called');
      });
      const modUrl = new URL(`file://${patchedFile.replace(/\\/g, '/')}`).href;
      const { ZSTDDecoder } = (await import(/* @vite-ignore */ modUrl)) as {
        ZSTDDecoder: new () => { init(): Promise<void>; decode(arr: Uint8Array, sz?: number): Uint8Array };
      };
      const dec = new ZSTDDecoder();
      await dec.init();
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  });

  it('serves .gscnb binary scene bundles with CORP/octet-stream headers, rejects traversal, and copies bundles on closeBundle', async () => {
    const tmpRoot = makeTempDir('gerry-vite-gscnb-');
    const wasmDir = join(tmpRoot, 'wasm-src');
    const bundlesDir = join(tmpRoot, 'scene-bundles');
    const extraDir = join(tmpRoot, 'extra-scenes');
    const publicDir = join(tmpRoot, 'public');
    const outDir = join(tmpRoot, 'dist');
    mkdirSync(wasmDir, { recursive: true });
    mkdirSync(join(bundlesDir, 'levels'), { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(join(publicDir, 'scenes'), { recursive: true });

    for (const fileName of EXPECTED_WASM_FILES) {
      writeFileSync(join(wasmDir, fileName), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    }
    const bundleBytes = Buffer.from([0x47, 0x53, 0x43, 0x4e, 0x01, 0x00, 0x00, 0x00]);
    const extraBytes = Buffer.from([0x47, 0x53, 0x43, 0x4e, 0x02, 0x00, 0x00, 0x00]);
    const publicBytes = Buffer.from([0x47, 0x53, 0x43, 0x4e, 0x03, 0x00, 0x00, 0x00]);
    writeFileSync(join(bundlesDir, 'levels', 'arena.gscnb'), bundleBytes);
    writeFileSync(join(bundlesDir, 'levels', 'notes.txt'), 'ignore-me');
    writeFileSync(join(extraDir, 'boss.gscnb'), extraBytes);
    writeFileSync(join(publicDir, 'scenes', 'starter.gscnb'), publicBytes);

    expect(resolveSafeSceneBundlePath(bundlesDir, 'levels/arena.gscnb')).toBe(
      resolve(bundlesDir, 'levels', 'arena.gscnb'),
    );
    expect(resolveSafeSceneBundlePath(bundlesDir, '../secret.gscnb')).toBeNull();
    expect(resolveSafeSceneBundlePath(bundlesDir, 'levels/notes.txt')).toBeNull();

    const plugins = createEngineVitePlugins({
      projectRoot: tmpRoot,
      wasmDir,
      sceneBundles: {
        dir: bundlesDir,
        files: [join(extraDir, 'boss.gscnb')],
      },
    });

    const isolation = plugins[0] as unknown as {
      config: () => { assetsInclude?: string[] };
      configurePreviewServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
    };
    const sharedWasm = plugins[1] as unknown as {
      configResolved: (cfg: { root: string; publicDir: string; base: string; build: { outDir: string } }) => Promise<void>;
      configureServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
      closeBundle: () => Promise<void>;
    };

    expect(isolation.config().assetsInclude).toContain('**/*.gscnb');

    const devMiddlewares: Function[] = [];
    const previewMiddlewares: Function[] = [];
    isolation.configurePreviewServer({ middlewares: { use: (fn) => previewMiddlewares.push(fn) } });
    sharedWasm.configureServer({ middlewares: { use: (fn) => devMiddlewares.push(fn) } });

    await sharedWasm.configResolved({
      root: tmpRoot,
      publicDir,
      base: '/subpath/',
      build: { outDir: 'dist' },
    });

    const makeMockRes = () => {
      const headers = new Map<string, string>();
      let body: unknown = null;
      const res = {
        statusCode: 0,
        setHeader(k: string, v: string) {
          headers.set(k, v);
        },
        end(payload?: unknown) {
          body = payload;
        },
      };
      return { res, headers, getBody: () => body };
    };

    // GET .gscnb from configured sceneBundles.dir with subpath base stripped
    const getHit = makeMockRes();
    await devMiddlewares[0]!(
      { url: '/subpath/scenes/levels/arena.gscnb?v=1', method: 'GET' },
      getHit.res,
      () => {},
    );
    expect(getHit.res.statusCode).toBe(200);
    expect(getHit.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(getHit.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(getHit.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(Buffer.compare(getHit.getBody() as Buffer, bundleBytes)).toBe(0);

    // HEAD .gscnb returns empty body with exact Content-Length
    const headHit = makeMockRes();
    await devMiddlewares[0]!(
      { url: '/scenes/boss.gscnb', method: 'HEAD' },
      headHit.res,
      () => {},
    );
    expect(headHit.res.statusCode).toBe(200);
    expect(headHit.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(headHit.headers.get('Content-Length')).toBe(String(extraBytes.byteLength));
    expect(headHit.getBody()).toBeUndefined();

    // Traversal %2e%2e returns 400
    const badTraversal = makeMockRes();
    await devMiddlewares[0]!(
      { url: '/scenes/%2e%2e/secret.gscnb', method: 'GET' },
      badTraversal.res,
      () => {},
    );
    expect(badTraversal.res.statusCode).toBe(400);

    // Missing .gscnb returns 404
    const missingBundle = makeMockRes();
    await devMiddlewares[0]!(
      { url: '/scenes/missing.gscnb', method: 'GET' },
      missingBundle.res,
      () => {},
    );
    expect(missingBundle.res.statusCode).toBe(404);

    // Preview middleware sets octet-stream + CORP same-origin on .gscnb requests
    const previewHeaders = new Map<string, string>();
    previewMiddlewares[0]!(
      { url: '/scenes/levels/arena.gscnb' },
      { setHeader: (k: string, v: string) => previewHeaders.set(k, v) },
      () => {},
    );
    expect(previewHeaders.get('Content-Type')).toBe('application/octet-stream');
    expect(previewHeaders.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(previewHeaders.get('Content-Security-Policy')).toBe(ENGINE_CSP_HEADER);

    // Fallback serving from Vite publicDir when bundle does not sit under sceneBundlesDir
    const publicPlugins = createEngineVitePlugins({
      projectRoot: tmpRoot,
      wasmDir,
    });
    const publicShared = publicPlugins[1] as unknown as {
      configResolved: (cfg: { root: string; publicDir: string; base: string; build: { outDir: string } }) => Promise<void>;
      configureServer: (s: { middlewares: { use: (fn: Function) => void } }) => void;
    };
    const publicMiddlewares: Function[] = [];
    publicShared.configureServer({ middlewares: { use: (fn) => publicMiddlewares.push(fn) } });
    await publicShared.configResolved({
      root: tmpRoot,
      publicDir,
      base: '/',
      build: { outDir: 'dist' },
    });
    const publicHit = makeMockRes();
    await publicMiddlewares[0]!(
      { url: '/scenes/starter.gscnb', method: 'GET' },
      publicHit.res,
      () => {},
    );
    expect(publicHit.res.statusCode).toBe(200);
    expect(publicHit.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(Buffer.compare(publicHit.getBody() as Buffer, publicBytes)).toBe(0);

    // closeBundle copies only .gscnb files into dist/scenes/
    await sharedWasm.closeBundle.call({ warn: vi.fn(), error: vi.fn() });
    expect(existsSync(join(outDir, 'scenes', 'levels', 'arena.gscnb'))).toBe(true);
    expect(existsSync(join(outDir, 'scenes', 'boss.gscnb'))).toBe(true);
    expect(existsSync(join(outDir, 'scenes', 'levels', 'notes.txt'))).toBe(false);
    expect(Buffer.compare(readFileSync(join(outDir, 'scenes', 'levels', 'arena.gscnb')), bundleBytes)).toBe(0);
    expect(Buffer.compare(readFileSync(join(outDir, 'scenes', 'boss.gscnb')), extraBytes)).toBe(0);
  });

  it('validates *.gscene.json, *.vat.json, and gerry.config.json live on HMR via handleHotUpdate without WS overlay', async () => {
    const tmpRoot = makeTempDir('gerry-vite-hmr-');
    const wasmDir = join(tmpRoot, 'wasm');
    mkdirSync(wasmDir, { recursive: true });
    for (const f of EXPECTED_WASM_FILES) {
      writeFileSync(join(wasmDir, f), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    }

    const errors: string[] = [];
    const warns: string[] = [];
    const wsSend = vi.fn();
    const plugins = createEngineVitePlugins({
      projectRoot: tmpRoot,
      wasmDir,
      logger: {
        error: (msg) => errors.push(msg),
        warn: (msg) => warns.push(msg),
      },
    });
    expect(plugins).toHaveLength(3);
    const sharedWasm = plugins[1] as unknown as {
      configResolved: (cfg: { root: string; publicDir: string; base: string; build: { outDir: string } }) => Promise<void>;
      handleHotUpdate: (ctx: {
        file: string;
        read: () => Promise<string>;
        server: { ws: { send: (...args: unknown[]) => void } };
      }) => Promise<void>;
    };
    await sharedWasm.configResolved({
      root: tmpRoot,
      publicDir: join(tmpRoot, 'public'),
      base: '/',
      build: { outDir: 'dist' },
    });

    // 1. Unrelated TS file is skipped cleanly
    await sharedWasm.handleHotUpdate({
      file: join(tmpRoot, 'src/main.ts'),
      read: async () => 'invalid json {{{',
      server: { ws: { send: wsSend } },
    });
    expect(errors).toEqual([]);
    expect(warns).toEqual([]);

    // 2. Invalid *.gscene.json logs GE_* terminal error without triggering WS overlay
    await sharedWasm.handleHotUpdate({
      file: join(tmpRoot, 'scenes/bad.gscene.json'),
      read: async () =>
        JSON.stringify({
          schema: 'gerry.scene/99',
          entities: [{ id: 'broken', emitter: { bus: 'critical' } }],
        }),
      server: { ws: { send: wsSend } },
    });
    expect(errors.some((e) => e.includes('GE_SCENE_SCHEMA'))).toBe(true);
    expect(errors.some((e) => e.includes('GE_SCENE_INLINE_EMITTER_SOUND'))).toBe(true);
    expect(wsSend).not.toHaveBeenCalled();

    // 3. Invalid *.vat.json & gerry.config.json log schema errors cleanly
    errors.length = 0;
    await sharedWasm.handleHotUpdate({
      file: join(tmpRoot, 'assets/bad.vat.json'),
      read: async () => JSON.stringify({ schema: 'gerry.vat/99' }),
      server: { ws: { send: wsSend } },
    });
    expect(errors.some((e) => e.includes('GE_SCHEMA_'))).toBe(true);

    errors.length = 0;
    await sharedWasm.handleHotUpdate({
      file: join(tmpRoot, 'gerry.config.json'),
      read: async () => JSON.stringify({ schemaVersion: 1, mode: '3d', unknownKey: true }),
      server: { ws: { send: wsSend } },
    });
    expect(errors.some((e) => e.includes('GE_SCHEMA_UNKNOWN_PROPERTY'))).toBe(true);
    expect(wsSend).not.toHaveBeenCalled();
  });

  it('rejects symlink escapes via realpathSync, throws loud zstddec shim mismatch, and copies only expectedFiles in closeBundle', async () => {
    const tmpRoot = makeTempDir('gerry-vite-sec-');
    const wasmDir = join(tmpRoot, 'wasm-src');
    const bundlesDir = join(tmpRoot, 'bundles');
    const outsideDir = join(tmpRoot, 'outside');
    const outDir = join(tmpRoot, 'dist');
    mkdirSync(wasmDir, { recursive: true });
    mkdirSync(bundlesDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // 1. Symlink/junction escape blocked by realpathSync canonical check
    writeFileSync(join(outsideDir, 'secret.gscnb'), Buffer.from('GSCN'));
    writeFileSync(join(outsideDir, 'secret.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    const escLinkDir = join(bundlesDir, 'escaped-dir');
    symlinkSync(outsideDir, escLinkDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(resolveSafeSceneBundlePath(bundlesDir, 'escaped-dir/secret.gscnb')).toBeNull();

    // Also test a directory symlink matching wasm dir
    const escWasmSub = join(wasmDir, 'escaped.wasm');
    try {
      symlinkSync(join(outsideDir, 'secret.wasm'), escWasmSub);
      expect(resolveSafeWasmFilePath(wasmDir, 'escaped.wasm')).toBeNull();
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; directory junction already verified
    }

    // 2. Unpatched zstddec.module.js CSP shim mismatch throws loud build error
    const zstdShim = createBasisEsmShimPlugin('sec-zstd') as unknown as {
      transform: (code: string, id: string) => { code: string; map: null } | null;
    };
    expect(() =>
      zstdShim.transform(
        'const url = "data:application/wasm;base64," + wasm; const x = await fetch(url);',
        '/repo/node_modules/three/examples/jsm/libs/zstddec.module.js',
      ),
    ).toThrow(/Failed to rewrite Three\.js zstddec\.module\.js CSP/i);

    // 3. closeBundle copies EXPECTED_WASM_FILES + OPTIONAL_WASM_FILES (when present), ignoring extra/rogue .wasm files in wasmDir
    for (const fileName of [...EXPECTED_WASM_FILES, ...OPTIONAL_WASM_FILES]) {
      writeFileSync(join(wasmDir, fileName), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    }
    writeFileSync(join(wasmDir, 'rogue_extra.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x99]));

    const pluginsSec = gerryEngine({ wasmDir }) as unknown as Array<{
      configResolved: (cfg: Record<string, unknown>) => Promise<void>;
      closeBundle: { call: (ctx: { warn: () => void; error: (msg: string) => void }) => Promise<void> };
    }>;
    const sharedWasm = pluginsSec[1]!;
    await sharedWasm.configResolved({
      root: tmpRoot,
      publicDir: join(tmpRoot, 'public'),
      base: '/',
      build: { outDir: 'dist' },
    });
    const errSpy = vi.fn();
    await sharedWasm.closeBundle.call({ warn: vi.fn(), error: errSpy });
    expect(errSpy).not.toHaveBeenCalled();
    for (const fileName of [...EXPECTED_WASM_FILES, ...OPTIONAL_WASM_FILES]) {
      expect(existsSync(join(outDir, 'wasm', fileName))).toBe(true);
    }
    expect(existsSync(join(outDir, 'wasm', 'rogue_extra.wasm'))).toBe(false);
  });
});
