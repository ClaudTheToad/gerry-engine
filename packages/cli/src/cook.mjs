import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT_ERROR, EXIT_OK } from './constants.mjs';
import { assertNoPrototypePollution, findProjectRoot } from './fs-utils.mjs';
import { buildCliJsonEnvelope, printCliJsonEnvelope } from './json-envelope.mjs';
import {
  getCliResourceCandidates,
  loadManifestShapeNamesPassive,
  validateSceneDocument,
} from './scene-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COOK_SUBCOMMANDS = new Set([
  'collision',
  'vat',
  'mesh',
  'scene',
  'bundle',
  'ktx2',
  'gltf',
  'self-test',
]);

const DEFAULT_BUNDLE_COOKER_CANDIDATES = getCliResourceCandidates('cooker', 'bundle/cook-bundle.mjs');
const defaultBundleCookerPath = DEFAULT_BUNDLE_COOKER_CANDIDATES.find((candidate) => existsSync(candidate));
const defaultBundleCookerModule = defaultBundleCookerPath
  ? await import(pathToFileURL(defaultBundleCookerPath).href)
  : null;

function resolveBundleCookerPath(options = {}) {
  const candidates = [];
  if (typeof options.cookerPath === 'string' && options.cookerPath.trim().length > 0) {
    candidates.push(
      resolve(dirname(resolve(options.cwd ?? process.cwd(), options.cookerPath)), 'bundle/cook-bundle.mjs'),
    );
  }
  candidates.push(
    ...getCliResourceCandidates('cooker', 'bundle/cook-bundle.mjs', {
      projectRoot: options.projectRoot,
      root: options.root,
      cwd: options.cwd,
      env: options.env,
    }),
  );
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate tools/asset-cooker/bundle/cook-bundle.mjs or staged cooker/bundle/cook-bundle.mjs (searched: ${candidates.join(', ')}).`,
  );
}

function getBundleCookerSync() {
  if (!defaultBundleCookerModule || typeof defaultBundleCookerModule.cookSceneBundleFile !== 'function') {
    throw new Error('Could not locate bundle/cook-bundle.mjs alongside @gerry-engine/cli or monorepo tools.');
  }
  return defaultBundleCookerModule.cookSceneBundleFile;
}

function deriveDefaultBundleOutPath(absScenePath) {
  if (/\.gscene\.json$/i.test(absScenePath)) {
    return absScenePath.replace(/\.gscene\.json$/i, '.gscnb');
  }
  if (/\.json$/i.test(absScenePath)) {
    return absScenePath.replace(/\.json$/i, '.gscnb');
  }
  return `${absScenePath}.gscnb`;
}

const COOKER_ALLOWED_FLAGS = {
  collision: {
    value: new Set([
      '--dim',
      '--profile',
      '--ppm',
      '--ldtk-map',
      '--materials',
      '--collision-layer',
      '--root',
    ]),
    bool: new Set(['--check']),
  },
  vat: {
    value: new Set([
      '--clips',
      '--fps',
      '--max-verts',
      '--budget',
      '--normals',
      '--precision',
      '--supercompression',
      '--root-motion',
      '--event',
      '--lod-mesh',
      '--emit-rust',
      '--root',
    ]),
    bool: new Set(['--force-loop', '--json-only', '--check']),
  },
  mesh: {
    value: new Set(['--lods', '--root']),
    bool: new Set(['--check', '--specular-aa']),
  },
  ktx2: {
    value: new Set(['--mode', '--colorspace', '--root']),
    bool: new Set(['--normal-map']),
  },
  gltf: {
    value: new Set(['--root']),
    bool: new Set(),
  },
  'self-test': {
    value: new Set(),
    bool: new Set(),
  },
};

function normalizeCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function resolveCanonicalPath(targetPath) {
  let current = resolve(targetPath);
  const tail = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return resolve(targetPath);
    }
    tail.unshift(basename(current));
    current = parent;
  }
  const realBase = realpathSync(current);
  return tail.length === 0 ? realBase : resolve(realBase, ...tail);
}

function isPathWithinRoot(candidatePath, rootDir) {
  const canonicalRoot = resolveCanonicalPath(rootDir);
  const canonicalCandidate = resolveCanonicalPath(candidatePath);
  const normRoot = normalizeCompare(canonicalRoot);
  const normCandidate = normalizeCompare(canonicalCandidate);
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate === normRoot || normCandidate.startsWith(prefix);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function resolveAssetCookerPath(options = {}) {
  if (typeof options.cookerPath === 'string' && options.cookerPath.trim().length > 0) {
    const explicit = resolve(options.cwd ?? process.cwd(), options.cookerPath);
    if (!existsSync(explicit)) {
      throw new Error(`Asset cooker CLI not found at '${explicit}'.`);
    }
    return explicit;
  }

  const projectRoot = resolve(options.projectRoot ?? findProjectRoot(options.cwd ?? process.cwd()));
  const candidates = getCliResourceCandidates('cooker', 'cli.mjs', {
    projectRoot,
    root: options.root,
    cwd: options.cwd,
    env: options.env,
  });

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }

  throw new Error(
    `Could not locate tools/asset-cooker/cli.mjs or bundled cooker/cli.mjs (searched: ${candidates.join(', ')}).`,
  );
}

export function buildCookerArgs(subcommand, rawArgs = []) {
  if (!Object.prototype.hasOwnProperty.call(COOKER_ALLOWED_FLAGS, subcommand)) {
    throw new Error(
      `Unsupported cook asset target '${subcommand}'. Expected collision, vat, mesh, ktx2, gltf, or self-test.`,
    );
  }
  const spec = COOKER_ALLOWED_FLAGS[subcommand];
  const forwarded = [subcommand === 'self-test' ? '--self-test' : `--cook-${subcommand}`];
  const positionals = [];
  let json = false;
  let timing = false;
  let quiet = false;
  let afterDoubleDash = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg)) {
      throw new Error(`Invalid cook argument containing control characters.`);
    }
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      forwarded.push('--');
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(arg);
      forwarded.push(arg);
      continue;
    }
    if (arg === '--json') {
      json = true;
      forwarded.push('--json');
      continue;
    }
    if (arg === '--timing') {
      timing = true;
      forwarded.push('--timing');
      continue;
    }
    if (arg === '--quiet' || arg === '-q') {
      quiet = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      return { cookerArgs: ['--help'], json, timing, quiet, help: true };
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx > 0 && arg.startsWith('--') ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx > 0 && arg.startsWith('--') ? arg.slice(eqIdx + 1) : undefined;

    if (spec.bool.has(flag)) {
      if (inlineVal !== undefined) {
        throw new Error(`Boolean flag '${flag}' does not accept a value.`);
      }
      forwarded.push(flag);
      continue;
    }
    if (spec.value.has(flag)) {
      let val = inlineVal;
      if (val === undefined) {
        val = rawArgs[++i];
        if (val === undefined || val === '' || val.startsWith('-')) {
          throw new Error(`Missing or invalid value for '${flag}'.`);
        }
      } else if (val.length === 0 || CONTROL_CHAR_RE.test(val)) {
        throw new Error(`Missing or invalid value for '${flag}'.`);
      }
      if (CONTROL_CHAR_RE.test(val)) {
        throw new Error(`Invalid control character in value for '${flag}'.`);
      }
      forwarded.push(flag, val);
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unsupported flag '${arg}' for 'gerry cook ${subcommand}'.`);
    }
    positionals.push(arg);
    forwarded.push(arg);
  }

  if (subcommand === 'self-test') {
    if (positionals.length !== 0) {
      throw new Error(`'gerry cook self-test' does not accept positional arguments, got ${positionals.length}.`);
    }
  } else if (positionals.length !== 2) {
    throw new Error(
      `'gerry cook ${subcommand}' requires exactly 2 positional paths (<input> <output>), got ${positionals.length}.`,
    );
  }
  if (subcommand === 'vat' && !forwarded.includes('--clips')) {
    throw new Error(`'gerry cook vat' requires '--clips <spec>'.`);
  }

  return { cookerArgs: forwarded, json, timing, quiet, help: false };
}

