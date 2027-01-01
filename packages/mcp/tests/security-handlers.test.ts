import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GerryMcpContext } from '../src/context.js';
import { handlePreflight, handleStatus } from '../src/tools/handlers-core.js';
import { handleAppGetArtifact } from '../src/tools/handlers-live.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 2 security hardening: MCP artifact, preflight, and status boundaries', () => {
  it('restricts handleAppGetArtifact({ path }) strictly to ctx.dataDir, allowlisted extensions, and <= 2 MiB', async () => {
    const ws = makeTempDir('gerry-mcp-sec-ws-');
    const dataDir = makeTempDir('gerry-mcp-sec-data-');
    const ctx = new GerryMcpContext({ workspaces: [ws], cwd: ws, dataDir });

    try {
      // Secrets inside workspace MUST NOT be readable via handleAppGetArtifact({ path })
      writeFileSync(join(ws, '.env'), 'GITHUB_TOKEN=ghp_1234567890abcdef1234\n', 'utf8');
      writeFileSync(join(ws, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n', 'utf8');
      writeFileSync(join(ws, 'leak.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      for (const wsTarget of ['.env', '.npmrc', 'leak.png', join(ws, 'leak.png')]) {
        const res = await handleAppGetArtifact(ctx, { path: wsTarget });
        expect(res.isError, `Should block workspace path ${wsTarget}`).toBe(true);
      }

      // Disallowed extensions even inside dataDir MUST be rejected (.txt/.md/.env)
      writeFileSync(join(dataDir, 'secret.env'), 'TOKEN=123\n', 'utf8');
      writeFileSync(join(dataDir, 'notes.txt'), 'not allowlisted\n', 'utf8');
      expect((await handleAppGetArtifact(ctx, { path: 'secret.env' })).isError).toBe(true);
      expect((await handleAppGetArtifact(ctx, { path: 'notes.txt' })).isError).toBe(true);

      // Traversal and symlink/junction escape out of dataDir rejected
      expect((await handleAppGetArtifact(ctx, { path: '../outside.png' })).isError).toBe(true);
      const linkOutside = join(dataDir, 'linked');
      symlinkSync(ws, linkOutside, process.platform === 'win32' ? 'junction' : 'dir');
      expect((await handleAppGetArtifact(ctx, { path: 'linked/leak.png' })).isError).toBe(true);

      // Oversized > 2 MiB artifact inside dataDir rejected BEFORE read
      writeFileSync(join(dataDir, 'huge.png'), Buffer.alloc(2 * 1024 * 1024 + 64, 1));
      const tooLarge = await handleAppGetArtifact(ctx, { path: 'huge.png' });
      expect(tooLarge.isError).toBe(true);
      const scLarge = tooLarge.structuredContent as { diagnostics: Array<{ code: string }> };
      expect(scLarge.diagnostics[0]?.code).toBe('GE_SANDBOX_ARTIFACT_TOO_LARGE');

      // Valid allowlisted <= 2 MiB artifacts inside dataDir succeed
      writeFileSync(join(dataDir, 'ok.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(join(dataDir, 'ok.json'), '{"status":"ok"}', 'utf8');
      const okPng = await handleAppGetArtifact(ctx, { path: 'ok.png' });
      expect(okPng.isError).not.toBe(true);
      expect((okPng.structuredContent as { summary: { mimeType: string } }).summary.mimeType).toBe(
        'image/png',
      );
      const okJson = await handleAppGetArtifact(ctx, { path: join(dataDir, 'ok.json') });
      expect(okJson.isError).not.toBe(true);
      expect((okJson.structuredContent as { summary: { text: string } }).summary.text).toBe(
        '{"status":"ok"}',
      );
    } finally {
      await ctx.dispose();
    }
  });

  it('sanitizes child env and confines args.files to workspaceRoots in handlePreflight', async () => {
    const fakeMonorepo = makeTempDir('gerry-mcp-sec-preflight-');
    const outside = makeTempDir('gerry-mcp-sec-outside-');
    const dataDir = makeTempDir('gerry-mcp-sec-preflight-data-');
    mkdirSync(join(fakeMonorepo, 'scripts'), { recursive: true });
    mkdirSync(join(fakeMonorepo, 'packages/cli'), { recursive: true });
    mkdirSync(join(fakeMonorepo, 'packages/demo/src'), { recursive: true });
    writeFileSync(join(fakeMonorepo, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n", 'utf8');
    writeFileSync(
      join(fakeMonorepo, 'packages/cli/package.json'),
      JSON.stringify({ name: '@gerry-engine/cli', version: '0.6.6' }),
      'utf8',
    );
    writeFileSync(join(fakeMonorepo, 'packages/demo/src/a.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(outside, 'secret.ts'), 'export const s = 2;\n', 'utf8');
    writeFileSync(
      join(fakeMonorepo, 'scripts/preflight.mjs'),
      `const args = process.argv.slice(2);
const filesIdx = args.indexOf('--files');
const filesVal = filesIdx >= 0 ? args[filesIdx + 1] : '';
console.log(JSON.stringify({
  ok: true,
  summary: {
    hasGithubToken: Object.hasOwn(process.env, 'GITHUB_TOKEN'),
    hasNpmToken: Object.hasOwn(process.env, 'NPM_TOKEN'),
    filesArg: filesVal,
  },
  diagnostics: [],
}));
`,
      'utf8',
    );

    const prevGh = process.env.GITHUB_TOKEN;
    const prevNpm = process.env.NPM_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_secret_value_should_not_leak_123456';
    process.env.NPM_TOKEN = 'npm_secret_value_should_not_leak_123456';

    const ctx = new GerryMcpContext({ workspaces: [fakeMonorepo], cwd: fakeMonorepo, dataDir });
    try {
      // Traversal / outside path / flag / comma injection must be blocked
      for (const badFiles of [
        ['../outside.ts'],
        [join(outside, 'secret.ts')],
        ['-flag.ts'],
        ['packages/demo/src/a.ts,--other'],
      ]) {
        const badRes = await handlePreflight(ctx, { mode: 'changed', files: badFiles });
        expect(badRes.isError, `Should block files=${JSON.stringify(badFiles)}`).toBe(true);
      }

      // Valid file succeeds and child process receives stripped env + canonical POSIX relative path
      const okRes = await handlePreflight(ctx, {
        mode: 'changed',
        files: ['packages/demo/src/a.ts'],
      });
      expect(okRes.isError).not.toBe(true);
      const summary = (okRes.structuredContent as { summary: Record<string, unknown> }).summary;
      expect(summary.hasGithubToken).toBe(false);
      expect(summary.hasNpmToken).toBe(false);
      expect(summary.filesArg).toBe('packages/demo/src/a.ts');
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevNpm === undefined) delete process.env.NPM_TOKEN;
      else process.env.NPM_TOKEN = prevNpm;
      await ctx.dispose();
    }
  });

  it('exposes doctor --bundle check in handleStatus cleanly while confining bundleDir inside workspaceRoots', async () => {
    const ws = makeTempDir('gerry-mcp-sec-status-');
    const outside = makeTempDir('gerry-mcp-sec-status-out-');
    const dataDir = makeTempDir('gerry-mcp-sec-status-data-');
    const distDir = join(ws, 'dist');
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<script type="module" src="/assets/index.js"></script>', 'utf8');
    writeFileSync(join(distDir, 'assets/index.js'), 'export const boot = 1;\n', 'utf8');

    const ctx = new GerryMcpContext({ workspaces: [ws], cwd: ws, dataDir });
    try {
      const escaped = await handleStatus(ctx, {
        workspace: ws,
        includeWasm: false,
        includeTruth: false,
        bundleDir: outside,
      });
      expect(escaped.isError).toBe(true);

      const okStatus = await handleStatus(ctx, {
        workspace: ws,
        includeWasm: false,
        includeTruth: false,
        bundleDir: 'dist',
        maxEntryBytes: 163_840,
      });
      expect(okStatus.isError).not.toBe(true);
      const sc = okStatus.structuredContent as {
        summary: { doctor?: { checks?: Array<{ name: string; status: string }> } };
      };
      const checks = sc.summary.doctor?.checks ?? [];
      expect(checks.find((c) => c.name === 'bundle-entry-size')?.status).toBe('pass');
      expect(checks.find((c) => c.name === 'bundle-no-three')?.status).toBe('pass');
    } finally {
      await ctx.dispose();
    }
  });
});
