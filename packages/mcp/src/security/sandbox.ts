import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const MAX_TOOL_RESULT_BYTES = 512 * 1024; // 512 KiB
export const MAX_APP_TOOL_RESULT_BYTES = 1024 * 1024; // 1 MiB for app-only artifact fetch

export class SandboxSecurityError extends Error {
  public readonly code: string;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'SandboxSecurityError';
    this.code = code;
    this.details = details;
  }
}

function normalizeForPlatformCompare(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

const HAS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const IS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;

function hasWindowsReservedSegment(rawPath: string): boolean {
  const segments = rawPath.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '.' || seg === '..') continue;
    // Skip drive-letter prefix at segment 0 (e.g. "C:")
    if (i === 0 && HAS_DRIVE_PREFIX_RE.test(seg) && seg.length === 2) continue;
    // Strip Windows NTFS Alternate Data Stream suffix (`CON:ads` -> `CON`)
    const colonIdx = seg.indexOf(':');
    const noAds = colonIdx >= 0 ? seg.slice(0, colonIdx) : seg;
    const stem = (noAds.split('.')[0] ?? '').toUpperCase();
    if (WINDOWS_RESERVED_BASENAMES.has(stem)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves a filesystem path canonically, walking up to the deepest existing ancestor
 * and calling `realpathSync` so symlink escapes are detected even for not-yet-created targets.
 */
export function resolveCanonicalPath(targetPath: string): string {
  let current = resolve(targetPath);
  const tail: string[] = [];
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

/**
 * Returns true if `candidatePath` resolves canonically inside (or equal to) `rootDir`.
 */
export function isPathWithinRoot(candidatePath: string, rootDir: string): boolean {
  const canonicalRoot = resolveCanonicalPath(rootDir);
  const canonicalCandidate = resolveCanonicalPath(candidatePath);
  const normRoot = normalizeForPlatformCompare(canonicalRoot);
  const normCandidate = normalizeForPlatformCompare(canonicalCandidate);
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate === normRoot || normCandidate.startsWith(prefix);
}

/**
 * Validates that an artifact filename is safe across POSIX and Windows filesystems.
 * Rejects NUL/control chars, leading `-`, `..`, path separators, drive prefixes,
 * and Windows reserved device names (`CON`, `NUL`, `COM1..9`, `LPT1..9`).
 */
export function resolveSafeArtifactName(fileName: string): string | null {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    return null;
  }
  if (CONTROL_CHAR_RE.test(fileName)) {
    return null;
  }
  if (
    fileName.startsWith('-') ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('..') ||
    fileName.includes(':') ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    !SAFE_FILENAME_RE.test(fileName)
  ) {
    return null;
  }
  const stem = (fileName.split('.')[0] ?? '').toUpperCase();
  if (WINDOWS_RESERVED_BASENAMES.has(stem)) {
    return null;
  }
  return fileName;
}

/**
 * Resolves `fileName` inside `baseDir`, guaranteeing strict canonical directory confinement.
 * Returns `null` if `fileName` is unsafe or escapes `baseDir` (including via symlinks).
 */
export function resolveSafeArtifactPath(baseDir: string, fileName: string): string | null {
  const safeName = resolveSafeArtifactName(fileName);
  if (!safeName || typeof baseDir !== 'string' || baseDir.length === 0) {
    return null;
  }
  const canonicalBase = resolveCanonicalPath(baseDir);
  const candidate = resolve(canonicalBase, safeName);
  if (!isPathWithinRoot(candidate, canonicalBase)) {
    return null;
  }
  return candidate;
}

/**
 * Recursively rejects `__proto__`, `constructor`, and `prototype` own property keys
 * across nested objects and arrays to prevent prototype pollution.
 */
export function assertNoPrototypePollution(value: unknown, ptr = '/'): void {
  const seen = new Set<object>();

  const walk = (cur: unknown, currentPtr: string): void => {
    if (!cur || typeof cur !== 'object') {
      return;
    }
    if (seen.has(cur)) {
      return;
    }
    seen.add(cur);

    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) {
        walk(cur[i], `${currentPtr}/${i}`);
      }
      return;
    }

    for (const key of Object.getOwnPropertyNames(cur)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw new SandboxSecurityError(
          'GE_SANDBOX_PROTOTYPE_POLLUTION',
          `Forbidden prototype-pollution key '${key}' at '${currentPtr}'.`,
          { key, path: currentPtr },
        );
      }
      const nextPtr = currentPtr === '/' ? `/${key}` : `${currentPtr}/${key}`;
      walk((cur as Record<string, unknown>)[key], nextPtr);
    }
  };

  walk(value, ptr);
}

