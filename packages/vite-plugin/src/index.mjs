import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

const WASM_PATH_RE = /\/wasm\/([a-zA-Z0-9._-]+\.wasm)$/;

/**
 * Canonical Gerry Engine Wasm binary filenames served under `/wasm/` and copied into `dist/wasm/`.
 */
export const EXPECTED_WASM_FILES = Object.freeze([
  'gerry_sim_simd128.wasm',
  'gerry_sim_relaxed.wasm',
  'gerry_audio_dsp.wasm',
]);

/**
 * Canonical Gerry Engine 2D (`dim2`) Wasm binary filenames served under `/wasm/` and copied into `dist/wasm/`.
 */
export const EXPECTED_2D_WASM_FILES = Object.freeze([
  'gerry_sim_2d_simd128.wasm',
  'gerry_sim_2d_relaxed.wasm',
  'gerry_audio_dsp.wasm',
]);

/**
 * Strict production Content-Security-Policy (zero `eval`, zero `blob:` workers, zero `'unsafe-inline'` styles).
 * Allows `'wasm-unsafe-eval'` for `WebAssembly.compileStreaming` / `instantiateStreaming`.
 */
export const ENGINE_CSP_HEADER =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';";

/**
 * Development Content-Security-Policy extending `connect-src` ONLY with loopback WebSocket HMR.
 */
export const ENGINE_DEV_CSP_HEADER =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';";

/**
 * Isolated per-worker CSP scoped EXCLUSIVELY to the Basis Universal KTX2 transcoder worker
 * (`basis-transcoder.worker*.js`). Three.js's Emscripten-Embind `basis_transcoder.js` invokes
 * `new Function(...)` inside `craftInvokerFunction`, so `'unsafe-eval'` is quarantined strictly
 * inside this stateless worker (`default-src 'none'; worker-src 'none'`) while keeping the main
 * document and simulation/render worker 100% free of `'unsafe-eval'`.
 */
export const BASIS_WORKER_CSP_HEADER =
  "default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none';";

const BASIS_WORKER_PATH_RE = /(?:^|\/)basis-transcoder\.worker(?:-[a-zA-Z0-9_-]+)?\.(?:m?js|ts)$/;

/**
 * Returns `true` when `rawUrl` targets the isolated Basis transcoder worker script
 * (built `/assets/basis-transcoder.worker-*.js`, subpath `/:subpath/assets/...`, or Vite dev `.ts`).
 */
export function isBasisTranscoderWorkerPath(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const pathname = rawUrl.split('?')[0] ?? '';
  return BASIS_WORKER_PATH_RE.test(pathname);
}

/**
 * Applies COOP/COEP/CORP + strict Content-Security-Policy headers to a Node HTTP/Connect response.
 */
export function applySecurityAndIsolationHeaders(res, isDev = false, options = {}) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  const csp = options?.isBasisWorker
    ? BASIS_WORKER_CSP_HEADER
    : isDev
      ? ENGINE_DEV_CSP_HEADER
      : ENGINE_CSP_HEADER;
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

