import {
  AI_ABI_VERSION,
  GERRY_ABI_LAYOUT_HASH_HEX,
  GERRY_ABI_LAYOUT_HASH_HI,
  GERRY_ABI_LAYOUT_HASH_LO,
  GERRY_ABI_VERSION,
  GERRY_ABI_VERSION_MAJOR,
  HIERARCHY_ABI_VERSION,
  POLISH_ABI_VERSION,
  RENDER_META_ABI_VERSION,
  SIM_DIAGNOSTICS_ABI_VERSION,
  SIM_DIAGNOSTICS_BYTE_OFFSETS,
  SIM_DIAGNOSTICS_BYTES,
  SIM_DIAGNOSTICS_MAGIC,
  SIM_ERR_ABI_VERSION,
  SIM_ERR_BAD_MAGIC,
  SIM_ERR_INVALID_CAPACITY,
  SIM_ERR_INVALID_PTR,
  SIM_ERR_LAYOUT_HASH,
  SIM_ERR_OOM,
  SIM_ERR_STRUCT_BYTES,
  SIM_STATUS_OK,
  SimFeatureId,
} from '@gerry-engine/abi';

export type GerryDiagnosticSeverity = 'warn' | 'error';

export type GerryDiagnosticCode =
  | 'GE_ABI_MISMATCH'
  | 'GE_E001'
  | 'GE_E002'
  | 'GE_E003'
  | 'GE_E004'
  | 'GE_E005'
  | 'GE_E006'
  | 'GE_E007'
  | 'GE_E008'
  | 'GE_E009'
  | 'GE_E010'
  | 'GE_E011'
  | 'GE_E012';

export interface GerryDiagnostic {
  readonly code: GerryDiagnosticCode;
  readonly severity: GerryDiagnosticSeverity;
  readonly phase: string;
  readonly message: string;
  readonly fix: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

/**
 * Structured engine/SDK diagnostic error thrown across runtime, gameplay, headless runner, and replay verification.
 */
export class GerrySdkError extends Error {
  public readonly code: GerryDiagnosticCode;
  public readonly severity: GerryDiagnosticSeverity;
  public readonly phase: string;
  public readonly fix: string;
  public readonly context?: Readonly<Record<string, unknown>>;

