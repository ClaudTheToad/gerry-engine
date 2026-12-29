import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(__dirname, '..');
const repoRoot = resolve(pkgDir, '../..');
const distDir = resolve(pkgDir, 'dist');
const require = createRequire(import.meta.url);
const rolldownPath = createRequire(import.meta.resolve('vite')).resolve('rolldown');
const { rolldown } = await import(`file://${rolldownPath.replace(/\\/g, '/')}`);

rmSync(distDir, { recursive: true, force: true });
rmSync(resolve(pkgDir, 'tsconfig.tsbuildinfo'), { force: true });
mkdirSync(distDir, { recursive: true });

const tscJs = require.resolve('typescript/bin/tsc');
execFileSync('node', [tscJs, '-p', resolve(pkgDir, 'tsconfig.json'), '--emitDeclarationOnly'], {
  cwd: repoRoot,
  stdio: 'inherit',
});

const rewriteWorkerUrlsPlugin = {
  name: 'audio-worker-dist-urls',
  transform(code, id) {
    if (!id.endsWith('.ts')) return null;
    if (code.includes('./opus-decoder.worker.ts')) {
      return {
        code: code.replaceAll('./opus-decoder.worker.ts', './opus-decoder.worker.js'),
        map: null,
      };
    }
    return null;
  },
};

const bundle = await rolldown({
  input: {
    index: resolve(pkgDir, 'src/index.ts'),
    'occlusion/index': resolve(pkgDir, 'src/occlusion/index.ts'),
    strings: resolve(pkgDir, 'src/strings.ts'),
  },
  external: ['@gerry-engine/audio-host'],
  plugins: [rewriteWorkerUrlsPlugin],
  platform: 'browser',
  treeshake: true,
});

await bundle.write({
  dir: distDir,
  format: 'esm',
  minify: true,
  entryFileNames: '[name].js',
  chunkFileNames: 'chunks/[name]-[hash].js',
  sourcemap: false,
});
await bundle.close();

// Bundle opus-decoder.worker.js standalone (no chunk imports)
const workerBundle = await rolldown({
  input: {
    'opus-decoder.worker': resolve(pkgDir, 'src/opus-decoder.worker.ts'),
  },
  platform: 'browser',
  treeshake: true,
});

await workerBundle.write({
  dir: distDir,
  format: 'esm',
  minify: true,
  entryFileNames: '[name].js',
  codeSplitting: false,
  sourcemap: false,
});
await workerBundle.close();

console.log('[audio build] Complete:', distDir);
