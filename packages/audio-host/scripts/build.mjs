import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function locateCargoTargetDir() {
  if (process.env.CARGO_TARGET_DIR) {
    return process.env.CARGO_TARGET_DIR;
  }
  const configToml = resolve(repoRoot, '.cargo/config.toml');
  if (existsSync(configToml)) {
    const m = readFileSync(configToml, 'utf8').match(/target-dir\s*=\s*"([^"]+)"/);
    if (m?.[1]) return m[1];
  }
  return 'C:\\.cargo-target';
}

function buildWasmVariants() {
  mkdirSync(distDir, { recursive: true });
  const fullSrc = resolve(repoRoot, 'packages/abi/wasm/gerry_audio_dsp.wasm');
  if (!existsSync(fullSrc)) {
    execFileSync(
      'cargo',
      ['run', '--locked', '-p', 'xtask', '--', 'build-wasm', '--package=gerry-audio-dsp'],
      { cwd: repoRoot, stdio: 'inherit' },
    );
  }
  copyFileSync(fullSrc, resolve(distDir, 'gerry_audio_dsp.wasm'));

  // Build lite 16 MiB slab / 20 MiB (320-page) fixed-memory Wasm variant
  const rustflags = [
    '-Ctarget-feature=+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals',
    '-Clink-arg=--initial-memory=20971520',
    '-Clink-arg=--max-memory=20971520',
  ].join('\x1f');

  execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '-p',
      'gerry-audio-dsp',
      '--target',
      'wasm32-unknown-unknown',
      '--release',
      '--no-default-features',
      '--features',
      'c-abi,slab-mib-16',
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: rustflags },
      stdio: 'inherit',
    },
  );

  const cargoTarget = locateCargoTargetDir();
  const rawLite = resolve(cargoTarget, 'wasm32-unknown-unknown/release/gerry_audio_dsp.wasm');
  const distLite = resolve(distDir, 'gerry_audio_dsp.lite.wasm');
  const wasmOptBin = resolve(repoRoot, 'node_modules/binaryen/bin/wasm-opt');
  if (existsSync(wasmOptBin)) {
    execFileSync(
      'node',
      [
        wasmOptBin,
        rawLite,
        '-o',
        distLite,
        '-O3',
        '--one-caller-inline-max-function-size=200',
        '--inline-max-combined-binary-size=49152',
        '--enable-reference-types',
        '--enable-multivalue',
        '--enable-bulk-memory',
        '--enable-sign-ext',
        '--enable-nontrapping-float-to-int',
        '--enable-mutable-globals',
        '--enable-simd',
        '--strip-debug',
      ],
      { cwd: repoRoot, stdio: 'inherit' },
    );
  } else {
    copyFileSync(rawLite, distLite);
  }
}

const workletUrlPath = resolve(pkgDir, 'src/worklet-url.ts').replace(/\\/g, '/').toLowerCase();
const wasmUrlPath = resolve(pkgDir, 'src/wasm-url.ts').replace(/\\/g, '/').toLowerCase();

const audioHostDistUrlsPlugin = {
  name: 'audio-host-dist-urls',
  load(id) {
    const norm = id.replace(/\\/g, '/').toLowerCase();
    if (norm === workletUrlPath) {
      return `export const AUDIO_WORKLET_MODULE_URL = new URL('./worklet-entry.js', import.meta.url).href;\n`;
    }
    if (norm === wasmUrlPath) {
      return `export function resolveDefaultAudioWasmUrl(profile = 'full') {\n  return new URL(profile === 'lite' ? './gerry_audio_dsp.lite.wasm' : './gerry_audio_dsp.wasm', import.meta.url).href;\n}\n`;
    }
    return null;
  },
};

rmSync(distDir, { recursive: true, force: true });
rmSync(resolve(pkgDir, 'tsconfig.tsbuildinfo'), { force: true });
mkdirSync(distDir, { recursive: true });

buildWasmVariants();

// Build TypeScript declaration files first
const tscJs = require.resolve('typescript/bin/tsc');
execFileSync('node', [tscJs, '-p', resolve(pkgDir, 'tsconfig.json'), '--emitDeclarationOnly'], {
  cwd: repoRoot,
  stdio: 'inherit',
});

// Build minified standard ESM entries (`index.js` + `worklet-entry.js`) with zero Vite `?worker&url`
const bundle = await rolldown({
  input: {
    index: resolve(pkgDir, 'src/index.ts'),
    'worklet-entry': resolve(pkgDir, 'src/worklet-entry.ts'),
  },
  platform: 'browser',
  plugins: [audioHostDistUrlsPlugin],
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

// Fail build loudly if any dist JS artifact contains `?worker&url`
const distIndex = readFileSync(resolve(distDir, 'index.js'), 'utf8');
const distWorklet = readFileSync(resolve(distDir, 'worklet-entry.js'), 'utf8');
if (distIndex.includes('worker&url') || distWorklet.includes('worker&url')) {
  throw new Error('Built dist/ contains disallowed Vite ?worker&url query');
}

// Keep a copy of compiled wasm-loader signature check
writeFileSync(
  resolve(distDir, '.build-meta.json'),
  JSON.stringify(
    {
      indexBytes: Buffer.byteLength(distIndex),
      workletBytes: Buffer.byteLength(distWorklet),
      fullWasmBytes: readFileSync(resolve(distDir, 'gerry_audio_dsp.wasm')).byteLength,
      liteWasmBytes: readFileSync(resolve(distDir, 'gerry_audio_dsp.lite.wasm')).byteLength,
    },
    null,
    2,
  ) + '\n',
);
console.log('[audio-host build] Complete:', distDir);