  constructor(diag: GerryDiagnostic, options?: ErrorOptions) {
    super(`[${diag.code}] (${diag.phase}): ${diag.message} Fix: ${diag.fix}`, options);
    this.name = 'GerrySdkError';
    this.code = diag.code;
    this.severity = diag.severity;
    this.phase = diag.phase;
    this.fix = diag.fix;
    if (diag.context !== undefined) {
      this.context = diag.context;
    }
  }
}

export interface SimDiagnosticsSnapshot {
  readonly magic: number;
  readonly abiVersion: number;
  readonly lastStatusCode: number;
  readonly statusName: string;
  readonly oomSubsystemMask: number;
  readonly heapUsedBytes: number;
  readonly heapLimitBytes: number;
  readonly droppedCommands: number;
  readonly invalidFfiCalls: number;
  readonly buildCaps: number;
  readonly layoutHashHex: string;
}

export const ABI_MISMATCH_FIX_HINT =
  'Run `gerry wasm ensure` (or `pnpm build:wasm` inside the engine monorepo) to align Wasm binaries with @gerry-engine/abi v4.0.';

export const EXPECTED_SIM_FEATURE_VERSIONS: Readonly<Record<number, number>> = {
  [SimFeatureId.Game]: GERRY_ABI_VERSION,
  [SimFeatureId.Collision]: GERRY_ABI_VERSION,
  [SimFeatureId.Anim]: GERRY_ABI_VERSION,
  [SimFeatureId.Nav]: GERRY_ABI_VERSION,
  [SimFeatureId.Slice]: GERRY_ABI_VERSION,
  [SimFeatureId.Hero]: GERRY_ABI_VERSION,
  [SimFeatureId.Ai]: AI_ABI_VERSION,
  [SimFeatureId.DebugDraw]: AI_ABI_VERSION,
  [SimFeatureId.PhysicsQuery]: GERRY_ABI_VERSION,
  [SimFeatureId.Hierarchy]: HIERARCHY_ABI_VERSION,
  [SimFeatureId.RenderEntityMeta]: RENDER_META_ABI_VERSION,
  [SimFeatureId.Polish]: POLISH_ABI_VERSION,
  [SimFeatureId.Diagnostics]: SIM_DIAGNOSTICS_ABI_VERSION,
  [SimFeatureId.AiFlight]: AI_ABI_VERSION,
  [SimFeatureId.PolishCmdRing]: POLISH_ABI_VERSION,
};

/** Decodes a packed `(major << 16) | minor` or legacy integer major into `vX.Y`. */
export function formatAbiVersion(packedOrMajor: number): string {
  const u = packedOrMajor >>> 0;
  if (u > 0 && u < 0x10000) {
    return `v${u}.0`;
  }
  const major = (u >>> 16) & 0xffff;
  const minor = u & 0xffff;
  return `v${major}.${minor}`;
}

/** Formats `(lo, hi)` 32-bit halves into canonical `0xHHHH...LLLL...` lowercase hex string. */
export function formatAbiLayoutHashHex(lo: number, hi: number): string {
  const hiHex = (hi >>> 0).toString(16).padStart(8, '0');
  const loHex = (lo >>> 0).toString(16).padStart(8, '0');
  return `0x${hiHex}${loHex}`;
}

/** Maps a simulation status code (`SIM_STATUS_OK` / `SIM_ERR_*`) to a readable name. */
export function simStatusCodeName(code: number): string {
  switch (code >>> 0) {
    case SIM_STATUS_OK:
      return 'SIM_STATUS_OK';
    case SIM_ERR_BAD_MAGIC:
      return 'SIM_ERR_BAD_MAGIC';
    case SIM_ERR_ABI_VERSION:
      return 'SIM_ERR_ABI_VERSION';
    case SIM_ERR_STRUCT_BYTES:
      return 'SIM_ERR_STRUCT_BYTES';
    case SIM_ERR_LAYOUT_HASH:
      return 'SIM_ERR_LAYOUT_HASH';
    case SIM_ERR_INVALID_CAPACITY:
      return 'SIM_ERR_INVALID_CAPACITY';
    case SIM_ERR_OOM:
      return 'SIM_ERR_OOM';
    case SIM_ERR_INVALID_PTR:
      return 'SIM_ERR_INVALID_PTR';
    default:
      return `SIM_STATUS_UNKNOWN(${code >>> 0})`;
  }
}

/** Extracts an ABI major version number from numeric packed/major values or `vX.Y` / `0x...` strings. */
export function extractAbiMajor(value: number | string): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    if (value >= 0x10000) {
      return ((value >>> 16) & 0xffff) >>> 0;
    }
    return Number.isInteger(value) ? value : null;
  }
  const trimmed = value.trim();
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed.slice(2), 16);
    return extractAbiMajor(parsed);
  }
  const verMatch = /^v?(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (verMatch) {
    return Number.parseInt(verMatch[1]!, 10);
  }
  return null;
}

