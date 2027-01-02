#!/usr/bin/env node
/**
 * Unified Gerry Engine Contributor Preflight (`scripts/preflight.mjs`).
 *
 * Modes:
 *   --changed (default)  Inspects `git status --porcelain` + `git diff --name-only HEAD`
 *                        and schedules ONLY affected topological checks.
 *   --fast               Core fast checks (<15s target): typecheck, gen:schemas --check,
 *                        gen:agent-context --check, check:names, codegen-abi --check, unit-parallel Vitest.
 *   --full               Full PR matrix: Rust fmt/clippy/test, ABI, schemas, agent-context, names,
 *                        typecheck, build:packages, verify:packages, test:ts, cook:asset --self-test,
 *                        build, doctor --bundle, headless Foundry/Sector2D sim verify.
 *   --e2e                Playwright CI suite (`pnpm test:e2e:ci`).
 *
 * Options:
 *   --json               Canonical sorted CLI JSON envelope (`schemaVersion: 1`, POSIX paths,
 *                        zero timestamps/durations unless `--timing`, `hint`/`fix` on failure).
 *   --timing             Include durationMs fields in JSON output.
 *   --dry-run            Return the scheduled checks without executing commands.
 *   --files <a,b>        Override changed-file list (comma-separated POSIX paths).
 *   --root <dir>         Override repository root.
 *   --quiet, -q          Suppress human-readable progress output.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { buildCliJsonEnvelope, toPosixPath } from '../packages/cli/src/json-envelope.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

function printHelp() {
  console.log(`Gerry Engine Unified Contributor Preflight

Usage:
  pnpm preflight [--changed | --fast | --full | --e2e] [--json] [--timing] [--dry-run] [--files <a,b>] [--root <dir>]

Modes:
  --changed   (default) Run only checks topologically affected by git status/diff
  --fast      Run typecheck, gen-schemas --check, gen-agent-context --check, check:names, codegen-abi --check, unit-parallel Vitest
  --full      Run full PR matrix (Rust fmt/clippy/test, ABI, schemas, agent context, packages, cooker, build, doctor --bundle, headless sims)
  --e2e       Run Playwright CI suite (pnpm test:e2e:ci)

Options:
  --json      Emit canonical machine-readable JSON envelope (no timings unless --timing)
  --timing    Include wall-clock durationMs metrics
  --dry-run   Compute and print scheduled checks without executing them
  --files     Comma-separated changed file paths for --changed routing
  --root      Override repository root
  --quiet     Suppress informational logs
  -h, --help  Show this help message`);
}

function readOptionValue(argv, index, flagName, inlineValue) {
  const val = inlineValue !== undefined ? inlineValue : argv[index + 1];
  if (val === undefined || val === '' || val.startsWith('-')) {
    throw new Error(`Missing or invalid value for ${flagName}.`);
  }
  return { val, consumedNext: inlineValue === undefined };
}

export function parsePreflightArgs(argv) {
  const opts = {
    mode: null,
    json: false,
    timing: false,
    dryRun: false,
    quiet: false,
    help: false,
    root: DEFAULT_REPO_ROOT,
    files: null,
  };

  let i = argv[0] === '--' ? 1 : 0;
  const setMode = (next) => {
    if (opts.mode !== null && opts.mode !== next) {
      throw new Error(`Conflicting mode flags '--${opts.mode}' and '--${next}'.`);
    }
    opts.mode = next;
  };

  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--changed') setMode('changed');
    else if (raw === '--fast') setMode('fast');
    else if (raw === '--full') setMode('full');
    else if (raw === '--e2e') setMode('e2e');
    else if (raw === '--json') opts.json = true;
    else if (raw === '--timing') opts.timing = true;
    else if (raw === '--dry-run') opts.dryRun = true;
    else if (raw === '--quiet' || raw === '-q') opts.quiet = true;
    else {
      const eqIdx = raw.indexOf('=');
      const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
      const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
      if (flag === '--root') {
        const { val, consumedNext } = readOptionValue(argv, i, flag, inlineVal);
        opts.root = resolve(val);
        if (consumedNext) i++;
      } else if (flag === '--files') {
        const { val, consumedNext } = readOptionValue(argv, i, flag, inlineVal);
        opts.files = val
          .split(',')
          .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
          .filter(Boolean);
        if (consumedNext) i++;
      } else {
        throw new Error(`Unknown flag '${raw}' for 'preflight'.`);
      }
    }
  }

  if (opts.mode === null) {
    opts.mode = 'changed';
  }
  return opts;
}

export function parseGitPorcelainPaths(stdout) {
  const paths = new Set();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let body = rawLine.slice(3).trim();
    const arrowIdx = body.indexOf(' -> ');
    if (arrowIdx !== -1) {
      body = body.slice(arrowIdx + 4).trim();
    }
    if (body.startsWith('"') && body.endsWith('"')) {
      body = body.slice(1, -1);
    }
    const posix = body.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (posix) paths.add(posix);
  }
  return [...paths].sort();
}

export function detectChangedFiles(repoRoot, execFn = spawnSync) {
  const out = new Set();
  const statusProc = execFn('git', ['status', '--porcelain=v1', '-uall'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
  });
  if (statusProc.status === 0) {
    for (const p of parseGitPorcelainPaths(statusProc.stdout)) {
      out.add(p);
    }
  }

  const diffProc = execFn('git', ['diff', '--name-only', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
  });
  if (diffProc.status === 0) {
    for (const line of String(diffProc.stdout ?? '').split(/\r?\n/)) {
      const p = line.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (p) out.add(p);
    }
  }

  return [...out].sort();
}

function makeStepCatalog(repoRoot) {
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

  const nodeExec = (scriptRel, args = []) => ({
    cmd: process.execPath,
    args: [resolve(repoRoot, scriptRel), ...args],
    shell: false,
  });

  const pnpmExec = (args) => ({
    cmd: pnpmCmd,
    args,
    shell: process.platform === 'win32',
  });

  const vitestExec = (args) => pnpmExec(['exec', 'vitest', 'run', ...args]);

  return {
    'codegen-abi-check': {
      id: 'codegen-abi-check',
      label: 'ABI codegen parity check',
      exec: { cmd: 'cargo', args: ['run', '--locked', '-p', 'xtask', '--', 'codegen-abi', '--check'], shell: false },
      displayCmd: 'cargo run --locked -p xtask -- codegen-abi --check',
      fix: 'cargo run -p xtask -- codegen-abi',
      order: 10,
    },
    'fmt-rust-check': {
      id: 'fmt-rust-check',
      label: 'Rust formatting check',
      exec: { cmd: 'cargo', args: ['fmt', '--all', '--', '--check'], shell: false },
      displayCmd: 'cargo fmt --all -- --check',
      fix: 'cargo fmt --all',
      order: 12,
    },
    'lint-rust': {
      id: 'lint-rust',
      label: 'Rust Clippy workspace check',
      exec: { cmd: 'cargo', args: ['clippy', '--locked', '--workspace', '--all-targets', '--', '-D', 'warnings'], shell: false },
      displayCmd: 'cargo clippy --locked --workspace --all-targets -- -D warnings',
      fix: 'cargo clippy --workspace --all-targets',
      order: 14,
    },
    'test-rust': {
      id: 'test-rust',
      label: 'Rust workspace tests',
      exec: { cmd: 'cargo', args: ['test', '--locked', '--workspace'], shell: false },
      displayCmd: 'cargo test --locked --workspace',
      fix: 'cargo test --locked --workspace',
      order: 16,
    },
    'test-rust-dim2': {
      id: 'test-rust-dim2',
      label: 'Rust gerry-sim dim2 tests',
      exec: { cmd: 'cargo', args: ['test', '--locked', '-p', 'gerry-sim', '--no-default-features', '--features', 'dim2'], shell: false },
      displayCmd: 'cargo test --locked -p gerry-sim --no-default-features --features dim2',
      fix: 'cargo test --locked -p gerry-sim --no-default-features --features dim2',
      order: 17,
    },
    'test-rust-deterministic': {
      id: 'test-rust-deterministic',
      label: 'Rust gerry-sim deterministic tests',
      exec: { cmd: 'cargo', args: ['test', '--locked', '-p', 'gerry-sim', '--features', 'deterministic'], shell: false },
      displayCmd: 'cargo test --locked -p gerry-sim --features deterministic',
      fix: 'cargo test --locked -p gerry-sim --features deterministic',
      order: 18,
    },
    'gen-schemas-check': {
      id: 'gen-schemas-check',
      label: 'JSON Schema parity check',
      exec: nodeExec('scripts/gen-schemas.mjs', ['--check']),
      displayCmd: 'node scripts/gen-schemas.mjs --check',
      fix: 'node scripts/gen-schemas.mjs --write',
      order: 20,
    },
    'gen-agent-context-check': {
      id: 'gen-agent-context-check',
      label: 'Agent context & line budget check',
      exec: nodeExec('scripts/gen-agent-context.mjs', ['--check']),
      displayCmd: 'node scripts/gen-agent-context.mjs --check',
      fix: 'node scripts/gen-agent-context.mjs --write',
      order: 22,
    },
    'check-names': {
      id: 'check-names',
      label: 'Canonical naming guard',
      exec: nodeExec('scripts/rename-codemod.mjs', ['--check']),
      displayCmd: 'node scripts/rename-codemod.mjs --check',
      fix: 'node scripts/rename-codemod.mjs --apply',
      order: 24,
    },
    'configure-repo-check': {
      id: 'configure-repo-check',
      label: 'Placeholder cleanliness check',
      exec: nodeExec('scripts/configure-repo.mjs', ['--check']),
      displayCmd: 'node scripts/configure-repo.mjs --check',
      fix: 'node scripts/configure-repo.mjs --check',
      order: 26,
    },
    'cooker-parity': {
      id: 'cooker-parity',
      label: 'CLI cooker SHA-256 parity check',
      exec: nodeExec('scripts/verify-packages.mjs', ['--packages', 'cli', '--allow-missing-notices', '--allow-missing-dist']),
      displayCmd: 'node scripts/verify-packages.mjs --packages cli --allow-missing-notices --allow-missing-dist',
      fix: 'node scripts/build-packages.mjs --sync-cooker-only',
      order: 28,
    },
    typecheck: {
      id: 'typecheck',
      label: 'TypeScript project typecheck',
      exec: pnpmExec(['typecheck']),
      displayCmd: 'pnpm typecheck',
      fix: 'pnpm typecheck',
      order: 30,
    },
    'build-packages': {
      id: 'build-packages',
      label: 'Build publishable ESM packages',
      exec: nodeExec('scripts/build-packages.mjs', ['--copy-notices']),
      displayCmd: 'node scripts/build-packages.mjs --copy-notices',
      fix: 'node scripts/build-packages.mjs --copy-notices',
      order: 40,
    },
    'verify-packages': {
      id: 'verify-packages',
      label: 'Verify npm package metadata & dist/',
      exec: nodeExec('scripts/verify-packages.mjs', ['--allow-missing-notices', '--allow-missing-dist']),
      displayCmd: 'node scripts/verify-packages.mjs --allow-missing-notices --allow-missing-dist',
      fix: 'node scripts/build-packages.mjs --copy-notices',
      order: 42,
    },
    'verify-packages-strict': {
      id: 'verify-packages-strict',
      label: 'Verify npm package metadata, notices & dist/',
      exec: nodeExec('scripts/verify-packages.mjs'),
      displayCmd: 'node scripts/verify-packages.mjs',
      fix: 'node scripts/build-packages.mjs --copy-notices',
      order: 43,
    },
    'plugin-check': {
      id: 'plugin-check',
      label: 'Plugin bundle, assets & static check',
      exec: nodeExec('scripts/build-plugin.mjs', ['--check', '--json']),
      displayCmd: 'node scripts/build-plugin.mjs --check --json',
      fix: 'node scripts/build-plugin.mjs',
      order: 44,
    },
    'cook-asset-self-test': {
      id: 'cook-asset-self-test',
      label: 'Asset cooker self-test',
      exec: nodeExec('tools/asset-cooker/cli.mjs', ['--self-test']),
      displayCmd: 'node tools/asset-cooker/cli.mjs --self-test',
      fix: 'node tools/asset-cooker/cli.mjs --self-test',
      order: 45,
    },
    'vitest-unit-parallel': {
      id: 'vitest-unit-parallel',
      label: 'Vitest unit-parallel project',
      exec: vitestExec(['--project=unit-parallel']),
      displayCmd: 'pnpm exec vitest run --project=unit-parallel',
      fix: 'pnpm exec vitest run --project=unit-parallel',
      order: 50,
    },
    'test-ts': {
      id: 'test-ts',
      label: 'Full Vitest suite',
      exec: vitestExec([]),
      displayCmd: 'pnpm test:ts',
      fix: 'pnpm test:ts',
      order: 52,
    },
    'vitest-scripts': {
      id: 'vitest-scripts',
      label: 'Scripts Vitest suites',
      exec: vitestExec(['scripts/tests']),
      displayCmd: 'pnpm exec vitest run scripts/tests',
      fix: 'pnpm exec vitest run scripts/tests',
      order: 54,
    },
    'vitest-tools': {
      id: 'vitest-tools',
      label: 'Asset cooker tools Vitest suites',
      exec: vitestExec(['tools/tests']),
      displayCmd: 'pnpm exec vitest run tools/tests',
      fix: 'pnpm exec vitest run tools/tests',
      order: 55,
    },
    'vitest-headless-showcases': {
      id: 'vitest-headless-showcases',
      label: 'Headless Foundry 3D & Sector 2D 300-tick sim verification',
      exec: vitestExec(['packages/gameplay/tests/v050-headless-replay-oracle.test.ts']),
      displayCmd: 'pnpm exec vitest run packages/gameplay/tests/v050-headless-replay-oracle.test.ts',
      fix: 'pnpm exec vitest run packages/gameplay/tests/v050-headless-replay-oracle.test.ts',
      order: 70,
    },
    build: {
      id: 'build',
      label: 'Production Vite build (sandbox & bench-harness)',
      exec: pnpmExec(['build']),
      displayCmd: 'pnpm build',
      fix: 'pnpm build',
      order: 60,
    },
    'doctor-bundle': {
      id: 'doctor-bundle',
      label: 'Mode A sandbox bundle doctor',
      exec: nodeExec('packages/cli/bin/gerry.mjs', ['doctor', '--bundle', 'apps/sandbox/dist', '--json']),
      displayCmd: 'node packages/cli/bin/gerry.mjs doctor --bundle apps/sandbox/dist --json',
      fix: 'node packages/cli/bin/gerry.mjs doctor --bundle apps/sandbox/dist',
      order: 65,
    },
    'e2e-ci': {
      id: 'e2e-ci',
      label: 'Playwright CI software suite',
      exec: pnpmExec(['test:e2e:ci']),
      displayCmd: 'pnpm test:e2e:ci',
      fix: 'pnpm test:e2e:ci',
      order: 80,
    },
    makeVitestPkg(pkgName) {
      return {
        id: `vitest-pkg-${pkgName}`,
        label: `Package Vitest (${pkgName})`,
        exec: vitestExec([`packages/${pkgName}/tests`]),
        displayCmd: `pnpm exec vitest run packages/${pkgName}/tests`,
        fix: `pnpm exec vitest run packages/${pkgName}/tests`,
        order: 56,
      };
    },
    makeInspectScene(sceneRel) {
      const slug = sceneRel.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
      return {
        id: `inspect-${slug}`,
        label: `Inspect scene (${sceneRel})`,
        exec: nodeExec('packages/cli/bin/gerry.mjs', ['inspect', sceneRel, '--root', '.', '--json']),
        displayCmd: `node packages/cli/bin/gerry.mjs inspect ${sceneRel} --root . --json`,
        fix: `node packages/cli/bin/gerry.mjs inspect ${sceneRel} --root .`,
        order: 58,
      };
    },
  };
}

export function scheduleChecksForFiles(changedFiles, repoRoot = DEFAULT_REPO_ROOT) {
  const catalog = makeStepCatalog(repoRoot);
  const scheduled = new Map();
  const add = (idOrDef) => {
    const def = typeof idOrDef === 'string' ? catalog[idOrDef] : idOrDef;
    if (def && !scheduled.has(def.id)) {
      scheduled.set(def.id, def);
    }
  };

  if (!changedFiles || changedFiles.length === 0) {
    return [];
  }

  let anyTextChange = false;
  for (const rawFile of changedFiles) {
    const f = String(rawFile).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!f) continue;
    anyTextChange = true;

    if (f.startsWith('crates/gerry-abi/')) {
      add('codegen-abi-check');
      add('fmt-rust-check');
      add('lint-rust');
      add('test-rust');
      add('typecheck');
      add('gen-schemas-check');
    } else if (f.startsWith('crates/gerry-sim/')) {
      add('fmt-rust-check');
      add('lint-rust');
      add('test-rust');
      add('test-rust-dim2');
      add('test-rust-deterministic');
    } else if (f.startsWith('crates/') || f === 'Cargo.toml' || f === 'Cargo.lock') {
      add('fmt-rust-check');
      add('lint-rust');
      add('test-rust');
    }

    if (
      f.startsWith('tools/asset-cooker/') ||
      f === 'assets/collision-materials.json' ||
      f === 'packages/renderer-webgpu/src/asset-cooker-core.ts'
    ) {
      add('cooker-parity');
      add('cook-asset-self-test');
      add('plugin-check');
      add('vitest-tools');
      if (existsSync(resolve(repoRoot, 'packages/cli/tests'))) {
        add(catalog.makeVitestPkg('cli'));
      }
    }

    if (
      f === 'packages/gameplay/src/types.ts' ||
      f === 'packages/gameplay/src/replay.ts' ||
      f === 'packages/renderer-webgpu/src/look.ts' ||
      f === 'packages/renderer-webgpu/src/vat-asset.ts' ||
      f === 'packages/cli/src/index.d.mts' ||
      f.startsWith('packages/cli/schemas/') ||
      f === 'scripts/gen-schemas.mjs'
    ) {
      add('gen-schemas-check');
    }

    if (
      f === 'AGENTS.md' ||
      f === 'llms.txt' ||
      f === 'packages/gameplay/llms.txt' ||
      f === 'packages/cli/llms.txt' ||
      f.startsWith('docs/agent/') ||
      f.startsWith('packages/gameplay/src/') ||
      f.startsWith('packages/cli/src/') ||
      f === 'scripts/gen-agent-context.mjs'
    ) {
      add('gen-agent-context-check');
    }

    const pkgMatch = /^packages\/([^/]+)\/(.+)$/.exec(f);
    if (pkgMatch) {
      const pkgName = pkgMatch[1];
      const inner = pkgMatch[2];
      if (inner.endsWith('.ts') || inner.endsWith('.mts') || inner.endsWith('.d.ts') || inner.endsWith('.d.mts') || inner === 'tsconfig.json') {
        add('typecheck');
      }
      if (inner === 'package.json') {
        add('verify-packages');
      }
      if (existsSync(resolve(repoRoot, `packages/${pkgName}/tests`))) {
        add(catalog.makeVitestPkg(pkgName));
      }
      if (pkgName === 'cli' && inner.startsWith('src/')) {
        add('typecheck');
      }
      if (pkgName === 'mcp' || pkgName === 'cli') {
        add('plugin-check');
      }
    }

    if (f.startsWith('apps/') || f === 'tsconfig.json' || f === 'tsconfig.base.json' || f === 'tsconfig.test.json' || f === 'vitest.config.ts') {
      if (f.endsWith('.ts') || f.endsWith('.tsx') || f.endsWith('.json') || f.endsWith('.mts')) {
        add('typecheck');
      }
      if (f.startsWith('apps/sandbox/src/showcase/')) {
        add('vitest-headless-showcases');
      }
    }

    if (
      (f.startsWith('assets/') || f.startsWith('apps/sandbox/public/assets/')) &&
      (f.endsWith('.gscene.json') || f.endsWith('.gscnb')) &&
      existsSync(resolve(repoRoot, f))
    ) {
      add(catalog.makeInspectScene(f));
    }

    if (f.startsWith('tools/tests/')) {
      add('vitest-tools');
    }

    if (f.startsWith('plugins/gerry-engine/')) {
      add('plugin-check');
      add('vitest-scripts');
      add('configure-repo-check');
    }

    if (f.startsWith('scripts/') || f === 'README.md' || f === 'CONTRIBUTING.md' || f === 'package.json') {
      add('vitest-scripts');
      add('configure-repo-check');
      if (f === 'scripts/build-plugin.mjs') {
        add('plugin-check');
      }
      if (f === 'package.json' || f.startsWith('scripts/verify-') || f.startsWith('scripts/build-')) {
        add('verify-packages');
      }
    }
  }

  if (anyTextChange) {
    add('check-names');
  }
  if (scheduled.has('verify-packages') && scheduled.has('typecheck')) {
    add('build-packages');
  }

  return [...scheduled.values()].sort((a, b) =>
    a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id),
  );
}

export function buildPreflightPlan({ mode = 'changed', changedFiles = [], repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const catalog = makeStepCatalog(repoRoot);
  if (mode === 'changed') {
    return scheduleChecksForFiles(changedFiles, repoRoot);
  }
  if (mode === 'fast') {
    return [
      catalog['codegen-abi-check'],
      catalog['gen-schemas-check'],
      catalog['gen-agent-context-check'],
      catalog['check-names'],
      catalog.typecheck,
      catalog['vitest-unit-parallel'],
    ];
  }
  if (mode === 'full') {
    return [
      catalog['fmt-rust-check'],
      catalog['lint-rust'],
      catalog['test-rust'],
      catalog['codegen-abi-check'],
      catalog['gen-schemas-check'],
      catalog['gen-agent-context-check'],
      catalog['check-names'],
      catalog['configure-repo-check'],
      catalog.typecheck,
      catalog['build-packages'],
      catalog['verify-packages-strict'],
      catalog['plugin-check'],
      catalog['test-ts'],
      catalog['cook-asset-self-test'],
      catalog.build,
      catalog['doctor-bundle'],
      catalog['vitest-headless-showcases'],
    ];
  }
  if (mode === 'e2e') {
    return [catalog['e2e-ci']];
  }
  throw new Error(`Unsupported preflight mode '${mode}'.`);
}

function defaultSpawnStep(step, repoRoot) {
  const res = spawnSync(step.exec.cmd, step.exec.args, {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: Boolean(step.exec.shell),
  });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
  const tail = combined.split(/\r?\n/).filter(Boolean).slice(-6).join(' | ');
  return {
    ok: res.status === 0 && !res.error,
    exitCode: typeof res.status === 'number' ? res.status : 1,
    outputTail: res.error ? res.error.message : tail,
  };
}

export function runPreflight(options = {}, deps = {}) {
  const startedAt = performance.now();
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const mode = options.mode ?? 'changed';
  const timing = Boolean(options.timing);
  const dryRun = Boolean(options.dryRun);
  const execStep = deps.execStep ?? ((step) => defaultSpawnStep(step, repoRoot));

  const changedFiles =
    mode === 'changed'
      ? (options.files ?? detectChangedFiles(repoRoot, deps.gitSpawnSync ?? spawnSync))
          .map((f) => toPosixPath(f, repoRoot))
          .sort()
      : [];

  const plan = buildPreflightPlan({ mode, changedFiles, repoRoot });
  const stepResults = [];
  const diagnostics = [];

  for (const step of plan) {
    if (dryRun) {
      stepResults.push({
        cmd: step.displayCmd,
        fix: step.fix,
        id: step.id,
        ok: true,
        status: 'scheduled',
      });
      continue;
    }

    const t0 = performance.now();
    const res = execStep(step, repoRoot);
    const stepDurationMs = Number((performance.now() - t0).toFixed(3));
    const entry = {
      cmd: step.displayCmd,
      fix: step.fix,
      id: step.id,
      ok: Boolean(res.ok),
      status: res.ok ? 'pass' : 'fail',
      ...(timing ? { durationMs: stepDurationMs } : {}),
    };
    stepResults.push(entry);

    if (!res.ok) {
      const code = `GE_PREFLIGHT_${step.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
      const detail = res.outputTail ? `: ${res.outputTail}` : '';
      diagnostics.push({
        code,
        severity: 'error',
        path: step.id,
        message: `Preflight step '${step.id}' (${step.displayCmd}) failed (exit ${res.exitCode ?? 1})${detail}`,
        hint: step.fix,
        data: { cmd: step.displayCmd, fix: step.fix },
      });
    }
  }

  const passedCount = stepResults.filter((s) => s.status === 'pass').length;
  const failedCount = stepResults.filter((s) => s.status === 'fail').length;
  const ok = failedCount === 0;

  const summary = {
    mode,
    dryRun,
    ...(mode === 'changed' ? { changedFiles } : {}),
    scheduledChecks: plan.map((s) => s.id),
    passedCount,
    failedCount,
    steps: stepResults,
  };

  return buildCliJsonEnvelope({
    command: 'preflight',
    ok,
    summary,
    diagnostics,
    timing,
    durationMs: performance.now() - startedAt,
    baseDir: repoRoot,
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  let parsed;
  try {
    parsed = parsePreflightArgs(process.argv.slice(2));
  } catch (err) {
    if (process.argv.includes('--json')) {
      const env = buildCliJsonEnvelope({
        command: 'preflight',
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_PREFLIGHT_ARGS',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
            hint: 'node scripts/preflight.mjs --help',
          },
        ],
      });
      console.log(JSON.stringify(env, null, 2));
    } else {
      console.error(`[preflight] ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(1);
  }

  if (parsed.help) {
    printHelp();
    process.exit(0);
  }

  const envelope = runPreflight({
    repoRoot: parsed.root,
    mode: parsed.mode,
    timing: parsed.timing,
    dryRun: parsed.dryRun,
    files: parsed.files,
  });

  if (parsed.json) {
    console.log(JSON.stringify(envelope, null, 2));
  } else if (!parsed.quiet) {
    console.log(
      `[preflight] mode=${envelope.summary.mode} ok=${envelope.ok} passed=${envelope.summary.passedCount} failed=${envelope.summary.failedCount}`,
    );
    for (const s of envelope.summary.steps) {
      console.log(`  [${s.status.toUpperCase()}] ${s.id}: ${s.cmd}`);
      if (!s.ok) console.log(`    fix: ${s.fix}`);
    }
  }
  process.exit(envelope.ok ? 0 : 1);
}
