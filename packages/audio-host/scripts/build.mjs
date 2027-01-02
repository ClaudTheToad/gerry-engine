import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(__dirname, '..');
const repoRoot = resolve(pkgDir, '../..');
const defaultDistDir = resolve(pkgDir, 'dist');
const require = createRequire(import.meta.url);
const rolldownPath = createRequire(import.meta.resolve('vite')).resolve('rolldown');
const { rolldown } = await import(`file://${rolldownPath.replace(/\\/g, '/')}`);

function parseCliArgs(argv) {
  let wasmDirArg = '';
  let outDirArg = '';
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--wasm-dir') {
      wasmDirArg = argv[i + 1] ?? '';
      i++;
    } else if (raw.startsWith('--wasm-dir=')) {
      wasmDirArg = raw.slice('--wasm-dir='.length);
    } else if (raw === '--out-dir') {
      outDirArg = argv[i + 1] ?? '';
      i++;
    } else if (raw.startsWith('--out-dir=')) {
      outDirArg = raw.slice('--out-dir='.length);
    }
  }
  const resolved = wasmDirArg || process.env.GERRY_WASM_DIR?.trim() || 'packages/abi/wasm';
  return {
    wasmDir: resolve(repoRoot, resolved),
    distDir: outDirArg ? resolve(repoRoot, outDirArg) : defaultDistDir,
    customOutDir: Boolean(outDirArg),
  };
}

const { wasmDir, distDir, customOutDir } = parseCliArgs(process.argv.slice(2));

function locateCargoTargetDir() {
  const envTarget = process.env.CARGO_TARGET_DIR?.trim();
  if (envTarget) {
    return resolve(repoRoot, envTarget);
  }
  const configToml = resolve(repoRoot, '.cargo/config.toml');
  if (existsSync(configToml)) {
    const m = readFileSync(configToml, 'utf8').match(/target-dir\s*=\s*"([^"]+)"/);
    if (m?.[1]) return resolve(repoRoot, m[1]);
  }
  try {
    const metadataRaw = execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const metadata = JSON.parse(metadataRaw);
    if (typeof metadata?.target_directory === 'string' && metadata.target_directory.length > 0) {
      return metadata.target_directory;
    }
  } catch {
    // Fall through if cargo is unavailable
  }
  if (process.platform === 'win32' && existsSync('C:\\.cargo-target')) {
    return 'C:\\.cargo-target';
  }
  return resolve(repoRoot, 'target');
}

