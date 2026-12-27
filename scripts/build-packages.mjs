#!/usr/bin/env node
/**
 * Builds publishable `@gerry-engine/*` packages as multi-entry standard ESM via Vite 8 / Rolldown.
 *
 * Enforces Spike §3 (`spikes_report.md`):
 * - Rewrites Vite-only `?worker&url` and `new URL('./*.ts', import.meta.url)` to standard ESM
 *   `new URL('./<entry>.js', import.meta.url).href` without mutating `src/` on disk.
 * - Copies `basis_transcoder.wasm` into `packages/renderer-webgpu/dist/` and references it via
 *   `new URL('./basis_transcoder.wasm', import.meta.url).href` (NEVER base64-inlined).
 * - Generates `.d.ts` declarations via `tsc`.
 * - Optionally copies `LICENSE-MIT`, `LICENSE-APACHE`, `THIRD_PARTY_NOTICES.md` (`--copy-notices`).
 *
 * Usage:
 *   node scripts/build-packages.mjs [--packages pkg1,pkg2] [--all] [--copy-notices] [--no-minify] [--no-dts]
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

const TOPO_ORDER = [
  'abi',
  'platform-input',
  'ui-layer',
  'audio-host',
  'audio',
  'audio-three',
  'audio-babylon',
  'audio-pack',
  'renderer-webgpu',
  'runtime',
  'gameplay',
  'cli',
  'vite-plugin',
  'create-gerry-game',
];

const WORKER_STEMS = new Map([
  ['worklet-entry.ts', 'worklet-entry.js'],
  ['basis-transcoder.worker.ts', 'basis-transcoder.worker.js'],
  ['engine.worker.ts', 'engine.worker.js'],
]);

async function loadRolldown(repoRoot) {
  const requireFromRoot = createRequire(resolve(repoRoot, 'package.json'));
  let rolldownEntry;
  try {
    rolldownEntry = requireFromRoot.resolve('rolldown');
  } catch {
    const viteEntry = requireFromRoot.resolve('vite');
    const requireFromVite = createRequire(viteEntry);
    rolldownEntry = requireFromVite.resolve('rolldown');
  }
  const mod = await import(pathToFileURL(rolldownEntry).href);
  if (typeof mod.rolldown !== 'function') {
    throw new Error(`Loaded rolldown module from '${rolldownEntry}' does not export rolldown().`);
  }
  return mod.rolldown;
}

function resolveThreeBasisWasm(repoRoot) {
  const requireFromRoot = createRequire(resolve(repoRoot, 'package.json'));
  const candidates = [
    () => requireFromRoot.resolve('three/examples/jsm/libs/basis/basis_transcoder.wasm'),
    () => {
      const rendReq = createRequire(resolve(repoRoot, 'packages/renderer-webgpu/package.json'));
      return rendReq.resolve('three/examples/jsm/libs/basis/basis_transcoder.wasm');
    },
    () => resolve(repoRoot, 'node_modules/three/examples/jsm/libs/basis/basis_transcoder.wasm'),
  ];
  for (const fn of candidates) {
    try {
      const p = fn();
      if (existsSync(p)) return p;
    } catch {
      // try next resolver
    }
  }
  return null;
}

/**
 * Rolldown plugin converting Vite-only `?worker&url`, `basis_transcoder.wasm?url`, and `.ts`
 * worker `new URL('./foo.ts', import.meta.url)` references into pure standard ESM `dist/` code
 * without mutating any source files on disk.
 */