export function validateSceneManifest(scene, options = {}) {
  const rootDir = resolveCanonicalPath(options.rootDir ?? process.cwd());
  const sceneDir = resolveCanonicalPath(options.sceneDir ?? rootDir);
  let manifestShapes = options.manifestShapes;
  if (!manifestShapes && typeof options.manifest === 'string' && options.manifest.length > 0) {
    manifestShapes = loadManifestShapeNamesPassive(options.manifest, rootDir);
  }

  const result = validateSceneDocument(scene, {
    rootDir,
    sceneDir,
    strict: Boolean(options.strict),
    manifestShapes,
  });

  if (!result.ok) {
    const firstErr = result.diagnostics.find((d) => d.severity === 'error') ?? result.diagnostics[0];
    const err = new Error(firstErr?.message ?? 'Scene validation failed.');
    err.validation = result;
    throw err;
  }

  return {
    status: 'ok',
    schema: result.schema,
    dim: result.dim,
    rootDir: result.rootDir,
    assetCount: result.assetCount,
    entityCount: result.entityCount,
    collisionGroupCount: result.collisionGroupCount,
    audioEmitterCount: result.audioEmitterCount,
    gcolFiles: result.gcolFiles,
    vatFiles: result.vatFiles,
    diagnostics: result.diagnostics,
    warnings: result.warnings,
    warningCount: result.warningCount,
    errorCount: result.errorCount,
    strict: result.strict,
  };
}

