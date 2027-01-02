/**
 * Node filesystem scene manifest collector + `.gscnb` binary packer.
 * Kept separate from `./scene-bundle.mjs` so browser runtimes can import
 * `./scene-bundle.mjs` with zero Node builtins.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  DEFAULT_GSCNB_MAX_ENTRY_COUNT,
  DEFAULT_GSCNB_MAX_TOTAL_BYTES,
  GSCNB_MANIFEST_PATH,
  GSCNB_ROLE,
  align16,
  assertNoPrototypePollution,
  buildSceneBundle,
  inspectSceneBundle,
  isBuiltinAssetRef,
  normalizeBundlePath,
  splitAssetRef,
} from './scene-bundle.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolve `rawRef` relative to `baseDir`, strictly bounded inside `rootDir`.
 * Preserves `#fragment` and `?query` suffixes while returning canonical bundle POSIX path.
 *
 * @param {string} rawRef
 * @param {string} baseDir
 * @param {string} rootDir
 * @param {string} label
 * @returns {{ absPath: string, bundlePath: string, suffix: string, originalRef: string } | null}
 */
function resolveBoundedAssetRef(rawRef, baseDir, rootDir, label) {
  if (typeof rawRef !== 'string') {
    throw new Error(`${label} must be a non-empty string`);
  }
  const trimmed = rawRef.trim();
  if (!trimmed) {
    throw new Error(`${label} must not be empty`);
  }
  if (isBuiltinAssetRef(trimmed)) {
    return null;
  }

  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`${label} contains invalid control character: ${JSON.stringify(rawRef)}`);
    }
  }

  const { refPath, suffix } = splitAssetRef(trimmed);
  if (!refPath) {
    throw new Error(`${label} has no asset path before fragment/query: ${rawRef}`);
  }
  const slashNorm = refPath.replace(/\\/g, '/');

  if (/^[a-zA-Z]:/.test(slashNorm) || slashNorm.startsWith('//')) {
    throw new Error(`${label} must be relative to scene/root (got ${rawRef})`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(slashNorm)) {
    throw new Error(`${label} uses unsupported URI scheme: ${rawRef}`);
  }

  const absRoot = resolve(rootDir);
  const absTarget = slashNorm.startsWith('/')
    ? resolve(absRoot, `.${slashNorm}`)
    : resolve(baseDir, slashNorm);

  const relFromRoot = relative(absRoot, absTarget);
  if (relFromRoot === '..' || relFromRoot.startsWith('..\\') || relFromRoot.startsWith('../') || isAbsolute(relFromRoot)) {
    throw new Error(`Path traversal outside root is forbidden (${label}: ${rawRef})`);
  }

  const bundlePath = normalizeBundlePath(relFromRoot.replace(/\\/g, '/'));
  if (bundlePath === GSCNB_MANIFEST_PATH) {
    throw new Error(`Asset reference (${label}: ${rawRef}) collides with reserved bundle manifest path ${GSCNB_MANIFEST_PATH}`);
  }

  if (!existsSync(absTarget)) {
    throw new Error(`Missing referenced asset (${label}: ${rawRef}) -> ${absTarget}`);
  }
  const st = statSync(absTarget);
  if (!st.isFile()) {
    throw new Error(`Referenced asset is not a file (${label}: ${rawRef}) -> ${absTarget}`);
  }

  // Symlink escape guard
  const realRoot = realpathSync(absRoot);
  const realTarget = realpathSync(absTarget);
  const realRel = relative(realRoot, realTarget);
  if (realRel === '..' || realRel.startsWith('..\\') || realRel.startsWith('../') || isAbsolute(realRel)) {
    throw new Error(`Symlink escapes root boundary (${label}: ${rawRef})`);
  }

  return {
    absPath: absTarget,
    bundlePath,
    suffix,
    originalRef: rawRef,
  };
}

/**
 * Infer a default role when packing an asset reference.
 * @param {string} bundlePath
 * @param {number} defaultRole
 * @returns {number}
 */
