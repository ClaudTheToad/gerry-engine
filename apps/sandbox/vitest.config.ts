import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const rootDir = resolve(import.meta.dirname, '../..');

export default defineConfig({
  resolve: {
    alias: {
      '@gerry-engine/abi': resolve(rootDir, 'packages/abi/src/index.ts'),
      '@gerry-engine/platform-input': resolve(rootDir, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/ui-layer/loading-curtain': resolve(rootDir, 'packages/ui-layer/src/loading-curtain.ts'),
      '@gerry-engine/ui-layer': resolve(rootDir, 'packages/ui-layer/src/index.ts'),
      '@gerry-engine/renderer-webgpu/look': resolve(rootDir, 'packages/renderer-webgpu/src/look.ts'),
      '@gerry-engine/renderer-webgpu': resolve(rootDir, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/audio-host/host': resolve(rootDir, 'packages/audio-host/src/host.ts'),
      '@gerry-engine/audio-host/worklet-entry': resolve(rootDir, 'packages/audio-host/src/worklet-entry.ts'),
      '@gerry-engine/audio-host': resolve(rootDir, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/audio/occlusion': resolve(rootDir, 'packages/audio/src/occlusion/index.ts'),
      '@gerry-engine/audio/strings': resolve(rootDir, 'packages/audio/src/strings.ts'),
      '@gerry-engine/audio': resolve(rootDir, 'packages/audio/src/index.ts'),
      '@gerry-engine/audio-three': resolve(rootDir, 'packages/audio-three/src/index.ts'),
      '@gerry-engine/audio-babylon': resolve(rootDir, 'packages/audio-babylon/src/index.ts'),
      '@gerry-engine/audio-pack': resolve(rootDir, 'packages/audio-pack/src/index.ts'),
      '@gerry-engine/runtime/flags': resolve(rootDir, 'packages/runtime/src/flags.ts'),
      '@gerry-engine/runtime/bootstrap': resolve(rootDir, 'packages/runtime/src/bootstrap.ts'),
      '@gerry-engine/runtime/inspector': resolve(rootDir, 'packages/runtime/src/inspector.ts'),
      '@gerry-engine/runtime/look': resolve(rootDir, 'packages/runtime/src/look.ts'),
      '@gerry-engine/runtime/bugreport': resolve(rootDir, 'packages/runtime/src/bugreport.ts'),
      '@gerry-engine/runtime/errors': resolve(rootDir, 'packages/runtime/src/errors.ts'),
      '@gerry-engine/runtime': resolve(rootDir, 'packages/runtime/src/index.ts'),
      '@gerry-engine/gameplay/headless': resolve(rootDir, 'packages/gameplay/src/headless.ts'),
      '@gerry-engine/gameplay/worker': resolve(rootDir, 'packages/gameplay/src/worker.ts'),
      '@gerry-engine/gameplay/scene': resolve(rootDir, 'packages/gameplay/src/scene.ts'),
      '@gerry-engine/gameplay/unstable': resolve(rootDir, 'packages/gameplay/src/unstable.ts'),
      '@gerry-engine/gameplay': resolve(rootDir, 'packages/gameplay/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
