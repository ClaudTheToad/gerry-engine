import { DSP_ABI_VERSION } from '@gerry-engine/abi';
import type { RenderBackendKind } from '@gerry-engine/renderer-webgpu';
import { type SimDiagnosticsSnapshot } from './errors';
import type {
  BugReportRuntimeCapture,
  BugReportTraceCheckpoint,
  BugReportTraceTickEntry,
  CspViolationTelemetryEvent,
  DeviceLostTelemetryEvent,
  EngineHostMode,
  PolishSnapshotTelemetry,
} from './types';

export interface BugReportTraceV1 {
  readonly schema: 'gerry.trace/1';
  readonly abiVersion: number | string;
  readonly dim: 2 | 3;
  readonly seed: number;
  readonly sceneHash: string | null;
  readonly deterministicWasm: boolean;
  readonly ticks: readonly BugReportTraceTickEntry[];
  readonly checkpoints: readonly BugReportTraceCheckpoint[];
}

export interface BugReportCheckEntry {
  readonly name: string;
  readonly status: 'pass' | 'warn' | 'fail';
  readonly code?: string;
  readonly detail?: string;
}

export interface GerryBugReportV1 {
  readonly schema: 'gerry.bugreport/1';
  readonly createdAt: string;
  readonly redacted: true;
  readonly truthHash: string | null;
  readonly abi: {
    readonly abiVersion: number;
    readonly abiVersionHex: string;
    readonly abiMajor: number;
    readonly abiLayoutHash: string | null;
    readonly dspAbiVersion: number;
    readonly dspAbiVersionHex: string;
    readonly dspAbiMajor: number;
    readonly deterministicWasm: boolean;
    readonly buildCaps: number;
  };
  readonly environment: {
    readonly cliVersion: string | null;
    readonly engineVersion: string | null;
    readonly nodeVersion: string | null;
    readonly platform: string;
    readonly arch: string;
    readonly backend: RenderBackendKind;
    readonly renderer?: string;
    readonly crossOriginIsolated: boolean;
    readonly hostMode: EngineHostMode;
    readonly userAgent: string;
    readonly viewport: {
      readonly width: number;
      readonly height: number;
      readonly pixelRatio: number;
    };
  };
  readonly wasm: {
    readonly statusOk: boolean;
    readonly buildCaps: number;
    readonly simUrlBasename: string;
    readonly simSha256?: string;
    readonly dspSha256?: string;
  };
  readonly diagnostics: {
    readonly ok: boolean;
    readonly doctorOk: boolean;
    readonly errorCount: number;
    readonly warningCount: number;
    readonly checks: readonly BugReportCheckEntry[];
    readonly simDiagnostics: SimDiagnosticsSnapshot | null;
    readonly polish: PolishSnapshotTelemetry | null;
    readonly errors: readonly string[];
    readonly deviceLostEvents: readonly DeviceLostTelemetryEvent[];
    readonly cspViolations: readonly CspViolationTelemetryEvent[];
  };
  readonly trace: BugReportTraceV1;
}

export interface BuildBugReportOptions {
  readonly capture: BugReportRuntimeCapture;
  readonly crossOriginIsolated: boolean;
  readonly userAgent?: string;
  readonly viewport?: {
    readonly width: number;
    readonly height: number;
    readonly pixelRatio: number;
  };
  readonly dspAbiVersion?: number | string;
  readonly dspSha256?: string;
  readonly cspViolations?: readonly CspViolationTelemetryEvent[];
  readonly createdAt?: string;
}

