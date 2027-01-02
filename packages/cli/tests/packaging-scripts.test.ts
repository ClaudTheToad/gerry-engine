import { spawnSync } from 'node:child_process';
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
      'export const GERRY_ABI_VERSION = 0x00030000 as const;\nexport const DSP_ABI_VERSION = 0x00030000 as const;\n',
      'utf8',
    );

    writeFileSync(join(wasmDir, 'gerry_sim_simd128.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 1]));
    writeFileSync(join(wasmDir, 'gerry_sim_relaxed.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 2]));
    writeFileSync(join(wasmDir, 'gerry_sim_2d_simd128.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 4]));
    writeFileSync(join(wasmDir, 'gerry_sim_2d_relaxed.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 5]));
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
    expect(manifest.repo).toBe('ClaudTheToad/gerry-engine');
    expect(manifest.abiVersion).toBe('0x00030000');
    expect(manifest.dspAbiVersion).toBe('0x00030000');
    expect(manifest.files).toHaveLength(5);
    expect(manifest.files.map((f) => f.role)).toEqual([
      'sim-simd128',
      'sim-relaxed',
      'sim-2d-simd128',
      'sim-2d-relaxed',
      'audio-dsp',
    ]);
    expect(manifest.files[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.tarballs).toHaveLength(1);

    // Optional audio-dsp-lite is included when present on disk
    writeFileSync(join(wasmDir, 'gerry_audio_dsp.lite.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 6]));
    const manifestWithLite = buildReleaseManifest({
      repoRoot: root,
      version: '0.2.0',
      tag: 'v0.2.0',
      wasmDir: 'release-dist',
      releaseDir: 'release-dist',
    });
    expect(manifestWithLite.files).toHaveLength(6);
    expect(manifestWithLite.files[5]).toMatchObject({
      role: 'audio-dsp-lite',
      name: 'gerry_audio_dsp.lite.wasm',
      optional: true,
    });
    rmSync(join(wasmDir, 'gerry_audio_dsp.lite.wasm'));

    // Backward-compat includeDim2: false builds legacy 3-artifact manifest
    const legacyManifest = buildReleaseManifest({
      repoRoot: root,
      version: '0.2.0',
      tag: 'v0.2.0',
      wasmDir: 'release-dist',
      releaseDir: 'release-dist',
      includeDim2: false,
    } as Parameters<typeof buildReleaseManifest>[0]);
    expect(legacyManifest.files).toHaveLength(3);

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

    // --sync-cli updates CLI, create-gerry-game, and plugin release-manifest.json parity targets
    mkdirSync(join(root, 'packages/cli'), { recursive: true });
    mkdirSync(join(root, 'packages/create-gerry-game'), { recursive: true });
    mkdirSync(join(root, 'plugins/gerry-engine'), { recursive: true });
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
        '--sync-cli',
      ]),
    ).toBe(0);
    for (const relTarget of [
      'packages/cli/release-manifest.json',
      'packages/create-gerry-game/release-manifest.json',
      'plugins/gerry-engine/release-manifest.json',
    ]) {
      expect(existsSync(join(root, relTarget)), relTarget).toBe(true);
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
          relTarget,
        ]),
        relTarget,
      ).toBe(0);
    }

    // Optional plugin-bundle tarball is recorded when gerry-engine-plugin-<tag>.tar.gz exists
    writeFileSync(join(wasmDir, 'gerry-engine-plugin-v0.2.0.tar.gz'), Buffer.from('plugin-tar'));
    const manifestWithPlugin = buildReleaseManifest({
      repoRoot: root,
      version: '0.2.0',
      tag: 'v0.2.0',
      wasmDir: 'release-dist',
      releaseDir: 'release-dist',
    });
    expect(manifestWithPlugin.tarballs.map((t) => t.role)).toEqual([
      'template-bundle',
      'plugin-bundle',
    ]);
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

    writeFileSync(
      join(tmpPkg, 'dist/index.js'),
      'const u = new URL("./opus-decoder.worker.ts", import.meta.url);',
      'utf8',
    );
    expect(() => assertCleanDistOutput(join(tmpPkg, 'dist'))).toThrow(/unrewritten \.ts worker URL/i);

    writeFileSync(join(tmpPkg, 'dist/index.js'), 'export const ok = 1;', 'utf8');
    writeFileSync(
      join(tmpPkg, 'dist/opus-decoder.worker.js'),
      'import { x } from "./chunks/shared.js"; self.onmessage = () => x;',
      'utf8',
    );
    expect(() => assertCleanDistOutput(join(tmpPkg, 'dist'))).toThrow(
      /opus-decoder\.worker\.js.*without chunk imports/i,
    );
    rmSync(join(tmpPkg, 'dist/opus-decoder.worker.js'));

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
        license: 'MIT',
        repository: {
          type: 'git',
          url: 'https://github.com/ClaudTheToad/gerry-engine.git',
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
        files: ['dist', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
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

    // CLI subprocess: --check --require-markers fails when markers are absent and passes when valid
    const genClaimsScript = resolve(REPO_ROOT, 'scripts/gen-claims.mjs');
    const passProc = spawnSync(
      process.execPath,
      [
        genClaimsScript,
        '--root',
        root,
        '--manifest',
        'release-manifest.json',
        '--sizes',
        'size-report.json',
        '--check',
        '--require-markers',
      ],
      { encoding: 'utf8' },
    );
    expect(passProc.status).toBe(0);

    writeFileSync(join(root, 'README.md'), '# Gerry Engine (no markers)\n', 'utf8');
    const missingMarkersProc = spawnSync(
      process.execPath,
      [
        genClaimsScript,
        '--root',
        root,
        '--manifest',
        'release-manifest.json',
        '--sizes',
        'size-report.json',
        '--check',
        '--require-markers',
      ],
      { encoding: 'utf8' },
    );
    expect(missingMarkersProc.status).toBe(1);
    expect(missingMarkersProc.stderr).toMatch(/missing.*claims:start/i);
  });

  it('allows minor .wasm and audio-host drift only with --allow-wasm-drift while rejecting pure-JS or manifest drift', () => {
    const root = makeTempDir('gerry-claims-drift-');
    const wasmDir = join(root, 'wasm');
    const audioHostDist = join(root, 'packages/audio-host/dist');
    const runtimeDist = join(root, 'packages/runtime/dist');
    mkdirSync(wasmDir, { recursive: true });
    mkdirSync(audioHostDist, { recursive: true });
    mkdirSync(runtimeDist, { recursive: true });

    const wasmBytes = Buffer.alloc(120_000);
    let prng = 0x12345678;
    for (let i = 0; i < wasmBytes.length; i++) {
      prng ^= prng << 13;
      prng ^= prng >>> 17;
      prng ^= prng << 5;
      wasmBytes[i] = prng & 0xff;
    }
    writeFileSync(join(wasmDir, 'gerry_audio_dsp.wasm'), wasmBytes);
    writeFileSync(join(audioHostDist, 'gerry_audio_dsp.wasm'), wasmBytes);
    writeFileSync(join(audioHostDist, 'index.js'), 'export const host = "alpha";\n', 'utf8');
    writeFileSync(join(runtimeDist, 'index.js'), 'export const runtime = "stable-js";\n', 'utf8');

    const manifest = {
      tag: 'v0.3.0',
      files: [{ name: 'gerry_audio_dsp.wasm', bytes: wasmBytes.length, sha256: 'b'.repeat(64) }],
    };
    writeFileSync(join(root, 'release-manifest.json'), JSON.stringify(manifest), 'utf8');
    writeFileSync(
      join(root, 'README.md'),
      '# Gerry Engine\n\n<!-- claims:start -->\nold\n<!-- claims:end -->\n',
      'utf8',
    );

    const baselineSizes = measureRepositorySizes({ repoRoot: root, wasmDir: 'wasm' });
    writeFileSync(join(root, 'size-report.json'), JSON.stringify(baselineSizes), 'utf8');
    runGenClaims({
      repoRoot: root,
      manifestPath: 'release-manifest.json',
      sizesPath: 'size-report.json',
    });

    // Simulate minor cross-OS / compiler drift in compiled .wasm & wasm-embedding audio-host only:
    // replace a 6 KB slice with repeating zeros so compressed gzip9/brotli11 changes by several KB
    // while raw .wasm size remains identical to the manifest.
    const driftedWasm = Buffer.from(wasmBytes);
    driftedWasm.fill(0, 0, 6_000);
    writeFileSync(join(wasmDir, 'gerry_audio_dsp.wasm'), driftedWasm);
    writeFileSync(join(audioHostDist, 'gerry_audio_dsp.wasm'), driftedWasm);
    const driftedSizes = measureRepositorySizes({ repoRoot: root, wasmDir: 'wasm' });
    writeFileSync(join(root, 'size-report.json'), JSON.stringify(driftedSizes), 'utf8');

    // Strict default rejects .wasm / audio-host drift
    expect(
      runGenClaims({
        repoRoot: root,
        manifestPath: 'release-manifest.json',
        sizesPath: 'size-report.json',
        check: true,
        requireMarkers: true,
      }).ok,
    ).toBe(false);

    // --allow-wasm-drift accepts minor .wasm and audio-host compressed/embedded deltas
    const driftAllowed = runGenClaims({
      repoRoot: root,
      manifestPath: 'release-manifest.json',
      sizesPath: 'size-report.json',
      check: true,
      requireMarkers: true,
      allowWasmDrift: true,
    });
    expect(driftAllowed.ok).toBe(true);
    expect(driftAllowed.driftedFiles).toEqual(['README.md']);

    // Manifest tag/checksum drift must STILL fail even with --allow-wasm-drift
    writeFileSync(
      join(root, 'release-manifest.json'),
      JSON.stringify({
        tag: 'v0.3.1',
        files: [{ name: 'gerry_audio_dsp.wasm', bytes: wasmBytes.length, sha256: 'c'.repeat(64) }],
      }),
      'utf8',
    );
    expect(
      runGenClaims({
        repoRoot: root,
        manifestPath: 'release-manifest.json',
        sizesPath: 'size-report.json',
        check: true,
        requireMarkers: true,
        allowWasmDrift: true,
      }).ok,
    ).toBe(false);
    writeFileSync(join(root, 'release-manifest.json'), JSON.stringify(manifest), 'utf8');

    // Pure-JS package change must STILL fail even with --allow-wasm-drift
    writeFileSync(
      join(runtimeDist, 'index.js'),
      `export const runtime = "${'x'.repeat(500)}";\n`,
      'utf8',
    );
    const pureJsDriftSizes = measureRepositorySizes({ repoRoot: root, wasmDir: 'wasm' });
    writeFileSync(join(root, 'size-report.json'), JSON.stringify(pureJsDriftSizes), 'utf8');
    expect(
      runGenClaims({
        repoRoot: root,
        manifestPath: 'release-manifest.json',
        sizesPath: 'size-report.json',
        check: true,
        requireMarkers: true,
        allowWasmDrift: true,
      }).ok,
    ).toBe(false);
  });

  it('builds pure-ESM packages cleanly via scripts/build-packages.mjs and isolates opus-decoder.worker.js', async () => {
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

    const builtAudio = await buildPackages({
      repoRoot: REPO_ROOT,
      packageNames: ['audio'],
      emitDts: true,
    });
    expect(builtAudio[0]?.entries).toContain('opus-decoder.worker');
    const audioDist = join(REPO_ROOT, 'packages/audio/dist');
    const workerCode = readFileSync(join(audioDist, 'opus-decoder.worker.js'), 'utf8');
    const indexCode = readFileSync(join(audioDist, 'index.js'), 'utf8');
    expect(workerCode).not.toContain('./chunks/');
    expect(workerCode).not.toMatch(/(?:^|[;\n])\s*import\s*(?:[\w*{]|["'])/);
    expect(indexCode).not.toContain('./opus-decoder.worker.ts');
    expect(indexCode).toContain('./opus-decoder.worker.js');

    // Stage bundled @gerry-engine/cli cooker/ (standalone npm cook support) and verify it runs without tools/
    const builtCli = await buildPackages({
      repoRoot: REPO_ROOT,
      packageNames: ['cli'],
      emitDts: false,
    });
    expect(builtCli[0]?.name).toBe('@gerry-engine/cli');
    const stagedCookerDir = join(REPO_ROOT, 'packages/cli/cooker');
    expect(existsSync(join(stagedCookerDir, 'cli.mjs'))).toBe(true);
    expect(existsSync(join(stagedCookerDir, 'collision-materials.json'))).toBe(true);
    expect(existsSync(join(stagedCookerDir, 'gltf/asset-cooker-core.js'))).toBe(true);

    // Run staged cooker/cli.mjs --cook-collision and --cook-mesh standalone in tmpdir
    const tmpCook = makeTempDir('gerry-staged-cooker-');
    const tmjPath = join(tmpCook, 'map.tmj');
    const gcolPath = join(tmpCook, 'map.gcol');
    writeFileSync(
      tmjPath,
      JSON.stringify({
        type: 'map',
        tiledversion: '1.10.2',
        width: 4,
        height: 4,
        tilewidth: 32,
        tileheight: 32,
        layers: [
          {
            type: 'objectgroup',
            name: 'collision',
            objects: [{ id: 1, name: 'wall', x: 0, y: 0, width: 64, height: 32 }],
          },
        ],
      }),
      'utf8',
    );
    const stagedCollisionProc = spawnSync(
      process.execPath,
      [join(stagedCookerDir, 'cli.mjs'), '--cook-collision', tmjPath, gcolPath, '--dim', '2', '--ppm', '32'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(stagedCollisionProc.status).toBe(0);
    expect(existsSync(gcolPath)).toBe(true);

    // Verify staged cooker/gltf/cook-mesh.mjs loads bundled asset-cooker-core.js & meshoptimizer cleanly
    const stagedSelfTestProc = spawnSync(
      process.execPath,
      [join(stagedCookerDir, 'cli.mjs'), '--help'],
      { cwd: tmpCook, encoding: 'utf8' },
    );
    expect(stagedSelfTestProc.status).toBe(0);
    expect(stagedSelfTestProc.stdout).toContain('--cook-mesh');

    // Verify staged meshoptimizer self-test runs cleanly via universal resolver
    const stagedMeshoptProc = spawnSync(
      process.execPath,
      [join(stagedCookerDir, 'cli.mjs'), '--self-test'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(stagedMeshoptProc.status).toBe(0);
    expect(JSON.parse(stagedMeshoptProc.stdout).status).toBe('ok');
  }, 30_000);

  it('builds @gerry-engine/audio-host standalone via packages/audio-host/scripts/build.mjs with ?worker&url rewrite', () => {
    const audioHostBuildScript = resolve(REPO_ROOT, 'packages/audio-host/scripts/build.mjs');
    const outDir = makeTempDir('gerry-audio-host-build-');
    const res = spawnSync(process.execPath, [audioHostBuildScript, '--out-dir', outDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const indexJs = readFileSync(join(outDir, 'index.js'), 'utf8');
    expect(indexJs).not.toContain('?worker&url');
    expect(indexJs).toContain('worklet-entry.js');
    expect(existsSync(join(outDir, 'host.js'))).toBe(true);
    expect(existsSync(join(outDir, 'worklet-entry.js'))).toBe(true);
    expect(existsSync(join(outDir, 'index.d.ts'))).toBe(true);
  }, 30_000);
});