const ZSTD_DATA_FETCH_RE =
  /fetch\(\s*(["'`])data:application\/wasm;base64,\$\{wasm\}\1\s*\)\.then\(\s*\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*\2\.arrayBuffer\(\)\s*\)/g;
const ZSTD_CSP_SAFE_DECODE_EXPR =
  'Promise.resolve(Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0)).buffer)';

/**
 * Creates a standalone Vite plugin exposing Three.js's UMD `basis_transcoder.js` as a clean ES
 * default export so static `{ type: 'module' }` KTX2 transcoder workers run with zero Blob URLs,
 * and rewrites `zstddec.module.js`'s `fetch("data:application/wasm;base64,...")` to CSP-safe
 * `atob` decoding (`connect-src 'self'` compliant).
 * Must be passed to BOTH root `plugins` (for `vite dev`) and `worker.plugins: () => [...]`
 * (for Vite 8 production worker bundles).
 */
export function createBasisEsmShimPlugin(namePrefix = 'gerry-engine') {
  return {
    name: `${namePrefix}-basis-esm-shim`,
    transform(code, id) {
      const cleanId = id.split('?')[0] ?? '';
      if (
        cleanId.endsWith('/libs/basis/basis_transcoder.js') ||
        cleanId.endsWith('\\libs\\basis\\basis_transcoder.js')
      ) {
        if (!code.includes('export default')) {
          return {
            code: `${code}\nexport default BASIS;\n`,
            map: null,
          };
        }
      }
      if (
        cleanId.endsWith('/libs/zstddec.module.js') ||
        cleanId.endsWith('\\libs\\zstddec.module.js')
      ) {
        ZSTD_DATA_FETCH_RE.lastIndex = 0;
        const replaced = code.replace(ZSTD_DATA_FETCH_RE, ZSTD_CSP_SAFE_DECODE_EXPR);
        if (replaced !== code) {
          return {
            code: replaced,
            map: null,
          };
        }
      }
      return null;
    },
  };
}

/**
 * Resolves a requested Wasm filename inside `wasmDir` with strict path-traversal rejection.
 * Returns `null` if the filename is unsafe or escapes `wasmDir`.
 */
export function resolveSafeWasmFilePath(wasmDir, fileName) {
  if (
    !fileName ||
    fileName.includes('\0') ||
    fileName.includes(':') ||
    fileName.includes('..') ||
    fileName.includes('/') ||
    fileName.includes('\\')
  ) {
    return null;
  }
  const normalizedRoot = resolve(wasmDir);
  const candidate = resolve(normalizedRoot, fileName);
  const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
  if (!candidate.startsWith(rootPrefix)) {
    return null;
  }
  return candidate;
}

function readGerryConfig(projectRoot, explicitConfigPath) {
  const configPath = explicitConfigPath
    ? resolve(projectRoot, explicitConfigPath)
    : resolve(projectRoot, 'gerry.config.json');
  if (!existsSync(configPath)) {
    return { config: null, configPath };
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return { config: parsed && typeof parsed === 'object' ? parsed : null, configPath };
  } catch (err) {
    throw new Error(
      `Failed to parse Gerry config at '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function resolveExpectedWasmFiles(options = {}, projectRoot = process.cwd()) {
  if (Array.isArray(options.expectedWasmFiles) && options.expectedWasmFiles.length > 0) {
    return options.expectedWasmFiles;
  }
  if (options.mode === '2d') {
    return EXPECTED_2D_WASM_FILES;
  }
  if (options.mode === '3d') {
    return EXPECTED_WASM_FILES;
  }

  const wasmOpt = options.wasm && typeof options.wasm === 'object' ? options.wasm : {};
  try {
    const { config } = readGerryConfig(projectRoot, wasmOpt.configPath);
    if (config?.mode === '2d') {
      return EXPECTED_2D_WASM_FILES;
    }
    if (config?.mode === '3d') {
      return EXPECTED_WASM_FILES;
    }
  } catch {
    // Config parse errors are surfaced by resolveExplicitOrConfiguredWasmDir / resolveEngineWasmDir.
  }

  const lockPath = wasmOpt.lockPath
    ? resolve(projectRoot, wasmOpt.lockPath)
    : resolve(projectRoot, 'gerry.lock.json');
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (lock?.mode === '2d') {
        return EXPECTED_2D_WASM_FILES;
      }
      if (
        Array.isArray(lock?.files) &&
        lock.files.some((f) => typeof f?.name === 'string' && f.name.startsWith('gerry_sim_2d_')) &&
        !lock.files.some(
          (f) => f?.name === 'gerry_sim_simd128.wasm' || f?.name === 'gerry_sim_relaxed.wasm',
        )
      ) {
        return EXPECTED_2D_WASM_FILES;
      }
    } catch {
      // Ignore invalid lock JSON here; CLI ensureWasm will report detailed lock validation error.
    }
  }

  return EXPECTED_WASM_FILES;
}

async function loadDefaultEnsureWasm() {
  try {
    const cli = await import('@gerry-engine/cli');
    if (typeof cli.ensureWasm === 'function') {
      return cli.ensureWasm;
    }
  } catch {
    // Fall back to monorepo sibling resolution when workspace package links are absent.
  }
  const cliSibling = await import('../../cli/src/index.mjs');
  if (typeof cliSibling.ensureWasm !== 'function') {
    throw new Error('Could not resolve ensureWasm() from @gerry-engine/cli.');
  }
  return cliSibling.ensureWasm;
}

/**
 * Synchronously resolves an explicit `wasmDir` from options, `GERRY_WASM_DIR`, or `gerry.config.json`.
 * Returns `null` when no explicit directory is configured and `ensureWasm()` fallback should run.
 */
export function resolveExplicitOrConfiguredWasmDir(options = {}) {
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const env = options.env ?? process.env;

  if (typeof options.wasmDir === 'string' && options.wasmDir.trim().length > 0) {
    return {
      wasmDir: resolve(projectRoot, options.wasmDir.trim()),
      source: 'option:wasmDir',
    };
  }

  const wasmOpt = options.wasm;
  if (typeof wasmOpt === 'string' && wasmOpt.trim().length > 0) {
    return {
      wasmDir: resolve(projectRoot, wasmOpt.trim()),
      source: 'option:wasm',
    };
  }
  if (wasmOpt && typeof wasmOpt === 'object' && typeof wasmOpt.dir === 'string' && wasmOpt.dir.trim().length > 0) {
    return {
      wasmDir: resolve(projectRoot, wasmOpt.dir.trim()),
      source: 'option:wasm.dir',
    };
  }

  const envDir = env?.GERRY_WASM_DIR;
  if (typeof envDir === 'string' && envDir.trim().length > 0) {
    return {
      wasmDir: resolve(projectRoot, envDir.trim()),
      source: 'env:GERRY_WASM_DIR',
    };
  }

  const { config, configPath } = readGerryConfig(projectRoot, wasmOpt?.configPath);
  const configDir = config?.wasm?.dir;
  if (typeof configDir === 'string' && configDir.trim().length > 0) {
    return {
      wasmDir: resolve(dirname(configPath), configDir.trim()),
      source: 'config:gerry.config.json',
    };
  }

  return null;
}

/**
 * Resolves the Wasm binary directory following priority order:
 *   1. Explicit `options.wasmDir` / `options.wasm.dir`
 *   2. `GERRY_WASM_DIR` environment variable
 *   3. `gerry.config.json` (`wasm.dir`)
 *   4. `@gerry-engine/cli` `ensureWasm()` fallback (reading `gerry.lock.json`)
 */
export async function resolveEngineWasmDir(options = {}) {
  const syncResolution = resolveExplicitOrConfiguredWasmDir(options);
  if (syncResolution) {
    return syncResolution;
  }

  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const env = options.env ?? process.env;
  const wasmOpt = options.wasm && typeof options.wasm === 'object' ? options.wasm : {};
  const { config } = readGerryConfig(projectRoot, wasmOpt.configPath);
  const configWasm = config?.wasm && typeof config.wasm === 'object' ? config.wasm : {};

  const ensureFn =
    typeof options.ensureWasm === 'function' ? options.ensureWasm : await loadDefaultEnsureWasm();
  const ensured = await ensureFn({
    projectRoot,
    lockPath: wasmOpt.lockPath,
    cacheDir: wasmOpt.cacheDir ?? configWasm.cacheDir,
    mirror: wasmOpt.mirror,
    offline: wasmOpt.offline,
    strict: wasmOpt.strict ?? configWasm.strict,
    allowUnattested: wasmOpt.allowUnattested,
    quiet: wasmOpt.quiet ?? true,
    env,
  });

  if (!ensured || typeof ensured.wasmDir !== 'string' || ensured.wasmDir.length === 0) {
    throw new Error('ensureWasm() did not return a valid wasmDir.');
  }

  return {
    wasmDir: resolve(ensured.wasmDir),
    source: 'cli:ensureWasm',
    ensureResult: ensured,
  };
}

/**
 * Creates the shared Vite 8 COOP/COEP/CORP + CSP + canonical Wasm plugins for `@gerry-engine` apps.
 *
 * - `vite dev` (`configureServer`): serves canonical `gerry_*.wasm` with strict path checks.
 * - `vite build` (`closeBundle`): copies canonical `.wasm` artifacts into `<outDir>/wasm/`.
 * - `vite preview` (`configurePreviewServer`): applies COOP/COEP/CORP + strict CSP WITHOUT intercepting
 *   `/wasm/`, ensuring preview genuinely verifies the built `dist/wasm/` artifacts!
 */
export function createEngineVitePlugins(options = {}) {
  const prefix = options.namePrefix ?? 'gerry-engine';
  const env = options.env ?? process.env;

  const syncResolved = resolveExplicitOrConfiguredWasmDir(options);
  let activeWasmDir = syncResolved ? syncResolved.wasmDir : null;
  let resolvePromise = null;
  let resolvedOutDir = null;
  let detectedRoot = options.projectRoot ? resolve(options.projectRoot) : null;

  async function ensureResolvedWasmDir() {
    if (activeWasmDir) {
      return activeWasmDir;
    }
    if (!resolvePromise) {
      resolvePromise = resolveEngineWasmDir({
        ...options,
        projectRoot: detectedRoot ?? options.projectRoot ?? process.cwd(),
      }).then((res) => {
        activeWasmDir = res.wasmDir;
        return activeWasmDir;
      });
    }
    return resolvePromise;
  }

  const isolationPlugin = {
    name: `${prefix}-coop-coep-csp-headers`,
    config() {
      return {
        optimizeDeps: {
          exclude: ['three/addons/libs/zstddec.module.js'],
        },
      };
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        applySecurityAndIsolationHeaders(res, true, {
          isBasisWorker: isBasisTranscoderWorkerPath(req.url ?? ''),
        });
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        applySecurityAndIsolationHeaders(res, false, {
          isBasisWorker: isBasisTranscoderWorkerPath(req.url ?? ''),
        });
        next();
      });
    },
  };

  const sharedWasmPlugin = {
    name: `${prefix}-shared-wasm`,
    async configResolved(config) {
      detectedRoot = options.projectRoot ? resolve(options.projectRoot) : resolve(config.root);
      resolvedOutDir = resolve(config.root, config.build.outDir);
      if (!activeWasmDir) {
        await ensureResolvedWasmDir();
      }
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? '';
        const pathname = rawUrl.split('?')[0] ?? '';
        const match = WASM_PATH_RE.exec(pathname);
        if (!match) {
          next();
          return;
        }

        try {
          const wasmDir = await ensureResolvedWasmDir();
          const fileName = match[1];
          const filePath = resolveSafeWasmFilePath(wasmDir, fileName);
          applySecurityAndIsolationHeaders(res, true);

          if (!filePath) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end('Invalid Wasm asset path.');
            return;
          }

          if (!existsSync(filePath)) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end(
              `Missing Wasm binary '${fileName}' in '${wasmDir}'. Run 'pnpm build:wasm' or 'gerry wasm ensure' first.`,
            );
            return;
          }

          const bytes = readFileSync(filePath);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/wasm');
          res.setHeader('Content-Length', String(bytes.byteLength));
          res.setHeader('Cache-Control', 'no-cache');
          if (req.method === 'HEAD') {
            res.end();
          } else {
            res.end(bytes);
          }
        } catch (err) {
          next(err);
        }
      });
    },
    async closeBundle() {
      if (!resolvedOutDir) return;
      const allowMissing = (env?.ENGINE_ALLOW_MISSING_WASM ?? process.env.ENGINE_ALLOW_MISSING_WASM) === '1';
      let wasmDir = activeWasmDir;
      if (!wasmDir) {
        try {
          wasmDir = await ensureResolvedWasmDir();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (allowMissing) {
            this.warn(msg);
            return;
          }
          this.error(msg);
          return;
        }
      }

      if (!existsSync(wasmDir)) {
        const msg = `Wasm directory '${wasmDir}' not found. Run 'pnpm build:wasm' (or 'gerry wasm ensure' in standalone projects) before building.`;
        if (allowMissing) {
          this.warn(msg);
          return;
        }
        this.error(msg);
        return;
      }

      const present = readdirSync(wasmDir).filter((name) => name.endsWith('.wasm'));
      const presentSet = new Set(present);
      const expectedFiles = resolveExpectedWasmFiles(
        options,
        detectedRoot ?? options.projectRoot ?? process.cwd(),
      );
      const missing = expectedFiles.filter((expected) => !presentSet.has(expected));
      if (missing.length > 0) {
        const msg = `Missing required Wasm binaries in '${wasmDir}': ${missing.join(', ')}. Run 'pnpm build:wasm' (or 'gerry wasm ensure') first.`;
        if (allowMissing) {
          this.warn(msg);
        } else {
          this.error(msg);
          return;
        }
      }

      const dstDir = resolve(resolvedOutDir, 'wasm');
      mkdirSync(dstDir, { recursive: true });
      for (const fileName of present) {
        const safeSrc = resolveSafeWasmFilePath(wasmDir, fileName);
        if (!safeSrc) continue;
        copyFileSync(safeSrc, resolve(dstDir, fileName));
      }
    },
  };

  const basisEsmShimPlugin = createBasisEsmShimPlugin(prefix);

  return [isolationPlugin, sharedWasmPlugin, basisEsmShimPlugin];
}

/**
 * Primary Vite 8 plugin entry for standalone Gerry Engine game projects.
 * Automatically resolves Wasm binaries via `GERRY_WASM_DIR` -> `gerry.config.json` -> `gerry wasm ensure`.
 */
export function gerryEngine(options = {}) {
  return createEngineVitePlugins(options);
}
