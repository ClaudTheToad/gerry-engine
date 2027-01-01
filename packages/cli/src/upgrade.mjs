import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  EXPECTED_ABI_VERSION,
  EXPECTED_ABI_VERSION_MAJOR,
  EXPECTED_DSP_ABI_VERSION,
  EXPECTED_DSP_ABI_VERSION_MAJOR,
  SEMVER_RE,
  formatAbiVersionHex,
} from './constants.mjs';
import { atomicWriteFile, findProjectRoot } from './fs-utils.mjs';
import { toPosixPath } from './json-envelope.mjs';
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

const ABI_V4_MIGRATION_CHECKLIST = Object.freeze([
  {
    id: 'abi-lock-sync',
    title: 'Bump gerry.lock.json & Wasm artifacts to ABI v4 (0x00040000)',
    command: 'gerry upgrade --migrate-abi',
  },
  {
    id: 'recook-scenes',
    title: 'Re-cook all .gscnb scene bundles so static bounds & material descriptors match ABI v4',
    command: 'gerry cook scene scenes/main.gscene.json --bundle',
  },
  {
    id: 'drawcalls-r188',
    title: 'Update any custom renderer instrumentation from renderer.info.render.calls to renderer.info.render.drawCalls (Three.js r188 WebGPU)',
  },
  {
    id: 'headers-csp',
    title: 'Scope document Content-Security-Policy in public/_headers to HTML entry routes without Cloudflare-only ! overrides',
    command: 'gerry doctor --bundle dist --json',
  },
]);

