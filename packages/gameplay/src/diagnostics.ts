export type GerryDiagnosticSeverity = 'warn' | 'error';

export type GerryDiagnosticCode =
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

export type StrictMode = false | 'warn' | 'throw';

export interface GerryDiagnostic {
  readonly code: GerryDiagnosticCode;
  readonly severity: GerryDiagnosticSeverity;
  readonly phase: string;
  readonly message: string;
  readonly fix: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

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

export interface DiagnosticState {
  strict: StrictMode;
  onDiagnostic?: (diag: GerryDiagnostic) => void;
  readonly emittedKeys: Set<string>;
}

/** Computes standard Levenshtein edit distance between two strings. */
export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

/**
 * Finds the closest matching candidate key for typo diagnostics ("did you mean ...?").
 * Returns `null` when no candidate is within the edit-distance threshold.
 */
export function suggestClosestKey(
  target: string,
  candidates: Iterable<string>,
  maxDistance?: number,
): string | null {
  const normTarget = target.trim().toLowerCase();
  if (!normTarget) return null;
  const limit = maxDistance ?? Math.max(2, Math.min(4, Math.ceil(normTarget.length * 0.5)));

  let bestKey: string | null = null;
  let bestLowerDist = Infinity;
  let bestExactDist = Infinity;

  for (const candidate of candidates) {
    if (!candidate) continue;
    const lowerDist = levenshteinDistance(normTarget, candidate.toLowerCase());
    if (lowerDist > limit) continue;
    const exactDist = levenshteinDistance(target, candidate);
    if (
      lowerDist < bestLowerDist ||
      (lowerDist === bestLowerDist && exactDist < bestExactDist) ||
      (lowerDist === bestLowerDist &&
        exactDist === bestExactDist &&
        bestKey !== null &&
        candidate < bestKey)
    ) {
      bestKey = candidate;
      bestLowerDist = lowerDist;
      bestExactDist = exactDist;
    }
  }
  return bestKey;
}

/** Resolves strictness (`false` in prod, `'warn'` in dev, `'throw'` via `opts.strict` or `?strict=1`). */
export function resolveStrictMode(explicit?: StrictMode): StrictMode {
  if (explicit !== undefined) {
    return explicit;
  }
  try {
    const search =
      typeof globalThis.location === 'object' && typeof globalThis.location?.search === 'string'
        ? globalThis.location.search
        : '';
    if (search) {
      const param = new URLSearchParams(search).get('strict');
      if (param === '1' || param === 'true' || param === 'throw') return 'throw';
      if (param === 'warn') return 'warn';
      if (param === '0' || param === 'false') return false;
    }
  } catch {
    // Ignore restricted location environments
  }

  const metaEnv = (import.meta as { env?: { DEV?: boolean } }).env;
  if (metaEnv !== undefined && 'DEV' in metaEnv) {
    return metaEnv.DEV ? 'warn' : false;
  }

  const proc = (globalThis as { process?: { versions?: { node?: string }; env?: Record<string, string | undefined> } }).process;
  if (proc?.versions?.node) {
    return proc.env?.NODE_ENV === 'production' ? false : 'warn';
  }

  return false;
}

export function createDiagnosticState(
  strict?: StrictMode,
  onDiagnostic?: (diag: GerryDiagnostic) => void,
): DiagnosticState {
  return {
    strict: resolveStrictMode(strict),
    onDiagnostic,
    emittedKeys: new Set<string>(),
  };
}

/**
 * Emits a structured SDK diagnostic according to `state.strict`:
 * - `'throw'`: invokes `onDiagnostic` and throws `GerrySdkError`
 * - `'warn'`: invokes `onDiagnostic` + `console.warn` once per deduplicated key
 * - `false`: stays silent
 */
export function emitDiagnostic(
  state: DiagnosticState,
  diag: GerryDiagnostic,
  dedupeKey?: string,
): void {
  if (state.strict === false) return;

  if (state.strict === 'throw') {
    state.onDiagnostic?.(diag);
    throw new GerrySdkError(diag);
  }

  const key = dedupeKey ?? `${diag.code}:${diag.phase}:${diag.message}`;
  if (state.emittedKeys.has(key)) return;
  state.emittedKeys.add(key);

  state.onDiagnostic?.(diag);
  const text = `[Gerry ${diag.code}] (${diag.phase}) ${diag.message} Fix: ${diag.fix}`;
  if (diag.context !== undefined) {
    console.warn(text, diag.context);
  } else {
    console.warn(text);
  }
}
