#!/usr/bin/env node
/**
 * Zero-dependency offline project scaffolder for Gerry Engine SDK bundles.
 *
 * Scaffolds a standalone 3D or 2D Gerry Engine project from the bundled `template/`,
 * rewrites package overrides to use the bundled local `.tgz` tarballs in `npm/` and `vendor/`,
 * installs offline via `pnpm` or `npm`, and seeds the verified Wasm cache from `wasm/`.
 *
 * Usage:
 *   node create-game.mjs [project-dir] [--mode 3d|2d] [--pm pnpm|npm] [--no-install] [--no-git] [--online-toolchain] [--with-playwright] [--relative] [--force] [--quiet] [--json]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const SDK_ROOT = dirname(__filename);

const SUPPORTED_MODES = new Set(['3d', '2d']);
const SUPPORTED_PMS = new Set(['pnpm', 'npm']);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ico',
  '.wasm',
  '.ktx2',
  '.glb',
  '.gscnb',
  '.gcol',
  '.gab',
  '.woff2',
  '.gz',
  '.zip',
  '.tgz',
]);

function printHelp() {
  console.log(`Gerry Engine SDK — Offline Project Scaffolder

Usage:
  node create-game.mjs [project-dir] [options]

Options:
  --mode <3d|2d>        Simulation mode: 3d (default) or 2d
  --pm <pnpm|npm>       Package manager: pnpm (auto-detected default) or npm
  --no-install          Skip offline package installation (still configures tarballs + Wasm cache)
  --no-git              Skip 'git init'
  --online-toolchain    Resolve Vite/TypeScript build toolchain from registry instead of vendor/toolchain
  --with-playwright     Keep @playwright/test in devDependencies (requires online registry or cache)
  --relative            Use relative file: paths to SDK tarballs when on the same root/drive
  --force               Allow scaffolding into an existing non-empty directory
  --yes, -y             Non-interactive mode (accept defaults)
  --quiet, -q           Suppress informational output
  --json                Emit machine-readable JSON summary
  -h, --help            Show this help message`);
}

function runCmd(cmd, args, options = {}) {
  if (process.platform === 'win32') {
    const exe = cmd === 'pnpm' ? 'pnpm.cmd' : cmd === 'npm' ? 'npm.cmd' : cmd;
    return spawnSync('cmd.exe', ['/d', '/s', '/c', exe, ...args], {
      ...options,
      shell: false,
    });
  }
  return spawnSync(cmd, args, {
    ...options,
    shell: false,
  });
}

function hasCommand(cmd) {
  const probe = runCmd(cmd, ['--version'], { encoding: 'utf8', stdio: 'pipe' });
  return probe.status === 0;
}

export function detectDefaultPm(env = process.env) {
  const ua = env.npm_config_user_agent ?? '';
  if (ua.startsWith('npm/')) return 'npm';
  if (ua.startsWith('pnpm/')) return 'pnpm';
  if (hasCommand('pnpm')) return 'pnpm';
  if (hasCommand('npm')) return 'npm';
  return 'pnpm';
}

export function sanitizePackageName(rawName) {
  const lowered = String(rawName ?? '').trim().toLowerCase();
  let normalized = '';
  let lastWasHyphen = false;
  for (let i = 0; i < lowered.length; i++) {
    const ch = lowered[i];
    const code = ch.charCodeAt(0);
    const isAllowed =
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      ch === '.' ||
      ch === '_' ||
      ch === '-';
    if (isAllowed) {
      normalized += ch;
      lastWasHyphen = false;
    } else if (!lastWasHyphen) {
      normalized += '-';
      lastWasHyphen = true;
    }
  }
  let start = 0;
  let end = normalized.length;
  while (
    start < end &&
    (normalized[start] === '.' || normalized[start] === '_' || normalized[start] === '-')
  ) {
    start++;
  }
  while (
    end > start &&
    (normalized[end - 1] === '.' || normalized[end - 1] === '_' || normalized[end - 1] === '-')
  ) {
    end--;
  }
  return normalized.slice(start, end) || 'my-gerry-game';
}

function pmCommands(pm) {
  if (pm === 'npm') {
    return { install: ['install', '--offline', '--no-audit', '--no-fund'], run: 'npm run', exec: 'npx' };
  }
  return { install: ['install', '--offline'], run: 'pnpm', exec: 'pnpm exec' };
}

function readOptVal(argv, i, flag, inlineVal) {
  const val = inlineVal !== undefined ? inlineVal : argv[i + 1];
  if (val === undefined || val === '' || val.startsWith('-')) {
    throw new Error(`Missing or invalid value for ${flag}`);
  }
  return { val, consumedNext: inlineVal === undefined };
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    projectDir: '',
    mode: '3d',
    pm: '',
    noInstall: false,
    noGit: false,
    onlineToolchain: false,
    withPlaywright: false,
    relativePaths: false,
    force: false,
    yes: false,
    quiet: false,
    json: false,
    help: false,
  };

  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--no-install') opts.noInstall = true;
    else if (raw === '--no-git') opts.noGit = true;
    else if (raw === '--online-toolchain') opts.onlineToolchain = true;
    else if (raw === '--with-playwright') opts.withPlaywright = true;
    else if (raw === '--relative') opts.relativePaths = true;
    else if (raw === '--force') opts.force = true;
    else if (raw === '--yes' || raw === '-y') opts.yes = true;
    else if (raw === '--quiet' || raw === '-q') opts.quiet = true;
    else if (raw === '--json') opts.json = true;
    else {
      const eqIdx = raw.indexOf('=');
      const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
      const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
      if (flag === '--mode') {
        const r = readOptVal(argv, i, flag, inlineVal);
        if (!SUPPORTED_MODES.has(r.val)) {
          throw new Error(`Unsupported --mode '${r.val}'. Expected '3d' or '2d'.`);
        }
        opts.mode = r.val;
        if (r.consumedNext) i++;
      } else if (flag === '--pm') {
        const r = readOptVal(argv, i, flag, inlineVal);
        if (!SUPPORTED_PMS.has(r.val)) {
          throw new Error(`Unsupported --pm '${r.val}'. Expected 'pnpm' or 'npm'.`);
        }
        opts.pm = r.val;
        if (r.consumedNext) i++;
      } else if (raw.startsWith('-')) {
        throw new Error(`Unknown flag '${raw}'.`);
      } else if (!opts.projectDir) {
        opts.projectDir = raw;
      } else {
        throw new Error(`Unexpected extra argument '${raw}'.`);
      }
    }
  }

  if (!opts.pm) {
    opts.pm = detectDefaultPm(env);
  }
  if (!opts.projectDir && !opts.help) {
    opts.projectDir = 'my-gerry-game';
  }
  return opts;
}

function selectManifestFilesForMode(files, mode = '3d') {
  const list = Array.isArray(files) ? files : [];
  if (mode === '2d') {
    const has2d = list.some(
      (f) => f && (f.role === 'sim-2d-simd128' || f.role === 'sim-2d-relaxed'),
    );
    if (has2d) {
      return list.filter((f) => f && f.role !== 'sim-simd128' && f.role !== 'sim-relaxed');
    }
    return list;
  }
  const has3d = list.some((f) => f && (f.role === 'sim-simd128' || f.role === 'sim-relaxed'));
  if (has3d) {
    return list.filter((f) => f && f.role !== 'sim-2d-simd128' && f.role !== 'sim-2d-relaxed');
  }
  return list;
}

function buildLockJsonFromManifest(manifest, mode = '3d') {
  const selectedFiles = selectManifestFilesForMode(manifest.files ?? [], mode);
  return {
    schemaVersion: 1,
    engine: manifest.engine,
    tag: manifest.tag ?? `v${manifest.engine}`,
    repo: manifest.repo ?? 'ClaudTheToad/gerry-engine',
    signerWorkflow:
      manifest.signerWorkflow ?? 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
    abiVersion: manifest.abiVersion ?? '0x00030000',
    dspAbiVersion: manifest.dspAbiVersion ?? manifest.abiVersion ?? '0x00030000',
    mode,
    attestationBundle: manifest.attestationBundle ?? 'attestation.sigstore.json',
    files: selectedFiles.map((f) => ({
      role: f.role,
      name: f.name,
      sha256: f.sha256 ?? null,
      bytes: Number(f.bytes ?? 0),
      ...(f.optional === true ? { optional: true } : {}),
    })),
  };
}

function renderStarterGame2d() {
  return `// src/game.ts: runs on the sim thread (Worker in Mode A). No DOM access here.
// Mode: 2d (orthographic XY plane at z = 0, paired with gerry_sim_2d_*.wasm; dim: 2)
// Optional cooked scenes (.gscene.json or binary .gscnb): await g.scene.load('/scenes/level.gscnb');
import { NONE_ENTITY, defineGame, shapes, type Entity } from '@gerry-engine/gameplay';

export default defineGame(
  {
    world: {
      dim: 2,
      seed: 1,
      gravity: [0, -9.81, 0],
      builtinPlayer: false,
    },
    actions: {
      jump: { keys: ['Space', 'KeyW', 'ArrowUp'] },
      left: { keys: ['KeyA', 'ArrowLeft'] },
      right: { keys: ['KeyD', 'ArrowRight'] },
      spawn: { keys: ['KeyG'] },
    },
    shapes: {
      player: shapes.box(0.4, 0.6, 0.4, {
        material: { materialPreset: 'painted-steel', specularAa: true },
      }),
      crate: shapes.box(0.45, 0.45, 0.45, {
        material: { materialPreset: 'concrete', specularAa: true },
      }),
    },
  },
  (g) => {
    // 2D ground and elevated platforms aligned on the XY plane (z = 0)
    g.world.addStaticBox({ x: 0, y: -1, z: 0, hx: 16, hy: 1, hz: 1 });
    g.world.addStaticBox({ x: -5, y: 2, z: 0, hx: 2.5, hy: 0.35, hz: 1 });
    g.world.addStaticBox({ x: 5, y: 4, z: 0, hx: 2.5, hy: 0.35, hz: 1 });

    let player: Entity = NONE_ENTITY;

    g.behavior('init', {
      start() {
        g.scene.applyLookPreset('studio-clean');
        // Position the camera facing the 2D XY playfield from +Z (orthographic-style framing)
        g.camera.useBuiltinFps(false);
        g.camera.set(0, 3, 18, 0, 0, 0, 1);

        player = g.world.spawnBody({
          shape: g.shapes.player,
          x: 0,
          y: 1.5,
          z: 0,
        });
      },
    });

    g.behavior('platformer2d', {
      fixedUpdate() {
        if (player === NONE_ENTITY) return;
        const move =
          (g.input.down(g.actions.right) ? 1 : 0) - (g.input.down(g.actions.left) ? 1 : 0);
        if (move !== 0) {
          g.world.applyImpulse(player, move * 0.45, 0, 0);
        }
        if (g.input.pressed(g.actions.jump)) {
          g.world.applyImpulse(player, 0, 6.5, 0);
          g.audio.play2d(g.audio.builtin.ping);
        }
        if (g.input.pressed(g.actions.spawn)) {
          g.world.spawnBody({
            shape: g.shapes.crate,
            x: 0,
            y: 7,
            z: 0,
            vx: move * 4,
            vy: 1,
            vz: 0,
          });
          g.audio.play2d(g.audio.builtin.ricochet);
        }
      },
    });
  },
);
`;
}

function applyTemplatePlaceholders(content, vars) {
  let out = content;
  for (const [key, value] of Object.entries(vars)) {
    const token = `{{${key}}}`;
    if (out.includes(token)) {
      out = out.split(token).join(String(value));
    }
  }
  return out;
}

function walkTemplateFiles(dir, rootDir = dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkTemplateFiles(absPath, rootDir, acc);
    } else if (entry.isFile()) {
      acc.push({
        absPath,
        relPath: relative(rootDir, absPath).replace(/\\/g, '/'),
      });
    }
  }
  return acc.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function mapTemplateRelPath(relPath) {
  const parts = relPath.split('/');
  const last = parts[parts.length - 1];
  if (last === '_gitignore') parts[parts.length - 1] = '.gitignore';
  else if (last === '_npmrc') parts[parts.length - 1] = '.npmrc';
  return parts.join('/');
}

function toFileSpecifier(sdkRoot, projectDir, relTarballPath, preferRelative = false) {
  const absTarball = resolve(sdkRoot, relTarballPath);
  if (preferRelative) {
    const rel = relative(projectDir, absTarball).replace(/\\/g, '/');
    if (rel && !/^[A-Za-z]:/.test(rel)) {
      const normalized = rel.startsWith('.') ? rel : `./${rel}`;
      return `file:${normalized}`;
    }
  }
  return `file:${absTarball.replace(/\\/g, '/')}`;
}

export function loadSdkPackageMap(sdkRoot, projectDir, options = {}) {
  const bundleManifestPath = resolve(sdkRoot, 'bundle-manifest.json');
  if (!existsSync(bundleManifestPath)) {
    throw new Error(`Missing bundle-manifest.json at '${bundleManifestPath}'.`);
  }
  const bundleManifest = JSON.parse(readFileSync(bundleManifestPath, 'utf8'));
  const map = new Map();
  const preferRelative = Boolean(options.relativePaths);

  for (const item of bundleManifest.npmPackages ?? []) {
    if (item?.name && item?.path) {
      map.set(item.name, {
        version: item.version,
        spec: toFileSpecifier(sdkRoot, projectDir, item.path, preferRelative),
        tier: 'npm',
      });
    }
  }

  for (const item of bundleManifest.vendorRuntime ?? []) {
    if (item?.name && item?.path) {
      map.set(item.name, {
        version: item.version,
        spec: toFileSpecifier(sdkRoot, projectDir, item.path, preferRelative),
        tier: 'runtime',
      });
    }
  }

  if (!options.onlineToolchain) {
    for (const item of bundleManifest.vendorToolchain ?? []) {
      if (item?.name && item?.path) {
        if (item.name === 'meshoptimizer' && map.has('meshoptimizer')) {
          map.set('@types/three>meshoptimizer', {
            version: item.version,
            spec: toFileSpecifier(sdkRoot, projectDir, item.path, preferRelative),
            tier: 'toolchain',
          });
          continue;
        }
        map.set(item.name, {
          version: item.version,
          spec: toFileSpecifier(sdkRoot, projectDir, item.path, preferRelative),
          tier: 'toolchain',
        });
      }
    }

    const platformArch = `${process.platform}-${process.arch}`;
    if (platformArch === 'win32-x64') {
      for (const item of bundleManifest.vendorToolchainWin32X64 ?? []) {
        if (item?.name && item?.path) {
          map.set(item.name, {
            version: item.version,
            spec: toFileSpecifier(sdkRoot, projectDir, item.path, preferRelative),
            tier: 'toolchain-native',
          });
        }
      }
    }
  }

  return { bundleManifest, packageMap: map };
}

export function configureProjectOffline(projectDir, sdkRoot, options = {}) {
  const pkgPath = resolve(projectDir, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error(`Missing package.json in '${projectDir}'.`);
  }

  const pm = options.pm && SUPPORTED_PMS.has(options.pm) ? options.pm : 'pnpm';
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const { packageMap } = loadSdkPackageMap(sdkRoot, projectDir, options);

  if (!options.withPlaywright && pkg.devDependencies?.['@playwright/test']) {
    delete pkg.devDependencies['@playwright/test'];
  }

  if (pm === 'pnpm') {
    const overrides = { ...(pkg.pnpm?.overrides ?? {}) };
    for (const [pkgName, entry] of packageMap.entries()) {
      overrides[pkgName] = entry.spec;
    }
    pkg.pnpm = {
      ...(pkg.pnpm ?? {}),
      overrides,
    };
    const npmrcPath = resolve(projectDir, '.npmrc');
    const existingNpmrc = existsSync(npmrcPath) ? readFileSync(npmrcPath, 'utf8') : '';
    const lines = existingNpmrc
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const requiredLine of [
      'strict-peer-dependencies=false',
      'engine-strict=false',
      'manage-package-manager-versions=false',
    ]) {
      if (!lines.includes(requiredLine)) {
        lines.push(requiredLine);
      }
    }
    writeFileSync(npmrcPath, `${lines.join('\n')}\n`, 'utf8');
  } else {
    const directNames = new Set();
    for (const section of ['dependencies', 'devDependencies']) {
      const deps = pkg[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const depName of Object.keys(deps)) {
        const mapped = packageMap.get(depName);
        if (mapped) {
          deps[depName] = mapped.spec;
          directNames.add(depName);
        }
      }
    }
    const overrides = { ...(pkg.overrides ?? {}) };
    for (const [pkgName, entry] of packageMap.entries()) {
      if (pkgName.includes('>')) {
        const [parentPkg, childPkg] = pkgName.split('>');
        if (parentPkg && childPkg && !directNames.has(parentPkg)) {
          const prev =
            overrides[parentPkg] && typeof overrides[parentPkg] === 'object'
              ? overrides[parentPkg]
              : {};
          overrides[parentPkg] = { ...prev, [childPkg]: entry.spec };
        }
        continue;
      }
      if (directNames.has(pkgName)) {
        overrides[pkgName] = `$${pkgName}`;
      } else {
        overrides[pkgName] = entry.spec;
      }
    }
    pkg.overrides = overrides;
    const npmrcPath = resolve(projectDir, '.npmrc');
    if (existsSync(npmrcPath)) {
      const filtered = readFileSync(npmrcPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('strict-peer-dependencies=') && !l.startsWith('engine-strict='));
      writeFileSync(npmrcPath, filtered.length > 0 ? `${filtered.join('\n')}\n` : '', 'utf8');
    }
  }

  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return pkg;
}

export function seedVerifiedWasmCache(projectDir, sdkRoot) {
  const lockPath = resolve(projectDir, 'gerry.lock.json');
  if (!existsSync(lockPath)) {
    throw new Error(`Missing gerry.lock.json in '${projectDir}'.`);
  }
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const safeEngine = String(lock.engine ?? '0.6.1').replace(/[^A-Za-z0-9._-]/g, '_');
  const cacheDir = resolve(projectDir, 'node_modules/.cache/gerry-engine/wasm', safeEngine);
  const wasmSrcDir = resolve(sdkRoot, 'wasm');
  mkdirSync(cacheDir, { recursive: true });

  const copied = [];
  for (const entry of lock.files ?? []) {
    const src = resolve(wasmSrcDir, entry.name);
    if (!existsSync(src)) {
      if (entry.optional) continue;
      throw new Error(`SDK wasm directory is missing '${entry.name}' at '${src}'.`);
    }
    const buf = readFileSync(src);
    const actualSha = createHash('sha256').update(buf).digest('hex');
    if (entry.sha256 && actualSha !== entry.sha256) {
      throw new Error(
        `Wasm checksum mismatch for '${entry.name}': expected ${entry.sha256}, got ${actualSha}.`,
      );
    }
    const dst = resolve(cacheDir, entry.name);
    copyFileSync(src, dst);
    copied.push(entry.name);
  }
  return { cacheDir, copied };
}

export function createOfflineGame(options = {}) {
  const sdkRoot = resolve(options.sdkRoot ?? SDK_ROOT);
  const cwd = resolve(options.cwd ?? process.cwd());
  const rawDir = options.projectDir || 'my-gerry-game';
  if (rawDir.includes('\0') || rawDir.split(/[\\/]/).includes('..')) {
    throw new Error(`Unsafe target project directory '${rawDir}'.`);
  }

  const targetDir = resolve(cwd, rawDir);
  if (existsSync(targetDir)) {
    const existing = readdirSync(targetDir);
    if (existing.length > 0 && !options.force) {
      throw new Error(
        `Target directory '${targetDir}' is not empty. Choose an empty directory or pass --force.`,
      );
    }
  }

  const mode = options.mode && SUPPORTED_MODES.has(options.mode) ? options.mode : '3d';
  const pm = options.pm && SUPPORTED_PMS.has(options.pm) ? options.pm : detectDefaultPm();
  const manifestPath = resolve(sdkRoot, 'wasm/release-manifest.json');
  const templateDir = resolve(sdkRoot, 'template');
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing SDK Wasm manifest at '${manifestPath}'.`);
  }
  if (!existsSync(templateDir)) {
    throw new Error(`Missing SDK template directory at '${templateDir}'.`);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const projectName = sanitizePackageName(options.projectName ?? basename(targetDir));
  const pmMeta = pmCommands(pm);
  const vars = {
    PROJECT_NAME: projectName,
    ENGINE_VERSION: manifest.engine,
    MODE: mode,
    SIM_DIM: mode === '2d' ? 2 : 3,
    LOOK_PRESET: mode === '2d' ? 'studio-clean' : 'golden-hour',
    PM: pm,
    PM_RUN: pmMeta.run,
    PM_EXEC: pmMeta.exec,
    REPO_SLUG: manifest.repo ?? 'ClaudTheToad/gerry-engine',
    SIGNER_WORKFLOW:
      manifest.signerWorkflow ?? 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
    ABI_VERSION: manifest.abiVersion ?? '0x00030000',
    YEAR: String(new Date().getUTCFullYear()),
  };

  mkdirSync(targetDir, { recursive: true });
  const filesWritten = [];

  for (const file of walkTemplateFiles(templateDir)) {
    const mappedRel = mapTemplateRelPath(file.relPath);
    const outPath = resolve(targetDir, mappedRel);
    mkdirSync(dirname(outPath), { recursive: true });

    if (mode === '2d' && mappedRel === 'src/game.ts') {
      writeFileSync(outPath, renderStarterGame2d(), 'utf8');
      filesWritten.push(mappedRel);
      continue;
    }

    const dotIdx = mappedRel.lastIndexOf('.');
    const ext = dotIdx >= 0 ? mappedRel.slice(dotIdx).toLowerCase() : '';
    if (BINARY_EXTENSIONS.has(ext)) {
      writeFileSync(outPath, readFileSync(file.absPath));
    } else {
      const rendered = applyTemplatePlaceholders(readFileSync(file.absPath, 'utf8'), vars);
      writeFileSync(outPath, rendered, 'utf8');
    }
    filesWritten.push(mappedRel);
  }

  const lock = buildLockJsonFromManifest(manifest, mode);
  writeFileSync(resolve(targetDir, 'gerry.lock.json'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  filesWritten.push('gerry.lock.json');

  configureProjectOffline(targetDir, sdkRoot, {
    pm,
    onlineToolchain: Boolean(options.onlineToolchain),
    withPlaywright: Boolean(options.withPlaywright),
    relativePaths: Boolean(options.relativePaths),
  });

  let gitInitialized = false;
  if (!options.noGit) {
    const gitRes = runCmd('git', ['init'], { cwd: targetDir, encoding: 'utf8', stdio: 'pipe' });
    gitInitialized = gitRes.status === 0;
  }

  let installed = false;
  if (!options.noInstall) {
    const installArgs = options.onlineToolchain
      ? pm === 'npm'
        ? ['install', '--no-audit', '--no-fund']
        : ['install']
      : pmMeta.install;
    const installRes = runCmd(pm, installArgs, {
      cwd: targetDir,
      encoding: 'utf8',
      stdio: options.quiet || options.json ? 'pipe' : 'inherit',
    });
    if (installRes.status !== 0) {
      const detail = `${installRes.stdout ?? ''}\n${installRes.stderr ?? ''}`.trim();
      throw new Error(
        `Offline package install via '${pm} ${installArgs.join(' ')}' failed (exit ${installRes.status ?? 'unknown'}).\n${detail}`,
      );
    }
    installed = true;
  }

  const wasmSeed = seedVerifiedWasmCache(targetDir, sdkRoot);

  return {
    ok: true,
    targetDir,
    projectName,
    engineVersion: manifest.engine,
    mode,
    pm,
    installed,
    gitInitialized,
    wasmCacheDir: wasmSeed.cacheDir,
    wasmFiles: wasmSeed.copied,
    filesWritten: filesWritten.sort(),
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
    if (parsed.help) {
      printHelp();
      process.exit(0);
    }
    const result = createOfflineGame({
      projectDir: parsed.projectDir,
      mode: parsed.mode,
      pm: parsed.pm,
      noInstall: parsed.noInstall,
      noGit: parsed.noGit,
      onlineToolchain: parsed.onlineToolchain,
      withPlaywright: parsed.withPlaywright,
      relativePaths: parsed.relativePaths,
      force: parsed.force,
      quiet: parsed.quiet,
      json: parsed.json,
    });
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (!parsed.quiet) {
      const pmMeta = pmCommands(result.pm);
      console.log(`\nCreated offline Gerry Engine (${result.mode}) game at ${result.targetDir}`);
      console.log(`  Engine: ${result.engineVersion} | PM: ${result.pm} | Installed: ${result.installed}`);
      console.log(`  Verified Wasm cache: ${result.wasmFiles.join(', ')}`);
      console.log('\nNext steps:');
      console.log(`  cd ${result.targetDir}`);
      if (!result.installed) {
        console.log(`  ${result.pm} install --offline`);
      }
      console.log(`  ${pmMeta.run} build`);
      console.log(`  ${pmMeta.exec} gerry doctor --bundle dist`);
      console.log(`  ${pmMeta.exec} gerry sim src/game.ts --ticks 60 --spatial-check --json`);
    }
  } catch (err) {
    if (parsed?.json) {
      console.log(
        JSON.stringify(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          null,
          2,
        ),
      );
    } else {
      console.error(`[create-game] ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(1);
  }
}
