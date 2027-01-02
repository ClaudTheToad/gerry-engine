import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SIM_CAP_DETERMINISTIC } from './abi-constants.generated.mjs';
import { EXIT_ERROR, EXIT_OK } from './constants.mjs';
import { assertNoPrototypePollution, atomicWriteFile, findProjectRoot } from './fs-utils.mjs';
import { printCliJsonEnvelope } from './json-envelope.mjs';
import {
  getCliResourceCandidates,
  isPathWithinRoot,
  loadSchema,
  resolveCanonicalPath,
  resolveEnvCliRoot,
  validateAgainstSchema,
} from './scene-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MONOREPO_ROOT = resolve(__dirname, '../../..');

const RELATIVE_TS_PROBES = [
  '.ts',
  '.mts',
  '.tsx',
  '/index.ts',
  '/index.mts',
  '/index.tsx',
  '.js',
  '/index.js',
  '.mjs',
  '/index.mjs',
];
const JS_TO_TS_REPLACEMENTS = {
  '.js': ['.ts', '.tsx', '.mts', '.js'],
  '.jsx': ['.tsx', '.ts', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};
const GERRY_WORKSPACE_SPEC_RE = /^@gerry-engine\/([^/?#]+)(?:\/([^?#]+))?([?#].*)?$/;
const NON_ERASABLE_TS_RE =
  /(?:^|\s)(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+[A-Za-z_$]|(?:^|\s)(?:export\s+)?namespace\s+[A-Za-z_$]|\bconstructor\s*\([^)]*\b(?:public|private|protected|readonly)\b/;

let simTsHooksRegistered = false;
const simWorkspaceRoots = new Set();
let cachedOptionalTs = undefined;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isRegularFile(absPath) {
  try {
    return existsSync(absPath) && statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function splitSpecifierQueryHash(specifier) {
  const qIdx = specifier.indexOf('?');
  const hIdx = specifier.indexOf('#');
  const cut = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;
  if (cut < 0) return [specifier, ''];
  return [specifier.slice(0, cut), specifier.slice(cut)];
}

function probeFileWithTsExtensions(basePath) {
  if (isRegularFile(basePath)) {
    return basePath;
  }
  const ext = extname(basePath).toLowerCase();
  const replacements = JS_TO_TS_REPLACEMENTS[ext];
  if (replacements) {
    const stem = basePath.slice(0, -ext.length);
    for (const repl of replacements) {
      const candidate = `${stem}${repl}`;
      if (isRegularFile(candidate)) {
        return candidate;
      }
    }
  }
  for (const suffix of RELATIVE_TS_PROBES) {
    const candidate = `${basePath}${suffix}`;
    if (isRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function selectExportConditionTarget(entry) {
  if (typeof entry === 'string') {
    return entry;
  }
  if (!isPlainObject(entry)) {
    return null;
  }
  for (const key of ['node', 'import', 'module', 'default']) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      const nested = selectExportConditionTarget(entry[key]);
      if (nested) return nested;
    }
  }
  return null;
}

function resolveWorkspaceExportTarget(pkgDir, pkgJson, subpath) {
  const exportKey = subpath ? `./${subpath}` : '.';
  const exportsField = pkgJson?.exports;
  const candidates = [];

  if (typeof exportsField === 'string' && !subpath) {
    candidates.push(exportsField);
  } else if (isPlainObject(exportsField)) {
    if (Object.prototype.hasOwnProperty.call(exportsField, exportKey)) {
      const target = selectExportConditionTarget(exportsField[exportKey]);
      if (target) candidates.push(target);
    } else if (subpath) {
      for (const [pattern, rawVal] of Object.entries(exportsField)) {
        if (!pattern.includes('*')) continue;
        const [prefix, suffix] = pattern.split('*');
        if (exportKey.startsWith(prefix) && exportKey.endsWith(suffix)) {
          const matched = exportKey.slice(prefix.length, exportKey.length - suffix.length);
          const rawTarget = selectExportConditionTarget(rawVal);
          if (rawTarget) {
            candidates.push(rawTarget.replace(/\*/g, matched));
          }
        }
      }
    }
  }

  if (!subpath && typeof pkgJson?.main === 'string') {
    candidates.push(pkgJson.main);
  }

  for (const rawTarget of candidates) {
    const absTarget = resolve(pkgDir, rawTarget);
    const hit = probeFileWithTsExtensions(absTarget);
    if (hit) return hit;

    const cleanRel = rawTarget.replace(/^\.\//, '');
    if (cleanRel.startsWith('dist/')) {
      const srcRel = `src/${cleanRel.slice('dist/'.length)}`;
      const srcHit = probeFileWithTsExtensions(resolve(pkgDir, srcRel));
      if (srcHit) return srcHit;
    }
  }

  if (!subpath) {
    return probeFileWithTsExtensions(resolve(pkgDir, 'src/index'));
  }
  return probeFileWithTsExtensions(resolve(pkgDir, 'src', subpath));
}

function collectMonorepoRootCandidates(parentFilePath) {
  const roots = [];
  const seen = new Set();
  const pushRoot = (dir) => {
    const abs = resolve(dir);
    if (!seen.has(abs)) {
      seen.add(abs);
      roots.push(abs);
    }
  };
  const walkUp = (startDir) => {
    let cur = resolve(startDir);
    for (let i = 0; i < 12; i++) {
      pushRoot(cur);
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };

  if (parentFilePath) {
    walkUp(dirname(parentFilePath));
  }
  for (const root of simWorkspaceRoots) {
    walkUp(root);
  }
  pushRoot(MONOREPO_ROOT);
  return roots;
}

function resolveGerryWorkspacePackage(specifier, parentFilePath) {
  const match = GERRY_WORKSPACE_SPEC_RE.exec(specifier);
  if (!match) return null;
  const pkgName = match[1];
  const subpath = match[2] ?? '';
  const tail = match[3] ?? '';

  const candidateRoots = collectMonorepoRootCandidates(parentFilePath);
  for (const root of candidateRoots) {
    const pkgDir = resolve(root, 'packages', pkgName);
    const pkgJsonPath = resolve(pkgDir, 'package.json');
    if (!isRegularFile(pkgJsonPath)) continue;
    let pkgJson;
    try {
      pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    } catch {
      continue;
    }
    const targetFile = resolveWorkspaceExportTarget(pkgDir, pkgJson, subpath);
    if (targetFile) {
      return `${pathToFileURL(targetFile).href}${tail}`;
    }
  }
  return null;
}

function resolveOptionalTypeScript(fromPath) {
  if (cachedOptionalTs !== undefined) {
    return cachedOptionalTs;
  }
  const bases = [];
  if (fromPath) {
    bases.push(fromPath);
  }
  for (const root of simWorkspaceRoots) {
    bases.push(resolve(root, 'package.json'));
  }
  bases.push(resolve(process.cwd(), 'package.json'));
  bases.push(resolve(MONOREPO_ROOT, 'package.json'));

  for (const base of bases) {
    try {
      const req = createRequire(base);
      const tsMod = req('typescript');
      if (tsMod && typeof tsMod.transpileModule === 'function') {
        cachedOptionalTs = tsMod;
        return tsMod;
      }
    } catch {
      // continue searching optional typescript
    }
  }
  cachedOptionalTs = null;
  return null;
}

function transpileTypeScriptSource(ts, source, fileName, isCommonJs = false) {
  const out = ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      module: isCommonJs ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
    },
  });
  return {
    format: isCommonJs ? 'commonjs' : 'module',
    source: out.outputText,
    shortCircuit: true,
  };
}

/**
 * Registers Node `registerHooks` once inside active `runSim` execution so extensionless
 * TypeScript relative imports and monorepo `@gerry-engine/*` workspace `src/` entries
 * resolve cleanly without affecting passive `cook`, `inspect`, or `doctor`.
 */
function ensureSimTsLoaderRegistered({ rootDir, cwd, entryAbsPath } = {}) {
  if (rootDir) simWorkspaceRoots.add(resolve(rootDir));
  if (cwd) simWorkspaceRoots.add(resolve(cwd));
  if (entryAbsPath) simWorkspaceRoots.add(dirname(resolve(entryAbsPath)));
  simWorkspaceRoots.add(MONOREPO_ROOT);

  if (simTsHooksRegistered || typeof registerHooks !== 'function') {
    return;
  }
  simTsHooksRegistered = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        const parentUrl = context?.parentURL;
        const parentFilePath =
          typeof parentUrl === 'string' && parentUrl.startsWith('file:')
            ? fileURLToPath(splitSpecifierQueryHash(parentUrl)[0])
            : null;

        if (
          parentFilePath &&
          (specifier.startsWith('./') || specifier.startsWith('../'))
        ) {
          const [cleanSpec, tail] = splitSpecifierQueryHash(specifier);
          const candidateBase = resolve(dirname(parentFilePath), cleanSpec);
          const resolved = probeFileWithTsExtensions(candidateBase);
          if (resolved) {
            return {
              url: `${pathToFileURL(resolved).href}${tail}`,
              shortCircuit: true,
            };
          }
        }

        if (specifier.startsWith('@gerry-engine/')) {
          const workspaceUrl = resolveGerryWorkspacePackage(specifier, parentFilePath);
          if (workspaceUrl) {
            return {
              url: workspaceUrl,
              shortCircuit: true,
            };
          }
        }

        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (typeof url === 'string' && url.startsWith('file:')) {
        const [cleanUrl, tail] = splitSpecifierQueryHash(url);
        if (tail.startsWith('?')) {
          const qEnd = tail.indexOf('#');
          const query = qEnd >= 0 ? tail.slice(1, qEnd) : tail.slice(1);
          const params = new URLSearchParams(query);
          if (params.has('url')) {
            return {
              format: 'module',
              source: `export default ${JSON.stringify(cleanUrl)};\n`,
              shortCircuit: true,
            };
          }
          if (params.has('raw')) {
            const rawFile = fileURLToPath(cleanUrl);
            if (isRegularFile(rawFile)) {
              return {
                format: 'module',
                source: `export default ${JSON.stringify(readFileSync(rawFile, 'utf8'))};\n`,
                shortCircuit: true,
              };
            }
          }
        }

        const cleanPath = fileURLToPath(cleanUrl);
        if (cleanPath.toLowerCase().endsWith('.tsx') && isRegularFile(cleanPath)) {
          const ts = resolveOptionalTypeScript(cleanPath);
          if (ts) {
            return transpileTypeScriptSource(ts, readFileSync(cleanPath, 'utf8'), cleanPath, false);
          }
        }
      }

      const loaded = nextLoad(url, context);
      if (
        loaded &&
        (loaded.format === 'module-typescript' || loaded.format === 'commonjs-typescript') &&
        loaded.source
      ) {
        const src =
          typeof loaded.source === 'string'
            ? loaded.source
            : Buffer.from(loaded.source).toString('utf8');
        if (NON_ERASABLE_TS_RE.test(src)) {
          const cleanPath =
            typeof url === 'string' && url.startsWith('file:')
              ? fileURLToPath(splitSpecifierQueryHash(url)[0])
              : undefined;
          const ts = resolveOptionalTypeScript(cleanPath);
          if (ts) {
            return transpileTypeScriptSource(
              ts,
              src,
              cleanPath ?? 'module.ts',
              loaded.format === 'commonjs-typescript',
            );
          }
        }
      }

      return loaded;
    },
  });
}

function parseNavPairsArg(raw) {
  const pairs = [];
  for (const chunk of String(raw).split(';')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const nums = trimmed.split(',').map((s) => Number(s.trim()));
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid --nav-pairs entry '${trimmed}'; expected x0,z0,x1,z1.`);
    }
    pairs.push([nums[0], nums[1], nums[2], nums[3]]);
  }
  if (pairs.length === 0) {
    throw new Error('Empty --nav-pairs specification.');
  }
  return pairs;
}

/**
 * Parses CLI flags for `gerry sim <entry.ts|mjs> ...`.
 */
export function parseSimArgs(args) {
  let scene;
  let root;
  let ticks;
  let seed;
  let dim;
  let trace;
  let record;
  let wasmDir;
  let exportName;
  let settleTicks;
  let navPairs;
  let assertDeterminism = false;
  let deterministic = false;
  let spatialCheck = false;
  let audioDsp = false;
  let strict = false;
  let timing = false;
  let json = false;
  let quiet = false;
  let help = false;
  const positionals = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (!afterDoubleDash && raw === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(raw);
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      help = true;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--timing') {
      timing = true;
      continue;
    }
    if (raw === '--strict') {
      strict = true;
      continue;
    }
    if (raw === '--assert-determinism') {
      assertDeterminism = true;
      deterministic = true;
      continue;
    }
    if (raw === '--deterministic') {
      deterministic = true;
      continue;
    }
    if (raw === '--spatial-check') {
      spatialCheck = true;
      continue;
    }
    if (raw === '--audio-dsp') {
      audioDsp = true;
      continue;
    }
    if (raw === '--quiet' || raw === '-q') {
      quiet = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
    const readVal = (name) => {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (val === undefined || val === '' || val.startsWith('-')) {
        throw new Error(`Missing or invalid value for ${name}.`);
      }
      return val;
    };

    if (flag === '--scene') {
      scene = readVal('--scene');
    } else if (flag === '--root') {
      root = readVal('--root');
    } else if (flag === '--trace') {
      trace = readVal('--trace');
    } else if (flag === '--record') {
      record = readVal('--record');
    } else if (flag === '--wasm-dir') {
      wasmDir = readVal('--wasm-dir');
    } else if (flag === '--export') {
      exportName = readVal('--export');
    } else if (flag === '--ticks') {
      const v = readVal('--ticks');
      if (!/^\d+$/.test(v)) {
        throw new Error(`Invalid integer value for --ticks: '${v}'.`);
      }
      ticks = Number(v);
    } else if (flag === '--settle-ticks') {
      const v = readVal('--settle-ticks');
      if (!/^[1-9]\d*$/.test(v)) {
        throw new Error(`Invalid positive integer value for --settle-ticks: '${v}'.`);
      }
      settleTicks = Number(v);
    } else if (flag === '--nav-pairs') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (val === undefined || val === '' || (val.startsWith('-') && !/^-\d/.test(val))) {
        throw new Error('Missing or invalid value for --nav-pairs.');
      }
      navPairs = parseNavPairsArg(val);
    } else if (flag === '--seed') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (val === undefined || !/^-?\d+$/.test(val)) {
        throw new Error(`Invalid integer value for --seed: '${String(val)}'.`);
      }
      seed = Number(val);
    } else if (flag === '--dim') {
      const v = readVal('--dim');
      if (v !== '2' && v !== '3') {
        throw new Error(`Invalid value for --dim: '${v}'. Expected 2 or 3.`);
      }
      dim = Number(v);
    } else if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}' for 'gerry sim'.`);
    } else {
      positionals.push(raw);
    }
  }

  return {
    scene,
    root,
    ticks,
    seed,
    dim,
    trace,
    record,
    wasmDir,
    exportName,
    settleTicks,
    navPairs,
    assertDeterminism,
    deterministic,
    spatialCheck,
    audioDsp,
    strict,
    timing,
    json,
    quiet,
    help,
    positionals,
  };
}

/**
 * Dynamically resolves `@gerry-engine/gameplay/headless` from project `node_modules`,
 * package exports, or monorepo `packages/gameplay/src/headless.ts`.
 */
export async function resolveHeadlessGameplayModule(entryAbsPath, cwd, deps = {}, rootDir) {
  if (typeof deps.createHeadlessGame === 'function') {
    return {
      createHeadlessGame: deps.createHeadlessGame,
      source: 'injected',
    };
  }

  const probeBases = [
    entryAbsPath,
    ...(rootDir ? [resolve(rootDir, 'package.json')] : []),
    resolve(cwd, 'package.json'),
    resolve(__dirname, '../package.json'),
  ];
  const envCliRoot = resolveEnvCliRoot(deps);
  if (envCliRoot) {
    probeBases.push(resolve(envCliRoot, 'package.json'));
  }

  for (const base of probeBases) {
    try {
      const req = createRequire(base);
      const resolvedPath = req.resolve('@gerry-engine/gameplay/headless');
      const loaded = await import(pathToFileURL(resolvedPath).href);
      if (typeof loaded?.createHeadlessGame === 'function') {
        return {
          createHeadlessGame: loaded.createHeadlessGame,
          source: resolvedPath,
        };
      }
    } catch {
      // continue searching candidates
    }
  }

  try {
    const direct = await import('@gerry-engine/gameplay/headless');
    if (typeof direct?.createHeadlessGame === 'function') {
      return {
        createHeadlessGame: direct.createHeadlessGame,
        source: '@gerry-engine/gameplay/headless',
      };
    }
  } catch {
    // continue searching monorepo paths
  }

  const searchRoots = [
    ...(rootDir ? [resolve(rootDir)] : []),
    findProjectRoot(dirname(entryAbsPath)),
    findProjectRoot(cwd),
    ...(envCliRoot ? [resolve(envCliRoot, '..'), resolve(envCliRoot, '../..')] : []),
    resolve(__dirname, '../..'),
    resolve(__dirname, '../../..'),
  ];
  const relCandidates = [
    'packages/gameplay/dist/headless.js',
    'packages/gameplay/src/headless.ts',
    'gameplay/dist/headless.js',
    'gameplay/src/headless.ts',
    'node_modules/@gerry-engine/gameplay/dist/headless.js',
  ];

  for (const root of searchRoots) {
    for (const rel of relCandidates) {
      const candidate = resolve(root, rel);
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const loaded = await import(pathToFileURL(candidate).href);
        if (typeof loaded?.createHeadlessGame === 'function') {
          return {
            createHeadlessGame: loaded.createHeadlessGame,
            source: candidate,
          };
        }
      }
    }
  }

  throw new Error(
    "Could not resolve '@gerry-engine/gameplay/headless' (`createHeadlessGame`). Ensure `@gerry-engine/gameplay` v0.6.1+ is installed or built in the workspace.",
  );
}

