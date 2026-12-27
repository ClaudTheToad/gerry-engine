import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const bundle = await rolldown({
  input: {
    index: resolve(pkgDir, 'src/index.ts'),
    cli: resolve(pkgDir, 'src/cli.ts'),
  },
  platform: 'node',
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

// Prepend shebang cleanly on cli.js only
const cliPath = resolve(distDir, 'cli.js');
const cliSrc = readFileSync(cliPath, 'utf8');
if (!cliSrc.startsWith('#!')) {
  writeFileSync(cliPath, `#!/usr/bin/env node\n${cliSrc}`, 'utf8');
}

console.log('[audio-pack build] Complete:', distDir);