function inferRoleForPath(bundlePath, defaultRole) {
  const lower = bundlePath.toLowerCase();
  if (lower.endsWith('.gcol')) return GSCNB_ROLE.COLLISION;
  if (lower.endsWith('.vat.json')) return GSCNB_ROLE.VAT_JSON;
  if (lower.endsWith('.f16z') || lower.endsWith('.cube')) return GSCNB_ROLE.ENVIRONMENT;
  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) return GSCNB_ROLE.MESH;
  if (
    lower.endsWith('.ktx2') ||
    lower.endsWith('.png') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg')
  ) {
    return GSCNB_ROLE.TEXTURE;
  }
  if (
    lower.endsWith('.wav') ||
    lower.endsWith('.ogg') ||
    lower.endsWith('.mp3') ||
    lower.endsWith('.flac') ||
    lower.endsWith('.opus') ||
    lower.endsWith('.gab')
  ) {
    return GSCNB_ROLE.AUDIO;
  }
  return defaultRole;
}

/**
 * Deep-clone JSON data so manifest path normalization never mutates caller objects.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneJsonValue(value) {
  if (Array.isArray(value)) {
    return /** @type {any} */ (value.map((item) => cloneJsonValue(item)));
  }
  if (isPlainObject(value)) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const k of Object.getOwnPropertyNames(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new Error(`Forbidden prototype-pollution key '${k}' in JSON object`);
      }
      out[k] = cloneJsonValue(value[k]);
    }
    return /** @type {any} */ (out);
  }
  return value;
}

function collectLogicalAssetKeys(scene) {
  const keys = new Set();
  const assets = scene?.assets;
  if (!isPlainObject(assets)) {
    return keys;
  }
  for (const key of Object.keys(assets)) {
    keys.add(key);
  }
  for (const groupKey of ['shapes', 'vatArchetypes', 'heroArchetypes', 'sounds']) {
    const group = assets[groupKey];
    if (isPlainObject(group)) {
      for (const k of Object.keys(group)) {
        keys.add(k);
      }
    }
  }
  return keys;
}