/** Decodes Feature 13 (`SimDiagnostics`) from Wasm linear memory when present and valid. */
export function decodeSimDiagnostics(
  memBuf: ArrayBufferLike,
  ptr: number,
): SimDiagnosticsSnapshot | null {
  const addr = ptr >>> 0;
  if (addr === 0 || addr + SIM_DIAGNOSTICS_BYTES > memBuf.byteLength) {
    return null;
  }
  const dv = new DataView(memBuf);
  const magic = dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.magic, true);
  if (magic !== SIM_DIAGNOSTICS_MAGIC) {
    return null;
  }
  const abiVersion = dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.abiVersion, true);
  const lastStatusCode = dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.lastStatusCode, true);
  const layoutHashLo = dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.layoutHashLo, true);
  const layoutHashHi = dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.layoutHashHi, true);
  return {
    magic,
    abiVersion,
    lastStatusCode,
    statusName: simStatusCodeName(lastStatusCode),
    oomSubsystemMask: dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.oomSubsystemMask, true),
    heapUsedBytes: dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.heapUsedBytes, true),
    heapLimitBytes: dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.heapLimitBytes, true),
    droppedCommands: dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.droppedCommands, true),
    invalidFfiCalls: dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.invalidFfiCalls, true),
    buildCaps: dv.getUint32(addr + SIM_DIAGNOSTICS_BYTE_OFFSETS.buildCaps, true),
    layoutHashHex: formatAbiLayoutHashHex(layoutHashLo, layoutHashHi),
  };
}

