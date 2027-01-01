#!/usr/bin/env node
/**
 * Validates npm package publishability across `packages/*`:
 * - `exports`, `types`, `files`, `publishConfig` (`access: "public"`, `provenance: true`)
 * - `LICENSE`, `THIRD_PARTY_NOTICES.md` presence and `files` inclusion
 * - Effective entrypoints (`main`, `types`, `bin`, `exports`) exist on disk
 * - Zero `postinstall` scripts and zero `?worker&url` / base64 Wasm inside `dist/`
 *
 * Usage:
 *   node scripts/verify-packages.mjs [--packages a,b] [--all] [--allow-missing-notices] [--allow-missing-dist] [--json]
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCleanDistOutput, transformStagedCookerFile } from './build-packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

const EXPECTED_REPO_URL = 'https://github.com/ClaudTheToad/gerry-engine.git';
const REQUIRED_NOTICES = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];

function extractExportTargets(exportsField, acc = []) {
  if (typeof exportsField === 'string') {
    acc.push(exportsField);
    return acc;
  }
  if (exportsField && typeof exportsField === 'object') {
    for (const val of Object.values(exportsField)) {
      extractExportTargets(val, acc);
    }
  }
  return acc;
}

function isDistRelativeTarget(target) {
  if (typeof target !== 'string') return false;
  const normalized = target.replace(/^\.\//, '');
  return normalized === 'dist' || normalized.startsWith('dist/');
}

function matchesExportTarget(pkgDir, target) {
  const normalizedTarget = target.replace(/\\/g, '/').replace(/^\.\//, '');
  const starIdx = normalizedTarget.indexOf('*');
  if (starIdx === -1) {
    return existsSync(resolve(pkgDir, normalizedTarget));
  }
  const prefixBeforeStar = normalizedTarget.slice(0, starIdx);
  const slashIdx = prefixBeforeStar.lastIndexOf('/');
  const baseRelDir = slashIdx >= 0 ? prefixBeforeStar.slice(0, slashIdx) : '.';
  const baseAbsDir = resolve(pkgDir, baseRelDir);
  if (!existsSync(baseAbsDir) || !statSync(baseAbsDir).isDirectory()) {
    return false;
  }
  const escaped = normalizedTarget
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const matcher = new RegExp(`^${escaped}$`);
  const stack = [baseAbsDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile()) {
        const relPosix = relative(pkgDir, abs).replace(/\\/g, '/');
        if (matcher.test(relPosix)) {
          return true;
        }
      }
    }
  }
  return false;
}

const COOKER_PATCHED_REL_PATHS = new Set([
  'cli.mjs',
  'gcol/materials.mjs',
  'gltf/cook-mesh.mjs',
  'gltf/read-glb.mjs',
]);
const COOKER_SYNC_FIX_CMD = 'node scripts/build-packages.mjs --sync-cooker-only';

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function collectRelativeFilesPosix(dir, rootDir = dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      collectRelativeFilesPosix(abs, rootDir, acc);
    } else if (entry.isFile()) {
      acc.push({
        rel: relative(rootDir, abs).replace(/\\/g, '/'),
        abs,
      });
    }
  }
  return acc.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function verifyCliCookerParity(repoRoot = DEFAULT_REPO_ROOT) {
  const resolvedRoot = resolve(repoRoot);
  const srcCookerDir = resolve(resolvedRoot, 'tools/asset-cooker');
  const dstCookerDir = resolve(resolvedRoot, 'packages/cli/cooker');
  const errors = [];

  if (!existsSync(resolve(srcCookerDir, 'cli.mjs'))) {
    return {
      ok: false,
      checkedCount: 0,
      errors: [`Missing source cooker at '${resolve(srcCookerDir, 'cli.mjs')}'.`],
    };
  }
  if (!existsSync(dstCookerDir) || !statSync(dstCookerDir).isDirectory()) {
    return {
      ok: false,
      checkedCount: 0,
      errors: [
        `Missing staged cooker directory 'packages/cli/cooker'. Run: ${COOKER_SYNC_FIX_CMD}`,
      ],
    };
  }

  const expectedFiles = [];
  for (const rootFile of ['cli.mjs', 'cli.d.mts']) {
    const srcPath = resolve(srcCookerDir, rootFile);
    if (existsSync(srcPath)) {
      expectedFiles.push({ srcPath, dstRel: rootFile });
    }
  }
  for (const subDir of ['bundle', 'gcol', 'gltf', 'vat']) {
    const subAbs = resolve(srcCookerDir, subDir);
    for (const item of collectRelativeFilesPosix(subAbs, srcCookerDir)) {
      expectedFiles.push({ srcPath: item.abs, dstRel: item.rel });
    }
  }
  const materialsSrc = resolve(resolvedRoot, 'assets/collision-materials.json');
  if (existsSync(materialsSrc)) {
    expectedFiles.push({ srcPath: materialsSrc, dstRel: 'collision-materials.json' });
  }

  const expectedRelSet = new Set(expectedFiles.map((f) => f.dstRel));
  let checkedCount = 0;

  for (const { srcPath, dstRel } of expectedFiles) {
    checkedCount++;
    const dstPath = resolve(dstCookerDir, dstRel);
    if (!existsSync(dstPath) || !statSync(dstPath).isFile()) {
      errors.push(
        `Missing staged cooker file 'packages/cli/cooker/${dstRel}'. Run: ${COOKER_SYNC_FIX_CMD}`,
      );
      continue;
    }
    const expectedBuf = COOKER_PATCHED_REL_PATHS.has(dstRel)
      ? Buffer.from(transformStagedCookerFile(dstRel, readFileSync(srcPath, 'utf8')), 'utf8')
      : readFileSync(srcPath);
    const actualBuf = readFileSync(dstPath);
    const expectedSha = sha256Hex(expectedBuf);
    const actualSha = sha256Hex(actualBuf);
    if (expectedSha !== actualSha) {
      errors.push(
        `Cooker SHA-256 parity mismatch for 'packages/cli/cooker/${dstRel}' (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)}). Run: ${COOKER_SYNC_FIX_CMD}`,
      );
    }
  }

  const cookerCoreTs = resolve(resolvedRoot, 'packages/renderer-webgpu/src/asset-cooker-core.ts');
  if (existsSync(cookerCoreTs)) {
    checkedCount++;
    const stagedCore = resolve(dstCookerDir, 'gltf/asset-cooker-core.js');
    if (!existsSync(stagedCore) || statSync(stagedCore).size === 0) {
      errors.push(
        `Missing bundled 'packages/cli/cooker/gltf/asset-cooker-core.js'. Run: ${COOKER_SYNC_FIX_CMD}`,
      );
    } else {
      const normalizedSource = Buffer.from(
        readFileSync(cookerCoreTs, 'utf8').replace(/\r\n/g, '\n'),
        'utf8',
      );
      const expectedSourceSha = sha256Hex(normalizedSource);
      const stagedHead = readFileSync(stagedCore, 'utf8').slice(0, 256);
      const bannerMatch = /^\/\/ gerry-cooker-core-source-sha256: ([0-9a-f]{64})\r?\n/.exec(stagedHead);
      if (!bannerMatch) {
        errors.push(
          `Missing source SHA-256 banner in 'packages/cli/cooker/gltf/asset-cooker-core.js'. Run: ${COOKER_SYNC_FIX_CMD}`,
        );
      } else if (bannerMatch[1] !== expectedSourceSha) {
        errors.push(
          `Stale 'packages/cli/cooker/gltf/asset-cooker-core.js' banner SHA-256 (${bannerMatch[1].slice(0, 12)} != ${expectedSourceSha.slice(0, 12)}). Run: ${COOKER_SYNC_FIX_CMD}`,
        );
      }
    }
  }

  for (const stagedItem of collectRelativeFilesPosix(dstCookerDir)) {
    if (!expectedRelSet.has(stagedItem.rel) && stagedItem.rel !== 'gltf/asset-cooker-core.js') {
      errors.push(
        `Unexpected stale cooker file 'packages/cli/cooker/${stagedItem.rel}'. Run: ${COOKER_SYNC_FIX_CMD}`,
      );
    }
  }

  return { ok: errors.length === 0, checkedCount, errors };
}

export function verifySinglePackage(pkgDir, options = {}) {
  const errors = [];
  const pkgJsonPath = resolve(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    return { name: pkgDir, ok: false, errors: ['Missing package.json'] };
  }

  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const name = pkg.name ?? pkgDir;

  if (!pkg.name || (!pkg.name.startsWith('@gerry-engine/') && pkg.name !== 'create-gerry-game')) {
    errors.push(`Unexpected package name '${pkg.name}'`);
  }
  if (pkg.type !== 'module') {
    errors.push(`Expected "type": "module", got '${pkg.type}'`);
  }
  if (pkg.license !== 'MIT') {
    errors.push(`Expected "license": "MIT", got '${pkg.license}'`);
  }
  if (pkg.repository?.url !== EXPECTED_REPO_URL) {
    errors.push(`Expected repository.url '${EXPECTED_REPO_URL}', got '${pkg.repository?.url}'`);
  }
  if (pkg.scripts?.postinstall || pkg.scripts?.preinstall || pkg.scripts?.install) {
    errors.push('Install/postinstall lifecycle scripts are forbidden.');
  }

  // publishConfig checks
  if (!pkg.publishConfig || typeof pkg.publishConfig !== 'object') {
    errors.push('Missing "publishConfig".');
  } else {
    if (pkg.publishConfig.access !== 'public') {
      errors.push(`publishConfig.access must be "public", got '${pkg.publishConfig.access}'.`);
    }
    if (pkg.publishConfig.provenance !== true) {
      errors.push(`publishConfig.provenance must be true, got '${String(pkg.publishConfig.provenance)}'.`);
    }
  }

  // Effective published exports, main, types
  const effectiveExports = pkg.publishConfig?.exports ?? pkg.exports;
  const effectiveMain = pkg.publishConfig?.main ?? pkg.main;
  const effectiveTypes = pkg.publishConfig?.types ?? pkg.types;

  const allowMissingDist = Boolean(options.allowMissingDist);
  const shouldRequireTargetOnDisk = (target) => !allowMissingDist || !isDistRelativeTarget(target);

  if (!effectiveExports || typeof effectiveExports !== 'object' || !effectiveExports['.']) {
    errors.push('Missing "exports" map with "." entry.');
  } else {
    const targets = extractExportTargets(effectiveExports);
    for (const target of targets) {
      if (!shouldRequireTargetOnDisk(target)) continue;
      if (!matchesExportTarget(pkgDir, target)) {
        errors.push(`Export target '${target}' does not exist on disk.`);
      }
    }
  }

  if (!effectiveTypes || typeof effectiveTypes !== 'string') {
    errors.push('Missing "types" declaration entrypoint.');
  } else if (shouldRequireTargetOnDisk(effectiveTypes) && !existsSync(resolve(pkgDir, effectiveTypes))) {
    errors.push(`Types file '${effectiveTypes}' does not exist on disk.`);
  }

  if (effectiveMain && shouldRequireTargetOnDisk(effectiveMain) && !existsSync(resolve(pkgDir, effectiveMain))) {
    errors.push(`Main entrypoint '${effectiveMain}' does not exist on disk.`);
  }

  if (pkg.bin && typeof pkg.bin === 'object') {
    for (const [binName, binPath] of Object.entries(pkg.bin)) {
      if (shouldRequireTargetOnDisk(binPath) && !existsSync(resolve(pkgDir, binPath))) {
        errors.push(`Bin '${binName}' target '${binPath}' does not exist on disk.`);
      }
    }
  }

  // files array + license/notices checks
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    errors.push('Missing "files" whitelist array in package.json.');
  } else {
    const fileSet = new Set(pkg.files);
    for (const notice of REQUIRED_NOTICES) {
      if (!fileSet.has(notice)) {
        errors.push(`"files" must include '${notice}'.`);
      }
      if (!options.allowMissingNotices && !existsSync(resolve(pkgDir, notice))) {
        errors.push(`Required notice file '${notice}' is missing in '${pkgDir}'.`);
      }
    }
  }

  // Check dist/ safety if dist/ exists
  const distDir = resolve(pkgDir, 'dist');
  if (existsSync(distDir)) {
    try {
      assertCleanDistOutput(distDir);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return { name, pkgDir, ok: errors.length === 0, errors };
}

export function verifyPackages({
  repoRoot = DEFAULT_REPO_ROOT,
  packageNames = null,
  includePrivate = false,
  allowMissingNotices = false,
  allowMissingDist = false,
} = {}) {
  const packagesDir = resolve(repoRoot, 'packages');
  const results = [];

  for (const entry of readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory()) continue;
    const pkgDir = resolve(packagesDir, entry.name);
    const pkgJsonPath = resolve(pkgDir, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));

    if (packageNames && packageNames.length > 0) {
      if (!packageNames.includes(entry.name) && !packageNames.includes(pkg.name)) {
        continue;
      }
    } else if (!includePrivate && pkg.private === true) {
      continue;
    }

    results.push(verifySinglePackage(pkgDir, { allowMissingNotices, allowMissingDist }));
  }

  const cliSelected =
    !packageNames ||
    packageNames.length === 0 ||
    packageNames.includes('cli') ||
    packageNames.includes('@gerry-engine/cli');
  if (cliSelected && existsSync(resolve(repoRoot, 'tools/asset-cooker/cli.mjs'))) {
    const cookerExists = existsSync(resolve(repoRoot, 'packages/cli/cooker'));
    if (!allowMissingDist || cookerExists) {
      const parity = verifyCliCookerParity(repoRoot);
      if (!parity.ok) {
        const cliResult = results.find((r) => r.name === '@gerry-engine/cli');
        if (cliResult) {
          cliResult.errors.push(...parity.errors);
          cliResult.ok = false;
        } else {
          results.push({
            name: '@gerry-engine/cli',
            pkgDir: resolve(packagesDir, 'cli'),
            ok: false,
            errors: [...parity.errors],
          });
        }
      }
    }
  }

  const ok = results.every((r) => r.ok);
  return { ok, count: results.length, results };
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    packages: [],
    includePrivate: false,
    allowMissingNotices: false,
    allowMissingDist: false,
    json: false,
    help: false,
  };
  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--all' || raw === '--include-private') opts.includePrivate = true;
    else if (raw === '--allow-missing-notices') opts.allowMissingNotices = true;
    else if (raw === '--allow-missing-dist') opts.allowMissingDist = true;
    else if (raw === '--json') opts.json = true;
    else if (raw === '--root' || raw.startsWith('--root=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      opts.root = resolve(val);
    } else if (raw === '--packages' || raw.startsWith('--packages=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --packages');
      opts.packages.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown argument '${raw}'.`);
    }
  }
  return opts;
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node scripts/verify-packages.mjs [--packages a,b] [--all] [--allow-missing-notices] [--allow-missing-dist] [--json]',
      );
      process.exit(0);
    }
    const report = verifyPackages({
      repoRoot: opts.root,
      packageNames: opts.packages.length > 0 ? opts.packages : null,
      includePrivate: opts.includePrivate,
      allowMissingNotices: opts.allowMissingNotices,
      allowMissingDist: opts.allowMissingDist,
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const item of report.results) {
        if (item.ok) {
          console.log(`[verify-packages] OK: ${item.name}`);
        } else {
          console.error(`[verify-packages] FAIL: ${item.name}`);
          for (const err of item.errors) console.error(`  - ${err}`);
        }
      }
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(`[verify-packages] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
