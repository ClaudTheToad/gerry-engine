import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT_ERROR, EXIT_OK } from './constants.mjs';
import { findProjectRoot } from './fs-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_AUDIO_BUSES = new Set([
  'dialogue',
  'critical',
  'combat',
  'music',
  'ambience',
  'master',
]);
const COOK_SUBCOMMANDS = new Set(['collision', 'vat', 'mesh', 'scene', 'bundle']);

const DEFAULT_BUNDLE_COOKER_CANDIDATES = [
  resolve(__dirname, '../../../tools/asset-cooker/bundle/cook-bundle.mjs'),
  resolve(__dirname, '../cooker/bundle/cook-bundle.mjs'),
];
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
  if (typeof options.projectRoot === 'string' && options.projectRoot.trim().length > 0) {
    candidates.push(resolve(options.projectRoot, 'tools/asset-cooker/bundle/cook-bundle.mjs'));
  }
  candidates.push(...DEFAULT_BUNDLE_COOKER_CANDIDATES);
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
    bool: new Set(['--check']),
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
  const candidates = [
    resolve(projectRoot, 'tools/asset-cooker/cli.mjs'),
    resolve(__dirname, '..', 'cooker/cli.mjs'),
    resolve(__dirname, '../../../tools/asset-cooker/cli.mjs'),
  ];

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
  if (subcommand !== 'collision' && subcommand !== 'vat' && subcommand !== 'mesh') {
    throw new Error(
      `Unsupported cook asset target '${subcommand}'. Expected collision, vat, or mesh.`,
    );
  }
  const spec = COOKER_ALLOWED_FLAGS[subcommand];
  const forwarded = [`--cook-${subcommand}`];
  const positionals = [];
  let json = false;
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
      continue;
    }
    if (arg === '--quiet' || arg === '-q') {
      quiet = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      return { cookerArgs: ['--help'], json, quiet, help: true };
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

  if (positionals.length !== 2) {
    throw new Error(
      `'gerry cook ${subcommand}' requires exactly 2 positional paths (<input> <output>), got ${positionals.length}.`,
    );
  }
  if (subcommand === 'vat' && !forwarded.includes('--clips')) {
    throw new Error(`'gerry cook vat' requires '--clips <spec>'.`);
  }

  return { cookerArgs: forwarded, json, quiet, help: false };
}

function resolveSceneRefPath(label, rawRef, baseDir, rootDir) {
  if (typeof rawRef !== 'string' || rawRef.trim().length === 0) {
    throw new Error(`${label} path must be a non-empty string.`);
  }
  if (CONTROL_CHAR_RE.test(rawRef)) {
    throw new Error(`Refusing ${label} containing NUL or ASCII control characters.`);
  }
  const withoutFragment = rawRef.trim().split(/[?#]/)[0].trim();
  if (withoutFragment.length === 0) {
    throw new Error(`${label} path must be a non-empty string.`);
  }
  const trimmed = withoutFragment;
  if (trimmed.startsWith('-')) {
    throw new Error(`Refusing ${label} starting with '-' (potential flag injection): ${trimmed}`);
  }
  if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\\\\)/.test(trimmed)) {
    throw new Error(`Refusing non-local or drive-prefixed ${label} path '${trimmed}'.`);
  }
  // Treat `/foo/bar` as rootDir-relative and `foo/bar` as baseDir-relative
  const absPath = trimmed.startsWith('/')
    ? resolve(rootDir, trimmed.replace(/^\/+/, ''))
    : resolve(baseDir, trimmed);

  if (!isPathWithinRoot(absPath, rootDir)) {
    throw new Error(
      `Refusing ${label} escaping --root boundary (${resolveCanonicalPath(rootDir)}): ${trimmed}`,
    );
  }
  if (!existsSync(absPath)) {
    throw new Error(`Missing ${label} file '${absPath}'.`);
  }
  if (!statSync(absPath).isFile()) {
    throw new Error(`${label} must be a regular file: '${absPath}'.`);
  }
  return resolveCanonicalPath(absPath);
}

