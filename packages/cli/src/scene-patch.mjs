import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { atomicWriteFile, sha256Buffer } from './fs-utils.mjs';
import { inspectSceneObject } from './inspect.mjs';
import {
  isPathWithinRoot,
  loadManifestShapeNamesPassive,
  resolveCanonicalPath,
  validateSceneDocument,
} from './scene-validator.mjs';

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SUPPORTED_PATCH_OPS = new Set([
  'upsert_entity',
  'remove_entity',
  'move_entity',
  'set_static_chunk',
  'set_light',
  'set_camera',
  'set_audio_emitter',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recursively rejects `__proto__`, `constructor`, and `prototype` own/custom-proto keys
 * to prevent prototype pollution from untrusted agent or JSON payloads.
 */
export function assertNoPrototypePollution(value, ptr = '/') {
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoPrototypePollution(value[i], `${ptr}/${i}`);
    }
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`Refusing non-plain object prototype at '${ptr}' (prototype pollution guard).`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new Error(`Refusing forbidden property key '${key}' at '${ptr}' (prototype pollution guard).`);
    }
    assertNoPrototypePollution(value[key], `${ptr === '/' ? '' : ptr}/${key}`);
  }
}

function safeCloneJson(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => safeCloneJson(item));
  }
  const out = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new Error(`Refusing forbidden property key '${key}' (prototype pollution guard).`);
    }
    out[key] = safeCloneJson(value[key]);
  }
  return out;
}

function assertValidId(id, label) {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error(`${label} requires a non-empty string 'id'.`);
  }
  if (FORBIDDEN_PROTO_KEYS.has(id)) {
    throw new Error(`Refusing forbidden ${label} id '${id}' (prototype pollution guard).`);
  }
  return id;
}

function assertVec3(vec, label) {
  if (
    !Array.isArray(vec) ||
    vec.length !== 3 ||
    !vec.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    throw new Error(`${label} must be finite [x, y, z].`);
  }
  return [vec[0], vec[1], vec[2]];
}

