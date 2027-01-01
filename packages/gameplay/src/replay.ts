import {
  assertNoPrototypePollution,
  assertTraceAbiCompatible,
} from '@gerry-engine/runtime/errors';
import type {
  DeterminismVerificationResult,
  EntityPoseDiff,
  GameManifest,
  GerryReplayAxisInput,
  GerryReplayCheckpoint,
  GerryReplayCommandEntry,
  GerryReplayTick,
  GerryReplayTraceV1,
  HeadlessGameOptions,
  LiveEntityRecord,
} from './types';

function cleanAxes(raw: unknown): GerryReplayAxisInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: {
    moveX?: number;
    moveY?: number;
    lookX?: number;
    lookY?: number;
    triggerL?: number;
    triggerR?: number;
  } = {};
  let hasAny = false;
  for (const key of ['moveX', 'moveY', 'lookX', 'lookY', 'triggerL', 'triggerR'] as const) {
    const val = src[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function cleanCommands(raw: unknown): GerryReplayCommandEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: GerryReplayCommandEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const name = (entry as { name?: unknown }).name;
    if (typeof name !== 'string' || !name) continue;
    const payload = (entry as { payload?: unknown }).payload;
    out.push(payload !== undefined ? { name, payload } : { name });
  }
  return out.length > 0 ? out : undefined;
}

/** Builds a schema-strict (`gerry.trace/1`) replay trace with zero extra properties. */
export function createReplayTrace(input: {
  readonly abiVersion: number | string;
  readonly dim: 2 | 3;
  readonly seed: number;
  readonly sceneHash: string | null;
  readonly deterministicWasm: boolean;
  readonly ticks: readonly GerryReplayTick[];
  readonly checkpoints: readonly GerryReplayCheckpoint[];
}): GerryReplayTraceV1 {
  const ticks: GerryReplayTick[] = input.ticks.map((t, idx) => {
    const out: {
      tick: number;
      dt?: number;
      actions?: string[];
      axes?: GerryReplayAxisInput;
      lookDelta?: [number, number];
      commands?: GerryReplayCommandEntry[];
    } = {
      tick: Number.isInteger(t.tick) && t.tick >= 0 ? t.tick : idx,
    };
    if (typeof t.dt === 'number' && Number.isFinite(t.dt) && t.dt > 0) {
      out.dt = t.dt;
    }
    if (Array.isArray(t.actions) && t.actions.length > 0) {
      out.actions = t.actions.filter((a): a is string => typeof a === 'string');
    }
    const axes = cleanAxes(t.axes);
    if (axes) {
      out.axes = axes;
    }
    if (
      Array.isArray(t.lookDelta) &&
      t.lookDelta.length >= 2 &&
      typeof t.lookDelta[0] === 'number' &&
      typeof t.lookDelta[1] === 'number'
    ) {
      out.lookDelta = [t.lookDelta[0], t.lookDelta[1]];
    }
    const cmds = cleanCommands(t.commands);
    if (cmds) {
      out.commands = cmds;
    }
    return out;
  });

  const checkpoints: GerryReplayCheckpoint[] = input.checkpoints.map((cp) => {
    const out: {
      tick: number;
      stateHash: string;
      entityCount?: number;
      awakeBodies?: number;
    } = {
      tick: Number.isInteger(cp.tick) && cp.tick >= 0 ? cp.tick : 0,
      stateHash: String(cp.stateHash),
    };
    if (typeof cp.entityCount === 'number' && Number.isInteger(cp.entityCount) && cp.entityCount >= 0) {
      out.entityCount = cp.entityCount;
    }
    if (typeof cp.awakeBodies === 'number' && Number.isInteger(cp.awakeBodies) && cp.awakeBodies >= 0) {
      out.awakeBodies = cp.awakeBodies;
    }
    return out;
  });

  return {
    schema: 'gerry.trace/1',
    abiVersion: input.abiVersion,
    dim: input.dim === 2 ? 2 : 3,
    seed: input.seed >>> 0,
    sceneHash: input.sceneHash === null ? null : String(input.sceneHash),
    deterministicWasm: Boolean(input.deterministicWasm),
    ticks,
    checkpoints,
  };
}

