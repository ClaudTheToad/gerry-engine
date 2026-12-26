#!/usr/bin/env node
/**
 * Repository publication configurator for 3.engine (Node >= 22, zero dependencies).
 *
 * Atomically replaces repository owner/name placeholders, CODEOWNERS handles, and
 * private security/conduct contact emails across all repository manifests, docs,
 * and GitHub templates, removes maintainer placeholder callouts, and verifies
 * zero placeholders remain.
 *
 * Usage:
 *   node scripts/configure-repo.mjs --owner <github-org-or-user> --repo <repo-name> --email <contact-email> [--dry-run]
 *   node scripts/configure-repo.mjs --check
 *   node scripts/configure-repo.mjs --help
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

// Construct sentinel needles dynamically so this script never triggers raw repo scans on itself.
const SLUG_NEEDLE = ['OWNER', '3.engine'].join('/');
const HANDLE_NEEDLE = ['@', 'OWNER'].join('');
const CONDUCT_EMAIL_NEEDLE = ['conduct', 'example.invalid'].join('@');
const SECURITY_EMAIL_NEEDLE = ['security', 'example.invalid'].join('@');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  'coverage',
  'test-results',
  'playwright-report',
  'blob-report',
  'release-dist',
]);

const SKIP_FILES = new Set([
  'Cargo.lock',
  'pnpm-lock.yaml',
  'scripts/configure-repo.mjs',
]);

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.ico',
  '.wasm',
  '.ktx2',
  '.glb',
  '.woff2',
  '.gz',
  '.zip',
  '.tsbuildinfo',
]);

const MAINTAINER_NOTE_FILES = new Set(['README.md', 'CONTRIBUTING.md']);
const MAINTAINER_NOTE_RE = /^> \*\*Maintainer Note:\*\*[^\r\n]*\r?\n(?:\r?\n)?/gm;
const CONFIGURED_NOTE_RE = /\s*\*\(configured before publication via\s+`scripts\/configure-repo\.mjs`\)\*/g;
const CODEOWNERS_SETUP_RE = /^# Run `node scripts\/configure-repo\.mjs[^\r\n]*\r?\n# before publishing[^\r\n]*\r?\n/gm;
const HANDLE_RE = new RegExp(`${HANDLE_NEEDLE}\\b`, 'g');

function printHelp() {
  console.log(`3.engine Repository Configurator

Usage:
  node scripts/configure-repo.mjs --owner <owner> --repo <repo> --email <email> [--dry-run]
  node scripts/configure-repo.mjs --check
  node scripts/configure-repo.mjs --help

Options:
  --owner <owner>   GitHub organization or username (e.g. acme)
  --repo <repo>     GitHub repository name (e.g. 3.engine)
  --email <email>   Private maintainer email for Code of Conduct & Security contact
  --dry-run         Preview all replacements and run post-flight verification without writing files
  --check           Verify zero publication placeholders remain (exits 1 if any are found)`);
}

function parseArgs(argv) {
  const opts = {
    owner: '',
    repo: '',
    email: '',
    dryRun: false,
    check: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--owner' && argv[i + 1]) {
      opts.owner = argv[++i];
    } else if (arg === '--repo' && argv[i + 1]) {
      opts.repo = argv[++i];
    } else if (arg === '--email' && argv[i + 1]) {
      opts.email = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function validateInputs(opts) {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(opts.owner)) {
    throw new Error(`Invalid --owner '${opts.owner}'. Must be a valid GitHub handle (1-39 chars).`);
  }
  if (opts.owner.toUpperCase() === 'OWNER') {
    throw new Error(`--owner cannot be the literal placeholder '${opts.owner}'.`);
  }
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(opts.repo)) {
    throw new Error(`Invalid --repo '${opts.repo}'. Must be a valid GitHub repository name.`);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(opts.email) || opts.email.toLowerCase().endsWith('.invalid')) {
    throw new Error(`Invalid --email '${opts.email}'. Provide a real private maintainer email.`);
  }
}

function collectTextFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absPath = resolve(dir, entry.name);
    const relPath = relative(REPO_ROOT, absPath).replace(/\\/g, '/');

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectTextFiles(absPath, acc);
      continue;
    }

    if (SKIP_FILES.has(relPath)) continue;
    if (BINARY_EXTS.has(extname(entry.name).toLowerCase())) continue;

    const st = statSync(absPath);
    if (st.size > 2 * 1024 * 1024) continue;
    acc.push({ absPath, relPath });
  }
  return acc;
}

