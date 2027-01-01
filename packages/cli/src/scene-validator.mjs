import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoPrototypePollution } from './fs-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = resolve(__dirname, '../schemas');
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function pushUniqueCandidate(acc, seen, candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return;
  const abs = resolve(candidatePath);
  if (!seen.has(abs)) {
    seen.add(abs);
    acc.push(abs);
  }
}

export function resolveEnvCliRoot(options = {}) {
  const raw = options.env?.GERRY_CLI_ROOT ?? process.env.GERRY_CLI_ROOT;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return null;
  return resolve(trimmed);
}

function getWorkspaceBaseDirs(options = {}) {
  const out = [];
  const seen = new Set();
  for (const rawBase of [options.rootDir, options.root, options.projectRoot, options.cwd]) {
    if (typeof rawBase === 'string' && rawBase.trim().length > 0 && !CONTROL_CHAR_RE.test(rawBase)) {
      pushUniqueCandidate(out, seen, rawBase);
    }
  }
  return out;
}

export function getCliResourceCandidates(kind, relPath = '', options = {}) {
  const out = [];
  const seen = new Set();
  const envCliRoot = resolveEnvCliRoot(options);
  const wsRoots = getWorkspaceBaseDirs(options);
  const suffix = relPath ? [relPath] : [];

  if (kind === 'schemas') {
    if (envCliRoot) {
      pushUniqueCandidate(out, seen, resolve(envCliRoot, 'schemas', ...suffix));
    }
    for (const ws of wsRoots) {
      pushUniqueCandidate(out, seen, resolve(ws, 'packages/cli/schemas', ...suffix));
      pushUniqueCandidate(out, seen, resolve(ws, 'node_modules/@gerry-engine/cli/schemas', ...suffix));
    }
    pushUniqueCandidate(out, seen, resolve(SCHEMAS_DIR, ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../cli/schemas', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../packages/cli/schemas', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../../packages/cli/schemas', ...suffix));
    return out;
  }

  if (kind === 'cooker') {
    if (envCliRoot) {
      pushUniqueCandidate(out, seen, resolve(envCliRoot, 'cooker', ...suffix));
      pushUniqueCandidate(out, seen, resolve(envCliRoot, 'tools/asset-cooker', ...suffix));
    }
    for (const ws of wsRoots) {
      pushUniqueCandidate(out, seen, resolve(ws, 'tools/asset-cooker', ...suffix));
      pushUniqueCandidate(out, seen, resolve(ws, 'packages/cli/cooker', ...suffix));
      pushUniqueCandidate(out, seen, resolve(ws, 'node_modules/@gerry-engine/cli/cooker', ...suffix));
    }
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../../tools/asset-cooker', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../cooker', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../cli/cooker', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../packages/cli/cooker', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../../packages/cli/cooker', ...suffix));
    return out;
  }

  if (kind === 'release-manifest') {
    if (envCliRoot) {
      pushUniqueCandidate(out, seen, resolve(envCliRoot, 'release-manifest.json'));
    }
    for (const ws of wsRoots) {
      pushUniqueCandidate(out, seen, resolve(ws, 'packages/cli/release-manifest.json'));
      pushUniqueCandidate(out, seen, resolve(ws, 'node_modules/@gerry-engine/cli/release-manifest.json'));
    }
    pushUniqueCandidate(out, seen, resolve(__dirname, '../release-manifest.json'));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../cli/release-manifest.json'));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../packages/cli/release-manifest.json'));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../../packages/cli/release-manifest.json'));
    return out;
  }

  if (kind === 'docs-agent') {
    for (const ws of wsRoots) {
      pushUniqueCandidate(out, seen, resolve(ws, 'docs/agent', ...suffix));
      pushUniqueCandidate(out, seen, resolve(ws, 'node_modules/@gerry-engine/cli/docs/agent', ...suffix));
    }
    if (envCliRoot) {
      pushUniqueCandidate(out, seen, resolve(envCliRoot, 'docs/agent', ...suffix));
    }
    pushUniqueCandidate(out, seen, resolve(__dirname, '../docs/agent', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../docs/agent', ...suffix));
    pushUniqueCandidate(out, seen, resolve(__dirname, '../../../docs/agent', ...suffix));
    return out;
  }

  return out;
}

const VALID_AUDIO_BUSES = new Set([
  'dialogue',
  'critical',
  'combat',
  'music',
  'ambience',
  'master',
]);

const VALID_COLLISION_MODES = new Set(['solid', 'visual-only', 'none']);

const schemaCache = new Map();

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function resolveCanonicalPath(targetPath) {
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

export function isPathWithinRoot(candidatePath, rootDir) {
  const canonicalRoot = resolveCanonicalPath(rootDir);
  const canonicalCandidate = resolveCanonicalPath(candidatePath);
  const normRoot = normalizeCompare(canonicalRoot);
  const normCandidate = normalizeCompare(canonicalCandidate);
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate === normRoot || normCandidate.startsWith(prefix);
}

/**
 * Loads and caches a JSON Schema bundled in `packages/cli/schemas/`.
 */
export function loadSchema(schemaName, options = {}) {
  const key = String(schemaName);
  const fileName = key.endsWith('.json') ? key : `${key}.schema.json`;
  const candidates = getCliResourceCandidates('schemas', fileName, options);
  const schemaPath = candidates.find((p) => existsSync(p) && statSync(p).isFile());
  if (!schemaPath) {
    throw new Error(`Bundled JSON schema not found: '${candidates[0] ?? resolve(SCHEMAS_DIR, fileName)}'.`);
  }
  const cacheKey = `${schemaPath}::${key}`;
  if (schemaCache.has(cacheKey)) {
    return schemaCache.get(cacheKey);
  }
  const parsed = JSON.parse(readFileSync(schemaPath, 'utf8'));
  schemaCache.set(cacheKey, parsed);
  return parsed;
}

function jsonTypeOf(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  return typeof val;
}

function matchesSchemaType(val, expected) {
  if (expected === 'integer') {
    return typeof val === 'number' && Number.isInteger(val);
  }
  if (expected === 'number') {
    return typeof val === 'number' && Number.isFinite(val);
  }
  if (expected === 'object') {
    return isPlainObject(val);
  }
  if (expected === 'array') {
    return Array.isArray(val);
  }
  if (expected === 'null') {
    return val === null;
  }
  return typeof val === expected;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function resolveRef(ref, rootSchema) {
  if (typeof ref !== 'string') return null;
  if (ref === '#') return rootSchema;
  if (!ref.startsWith('#/')) return null;
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = rootSchema;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) {
      return null;
    }
    cur = cur[part];
  }
  return cur;
}

function escapePointerSegment(seg) {
  return String(seg).replace(/~/g, '~0').replace(/\//g, '~1');
}

function joinPointer(basePath, seg) {
  if (!basePath || basePath === '/') {
    return `/${escapePointerSegment(seg)}`;
  }
  return `${basePath}/${escapePointerSegment(seg)}`;
}

/**
 * Zero-dependency Draft 2020-12 structural JSON Schema validator supporting
 * `type`, `required`, `properties`, `additionalProperties`, `enum`, `const`,
 * `minimum`, `maximum`, `minItems`, `maxItems`, `pattern`, `items`,
 * `prefixItems`, `oneOf`, `anyOf`, `$ref`, and `$defs`.
 */
export function validateAgainstSchema(value, schema, options = {}) {
  const rootSchema = options.rootSchema ?? schema;
  const startPath = options.path ?? '/';
  const unknownPropertySeverity = options.unknownPropertySeverity ?? 'error';
  const allowMissingFieldSeverity = options.allowMissingFieldSeverity ?? null;
  const diagnostics = [];

  function runBranch(val, subSchema, ptr, outDiags, depth) {
    if (!subSchema || typeof subSchema !== 'object' || depth > 48) {
      return;
    }

    if (typeof subSchema.$ref === 'string') {
      const target = resolveRef(subSchema.$ref, rootSchema);
      if (!target) {
        outDiags.push({
          code: 'GE_SCHEMA_REF',
          severity: 'error',
          path: ptr,
          message: `Unresolved schema $ref '${subSchema.$ref}'.`,
        });
        return;
      }
      runBranch(val, target, ptr, outDiags, depth + 1);
      // Draft 2020-12 allows sibling keywords alongside $ref
      const hasSiblings = Object.keys(subSchema).some((k) => k !== '$ref');
      if (!hasSiblings) return;
    }

    if ('const' in subSchema) {
      if (!deepEqual(val, subSchema.const)) {
        outDiags.push({
          code: 'GE_SCHEMA_CONST',
          severity: 'error',
          path: ptr,
          message: `Expected constant value ${JSON.stringify(subSchema.const)}, got ${JSON.stringify(val)}.`,
        });
        return;
      }
    }

    if (Array.isArray(subSchema.enum)) {
      if (!subSchema.enum.some((candidate) => deepEqual(val, candidate))) {
        outDiags.push({
          code: 'GE_SCHEMA_ENUM',
          severity: 'error',
          path: ptr,
          message: `Value ${JSON.stringify(val)} is not one of allowed values [${subSchema.enum.map((v) => JSON.stringify(v)).join(', ')}].`,
        });
        return;
      }
    }

    if (subSchema.type !== undefined) {
      const allowedTypes = Array.isArray(subSchema.type) ? subSchema.type : [subSchema.type];
      if (!allowedTypes.some((t) => matchesSchemaType(val, t))) {
        outDiags.push({
          code: 'GE_SCHEMA_TYPE',
          severity: 'error',
          path: ptr,
          message: `Expected type ${allowedTypes.join(' | ')}, got ${jsonTypeOf(val)}.`,
        });
        return;
      }
    }

    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        outDiags.push({
          code: 'GE_SCHEMA_NUMBER',
          severity: 'error',
          path: ptr,
          message: `Expected finite number, got ${String(val)}.`,
        });
      }
      if (typeof subSchema.minimum === 'number' && val < subSchema.minimum) {
        outDiags.push({
          code: 'GE_SCHEMA_MINIMUM',
          severity: 'error',
          path: ptr,
          message: `Value ${val} is less than minimum ${subSchema.minimum}.`,
        });
      }
      if (typeof subSchema.maximum === 'number' && val > subSchema.maximum) {
        outDiags.push({
          code: 'GE_SCHEMA_MAXIMUM',
          severity: 'error',
          path: ptr,
          message: `Value ${val} exceeds maximum ${subSchema.maximum}.`,
        });
      }
    }

    if (typeof val === 'string' && typeof subSchema.pattern === 'string') {
      const re = new RegExp(subSchema.pattern);
      if (!re.test(val)) {
        outDiags.push({
          code: 'GE_SCHEMA_PATTERN',
          severity: 'error',
          path: ptr,
          message: `String '${val}' does not match pattern /${subSchema.pattern}/.`,
        });
      }
    }

    if (Array.isArray(val)) {
      if (typeof subSchema.minItems === 'number' && val.length < subSchema.minItems) {
        outDiags.push({
          code: 'GE_SCHEMA_MIN_ITEMS',
          severity: 'error',
          path: ptr,
          message: `Array has ${val.length} item(s), expected at least ${subSchema.minItems}.`,
        });
      }
      if (typeof subSchema.maxItems === 'number' && val.length > subSchema.maxItems) {
        outDiags.push({
          code: 'GE_SCHEMA_MAX_ITEMS',
          severity: 'error',
          path: ptr,
          message: `Array has ${val.length} item(s), expected at most ${subSchema.maxItems}.`,
        });
      }
      const prefixCount = Array.isArray(subSchema.prefixItems) ? subSchema.prefixItems.length : 0;
      for (let i = 0; i < prefixCount && i < val.length; i++) {
        runBranch(val[i], subSchema.prefixItems[i], joinPointer(ptr, i), outDiags, depth + 1);
      }
      if (subSchema.items !== undefined) {
        if (subSchema.items === false) {
          if (val.length > prefixCount) {
            outDiags.push({
              code: 'GE_SCHEMA_EXTRA_ITEMS',
              severity: 'error',
              path: ptr,
              message: `Tuple allows at most ${prefixCount} item(s), got ${val.length}.`,
            });
          }
        } else if (isPlainObject(subSchema.items)) {
          for (let i = prefixCount; i < val.length; i++) {
            runBranch(val[i], subSchema.items, joinPointer(ptr, i), outDiags, depth + 1);
          }
        }
      }
    }

    if (isPlainObject(val)) {
      const props = isPlainObject(subSchema.properties) ? subSchema.properties : {};
      if (Array.isArray(subSchema.required)) {
        for (const reqKey of subSchema.required) {
          if (!Object.prototype.hasOwnProperty.call(val, reqKey) || val[reqKey] === undefined) {
            const customSeverity =
              typeof allowMissingFieldSeverity === 'function'
                ? allowMissingFieldSeverity(ptr, reqKey, val)
                : null;
            const sev = customSeverity ?? 'error';
            outDiags.push({
              code: sev === 'warn' ? 'GE_SCHEMA_MISSING_OPTIONAL_V04' : 'GE_SCHEMA_REQUIRED',
              severity: sev,
              path: joinPointer(ptr, reqKey),
              message: `Missing required property '${reqKey}'.`,
            });
          }
        }
      }

      for (const [k, propVal] of Object.entries(val)) {
        if (propVal === undefined) continue;
        const propPtr = joinPointer(ptr, k);
        if (Object.prototype.hasOwnProperty.call(props, k)) {
          runBranch(propVal, props[k], propPtr, outDiags, depth + 1);
        } else if (subSchema.additionalProperties === false) {
          outDiags.push({
            code: 'GE_SCHEMA_UNKNOWN_PROPERTY',
            severity: unknownPropertySeverity,
            path: propPtr,
            message: `Unknown property '${k}' at '${ptr}'.`,
          });
        } else if (isPlainObject(subSchema.additionalProperties)) {
          runBranch(propVal, subSchema.additionalProperties, propPtr, outDiags, depth + 1);
        }
      }
    }

    if (Array.isArray(subSchema.anyOf) && subSchema.anyOf.length > 0) {
      let bestPassing = null;
      const attempts = [];
      for (const branch of subSchema.anyOf) {
        const branchDiags = [];
        runBranch(val, branch, ptr, branchDiags, depth + 1);
        const errs = branchDiags.filter((d) => d.severity === 'error');
        const warns = branchDiags.filter((d) => d.severity === 'warn');
        attempts.push({ branchDiags, errs, warns });
        if (errs.length === 0) {
          if (!bestPassing || warns.length < bestPassing.warns.length) {
            bestPassing = { branchDiags, warns };
          }
        }
      }
      if (bestPassing) {
        outDiags.push(...bestPassing.branchDiags);
      } else {
        // Choose most informative failure (avoid shallow type mismatch if an object/array branch matched type)
        attempts.sort((a, b) => {
          const aTypeMismatch = a.errs.some((e) => e.code === 'GE_SCHEMA_TYPE') ? 1 : 0;
          const bTypeMismatch = b.errs.some((e) => e.code === 'GE_SCHEMA_TYPE') ? 1 : 0;
          if (aTypeMismatch !== bTypeMismatch) return aTypeMismatch - bTypeMismatch;
          return a.errs.length - b.errs.length;
        });
        outDiags.push(...attempts[0].branchDiags);
      }
    }

    if (Array.isArray(subSchema.oneOf) && subSchema.oneOf.length > 0) {
      const passing = [];
      const attempts = [];
      for (const branch of subSchema.oneOf) {
        const branchDiags = [];
        runBranch(val, branch, ptr, branchDiags, depth + 1);
        const errs = branchDiags.filter((d) => d.severity === 'error');
        attempts.push({ branchDiags, errs });
        if (errs.length === 0) {
          passing.push(branchDiags);
        }
      }
      if (passing.length === 1) {
        outDiags.push(...passing[0]);
      } else if (passing.length > 1) {
        outDiags.push({
          code: 'GE_SCHEMA_ONEOF',
          severity: 'error',
          path: ptr,
          message: `Value matched ${passing.length} branches in oneOf (expected exactly 1).`,
        });
      } else {
        attempts.sort((a, b) => a.errs.length - b.errs.length);
        outDiags.push(...attempts[0].branchDiags);
      }
    }
  }

  runBranch(value, schema, startPath, diagnostics, 0);
  return {
    ok: !diagnostics.some((d) => d.severity === 'error'),
    diagnostics,
  };
}

/**
 * Passively extracts shape identifiers declared inside a JS/TS/JSON asset manifest file
 * without executing any project JavaScript/TypeScript code.
 */
export function loadManifestShapeNamesPassive(manifestPath, rootDir) {
  if (typeof manifestPath !== 'string' || manifestPath.trim().length === 0) {
    throw new Error('Invalid --manifest path.');
  }
  if (CONTROL_CHAR_RE.test(manifestPath)) {
    throw new Error('Refusing --manifest path containing control characters.');
  }
  const absPath = resolve(rootDir ?? process.cwd(), manifestPath);
  if (rootDir && !isPathWithinRoot(absPath, rootDir)) {
    throw new Error(
      `Refusing --manifest escaping --root boundary (${resolveCanonicalPath(rootDir)}): ${manifestPath}`,
    );
  }
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    throw new Error(`--manifest file not found: '${absPath}'.`);
  }

  const text = readFileSync(absPath, 'utf8');
  const names = new Set();

  if (/\.json$/i.test(absPath)) {
    const parsed = JSON.parse(text);
    assertNoPrototypePollution(parsed, manifestPath);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && item.length > 0) names.add(item);
      }
      return names;
    }
    if (isPlainObject(parsed)) {
      const shapesObj = isPlainObject(parsed.shapes)
        ? parsed.shapes
        : isPlainObject(parsed.assets?.shapes)
          ? parsed.assets.shapes
          : parsed;
      for (const k of Object.keys(shapesObj)) {
        if (k) names.add(k);
      }
    }
    return names;
  }

  // Passive brace-matched extraction of `shapes: { ... }` from `.ts`/`.js`/`.mjs`
  const match = /\bshapes\s*:\s*\{/.exec(text);
  if (!match) {
    return names;
  }
  const openIdx = text.indexOf('{', match.index);
  let depth = 1;
  let i = openIdx + 1;
  let topLevelChunk = '';
  let stringQuote = null;

  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (stringQuote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === stringQuote) {
        stringQuote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      stringQuote = ch;
      if (depth === 1) topLevelChunk += ' ';
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '{') {
      depth++;
      i++;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0) break;
      i++;
      continue;
    }
    if (depth === 1) {
      topLevelChunk += ch;
    }
    i++;
  }

  const keyRe = /(?:^|[,{\s])(?:"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)'|([A-Za-z_$][A-Za-z0-9_$-]*))\s*:/g;
  let km;
  while ((km = keyRe.exec(topLevelChunk)) !== null) {
    const key = km[1] ?? km[2] ?? km[3];
    if (key) names.add(key);
  }
  return names;
}

function isFiniteVec3(arr) {
  return (
    Array.isArray(arr) &&
    arr.length === 3 &&
    typeof arr[0] === 'number' &&
    Number.isFinite(arr[0]) &&
    typeof arr[1] === 'number' &&
    Number.isFinite(arr[1]) &&
    typeof arr[2] === 'number' &&
    Number.isFinite(arr[2])
  );
}

/**
 * Validates a `gerry.scene/1` manifest using:
 *   1. Structural Draft 2020-12 schema check against `gerry-scene.v1.schema.json`.
 *   2. Semantic & cross-reference checks (`--root` confinement, DAG hierarchy, assets,
 *      `prefab`, `shape`, numeric `meshId`/`cohortBucket`, inline `emitter`/`audio`,
 *      `lights`, `decals`, `nav`, `ai`, `cameras`, orphan asset detection).
 *   3. v0.4.0 backwards-compatible severities unless `options.strict` is true.
 */
export function validateSceneDocument(scene, options = {}) {
  if (scene !== null && typeof scene === 'object') {
    assertNoPrototypePollution(scene, options.scenePath ?? '/');
  }
  const strict = Boolean(options.strict);
  const diagnostics = [];

  const pushDiag = (severity, code, path, message, hint) => {
    diagnostics.push({
      code,
      severity,
      path: path || '/',
      message,
      ...(hint ? { hint } : {}),
    });
  };

  if (!isPlainObject(scene)) {
    pushDiag('error', 'GE_SCENE_ROOT_TYPE', '/', 'Invalid scene manifest: expected JSON object.');
    return finalizeValidation(scene, 3, strict, resolveCanonicalPath(options.rootDir ?? process.cwd()), diagnostics, {});
  }

  if (scene.schema !== 'gerry.scene/1') {
    pushDiag(
      'error',
      'GE_SCENE_SCHEMA',
      '/schema',
      `Unsupported scene schema '${String(scene.schema)}'. Expected 'gerry.scene/1'.`,
    );
  }

  let effectiveDim = 3;
  if (scene.dim === undefined) {
    pushDiag(
      'warn',
      'GE_SCENE_DIM_OMITTED',
      '/dim',
      "Scene omits optional 'dim'; defaulting to 3.",
      'Add `"dim": 3` (or `2`) explicitly for strict v0.6.1 compliance.',
    );
  } else if (scene.dim !== 2 && scene.dim !== 3) {
    pushDiag(
      'error',
      'GE_SCENE_DIM_INVALID',
      '/dim',
      `Invalid scene 'dim' (${String(scene.dim)}). Expected 2 or 3.`,
    );
  } else {
    effectiveDim = scene.dim;
  }

  const rootDir = resolveCanonicalPath(options.rootDir ?? process.cwd());
  const sceneDir = resolveCanonicalPath(options.sceneDir ?? rootDir);

  const existsFn = options.checkFileExists;
  const readBytesFn = options.readFileBytes;

  // 1. Structural Draft 2020-12 JSON Schema validation
  try {
    const sceneSchema = loadSchema('gerry-scene.v1.schema.json', {
      rootDir,
      cwd: options.cwd,
      env: options.env,
    });
    const structRes = validateAgainstSchema(scene, sceneSchema, {
      unknownPropertySeverity: 'warn',
      allowMissingFieldSeverity: (ptr, reqKey, obj) => {
        if (
          reqKey === 'meshUrl' &&
          /^\/assets\/vatArchetypes(\/|$)/.test(ptr) &&
          typeof obj.vatJsonUrl === 'string' &&
          obj.vatJsonUrl.length > 0
        ) {
          return 'warn';
        }
        if (
          reqKey === 'meshId' &&
          /^\/assets\/heroArchetypes(\/|$)/.test(ptr) &&
          typeof obj.url === 'string' &&
          obj.url.length > 0
        ) {
          return 'warn';
        }
        return 'error';
      },
    });
    for (const d of structRes.diagnostics) {
      // Avoid duplicate noise for dim/schema already checked above
      if (d.path === '/dim' || d.path === '/schema') continue;
      // Legacy top-level flat asset keys in `assets.<id>` are allowed via additionalProperties:true,
      // and legacy `collision.groups` / `audio.emitters` / entity keys may warn on extra keys cleanly.
      diagnostics.push(d);
    }
  } catch (err) {
    pushDiag(
      'warn',
      'GE_SCHEMA_LOAD',
      '/',
      `Skipped structural JSON schema pass: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const gcolFiles = new Set();
  const vatFiles = new Set();
  const assetRegistry = new Map();
  const shapeKeys = new Set();
  const soundKeys = new Set();
  const referencedAssets = new Set();
  const referencedShapes = new Set();
  const referencedSounds = new Set();
  const referencedHeroKeys = new Set();
  const referencedVatKeys = new Set();

  if (options.manifestShapes) {
    for (const s of options.manifestShapes) {
      if (typeof s === 'string' && s.length > 0) shapeKeys.add(s);
    }
  }

  const resolveRefPath = (label, rawRef, baseDir, diagPath) => {
    if (typeof rawRef !== 'string' || rawRef.trim().length === 0) {
      pushDiag('error', 'GE_REF_EMPTY', diagPath, `${label} path must be a non-empty string.`);
      return null;
    }
    if (CONTROL_CHAR_RE.test(rawRef)) {
      pushDiag(
        'error',
        'GE_REF_CONTROL_CHAR',
        diagPath,
        `Refusing ${label} containing NUL or ASCII control characters.`,
      );
      return null;
    }
    const withoutFragment = rawRef.trim().split(/[?#]/)[0].trim();
    if (withoutFragment.length === 0) {
      pushDiag('error', 'GE_REF_EMPTY', diagPath, `${label} path must be a non-empty string.`);
      return null;
    }
    if (withoutFragment.startsWith('-')) {
      pushDiag(
        'error',
        'GE_REF_FLAG_INJECTION',
        diagPath,
        `Refusing ${label} starting with '-' (potential flag injection): ${withoutFragment}`,
      );
      return null;
    }
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\\\\)/.test(withoutFragment)) {
      pushDiag(
        'error',
        'GE_REF_NON_LOCAL',
        diagPath,
        `Refusing non-local or drive-prefixed ${label} path '${withoutFragment}'.`,
      );
      return null;
    }
    const absPath = withoutFragment.startsWith('/')
      ? resolve(rootDir, withoutFragment.replace(/^\/+/, ''))
      : resolve(baseDir, withoutFragment);

    if (!isPathWithinRoot(absPath, rootDir)) {
      pushDiag(
        'error',
        'GE_ROOT_TRAVERSAL',
        diagPath,
        `Refusing ${label} escaping --root boundary (${rootDir}): ${withoutFragment}`,
      );
      return null;
    }

    if (typeof existsFn === 'function') {
      if (!existsFn(absPath, withoutFragment)) {
        pushDiag('error', 'GE_MISSING_FILE', diagPath, `Missing ${label} file '${absPath}'.`);
        return null;
      }
      return resolveCanonicalPath(absPath);
    }

    if (!existsSync(absPath)) {
      pushDiag('error', 'GE_MISSING_FILE', diagPath, `Missing ${label} file '${absPath}'.`);
      return null;
    }
    if (!statSync(absPath).isFile()) {
      pushDiag('error', 'GE_NOT_A_FILE', diagPath, `${label} must be a regular file: '${absPath}'.`);
      return null;
    }
    return resolveCanonicalPath(absPath);
  };

  const verifyVatTree = (vatAbs, diagPath) => {
    let vatText;
    try {
      vatText =
        typeof readBytesFn === 'function'
          ? Buffer.from(readBytesFn(vatAbs)).toString('utf8')
          : readFileSync(vatAbs, 'utf8');
    } catch (err) {
      pushDiag(
        'error',
        'GE_VAT_READ',
        diagPath,
        `Failed to read VAT manifest '${vatAbs}': ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    let vat;
    try {
      vat = JSON.parse(vatText);
      assertNoPrototypePollution(vat, vatAbs);
    } catch (err) {
      pushDiag(
        'error',
        'GE_VAT_JSON',
        diagPath,
        `Invalid JSON in VAT manifest '${vatAbs}': ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (!isPlainObject(vat)) {
      pushDiag('error', 'GE_VAT_TYPE', diagPath, `Invalid VAT manifest '${vatAbs}': expected JSON object.`);
      return;
    }
    if (vat.schema !== undefined && vat.schema !== 'gerry.vat/1') {
      pushDiag(
        'error',
        'GE_VAT_SCHEMA',
        diagPath,
        `Unsupported VAT schema '${String(vat.schema)}' in '${vatAbs}'. Expected 'gerry.vat/1'.`,
      );
      return;
    }
    const vatDir = dirname(vatAbs);
    if (vat.mesh?.file) {
      resolveRefPath('VAT mesh', vat.mesh.file, vatDir, diagPath);
    }
    if (vat.textures?.position?.file) {
      resolveRefPath('VAT position texture', vat.textures.position.file, vatDir, diagPath);
    }
    if (vat.textures?.normal?.file) {
      resolveRefPath('VAT normal texture', vat.textures.normal.file, vatDir, diagPath);
    }
  };

  const validateMaterialMaps = (labelPrefix, mat, diagPath) => {
    if (!isPlainObject(mat)) return [];
    const out = [];
    for (const mapField of ['albedoMapUrl', 'normalMapUrl', 'ormMapUrl', 'emissiveMapUrl']) {
      if (mat[mapField] !== undefined) {
        const resolved = resolveRefPath(
          `${labelPrefix}.${mapField}`,
          mat[mapField],
          sceneDir,
          `${diagPath}/${mapField}`,
        );
        if (resolved) out.push(resolved);
      }
    }
    return out;
  };

  // Track numeric ID collisions separately per table:
  // - Cohort / VAT GPU meshId table (assets.shapes + assets.vatArchetypes share meshId geometry registry)
  // - Hero skeletal meshId table (assets.heroArchetypes)
  // - Shape cohortBucket table (GAME_MAX_COHORTS)
  const cohortMeshIdOwners = new Map();
  const heroMeshIdOwners = new Map();
  const shapeCohortBuckets = new Map();

  // 2. Validate `assets`
  if (scene.assets !== undefined) {
    if (!isPlainObject(scene.assets)) {
      pushDiag(
        'error',
        'GE_SCENE_ASSETS_TYPE',
        '/assets',
        "Scene 'assets' must be a plain object mapping asset IDs to specs.",
      );
    } else {
      for (const [assetId, rawSpec] of Object.entries(scene.assets)) {
        if (!assetId) {
          pushDiag('error', 'GE_SCENE_EMPTY_ASSET_ID', '/assets', 'Scene assets cannot contain empty asset IDs.');
          continue;
        }
        if (assetId === 'shapes') {
          if (!isPlainObject(rawSpec)) {
            pushDiag('error', 'GE_SCENE_SHAPES_TYPE', '/assets/shapes', "Scene 'assets.shapes' must be a plain object.");
            continue;
          }
          for (const [shapeKey, shapeSpec] of Object.entries(rawSpec)) {
            const shapePath = `/assets/shapes/${escapePointerSegment(shapeKey)}`;
            if (!isPlainObject(shapeSpec)) {
              pushDiag('error', 'GE_SCENE_SHAPE_TYPE', shapePath, `Scene 'assets.shapes.${shapeKey}' must be an object.`);
              continue;
            }
            shapeKeys.add(shapeKey);
            const resolved = [];
            if (shapeSpec.mesh !== undefined) {
              const p = resolveRefPath(`assets.shapes.${shapeKey}.mesh`, shapeSpec.mesh, sceneDir, `${shapePath}/mesh`);
              if (p) resolved.push(p);
            }
            if (shapeSpec.meshUrl !== undefined) {
              const p = resolveRefPath(`assets.shapes.${shapeKey}.meshUrl`, shapeSpec.meshUrl, sceneDir, `${shapePath}/meshUrl`);
              if (p) resolved.push(p);
            }
            if (shapeSpec.gcol !== undefined) {
              const p = resolveRefPath(`assets.shapes.${shapeKey}.gcol`, shapeSpec.gcol, sceneDir, `${shapePath}/gcol`);
              if (p) {
                resolved.push(p);
                if (p.toLowerCase().endsWith('.gcol')) gcolFiles.add(p);
              }
            }
            resolved.push(
              ...validateMaterialMaps(`assets.shapes.${shapeKey}.material`, shapeSpec.material, `${shapePath}/material`),
            );
            if (typeof shapeSpec.meshId === 'number' && Number.isFinite(shapeSpec.meshId)) {
              if (cohortMeshIdOwners.has(shapeSpec.meshId)) {
                pushDiag(
                  'error',
                  'GE_SCENE_DUPLICATE_MESH_ID',
                  `${shapePath}/meshId`,
                  `Numeric meshId ${shapeSpec.meshId} collides with '${cohortMeshIdOwners.get(shapeSpec.meshId)}'.`,
                );
              } else {
                cohortMeshIdOwners.set(shapeSpec.meshId, `assets.shapes.${shapeKey}`);
              }
            }
            if (typeof shapeSpec.cohortBucket === 'number' && Number.isFinite(shapeSpec.cohortBucket)) {
              if (!Number.isInteger(shapeSpec.cohortBucket) || shapeSpec.cohortBucket < 0 || shapeSpec.cohortBucket >= 256) {
                pushDiag(
                  'error',
                  'GE_SCENE_COHORT_BUCKET_RANGE',
                  `${shapePath}/cohortBucket`,
                  `Shape '${shapeKey}' cohortBucket ${shapeSpec.cohortBucket} must be an integer in 0..255.`,
                );
              } else if (shapeCohortBuckets.has(shapeSpec.cohortBucket)) {
                pushDiag(
                  'error',
                  'GE_SCENE_COHORT_BUCKET_COLLISION',
                  `${shapePath}/cohortBucket`,
                  `Numeric cohortBucket ${shapeSpec.cohortBucket} on shape '${shapeKey}' collides with shape '${shapeCohortBuckets.get(shapeSpec.cohortBucket)}'.`,
                );
              } else {
                shapeCohortBuckets.set(shapeSpec.cohortBucket, shapeKey);
              }
            }
            assetRegistry.set(shapeKey, { kind: 'shape', key: shapeKey, spec: shapeSpec, resolvedPaths: resolved });
          }
          continue;
        }

        if (assetId === 'vatArchetypes') {
          const entries = Array.isArray(rawSpec)
            ? rawSpec.map((item, idx) => [String(idx), item])
            : isPlainObject(rawSpec)
              ? Object.entries(rawSpec)
              : null;
          if (!entries) {
            pushDiag('error', 'GE_SCENE_VAT_TYPE', '/assets/vatArchetypes', "Scene 'assets.vatArchetypes' must be an array or object.");
            continue;
          }
          for (const [vatKey, vatSpec] of entries) {
            const vatPathPtr = `/assets/vatArchetypes/${escapePointerSegment(vatKey)}`;
            if (!isPlainObject(vatSpec)) {
              pushDiag('error', 'GE_SCENE_VAT_ENTRY_TYPE', vatPathPtr, `Scene 'assets.vatArchetypes.${vatKey}' must be an object.`);
              continue;
            }
            const resolved = [];
            if (vatSpec.meshUrl !== undefined) {
              const p = resolveRefPath(`assets.vatArchetypes.${vatKey}.meshUrl`, vatSpec.meshUrl, sceneDir, `${vatPathPtr}/meshUrl`);
              if (p) resolved.push(p);
            }
            if (vatSpec.vatJsonUrl !== undefined) {
              const vatAbs = resolveRefPath(`assets.vatArchetypes.${vatKey}.vatJsonUrl`, vatSpec.vatJsonUrl, sceneDir, `${vatPathPtr}/vatJsonUrl`);
              if (vatAbs) {
                verifyVatTree(vatAbs, `${vatPathPtr}/vatJsonUrl`);
                vatFiles.add(vatAbs);
                resolved.push(vatAbs);
              }
            }
            for (const texField of ['posKtx2Url', 'nrmKtx2Url', 'albedoUrl', 'normalUrl', 'ormUrl', 'emissiveUrl']) {
              if (vatSpec[texField] !== undefined) {
                const p = resolveRefPath(`assets.vatArchetypes.${vatKey}.${texField}`, vatSpec[texField], sceneDir, `${vatPathPtr}/${texField}`);
                if (p) resolved.push(p);
              }
            }
            resolved.push(
              ...validateMaterialMaps(`assets.vatArchetypes.${vatKey}.material`, vatSpec.material, `${vatPathPtr}/material`),
            );
            if (typeof vatSpec.meshId === 'number' && Number.isFinite(vatSpec.meshId)) {
              const linkedOwner =
                typeof vatSpec.shape === 'string' && cohortMeshIdOwners.get(vatSpec.meshId) === `assets.shapes.${vatSpec.shape}`;
              if (cohortMeshIdOwners.has(vatSpec.meshId) && !linkedOwner) {
                pushDiag(
                  'error',
                  'GE_SCENE_DUPLICATE_MESH_ID',
                  `${vatPathPtr}/meshId`,
                  `Numeric meshId ${vatSpec.meshId} on vatArchetypes.${vatKey} collides with '${cohortMeshIdOwners.get(vatSpec.meshId)}'.`,
                );
              } else if (!cohortMeshIdOwners.has(vatSpec.meshId)) {
                cohortMeshIdOwners.set(vatSpec.meshId, `assets.vatArchetypes.${vatKey}`);
              }
            }
            const registryKey = Array.isArray(rawSpec) ? `vat[${vatKey}]` : vatKey;
            assetRegistry.set(registryKey, { kind: 'vatArchetype', key: registryKey, spec: vatSpec, resolvedPaths: resolved });
            if (typeof vatSpec.shape === 'string' && vatSpec.shape) {
              shapeKeys.add(vatSpec.shape);
              if (!assetRegistry.has(vatSpec.shape)) {
                assetRegistry.set(vatSpec.shape, { kind: 'vatArchetype', key: registryKey, spec: vatSpec, resolvedPaths: resolved });
              }
            }
          }
          continue;
        }

        if (assetId === 'heroArchetypes') {
          const entries = Array.isArray(rawSpec)
            ? rawSpec.map((item, idx) => [String(idx), item])
            : isPlainObject(rawSpec)
              ? Object.entries(rawSpec)
              : null;
          if (!entries) {
            pushDiag('error', 'GE_SCENE_HERO_TYPE', '/assets/heroArchetypes', "Scene 'assets.heroArchetypes' must be an array or object.");
            continue;
          }
          for (const [heroKey, heroSpec] of entries) {
            const heroPtr = `/assets/heroArchetypes/${escapePointerSegment(heroKey)}`;
            if (!isPlainObject(heroSpec) || typeof heroSpec.url !== 'string') {
              pushDiag('error', 'GE_SCENE_HERO_URL', heroPtr, `Scene 'assets.heroArchetypes.${heroKey}' must specify a valid 'url'.`);
              continue;
            }
            const abs = resolveRefPath(`assets.heroArchetypes.${heroKey}.url`, heroSpec.url, sceneDir, `${heroPtr}/url`);
            if (typeof heroSpec.meshId === 'number' && Number.isFinite(heroSpec.meshId)) {
              if (heroMeshIdOwners.has(heroSpec.meshId)) {
                pushDiag(
                  'error',
                  'GE_SCENE_DUPLICATE_MESH_ID',
                  `${heroPtr}/meshId`,
                  `Hero meshId ${heroSpec.meshId} on '${heroKey}' collides with hero '${heroMeshIdOwners.get(heroSpec.meshId)}'.`,
                );
              } else {
                heroMeshIdOwners.set(heroSpec.meshId, heroKey);
              }
            }
            const registryKey = Array.isArray(rawSpec) ? `hero[${heroKey}]` : heroKey;
            assetRegistry.set(registryKey, { kind: 'heroArchetype', key: registryKey, spec: heroSpec, resolvedPaths: abs ? [abs] : [] });
          }
          continue;
        }

        if (assetId === 'sounds') {
          if (!isPlainObject(rawSpec)) {
            pushDiag('error', 'GE_SCENE_SOUNDS_TYPE', '/assets/sounds', "Scene 'assets.sounds' must be a plain object.");
            continue;
          }
          for (const [soundKey, soundSpec] of Object.entries(rawSpec)) {
            const sndPtr = `/assets/sounds/${escapePointerSegment(soundKey)}`;
            const url =
              typeof soundSpec === 'string'
                ? soundSpec
                : isPlainObject(soundSpec)
                  ? soundSpec.url ?? soundSpec.file ?? soundSpec.path
                  : undefined;
            if (typeof url !== 'string') {
              pushDiag('error', 'GE_SCENE_SOUND_URL', sndPtr, `Scene 'assets.sounds.${soundKey}' must be a path string or { url }.`);
              continue;
            }
            const abs = resolveRefPath(`assets.sounds.${soundKey}`, url, sceneDir, sndPtr);
            soundKeys.add(soundKey);
            assetRegistry.set(soundKey, { kind: 'sound', key: soundKey, spec: soundSpec, resolvedPaths: abs ? [abs] : [] });
          }
          continue;
        }

        // Legacy flat v0.4 asset entry
        const assetPtr = `/assets/${escapePointerSegment(assetId)}`;
        const refPaths = extractFlatAssetRefPaths(assetId, rawSpec, assetPtr, pushDiag);
        const resolvedPaths = [];
        for (const { field, value } of refPaths) {
          const abs = resolveRefPath(`asset '${assetId}.${field}'`, value, sceneDir, `${assetPtr}/${field}`);
          if (abs) {
            resolvedPaths.push(abs);
            if (abs.toLowerCase().endsWith('.gcol')) {
              gcolFiles.add(abs);
            }
            if (abs.toLowerCase().endsWith('.vat.json')) {
              verifyVatTree(abs, `${assetPtr}/${field}`);
              vatFiles.add(abs);
            }
          }
        }
        assetRegistry.set(assetId, { kind: 'flat', key: assetId, spec: rawSpec, resolvedPaths });
      }
    }
  }

  // 2b. Validate optional environment, staticChunks, and decals atlas references
  if (isPlainObject(scene.environment)) {
    if (scene.environment.iblUrl !== undefined) {
      resolveRefPath('environment.iblUrl', scene.environment.iblUrl, sceneDir, '/environment/iblUrl');
    }
    if (
      isPlainObject(scene.environment.post) &&
      isPlainObject(scene.environment.post.grade) &&
      scene.environment.post.grade.lutUrl !== undefined
    ) {
      resolveRefPath(
        'environment.post.grade.lutUrl',
        scene.environment.post.grade.lutUrl,
        sceneDir,
        '/environment/post/grade/lutUrl',
      );
    }
  }
  if (Array.isArray(scene.staticChunks)) {
    for (let i = 0; i < scene.staticChunks.length; i++) {
      const ch = scene.staticChunks[i];
      const chPtr = `/staticChunks/${i}`;
      if (!isPlainObject(ch)) {
        pushDiag('error', 'GE_STATIC_CHUNK_TYPE', chPtr, `staticChunks[${i}] must be an object.`);
        continue;
      }
      if (ch.url !== undefined) {
        resolveRefPath(`staticChunks[${i}].url`, ch.url, sceneDir, `${chPtr}/url`);
      }
      if (Array.isArray(ch.lodUrls)) {
        for (let l = 0; l < ch.lodUrls.length; l++) {
          resolveRefPath(`staticChunks[${i}].lodUrls[${l}]`, ch.lodUrls[l], sceneDir, `${chPtr}/lodUrls/${l}`);
        }
      }
      if (ch.collision !== undefined && !VALID_COLLISION_MODES.has(ch.collision)) {
        pushDiag('error', 'GE_COLLISION_MODE', `${chPtr}/collision`, `Invalid staticChunks[${i}].collision mode '${String(ch.collision)}'.`);
      }
    }
  }
  if (isPlainObject(scene.decals) && isPlainObject(scene.decals.atlas)) {
    for (const field of ['albedoUrl', 'normalUrl', 'ormUrl']) {
      if (scene.decals.atlas[field] !== undefined) {
        resolveRefPath(`decals.atlas.${field}`, scene.decals.atlas[field], sceneDir, `/decals/atlas/${field}`);
      }
    }
  }

  // 3. Collect prefabs
  const prefabMap = new Map();
  if (scene.prefabs !== undefined) {
    if (!isPlainObject(scene.prefabs)) {
      pushDiag('error', 'GE_SCENE_PREFABS_TYPE', '/prefabs', "Scene 'prefabs' must be a plain object.");
    } else {
      for (const [prefabKey, prefabSpec] of Object.entries(scene.prefabs)) {
        const pPtr = `/prefabs/${escapePointerSegment(prefabKey)}`;
        if (!isPlainObject(prefabSpec)) {
          pushDiag('error', 'GE_SCENE_PREFAB_TYPE', pPtr, `Prefab '${prefabKey}' must be an object.`);
          continue;
        }
        prefabMap.set(prefabKey, prefabSpec);
        if (typeof prefabSpec.shape === 'string' && prefabSpec.shape.length > 0) {
          referencedShapes.add(prefabSpec.shape);
          referencedAssets.add(prefabSpec.shape);
          if (!shapeKeys.has(prefabSpec.shape)) {
            pushDiag(
              'warn',
              'GE_SCENE_UNRESOLVED_SHAPE',
              `${pPtr}/shape`,
              `Prefab '${prefabKey}' references unresolved external shape '${prefabSpec.shape}'.`,
              'Define it under assets.shapes or pass --manifest <path>.',
            );
          }
        }
        validateInlineOrRefAudio(prefabSpec, pPtr, 'prefab', prefabKey, {
          soundKeys,
          assetRegistry,
          audioEmitterIds: new Set(),
          referencedSounds,
          referencedAssets,
          pushDiag,
          resolveRefPath,
          sceneDir,
        });
      }
    }
  }

  // 4. Collect entity IDs & validate entity parent hierarchy (existence, cycles, topological order)
  const entities = scene.entities ?? [];
  const entityIndexById = new Map();
  const parentById = new Map();
  if (scene.entities !== undefined && !Array.isArray(scene.entities)) {
    pushDiag('error', 'GE_SCENE_ENTITIES_TYPE', '/entities', "Scene 'entities' must be an array.");
  } else {
    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      const entPtr = `/entities/${i}`;
      if (!isPlainObject(ent)) {
        pushDiag('error', 'GE_SCENE_ENTITY_TYPE', entPtr, `Entity at index ${i} must be an object.`);
        continue;
      }
      const id = typeof ent.id === 'string' && ent.id.length > 0 ? ent.id : null;
      if (!id) {
        pushDiag('error', 'GE_SCENE_ENTITY_ID', `${entPtr}/id`, `Entity at index ${i} is missing non-empty string 'id'.`);
        continue;
      }
      if (entityIndexById.has(id)) {
        pushDiag('error', 'GE_SCENE_DUPLICATE_ENTITY_ID', `${entPtr}/id`, `Duplicate entity id '${id}' at index ${i}.`);
        continue;
      }
      entityIndexById.set(id, i);
      if (ent.parent !== undefined && ent.parent !== null) {
        if (typeof ent.parent !== 'string' || ent.parent.length === 0) {
          pushDiag('error', 'GE_SCENE_PARENT_TYPE', `${entPtr}/parent`, `Entity '${id}' has invalid 'parent' reference.`);
        } else {
          parentById.set(id, ent.parent);
        }
      }
    }

    for (const [id, parentId] of parentById.entries()) {
      const idx = entityIndexById.get(id);
      if (!entityIndexById.has(parentId)) {
        pushDiag('error', 'GE_SCENE_MISSING_PARENT', `/entities/${idx}/parent`, `Entity '${id}' references missing parent '${parentId}'.`);
      }
    }

    const visitState = new Map();
    for (const id of entityIndexById.keys()) {
      if (visitState.get(id) === 2) continue;
      const chain = [];
      let cur = id;
      while (cur !== undefined) {
        const state = visitState.get(cur);
        if (state === 2) break;
        if (state === 1) {
          const cycleStart = chain.indexOf(cur);
          const cyclePath = [...chain.slice(Math.max(0, cycleStart)), cur].join(' -> ');
          pushDiag(
            'error',
            'GE_SCENE_PARENT_CYCLE',
            `/entities/${entityIndexById.get(id)}/parent`,
            `Entity parent cycle detected: ${cyclePath}.`,
          );
          break;
        }
        visitState.set(cur, 1);
        chain.push(cur);
        cur = parentById.get(cur);
      }
      for (const visitedId of chain) {
        visitState.set(visitedId, 2);
      }
    }

    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      if (!isPlainObject(ent) || typeof ent.id !== 'string') continue;
      const parentId = parentById.get(ent.id);
      if (parentId !== undefined) {
        const parentIdx = entityIndexById.get(parentId);
        if (parentIdx !== undefined && parentIdx > i) {
          pushDiag(
            'error',
            'GE_SCENE_ENTITY_ORDER',
            `/entities/${i}/parent`,
            `Entities must be topologically ordered (parent before child): '${ent.id}' (index ${i}) appears before parent '${parentId}' (index ${parentIdx}).`,
          );
        }
      }
    }
  }

  // 5. Validate `collision` and `collision.groups`
  const collisionGroups = new Set();
  if (scene.collision !== undefined) {
    if (!isPlainObject(scene.collision)) {
      pushDiag('error', 'GE_SCENE_COLLISION_TYPE', '/collision', "Scene 'collision' must be an object.");
    } else {
      const gcolRef =
        scene.collision.gcol ??
        scene.collision.gcolUrl ??
        scene.collision.url ??
        scene.collision.path ??
        scene.collision.file ??
        scene.gcol;
      if (gcolRef !== undefined) {
        if (typeof gcolRef !== 'string' || gcolRef.trim().length === 0) {
          pushDiag('error', 'GE_SCENE_GCOL_REF', '/collision/gcol', "Scene 'collision' must specify a '.gcol' path or asset reference.");
        } else if (assetRegistry.has(gcolRef)) {
          referencedAssets.add(gcolRef);
          const asset = assetRegistry.get(gcolRef);
          if (!asset.resolvedPaths.some((p) => p.toLowerCase().endsWith('.gcol'))) {
            pushDiag('error', 'GE_SCENE_GCOL_EXT', '/collision/gcol', `Collision asset '${gcolRef}' does not reference a '.gcol' file.`);
          }
        } else {
          const gcolAbs = resolveRefPath('collision.gcol', gcolRef, sceneDir, '/collision/gcol');
          if (gcolAbs) {
            if (!gcolAbs.toLowerCase().endsWith('.gcol')) {
              pushDiag('error', 'GE_SCENE_GCOL_EXT', '/collision/gcol', `Collision reference '${gcolRef}' must point to a '.gcol' file.`);
            } else {
              gcolFiles.add(gcolAbs);
            }
          }
        }
      } else if (scene.collision.groups === undefined) {
        pushDiag('error', 'GE_SCENE_GCOL_REF', '/collision', "Scene 'collision' must specify a '.gcol' path or asset reference.");
      }

      if (scene.collision.groups !== undefined) {
        if (Array.isArray(scene.collision.groups)) {
          for (let i = 0; i < scene.collision.groups.length; i++) {
            const item = scene.collision.groups[i];
            const gPtr = `/collision/groups/${i}`;
            const groupName = typeof item === 'string' ? item : isPlainObject(item) ? item.id ?? item.name : null;
            if (typeof groupName !== 'string' || groupName.length === 0) {
              pushDiag('error', 'GE_SCENE_COLLISION_GROUP_INVALID', gPtr, `Invalid collision.groups[${i}] entry.`);
              continue;
            }
            if (collisionGroups.has(groupName)) {
              pushDiag('error', 'GE_SCENE_DUPLICATE_COLLISION_GROUP', gPtr, `Duplicate collision group '${groupName}'.`);
              continue;
            }
            collisionGroups.add(groupName);
            if (isPlainObject(item) && item.entity !== undefined && !entityIndexById.has(item.entity)) {
              pushDiag('error', 'GE_SCENE_UNKNOWN_ENTITY', `${gPtr}/entity`, `Collision group '${groupName}' references unknown entity '${String(item.entity)}'.`);
            }
          }
        } else if (isPlainObject(scene.collision.groups)) {
          for (const [groupName, groupSpec] of Object.entries(scene.collision.groups)) {
            const gPtr = `/collision/groups/${escapePointerSegment(groupName)}`;
            if (!groupName) {
              pushDiag('error', 'GE_SCENE_COLLISION_GROUP_INVALID', gPtr, 'collision.groups cannot contain empty group names.');
              continue;
            }
            collisionGroups.add(groupName);
            if (isPlainObject(groupSpec)) {
              if (groupSpec.entity !== undefined && !entityIndexById.has(groupSpec.entity)) {
                pushDiag('error', 'GE_SCENE_UNKNOWN_ENTITY', `${gPtr}/entity`, `Collision group '${groupName}' references unknown entity '${String(groupSpec.entity)}'.`);
              }
              if (groupSpec.asset !== undefined) {
                if (!assetRegistry.has(groupSpec.asset)) {
                  pushDiag('error', 'GE_SCENE_UNKNOWN_ASSET', `${gPtr}/asset`, `Collision group '${groupName}' references unknown asset '${String(groupSpec.asset)}'.`);
                } else {
                  referencedAssets.add(groupSpec.asset);
                }
              }
            }
          }
        } else {
          pushDiag('error', 'GE_SCENE_COLLISION_GROUPS_TYPE', '/collision/groups', "Scene 'collision.groups' must be an object or array.");
        }
      }
    }
  } else if (scene.gcol !== undefined) {
    const gcolAbs = resolveRefPath('scene.gcol', scene.gcol, sceneDir, '/gcol');
    if (gcolAbs) {
      if (!gcolAbs.toLowerCase().endsWith('.gcol')) {
        pushDiag('error', 'GE_SCENE_GCOL_EXT', '/gcol', `Scene 'gcol' reference '${scene.gcol}' must point to a '.gcol' file.`);
      } else {
        gcolFiles.add(gcolAbs);
      }
    }
  }

  // 6. Validate `audio.emitters` & `audio.reverbZones`
  const audioEmitterIds = new Set();
  let audioEmitterCount = 0;
  if (scene.audio !== undefined) {
    if (!isPlainObject(scene.audio)) {
      pushDiag('error', 'GE_SCENE_AUDIO_TYPE', '/audio', "Scene 'audio' must be an object.");
    } else {
      if (
        typeof scene.audio.defaultReverbZone === 'string' &&
        isPlainObject(scene.audio.reverbZones) &&
        !Object.prototype.hasOwnProperty.call(scene.audio.reverbZones, scene.audio.defaultReverbZone)
      ) {
        pushDiag(
          'error',
          'GE_SCENE_UNKNOWN_REVERB_ZONE',
          '/audio/defaultReverbZone',
          `audio.defaultReverbZone '${scene.audio.defaultReverbZone}' is not defined in audio.reverbZones.`,
        );
      }
      if (scene.audio.emitters !== undefined) {
        const emitterEntries = Array.isArray(scene.audio.emitters)
          ? scene.audio.emitters.map((em, idx) => [em?.id ?? String(idx), em, `/audio/emitters/${idx}`])
          : isPlainObject(scene.audio.emitters)
            ? Object.entries(scene.audio.emitters).map(([k, em]) => [k, em, `/audio/emitters/${escapePointerSegment(k)}`])
            : null;
        if (!emitterEntries) {
          pushDiag('error', 'GE_SCENE_EMITTERS_TYPE', '/audio/emitters', "Scene 'audio.emitters' must be an array or object.");
        } else {
          audioEmitterCount = emitterEntries.length;
          for (const [emitterKey, em, emPtr] of emitterEntries) {
            if (!isPlainObject(em)) {
              pushDiag('error', 'GE_SCENE_EMITTER_TYPE', emPtr, `Audio emitter '${emitterKey}' must be an object.`);
              continue;
            }
            if (typeof em.id === 'string' && em.id.length > 0) {
              if (audioEmitterIds.has(em.id)) {
                pushDiag('error', 'GE_SCENE_DUPLICATE_EMITTER', `${emPtr}/id`, `Duplicate audio emitter id '${em.id}'.`);
              } else {
                audioEmitterIds.add(em.id);
              }
            } else if (!Array.isArray(scene.audio.emitters)) {
              audioEmitterIds.add(emitterKey);
            }
            const assetRef = em.asset ?? em.sound;
            if (assetRef !== undefined) {
              if (typeof assetRef !== 'string' || assetRef.length === 0) {
                pushDiag('error', 'GE_SCENE_EMITTER_REF', emPtr, `Audio emitter '${emitterKey}' has invalid asset/sound reference.`);
              } else if (!em.builtin && !assetRef.startsWith('builtin:')) {
                if (assetRegistry.has(assetRef) || soundKeys.has(assetRef)) {
                  referencedAssets.add(assetRef);
                  referencedSounds.add(assetRef);
                } else {
                  pushDiag('error', 'GE_SCENE_UNKNOWN_ASSET', emPtr, `Audio emitter '${emitterKey}' references unknown asset '${assetRef}'.`);
                }
              }
            }
            const pathRef = em.url ?? em.path ?? em.file;
            if (pathRef !== undefined) {
              resolveRefPath(`audio emitter '${emitterKey}'`, pathRef, sceneDir, emPtr);
            }
            const entityRef = em.entity ?? em.attach;
            if (entityRef !== undefined && !entityIndexById.has(entityRef)) {
              pushDiag('error', 'GE_SCENE_UNKNOWN_ENTITY', emPtr, `Audio emitter '${emitterKey}' references unknown entity '${String(entityRef)}'.`);
            }
            if (em.bus !== undefined && !VALID_AUDIO_BUSES.has(em.bus)) {
              pushDiag('error', 'GE_SCENE_AUDIO_BUS', `${emPtr}/bus`, `Audio emitter '${emitterKey}' specifies invalid bus '${String(em.bus)}'.`);
            }
          }
        }
      }
    }
  }

  // 7. Validate entities cross-references (prefab, shape, asset, vat, mesh, gcol, collisionGroup, inline emitter/audio)
  if (Array.isArray(entities)) {
    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      if (!isPlainObject(ent)) continue;
      const id = typeof ent.id === 'string' && ent.id.length > 0 ? ent.id : `#${i}`;
      const entPtr = `/entities/${i}`;

      if (ent.prefab !== undefined) {
        if (typeof ent.prefab !== 'string' || !prefabMap.has(ent.prefab)) {
          pushDiag('error', 'GE_SCENE_UNKNOWN_PREFAB', `${entPtr}/prefab`, `Entity '${id}' references unknown prefab '${String(ent.prefab)}'.`);
        }
      }

      if (ent.shape !== undefined) {
        if (typeof ent.shape !== 'string' || ent.shape.length === 0) {
          pushDiag('error', 'GE_SCENE_INVALID_SHAPE', `${entPtr}/shape`, `Entity '${id}' has invalid 'shape' reference.`);
        } else {
          referencedShapes.add(ent.shape);
          referencedAssets.add(ent.shape);
          if (!shapeKeys.has(ent.shape) && !assetRegistry.has(ent.shape)) {
            pushDiag(
              'warn',
              'GE_SCENE_UNRESOLVED_SHAPE',
              `${entPtr}/shape`,
              `Entity '${id}' references unresolved external shape '${ent.shape}'.`,
              'Define it under assets.shapes or pass --manifest <path>.',
            );
          }
        }
      }

      const assetKey = ent.asset ?? ent.assetId;
      if (assetKey !== undefined) {
        if (typeof assetKey !== 'string' || !assetRegistry.has(assetKey)) {
          pushDiag('error', 'GE_SCENE_UNKNOWN_ASSET', `${entPtr}/asset`, `Entity '${id}' references unknown asset '${String(assetKey)}'.`);
        } else {
          referencedAssets.add(assetKey);
        }
      }

      const vatRef = ent.vat ?? ent.vatUrl;
      if (vatRef !== undefined) {
        if (typeof vatRef !== 'string' || vatRef.length === 0) {
          pushDiag('error', 'GE_SCENE_INVALID_VAT', `${entPtr}/vat`, `Entity '${id}' has invalid 'vat' reference.`);
        } else if (assetRegistry.has(vatRef)) {
          referencedAssets.add(vatRef);
          referencedVatKeys.add(vatRef);
          const asset = assetRegistry.get(vatRef);
          if (!asset.resolvedPaths.some((p) => p.toLowerCase().endsWith('.vat.json'))) {
            pushDiag('error', 'GE_SCENE_INVALID_VAT', `${entPtr}/vat`, `Entity '${id}' VAT asset '${vatRef}' does not point to a '.vat.json' manifest.`);
          }
        } else {
          const vatAbs = resolveRefPath(`entity '${id}.vat'`, vatRef, sceneDir, `${entPtr}/vat`);
          if (vatAbs) {
            if (!vatAbs.toLowerCase().endsWith('.vat.json')) {
              pushDiag('error', 'GE_SCENE_INVALID_VAT', `${entPtr}/vat`, `Entity '${id}' VAT path '${vatRef}' must point to a '.vat.json' file.`);
            } else {
              verifyVatTree(vatAbs, `${entPtr}/vat`);
              vatFiles.add(vatAbs);
            }
          }
        }
      }

      const meshRef = ent.mesh ?? ent.meshUrl;
      if (meshRef !== undefined) {
        if (typeof meshRef !== 'string' || meshRef.length === 0) {
          pushDiag('error', 'GE_SCENE_INVALID_MESH', `${entPtr}/mesh`, `Entity '${id}' has invalid 'mesh' reference.`);
        } else if (assetRegistry.has(meshRef)) {
          referencedAssets.add(meshRef);
        } else {
          resolveRefPath(`entity '${id}.mesh'`, meshRef, sceneDir, `${entPtr}/mesh`);
        }
      }

      const entGcolRef = ent.gcol;
      if (entGcolRef !== undefined) {
        if (typeof entGcolRef !== 'string' || entGcolRef.length === 0) {
          pushDiag('error', 'GE_SCENE_GCOL_REF', `${entPtr}/gcol`, `Entity '${id}' has invalid 'gcol' reference.`);
        } else if (assetRegistry.has(entGcolRef)) {
          referencedAssets.add(entGcolRef);
          const asset = assetRegistry.get(entGcolRef);
          if (!asset.resolvedPaths.some((p) => p.toLowerCase().endsWith('.gcol'))) {
            pushDiag('error', 'GE_SCENE_GCOL_EXT', `${entPtr}/gcol`, `Entity '${id}' gcol asset '${entGcolRef}' does not point to a '.gcol' file.`);
          }
        } else {
          const gcolAbs = resolveRefPath(`entity '${id}.gcol'`, entGcolRef, sceneDir, `${entPtr}/gcol`);
          if (gcolAbs) {
            if (!gcolAbs.toLowerCase().endsWith('.gcol')) {
              pushDiag('error', 'GE_SCENE_GCOL_EXT', `${entPtr}/gcol`, `Entity '${id}' gcol path '${entGcolRef}' must point to a '.gcol' file.`);
            } else {
              gcolFiles.add(gcolAbs);
            }
          }
        }
      }

      const groupRef = ent.collisionGroup ?? ent.group ?? (isPlainObject(ent.collision) ? ent.collision.group : undefined);
      if (groupRef !== undefined) {
        if (typeof groupRef !== 'string' || !collisionGroups.has(groupRef)) {
          pushDiag('error', 'GE_SCENE_UNKNOWN_COLLISION_GROUP', `${entPtr}/collisionGroup`, `Entity '${id}' references unknown collision group '${String(groupRef)}'.`);
        }
      }
      if (typeof ent.collision === 'string' && !VALID_COLLISION_MODES.has(ent.collision)) {
        pushDiag('error', 'GE_COLLISION_MODE', `${entPtr}/collision`, `Entity '${id}' has invalid collision mode '${ent.collision}'.`);
      }

      // Fixed inline object & string validation for `ent.emitter` and `ent.audio`
      validateInlineOrRefAudio(ent, entPtr, 'entity', id, {
        soundKeys,
        assetRegistry,
        audioEmitterIds,
        referencedSounds,
        referencedAssets,
        pushDiag,
        resolveRefPath,
        sceneDir,
      });
    }
  }

  // 8. Validate `lights`, `decals`, `nav`, `ai`, and `cameras`
  validateLightsSection(scene.lights, pushDiag);
  validateDecalsSection(scene.decals, pushDiag);
  validateNavSection(scene.nav, entityIndexById, pushDiag);
  validateAiSection(scene.ai, scene.nav, pushDiag);
  validateCamerasSection(scene.cameras, pushDiag);

  // 9. Orphan / unreferenced asset detection
  const unreferencedAssets = [];
  if (scene.assets && isPlainObject(scene.assets)) {
    for (const [key, entry] of assetRegistry.entries()) {
      const used =
        referencedAssets.has(key) ||
        (entry.kind === 'shape' && referencedShapes.has(key)) ||
        (entry.kind === 'sound' && referencedSounds.has(key)) ||
        (entry.kind === 'vatArchetype' &&
          (referencedVatKeys.has(key) ||
            (typeof entry.spec?.shape === 'string' && referencedShapes.has(entry.spec.shape)))) ||
        (entry.kind === 'heroArchetype' && referencedHeroKeys.has(key));
      if (!used) {
        unreferencedAssets.push(key);
        pushDiag(
          'warn',
          'GE_SCENE_UNREFERENCED_ASSET',
          '/assets',
          `Asset '${key}' (${entry.kind}) is defined in assets but never referenced in scene entities, prefabs, or emitters.`,
          'Remove unused assets or attach them; --strict treats unreferenced assets as errors.',
        );
      }
    }
  }

  const resolvedAssets = {};
  for (const [k, v] of assetRegistry.entries()) {
    resolvedAssets[k] = { kind: v.kind, resolvedPaths: [...v.resolvedPaths] };
  }

  return finalizeValidation(scene, effectiveDim, strict, rootDir, diagnostics, {
    assetCount: assetRegistry.size,
    entityCount: Array.isArray(entities) ? entities.length : 0,
    collisionGroupCount: collisionGroups.size,
    audioEmitterCount,
    gcolFiles: [...gcolFiles].sort(),
    vatFiles: [...vatFiles].sort(),
    resolvedAssets,
    unreferencedAssets: unreferencedAssets.sort(),
  });
}

function finalizeValidation(scene, effectiveDim, strict, rootDir, rawDiagnostics, counts) {
  const diagnostics = rawDiagnostics.map((d) =>
    strict && d.severity === 'warn'
      ? { ...d, severity: 'error', promotedFromWarn: true }
      : { ...d },
  );
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warn').length;
  const infoCount = diagnostics.filter((d) => d.severity === 'info').length;
  const ok = errorCount === 0;

  return {
    ok,
    status: ok ? 'ok' : 'error',
    schema: isPlainObject(scene) ? scene.schema : undefined,
    dim: effectiveDim,
    strict,
    rootDir,
    assetCount: counts.assetCount ?? 0,
    entityCount: counts.entityCount ?? 0,
    collisionGroupCount: counts.collisionGroupCount ?? 0,
    audioEmitterCount: counts.audioEmitterCount ?? 0,
    gcolFiles: counts.gcolFiles ?? [],
    vatFiles: counts.vatFiles ?? [],
    resolvedAssets: counts.resolvedAssets ?? {},
    unreferencedAssets: counts.unreferencedAssets ?? [],
    errorCount,
    warningCount,
    infoCount,
    diagnostics,
    warnings: diagnostics.filter((d) => d.severity === 'warn').map((d) => d.message),
  };
}

function extractFlatAssetRefPaths(assetId, spec, ptr, pushDiag) {
  if (typeof spec === 'string') {
    return [{ field: 'path', value: spec }];
  }
  if (!isPlainObject(spec)) {
    pushDiag('error', 'GE_SCENE_ASSET_TYPE', ptr, `Asset '${assetId}' must be a path string or asset object.`);
    return [];
  }
  const paths = [];
  for (const field of ['url', 'path', 'file', 'src', 'mesh', 'vat', 'gcol', 'audio', 'texture']) {
    if (spec[field] !== undefined) {
      if (typeof spec[field] !== 'string') {
        pushDiag('error', 'GE_SCENE_ASSET_FIELD', `${ptr}/${field}`, `Asset '${assetId}.${field}' must be a string path.`);
      } else {
        paths.push({ field, value: spec[field] });
      }
    }
  }
  if (spec.textures !== undefined) {
    if (Array.isArray(spec.textures)) {
      spec.textures.forEach((item, idx) => {
        if (typeof item !== 'string') {
          pushDiag('error', 'GE_SCENE_ASSET_FIELD', `${ptr}/textures/${idx}`, `Asset '${assetId}.textures[${idx}]' must be a string path.`);
        } else {
          paths.push({ field: `textures[${idx}]`, value: item });
        }
      });
    } else if (isPlainObject(spec.textures)) {
      for (const [k, v] of Object.entries(spec.textures)) {
        if (typeof v !== 'string') {
          pushDiag('error', 'GE_SCENE_ASSET_FIELD', `${ptr}/textures/${k}`, `Asset '${assetId}.textures.${k}' must be a string path.`);
        } else {
          paths.push({ field: `textures.${k}`, value: v });
        }
      }
    } else {
      pushDiag('error', 'GE_SCENE_ASSET_FIELD', `${ptr}/textures`, `Asset '${assetId}.textures' must be an array or object of paths.`);
    }
  }
  if (paths.length === 0 && !spec.builtin && spec.kind !== 'procedural') {
    pushDiag('error', 'GE_SCENE_ASSET_EMPTY', ptr, `Asset '${assetId}' does not specify a file path/url.`);
  }
  return paths;
}

function validateInlineOrRefAudio(holder, basePtr, ownerLabel, ownerId, ctx) {
  for (const field of ['emitter', 'audio']) {
    const val = holder[field];
    if (val === undefined) continue;
    const ptr = `${basePtr}/${field}`;
    if (typeof val === 'string') {
      if (val.length === 0) {
        ctx.pushDiag('error', 'GE_SCENE_AUDIO_REF', ptr, `${ownerLabel} '${ownerId}.${field}' cannot be empty.`);
        continue;
      }
      if (!val.startsWith('builtin:')) {
        if (ctx.audioEmitterIds.has(val) || ctx.assetRegistry.has(val) || ctx.soundKeys.has(val)) {
          ctx.referencedAssets.add(val);
          ctx.referencedSounds.add(val);
        } else {
          ctx.pushDiag(
            'error',
            'GE_SCENE_UNKNOWN_AUDIO_REF',
            ptr,
            `${ownerLabel} '${ownerId}' references unknown audio emitter or asset '${val}'.`,
          );
        }
      }
      continue;
    }
    if (isPlainObject(val)) {
      const sound = val.sound;
      if (typeof sound !== 'string' || sound.trim().length === 0) {
        ctx.pushDiag(
          'error',
          'GE_SCENE_INLINE_EMITTER_SOUND',
          `${ptr}/sound`,
          `${ownerLabel} '${ownerId}.${field}' inline object must include a non-empty string 'sound'.`,
        );
      } else if (!sound.startsWith('builtin:')) {
        if (ctx.soundKeys.has(sound) || ctx.assetRegistry.has(sound) || ctx.audioEmitterIds.has(sound)) {
          ctx.referencedSounds.add(sound);
          ctx.referencedAssets.add(sound);
        } else if (sound.includes('/') || /\.[a-z0-9]{2,5}$/i.test(sound)) {
          ctx.resolveRefPath(`${ownerLabel} '${ownerId}.${field}.sound'`, sound, ctx.sceneDir, `${ptr}/sound`);
        } else {
          ctx.pushDiag(
            'error',
            'GE_SCENE_UNKNOWN_AUDIO_REF',
            `${ptr}/sound`,
            `${ownerLabel} '${ownerId}.${field}' inline sound '${sound}' is not defined in assets.sounds or assets.`,
          );
        }
      }
      if (val.bus !== undefined && (typeof val.bus !== 'string' || !VALID_AUDIO_BUSES.has(val.bus))) {
        ctx.pushDiag(
          'error',
          'GE_SCENE_AUDIO_BUS',
          `${ptr}/bus`,
          `${ownerLabel} '${ownerId}.${field}' specifies invalid bus '${String(val.bus)}'.`,
        );
      }
      if (val.gain !== undefined && (typeof val.gain !== 'number' || !Number.isFinite(val.gain) || val.gain < 0)) {
        ctx.pushDiag('error', 'GE_SCENE_EMITTER_GAIN', `${ptr}/gain`, `${ownerLabel} '${ownerId}.${field}.gain' must be >= 0.`);
      }
      if (val.pitch !== undefined && (typeof val.pitch !== 'number' || !Number.isFinite(val.pitch) || val.pitch <= 0)) {
        ctx.pushDiag('error', 'GE_SCENE_EMITTER_PITCH', `${ptr}/pitch`, `${ownerLabel} '${ownerId}.${field}.pitch' must be > 0.`);
      }
      continue;
    }
    ctx.pushDiag(
      'error',
      'GE_SCENE_EMITTER_TYPE',
      ptr,
      `${ownerLabel} '${ownerId}.${field}' must be a string reference or inline { sound, ... } object.`,
    );
  }
}

function validateLightsSection(lights, pushDiag) {
  if (lights === undefined) return;
  if (!Array.isArray(lights)) {
    pushDiag('error', 'GE_SCENE_LIGHTS_TYPE', '/lights', "Scene 'lights' must be an array.");
    return;
  }
  const seenLightIds = new Set();
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    const ptr = `/lights/${i}`;
    if (!isPlainObject(l)) {
      pushDiag('error', 'GE_SCENE_LIGHT_TYPE', ptr, `lights[${i}] must be an object.`);
      continue;
    }
    if (typeof l.id === 'string' && l.id.length > 0) {
      if (seenLightIds.has(l.id)) {
        pushDiag('error', 'GE_SCENE_DUPLICATE_LIGHT', `${ptr}/id`, `Duplicate light id '${l.id}'.`);
      }
      seenLightIds.add(l.id);
    }
    if (l.intensity !== undefined && (typeof l.intensity !== 'number' || !Number.isFinite(l.intensity) || l.intensity < 0)) {
      pushDiag('error', 'GE_SCENE_LIGHT_INTENSITY', `${ptr}/intensity`, `lights[${i}].intensity must be >= 0.`);
    }
    const radiusVal = l.radius ?? l.range;
    if (radiusVal !== undefined && (typeof radiusVal !== 'number' || !Number.isFinite(radiusVal) || radiusVal <= 0)) {
      pushDiag('error', 'GE_SCENE_LIGHT_RANGE', `${ptr}/radius`, `lights[${i}].radius must be > 0.`);
    }
    if (l.position !== undefined && !isFiniteVec3(l.position)) {
      pushDiag('error', 'GE_SCENE_LIGHT_POS', `${ptr}/position`, `lights[${i}].position must be [x, y, z].`);
    }
  }
}

function validateDecalsSection(decals, pushDiag) {
  if (decals === undefined) return;
  const items = Array.isArray(decals) ? decals : isPlainObject(decals) ? decals.items : null;
  if (items === undefined || items === null) {
    if (!Array.isArray(decals) && !isPlainObject(decals)) {
      pushDiag('error', 'GE_SCENE_DECALS_TYPE', '/decals', "Scene 'decals' must be an array or { atlas, items } object.");
    }
    return;
  }
  if (!Array.isArray(items)) {
    pushDiag('error', 'GE_SCENE_DECALS_ITEMS_TYPE', '/decals/items', "Scene 'decals.items' must be an array.");
    return;
  }
  for (let i = 0; i < items.length; i++) {
    const d = items[i];
    const ptr = Array.isArray(decals) ? `/decals/${i}` : `/decals/items/${i}`;
    if (!isPlainObject(d)) {
      pushDiag('error', 'GE_SCENE_DECAL_TYPE', ptr, `Decal at index ${i} must be an object.`);
      continue;
    }
    const pos = d.position ?? d.pos;
    if (pos !== undefined && !isFiniteVec3(pos)) {
      pushDiag('error', 'GE_SCENE_DECAL_POS', ptr, `Decal at index ${i} position must be finite [x, y, z].`);
    }
    if (d.scale !== undefined && !isFiniteVec3(d.scale) && (typeof d.scale !== 'number' || d.scale <= 0)) {
      pushDiag('error', 'GE_SCENE_DECAL_SCALE', `${ptr}/scale`, `Decal at index ${i} scale must be positive.`);
    }
  }
}

function validateNavSection(nav, entityIndexById, pushDiag) {
  if (nav === undefined) return;
  if (!isPlainObject(nav)) {
    pushDiag('error', 'GE_SCENE_NAV_TYPE', '/nav', "Scene 'nav' must be an object.");
    return;
  }
  if (nav.cellM !== undefined && (typeof nav.cellM !== 'number' || !Number.isFinite(nav.cellM) || nav.cellM <= 0)) {
    pushDiag('error', 'GE_SCENE_NAV_CELL', '/nav/cellM', 'nav.cellM must be > 0.');
  }
  if (nav.w !== undefined && (!Number.isInteger(nav.w) || nav.w <= 0)) {
    pushDiag('error', 'GE_SCENE_NAV_DIM', '/nav/w', 'nav.w must be a positive integer.');
  }
  if (nav.h !== undefined && (!Number.isInteger(nav.h) || nav.h <= 0)) {
    pushDiag('error', 'GE_SCENE_NAV_DIM', '/nav/h', 'nav.h must be a positive integer.');
  }
  if (nav.goals !== undefined) {
    if (!Array.isArray(nav.goals)) {
      pushDiag('error', 'GE_SCENE_NAV_GOALS', '/nav/goals', 'nav.goals must be an array.');
    } else {
      const seenSlots = new Set();
      for (let i = 0; i < nav.goals.length; i++) {
        const g = nav.goals[i];
        const ptr = `/nav/goals/${i}`;
        if (!isPlainObject(g)) {
          pushDiag('error', 'GE_SCENE_NAV_GOAL', ptr, `nav.goals[${i}] must be an object.`);
          continue;
        }
        if (g.slot !== undefined) {
          if (!Number.isInteger(g.slot) || g.slot < 0) {
            pushDiag('error', 'GE_SCENE_NAV_SLOT', `${ptr}/slot`, `nav.goals[${i}].slot must be a non-negative integer.`);
          } else if (seenSlots.has(g.slot)) {
            pushDiag('error', 'GE_SCENE_NAV_DUPLICATE_SLOT', `${ptr}/slot`, `Duplicate nav.goals slot ${g.slot}.`);
          } else {
            seenSlots.add(g.slot);
          }
        }
        if (typeof g.entity === 'string' && !entityIndexById.has(g.entity)) {
          pushDiag('error', 'GE_SCENE_UNKNOWN_ENTITY', `${ptr}/entity`, `nav.goals[${i}] references unknown entity '${g.entity}'.`);
        }
      }
    }
  }
}

function validateAiSection(ai, nav, pushDiag) {
  if (ai === undefined) return;
  if (!isPlainObject(ai)) {
    pushDiag('error', 'GE_SCENE_AI_TYPE', '/ai', "Scene 'ai' must be an object.");
    return;
  }
  const archetypeIds = new Set();
  if (ai.archetypes !== undefined) {
    if (!Array.isArray(ai.archetypes)) {
      pushDiag('error', 'GE_SCENE_AI_ARCHETYPES', '/ai/archetypes', 'ai.archetypes must be an array.');
    } else {
      for (let i = 0; i < ai.archetypes.length; i++) {
        const arch = ai.archetypes[i];
        const ptr = `/ai/archetypes/${i}`;
        if (!isPlainObject(arch)) {
          pushDiag('error', 'GE_SCENE_AI_ARCHETYPE', ptr, `ai.archetypes[${i}] must be an object.`);
          continue;
        }
        if (arch.id !== undefined) {
          if (archetypeIds.has(arch.id)) {
            pushDiag('error', 'GE_SCENE_DUPLICATE_AI_ARCHETYPE', `${ptr}/id`, `Duplicate ai.archetypes id '${String(arch.id)}'.`);
          }
          archetypeIds.add(arch.id);
        }
      }
    }
  }
  if (Array.isArray(ai.spawners)) {
    const navSlots = new Set(
      Array.isArray(nav?.goals) ? nav.goals.map((g) => g?.slot).filter((s) => Number.isInteger(s)) : [],
    );
    for (let i = 0; i < ai.spawners.length; i++) {
      const sp = ai.spawners[i];
      const ptr = `/ai/spawners/${i}`;
      if (!isPlainObject(sp)) continue;
      if (sp.archetype !== undefined && archetypeIds.size > 0 && !archetypeIds.has(sp.archetype)) {
        pushDiag('error', 'GE_SCENE_AI_SPAWNER_ARCHETYPE', `${ptr}/archetype`, `ai.spawners[${i}] references unknown archetype '${String(sp.archetype)}'.`);
      }
      if (sp.navSlot !== undefined && navSlots.size > 0 && !navSlots.has(sp.navSlot)) {
        pushDiag('warn', 'GE_SCENE_AI_SPAWNER_NAVSLOT', `${ptr}/navSlot`, `ai.spawners[${i}].navSlot ${sp.navSlot} is not defined in nav.goals.`);
      }
    }
  }
}

function validateCamerasSection(cameras, pushDiag) {
  if (cameras === undefined) return;
  if (!isPlainObject(cameras)) {
    pushDiag('error', 'GE_SCENE_CAMERAS_TYPE', '/cameras', "Scene 'cameras' must be an object.");
    return;
  }
  const checkCam = (cam, ptr, label) => {
    if (!isPlainObject(cam)) {
      pushDiag('error', 'GE_SCENE_CAMERA_TYPE', ptr, `${label} must be an object.`);
      return;
    }
    if (cam.position !== undefined && !isFiniteVec3(cam.position)) {
      pushDiag('error', 'GE_SCENE_CAMERA_POS', `${ptr}/position`, `${label}.position must be finite [x, y, z].`);
    }
    if (cam.lookAt !== undefined && !isFiniteVec3(cam.lookAt)) {
      pushDiag('error', 'GE_SCENE_CAMERA_LOOKAT', `${ptr}/lookAt`, `${label}.lookAt must be finite [x, y, z].`);
    }
    if (cam.fov !== undefined && (typeof cam.fov !== 'number' || !Number.isFinite(cam.fov) || cam.fov <= 0 || cam.fov >= 180)) {
      pushDiag('error', 'GE_SCENE_CAMERA_FOV', `${ptr}/fov`, `${label}.fov must be in (0, 180).`);
    }
  };
  if (cameras.main !== undefined) {
    checkCam(cameras.main, '/cameras/main', 'cameras.main');
  }
  if (cameras.waypoints !== undefined) {
    if (!Array.isArray(cameras.waypoints)) {
      pushDiag('error', 'GE_SCENE_CAMERAS_WAYPOINTS', '/cameras/waypoints', 'cameras.waypoints must be an array.');
    } else {
      for (let i = 0; i < cameras.waypoints.length; i++) {
        checkCam(cameras.waypoints[i], `/cameras/waypoints/${i}`, `cameras.waypoints[${i}]`);
      }
    }
  }
}