async function importUserEntryModule(absEntryPath) {
  try {
    return await import(pathToFileURL(absEntryPath).href);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = err && typeof err === 'object' ? err.code : undefined;
    if (
      code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' ||
      /TypeScript|enums|parameter properties|namespace/i.test(msg)
    ) {
      throw new Error(
        `Failed to load TypeScript entry '${absEntryPath}' with Node native type-stripping (${msg}). Keep entry syntax erasable (no enum/namespace/parameter properties) or pass a built .mjs/.js entry.`,
      );
    }
    throw new Error(`Failed to import sim entry '${absEntryPath}': ${msg}`);
  }
}

function isGameDefinitionObject(value) {
  return isPlainObject(value) && isPlainObject(value.manifest) && typeof value.setup === 'function';
}

function isLegacyGameHooksObject(value) {
  return (
    isPlainObject(value) &&
    (typeof value.step === 'function' ||
      typeof value.fixedUpdate === 'function' ||
      typeof value.update === 'function' ||
      typeof value.start === 'function' ||
      typeof value.reset === 'function')
  );
}

async function extractGameHooks(mod, contextOpts, exportName) {
  if (!mod || typeof mod !== 'object') {
    throw new Error('Sim entry module did not export a game object or factory.');
  }

  if (exportName) {
    if (!Object.prototype.hasOwnProperty.call(mod, exportName) && mod[exportName] === undefined) {
      const available = Object.keys(mod).sort().join(', ') || '(none)';
      throw new Error(
        `Sim entry module does not export '${exportName}'. Available exports: ${available}.`,
      );
    }
    const picked = mod[exportName];
    const resolved = typeof picked === 'function' ? await picked(contextOpts) : picked;
    if (!isPlainObject(resolved)) {
      throw new Error(
        `Export '${exportName}' must be a GameDefinition, hook object, or factory returning one.`,
      );
    }
    return resolved;
  }

  if (typeof mod.createGame === 'function') {
    return await mod.createGame(contextOpts);
  }
  if (typeof mod.default === 'function') {
    return await mod.default(contextOpts);
  }
  if (isPlainObject(mod.default)) {
    return mod.default;
  }
  if (typeof mod.game === 'function') {
    return await mod.game(contextOpts);
  }
  if (isPlainObject(mod.game)) {
    return mod.game;
  }

  const namedKeys = Object.keys(mod)
    .filter((k) => k !== 'default' && k !== 'game' && k !== 'createGame')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const key of namedKeys) {
    if (isGameDefinitionObject(mod[key])) {
      return mod[key];
    }
  }
  for (const key of namedKeys) {
    if (isLegacyGameHooksObject(mod[key])) {
      return mod[key];
    }
  }

  throw new Error(
    'Sim entry module must export `default`, `game`, `createGame`, or a valid GameDefinition (`{ manifest, setup }`).',
  );
}

