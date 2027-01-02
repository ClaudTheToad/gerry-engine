import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { createServer, build as viteBuild } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeybindRegistry } from '@gerry-engine/platform-input';
import { createHeadlessGame } from '@gerry-engine/gameplay/headless';
import { createGameplayHost } from '../../../packages/gameplay/src/host';
import type { GameDefinition, GerryDiagnostic } from '@gerry-engine/gameplay';
import { cookScene, inspectDistBundle } from '../../cli/src/index.mjs';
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
      'AGENTS.md',
      'LICENSE',
      'README.md',
      'assets/level.gscene.json',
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

    // Verify package.json has template starter version 0.1.0, exact engine pins, Wave 3 scripts, and zero postinstall
    const pkg = JSON.parse(readFileSync(join(result.targetDir, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('neon-arena-2026');
    expect(pkg.version).toBe('0.1.0');
    expect(pkg.dependencies['@gerry-engine/gameplay']).toBe('0.2.0');
    expect(pkg.devDependencies['@gerry-engine/vite-plugin']).toBe('0.2.0');
    expect(pkg.devDependencies['@gerry-engine/cli']).toBe('0.2.0');
    expect(pkg.scripts.postinstall).toBeUndefined();
    expect(pkg.scripts.predev).toBe('gerry wasm ensure');
    expect(pkg.scripts['cook:scene']).toBe('gerry cook scene assets/level.gscene.json --bundle');
    expect(pkg.scripts.inspect).toBe('gerry inspect assets/level.gscene.json --strict');
    expect(pkg.scripts.sim).toContain('gerry sim src/game.ts');
    expect(pkg.scripts['doctor:bundle']).toBe('gerry doctor --bundle dist');

    const headersText = readFileSync(join(result.targetDir, 'public/_headers'), 'utf8');
    expect(headersText).not.toContain('! Content-Security-Policy');
    expect(headersText).toContain('/scenes/*');
    expect(headersText).toContain('/assets/basis-transcoder.worker*');

    const ciYaml = readFileSync(join(result.targetDir, '.github/workflows/ci.yml'), 'utf8');
    expect(ciYaml).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}');
    expect(ciYaml).toContain('doctor:bundle');

    const smokeTs = readFileSync(join(result.targetDir, 'e2e/smoke.spec.ts'), 'utf8');
    expect(smokeTs).toContain('crossOriginIsolated');
    expect(smokeTs).toContain("toBe('worker-sab')");
    expect(smokeTs).toContain('securitypolicyviolation');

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

    const readmeMd = readFileSync(join(result.targetDir, 'README.md'), 'utf8');
    expect(readmeMd).not.toContain('-- --bundle dist');
    expect(readmeMd).toContain('pnpm exec gerry doctor --bundle dist');

    const agentsMd = readFileSync(join(result.targetDir, 'AGENTS.md'), 'utf8');
    const agentsLines = agentsMd.trimEnd().split(/\r?\n/);
    expect(agentsLines.length).toBeLessThanOrEqual(60);
    for (const token of [
      'v0.6.6',
      './node_modules/@gerry-engine/cli/schemas/gerry-scene.v1.schema.json',
      "behavior('init'",
      'game.send',
      'game.call',
      'BodyDesc.scale',
      'nav2d',
      'gerry cook',
      'gerry inspect',
      'gerry sim',
      'gerry doctor',
      '@gerry-engine/runtime/flags',
      '@gerry-engine/runtime/bootstrap',
      '@gerry-engine/runtime/inspector',
      '@gerry-engine/gameplay/worker',
    ]) {
      expect(agentsMd, `AGENTS.md missing '${token}'`).toContain(token);
    }

    const viteCfg = readFileSync(join(result.targetDir, 'vite.config.ts'), 'utf8');
    expect(viteCfg).toContain("from '@gerry-engine/vite-plugin'");
    expect(viteCfg).toContain('gerryEngine(');
    expect(viteCfg).toContain('sceneBundlesDir');

    const gameTs = readFileSync(join(result.targetDir, 'src/game.ts'), 'utf8');
    expect(gameTs).toContain("from '@gerry-engine/gameplay'");
    expect(gameTs).toContain('defineGame(');
    expect(gameTs).toContain('.gscnb');
    expect(gameTs).toContain("applyLookPreset('golden-hour')");
    expect(gameTs).toContain('materialPreset');
    expect(gameTs).toContain('specularAa: true');
    const levelScene = JSON.parse(
      readFileSync(join(result.targetDir, 'assets/level.gscene.json'), 'utf8'),
    );
    expect(levelScene.schema).toBe('gerry.scene/1');
    expect(levelScene.dim).toBe(3);
    expect(levelScene.environment?.preset).toBe('golden-hour');
    const sceneCookSummary = cookScene(join(result.targetDir, 'assets/level.gscene.json'), {
      root: result.targetDir,
      strict: true,
    });
    expect(sceneCookSummary.status).toBe('ok');
    expect(sceneCookSummary.errorCount).toBe(0);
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
    expect(game2dTs).toContain("behavior('init'");
    expect(game2dTs).toContain("applyLookPreset('studio-clean')");
    expect(game2dTs).toContain('materialPreset');
    expect(game2dTs).not.toMatch(/\)\s*=>\s*\{[\s\S]*?const player = g\.world\.spawnBody/);
    const level2dScene = JSON.parse(
      readFileSync(join(target, 'assets/level.gscene.json'), 'utf8'),
    );
    expect(level2dScene.dim).toBe(2);
    expect(level2dScene.environment?.preset).toBe('studio-clean');
    expect(existsSync(join(target, 'AGENTS.md'))).toBe(true);
    const agents2d = readFileSync(join(target, 'AGENTS.md'), 'utf8');
    expect(agents2d.trimEnd().split(/\r?\n/).length).toBeLessThanOrEqual(60);
    expect(agents2d).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    const readme2d = readFileSync(join(target, 'README.md'), 'utf8');
    expect(readme2d).toContain('npx gerry doctor --bundle dist');
    expect(readme2d).not.toContain('-- --bundle dist');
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
      '@gerry-engine/audio-host/host': resolve(REPO_ROOT, 'packages/audio-host/src/host.ts'),
      '@gerry-engine/audio-host/worklet-entry': resolve(REPO_ROOT, 'packages/audio-host/src/worklet-entry.ts'),
      '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/gameplay/headless': resolve(REPO_ROOT, 'packages/gameplay/src/headless.ts'),
      '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/src/worker.ts'),
      '@gerry-engine/gameplay/scene': resolve(REPO_ROOT, 'packages/gameplay/src/scene.ts'),
      '@gerry-engine/gameplay/unstable': resolve(REPO_ROOT, 'packages/gameplay/src/unstable.ts'),
      '@gerry-engine/gameplay': resolve(REPO_ROOT, 'packages/gameplay/src/index.ts'),
      '@gerry-engine/platform-input': resolve(REPO_ROOT, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/renderer-webgpu/look': resolve(REPO_ROOT, 'packages/renderer-webgpu/src/look.ts'),
      '@gerry-engine/renderer-webgpu': resolve(REPO_ROOT, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
      '@gerry-engine/runtime/bootstrap': resolve(REPO_ROOT, 'packages/runtime/src/bootstrap.ts'),
      '@gerry-engine/runtime/inspector': resolve(REPO_ROOT, 'packages/runtime/src/inspector.ts'),
      '@gerry-engine/runtime/look': resolve(REPO_ROOT, 'packages/runtime/src/look.ts'),
      '@gerry-engine/runtime/bugreport': resolve(REPO_ROOT, 'packages/runtime/src/bugreport.ts'),
      '@gerry-engine/runtime/errors': resolve(REPO_ROOT, 'packages/runtime/src/errors.ts'),
      '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
      '@gerry-engine/ui-layer/loading-curtain': resolve(REPO_ROOT, 'packages/ui-layer/src/loading-curtain.ts'),
      '@gerry-engine/ui-layer/error-banner': resolve(REPO_ROOT, 'packages/ui-layer/src/error-banner.ts'),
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
    expect(eagerBytes).toBeLessThan(10_240);
    const bundleChecks = inspectDistBundle(outDir, {
      projectRoot: res.targetDir,
      maxEntryBytes: 10_240,
    });
    expect(bundleChecks.every((c: { status: string }) => c.status === 'pass')).toBe(true);
    expect(existsSync(join(outDir, 'scenes', 'level.gscnb'))).toBe(true);
    expect(Buffer.compare(readFileSync(join(outDir, 'scenes', 'level.gscnb')), gscnbBytes)).toBe(0);
  }, 30_000);

  it('typechecks scaffolded v0.6 Look-Dev 3D starter (tsc --noEmit parity) and runs deterministically in headless sim', async () => {
    const root = makeTempDir('gerry-scaffold-v06-');
    const res = scaffoldProject({
      cwd: root,
      projectDir: 'lookdev-starter-3d',
      mode: '3d',
      noInstall: true,
      noGit: true,
      quiet: true,
    });

    const scaffoldTsConfig = JSON.parse(readFileSync(join(res.targetDir, 'tsconfig.json'), 'utf8'));
    const testCfg = JSON.parse(readFileSync(join(REPO_ROOT, 'tsconfig.test.json'), 'utf8'));
    const converted = ts.convertCompilerOptionsFromJson(
      {
        ...scaffoldTsConfig.compilerOptions,
        types: ['node', '@webgpu/types'],
        baseUrl: REPO_ROOT,
        paths: testCfg.compilerOptions.paths,
        noEmit: true,
        skipLibCheck: true,
      },
      res.targetDir,
    );
    expect(converted.errors).toEqual([]);

    const entryFiles = [
      join(res.targetDir, 'src/main.ts'),
      join(res.targetDir, 'src/game.ts'),
      join(res.targetDir, 'src/game.worker.ts'),
    ];
    const program = ts.createProgram(entryFiles, converted.options);
    const diagnostics = entryFiles.flatMap((file) => {
      const sf = program.getSourceFile(file);
      return sf
        ? [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]
        : [];
    });
    expect(
      diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
    ).toEqual([]);

    const aliasMap: Record<string, string> = {
      '@gerry-engine/abi': resolve(REPO_ROOT, 'packages/abi/src/index.ts'),
      '@gerry-engine/audio': resolve(REPO_ROOT, 'packages/audio/src/index.ts'),
      '@gerry-engine/audio-host/host': resolve(REPO_ROOT, 'packages/audio-host/src/host.ts'),
      '@gerry-engine/audio-host/worklet-entry': resolve(REPO_ROOT, 'packages/audio-host/src/worklet-entry.ts'),
      '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/gameplay/headless': resolve(REPO_ROOT, 'packages/gameplay/src/headless.ts'),
      '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/src/worker.ts'),
      '@gerry-engine/gameplay/scene': resolve(REPO_ROOT, 'packages/gameplay/src/scene.ts'),
      '@gerry-engine/gameplay/unstable': resolve(REPO_ROOT, 'packages/gameplay/src/unstable.ts'),
      '@gerry-engine/gameplay': resolve(REPO_ROOT, 'packages/gameplay/src/index.ts'),
      '@gerry-engine/platform-input': resolve(REPO_ROOT, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/renderer-webgpu/look': resolve(REPO_ROOT, 'packages/renderer-webgpu/src/look.ts'),
      '@gerry-engine/renderer-webgpu': resolve(REPO_ROOT, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
      '@gerry-engine/runtime/bootstrap': resolve(REPO_ROOT, 'packages/runtime/src/bootstrap.ts'),
      '@gerry-engine/runtime/inspector': resolve(REPO_ROOT, 'packages/runtime/src/inspector.ts'),
      '@gerry-engine/runtime/look': resolve(REPO_ROOT, 'packages/runtime/src/look.ts'),
      '@gerry-engine/runtime/bugreport': resolve(REPO_ROOT, 'packages/runtime/src/bugreport.ts'),
      '@gerry-engine/runtime/errors': resolve(REPO_ROOT, 'packages/runtime/src/errors.ts'),
      '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
      '@gerry-engine/ui-layer/loading-curtain': resolve(REPO_ROOT, 'packages/ui-layer/src/loading-curtain.ts'),
      '@gerry-engine/ui-layer/error-banner': resolve(REPO_ROOT, 'packages/ui-layer/src/error-banner.ts'),
      '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/src/index.ts'),
    };
    const server = await createServer({
      root: res.targetDir,
      configFile: false,
      logLevel: 'silent',
      resolve: { alias: aliasMap },
      server: { middlewareMode: true },
      optimizeDeps: { noDiscovery: true },
    });
    let gameDef: GameDefinition;
    try {
      gameDef = (await server.ssrLoadModule('/src/game.ts')).default as GameDefinition;
    } finally {
      await server.close();
    }

    const runDeterminismPass = async () => {
      const session = await createHeadlessGame({
        game: gameDef,
        rootDir: REPO_ROOT,
        dim: 3,
        seed: 1,
        deterministicWasm: true,
        strict: 'throw',
      });
      try {
        expect(session.game.scene.getLook().preset).toBe('golden-hour');
        expect(session.game.scene.getLook().sky.enabled).toBe(true);
        session.step(60);
        session.setInput({ actions: ['toss'] });
        session.step(60);
        expect(session.diagnostics).toEqual([]);
        const oracleReport = session.oracle().runAll({
          spawns: {},
          settle: { ticks: 30, maxDriftM: 0.25 },
          penetrations: {},
        });
        expect(oracleReport.summary.errors).toBe(0);
        return session.stateHash();
      } finally {
        await session.dispose();
      }
    };

    const hashA = await runDeterminismPass();
    const hashB = await runDeterminismPass();
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe('0x0000000000000000');
  }, 30_000);

  it('boots both 3D and 2D scaffolded src/game.ts headlessly with strict: "throw" (0 diagnostics) and registers Mode A READY.manifestMeta keybinds', async () => {
    const root = makeTempDir('gerry-scaffold-modea-');
    const res3d = scaffoldProject({
      cwd: root,
      projectDir: 'app-3d',
      mode: '3d',
      noInstall: true,
      noGit: true,
      quiet: true,
    });
    const res2d = scaffoldProject({
      cwd: root,
      projectDir: 'app-2d',
      mode: '2d',
      noInstall: true,
      noGit: true,
      quiet: true,
    });

    const aliasMap: Record<string, string> = {
      '@gerry-engine/abi': resolve(REPO_ROOT, 'packages/abi/src/index.ts'),
      '@gerry-engine/audio': resolve(REPO_ROOT, 'packages/audio/src/index.ts'),
      '@gerry-engine/audio-host/host': resolve(REPO_ROOT, 'packages/audio-host/src/host.ts'),
      '@gerry-engine/audio-host/worklet-entry': resolve(REPO_ROOT, 'packages/audio-host/src/worklet-entry.ts'),
      '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
      '@gerry-engine/gameplay/headless': resolve(REPO_ROOT, 'packages/gameplay/src/headless.ts'),
      '@gerry-engine/gameplay/worker': resolve(REPO_ROOT, 'packages/gameplay/src/worker.ts'),
      '@gerry-engine/gameplay/scene': resolve(REPO_ROOT, 'packages/gameplay/src/scene.ts'),
      '@gerry-engine/gameplay/unstable': resolve(REPO_ROOT, 'packages/gameplay/src/unstable.ts'),
      '@gerry-engine/gameplay': resolve(REPO_ROOT, 'packages/gameplay/src/index.ts'),
      '@gerry-engine/platform-input': resolve(REPO_ROOT, 'packages/platform-input/src/index.ts'),
      '@gerry-engine/renderer-webgpu/look': resolve(REPO_ROOT, 'packages/renderer-webgpu/src/look.ts'),
      '@gerry-engine/renderer-webgpu': resolve(REPO_ROOT, 'packages/renderer-webgpu/src/index.ts'),
      '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
      '@gerry-engine/runtime/bootstrap': resolve(REPO_ROOT, 'packages/runtime/src/bootstrap.ts'),
      '@gerry-engine/runtime/inspector': resolve(REPO_ROOT, 'packages/runtime/src/inspector.ts'),
      '@gerry-engine/runtime/look': resolve(REPO_ROOT, 'packages/runtime/src/look.ts'),
      '@gerry-engine/runtime/bugreport': resolve(REPO_ROOT, 'packages/runtime/src/bugreport.ts'),
      '@gerry-engine/runtime/errors': resolve(REPO_ROOT, 'packages/runtime/src/errors.ts'),
      '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
      '@gerry-engine/ui-layer/loading-curtain': resolve(REPO_ROOT, 'packages/ui-layer/src/loading-curtain.ts'),
      '@gerry-engine/ui-layer/error-banner': resolve(REPO_ROOT, 'packages/ui-layer/src/error-banner.ts'),
      '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/src/index.ts'),
    };

    const loadScaffoldedGame = async (projectDir: string): Promise<GameDefinition> => {
      const server = await createServer({
        root: projectDir,
        configFile: false,
        logLevel: 'silent',
        resolve: { alias: aliasMap },
        server: { middlewareMode: true },
        optimizeDeps: { noDiscovery: true },
      });
      try {
        const mod = await server.ssrLoadModule('/src/game.ts');
        return mod.default as GameDefinition;
      } finally {
        await server.close();
      }
    };

    const [game3d, game2d] = await Promise.all([
      loadScaffoldedGame(res3d.targetDir),
      loadScaffoldedGame(res2d.targetDir),
    ]);

    // 1. Headless execution with strict: 'throw' produces 0 GE_E* diagnostics for BOTH 3D and 2D
    const s3d = await createHeadlessGame({
      game: game3d,
      rootDir: REPO_ROOT,
      dim: 3,
      strict: 'throw',
    });
    try {
      s3d.step(5);
      s3d.setInput({ actions: ['toss'] });
      s3d.step(2);
      expect(s3d.diagnostics).toEqual([]);
      expect(s3d.game.world.inspectLiveEntities().length).toBeGreaterThanOrEqual(1);
    } finally {
      await s3d.dispose();
    }

    const s2d = await createHeadlessGame({
      game: game2d,
      rootDir: REPO_ROOT,
      dim: 2,
      strict: 'throw',
    });
    try {
      expect(s2d.diagnostics).toEqual([]);
      expect(s2d.game.world.inspectLiveEntities()).toHaveLength(1);
      s2d.setInput({ actions: ['jump', 'right', 'spawn'] });
      s2d.step(5);
      expect(s2d.diagnostics).toEqual([]);
      expect(s2d.game.world.inspectLiveEntities()).toHaveLength(2);
    } finally {
      await s2d.dispose();
    }

    // 2. Mode A worker READY.manifestMeta keybind auto-registration for lazy main.ts (`game: () => import('./game')`)
    const meta3d = createGameplayHost(game3d).getManifestMeta?.();
    const meta2d = createGameplayHost(game2d).getManifestMeta?.();
    expect(meta3d?.actions).toEqual({ toss: { keys: ['KeyG'] } });
    expect(meta2d?.actions).toEqual({
      jump: { keys: ['Space', 'KeyW', 'ArrowUp'] },
      left: { keys: ['KeyA', 'ArrowLeft'] },
      right: { keys: ['KeyD', 'ArrowRight'] },
      spawn: { keys: ['KeyG'] },
    });

    vi.resetModules();
    let activeKeybinds = new KeybindRegistry();
    let activeMeta: unknown = undefined;
    let activeDim = 3;
    vi.doMock('@gerry-engine/runtime/bootstrap', () => ({
      parseEngineUrlFlags: () => ({
        forceModeB: false,
        quality: 'competitive-120hz',
        aiQuality: 'auto',
        seed: null,
        inspector: false,
        forceWebGL: false,
        forceSimd128: false,
        disablePostProcessing: false,
        disableHud: false,
        debug: null,
        navdebug: false,
        nav: false,
        debugDraw: false,
        debugMask: undefined,
      }),
      bootstrapEngine: async (opts: { onManifestMeta?: (m: unknown) => void }) => {
        if (activeMeta) opts.onManifestMeta?.(activeMeta);
        return {
          hostMode: 'worker-sab',
          backend: 'webgpu',
          inputTransport: {},
          uiOverlay: {},
          touchControls: {},
          nav: {},
          ai: {},
          probe: {},
          keybinds: activeKeybinds,
          game: { readUiState: () => new Float32Array(16) },
          gamepadPoller: { triggerDualRumble: async () => true },
          webHidDualSense: { setAdaptiveTriggers: async () => true },
          manifestMeta: activeMeta,
          dim: activeDim,
          sendGameCommand: () => {},
          callGameRpc: async () => undefined,
          dispose: async () => {},
        };
      },
    }));

    try {
      const { createGame } = await import('@gerry-engine/gameplay');
      const fakeDoc = {
        body: { appendChild: (el: unknown) => el },
        createElement: () => ({}),
      };
      const fakeCanvas = { ownerDocument: fakeDoc } as unknown as HTMLCanvasElement;

      // 3D Mode A boot with lazy loader and no opts.manifest
      activeKeybinds = new KeybindRegistry();
      activeMeta = meta3d;
      activeDim = 3;
      const diags3d: GerryDiagnostic[] = [];
      await createGame({
        canvas: fakeCanvas,
        dim: 3,
        game: async () => ({ default: game3d }),
        worker: () => ({}) as Worker,
        strict: 'throw',
        onDiagnostic: (d) => diags3d.push(d),
      });
      expect(diags3d).toEqual([]);
      expect(activeKeybinds.resolveCode('KeyG')).toBe(activeKeybinds.getActionId('toss'));
      expect(activeKeybinds.getActionId('toss')).toBeGreaterThanOrEqual(22);

      // 2D Mode A boot with lazy loader and no opts.manifest
      activeKeybinds = new KeybindRegistry();
      activeMeta = meta2d;
      activeDim = 2;
      const diags2d: GerryDiagnostic[] = [];
      await createGame({
        canvas: fakeCanvas,
        dim: 2,
        game: async () => ({ default: game2d }),
        worker: () => ({}) as Worker,
        strict: 'throw',
        onDiagnostic: (d) => diags2d.push(d),
      });
      expect(diags2d).toEqual([]);
      expect(activeKeybinds.resolveCode('Space')).toBe(activeKeybinds.getActionId('jump'));
      expect(activeKeybinds.resolveCode('KeyW')).toBe(activeKeybinds.getActionId('jump'));
      expect(activeKeybinds.resolveCode('ArrowUp')).toBe(activeKeybinds.getActionId('jump'));
      expect(activeKeybinds.resolveCode('KeyA')).toBe(activeKeybinds.getActionId('left'));
      expect(activeKeybinds.resolveCode('ArrowLeft')).toBe(activeKeybinds.getActionId('left'));
      expect(activeKeybinds.resolveCode('KeyD')).toBe(activeKeybinds.getActionId('right'));
      expect(activeKeybinds.resolveCode('ArrowRight')).toBe(activeKeybinds.getActionId('right'));
      expect(activeKeybinds.resolveCode('KeyG')).toBe(activeKeybinds.getActionId('spawn'));
    } finally {
      vi.doUnmock('@gerry-engine/runtime/bootstrap');
      vi.resetModules();
    }
  }, 30_000);
});
