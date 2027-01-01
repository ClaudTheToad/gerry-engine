import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = resolve(__dirname, '..');
export const DEFAULT_TEMPLATE_DIR = resolve(PACKAGE_ROOT, 'template');
export const EMBEDDED_MANIFEST_PATH = resolve(PACKAGE_ROOT, 'release-manifest.json');

export const SUPPORTED_PMS = new Set(['pnpm', 'npm', 'yarn', 'bun']);
export const SUPPORTED_MODES = new Set(['3d', '2d']);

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
]);

function printHelp() {
  console.log(`create-gerry-game — Scaffold a standalone Gerry Engine project

Usage:
  npm create gerry-game [project-dir] [options]
  create-gerry-game [project-dir] [options]

Options:
  --yes, -y             Accept defaults without interactive prompts
  --pm <pm>             Package manager: pnpm | npm | yarn | bun (auto-detected)
  --mode <3d|2d>        Initial simulation mode: 3d (default) or 2d
  --no-install          Skip running '<pm> install' after scaffolding
  --no-git              Skip running 'git init' after scaffolding
  --force               Allow scaffolding into an existing non-empty directory
  --manifest <path>     Override release-manifest.json path
  --quiet, -q           Suppress informational output
  -v, --version         Print version
  -h, --help            Show this help message`);
}

export function detectPackageManager(env = process.env) {
  const ua = env.npm_config_user_agent ?? '';
  if (ua.startsWith('pnpm/')) return 'pnpm';
  if (ua.startsWith('yarn/')) return 'yarn';
  if (ua.startsWith('bun/')) return 'bun';
  if (ua.startsWith('npm/')) return 'npm';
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

export function pmCommands(pm) {
  switch (pm) {
    case 'npm':
      return { install: ['install'], run: 'npm run', exec: 'npx' };
    case 'yarn':
      return { install: ['install'], run: 'yarn', exec: 'yarn dlx' };
    case 'bun':
      return { install: ['install'], run: 'bun run', exec: 'bunx' };
    case 'pnpm':
    default:
      return { install: ['install'], run: 'pnpm', exec: 'pnpm exec' };
  }
}

function readOptionValue(argv, index, flagName, inlineValue) {
  const val = inlineValue !== undefined ? inlineValue : argv[index + 1];
  if (val === undefined || val === '' || val.startsWith('-')) {
    throw new Error(`Missing or invalid value for ${flagName}`);
  }
  return { val, consumedNext: inlineValue === undefined };
}

export function parseScaffoldArgs(argv, env = process.env) {
  const opts = {
    projectDir: '',
    yes: false,
    pm: '',
    mode: '3d',
    noInstall: false,
    noGit: false,
    force: false,
    manifestPath: undefined,
    quiet: false,
    help: false,
    version: false,
  };

  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--version' || raw === '-v') {
      opts.version = true;
      continue;
    }
    if (raw === '--yes' || raw === '-y') {
      opts.yes = true;
      continue;
    }
    if (raw === '--no-install') {
      opts.noInstall = true;
      continue;
    }
    if (raw === '--no-git') {
      opts.noGit = true;
      continue;
    }
    if (raw === '--force') {
      opts.force = true;
      continue;
    }
    if (raw === '--quiet' || raw === '-q') {
      opts.quiet = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;

    if (flag === '--pm') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      if (!SUPPORTED_PMS.has(val)) {
        throw new Error(`Unsupported --pm '${val}'. Expected one of: pnpm, npm, yarn, bun.`);
      }
      opts.pm = val;
      if (consumedNext) i++;
    } else if (flag === '--mode') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      if (!SUPPORTED_MODES.has(val)) {
        throw new Error(`Unsupported --mode '${val}'. Expected '3d' or '2d'.`);
      }
      opts.mode = val;
      if (consumedNext) i++;
    } else if (flag === '--manifest') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts.manifestPath = val;
      if (consumedNext) i++;
    } else if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}'.`);
    } else if (!opts.projectDir) {
      opts.projectDir = raw;
    } else {
      throw new Error(`Unexpected extra positional argument '${raw}'.`);
    }
  }

  if (!opts.pm) {
    opts.pm = detectPackageManager(env);
  }
  return opts;
}

export function selectManifestFilesForMode(files, mode = '3d') {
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
  if (mode === '3d') {
    const has3d = list.some(
      (f) => f && (f.role === 'sim-simd128' || f.role === 'sim-relaxed'),
    );
    if (has3d) {
      return list.filter(
        (f) => f && f.role !== 'sim-2d-simd128' && f.role !== 'sim-2d-relaxed',
      );
    }
    return list;
  }
  return list;
}