function extractAssetRefPaths(assetId, spec) {
  if (typeof spec === 'string') {
    return [{ field: 'path', value: spec }];
  }
  if (!isPlainObject(spec)) {
    throw new Error(`Asset '${assetId}' must be a path string or asset object.`);
  }
  const paths = [];
  for (const field of ['url', 'path', 'file', 'src', 'mesh', 'vat', 'gcol', 'audio', 'texture']) {
    if (spec[field] !== undefined) {
      if (typeof spec[field] !== 'string') {
        throw new Error(`Asset '${assetId}.${field}' must be a string path.`);
      }
      paths.push({ field, value: spec[field] });
    }
  }
  if (spec.textures !== undefined) {
    if (Array.isArray(spec.textures)) {
      spec.textures.forEach((item, idx) => {
        if (typeof item !== 'string') {
          throw new Error(`Asset '${assetId}.textures[${idx}]' must be a string path.`);
        }
        paths.push({ field: `textures[${idx}]`, value: item });
      });
    } else if (isPlainObject(spec.textures)) {
      for (const [k, v] of Object.entries(spec.textures)) {
        if (typeof v !== 'string') {
          throw new Error(`Asset '${assetId}.textures.${k}' must be a string path.`);
        }
        paths.push({ field: `textures.${k}`, value: v });
      }
    } else {
      throw new Error(`Asset '${assetId}.textures' must be an array or object of paths.`);
    }
  }
  if (paths.length === 0 && !spec.builtin && spec.kind !== 'procedural') {
    throw new Error(`Asset '${assetId}' does not specify a file path/url.`);
  }
  return paths;
}

