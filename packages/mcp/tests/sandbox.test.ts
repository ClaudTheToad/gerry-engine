import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_TOOL_RESULT_BYTES,
  SandboxSecurityError,
  WorkspaceRootRegistry,
  assertLoopbackUrl,
  assertMutableAllowed,
  assertNoPrototypePollution,
  guardToolResultPayload,
  isLoopbackUrl,
  isPathWithinRoot,
  redactSecrets,
  redactSecretsInValue,
  resolveCanonicalPath,
  resolveSafeArtifactName,
  resolveSafeArtifactPath,
  sanitizeChildEnv,
} from '../src/security/sandbox.js';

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

describe('MCP Security Sandbox', () => {
  it('enforces dynamic workspace roots from CLI, cwd, and MCP roots/list', () => {
    const ws1 = makeTempDir('gerry-mcp-ws1-');
    const ws2 = makeTempDir('gerry-mcp-ws2-');
    const outside = makeTempDir('gerry-mcp-outside-');

    writeFileSync(join(ws1, 'scene.gscene.json'), '{}');
    writeFileSync(join(ws2, 'other.gscene.json'), '{}');
    writeFileSync(join(outside, 'secret.txt'), 'secret');

    const reg = new WorkspaceRootRegistry({ workspaces: [ws1], cwd: ws1 });
    expect(reg.resolvePath('scene.gscene.json')).toBe(resolveCanonicalPath(join(ws1, 'scene.gscene.json')));

    // Outside path blocked before MCP roots update
    expect(() => reg.resolvePath(join(ws2, 'other.gscene.json'))).toThrow(SandboxSecurityError);

    // Update via MCP roots/list file:// URI
    const ws2Uri = new URL(`file:///${ws2.replace(/\\/g, '/').replace(/^\/+/, '')}`).href;
    reg.updateFromMcpRoots([{ uri: ws2Uri, name: 'ws2' }]);
    expect(reg.resolvePath(join(ws2, 'other.gscene.json'))).toBe(
      resolveCanonicalPath(join(ws2, 'other.gscene.json')),
    );

    // Traversal and outside roots remain blocked
    expect(() => reg.resolvePath('../secret.txt', { baseDir: ws1 })).toThrow(SandboxSecurityError);
    expect(() => reg.resolvePath(join(outside, 'secret.txt'))).toThrow(SandboxSecurityError);
  });

  it('rejects NUL/control chars, leading -, .., Windows reserved names, and symlink escapes', () => {
    const root = makeTempDir('gerry-mcp-sec-');
    const outside = makeTempDir('gerry-mcp-out-');
    writeFileSync(join(outside, 'target.txt'), 'escape');

    const reg = new WorkspaceRootRegistry({ workspaces: [root] });

    expect(() => reg.resolvePath('foo\x00bar.txt')).toThrow(/control characters/i);
    expect(() => reg.resolvePath('-rf')).toThrow(/flag injection/i);
    expect(() => reg.resolvePath('sub/CON.txt')).toThrow(/reserved device name/i);
    expect(() => reg.resolvePath('NUL')).toThrow(/reserved device name/i);
    expect(() => reg.resolvePath('COM1.json')).toThrow(/reserved device name/i);
    expect(() => reg.resolvePath('LPT9')).toThrow(/reserved device name/i);
    expect(() => reg.resolvePath('CON:ads')).toThrow(/reserved device name/i);
    expect(() => reg.resolvePath('sub/NUL:zone.txt')).toThrow(/reserved device name/i);

    expect(() => reg.resolvePath('C:foo.txt')).toThrow(/drive-relative/i);
    expect(() => reg.resolvePath('C:foo.txt', { allowAbsolute: false })).toThrow(/absolute or drive-prefixed/i);

    // Overly broad MCP root (filesystem root) is ignored
    reg.updateFromMcpRoots([{ uri: process.platform === 'win32' ? 'file:///C:/' : 'file:///' }]);
    expect(reg.getRoots().some((r) => /^[A-Za-z]:[\\/]?$/.test(r) || r === '/')).toBe(false);

    expect(resolveSafeArtifactName('CON.png')).toBeNull();
    expect(resolveSafeArtifactName('-bad.png')).toBeNull();
    expect(resolveSafeArtifactName('../evil.png')).toBeNull();
    expect(resolveSafeArtifactName('good-proof_1.png')).toBe('good-proof_1.png');
    expect(resolveSafeArtifactPath(root, 'good-proof_1.png')).toBe(
      resolve(resolveCanonicalPath(root), 'good-proof_1.png'),
    );

    // Symlink escape test (best-effort if OS/privilege allows symlinks)
    const linkPath = join(root, 'escape-link');
    let symlinkCreated = false;
    try {
      symlinkSync(outside, linkPath, 'junction');
      symlinkCreated = true;
    } catch {
      try {
        symlinkSync(outside, linkPath, 'dir');
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
    }
    if (symlinkCreated && existsSync(linkPath)) {
      expect(isPathWithinRoot(join(linkPath, 'target.txt'), root)).toBe(false);
      expect(() => reg.resolvePath('escape-link/target.txt')).toThrow(SandboxSecurityError);
    }
  });

  it('rejects prototype pollution keys (__proto__, constructor, prototype)', () => {
    const protoJson = JSON.parse('{"safe":1,"nested":{"__proto__":{"admin":true}}}');
    expect(() => assertNoPrototypePollution(protoJson)).toThrow(SandboxSecurityError);

    const ctorObj = JSON.parse('{"constructor":{"prototype":{"x":1}}}');
    expect(() => assertNoPrototypePollution(ctorObj)).toThrow(SandboxSecurityError);

    const cleanObj = { a: 1, b: [{ c: 'ok' }] };
    expect(() => assertNoPrototypePollution(cleanObj)).not.toThrow();
  });

  it('enforces loopback-only URLs, --read-only gates, and secret redaction', () => {
    expect(isLoopbackUrl('http://127.0.0.1:4173/?inspector=1')).toBe(true);
    expect(isLoopbackUrl('http://localhost:5173')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:4173')).toBe(true);

    expect(isLoopbackUrl('https://127.0.0.1:4173')).toBe(false);
    expect(isLoopbackUrl('http://0.0.0.0:4173')).toBe(false);
    expect(isLoopbackUrl('http://example.com:4173')).toBe(false);
    expect(isLoopbackUrl('http://user:pass@127.0.0.1:4173')).toBe(false);
    expect(() => assertLoopbackUrl('file:///etc/passwd')).toThrow(SandboxSecurityError);

    expect(() => assertMutableAllowed(true, 'scene_patch')).toThrow(SandboxSecurityError);
    expect(() => assertMutableAllowed(false, 'scene_patch')).not.toThrow();

    const redacted = redactSecrets(
      'Authorization: Bearer abcdef1234567890 and ghp_1234567890abcdef1234 and password="mySecretValue"',
    );
    expect(redacted).not.toContain('abcdef1234567890');
    expect(redacted).not.toContain('ghp_1234567890abcdef1234');
    expect(redacted).not.toContain('mySecretValue');

    const objRedacted = redactSecretsInValue({
      token: 'super-secret-token-value',
      accessKey: 'my-access-key-1234',
      authToken: 'my-auth-token-5678',
      clientSecret: 'my-client-secret-99',
      nested: { msg: 'sk-proj-1234567890abcdef123456' },
      code: 'GE_E009',
    });
    expect(objRedacted.token).toBe('[REDACTED]');
    expect(objRedacted.accessKey).toBe('[REDACTED]');
    expect(objRedacted.authToken).toBe('[REDACTED]');
    expect(objRedacted.clientSecret).toBe('[REDACTED]');
    expect(objRedacted.nested.msg).not.toContain('sk-proj-1234567890abcdef123456');
    expect(objRedacted.code).toBe('GE_E009');

    const childEnv = sanitizeChildEnv({
      PATH: '/usr/bin',
      GITHUB_TOKEN: 'ghp_secret',
      AWS_SECRET_ACCESS_KEY: 'aws_secret',
      myClientSecret: 'cs_123',
      NODE_ENV: 'test',
    });
    expect(childEnv.PATH).toBe('/usr/bin');
    expect(childEnv.NODE_ENV).toBe('test');
    expect(childEnv.GITHUB_TOKEN).toBeUndefined();
    expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(childEnv.myClientSecret).toBeUndefined();
  });

  it('guards CallToolResult payloads to <= 512 KiB', () => {
    const bigBase64 = 'A'.repeat(700_000);
    const oversized = {
      content: [
        { type: 'text', text: 'Visual proof complete' },
        { type: 'image', data: bigBase64, mimeType: 'image/png' },
      ],
      structuredContent: { ok: true, hugeArray: Array.from({ length: 100 }, (_, i) => i) },
    };

    const guarded = guardToolResultPayload(oversized);
    const bytes = Buffer.byteLength(JSON.stringify(guarded), 'utf8');
    expect(bytes).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
    expect(guarded.content[0]?.text).toBe('Visual proof complete');
    expect(guarded.content[1]?.text).toContain('omitted inline image');

    // Even giant pure-text payloads get bounded under custom maxBytes
    const textGiant = {
      content: [{ type: 'text', text: 'X'.repeat(20_000) }],
    };
    const bounded = guardToolResultPayload(textGiant, 2048);
    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf8')).toBeLessThanOrEqual(2048);
  });
});
