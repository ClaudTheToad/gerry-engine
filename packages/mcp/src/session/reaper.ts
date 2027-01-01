import { spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { resolveSafeArtifactName, resolveSafeArtifactPath } from '../security/sandbox.js';

export const DEFAULT_MAX_LIVE_BROWSERS = 2;
export const DEFAULT_MAX_SIM_WORKERS = 4;
export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export type SessionKind = 'live-browser' | 'vite' | 'sim-worker';
export type SlotResourceKind = 'browser' | 'sim';

export interface SessionPidRecord {
  readonly schema: 'gerry.mcp-session-pid/1';
  readonly sessionId: string;
  readonly kind: SessionKind;
  readonly pid: number;
  readonly pgid?: number;
  readonly parentPid: number;
  readonly port?: number;
  readonly startedAtMs: number;
  readonly lastActiveAtMs: number;
  readonly ttlMs: number;
  readonly workspaceDir?: string;
}

export interface SlotLockRecord {
  readonly schema: 'gerry.mcp-slot/1';
  readonly slotKind: SlotResourceKind;
  readonly slotIndex: number;
  readonly sessionId: string;
  readonly ownerPid: number;
  readonly childPid?: number;
  /** @deprecated Child PID when registered; never populated with ownerPid. */
  readonly pid?: number;
  readonly parentPid: number;
  readonly acquiredAtMs: number;
  readonly lastActiveAtMs: number;
  readonly ttlMs: number;
}

export interface DataDirResolutionOptions {
  readonly dataDir?: string;
  readonly workspaceDir?: string;
  readonly env?: Record<string, string | undefined>;
}

/**
 * Multi-harness data-dir resolution:
 * `--data-dir` -> `GERRY_MCP_DATA_DIR` -> `PLUGIN_DATA` -> `<workspace>/.gerry/mcp-data` -> `os.tmpdir()/gerry-mcp-data`.
 */
export function resolveMcpDataDir(options: DataDirResolutionOptions = {}): string {
  const env = options.env ?? process.env;
  const explicit = options.dataDir?.trim();
  if (explicit) {
    return resolve(explicit);
  }
  const envDataDir = env.GERRY_MCP_DATA_DIR?.trim();
  if (envDataDir) {
    return resolve(envDataDir);
  }
  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) {
    return resolve(pluginData);
  }
  const workspaceDir = options.workspaceDir?.trim();
  if (workspaceDir) {
    return resolve(workspaceDir, '.gerry', 'mcp-data');
  }
  return resolve(tmpdir(), 'gerry-mcp-data');
}

/**
 * Allocates an ephemeral loopback port (`127.0.0.1:0`).
 */
export function allocateEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once('error', (err) => {
      rejectPort(err);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => rejectPort(new Error('Failed to obtain ephemeral TCP port.')));
        return;
      }
      const { port } = addr;
      server.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

