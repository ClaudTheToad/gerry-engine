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
 * - Optionally copies `LICENSE`, `THIRD_PARTY_NOTICES.md` (`--copy-notices`).
 *
 * Usage:
 *   node scripts/build-packages.mjs [--sync-cooker-only] [--packages pkg1,pkg2] [--wasm-dir <dir>] [--all] [--copy-notices] [--no-minify] [--no-dts]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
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
  'mcp',
  'vite-plugin',
  'create-gerry-game',
];

const WORKER_STEMS = new Map([
  ['worklet-entry.ts', 'worklet-entry.js'],
  ['basis-transcoder.worker.ts', 'basis-transcoder.worker.js'],
  ['engine.worker.ts', 'engine.worker.js'],
  ['opus-decoder.worker.ts', 'opus-decoder.worker.js'],
]);

const STANDALONE_WORKER_ENTRIES = ['worklet-entry', 'opus-decoder.worker'];

async function loadRolldown(repoRoot) {
  const roots =
    resolve(repoRoot) === DEFAULT_REPO_ROOT ? [repoRoot] : [repoRoot, DEFAULT_REPO_ROOT];
  for (const candidateRoot of roots) {
    const pkgJsonPath = resolve(candidateRoot, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    try {
      const requireFromRoot = createRequire(pkgJsonPath);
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
    } catch {
      // try fallback root
    }
  }
  throw new Error(`Could not resolve 'rolldown' from '${repoRoot}' or '${DEFAULT_REPO_ROOT}'.`);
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

const ZSTD_DATA_FETCH_RE =
  /fetch\(\s*(["'`])data:application\/wasm;base64,\$\{wasm\}\1\s*\)\.then\(\s*\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*\2\.arrayBuffer\(\)\s*\)/g;
const ZSTD_CSP_SAFE_DECODE_EXPR =
  'Promise.resolve(Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0)).buffer)';
const ZOD_ALLOWS_EVAL_RE =
  /try\s*\{\s*return\s+(?:new\s+)?Function\(\s*(["'])\1\s*\)\s*,\s*!0\s*;?\s*\}\s*catch(?:\s*\(\s*[A-Za-z_$][\w$]*\s*\))?\s*\{\s*return\s*!1\s*;?\s*\}/g;
const ZOD_JIT_COMPILE_RE =
  /compile\(\)\{let\s+[A-Za-z_$][\w$]*=Function,[A-Za-z_$][\w$]*=this\?\.content\?\?\[(?:""|``|'')\];return new [A-Za-z_$][\w$]*\(\.\.\.Object\.keys\(this\.closed\),`return function \(\$\{this\.args\.join\(", "\)\}\) \{[\s\S]*?\};`\)\(\.\.\.Object\.values\(this\.closed\)\)\}/g;

/**
 * Rolldown plugin converting Vite-only `?worker&url`, `basis_transcoder.wasm?url`, and `.ts`
 * worker `new URL('./foo.ts', import.meta.url)` references into pure standard ESM `dist/` code
 * without mutating any source files on disk.
 */
export function createStandardEsmRewritePlugin({ pkgDir, repoRoot, onBasisWasmUsed }) {
  const audioHostWasmUrlPath = resolve(repoRoot, 'packages/audio-host/src/wasm-url.ts')
    .replace(/\\/g, '/')
    .toLowerCase();
  const audioHostWorkletUrlPath = resolve(repoRoot, 'packages/audio-host/src/worklet-url.ts')
    .replace(/\\/g, '/')
    .toLowerCase();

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
      const norm = id.split('?')[0].replace(/\\/g, '/').toLowerCase();
      if (norm === audioHostWasmUrlPath) {
        return `export function resolveDefaultAudioWasmUrl(profile = 'full') {\n  return new URL(profile === 'lite' ? './gerry_audio_dsp.lite.wasm' : './gerry_audio_dsp.wasm', import.meta.url).href;\n}\n`;
      }
      if (norm === audioHostWorkletUrlPath) {
        return `export const AUDIO_WORKLET_MODULE_URL = new URL('./worklet-entry.js', import.meta.url).href;\n`;
      }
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
      const normCleanId = cleanId.replace(/\\/g, '/');
      if (normCleanId.endsWith('/libs/zstddec.module.js')) {
        ZSTD_DATA_FETCH_RE.lastIndex = 0;
        const replaced = code.replace(ZSTD_DATA_FETCH_RE, ZSTD_CSP_SAFE_DECODE_EXPR);
        if (replaced !== code) {
          return { code: replaced, map: null };
        }
      }
      if (
        normCleanId.includes('@modelcontextprotocol/ext-apps/') &&
        normCleanId.endsWith('/app-with-deps.js')
      ) {
        ZOD_ALLOWS_EVAL_RE.lastIndex = 0;
        ZOD_JIT_COMPILE_RE.lastIndex = 0;
        const replaced = code
          .replace(ZOD_ALLOWS_EVAL_RE, 'return!1')
          .replace(ZOD_JIT_COMPILE_RE, 'compile(){throw new Error("Zod JIT disabled")}');
        if (replaced !== code) {
          return { code: replaced, map: null };
        }
      }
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

  // Add exports subpaths from package.json (e.g. ./worker -> src/worker.ts, ./occlusion -> src/occlusion/index.ts)
  const effectiveExports = pkgJson.publishConfig?.exports ?? pkgJson.exports;
  if (effectiveExports && typeof effectiveExports === 'object') {
    for (const [subpath, target] of Object.entries(effectiveExports)) {
      if (subpath === '.' || !subpath.startsWith('./')) continue;
      const entryName = subpath.slice(2);
      const rawTarget =
        typeof target === 'string' ? target : target?.import ?? target?.default ?? '';
      if (rawTarget.endsWith('.json') || rawTarget.endsWith('.wasm')) continue;

      const distMatch = /^\.?\/dist\/(.+)\.js$/.exec(rawTarget);
      if (distMatch) {
        const outStem = distMatch[1];
        const tsFromTarget = resolve(srcDir, `${outStem}.ts`);
        if (existsSync(tsFromTarget)) {
          inputs[outStem] = tsFromTarget;
          continue;
        }
      }
      const tsFlat = resolve(srcDir, `${entryName}.ts`);
      const tsNested = resolve(srcDir, entryName, 'index.ts');
      if (existsSync(tsFlat)) {
        inputs[entryName] = tsFlat;
      } else if (existsSync(tsNested)) {
        inputs[`${entryName}/index`] = tsNested;
      }
    }
  }

  // Add bin entries when mapped into dist/ (e.g. ./dist/cli.js -> src/cli.ts)
  const effectiveBin = pkgJson.publishConfig?.bin ?? pkgJson.bin;
  if (effectiveBin && typeof effectiveBin === 'object') {
    for (const target of Object.values(effectiveBin)) {
      if (typeof target !== 'string') continue;
      const m = /^\.?\/dist\/(.+)\.js$/.exec(target);
      if (!m) continue;
      const entryName = m[1];
      const tsCandidate = resolve(srcDir, `${entryName}.ts`);
      if (existsSync(tsCandidate)) {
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
        if (/\bnew\s+URL\(\s*['"]\.\/[^'"]+\.[cm]?ts['"]\s*,\s*import\.meta\.url\s*\)/.test(text)) {
          throw new Error(`Forbidden unrewritten .ts worker URL found in built dist file '${abs}'.`);
        }
        if (
          (entry.name === 'worklet-entry.js' || entry.name === 'opus-decoder.worker.js') &&
          (text.includes('./chunks/') || /(?:^|[;\n])\s*import\s*(?:[\w*{]|["'])/.test(text))
        ) {
          throw new Error(`Built dist/${entry.name} '${abs}' must be self-contained without chunk imports.`);
        }
      }
    }
  }
}

export function copyNoticesToPackage(repoRoot, pkgDir) {
  for (const staleDoc of ['LICENSE-CC-BY-4.0', 'LICENSE-MIT', 'LICENSE-APACHE']) {
    rmSync(resolve(pkgDir, staleDoc), { force: true });
  }
  for (const docName of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const src = resolve(repoRoot, docName);
    const dst = resolve(pkgDir, docName);
    if (existsSync(src)) {
      copyFileSync(src, dst);
    }
  }
}

const UNIVERSAL_MESHOPT_RESOLVER = `function resolveMeshoptimizerPath() {
  try {
    if (typeof import.meta.resolve === 'function') {
      const resolvedUrl = import.meta.resolve('meshoptimizer');
      if (resolvedUrl && resolvedUrl.startsWith('file:')) {
        return fileURLToPath(resolvedUrl);
      }
    }
  } catch {
    // try next resolver
  }
  const reqCandidates = [];
  try {
    reqCandidates.push(createRequire(import.meta.url));
  } catch {
    // ignore
  }
  let cur = resolve(process.cwd());
  while (true) {
    for (const rel of [
      'package.json',
      'node_modules/@gerry-engine/renderer-webgpu/package.json',
      'node_modules/meshoptimizer/package.json',
    ]) {
      const p = resolve(cur, rel);
      if (existsSync(p)) {
        try {
          reqCandidates.push(createRequire(p));
        } catch {
          // ignore
        }
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const monoRendererPkg = resolve(__dirname, '../../../packages/renderer-webgpu/package.json');
  if (existsSync(monoRendererPkg)) {
    try {
      reqCandidates.push(createRequire(monoRendererPkg));
    } catch {
      // ignore
    }
  }
  for (const req of reqCandidates) {
    try {
      return req.resolve('meshoptimizer');
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    "Could not resolve 'meshoptimizer'. Install '@gerry-engine/renderer-webgpu' or 'meshoptimizer' in your project.",
  );
}`;

const LAZY_MESHOPT_SHIM_SOURCE = [
  "import { loadMeshoptimizer } from './read-glb.mjs';",
  'let loadedMeshoptPromise = null;',
  'let loadedMeshopt = null;',
  'function ensureMeshoptLoaded() {',
  '  if (!loadedMeshoptPromise) {',
  '    loadedMeshoptPromise = loadMeshoptimizer().then((mod) => {',
  '      loadedMeshopt = mod;',
  '      return mod;',
  '    }).catch((err) => {',
  '      loadedMeshoptPromise = null;',
  '      throw err;',
  '    });',
  '  }',
  '  return loadedMeshoptPromise;',
  '}',
  'function createLazyMeshoptProxy(exportName) {',
  '  return new Proxy({}, {',
  '    get(_target, prop) {',
  "      if (prop === 'ready') {",
  '        return ensureMeshoptLoaded().then((mod) => mod[exportName]?.ready);',
  '      }',
  '      if (loadedMeshopt && loadedMeshopt[exportName]) {',
  '        const impl = loadedMeshopt[exportName];',
  '        const val = impl[prop];',
  "        return typeof val === 'function' ? val.bind(impl) : val;",
  '      }',
  '      throw new Error(`${exportName}.${String(prop)} accessed before awaiting ${exportName}.ready`);',
  '    },',
  '  });',
  '}',
  "export const MeshoptDecoder = createLazyMeshoptProxy('MeshoptDecoder');",
  "export const MeshoptEncoder = createLazyMeshoptProxy('MeshoptEncoder');",
  "export const MeshoptSimplifier = createLazyMeshoptProxy('MeshoptSimplifier');",
  '',
].join('\n');

const LAZY_MESHOPT_SHIM_SHA = createHash('sha256')
  .update(LAZY_MESHOPT_SHIM_SOURCE, 'utf8')
  .digest('hex');
const PATCHED_STAGED_COOKER_PATHS = new Set([
  'gltf/cook-mesh.mjs',
  'gcol/materials.mjs',
  'gltf/read-glb.mjs',
  'cli.mjs',
]);
const cachedCookerCoreByHash = new Map();

function collectCookerDirBuffers(srcDir, prefixPosix, expectedFiles) {
  if (!existsSync(srcDir)) return;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = resolve(srcDir, entry.name);
    const relPosix = `${prefixPosix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectCookerDirBuffers(srcPath, relPosix, expectedFiles);
    } else if (entry.isFile()) {
      const buf = PATCHED_STAGED_COOKER_PATHS.has(relPosix)
        ? Buffer.from(transformStagedCookerFile(relPosix, readFileSync(srcPath, 'utf8')), 'utf8')
        : readFileSync(srcPath);
      expectedFiles.set(relPosix, buf);
    }
  }
}

function pruneUnexpectedCookerEntries(dirPath, rootCookerDir, expectedFiles, relPrefix = '') {
  if (!existsSync(dirPath)) return;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const absPath = resolve(dirPath, entry.name);
    const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      pruneUnexpectedCookerEntries(absPath, rootCookerDir, expectedFiles, relPosix);
      if (readdirSync(absPath).length === 0) {
        rmdirSync(absPath);
      }
    } else if (entry.isFile() && !expectedFiles.has(relPosix)) {
      rmSync(absPath, { force: true });
    }
  }
}

/**
 * Applies the deterministic staged rewrite for a shared cooker source file (`tools/asset-cooker/<relPath>`)
 * when staged into `packages/cli/cooker/<relPath>`. Shared with `verifyCliCookerParity` so sync and
 * verification agree byte-for-byte.
 */
export function transformStagedCookerFile(relPath, content) {
  const normRel = relPath.replace(/\\/g, '/');
  if (normRel === 'gltf/cook-mesh.mjs') {
    return content.replace(
      /['"]\.\.\/\.\.\/\.\.\/packages\/renderer-webgpu\/src\/asset-cooker-core\.ts['"]/g,
      "'./asset-cooker-core.js'",
    );
  }
  if (normRel === 'gcol/materials.mjs') {
    return content.replace(
      /['"]\.\.\/\.\.\/\.\.\/assets\/collision-materials\.json['"]/g,
      "'../collision-materials.json'",
    );
  }
  if (normRel === 'gltf/read-glb.mjs') {
    let text = content;
    if (!/\bexistsSync\b/.test(text)) {
      text = text.replace(
        /import\s*\{([^}]*)\}\s*from\s*['"]node:fs['"];/,
        (_m, imports) => {
          const items = imports
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (!items.includes('existsSync')) {
            items.unshift('existsSync');
          }
          return `import { ${items.join(', ')} } from 'node:fs';`;
        },
      );
    }
    text = text.replace(
      /const repoRoot = resolve\(__dirname, '\.\.\/\.\.\/\.\.'\);\r?\nconst rendererPkgJson = resolve\(repoRoot, 'packages\/renderer-webgpu\/package\.json'\);\r?\nconst requireFromRenderer = createRequire\(rendererPkgJson\);/,
      UNIVERSAL_MESHOPT_RESOLVER,
    );
    text = text.replace(
      /requireFromRenderer\.resolve\('meshoptimizer'\)/g,
      'resolveMeshoptimizerPath()',
    );
    return text;
  }
  if (normRel === 'cli.mjs') {
    let text = content;
    text = text.replace(
      /const repoRoot = resolve\(__dirname, '\.\.\/\.\.'\);\r?\nconst rendererPkgJson = resolve\(repoRoot, 'packages\/renderer-webgpu\/package\.json'\);\r?\nconst requireFromRenderer = createRequire\(rendererPkgJson\);/,
      UNIVERSAL_MESHOPT_RESOLVER,
    );
    text = text.replace(
      /requireFromRenderer\.resolve\('meshoptimizer'\)/g,
      'resolveMeshoptimizerPath()',
    );
    return text;
  }
  return content;
}

export async function stageCliCooker(repoRoot, cliPkgDir, rolldown = null) {
  const srcCookerDir = resolve(repoRoot, 'tools/asset-cooker');
  if (!existsSync(resolve(srcCookerDir, 'cli.mjs'))) {
    return false;
  }

  const dstCookerDir = resolve(cliPkgDir, 'cooker');
  const expectedFiles = new Map();

  for (const fileName of ['cli.mjs', 'cli.d.mts']) {
    const srcFile = resolve(srcCookerDir, fileName);
    if (existsSync(srcFile)) {
      const buf = PATCHED_STAGED_COOKER_PATHS.has(fileName)
        ? Buffer.from(transformStagedCookerFile(fileName, readFileSync(srcFile, 'utf8')), 'utf8')
        : readFileSync(srcFile);
      expectedFiles.set(fileName, buf);
    }
  }
  for (const subDir of ['bundle', 'gcol', 'gltf', 'vat']) {
    collectCookerDirBuffers(resolve(srcCookerDir, subDir), subDir, expectedFiles);
  }

  const materialsSrc = resolve(repoRoot, 'assets/collision-materials.json');
  if (existsSync(materialsSrc)) {
    expectedFiles.set('collision-materials.json', readFileSync(materialsSrc));
  }

  // Bundle renderer-webgpu/src/asset-cooker-core.ts -> cooker/gltf/asset-cooker-core.js
  // bridging 'meshoptimizer' through read-glb.mjs's universal loader.
  const cookerCoreTs = resolve(repoRoot, 'packages/renderer-webgpu/src/asset-cooker-core.ts');
  if (existsSync(cookerCoreTs)) {
    const normalizedSource = readFileSync(cookerCoreTs, 'utf8').replace(/\r\n/g, '\n');
    const sourceHash = createHash('sha256').update(normalizedSource, 'utf8').digest('hex');
    const cacheKey = `${sourceHash}:${LAZY_MESHOPT_SHIM_SHA}`;
    let coreBuf = cachedCookerCoreByHash.get(cacheKey);
    if (!coreBuf) {
      const activeRolldown = rolldown ?? (await loadRolldown(repoRoot));
      const meshoptShimPlugin = {
        name: 'gerry-cooker-meshopt-shim',
        resolveId(source) {
          if (source === 'meshoptimizer') return '\0gerry-cooker-meshopt';
          if (source === './read-glb.mjs') return { id: './read-glb.mjs', external: true };
          return null;
        },
        load(id) {
          if (id === '\0gerry-cooker-meshopt') {
            return LAZY_MESHOPT_SHIM_SOURCE;
          }
          return null;
        },
      };
      const coreBundle = await activeRolldown({
        input: cookerCoreTs,
        plugins: [meshoptShimPlugin],
      });
      try {
        const { output } = await coreBundle.generate({
          format: 'es',
          minify: false,
          sourcemap: false,
        });
        const banner = `// gerry-cooker-core-source-sha256: ${sourceHash}\n`;
        coreBuf = Buffer.from(`${banner}${output[0].code}`, 'utf8');
        cachedCookerCoreByHash.set(cacheKey, coreBuf);
      } finally {
        await coreBundle.close();
      }
    }
    expectedFiles.set('gltf/asset-cooker-core.js', coreBuf);
  }

  // Sync in-place without deleting dstCookerDir so parallel test readers never observe missing files.
  mkdirSync(dstCookerDir, { recursive: true });
  for (const [relPosix, expectedBuf] of expectedFiles) {
    const dstPath = resolve(dstCookerDir, relPosix);
    if (!existsSync(dstPath) || !readFileSync(dstPath).equals(expectedBuf)) {
      mkdirSync(dirname(dstPath), { recursive: true });
      writeFileSync(dstPath, expectedBuf);
    }
  }
  pruneUnexpectedCookerEntries(dstCookerDir, dstCookerDir, expectedFiles);

  return true;
}

export async function syncCliCooker({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const resolvedRoot = resolve(repoRoot);
  const srcCliPath = resolve(resolvedRoot, 'tools/asset-cooker/cli.mjs');
  if (!existsSync(srcCliPath)) {
    throw new Error(`Missing source cooker CLI at '${srcCliPath}'.`);
  }
  const cliPkgDir = resolve(resolvedRoot, 'packages/cli');
  const t0 = performance.now();
  const staged = await stageCliCooker(resolvedRoot, cliPkgDir, null);
  const elapsedMs = performance.now() - t0;
  if (!staged) {
    throw new Error(`Failed to stage packages/cli/cooker from '${srcCliPath}'.`);
  }
  return {
    ok: true,
    cookerDir: resolve(cliPkgDir, 'cooker'),
    elapsedMs,
  };
}

export async function buildPackages({
  repoRoot = DEFAULT_REPO_ROOT,
  packageNames = null,
  wasmDir = null,
  includePrivate = false,
  copyNotices = false,
  minify = true,
  emitDts = true,
} = {}) {
  const packagesDir = resolve(repoRoot, 'packages');
  if (!existsSync(packagesDir)) {
    throw new Error(`Missing packages directory at '${packagesDir}'.`);
  }
  const resolvedWasmDir = resolve(
    repoRoot,
    wasmDir || process.env.GERRY_WASM_DIR?.trim() || 'packages/abi/wasm',
  );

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

  // Preserve pre-built audio-host lite wasm across tsc --force dist cleanup when present
  const audioHostLiteWasmPath = resolve(repoRoot, 'packages/audio-host/dist/gerry_audio_dsp.lite.wasm');
  const stashedAudioHostLiteWasm = existsSync(audioHostLiteWasmPath)
    ? readFileSync(audioHostLiteWasmPath)
    : null;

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
      if (dirName === 'cli') {
        await stageCliCooker(repoRoot, pkgDir, rolldown);
      }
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
    const sharedRewritePlugin = createStandardEsmRewritePlugin({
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
    });
    const externals = collectPackageExternals(pkgJson);

    // Bundle `worklet-entry` and `opus-decoder.worker` standalone so consumers never 404 chunks or leak worker scope
    const mainInputs = { ...inputs };
    const standaloneEntries = [];
    for (const standaloneName of STANDALONE_WORKER_ENTRIES) {
      if (mainInputs[standaloneName]) {
        standaloneEntries.push([standaloneName, mainInputs[standaloneName]]);
        delete mainInputs[standaloneName];
      }
    }

    if (Object.keys(mainInputs).length > 0) {
      const bundle = await rolldown({
        input: mainInputs,
        external: externals,
        plugins: [sharedRewritePlugin],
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
    }

    for (const [standaloneName, standaloneInput] of standaloneEntries) {
      const standaloneBundle = await rolldown({
        input: { [standaloneName]: standaloneInput },
        external: externals,
        plugins: [sharedRewritePlugin],
      });
      await standaloneBundle.write({
        dir: distDir,
        format: 'es',
        entryFileNames: '[name].js',
        codeSplitting: false,
        minify,
        sourcemap: true,
      });
      await standaloneBundle.close();
    }

    // Ensure bin entrypoints start with a Node shebang
    const effectiveBin = pkgJson.publishConfig?.bin ?? pkgJson.bin;
    if (effectiveBin && typeof effectiveBin === 'object') {
      for (const target of Object.values(effectiveBin)) {
        if (typeof target !== 'string') continue;
        const absBin = resolve(pkgDir, target);
        if (existsSync(absBin)) {
          const binSrc = readFileSync(absBin, 'utf8');
          if (!binSrc.startsWith('#!')) {
            writeFileSync(absBin, `#!/usr/bin/env node\n${binSrc}`, 'utf8');
          }
        }
      }
    }

    // Ensure audio-host dist includes canonical gerry_audio_dsp.wasm & gerry_audio_dsp.lite.wasm
    if (dirName === 'audio-host') {
      const fullAudioWasm = resolve(resolvedWasmDir, 'gerry_audio_dsp.wasm');
      const liteAudioWasm = resolve(resolvedWasmDir, 'gerry_audio_dsp.lite.wasm');
      if (existsSync(fullAudioWasm)) {
        copyFileSync(fullAudioWasm, resolve(distDir, 'gerry_audio_dsp.wasm'));
      }
      const dstLite = resolve(distDir, 'gerry_audio_dsp.lite.wasm');
      if (existsSync(liteAudioWasm)) {
        copyFileSync(liteAudioWasm, dstLite);
      } else if (stashedAudioHostLiteWasm && !wasmDir) {
        writeFileSync(dstLite, stashedAudioHostLiteWasm);
      } else if (!existsSync(dstLite)) {
        const audioHostBuildScript = resolve(pkgDir, 'scripts/build.mjs');
        if (existsSync(audioHostBuildScript)) {
          const buildRes = spawnSync(
            process.execPath,
            [audioHostBuildScript, '--wasm-dir', resolvedWasmDir],
            { cwd: repoRoot, encoding: 'utf8' },
          );
          if (buildRes.status !== 0 && existsSync(fullAudioWasm) && !existsSync(dstLite)) {
            throw new Error(
              `Failed to build audio-host lite wasm via '${audioHostBuildScript}':\n${buildRes.stderr || buildRes.stdout}`,
            );
          }
        }
      }
    }

    // Bundle single-file MCP App UI HTML for @gerry-engine/mcp
    if (dirName === 'mcp') {
      const appIndexHtml = resolve(pkgDir, 'src/app/index.html');
      const appCssPath = resolve(pkgDir, 'src/app/inspector.css');
      const appEntryTs = resolve(pkgDir, 'src/app/inspector.ts');
      if (existsSync(appIndexHtml) && existsSync(appEntryTs)) {
        const appBundle = await rolldown({
          input: appEntryTs,
          plugins: [sharedRewritePlugin],
        });
        const generated = await appBundle.generate({
          format: 'iife',
          name: 'GerryMcpInspectorApp',
          codeSplitting: false,
          minify,
          sourcemap: false,
        });
        await appBundle.close();

        const jsCode = generated.output
          .filter((chunk) => chunk.type === 'chunk')
          .map((chunk) => chunk.code)
          .join('\n')
          .replace(/<\/script/gi, '<\\/script');
        const cssCode = existsSync(appCssPath)
          ? readFileSync(appCssPath, 'utf8').replace(/<\/style/gi, '<\\/style')
          : '';
        let html = readFileSync(appIndexHtml, 'utf8');
        html = html.replace('<!--INLINE_CSS-->', () => `<style>\n${cssCode}\n</style>`);
        html = html.replace('<!--INLINE_JS-->', () => `<script>\n${jsCode}\n</script>`);
        const appDistDir = resolve(distDir, 'app');
        mkdirSync(appDistDir, { recursive: true });
        writeFileSync(resolve(appDistDir, 'inspector.html'), html, 'utf8');
      }
    }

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
    wasmDir: '',
    includePrivate: false,
    copyNotices: false,
    minify: true,
    emitDts: true,
    syncCookerOnly: false,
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
    else if (raw === '--sync-cooker-only') opts.syncCookerOnly = true;
    else if (raw === '--root' || raw.startsWith('--root=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      opts.root = resolve(val);
    } else if (raw === '--wasm-dir' || raw.startsWith('--wasm-dir=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --wasm-dir');
      opts.wasmDir = val;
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
        'Usage: node scripts/build-packages.mjs [--sync-cooker-only] [--packages a,b] [--wasm-dir <dir>] [--all] [--copy-notices] [--no-minify] [--no-dts]',
      );
      process.exit(0);
    }
    if (opts.syncCookerOnly) {
      const synced = await syncCliCooker({ repoRoot: opts.root });
      console.log(
        `[build-packages] Synced @gerry-engine/cli cooker (${synced.elapsedMs.toFixed(1)} ms)`,
      );
      process.exit(0);
    }
    const built = await buildPackages({
      repoRoot: opts.root,
      packageNames: opts.packages.length > 0 ? opts.packages : null,
      wasmDir: opts.wasmDir || null,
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
