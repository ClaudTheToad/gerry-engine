import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { createBasisEsmShimPlugin, gerryEngine } from '@gerry-engine/vite-plugin';

const monorepoWasmDir = resolve(import.meta.dirname, '../../packages/abi/wasm');

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? './',
  plugins: gerryEngine({
    namePrefix: 'gerry-lookdev-showcase',
    mode: '3d',
    ...(existsSync(monorepoWasmDir) ? { wasmDir: monorepoWasmDir } : {}),
  }),
  worker: {
    format: 'es',
    plugins: () => [createBasisEsmShimPlugin('gerry-lookdev-showcase-worker')],
  },
  build: {
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1600,
  },
});
