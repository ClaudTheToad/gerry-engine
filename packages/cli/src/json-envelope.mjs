import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

const TIMESTAMP_KEYS = new Set(['timestamp', 'timestampMs', 'durationMs', 'verifiedAt']);

const PATH_STRING_KEYS = new Set([
  'bundlePath',
  'cacheDir',
  'dir',
  'entryPath',
  'file',
  'filePath',
  'gameplaySource',
  'inPath',
  'jsonPath',
  'lockPath',
  'manifestPath',
  'outPath',
  'path',
  'projectRoot',
  'recordPath',
  'rootDir',
  'scenePath',
  'targetPath',
  'tracePath',
  'wasmDir',
]);

const PATH_ARRAY_KEYS = new Set(['files', 'gcolFiles', 'vatFiles']);

const SEVERITY_RANK = {
  error: 0,
  warn: 1,
  info: 2,
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveCanonical(targetPath) {
  let cur = resolve(targetPath);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) {
      return resolve(targetPath);
    }
    tail.unshift(basename(cur));
    cur = parent;
  }
  try {
    const realBase = realpathSync(cur);
    return tail.length === 0 ? realBase : resolve(realBase, ...tail);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * Converts a filesystem path to canonical POSIX format, relativized to `baseDir`
 * when the path lies inside `baseDir`.
 */
export function toPosixPath(inputPath, baseDir) {
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    return inputPath;
  }
  if (/^(?:https?:|data:|builtin:)/i.test(inputPath)) {
    return inputPath;
  }
  if (baseDir && isAbsolute(inputPath)) {
    const base = resolveCanonical(baseDir);
    const target = resolveCanonical(inputPath);
    const rel = relative(base, target);
    if (rel === '') {
      return '.';
    }
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
    return target.replace(/\\/g, '/');
  }
  return inputPath.replace(/\\/g, '/');
}

/**
 * Recursively sorts plain-object keys deterministically (code-point order)
 * and strips `undefined` properties.
 */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeJson(item)));
  }
  const out = {};
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    const v = value[key];
    if (v !== undefined) {
      out[key] = canonicalizeJson(v);
    }
  }
  return out;
}

/**
 * Normalizes known path fields and strips wall-clock timestamps when `!timing`.
 */
export function normalizeSummaryPaths(value, baseDir, options = {}) {
  const keepTiming = Boolean(options.timing);
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeSummaryPaths(item, baseDir, options));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (!keepTiming && TIMESTAMP_KEYS.has(k)) {
      continue;
    }
    if (PATH_STRING_KEYS.has(k) && typeof v === 'string') {
      out[k] = toPosixPath(v, baseDir);
    } else if (PATH_ARRAY_KEYS.has(k) && Array.isArray(v)) {
      out[k] = v.map((item) =>
        typeof item === 'string'
          ? toPosixPath(item, baseDir)
          : normalizeSummaryPaths(item, baseDir, options),
      );
    } else if (typeof v === 'object' && v !== null) {
      out[k] = normalizeSummaryPaths(v, baseDir, options);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function isFilesystemPathString(rawPath, baseDir) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false;
  if (/^[a-zA-Z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')) return true;
  if (rawPath.startsWith('/')) {
    // Distinguish JSON pointers like '/', '/dim', '/entities/0' from POSIX filesystem paths
    if (rawPath.length <= 1) return false;
    if (existsSync(rawPath)) return true;
    if (baseDir && isAbsolute(rawPath)) {
      const base = resolveCanonical(baseDir);
      if (dirname(base) === base) return false;
      const target = resolveCanonical(rawPath);
      const rel = relative(base, target);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    }
    return false;
  }
  return rawPath.includes('\\');
}

function normalizeDiagnosticItem(diag, baseDir) {
  if (!diag || typeof diag !== 'object') {
    return {
      code: 'GE_INFO',
      message: String(diag ?? ''),
      path: '/',
      severity: 'info',
    };
  }
  const severity =
    diag.severity === 'error' || diag.severity === 'warn' || diag.severity === 'info'
      ? diag.severity
      : 'info';
  const rawPath = typeof diag.path === 'string' && diag.path.length > 0 ? diag.path : '/';
  const normalized = {
    code: String(diag.code ?? 'GE_INFO'),
    message: String(diag.message ?? ''),
    path: isFilesystemPathString(rawPath, baseDir) ? toPosixPath(rawPath, baseDir) : rawPath,
    severity,
  };
  if (typeof diag.hint === 'string' && diag.hint.length > 0) {
    normalized.hint = diag.hint;
  }
  if (diag.data !== undefined && isPlainObject(diag.data) || Array.isArray(diag.data)) {
    normalized.data = normalizeSummaryPaths(diag.data, baseDir, { timing: true });
  } else if (diag.data !== undefined) {
    normalized.data = diag.data;
  }
  return normalized;
}

function compareDiagnostics(a, b) {
  const rankDiff = (SEVERITY_RANK[a.severity] ?? 2) - (SEVERITY_RANK[b.severity] ?? 2);
  if (rankDiff !== 0) return rankDiff;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return 0;
}

/**
 * Builds the canonical sorted v0.5.0 CLI `--json` envelope:
 * `{ command, diagnostics, ok, schemaVersion: 1, summary }` (plus `timing` only if `timing === true`).
 */
export function buildCliJsonEnvelope({
  command,
  ok,
  summary = null,
  diagnostics = [],
  timing = false,
  durationMs,
  baseDir,
}) {
  const normalizedSummary =
    summary !== undefined && summary !== null
      ? normalizeSummaryPaths(summary, baseDir, { timing })
      : null;

  const diagList = Array.isArray(diagnostics)
    ? diagnostics.map((d) => normalizeDiagnosticItem(d, baseDir)).sort(compareDiagnostics)
    : [];

  const envelope = {
    command: String(command),
    diagnostics: diagList,
    ok: Boolean(ok),
    schemaVersion: 1,
    summary: normalizedSummary,
  };

  if (timing === true && typeof durationMs === 'number' && Number.isFinite(durationMs)) {
    envelope.timing = {
      durationMs: Number(durationMs.toFixed(3)),
    };
  }

  return canonicalizeJson(envelope);
}

/**
 * Prints the canonical JSON envelope to stdout.
 */
export function printCliJsonEnvelope(opts) {
  const envelope = buildCliJsonEnvelope(opts);
  console.log(JSON.stringify(envelope, null, 2));
  return envelope;
}
