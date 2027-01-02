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
    expectedWasmFiles: [
      'gerry_sim_simd128.wasm',
      'gerry_sim_relaxed.wasm',
      'gerry_sim_2d_simd128.wasm',
      'gerry_sim_2d_relaxed.wasm',
      'gerry_audio_dsp.wasm',
      'gerry_audio_dsp.lite.wasm',
    ],
  }),
  resolve: {
    alias: {
      '@gerry-engine/abi': resolve(monorepoRoot, 'packages/abi/src/index.ts'),
      '@gerry-engine/platform-input': resolve(monorepoRoot, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/ui-layer/loading-curtain': resolve(monorepoRoot, 'packages/ui-layer/src/loading-curtain.ts'),
      '@gerry-engine/ui-layer/error-banner': resolve(monorepoRoot, 'packages/ui-layer/src/error-banner.ts'),
      '@gerry-engine/ui-layer': resolve(monorepoRoot, 'packages/ui-layer/src/index.ts'),
      '@gerry-engine/renderer-webgpu/look': resolve(monorepoRoot, 'packages/renderer-webgpu/src/look.ts'),
      '@gerry-engine/renderer-webgpu': resolve(monorepoRoot, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/audio-host/worklet-entry': resolve(monorepoRoot, 'packages/audio-host/src/worklet-entry.ts'),
      '@gerry-engine/audio-host/gate': resolve(monorepoRoot, 'packages/audio-host/src/gate-0-4-browser.ts'),
      '@gerry-engine/audio-host/host': resolve(monorepoRoot, 'packages/audio-host/src/host.ts'),
      '@gerry-engine/audio-host': resolve(monorepoRoot, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/audio/occlusion': resolve(monorepoRoot, 'packages/audio/src/occlusion/index.ts'),
      '@gerry-engine/audio/strings': resolve(monorepoRoot, 'packages/audio/src/strings.ts'),
      '@gerry-engine/audio': resolve(monorepoRoot, 'packages/audio/src/index.ts'),
      '@gerry-engine/audio-three': resolve(monorepoRoot, 'packages/audio-three/src/index.ts'),
      '@gerry-engine/audio-babylon': resolve(monorepoRoot, 'packages/audio-babylon/src/index.ts'),
      '@gerry-engine/audio-pack': resolve(monorepoRoot, 'packages/audio-pack/src/index.ts'),
      '@gerry-engine/runtime/flags': resolve(monorepoRoot, 'packages/runtime/src/flags.ts'),
      '@gerry-engine/runtime/bootstrap': resolve(monorepoRoot, 'packages/runtime/src/bootstrap.ts'),
      '@gerry-engine/runtime/inspector': resolve(monorepoRoot, 'packages/runtime/src/inspector.ts'),
      '@gerry-engine/runtime/look': resolve(monorepoRoot, 'packages/runtime/src/look.ts'),
      '@gerry-engine/runtime/bugreport': resolve(monorepoRoot, 'packages/runtime/src/bugreport.ts'),
      '@gerry-engine/runtime/errors': resolve(monorepoRoot, 'packages/runtime/src/errors.ts'),
      '@gerry-engine/runtime': resolve(monorepoRoot, 'packages/runtime/src/index.ts'),
      '@gerry-engine/gameplay/headless': resolve(monorepoRoot, 'packages/gameplay/src/headless.ts'),
      '@gerry-engine/gameplay/worker': resolve(monorepoRoot, 'packages/gameplay/src/worker.ts'),
      '@gerry-engine/gameplay/scene': resolve(monorepoRoot, 'packages/gameplay/src/scene.ts'),
      '@gerry-engine/gameplay/unstable': resolve(monorepoRoot, 'packages/gameplay/src/unstable.ts'),
      '@gerry-engine/gameplay': resolve(monorepoRoot, 'packages/gameplay/src/index.ts'),
    },
  },
  worker: {
    format: 'es',
    plugins: () => [createBasisEsmShimPlugin('gerry-engine-bench-worker')],
  },
  build: {
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1600,
    modulePreload: false,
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
