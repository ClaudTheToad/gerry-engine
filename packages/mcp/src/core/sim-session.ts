import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { redactSecrets, sanitizeChildEnv, WorkspaceRootRegistry } from '../security/sandbox.js';
import {
  acquireConcurrencySlot,
  ProcessReaper,
  registerSlotChildPid,
  waitForChildExit,
  type AcquiredSlotHandle,
} from '../session/reaper.js';

export interface SimWorkerCreateOptions {
  readonly sessionId?: string;
  readonly workspaceDir: string;
  readonly entryPath: string;
  readonly scenePath?: string;
  readonly wasmDir?: string;
  readonly dim?: 2 | 3;
  readonly seed?: number;
  readonly deterministicWasm?: boolean;
  readonly recordTrace?: boolean;
  readonly audioDsp?: boolean;
  readonly recordAudioPcm?: boolean;
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface SimIpcResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly message: string; readonly code?: string };
}

/**
 * Self-contained ESM bootstrap executed inside the isolated child worker process.
 * Watches `process.on('disconnect')` so the worker self-exits immediately if parent dies.
 */
export const SIM_WORKER_BOOTSTRAP_SCRIPT = `
import { existsSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.on('disconnect', () => {
  process.exit(0);
});

const WORKSPACE_ROOT = process.env.GERRY_SIM_WORKSPACE || process.cwd();
const CLI_MODULE_URL = process.env.GERRY_CLI_MODULE_URL;

function isFile(p) {
  try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
}

function probeTsOrJs(base) {
  if (isFile(base)) return base;
  const ext = extname(base).toLowerCase();
  if (ext === '.js' || ext === '.mjs') {
    const stem = base.slice(0, -ext.length);
    for (const r of ['.ts', '.mts', '.tsx', '.js', '.mjs']) {
      if (isFile(stem + r)) return stem + r;
    }
  }
  for (const s of ['.ts', '.mts', '.tsx', '/index.ts', '/index.mts', '.js', '.mjs', '/index.js']) {
    if (isFile(base + s)) return base + s;
  }
  return null;
}

function resolveGerryPkg(specifier, parentFile) {
  const m = /^@gerry-engine\\/([^/?#]+)(?:\\/([^?#]+))?/.exec(specifier);
  if (!m) return null;
  const pkg = m[1];
  const sub = m[2] || '';
  const bases = [WORKSPACE_ROOT];
  if (parentFile) {
    let cur = dirname(parentFile);
    for (let i = 0; i < 10; i++) {
      bases.push(cur);
      const p = dirname(cur);
      if (p === cur) break;
      cur = p;
    }
  }
  for (const root of bases) {
    const pkgDir = resolve(root, 'packages', pkg);
    const pkgJsonPath = resolve(pkgDir, 'package.json');
    if (!isFile(pkgJsonPath)) continue;
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      const expKey = sub ? './' + sub : '.';
      const rawTarget = pkgJson.exports?.[expKey];
      const targetStr = typeof rawTarget === 'string' ? rawTarget : rawTarget?.import || rawTarget?.default;
      if (targetStr) {
        const hit = probeTsOrJs(resolve(pkgDir, targetStr));
        if (hit) return pathToFileURL(hit).href;
        if (targetStr.startsWith('./dist/')) {
          const srcHit = probeTsOrJs(resolve(pkgDir, 'src', targetStr.slice('./dist/'.length)));
          if (srcHit) return pathToFileURL(srcHit).href;
        }
      }
      const fallback = sub ? probeTsOrJs(resolve(pkgDir, 'src', sub)) : probeTsOrJs(resolve(pkgDir, 'src/index'));
      if (fallback) return pathToFileURL(fallback).href;
    } catch {}
  }
  return null;
}

if (typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        const parentUrl = context?.parentURL;
        const parentFile = typeof parentUrl === 'string' && parentUrl.startsWith('file:') ? fileURLToPath(parentUrl.split('?')[0]) : null;
        if (parentFile && (specifier.startsWith('./') || specifier.startsWith('../'))) {
          const qIdx = specifier.indexOf('?');
          const hIdx = specifier.indexOf('#');
          const cut = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;
          const cleanSpec = cut >= 0 ? specifier.slice(0, cut) : specifier;
          const tail = cut >= 0 ? specifier.slice(cut) : '';
          const hit = probeTsOrJs(resolve(dirname(parentFile), cleanSpec));
          if (hit) return { url: pathToFileURL(hit).href + tail, shortCircuit: true };
        }
        if (specifier.startsWith('@gerry-engine/')) {
          const hitUrl = resolveGerryPkg(specifier, parentFile);
          if (hitUrl) return { url: hitUrl, shortCircuit: true };
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (typeof url === 'string' && url.startsWith('file:')) {
        const qIdx = url.indexOf('?');
        const hIdx = url.indexOf('#');
        const cut = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;
        if (cut >= 0) {
          const cleanUrl = url.slice(0, cut);
          const tail = url.slice(cut);
          if (tail.startsWith('?')) {
            const qEnd = tail.indexOf('#');
            const query = qEnd >= 0 ? tail.slice(1, qEnd) : tail.slice(1);
            const params = new URLSearchParams(query);
            if (params.has('url')) {
              return {
                format: 'module',
                source: 'export default ' + JSON.stringify(cleanUrl) + ';\\n',
                shortCircuit: true,
              };
            }
            if (params.has('raw')) {
              const rawFile = fileURLToPath(cleanUrl);
              if (isFile(rawFile)) {
                return {
                  format: 'module',
                  source: 'export default ' + JSON.stringify(readFileSync(rawFile, 'utf8')) + ';\\n',
                  shortCircuit: true,
                };
              }
            }
          }
        }
      }
      return nextLoad(url, context);
    },
  });
}

let session = null;

async function handleRequest(msg) {
  const { op, payload = {} } = msg;
  if (op === 'init') {
    const cliMod = await import(CLI_MODULE_URL);
    const { createHeadlessGame } = await cliMod.resolveHeadlessGameplayModule(payload.entryPath, payload.workspaceDir);
    const entryMod = await import(pathToFileURL(payload.entryPath).href);
    const game = entryMod.default || entryMod.game || (typeof entryMod.createGame === 'function' ? await entryMod.createGame(payload) : entryMod);
    session = await createHeadlessGame({
      game,
      rootDir: payload.workspaceDir,
      ...(payload.scenePath ? { scenePath: payload.scenePath } : {}),
      ...(payload.wasmDir ? { wasmDir: payload.wasmDir } : {}),
      ...(payload.dim !== undefined ? { dim: payload.dim } : {}),
      ...(payload.seed !== undefined ? { seed: payload.seed } : {}),
      ...(payload.deterministicWasm !== undefined ? { deterministicWasm: payload.deterministicWasm } : {}),
      ...(payload.recordTrace !== undefined ? { recordTrace: payload.recordTrace } : {}),
      ...(payload.audioDsp ? { audioDsp: true } : {}),
      ...(payload.recordAudioPcm !== undefined ? { recordAudioPcm: payload.recordAudioPcm } : {}),
    });
    return {
      hostMode: session.hostMode,
      dim: session.dim,
      seed: session.seed,
      abiVersion: session.abiVersion,
      deterministicWasm: session.deterministicWasm,
      stateHash: session.stateHash(),
    };
  }
  if (!session) throw new Error('Sim worker session is not initialized.');
  if (op === 'step') {
    await session.step(payload.ticks ?? 1, payload.dtSeconds);
    return { stateHash: session.stateHash(), tick: session.snapshot().tick };
  }
  if (op === 'setInput') {
    session.setInput(payload.frame ?? {});
    return { ok: true };
  }
  if (op === 'send') {
    session.send(payload.name, payload.payload);
    return { ok: true };
  }
  if (op === 'call') {
    return await session.call(payload.name, payload.payload);
  }
  if (op === 'stateHash') {
    return { stateHash: session.stateHash() };
  }
  if (op === 'snapshot') {
    const snap = session.snapshot();
    return { ...snap, uiState: Array.from(snap.uiState || []) };
  }
  if (op === 'oracle') {
    const oracle = session.oracle();
    return oracle.runAll(payload || {});
  }
  if (op === 'audioProof') {
    return session.audioProof({ captureWav: Boolean(payload.captureWav) });
  }
  if (op === 'exportTrace') {
    return session.exportTrace();
  }
  if (op === 'runTrace') {
    return await session.runTrace(payload.trace);
  }
  if (op === 'dispose') {
    await session.dispose();
    session = null;
    return { disposed: true };
  }
  throw new Error('Unknown sim worker op: ' + String(op));
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  const id = msg.id;
  try {
    const result = await handleRequest(msg);
    process.send?.({ id, ok: true, result });
    if (msg.op === 'dispose') {
      setImmediate(() => process.exit(0));
    }
  } catch (err) {
    process.send?.({
      id,
      ok: false,
      error: {
        message: err instanceof Error ? err.message : String(err),
        code: err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined,
      },
    });
  }
});

process.send?.({ id: 0, ok: true, result: { ready: true } });
`;

