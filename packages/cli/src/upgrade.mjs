import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  EXPECTED_ABI_VERSION_MAJOR,
  EXPECTED_DSP_ABI_VERSION,
  EXPECTED_DSP_ABI_VERSION_MAJOR,
  SEMVER_RE,
} from './constants.mjs';
import { atomicWriteFile, findProjectRoot } from './fs-utils.mjs';
import {
  buildLockFromManifest,
  loadEmbeddedReleaseManifest,
  loadGerryConfig,
  loadLockFile,
  parseAbiVersionWord,
} from './lock.mjs';
import { ensureWasm } from './wasm.mjs';

function parseSemver(ver) {
  const m = SEMVER_RE.exec(ver);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? '',
  };
}

function isCrossMinorDowngrade(fromVer, toVer) {
  const a = parseSemver(fromVer);
  const b = parseSemver(toVer);
  if (!a || !b) return false;
  if (b.major < a.major) return true;
  if (b.major === a.major && b.minor < a.minor) return true;
  return false;
}

export async function upgradeProject(options = {}) {
  const projectRoot = resolve(options.projectRoot ?? findProjectRoot(options.cwd ?? process.cwd()));
  const manifest = options.manifest ?? loadEmbeddedReleaseManifest(options.manifestPath);
  const targetVersion = options.to ?? manifest.engine;

  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid --to semver version '${targetVersion}'.`);
  }

  if (manifest.engine !== targetVersion) {
    throw new Error(
      `Embedded CLI manifest is for Gerry Engine ${manifest.engine}, cannot upgrade offline to ${targetVersion}. Run 'npx @gerry-engine/cli@${targetVersion} upgrade --to ${targetVersion}' or pass --manifest <path>.`,
    );
  }

  const targetAbiMajor = (parseAbiVersionWord(manifest.abiVersion) >>> 16) & 0xffff;
  if (targetAbiMajor !== EXPECTED_ABI_VERSION_MAJOR) {
    throw new Error(
      `Refusing upgrade across incompatible ABI major version (${targetAbiMajor} !== ${EXPECTED_ABI_VERSION_MAJOR}).`,
    );
  }

  const targetDspAbiMajor =
    (parseAbiVersionWord(manifest.dspAbiVersion, EXPECTED_DSP_ABI_VERSION) >>> 16) & 0xffff;
  if (targetDspAbiMajor !== EXPECTED_DSP_ABI_VERSION_MAJOR) {
    throw new Error(
      `Refusing upgrade across incompatible DSP ABI major version (${targetDspAbiMajor} !== ${EXPECTED_DSP_ABI_VERSION_MAJOR}).`,
    );
  }

  let currentEngine = null;
  let existingLock = null;
  const lockFilePath = resolve(projectRoot, options.lockPath ?? 'gerry.lock.json');
  if (existsSync(lockFilePath)) {
    existingLock = loadLockFile(projectRoot, lockFilePath).lock;
    currentEngine = existingLock.engine;
  }

  if (currentEngine && isCrossMinorDowngrade(currentEngine, targetVersion) && !options.force) {
    throw new Error(
      `Refusing cross-minor downgrade from ${currentEngine} to ${targetVersion}. Pass --force to override.`,
    );
  }

  // 1. Update @gerry-engine/* pins in package.json
  const pkgPath = resolve(projectRoot, 'package.json');
  const updatedPackages = [];
  if (existsSync(pkgPath)) {
    const raw = readFileSync(pkgPath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const pkg = JSON.parse(raw);
    let changed = false;
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const deps = pkg[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const [name, ver] of Object.entries(deps)) {
        if (name.startsWith('@gerry-engine/') && ver !== targetVersion) {
          deps[name] = targetVersion;
          changed = true;
          updatedPackages.push(`${name}@${targetVersion}`);
        }
      }
    }
    if (changed && !options.dryRun) {
      atomicWriteFile(pkgPath, `${JSON.stringify(pkg, null, 2)}${eol}`.replace(/\n/g, eol));
    }
  }

  // 2. Rewrite gerry.lock.json from target manifest (preserving project 2d/3d mode when set)
  const { config } = loadGerryConfig(projectRoot, options.configPath);
  const projectMode =
    existingLock?.mode === '2d' || existingLock?.mode === '3d'
      ? existingLock.mode
      : config?.mode === '2d' || config?.mode === '3d'
        ? config.mode
        : undefined;
  const nextLock = buildLockFromManifest(manifest, projectMode ? { mode: projectMode } : {});
  if (!options.dryRun) {
    atomicWriteFile(lockFilePath, `${JSON.stringify(nextLock, null, 2)}\n`);
  }

  // 3. Optionally fetch/verify Wasm
  let wasmResult = null;
  if (!options.noFetch && !options.dryRun) {
    const hasAllHashes = nextLock.files.every((f) => typeof f.sha256 === 'string' && f.sha256.length === 64);
    if (hasAllHashes) {
      wasmResult = await ensureWasm({
        ...options,
        projectRoot,
        lockPath: lockFilePath,
      });
    }
  }

  const releaseUrl = `https://github.com/${nextLock.repo}/releases/tag/${nextLock.tag}`;
  if (!options.quiet) {
    console.log(
      `[gerry] ${options.dryRun ? 'Dry-run upgrade' : 'Upgraded'} project to Gerry Engine ${targetVersion}`,
    );
    if (updatedPackages.length > 0) {
      console.log(`[gerry] Updated package.json: ${updatedPackages.join(', ')}`);
    }
    console.log(`[gerry] Release notes & migration guide: ${releaseUrl}`);
  }

  return {
    targetVersion,
    previousVersion: currentEngine,
    updatedPackages,
    lockPath: lockFilePath,
    releaseUrl,
    wasmResult,
  };
}
