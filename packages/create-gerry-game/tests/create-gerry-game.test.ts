import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBasisEsmShimPlugin, gerryEngine } from '../../vite-plugin/src/index.mjs';
import {
  applyTemplatePlaceholders,
  buildLockJsonFromManifest,
  detectPackageManager,
  parseScaffoldArgs,
  runCreateGerryGame,
  sanitizePackageName,
  scaffoldProject,
} from '../src/index.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const BIN_PATH = resolve(REPO_ROOT, 'packages/create-gerry-game/bin/create-gerry-game.mjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function walkAllFiles(dir: string, root = dir, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAllFiles(abs, root, acc);
    } else if (entry.isFile()) {
      acc.push(abs.slice(root.length + 1).replace(/\\/g, '/'));
    }
  }
  return acc.sort();
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('create-gerry-game', () => {
  it('parses CLI flags (--yes, --pm, --mode, --no-install, --no-git) and detects user agent', () => {
    expect(
      parseScaffoldArgs(
        ['--', 'my-cool-game', '--yes', '--pm', 'npm', '--mode=2d', '--no-install', '--no-git'],
        {},
      ),
    ).toMatchObject({
      projectDir: 'my-cool-game',
      yes: true,
      pm: 'npm',
      mode: '2d',
      noInstall: true,
      noGit: true,
    });

    expect(detectPackageManager({ npm_config_user_agent: 'pnpm/10.22.0 npm/? node/v22.22.2' })).toBe('pnpm');
    expect(detectPackageManager({ npm_config_user_agent: 'yarn/4.5.0 npm/?' })).toBe('yarn');
    expect(detectPackageManager({ npm_config_user_agent: 'bun/1.2.0' })).toBe('bun');
    expect(detectPackageManager({ npm_config_user_agent: 'npm/11.0.0' })).toBe('npm');
    expect(sanitizePackageName('My Cool Game!')).toBe('my-cool-game');
    expect(() => parseScaffoldArgs(['--pm', 'pip'])).toThrow(/Unsupported --pm/i);
    expect(() => parseScaffoldArgs(['--mode', '4d'])).toThrow(/Unsupported --mode/i);
  });

  it('scaffolds complete standalone project into tmpdir with zero network and zero remaining placeholders', () => {
    const root = makeTempDir('gerry-scaffold-');
    const targetName = 'Neon-Arena 2026';

    const customManifest = {
      schemaVersion: 1,
      engine: '0.2.0',
      tag: 'v0.2.0',
      repo: 'ClaudTheToad/gerry-engine',
      signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
      abiVersion: '0x00030000',
      dspAbiVersion: '0x00030000',
      attestationBundle: 'attestation.sigstore.json',
      files: [
        { role: 'sim-simd128', name: 'gerry_sim_simd128.wasm', sha256: 'a'.repeat(64), bytes: 1800000 },
        { role: 'sim-relaxed', name: 'gerry_sim_relaxed.wasm', sha256: 'b'.repeat(64), bytes: 1805000 },
        { role: 'sim-2d-simd128', name: 'gerry_sim_2d_simd128.wasm', sha256: 'd'.repeat(64), bytes: 1700000 },
        { role: 'sim-2d-relaxed', name: 'gerry_sim_2d_relaxed.wasm', sha256: 'e'.repeat(64), bytes: 1705000 },
        { role: 'audio-dsp', name: 'gerry_audio_dsp.wasm', sha256: 'c'.repeat(64), bytes: 115000 },
      ],
    };

    const spawnSpy = vi.fn(() => {
      throw new Error('Should not execute git or pm install when --no-install --no-git are set');
    });

    const result = scaffoldProject({
      cwd: root,
      projectDir: targetName,
      pm: 'pnpm',
      mode: '3d',
      noInstall: true,
      noGit: true,
      manifest: customManifest,
      quiet: true,
      spawnSync: spawnSpy,
    });

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(result.projectName).toBe('neon-arena-2026');
    expect(result.engineVersion).toBe('0.2.0');
    expect(result.gitInitialized).toBe(false);
    expect(result.installed).toBe(false);

    const files = walkAllFiles(result.targetDir);
    for (const required of [
      '.github/workflows/ci.yml',
      '.gitignore',
      '.npmrc',
      '.nvmrc',
      'LICENSE-APACHE',
      'LICENSE-MIT',
      'README.md',
      'e2e/smoke.spec.ts',
      'gerry.config.json',
      'gerry.lock.json',
      'index.html',
      'package.json',
      'playwright.config.ts',
      'public/_headers',
      'public/favicon.svg',
      'public/manifest.webmanifest',
      'src/game.ts',
      'src/game.worker.ts',
      'src/main.ts',
      'src/styles.css',
      'tsconfig.json',
      'vite.config.ts',
    ]) {
      expect(files, `Missing scaffolded file '${required}'`).toContain(required);
    }

    // Zero unresolved placeholders across all text files
    for (const rel of files) {
      const content = readFileSync(join(result.targetDir, rel), 'utf8');
      expect(content, `Unresolved placeholder in '${rel}'`).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }

    // Verify package.json has exact engine pins and zero postinstall
    const pkg = JSON.parse(readFileSync(join(result.targetDir, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('neon-arena-2026');
    expect(pkg.dependencies['@gerry-engine/gameplay']).toBe('0.2.0');
    expect(pkg.devDependencies['@gerry-engine/vite-plugin']).toBe('0.2.0');
    expect(pkg.devDependencies['@gerry-engine/cli']).toBe('0.2.0');
    expect(pkg.scripts.postinstall).toBeUndefined();
    expect(pkg.scripts.predev).toBe('gerry wasm ensure');

    // Verify generated gerry.lock.json matches manifest and filters to 3d Wasm entries
    const lock = JSON.parse(readFileSync(join(result.targetDir, 'gerry.lock.json'), 'utf8'));
    expect(lock).toMatchObject({
      schemaVersion: 1,
      engine: '0.2.0',
      tag: 'v0.2.0',
      repo: 'ClaudTheToad/gerry-engine',
      signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
      abiVersion: '0x00030000',
      dspAbiVersion: '0x00030000',
      mode: '3d',
    });
    expect(lock.files).toHaveLength(3);
    expect(lock.files.map((f: { name: string }) => f.name)).toEqual([
      'gerry_sim_simd128.wasm',
      'gerry_sim_relaxed.wasm',
      'gerry_audio_dsp.wasm',
    ]);
    expect(lock.files[0].sha256).toBe('a'.repeat(64));

    const viteCfg = readFileSync(join(result.targetDir, 'vite.config.ts'), 'utf8');
    expect(viteCfg).toContain("from '@gerry-engine/vite-plugin'");
    expect(viteCfg).toContain('gerryEngine(');
    expect(viteCfg).toContain('sceneBundlesDir');

    const gameTs = readFileSync(join(result.targetDir, 'src/game.ts'), 'utf8');
    expect(gameTs).toContain("from '@gerry-engine/gameplay'");
    expect(gameTs).toContain('defineGame(');
    expect(gameTs).toContain('.gscnb');
    expect(readFileSync(join(result.targetDir, 'src/game.worker.ts'), 'utf8')).toContain(
      "from '@gerry-engine/gameplay/worker'",
    );
    const mainTs = readFileSync(join(result.targetDir, 'src/main.ts'), 'utf8');
    expect(mainTs).toContain("await import('@gerry-engine/gameplay')");
    expect(mainTs).toContain('createGame(');
    expect(mainTs).toContain('dim: 3');
    expect(mainTs).toContain('window.__ENGINE__ = game');
    expect(mainTs).toContain("game: () => import('./game')");
    expect(mainTs).not.toContain("import game from './game'");
    expect(mainTs).not.toContain("import { createGame } from '@gerry-engine/gameplay'");

    // Verify Cloudflare _headers strict CSP + Basis isolation + .gscnb binary isolation
    const headers = readFileSync(join(result.targetDir, 'public/_headers'), 'utf8');
    expect(headers).toContain('Cross-Origin-Opener-Policy: same-origin');
    expect(headers).toContain('Cross-Origin-Embedder-Policy: require-corp');
    expect(headers).toContain('/assets/basis-transcoder.worker*');
    expect(headers).toContain('/scenes/*');
    expect(headers).toContain('/:subpath/scenes/*');
    expect(headers).toContain('Content-Type: application/octet-stream');
    expect(headers).toContain('Cross-Origin-Resource-Policy: same-origin');
  });

  it('supports --mode 2d, --pm npm|yarn|bun, rejects path traversal / non-empty dirs, and executes CLI binary offline', async () => {
    const root = makeTempDir('gerry-scaffold-cli-');
    const target = join(root, 'game-2d');

    // Run real CLI binary subprocess with zero network flags
    const proc = spawnSync(
      process.execPath,
      [BIN_PATH, target, '--yes', '--pm', 'npm', '--mode', '2d', '--no-install', '--no-git', '--quiet'],
      { encoding: 'utf8' },
    );
    expect(proc.status).toBe(0);
    expect(existsSync(join(target, 'gerry.lock.json'))).toBe(true);

    const cfg = JSON.parse(readFileSync(join(target, 'gerry.config.json'), 'utf8'));
    expect(cfg.mode).toBe('2d');
    const lock = JSON.parse(readFileSync(join(target, 'gerry.lock.json'), 'utf8'));
    expect(lock.mode).toBe('2d');
    const requiredLockNames = lock.files
      .filter((f: { optional?: boolean }) => !f.optional)
      .map((f: { name: string }) => f.name);
    expect(requiredLockNames).toEqual([
      'gerry_sim_2d_simd128.wasm',
      'gerry_sim_2d_relaxed.wasm',
      'gerry_audio_dsp.wasm',
    ]);
    const optionalLockNames = lock.files
      .filter((f: { optional?: boolean }) => f.optional === true)
      .map((f: { name: string }) => f.name);
    expect(optionalLockNames.every((n: string) => n === 'gerry_audio_dsp.lite.wasm')).toBe(true);
    const game2dTs = readFileSync(join(target, 'src/game.ts'), 'utf8');
    expect(game2dTs).toContain('gravity: [0, -9.81, 0]');
    expect(game2dTs).toContain('gerry_sim_2d_*.wasm');
    expect(game2dTs).toContain('platformer2d');
    const main2dTs = readFileSync(join(target, 'src/main.ts'), 'utf8');
    expect(main2dTs).toContain('dim: 2');
    expect(main2dTs).toContain("await import('@gerry-engine/gameplay')");
    const ciYml = readFileSync(join(target, '.github/workflows/ci.yml'), 'utf8');
    expect(ciYml).toContain('npm install');
    expect(ciYml).toContain('npx gerry wasm ensure');

    // Legacy manifest lacking dim2 entries falls back gracefully
    const legacyManifest = {
      engine: '0.2.0',
      files: [
        { role: 'sim-simd128', name: 'gerry_sim_simd128.wasm', sha256: null, bytes: 0 },
        { role: 'sim-relaxed', name: 'gerry_sim_relaxed.wasm', sha256: null, bytes: 0 },
        { role: 'audio-dsp', name: 'gerry_audio_dsp.wasm', sha256: null, bytes: 0 },
      ],
    };
    const fallbackLock = buildLockJsonFromManifest(legacyManifest, '2d') as {
      files: Array<{ name: string }>;
    };
    expect(fallbackLock.files.map((f) => f.name)).toEqual([
      'gerry_sim_simd128.wasm',
      'gerry_sim_relaxed.wasm',
      'gerry_audio_dsp.wasm',
    ]);

    // Non-empty directory rejected unless --force
    await expect(
      runCreateGerryGame([target, '--yes', '--no-install', '--no-git', '--quiet']),
    ).resolves.toBe(1);

    // Path traversal rejected
    expect(() =>
      scaffoldProject({ cwd: root, projectDir: '../escape-dir', noInstall: true, noGit: true }),
    ).toThrow(/Unsafe target project directory/i);

    // Existing file in empty check
    const conflict = join(root, 'non-empty');
    mkdirSync(conflict, { recursive: true });
    writeFileSync(join(conflict, 'keep.txt'), 'hello');
    expect(() =>
      scaffoldProject({ cwd: root, projectDir: 'non-empty', noInstall: true, noGit: true }),
    ).toThrow(/not empty/i);

    expect(applyTemplatePlaceholders('hi {{PROJECT_NAME}}', { PROJECT_NAME: 'x' })).toBe('hi x');
  });

  it('builds scaffolded Mode A 3D project under < 100 KB eager JS entry with zero eager Three.js and preserves .gscnb assets', async () => {
    const root = makeTempDir('gerry-scaffold-vite-');
    const wasmSrc = join(root, 'wasm-src');
    const sceneSrc = join(root, 'scene-src');
    mkdirSync(wasmSrc, { recursive: true });
    mkdirSync(sceneSrc, { recursive: true });
    for (const fileName of [
      'gerry_sim_simd128.wasm',
      'gerry_sim_relaxed.wasm',
      'gerry_audio_dsp.wasm',
    ]) {
      writeFileSync(join(wasmSrc, fileName), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    }
    const gscnbBytes = Buffer.from([0x47, 0x53, 0x43, 0x4e, 0xff, 0x00, 0xfe, 0x01]);
    writeFileSync(join(sceneSrc, 'level.gscnb'), gscnbBytes);

    const res = scaffoldProject({
      cwd: root,
      projectDir: 'vite-mode-a',
      mode: '3d',
      noInstall: true,
      noGit: true,
    });

    // Alias workspace packages directly to source so Vite bundles the scaffolded Mode A app offline
    const aliasMap: Record<string, string> = {
      '@gerry-engine/abi': resolve(REPO_ROOT, 'packages/abi/src/index.ts'),
      '@gerry-engine/audio': resolve(REPO_ROOT, 'packages/audio/src/index.ts'),
      '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/src/worker.ts'),
      '@gerry-engine/gameplay': resolve(REPO_ROOT, 'packages/gameplay/src/index.ts'),
      '@gerry-engine/platform-input': resolve(REPO_ROOT, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/renderer-webgpu': resolve(REPO_ROOT, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
      '@gerry-engine/runtime/bootstrap': resolve(REPO_ROOT, 'packages/runtime/src/bootstrap.ts'),
      '@gerry-engine/runtime/inspector': resolve(REPO_ROOT, 'packages/runtime/src/inspector.ts'),
      '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
      '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/src/index.ts'),
    };

    await viteBuild({
      root: res.targetDir,
      configFile: false,
      logLevel: 'silent',
      resolve: { alias: aliasMap },
      plugins: [
        createBasisEsmShimPlugin(),
        ...gerryEngine({
          projectRoot: res.targetDir,
          wasmDir: wasmSrc,
          sceneBundlesDir: sceneSrc,
        }),
      ],
      build: { outDir: 'dist', minify: true },
    });

    const outDir = join(res.targetDir, 'dist');
    const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
    const entryMatch = /<script\s+type="module"[^>]*\ssrc="([^"]+)"/i.exec(indexHtml);
    expect(entryMatch).not.toBeNull();

    // Collect eager entry script + any modulepreload chunks emitted into index.html
    const eagerPaths = new Set<string>();
    const collectRef = (rawRef: string) => {
      const cleaned = rawRef.split('?')[0]!.replace(/^\/+/, '');
      const fullPath = join(outDir, cleaned);
      if (existsSync(fullPath)) eagerPaths.add(fullPath);
    };
    collectRef(entryMatch![1]!);
    for (const m of indexHtml.matchAll(/<link\s+rel="modulepreload"[^>]*\shref="([^"]+)"/gi)) {
      collectRef(m[1]!);
    }

    let eagerBytes = 0;
    for (const p of eagerPaths) {
      const code = readFileSync(p, 'utf8');
      eagerBytes += Buffer.byteLength(code, 'utf8');
      expect(code).not.toMatch(/\b(?:__THREE__|THREE\.REVISION|WebGPURenderer)\b/);
    }
    expect(eagerBytes).toBeLessThan(102_400);
    expect(existsSync(join(outDir, 'scenes', 'level.gscnb'))).toBe(true);
    expect(Buffer.compare(readFileSync(join(outDir, 'scenes', 'level.gscnb')), gscnbBytes)).toBe(0);
  }, 30_000);
});
