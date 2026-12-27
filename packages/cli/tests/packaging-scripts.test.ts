import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPackages, assertCleanDistOutput } from '../../../scripts/build-packages.mjs';
import { renderClaimsMarkdown, runGenClaims } from '../../../scripts/gen-claims.mjs';
import { buildReleaseManifest, runGenReleaseManifest } from '../../../scripts/gen-release-manifest.mjs';
import { measureRepositorySizes } from '../../../scripts/measure-sizes.mjs';
import { verifyPackages, verifySinglePackage } from '../../../scripts/verify-packages.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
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

describe('Packaging, Release Manifest, Size & Claim Scripts', () => {
  it('generates and checks deterministic release-manifest.json', () => {
    const root = makeTempDir('gerry-manifest-');
    const wasmDir = join(root, 'release-dist');
    mkdirSync(wasmDir, { recursive: true });
    writeFileSync(join(root, 'Cargo.toml'), '[workspace.package]\nversion = "0.2.0"\n', 'utf8');
    mkdirSync(join(root, 'packages/abi/src'), { recursive: true });
    writeFileSync(
      join(root, 'packages/abi/src/index.ts'),
      'export const GERRY_ABI_VERSION = 0x00020000 as const;\nexport const DSP_ABI_VERSION = 0x00020000 as const;\n',
      'utf8',
    );

    writeFileSync(join(wasmDir, 'gerry_sim_simd128.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 1]));
    writeFileSync(join(wasmDir, 'gerry_sim_relaxed.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 2]));
    writeFileSync(join(wasmDir, 'gerry_audio_dsp.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 3]));
    writeFileSync(join(wasmDir, 'gerry-engine-template-v0.2.0.tar.gz'), Buffer.from('template-tar'));

    const manifest = buildReleaseManifest({
      repoRoot: root,
      version: '0.2.0',
      tag: 'v0.2.0',
      wasmDir: 'release-dist',
      releaseDir: 'release-dist',
    });
    expect(manifest.engine).toBe('0.2.0');
    expect(manifest.tag).toBe('v0.2.0');
    expect(manifest.repo).toBe('alexandrecoutu82-source/gerry-engine');
    expect(manifest.abiVersion).toBe('0x00020000');
    expect(manifest.files).toHaveLength(3);
    expect(manifest.files[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.tarballs).toHaveLength(1);

    vi.spyOn(console, 'log').mockImplementation(() => {});
    const outPath = join(root, 'release-dist/release-manifest.json');
    expect(
      runGenReleaseManifest([
        '--root',
        root,
        '--version',
        '0.2.0',
        '--tag',
        'v0.2.0',
        '--wasm-dir',
        'release-dist',
        '--release-dir',
        'release-dist',
        '--out',
        'release-dist/release-manifest.json',
      ]),
    ).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    expect(
      runGenReleaseManifest([
        '--root',
        root,
        '--version',
        '0.2.0',
        '--tag',
        'v0.2.0',
        '--wasm-dir',
        'release-dist',
        '--release-dir',
        'release-dist',
        '--check',
        'release-dist/release-manifest.json',
      ]),
    ).toBe(0);
  });

  it('verifies real repository packaging packages and rejects forbidden dist patterns', () => {
    const report = verifyPackages({ repoRoot: REPO_ROOT });
    expect(report.ok).toBe(true);
    expect(report.count).toBeGreaterThanOrEqual(3);

    const tmpPkg = makeTempDir('gerry-bad-pkg-');
    mkdirSync(join(tmpPkg, 'dist'), { recursive: true });
    writeFileSync(
      join(tmpPkg, 'dist/index.js'),
      'export const u = "data:application/wasm;base64,AAAA";',
      'utf8',
    );
    expect(() => assertCleanDistOutput(join(tmpPkg, 'dist'))).toThrow(/base64-inlined Wasm/i);

    writeFileSync(join(tmpPkg, 'dist/index.js'), 'import w from "./a.ts?worker&url";', 'utf8');
    expect(() => assertCleanDistOutput(join(tmpPkg, 'dist'))).toThrow(/\?worker&url/i);

    writeFileSync(join(tmpPkg, 'package.json'), JSON.stringify({ name: 'bad-pkg', private: false }), 'utf8');
    const badRes = verifySinglePackage(tmpPkg);
    expect(badRes.ok).toBe(false);
    expect(badRes.errors.length).toBeGreaterThan(3);

    // Pre-build --allow-missing-dist skips ./dist/* existence checks while validating metadata & non-dist paths
    const cleanCheckoutReport = verifyPackages({
      repoRoot: REPO_ROOT,
      allowMissingNotices: true,
      allowMissingDist: true,
    });
    expect(cleanCheckoutReport.ok).toBe(true);

    const prebuildPkg = makeTempDir('gerry-prebuild-pkg-');
    mkdirSync(join(prebuildPkg, 'src'), { recursive: true });
    writeFileSync(
      join(prebuildPkg, 'package.json'),
      JSON.stringify({
        name: '@gerry-engine/test-prebuild',
        type: 'module',
        license: 'Apache-2.0 OR MIT',
        repository: {
          type: 'git',
          url: 'https://github.com/alexandrecoutu82-source/gerry-engine.git',
        },
        main: './src/index.ts',
        types: './src/index.ts',
        exports: { '.': './src/index.ts' },
        publishConfig: {
          access: 'public',
          provenance: true,
          main: './dist/index.js',
          types: './dist/index.d.ts',
          exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
        },
        files: ['dist', 'LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md'],
      }),
      'utf8',
    );
    expect(verifySinglePackage(prebuildPkg, { allowMissingNotices: true, allowMissingDist: false }).ok).toBe(
      false,
    );
    expect(verifySinglePackage(prebuildPkg, { allowMissingNotices: true, allowMissingDist: true }).ok).toBe(
      true,
    );
  });

  it('measures sizes and updates/checks generated claims markers', () => {
    const root = makeTempDir('gerry-claims-');
    const wasmDir = join(root, 'wasm');
    const pkgDist = join(root, 'packages/audio-host/dist');
    mkdirSync(wasmDir, { recursive: true });
    mkdirSync(pkgDist, { recursive: true });
    writeFileSync(join(wasmDir, 'gerry_audio_dsp.wasm'), Buffer.alloc(114746, 7));
    writeFileSync(join(pkgDist, 'index.js'), 'export const x = 1;\n', 'utf8');

    const sizes = measureRepositorySizes({ repoRoot: root, wasmDir: 'wasm' });
    expect(sizes.wasm['gerry_audio_dsp.wasm']?.raw).toBe(114746);
    expect(sizes.packages['audio-host']?.total.raw).toBeGreaterThan(0);

    const manifest = {
      tag: 'v0.2.0',
      files: [{ name: 'gerry_audio_dsp.wasm', bytes: 114746, sha256: 'a'.repeat(64) }],
    };
    writeFileSync(join(root, 'release-manifest.json'), JSON.stringify(manifest), 'utf8');
    writeFileSync(join(root, 'size-report.json'), JSON.stringify(sizes), 'utf8');
    writeFileSync(
      join(root, 'README.md'),
      '# Gerry Engine\n\n<!-- claims:start -->\nold\n<!-- claims:end -->\n',
      'utf8',
    );

    const beforeCheck = runGenClaims({
      repoRoot: root,
      manifestPath: 'release-manifest.json',
      sizesPath: 'size-report.json',
      check: true,
      requireMarkers: true,
    });
    expect(beforeCheck.ok).toBe(false);

    const updated = runGenClaims({
      repoRoot: root,
      manifestPath: 'release-manifest.json',
      sizesPath: 'size-report.json',
    });
    expect(updated.updatedFiles).toEqual(['README.md']);

    const afterCheck = runGenClaims({
      repoRoot: root,
      manifestPath: 'release-manifest.json',
      sizesPath: 'size-report.json',
      check: true,
      requireMarkers: true,
    });
    expect(afterCheck.ok).toBe(true);
    const md = readFileSync(join(root, 'README.md'), 'utf8');
    expect(md).toContain('`gerry_audio_dsp.wasm`');
    expect(md).toContain('`@gerry-engine/audio-host`');
    expect(renderClaimsMarkdown(manifest, sizes)).toContain('114.7 KB');
  });

  it('builds pure-ESM packages cleanly via scripts/build-packages.mjs', async () => {
    const built = await buildPackages({
      repoRoot: REPO_ROOT,
      packageNames: ['cli', 'vite-plugin', 'create-gerry-game'],
      emitDts: false,
    });
    expect(built.map((b) => b.name).sort()).toEqual([
      '@gerry-engine/cli',
      '@gerry-engine/vite-plugin',
      'create-gerry-game',
    ]);
  });
});