export function cookScene(scenePathRaw, options = {}) {
  if (typeof scenePathRaw !== 'string' || scenePathRaw.trim().length === 0) {
    throw new Error('Missing required scene file path (<path/to/scene.gscene.json>).');
  }
  if (CONTROL_CHAR_RE.test(scenePathRaw)) {
    throw new Error('Refusing scene path containing NUL or ASCII control characters.');
  }
  if (scenePathRaw.startsWith('-')) {
    throw new Error(`Refusing scene path starting with '-': ${scenePathRaw}`);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const absScenePath = resolve(cwd, scenePathRaw);
  const rootDir = options.root
    ? resolve(cwd, options.root)
    : dirname(absScenePath);

  if (options.root) {
    if (CONTROL_CHAR_RE.test(options.root)) {
      throw new Error('Invalid --root directory path.');
    }
    if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
      throw new Error(`--root directory not found: '${rootDir}'.`);
    }
    if (!isPathWithinRoot(absScenePath, rootDir)) {
      throw new Error(
        `Refusing scene manifest outside --root boundary (${resolveCanonicalPath(rootDir)}): ${absScenePath}`,
      );
    }
  }

  if (!existsSync(absScenePath) || !statSync(absScenePath).isFile()) {
    throw new Error(`Scene manifest file not found: '${absScenePath}'.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absScenePath, 'utf8'));
    assertNoPrototypePollution(parsed, absScenePath);
  } catch (err) {
    throw new Error(
      `Failed to parse scene JSON '${absScenePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const summary = validateSceneManifest(parsed, {
    rootDir,
    sceneDir: dirname(absScenePath),
    strict: options.strict,
    manifest: options.manifest,
    manifestShapes: options.manifestShapes,
  });

  const baseResult = {
    ...summary,
    scenePath: resolveCanonicalPath(absScenePath),
  };

  const bundleRequested = Boolean(options.bundle) || typeof options.bundleOut === 'string';
  if (!bundleRequested) {
    return baseResult;
  }

  const outRaw =
    typeof options.bundle === 'string' && options.bundle.trim().length > 0
      ? options.bundle
      : typeof options.bundleOut === 'string' && options.bundleOut.trim().length > 0
        ? options.bundleOut
        : deriveDefaultBundleOutPath(absScenePath);
  if (CONTROL_CHAR_RE.test(outRaw)) {
    throw new Error('Refusing --bundle output path containing NUL or ASCII control characters.');
  }
  if (outRaw.startsWith('-')) {
    throw new Error(`Refusing --bundle output path starting with '-': ${outRaw}`);
  }
  const absOutPath = resolve(cwd, outRaw);
  if (options.root && !isPathWithinRoot(absOutPath, rootDir)) {
    throw new Error(
      `Refusing --bundle output outside --root boundary (${resolveCanonicalPath(rootDir)}): ${absOutPath}`,
    );
  }
  const cookSceneBundleFile = getBundleCookerSync();
  const bundleResult = cookSceneBundleFile(absScenePath, absOutPath, { rootDir });
  return {
    ...baseResult,
    bundle: bundleResult,
  };
}

export function cookBundle(scenePathRaw, outPathOrOptions, maybeOptions) {
  let outPathRaw;
  let options;
  if (typeof outPathOrOptions === 'string') {
    outPathRaw = outPathOrOptions;
    options = maybeOptions ?? {};
  } else {
    options = outPathOrOptions ?? {};
    outPathRaw = options.out ?? options.outPath;
  }

  if (typeof scenePathRaw !== 'string' || scenePathRaw.trim().length === 0) {
    throw new Error('Missing required scene file path (<path/to/scene.gscene.json>).');
  }
  if (CONTROL_CHAR_RE.test(scenePathRaw)) {
    throw new Error('Refusing scene path containing NUL or ASCII control characters.');
  }
  if (scenePathRaw.startsWith('-')) {
    throw new Error(`Refusing scene path starting with '-': ${scenePathRaw}`);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const absScenePath = resolve(cwd, scenePathRaw);
  const rootDir = options.root ? resolve(cwd, options.root) : dirname(absScenePath);

  if (options.root) {
    if (CONTROL_CHAR_RE.test(options.root)) {
      throw new Error('Invalid --root directory path.');
    }
    if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
      throw new Error(`--root directory not found: '${rootDir}'.`);
    }
    if (!isPathWithinRoot(absScenePath, rootDir)) {
      throw new Error(
        `Refusing scene manifest outside --root boundary (${resolveCanonicalPath(rootDir)}): ${absScenePath}`,
      );
    }
  }

  if (!existsSync(absScenePath) || !statSync(absScenePath).isFile()) {
    throw new Error(`Scene manifest file not found: '${absScenePath}'.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absScenePath, 'utf8'));
    assertNoPrototypePollution(parsed, absScenePath);
  } catch (err) {
    throw new Error(
      `Failed to parse scene JSON '${absScenePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  validateSceneManifest(parsed, {
    rootDir,
    sceneDir: dirname(absScenePath),
    strict: options.strict,
    manifest: options.manifest,
    manifestShapes: options.manifestShapes,
  });

  const effectiveOut = outPathRaw ?? deriveDefaultBundleOutPath(absScenePath);
  if (typeof effectiveOut !== 'string' || effectiveOut.trim().length === 0) {
    throw new Error('Invalid --out bundle output path.');
  }
  if (CONTROL_CHAR_RE.test(effectiveOut)) {
    throw new Error('Refusing output path containing NUL or ASCII control characters.');
  }
  if (effectiveOut.startsWith('-')) {
    throw new Error(`Refusing output path starting with '-': ${effectiveOut}`);
  }

  const absOutPath = resolve(cwd, effectiveOut);
  if (options.root && !isPathWithinRoot(absOutPath, rootDir)) {
    throw new Error(
      `Refusing bundle output outside --root boundary (${resolveCanonicalPath(rootDir)}): ${absOutPath}`,
    );
  }
  const cookSceneBundleFile = getBundleCookerSync();
  return cookSceneBundleFile(absScenePath, absOutPath, {
    rootDir,
    checkOnly: Boolean(options.check),
  });
}