/** Validates and normalizes an untrusted JSON trace object against `gerry.trace/1`. */
export function normalizeReplayTrace(raw: unknown): GerryReplayTraceV1 {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid gerry.trace/1 payload: expected non-null object.');
  }
  assertNoPrototypePollution(raw, 'gerry.trace/1');
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'gerry.trace/1') {
    throw new Error(`Unsupported trace schema "${String(obj.schema)}"; expected "gerry.trace/1".`);
  }
  const abiVersion = obj.abiVersion;
  if (typeof abiVersion !== 'number' && typeof abiVersion !== 'string') {
    throw new Error('Invalid gerry.trace/1: abiVersion must be a number or string.');
  }
  assertTraceAbiCompatible(abiVersion, 'replay-trace');
  const dim = obj.dim;
  if (dim !== 2 && dim !== 3) {
    throw new Error(`Invalid gerry.trace/1: dim must be 2 or 3 (got ${String(dim)}).`);
  }
  const seed = obj.seed;
  if (typeof seed !== 'number' || !Number.isFinite(seed)) {
    throw new Error(`Invalid gerry.trace/1: numeric seed required (got ${String(seed)}).`);
  }
  const sceneHash =
    obj.sceneHash === null || obj.sceneHash === undefined ? null : String(obj.sceneHash);
  const deterministicWasm = Boolean(obj.deterministicWasm);
  if (!Array.isArray(obj.ticks)) {
    throw new Error('Invalid gerry.trace/1: ticks must be an array.');
  }
  if (!Array.isArray(obj.checkpoints)) {
    throw new Error('Invalid gerry.trace/1: checkpoints must be an array.');
  }

  return createReplayTrace({
    abiVersion,
    dim,
    seed,
    sceneHash,
    deterministicWasm,
    ticks: obj.ticks as GerryReplayTick[],
    checkpoints: obj.checkpoints as GerryReplayCheckpoint[],
  });
}

function diffEntityPoses(
  expected: readonly LiveEntityRecord[],
  actual: readonly LiveEntityRecord[],
): EntityPoseDiff[] {
  const byHandle = new Map<number, LiveEntityRecord>();
  for (let i = 0; i < actual.length; i++) {
    byHandle.set(actual[i]!.entity >>> 0, actual[i]!);
  }
  const diffs: EntityPoseDiff[] = [];
  for (let i = 0; i < expected.length; i++) {
    const a = expected[i]!;
    const b = byHandle.get(a.entity >>> 0);
    if (!b) {
      diffs.push({
        entity: a.entity,
        index: a.index,
        ...(a.sceneId !== undefined ? { sceneId: a.sceneId } : {}),
        expected: [a.x, a.y, a.z],
        actual: [Number.NaN, Number.NaN, Number.NaN],
        deltaM: Number.POSITIVE_INFINITY,
      });
      continue;
    }
    const delta = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    if (delta > 1e-6) {
      diffs.push({
        entity: a.entity,
        index: a.index,
        ...(a.sceneId !== undefined ? { sceneId: a.sceneId } : {}),
        expected: [a.x, a.y, a.z],
        actual: [b.x, b.y, b.z],
        deltaM: delta,
      });
    }
  }
  return diffs;
}

/**
 * Replays an identical `gerry.trace/1` trace twice across two fresh Wasm instances and reports
 * any state-hash or entity-pose divergence along with the first divergent tick.
 */
