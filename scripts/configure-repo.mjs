#!/usr/bin/env node
/**
 * Repository publication configurator for Gerry Engine (Node >= 22, zero dependencies).
 *
 * Atomically replaces repository owner/name placeholders, CODEOWNERS handles/teams, and
 * private security/conduct contact emails across all repository manifests, docs,
 * and GitHub templates, removes maintainer placeholder callouts, and verifies
 * zero placeholders remain.
 *
 * Usage:
 *   node scripts/configure-repo.mjs --owner <github-org-or-user> --repo <repo-name> --email <contact-email> [--codeowners @org/team] [--security-email <email>] [--conduct-email <email>] [--dry-run] [--allow-noop]
 *   node scripts/configure-repo.mjs --check [--expected-repo <owner/repo>]
 *   node scripts/configure-repo.mjs --help
 */
import { readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

// Construct sentinel needles dynamically so this script never triggers raw repo scans on itself.
const SLUG_NEEDLES = [
  ['OWNER', 'gerry-engine'].join('/'),
  ['OWNER', '3.engine'].join('/'),
];
const PAGES_DEMO_NEEDLES = [
  [['OWNER', 'github', 'io'].join('.'), 'gerry-engine'].join('/'),
  [['OWNER', 'github', 'io'].join('.'), '3.engine'].join('/'),
];
const HANDLE_NEEDLE = ['@', 'OWNER'].join('');
const CONDUCT_EMAIL_NEEDLE = ['conduct', 'example.invalid'].join('@');
const SECURITY_EMAIL_NEEDLE = ['security', 'example.invalid'].join('@');

const SKIP_DIRS = new Set([
  '.git',
  '.pnpm-store',
  '.venv',
  'node_modules',
  'target',
  'dist',
  'build',
  'coverage',
  'test-results',
  'playwright-report',
  'blob-report',
  'release-dist',
  'stage-wasm',
  'stage-sandbox',
  'stage-template',
]);

const SKIP_REL_DIRS = new Set(['playwright/.cache']);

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

const GITHUB_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_TEAM_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
// Strict email regex excluding whitespace and markdown-breaking characters (` * ) ( [ ] < > \ ")
const SAFE_EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'+/=?^_{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

const RESERVED_EMAIL_TLDS = ['.invalid', '.test', '.localhost', '.example'];
const RESERVED_EMAIL_DOMAINS = ['example.com', 'example.org', 'example.net'];

function printHelp() {
  console.log(`Gerry Engine Repository Configurator

Usage:
  node scripts/configure-repo.mjs --owner <owner> --repo <repo> --email <email> [options]
  node scripts/configure-repo.mjs --check [--expected-repo <owner/repo>]
  node scripts/configure-repo.mjs --help

Options:
  --owner <owner>               GitHub organization or username (1-39 chars, no leading/trailing/double '-')
  --repo <repo>                 GitHub repository name (e.g. gerry-engine)
  --email <email>               Private maintainer email for Code of Conduct & Security contact
  --security-email <email>      Optional override for SECURITY.md contact email
  --conduct-email <email>       Optional override for CODE_OF_CONDUCT.md contact email
  --codeowners <handle|team>    Optional CODEOWNERS owner (e.g. @acme or @acme/engine-maintainers)
  --expected-repo <owner/repo>  Verify zero owner/repo drift against <owner/repo> during --check (defaults to GITHUB_REPOSITORY in CI)
  --root <dir>                  Optional repository root override (defaults to workspace root)
  --dry-run                     Preview all replacements and run post-flight verification without writing files
  --allow-noop                  Allow exit 0 when zero placeholders match (e.g. idempotent re-runs)
  --check                       Verify zero publication placeholders remain (exits 1 if any are found)`);
}

function readOptionValue(argv, index, flagName, inlineValue) {
  const val = inlineValue !== undefined ? inlineValue : argv[index + 1];
  if (val === undefined || val === '' || val.startsWith('-')) {
    throw new Error(`Missing or invalid value for ${flagName}`);
  }
  return { val, consumedNext: inlineValue === undefined };
}

export function parseArgs(argv) {
  const opts = {
    owner: '',
    repo: '',
    email: '',
    securityEmail: '',
    conductEmail: '',
    codeowners: '',
    expectedRepo: '',
    root: DEFAULT_REPO_ROOT,
    rootOverridden: false,
    dryRun: false,
    allowNoop: false,
    check: false,
    help: false,
  };

  let startIdx = 0;
  // Defensively skip a leading `--` forwarded literally by pnpm 7-10 on Bash/Zsh/cmd.exe
  if (argv[0] === '--') {
    startIdx = 1;
  }

  for (let i = startIdx; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (raw === '--allow-noop') {
      opts.allowNoop = true;
      continue;
    }
    if (raw === '--check') {
      opts.check = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;

    const assign = (key) => {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts[key] = val;
      if (consumedNext) i++;
    };

    if (flag === '--owner') {
      assign('owner');
    } else if (flag === '--repo') {
      assign('repo');
    } else if (flag === '--email') {
      assign('email');
    } else if (flag === '--security-email') {
      assign('securityEmail');
    } else if (flag === '--conduct-email') {
      assign('conductEmail');
    } else if (flag === '--codeowners') {
      assign('codeowners');
    } else if (flag === '--expected-repo') {
      assign('expectedRepo');
    } else if (flag === '--root') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts.root = resolve(val);
      opts.rootOverridden = true;
      if (consumedNext) i++;
    } else {
      throw new Error(`Unknown or incomplete argument: ${raw}`);
    }
  }
  return opts;
}

function validateRealEmail(label, email) {
  if (!SAFE_EMAIL_RE.test(email)) {
    throw new Error(`Invalid ${label} '${email}'. Provide a real private maintainer email without special markdown characters.`);
  }
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  for (const tld of RESERVED_EMAIL_TLDS) {
    if (domain.endsWith(tld)) {
      throw new Error(`Invalid ${label} '${email}'. Reserved placeholder TLD '${tld}' is not allowed.`);
    }
  }
  for (const reserved of RESERVED_EMAIL_DOMAINS) {
    if (domain === reserved || domain.endsWith(`.${reserved}`)) {
      throw new Error(`Invalid ${label} '${email}'. RFC 2606 placeholder domain '${reserved}' is not allowed.`);
    }
  }
}

export function validateInputs(opts) {
  if (!GITHUB_HANDLE_RE.test(opts.owner)) {
    throw new Error(
      `Invalid --owner '${opts.owner}'. Must be a valid GitHub handle (1-39 alphanumeric/single-hyphen chars, no leading/trailing/double '-').`,
    );
  }
  if (opts.owner.toUpperCase() === 'OWNER') {
    throw new Error(`--owner cannot be the literal placeholder '${opts.owner}'.`);
  }
  if (!GITHUB_REPO_RE.test(opts.repo) || opts.repo === '.' || opts.repo === '..') {
    throw new Error(`Invalid --repo '${opts.repo}'. Must be a valid GitHub repository name (not '.' or '..').`);
  }

  let normalizedCodeowners = `@${opts.owner}`;
  if (opts.codeowners) {
    const bare = opts.codeowners.startsWith('@') ? opts.codeowners.slice(1) : opts.codeowners;
    const slashIdx = bare.indexOf('/');
    if (slashIdx === -1) {
      if (!GITHUB_HANDLE_RE.test(bare) || bare.toUpperCase() === 'OWNER') {
        throw new Error(`Invalid --codeowners '${opts.codeowners}'. Expected @user or @org/team.`);
      }
    } else {
      const org = bare.slice(0, slashIdx);
      const team = bare.slice(slashIdx + 1);
      if (
        team.includes('/') ||
        !GITHUB_HANDLE_RE.test(org) ||
        org.toUpperCase() === 'OWNER' ||
        !GITHUB_TEAM_SLUG_RE.test(team)
      ) {
        throw new Error(`Invalid --codeowners '${opts.codeowners}'. Expected @user or @org/team.`);
      }
    }
    normalizedCodeowners = `@${bare}`;
  }

  const securityEmail = opts.securityEmail || opts.email;
  const conductEmail = opts.conductEmail || opts.email;
  if (!securityEmail) {
    throw new Error('Missing required --email (or --security-email and --conduct-email).');
  }
  if (!conductEmail) {
    throw new Error('Missing required --email (or both --security-email and --conduct-email).');
  }
  validateRealEmail(opts.securityEmail ? '--security-email' : '--email', securityEmail);
  validateRealEmail(opts.conductEmail ? '--conduct-email' : '--email', conductEmail);

  return {
    ...opts,
    codeowners: normalizedCodeowners,
    securityEmail,
    conductEmail,
  };
}

export function collectTextFiles(dir, repoRoot = dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absPath = resolve(dir, entry.name);
    const relPath = relative(repoRoot, absPath).replace(/\\/g, '/');

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_REL_DIRS.has(relPath)) continue;
      collectTextFiles(absPath, repoRoot, acc);
      continue;
    }

    if (!entry.isFile()) continue;
    if (SKIP_FILES.has(relPath)) continue;
    if (BINARY_EXTS.has(extname(entry.name).toLowerCase())) continue;

    const st = statSync(absPath);
    if (st.size > 2 * 1024 * 1024) continue;
    acc.push({ absPath, relPath });
  }
  return acc;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function validateExpectedRepo(expectedRepo) {
  const parts = expectedRepo.split('/');
  if (parts.length !== 2) {
    throw new Error(`Invalid --expected-repo '${expectedRepo}'. Expected '<owner>/<repo>'.`);
  }
  const [owner, repo] = parts;
  if (!GITHUB_HANDLE_RE.test(owner) || owner.toUpperCase() === 'OWNER') {
    throw new Error(
      `Invalid owner in --expected-repo '${expectedRepo}'. Must be a valid GitHub handle.`,
    );
  }
  if (!GITHUB_REPO_RE.test(repo) || repo === '.' || repo === '..') {
    throw new Error(
      `Invalid repo in --expected-repo '${expectedRepo}'. Must be a valid GitHub repository name.`,
    );
  }
  return { owner, repo, slug: `${owner}/${repo}` };
}

