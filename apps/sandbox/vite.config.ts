import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const WASM_PATH_RE = /\/wasm\/([a-zA-Z0-9._-]+\.wasm)$/;
const EXPECTED_WASM_FILES = [
  'engine_sim_simd128.wasm',
  'engine_sim_relaxed.wasm',
  'engine_audio_dsp.wasm',
] as const;

function applyIsolationHeaders(res: { setHeader(name: string, value: string): void }): void {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function crossOriginIsolationPlugin(): Plugin {
  return {
    name: '3engine-coop-coep-headers',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        applyIsolationHeaders(res);
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((_req, res, next) => {
        applyIsolationHeaders(res);
        next();
      });
    },
  };
}

/**
 * Serves & emits canonical compiled Wasm binaries directly from `packages/abi/wasm/`
 * without duplicating `.wasm` artifacts across app `public/` folders.
 */
function sharedWasmPlugin(wasmDir: string): Plugin {
  const serveWasmMiddleware = (
    req: { url?: string; method?: string },
    res: {
      statusCode: number;
      setHeader(name: string, value: string): void;
      end(body?: string | Uint8Array): void;
    },
    next: () => void,
  ): void => {
    const rawUrl = req.url ?? '';
    const pathname = rawUrl.split('?')[0] ?? '';
    const match = WASM_PATH_RE.exec(pathname);
    if (!match) {
      next();
      return;
    }

    const fileName = match[1]!;
    const filePath = resolve(wasmDir, fileName);
    applyIsolationHeaders(res);

    if (!existsSync(filePath)) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(`Missing Wasm binary '${fileName}' in packages/abi/wasm/. Run 'pnpm build:wasm' first.`);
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
  };

  return {
    name: '3engine-shared-wasm',
    configureServer(server) {
      server.middlewares.use(serveWasmMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveWasmMiddleware);
    },
    generateBundle() {
      if (!existsSync(wasmDir)) {
        this.warn("packages/abi/wasm/ not found. Run 'pnpm build:wasm' before building.");
        return;
      }
      const present = new Set(
        readdirSync(wasmDir).filter((name) => name.endsWith('.wasm')),
      );
      for (const expected of EXPECTED_WASM_FILES) {
        if (!present.has(expected)) {
          this.warn(`Missing ${expected} in packages/abi/wasm/. Run 'pnpm build:wasm'.`);
        }
      }
      for (const fileName of present) {
        const source = readFileSync(resolve(wasmDir, fileName));
        this.emitFile({
          type: 'asset',
          fileName: `wasm/${fileName}`,
          source,
        });
      }
    },
  };
}

const monorepoRoot = resolve(import.meta.dirname, '../..');
const sharedWasmDir = resolve(monorepoRoot, 'packages/abi/wasm');

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? './',
  plugins: [crossOriginIsolationPlugin(), sharedWasmPlugin(sharedWasmDir)],
  resolve: {
    alias: {
      '@3engine/abi': resolve(monorepoRoot, 'packages/abi/src/index.ts'),
      '@3engine/platform-input': resolve(monorepoRoot, 'packages/platform-input/src/index.ts'),
      '@3engine/ui-layer': resolve(monorepoRoot, 'packages/ui-layer/src/index.ts'),
      '@3engine/renderer-webgpu': resolve(monorepoRoot, 'packages/renderer-webgpu/src/index.ts'),
      '@3engine/audio-host': resolve(monorepoRoot, 'packages/audio-host/src/index.ts'),
      '@3engine/engine-runtime': resolve(monorepoRoot, 'packages/engine-runtime/src/index.ts'),
    },
  },
  worker: {
    format: 'es',
  },
  build: {
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1600,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
});