export async function verifyDeterminism<M extends GameManifest = GameManifest>(
  opts: Omit<HeadlessGameOptions<M>, 'recordTrace'>,
  traceInput: GerryReplayTraceV1,
): Promise<DeterminismVerificationResult> {
  const trace = normalizeReplayTrace(traceInput);
  const warnings: string[] = [];
  const { createHeadlessGame } = await import('./headless');
  const fineCheckpointInterval =
    trace.ticks.length > 0 && trace.ticks.length <= 1200 ? 1 : opts.checkpointIntervalTicks;

  const sessionA = await createHeadlessGame({
    ...opts,
    dim: opts.dim ?? trace.dim,
    seed: opts.seed ?? trace.seed,
    deterministicWasm: opts.deterministicWasm ?? trace.deterministicWasm,
    recordTrace: false,
    checkpointIntervalTicks: fineCheckpointInterval,
  });

  let runA: GerryReplayTraceV1;
  let entitiesA: readonly LiveEntityRecord[];
  let hashA: string;
  try {
    runA = await sessionA.runTrace(trace);
    const snapA = sessionA.snapshot();
    entitiesA = snapA.entities;
    hashA = snapA.stateHash;
    if (!sessionA.deterministicWasm) {
      warnings.push(
        'Non-deterministic Wasm build active (simd128/relaxed); bitwise reproducibility across heterogeneous CPUs requires *_deterministic.wasm.',
      );
    }
  } finally {
    await sessionA.dispose();
  }

  const sessionB = await createHeadlessGame({
    ...opts,
    dim: opts.dim ?? trace.dim,
    seed: opts.seed ?? trace.seed,
    deterministicWasm: opts.deterministicWasm ?? trace.deterministicWasm,
    recordTrace: false,
    checkpointIntervalTicks: fineCheckpointInterval,
  });

  let runB: GerryReplayTraceV1;
  let entitiesB: readonly LiveEntityRecord[];
  let hashB: string;
  try {
    runB = await sessionB.runTrace(trace);
    const snapB = sessionB.snapshot();
    entitiesB = snapB.entities;
    hashB = snapB.stateHash;
  } finally {
    await sessionB.dispose();
  }

  let firstDivergentTick: number | null = null;
  let expectedHash = hashA;
  let actualHash = hashB;
  let poseDiffs: EntityPoseDiff[] = [];

  const cpCount = Math.min(runA.checkpoints.length, runB.checkpoints.length);
  for (let i = 0; i < cpCount; i++) {
    const cpA = runA.checkpoints[i]!;
    const cpB = runB.checkpoints[i]!;
    if (cpA.stateHash !== cpB.stateHash) {
      firstDivergentTick = cpA.tick;
      expectedHash = cpA.stateHash;
      actualHash = cpB.stateHash;
      break;
    }
  }

  if (firstDivergentTick === null && hashA !== hashB) {
    firstDivergentTick = trace.ticks.length > 0 ? trace.ticks[trace.ticks.length - 1]!.tick : 0;
    expectedHash = hashA;
    actualHash = hashB;
  }

  if (firstDivergentTick !== null) {
    poseDiffs = diffEntityPoses(entitiesA, entitiesB);
  } else if (trace.checkpoints.length > 0) {
    // Also verify against reference checkpoints carried inside the trace when present
    const byTickA = new Map<number, string>();
    for (const cp of runA.checkpoints) {
      byTickA.set(cp.tick, cp.stateHash);
    }
    for (const refCp of trace.checkpoints) {
      const actualAtTick = byTickA.get(refCp.tick);
      if (actualAtTick !== undefined && actualAtTick !== refCp.stateHash) {
        firstDivergentTick = refCp.tick;
        expectedHash = refCp.stateHash;
        actualHash = actualAtTick;
        break;
      }
    }
  }

  return {
    ok: firstDivergentTick === null && expectedHash === actualHash,
    deterministicWasm: runA.deterministicWasm,
    abiVersion: runA.abiVersion,
    dim: runA.dim,
    seed: runA.seed,
    expectedHash,
    actualHash,
    firstDivergentTick,
    entityPoseDiffs: poseDiffs,
    warnings,
  };
}