function resolveCliModuleUrl(workspaceDir?: string): string {
  const probePkgPaths: string[] = [];
  if (workspaceDir) {
    probePkgPaths.push(resolve(workspaceDir, 'package.json'));
  }
  probePkgPaths.push(import.meta.url);

  for (const base of probePkgPaths) {
    try {
      const req = createRequire(base);
      return pathToFileURL(req.resolve('@gerry-engine/cli')).href;
    } catch {
      // try next candidate
    }
  }

  const fileCandidates = [
    resolve(import.meta.dirname, '../../../cli/src/index.mjs'),
    resolve(import.meta.dirname, '../../packages/cli/src/index.mjs'),
    resolve(import.meta.dirname, '../../../packages/cli/src/index.mjs'),
  ];
  if (workspaceDir) {
    let cur = resolve(workspaceDir);
    for (let i = 0; i < 6; i++) {
      fileCandidates.push(resolve(cur, 'packages/cli/src/index.mjs'));
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  for (const fallback of fileCandidates) {
    if (existsSync(fallback)) {
      return pathToFileURL(fallback).href;
    }
  }
  throw new Error("Unable to resolve '@gerry-engine/cli' for sim worker.");
}

export class SimSessionHandle {
  public readonly sessionId: string;
  public readonly workspaceDir: string;
  public readonly pid: number | undefined;
  private readonly child: ChildProcess;
  private readonly slotHandle: AcquiredSlotHandle;
  private readonly reaper: ProcessReaper;
  private readonly onClosed?: () => void;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private nextReqId = 1;
  private disposed = false;
  private disposing = false;
  private disposePromise: Promise<void> | null = null;
  private readonly stdoutChunks: string[] = [];
  private readonly stderrChunks: string[] = [];

  public constructor(params: {
    sessionId: string;
    workspaceDir: string;
    child: ChildProcess;
    slotHandle: AcquiredSlotHandle;
    reaper: ProcessReaper;
    onClosed?: () => void;
  }) {
    this.sessionId = params.sessionId;
    this.workspaceDir = params.workspaceDir;
    this.child = params.child;
    this.pid = params.child.pid;
    this.slotHandle = params.slotHandle;
    this.reaper = params.reaper;
    this.onClosed = params.onClosed;

    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutChunks.push(redactSecrets(chunk.toString('utf8')));
      if (this.stdoutChunks.length > 40) this.stdoutChunks.shift();
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrChunks.push(redactSecrets(chunk.toString('utf8')));
      if (this.stderrChunks.length > 40) this.stderrChunks.shift();
    });

    this.child.on('message', (raw: SimIpcResponse) => {
      if (!raw || typeof raw !== 'object') return;
      const entry = this.pending.get(raw.id);
      if (!entry) return;
      this.pending.delete(raw.id);
      clearTimeout(entry.timer);
      if (raw.ok) {
        entry.resolve(raw.result);
      } else {
        const err = new Error(raw.error?.message ?? 'Sim worker IPC error');
        if (raw.error?.code) {
          (err as unknown as { code?: string }).code = raw.error.code;
        }
        entry.reject(err);
      }
    });

    const onExit = (code: number | null, signal: string | null) => {
      const msg = `Sim worker '${this.sessionId}' exited (code=${String(code)}, signal=${String(signal)}): ${this.stderrChunks.join('').slice(-300)}`;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(msg));
        this.pending.delete(id);
      }
      if (!this.disposing && !this.disposed) {
        this.slotHandle.release();
        this.reaper.unregisterSession(this.sessionId);
        this.onClosed?.();
      }
    };
    this.child.once('exit', onExit);
  }

  public getDiagnosticsTail(): { readonly stdoutTail: string; readonly stderrTail: string } {
    return {
      stdoutTail: this.stdoutChunks.join('').slice(-400),
      stderrTail: this.stderrChunks.join('').slice(-400),
    };
  }

  private sendRequestInternal<T = unknown>(
    op: string,
    payload?: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    this.slotHandle.touch();
    this.reaper.touchSession(this.sessionId);

    const id = this.nextReqId++;
    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`Sim worker '${this.sessionId}' timed out on op '${op}' after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolveReq as (v: unknown) => void,
        reject: rejectReq,
        timer,
      });
      try {
        this.child.send({ id, op, payload: payload ?? {} });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public request<T = unknown>(
    op: string,
    payload?: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.disposed || this.disposing) {
      return Promise.reject(new Error(`Sim session '${this.sessionId}' is disposed.`));
    }
    return this.sendRequestInternal<T>(op, payload, timeoutMs);
  }

  public step(ticks = 1, dtSeconds?: number, timeoutMs?: number): Promise<{ stateHash: string; tick: number }> {
    return this.request('step', { ticks, ...(dtSeconds !== undefined ? { dtSeconds } : {}) }, timeoutMs);
  }

  public setInput(frame: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.request('setInput', { frame });
  }

  public send(name: string, payload?: unknown): Promise<{ ok: boolean }> {
    return this.request('send', { name, payload });
  }

  public call<T = unknown>(name: string, payload?: unknown): Promise<T> {
    return this.request<T>('call', { name, payload });
  }

  public stateHash(): Promise<{ stateHash: string }> {
    return this.request('stateHash');
  }

  public snapshot(): Promise<Record<string, unknown>> {
    return this.request('snapshot');
  }

  public oracle(options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request('oracle', options);
  }

  public audioProof(options?: { readonly captureWav?: boolean }): Promise<Record<string, unknown>> {
    return this.request('audioProof', options);
  }

  public exportTrace(): Promise<Record<string, unknown>> {
    return this.request('exportTrace');
  }

  public runTrace(trace: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request('runTrace', { trace });
  }

  public forceCleanupFromReaper(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.disposing = true;
    this.disposed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Sim session '${this.sessionId}' was reaped.`));
      this.pending.delete(id);
    }
    this.slotHandle.release();
    this.onClosed?.();
    return Promise.resolve();
  }

  public dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    if (this.disposed) return Promise.resolve();
    this.disposing = true;
    this.disposePromise = (async () => {
      try {
        if (this.child.connected && this.child.exitCode === null) {
          await this.sendRequestInternal('dispose', {}, 3_000).catch(() => {});
          await waitForChildExit(this.child, 500);
        }
      } finally {
        this.disposed = true;
        await this.reaper.reapSession(this.sessionId, 'dispose');
        await waitForChildExit(this.child, 500);
        this.slotHandle.release();
        this.onClosed?.();
      }
    })();
    return this.disposePromise;
  }
}

