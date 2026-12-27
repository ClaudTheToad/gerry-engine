import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const WASM_PATH_RE = /\/wasm\/([a-zA-Z0-9._-]+\.wasm)$/;
const EXPECTED_WASM_FILES = [
  'gerry_sim_simd128.wasm',
  'gerry_sim_relaxed.wasm',
  'gerry_audio_dsp.wasm',
];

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

/**
 * Creates a standalone Vite plugin exposing Three.js's UMD `basis_transcoder.js` as a clean ES
 * default export so static `{ type: 'module' }` KTX2 transcoder workers run with zero Blob URLs.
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

/**
 * Creates the shared Vite 8 COOP/COEP/CORP + CSP + canonical Wasm plugins for `@gerry-engine` apps.
 *
 * - `vite dev` (`configureServer`): serves canonical `packages/abi/wasm/*.wasm` with strict path checks.
 * - `vite build` (`closeBundle`): copies canonical `.wasm` artifacts into `<outDir>/wasm/`.
 * - `vite preview` (`configurePreviewServer`): applies COOP/COEP/CORP + strict CSP WITHOUT intercepting
 *   `/wasm/`, ensuring preview genuinely verifies the built `dist/wasm/` artifacts!
 */
export function createEngineVitePlugins(options) {
  const wasmDir = resolve(options.wasmDir);
  const prefix = options.namePrefix ?? 'gerry-engine';

  const isolationPlugin = {
    name: `${prefix}-coop-coep-csp-headers`,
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

  let resolvedOutDir = null;

  const sharedWasmPlugin = {
    name: `${prefix}-shared-wasm`,
    configResolved(config) {
      resolvedOutDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? '';
        const pathname = rawUrl.split('?')[0] ?? '';
        const match = WASM_PATH_RE.exec(pathname);
        if (!match) {
          next();
          return;
        }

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
            `Missing Wasm binary '${fileName}' in packages/abi/wasm/. Run 'pnpm build:wasm' first.`,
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
      });
    },
    closeBundle() {
      if (!resolvedOutDir) return;
      const allowMissing = process.env.ENGINE_ALLOW_MISSING_WASM === '1';
      if (!existsSync(wasmDir)) {
        const msg = "packages/abi/wasm/ not found. Run 'pnpm build:wasm' before building.";
        if (allowMissing) {
          this.warn(msg);
          return;
        }
        this.error(msg);
        return;
      }
      const present = readdirSync(wasmDir).filter((name) => name.endsWith('.wasm'));
      const presentSet = new Set(present);
      const missing = EXPECTED_WASM_FILES.filter((expected) => !presentSet.has(expected));
      if (missing.length > 0) {
        const msg = `Missing required Wasm binaries in packages/abi/wasm/: ${missing.join(', ')}. Run 'pnpm build:wasm' first.`;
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