function parseCookSceneArgs(args) {
  let root;
  let bundle = false;
  let bundleOut;
  let strict = false;
  let manifest;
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
    if (raw === '--quiet' || raw === '-q') {
      quiet = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && argValueStartsWith(raw) ? raw.slice(eqIdx + 1) : undefined;
    if (flag === '--root') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid directory path for --root.');
      }
      root = val;
      continue;
    }
    if (flag === '--manifest') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid file path for --manifest.');
      }
      manifest = val;
      continue;
    }
    if (flag === '--bundle') {
      bundle = true;
      if (inlineVal !== undefined) {
        if (!inlineVal || CONTROL_CHAR_RE.test(inlineVal)) {
          throw new Error('Missing or invalid output path for --bundle=.');
        }
        bundleOut = inlineVal;
      } else {
        const next = args[i + 1];
        const looksLikeInputScene = typeof next === 'string' && /\.gscene\.json$/i.test(next);
        const looksLikeOutBundle = typeof next === 'string' && /\.gscnb$/i.test(next);
        if (
          next !== undefined &&
          !next.startsWith('-') &&
          (looksLikeOutBundle || (!looksLikeInputScene && positionals.length >= 1))
        ) {
          bundleOut = next;
          i += 1;
        }
      }
      continue;
    }
    if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}' for 'gerry cook scene'.`);
    }
    positionals.push(raw);
  }

  return { root, bundle, bundleOut, strict, manifest, timing, json, quiet, help, positionals };
}

function parseCookBundleArgs(args) {
  let root;
  let out;
  let manifest;
  let check = false;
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
    if (raw === '--quiet' || raw === '-q') {
      quiet = true;
      continue;
    }
    if (raw === '--check') {
      check = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && argValueStartsWith(raw) ? raw.slice(eqIdx + 1) : undefined;
    if (flag === '--root') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid directory path for --root.');
      }
      root = val;
      continue;
    }
    if (flag === '--out') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid output path for --out.');
      }
      out = val;
      continue;
    }
    if (flag === '--manifest') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid file path for --manifest.');
      }
      manifest = val;
      continue;
    }
    if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}' for 'gerry cook bundle'.`);
    }
    positionals.push(raw);
  }

  return { root, out, manifest, check, strict, timing, json, quiet, help, positionals };
}

function argValueStartsWith(raw) {
  return raw.startsWith('--');
}

