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
});