/** Extracts the basename (with query/hash removed) from a URL or file path. */
export function basenameFromUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl === '<inline-bytes>') return 'inline-bytes.wasm';
  const stripped = (rawUrl.split(/[?#]/)[0] ?? '').replace(/\\/g, '/');
  const slashIdx = stripped.lastIndexOf('/');
  const base = slashIdx >= 0 ? stripped.slice(slashIdx + 1) : stripped;
  return base || 'unknown.wasm';
}

/** Redacts auth tokens, URL query secrets, email addresses, and local filesystem paths from telemetry text. */
export function redactBugReportString(input: string): string {
  let out = input;
  // 1. Authorization / Bearer headers & credentials
  out = out.replace(
    /\b(Authorization\s*:\s*)(?:Bearer|Basic|Token)\s+[^\s,;]+/gi,
    '$1[REDACTED]',
  );
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret)\s*[:=]\s*["']?[^\s"'&,;]+["']?/gi,
    '$1=[REDACTED]',
  );
  // 2. URL query string parameters (`?token=...&...` -> `?[REDACTED]` or preserving non-token path)
  out = out.replace(
    /([?&](?:token|access_token|auth|api_key|apikey|key|secret|password|sig|signature|jwt|session|code)=)[^&#\s"')]+/gi,
    '$1[REDACTED]',
  );
  // Strip any remaining URL query parameters on full URLs in logs/URIs
  out = out.replace(/(https?:\/\/[^\s?#"'<>]+)\?[^\s#"'<>]*/gi, '$1?[REDACTED]');
  // 3. Embedded basic-auth credentials in URLs (`https://user:pass@host`)
  out = out.replace(/(https?:\/\/)([^/\s:@]+):([^/\s:@]+)@/gi, '$1[REDACTED]@');
  // 4. Email addresses
  out = out.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    '[EMAIL_REDACTED]',
  );
  // 5. File URIs & OS filesystem paths (keeping only basename)
  out = out.replace(/file:\/\/\/[^\s"')<>]+/gi, (match) => `[PATH_REDACTED]/${basenameFromUrl(match)}`);
  out = out.replace(
    /[A-Za-z]:\\(?:[^\s"'<>|*?\\/:]+\\)+([^\s"'<>|*?/\\]+)/g,
    (_full, base: string) => `[PATH_REDACTED]/${base}`,
  );
  out = out.replace(
    /(^|[\s("'`])\/(?:Users|home|var|tmp|opt|mnt|root|etc|srv|Volumes)\/(?:[^\s"'/)]+\/)+([^\s"'/)]+)/g,
    (_full, lead: string, base: string) => `${lead}[PATH_REDACTED]/${base}`,
  );
  return out;
}

/** Recursively clones and redacts secret/PII strings inside arbitrary JSON payloads (with depth cap). */
export function redactPayloadValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') return redactBugReportString(value);
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPayloadValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (/^(?:token|auth|secret|password|apiKey|accessToken|email)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactPayloadValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

async function trySha256Url(rawUrl: string): Promise<string | undefined> {
  if (!rawUrl || rawUrl.startsWith('<')) return undefined;
  const cryptoSubtle = globalThis.crypto?.subtle;
  if (typeof fetch !== 'function' || !cryptoSubtle) return undefined;
  try {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 1500) : null;
    try {
      const resp = await fetch(rawUrl, ctrl ? { signal: ctrl.signal } : undefined);
      if (!resp.ok) return undefined;
      const buf = await resp.arrayBuffer();
      const digest = await cryptoSubtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

function resolveAbiVersionWord(input: number | string | undefined, fallback: number): number {
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
    return input >>> 0;
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    const hexMatch = /0x([0-9a-fA-F]{1,8})/.exec(trimmed);
    if (hexMatch) {
      return Number.parseInt(hexMatch[1]!, 16) >>> 0;
    }
    const semMatch = /^v?(\d+)(?:\.(\d+))?/.exec(trimmed);
    if (semMatch) {
      const major = Number.parseInt(semMatch[1]!, 10) & 0xffff;
      const minor = Number.parseInt(semMatch[2] ?? '0', 10) & 0xffff;
      return ((major << 16) | minor) >>> 0;
    }
  }
  return fallback >>> 0;
}

/**
 * Formats and redacts a schema-valid `gerry.bugreport/1` diagnostic bundle containing a replayable `gerry.trace/1`.
 */
export async function buildBugReportV1(
  opts: BuildBugReportOptions,
): Promise<GerryBugReportV1> {
  const { capture } = opts;
  const simSha256 =
    capture.simSha256 ?? (await trySha256Url(capture.simUrl));

  const traceTicks: BugReportTraceTickEntry[] = capture.ticks.map((t, idx) => {
    const entry: {
      tick: number;
      dt?: number;
      actions?: readonly string[];
      axes?: BugReportTraceTickEntry['axes'];
      lookDelta?: readonly [number, number];
      commands?: Array<{ name: string; payload?: unknown }>;
    } = {
      tick: Number.isInteger(t.tick) && t.tick >= 0 ? t.tick : idx,
    };
    if (typeof t.dt === 'number' && Number.isFinite(t.dt) && t.dt > 0) {
      entry.dt = t.dt;
    }
    if (Array.isArray(t.actions) && t.actions.length > 0) {
      entry.actions = t.actions.filter((a) => typeof a === 'string');
    }
    if (t.axes && typeof t.axes === 'object') {
      entry.axes = t.axes;
    }
    if (Array.isArray(t.lookDelta) && t.lookDelta.length >= 2) {
      entry.lookDelta = [Number(t.lookDelta[0]) || 0, Number(t.lookDelta[1]) || 0];
    }
    if (Array.isArray(t.commands) && t.commands.length > 0) {
      entry.commands = t.commands.map((c) => {
        const cleanName = redactBugReportString(c.name);
        return c.payload !== undefined
          ? { name: cleanName, payload: redactPayloadValue(c.payload) }
          : { name: cleanName };
      });
    }
    return entry;
  });

  const traceCheckpoints: BugReportTraceCheckpoint[] = capture.checkpoints.map((cp) => ({
    tick: Number.isInteger(cp.tick) && cp.tick >= 0 ? cp.tick : 0,
    stateHash: String(cp.stateHash),
    ...(cp.entityCount !== undefined ? { entityCount: cp.entityCount } : {}),
    ...(cp.awakeBodies !== undefined ? { awakeBodies: cp.awakeBodies } : {}),
  }));

  const trace: BugReportTraceV1 = {
    schema: 'gerry.trace/1',
    abiVersion: capture.abiVersion,
    dim: capture.dim === 2 ? 2 : 3,
    seed: capture.seed >>> 0,
    sceneHash: capture.sceneHash,
    deterministicWasm: Boolean(capture.deterministicWasm),
    ticks: traceTicks,
    checkpoints: traceCheckpoints,
  };

  const simAbiNum = resolveAbiVersionWord(capture.abiVersion, 0x0004_0000);
  const simAbiHex = `0x${simAbiNum.toString(16).padStart(8, '0')}`;
  const simAbiMajor = (simAbiNum >>> 16) & 0xffff;
  const dspAbiNum = resolveAbiVersionWord(opts.dspAbiVersion, DSP_ABI_VERSION);
  const dspAbiHex = `0x${dspAbiNum.toString(16).padStart(8, '0')}`;
  const dspAbiMajor = (dspAbiNum >>> 16) & 0xffff;

  const redactedErrors = capture.errors.map((e) => redactBugReportString(e));
  const redactedDeviceLost = capture.deviceLostEvents.map((ev) => ({
    ...ev,
    api: redactBugReportString(ev.api),
    message: redactBugReportString(ev.message),
    ...(ev.reason ? { reason: redactBugReportString(ev.reason) } : {}),
  }));
  const redactedCsp = (opts.cspViolations ?? []).map((csp) => ({
    ...csp,
    blockedUri: redactBugReportString(csp.blockedUri),
    violatedDirective: redactBugReportString(csp.violatedDirective),
    ...(csp.effectiveDirective
      ? { effectiveDirective: redactBugReportString(csp.effectiveDirective) }
      : {}),
  }));

  const simDiagFailed =
    capture.simDiagnostics !== null && capture.simDiagnostics.lastStatusCode !== 0;
  const fatalDeviceLostCount = redactedDeviceLost.filter((e) => !e.recovered).length;
  const recoveredDeviceLostCount = redactedDeviceLost.length - fatalDeviceLostCount;
  const errorCount =
    redactedErrors.length + (simDiagFailed ? 1 : 0) + fatalDeviceLostCount;
  const warningCount = redactedCsp.length + recoveredDeviceLostCount;
  const checks: BugReportCheckEntry[] = [
    {
      name: 'sim-diagnostics',
      status: simDiagFailed ? 'fail' : 'pass',
      detail: capture.simDiagnostics
        ? `${capture.simDiagnostics.statusName} (heap ${capture.simDiagnostics.heapUsedBytes}/${capture.simDiagnostics.heapLimitBytes})`
        : 'No simulation init error recorded.',
    },
    ...(redactedDeviceLost.length > 0
      ? [
          {
            name: 'gpu-device-lost',
            status: (fatalDeviceLostCount > 0 ? 'fail' : 'warn') as 'fail' | 'warn',
            detail: `${redactedDeviceLost.length} device-lost event(s) (${recoveredDeviceLostCount} recovered).`,
          },
        ]
      : []),
    ...(redactedCsp.length > 0
      ? [
          {
            name: 'csp-violations',
            status: 'warn' as const,
            detail: `${redactedCsp.length} CSP violation(s) captured.`,
          },
        ]
      : []),
    ...(redactedErrors.length > 0
      ? [
          {
            name: 'runtime-errors',
            status: 'fail' as const,
            detail: redactedErrors[0]!,
          },
        ]
      : []),
  ];

  return {
    schema: 'gerry.bugreport/1',
    createdAt: opts.createdAt ?? new Date().toISOString(),
    redacted: true,
    truthHash: capture.truthHash ?? null,
    abi: {
      abiVersion: simAbiNum,
      abiVersionHex: simAbiHex,
      abiMajor: simAbiMajor,
      abiLayoutHash: capture.layoutHash || null,
      dspAbiVersion: dspAbiNum,
      dspAbiVersionHex: dspAbiHex,
      dspAbiMajor: dspAbiMajor,
      deterministicWasm: Boolean(capture.deterministicWasm),
      buildCaps: capture.buildCaps >>> 0,
    },
    environment: {
      cliVersion: null,
      engineVersion: capture.engineVersion || null,
      nodeVersion: null,
      platform: 'browser',
      arch: 'wasm32',
      backend: capture.backend,
      ...(capture.rendererInfo
        ? { renderer: redactBugReportString(capture.rendererInfo) }
        : {}),
      crossOriginIsolated: Boolean(opts.crossOriginIsolated),
      hostMode: capture.hostMode,
      userAgent: redactBugReportString(opts.userAgent ?? ''),
      viewport: {
        width: opts.viewport?.width ?? 0,
        height: opts.viewport?.height ?? 0,
        pixelRatio: opts.viewport?.pixelRatio ?? 1,
      },
    },
    wasm: {
      statusOk: !simDiagFailed,
      buildCaps: capture.buildCaps >>> 0,
      simUrlBasename: basenameFromUrl(capture.simUrl),
      ...(simSha256 ? { simSha256 } : {}),
      ...(opts.dspSha256 ? { dspSha256: opts.dspSha256 } : {}),
    },
    diagnostics: {
      ok: errorCount === 0,
      doctorOk: errorCount === 0,
      errorCount,
      warningCount,
      checks,
      simDiagnostics: capture.simDiagnostics,
      polish: capture.polish,
      errors: redactedErrors,
      deviceLostEvents: redactedDeviceLost,
      cspViolations: redactedCsp,
    },
    trace,
  };
}