export async function runCookCommand(argv, options = {}) {
  const startedAt = performance.now();
  const [sub, ...rest] = argv;
  const wantsJsonFallback = rest.includes('--json') || Boolean(options.json);
  const wantsTimingFallback = rest.includes('--timing') || Boolean(options.timing);

  if (!sub || sub === '--help' || sub === '-h') {
    if (!options.quiet && !options.programmatic) {
      console.log(`Usage:
  gerry cook scene <path/to/scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--manifest <path>] [--strict] [--timing] [--json]
  gerry cook bundle <path/to/scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--manifest <path>] [--check] [--strict] [--timing] [--json]
  gerry cook collision <in.glb|in.tmj|in.ldtk> <out.gcol> [--dim 2|3] [--profile desktop|mobile] [--check] [--root <dir>] [--timing] [--json]
  gerry cook vat <in.glb> <outDir>/<name> --clips <spec> [options] [--timing] [--json]
  gerry cook mesh <in.glb> <out.glb> [--lods 1.0,0.5,0.25] [--specular-aa] [--check] [--root <dir>] [--timing] [--json]
  gerry cook ktx2 <in.png> <out.ktx2> [--mode uastc|etc1s] [--colorspace srgb|linear] [--normal-map] [--root <dir>] [--timing] [--json]
  gerry cook gltf <in.glb> <out.glb> [--root <dir>] [--timing] [--json]
  gerry cook self-test [--timing] [--json]`);
    }
    return EXIT_OK;
  }

  if (!COOK_SUBCOMMANDS.has(sub)) {
    const msg = `Unknown 'gerry cook' target '${sub}'. Expected collision|vat|mesh|ktx2|gltf|self-test|scene|bundle.`;
    if (wantsJsonFallback) {
      printCliJsonEnvelope({
        command: 'cook',
        ok: false,
        summary: null,
        diagnostics: [{ code: 'GE_COOK_SUBCOMMAND', severity: 'error', path: '/', message: msg }],
        timing: wantsTimingFallback,
        durationMs: performance.now() - startedAt,
        baseDir: options.cwd ?? process.cwd(),
      });
      return EXIT_ERROR;
    }
    throw new Error(msg);
  }

  if (sub === 'scene') {
    let parsed;
    try {
      parsed = parseCookSceneArgs(rest);
      if (parsed.help) {
        if (!options.quiet) {
          console.log(
            'Usage: gerry cook scene <path/to/scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--manifest <path>] [--strict] [--timing] [--json]',
          );
        }
        return EXIT_OK;
      }
      if (parsed.positionals.length !== 1) {
        throw new Error(
          `'gerry cook scene' expects exactly 1 <scene.gscene.json> path, got ${parsed.positionals.length}.`,
        );
      }
      const summary = cookScene(parsed.positionals[0], {
        cwd: options.cwd,
        root: parsed.root,
        bundle: parsed.bundleOut ?? parsed.bundle,
        strict: parsed.strict || options.strict,
        manifest: parsed.manifest,
      });
      const diagnostics = summary.diagnostics ?? [];
      if (parsed.json || options.json) {
        const { diagnostics: _omitDiags, warnings: _omitWarnings, ...cleanSummary } = summary;
        printCliJsonEnvelope({
          command: 'cook scene',
          ok: true,
          summary: cleanSummary,
          diagnostics,
          timing: Boolean(parsed.timing || options.timing),
          durationMs: performance.now() - startedAt,
          baseDir: summary.rootDir ?? options.cwd ?? process.cwd(),
        });
      } else if (!parsed.quiet && !options.quiet) {
        const bundleInfo = summary.bundle
          ? `, bundle='${summary.bundle.outPath}' (${summary.bundle.entryCount} entries, ${summary.bundle.totalBytes} B)`
          : '';
        console.log(
          `[gerry] Validated scene '${summary.scenePath}' (dim=${summary.dim}, entities=${summary.entityCount}, assets=${summary.assetCount}, gcol=${summary.gcolFiles.length}, vat=${summary.vatFiles.length}${bundleInfo}).`,
        );
        for (const w of summary.warnings ?? []) {
          console.warn(`[gerry] WARN: ${w}`);
        }
      }
      return EXIT_OK;
    } catch (err) {
      if (parsed?.json || wantsJsonFallback) {
        const diags = err?.validation?.diagnostics ?? [
          {
            code: 'GE_COOK_SCENE_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ];
        printCliJsonEnvelope({
          command: 'cook scene',
          ok: false,
          summary: null,
          diagnostics: diags,
          timing: Boolean(parsed?.timing || wantsTimingFallback),
          durationMs: performance.now() - startedAt,
          baseDir: parsed?.root ? resolve(options.cwd ?? process.cwd(), parsed.root) : options.cwd ?? process.cwd(),
        });
        return EXIT_ERROR;
      }
      throw err;
    }
  }

  if (sub === 'bundle') {
    let parsed;
    try {
      parsed = parseCookBundleArgs(rest);
      if (parsed.help) {
        if (!options.quiet) {
          console.log(
            'Usage: gerry cook bundle <path/to/scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--manifest <path>] [--check] [--strict] [--timing] [--json]',
          );
        }
        return EXIT_OK;
      }
      if (parsed.positionals.length !== 1 && !(parsed.positionals.length === 2 && !parsed.out)) {
        throw new Error(
          `'gerry cook bundle' expects <scene.gscene.json> [--out <out.gscnb>], got ${parsed.positionals.length} positional args.`,
        );
      }
      const inScene = parsed.positionals[0];
      const outPath = parsed.out ?? parsed.positionals[1];
      let cookSceneBundleFn;
      if (options.cookerPath || options.projectRoot) {
        const modPath = resolveBundleCookerPath(options);
        const loaded = await import(pathToFileURL(modPath).href);
        cookSceneBundleFn = loaded.cookSceneBundleFile;
      } else {
        cookSceneBundleFn = null;
      }

      let summary;
      let validationSummary = null;
      if (cookSceneBundleFn) {
        const cwd = resolve(options.cwd ?? process.cwd());
        const absScene = resolve(cwd, inScene);
        const rootDir = parsed.root ? resolve(cwd, parsed.root) : dirname(absScene);
        if (parsed.root) {
          if (CONTROL_CHAR_RE.test(parsed.root)) {
            throw new Error('Invalid --root directory path.');
          }
          if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
            throw new Error(`--root directory not found: '${rootDir}'.`);
          }
          if (!isPathWithinRoot(absScene, rootDir)) {
            throw new Error(
              `Refusing scene manifest outside --root boundary (${resolveCanonicalPath(rootDir)}): ${absScene}`,
            );
          }
        }
        if (!existsSync(absScene) || !statSync(absScene).isFile()) {
          throw new Error(`Scene manifest file not found: '${absScene}'.`);
        }
        const parsedScene = JSON.parse(readFileSync(absScene, 'utf8'));
        assertNoPrototypePollution(parsedScene, absScene);
        validationSummary = validateSceneManifest(parsedScene, {
          rootDir,
          sceneDir: dirname(absScene),
          strict: parsed.strict || options.strict,
          manifest: parsed.manifest,
        });
        const absOut = resolve(cwd, outPath ?? deriveDefaultBundleOutPath(absScene));
        if (parsed.root && !isPathWithinRoot(absOut, rootDir)) {
          throw new Error(
            `Refusing bundle output outside --root boundary (${resolveCanonicalPath(rootDir)}): ${absOut}`,
          );
        }
        summary = cookSceneBundleFn(absScene, absOut, {
          rootDir,
          checkOnly: parsed.check,
        });
      } else {
        const cwd = resolve(options.cwd ?? process.cwd());
        const absScene = resolve(cwd, inScene);
        const rootDir = parsed.root ? resolve(cwd, parsed.root) : dirname(absScene);
        if (existsSync(absScene) && statSync(absScene).isFile()) {
          try {
            const rawObj = JSON.parse(readFileSync(absScene, 'utf8'));
            assertNoPrototypePollution(rawObj, absScene);
            if (isPathWithinRoot(absScene, rootDir)) {
              validationSummary = validateSceneManifest(rawObj, {
                rootDir,
                sceneDir: dirname(absScene),
                strict: parsed.strict || options.strict,
                manifest: parsed.manifest,
              });
            }
          } catch {
            // cookBundle handles throwing canonical error cleanly
          }
        }
        summary = cookBundle(inScene, outPath, {
          cwd: options.cwd,
          root: parsed.root,
          check: parsed.check,
          strict: parsed.strict || options.strict,
          manifest: parsed.manifest,
        });
      }

      if (parsed.json || options.json) {
        printCliJsonEnvelope({
          command: 'cook bundle',
          ok: true,
          summary,
          diagnostics: validationSummary?.diagnostics ?? [],
          timing: Boolean(parsed.timing || options.timing),
          durationMs: performance.now() - startedAt,
          baseDir: summary.rootDir ?? options.cwd ?? process.cwd(),
        });
      } else if (!parsed.quiet && !options.quiet) {
        console.log(
          `[gerry] Packed .gscnb '${summary.outPath}' (${summary.entryCount} entries, ${summary.assetCount} assets, ${summary.deduplicatedRefs} deduplicated, ${summary.totalBytes} B, fnv1a64=0x${summary.fnv1a64Hex}).`,
        );
      }
      return EXIT_OK;
    } catch (err) {
      if (parsed?.json || wantsJsonFallback) {
        const diags = err?.validation?.diagnostics ?? [
          {
            code: 'GE_COOK_BUNDLE_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ];
        printCliJsonEnvelope({
          command: 'cook bundle',
          ok: false,
          summary: null,
          diagnostics: diags,
          timing: Boolean(parsed?.timing || wantsTimingFallback),
          durationMs: performance.now() - startedAt,
          baseDir: parsed?.root ? resolve(options.cwd ?? process.cwd(), parsed.root) : options.cwd ?? process.cwd(),
        });
        return EXIT_ERROR;
      }
      throw err;
    }
  }

  let built;
  try {
    built = buildCookerArgs(sub, rest);
  } catch (err) {
    if (wantsJsonFallback) {
      printCliJsonEnvelope({
        command: `cook ${sub}`,
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_COOK_ARGS',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        timing: wantsTimingFallback,
        durationMs: performance.now() - startedAt,
        baseDir: options.cwd ?? process.cwd(),
      });
      return EXIT_ERROR;
    }
    throw err;
  }

  const { cookerArgs, json, timing, quiet, help } = built;
  const cookerPath = resolveAssetCookerPath(options);
  const bundledMaterialsPath = resolve(dirname(cookerPath), 'collision-materials.json');
  const effectiveCookerArgs = [...cookerArgs];
  if (
    sub === 'collision' &&
    !help &&
    !effectiveCookerArgs.includes('--materials') &&
    !effectiveCookerArgs.includes('--root') &&
    existsSync(bundledMaterialsPath)
  ) {
    effectiveCookerArgs.push('--materials', bundledMaterialsPath);
  }
  if (!help && (json || options.json) && !effectiveCookerArgs.includes('--json')) {
    effectiveCookerArgs.push('--json');
  }
  if (!help && (timing || options.timing) && !effectiveCookerArgs.includes('--timing')) {
    effectiveCookerArgs.push('--timing');
  }

  const spawn = options.spawnSync ?? spawnSync;
  const wantsJson = Boolean(json || options.json);
  const isQuiet = Boolean(quiet || options.quiet) && !wantsJson && !help;

  // NEVER use stdio: 'inherit' so MCP/programmatic callers never have stdout/stderr corrupted.
  const proc = spawn(process.execPath, [cookerPath, ...effectiveCookerArgs], {
    cwd: options.cwd ?? process.cwd(),
    encoding: 'utf8',
    stdio: 'pipe',
  });

  if (proc?.error) {
    if (wantsJson) {
      printCliJsonEnvelope({
        command: `cook ${sub}`,
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_COOK_SPAWN_ERROR',
            severity: 'error',
            path: '/',
            message: `Failed to invoke asset-cooker '${cookerPath}': ${proc.error.message}`,
          },
        ],
        timing: Boolean(timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: options.cwd ?? process.cwd(),
      });
      return EXIT_ERROR;
    }
    throw new Error(
      `Failed to invoke asset-cooker '${cookerPath}': ${proc.error.message}`,
    );
  }

  const capturedStdout = typeof proc?.stdout === 'string' ? proc.stdout : '';
  const capturedStderr = typeof proc?.stderr === 'string' ? proc.stderr : '';
  if (wantsJson) {
    if (capturedStdout.trim().length > 0) {
      console.log(capturedStdout.trimEnd());
    } else {
      const errMsg = capturedStderr.trim() || `asset-cooker exited with status ${String(proc?.status ?? EXIT_ERROR)}.`;
      printCliJsonEnvelope({
        command: `cook ${sub}`,
        ok: false,
        summary: null,
        diagnostics: [{ code: 'GE_COOK_ERROR', severity: 'error', path: '/', message: errMsg }],
        timing: Boolean(timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: options.cwd ?? process.cwd(),
      });
    }
  } else if (!isQuiet) {
    if (capturedStdout.length > 0) {
      process.stdout.write(capturedStdout);
    }
    if (capturedStderr.length > 0) {
      process.stderr.write(capturedStderr);
    }
  }

  return typeof proc?.status === 'number' ? proc.status : EXIT_ERROR;
}

/**
 * Programmatic silent wrapper for `gerry cook <subcommand>` that NEVER touches `stdio: 'inherit'`
 * and NEVER prints directly to stdout/stderr, returning a canonical `CliJsonEnvelope`.
 */
export async function runCookProgrammatic(argv, options = {}) {
  const startedAt = performance.now();
  const [sub, ...rest] = Array.isArray(argv) ? argv : [];
  const cwd = options.cwd ?? process.cwd();
  const wantsTiming = rest.includes('--timing') || Boolean(options.timing);

  if (!sub || !COOK_SUBCOMMANDS.has(sub)) {
    return buildCliJsonEnvelope({
      command: 'cook',
      ok: false,
      summary: null,
      diagnostics: [
        {
          code: 'GE_COOK_SUBCOMMAND',
          severity: 'error',
          path: '/',
          message: `Unknown 'gerry cook' target '${sub ?? ''}'. Expected collision|vat|mesh|ktx2|gltf|self-test|scene|bundle.`,
        },
      ],
      timing: wantsTiming,
      durationMs: performance.now() - startedAt,
      baseDir: cwd,
    });
  }

  if (sub === 'scene') {
    let parsed;
    try {
      parsed = parseCookSceneArgs(rest);
      if (parsed.positionals.length !== 1) {
        throw new Error(`'gerry cook scene' expects exactly 1 <scene.gscene.json> path, got ${parsed.positionals.length}.`);
      }
      const summary = cookScene(parsed.positionals[0], {
        cwd,
        root: parsed.root ?? options.root,
        bundle: parsed.bundleOut ?? parsed.bundle,
        strict: parsed.strict || options.strict,
        manifest: parsed.manifest ?? options.manifest,
      });
      const diagnostics = summary.diagnostics ?? [];
      const { diagnostics: _omitDiags, warnings: _omitWarnings, ...cleanSummary } = summary;
      return buildCliJsonEnvelope({
        command: 'cook scene',
        ok: true,
        summary: cleanSummary,
        diagnostics,
        timing: Boolean(parsed.timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: summary.rootDir ?? cwd,
      });
    } catch (err) {
      const diags = err?.validation?.diagnostics ?? [
        {
          code: 'GE_COOK_SCENE_ERROR',
          severity: 'error',
          path: '/',
          message: err instanceof Error ? err.message : String(err),
        },
      ];
      return buildCliJsonEnvelope({
        command: 'cook scene',
        ok: false,
        summary: null,
        diagnostics: diags,
        timing: Boolean(parsed?.timing || wantsTiming),
        durationMs: performance.now() - startedAt,
        baseDir: parsed?.root ? resolve(cwd, parsed.root) : cwd,
      });
    }
  }

  if (sub === 'bundle') {
    let parsed;
    try {
      parsed = parseCookBundleArgs(rest);
      if (parsed.positionals.length !== 1 && !(parsed.positionals.length === 2 && !parsed.out)) {
        throw new Error(
          `'gerry cook bundle' expects <scene.gscene.json> [--out <out.gscnb>], got ${parsed.positionals.length} positional args.`,
        );
      }
      const inScene = parsed.positionals[0];
      const outPath = parsed.out ?? parsed.positionals[1];
      const absScene = resolve(cwd, inScene);
      const rootDir = parsed.root ? resolve(cwd, parsed.root) : dirname(absScene);
      let validationSummary = null;
      if (existsSync(absScene) && statSync(absScene).isFile()) {
        try {
          const rawObj = JSON.parse(readFileSync(absScene, 'utf8'));
          assertNoPrototypePollution(rawObj, absScene);
          if (isPathWithinRoot(absScene, rootDir)) {
            validationSummary = validateSceneManifest(rawObj, {
              rootDir,
              sceneDir: dirname(absScene),
              strict: parsed.strict || options.strict,
              manifest: parsed.manifest ?? options.manifest,
            });
          }
        } catch {
          // cookBundle validates and throws canonical error cleanly
        }
      }
      const summary = cookBundle(inScene, outPath, {
        cwd,
        root: parsed.root ?? options.root,
        check: parsed.check,
        strict: parsed.strict || options.strict,
        manifest: parsed.manifest ?? options.manifest,
      });
      return buildCliJsonEnvelope({
        command: 'cook bundle',
        ok: true,
        summary,
        diagnostics: validationSummary?.diagnostics ?? [],
        timing: Boolean(parsed.timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: summary.rootDir ?? cwd,
      });
    } catch (err) {
      const diags = err?.validation?.diagnostics ?? [
        {
          code: 'GE_COOK_BUNDLE_ERROR',
          severity: 'error',
          path: '/',
          message: err instanceof Error ? err.message : String(err),
        },
      ];
      return buildCliJsonEnvelope({
        command: 'cook bundle',
        ok: false,
        summary: null,
        diagnostics: diags,
        timing: Boolean(parsed?.timing || wantsTiming),
        durationMs: performance.now() - startedAt,
        baseDir: parsed?.root ? resolve(cwd, parsed.root) : cwd,
      });
    }
  }

  let built;
  try {
    built = buildCookerArgs(sub, rest);
  } catch (err) {
    return buildCliJsonEnvelope({
      command: `cook ${sub}`,
      ok: false,
      summary: null,
      diagnostics: [
        {
          code: 'GE_COOK_ARGS',
          severity: 'error',
          path: '/',
          message: err instanceof Error ? err.message : String(err),
        },
      ],
      timing: wantsTiming,
      durationMs: performance.now() - startedAt,
      baseDir: cwd,
    });
  }

  const cookerPath = resolveAssetCookerPath(options);
  const bundledMaterialsPath = resolve(dirname(cookerPath), 'collision-materials.json');
  const effectiveCookerArgs = [...built.cookerArgs];
  if (
    sub === 'collision' &&
    !built.help &&
    !effectiveCookerArgs.includes('--materials') &&
    !effectiveCookerArgs.includes('--root') &&
    existsSync(bundledMaterialsPath)
  ) {
    effectiveCookerArgs.push('--materials', bundledMaterialsPath);
  }
  if (!built.help && !effectiveCookerArgs.includes('--json')) {
    effectiveCookerArgs.push('--json');
  }
  if (!built.help && (built.timing || options.timing) && !effectiveCookerArgs.includes('--timing')) {
    effectiveCookerArgs.push('--timing');
  }

  const spawn = options.spawnSync ?? spawnSync;
  const proc = spawn(process.execPath, [cookerPath, ...effectiveCookerArgs], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });

  if (proc?.error) {
    return buildCliJsonEnvelope({
      command: `cook ${sub}`,
      ok: false,
      summary: null,
      diagnostics: [
        {
          code: 'GE_COOK_SPAWN_ERROR',
          severity: 'error',
          path: '/',
          message: `Failed to invoke asset-cooker '${cookerPath}': ${proc.error.message}`,
        },
      ],
      timing: Boolean(built.timing || options.timing),
      durationMs: performance.now() - startedAt,
      baseDir: cwd,
    });
  }

  const stdoutText = typeof proc?.stdout === 'string' ? proc.stdout.trim() : '';
  if (stdoutText.length > 0) {
    try {
      const parsedEnvelope = JSON.parse(stdoutText);
      if (parsedEnvelope && typeof parsedEnvelope === 'object' && 'schemaVersion' in parsedEnvelope) {
        return parsedEnvelope;
      }
    } catch {
      // fall through to structured error envelope
    }
  }

  const stderrText = typeof proc?.stderr === 'string' ? proc.stderr.trim() : '';
  return buildCliJsonEnvelope({
    command: `cook ${sub}`,
    ok: proc?.status === 0,
    summary: null,
    diagnostics:
      proc?.status === 0
        ? []
        : [
            {
              code: 'GE_COOK_ERROR',
              severity: 'error',
              path: '/',
              message: stderrText || stdoutText || `Asset cooker failed with status ${String(proc?.status ?? EXIT_ERROR)}.`,
            },
          ],
    timing: Boolean(built.timing || options.timing),
    durationMs: performance.now() - startedAt,
    baseDir: cwd,
  });
}
