import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import {
  createBasisEsmShimPlugin,
  createEngineVitePlugins,
} from '../../tools/vite-engine-plugin.mjs';

const monorepoRoot = resolve(import.meta.dirname, '../..');
const sharedWasmDir = resolve(monorepoRoot, 'packages/abi/wasm');

export default defineConfig({
  // Relative `./` keeps local/preview builds relocatable; subpath deploys pass VITE_BASE_PATH=/gerry-engine/
  base: process.env.VITE_BASE_PATH ?? './',
  plugins: createEngineVitePlugins({
    wasmDir: sharedWasmDir,
    namePrefix: 'gerry-engine-bench',
  }),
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
    plugins: () => [createBasisEsmShimPlugin('gerry-engine-bench-worker')],
  },
  build: {
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1600,
  },
  server: {
    host: '127.0.0.1',
    port: 4174,
  },
  preview: {
    host: '127.0.0.1',
    port: 4174,
  },
});