const LOCAL_REPO_PREFIXES = new Set([
  'crates',
  'plugins',
  'plugin',
  'packages',
  'apps',
  'tools',
  'examples',
  'docs',
  'target',
  'release-dist',
  'stage-wasm',
  'stage-sandbox',
  'stage-template',
]);

export function findExpectedRepoDrift(files, expectedRepo) {
  const { owner, repo, slug } = validateExpectedRepo(expectedRepo);
  const expectedPagesOwner = owner.toLowerCase();
  const escapedRepo = escapeRegExp(repo);
  const expectedGitUrl = `https://github.com/${slug}.git`;
  const expectedHttpsUrl = `https://github.com/${slug}`;
  const expectedHomepage = `https://${expectedPagesOwner}.github.io/${repo}/`;
  const expectedIssuesUrl = `https://github.com/${slug}/issues`;

  const ghUrlRe = new RegExp(
    `https?:\\/\\/github\\.com\\/([A-Za-z0-9-]+)\\/${escapedRepo}(?![A-Za-z0-9._-])`,
    'g',
  );
  const pagesUrlRe = new RegExp(
    `([A-Za-z0-9-]+)\\.github\\.io\\/${escapedRepo}(?![A-Za-z0-9._-])`,
    'gi',
  );
  const cliOrConfigSlugRe = new RegExp(
    `(?:--repo|--signer-workflow|"(?:repo|signerWorkflow)"\\s*:\\s*|DEFAULT_REPO(?:_SLUG)?\\s*=\\s*|DEFAULT_SIGNER_WORKFLOW\\s*=\\s*)["'\`]?([A-Za-z0-9-]+)\\/${escapedRepo}(?![A-Za-z0-9._-])`,
    'g',
  );
  const backtickSlugRe = new RegExp(
    `\`([A-Za-z0-9-]+)\\/${escapedRepo}\``,
    'g',
  );

  const hits = [];
  for (const file of files) {
    const content = readFileSync(file.absPath, 'utf8');
    const rel = file.relPath;

    if (
      rel === 'package.json' ||
      /^packages\/[^/]+\/package\.json$/.test(rel) ||
      /^apps\/[^/]+\/package\.json$/.test(rel)
    ) {
      try {
        const pkg = JSON.parse(content);
        const repoUrl = pkg.repository?.url;
        if (typeof repoUrl === 'string' && repoUrl !== expectedGitUrl && repoUrl !== expectedHttpsUrl) {
          hits.push(`${rel}: repository.url '${repoUrl}' does not match '${expectedGitUrl}'`);
        }
        if (typeof pkg.homepage === 'string' && pkg.homepage !== expectedHomepage && pkg.homepage !== expectedHttpsUrl) {
          hits.push(`${rel}: homepage '${pkg.homepage}' does not match '${expectedHttpsUrl}' or '${expectedHomepage}'`);
        }
        const bugsUrl = pkg.bugs?.url;
        if (typeof bugsUrl === 'string' && bugsUrl !== expectedIssuesUrl) {
          hits.push(`${rel}: bugs.url '${bugsUrl}' does not match '${expectedIssuesUrl}'`);
        }
      } catch {
        // ignore invalid JSON (caught elsewhere)
      }
    } else if (rel.endsWith('/release-manifest.json') || rel === 'release-manifest.json') {
      try {
        const manifest = JSON.parse(content);
        if (typeof manifest.repo === 'string' && manifest.repo !== slug) {
          hits.push(`${rel}: repo '${manifest.repo}' does not match '${slug}'`);
        }
        const expectedWf = `${slug}/.github/workflows/release.yml`;
        if (typeof manifest.signerWorkflow === 'string' && manifest.signerWorkflow !== expectedWf) {
          hits.push(`${rel}: signerWorkflow '${manifest.signerWorkflow}' does not match '${expectedWf}'`);
        }
      } catch {
        // ignore invalid JSON
      }
    }

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const [re, allowLocalPrefix] of [
        [ghUrlRe, false],
        [cliOrConfigSlugRe, false],
        [backtickSlugRe, true],
      ]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line)) !== null) {
          if (m[1] !== owner && (!allowLocalPrefix || !LOCAL_REPO_PREFIXES.has(m[1]))) {
            hits.push(`${rel}:${i + 1}: owner drift '${m[1]}/${repo}' (expected '${slug}')`);
          }
        }
      }
      pagesUrlRe.lastIndex = 0;
      let pm;
      while ((pm = pagesUrlRe.exec(line)) !== null) {
        if (pm[1].toLowerCase() !== expectedPagesOwner) {
          hits.push(
            `${rel}:${i + 1}: Pages owner drift '${pm[1]}.github.io/${repo}' (expected '${expectedPagesOwner}.github.io/${repo}')`,
          );
        }
      }
    }
  }
  return hits;
}

