import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from '@gerry-engine/cli';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateHarnessConfig, runInitCommand, runParityCliCommand } from '../src/cli.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DIST_BIN = resolve(REPO_ROOT, 'packages/mcp/dist/bin.js');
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

function runBinJson(args: string[]) {
  const proc = spawnSync(process.execPath, [DIST_BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  return {
    status: proc.status,
    envelope: JSON.parse((proc.stdout ?? '').trim()) as {
      schemaVersion: number;
      command: string;
      ok: boolean;
      summary: Record<string, unknown> | null;
      diagnostics: unknown[];
    },
  };
}

describe('CLI Parity & Multi-Harness Init', () => {
  it('gerry-mcp cli status, docs, and inspect return canonical CliJsonEnvelope', () => {
    const ws = makeTempDir('gerry-mcp-cli-ws-');
    writeFileSync(
      join(ws, 'scene.gscene.json'),
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        entities: [{ id: 'cube', shape: 'box', position: [0, 1, 0] }],
      }),
    );

    const statusRes = runBinJson([
      'cli',
      'status',
      '--workspace',
      ws,
      '--no-doctor',
      '--no-wasm',
      '--no-truth',
      '--json',
    ]);
    expect(statusRes.status).toBe(0);
    expect(statusRes.envelope.schemaVersion).toBe(1);
    expect(statusRes.envelope.ok).toBe(true);
    expect(statusRes.envelope.command).toBe('status');

    const docsRes = runBinJson(['cli', 'docs', 'diagnose', 'GE_CLI_ERROR', '--workspace', REPO_ROOT, '--json']);
    expect(docsRes.status).toBe(0);
    expect(docsRes.envelope.schemaVersion).toBe(1);
    expect(docsRes.envelope.ok).toBe(true);

    const inspectRes = runBinJson(['cli', 'inspect', 'scene.gscene.json', '--workspace', ws, '--json']);
    expect(inspectRes.status).toBe(0);
    expect(inspectRes.envelope.schemaVersion).toBe(1);
    expect(inspectRes.envelope.ok).toBe(true);
  }, 15_000);

  it('gerry-mcp cli sim audio_prove, eval list, rsi query, and preflight return canonical envelopes', async () => {
    const ws = makeTempDir('gerry-mcp-cli-sim-');
    const simGamePath = join(ws, 'sim-game.mjs');
    writeFileSync(
      simGamePath,
      `export default {
        manifest: { world: { dim: 3 } },
        setup(g) {
          g.behavior('tick', {
            start() {
              g.audio.play2d(g.audio.builtin.ping, { gain: 0.4 });
            },
          });
        },
      };`,
    );

    const simRes = runBinJson([
      'cli',
      'sim',
      'audio_prove',
      '--entry',
      'sim-game.mjs',
      '--ticks',
      '12',
      '--workspace',
      ws,
      '--json',
    ]);
    expect(simRes.status, JSON.stringify(simRes.envelope)).toBe(0);
    expect(simRes.envelope.schemaVersion).toBe(1);
    expect(simRes.envelope.ok).toBe(true);
    expect(simRes.envelope.command).toBe('sim audio_prove');
    expect(simRes.envelope.summary?.verdict).toBe('PASS');

    const evalRes = runBinJson(['cli', 'eval', 'list', '--workspace', REPO_ROOT, '--json']);
    expect(evalRes.status).toBe(0);
    expect(evalRes.envelope.schemaVersion).toBe(1);
    expect(evalRes.envelope.ok).toBe(true);
    expect((evalRes.envelope.summary?.tasks as unknown[])?.length).toBe(10);

    const rsiRes = runBinJson(['cli', 'rsi', 'query', '--workspace', ws, '--json']);
    expect(rsiRes.status).toBe(0);
    expect(rsiRes.envelope.schemaVersion).toBe(1);
    expect(rsiRes.envelope.ok).toBe(true);
    expect(rsiRes.envelope.summary?.incidentCount).toBe(0);

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const preflightRes = await runParityCliCommand([
        'preflight',
        '--changed',
        '--dry-run',
        '--workspace',
        REPO_ROOT,
        '--json',
      ]);
      expect(preflightRes).toBe(0);
    } finally {
      stdoutSpy.mockRestore();
    }
  }, 15_000);

  it('validates --pos/--target tuples in live-control and refuses to overwrite JSONC/invalid files in init --write', async () => {
    const ws = makeTempDir('gerry-mcp-cli-val-');
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      const badLen = await runParityCliCommand(
        ['live-control', 'set_camera', '--pos', '1,2', '--workspace', ws, '--json'],
        { cwd: ws },
      );
      expect(badLen).toBe(1);
      expect(chunks.join('')).toMatch(/3 comma-separated numbers/i);

      chunks.length = 0;
      const badNum = await runParityCliCommand(
        ['live-control', 'set_camera', '--pos', '1,NaN,3', '--workspace', ws, '--json'],
        { cwd: ws },
      );
      expect(badNum).toBe(1);
      expect(chunks.join('')).toMatch(/finite numbers/i);
    } finally {
      stdoutSpy.mockRestore();
    }

    // init --write refuses to overwrite JSONC/malformed JSON
    const jsoncTarget = join(ws, '.cursor', 'mcp.json');
    const rawJsonc = '{\n  // JSONC comment preserved\n  "mcpServers": {}\n}\n';
    writeFileSync(join(ws, 'keep.txt'), 'ok');
    await runInitCommand(['--harness', 'cursor', '--workspace', ws, '--write'], { cwd: ws });
    writeFileSync(jsoncTarget, rawJsonc, 'utf8');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const code = await runInitCommand(['--harness', 'cursor', '--workspace', ws, '--write'], { cwd: ws });
      expect(code).toBe(1);
      expect(readFileSync(jsoncTarget, 'utf8')).toBe(rawJsonc);
    } finally {
      errSpy.mockRestore();
    }

    const codexCfg = generateHarnessConfig({ harness: 'codex' });
    expect(codexCfg.content).toContain('[mcp_servers.gerry-engine]');
  });

  it('generates portable open-source MCP configs for all harnesses without hardcoded local paths', () => {
    const ws = makeTempDir('gerry-mcp-init-');
    const harnesses = [
      'antigravity',
      'claude-code',
      'claude-desktop',
      'cursor',
      'vscode',
      'codex',
      'generic',
    ] as const;

    for (const h of harnesses) {
      const generated = generateHarnessConfig({ harness: h });
      expect(generated.content).not.toMatch(/chubb|Documentation_mcp|3\.engine/i);
      const proc = spawnSync(
        process.execPath,
        [DIST_BIN, 'init', '--harness', h, '--workspace', ws, '--write', '--json'],
        { encoding: 'utf8', shell: false, windowsHide: true },
      );
      expect(proc.status).toBe(0);
      const env = JSON.parse(proc.stdout.trim()) as {
        schemaVersion: number;
        ok: boolean;
        summary: { harness: string; wrote: boolean; targetPath: string };
      };
      expect(env.schemaVersion).toBe(1);
      expect(env.ok).toBe(true);
      expect(env.summary.wrote).toBe(true);
      const writtenPath = join(ws, env.summary.targetPath);
      expect(existsSync(writtenPath)).toBe(true);
      const writtenText = readFileSync(writtenPath, 'utf8');
      expect(writtenText).toContain('gerry-engine');
    }
  });

  it('integrates with @gerry-engine/cli lazy dispatcher for gerry mcp', async () => {
    const code = await runCli(['mcp', '--help']);
    expect(code).toBe(0);
  });
});