const SRC_ABI_V3_PATTERNS = [
  {
    id: 'hardcoded-abi-v3-word',
    regex: /0x0003_?0000/i,
    severity: 'warning',
    message: 'Found hardcoded ABI v3 word (0x00030000); use @gerry-engine/abi constants or ABI v4 (0x00040000).',
  },
  {
    id: 'renderer-cumulative-calls',
    regex: /renderer\.info\.render\.calls\b/,
    severity: 'warning',
    message: 'Three.js r188 WebGPU uses per-frame renderer.info.render.drawCalls instead of cumulative renderer.info.render.calls.',
  },
  {
    id: 'eager-three-import',
    regex: /^\s*import\s+[\s\S]*?\s+from\s+['"]three['"]\s*;/m,
    severity: 'warning',
    message: 'Top-level eager `three` import breaks Mode A <= 160 KiB main-thread startup budget; lazy-load Three behind gameplay/renderer.',
  },
  {
    id: 'reserved-world-config-field',
    regex: /\bWORLD_CONFIG_RESERVED_(?!AI_)\w+|\b_reserved\b/,
    severity: 'warning',
    message: 'WorldConfig._reserved slots are occupied in ABI v4; migrate to explicit WorldConfig or ABI v4 constants.',
  },
];

const SRC_SCAN_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx']);
const SKIP_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.vite', '.gerry']);

function walkProjectFiles(rootDir, subDirs, filterFn, maxFiles = 2000) {
  const results = [];
  const stack = [];
  for (const sub of subDirs) {
    const abs = resolve(rootDir, sub);
    if (existsSync(abs)) stack.push(abs);
  }
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_SCAN_DIRS.has(entry.name)) {
          stack.push(fullPath);
        }
      } else if (entry.isFile() && filterFn(fullPath, entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

export function scanProjectForAbiV4Migration(projectRoot) {
  const srcFiles = walkProjectFiles(
    projectRoot,
    ['src'],
    (fullPath, name) => SRC_SCAN_EXTS.has(extname(name).toLowerCase()),
  );
  const srcFindings = [];
  for (const filePath of srcFiles) {
    let text;
    try {
      const st = statSync(filePath);
      if (st.size > 512 * 1024) continue;
      text = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const relPath = toPosixPath(filePath, projectRoot);
    for (const rule of SRC_ABI_V3_PATTERNS) {
      if (rule.regex.test(text)) {
        srcFindings.push({
          rule: rule.id,
          severity: rule.severity,
          file: relPath,
          message: rule.message,
        });
      }
    }
  }

  const bundleFiles = walkProjectFiles(
    projectRoot,
    ['assets', 'scenes', 'public'],
    (fullPath, name) => name.toLowerCase().endsWith('.gscnb'),
  );
  const staleBundles = bundleFiles.map((filePath) => ({
    file: toPosixPath(filePath, projectRoot),
    reason: 'Re-cook cooked .gscnb bundle after upgrading ABI major version (gerry cook scene ... --bundle).',
  }));

  return { srcFindings, staleBundles };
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

  const targetAbiWord = parseAbiVersionWord(manifest.abiVersion, EXPECTED_ABI_VERSION);
  const targetAbiMajor = (targetAbiWord >>> 16) & 0xffff;
  if (targetAbiMajor !== EXPECTED_ABI_VERSION_MAJOR) {
    throw new Error(
      `Refusing upgrade across incompatible ABI major version (${targetAbiMajor} !== ${EXPECTED_ABI_VERSION_MAJOR}).`,
    );
  }

  const targetDspAbiWord = parseAbiVersionWord(manifest.dspAbiVersion, EXPECTED_DSP_ABI_VERSION);
  const targetDspAbiMajor = (targetDspAbiWord >>> 16) & 0xffff;
  if (targetDspAbiMajor !== EXPECTED_DSP_ABI_VERSION_MAJOR) {
    throw new Error(
      `Refusing upgrade across incompatible DSP ABI major version (${targetDspAbiMajor} !== ${EXPECTED_DSP_ABI_VERSION_MAJOR}).`,
    );
  }

  let currentEngine = null;
  let existingLock = null;
  const lockFilePath = resolve(projectRoot, options.lockPath ?? 'gerry.lock.json');
  if (existsSync(lockFilePath)) {
    existingLock = loadLockFile(projectRoot, lockFilePath, {
      allowCustomRepo: options.allowCustomRepo,
    }).lock;
    currentEngine = existingLock.engine;
  }

  if (currentEngine && isCrossMinorDowngrade(currentEngine, targetVersion) && !options.force) {
    throw new Error(
      `Refusing cross-minor downgrade from ${currentEngine} to ${targetVersion}. Pass --force to override.`,
    );
  }

  const previousAbiWord = existingLock
    ? parseAbiVersionWord(existingLock.abiVersion, EXPECTED_ABI_VERSION)
    : null;
  const previousAbiMajor = previousAbiWord !== null ? (previousAbiWord >>> 16) & 0xffff : null;
  const previousDspAbiWord = existingLock
    ? parseAbiVersionWord(existingLock.dspAbiVersion, EXPECTED_DSP_ABI_VERSION)
    : null;
  const previousDspAbiMajor =
    previousDspAbiWord !== null ? (previousDspAbiWord >>> 16) & 0xffff : null;

  const isMajorAbiTransition =
    (previousAbiMajor !== null && previousAbiMajor !== targetAbiMajor) ||
    (previousDspAbiMajor !== null && previousDspAbiMajor !== targetDspAbiMajor);

  const migrationScan = isMajorAbiTransition
    ? scanProjectForAbiV4Migration(projectRoot)
    : { srcFindings: [], staleBundles: [] };

  const abiMigration = {
    required: isMajorAbiTransition,
    fromAbiMajor: previousAbiMajor,
    toAbiMajor: targetAbiMajor,
    fromAbiVersion: previousAbiWord !== null ? formatAbiVersionHex(previousAbiWord) : null,
    toAbiVersion: formatAbiVersionHex(targetAbiWord),
    fromDspAbiMajor: previousDspAbiMajor,
    toDspAbiMajor: targetDspAbiMajor,
    migrateAbiFlagPassed: Boolean(options.migrateAbi),
    checklist: isMajorAbiTransition ? ABI_V4_MIGRATION_CHECKLIST : [],
    srcFindings: migrationScan.srcFindings,
    staleBundles: migrationScan.staleBundles,
  };

  const diagnostics = [];
  if (isMajorAbiTransition) {
    const transitionSummary = `Upgrade crosses ABI major boundary (sim ABI v${previousAbiMajor ?? targetAbiMajor} -> v${targetAbiMajor}, DSP ABI v${previousDspAbiMajor ?? targetDspAbiMajor} -> v${targetDspAbiMajor}).`;
    if (!options.migrateAbi) {
      const diag = {
        code: 'GE_ABI_MAJOR_MISMATCH',
        severity: options.dryRun ? 'warning' : 'error',
        path: 'gerry.lock.json',
        message: `${transitionSummary} Explicit confirmation via --migrate-abi is required.`,
        hint: 'Re-run with `gerry upgrade --migrate-abi` after reviewing the ABI v4 migration checklist (`gerry upgrade --dry-run --json`), then re-cook any .gscnb bundles.',
      };
      diagnostics.push(diag);
      if (!options.dryRun) {
        const err = new Error(diag.message);
        err.code = diag.code;
        err.hint = diag.hint;
        throw err;
      }
    } else if (!options.quiet && !options.json) {
      console.log(`[gerry] ${transitionSummary} Proceeding with --migrate-abi.`);
    }
    for (const bundle of migrationScan.staleBundles) {
      diagnostics.push({
        code: 'GE_UPGRADE_STALE_BUNDLE',
        severity: 'warning',
        path: bundle.file,
        message: `${bundle.file}: ${bundle.reason}`,
        hint: 'Run `gerry cook scene <scene.gscene.json> --bundle` to rebuild for ABI v4.',
      });
    }
    for (const finding of migrationScan.srcFindings) {
      diagnostics.push({
        code: 'GE_UPGRADE_SRC_SYMBOL',
        severity: finding.severity,
        path: finding.file,
        message: `${finding.file}: ${finding.message}`,
      });
    }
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
  if (!options.quiet && !options.json) {
    console.log(
      `[gerry] ${options.dryRun ? 'Dry-run upgrade' : 'Upgraded'} project to Gerry Engine ${targetVersion}`,
    );
    if (updatedPackages.length > 0) {
      console.log(`[gerry] Updated package.json: ${updatedPackages.join(', ')}`);
    }
    if (abiMigration.required) {
      console.log(
        `[gerry] ABI migration checklist (v${previousAbiMajor} -> v${targetAbiMajor}): ${abiMigration.checklist.length} items, ${abiMigration.staleBundles.length} .gscnb bundle(s), ${abiMigration.srcFindings.length} source note(s).`,
      );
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
    abiMigration,
    diagnostics,
  };
}
