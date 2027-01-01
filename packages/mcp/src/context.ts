import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCliJsonEnvelope,
  type CliDiagnostic,
  type CliJsonEnvelope,
} from '@gerry-engine/cli';
import { Compositor } from './core/compositor.js';
import { LiveSessionManager } from './core/live-session.js';
import { RsiEngine } from './core/rsi-engine.js';
import { SimSessionPool } from './core/sim-session.js';
import {
  assertMutableAllowed,
  assertNoPrototypePollution,
  guardToolResultPayload,
  MAX_TOOL_RESULT_BYTES,
  redactSecrets,
  redactSecretsInValue,
  resolveSafeArtifactPath,
  SandboxSecurityError,
  WorkspaceRootRegistry,
} from './security/sandbox.js';
import { atomicWriteFileSync, ProcessReaper, resolveMcpDataDir } from './session/reaper.js';

export const APP_INSPECTOR_RESOURCE_URI = 'ui://gerry-engine/inspector.html';

export interface StoredArtifactEntry {
  readonly id: string;
  readonly role: string;
  readonly mimeType: string;
  readonly path?: string;
  readonly text?: string;
  readonly base64?: string;
  readonly bytes: number;
  readonly createdAtMs: number;
}

export interface GerryMcpContextOptions {
  readonly workspaces?: readonly string[];
  readonly cwd?: string;
  readonly dataDir?: string;
  readonly readOnly?: boolean;
  readonly appHtmlPath?: string;
}

export interface ToolResultExtraBlock {
  readonly type: 'text' | 'image' | 'audio';
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export interface McpToolEnvelopeResult {
  [key: string]: unknown;
  readonly content: Array<{
    type: 'text';
    text: string;
  } | {
    type: 'image';
    data: string;
    mimeType: string;
  } | {
    type: 'audio';
    data: string;
    mimeType: string;
  }>;
  readonly structuredContent: Record<string, unknown>;
  readonly isError?: boolean;
}

export class GerryMcpContext {
  public readonly workspaceRoots: WorkspaceRootRegistry;
  public readonly dataDir: string;
  public readonly readOnly: boolean;
  public readonly appHtmlPath?: string;
  public readonly reaper: ProcessReaper;
  public readonly simPool: SimSessionPool;
  public readonly liveManager: LiveSessionManager;
  public readonly rsiEngine: RsiEngine;
  public readonly compositor: Compositor;
  private readonly artifacts = new Map<string, StoredArtifactEntry>();
  private readonly maxArtifacts = 64;

  public constructor(options: GerryMcpContextOptions = {}) {
    this.workspaceRoots = new WorkspaceRootRegistry({
      workspaces: options.workspaces,
      cwd: options.cwd,
    });
    const primaryRoot = this.workspaceRoots.getPrimaryRoot();
    this.dataDir = resolveMcpDataDir({
      dataDir: options.dataDir,
      workspaceDir: primaryRoot,
    });
    this.readOnly = Boolean(options.readOnly);
    this.appHtmlPath = options.appHtmlPath
      ? resolve(options.cwd ?? process.cwd(), options.appHtmlPath)
      : undefined;

    this.reaper = new ProcessReaper(this.dataDir);
    this.simPool = new SimSessionPool({
      sandbox: this.workspaceRoots,
      reaper: this.reaper,
    });
    this.liveManager = new LiveSessionManager({
      sandbox: this.workspaceRoots,
      reaper: this.reaper,
    });
    this.rsiEngine = new RsiEngine({
      workspaceDir: primaryRoot,
      workspaceDirProvider: () => this.getPrimaryRoot(),
      dataDir: this.dataDir,
      sandbox: this.workspaceRoots,
      readOnly: this.readOnly,
    });
    this.compositor = new Compositor();
  }

  public getPrimaryRoot(): string {
    return this.workspaceRoots.getPrimaryRoot();
  }

  public resolveWorkspace(inputWorkspace?: string): string {
    if (!inputWorkspace || inputWorkspace.trim().length === 0) {
      return this.getPrimaryRoot();
    }
    return this.workspaceRoots.resolvePath(inputWorkspace, { label: 'workspace' });
  }

  public assertMutable(operationName: string): void {
    assertMutableAllowed(this.readOnly, operationName);
  }

