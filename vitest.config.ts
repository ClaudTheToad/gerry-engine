import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@gerry-engine/abi': resolve(import.meta.dirname, 'packages/abi/src/index.ts'),
      '@gerry-engine/platform-input': resolve(import.meta.dirname, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/ui-layer': resolve(import.meta.dirname, 'packages/ui-layer/src/index.ts'),
      '@gerry-engine/renderer-webgpu': resolve(import.meta.dirname, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/audio-host': resolve(import.meta.dirname, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/runtime': resolve(import.meta.dirname, 'packages/runtime/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/tests/**/*.test.ts', 'scripts/tests/**/*.test.ts', 'tools/tests/**/*.test.ts'],
    environment: 'node',
    // Serialize test files to prevent cross-worker CPU contention during Gate 0.4 microsecond DSP timing
    fileParallelism: false,
  },
});