export function buildLockJsonFromManifest(manifest, mode = '3d') {
  const selectedFiles = selectManifestFilesForMode(manifest.files ?? [], mode);
  return {
    schemaVersion: 1,
    engine: manifest.engine,
    tag: manifest.tag ?? `v${manifest.engine}`,
    repo: manifest.repo ?? 'ClaudTheToad/gerry-engine',
    signerWorkflow:
      manifest.signerWorkflow ??
      'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
    abiVersion: manifest.abiVersion ?? '0x00040000',
    dspAbiVersion: manifest.dspAbiVersion ?? '0x00040000',
    abiVersion: manifest.abiVersion ?? '0x00030000',
    dspAbiVersion: manifest.dspAbiVersion ?? '0x00030000',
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

export function renderStarterGame2d() {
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

export function applyTemplatePlaceholders(content, vars) {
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
  if (last === '_gitignore') {
    parts[parts.length - 1] = '.gitignore';
  } else if (last === '_npmrc') {
    parts[parts.length - 1] = '.npmrc';
  }
  return parts.join('/');
}

export function scaffoldProject(options = {}) {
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

  const pm = options.pm && SUPPORTED_PMS.has(options.pm) ? options.pm : 'pnpm';
  const mode = options.mode && SUPPORTED_MODES.has(options.mode) ? options.mode : '3d';
  const manifestPath = options.manifestPath
    ? resolve(cwd, options.manifestPath)
    : EMBEDDED_MANIFEST_PATH;
  const manifest = options.manifest ?? JSON.parse(readFileSync(manifestPath, 'utf8'));
  const templateDir = options.templateDir ? resolve(options.templateDir) : DEFAULT_TEMPLATE_DIR;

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
      manifest.signerWorkflow ??
      'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
    ABI_VERSION: manifest.abiVersion ?? '0x00040000',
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
      const rawText = readFileSync(file.absPath, 'utf8');
      const rendered = applyTemplatePlaceholders(rawText, vars);
      writeFileSync(outPath, rendered, 'utf8');
    }
    filesWritten.push(mappedRel);
  }

  // Generate gerry.lock.json from embedded release-manifest.json
  const lock = buildLockJsonFromManifest(manifest, mode);
  writeFileSync(resolve(targetDir, 'gerry.lock.json'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  filesWritten.push('gerry.lock.json');

  const spawn = options.spawnSync ?? spawnSync;
  let gitInitialized = false;
  let installed = false;

  if (!options.noGit) {
    const gitRes = spawn('git', ['init'], { cwd: targetDir, encoding: 'utf8' });
    gitInitialized = gitRes?.status === 0;
  }

  if (!options.noInstall) {
    const installRes = spawn(pm, pmMeta.install, {
      cwd: targetDir,
      stdio: options.quiet ? 'ignore' : 'inherit',
      shell: process.platform === 'win32',
    });
    if (installRes?.status !== 0) {
      throw new Error(
        `Package installation via '${pm} install' failed (exit ${installRes?.status ?? 'unknown'}). You can re-run with --no-install.`,
      );
    }
    installed = true;
  }

  return {
    targetDir,
    projectName,
    engineVersion: manifest.engine,
    pm,
    mode,
    filesWritten: filesWritten.sort(),
    gitInitialized,
    installed,
  };
}

export async function runCreateGerryGame(argv, deps = {}) {
  let opts;
  try {
    opts = parseScaffoldArgs(argv, deps.env ?? process.env);
  } catch (err) {
    console.error(`[create-gerry-game] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (opts.version) {
    const manifest = JSON.parse(readFileSync(EMBEDDED_MANIFEST_PATH, 'utf8'));
    console.log(manifest.engine);
    return 0;
  }

  if (opts.help) {
    printHelp();
    return 0;
  }

  if (!opts.projectDir) {
    if (!opts.yes && process.stdin.isTTY && process.stdout.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answerName = (await rl.question('Project directory (my-gerry-game): ')).trim();
        opts.projectDir = answerName || 'my-gerry-game';
        const answerMode = (await rl.question('Simulation mode [3d/2d] (3d): ')).trim().toLowerCase();
        if (SUPPORTED_MODES.has(answerMode)) {
          opts.mode = answerMode;
        }
      } finally {
        rl.close();
      }
    } else {
      opts.projectDir = 'my-gerry-game';
    }
  }

  try {
    const result = scaffoldProject({
      ...deps,
      projectDir: opts.projectDir,
      pm: opts.pm,
      mode: opts.mode,
      noInstall: opts.noInstall,
      noGit: opts.noGit,
      force: opts.force,
      manifestPath: opts.manifestPath,
      quiet: opts.quiet,
    });

    if (!opts.quiet) {
      const pmMeta = pmCommands(result.pm);
      console.log(`\nCreated Gerry Engine (${result.mode}) game in ${result.targetDir}`);
      console.log(`  Engine: ${result.engineVersion} | Package Manager: ${result.pm}`);
      console.log('\nNext steps:');
      console.log(`  cd ${basename(result.targetDir)}`);
      if (!result.installed) {
        console.log(`  ${result.pm} install`);
      }
      console.log(`  ${pmMeta.run} dev`);
    }
    return 0;
  } catch (err) {
    console.error(`[create-gerry-game] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
