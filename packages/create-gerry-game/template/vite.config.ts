import { defineConfig } from 'vite';
import { createBasisEsmShimPlugin, gerryEngine } from '@gerry-engine/vite-plugin';

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? './',
  plugins: gerryEngine({
    namePrefix: '{{PROJECT_NAME}}',
    mode: '{{MODE}}',
    // Optional: serve & copy cooked `.gscnb` binary scene bundles outside `public/`:
    // sceneBundlesDir: './scenes',
  }),
  worker: {
    format: 'es',
    plugins: () => [createBasisEsmShimPlugin('{{PROJECT_NAME}}-worker')],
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