export function findRemainingPlaceholders(relPath, content) {
  const hits = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    HANDLE_RE.lastIndex = 0;
    if (
      SLUG_NEEDLES.some((needle) => line.includes(needle)) ||
      PAGES_DEMO_NEEDLES.some((needle) => line.includes(needle)) ||
      HANDLE_RE.test(line) ||
      line.includes(CONDUCT_EMAIL_NEEDLE) ||
      line.includes(SECURITY_EMAIL_NEEDLE)
    ) {
      hits.push(`${relPath}:${i + 1}: ${line.trim()}`);
    }
    HANDLE_RE.lastIndex = 0;
  }
  return hits;
}

export function transformContent(relPath, content, opts) {
  let updated = content;
  let replacements = 0;
  const targetSlug = `${opts.owner}/${opts.repo}`;
  const targetPagesDemo = `${opts.owner.toLowerCase()}.github.io/${opts.repo}`;
  const codeowners = opts.codeowners || `@${opts.owner}`;
  const securityEmail = opts.securityEmail || opts.email;
  const conductEmail = opts.conductEmail || opts.email;

  if (MAINTAINER_NOTE_FILES.has(relPath)) {
    updated = updated.replace(MAINTAINER_NOTE_RE, () => {
      replacements++;
      return '';
    });
  }

  if (relPath === '.github/CODEOWNERS') {
    updated = updated.replace(CODEOWNERS_SETUP_RE, () => {
      replacements++;
      return '';
    });
  }

  CONFIGURED_NOTE_RE.lastIndex = 0;
  if (CONFIGURED_NOTE_RE.test(updated)) {
    CONFIGURED_NOTE_RE.lastIndex = 0;
    updated = updated.replace(CONFIGURED_NOTE_RE, () => {
      replacements++;
      return '';
    });
  }
  CONFIGURED_NOTE_RE.lastIndex = 0;

  for (const slugNeedle of SLUG_NEEDLES) {
    if (updated.includes(slugNeedle)) {
      const parts = updated.split(slugNeedle);
      replacements += parts.length - 1;
      updated = parts.join(targetSlug);
    }
  }

  for (const pagesDemoNeedle of PAGES_DEMO_NEEDLES) {
    if (updated.includes(pagesDemoNeedle)) {
      const parts = updated.split(pagesDemoNeedle);
      replacements += parts.length - 1;
      updated = parts.join(targetPagesDemo);
    }
  }

  HANDLE_RE.lastIndex = 0;
  if (HANDLE_RE.test(updated)) {
    HANDLE_RE.lastIndex = 0;
    updated = updated.replace(HANDLE_RE, () => {
      replacements++;
      return codeowners;
    });
  }
  HANDLE_RE.lastIndex = 0;

  if (updated.includes(CONDUCT_EMAIL_NEEDLE)) {
    const parts = updated.split(CONDUCT_EMAIL_NEEDLE);
    replacements += parts.length - 1;
    updated = parts.join(conductEmail);
  }

  if (updated.includes(SECURITY_EMAIL_NEEDLE)) {
    const parts = updated.split(SECURITY_EMAIL_NEEDLE);
    replacements += parts.length - 1;
    updated = parts.join(securityEmail);
  }

  if (relPath === 'README.md') {
    for (const defaultRepo of ['gerry-engine', '3.engine']) {
      if (opts.repo === defaultRepo) continue;
      const repoFlagNeedle = `--repo ${defaultRepo}`;
      if (updated.includes(repoFlagNeedle)) {
        const parts = updated.split(repoFlagNeedle);
        replacements += parts.length - 1;
        updated = parts.join(`--repo ${opts.repo}`);
      }
    }
  }

  return { updated, replacements };
}