function buildWasmVariants(wasmDir) {
  mkdirSync(distDir, { recursive: true });
  const defaultWasmDir = resolve(repoRoot, 'packages/abi/wasm');
  const fullSrc = resolve(wasmDir, 'gerry_audio_dsp.wasm');
  const liteSrc = resolve(wasmDir, 'gerry_audio_dsp.lite.wasm');

  if ((!existsSync(fullSrc) || !existsSync(liteSrc)) && wasmDir === defaultWasmDir) {
    execFileSync(
      'cargo',
      ['run', '--locked', '-p', 'xtask', '--', 'build-wasm', '--package=gerry-audio-dsp'],
      { cwd: repoRoot, stdio: 'inherit' },
    );
  }

  if (!existsSync(fullSrc)) {
    throw new Error(`Missing compiled audio DSP Wasm binary at '${fullSrc}'.`);
  }
  copyFileSync(fullSrc, resolve(distDir, 'gerry_audio_dsp.wasm'));

  const distLite = resolve(distDir, 'gerry_audio_dsp.lite.wasm');
  if (existsSync(liteSrc)) {
    copyFileSync(liteSrc, distLite);
    return;
  }

  // Fallback for custom --wasm-dir that provides only gerry_audio_dsp.wasm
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
        '--strip-producers',
        '--strip-target-features',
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
  resolveId(source) {
    const clean = source.split('?')[0] ?? '';
    const query = source.includes('?') ? source.slice(source.indexOf('?') + 1) : '';
    if (query.includes('worker') && query.includes('url')) {
      const stem = basename(clean).replace(/\.(?:m?[jt]s)$/, '.js');
      return `\0gerry-worker-url:${stem}`;
    }
    return null;
  },
  load(id) {
    if (id.startsWith('\0gerry-worker-url:')) {
      const jsFile = id.slice('\0gerry-worker-url:'.length);
      return `export default new URL('./${jsFile}', import.meta.url).href;\n`;
    }
    const norm = id.split('?')[0].replace(/\\/g, '/').toLowerCase();
    if (norm === workletUrlPath) {
      return `export const AUDIO_WORKLET_MODULE_URL = new URL('./worklet-entry.js', import.meta.url).href;\n`;
    }
    if (norm === wasmUrlPath) {
      return `export function resolveDefaultAudioWasmUrl(profile = 'full') {\n  return new URL(profile === 'lite' ? './gerry_audio_dsp.lite.wasm' : './gerry_audio_dsp.wasm', import.meta.url).href;\n}\n`;
    }
    return null;
  },
  transform(code, id) {
    const cleanId = id.split('?')[0] ?? '';
    if (!cleanId.endsWith('.ts') && !cleanId.endsWith('.mts')) {
      return null;
    }
    let changed = false;
    const rewritten = code.replace(
      /new\s+URL\(\s*(['"])(\.\/[^'"]+)\.([cm]?ts)\1\s*,\s*import\.meta\.url\s*\)/g,
      (_full, quote, stem) => {
        changed = true;
        return `new URL(${quote}${stem}.js${quote}, import.meta.url)`;
      },
    );
    return changed ? { code: rewritten, map: null } : null;
  },
};

rmSync(distDir, { recursive: true, force: true });
if (!customOutDir) {
  rmSync(resolve(pkgDir, 'tsconfig.tsbuildinfo'), { force: true });
}
mkdirSync(distDir, { recursive: true });

buildWasmVariants(wasmDir);

// Build TypeScript declaration files first
const tscJs = require.resolve('typescript/bin/tsc');
const tscArgs = [tscJs, '-p', resolve(pkgDir, 'tsconfig.json'), '--emitDeclarationOnly'];
if (customOutDir) {
  tscArgs.push('--composite', 'false', '--incremental', 'false', '--declarationDir', distDir, '--outDir', distDir);
}
execFileSync('node', tscArgs, {
  cwd: repoRoot,
  stdio: 'inherit',
});

// Build minified standard ESM entries (`index.js`, `host.js`, `pcm-uploader.js`, `gate-0-4-browser.js`)
// alongside standalone `worklet-entry.js` with zero Vite `?worker&url`
const indexBundle = await rolldown({
  input: {
    index: resolve(pkgDir, 'src/index.ts'),
    host: resolve(pkgDir, 'src/host.ts'),
    'pcm-uploader': resolve(pkgDir, 'src/pcm-uploader.ts'),
    'gate-0-4-browser': resolve(pkgDir, 'src/gate-0-4-browser.ts'),
  },
  platform: 'browser',
  plugins: [audioHostDistUrlsPlugin],
  treeshake: true,
});

await indexBundle.write({
  dir: distDir,
  format: 'esm',
  minify: true,
  entryFileNames: '[name].js',
  chunkFileNames: 'chunks/[name]-[hash].js',
  sourcemap: false,
});
await indexBundle.close();

// Bundle worklet-entry.js completely standalone (no ./chunks/ imports) so Vite consumers never 404 chunks
const workletBundle = await rolldown({
  input: {
    'worklet-entry': resolve(pkgDir, 'src/worklet-entry.ts'),
  },
  platform: 'browser',
  plugins: [audioHostDistUrlsPlugin],
  treeshake: true,
});

await workletBundle.write({
  dir: distDir,
  format: 'esm',
  minify: true,
  entryFileNames: '[name].js',
  codeSplitting: false,
  sourcemap: false,
});
await workletBundle.close();

// Fail build loudly if any dist JS artifact contains `?worker&url` or split worklet chunks
const distIndex = readFileSync(resolve(distDir, 'index.js'), 'utf8');
const distHost = readFileSync(resolve(distDir, 'host.js'), 'utf8');
const distUploader = readFileSync(resolve(distDir, 'pcm-uploader.js'), 'utf8');
const distGate = readFileSync(resolve(distDir, 'gate-0-4-browser.js'), 'utf8');
const distWorklet = readFileSync(resolve(distDir, 'worklet-entry.js'), 'utf8');
for (const [label, src] of [
  ['index.js', distIndex],
  ['host.js', distHost],
  ['pcm-uploader.js', distUploader],
  ['gate-0-4-browser.js', distGate],
  ['worklet-entry.js', distWorklet],
]) {
  if (src.includes('worker&url')) {
    throw new Error(`Built dist/${label} contains disallowed Vite ?worker&url query`);
  }
}
if (distWorklet.includes('./chunks/') || /(?:^|[;\n])\s*import\s*(?:[\w*{]|["'])/.test(distWorklet)) {
  throw new Error('Built dist/worklet-entry.js must be self-contained without chunk imports');
}
for (const [label, src] of [
  ['index.js', distIndex],
  ['host.js', distHost],
]) {
  if (src.includes('OfflineAudioContext')) {
    throw new Error(`Built dist/${label} must not eagerly bundle gate-0-4-browser.ts`);
  }
  if (src.includes('uploadImaAdpcmAsset requires')) {
    throw new Error(`Built dist/${label} must not eagerly bundle pcm-uploader.ts`);
  }
}
if (distHost.includes('EngineAudioWorkletKernel')) {
  throw new Error('Built dist/host.js must not eagerly bundle worklet-processor.ts');
}

// Keep a copy of compiled wasm-loader signature check
writeFileSync(
  resolve(distDir, '.build-meta.json'),
  JSON.stringify(
    {
      indexBytes: Buffer.byteLength(distIndex),
      hostBytes: Buffer.byteLength(distHost),
      uploaderBytes: Buffer.byteLength(distUploader),
      gateBytes: Buffer.byteLength(distGate),
      workletBytes: Buffer.byteLength(distWorklet),
      fullWasmBytes: readFileSync(resolve(distDir, 'gerry_audio_dsp.wasm')).byteLength,
      liteWasmBytes: readFileSync(resolve(distDir, 'gerry_audio_dsp.lite.wasm')).byteLength,
    },
    null,
    2,
  ) + '\n',
);
console.log('[audio-host build] Complete:', distDir);