function resolveDefaultWasmDir(rootDir, cwd) {
  const envDir = process.env.GERRY_WASM_DIR;
  if (envDir) {
    const resolvedEnv = resolve(cwd, envDir);
    if (existsSync(resolvedEnv) && statSync(resolvedEnv).isDirectory()) {
      return resolvedEnv;
    }
  }

  const candidates = [
    resolve(rootDir, 'packages/abi/wasm'),
    resolve(rootDir, 'node_modules/@gerry-engine/abi/wasm'),
    resolve(cwd, 'packages/abi/wasm'),
    resolve(cwd, 'node_modules/@gerry-engine/abi/wasm'),
  ];

  const lockPath = resolve(rootDir, 'gerry.lock.json');
  if (isRegularFile(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      const engineVer = lock?.engine ?? lock?.wasm?.engine;
      if (typeof engineVer === 'string' && engineVer.length > 0) {
        const safeVer = engineVer.replace(/[^a-zA-Z0-9._-]/g, '_');
        candidates.push(resolve(rootDir, 'node_modules/.cache/gerry-engine/wasm', safeVer));
      }
    } catch {
      // ignore malformed lockfile
    }
  }

  candidates.push(resolve(MONOREPO_ROOT, 'packages/abi/wasm'));

  for (const dir of candidates) {
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return undefined;
}

async function readDimFromGscnb(absGscnbPath, options = {}) {
  try {
    const candidates = getCliResourceCandidates('cooker', 'bundle/scene-bundle.mjs', options);
    for (const modPath of candidates) {
      if (!existsSync(modPath)) continue;
      const mod = await import(pathToFileURL(modPath).href);
      if (typeof mod?.unpackSceneBundle === 'function') {
        const unpacked = mod.unpackSceneBundle(readFileSync(absGscnbPath));
        const d = unpacked?.manifest?.dim ?? unpacked?.scene?.dim;
        if (d === 2 || d === 3) return d;
        return undefined;
      }
    }
  } catch {
    // fallback cleanly if scene bundle metadata cannot be unpacked
  }
  return undefined;
}

function deduplicateOracleFindings(findings) {
  const seen = new Set();
  const out = [];
  for (const f of findings) {
    if (!f || typeof f !== 'object') continue;
    const key = [
      f.category ?? '',
      f.entity ?? '',
      f.index ?? '',
      f.sceneId ?? '',
      f.otherEntity ?? '',
      f.message ?? '',
    ].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

function summarizeHeadlessSnapshot(snap, maxEntities = 50) {
  if (!snap || typeof snap !== 'object') return null;
  const rawEntities = Array.isArray(snap.entities) ? snap.entities : [];
  const shapeKindCounts = {};
  let kinematicCount = 0;
  let sensorCount = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let i = 0; i < rawEntities.length; i++) {
    const e = rawEntities[i];
    const kind = e?.shapeKind ?? 'unknown';
    shapeKindCounts[kind] = (shapeKindCounts[kind] ?? 0) + 1;
    if (e?.kinematic) kinematicCount++;
    if (e?.sensor) sensorCount++;
    if (Number.isFinite(e?.x) && Number.isFinite(e?.y) && Number.isFinite(e?.z)) {
      if (e.x < minX) minX = e.x;
      if (e.y < minY) minY = e.y;
      if (e.z < minZ) minZ = e.z;
      if (e.x > maxX) maxX = e.x;
      if (e.y > maxY) maxY = e.y;
      if (e.z > maxZ) maxZ = e.z;
    }
  }

  const cap = Number.isInteger(maxEntities) && maxEntities >= 0 ? maxEntities : 50;
  const entities = rawEntities.slice(0, cap).map((e) => ({
    id: e.sceneId ?? `entity#${e.index}`,
    entity: e.entity,
    index: e.index,
    shapeKind: e.shapeKind,
    position: [e.x, e.y, e.z],
    velocity: [e.vx, e.vy, e.vz],
    scale: e.scale,
    sensor: Boolean(e.sensor),
    kinematic: Boolean(e.kinematic),
  }));

  return {
    tick: snap.tick ?? 0,
    frame: snap.frame ?? 0,
    entityCount: rawEntities.length,
    entitiesTruncated: entities.length < rawEntities.length,
    kinematicCount,
    sensorCount,
    dynamicCount: Math.max(0, rawEntities.length - kinematicCount),
    shapeKindCounts,
    bounds:
      Number.isFinite(minX)
        ? { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] }
        : null,
    stats: snap.stats ?? null,
    entities,
  };
}

async function executeSessionRun({
  createHeadlessGame,
  game,
  wasmDir,
  dim,
  seed,
  scenePath,
  sceneData,
  deterministicWasm,
  recordTrace,
  spatialCheck,
  audioDsp,
  settleTicks,
  navPairs,
  raycastSelfHitChecks,
  ignoreIds,
  rootDir,
  ticks,
  traceData,
}) {
  const session = await createHeadlessGame({
    game,
    ...(wasmDir ? { wasmDir } : {}),
    dim,
    seed,
    ...(scenePath ? { scenePath } : {}),
    ...(sceneData ? { sceneData } : {}),
    deterministicWasm,
    recordTrace,
    ...(audioDsp ? { audioDsp: true } : {}),
    rootDir,
  });

  try {
    let executedTicks = 0;
    const checkpoints = [];
    const preStepSpawnFindings = [];

    const runInitialSpawnCheck = () => {
      if (!spatialCheck || typeof session.oracle !== 'function') return;
      const o = session.oracle();
      if (o && typeof o.checkSpawns === 'function') {
        preStepSpawnFindings.push(...o.checkSpawns());
      }
    };

    if (traceData && Array.isArray(traceData.ticks)) {
      if (typeof session.runTrace === 'function') {
        if (spatialCheck && traceData.ticks.length > 0 && typeof session.setInput === 'function') {
          session.setInput(traceData.ticks[0]);
          await session.step(1);
          runInitialSpawnCheck();
          for (let ti = 1; ti < traceData.ticks.length; ti++) {
            session.setInput(traceData.ticks[ti]);
            await session.step(1);
          }
          executedTicks = traceData.ticks.length;
        } else {
          await session.runTrace(traceData);
          executedTicks = traceData.ticks.length;
          runInitialSpawnCheck();
        }
      } else {
        for (let ti = 0; ti < traceData.ticks.length; ti++) {
          const frame = traceData.ticks[ti];
          if (typeof session.setInput === 'function') {
            session.setInput(frame);
          }
          await session.step(1);
          executedTicks++;
          if (ti === 0) runInitialSpawnCheck();
        }
      }
      if (typeof ticks === 'number' && ticks > executedTicks) {
        const extra = ticks - executedTicks;
        await session.step(extra);
        executedTicks += extra;
      }
    } else {
      const targetTicks = typeof ticks === 'number' ? ticks : 60;
      if (targetTicks > 0) {
        await session.step(1);
        runInitialSpawnCheck();
        if (targetTicks > 1) {
          await session.step(targetTicks - 1);
        }
      } else {
        runInitialSpawnCheck();
      }
      executedTicks = targetTicks;
    }

    const stateHash =
      typeof session.stateHash === 'function' ? await session.stateHash() : session.stateHash ?? null;
    const exportedTrace =
      recordTrace && typeof session.exportTrace === 'function' ? await session.exportTrace() : null;
    const rawSnapshot =
      typeof session.snapshot === 'function' ? await session.snapshot() : null;
    const snapshotSummary = summarizeHeadlessSnapshot(rawSnapshot);
    const audioEvents = Array.isArray(rawSnapshot?.audioEvents)
      ? [...rawSnapshot.audioEvents]
      : Array.isArray(session.audioEvents)
        ? [...session.audioEvents]
        : [];
    const sessionDiagnostics = Array.isArray(rawSnapshot?.diagnostics)
      ? [...rawSnapshot.diagnostics]
      : Array.isArray(session.diagnostics)
        ? [...session.diagnostics]
        : [];
    const audioProof =
      audioDsp && typeof session.audioProof === 'function'
        ? await session.audioProof()
        : null;

    let oracleReport = null;
    if (spatialCheck && typeof session.oracle === 'function') {
      const oracleRes = await session.oracle();
      if (oracleRes && typeof oracleRes.runAll === 'function') {
        const runAllOpts = {
          spawns: { ignoreIds: Array.isArray(ignoreIds) ? ignoreIds : [] },
          penetrations: { marginM: 0.02, ignoreIds: Array.isArray(ignoreIds) ? ignoreIds : [] },
          ...(Array.isArray(navPairs) && navPairs.length > 0 ? { navPairs } : {}),
          ...(typeof settleTicks === 'number'
            ? { settle: { ticks: settleTicks, ignoreIds: Array.isArray(ignoreIds) ? ignoreIds : [] } }
            : {}),
          ...(Array.isArray(raycastSelfHitChecks) && raycastSelfHitChecks.length > 0
            ? { raycastSelfHitChecks }
            : {}),
        };
        const fullReport = await oracleRes.runAll(runAllOpts);
        const combinedFindings = deduplicateOracleFindings([
          ...preStepSpawnFindings,
          ...(Array.isArray(fullReport?.findings) ? fullReport.findings : []),
        ]);
        const errs = combinedFindings.filter((f) => f.severity === 'error').length;
        const warns = combinedFindings.length - errs;
        const diags = Array.isArray(fullReport?.diagnostics)
          ? fullReport.diagnostics
          : sessionDiagnostics;
        const checkedEntities =
          fullReport?.summary?.checkedEntities ?? snapshotSummary?.entityCount ?? 0;
        oracleReport = {
          ok: errs === 0,
          summary: {
            total: combinedFindings.length,
            errors: errs,
            warnings: warns,
            checkedEntities,
          },
          findings: combinedFindings,
          diagnostics: diags,
        };
      } else if (oracleRes && typeof oracleRes.checkPenetrations === 'function') {
        const penFindings = oracleRes.checkPenetrations();
        const combined = deduplicateOracleFindings([...preStepSpawnFindings, ...penFindings]);
        const errs = combined.filter((f) => f.severity === 'error').length;
        const warns = combined.length - errs;
        const checkedEntities = snapshotSummary?.entityCount ?? 0;
        oracleReport = {
          ok: errs === 0,
          summary: {
            total: combined.length,
            errors: errs,
            warnings: warns,
            checkedEntities,
          },
          findings: combined,
          diagnostics: sessionDiagnostics,
        };
      } else {
        oracleReport = oracleRes;
      }
    }

    if (exportedTrace && Array.isArray(exportedTrace.checkpoints)) {
      checkpoints.push(...exportedTrace.checkpoints);
    }

    return {
      executedTicks,
      stateHash,
      checkpoints,
      exportedTrace,
      oracleReport,
      snapshotSummary,
      audioEvents,
      sessionDiagnostics,
      audioProof,
      dim: session.dim ?? dim,
      seed: session.seed ?? seed,
    };
  } finally {
    if (typeof session.dispose === 'function') {
      await session.dispose();
    }
  }
}

/**
 * Runs an active headless simulation against a project entry module (`<entry.ts|mjs>`).
 * NOTE: Unlike `inspect` and `cook`, `sim` intentionally executes project JS/TS.
 */
export async function runSim(options = {}, deps = {}) {
  const entryRaw = options.entry;
  if (typeof entryRaw !== 'string' || entryRaw.trim().length === 0) {
    throw new Error('Missing simulation entry file (<entry.ts|mjs>).');
  }
  if (CONTROL_CHAR_RE.test(entryRaw) || entryRaw.startsWith('-')) {
    throw new Error(`Invalid simulation entry path '${entryRaw}'.`);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  let entryFilePart = entryRaw;
  let fragmentExport;
  if (!existsSync(resolve(cwd, entryRaw))) {
    const hashIdx = entryRaw.lastIndexOf('#');
    if (hashIdx > 0) {
      entryFilePart = entryRaw.slice(0, hashIdx);
      fragmentExport = entryRaw.slice(hashIdx + 1);
      if (!fragmentExport) {
        throw new Error(`Invalid empty export fragment in simulation entry '${entryRaw}'.`);
      }
    }
  }

  const explicitExport = options.exportName ?? options.export;
  if (explicitExport && fragmentExport && explicitExport !== fragmentExport) {
    throw new Error(
      `Conflicting export selectors: '--export ${explicitExport}' vs '#${fragmentExport}'.`,
    );
  }
  const selectedExport = explicitExport ?? fragmentExport ?? undefined;

  const absEntry = resolve(cwd, entryFilePart);
  const rootDir = resolveCanonicalPath(
    options.root ? resolve(cwd, options.root) : findProjectRoot(dirname(absEntry)),
  );

  if (options.root && !isPathWithinRoot(absEntry, rootDir)) {
    throw new Error(`Refusing sim entry outside --root boundary (${rootDir}): ${absEntry}`);
  }
  if (!existsSync(absEntry) || !statSync(absEntry).isFile()) {
    throw new Error(`Simulation entry file not found: '${absEntry}'.`);
  }

  ensureSimTsLoaderRegistered({ rootDir, cwd, entryAbsPath: absEntry });

  const diagnostics = [];
  const pushDiag = (severity, code, path, message) => {
    diagnostics.push({ code, severity, path: path || '/', message });
  };

  let scenePath = null;
  let sceneData = null;
  if (options.scene) {
    if (CONTROL_CHAR_RE.test(options.scene) || options.scene.startsWith('-')) {
      throw new Error(`Invalid --scene path '${options.scene}'.`);
    }
    scenePath = resolve(cwd, options.scene);
    if (!isPathWithinRoot(scenePath, rootDir)) {
      throw new Error(`Refusing --scene escaping --root boundary (${rootDir}): ${scenePath}`);
    }
    if (!existsSync(scenePath) || !statSync(scenePath).isFile()) {
      throw new Error(`Scene file not found: '${scenePath}'.`);
    }
    if (!scenePath.toLowerCase().endsWith('.gscnb')) {
      sceneData = JSON.parse(readFileSync(scenePath, 'utf8'));
      assertNoPrototypePollution(sceneData, scenePath);
    }
  }

  let traceData = null;
  let bugReportBundle = null;
  if (options.trace) {
    if (CONTROL_CHAR_RE.test(options.trace) || options.trace.startsWith('-')) {
      throw new Error(`Invalid --trace path '${options.trace}'.`);
    }
    const traceAbs = resolve(cwd, options.trace);
    if (options.root && !isPathWithinRoot(traceAbs, rootDir)) {
      throw new Error(`Refusing --trace escaping --root boundary (${rootDir}): ${traceAbs}`);
    }
    if (!existsSync(traceAbs) || !statSync(traceAbs).isFile()) {
      throw new Error(`Trace file not found: '${traceAbs}'.`);
    }
    const rawTraceInput = JSON.parse(readFileSync(traceAbs, 'utf8'));
    assertNoPrototypePollution(rawTraceInput, traceAbs);
    if (rawTraceInput && typeof rawTraceInput === 'object' && rawTraceInput.schema === 'gerry.bugreport/1') {
      const bugreportSchema = loadSchema('gerry-bugreport.v1.schema.json', { rootDir, cwd });
      const bugreportRes = validateAgainstSchema(rawTraceInput, bugreportSchema, {
        unknownPropertySeverity: 'error',
      });
      if (!bugreportRes.ok) {
        for (const d of bugreportRes.diagnostics) {
          diagnostics.push(d);
        }
        const err = new Error(bugreportRes.diagnostics[0]?.message ?? 'Invalid bugreport bundle.');
        err.diagnostics = diagnostics;
        throw err;
      }
      if (!rawTraceInput.trace || typeof rawTraceInput.trace !== 'object') {
        const diag = {
          code: 'GE_SIM_BUGREPORT_NO_TRACE',
          severity: 'error',
          path: '/trace',
          message: `Bug report bundle '${traceAbs}' does not contain a 'trace' payload to replay.`,
          hint: 'Record or attach a gerry.trace/1 trace when creating the bug report (`gerry bugreport --trace <trace.json>`).',
        };
        diagnostics.push(diag);
        const err = new Error(diag.message);
        err.code = diag.code;
        err.diagnostics = diagnostics;
        throw err;
      }
      bugReportBundle = rawTraceInput;
      traceData = rawTraceInput.trace;
    } else {
      traceData = rawTraceInput;
    }
    const traceSchema = loadSchema('gerry-trace.v1.schema.json', { rootDir, cwd });
    const traceRes = validateAgainstSchema(traceData, traceSchema, {
      unknownPropertySeverity: 'error',
    });
    if (!traceRes.ok) {
      for (const d of traceRes.diagnostics) {
        diagnostics.push(d);
      }
      const err = new Error(traceRes.diagnostics[0]?.message ?? 'Invalid trace file.');
      err.diagnostics = diagnostics;
      throw err;
    }
  }

  if (!scenePath && bugReportBundle?.environment?.scenePath) {
    const reportedScene = resolve(rootDir, bugReportBundle.environment.scenePath);
    if (
      isPathWithinRoot(reportedScene, rootDir) &&
      existsSync(reportedScene) &&
      statSync(reportedScene).isFile()
    ) {
      scenePath = reportedScene;
      if (!scenePath.toLowerCase().endsWith('.gscnb')) {
        sceneData = JSON.parse(readFileSync(scenePath, 'utf8'));
        assertNoPrototypePollution(sceneData, scenePath);
      }
    }
  }

  let bundleDim;
  if (scenePath && scenePath.toLowerCase().endsWith('.gscnb')) {
    bundleDim = await readDimFromGscnb(scenePath, { rootDir, cwd });
  }

  const effectiveSeed = options.seed ?? traceData?.seed ?? 1;
  const effectiveDeterministic = Boolean(
    options.assertDeterminism || options.deterministic || traceData?.deterministicWasm,
  );
  let wasmDir;
  if (options.wasmDir !== undefined) {
    if (
      typeof options.wasmDir !== 'string' ||
      options.wasmDir.trim().length === 0 ||
      CONTROL_CHAR_RE.test(options.wasmDir) ||
      options.wasmDir.startsWith('-')
    ) {
      throw new Error(`Invalid --wasm-dir path '${String(options.wasmDir)}'.`);
    }
    wasmDir = resolve(cwd, options.wasmDir);
    if (options.root && !isPathWithinRoot(wasmDir, rootDir)) {
      throw new Error(`Refusing --wasm-dir escaping --root boundary (${rootDir}): ${wasmDir}`);
    }
  } else {
    wasmDir = resolveDefaultWasmDir(rootDir, cwd);
  }

  const { createHeadlessGame, source: gameplaySource } = await resolveHeadlessGameplayModule(
    absEntry,
    cwd,
    deps,
    rootDir,
  );

  const entryModule = await importUserEntryModule(absEntry);
  const provisionalDim = options.dim ?? traceData?.dim ?? sceneData?.dim ?? bundleDim;
  const game = await extractGameHooks(
    entryModule,
    {
      dim: provisionalDim ?? 3,
      seed: effectiveSeed,
      scenePath,
      sceneData,
    },
    selectedExport,
  );
  const manifestDim = game?.manifest?.world?.dim;
  const effectiveDim =
    provisionalDim ?? (manifestDim === 2 || manifestDim === 3 ? manifestDim : 3);

  const headlessScenePath = scenePath
    ? relative(rootDir, resolveCanonicalPath(scenePath)).replace(/\\/g, '/')
    : null;

  const needsRecord = Boolean(options.record || options.assertDeterminism);
  const run1 = await executeSessionRun({
    createHeadlessGame,
    game,
    wasmDir,
    dim: effectiveDim,
    seed: effectiveSeed,
    scenePath: headlessScenePath,
    sceneData,
    deterministicWasm: effectiveDeterministic,
    recordTrace: needsRecord,
    spatialCheck: Boolean(options.spatialCheck),
    audioDsp: Boolean(options.audioDsp),
    settleTicks: options.settleTicks,
    navPairs: options.navPairs,
    raycastSelfHitChecks: options.raycastSelfHitChecks,
    ignoreIds: options.ignoreIds,
    rootDir,
    ticks: options.ticks,
    traceData,
  });

  let determinismPassed = null;
  if (options.assertDeterminism) {
    const game2 = await extractGameHooks(
      entryModule,
      {
        dim: effectiveDim,
        seed: effectiveSeed,
        scenePath,
        sceneData,
      },
      selectedExport,
    );
    const run2 = await executeSessionRun({
      createHeadlessGame,
      game: game2,
      wasmDir,
      dim: effectiveDim,
      seed: effectiveSeed,
      scenePath: headlessScenePath,
      sceneData,
      deterministicWasm: true,
      recordTrace: false,
      spatialCheck: false,
      rootDir,
      ticks: options.ticks,
      traceData,
    });

    const hashMatch = run1.stateHash !== null && run1.stateHash === run2.stateHash;
    let checkpointMatch = true;
    if (traceData && Array.isArray(traceData.checkpoints) && traceData.checkpoints.length > 0 && run1.checkpoints.length > 0) {
      const byTick = new Map(run1.checkpoints.map((c) => [c.tick, c.stateHash ?? c.hash]));
      for (const cp of traceData.checkpoints) {
        const expectedHash = cp.stateHash ?? cp.hash;
        if (byTick.has(cp.tick) && byTick.get(cp.tick) !== expectedHash) {
          checkpointMatch = false;
          pushDiag(
            'error',
            'GE_SIM_CHECKPOINT_MISMATCH',
            `/checkpoints/${cp.tick}`,
            `Replay checkpoint mismatch at tick ${cp.tick}: expected ${expectedHash}, got ${byTick.get(cp.tick)}.`,
          );
        }
      }
    }
    determinismPassed = hashMatch && checkpointMatch;
    if (!hashMatch) {
      pushDiag(
        'error',
        'GE_SIM_NONDETERMINISTIC',
        '/',
        `Headless simulation failed determinism assertion: run1=${String(run1.stateHash)}, run2=${String(run2.stateHash)}.`,
      );
    }
  }

  let oracleSummary = null;
  if (options.spatialCheck) {
    if (run1.oracleReport && isPlainObject(run1.oracleReport)) {
      oracleSummary = run1.oracleReport;
      if (Array.isArray(run1.oracleReport.findings)) {
        for (const f of run1.oracleReport.findings) {
          const cat = typeof f?.category === 'string' ? f.category.toUpperCase() : 'FINDING';
          const path = f?.sceneId
            ? `/entities/${f.sceneId}`
            : f?.index !== undefined
              ? `/entities/${f.index}`
              : '/';
          pushDiag(
            f?.severity ?? 'error',
            `GE_SIM_SPATIAL_${cat}`,
            path,
            f?.message ?? 'Spatial oracle finding',
          );
        }
      }
      if (Array.isArray(run1.oracleReport.diagnostics)) {
        for (const d of run1.oracleReport.diagnostics) {
          pushDiag(d.severity ?? 'warn', d.code ?? 'GE_SIM_SPATIAL', d.path ?? '/', d.message ?? 'Spatial oracle finding');
        }
      }
    } else if (Array.isArray(run1.oracleReport)) {
      oracleSummary = { findings: run1.oracleReport };
      for (const item of run1.oracleReport) {
        pushDiag(
          item?.severity ?? 'warn',
          item?.code ?? 'GE_SIM_SPATIAL',
          item?.path ?? '/',
          item?.message ?? String(item),
        );
      }
    }
  } else if (Array.isArray(run1.sessionDiagnostics) && run1.sessionDiagnostics.length > 0) {
    for (const d of run1.sessionDiagnostics) {
      pushDiag(d.severity ?? 'warn', d.code ?? 'GE_SIM_DIAGNOSTIC', d.path ?? '/', d.message ?? 'Simulation diagnostic');
    }
  }

  let probedDeterministicCap = null;
  const wasmCapCandidates = effectiveDeterministic
    ? ['gerry_sim_deterministic.wasm', 'gerry_sim_baseline.wasm', 'gerry_sim_simd128.wasm']
    : ['gerry_sim_simd128.wasm', 'gerry_sim_baseline.wasm', 'gerry_sim_deterministic.wasm'];
  for (const wasmName of wasmCapCandidates) {
    const wasmCand = resolve(wasmDir, wasmName);
    if (!existsSync(wasmCand) || !statSync(wasmCand).isFile()) continue;
    try {
      const mod = await WebAssembly.compile(readFileSync(wasmCand));
      const inst = await WebAssembly.instantiate(mod, {});
      if (typeof inst.exports.sim_build_caps === 'function') {
        const caps = Number(inst.exports.sim_build_caps()) >>> 0;
        probedDeterministicCap = (caps & SIM_CAP_DETERMINISTIC) !== 0;
        break;
      }
    } catch {
      // try next Wasm candidate
    }
  }

  const currentWasmDeterministic =
    typeof deps.createHeadlessGame === 'function' && typeof run1.deterministicWasm === 'boolean'
      ? Boolean(run1.deterministicWasm)
      : probedDeterministicCap !== null
        ? Boolean(probedDeterministicCap && run1.deterministicWasm !== false)
        : Boolean(run1.deterministicWasm ?? effectiveDeterministic);

  if (
    bugReportBundle &&
    typeof bugReportBundle.abi?.deterministicWasm === 'boolean' &&
    bugReportBundle.abi.deterministicWasm !== currentWasmDeterministic
  ) {
    diagnostics.push({
      code: 'GE_SIM_BUGREPORT_DETERMINISTIC_MISMATCH',
      severity: 'warn',
      path: '/trace',
      message: `Bug report recorded with abi.deterministicWasm=${bugReportBundle.abi.deterministicWasm}, whereas current Wasm runtime has deterministicWasm=${currentWasmDeterministic}.`,
      hint: 'Pass --assert-determinism (or use matching Wasm build) if comparing float/SIMD state hashes.',
    });
  }

  if (options.audioDsp && run1.audioProof?.metrics?.nonFiniteSamples > 0) {
    pushDiag(
      'error',
      'GE_SIM_AUDIO_NONFINITE',
      '/audio',
      `Headless audio DSP produced ${run1.audioProof.metrics.nonFiniteSamples} non-finite sample(s).`,
    );
  }

  let recordOutPath = null;
  if (options.record) {
    if (CONTROL_CHAR_RE.test(options.record) || options.record.startsWith('-')) {
      throw new Error(`Invalid --record path '${options.record}'.`);
    }
    recordOutPath = resolve(cwd, options.record);
    if (options.root && !isPathWithinRoot(recordOutPath, rootDir)) {
      throw new Error(`Refusing --record outside --root boundary (${rootDir}): ${recordOutPath}`);
    }
    const traceOut = run1.exportedTrace ?? {
      schema: 'gerry.trace/1',
      dim: run1.dim,
      seed: run1.seed,
      sceneHash: null,
      deterministicWasm: effectiveDeterministic,
      ticks: Array.isArray(traceData?.ticks) ? traceData.ticks : [],
      checkpoints:
        run1.stateHash !== null ? [{ tick: run1.executedTicks, stateHash: String(run1.stateHash) }] : [],
    };
    atomicWriteFile(recordOutPath, `${JSON.stringify(traceOut, null, 2)}\n`);
  }

  const strict = Boolean(options.strict);
  const finalDiags = diagnostics.map((d) =>
    strict && d.severity === 'warn' ? { ...d, severity: 'error', promotedFromWarn: true } : d,
  );
  const ok = !finalDiags.some((d) => d.severity === 'error');

  return {
    ok,
    diagnostics: finalDiags,
    rootDir,
    summary: {
      dim: run1.dim,
      seed: run1.seed,
      ticks: run1.executedTicks,
      stateHash: run1.stateHash,
      deterministicWasm: effectiveDeterministic,
      determinismPassed,
      gameplaySource: isAbsolute(gameplaySource) ? resolveCanonicalPath(gameplaySource) : gameplaySource,
      entryPath: absEntry,
      ...(scenePath ? { scenePath } : {}),
      ...(bugReportBundle
        ? {
            bugReport: {
              schema: bugReportBundle.schema,
              truthHash: bugReportBundle.truthHash ?? null,
              abiVersionHex: bugReportBundle.abi?.abiVersionHex ?? null,
              recordedDeterministicWasm: bugReportBundle.abi?.deterministicWasm ?? null,
              currentWasmDeterministic,
            },
          }
        : {}),
      ...(recordOutPath ? { recordPath: recordOutPath } : {}),
      ...(run1.snapshotSummary ? { snapshot: run1.snapshotSummary } : {}),
      audioEvents: run1.audioEvents,
      ...(options.audioDsp
        ? {
            audioProof: run1.audioProof ?? {
              enabled: false,
              reason: 'Headless session does not expose audioProof()',
            },
          }
        : {}),
      ...(oracleSummary ? { oracle: oracleSummary } : {}),
    },
  };
}

export async function runSimCommand(argv, options = {}) {
  const startedAt = performance.now();
  const wantsJsonFallback = argv.includes('--json') || Boolean(options.json);
  const wantsTimingFallback = argv.includes('--timing') || Boolean(options.timing);

  let parsed;
  try {
    parsed = parseSimArgs(argv);
    let entryArg = parsed.positionals[0];
    let autoScene = parsed.scene;
    if (!entryArg && parsed.trace) {
      const cmdCwd = resolve(options.cwd ?? process.cwd());
      const cmdRoot = parsed.root ? resolve(cmdCwd, parsed.root) : findProjectRoot(cmdCwd);
      const rawTraceAbs = resolve(cmdCwd, parsed.trace);
      let reportedEntry = null;
      let reportedScene = null;
      if (existsSync(rawTraceAbs) && statSync(rawTraceAbs).isFile()) {
        try {
          const rawPeek = JSON.parse(readFileSync(rawTraceAbs, 'utf8'));
          assertNoPrototypePollution(rawPeek, rawTraceAbs);
          if (rawPeek?.schema === 'gerry.bugreport/1') {
            reportedEntry = rawPeek.environment?.entryPath ?? null;
            reportedScene = rawPeek.environment?.scenePath ?? null;
          }
        } catch {
          // runSim will emit structured JSON validation error if malformed
        }
      }
      const entryCandidates = [
        reportedEntry,
        'src/game.ts',
        'src/game.mts',
        'src/game.mjs',
        'src/game.js',
        'src/main.ts',
        'src/main.mjs',
      ].filter((p) => typeof p === 'string' && p.length > 0);
      for (const cand of entryCandidates) {
        const absCand = resolve(cmdRoot, cand);
        if (isPathWithinRoot(absCand, cmdRoot) && existsSync(absCand) && statSync(absCand).isFile()) {
          entryArg = absCand;
          break;
        }
      }
      if (!autoScene && typeof reportedScene === 'string' && reportedScene.length > 0) {
        const absScene = resolve(cmdRoot, reportedScene);
        if (isPathWithinRoot(absScene, cmdRoot) && existsSync(absScene) && statSync(absScene).isFile()) {
          autoScene = reportedScene;
        }
      }
    }

    if (parsed.help || !entryArg) {
      if (!options.quiet && !parsed.json) {
        console.log(
          'Usage: gerry sim <entry.ts|mjs[#export]> [--scene <path>] [--export <name>] [--ticks <N>] [--seed <N>] [--dim <2|3>] [--wasm-dir <dir>] [--trace <in>] [--record <out>] [--assert-determinism] [--spatial-check] [--settle-ticks <N>] [--nav-pairs <x0,z0,x1,z1;...>] [--audio-dsp] [--strict] [--timing] [--json]',
        );
      }
      if (parsed.help) return EXIT_OK;
      throw new Error('Missing simulation entry file (<entry.ts|mjs>).');
    }
    if (parsed.positionals.length > 1) {
      throw new Error(`'gerry sim' expects 1 <entry.ts|mjs> file, got ${parsed.positionals.length}.`);
    }

    const res = await runSim(
      {
        entry: entryArg,
        cwd: options.cwd,
        root: parsed.root,
        scene: autoScene,
        ticks: parsed.ticks,
        seed: parsed.seed,
        dim: parsed.dim,
        trace: parsed.trace,
        record: parsed.record,
        wasmDir: parsed.wasmDir,
        exportName: parsed.exportName,
        settleTicks: parsed.settleTicks,
        navPairs: parsed.navPairs,
        assertDeterminism: parsed.assertDeterminism,
        deterministic: parsed.deterministic,
        spatialCheck: parsed.spatialCheck,
        audioDsp: parsed.audioDsp,
        strict: parsed.strict || options.strict,
      },
      options,
    );

    if (parsed.json || options.json) {
      printCliJsonEnvelope({
        command: 'sim',
        ok: res.ok,
        summary: res.summary,
        diagnostics: res.diagnostics,
        timing: Boolean(parsed.timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: res.rootDir,
      });
    } else if (!parsed.quiet && !options.quiet) {
      console.log(
        `[gerry] Simulated ${res.summary.ticks} tick(s) (dim=${res.summary.dim}, seed=${res.summary.seed}, stateHash=${String(res.summary.stateHash)}, ok=${res.ok}).`,
      );
      for (const d of res.diagnostics) {
        console.log(`  [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
      }
    }
    return res.ok ? EXIT_OK : EXIT_ERROR;
  } catch (err) {
    if (parsed?.json || wantsJsonFallback) {
      printCliJsonEnvelope({
        command: 'sim',
        ok: false,
        summary: null,
        diagnostics: Array.isArray(err?.diagnostics)
          ? err.diagnostics
          : [
              {
                code: 'GE_SIM_ERROR',
                severity: 'error',
                path: '/',
                message: err instanceof Error ? err.message : String(err),
              },
            ],
        timing: Boolean(parsed?.timing || wantsTimingFallback),
        durationMs: performance.now() - startedAt,
        baseDir: options.cwd ?? process.cwd(),
      });
      return EXIT_ERROR;
    }
    throw err;
  } finally {
    // Yield one libuv turn before `bin/gerry.mjs` calls `process.exit(code)` so
    // pending Wasm/module close handles finish cleanly on Windows Node 24.
    await new Promise((resolveLoop) => setImmediate(resolveLoop));
  }
}