/**
 * Validates that a URL targets strictly loopback HTTP (`http://127.0.0.1:*`,
 * `http://localhost:*`, or `http://[::1]:*`) with no credentials.
 */
export function assertLoopbackUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new SandboxSecurityError(
      'GE_SANDBOX_URL_INVALID',
      'Live session URL must be a non-empty string.',
    );
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    throw new SandboxSecurityError(
      'GE_SANDBOX_URL_INVALID',
      'Live session URL contains control characters.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SandboxSecurityError(
      'GE_SANDBOX_URL_INVALID',
      `Invalid live session URL '${rawUrl}'.`,
    );
  }
  if (parsed.protocol !== 'http:') {
    throw new SandboxSecurityError(
      'GE_SANDBOX_URL_PROTOCOL',
      `Refusing non-HTTP live URL protocol '${parsed.protocol}'. Only loopback http:// is allowed.`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SandboxSecurityError(
      'GE_SANDBOX_URL_AUTH',
      'Refusing URL with embedded credentials.',
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new SandboxSecurityError(
      'GE_SANDBOX_URL_NON_LOOPBACK',
      `Refusing non-loopback host '${parsed.hostname}'. Only 127.0.0.1 / localhost / [::1] are allowed.`,
    );
  }
  return parsed;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    assertLoopbackUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

/**
 * Enforces `--read-only` MCP server mode on any mutating operation.
 */
export function assertMutableAllowed(readOnly: boolean, operationName: string): void {
  if (readOnly) {
    throw new SandboxSecurityError(
      'GE_SANDBOX_READ_ONLY',
      `Operation '${operationName}' is blocked because the MCP server is running in --read-only mode.`,
      { operation: operationName },
    );
  }
}

const SECRET_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[REDACTED_GH_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_PAT]'],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [
    /((?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi,
    '$1[REDACTED]',
  ],
];

/**
 * Redacts common tokens, keys, passwords, and PEM blocks from logs/diagnostics.
 */
export function redactSecrets(input: string): string {
  if (typeof input !== 'string' || input.length === 0) {
    return input;
  }
  let out = input;
  for (const [pattern, replacement] of SECRET_REPLACEMENTS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replacement);
  }
  return out;
}

const SENSITIVE_KEY_RE =
  /^(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|refresh[_-]?token|session[_-]?(?:secret|token|key)|signing[_-]?key|encryption[_-]?key|authorization|credentials?|cookie|aws[_-]?(?:secret[_-]?access[_-]?key|session[_-]?token|access[_-]?key[_-]?id))$|(?:Secret|Token|ApiKey|AccessKey|PrivateKey|SecretKey|ClientSecret|AuthToken|RefreshToken|Password|Passwd|Passphrase|Credentials?)$|[_-](?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_KEY|ACCESS_KEY|PRIVATE_KEY|SECRET_KEY|CLIENT_SECRET|AUTH_TOKEN|REFRESH_TOKEN|CREDENTIAL|CREDENTIALS)$/i;

/**
 * Strips sensitive secret-bearing keys from child process environment dictionaries.
 */
export function sanitizeChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (SENSITIVE_KEY_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Recursively redacts secrets inside structured objects/arrays.
 */
export function redactSecretsInValue<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();

  const walk = (cur: unknown): unknown => {
    if (typeof cur === 'string') {
      return redactSecrets(cur);
    }
    if (!cur || typeof cur !== 'object') {
      return cur;
    }
    if (seen.has(cur)) {
      return seen.get(cur);
    }
    if (Array.isArray(cur)) {
      const arr: unknown[] = [];
      seen.set(cur, arr);
      for (const item of cur) {
        arr.push(walk(item));
      }
      return arr;
    }
    if (cur instanceof Uint8Array || ArrayBuffer.isView(cur)) {
      return cur;
    }
    const obj: Record<string, unknown> = {};
    seen.set(cur, obj);
    for (const key of Object.keys(cur)) {
      const rawVal = (cur as Record<string, unknown>)[key];
      if (SENSITIVE_KEY_RE.test(key) && typeof rawVal === 'string' && rawVal.length > 0) {
        obj[key] = '[REDACTED]';
      } else {
        obj[key] = walk(rawVal);
      }
    }
    return obj;
  };

  return walk(value) as T;
}

export interface McpRootDescriptor {
  readonly uri: string;
  readonly name?: string;
}

export interface PathConfinementOptions {
  readonly baseDir?: string;
  readonly label?: string;
  readonly allowAbsolute?: boolean;
}

/**
 * Dynamic workspace root allowlist combining `--workspace`, `process.cwd()`,
 * and MCP `roots/list` notifications.
 */
export class WorkspaceRootRegistry {
  private readonly cliRoots: string[] = [];
  private readonly mcpRoots: string[] = [];
  private readonly fallbackCwd: string;

  public constructor(options: {
    readonly workspaces?: readonly string[];
    readonly cwd?: string;
  } = {}) {
    this.fallbackCwd = resolveCanonicalPath(options.cwd ?? process.cwd());
    if (options.workspaces && options.workspaces.length > 0) {
      this.setCliWorkspaces(options.workspaces);
    }
  }

  public setCliWorkspaces(workspaces: readonly string[]): void {
    this.cliRoots.length = 0;
    for (const ws of workspaces) {
      this.addCanonicalRoot(this.cliRoots, ws);
    }
  }

  public addCliWorkspace(workspacePath: string): string {
    return this.addCanonicalRoot(this.cliRoots, workspacePath);
  }

  private static isFilesystemRoot(canonicalPath: string): boolean {
    let end = canonicalPath.length;
    while (end > 0 && (canonicalPath[end - 1] === '/' || canonicalPath[end - 1] === '\\')) {
      end--;
    }
    const cleaned = canonicalPath.slice(0, end);
    if (cleaned.length === 0) return true;
    // Windows drive root (`C:`) or POSIX `/`
    if (/^[A-Za-z]:$/.test(cleaned)) return true;
    return dirname(canonicalPath) === canonicalPath;
  }

  public updateFromMcpRoots(roots: readonly McpRootDescriptor[]): readonly string[] {
    const nextRoots: string[] = [];
    for (const root of roots) {
      if (!root || typeof root.uri !== 'string') continue;
      if (root.uri.startsWith('file://')) {
        try {
          const fsPath = fileURLToPath(root.uri);
          const canonical = resolveCanonicalPath(fsPath);
          if (WorkspaceRootRegistry.isFilesystemRoot(canonical)) {
            process.stderr.write(
              `[gerry-mcp] Ignoring overly broad MCP root '${canonical}'.\n`,
            );
            continue;
          }
          this.addCanonicalRoot(nextRoots, canonical);
        } catch {
          // ignore malformed file:// URI
        }
      }
    }
    this.mcpRoots.length = 0;
    this.mcpRoots.push(...nextRoots);
    return this.getRoots();
  }

  private addCanonicalRoot(targetList: string[], rawPath: string): string {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      throw new SandboxSecurityError('GE_SANDBOX_INVALID_ROOT', 'Workspace root cannot be empty.');
    }
    if (CONTROL_CHAR_RE.test(rawPath)) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_INVALID_ROOT',
        'Workspace root contains control characters.',
      );
    }
    const canonical = resolveCanonicalPath(rawPath);
    const norm = normalizeForPlatformCompare(canonical);
    if (!targetList.some((r) => normalizeForPlatformCompare(r) === norm)) {
      targetList.push(canonical);
    }
    return canonical;
  }

  public getRoots(): readonly string[] {
    const combined: string[] = [];
    const seen = new Set<string>();
    const push = (p: string): void => {
      const key = normalizeForPlatformCompare(p);
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(p);
      }
    };
    for (const r of this.cliRoots) push(r);
    for (const r of this.mcpRoots) push(r);
    if (combined.length === 0) {
      push(this.fallbackCwd);
    }
    return combined;
  }

  public getPrimaryRoot(): string {
    return this.getRoots()[0] ?? this.fallbackCwd;
  }

  public isAllowed(candidatePath: string): boolean {
    const roots = this.getRoots();
    return roots.some((root) => isPathWithinRoot(candidatePath, root));
  }

  /**
   * Resolves and confines `candidatePath` within the active workspace allowlist.
   * Rejects NUL/control characters, leading `-`, `..` escapes, symlink escapes,
   * and Windows reserved device names (`CON`, `NUL`, `COM*`, `LPT*`).
   */
  public resolvePath(
    candidatePath: string,
    opts: PathConfinementOptions = {},
  ): string {
    const label = opts.label ?? 'path';
    if (typeof candidatePath !== 'string' || candidatePath.trim().length === 0) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_INVALID_PATH',
        `${label} must be a non-empty string.`,
      );
    }
    if (CONTROL_CHAR_RE.test(candidatePath)) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_CONTROL_CHAR',
        `Refusing ${label} containing NUL or ASCII control characters.`,
      );
    }
    const trimmed = candidatePath.trim();
    if (trimmed.startsWith('-')) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_FLAG_INJECTION',
        `Refusing ${label} starting with '-' (potential flag injection): ${trimmed}`,
      );
    }
    if (hasWindowsReservedSegment(trimmed)) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_RESERVED_NAME',
        `Refusing ${label} containing Windows reserved device name: ${trimmed}`,
      );
    }
    if (opts.allowAbsolute === false && (isAbsolute(trimmed) || IS_DRIVE_RELATIVE_RE.test(trimmed))) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_ABSOLUTE_DISALLOWED',
        `Refusing absolute or drive-prefixed ${label}: ${trimmed}`,
      );
    }
    if (IS_DRIVE_RELATIVE_RE.test(trimmed)) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_INVALID_PATH',
        `Refusing drive-relative ${label} (specify relative to workspace or full path): ${trimmed}`,
      );
    }

    const baseDir = opts.baseDir
      ? this.resolvePath(opts.baseDir, { label: 'baseDir' })
      : this.getPrimaryRoot();
    const resolved = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
    const canonical = resolveCanonicalPath(resolved);

    const roots = this.getRoots();
    const matchingRoot = roots.find((r) => isPathWithinRoot(canonical, r));
    if (!matchingRoot) {
      throw new SandboxSecurityError(
        'GE_ROOT_TRAVERSAL',
        `Refusing ${label} outside allowed workspace roots (${roots.join(', ')}): ${trimmed}`,
        { candidate: canonical, roots },
      );
    }

    // Double-check symlinked segments via relative check against matchingRoot
    const rel = relative(matchingRoot, canonical);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new SandboxSecurityError(
        'GE_ROOT_TRAVERSAL',
        `Refusing ${label} escaping workspace root '${matchingRoot}': ${trimmed}`,
      );
    }

    return canonical;
  }
}

