import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs, runBumpVersion } from '../bump-version.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('scripts/bump-version.mjs', () => {
  it('parses CLI arguments and validates semver', () => {
    expect(parseArgs(['--', '0.2.0', '--dry-run'])).toMatchObject({
      version: '0.2.0',
      dryRun: true,
      check: false,
    });
    expect(parseArgs(['--check'])).toMatchObject({ check: true, version: '' });
    expect(parseArgs(['--check', '0.2.0'])).toMatchObject({ check: true, version: '0.2.0' });
    expect(() => parseArgs([])).toThrow(/Missing required target version/);
    expect(() => parseArgs(['not-a-semver'])).toThrow(/Invalid semver/);
  });

  it('updates Cargo.toml, workspace deps, all package.json manifests, and CHANGELOG.md and passes --check', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const tmpRepo = makeTempDir('gerry-bump-test-');
    mkdirSync(join(tmpRepo, 'packages/abi'), { recursive: true });
    mkdirSync(join(tmpRepo, 'apps/sandbox'), { recursive: true });

    writeFileSync(
      join(tmpRepo, 'Cargo.toml'),
      [
        '[workspace.package]',
        'version = "0.1.0"',
        '',
        '[workspace.dependencies]',
        'gerry-abi = { version = "0.1.0", path = "crates/gerry-abi" }',
        'rapier3d = { version = "0.36.1", default-features = false }',
        '',
      ].join('\r\n'),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'package.json'),
      '{\r\n  "name": "gerry-engine-monorepo",\r\n  "version": "0.1.0"\r\n}\r\n',
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'packages/abi/package.json'),
      '{\n  "name": "@gerry-engine/abi",\n  "version": "0.1.0"\n}\n',
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'apps/sandbox/package.json'),
      '{\n  "name": "@gerry-engine/sandbox",\n  "version": "0.1.0"\n}\n',
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.1.0] - 2026-12-26\n\n### Added\n- Initial release.\n',
      'utf8',
    );

    // Pre-bump check passes for 0.1.0, fails for 0.2.0
    expect(runBumpVersion(['--check', `--root=${tmpRepo}`]).exitCode).toBe(0);
    expect(runBumpVersion(['--check', '0.2.0', `--root=${tmpRepo}`]).exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalled();

    // Bump to 0.2.0
    const res = runBumpVersion(['0.2.0', `--root=${tmpRepo}`]);
    expect(res).toMatchObject({ exitCode: 0, filesChanged: 5 });

    const cargo = readFileSync(join(tmpRepo, 'Cargo.toml'), 'utf8');
    expect(cargo).toContain('version = "0.2.0"');
    expect(cargo).toContain('gerry-abi = { version = "0.2.0", path = "crates/gerry-abi" }');
    expect(cargo).toContain('rapier3d = { version = "0.36.1", default-features = false }');
    expect(cargo.includes('\r\n')).toBe(true);

    const rootPkg = readFileSync(join(tmpRepo, 'package.json'), 'utf8');
    expect(rootPkg).toContain('"version": "0.2.0"');
    expect(rootPkg.includes('\r\n')).toBe(true);

    const cl = readFileSync(join(tmpRepo, 'CHANGELOG.md'), 'utf8');
    expect(cl).toContain('## [0.2.0] - Unreleased');
    expect(cl.indexOf('## [0.2.0]')).toBeLessThan(cl.indexOf('## [0.1.0]'));

    expect(runBumpVersion(['--check', `--root=${tmpRepo}`]).exitCode).toBe(0);
    expect(runBumpVersion(['--check', '0.2.0', `--root=${tmpRepo}`]).exitCode).toBe(0);
  });

  it('updates all 7 missed pin sites, recomputes CDN HTML CSP hashes, and preserves template package.json at 0.1.0', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const tmpRepo = mkdtempSync(join(tmpdir(), 'gerry-bump-sites-'));
    tempDirs.push(tmpRepo);

    mkdirSync(join(tmpRepo, 'packages/cli/src'), { recursive: true });
    mkdirSync(join(tmpRepo, 'packages/mcp/src'), { recursive: true });
    mkdirSync(join(tmpRepo, 'packages/create-gerry-game/template'), { recursive: true });
    mkdirSync(join(tmpRepo, 'examples/audio-babylon-minimal'), { recursive: true });
    mkdirSync(join(tmpRepo, 'examples/audio-three-minimal'), { recursive: true });
    mkdirSync(join(tmpRepo, 'examples/audio-cdn-codepen'), { recursive: true });
    mkdirSync(join(tmpRepo, 'examples/lookdev-showcase'), { recursive: true });
    mkdirSync(join(tmpRepo, 'scripts'), { recursive: true });

    writeFileSync(join(tmpRepo, 'Cargo.toml'), '[workspace.package]\nversion = "0.6.5"\n', 'utf8');
    writeFileSync(join(tmpRepo, 'package.json'), JSON.stringify({ name: 'root', version: '0.6.5' }), 'utf8');
    writeFileSync(
      join(tmpRepo, 'packages/cli/package.json'),
      JSON.stringify({ name: '@gerry-engine/cli', version: '0.6.5' }),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'packages/create-gerry-game/template/package.json'),
      JSON.stringify({
        name: '{{PROJECT_NAME}}',
        version: '0.1.0',
        dependencies: { '@gerry-engine/gameplay': '{{ENGINE_VERSION}}' },
      }),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'packages/create-gerry-game/template/AGENTS.md'),
      '# {{PROJECT_NAME}} — Gerry Engine v0.6.5 Agent Guide\n',
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'packages/create-gerry-game/README.md'),
      '# create-gerry-game\nStandalone **Gerry Engine v0.6.5** games.\n',
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'packages/cli/src/wasm.mjs'),
      "export function dl(userAgent = 'gerry-cli/0.6.5') { return userAgent; }\n",
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'packages/mcp/src/server.ts'),
      "export const s = { name: '@gerry-engine/mcp', version: '0.6.5' };\n",
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'packages/mcp/src/index.ts'),
      "if (flag) { process.stdout.write('0.6.5\\n'); }\n",
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'examples/audio-babylon-minimal/package.json'),
      JSON.stringify({
        name: 'audio-babylon',
        version: '0.6.5',
        dependencies: { '@gerry-engine/audio': '^0.6.5' },
      }),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'examples/audio-three-minimal/package.json'),
      JSON.stringify({
        name: 'audio-three',
        version: '0.6.5',
        dependencies: { '@gerry-engine/audio': '^0.6.5' },
      }),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'examples/lookdev-showcase/package.json'),
      JSON.stringify({
        name: 'lookdev',
        version: '0.6.5',
        dependencies: { '@gerry-engine/gameplay': '0.6.5' },
      }),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'examples/lookdev-showcase/gerry.lock.json'),
      JSON.stringify({ schemaVersion: 1, engine: '0.6.5', tag: 'v0.6.5', files: [] }),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'examples/lookdev-showcase/README.md'),
      '# Gerry Engine v0.6.5 Look-Dev Showcase\n',
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'examples/audio-cdn-codepen/index.html'),
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' https://cdn.jsdelivr.net 'sha256-old';"><script type="importmap">{"imports":{"@gerry-engine/audio":"https://cdn.jsdelivr.net/npm/@gerry-engine/audio@0.6.5/dist/index.js"}}</script></head><body><script type="module">console.log(1);</script></body></html>`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'scripts/build-plugin.mjs'),
      `export const T = { a: "args: ['-y', '@gerry-engine/mcp@0.6.5']" };\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'scripts/gen-agent-context.mjs'),
      "export const h = '# Gerry Engine v0.6.5 API Cheatsheet';\n",
      'utf8',
    );
    writeFileSync(join(tmpRepo, 'CHANGELOG.md'), '# Changelog\n\n## [0.6.5] - 2026-12-26\n', 'utf8');

    expect(runBumpVersion(['--check', '0.6.5', `--root=${tmpRepo}`]).exitCode).toBe(0);
    expect(runBumpVersion(['--check', '0.6.6', `--root=${tmpRepo}`]).exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalled();

    const bumped = runBumpVersion(['0.6.6', `--root=${tmpRepo}`]);
    expect(bumped.exitCode).toBe(0);
    expect(runBumpVersion(['--check', '0.6.6', `--root=${tmpRepo}`]).exitCode).toBe(0);

    // Template package.json MUST remain 0.1.0 with {{ENGINE_VERSION}} intact!
    const tplPkg = JSON.parse(
      readFileSync(join(tmpRepo, 'packages/create-gerry-game/template/package.json'), 'utf8'),
    );
    expect(tplPkg.version).toBe('0.1.0');
    expect(tplPkg.dependencies['@gerry-engine/gameplay']).toBe('{{ENGINE_VERSION}}');

    // Missed sites updated
    expect(readFileSync(join(tmpRepo, 'packages/cli/src/wasm.mjs'), 'utf8')).toContain('gerry-cli/0.6.6');
    expect(readFileSync(join(tmpRepo, 'packages/mcp/src/server.ts'), 'utf8')).toContain("'0.6.6'");
    expect(readFileSync(join(tmpRepo, 'packages/mcp/src/index.ts'), 'utf8')).toContain("0.6.6\\n");
    expect(
      readFileSync(join(tmpRepo, 'packages/create-gerry-game/template/AGENTS.md'), 'utf8'),
    ).toContain('Gerry Engine v0.6.6');
    expect(
      JSON.parse(readFileSync(join(tmpRepo, 'examples/audio-babylon-minimal/package.json'), 'utf8'))
        .dependencies['@gerry-engine/audio'],
    ).toBe('^0.6.6');
    expect(
      JSON.parse(readFileSync(join(tmpRepo, 'examples/lookdev-showcase/gerry.lock.json'), 'utf8')),
    ).toMatchObject({ engine: '0.6.6', tag: 'v0.6.6' });
    const html = readFileSync(join(tmpRepo, 'examples/audio-cdn-codepen/index.html'), 'utf8');
    expect(html).toContain('@gerry-engine/audio@0.6.6');
    expect(html).not.toContain("'sha256-old'");
    expect(readFileSync(join(tmpRepo, 'scripts/build-plugin.mjs'), 'utf8')).toContain(
      '@gerry-engine/mcp@0.6.6',
    );
  });
});