export class SimSessionPool {
  private readonly sandbox: WorkspaceRootRegistry;
  private readonly reaper: ProcessReaper;
  private readonly sessions = new Map<string, SimSessionHandle>();

  public constructor(options: {
    readonly sandbox: WorkspaceRootRegistry;
    readonly reaper: ProcessReaper;
  }) {
    this.sandbox = options.sandbox;
    this.reaper = options.reaper;
  }

  public async spawnSession(options: SimWorkerCreateOptions): Promise<SimSessionHandle> {
    const workspaceDir = this.sandbox.resolvePath(options.workspaceDir, { label: 'workspaceDir' });
    const entryPath = this.sandbox.resolvePath(options.entryPath, {
      baseDir: workspaceDir,
      label: 'entryPath',
    });
    const scenePath = options.scenePath
      ? this.sandbox.resolvePath(options.scenePath, { baseDir: workspaceDir, label: 'scenePath' })
      : undefined;
    const wasmDir = options.wasmDir
      ? this.sandbox.resolvePath(options.wasmDir, { baseDir: workspaceDir, label: 'wasmDir' })
      : undefined;

    const sessionId =
      options.sessionId ??
      `sim-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    if (this.sessions.has(sessionId)) {
      throw new Error(`Sim session '${sessionId}' already exists.`);
    }
    const timeoutMs = options.timeoutMs ?? 30_000;

    const slotHandle = acquireConcurrencySlot(this.reaper.dataDir, 'sim', sessionId, {
      ttlMs: options.ttlMs,
    });

    let child: ChildProcess | null = null;
    let handle: SimSessionHandle | null = null;
    try {
      const cliModuleUrl = resolveCliModuleUrl(workspaceDir);
      child = spawn(
        process.execPath,
        ['--input-type=module', '-e', SIM_WORKER_BOOTSTRAP_SCRIPT],
        {
          cwd: workspaceDir,
          env: {
            ...sanitizeChildEnv(process.env),
            GERRY_SIM_WORKSPACE: workspaceDir,
            GERRY_CLI_MODULE_URL: cliModuleUrl,
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
        },
      );

      if (child.pid) {
        registerSlotChildPid(slotHandle, child.pid);
      }

      handle = new SimSessionHandle({
        sessionId,
        workspaceDir,
        child,
        slotHandle,
        reaper: this.reaper,
        onClosed: () => {
          this.sessions.delete(sessionId);
        },
      });

      this.reaper.registerSession({
        sessionId,
        kind: 'sim-worker',
        pid: child.pid,
        workspaceDir,
        ttlMs: options.ttlMs,
        abortSignal: options.abortSignal,
        cleanup: async () => {
          this.sessions.delete(sessionId);
          await handle?.forceCleanupFromReaper();
        },
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        const activeChild = child!;
        const timer = setTimeout(() => {
          activeChild.off('message', onMsg);
          activeChild.off('exit', onEarlyExit);
          rejectReady(new Error(`Sim worker '${sessionId}' timed out before IPC ready handshake.`));
        }, timeoutMs);
        const onMsg = (m: SimIpcResponse) => {
          if (m && m.id === 0) {
            clearTimeout(timer);
            activeChild.off('message', onMsg);
            activeChild.off('exit', onEarlyExit);
            resolveReady();
          }
        };
        const onEarlyExit = (code: number | null) => {
          clearTimeout(timer);
          activeChild.off('message', onMsg);
          const diag = handle?.getDiagnosticsTail();
          const tail = diag?.stderrTail || diag?.stdoutTail || '';
          rejectReady(
            new Error(
              `Sim worker '${sessionId}' exited before ready (code=${String(code)})${tail ? `: ${tail}` : '.'}`,
            ),
          );
        };
        activeChild.on('message', onMsg);
        activeChild.once('exit', onEarlyExit);
      });

      await handle.request(
        'init',
        {
          workspaceDir,
          entryPath,
          ...(scenePath ? { scenePath } : {}),
          ...(wasmDir ? { wasmDir } : {}),
          ...(options.dim !== undefined ? { dim: options.dim } : {}),
          ...(options.seed !== undefined ? { seed: options.seed } : {}),
          ...(options.deterministicWasm !== undefined
            ? { deterministicWasm: options.deterministicWasm }
            : {}),
          ...(options.recordTrace !== undefined ? { recordTrace: options.recordTrace } : {}),
          ...(options.audioDsp ? { audioDsp: true } : {}),
          ...(options.recordAudioPcm !== undefined
            ? { recordAudioPcm: options.recordAudioPcm }
            : {}),
        },
        timeoutMs,
      );

      this.sessions.set(sessionId, handle);
      return handle;
    } catch (err) {
      this.sessions.delete(sessionId);
      await this.reaper.reapSession(sessionId, 'init-failed').catch(() => {});
      if (child) {
        await waitForChildExit(child, 300);
      }
      slotHandle.release();
      throw err;
    }
  }

  public get(sessionId: string): SimSessionHandle | undefined {
    return this.sessions.get(sessionId);
  }

  public list(): readonly string[] {
    return [...this.sessions.keys()];
  }

  public async stop(sessionId: string): Promise<boolean> {
    const h = this.sessions.get(sessionId);
    if (!h) return false;
    this.sessions.delete(sessionId);
    await h.dispose();
    return true;
  }

  public async stopAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      await this.stop(id);
    }
  }
}