export function createStandardEsmRewritePlugin({ pkgDir, repoRoot, onBasisWasmUsed }) {
  return {
    name: 'gerry-esm-dist-rewrite',
    resolveId(source) {
      const clean = source.split('?')[0] ?? '';
      const query = source.includes('?') ? source.slice(source.indexOf('?') + 1) : '';

      if (query.includes('worker') && query.includes('url')) {
        const stem = basename(clean).replace(/\.(?:m?[jt]s)$/, '.js');
        return `\0gerry-worker-url:${stem}`;
      }
      if (clean.endsWith('basis_transcoder.wasm') && query.includes('url')) {
        onBasisWasmUsed?.();
        return '\0gerry-basis-wasm-url';
      }
      return null;
    },
    load(id) {
      if (id.startsWith('\0gerry-worker-url:')) {
        const jsFile = id.slice('\0gerry-worker-url:'.length);
        return `export default new URL('./${jsFile}', import.meta.url).href;\n`;
      }
      if (id === '\0gerry-basis-wasm-url') {
        return `export default new URL('./basis_transcoder.wasm', import.meta.url).href;\n`;
      }
      return null;
    },
    transform(code, id) {
      const cleanId = id.split('?')[0] ?? '';
      if (!cleanId.endsWith('.ts') && !cleanId.endsWith('.mts')) {
        return null;
      }
      // Rewrite `new URL('./something.worker.ts', import.meta.url)` -> `./something.worker.js`
      let changed = false;
      const rewritten = code.replace(
        /new\s+URL\(\s*(['"])(\.\/[^'"]+)\.([cm]?ts)\1\s*,\s*import\.meta\.url\s*\)/g,
        (_full, quote, stem) => {
          changed = true;
          return `new URL(${quote}${stem}.js${quote}, import.meta.url)`;
        },
      );
      if (changed) {
        return { code: rewritten, map: null };
      }
      // Check if an unused relative TS import remains via WORKER_STEMS
      void pkgDir;
      void repoRoot;
      return null;
    },
  };
}

export function discoverBuildInputs(pkgDir, pkgJson) {
  const srcDir = resolve(pkgDir, 'src');
  const inputs = {};

  if (existsSync(resolve(srcDir, 'index.ts'))) {
    inputs.index = resolve(srcDir, 'index.ts');
  }

  // Add exports subpaths from package.json (e.g. ./worker -> src/worker.ts)
  const effectiveExports = pkgJson.publishConfig?.exports ?? pkgJson.exports;
  if (effectiveExports && typeof effectiveExports === 'object') {
    for (const [subpath, target] of Object.entries(effectiveExports)) {
      if (subpath === '.' || !subpath.startsWith('./')) continue;
      const entryName = subpath.slice(2);
      const rawTarget =
        typeof target === 'string' ? target : target?.import ?? target?.default ?? '';
      const tsCandidate = resolve(srcDir, `${entryName}.ts`);
      if (existsSync(tsCandidate) && !rawTarget.endsWith('.json')) {
        inputs[entryName] = tsCandidate;
      }
    }
  }

  // Add known worker/worklet entries when present in src/
  for (const [tsFile, jsFile] of WORKER_STEMS.entries()) {
    const abs = resolve(srcDir, tsFile);
    if (existsSync(abs)) {
      const entryName = jsFile.replace(/\.js$/, '');
      inputs[entryName] = abs;
    }
  }

  return inputs;
}

function collectPackageExternals(pkgJson) {
  const externals = [/^node:/, '@babylonjs/core', 'three', /^three\//, 'meshoptimizer'];
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkgJson[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const depName of Object.keys(deps)) {
      if (depName === 'three' || depName === 'meshoptimizer') continue;
      externals.push(depName);
      externals.push(new RegExp(`^${depName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`));
    }
  }
  return externals;
}

function removeJsArtifactsKeepDts(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      removeJsArtifactsKeepDts(abs);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.js') || entry.name.endsWith('.js.map'))
    ) {
      rmSync(abs, { force: true });
    }
  }
}

function runTscDeclarations(repoRoot, tsPkgDirs) {
  if (tsPkgDirs.length === 0) return;
  const tscBin = resolve(repoRoot, 'node_modules/typescript/bin/tsc');
  if (!existsSync(tscBin)) {
    throw new Error(`Missing TypeScript compiler at '${tscBin}'. Run 'pnpm install' first.`);
  }
  const configArgs = tsPkgDirs.filter((d) => existsSync(resolve(d, 'tsconfig.json')));
  if (configArgs.length === 0) return;
  for (const d of configArgs) {
    rmSync(resolve(d, 'dist'), { recursive: true, force: true });
  }
  const res = spawnSync(process.execPath, [tscBin, '-b', '--force', ...configArgs], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(
      `tsc -b declaration build failed:\n${res.stdout || ''}\n${res.stderr || ''}`,
    );
  }
  for (const d of configArgs) {
    removeJsArtifactsKeepDts(resolve(d, 'dist'));
  }
}

export function assertCleanDistOutput(distDir) {
  if (!existsSync(distDir)) return;
  const stack = [distDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        const text = readFileSync(abs, 'utf8');
        if (text.includes('?worker&url') || text.includes('?worker\u0026url')) {
          throw new Error(`Forbidden '?worker&url' import found in built dist file '${abs}'.`);
        }
        if (text.includes('data:application/wasm;base64,')) {
          throw new Error(`Forbidden base64-inlined Wasm found in built dist file '${abs}'.`);
        }
      }
    }
  }
}

export function copyNoticesToPackage(repoRoot, pkgDir) {
  for (const docName of ['LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md']) {
    const src = resolve(repoRoot, docName);
    const dst = resolve(pkgDir, docName);
    if (existsSync(src)) {
      copyFileSync(src, dst);
    }
  }
}

