import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@gerry-engine/abi': resolve(import.meta.dirname, 'packages/abi/src/index.ts'),
      '@gerry-engine/platform-input': resolve(import.meta.dirname, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/ui-layer/loading-curtain': resolve(import.meta.dirname, 'packages/ui-layer/src/loading-curtain.ts'),
      '@gerry-engine/ui-layer/error-banner': resolve(import.meta.dirname, 'packages/ui-layer/src/error-banner.ts'),
      '@gerry-engine/ui-layer': resolve(import.meta.dirname, 'packages/ui-layer/src/index.ts'),
      '@gerry-engine/renderer-webgpu/look': resolve(import.meta.dirname, 'packages/renderer-webgpu/src/look.ts'),
      '@gerry-engine/renderer-webgpu': resolve(import.meta.dirname, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/audio-host/host': resolve(import.meta.dirname, 'packages/audio-host/src/host.ts'),
      '@gerry-engine/audio-host/worklet-entry': resolve(import.meta.dirname, 'packages/audio-host/src/worklet-entry.ts'),
      '@gerry-engine/audio-host': resolve(import.meta.dirname, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/audio/occlusion': resolve(import.meta.dirname, 'packages/audio/src/occlusion/index.ts'),
      '@gerry-engine/audio/strings': resolve(import.meta.dirname, 'packages/audio/src/strings.ts'),
      '@gerry-engine/audio': resolve(import.meta.dirname, 'packages/audio/src/index.ts'),
      '@gerry-engine/audio-three': resolve(import.meta.dirname, 'packages/audio-three/src/index.ts'),
      '@gerry-engine/audio-babylon': resolve(import.meta.dirname, 'packages/audio-babylon/src/index.ts'),
      '@gerry-engine/audio-pack': resolve(import.meta.dirname, 'packages/audio-pack/src/index.ts'),
      '@gerry-engine/runtime/flags': resolve(import.meta.dirname, 'packages/runtime/src/flags.ts'),
      '@gerry-engine/runtime/bootstrap': resolve(import.meta.dirname, 'packages/runtime/src/bootstrap.ts'),
      '@gerry-engine/runtime/inspector': resolve(import.meta.dirname, 'packages/runtime/src/inspector.ts'),
      '@gerry-engine/runtime/look': resolve(import.meta.dirname, 'packages/runtime/src/look.ts'),
      '@gerry-engine/runtime/bugreport': resolve(import.meta.dirname, 'packages/runtime/src/bugreport.ts'),
      '@gerry-engine/runtime/errors': resolve(import.meta.dirname, 'packages/runtime/src/errors.ts'),
      '@gerry-engine/runtime': resolve(import.meta.dirname, 'packages/runtime/src/index.ts'),
      '@gerry-engine/gameplay/headless': resolve(import.meta.dirname, 'packages/gameplay/src/headless.ts'),
      '@gerry-engine/gameplay/worker': resolve(import.meta.dirname, 'packages/gameplay/src/worker.ts'),
      '@gerry-engine/gameplay/scene': resolve(import.meta.dirname, 'packages/gameplay/src/scene.ts'),
      '@gerry-engine/gameplay/unstable': resolve(import.meta.dirname, 'packages/gameplay/src/unstable.ts'),
      '@gerry-engine/gameplay': resolve(import.meta.dirname, 'packages/gameplay/src/index.ts'),
      '@gerry-engine/vite-plugin': resolve(import.meta.dirname, 'packages/vite-plugin/src/index.mjs'),
      '@gerry-engine/cli': resolve(import.meta.dirname, 'packages/cli/src/index.mjs'),
      '@gerry-engine/mcp/core': resolve(import.meta.dirname, 'packages/mcp/src/core/index.ts'),
      '@gerry-engine/mcp': resolve(import.meta.dirname, 'packages/mcp/src/index.ts'),
      'create-gerry-game': resolve(import.meta.dirname, 'packages/create-gerry-game/src/index.mjs'),
    },
  },
  test: {
    environment: 'node',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit-parallel',
          include: [
            'packages/**/tests/**/*.test.ts',
            'scripts/tests/**/*.test.ts',
            'tools/tests/**/*.test.ts',
          ],
          exclude: [
            '**/gate-0-4-audio-dsp.test.ts',
            'packages/create-gerry-game/template/**',
            '**/node_modules/**',
            '**/dist/**',
          ],
          fileParallelism: true,
          sequence: {
            groupOrder: 0,
          },
        },
      },
      {
        extends: true,
        test: {
          name: 'dsp-timing-isolated',
          include: ['packages/audio-host/tests/gate-0-4-audio-dsp.test.ts'],
          fileParallelism: false,
          sequence: {
            groupOrder: 1,
          },
        },
      },
    ],
  },
});