function applySingleOperation(scene, rawOp, index) {
  if (!isPlainObject(rawOp)) {
    throw new Error(`Patch operation at index ${index} must be a plain object.`);
  }
  const opName = rawOp.op ?? rawOp.type;
  if (typeof opName !== 'string' || !SUPPORTED_PATCH_OPS.has(opName)) {
    throw new Error(
      `Unsupported scene patch op '${String(opName)}' at index ${index}. Supported: ${[...SUPPORTED_PATCH_OPS].join(', ')}.`,
    );
  }

  if (opName === 'upsert_entity') {
    const fromNested = isPlainObject(rawOp.entity);
    const payload = fromNested ? safeCloneJson(rawOp.entity) : safeCloneJson(rawOp);
    if (!fromNested) {
      delete payload.op;
      delete payload.type;
      delete payload.merge;
      delete payload.replace;
      delete payload.index;
    }
    const id = assertValidId(payload.id ?? rawOp.id, 'upsert_entity');
    payload.id = id;
    if (!Array.isArray(scene.entities)) {
      scene.entities = [];
    }
    const existingIdx = scene.entities.findIndex((e) => isPlainObject(e) && e.id === id);
    if (existingIdx >= 0) {
      if (rawOp.replace === true || rawOp.merge === false) {
        scene.entities[existingIdx] = payload;
      } else {
        scene.entities[existingIdx] = { ...scene.entities[existingIdx], ...payload };
      }
      return { op: opName, id, action: 'updated', index: existingIdx };
    }
    if (Number.isInteger(rawOp.index) && rawOp.index >= 0 && rawOp.index <= scene.entities.length) {
      scene.entities.splice(rawOp.index, 0, payload);
      return { op: opName, id, action: 'inserted', index: rawOp.index };
    }
    scene.entities.push(payload);
    return { op: opName, id, action: 'inserted', index: scene.entities.length - 1 };
  }

  if (opName === 'remove_entity') {
    const id = assertValidId(rawOp.id ?? rawOp.entity?.id, 'remove_entity');
    if (!Array.isArray(scene.entities)) {
      if (rawOp.ignoreMissing) return { op: opName, id, action: 'noop' };
      throw new Error(`Cannot remove entity '${id}': scene has no entities array.`);
    }
    const idx = scene.entities.findIndex((e) => isPlainObject(e) && e.id === id);
    if (idx < 0) {
      if (rawOp.ignoreMissing) return { op: opName, id, action: 'noop' };
      throw new Error(`Entity '${id}' not found for remove_entity.`);
    }
    scene.entities.splice(idx, 1);
    return { op: opName, id, action: 'removed', index: idx };
  }

  if (opName === 'move_entity') {
    const id = assertValidId(rawOp.id ?? rawOp.entity?.id, 'move_entity');
    if (!Array.isArray(scene.entities)) {
      throw new Error(`Cannot move entity '${id}': scene has no entities array.`);
    }
    const ent = scene.entities.find((e) => isPlainObject(e) && e.id === id);
    if (!ent) {
      throw new Error(`Entity '${id}' not found for move_entity.`);
    }
    if (rawOp.position !== undefined) {
      ent.position = assertVec3(rawOp.position, 'move_entity.position');
    } else if (rawOp.delta !== undefined) {
      const delta = assertVec3(rawOp.delta, 'move_entity.delta');
      const prev = Array.isArray(ent.position) && ent.position.length === 3 ? ent.position : [0, 0, 0];
      ent.position = [prev[0] + delta[0], prev[1] + delta[1], prev[2] + delta[2]];
    } else {
      throw new Error("move_entity requires 'position' or 'delta'.");
    }
    if (rawOp.rotation !== undefined) {
      if (
        !Array.isArray(rawOp.rotation) ||
        rawOp.rotation.length !== 4 ||
        !rawOp.rotation.every((n) => typeof n === 'number' && Number.isFinite(n))
      ) {
        throw new Error('move_entity.rotation must be finite [qx, qy, qz, qw].');
      }
      ent.rotation = [...rawOp.rotation];
    }
    if (rawOp.scale !== undefined) {
      ent.scale = safeCloneJson(rawOp.scale);
    }
    return { op: opName, id, action: 'moved', position: ent.position };
  }

  if (opName === 'set_static_chunk') {
    const fromNested = isPlainObject(rawOp.chunk);
    const chunk = fromNested ? safeCloneJson(rawOp.chunk) : safeCloneJson(rawOp);
    if (!fromNested) {
      delete chunk.op;
      delete chunk.type;
      delete chunk.remove;
    }
    const id = assertValidId(chunk.id ?? rawOp.id, 'set_static_chunk');
    chunk.id = id;
    if (!Array.isArray(scene.staticChunks)) {
      scene.staticChunks = [];
    }
    const idx = scene.staticChunks.findIndex((c) => isPlainObject(c) && c.id === id);
    if (rawOp.remove === true) {
      if (idx >= 0) scene.staticChunks.splice(idx, 1);
      return { op: opName, id, action: idx >= 0 ? 'removed' : 'noop' };
    }
    if (idx >= 0) {
      scene.staticChunks[idx] = { ...scene.staticChunks[idx], ...chunk };
      return { op: opName, id, action: 'updated', index: idx };
    }
    scene.staticChunks.push(chunk);
    return { op: opName, id, action: 'inserted', index: scene.staticChunks.length - 1 };
  }

  if (opName === 'set_light') {
    const fromNested = isPlainObject(rawOp.light);
    const light = fromNested ? safeCloneJson(rawOp.light) : safeCloneJson(rawOp);
    if (!fromNested) {
      delete light.op;
      delete light.type;
      delete light.remove;
      delete light.index;
    }
    if (rawOp.lightType !== undefined && light.type === undefined) {
      light.type = rawOp.lightType;
    }
    if (!Array.isArray(scene.lights)) {
      scene.lights = [];
    }
    const targetId = light.id ?? rawOp.id;
    let idx = -1;
    if (typeof targetId === 'string' && targetId.length > 0) {
      assertValidId(targetId, 'set_light');
      light.id = targetId;
      idx = scene.lights.findIndex((l) => isPlainObject(l) && l.id === targetId);
    } else if (Number.isInteger(rawOp.index) && rawOp.index >= 0 && rawOp.index < scene.lights.length) {
      idx = rawOp.index;
    }
    if (rawOp.remove === true) {
      if (idx >= 0) scene.lights.splice(idx, 1);
      return { op: opName, id: targetId ?? idx, action: idx >= 0 ? 'removed' : 'noop' };
    }
    if (idx >= 0) {
      scene.lights[idx] = { ...scene.lights[idx], ...light };
      return { op: opName, id: targetId ?? idx, action: 'updated', index: idx };
    }
    scene.lights.push(light);
    return { op: opName, id: targetId ?? scene.lights.length - 1, action: 'inserted', index: scene.lights.length - 1 };
  }

  if (opName === 'set_camera') {
    const fromNested = isPlainObject(rawOp.camera);
    const camera = fromNested ? safeCloneJson(rawOp.camera) : safeCloneJson(rawOp);
    if (!fromNested) {
      delete camera.op;
      delete camera.type;
      delete camera.target;
      delete camera.waypointIndex;
    }
    if (!isPlainObject(scene.cameras)) {
      scene.cameras = {};
    }
    const target = rawOp.target === 'waypoint' || rawOp.waypointIndex !== undefined ? 'waypoint' : 'main';
    if (target === 'main') {
      scene.cameras.main = { ...(isPlainObject(scene.cameras.main) ? scene.cameras.main : {}), ...camera };
      return { op: opName, target: 'main', action: 'updated' };
    }
    if (!Array.isArray(scene.cameras.waypoints)) {
      scene.cameras.waypoints = [];
    }
    const wpIdx = rawOp.waypointIndex;
    if (Number.isInteger(wpIdx) && wpIdx >= 0 && wpIdx < scene.cameras.waypoints.length) {
      scene.cameras.waypoints[wpIdx] = { ...scene.cameras.waypoints[wpIdx], ...camera };
      return { op: opName, target: 'waypoint', index: wpIdx, action: 'updated' };
    }
    scene.cameras.waypoints.push(camera);
    return { op: opName, target: 'waypoint', index: scene.cameras.waypoints.length - 1, action: 'inserted' };
  }

  if (opName === 'set_audio_emitter') {
    const fromNested = isPlainObject(rawOp.emitter);
    const emitter = fromNested ? safeCloneJson(rawOp.emitter) : safeCloneJson(rawOp);
    if (!fromNested) {
      delete emitter.op;
      delete emitter.type;
      delete emitter.remove;
    }
    const id = assertValidId(emitter.id ?? rawOp.id, 'set_audio_emitter');
    emitter.id = id;
    if (!isPlainObject(scene.audio)) {
      scene.audio = {};
    }
    if (isPlainObject(scene.audio.emitters)) {
      if (rawOp.remove === true) {
        const existed = Object.prototype.hasOwnProperty.call(scene.audio.emitters, id);
        delete scene.audio.emitters[id];
        return { op: opName, id, action: existed ? 'removed' : 'noop' };
      }
      const prev = isPlainObject(scene.audio.emitters[id]) ? scene.audio.emitters[id] : {};
      scene.audio.emitters[id] = { ...prev, ...emitter };
      return { op: opName, id, action: Object.keys(prev).length > 0 ? 'updated' : 'inserted' };
    }
    if (!Array.isArray(scene.audio.emitters)) {
      scene.audio.emitters = [];
    }
    const idx = scene.audio.emitters.findIndex((e) => isPlainObject(e) && e.id === id);
    if (rawOp.remove === true) {
      if (idx >= 0) scene.audio.emitters.splice(idx, 1);
      return { op: opName, id, action: idx >= 0 ? 'removed' : 'noop' };
    }
    if (idx >= 0) {
      scene.audio.emitters[idx] = { ...scene.audio.emitters[idx], ...emitter };
      return { op: opName, id, action: 'updated', index: idx };
    }
    scene.audio.emitters.push(emitter);
    return { op: opName, id, action: 'inserted', index: scene.audio.emitters.length - 1 };
  }

  throw new Error(`Unhandled patch op '${opName}'.`);
}