function findRemainingPlaceholders(relPath, content) {
  const hits = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      line.includes(SLUG_NEEDLE) ||
      HANDLE_RE.test(line) ||
      line.includes(CONDUCT_EMAIL_NEEDLE) ||
      line.includes(SECURITY_EMAIL_NEEDLE)
    ) {
      HANDLE_RE.lastIndex = 0;
      hits.push(`${relPath}:${i + 1}: ${line.trim()}`);
    }
    HANDLE_RE.lastIndex = 0;
  }
  return hits;
}

function transformContent(relPath, content, opts) {
  let updated = content;
  let replacements = 0;
  const targetSlug = `${opts.owner}/${opts.repo}`;

  if (MAINTAINER_NOTE_FILES.has(relPath)) {
    const stripped = updated.replace(MAINTAINER_NOTE_RE, () => {
      replacements++;
      return '';
    });
    updated = stripped;
  }

  if (relPath === '.github/CODEOWNERS') {
    updated = updated.replace(CODEOWNERS_SETUP_RE, () => {
      replacements++;
      return '';
    });
  }

  if (CONFIGURED_NOTE_RE.test(updated)) {
    CONFIGURED_NOTE_RE.lastIndex = 0;
    updated = updated.replace(CONFIGURED_NOTE_RE, () => {
      replacements++;
      return '';
    });
  }
  CONFIGURED_NOTE_RE.lastIndex = 0;

  if (updated.includes(SLUG_NEEDLE)) {
    const parts = updated.split(SLUG_NEEDLE);
    replacements += parts.length - 1;
    updated = parts.join(targetSlug);
  }

  if (HANDLE_RE.test(updated)) {
    HANDLE_RE.lastIndex = 0;
    updated = updated.replace(HANDLE_RE, () => {
      replacements++;
      return `@${opts.owner}`;
    });
  }

  if (updated.includes(CONDUCT_EMAIL_NEEDLE)) {
    const parts = updated.split(CONDUCT_EMAIL_NEEDLE);
    replacements += parts.length - 1;
    updated = parts.join(opts.email);
  }

  if (updated.includes(SECURITY_EMAIL_NEEDLE)) {
    const parts = updated.split(SECURITY_EMAIL_NEEDLE);
    replacements += parts.length - 1;
    updated = parts.join(opts.email);
  }

  return { updated, replacements };
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const files = collectTextFiles(REPO_ROOT).sort((a, b) => a.relPath.localeCompare(b.relPath));

  if (opts.check) {
    const remaining = [];
    for (const file of files) {
      const content = readFileSync(file.absPath, 'utf8');
      remaining.push(...findRemainingPlaceholders(file.relPath, content));
    }
    if (remaining.length > 0) {
      console.error(`[configure-repo] Found ${remaining.length} unresolved publication placeholder(s):`);
      for (const hit of remaining) console.error(`  ${hit}`);
      process.exit(1);
    }
    console.log('[configure-repo] OK: zero publication placeholders remain.');
    process.exit(0);
  }

  validateInputs(opts);

  const plannedChanges = [];
  const remainingAfter = [];

  for (const file of files) {
    const original = readFileSync(file.absPath, 'utf8');
    const { updated, replacements } = transformContent(file.relPath, original, opts);
    if (updated !== original) {
      plannedChanges.push({
        absPath: file.absPath,
        relPath: file.relPath,
        replacements,
        updated: updated.replace(/\r\n/g, '\n'),
      });
    }
    remainingAfter.push(...findRemainingPlaceholders(file.relPath, updated));
  }

  if (remainingAfter.length > 0) {
    console.error(`[configure-repo] Aborting: ${remainingAfter.length} placeholder(s) would remain:`);
    for (const hit of remainingAfter) console.error(`  ${hit}`);
    process.exit(1);
  }

  if (!opts.dryRun) {
    for (const change of plannedChanges) {
      writeFileSync(change.absPath, change.updated, 'utf8');
    }
  }

  const totalReplacements = plannedChanges.reduce((sum, c) => sum + c.replacements, 0);
  console.log(
    JSON.stringify(
      {
        mode: opts.dryRun ? 'dry-run' : 'applied',
        slug: `${opts.owner}/${opts.repo}`,
        codeowner: `@${opts.owner}`,
        email: opts.email,
        filesChanged: plannedChanges.length,
        totalReplacements,
        remainingPlaceholders: 0,
        files: plannedChanges.map((c) => ({ file: c.relPath, replacements: c.replacements })),
      },
      null,
      2,
    ),
  );
} catch (err) {
  console.error(`[configure-repo] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