function renameWithWinRetry(srcPath: string, destPath: string): void {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
      if (
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
      ) {
        const until = Date.now() + 25 * (attempt + 1);
        while (Date.now() < until) {
          // brief synchronous backoff for Windows AV / indexer locks
        }
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

export function atomicWriteFileSync(absPath: string, content: string | Uint8Array): void {
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });
  const name = basename(absPath);
  const tmpPath = resolve(
    dir,
    `.${name}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.part`,
  );
  writeFileSync(tmpPath, content);
  try {
    renameWithWinRetry(tmpPath, absPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function safeUnlink(absPath: string): void {
  try {
    if (existsSync(absPath)) {
      unlinkSync(absPath);
    }
  } catch {
    // ignore
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    return code === 'EPERM';
  }
}

export interface ReapProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawnSyncImpl?: typeof spawnSync;
  readonly killImpl?: typeof process.kill;
}

export interface ReapProcessTreeResult {
  readonly pid: number;
  readonly method: 'taskkill' | 'posix-group' | 'posix-pid' | 'noop';
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Cross-platform process-tree terminator:
 * - Windows: `taskkill /PID <pid> /T /F` (`shell: false`, `windowsHide: true`)
 * - POSIX: `process.kill(-pid, 'SIGKILL')`, falling back to `process.kill(pid, 'SIGKILL')`
 */
export function reapProcessTree(
  pid: number,
  options: ReapProcessTreeOptions = {},
): ReapProcessTreeResult {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return { pid, method: 'noop', ok: false, error: 'Invalid or self PID' };
  }
  const platform = options.platform ?? process.platform;
  const killFn = options.killImpl ?? process.kill.bind(process);

  if (platform === 'win32') {
    const runSync = options.spawnSyncImpl ?? spawnSync;
    const res = runSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (res.status === 0) {
      return { pid, method: 'taskkill', ok: true };
    }
    try {
      killFn(pid, 'SIGKILL');
      return { pid, method: 'taskkill', ok: true };
    } catch (err) {
      const msg = res.stderr?.trim() || (err instanceof Error ? err.message : String(err));
      const alreadyGone = /not found|no running instance|ESRCH/i.test(msg);
      return {
        pid,
        method: 'taskkill',
        ok: alreadyGone,
        ...(alreadyGone ? {} : { error: msg }),
      };
    }
  }

  try {
    killFn(-pid, 'SIGKILL');
    return { pid, method: 'posix-group', ok: true };
  } catch (groupErr) {
    const code =
      groupErr && typeof groupErr === 'object' ? (groupErr as { code?: string }).code : '';
    if (code === 'ESRCH') {
      // Process group may not exist if child wasn't detached; try direct pid
      try {
        killFn(pid, 'SIGKILL');
        return { pid, method: 'posix-pid', ok: true };
      } catch (pidErr) {
        const pidCode =
          pidErr && typeof pidErr === 'object' ? (pidErr as { code?: string }).code : '';
        return {
          pid,
          method: 'posix-pid',
          ok: pidCode === 'ESRCH',
          ...(pidCode === 'ESRCH'
            ? {}
            : { error: pidErr instanceof Error ? pidErr.message : String(pidErr) }),
        };
      }
    }
    try {
      killFn(pid, 'SIGKILL');
      return { pid, method: 'posix-pid', ok: true };
    } catch (pidErr) {
      return {
        pid,
        method: 'posix-pid',
        ok: false,
        error: pidErr instanceof Error ? pidErr.message : String(pidErr),
      };
    }
  }
}

function getSessionsDir(dataDir: string): string {
  return resolve(dataDir, 'sessions');
}

function getSlotsDir(dataDir: string): string {
  return resolve(dataDir, 'slots');
}

function resolveSessionLockPath(dataDir: string, sessionId: string): string {
  const safeId = resolveSafeArtifactName(sessionId);
  if (!safeId) {
    throw new Error(`Unsafe sessionId '${sessionId}'.`);
  }
  const sessionsDir = getSessionsDir(dataDir);
  mkdirSync(sessionsDir, { recursive: true });
  const abs = resolveSafeArtifactPath(sessionsDir, `${safeId}.pid.json`);
  if (!abs) {
    throw new Error(`Invalid session lock path for '${sessionId}'.`);
  }
  return abs;
}

/**
 * Atomically writes a per-session PID lockfile (`${dataDir}/sessions/<sessionId>.pid.json`).
 * Never uses a shared `active-pids.json` registry.
 */
export function writeSessionPidLock(
  dataDir: string,
  record: Omit<SessionPidRecord, 'schema' | 'parentPid'>,
): string {
  const lockPath = resolveSessionLockPath(dataDir, record.sessionId);
  const fullRecord: SessionPidRecord = {
    schema: 'gerry.mcp-session-pid/1',
    parentPid: process.pid,
    ...record,
  };
  atomicWriteFileSync(lockPath, `${JSON.stringify(fullRecord, null, 2)}\n`);
  return lockPath;
}

export function readSessionPidLock(dataDir: string, sessionId: string): SessionPidRecord | null {
  const lockPath = resolveSessionLockPath(dataDir, sessionId);
  if (!existsSync(lockPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as SessionPidRecord;
    return parsed && typeof parsed.pid === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

export function touchSessionPidLock(dataDir: string, sessionId: string, nowMs = Date.now()): boolean {
  const existing = readSessionPidLock(dataDir, sessionId);
  if (!existing) return false;
  writeSessionPidLock(dataDir, {
    ...existing,
    lastActiveAtMs: nowMs,
  });
  return true;
}

export function removeSessionPidLock(dataDir: string, sessionId: string): void {
  const lockPath = resolveSessionLockPath(dataDir, sessionId);
  safeUnlink(lockPath);
}

export function listSessionPidLocks(dataDir: string): SessionPidRecord[] {
  const sessionsDir = getSessionsDir(dataDir);
  if (!existsSync(sessionsDir)) return [];
  const out: SessionPidRecord[] = [];
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.pid.json')) continue;
    const abs = resolve(sessionsDir, entry.name);
    try {
      const parsed = JSON.parse(readFileSync(abs, 'utf8')) as SessionPidRecord;
      if (parsed && typeof parsed.pid === 'number') {
        out.push(parsed);
      }
    } catch {
      // ignore corrupt partial lock
    }
  }
  return out;
}

export interface AcquiredSlotHandle {
  readonly slotKind: SlotResourceKind;
  readonly slotIndex: number;
  readonly slotPath: string;
  readonly sessionId: string;
  setChildPid(childPid: number): void;
  touch(nowMs?: number): void;
  release(): void;
}

export function registerSlotChildPid(slotHandle: AcquiredSlotHandle, childPid: number): void {
  if (Number.isInteger(childPid) && childPid > 0) {
    slotHandle.setChildPid(childPid);
  }
}

/**
 * Reaps any dead or idle-expired sessions and slot lockfiles across `${dataDir}/sessions`
 * and `${dataDir}/slots`. Never terminates slot `ownerPid`/`parentPid` (MCP server processes).
 */
export function sweepStaleSessionsAndSlots(
  dataDir: string,
  options: {
    readonly nowMs?: number;
    readonly defaultTtlMs?: number;
    readonly isPidAliveImpl?: (pid: number) => boolean;
    readonly reapImpl?: (pid: number) => ReapProcessTreeResult;
  } = {},
): { readonly reapedPids: number[]; readonly removedLocks: number } {
  const nowMs = options.nowMs ?? Date.now();
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const checkAlive = options.isPidAliveImpl ?? isPidAlive;
  const reap = options.reapImpl ?? ((pid: number) => reapProcessTree(pid));

  const reapedPids: number[] = [];
  let removedLocks = 0;

  const isStale = (pid: number, lastActiveAtMs: number, ttlMs: number): boolean => {
    if (!checkAlive(pid)) return true;
    const effectiveTtl = ttlMs > 0 ? ttlMs : defaultTtlMs;
    return nowMs - lastActiveAtMs > effectiveTtl;
  };

  const sessionsDir = getSessionsDir(dataDir);
  if (existsSync(sessionsDir)) {
    for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.pid.json')) continue;
      const abs = resolve(sessionsDir, entry.name);
      try {
        const rec = JSON.parse(readFileSync(abs, 'utf8')) as SessionPidRecord;
        if (isStale(rec.pid, rec.lastActiveAtMs, rec.ttlMs)) {
          if (checkAlive(rec.pid)) {
            reap(rec.pid);
            reapedPids.push(rec.pid);
          }
          safeUnlink(abs);
          removedLocks += 1;
        }
      } catch {
        safeUnlink(abs);
        removedLocks += 1;
      }
    }
  }

  const slotsDir = getSlotsDir(dataDir);
  if (existsSync(slotsDir)) {
    for (const entry of readdirSync(slotsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.slot.json')) continue;
      const abs = resolve(slotsDir, entry.name);
      try {
        const rec = JSON.parse(readFileSync(abs, 'utf8')) as Partial<SlotLockRecord>;
        const ownerPid =
          typeof rec.ownerPid === 'number'
            ? rec.ownerPid
            : typeof rec.parentPid === 'number'
              ? rec.parentPid
              : undefined;
        const childPid =
          typeof rec.childPid === 'number'
            ? rec.childPid
            : typeof rec.pid === 'number' && rec.pid !== ownerPid
              ? rec.pid
              : undefined;
        const effectiveTtl =
          typeof rec.ttlMs === 'number' && rec.ttlMs > 0 ? rec.ttlMs : defaultTtlMs;
        const lastActiveAtMs = typeof rec.lastActiveAtMs === 'number' ? rec.lastActiveAtMs : 0;

        const ownerDead = ownerPid !== undefined ? !checkAlive(ownerPid) : false;
        const childDead = childPid !== undefined ? !checkAlive(childPid) : false;
        const ttlExpired = nowMs - lastActiveAtMs > effectiveTtl;

        if (ownerDead || childDead || ttlExpired) {
          if (childPid !== undefined && childPid !== ownerPid && checkAlive(childPid)) {
            reap(childPid);
            reapedPids.push(childPid);
          }
          safeUnlink(abs);
          removedLocks += 1;
        }
      } catch {
        safeUnlink(abs);
        removedLocks += 1;
      }
    }
  }

  return { reapedPids, removedLocks };
}

/**
 * Acquires an exclusive file-based concurrency slot (`wx` atomic create):
 * - `'browser'`: max 2 live browsers (default)
 * - `'sim'`: max 4 sim workers (default)
 */
export function acquireConcurrencySlot(
  dataDir: string,
  slotKind: SlotResourceKind,
  sessionId: string,
  options: {
    readonly pid?: number;
    readonly maxSlots?: number;
    readonly ttlMs?: number;
    readonly nowMs?: number;
    readonly isPidAliveImpl?: (pid: number) => boolean;
    readonly reapImpl?: (pid: number) => ReapProcessTreeResult;
  } = {},
): AcquiredSlotHandle {
  const safeSessionId = resolveSafeArtifactName(sessionId);
  if (!safeSessionId) {
    throw new Error(`Unsafe sessionId '${sessionId}' for concurrency slot.`);
  }
  const maxSlots =
    options.maxSlots ??
    (slotKind === 'browser' ? DEFAULT_MAX_LIVE_BROWSERS : DEFAULT_MAX_SIM_WORKERS);
  const ttlMs = options.ttlMs ?? DEFAULT_IDLE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  const explicitChildPid =
    options.pid !== undefined && Number.isInteger(options.pid) && options.pid > 0 && options.pid !== process.pid
      ? options.pid
      : undefined;

  sweepStaleSessionsAndSlots(dataDir, {
    nowMs,
    defaultTtlMs: ttlMs,
    isPidAliveImpl: options.isPidAliveImpl,
    reapImpl: options.reapImpl,
  });

  const slotsDir = getSlotsDir(dataDir);
  mkdirSync(slotsDir, { recursive: true });

  for (let idx = 0; idx < maxSlots; idx++) {
    const slotFile = `${slotKind}-${idx}.slot.json`;
    const slotPath = resolveSafeArtifactPath(slotsDir, slotFile);
    if (!slotPath) continue;

    let record: SlotLockRecord = {
      schema: 'gerry.mcp-slot/1',
      slotKind,
      slotIndex: idx,
      sessionId: safeSessionId,
      ownerPid: process.pid,
      ...(explicitChildPid !== undefined ? { childPid: explicitChildPid, pid: explicitChildPid } : {}),
      parentPid: process.pid,
      acquiredAtMs: nowMs,
      lastActiveAtMs: nowMs,
      ttlMs,
    };

    try {
      writeFileSync(slotPath, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
      const writeRecordIfOwned = (nextRecord: SlotLockRecord): void => {
        if (!existsSync(slotPath)) return;
        try {
          const existing = JSON.parse(readFileSync(slotPath, 'utf8')) as Partial<SlotLockRecord>;
          if (existing.sessionId !== safeSessionId) return;
        } catch {
          return;
        }
        record = nextRecord;
        atomicWriteFileSync(slotPath, `${JSON.stringify(record, null, 2)}\n`);
      };
      return {
        slotKind,
        slotIndex: idx,
        slotPath,
        sessionId: safeSessionId,
        setChildPid(childPid: number) {
          if (!Number.isInteger(childPid) || childPid <= 0 || childPid === process.pid) return;
          writeRecordIfOwned({
            ...record,
            childPid,
            pid: childPid,
            lastActiveAtMs: Date.now(),
          });
        },
        touch(touchNow = Date.now()) {
          writeRecordIfOwned({ ...record, lastActiveAtMs: touchNow });
        },
        release() {
          try {
            if (existsSync(slotPath) && statSync(slotPath).isFile()) {
              const current = JSON.parse(readFileSync(slotPath, 'utf8')) as SlotLockRecord;
              if (current.sessionId === safeSessionId) {
                safeUnlink(slotPath);
              }
            }
          } catch {
            safeUnlink(slotPath);
          }
        },
      };
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
      if (code === 'EEXIST') {
        continue;
      }
      throw err;
    }
  }

  throw new Error(
    `Concurrency limit reached for '${slotKind}' slots (max=${maxSlots}). Close an existing session or wait for idle TTL (${Math.round(ttlMs / 1000)}s).`,
  );
}

export interface ManagedSessionEntry {
  readonly sessionId: string;
  readonly kind: SessionKind;
  readonly pid?: number;
  readonly cleanup: (reason: string) => void | Promise<void>;
  readonly abortSignal?: AbortSignal;
  readonly ttlMs: number;
  lastActiveAtMs: number;
}

/**
 * Coordinates process-tree cleanup across `SIGINT`, `SIGTERM`, `stdin` EOF/close,
 * idle TTL timers, and `AbortSignal` cancellations.
 */
export class ProcessReaper {
  public readonly dataDir: string;
  private readonly entries = new Map<string, ManagedSessionEntry>();
  private readonly abortListeners = new Map<string, { signal: AbortSignal; fn: () => void }>();
  private hooksAttached = false;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private reapAllPromise: Promise<void> | null = null;
  private stdinHookAttached = false;
  private sigIntListener: (() => void) | null = null;
  private sigTermListener: (() => void) | null = null;
  private exitListener: (() => void) | null = null;
  private stdinEndListener: (() => void) | null = null;
  private stdinCloseListener: (() => void) | null = null;

  public constructor(dataDir: string) {
    this.dataDir = resolve(dataDir);
  }

  public registerSession(entry: {
    readonly sessionId: string;
    readonly kind: SessionKind;
    readonly pid?: number;
    readonly port?: number;
    readonly workspaceDir?: string;
    readonly ttlMs?: number;
    readonly abortSignal?: AbortSignal;
    readonly cleanup: (reason: string) => void | Promise<void>;
  }): void {
    const now = Date.now();
    const ttlMs = entry.ttlMs ?? DEFAULT_IDLE_TTL_MS;
    if (entry.pid && entry.pid > 0) {
      writeSessionPidLock(this.dataDir, {
        sessionId: entry.sessionId,
        kind: entry.kind,
        pid: entry.pid,
        pgid: process.platform !== 'win32' ? entry.pid : undefined,
        port: entry.port,
        startedAtMs: now,
        lastActiveAtMs: now,
        ttlMs,
        workspaceDir: entry.workspaceDir,
      });
    }

    const managed: ManagedSessionEntry = {
      sessionId: entry.sessionId,
      kind: entry.kind,
      pid: entry.pid,
      cleanup: entry.cleanup,
      abortSignal: entry.abortSignal,
      ttlMs,
      lastActiveAtMs: now,
    };
    this.entries.set(entry.sessionId, managed);

    if (entry.abortSignal) {
      if (entry.abortSignal.aborted) {
        void this.reapSession(entry.sessionId, 'abort-signal');
      } else {
        const onAbort = () => {
          void this.reapSession(entry.sessionId, 'abort-signal');
        };
        entry.abortSignal.addEventListener('abort', onAbort, { once: true });
        this.abortListeners.set(entry.sessionId, { signal: entry.abortSignal, fn: onAbort });
      }
    }
  }

  public touchSession(sessionId: string): void {
    const safeId = resolveSafeArtifactName(sessionId);
    if (!safeId) return;
    const entry = this.entries.get(safeId);
    const now = Date.now();
    if (entry) {
      entry.lastActiveAtMs = now;
    }
    const lockPath = resolveSafeArtifactPath(getSessionsDir(this.dataDir), `${safeId}.pid.json`);
    if (lockPath && existsSync(lockPath)) {
      touchSessionPidLock(this.dataDir, safeId, now);
    }
  }

  public unregisterSession(sessionId: string): void {
    this.entries.delete(sessionId);
    const abortReg = this.abortListeners.get(sessionId);
    if (abortReg) {
      abortReg.signal.removeEventListener('abort', abortReg.fn);
      this.abortListeners.delete(sessionId);
    }
    removeSessionPidLock(this.dataDir, sessionId);
  }

  public async reapSession(sessionId: string, reason = 'manual'): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      removeSessionPidLock(this.dataDir, sessionId);
      return;
    }
    this.entries.delete(sessionId);
    const abortReg = this.abortListeners.get(sessionId);
    if (abortReg) {
      abortReg.signal.removeEventListener('abort', abortReg.fn);
      this.abortListeners.delete(sessionId);
    }
    try {
      await entry.cleanup(reason);
    } catch {
      // ignore cleanup failure, still reap pid below
    }
    if (entry.pid && entry.pid > 0 && isPidAlive(entry.pid)) {
      reapProcessTree(entry.pid);
    }
    removeSessionPidLock(this.dataDir, sessionId);
  }

  public reapAllSync(reason = 'process-exit'): void {
    for (const [sessionId, entry] of [...this.entries.entries()]) {
      this.entries.delete(sessionId);
      const abortReg = this.abortListeners.get(sessionId);
      if (abortReg) {
        abortReg.signal.removeEventListener('abort', abortReg.fn);
        this.abortListeners.delete(sessionId);
      }
      if (entry.pid && entry.pid > 0 && isPidAlive(entry.pid)) {
        reapProcessTree(entry.pid);
      }
      removeSessionPidLock(this.dataDir, sessionId);
    }

    const slotsDir = getSlotsDir(this.dataDir);
    if (existsSync(slotsDir)) {
      try {
        for (const entry of readdirSync(slotsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.slot.json')) continue;
          const abs = resolve(slotsDir, entry.name);
          try {
            const rec = JSON.parse(readFileSync(abs, 'utf8')) as Partial<SlotLockRecord>;
            const ownerPid =
              typeof rec.ownerPid === 'number'
                ? rec.ownerPid
                : typeof rec.parentPid === 'number'
                  ? rec.parentPid
                  : undefined;
            if (ownerPid === process.pid) {
              safeUnlink(abs);
            }
          } catch {
            // ignore corrupt or already-removed slot file
          }
        }
      } catch {
        // ignore slot scan failures during sync shutdown
      }
    }
    void reason;
  }

  public reapAll(reason = 'shutdown'): Promise<void> {
    if (this.reapAllPromise) {
      return this.reapAllPromise;
    }
    this.reapAllPromise = (async () => {
      try {
        while (this.entries.size > 0) {
          const ids = [...this.entries.keys()];
          for (const id of ids) {
            await this.reapSession(id, reason);
          }
        }
      } finally {
        this.reapAllPromise = null;
      }
    })();
    return this.reapAllPromise;
  }

  public startIdleSweep(intervalMs = 30_000): void {
    if (this.idleTimer !== null) return;
    this.idleTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, entry] of [...this.entries.entries()]) {
        if (now - entry.lastActiveAtMs > entry.ttlMs) {
          void this.reapSession(id, 'idle-ttl');
        }
      }
      sweepStaleSessionsAndSlots(this.dataDir, { nowMs: now });
    }, intervalMs);
    this.idleTimer.unref();
  }

  public stopIdleSweep(): void {
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  public attachLifecycleHooks(options: {
    readonly watchStdinEof?: boolean;
    readonly onFatalSignal?: (reason: string) => void;
  } = {}): void {
    if (!this.hooksAttached) {
      this.hooksAttached = true;
      const handleSignal = (sig: string) => {
        this.reapAllSync(sig);
        options.onFatalSignal?.(sig);
      };
      this.sigIntListener = () => handleSignal('SIGINT');
      this.sigTermListener = () => handleSignal('SIGTERM');
      this.exitListener = () => {
        this.stopIdleSweep();
        this.reapAllSync('exit');
      };
      process.once('SIGINT', this.sigIntListener);
      process.once('SIGTERM', this.sigTermListener);
      process.once('exit', this.exitListener);
    }

    if (options.watchStdinEof && !this.stdinHookAttached) {
      this.stdinHookAttached = true;
      const handleStdinEnd = (ev: string) => {
        void this.reapAll(`stdin-${ev}`).finally(() => {
          options.onFatalSignal?.(`stdin-${ev}`);
        });
      };
      this.stdinEndListener = () => handleStdinEnd('end');
      this.stdinCloseListener = () => handleStdinEnd('close');
      process.stdin.once('end', this.stdinEndListener);
      process.stdin.once('close', this.stdinCloseListener);
    }
  }

  public dispose(): void {
    this.stopIdleSweep();
    if (this.sigIntListener) {
      process.off('SIGINT', this.sigIntListener);
      this.sigIntListener = null;
    }
    if (this.sigTermListener) {
      process.off('SIGTERM', this.sigTermListener);
      this.sigTermListener = null;
    }
    if (this.exitListener) {
      process.off('exit', this.exitListener);
      this.exitListener = null;
    }
    this.hooksAttached = false;

    if (this.stdinEndListener) {
      process.stdin.off('end', this.stdinEndListener);
      this.stdinEndListener = null;
    }
    if (this.stdinCloseListener) {
      process.stdin.off('close', this.stdinCloseListener);
      this.stdinCloseListener = null;
    }
    this.stdinHookAttached = false;

    for (const { signal, fn } of this.abortListeners.values()) {
      signal.removeEventListener('abort', fn);
    }
    this.abortListeners.clear();
  }

  public get activeSessionCount(): number {
    return this.entries.size;
  }
}

export function attachChildDisconnectGuard(child: ChildProcess, onDead: () => void): () => void {
  const handler = () => onDead();
  child.once('exit', handler);
  child.once('close', handler);
  return () => {
    child.off('exit', handler);
    child.off('close', handler);
  };
}

export function waitForChildExit(child: ChildProcess, timeoutMs = 500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveExit) => {
    const onExit = () => {
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolveExit();
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      child.off('close', onExit);
      resolveExit();
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}