  public assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new SandboxSecurityError(
        'GE_MCP_ABORTED',
        'Operation aborted by client cancellation signal.',
      );
    }
  }

  public registerArtifact(entry: {
    readonly id?: string;
    readonly role: string;
    readonly mimeType: string;
    readonly path?: string;
    readonly text?: string;
    readonly base64?: string;
    readonly bytes?: number;
  }): StoredArtifactEntry {
    const id = entry.id ?? `art-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const computedBytes =
      entry.bytes ??
      (entry.text !== undefined
        ? Buffer.byteLength(entry.text, 'utf8')
        : entry.base64 !== undefined
          ? Buffer.byteLength(entry.base64, 'base64')
          : 0);
    const full: StoredArtifactEntry = {
      id,
      role: entry.role,
      mimeType: entry.mimeType,
      ...(entry.path ? { path: entry.path } : {}),
      ...(entry.text !== undefined ? { text: entry.text } : {}),
      ...(entry.base64 !== undefined ? { base64: entry.base64 } : {}),
      bytes: computedBytes,
      createdAtMs: Date.now(),
    };
    this.artifacts.set(id, full);
    if (this.artifacts.size > this.maxArtifacts) {
      const oldestKey = this.artifacts.keys().next().value;
      if (oldestKey !== undefined) {
        this.artifacts.delete(oldestKey);
      }
    }
    return full;
  }

  public getArtifact(artifactId: string): StoredArtifactEntry | null {
    const entry = this.artifacts.get(artifactId);
    if (!entry) return null;
    if (entry.base64 !== undefined || entry.text !== undefined) {
      return entry;
    }
    if (entry.path && existsSync(entry.path) && statSync(entry.path).isFile()) {
      if (entry.mimeType.startsWith('text/') || entry.mimeType === 'application/json') {
        const text = readFileSync(entry.path, 'utf8');
        return { ...entry, text, bytes: Buffer.byteLength(text, 'utf8') };
      }
      const buf = readFileSync(entry.path);
      return { ...entry, base64: buf.toString('base64'), bytes: buf.byteLength };
    }
    return entry;
  }

  public listArtifacts(): readonly Omit<StoredArtifactEntry, 'base64' | 'text'>[] {
    return [...this.artifacts.values()].map(({ base64: _b, text: _t, ...meta }) => meta);
  }

  public saveArtifactFile(fileName: string, bytes: Uint8Array, subdir = 'artifacts'): string {
    const dir = resolve(this.dataDir, subdir);
    mkdirSync(dir, { recursive: true });
    const abs = resolveSafeArtifactPath(dir, fileName);
    if (!abs) {
      throw new SandboxSecurityError(
        'GE_SANDBOX_INVALID_PATH',
        `Unsafe artifact filename '${fileName}'.`,
      );
    }
    atomicWriteFileSync(abs, bytes);
    return abs;
  }

  public resolveInspectorHtmlPath(): string | null {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      this.appHtmlPath,
      resolve(here, 'app/inspector.html'),
      resolve(here, '../app/inspector.html'),
      resolve(here, 'ui/inspector.html'),
      resolve(here, '../ui/inspector.html'),
      resolve(here, '../dist/app/inspector.html'),
      resolve(here, '../../dist/app/inspector.html'),
      resolve(this.getPrimaryRoot(), 'packages/mcp/dist/app/inspector.html'),
    ].filter((p): p is string => Boolean(p));

    for (const candidate of candidates) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return null;
  }

  public readInspectorHtml(): { readonly path: string | null; readonly html: string } {
    const htmlPath = this.resolveInspectorHtmlPath();
    if (htmlPath) {
      return { path: htmlPath, html: readFileSync(htmlPath, 'utf8') };
    }
    // Self-contained fallback if dist/app/inspector.html has not been built yet
    return {
      path: null,
      html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Gerry Engine Inspector</title></head>
<body style="font-family:system-ui,sans-serif;padding:16px;">
  <h2>Gerry Engine Inspector</h2>
  <p>Built inspector bundle not found at <code>dist/app/inspector.html</code>. Run <code>node scripts/build-packages.mjs --packages mcp</code>.</p>
</body>
</html>`,
    };
  }

  public buildEnvelope<TSummary = Record<string, unknown> | null>(opts: {
    readonly command: string;
    readonly ok: boolean;
    readonly summary: TSummary;
    readonly diagnostics?: readonly CliDiagnostic[];
    readonly timing?: boolean;
    readonly durationMs?: number;
    readonly baseDir?: string;
  }): CliJsonEnvelope<TSummary> {
    const sanitized = redactSecretsInValue(opts.summary);
    const sanitizedDiags = (opts.diagnostics ?? []).map((d) => ({
      ...d,
      message: redactSecrets(d.message),
      ...(d.hint ? { hint: redactSecrets(d.hint) } : {}),
    }));
    return buildCliJsonEnvelope({
      command: opts.command,
      ok: opts.ok,
      summary: sanitized,
      diagnostics: sanitizedDiags,
      timing: opts.timing,
      durationMs: opts.durationMs,
      baseDir: opts.baseDir ?? this.getPrimaryRoot(),
    });
  }

  private static stripLargeBase64ForText(value: unknown): unknown {
    const seen = new WeakMap<object, unknown>();
    const walk = (cur: unknown): unknown => {
      if (!cur || typeof cur !== 'object') return cur;
      if (seen.has(cur)) return seen.get(cur);
      if (Array.isArray(cur)) {
        const arr: unknown[] = [];
        seen.set(cur, arr);
        for (const item of cur) arr.push(walk(item));
        return arr;
      }
      if (cur instanceof Uint8Array || ArrayBuffer.isView(cur)) return cur;
      const out: Record<string, unknown> = {};
      seen.set(cur, out);
      for (const [key, rawVal] of Object.entries(cur)) {
        if (
          (key === 'base64' || key === 'wavBase64' || key === 'inlineImageBase64') &&
          typeof rawVal === 'string' &&
          rawVal.length > 256
        ) {
          out[key] = '[omitted; see structuredContent]';
        } else {
          out[key] = walk(rawVal);
        }
      }
      return out;
    };
    return walk(value);
  }

  public toToolResult<TSummary = Record<string, unknown> | null>(opts: {
    readonly command: string;
    readonly ok: boolean;
    readonly summary: TSummary;
    readonly diagnostics?: readonly CliDiagnostic[];
    readonly timing?: boolean;
    readonly durationMs?: number;
    readonly baseDir?: string;
    readonly extraContent?: readonly ToolResultExtraBlock[];
    readonly omitBase64FromText?: boolean;
    readonly maxPayloadBytes?: number;
  }): McpToolEnvelopeResult {
    const envelope = this.buildEnvelope(opts);
    const textEnvelope = opts.omitBase64FromText
      ? GerryMcpContext.stripLargeBase64ForText(envelope)
      : envelope;
    const content: McpToolEnvelopeResult['content'] = [
      {
        type: 'text',
        text: JSON.stringify(textEnvelope),
      },
    ];
    if (opts.extraContent) {
      for (const item of opts.extraContent) {
        if (item.type === 'image' && item.data && item.mimeType) {
          content.push({ type: 'image', data: item.data, mimeType: item.mimeType });
        } else if (item.type === 'audio' && item.data && item.mimeType) {
          content.push({ type: 'audio', data: item.data, mimeType: item.mimeType });
        } else if (item.type === 'text' && item.text) {
          content.push({ type: 'text', text: redactSecrets(item.text) });
        }
      }
    }

    const result: McpToolEnvelopeResult = {
      ...(opts.ok ? {} : { isError: true }),
      content,
      structuredContent: envelope as unknown as Record<string, unknown>,
    };
    return guardToolResultPayload(result, opts.maxPayloadBytes ?? MAX_TOOL_RESULT_BYTES);
  }

  public errorToToolResult(
    command: string,
    err: unknown,
    options: { readonly baseDir?: string; readonly timing?: boolean; readonly durationMs?: number } = {},
  ): McpToolEnvelopeResult {
    const code =
      err instanceof SandboxSecurityError
        ? err.code
        : err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'GE_MCP_TOOL_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    const hint =
      err && typeof err === 'object' && 'fix' in err && typeof (err as { fix?: unknown }).fix === 'string'
        ? (err as { fix: string }).fix
        : undefined;
    return this.toToolResult({
      command,
      ok: false,
      summary: null,
      diagnostics: [
        {
          code,
          severity: 'error',
          path: '/',
          message: redactSecrets(message),
          ...(hint ? { hint: redactSecrets(hint) } : {}),
        },
      ],
      timing: options.timing,
      durationMs: options.durationMs,
      baseDir: options.baseDir,
    });
  }

  public async dispose(): Promise<void> {
    this.reaper.stopIdleSweep();
    try {
      await Promise.allSettled([
        this.liveManager.stopAll(),
        this.simPool.stopAll(),
      ]);
      await this.reaper.reapAll('context-dispose');
    } finally {
      this.reaper.dispose();
    }
  }
}

export function assertSafeInputObject(value: unknown): void {
  if (value && typeof value === 'object') {
    assertNoPrototypePollution(value);
  }
}

export function resolveMonorepoRootFromWorkspace(workspaceDir: string): string | null {
  let cur = resolve(workspaceDir);
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(cur, 'scripts/preflight.mjs')) && existsSync(resolve(cur, 'packages/cli/package.json'))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidate = resolve(here, '../../..');
  if (existsSync(resolve(candidate, 'scripts/preflight.mjs'))) {
    return candidate;
  }
  return null;
}

export function safeBasename(p: string): string {
  return basename(p);
}