function deduplicateDiagnostics(diags) {
  const seen = new Set();
  const out = [];
  for (const d of diags) {
    const key = `${d.severity}|${d.code}|${d.path}|${d.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

/**
 * Atomically patches a `.gscene.json` file with prototype-pollution protection,
 * `--root` confinement, pre-write `validateSceneDocument` + `inspectAssetOrScene`
 * SAT overlap checking, and `dryRun` support.
 */
export async function patchSceneFile(scenePathRaw, operations, options = {}) {
  if (typeof scenePathRaw !== 'string' || scenePathRaw.trim().length === 0) {
    throw new Error('Missing required scene file path (<scene.gscene.json>).');
  }
  if (CONTROL_CHAR_RE.test(scenePathRaw) || scenePathRaw.startsWith('-')) {
    throw new Error(`Refusing unsafe scene path '${scenePathRaw}'.`);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const absScenePath = resolve(cwd, scenePathRaw);
  if (options.root !== undefined) {
    if (typeof options.root !== 'string' || options.root.trim().length === 0 || CONTROL_CHAR_RE.test(options.root)) {
      throw new Error('Invalid --root directory path.');
    }
  }
  const rootDir = resolveCanonicalPath(
    options.root ? resolve(cwd, options.root) : dirname(absScenePath),
  );

  if (options.root && (!existsSync(rootDir) || !statSync(rootDir).isDirectory())) {
    throw new Error(`--root directory not found: '${rootDir}'.`);
  }
  if (!isPathWithinRoot(absScenePath, rootDir)) {
    throw new Error(
      `Refusing scene patch escaping --root boundary (${rootDir}): ${absScenePath}`,
    );
  }
  if (!existsSync(absScenePath) || !statSync(absScenePath).isFile()) {
    throw new Error(`Scene file not found: '${absScenePath}'.`);
  }

  const opsList = Array.isArray(operations) ? operations : [operations];
  if (opsList.length === 0) {
    throw new Error('patchSceneFile requires at least one patch operation.');
  }
  assertNoPrototypePollution(opsList, '/ops');

  const rawText = readFileSync(absScenePath, 'utf8');
  let originalScene;
  try {
    originalScene = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Failed to parse scene JSON '${absScenePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  assertNoPrototypePollution(originalScene, '/scene');

  const patchedScene = safeCloneJson(originalScene);
  const appliedOps = [];
  for (let i = 0; i < opsList.length; i++) {
    appliedOps.push(applySingleOperation(patchedScene, opsList[i], i));
  }

  const strict = Boolean(options.strict);
  const rejectOverlaps = Boolean(options.rejectOverlaps);
  let manifestShapes = options.manifestShapes;
  if (!manifestShapes && typeof options.manifest === 'string' && options.manifest.length > 0) {
    manifestShapes = loadManifestShapeNamesPassive(options.manifest, rootDir);
  }

  const validation = validateSceneDocument(patchedScene, {
    rootDir,
    sceneDir: dirname(absScenePath),
    strict,
    manifestShapes,
  });

  const satInspect = await inspectSceneObject(patchedScene, {
    rootDir,
    sceneDir: dirname(absScenePath),
    strict,
    manifest: options.manifest,
    manifestShapes,
    compact: true,
  });

  const rawCombinedDiags = deduplicateDiagnostics([
    ...validation.diagnostics,
    ...satInspect.diagnostics,
  ]);
  const diagnostics = rawCombinedDiags.map((d) => {
    if (
      rejectOverlaps &&
      d.severity === 'warn' &&
      (d.code === 'GE_INSPECT_ENTITY_GCOL_OVERLAP' || d.code === 'GE_INSPECT_STATIC_OVERLAP')
    ) {
      return { ...d, severity: 'error', promotedFromOverlapGuard: true };
    }
    return d;
  });

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warn').length;
  const ok = errorCount === 0;

  const formattedOut = `${JSON.stringify(patchedScene, null, 2)}\n`;
  const beforeSha256 = sha256Buffer(Buffer.from(rawText, 'utf8'));
  const afterSha256 = sha256Buffer(Buffer.from(formattedOut, 'utf8'));
  const dryRun = Boolean(options.dryRun);
  const wroteFile = !dryRun && ok;

  if (wroteFile) {
    atomicWriteFile(absScenePath, formattedOut);
  }

  return {
    ok,
    dryRun,
    wroteFile,
    strict,
    scenePath: resolveCanonicalPath(absScenePath),
    rootDir,
    beforeSha256,
    afterSha256,
    changed: beforeSha256 !== afterSha256,
    appliedOps,
    errorCount,
    warningCount,
    diagnostics,
    summary: {
      entityCount: Array.isArray(patchedScene.entities) ? patchedScene.entities.length : 0,
      staticChunkCount: Array.isArray(patchedScene.staticChunks) ? patchedScene.staticChunks.length : 0,
      lightCount: Array.isArray(patchedScene.lights) ? patchedScene.lights.length : 0,
      staticOverlapCount: satInspect.summary.staticOverlapCount ?? 0,
      uncoveredStaticMeshCount: satInspect.summary.uncoveredStaticMeshCount ?? 0,
      ghostColliderCount: satInspect.summary.ghostColliderCount ?? 0,
    },
  };
}