export interface AssertSimAbiCompatibleOptions {
  readonly reportedAbi?: number;
  readonly layoutHashLo?: number;
  readonly layoutHashHi?: number;
  readonly requireAbiExport?: boolean;
  readonly requireLayoutHashExports?: boolean;
  readonly wasmUrl?: string;
  readonly phase: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

/** Validates Wasm `sim_abi_version()` and `GERRY_ABI_LAYOUT_HASH`, throwing `GerrySdkError('GE_ABI_MISMATCH')` on drift. */
export function assertSimAbiCompatible(opts: AssertSimAbiCompatibleOptions): number {
  const expectedVerLabel = formatAbiVersion(GERRY_ABI_VERSION);
  const expectedHex = `0x${GERRY_ABI_VERSION.toString(16).padStart(8, '0')}`;
  const urlSuffix = opts.wasmUrl ? ` [wasm: ${opts.wasmUrl}]` : '';

  if (opts.reportedAbi === undefined) {
    if (opts.requireAbiExport) {
      throw new GerrySdkError({
        code: 'GE_ABI_MISMATCH',
        severity: 'error',
        phase: opts.phase,
        message: `Wasm module does not export sim_abi_version() (expected ${expectedVerLabel} / ${expectedHex})${urlSuffix}.`,
        fix: ABI_MISMATCH_FIX_HINT,
        context: {
          expectedAbi: expectedVerLabel,
          expectedAbiHex: expectedHex,
          ...(opts.wasmUrl ? { wasmUrl: opts.wasmUrl } : {}),
          ...opts.context,
        },
      });
    }
    return GERRY_ABI_VERSION;
  }

  const reported = opts.reportedAbi >>> 0;
  if (reported !== GERRY_ABI_VERSION) {
    const actualLabel = formatAbiVersion(reported);
    const actualHex = `0x${reported.toString(16).padStart(8, '0')}`;
    throw new GerrySdkError({
      code: 'GE_ABI_MISMATCH',
      severity: 'error',
      phase: opts.phase,
      message: `Simulation ABI version mismatch: expected ${expectedVerLabel} (${expectedHex}) vs actual ${actualLabel} (${actualHex})${urlSuffix}.`,
      fix: ABI_MISMATCH_FIX_HINT,
      context: {
        expectedAbi: expectedVerLabel,
        expectedAbiHex: expectedHex,
        actualAbi: actualLabel,
        actualAbiHex: actualHex,
        ...(opts.wasmUrl ? { wasmUrl: opts.wasmUrl } : {}),
        ...opts.context,
      },
    });
  }

  const hasLo = opts.layoutHashLo !== undefined;
  const hasHi = opts.layoutHashHi !== undefined;
  if (!hasLo || !hasHi) {
    if (opts.requireLayoutHashExports || hasLo !== hasHi) {
      throw new GerrySdkError({
        code: 'GE_ABI_MISMATCH',
        severity: 'error',
        phase: opts.phase,
        message: `Simulation Wasm is missing ABI v4 layout hash exports sim_abi_layout_hash_lo/hi (expected ${GERRY_ABI_LAYOUT_HASH_HEX})${urlSuffix}.`,
        fix: ABI_MISMATCH_FIX_HINT,
        context: {
          expectedAbi: expectedVerLabel,
          expectedLayoutHash: GERRY_ABI_LAYOUT_HASH_HEX,
          ...(opts.wasmUrl ? { wasmUrl: opts.wasmUrl } : {}),
          ...opts.context,
        },
      });
    }
    return reported;
  }

  const actualLo = opts.layoutHashLo! >>> 0;
  const actualHi = opts.layoutHashHi! >>> 0;
  const expectedLo = GERRY_ABI_LAYOUT_HASH_LO >>> 0;
  const expectedHi = GERRY_ABI_LAYOUT_HASH_HI >>> 0;
  if (actualLo !== expectedLo || actualHi !== expectedHi) {
    const actualHashHex = formatAbiLayoutHashHex(actualLo, actualHi);
    throw new GerrySdkError({
      code: 'GE_ABI_MISMATCH',
      severity: 'error',
      phase: opts.phase,
      message: `Simulation ABI struct layout hash mismatch (${expectedVerLabel}): expected ${GERRY_ABI_LAYOUT_HASH_HEX} vs actual ${actualHashHex}${urlSuffix}.`,
      fix: ABI_MISMATCH_FIX_HINT,
      context: {
        expectedAbi: expectedVerLabel,
        expectedLayoutHash: GERRY_ABI_LAYOUT_HASH_HEX,
        actualLayoutHash: actualHashHex,
        ...(opts.wasmUrl ? { wasmUrl: opts.wasmUrl } : {}),
        ...opts.context,
      },
    });
  }

  return reported;
}

/** Validates one `SimFeatureTable` entry version against the ABI v4 table contract. */
export function assertFeatureEntryVersion(
  featureId: number,
  actualVersion: number,
  wasmUrl?: string,
  phase = 'feature-table',
): void {
  const expected = EXPECTED_SIM_FEATURE_VERSIONS[featureId];
  if (expected === undefined) return;
  const actual = actualVersion >>> 0;
  if (actual !== expected) {
    const expectedLabel = formatAbiVersion(expected);
    const actualLabel = formatAbiVersion(actual);
    const urlSuffix = wasmUrl ? ` [wasm: ${wasmUrl}]` : '';
    throw new GerrySdkError({
      code: 'GE_ABI_MISMATCH',
      severity: 'error',
      phase,
      message: `Feature ${featureId} ABI mismatch: expected ${expectedLabel} (0x${expected.toString(16).padStart(8, '0')}) vs actual ${actualLabel} (0x${actual.toString(16).padStart(8, '0')})${urlSuffix}.`,
      fix: ABI_MISMATCH_FIX_HINT,
      context: {
        featureId,
        expectedVersion: expectedLabel,
        actualVersion: actualLabel,
        ...(wasmUrl ? { wasmUrl } : {}),
      },
    });
  }
}

/** Validates `sim_init_configured()` status return and attaches `SimDiagnostics` details on failure. */
export function assertSimInitStatus(
  statusCode: number | void,
  sim: { readonly memory: WebAssembly.Memory; sim_diagnostics_ptr?: () => number },
  wasmUrl?: string,
  phase = 'sim-init',
): void {
  if (statusCode === undefined) return;
  const codeU32 = statusCode >>> 0;
  if (codeU32 === SIM_STATUS_OK) return;

  const diagPtr =
    typeof sim.sim_diagnostics_ptr === 'function' ? sim.sim_diagnostics_ptr() >>> 0 : 0;
  const diagnostics =
    diagPtr > 0 ? decodeSimDiagnostics(sim.memory.buffer, diagPtr) : null;
  const statusName = simStatusCodeName(codeU32);
  const isAbiCode =
    codeU32 === SIM_ERR_BAD_MAGIC ||
    codeU32 === SIM_ERR_ABI_VERSION ||
    codeU32 === SIM_ERR_STRUCT_BYTES ||
    codeU32 === SIM_ERR_LAYOUT_HASH;

  const diagSummary = diagnostics
    ? ` [SimDiagnostics: abi=${formatAbiVersion(diagnostics.abiVersion)}, layout=${diagnostics.layoutHashHex}, oomMask=0x${diagnostics.oomSubsystemMask.toString(16)}, heap=${diagnostics.heapUsedBytes}/${diagnostics.heapLimitBytes}]`
    : '';
  const urlSuffix = wasmUrl ? ` [wasm: ${wasmUrl}]` : '';

  throw new GerrySdkError({
    code: isAbiCode ? 'GE_ABI_MISMATCH' : 'GE_E001',
    severity: 'error',
    phase,
    message: `sim_init_configured() failed with ${statusName} (${codeU32})${diagSummary}${urlSuffix}.`,
    fix: isAbiCode
      ? ABI_MISMATCH_FIX_HINT
      : 'Check WorldConfig capacities / GCOL scene bytes / memory limits and inspect SimDiagnostics.',
    context: {
      statusCode: codeU32,
      statusName,
      diagnostics,
      ...(wasmUrl ? { wasmUrl } : {}),
    },
  });
}

/** Validates a `gerry.trace/1` payload's ABI major version against `GERRY_ABI_VERSION_MAJOR` (`4`). */
export function assertTraceAbiCompatible(
  abiVersion: number | string,
  phase = 'replay-trace',
): void {
  const actualMajor = extractAbiMajor(abiVersion);
  if (actualMajor === GERRY_ABI_VERSION_MAJOR) {
    return;
  }
  const actualLabel =
    actualMajor !== null ? `v${actualMajor}.x` : `unrecognized (${String(abiVersion)})`;
  throw new GerrySdkError({
    code: 'GE_ABI_MISMATCH',
    severity: 'error',
    phase,
    message: `Replay trace ABI major mismatch: expected v${GERRY_ABI_VERSION_MAJOR}.x vs actual ${actualLabel}.`,
    fix: `Re-record the deterministic trace on ABI v${GERRY_ABI_VERSION_MAJOR}.x or run the matching engine release.`,
    context: {
      expectedAbiMajor: GERRY_ABI_VERSION_MAJOR,
      actualAbiVersion: abiVersion,
      actualAbiMajor: actualMajor,
    },
  });
}

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Iterative prototype-pollution guard rejecting `__proto__`, `constructor`, or `prototype`
 * own properties anywhere in untrusted JSON / BroadcastChannel / IPC objects.
 */
export function assertNoPrototypePollution(
  value: unknown,
  rootLabel = 'payload',
  maxNodes = 10_000,
): void {
  if (value === null || typeof value !== 'object') return;
  const seen = new Set<object>();
  const stack: Array<{ readonly node: object; readonly path: string }> = [
    { node: value, path: rootLabel },
  ];
  let visited = 0;

  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    visited += 1;
    if (visited > maxNodes) {
      throw new Error(`Input ${rootLabel} exceeds maximum structural depth/node limit (${maxNodes}).`);
    }
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      continue;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (item !== null && typeof item === 'object') {
          stack.push({ node: item, path: `${path}[${i}]` });
        }
      }
      continue;
    }
    const keys = Object.getOwnPropertyNames(node);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw new Error(
          `Rejected forbidden prototype-pollution key "${key}" at ${path}.${key}.`,
        );
      }
      const child = (node as Record<string, unknown>)[key];
      if (child !== null && typeof child === 'object') {
        stack.push({ node: child, path: `${path}.${key}` });
      }
    }
  }
}