function looksLikeAssetFilePath(value, logicalKeys) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (logicalKeys.has(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.startsWith('.')) return true;
  return /\.(gcol|glb|gltf|vat\.json|json|ktx2|f16z|cube|png|webp|jpg|jpeg|wav|ogg|mp3|flac|opus|gab)(?:[?#].*)?$/i.test(
    trimmed,
  );
}

/**
 * Collect and normalize all relative assets referenced by a `gerry.scene/1` manifest on disk.
 *
 * @param {string} scenePath
 * @param {{ rootDir?: string }} [options]
 */
export function collectSceneBundleInputs(scenePath, options = {}) {
  const absScenePath = resolve(scenePath);
  if (!existsSync(absScenePath)) {
    throw new Error(`Scene manifest not found: ${absScenePath}`);
  }
  const sceneStat = statSync(absScenePath);
  if (!sceneStat.isFile()) {
    throw new Error(`Scene manifest path is not a file: ${absScenePath}`);
  }

  const sceneDir = dirname(absScenePath);
  const rootDir = resolve(options.rootDir ? options.rootDir : sceneDir);

  let rawScene;
  try {
    rawScene = JSON.parse(readFileSync(absScenePath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Invalid JSON in scene manifest ${absScenePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const maxTotalBytes =
    options.maxTotalBytes === undefined ? DEFAULT_GSCNB_MAX_TOTAL_BYTES : options.maxTotalBytes;
  const maxEntryCount =
    options.maxEntryCount === undefined ? DEFAULT_GSCNB_MAX_ENTRY_COUNT : options.maxEntryCount;
  if (!isPlainObject(rawScene)) {
    throw new Error(`Scene manifest must be a JSON object: ${absScenePath}`);
  }
  assertNoPrototypePollution(rawScene, `scene manifest (${absScenePath})`);
  if (rawScene.schema !== 'gerry.scene/1') {
    throw new Error(`Unsupported scene schema in ${absScenePath}: expected "gerry.scene/1", got ${JSON.stringify(rawScene.schema)}`);
  }

  const normalizedManifest = cloneJsonValue(rawScene);
  const logicalKeys = collectLogicalAssetKeys(normalizedManifest);

  /** @type {Map<string, { path: string, absPath: string, data: Uint8Array, roleCode: number, refCount: number, originalRefs: string[] }>} */
  const assetMap = new Map();
  /** @type {Set<string>} */
  const visitedVatJson = new Set();
  let totalRefsSeen = 0;
  let runningAssetBytes = 0;

  const trackAssetPayloadSize = (byteLen, bundlePath) => {
    // 1 for manifest + collected entries must respect maxEntryCount and maxTotalBytes
    if (assetMap.size + 2 > maxEntryCount) {
      throw new Error(
        `Scene bundle entry count exceeds maxEntryCount (${assetMap.size + 2} > ${maxEntryCount}) at '${bundlePath}'.`,
      );
    }
    runningAssetBytes += align16(byteLen);
    if (runningAssetBytes > maxTotalBytes) {
      throw new Error(
        `Scene bundle cumulative asset bytes exceed maxTotalBytes (${runningAssetBytes} > ${maxTotalBytes} B) at '${bundlePath}'.`,
      );
    }
  };

  const registerFileRef = (rawRef, baseDir, label, defaultRole = GSCNB_ROLE.ASSET) => {
    totalRefsSeen += 1;
    const resolved = resolveBoundedAssetRef(rawRef, baseDir, rootDir, label);
    if (!resolved) {
      return rawRef;
    }

    const { absPath, bundlePath, suffix, originalRef } = resolved;
    const roleCode = inferRoleForPath(bundlePath, defaultRole);
    let record = assetMap.get(bundlePath);
    if (!record) {
      const data = new Uint8Array(readFileSync(absPath));
      trackAssetPayloadSize(data.byteLength, bundlePath);
      record = {
        path: bundlePath,
        absPath,
        data,
        roleCode,
        refCount: 0,
        originalRefs: [],
      };
      assetMap.set(bundlePath, record);
    }
    record.refCount += 1;
    if (!record.originalRefs.includes(originalRef)) {
      record.originalRefs.push(originalRef);
    }

    // Recursively inspect & pack referenced VAT metadata files (`mesh.file`, `textures.position.file`, `textures.normal.file`)
    if (bundlePath.toLowerCase().endsWith('.vat.json') && !visitedVatJson.has(bundlePath)) {
      visitedVatJson.add(bundlePath);
      let vatMeta;
      try {
        vatMeta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.data));
      } catch (err) {
        throw new Error(
          `Invalid VAT JSON in ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!isPlainObject(vatMeta)) {
        throw new Error(`VAT manifest must be a JSON object: ${absPath}`);
      }
      assertNoPrototypePollution(vatMeta, `VAT manifest (${absPath})`);
      const vatDir = dirname(absPath);
      const vatClone = cloneJsonValue(vatMeta);
      let vatMutated = false;

      const normalizeVatSubRef = (obj, field, subLabel, subRole) => {
        if (!isPlainObject(obj) || obj[field] === undefined || obj[field] === null) return;
        const resolvedSub = resolveBoundedAssetRef(obj[field], vatDir, rootDir, subLabel);
        if (!resolvedSub) return;
        totalRefsSeen += 1;
        const existingSub = assetMap.get(resolvedSub.bundlePath);
        if (!existingSub) {
          const subData = new Uint8Array(readFileSync(resolvedSub.absPath));
          trackAssetPayloadSize(subData.byteLength, resolvedSub.bundlePath);
          assetMap.set(resolvedSub.bundlePath, {
            path: resolvedSub.bundlePath,
            absPath: resolvedSub.absPath,
            data: subData,
            roleCode: inferRoleForPath(resolvedSub.bundlePath, subRole),
            refCount: 1,
            originalRefs: [resolvedSub.originalRef],
          });
        } else {
          existingSub.refCount += 1;
          if (!existingSub.originalRefs.includes(resolvedSub.originalRef)) {
            existingSub.originalRefs.push(resolvedSub.originalRef);
          }
        }
        // Keep VAT sub-ref normalized relative to VAT dir if within same subdir, or canonical POSIX
        const relInsideVat = relative(vatDir, resolvedSub.absPath).replace(/\\/g, '/');
        const normalizedSubVal = `${relInsideVat}${resolvedSub.suffix}`;
        if (obj[field] !== normalizedSubVal) {
          obj[field] = normalizedSubVal;
          vatMutated = true;
        }
      };

      normalizeVatSubRef(vatClone.mesh, 'file', `${bundlePath}.mesh.file`, GSCNB_ROLE.MESH);
      if (isPlainObject(vatClone.textures)) {
        normalizeVatSubRef(vatClone.textures.position, 'file', `${bundlePath}.textures.position.file`, GSCNB_ROLE.TEXTURE);
        normalizeVatSubRef(vatClone.textures.normal, 'file', `${bundlePath}.textures.normal.file`, GSCNB_ROLE.TEXTURE);
      }
      if (vatMutated) {
        record.data = new TextEncoder().encode(`${JSON.stringify(vatClone, null, 2)}\n`);
      }
    }

    return `${bundlePath}${suffix}`;
  };

  const rewriteField = (obj, field, label, defaultRole = GSCNB_ROLE.ASSET) => {
    if (!isPlainObject(obj) || obj[field] === undefined || obj[field] === null) return;
    if (typeof obj[field] !== 'string') {
      throw new Error(`${label}.${field} must be a string`);
    }
    obj[field] = registerFileRef(obj[field], sceneDir, `${label}.${field}`, defaultRole);
  };

  const rewriteMaterialFields = (mat, label) => {
    if (!isPlainObject(mat)) return;
    for (const field of [
      'albedoMapUrl',
      'normalMapUrl',
      'ormMapUrl',
      'emissiveMapUrl',
      'albedoUrl',
      'normalUrl',
      'ormUrl',
      'emissiveUrl',
    ]) {
      if (mat[field] !== undefined && mat[field] !== null) {
        rewriteField(mat, field, label, GSCNB_ROLE.TEXTURE);
      }
    }
  };

  // 1. Collision (.gcol)
  if (normalizedManifest.gcol !== undefined && normalizedManifest.gcol !== null) {
    if (!logicalKeys.has(normalizedManifest.gcol)) {
      rewriteField(normalizedManifest, 'gcol', 'scene', GSCNB_ROLE.COLLISION);
    }
  }
  if (typeof normalizedManifest.collision === 'string') {
    if (!logicalKeys.has(normalizedManifest.collision)) {
      normalizedManifest.collision = registerFileRef(
        normalizedManifest.collision,
        sceneDir,
        'collision',
        GSCNB_ROLE.COLLISION,
      );
    }
  } else if (isPlainObject(normalizedManifest.collision)) {
    for (const field of ['gcol', 'gcolUrl', 'url', 'path', 'file']) {
      if (normalizedManifest.collision[field] !== undefined && normalizedManifest.collision[field] !== null) {
        if (!logicalKeys.has(normalizedManifest.collision[field])) {
          rewriteField(normalizedManifest.collision, field, 'collision', GSCNB_ROLE.COLLISION);
        }
      }
    }
  }

  // 2. Environment IBL & Grading LUT
  if (isPlainObject(normalizedManifest.environment)) {
    for (const field of ['iblUrl', 'envMapUrl', 'skyboxUrl']) {
      if (normalizedManifest.environment[field] !== undefined && normalizedManifest.environment[field] !== null) {
        rewriteField(normalizedManifest.environment, field, 'environment', GSCNB_ROLE.ENVIRONMENT);
      }
    }
    if (
      isPlainObject(normalizedManifest.environment.post?.grade) &&
      normalizedManifest.environment.post.grade.lutUrl !== undefined &&
      normalizedManifest.environment.post.grade.lutUrl !== null
    ) {
      rewriteField(
        normalizedManifest.environment.post.grade,
        'lutUrl',
        'environment.post.grade',
        GSCNB_ROLE.ENVIRONMENT,
      );
    }
  }

  // 3. Static Chunks & LODs
  if (Array.isArray(normalizedManifest.staticChunks)) {
    for (let i = 0; i < normalizedManifest.staticChunks.length; i++) {
      const chunk = normalizedManifest.staticChunks[i];
      if (!isPlainObject(chunk)) continue;
      if (chunk.url !== undefined && chunk.url !== null) {
        rewriteField(chunk, 'url', `staticChunks[${i}]`, GSCNB_ROLE.MESH);
      }
      if (Array.isArray(chunk.lodUrls)) {
        for (let j = 0; j < chunk.lodUrls.length; j++) {
          if (chunk.lodUrls[j] !== undefined && chunk.lodUrls[j] !== null) {
            chunk.lodUrls[j] = registerFileRef(
              chunk.lodUrls[j],
              sceneDir,
              `staticChunks[${i}].lodUrls[${j}]`,
              GSCNB_ROLE.MESH,
            );
          }
        }
      }
    }
  }

  // 4. Decals Atlas
  if (isPlainObject(normalizedManifest.decals) && isPlainObject(normalizedManifest.decals.atlas)) {
    const atlas = normalizedManifest.decals.atlas;
    for (const field of ['albedoUrl', 'normalUrl', 'ormUrl']) {
      if (atlas[field] !== undefined && atlas[field] !== null) {
        rewriteField(atlas, field, 'decals.atlas', GSCNB_ROLE.TEXTURE);
      }
    }
  }

  // 5. Assets catalog (structured shapes / vatArchetypes / heroArchetypes / sounds AND flat assets map)
  if (isPlainObject(normalizedManifest.assets)) {
    const assets = normalizedManifest.assets;
    for (const [key, value] of Object.entries(assets)) {
      if (key === 'shapes' && (isPlainObject(value) || Array.isArray(value))) {
        const items = Array.isArray(value)
          ? value.map((v, idx) => [String(idx), v])
          : Object.entries(value);
        for (const [shapeKey, shapeSpec] of items) {
          const label = `assets.shapes[${shapeKey}]`;
          if (typeof shapeSpec === 'string') {
            const rewritten = registerFileRef(shapeSpec, sceneDir, label, GSCNB_ROLE.MESH);
            if (Array.isArray(value)) value[Number(shapeKey)] = rewritten;
            else value[shapeKey] = rewritten;
          } else if (isPlainObject(shapeSpec)) {
            for (const f of ['url', 'path', 'file', 'mesh', 'meshUrl']) {
              if (shapeSpec[f] !== undefined && shapeSpec[f] !== null) {
                rewriteField(shapeSpec, f, label, GSCNB_ROLE.MESH);
              }
            }
            for (const f of ['gcol', 'gcolUrl']) {
              if (shapeSpec[f] !== undefined && shapeSpec[f] !== null) {
                rewriteField(shapeSpec, f, label, GSCNB_ROLE.COLLISION);
              }
            }
            rewriteMaterialFields(shapeSpec.material, `${label}.material`);
          }
        }
        continue;
      }

      if (key === 'vatArchetypes' && (isPlainObject(value) || Array.isArray(value))) {
        const items = Array.isArray(value)
          ? value.map((v, idx) => [String(idx), v])
          : Object.entries(value);
        for (const [vatKey, vatSpec] of items) {
          const label = `assets.vatArchetypes[${vatKey}]`;
          if (typeof vatSpec === 'string') {
            const rewritten = registerFileRef(vatSpec, sceneDir, label, GSCNB_ROLE.VAT_JSON);
            if (Array.isArray(value)) value[Number(vatKey)] = rewritten;
            else value[vatKey] = rewritten;
          } else if (isPlainObject(vatSpec)) {
            for (const f of ['vatJsonUrl', 'vat', 'url', 'path', 'file']) {
              if (vatSpec[f] !== undefined && vatSpec[f] !== null) {
                rewriteField(vatSpec, f, label, GSCNB_ROLE.VAT_JSON);
              }
            }
            for (const f of ['meshUrl', 'mesh']) {
              if (vatSpec[f] !== undefined && vatSpec[f] !== null) {
                rewriteField(vatSpec, f, label, GSCNB_ROLE.MESH);
              }
            }
            for (const f of ['posKtx2Url', 'nrmKtx2Url', 'albedoUrl', 'normalUrl', 'ormUrl', 'emissiveUrl']) {
              if (vatSpec[f] !== undefined && vatSpec[f] !== null) {
                rewriteField(vatSpec, f, label, GSCNB_ROLE.TEXTURE);
              }
            }
            rewriteMaterialFields(vatSpec.material, `${label}.material`);
          }
        }
        continue;
      }

      if (key === 'heroArchetypes' && (isPlainObject(value) || Array.isArray(value))) {
        const items = Array.isArray(value)
          ? value.map((v, idx) => [String(idx), v])
          : Object.entries(value);
        for (const [heroKey, heroSpec] of items) {
          const label = `assets.heroArchetypes[${heroKey}]`;
          if (typeof heroSpec === 'string') {
            const rewritten = registerFileRef(heroSpec, sceneDir, label, GSCNB_ROLE.MESH);
            if (Array.isArray(value)) value[Number(heroKey)] = rewritten;
            else value[heroKey] = rewritten;
          } else if (isPlainObject(heroSpec)) {
            for (const f of ['url', 'path', 'file', 'meshUrl', 'mesh', 'rigUrl']) {
              if (heroSpec[f] !== undefined && heroSpec[f] !== null) {
                rewriteField(heroSpec, f, label, GSCNB_ROLE.MESH);
              }
            }
            for (const f of ['vatJsonUrl', 'vat']) {
              if (heroSpec[f] !== undefined && heroSpec[f] !== null) {
                rewriteField(heroSpec, f, label, GSCNB_ROLE.VAT_JSON);
              }
            }
            for (const f of ['albedoUrl', 'normalUrl', 'ormUrl', 'emissiveUrl']) {
              if (heroSpec[f] !== undefined && heroSpec[f] !== null) {
                rewriteField(heroSpec, f, label, GSCNB_ROLE.TEXTURE);
              }
            }
            rewriteMaterialFields(heroSpec.material, `${label}.material`);
          }
        }
        continue;
      }

      if (key === 'sounds' && (isPlainObject(value) || Array.isArray(value))) {
        const items = Array.isArray(value)
          ? value.map((v, idx) => [String(idx), v])
          : Object.entries(value);
        for (const [sndKey, sndSpec] of items) {
          const label = `assets.sounds[${sndKey}]`;
          if (typeof sndSpec === 'string') {
            const rewritten = registerFileRef(sndSpec, sceneDir, label, GSCNB_ROLE.AUDIO);
            if (Array.isArray(value)) value[Number(sndKey)] = rewritten;
            else value[sndKey] = rewritten;
          } else if (isPlainObject(sndSpec)) {
            for (const f of ['url', 'path', 'file']) {
              if (sndSpec[f] !== undefined && sndSpec[f] !== null) {
                rewriteField(sndSpec, f, label, GSCNB_ROLE.AUDIO);
              }
            }
          }
        }
        continue;
      }

      // Flat assets[key] compatibility
      const flatLabel = `assets.${key}`;
      if (typeof value === 'string') {
        assets[key] = registerFileRef(value, sceneDir, flatLabel, GSCNB_ROLE.ASSET);
      } else if (isPlainObject(value)) {
        for (const f of ['url', 'path', 'file', 'src', 'mesh', 'meshUrl']) {
          if (value[f] !== undefined && value[f] !== null) {
            rewriteField(value, f, flatLabel, GSCNB_ROLE.MESH);
          }
        }
        for (const f of ['vat', 'vatJsonUrl']) {
          if (value[f] !== undefined && value[f] !== null) {
            rewriteField(value, f, flatLabel, GSCNB_ROLE.VAT_JSON);
          }
        }
        for (const f of ['gcol', 'gcolUrl']) {
          if (value[f] !== undefined && value[f] !== null) {
            rewriteField(value, f, flatLabel, GSCNB_ROLE.COLLISION);
          }
        }
        for (const f of ['audio']) {
          if (value[f] !== undefined && value[f] !== null) {
            rewriteField(value, f, flatLabel, GSCNB_ROLE.AUDIO);
          }
        }
        for (const f of [
          'texture',
          'posKtx2Url',
          'nrmKtx2Url',
          'albedoUrl',
          'normalUrl',
          'ormUrl',
          'emissiveUrl',
        ]) {
          if (value[f] !== undefined && value[f] !== null) {
            rewriteField(value, f, flatLabel, GSCNB_ROLE.TEXTURE);
          }
        }
        if (Array.isArray(value.textures)) {
          for (let t = 0; t < value.textures.length; t++) {
            if (typeof value.textures[t] === 'string') {
              value.textures[t] = registerFileRef(
                value.textures[t],
                sceneDir,
                `${flatLabel}.textures[${t}]`,
                GSCNB_ROLE.TEXTURE,
              );
            }
          }
        } else if (isPlainObject(value.textures)) {
          for (const tk of Object.keys(value.textures)) {
            if (typeof value.textures[tk] === 'string') {
              rewriteField(value.textures, tk, `${flatLabel}.textures`, GSCNB_ROLE.TEXTURE);
            }
          }
        }
        rewriteMaterialFields(value.material, `${flatLabel}.material`);
      }
    }
  }

  // 6. Entities direct path refs (excluding logical asset key strings)
  if (Array.isArray(normalizedManifest.entities)) {
    for (let i = 0; i < normalizedManifest.entities.length; i++) {
      const entity = normalizedManifest.entities[i];
      if (!isPlainObject(entity)) continue;
      for (const f of ['mesh', 'meshUrl']) {
        if (looksLikeAssetFilePath(entity[f], logicalKeys)) {
          rewriteField(entity, f, `entities[${i}]`, GSCNB_ROLE.MESH);
        }
      }
      for (const f of ['vat', 'vatUrl', 'vatJsonUrl']) {
        if (looksLikeAssetFilePath(entity[f], logicalKeys)) {
          rewriteField(entity, f, `entities[${i}]`, GSCNB_ROLE.VAT_JSON);
        }
      }
      for (const f of ['gcol', 'gcolUrl']) {
        if (looksLikeAssetFilePath(entity[f], logicalKeys)) {
          rewriteField(entity, f, `entities[${i}]`, GSCNB_ROLE.COLLISION);
        }
      }
    }
  }

  // 7. Audio emitters
  if (isPlainObject(normalizedManifest.audio) && Array.isArray(normalizedManifest.audio.emitters)) {
    for (let i = 0; i < normalizedManifest.audio.emitters.length; i++) {
      const emitter = normalizedManifest.audio.emitters[i];
      if (!isPlainObject(emitter)) continue;
      for (const f of ['url', 'path', 'file']) {
        if (emitter[f] !== undefined && emitter[f] !== null) {
          rewriteField(emitter, f, `audio.emitters[${i}]`, GSCNB_ROLE.AUDIO);
        }
      }
    }
  }

  const assets = Array.from(assetMap.values());
  return {
    scenePath: absScenePath,
    rootDir,
    manifest: normalizedManifest,
    assets,
    totalRefsSeen,
    deduplicatedCount: Math.max(0, totalRefsSeen - assets.length),
  };
}

/**
 * Cook a `.gscene.json` manifest and all bounded referenced relative assets into a `.gscnb` container file.
 *
 * @param {string} scenePath
 * @param {string} outPath
 * @param {{ rootDir?: string, checkOnly?: boolean }} [options]
 */
export function cookSceneBundleFile(scenePath, outPath, options = {}) {
  const absOutPath = resolve(outPath);
  const collected = collectSceneBundleInputs(scenePath, options);

  const bundleBytes = buildSceneBundle({
    manifest: collected.manifest,
    entries: collected.assets.map((asset) => ({
      path: asset.path,
      data: asset.data,
      role: asset.roleCode,
    })),
    maxTotalBytes: options.maxTotalBytes,
    maxEntryCount: options.maxEntryCount,
  });

  if (!options.checkOnly) {
    mkdirSync(dirname(absOutPath), { recursive: true });
    writeFileSync(absOutPath, bundleBytes);
  }

  const summary = inspectSceneBundle(bundleBytes, {
    maxTotalBytes: options.maxTotalBytes,
    maxEntryCount: options.maxEntryCount,
  });
  return {
    ...summary,
    outPath: absOutPath,
    scenePath: collected.scenePath,
    rootDir: collected.rootDir,
    assetCount: collected.assets.length,
    totalRefsSeen: collected.totalRefsSeen,
    deduplicatedRefs: collected.deduplicatedCount,
    wroteFile: !options.checkOnly,
  };
}
