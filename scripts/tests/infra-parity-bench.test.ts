import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cookSceneBundleFile } from '../../tools/asset-cooker/bundle/cook-bundle.mjs';
import vitestConfig from '../../vitest.config';
import {
  canonicalSortJson,
  parseArgs as parseBenchArgs,
  runBenchSimWasm,
} from '../bench-sim-wasm.mjs';
import {
  parseArgs as parseBuildArgs,
  syncCliCooker,
} from '../build-packages.mjs';
import {
  verifyCliCookerParity,
  verifyPackages,
  verifySinglePackage,
} from '../verify-packages.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const BUILD_SCRIPT = resolve(REPO_ROOT, 'scripts/build-packages.mjs');
const VERIFY_SCRIPT = resolve(REPO_ROOT, 'scripts/verify-packages.mjs');
const BENCH_SCRIPT = resolve(REPO_ROOT, 'scripts/bench-sim-wasm.mjs');
const WASM_SIMD_PATH = resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedCookerRepo(): string {
  const root = makeTempDir('gerry-cooker-parity-');
  mkdirSync(join(root, 'assets'), { recursive: true });
  mkdirSync(join(root, 'packages/renderer-webgpu/src'), { recursive: true });
  mkdirSync(join(root, 'packages/abi/src'), { recursive: true });

  cpSync(resolve(REPO_ROOT, 'tools/asset-cooker'), join(root, 'tools/asset-cooker'), {
    recursive: true,
  });
  cpSync(
    resolve(REPO_ROOT, 'assets/collision-materials.json'),
    join(root, 'assets/collision-materials.json'),
  );
  cpSync(
    resolve(REPO_ROOT, 'packages/renderer-webgpu/src/asset-cooker-core.ts'),
    join(root, 'packages/renderer-webgpu/src/asset-cooker-core.ts'),
  );
  cpSync(resolve(REPO_ROOT, 'packages/cli/package.json'), join(root, 'packages/cli/package.json'));
  cpSync(resolve(REPO_ROOT, 'packages/cli/bin'), join(root, 'packages/cli/bin'), {
    recursive: true,
  });
  cpSync(resolve(REPO_ROOT, 'packages/cli/src'), join(root, 'packages/cli/src'), {
    recursive: true,
  });
  if (existsSync(resolve(REPO_ROOT, 'packages/cli/schemas'))) {
    cpSync(resolve(REPO_ROOT, 'packages/cli/schemas'), join(root, 'packages/cli/schemas'), {
      recursive: true,
    });
  }
  // Add a dummy package to verify --sync-cooker-only does not trigger full 14-package builds
  writeFileSync(
    join(root, 'packages/abi/package.json'),
    JSON.stringify({ name: '@gerry-engine/abi', version: '0.4.0' }),
    'utf8',
  );
  writeFileSync(join(root, 'packages/abi/src/index.ts'), 'export const ABI = 1;\n', 'utf8');

  return root;
}