export async function buildPackages({
  repoRoot = DEFAULT_REPO_ROOT,
  packageNames = null,
  includePrivate = false,
  copyNotices = false,
  minify = true,
  emitDts = true,
} = {}) {
  const packagesDir = resolve(repoRoot, 'packages');
  if (!existsSync(packagesDir)) {
    throw new Error(`Missing packages directory at '${packagesDir}'.`);
  }

  const allDirs = readdirSync(packagesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(resolve(packagesDir, e.name, 'package.json')))
    .map((e) => e.name);

  allDirs.sort((a, b) => {
    const ia = TOPO_ORDER.indexOf(a);
    const ib = TOPO_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  const selected = [];
  for (const dirName of allDirs) {
    const pkgDir = resolve(packagesDir, dirName);
    const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8'));
    if (packageNames && packageNames.length > 0) {
      if (!packageNames.includes(dirName) && !packageNames.includes(pkgJson.name)) {
        continue;
      }
    } else if (!includePrivate && pkgJson.private === true) {
      continue;
    }
    selected.push({ dirName, pkgDir, pkgJson });
  }

  if (emitDts) {
    const tsDirs = selected
      .filter((p) => existsSync(resolve(p.pkgDir, 'src/index.ts')) && existsSync(resolve(p.pkgDir, 'tsconfig.json')))
      .map((p) => p.pkgDir);
    runTscDeclarations(repoRoot, tsDirs);
  }

  const rolldown = await loadRolldown(repoRoot);
  const built = [];

  for (const { dirName, pkgDir, pkgJson } of selected) {
    if (copyNotices) {
      copyNoticesToPackage(repoRoot, pkgDir);
    }

    const inputs = discoverBuildInputs(pkgDir, pkgJson);
    const entryKeys = Object.keys(inputs);
    if (entryKeys.length === 0) {
      // Pure .mjs package (e.g. @gerry-engine/cli, @gerry-engine/vite-plugin, create-gerry-game)
      built.push({ name: pkgJson.name, dirName, kind: 'pure-esm', entries: [] });
      continue;
    }

    const distDir = resolve(pkgDir, 'dist');
    if (!emitDts) {
      rmSync(distDir, { recursive: true, force: true });
    }
    mkdirSync(distDir, { recursive: true });

    let copiedBasisWasm = false;
    const bundle = await rolldown({
      input: inputs,
      external: collectPackageExternals(pkgJson),
      plugins: [
        createStandardEsmRewritePlugin({
          pkgDir,
          repoRoot,
          onBasisWasmUsed: () => {
            if (!copiedBasisWasm) {
              const wasmSrc = resolveThreeBasisWasm(repoRoot);
              if (!wasmSrc) {
                throw new Error(
                  `Package '${pkgJson.name}' imports basis_transcoder.wasm?url, but Three.js basis_transcoder.wasm was not found.`,
                );
              }
              copyFileSync(wasmSrc, resolve(distDir, 'basis_transcoder.wasm'));
              copiedBasisWasm = true;
            }
          },
        }),
      ],
    });
    await bundle.write({
      dir: distDir,
      format: 'es',
      entryFileNames: '[name].js',
      chunkFileNames: 'chunks/[name]-[hash].js',
      minify,
      sourcemap: true,
    });
    await bundle.close();

    assertCleanDistOutput(distDir);
    built.push({
      name: pkgJson.name,
      dirName,
      kind: 'rolldown-esm',
      entries: entryKeys,
      copiedBasisWasm,
    });
  }

  return built;
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    packages: [],
    includePrivate: false,
    copyNotices: false,
    minify: true,
    emitDts: true,
    help: false,
  };
  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--all' || raw === '--include-private') opts.includePrivate = true;
    else if (raw === '--copy-notices') opts.copyNotices = true;
    else if (raw === '--no-minify') opts.minify = false;
    else if (raw === '--no-dts') opts.emitDts = false;
    else if (raw === '--root' || raw.startsWith('--root=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      opts.root = resolve(val);
    } else if (raw === '--packages' || raw.startsWith('--packages=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --packages');
      opts.packages.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown argument '${raw}'.`);
    }
  }
  return opts;
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node scripts/build-packages.mjs [--packages a,b] [--all] [--copy-notices] [--no-minify] [--no-dts]',
      );
      process.exit(0);
    }
    const built = await buildPackages({
      repoRoot: opts.root,
      packageNames: opts.packages.length > 0 ? opts.packages : null,
      includePrivate: opts.includePrivate,
      copyNotices: opts.copyNotices,
      minify: opts.minify,
      emitDts: opts.emitDts,
    });
    for (const item of built) {
      console.log(
        `[build-packages] ${item.name} (${item.kind}${item.entries.length ? `: ${item.entries.join(', ')}` : ''})`,
      );
    }
  } catch (err) {
    console.error(`[build-packages] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
