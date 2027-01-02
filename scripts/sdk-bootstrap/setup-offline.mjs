#!/usr/bin/env node
/**
 * Zero-dependency offline SDK setup, integrity verifier, and project patcher.
 *
 * Usage:
 *   node setup-offline.mjs [--verify] [--project <dir>] [--pm pnpm|npm] [--no-install] [--online-toolchain] [--with-playwright] [--relative] [--install-plugin [dir]] [--json]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configureProjectOffline,
  detectDefaultPm,
  seedVerifiedWasmCache,
} from './create-game.mjs';

const __filename = fileURLToPath(import.meta.url);
const SDK_ROOT = dirname(__filename);

function printHelp() {
  console.log(`Gerry Engine SDK — Offline Setup & Integrity Verifier

Usage:
  node setup-offline.mjs [options]

Options:
  --verify                 Verify SHA256SUMS.txt and wasm/release-manifest.json checksums
  --project <dir>          Configure an existing Gerry Engine project for offline .tgz + Wasm cache
  --pm <pnpm|npm>          Package manager for --project (default: auto-detected)
  --no-install             Configure --project without running '<pm> install --offline'
  --online-toolchain       Resolve Vite/TypeScript from registry instead of vendor/toolchain
  --with-playwright        Keep @playwright/test in devDependencies
  --relative               Use relative file: paths to SDK tarballs
  --install-plugin [dir]   Install plugin/gerry-engine/ (default: ~/.gemini/config/plugins/gerry-engine)
  --json                   Emit machine-readable JSON summary
  -h, --help               Show this help message`);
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

function parseArgs(argv) {
  const opts = {
    verify: false,
    project: '',
    pm: '',
    noInstall: false,
    onlineToolchain: false,
    withPlaywright: false,
    relativePaths: false,
    installPlugin: false,
    installPluginDir: '',
    json: false,
    help: false,
  };

  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--verify') opts.verify = true;
    else if (raw === '--no-install') opts.noInstall = true;
    else if (raw === '--online-toolchain') opts.onlineToolchain = true;
    else if (raw === '--with-playwright') opts.withPlaywright = true;
    else if (raw === '--relative') opts.relativePaths = true;
    else if (raw === '--json') opts.json = true;
    else if (raw === '--install-plugin') {
      opts.installPlugin = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        opts.installPluginDir = next;
        i++;
      }
    } else if (raw.startsWith('--install-plugin=')) {
      opts.installPlugin = true;
      opts.installPluginDir = raw.slice('--install-plugin='.length);
    } else if (raw === '--project' || raw.startsWith('--project=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val || val.startsWith('-')) throw new Error('Missing value for --project');
      opts.project = val;
    } else if (raw === '--pm' || raw.startsWith('--pm=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (val !== 'pnpm' && val !== 'npm') throw new Error(`Unsupported --pm '${val}'`);
      opts.pm = val;
    } else {
      throw new Error(`Unknown flag '${raw}'.`);
    }
  }
  return opts;
}

export function verifySdkChecksums(sdkRoot = SDK_ROOT) {
  const sumsPath = resolve(sdkRoot, 'SHA256SUMS.txt');
  const manifestPath = resolve(sdkRoot, 'bundle-manifest.json');
  const errors = [];

  if (!existsSync(sumsPath)) {
    errors.push(`Missing SHA256SUMS.txt at '${sumsPath}'`);
    return { ok: false, checkedFiles: 0, errors };
  }
  if (!existsSync(manifestPath)) {
    errors.push(`Missing bundle-manifest.json at '${manifestPath}'`);
    return { ok: false, checkedFiles: 0, errors };
  }

  const lines = readFileSync(sumsPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let checkedFiles = 0;
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line);
    if (!match) {
      errors.push(`Malformed SHA256SUMS.txt line: '${line}'`);
      continue;
    }
    const [, expectedSha, relPath] = match;
    const abs = resolve(sdkRoot, relPath);
    if (!existsSync(abs)) {
      errors.push(`Missing checksummed file '${relPath}'`);
      continue;
    }
    const actualSha = createHash('sha256').update(readFileSync(abs)).digest('hex');
    if (actualSha !== expectedSha) {
      errors.push(
        `SHA-256 mismatch for '${relPath}': expected ${expectedSha}, got ${actualSha}`,
      );
    }
    checkedFiles++;
  }

  return { ok: errors.length === 0, checkedFiles, errors };
}

/**
 * Copies `plugin/gerry-engine` from an extracted SDK bundle into `destDir`.
 * @param {string} [sdkRoot]
 * @param {string | null} [destDir]
 * @returns {string}
 */