export interface ToolResultContentItem {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
  readonly [key: string]: unknown;
}

export interface GuardableToolResult {
  readonly content: readonly ToolResultContentItem[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly [key: string]: unknown;
}

/**
 * Enforces the 512 KiB `CallToolResult` payload cap (or custom `maxBytes`),
 * stripping inline binary payloads first and truncating oversized text/JSON cleanly.
 */
export function guardToolResultPayload<T extends GuardableToolResult>(
  result: T,
  maxBytes = MAX_TOOL_RESULT_BYTES,
): T {
  const measure = (val: unknown): number => Buffer.byteLength(JSON.stringify(val), 'utf8');
  const initialBytes = measure(result);
  if (initialBytes <= maxBytes) {
    return result;
  }

  // Step 1: Strip bulky inline base64 data items (image/audio) while preserving metadata
  const strippedContent: ToolResultContentItem[] = result.content.map((item) => {
    if (typeof item.data === 'string' && item.data.length > 1024) {
      return {
        type: 'text',
        text: `[omitted inline ${item.type} (${item.mimeType ?? 'binary'}, ${item.data.length} base64 chars) to stay under ${maxBytes} B payload limit]`,
      };
    }
    return item;
  });

  const candidate1: Record<string, unknown> = {
    ...result,
    content: strippedContent,
    ...(result.structuredContent
      ? {
          structuredContent: {
            ...result.structuredContent,
            _payloadGuarded: true,
            _originalBytes: initialBytes,
          },
        }
      : {}),
  };
  if (measure(candidate1) <= maxBytes) {
    return candidate1 as T;
  }

  // Step 2: Drop structuredContent bulk and keep truncated JSON summary inside a single text item
  const budgetForText = Math.max(512, maxBytes - 1024);
  const compactSummary = {
    _truncated: true,
    _originalBytes: initialBytes,
    _maxBytes: maxBytes,
    hint: 'Use targeted filters (--entity, --kind, --aabb) or inlineImage: false to keep results compact.',
    structuredPreview: result.structuredContent
      ? JSON.stringify(result.structuredContent).slice(0, Math.floor(budgetForText * 0.6))
      : undefined,
  };

  const primaryText = strippedContent
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n');

  const truncatedText =
    primaryText.length > Math.floor(budgetForText * 0.35)
      ? `${primaryText.slice(0, Math.floor(budgetForText * 0.35))}\n... [truncated from ${initialBytes} B]`
      : primaryText;

  const fallbackResult: Record<string, unknown> = {
    ...(result.isError ? { isError: true } : {}),
    content: [
      {
        type: 'text',
        text: truncatedText
          ? `${truncatedText}\n\n${JSON.stringify(compactSummary)}`
          : JSON.stringify(compactSummary),
      },
    ],
  };

  // Step 3: Hard guarantee under maxBytes
  if (measure(fallbackResult) > maxBytes) {
    const hardSlice = JSON.stringify({
      _truncated: true,
      _originalBytes: initialBytes,
      _maxBytes: maxBytes,
    });
    return {
      ...(result.isError ? { isError: true } : {}),
      content: [{ type: 'text', text: hardSlice.slice(0, Math.max(64, maxBytes - 128)) }],
    } as unknown as T;
  }

  return fallbackResult as T;
}
