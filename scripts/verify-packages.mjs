#!/usr/bin/env node
/**
 * Validates npm package publishability across `packages/*`:
 * - `exports`, `types`, `files`, `publishConfig` (`access: "public"`, `provenance: true`)
 * - `LICENSE-MIT`, `LICENSE-APACHE`, `THIRD_PARTY_NOTICES.md` presence and `files` inclusion
 * - Effective entrypoints (`main`, `types`, `bin`, `exports`) exist on disk
 * - Zero `postinstall` scripts and zero `?worker&url` / base64 Wasm inside `dist/`
 *
 * Usage:
 *   node scripts/verify-packages.mjs [--packages a,b] [--all] [--allow-missing-notices] [--allow-missing-dist] [--json]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCleanDistOutput } from './build-packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

const EXPECTED_REPO_URL = 'https://github.com/alexandrecoutu82-source/gerry-engine.git';
const REQUIRED_NOTICES = ['LICENSE-MIT', 'LICENSE-APACHE', 'THIRD_PARTY_NOTICES.md'];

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
  if (pkg.license !== 'Apache-2.0 OR MIT') {
    errors.push(`Expected "license": "Apache-2.0 OR MIT", got '${pkg.license}'`);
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
      const absTarget = resolve(pkgDir, target);
      if (!existsSync(absTarget)) {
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