function verifyVatFileTree(vatPath, rootDir) {
  let vat;
  try {
    vat = JSON.parse(readFileSync(vatPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Invalid JSON in VAT manifest '${vatPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(vat)) {
    throw new Error(`Invalid VAT manifest '${vatPath}': expected JSON object.`);
  }
  if (vat.schema !== undefined && vat.schema !== 'gerry.vat/1') {
    throw new Error(
      `Unsupported VAT schema '${String(vat.schema)}' in '${vatPath}'. Expected 'gerry.vat/1'.`,
    );
  }
  const vatDir = dirname(vatPath);
  if (vat.mesh?.file) {
    resolveSceneRefPath('VAT mesh', vat.mesh.file, vatDir, rootDir);
  }
  if (vat.textures?.position?.file) {
    resolveSceneRefPath('VAT position texture', vat.textures.position.file, vatDir, rootDir);
  }
  if (vat.textures?.normal?.file) {
    resolveSceneRefPath('VAT normal texture', vat.textures.normal.file, vatDir, rootDir);
  }
}

export function validateSceneManifest(scene, options = {}) {
  if (!isPlainObject(scene)) {
    throw new Error('Invalid scene manifest: expected JSON object.');
  }
  if (scene.schema !== 'gerry.scene/1') {
    throw new Error(
      `Unsupported scene schema '${String(scene.schema)}'. Expected 'gerry.scene/1'.`,
    );
  }
  if (scene.dim !== 2 && scene.dim !== 3) {
    throw new Error(`Invalid scene 'dim' (${String(scene.dim)}). Expected 2 or 3.`);
  }

  const rootDir = resolveCanonicalPath(options.rootDir ?? process.cwd());
  const sceneDir = resolveCanonicalPath(options.sceneDir ?? rootDir);

  const gcolFiles = new Set();
  const vatFiles = new Set();
  const assetRegistry = new Map();

  // 1. Validate `assets` entries and resolve all referenced files inside rootDir
  if (scene.assets !== undefined) {
    if (!isPlainObject(scene.assets)) {
      throw new Error("Scene 'assets' must be a plain object mapping asset IDs to specs.");
    }
    const validateMaterialMaps = (labelPrefix, mat) => {
      if (!isPlainObject(mat)) return [];
      const out = [];
      for (const mapField of ['albedoMapUrl', 'normalMapUrl', 'ormMapUrl', 'emissiveMapUrl']) {
        if (mat[mapField] !== undefined) {
          out.push(resolveSceneRefPath(`${labelPrefix}.${mapField}`, mat[mapField], sceneDir, rootDir));
        }
      }
      return out;
    };

    for (const [assetId, rawSpec] of Object.entries(scene.assets)) {
      if (!assetId) {
        throw new Error('Scene assets cannot contain empty asset IDs.');
      }
      if (assetId === 'shapes') {
        if (!isPlainObject(rawSpec)) {
          throw new Error("Scene 'assets.shapes' must be a plain object.");
        }
        for (const [shapeKey, shapeSpec] of Object.entries(rawSpec)) {
          if (!isPlainObject(shapeSpec)) {
            throw new Error(`Scene 'assets.shapes.${shapeKey}' must be an object.`);
          }
          const resolved = [];
          if (shapeSpec.mesh !== undefined) {
            resolved.push(
              resolveSceneRefPath(`assets.shapes.${shapeKey}.mesh`, shapeSpec.mesh, sceneDir, rootDir),
            );
          }
          resolved.push(...validateMaterialMaps(`assets.shapes.${shapeKey}.material`, shapeSpec.material));
          assetRegistry.set(shapeKey, { spec: shapeSpec, resolvedPaths: resolved });
        }
        continue;
      }
      if (assetId === 'vatArchetypes') {
        const entries = Array.isArray(rawSpec)
          ? rawSpec.map((item, idx) => [`vat[${idx}]`, item])
          : isPlainObject(rawSpec)
            ? Object.entries(rawSpec)
            : null;
        if (!entries) {
          throw new Error("Scene 'assets.vatArchetypes' must be an array or object.");
        }
        for (const [vatKey, vatSpec] of entries) {
          if (!isPlainObject(vatSpec)) {
            throw new Error(`Scene 'assets.vatArchetypes.${vatKey}' must be an object.`);
          }
          const resolved = [];
          if (vatSpec.meshUrl !== undefined) {
            resolved.push(
              resolveSceneRefPath(`assets.vatArchetypes.${vatKey}.meshUrl`, vatSpec.meshUrl, sceneDir, rootDir),
            );
          }
          if (vatSpec.vatJsonUrl !== undefined) {
            const vatAbs = resolveSceneRefPath(
              `assets.vatArchetypes.${vatKey}.vatJsonUrl`,
              vatSpec.vatJsonUrl,
              sceneDir,
              rootDir,
            );
            verifyVatFileTree(vatAbs, rootDir);
            vatFiles.add(vatAbs);
            resolved.push(vatAbs);
          }
          for (const texField of ['posKtx2Url', 'nrmKtx2Url', 'albedoUrl', 'normalUrl', 'ormUrl', 'emissiveUrl']) {
            if (vatSpec[texField] !== undefined) {
              resolved.push(
                resolveSceneRefPath(`assets.vatArchetypes.${vatKey}.${texField}`, vatSpec[texField], sceneDir, rootDir),
              );
            }
          }
          resolved.push(...validateMaterialMaps(`assets.vatArchetypes.${vatKey}.material`, vatSpec.material));
          assetRegistry.set(vatKey, { spec: vatSpec, resolvedPaths: resolved });
          if (typeof vatSpec.shape === 'string' && vatSpec.shape && !assetRegistry.has(vatSpec.shape)) {
            assetRegistry.set(vatSpec.shape, { spec: vatSpec, resolvedPaths: resolved });
          }
        }
        continue;
      }
      if (assetId === 'heroArchetypes') {
        const entries = Array.isArray(rawSpec)
          ? rawSpec.map((item, idx) => [`hero[${idx}]`, item])
          : isPlainObject(rawSpec)
            ? Object.entries(rawSpec)
            : null;
        if (!entries) {
          throw new Error("Scene 'assets.heroArchetypes' must be an array or object.");
        }
        for (const [heroKey, heroSpec] of entries) {
          if (!isPlainObject(heroSpec) || typeof heroSpec.url !== 'string') {
            throw new Error(`Scene 'assets.heroArchetypes.${heroKey}' must specify a valid 'url'.`);
          }
          const abs = resolveSceneRefPath(
            `assets.heroArchetypes.${heroKey}.url`,
            heroSpec.url,
            sceneDir,
            rootDir,
          );
          assetRegistry.set(heroKey, { spec: heroSpec, resolvedPaths: [abs] });
        }
        continue;
      }
      if (assetId === 'sounds') {
        if (!isPlainObject(rawSpec)) {
          throw new Error("Scene 'assets.sounds' must be a plain object.");
        }
        for (const [soundKey, soundSpec] of Object.entries(rawSpec)) {
          const url = typeof soundSpec === 'string' ? soundSpec : isPlainObject(soundSpec) ? soundSpec.url : undefined;
          if (typeof url !== 'string') {
            throw new Error(`Scene 'assets.sounds.${soundKey}' must be a path string or { url }.`);
          }
          const abs = resolveSceneRefPath(`assets.sounds.${soundKey}`, url, sceneDir, rootDir);
          assetRegistry.set(soundKey, { spec: soundSpec, resolvedPaths: [abs] });
        }
        continue;
      }

      const refPaths = extractAssetRefPaths(assetId, rawSpec);
      const resolvedPaths = [];
      for (const { field, value } of refPaths) {
        const abs = resolveSceneRefPath(`asset '${assetId}.${field}'`, value, sceneDir, rootDir);
        resolvedPaths.push(abs);
        if (abs.toLowerCase().endsWith('.gcol')) {
          gcolFiles.add(abs);
        }
        if (abs.toLowerCase().endsWith('.vat.json')) {
          verifyVatFileTree(abs, rootDir);
          vatFiles.add(abs);
        }
      }
      assetRegistry.set(assetId, { spec: rawSpec, resolvedPaths });
    }
  }

  // 1b. Validate optional environment, staticChunks, and decals texture references
  if (isPlainObject(scene.environment) && scene.environment.iblUrl !== undefined) {
    resolveSceneRefPath('environment.iblUrl', scene.environment.iblUrl, sceneDir, rootDir);
  }
  if (Array.isArray(scene.staticChunks)) {
    for (let i = 0; i < scene.staticChunks.length; i++) {
      const ch = scene.staticChunks[i];
      if (!isPlainObject(ch)) {
        throw new Error(`staticChunks[${i}] must be an object.`);
      }
      if (ch.url !== undefined) {
        resolveSceneRefPath(`staticChunks[${i}].url`, ch.url, sceneDir, rootDir);
      }
      if (Array.isArray(ch.lodUrls)) {
        for (let l = 0; l < ch.lodUrls.length; l++) {
          resolveSceneRefPath(`staticChunks[${i}].lodUrls[${l}]`, ch.lodUrls[l], sceneDir, rootDir);
        }
      }
    }
  }
  if (isPlainObject(scene.decals) && isPlainObject(scene.decals.atlas)) {
    for (const field of ['albedoUrl', 'normalUrl', 'ormUrl']) {
      if (scene.decals.atlas[field] !== undefined) {
        resolveSceneRefPath(`decals.atlas.${field}`, scene.decals.atlas[field], sceneDir, rootDir);
      }
    }
  }

  // 2. Collect entity IDs & validate entity parent hierarchy (existence, cycles, topological order)
  const entities = scene.entities ?? [];
  if (!Array.isArray(entities)) {
    throw new Error("Scene 'entities' must be an array.");
  }

  const entityIndexById = new Map();
  const parentById = new Map();
  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i];
    if (!isPlainObject(ent)) {
      throw new Error(`Entity at index ${i} must be an object.`);
    }
    const id = typeof ent.id === 'string' && ent.id.length > 0 ? ent.id : null;
    if (!id) {
      throw new Error(`Entity at index ${i} is missing non-empty string 'id'.`);
    }
    if (entityIndexById.has(id)) {
      throw new Error(`Duplicate entity id '${id}' at index ${i}.`);
    }
    entityIndexById.set(id, i);
    if (ent.parent !== undefined && ent.parent !== null) {
      if (typeof ent.parent !== 'string' || ent.parent.length === 0) {
        throw new Error(`Entity '${id}' has invalid 'parent' reference.`);
      }
      parentById.set(id, ent.parent);
    }
  }

  // Verify every parent exists & detect cycles via 3-color DFS
  for (const [id, parentId] of parentById.entries()) {
    if (!entityIndexById.has(parentId)) {
      throw new Error(`Entity '${id}' references missing parent '${parentId}'.`);
    }
  }
  const visitState = new Map(); // 0/undef = unvisited, 1 = visiting, 2 = done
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
        throw new Error(`Entity parent cycle detected: ${cyclePath}.`);
      }
      visitState.set(cur, 1);
      chain.push(cur);
      cur = parentById.get(cur);
    }
    for (const visitedId of chain) {
      visitState.set(visitedId, 2);
    }
  }

  // Enforce strict topological ordering (parent before child)
  for (let i = 0; i < entities.length; i++) {
    const id = entities[i].id;
    const parentId = parentById.get(id);
    if (parentId !== undefined) {
      const parentIdx = entityIndexById.get(parentId);
      if (parentIdx > i) {
        throw new Error(
          `Entities must be topologically ordered (parent before child): '${id}' (index ${i}) appears before parent '${parentId}' (index ${parentIdx}).`,
        );
      }
    }
  }

  // 3. Validate `collision` and `collision.groups`
  const collisionGroups = new Set();
  if (scene.collision !== undefined) {
    if (!isPlainObject(scene.collision)) {
      throw new Error("Scene 'collision' must be an object.");
    }
    const gcolRef =
      scene.collision.gcol ??
      scene.collision.url ??
      scene.collision.path ??
      scene.collision.file ??
      scene.gcol;
    if (typeof gcolRef !== 'string' || gcolRef.trim().length === 0) {
      throw new Error("Scene 'collision' must specify a '.gcol' path or asset reference.");
    }
    if (assetRegistry.has(gcolRef)) {
      const asset = assetRegistry.get(gcolRef);
      const hasGcol = asset.resolvedPaths.some((p) => p.toLowerCase().endsWith('.gcol'));
      if (!hasGcol) {
        throw new Error(`Collision asset '${gcolRef}' does not reference a '.gcol' file.`);
      }
    } else {
      const gcolAbs = resolveSceneRefPath('collision.gcol', gcolRef, sceneDir, rootDir);
      if (!gcolAbs.toLowerCase().endsWith('.gcol')) {
        throw new Error(`Collision reference '${gcolRef}' must point to a '.gcol' file.`);
      }
      gcolFiles.add(gcolAbs);
    }

    if (scene.collision.groups !== undefined) {
      if (Array.isArray(scene.collision.groups)) {
        for (let i = 0; i < scene.collision.groups.length; i++) {
          const item = scene.collision.groups[i];
          const groupName =
            typeof item === 'string'
              ? item
              : isPlainObject(item)
                ? item.id ?? item.name
                : null;
          if (typeof groupName !== 'string' || groupName.length === 0) {
            throw new Error(`Invalid collision.groups[${i}] entry.`);
          }
          if (collisionGroups.has(groupName)) {
            throw new Error(`Duplicate collision group '${groupName}'.`);
          }
          collisionGroups.add(groupName);
          if (isPlainObject(item) && item.entity !== undefined && !entityIndexById.has(item.entity)) {
            throw new Error(
              `Collision group '${groupName}' references unknown entity '${String(item.entity)}'.`,
            );
          }
        }
      } else if (isPlainObject(scene.collision.groups)) {
        for (const [groupName, groupSpec] of Object.entries(scene.collision.groups)) {
          if (!groupName) {
            throw new Error('collision.groups cannot contain empty group names.');
          }
          collisionGroups.add(groupName);
          if (isPlainObject(groupSpec)) {
            if (groupSpec.entity !== undefined && !entityIndexById.has(groupSpec.entity)) {
              throw new Error(
                `Collision group '${groupName}' references unknown entity '${String(groupSpec.entity)}'.`,
              );
            }
            if (groupSpec.asset !== undefined && !assetRegistry.has(groupSpec.asset)) {
              throw new Error(
                `Collision group '${groupName}' references unknown asset '${String(groupSpec.asset)}'.`,
              );
            }
          }
        }
      } else {
        throw new Error("Scene 'collision.groups' must be an object or array.");
      }
    }
  } else if (scene.gcol !== undefined) {
    const gcolAbs = resolveSceneRefPath('scene.gcol', scene.gcol, sceneDir, rootDir);
    if (!gcolAbs.toLowerCase().endsWith('.gcol')) {
      throw new Error(`Scene 'gcol' reference '${scene.gcol}' must point to a '.gcol' file.`);
    }
    gcolFiles.add(gcolAbs);
  }

  // 4. Validate `audio.emitters`
  const audioEmitterIds = new Set();
  let audioEmitterCount = 0;
  if (scene.audio !== undefined) {
    if (!isPlainObject(scene.audio)) {
      throw new Error("Scene 'audio' must be an object.");
    }
    if (scene.audio.emitters !== undefined) {
      const emitterEntries = Array.isArray(scene.audio.emitters)
        ? scene.audio.emitters.map((em, idx) => [em?.id ?? `emitter[${idx}]`, em])
        : isPlainObject(scene.audio.emitters)
          ? Object.entries(scene.audio.emitters)
          : null;
      if (!emitterEntries) {
        throw new Error("Scene 'audio.emitters' must be an array or object.");
      }
      audioEmitterCount = emitterEntries.length;
      for (const [emitterKey, em] of emitterEntries) {
        if (!isPlainObject(em)) {
          throw new Error(`Audio emitter '${emitterKey}' must be an object.`);
        }
        if (typeof em.id === 'string' && em.id.length > 0) {
          if (audioEmitterIds.has(em.id)) {
            throw new Error(`Duplicate audio emitter id '${em.id}'.`);
          }
          audioEmitterIds.add(em.id);
        } else if (!Array.isArray(scene.audio.emitters)) {
          audioEmitterIds.add(emitterKey);
        }

        const assetRef = em.asset ?? em.sound;
        if (assetRef !== undefined) {
          if (typeof assetRef !== 'string' || assetRef.length === 0) {
            throw new Error(`Audio emitter '${emitterKey}' has invalid asset/sound reference.`);
          }
          if (!em.builtin && !assetRef.startsWith('builtin:') && !assetRegistry.has(assetRef)) {
            throw new Error(
              `Audio emitter '${emitterKey}' references unknown asset '${assetRef}'.`,
            );
          }
        }
        const pathRef = em.url ?? em.path ?? em.file;
        if (pathRef !== undefined) {
          resolveSceneRefPath(`audio emitter '${emitterKey}'`, pathRef, sceneDir, rootDir);
        }
        const entityRef = em.entity ?? em.attach;
        if (entityRef !== undefined && !entityIndexById.has(entityRef)) {
          throw new Error(
            `Audio emitter '${emitterKey}' references unknown entity '${String(entityRef)}'.`,
          );
        }
        if (em.bus !== undefined && !VALID_AUDIO_BUSES.has(em.bus)) {
          throw new Error(
            `Audio emitter '${emitterKey}' specifies invalid bus '${String(em.bus)}'.`,
          );
        }
      }
    }
  }

  // 5. Validate entity references to `assets`, `.vat.json`, `.gcol`, `collision.groups`, and `audio.emitters`
  for (const ent of entities) {
    const id = ent.id;
    const assetKey = ent.asset ?? ent.assetId;
    if (assetKey !== undefined) {
      if (typeof assetKey !== 'string' || !assetRegistry.has(assetKey)) {
        throw new Error(`Entity '${id}' references unknown asset '${String(assetKey)}'.`);
      }
    }

    const vatRef = ent.vat ?? ent.vatUrl;
    if (vatRef !== undefined) {
      if (typeof vatRef !== 'string' || vatRef.length === 0) {
        throw new Error(`Entity '${id}' has invalid 'vat' reference.`);
      }
      if (assetRegistry.has(vatRef)) {
        const asset = assetRegistry.get(vatRef);
        const hasVat = asset.resolvedPaths.some((p) => p.toLowerCase().endsWith('.vat.json'));
        if (!hasVat) {
          throw new Error(`Entity '${id}' VAT asset '${vatRef}' does not point to a '.vat.json' manifest.`);
        }
      } else {
        const vatAbs = resolveSceneRefPath(`entity '${id}.vat'`, vatRef, sceneDir, rootDir);
        if (!vatAbs.toLowerCase().endsWith('.vat.json')) {
          throw new Error(`Entity '${id}' VAT path '${vatRef}' must point to a '.vat.json' file.`);
        }
        verifyVatFileTree(vatAbs, rootDir);
        vatFiles.add(vatAbs);
      }
    }

    const meshRef = ent.mesh ?? ent.meshUrl;
    if (meshRef !== undefined) {
      if (typeof meshRef !== 'string' || meshRef.length === 0) {
        throw new Error(`Entity '${id}' has invalid 'mesh' reference.`);
      }
      if (!assetRegistry.has(meshRef)) {
        resolveSceneRefPath(`entity '${id}.mesh'`, meshRef, sceneDir, rootDir);
      }
    }

    const entGcolRef = ent.gcol;
    if (entGcolRef !== undefined) {
      if (typeof entGcolRef !== 'string' || entGcolRef.length === 0) {
        throw new Error(`Entity '${id}' has invalid 'gcol' reference.`);
      }
      if (assetRegistry.has(entGcolRef)) {
        const asset = assetRegistry.get(entGcolRef);
        if (!asset.resolvedPaths.some((p) => p.toLowerCase().endsWith('.gcol'))) {
          throw new Error(`Entity '${id}' gcol asset '${entGcolRef}' does not point to a '.gcol' file.`);
        }
      } else {
        const gcolAbs = resolveSceneRefPath(`entity '${id}.gcol'`, entGcolRef, sceneDir, rootDir);
        if (!gcolAbs.toLowerCase().endsWith('.gcol')) {
          throw new Error(`Entity '${id}' gcol path '${entGcolRef}' must point to a '.gcol' file.`);
        }
        gcolFiles.add(gcolAbs);
      }
    }

    const groupRef = ent.collisionGroup ?? ent.group ?? ent.collision?.group;
    if (groupRef !== undefined) {
      if (typeof groupRef !== 'string' || !collisionGroups.has(groupRef)) {
        throw new Error(
          `Entity '${id}' references unknown collision group '${String(groupRef)}'.`,
        );
      }
    }

    const emitterRef = ent.emitter ?? (typeof ent.audio === 'string' ? ent.audio : undefined);
    if (emitterRef !== undefined && !audioEmitterIds.has(emitterRef) && !assetRegistry.has(emitterRef)) {
      throw new Error(
        `Entity '${id}' references unknown audio emitter or asset '${String(emitterRef)}'.`,
      );
    }
  }

  return {
    status: 'ok',
    schema: scene.schema,
    dim: scene.dim,
    rootDir,
    assetCount: assetRegistry.size,
    entityCount: entities.length,
    collisionGroupCount: collisionGroups.size,
    audioEmitterCount,
    gcolFiles: [...gcolFiles].sort(),
    vatFiles: [...vatFiles].sort(),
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
  } catch (err) {
    throw new Error(
      `Failed to parse scene JSON '${absScenePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const summary = validateSceneManifest(parsed, {
    rootDir,
    sceneDir: dirname(absScenePath),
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
  } catch (err) {
    throw new Error(
      `Failed to parse scene JSON '${absScenePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (isPlainObject(parsed) && parsed.dim !== undefined) {
    validateSceneManifest(parsed, {
      rootDir,
      sceneDir: dirname(absScenePath),
    });
  }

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

  return { root, bundle, bundleOut, json, quiet, help, positionals };
}