export function atomicWriteFile(absPath, content) {
  const dir = dirname(absPath);
  const name = basename(absPath);
  const tmpPath = resolve(dir, `.${name}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);

  writeFileSync(tmpPath, content, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      renameSync(tmpPath, absPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err === 'object' ? err.code : '';
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        // Brief synchronous backoff for transient Windows AV / indexer locks
        const waitUntil = Date.now() + 25 * (attempt + 1);
        while (Date.now() < waitUntil) {
          // spin briefly
        }
        continue;
      }
      break;
    }
  }
  try {
    unlinkSync(tmpPath);
  } catch {
    // ignore cleanup failure
  }
  throw lastErr;
}

export function runConfigureRepo(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return { exitCode: 0, mode: 'help' };
  }

  const repoRoot = opts.root;
  const files = collectTextFiles(repoRoot, repoRoot).sort((a, b) => a.relPath.localeCompare(b.relPath));

  if (opts.check) {
    const remaining = [];
    for (const file of files) {
      const content = readFileSync(file.absPath, 'utf8');
      remaining.push(...findRemainingPlaceholders(file.relPath, content));
    }

    const rawExpectedRepo =
      opts.expectedRepo || (!opts.rootOverridden ? (process.env.GITHUB_REPOSITORY ?? '') : '');
    const drift = rawExpectedRepo ? findExpectedRepoDrift(files, rawExpectedRepo) : [];

    if (remaining.length > 0 || drift.length > 0) {
      if (remaining.length > 0) {
        console.error(`[configure-repo] Found ${remaining.length} unresolved publication placeholder(s):`);
        for (const hit of remaining) console.error(`  ${hit}`);
      }
      if (drift.length > 0) {
        console.error(
          `[configure-repo] Found ${drift.length} owner/repository drift violation(s) against '${rawExpectedRepo}':`,
        );
        for (const hit of drift) console.error(`  ${hit}`);
      }
      return { exitCode: 1, mode: 'check', remaining, drift };
    }
    console.log(
      rawExpectedRepo
        ? `[configure-repo] OK: zero publication placeholders or owner drift remain for '${rawExpectedRepo}'.`
        : '[configure-repo] OK: zero publication placeholders remain.',
    );
    return { exitCode: 0, mode: 'check', remaining: [], drift: [] };
  }

  const validated = validateInputs(opts);
  const plannedChanges = [];
  const remainingAfter = [];

  for (const file of files) {
    const original = readFileSync(file.absPath, 'utf8');
    const { updated, replacements } = transformContent(file.relPath, original, validated);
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
    return { exitCode: 1, mode: validated.dryRun ? 'dry-run' : 'applied', remainingAfter };
  }

  const totalReplacements = plannedChanges.reduce((sum, c) => sum + c.replacements, 0);
  if (totalReplacements === 0) {
    const noopSummary = {
      mode: validated.dryRun ? 'dry-run' : 'applied',
      slug: `${validated.owner}/${validated.repo}`,
      codeowner: validated.codeowners,
      securityEmail: validated.securityEmail,
      conductEmail: validated.conductEmail,
      filesChanged: 0,
      totalReplacements: 0,
      remainingPlaceholders: 0,
      files: [],
    };
    if (!validated.allowNoop) {
      console.error(
        '[configure-repo] Zero publication placeholders matched (repository may already be configured). Pass --allow-noop to succeed without changes.',
      );
      return { exitCode: 1, ...noopSummary };
    }
    console.error('[configure-repo] Warning: zero publication placeholders matched; no files changed.');
    console.log(JSON.stringify(noopSummary, null, 2));
    return { exitCode: 0, ...noopSummary };
  }

  if (!validated.dryRun) {
    for (const change of plannedChanges) {
      atomicWriteFile(change.absPath, change.updated);
    }
  }

  const summary = {
    mode: validated.dryRun ? 'dry-run' : 'applied',
    slug: `${validated.owner}/${validated.repo}`,
    codeowner: validated.codeowners,
    securityEmail: validated.securityEmail,
    conductEmail: validated.conductEmail,
    filesChanged: plannedChanges.length,
    totalReplacements,
    remainingPlaceholders: 0,
    files: plannedChanges.map((c) => ({ file: c.relPath, replacements: c.replacements })),
  };
  console.log(JSON.stringify(summary, null, 2));
  return { exitCode: 0, ...summary };
}

function isDirectCliExecution() {
  if (!process.argv[1]) return false;
  const a = resolve(process.argv[1]);
  const b = resolve(__filename);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectCliExecution()) {
  try {
    const result = runConfigureRepo(process.argv.slice(2));
    process.exit(result.exitCode);
  } catch (err) {
    console.error(`[configure-repo] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