function assertAllPathsPosix(value: unknown, pathTrace = 'root'): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertAllPathsPosix(item, `${pathTrace}[${idx}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if ((k === 'path' || k === 'gcolPath' || k === 'baseline' || k === 'candidate') && typeof v === 'string') {
        expect(v, `${pathTrace}.${k}`).not.toContain('\\');
      }
      assertAllPathsPosix(v, `${pathTrace}.${k}`);
    }
  }
}

function assertNoTimingKeys(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(assertNoTimingKeys);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      expect(
        ['timing', 'compileMs', 'coldInitMs', 'warmInitMs', 'us', 'timingDeltasPct'].includes(k),
        `unexpected timing key '${k}' when --timing is omitted`,
      ).toBe(false);
      assertNoTimingKeys(v);
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('vitest.config.ts parallel projects & headless alias', () => {
  it('configures unit-parallel (groupOrder 0) and dsp-timing-isolated (groupOrder 1) with headless alias', () => {
    const aliases = vitestConfig.resolve?.alias as Record<string, string>;
    expect(aliases).toBeDefined();
    const aliasKeys = Object.keys(aliases);
    expect(aliases['@gerry-engine/gameplay/headless']).toBe(
      resolve(REPO_ROOT, 'packages/gameplay/src/headless.ts'),
    );
    expect(aliasKeys.indexOf('@gerry-engine/gameplay/headless')).toBeLessThan(
      aliasKeys.indexOf('@gerry-engine/gameplay'),
    );

    const testCfg = vitestConfig.test!;
    expect(testCfg.fileParallelism).toBeUndefined();
    const projects = testCfg.projects as Array<{
      extends?: boolean | string;
      test?: {
        name?: string;
        include?: string[];
        exclude?: string[];
        fileParallelism?: boolean;
        sequence?: { groupOrder?: number };
      };
    }>;
    expect(Array.isArray(projects)).toBe(true);
    expect(projects).toHaveLength(2);

    const unit = projects.find((p) => p.test?.name === 'unit-parallel');
    const dsp = projects.find((p) => p.test?.name === 'dsp-timing-isolated');
    expect(unit).toBeDefined();
    expect(dsp).toBeDefined();

    expect(unit!.test!.fileParallelism).toBe(true);
    expect(unit!.test!.sequence?.groupOrder).toBe(0);
    expect(unit!.test!.include).toEqual([
      'packages/**/tests/**/*.test.ts',
      'scripts/tests/**/*.test.ts',
      'tools/tests/**/*.test.ts',
    ]);
    expect(unit!.test!.exclude).toEqual([
      '**/gate-0-4-audio-dsp.test.ts',
      'packages/create-gerry-game/template/**',
      '**/node_modules/**',
      '**/dist/**',
    ]);

    expect(dsp!.test!.fileParallelism).toBe(false);
    expect(dsp!.test!.sequence?.groupOrder).toBe(1);
    expect(dsp!.test!.include).toEqual(['packages/audio-host/tests/gate-0-4-audio-dsp.test.ts']);
  });
});

describe('cooker sync (--sync-cooker-only) & SHA-256 parity guard', () => {
  it('parses --sync-cooker-only and syncs packages/cli/cooker cleanly without building other packages', async () => {
    expect(parseBuildArgs(['--', '--sync-cooker-only', '--root=./tmp'])).toMatchObject({
      syncCookerOnly: true,
      root: resolve('./tmp'),
    });

    const tmpRepo = createIsolatedCookerRepo();

    // Pre-sync parity fails because packages/cli/cooker is missing
    const preParity = verifyCliCookerParity(tmpRepo);
    expect(preParity.ok).toBe(false);
    expect(preParity.errors.join('\n')).toContain('node scripts/build-packages.mjs --sync-cooker-only');

    // Sync via exported API (warm timing check < 300ms after initial rolldown warm-up)
    const first = await syncCliCooker({ repoRoot: tmpRepo });
    expect(first.ok).toBe(true);
    expect(existsSync(join(tmpRepo, 'packages/cli/cooker/cli.mjs'))).toBe(true);
    expect(existsSync(join(tmpRepo, 'packages/cli/cooker/collision-materials.json'))).toBe(true);
    expect(existsSync(join(tmpRepo, 'packages/cli/cooker/gltf/asset-cooker-core.js'))).toBe(true);
    expect(existsSync(join(tmpRepo, 'packages/abi/dist'))).toBe(false);

    const second = await syncCliCooker({ repoRoot: tmpRepo });
    expect(second.ok).toBe(true);
    expect(second.elapsedMs).toBeLessThan(300);

    // Parity passes immediately after sync
    const postParity = verifyCliCookerParity(tmpRepo);
    expect(postParity.ok).toBe(true);
    expect(postParity.errors).toEqual([]);
    expect(postParity.checkedCount).toBeGreaterThan(20);

    // CLI subprocess `--sync-cooker-only` works
    const proc = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, '--sync-cooker-only', '--root', tmpRepo],
      { encoding: 'utf8' },
    );
    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain('Synced @gerry-engine/cli cooker');
    expect(existsSync(join(tmpRepo, 'packages/abi/dist'))).toBe(false);
  });

  it('detects injected mismatches, missing files, and stale files and emits exact fix command', async () => {
    const tmpRepo = createIsolatedCookerRepo();
    await syncCliCooker({ repoRoot: tmpRepo });

    expect(
      verifyPackages({ repoRoot: tmpRepo, packageNames: ['cli'], allowMissingNotices: true }).ok,
    ).toBe(true);

    // 1. Drift in an unmodified shared file
    const constantsPath = join(tmpRepo, 'tools/asset-cooker/gcol/constants.mjs');
    const origConstants = readFileSync(constantsPath, 'utf8');
    writeFileSync(constantsPath, `${origConstants}\n// injected drift\n`, 'utf8');
    const drift1 = verifyCliCookerParity(tmpRepo);
    expect(drift1.ok).toBe(false);
    expect(drift1.errors[0]).toContain('gcol/constants.mjs');
    expect(drift1.errors[0]).toContain('node scripts/build-packages.mjs --sync-cooker-only');

    // Re-sync restores parity
    await syncCliCooker({ repoRoot: tmpRepo });
    expect(verifyCliCookerParity(tmpRepo).ok).toBe(true);

    // 2. Drift in a staged-patched file (gcol/materials.mjs)
    const stagedMaterials = join(tmpRepo, 'packages/cli/cooker/gcol/materials.mjs');
    writeFileSync(stagedMaterials, `${readFileSync(stagedMaterials, 'utf8')}\n// edited staged\n`, 'utf8');
    const drift2 = verifyCliCookerParity(tmpRepo);
    expect(drift2.ok).toBe(false);
    expect(drift2.errors[0]).toContain('gcol/materials.mjs');
    expect(drift2.errors[0]).toContain('node scripts/build-packages.mjs --sync-cooker-only');

    // CLI verify-packages exits 1 and prints fix command
    const cliFail = spawnSync(
      process.execPath,
      [VERIFY_SCRIPT, '--root', tmpRepo, '--packages', 'cli', '--allow-missing-notices'],
      { encoding: 'utf8' },
    );
    expect(cliFail.status).toBe(1);
    expect(cliFail.stderr).toContain('node scripts/build-packages.mjs --sync-cooker-only');

    await syncCliCooker({ repoRoot: tmpRepo });

    // 3. Missing file and unexpected stale file
    rmSync(join(tmpRepo, 'packages/cli/cooker/gcol/poly2d.mjs'));
    writeFileSync(join(tmpRepo, 'packages/cli/cooker/stale.mjs'), 'export const x = 1;\n', 'utf8');
    const drift3 = verifyCliCookerParity(tmpRepo);
    expect(drift3.ok).toBe(false);
    expect(drift3.errors.some((e) => e.includes('gcol/poly2d.mjs'))).toBe(true);
    expect(drift3.errors.some((e) => e.includes('stale.mjs'))).toBe(true);
  });

  it('supports wildcard * export targets in verifySinglePackage', () => {
    const pkgDir = makeTempDir('gerry-wildcard-exports-');
    mkdirSync(join(pkgDir, 'src'), { recursive: true });
    writeFileSync(join(pkgDir, 'src/index.mjs'), 'export const ok = 1;\n', 'utf8');
    writeFileSync(join(pkgDir, 'src/index.d.mts'), 'export const ok: 1;\n', 'utf8');
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@gerry-engine/cli',
        type: 'module',
        license: 'Apache-2.0 OR MIT',
        repository: {
          type: 'git',
          url: 'https://github.com/ClaudTheToad/gerry-engine.git',
        },
        main: './src/index.mjs',
        types: './src/index.d.mts',
        exports: {
          '.': { types: './src/index.d.mts', import: './src/index.mjs' },
          './schemas/*': './schemas/*',
        },
        publishConfig: { access: 'public', provenance: true },
        files: ['src', 'schemas', 'LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md'],
      }),
      'utf8',
    );

    const missingSchemas = verifySinglePackage(pkgDir, { allowMissingNotices: true });
    expect(missingSchemas.ok).toBe(false);
    expect(missingSchemas.errors.some((e) => e.includes('./schemas/*'))).toBe(true);

    mkdirSync(join(pkgDir, 'schemas'), { recursive: true });
    writeFileSync(join(pkgDir, 'schemas/gerry-scene.v1.schema.json'), '{}\n', 'utf8');
    const withSchemas = verifySinglePackage(pkgDir, { allowMissingNotices: true });
    expect(withSchemas.ok).toBe(true);
  });
});

