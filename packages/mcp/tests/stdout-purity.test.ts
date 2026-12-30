import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DIST_BIN = resolve(REPO_ROOT, 'packages/mcp/dist/bin.js');

describe('Stdio JSON-RPC Purity & Clean Process Exit', () => {
  it('emits 100% valid JSON-RPC lines with 0 stray stdout bytes across initialize, tools/list, gerry_status, gerry_cook', async () => {
    expect(existsSync(DIST_BIN)).toBe(true);

    const child = spawn(process.execPath, [DIST_BIN, '--workspace', REPO_ROOT], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    const sendMsg = (msg: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    const waitForResponses = async (expectedIds: number[], timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const text = Buffer.concat(stdoutChunks).toString('utf8');
        const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
        const ids = new Set<number>();
        for (const line of lines) {
          const parsed = JSON.parse(line) as { jsonrpc?: string; id?: number };
          expect(parsed.jsonrpc).toBe('2.0');
          if (typeof parsed.id === 'number') ids.add(parsed.id);
        }
        if (expectedIds.every((id) => ids.has(id))) {
          return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(
        `Timed out waiting for JSON-RPC ids ${expectedIds.join(', ')}. stdout=${Buffer.concat(stdoutChunks).toString('utf8')} stderr=${Buffer.concat(stderrChunks).toString('utf8')}`,
      );
    };

    sendMsg({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'purity-test', version: '1.0.0' },
      },
    });
    await waitForResponses([1]);

    sendMsg({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    sendMsg({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    sendMsg({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'gerry_status',
        arguments: { includeDoctor: false, includeWasm: false, includeTruth: false },
      },
    });
    sendMsg({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'gerry_cook',
        arguments: { subcommand: 'self_test' },
      },
    });

    const responses = await waitForResponses([1, 2, 3, 4], 30_000);
    const byId = new Map<number, Record<string, unknown>>();
    for (const r of responses) {
      if (typeof r.id === 'number') byId.set(r.id, r);
    }

    expect((byId.get(2)?.result as { tools?: unknown[] })?.tools?.length).toBe(15);
    expect((byId.get(3)?.result as { structuredContent?: { ok?: boolean } })?.structuredContent?.ok).toBe(true);
    expect((byId.get(4)?.result as { structuredContent?: { ok?: boolean } })?.structuredContent?.ok).toBe(true);

    const exitCodePromise = new Promise<number | null>((resolveExit) => {
      child.once('exit', (code) => resolveExit(code));
    });
    child.stdin.end();
    const exitCode = await exitCodePromise;
    expect(exitCode).toBe(0);

    // Final byte-level check: every single stdout line is valid JSON-RPC
    const finalStdout = Buffer.concat(stdoutChunks).toString('utf8');
    const finalLines = finalStdout.split(/\r?\n/).filter((l) => l.length > 0);
    expect(finalLines.length).toBeGreaterThanOrEqual(4);
    for (const line of finalLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string };
      expect(parsed.jsonrpc).toBe('2.0');
    }
  }, 45_000);
});
