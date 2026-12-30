import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalizeJson } from './json-envelope.mjs';
import {
  isPathWithinRoot,
  loadSchema,
  resolveCanonicalPath,
  validateAgainstSchema,
} from './scene-validator.mjs';

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function loadTraceInput(input, label, rootDir, cwd) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return { trace: input, sourcePath: null };
  }
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error(`Missing ${label} trace path or object.`);
  }
  if (CONTROL_CHAR_RE.test(input) || input.startsWith('-')) {
    throw new Error(`Refusing invalid ${label} trace path '${input}'.`);
  }
  const absPath = resolve(cwd, input);
  if (rootDir && !isPathWithinRoot(absPath, rootDir)) {
    throw new Error(`Refusing ${label} trace escaping --root boundary (${rootDir}): ${absPath}`);
  }
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    throw new Error(`${label} trace file not found: '${absPath}'.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Failed to parse ${label} trace JSON '${absPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { trace: parsed, sourcePath: resolveCanonicalPath(absPath) };
}

function validateTracePayload(trace, label) {
  const schema = loadSchema('gerry-trace.v1.schema.json');
  const res = validateAgainstSchema(trace, schema, {
    unknownPropertySeverity: 'error',
  });
  if (!res.ok) {
    const first = res.diagnostics[0];
    const err = new Error(
      `Invalid ${label} gerry.trace/1 (${first?.path ?? '/'}): ${first?.message ?? 'schema mismatch'}`,
    );
    err.diagnostics = res.diagnostics;
    throw err;
  }
}

function computeEntityPoseDeltas(entitiesA, entitiesB) {
  if (!Array.isArray(entitiesA) && !Array.isArray(entitiesB)) {
    return [];
  }
  const listA = Array.isArray(entitiesA) ? entitiesA : [];
  const listB = Array.isArray(entitiesB) ? entitiesB : [];

  const keyOf = (e) => (e?.sceneId ? `id:${e.sceneId}` : `ent:${e?.entity ?? e?.index}`);
  const posOf = (e) => {
    if (Array.isArray(e?.position) && e.position.length === 3) return e.position;
    if (typeof e?.x === 'number' && typeof e?.y === 'number' && typeof e?.z === 'number') {
      return [e.x, e.y, e.z];
    }
    return null;
  };

  const mapB = new Map();
  for (const eb of listB) {
    mapB.set(keyOf(eb), eb);
  }

  const seen = new Set();
  const deltas = [];
  for (const ea of listA) {
    const key = keyOf(ea);
    seen.add(key);
    const eb = mapB.get(key);
    const posA = posOf(ea);
    if (!eb) {
      deltas.push({
        id: ea?.sceneId ?? ea?.id ?? key,
        entity: ea?.entity ?? null,
        status: 'only_in_a',
        posA,
        posB: null,
        deltaM: null,
      });
      continue;
    }
    const posB = posOf(eb);
    if (posA && posB) {
      const dist = Math.hypot(posA[0] - posB[0], posA[1] - posB[1], posA[2] - posB[2]);
      if (dist > 1e-6) {
        deltas.push({
          id: ea?.sceneId ?? ea?.id ?? key,
          entity: ea?.entity ?? null,
          status: 'pose_mismatch',
          posA,
          posB,
          deltaM: Number(dist.toFixed(6)),
        });
      }
    }
  }
  for (const eb of listB) {
    const key = keyOf(eb);
    if (seen.has(key)) continue;
    deltas.push({
      id: eb?.sceneId ?? eb?.id ?? key,
      entity: eb?.entity ?? null,
      status: 'only_in_b',
      posA: null,
      posB: posOf(eb),
      deltaM: null,
    });
  }

  return deltas.sort((a, b) => {
    const da = a.deltaM ?? -1;
    const db = b.deltaM ?? -1;
    if (db !== da) return db - da;
    return String(a.id).localeCompare(String(b.id));
  });
}

function computeOracleDelta(oracleA, oracleB) {
  if (!oracleA && !oracleB) return null;
  const listA = Array.isArray(oracleA?.findings) ? oracleA.findings : [];
  const listB = Array.isArray(oracleB?.findings) ? oracleB.findings : [];
  const sig = (f) => `${f.category ?? ''}|${f.severity ?? ''}|${f.sceneId ?? ''}|${f.message ?? ''}`;
  const setA = new Set(listA.map(sig));
  const setB = new Set(listB.map(sig));
  return {
    countA: listA.length,
    countB: listB.length,
    onlyInA: listA.filter((f) => !setB.has(sig(f))),
    onlyInB: listB.filter((f) => !setA.has(sig(f))),
  };
}

/**
 * Deterministic structural & hash diff of two `gerry.trace/1` files or objects.
 * Reports metadata deltas, input tick divergence, checkpoint `stateHash` deltas,
 * `firstDivergingTick`, and optional entity pose / oracle deltas.
 */
export function diffTraces(traceAInput, traceBInput, options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const rootDir = options.root ? resolveCanonicalPath(resolve(cwd, options.root)) : null;

  const loadedA = loadTraceInput(traceAInput, 'traceA', rootDir, cwd);
  const loadedB = loadTraceInput(traceBInput, 'traceB', rootDir, cwd);

  validateTracePayload(loadedA.trace, 'traceA');
  validateTracePayload(loadedB.trace, 'traceB');

  const a = loadedA.trace;
  const b = loadedB.trace;

  const metadataFields = ['abiVersion', 'dim', 'seed', 'sceneHash', 'deterministicWasm'];
  const metadataDiffs = [];
  for (const field of metadataFields) {
    if (a[field] !== b[field]) {
      metadataDiffs.push({ field, a: a[field], b: b[field] });
    }
  }
  const metadataEqual = metadataDiffs.length === 0;

  // Compare input ticks deterministically
  const maxTicks = Math.max(a.ticks.length, b.ticks.length);
  const maxInputDiffs = Number.isInteger(options.maxInputDiffs) && options.maxInputDiffs > 0
    ? options.maxInputDiffs
    : 50;
  let firstInputDivergenceTick = null;
  let totalInputDiffs = 0;
  const inputDeltas = [];

  for (let i = 0; i < maxTicks; i++) {
    const ta = a.ticks[i] ?? null;
    const tb = b.ticks[i] ?? null;
    const canonA = JSON.stringify(canonicalizeJson(ta));
    const canonB = JSON.stringify(canonicalizeJson(tb));
    if (canonA !== canonB) {
      totalInputDiffs++;
      const tickNum = ta?.tick ?? tb?.tick ?? i;
      if (firstInputDivergenceTick === null || tickNum < firstInputDivergenceTick) {
        firstInputDivergenceTick = tickNum;
      }
      if (inputDeltas.length < maxInputDiffs) {
        inputDeltas.push({
          index: i,
          tick: tickNum,
          status: !ta ? 'only_in_b' : !tb ? 'only_in_a' : 'mismatch',
          tickA: ta,
          tickB: tb,
        });
      }
    }
  }

  // Compare checkpoints by tick
  const cpMapA = new Map(a.checkpoints.map((cp) => [cp.tick, cp]));
  const cpMapB = new Map(b.checkpoints.map((cp) => [cp.tick, cp]));
  const allCpTicks = [...new Set([...cpMapA.keys(), ...cpMapB.keys()])].sort((x, y) => x - y);

  let firstCheckpointDivergenceTick = null;
  const checkpointMismatches = [];

  for (const tick of allCpTicks) {
    const cpA = cpMapA.get(tick) ?? null;
    const cpB = cpMapB.get(tick) ?? null;
    if (
      !cpA ||
      !cpB ||
      cpA.stateHash !== cpB.stateHash ||
      cpA.entityCount !== cpB.entityCount ||
      cpA.awakeBodies !== cpB.awakeBodies
    ) {
      if (firstCheckpointDivergenceTick === null) {
        firstCheckpointDivergenceTick = tick;
      }
      checkpointMismatches.push({
        tick,
        status: !cpA ? 'only_in_b' : !cpB ? 'only_in_a' : 'mismatch',
        stateHashA: cpA?.stateHash ?? null,
        stateHashB: cpB?.stateHash ?? null,
        entityCountA: cpA?.entityCount ?? null,
        entityCountB: cpB?.entityCount ?? null,
        awakeBodiesA: cpA?.awakeBodies ?? null,
        awakeBodiesB: cpB?.awakeBodies ?? null,
      });
    }
  }

  const lastCpA = a.checkpoints.length > 0 ? a.checkpoints[a.checkpoints.length - 1] : null;
  const lastCpB = b.checkpoints.length > 0 ? b.checkpoints[b.checkpoints.length - 1] : null;
  const finalEqual =
    Boolean(lastCpA && lastCpB) && lastCpA.stateHash === lastCpB.stateHash;

  const firstDivergingTick =
    firstCheckpointDivergenceTick !== null && firstInputDivergenceTick !== null
      ? Math.min(firstCheckpointDivergenceTick, firstInputDivergenceTick)
      : firstCheckpointDivergenceTick ?? firstInputDivergenceTick;

  const entityPoseDeltas = computeEntityPoseDeltas(options.entitiesA, options.entitiesB);
  const oracleDelta = computeOracleDelta(options.oracleA, options.oracleB);

  const identical =
    metadataEqual &&
    totalInputDiffs === 0 &&
    checkpointMismatches.length === 0 &&
    entityPoseDeltas.length === 0 &&
    (!oracleDelta || (oracleDelta.onlyInA.length === 0 && oracleDelta.onlyInB.length === 0));

  return {
    identical,
    firstDivergingTick,
    firstCheckpointDivergenceTick,
    firstInputDivergenceTick,
    metadataEqual,
    metadataDiffs,
    totalInputDiffs,
    inputDeltas,
    stateHashDelta: {
      finalEqual,
      lastTickA: lastCpA?.tick ?? null,
      lastTickB: lastCpB?.tick ?? null,
      finalHashA: lastCpA?.stateHash ?? null,
      finalHashB: lastCpB?.stateHash ?? null,
      mismatchCount: checkpointMismatches.length,
      mismatches: checkpointMismatches,
    },
    entityPoseDeltas,
    oracleDelta,
    ticksA: a.ticks.length,
    ticksB: b.ticks.length,
    checkpointsA: a.checkpoints.length,
    checkpointsB: b.checkpoints.length,
    ...(loadedA.sourcePath ? { traceAPath: loadedA.sourcePath } : {}),
    ...(loadedB.sourcePath ? { traceBPath: loadedB.sourcePath } : {}),
  };
}