function assertSafePluginInstallTarget(targetDir, sdkRoot) {
  const absTarget = resolve(targetDir);
  if (dirname(absTarget) === absTarget) {
    throw new Error(`Refusing to install plugin into filesystem root '${absTarget}'.`);
  }
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const absHome = resolve(homedir());
  const absSdk = resolve(sdkRoot);
  if (norm(absTarget) === norm(absHome)) {
    throw new Error(`Refusing to delete home directory '${absTarget}'.`);
  }
  if (norm(absTarget) === norm(absSdk) || norm(absSdk).startsWith(`${norm(absTarget)}`)) {
    const targetPrefix = norm(absTarget).endsWith('/') || norm(absTarget).endsWith('\\')
      ? norm(absTarget)
      : `${norm(absTarget)}${process.platform === 'win32' ? '\\' : '/'}`;
    if (norm(absTarget) === norm(absSdk) || norm(absSdk).startsWith(targetPrefix)) {
      throw new Error(`Refusing to delete SDK root or ancestor directory '${absTarget}'.`);
    }
  }

  if (!existsSync(absTarget)) {
    return;
  }

  const lst = lstatSync(absTarget);
  if (lst.isSymbolicLink() || !statSync(absTarget).isDirectory()) {
    throw new Error(`Refusing to delete non-directory or symlink path '${absTarget}'.`);
  }

  const realTarget = realpathSync(absTarget);
  if (existsSync(absHome) && norm(realTarget) === norm(realpathSync(absHome))) {
    throw new Error(`Refusing to delete home directory '${absTarget}'.`);
  }

  const entries = readdirSync(absTarget);
  if (entries.length === 0) {
    return;
  }

  for (const dangerousMarker of ['.git', 'Cargo.toml', 'pnpm-workspace.yaml']) {
    if (existsSync(resolve(absTarget, dangerousMarker))) {
      throw new Error(
        `Refusing to delete repository/workspace directory '${absTarget}' (contains '${dangerousMarker}'). Pass a dedicated 'gerry-engine' plugin subdirectory.`,
      );
    }
  }

  const pluginMarkerPath = resolve(absTarget, 'plugin.json');
  let validPluginMarker = false;
  if (existsSync(pluginMarkerPath) && statSync(pluginMarkerPath).isFile()) {
    try {
      const parsed = JSON.parse(readFileSync(pluginMarkerPath, 'utf8'));
      validPluginMarker = parsed && typeof parsed === 'object' && parsed.name === 'gerry-engine';
    } catch {
      validPluginMarker = false;
    }
  }
  if (!validPluginMarker) {
    throw new Error(
      `Refusing to delete non-empty non-plugin directory '${absTarget}' (missing gerry-engine plugin.json marker).`,
    );
  }
}

/**
 * Copies `plugin/gerry-engine` from an extracted SDK bundle into `destDir`.
 * @param {string} [sdkRoot]
 * @param {string | null} [destDir]
 * @returns {string}
 */
export function installPluginFromSdk(sdkRoot = SDK_ROOT, destDir = null) {
  const srcPluginDir = resolve(sdkRoot, 'plugin/gerry-engine');
  if (!existsSync(srcPluginDir)) {
    throw new Error(`Missing plugin directory at '${srcPluginDir}'.`);
  }
  const targetDir = resolve(
    destDir || resolve(homedir(), '.gemini', 'config', 'plugins', 'gerry-engine'),
  );
  assertSafePluginInstallTarget(targetDir, sdkRoot);
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true });
  }
  mkdirSync(targetDir, { recursive: true });
  cpSync(srcPluginDir, targetDir, { recursive: true });
  return targetDir;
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

    const summary = {
      ok: true,
      sdkRoot: SDK_ROOT,
      verified: null,
      configuredProject: null,
      installedPluginTo: null,
    };

    const shouldVerify =
      parsed.verify || (!parsed.project && !parsed.installPlugin);
    if (shouldVerify) {
      const v = verifySdkChecksums(SDK_ROOT);
      summary.verified = v;
      if (!v.ok) {
        summary.ok = false;
        if (parsed.json) {
          console.log(JSON.stringify(summary, null, 2));
        } else {
          for (const err of v.errors) console.error(`[setup-offline] ERROR: ${err}`);
        }
        process.exit(1);
      }
    }

    if (parsed.project) {
      const projectDir = resolve(process.cwd(), parsed.project);
      const pm = parsed.pm || detectDefaultPm();
      configureProjectOffline(projectDir, SDK_ROOT, {
        pm,
        onlineToolchain: parsed.onlineToolchain,
        withPlaywright: parsed.withPlaywright,
        relativePaths: parsed.relativePaths,
      });
      let installed = false;
      if (!parsed.noInstall) {
        const args = parsed.onlineToolchain
          ? pm === 'npm'
            ? ['install', '--no-audit', '--no-fund']
            : ['install']
          : pm === 'npm'
            ? ['install', '--offline', '--no-audit', '--no-fund']
            : ['install', '--offline'];
        const res = runCmd(pm, args, {
          cwd: projectDir,
          encoding: 'utf8',
          stdio: parsed.json ? 'pipe' : 'inherit',
        });
        if (res.status !== 0) {
          throw new Error(
            `Install failed in '${projectDir}': ${(res.stderr || res.stdout || '').trim()}`,
          );
        }
        installed = true;
      }
      const wasmSeed = seedVerifiedWasmCache(projectDir, SDK_ROOT);
      summary.configuredProject = {
        projectDir,
        pm,
        installed,
        wasmCacheDir: wasmSeed.cacheDir,
        wasmFiles: wasmSeed.copied,
      };
    }

    if (parsed.installPlugin) {
      summary.installedPluginTo = installPluginFromSdk(
        SDK_ROOT,
        parsed.installPluginDir || null,
      );
    }

    if (parsed.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      const manifest = JSON.parse(
        readFileSync(resolve(SDK_ROOT, 'bundle-manifest.json'), 'utf8'),
      );
      if (summary.verified) {
        console.log(
          `[setup-offline] Verified ${summary.verified.checkedFiles} SDK files (Gerry Engine v${manifest.engine}).`,
        );
      }
      if (summary.configuredProject) {
        console.log(
          `[setup-offline] Configured '${summary.configuredProject.projectDir}' (${summary.configuredProject.pm}, installed=${summary.configuredProject.installed}).`,
        );
      }
      if (summary.installedPluginTo) {
        console.log(
          `[setup-offline] Installed portable MCP plugin to '${summary.installedPluginTo}'.`,
        );
      }
      if (!parsed.project && !parsed.installPlugin) {
        console.log('\nQuickstart (Offline):');
        console.log('  node create-game.mjs my-3d-game --mode 3d');
        console.log('  node create-game.mjs my-2d-game --mode 2d');
        console.log('  node setup-offline.mjs --install-plugin');
      }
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
      console.error(`[setup-offline] ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(1);
  }
}
