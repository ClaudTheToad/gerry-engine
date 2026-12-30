import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProcessReaper,
  acquireConcurrencySlot,
  allocateEphemeralLoopbackPort,
  listSessionPidLocks,
  readSessionPidLock,
  reapProcessTree,
  registerSlotChildPid,
  removeSessionPidLock,
  resolveMcpDataDir,
  sweepStaleSessionsAndSlots,
  writeSessionPidLock,
} from '../src/session/reaper.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        lastErr = undefined;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        lastErr = err;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (lastErr) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

describe('Process Lifecycle, Atomic PID Lockfiles & Concurrency Reaper', () => {
  it('resolves multi-harness data-dir in strict precedence order', () => {
    const ws = makeTempDir('gerry-mcp-dd-');
    expect(
      resolveMcpDataDir({
        dataDir: join(ws, 'explicit'),
        workspaceDir: ws,
        env: { GERRY_MCP_DATA_DIR: join(ws, 'env1'), PLUGIN_DATA: join(ws, 'env2') },
      }),
    ).toBe(join(ws, 'explicit'));

    expect(
      resolveMcpDataDir({
        workspaceDir: ws,
        env: { GERRY_MCP_DATA_DIR: join(ws, 'env1'), PLUGIN_DATA: join(ws, 'env2') },
      }),
    ).toBe(join(ws, 'env1'));

    expect(
      resolveMcpDataDir({
        workspaceDir: ws,
        env: { PLUGIN_DATA: join(ws, 'env2') },
      }),
    ).toBe(join(ws, 'env2'));

    expect(resolveMcpDataDir({ workspaceDir: ws, env: {} })).toBe(
      join(ws, '.gerry', 'mcp-data'),
    );

    expect(resolveMcpDataDir({ env: {} })).toBe(join(tmpdir(), 'gerry-mcp-data'));
  });

  it('allocates ephemeral loopback ports and writes per-session atomic PID lockfiles', async () => {
    const port = await allocateEphemeralLoopbackPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);

    const dataDir = makeTempDir('gerry-mcp-pids-');
    const lockPath = writeSessionPidLock(dataDir, {
      sessionId: 'sess-alpha',
      kind: 'sim-worker',
      pid: process.pid,
      port,
      startedAtMs: 1000,
      lastActiveAtMs: 1000,
      ttlMs: 600_000,
      workspaceDir: dataDir,
    });

    expect(lockPath.endsWith('sess-alpha.pid.json')).toBe(true);
    expect(existsSync(join(dataDir, 'active-pids.json'))).toBe(false);

    const read = readSessionPidLock(dataDir, 'sess-alpha');
    expect(read?.schema).toBe('gerry.mcp-session-pid/1');
    expect(read?.pid).toBe(process.pid);
    expect(read?.port).toBe(port);
    expect(listSessionPidLocks(dataDir)).toHaveLength(1);

    removeSessionPidLock(dataDir, 'sess-alpha');
    expect(readSessionPidLock(dataDir, 'sess-alpha')).toBeNull();
  });

  it('enforces browser (max 2) and sim (max 4) concurrency slots and reclaims stale/TTL slots', () => {
    const dataDir = makeTempDir('gerry-mcp-slots-');
    const now = 1_000_000;

    const alive = () => true;
    const b0 = acquireConcurrencySlot(dataDir, 'browser', 'b-0', {
      nowMs: now,
      maxSlots: 2,
      pid: 99901,
      isPidAliveImpl: alive,
    });
    const b1 = acquireConcurrencySlot(dataDir, 'browser', 'b-1', {
      nowMs: now,
      maxSlots: 2,
      pid: 99902,
      isPidAliveImpl: alive,
    });
    expect(b0.slotIndex).toBe(0);
    expect(b1.slotIndex).toBe(1);

    // Max 2 browsers reached while alive and within TTL
    expect(() =>
      acquireConcurrencySlot(dataDir, 'browser', 'b-2', {
        nowMs: now + 1000,
        maxSlots: 2,
        isPidAliveImpl: alive,
      }),
    ).toThrow(/Concurrency limit reached/);

    // Idle TTL expiration (> 10 min) reclaims slots automatically for childPid, NEVER ownerPid (process.pid)
    const reapedTargets: number[] = [];
    const reapMock = vi.fn((pid: number) => {
      reapedTargets.push(pid);
      return { pid, method: 'noop' as const, ok: true };
    });
    const b2 = acquireConcurrencySlot(dataDir, 'browser', 'b-2', {
      nowMs: now + 601_000,
      maxSlots: 2,
      pid: 99903,
      isPidAliveImpl: alive,
      reapImpl: reapMock,
    });
    expect(b2.slotIndex).toBe(0);
    expect(reapedTargets).toContain(99901);
    expect(reapedTargets).toContain(99902);
    expect(reapedTargets).not.toContain(process.pid);

    // Dead PID reclamation
    const sweepRes = sweepStaleSessionsAndSlots(dataDir, {
      nowMs: now + 602_000,
      isPidAliveImpl: () => false,
    });
    expect(sweepRes.removedLocks).toBeGreaterThanOrEqual(1);
    b2.release();
  });

  it('separates ownerPid vs childPid via registerSlotChildPid, cleans own slots in reapAllSync, and coalesces concurrent reapAll calls', async () => {
    const dataDir = makeTempDir('gerry-mcp-slot-sep-');
    const reaper = new ProcessReaper(dataDir);
    const slot = acquireConcurrencySlot(dataDir, 'sim', 's-sep', { maxSlots: 2 });
    expect(existsSync(slot.slotPath)).toBe(true);
    registerSlotChildPid(slot, 88801);

    const reaped: number[] = [];
    sweepStaleSessionsAndSlots(dataDir, {
      nowMs: Date.now() + 700_000,
      isPidAliveImpl: (pid) => pid === process.pid || pid === 88801,
      reapImpl: (pid) => {
        reaped.push(pid);
        return { pid, method: 'noop', ok: true };
      },
    });
    expect(reaped).toEqual([88801]);
    expect(reaped).not.toContain(process.pid);

    const ownSlot = acquireConcurrencySlot(dataDir, 'sim', 's-own', { maxSlots: 2 });
    expect(existsSync(ownSlot.slotPath)).toBe(true);
    reaper.reapAllSync();
    expect(existsSync(ownSlot.slotPath)).toBe(false);

    // Coalesce concurrent reapAll() so second caller waits for first's async cleanup
    let cleanupFinished = false;
    reaper.registerSession({
      sessionId: 'slow-clean',
      kind: 'sim-worker',
      cleanup: async () => {
        await new Promise((r) => setTimeout(r, 60));
        cleanupFinished = true;
      },
    });
    const p1 = reaper.reapAll('eof');
    const p2 = reaper.reapAll('signal');
    await p2;
    expect(cleanupFinished).toBe(true);
    await p1;
    reaper.dispose();
  });

  it('executes Windows taskkill /T /F (shell:false, windowsHide:true) and POSIX -pid SIGKILL', () => {
    const spawnMock = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const winRes = reapProcessTree(42424, {
      platform: 'win32',
      spawnSyncImpl: spawnMock as unknown as typeof import('node:child_process').spawnSync,
    });
    expect(winRes).toEqual({ pid: 42424, method: 'taskkill', ok: true });
    expect(spawnMock).toHaveBeenCalledWith(
      'taskkill',
      ['/PID', '42424', '/T', '/F'],
      expect.objectContaining({ shell: false, windowsHide: true }),
    );

    const killMock = vi.fn();
    const posixRes = reapProcessTree(52525, {
      platform: 'linux',
      killImpl: killMock as unknown as typeof process.kill,
    });
    expect(posixRes).toEqual({ pid: 52525, method: 'posix-group', ok: true });
    expect(killMock).toHaveBeenCalledWith(-52525, 'SIGKILL');

    // Fallback to direct pid when process group throws ESRCH
    const killFallback = vi.fn((targetPid: number) => {
      if (targetPid < 0) {
        const e = new Error('no such process group') as Error & { code?: string };
        e.code = 'ESRCH';
        throw e;
      }
      return true;
    });
    const posixFallback = reapProcessTree(62626, {
      platform: 'darwin',
      killImpl: killFallback as unknown as typeof process.kill,
    });
    expect(posixFallback).toEqual({ pid: 62626, method: 'posix-pid', ok: true });
    expect(killFallback).toHaveBeenCalledWith(-62626, 'SIGKILL');
    expect(killFallback).toHaveBeenCalledWith(62626, 'SIGKILL');
  });

  it('reaps real child process on AbortSignal and removes PID lockfile', async () => {
    const dataDir = makeTempDir('gerry-mcp-reaper-');
    const reaper = new ProcessReaper(dataDir);
    const ac = new AbortController();

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    expect(child.pid).toBeDefined();

    const exitPromise = new Promise<void>((res) => {
      child.once('exit', () => res());
    });

    reaper.registerSession({
      sessionId: 'child-abort-test',
      kind: 'sim-worker',
      pid: child.pid,
      abortSignal: ac.signal,
      cleanup: () => {},
    });

    expect(readSessionPidLock(dataDir, 'child-abort-test')?.pid).toBe(child.pid);
    ac.abort();
    await exitPromise;
    await new Promise((r) => setTimeout(r, 50));
    expect(readSessionPidLock(dataDir, 'child-abort-test')).toBeNull();
  });
});