function parseCookBundleArgs(args) {
  let root;
  let out;
  let check = false;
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
    if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}' for 'gerry cook bundle'.`);
    }
    positionals.push(raw);
  }

  return { root, out, check, json, quiet, help, positionals };
}

function argValueStartsWith(raw) {
  return raw.startsWith('--');
}

export async function runCookCommand(argv, options = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    if (!options.quiet) {
      console.log(`Usage:
  gerry cook scene <path/to/scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--json]
  gerry cook bundle <path/to/scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--check] [--json]
  gerry cook collision <in.glb|in.tmj|in.ldtk> <out.gcol> [--dim 2|3] [--profile desktop|mobile] [--check] [--root <dir>]
  gerry cook vat <in.glb> <outDir>/<name> --clips <spec> [options]
  gerry cook mesh <in.glb> <out.glb> [--lods 1.0,0.5,0.25] [--check] [--root <dir>]`);
    }
    return EXIT_OK;
  }

  if (!COOK_SUBCOMMANDS.has(sub)) {
    throw new Error(
      `Unknown 'gerry cook' target '${sub}'. Expected collision|vat|mesh|scene|bundle.`,
    );
  }

  if (sub === 'scene') {
    const parsed = parseCookSceneArgs(rest);
    if (parsed.help) {
      if (!options.quiet) {
        console.log(
          'Usage: gerry cook scene <path/to/scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--json]',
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
    });
    if (parsed.json || options.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else if (!parsed.quiet && !options.quiet) {
      const bundleInfo = summary.bundle
        ? `, bundle='${summary.bundle.outPath}' (${summary.bundle.entryCount} entries, ${summary.bundle.totalBytes} B)`
        : '';
      console.log(
        `[gerry] Validated scene '${summary.scenePath}' (dim=${summary.dim}, entities=${summary.entityCount}, assets=${summary.assetCount}, gcol=${summary.gcolFiles.length}, vat=${summary.vatFiles.length}${bundleInfo}).`,
      );
    }
    return EXIT_OK;
  }

  if (sub === 'bundle') {
    const parsed = parseCookBundleArgs(rest);
    if (parsed.help) {
      if (!options.quiet) {
        console.log(
          'Usage: gerry cook bundle <path/to/scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--check] [--json]',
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
    if (cookSceneBundleFn) {
      const cwd = resolve(options.cwd ?? process.cwd());
      const absScene = resolve(cwd, inScene);
      const rootDir = parsed.root ? resolve(cwd, parsed.root) : dirname(absScene);
      const absOut = resolve(cwd, outPath ?? deriveDefaultBundleOutPath(absScene));
      summary = cookSceneBundleFn(absScene, absOut, {
        rootDir,
        checkOnly: parsed.check,
      });
    } else {
      summary = cookBundle(inScene, outPath, {
        cwd: options.cwd,
        root: parsed.root,
        check: parsed.check,
      });
    }

    if (parsed.json || options.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else if (!parsed.quiet && !options.quiet) {
      console.log(
        `[gerry] Packed .gscnb '${summary.outPath}' (${summary.entryCount} entries, ${summary.assetCount} assets, ${summary.deduplicatedRefs} deduplicated, ${summary.totalBytes} B, fnv1a64=0x${summary.fnv1a64Hex}).`,
      );
    }
    return EXIT_OK;
  }

  const { cookerArgs, json, quiet, help } = buildCookerArgs(sub, rest);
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

  const spawn = options.spawnSync ?? spawnSync;
  const isQuiet = (quiet || options.quiet) && !json && !options.json && !help;

  const proc = spawn(process.execPath, [cookerPath, ...effectiveCookerArgs], {
    cwd: options.cwd ?? process.cwd(),
    encoding: 'utf8',
    stdio: isQuiet ? 'pipe' : 'inherit',
  });

  if (proc?.error) {
    throw new Error(
      `Failed to invoke asset-cooker '${cookerPath}': ${proc.error.message}`,
    );
  }
  return typeof proc?.status === 'number' ? proc.status : EXIT_ERROR;
}
