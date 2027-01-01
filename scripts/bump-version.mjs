#!/usr/bin/env node
/**
 * Lockstep Version Bumper & Parity Verifier for Gerry Engine (Node >= 22, zero dependencies).
 *
 * Updates and verifies lockstep versions across:
 *   - `Cargo.toml` (`[workspace.package].version` + workspace crate pins in `[workspace.dependencies]`)
 *   - Workspace `package.json` manifests (`package.json`, `packages/<pkg>/package.json`, `apps/<app>/package.json`, `examples/<ex>/package.json`) and `plugins/gerry-engine/plugin.json`
 *   - `@gerry-engine/*` pinned dependency ranges (`"^0.6.5"` / `"0.6.5"`) without touching `"workspace:*"`
 *   - Keeping `packages/create-gerry-game/template/package.json` at `"version": "0.1.0"`
 *   - Embedded CLI / MCP / Template / Example / Harness pins:
 *     `packages/cli/src/wasm.mjs`, `packages/mcp/src/{server.ts,index.ts}`,
 *     `packages/create-gerry-game/template/AGENTS.md`, `packages/create-gerry-game/README.md`,
 *     `examples/lookdev-showcase/{gerry.lock.json,README.md}`, `examples/audio-cdn-codepen/index.html`,
 *     `scripts/build-plugin.mjs`
 *   - `CHANGELOG.md` release section heading (`## [<version>] ...`)
 *
 * Usage:
 *   node scripts/bump-version.mjs <X.Y.Z> [--date <YYYY-MM-DD|Unreleased>] [--dry-run] [--root <dir>]
 *   node scripts/bump-version.mjs --check [<X.Y.Z>] [--root <dir>]
 *   node scripts/bump-version.mjs --help
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SECTION_HEADER_RE = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
const TEMPLATE_PACKAGE_REL = 'packages/create-gerry-game/template/package.json';
const TEMPLATE_EXPECTED_VERSION = '0.1.0';

function printHelp() {
  console.log(`Gerry Engine Lockstep Version Bumper

Usage:
  node scripts/bump-version.mjs <X.Y.Z> [--date <YYYY-MM-DD|Unreleased>] [--dry-run] [--root <dir>]
  node scripts/bump-version.mjs --check [<X.Y.Z>] [--root <dir>]
  node scripts/bump-version.mjs --help

Options:
  <X.Y.Z>         Target semver version (e.g. 0.2.0 or 0.3.0-rc.1)
  --check         Verify Cargo.toml, workspace deps, package.json files, extra pins, template 0.1.0 invariant, and CHANGELOG.md match
  --date <label>  Date label for new CHANGELOG.md heading (defaults to "Unreleased")
  --dry-run       Preview planned version updates without writing files
  --root <dir>    Override repository root (defaults to workspace root)`);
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
    version: '',
    check: false,
    dryRun: false,
    dateLabel: 'Unreleased',
    root: DEFAULT_REPO_ROOT,
    help: false,
  };

  let startIdx = 0;
  if (argv[0] === '--') {
    startIdx = 1;
  }

  for (let i = startIdx; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--check') {
      opts.check = true;
      continue;
    }
    if (raw === '--dry-run') {
      opts.dryRun = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;

    if (flag === '--root') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts.root = resolve(val);
      if (consumedNext) i++;
    } else if (flag === '--date') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts.dateLabel = val;
      if (consumedNext) i++;
    } else if (raw.startsWith('-')) {
      throw new Error(`Unknown or incomplete argument: ${raw}`);
    } else {
      if (opts.version) {
        throw new Error(`Unexpected extra positional argument '${raw}'.`);
      }
      opts.version = raw;
    }
  }

  if (!opts.help) {
    if (!opts.check && !opts.version) {
      throw new Error('Missing required target version <X.Y.Z> (or pass --check).');
    }
    if (opts.version && !SEMVER_RE.test(opts.version)) {
      throw new Error(
        `Invalid semver version '${opts.version}'. Expected X.Y.Z or X.Y.Z-prerelease.`,
      );
    }
  }

  return opts;
}

export function collectPackageManifests(repoRoot) {
  const manifests = [];
  const rootPkg = resolve(repoRoot, 'package.json');
  if (existsSync(rootPkg)) {
    manifests.push({ relPath: 'package.json', absPath: rootPkg });
  }
  for (const parent of ['packages', 'apps', 'examples']) {
    const parentAbs = resolve(repoRoot, parent);
    if (!existsSync(parentAbs)) continue;
    for (const entry of readdirSync(parentAbs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgAbs = resolve(parentAbs, entry.name, 'package.json');
      if (existsSync(pkgAbs)) {
        manifests.push({
          relPath: `${parent}/${entry.name}/package.json`,
          absPath: pkgAbs,
        });
      }
    }
  }
  const pluginJsonAbs = resolve(repoRoot, 'plugins/gerry-engine/plugin.json');
  if (existsSync(pluginJsonAbs)) {
    manifests.push({
      relPath: 'plugins/gerry-engine/plugin.json',
      absPath: pluginJsonAbs,
    });
  }
  return manifests.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function inspectAndTransformCargoToml(content, targetVersion) {
  const parts = content.split(/(\r?\n)/);
  let section = '';
  let workspaceVersion = null;
  const workspaceDeps = [];
  let changed = false;

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const secMatch = SECTION_HEADER_RE.exec(line);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }

    if (section === 'workspace.package') {
      const verMatch = /^(\s*version\s*=\s*")([^"]+)(".*)$/.exec(line);
      if (verMatch) {
        workspaceVersion = verMatch[2];
        if (targetVersion && verMatch[2] !== targetVersion) {
          parts[i] = `${verMatch[1]}${targetVersion}${verMatch[3]}`;
          changed = true;
        }
      }
    } else if (section === 'workspace.dependencies') {
      const depMatch = /^(\s*([A-Za-z0-9_-]+)\s*=\s*\{[^}]*\})/.exec(line);
      if (depMatch) {
        const name = depMatch[2];
        const hasWorkspacePath = /path\s*=\s*["']crates\/[^"']+["']/.test(line);
        const verPropMatch = /(version\s*=\s*["'])([^"']+)(["'])/.exec(line);
        if (hasWorkspacePath && verPropMatch) {
          workspaceDeps.push({ name, version: verPropMatch[2], lineIndex: i / 2 + 1 });
          if (targetVersion && verPropMatch[2] !== targetVersion) {
            parts[i] = line.replace(
              /(version\s*=\s*["'])([^"']+)(["'])/,
              `$1${targetVersion}$3`,
            );
            changed = true;
          }
        }
      }
    }
  }

  return {
    workspaceVersion,
    workspaceDeps,
    updated: changed ? parts.join('') : content,
    changed,
  };
}

export function transformPackageJson(content, targetVersion) {
  const parsed = JSON.parse(content);
  const currentVersion = parsed.version;
  let updated = content;
  let changed = false;

  if (currentVersion !== targetVersion) {
    const versionPropRe = /^([ \t]*"version"\s*:\s*")([^"]*)(")/m;
    if (versionPropRe.test(updated)) {
      const candidate = updated.replace(versionPropRe, `$1${targetVersion}$3`);
      if (JSON.parse(candidate).version === targetVersion) {
        updated = candidate;
        changed = true;
      }
    }
    if (!changed) {
      const eol = updated.includes('\r\n') ? '\r\n' : '\n';
      parsed.version = targetVersion;
      updated = `${JSON.stringify(parsed, null, 2)}${eol}`.replace(/\n/g, eol);
      changed = true;
    }
  }

  // Also bump pinned @gerry-engine/* dependency versions (e.g. "0.6.5" or "^0.6.5"), leaving "workspace:*" & "{{...}}" untouched.
  const depPinRe =
    /("@gerry-engine\/[^"]+"\s*:\s*")([\^~]?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(")/g;
  const withDeps = updated.replace(depPinRe, (full, prefix, rangePrefix, ver, suffix) => {
    if (ver === targetVersion) return full;
    changed = true;
    return `${prefix}${rangePrefix}${targetVersion}${suffix}`;
  });
  updated = withDeps;

  return { currentVersion, updated, changed };
}

export function inspectPackageJsonDepPins(content, expectedVersion) {
  const parsed = JSON.parse(content);
  const mismatches = [];
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = parsed[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const [depName, spec] of Object.entries(deps)) {
      if (!depName.startsWith('@gerry-engine/') || typeof spec !== 'string') continue;
      if (spec.startsWith('workspace:') || spec.includes('{{')) continue;
      const m = /^([\^~]?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(spec.trim());
      if (m && m[2] !== expectedVersion) {
        mismatches.push(`${section}.${depName}=${spec} (expected ${m[1]}${expectedVersion})`);
      }
    }
  }
  return mismatches;
}

const PINNED_TEXT_RULES = [
  {
    relPath: 'packages/cli/src/wasm.mjs',
    label: 'CLI Wasm User-Agent',
    pattern: /(?<prefix>userAgent\s*=\s*['"]gerry-cli\/)(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?<suffix>['"])/g,
  },
  {
    relPath: 'packages/mcp/src/server.ts',
    label: 'MCP server version',
    pattern: /(?<prefix>version\s*:\s*['"])(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?<suffix>['"])/g,
  },
  {
    relPath: 'packages/mcp/src/index.ts',
    label: 'MCP CLI --version literal',
    pattern: /(?<prefix>process\.stdout\.write\(['"])(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?<suffix>\\n['"]\))/g,
  },
  {
    relPath: 'packages/create-gerry-game/template/AGENTS.md',
    label: 'Starter template AGENTS.md version',
    pattern: /(?<prefix>Gerry Engine v)(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g,
  },
  {
    relPath: 'packages/create-gerry-game/README.md',
    label: 'create-gerry-game README version',
    pattern: /(?<prefix>Gerry Engine v)(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g,
  },
  {
    relPath: 'examples/lookdev-showcase/README.md',
    label: 'lookdev-showcase README version',
    pattern: /(?<prefix>Gerry Engine v)(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/g,
  },
  {
    relPath: 'examples/lookdev-showcase/gerry.lock.json',
    label: 'lookdev-showcase gerry.lock.json engine/tag',
    pattern: /(?<prefix>"(?:engine|tag)"\s*:\s*"v?)(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?<suffix>")/g,
  },
  {
    relPath: 'scripts/build-plugin.mjs',
    label: 'HARNESS_TEMPLATES @gerry-engine/mcp pin',
    pattern: /(?<prefix>@gerry-engine\/mcp@)(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=['"])/g,
  },
  {
    relPath: 'scripts/gen-agent-context.mjs',
    label: 'API cheatsheet template version heading',
    pattern: /(?<prefix>Gerry Engine v)(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?<suffix> API Cheatsheet)/g,
  },
];

export function recomputeHtmlInlineCspHashes(html) {
  const importMapMatch = /<script\s+type=["']importmap["']>([\s\S]*?)<\/script>/i.exec(html);
  const moduleMatch = /<script\s+type=["']module["']>([\s\S]*?)<\/script>/i.exec(html);
  if (!importMapMatch && !moduleMatch) return html;

  const sha256B64 = (s) => createHash('sha256').update(s, 'utf8').digest('base64');
  const scriptHashes = [];
  if (importMapMatch) scriptHashes.push(`'sha256-${sha256B64(importMapMatch[1])}'`);
  if (moduleMatch) scriptHashes.push(`'sha256-${sha256B64(moduleMatch[1])}'`);

  return html.replace(
    /(<meta\s+http-equiv=["']Content-Security-Policy["']\s+content=["'])([^"]*)(["'])/i,
    (_full, open, cspBody, close) => {
      const nextCsp = cspBody.replace(/(\bscript-src\b[^;]*)/i, (dir) => {
        const stripped = dir.replace(/\s+'sha256-[^']+'/g, '').trimEnd();
        return `${stripped} ${scriptHashes.join(' ')}`;
      });
      return `${open}${nextCsp}${close}`;
    },
  );
}

export function transformCodepenExampleHtml(content, targetVersion) {
  let changed = false;
  let updated = content.replace(
    /(@gerry-engine\/[a-z0-9-]+@)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g,
    (full, prefix, ver) => {
      if (ver === targetVersion) return full;
      changed = true;
      return `${prefix}${targetVersion}`;
    },
  );
  if (changed) {
    updated = recomputeHtmlInlineCspHashes(updated);
  }
  return { updated, changed };
}

export function transformPinnedTextRule(content, rule, targetVersion) {
  let changed = false;
  const re = new RegExp(rule.pattern.source, rule.pattern.flags);
  const updated = content.replace(re, (...args) => {
    const groups = args.at(-1);
    const prefix = groups?.prefix ?? args[1] ?? '';
    const ver = groups?.ver ?? args[2] ?? '';
    const suffix = groups?.suffix ?? '';
    if (ver === targetVersion) return args[0];
    changed = true;
    return `${prefix}${targetVersion}${suffix}`;
  });
  return { updated, changed };
}

export function inspectPinnedTextRule(content, rule, expectedVersion) {
  const re = new RegExp(rule.pattern.source, rule.pattern.flags);
  const mismatches = [];
  let m;
  while ((m = re.exec(content)) !== null) {
    const ver = m.groups?.ver ?? m[2];
    if (ver !== expectedVersion) {
      mismatches.push(`${rule.relPath} [${rule.label}] (${ver} !== ${expectedVersion})`);
    }
  }
  return mismatches;
}

export function hasChangelogVersion(content, version) {
  const headingRe = new RegExp(`^## \\[${escapeRegExp(version)}\\]`, 'm');
  return headingRe.test(content);
}

export function transformChangelog(content, targetVersion, dateLabel = 'Unreleased') {
  if (hasChangelogVersion(content, targetVersion)) {
    return { updated: content, changed: false };
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const unreleasedRe = /^(## \[Unreleased\][^\r\n]*)/im;
  if (unreleasedRe.test(content)) {
    const updated = content.replace(unreleasedRe, `## [${targetVersion}] - ${dateLabel}`);
    return { updated, changed: true };
  }

  const newSection = [
    `## [${targetVersion}] - ${dateLabel}`,
    '',
    '### Changed',
    `- Version bump to \`${targetVersion}\`.`,
    '',
  ].join(eol);

  const firstHeadingMatch = /^## \[/m.exec(content);
  if (firstHeadingMatch && firstHeadingMatch.index !== undefined) {
    const idx = firstHeadingMatch.index;
    const updated = `${content.slice(0, idx)}${newSection}${eol}${content.slice(idx)}`;
    return { updated, changed: true };
  }

  const sep = content.length === 0 || content.endsWith('\n') ? '' : eol;
  return { updated: `${content}${sep}${eol}${newSection}`, changed: true };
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
        const waitUntil = Date.now() + 25 * (attempt + 1);
        while (Date.now() < waitUntil) {
          // brief synchronous backoff for Windows AV / indexer locks
        }
        continue;
      }
      break;
    }
  }
  try {
    unlinkSync(tmpPath);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

export function runBumpVersion(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return { exitCode: 0, mode: 'help' };
  }

  const repoRoot = opts.root;
  const cargoPath = resolve(repoRoot, 'Cargo.toml');
  const changelogPath = resolve(repoRoot, 'CHANGELOG.md');
  if (!existsSync(cargoPath)) {
    throw new Error(`Missing Cargo.toml at ${cargoPath}`);
  }

  const cargoRaw = readFileSync(cargoPath, 'utf8');
  const cargoScan = inspectAndTransformCargoToml(cargoRaw, opts.check ? null : opts.version);
  if (!cargoScan.workspaceVersion) {
    throw new Error('Could not locate [workspace.package] version in Cargo.toml');
  }

  const pkgManifests = collectPackageManifests(repoRoot);
  const templatePkgPath = resolve(repoRoot, TEMPLATE_PACKAGE_REL);

  if (opts.check) {
    const expected = opts.version || cargoScan.workspaceVersion;
    const mismatches = [];

    if (cargoScan.workspaceVersion !== expected) {
      mismatches.push(`Cargo.toml [workspace.package] (${cargoScan.workspaceVersion} !== ${expected})`);
    }
    for (const dep of cargoScan.workspaceDeps) {
      if (dep.version !== expected) {
        mismatches.push(`Cargo.toml [workspace.dependencies].${dep.name} (${dep.version} !== ${expected})`);
      }
    }
    for (const pkg of pkgManifests) {
      const raw = readFileSync(pkg.absPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.version !== expected) {
        mismatches.push(`${pkg.relPath} (${parsed.version} !== ${expected})`);
      }
      for (const depErr of inspectPackageJsonDepPins(raw, expected)) {
        mismatches.push(`${pkg.relPath} ${depErr}`);
      }
    }
    if (existsSync(templatePkgPath)) {
      const tplParsed = JSON.parse(readFileSync(templatePkgPath, 'utf8'));
      if (tplParsed.version !== TEMPLATE_EXPECTED_VERSION) {
        mismatches.push(
          `${TEMPLATE_PACKAGE_REL} (template version must stay '${TEMPLATE_EXPECTED_VERSION}', got '${tplParsed.version}')`,
        );
      }
    }
    for (const rule of PINNED_TEXT_RULES) {
      const absPath = resolve(repoRoot, rule.relPath);
      if (!existsSync(absPath)) continue;
      const raw = readFileSync(absPath, 'utf8');
      mismatches.push(...inspectPinnedTextRule(raw, rule, expected));
    }
    const codepenRel = 'examples/audio-cdn-codepen/index.html';
    const codepenAbs = resolve(repoRoot, codepenRel);
    if (existsSync(codepenAbs)) {
      const rawHtml = readFileSync(codepenAbs, 'utf8');
      const htmlRule = {
        relPath: codepenRel,
        label: 'audio-cdn-codepen CDN URL',
        pattern: /(@gerry-engine\/[a-z0-9-]+@)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g,
      };
      mismatches.push(...inspectPinnedTextRule(rawHtml, htmlRule, expected));
    }
    if (!existsSync(changelogPath)) {
      mismatches.push('CHANGELOG.md (missing file)');
    } else {
      const changelogRaw = readFileSync(changelogPath, 'utf8');
      if (!hasChangelogVersion(changelogRaw, expected)) {
        mismatches.push(`CHANGELOG.md (missing "## [${expected}]" heading)`);
      }
    }

    if (mismatches.length > 0) {
      console.error(`[bump-version] Version parity check failed for ${expected}:`);
      for (const m of mismatches) console.error(`  - ${m}`);
      return { exitCode: 1, mode: 'check', expected, mismatches };
    }

    console.log(`[bump-version] OK: all manifests, workspace deps, extra pins, template 0.1.0, and CHANGELOG match ${expected}.`);
    return { exitCode: 0, mode: 'check', expected, mismatches: [] };
  }

  const plannedWrites = [];
  if (cargoScan.changed) {
    plannedWrites.push({ relPath: 'Cargo.toml', absPath: cargoPath, updated: cargoScan.updated });
  }

  for (const pkg of pkgManifests) {
    const raw = readFileSync(pkg.absPath, 'utf8');
    const res = transformPackageJson(raw, opts.version);
    if (res.changed) {
      plannedWrites.push({ relPath: pkg.relPath, absPath: pkg.absPath, updated: res.updated });
    }
  }

  // Explicitly ensure template/package.json stays at 0.1.0 (never bumped to engine version)
  if (existsSync(templatePkgPath)) {
    const rawTpl = readFileSync(templatePkgPath, 'utf8');
    const parsedTpl = JSON.parse(rawTpl);
    if (parsedTpl.version !== TEMPLATE_EXPECTED_VERSION) {
      const resTpl = transformPackageJson(rawTpl, TEMPLATE_EXPECTED_VERSION);
      if (resTpl.changed) {
        plannedWrites.push({
          relPath: TEMPLATE_PACKAGE_REL,
          absPath: templatePkgPath,
          updated: resTpl.updated,
        });
      }
    }
  }

  for (const rule of PINNED_TEXT_RULES) {
    const absPath = resolve(repoRoot, rule.relPath);
    if (!existsSync(absPath)) continue;
    const raw = readFileSync(absPath, 'utf8');
    const res = transformPinnedTextRule(raw, rule, opts.version);
    if (res.changed) {
      plannedWrites.push({ relPath: rule.relPath, absPath, updated: res.updated });
    }
  }

  const codepenRel = 'examples/audio-cdn-codepen/index.html';
  const codepenAbs = resolve(repoRoot, codepenRel);
  if (existsSync(codepenAbs)) {
    const rawHtml = readFileSync(codepenAbs, 'utf8');
    const resHtml = transformCodepenExampleHtml(rawHtml, opts.version);
    if (resHtml.changed) {
      plannedWrites.push({ relPath: codepenRel, absPath: codepenAbs, updated: resHtml.updated });
    }
  }

  if (existsSync(changelogPath)) {
    const changelogRaw = readFileSync(changelogPath, 'utf8');
    const res = transformChangelog(changelogRaw, opts.version, opts.dateLabel);
    if (res.changed) {
      plannedWrites.push({ relPath: 'CHANGELOG.md', absPath: changelogPath, updated: res.updated });
    }
  }

  if (!opts.dryRun) {
    for (const item of plannedWrites) {
      atomicWriteFile(item.absPath, item.updated);
    }
  }

  const summary = {
    mode: opts.dryRun ? 'dry-run' : 'applied',
    version: opts.version,
    filesChanged: plannedWrites.length,
    files: plannedWrites.map((w) => w.relPath),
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
    const result = runBumpVersion(process.argv.slice(2));
    process.exit(result.exitCode);
  } catch (err) {
    console.error(`[bump-version] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