function setupBenchFixtureDir(): string {
  const fixtureRoot = makeTempDir('gerry-bench-fixture-');
  const wasmSubdir = join(fixtureRoot, 'wasm');
  mkdirSync(wasmSubdir, { recursive: true });
  cpSync(WASM_SIMD_PATH, join(wasmSubdir, 'gerry_sim_simd128.wasm'));

  mkdirSync(join(fixtureRoot, 'assets/foundry'), { recursive: true });
  cpSync(
    resolve(REPO_ROOT, 'assets/foundry/foundry-breach.gcol'),
    join(fixtureRoot, 'assets/foundry/foundry-breach.gcol'),
  );
  const minimalScenePath = join(fixtureRoot, 'assets/foundry/minimal.gscene.json');
  writeFileSync(
    minimalScenePath,
    JSON.stringify({
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcol: 'foundry-breach.gcol' },
    }),
    'utf8',
  );
  const gscnbPath = join(fixtureRoot, 'assets/foundry/minimal.gscnb');
  cookSceneBundleFile(minimalScenePath, gscnbPath, { rootDir: fixtureRoot });
  return fixtureRoot;
}

describe('scripts/bench-sim-wasm.mjs --json, --timing & --scene', () => {
  it('parses CLI flags and canonically sorts nested JSON keys', () => {
    const parsed = parseBenchArgs([
      '--',
      '--json',
      '--timing',
      '--scene=assets/foundry/foundry-breach.gscene.json',
      '--wasm-dir',
      'packages/abi/wasm',
      '--root',
      '.',
    ]);
    expect(parsed).toMatchObject({
      json: true,
      timing: true,
      scene: 'assets/foundry/foundry-breach.gscene.json',
      wasmDir: 'packages/abi/wasm',
      root: resolve('.'),
    });
    expect(() => parseBenchArgs(['--scene', '--json'])).toThrow(/Missing or invalid value/);

    const sorted = canonicalSortJson({
      z: 1,
      a: { d: 4, b: 2 },
      m: [{ y: 2, x: 1 }],
    });
    expect(JSON.stringify(sorted)).toBe('{"a":{"b":2,"d":4},"m":[{"x":1,"y":2}],"z":1}');
  });

  it.skipIf(!existsSync(WASM_SIMD_PATH))(
    'emits deterministic canonically sorted JSON with POSIX paths, memory stats & .gscene.json support',
    async () => {
      const fixtureRoot = setupBenchFixtureDir();

      // Two back-to-back --json CLI runs without --timing must be byte-for-byte identical
      const run1 = spawnSync(
        process.execPath,
        [
          BENCH_SCRIPT,
          '--json',
          '--root',
          fixtureRoot,
          '--wasm-dir',
          'wasm',
          '--scene',
          'assets\\foundry\\minimal.gscene.json',
        ],
        { encoding: 'utf8' },
      );
      const run2 = spawnSync(
        process.execPath,
        [
          BENCH_SCRIPT,
          '--json',
          '--root',
          fixtureRoot,
          '--wasm-dir',
          'wasm',
          '--scene',
          'assets/foundry/minimal.gscene.json',
        ],
        { encoding: 'utf8' },
      );
      expect(run1.status).toBe(0);
      expect(run2.status).toBe(0);
      expect(run1.stdout).toBe(run2.stdout);

      const parsed = JSON.parse(run1.stdout);
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.wasmFiles).toHaveLength(1);
      expect(parsed.wasmFiles[0].path).toBe('wasm/gerry_sim_simd128.wasm');
      expect(parsed.memory.allFixedMemoryContractsOk).toBe(true);
      expect(parsed.memory.perFile['gerry_sim_simd128.wasm'].initPages).toBe(512);
      expect(parsed.benchmark.wasmFileCount).toBe(1);
      expect(parsed.benchmark.timingIncluded).toBe(false);
      expect(parsed.scene).toMatchObject({
        dim: 3,
        kind: 'gscene',
        path: 'assets/foundry/minimal.gscene.json',
        gcolPath: 'assets/foundry/foundry-breach.gcol',
      });
      expect(JSON.stringify(parsed)).toBe(JSON.stringify(canonicalSortJson(parsed)));
      assertAllPathsPosix(parsed);
      assertNoTimingKeys(parsed);
    },
    45_000,
  );

  it.skipIf(!existsSync(WASM_SIMD_PATH))(
    'supports .gscnb scenes, --timing metrics, and preserves human-readable output when --json is omitted',
    async () => {
      const fixtureRoot = setupBenchFixtureDir();

      const bundleReport = await runBenchSimWasm({
        json: true,
        timing: true,
        repoRoot: fixtureRoot,
        wasmDir: 'wasm',
        scene: 'assets/foundry/minimal.gscnb',
      });
      expect(bundleReport.scene?.kind).toBe('gscnb');
      expect(bundleReport.scene?.gcolPath).toBe('assets/foundry/foundry-breach.gcol');
      expect(bundleReport.benchmark.timingIncluded).toBe(true);
      const simEntry = bundleReport.wasmFiles[0] as {
        benchmark: { timing?: { compileMs: number }; snapshots: Array<{ us?: number }> };
      };
      expect(typeof simEntry.benchmark.timing?.compileMs).toBe('number');
      expect(typeof simEntry.benchmark.snapshots[0]?.us).toBe('number');

      const human = spawnSync(
        process.execPath,
        [BENCH_SCRIPT, '--root', fixtureRoot, '--wasm-dir', 'wasm'],
        { encoding: 'utf8' },
      );
      expect(human.status).toBe(0);
      expect(human.stdout).toContain('=== gerry_sim_simd128.wasm ===');
      expect(human.stdout).toContain('Final memory pages:');
    },
    45_000,
  );
});
