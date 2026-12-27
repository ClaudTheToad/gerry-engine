#!/usr/bin/env node
/**
 * Gerry Engine Repository Rename Codemod & CI Guard (Node >= 22, zero dependencies).
 *
 * Applies and verifies the canonical identifier migration defined in `scripts/rename-map.json`,
 * including length-prefixed Rust legacy mangled symbols (`_ZN10engine_sim...` -> `_ZN9gerry_sim...`),
 * directory moves, CRLF line-ending preservation, CHANGELOG `## [0.1.0]` skipping, and
 * legacy `3.engine` sentinel allow-listing.
 *
 * Usage:
 *   node scripts/rename-codemod.mjs [--dry-run] [--root <dir>]
 *   node scripts/rename-codemod.mjs --apply [--allow-noop] [--root <dir>]
 *   node scripts/rename-codemod.mjs --check [--root <dir>]
 *   node scripts/rename-codemod.mjs --help
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_MAP_PATH = resolve(__dirname, 'rename-map.json');

const CHANGELOG_HEADING_RE = /^## \[([^\]]+)\]/;
const CHANGELOG_LINK_REF_RE = /^\[[^\]]+\]:\s*https?:/;
const RUST_MANGLED_TOKEN_RE = /_ZN[0-9A-Za-z_$]+/g;

function printHelp() {
  console.log(`Gerry Engine Rename Codemod & CI Guard

Usage:
  node scripts/rename-codemod.mjs [--dry-run] [--root <dir>]
  node scripts/rename-codemod.mjs --apply [--allow-noop] [--root <dir>]
  node scripts/rename-codemod.mjs --check [--root <dir>]
  node scripts/rename-codemod.mjs --help

Options:
  --dry-run       Preview planned directory moves and file replacements without writing (default)
  --apply         Execute directory moves and atomic CRLF-preserving file rewrites
  --check         Verify zero legacy identifiers remain (exits 1 if any violations exist)
  --allow-noop    With --apply, exit 0 when zero changes match (idempotent re-runs)
  --root <dir>    Override repository root (defaults to workspace root)
  --map <file>    Override rename-map.json path (defaults to scripts/rename-map.json)`);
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
    mode: null,
    allowNoop: false,
    root: DEFAULT_REPO_ROOT,
    mapPath: DEFAULT_MAP_PATH,
    help: false,
  };

  let startIdx = 0;
  if (argv[0] === '--') {
    startIdx = 1;
  }

  const setMode = (nextMode) => {
    if (opts.mode !== null && opts.mode !== nextMode) {
      throw new Error(`Conflicting mode flags '--${opts.mode}' and '--${nextMode}'.`);
    }
    opts.mode = nextMode;
  };

  for (let i = startIdx; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--dry-run') {
      setMode('dry-run');
      continue;
    }
    if (raw === '--apply') {
      setMode('apply');
      continue;
    }
    if (raw === '--check') {
      setMode('check');
      continue;
    }
    if (raw === '--allow-noop') {
      opts.allowNoop = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;

    if (flag === '--root') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts.root = resolve(val);
      if (consumedNext) i++;
    } else if (flag === '--map') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts.mapPath = resolve(val);
      if (consumedNext) i++;
    } else {
      throw new Error(`Unknown or incomplete argument: ${raw}`);
    }
  }

  if (opts.mode === null) {
    opts.mode = 'dry-run';
  }
  return opts;
}

export function loadRenameMap(mapPath = DEFAULT_MAP_PATH) {
  const raw = JSON.parse(readFileSync(mapPath, 'utf8'));
  const compileRule = (rule) => {
    if (rule.kind === 'rust-mangled') {
      return {
        id: rule.id,
        kind: 'rust-mangled',
        fromIdent: rule.fromIdent,
        toIdent: rule.toIdent,
      };
    }
    const flags = rule.flags?.includes('g') ? rule.flags : `${rule.flags ?? ''}g`;
    return {
      id: rule.id,
      kind: 'regex',
      regex: new RegExp(rule.pattern, flags),
      replacement: rule.replacement ?? '',
      note: rule.note ?? '',
    };
  };

  const allowList = (raw.allowLegacy?.legacySentinelAllowList ?? []).map((entry) => ({
    file: entry.file,
    lineRegex: entry.linePattern
      ? new RegExp(entry.linePattern, entry.lineFlags ?? '')
      : null,
  }));

  return {
    skipFiles: new Set(raw.skipFiles ?? []),
    skipDirs: new Set(raw.skipDirs ?? []),
    skipRelDirs: new Set(raw.skipRelDirs ?? []),
    binaryExts: new Set((raw.binaryExts ?? []).map((e) => e.toLowerCase())),
    moves: raw.moves ?? [],
    changelogFile: raw.allowLegacy?.changelogFile ?? 'CHANGELOG.md',
    changelogSkipSections: new Set(raw.allowLegacy?.changelogSkipSections ?? []),
    legacySentinelRuleIds: new Set(raw.allowLegacy?.legacySentinelRuleIds ?? []),
    legacySentinelAllowList: allowList,
    rules: (raw.rules ?? []).map(compileRule),
    checkOnlyRules: (raw.checkOnlyRules ?? []).map(compileRule),
  };
}

export function collectTextFiles(dir, mapConfig, repoRoot = dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absPath = resolve(dir, entry.name);
    const relPath = relative(repoRoot, absPath).replace(/\\/g, '/');

    if (entry.isDirectory()) {
      if (mapConfig.skipDirs.has(entry.name) || mapConfig.skipRelDirs.has(relPath)) continue;
      collectTextFiles(absPath, mapConfig, repoRoot, acc);
      continue;
    }

    if (!entry.isFile()) continue;
    if (mapConfig.skipFiles.has(relPath)) continue;
    if (mapConfig.binaryExts.has(extname(entry.name).toLowerCase())) continue;

    const st = statSync(absPath);
    if (st.size > 4 * 1024 * 1024) continue;
    acc.push({ absPath, relPath });
  }
  return acc;
}

/**
 * Rewrites length-prefixed Itanium / Rust legacy mangled segments inside `_ZN...` tokens
 * (e.g. `_ZN10engine_sim12simd_kernels...` -> `_ZN9gerry_sim12simd_kernels...`).
 */
export function rewriteRustMangledText(text, fromIdent, toIdent) {
  let count = 0;
  const matches = [];
  const updated = text.replace(RUST_MANGLED_TOKEN_RE, (sym) => {
    let out = '_ZN';
    let pos = 3;
    let changedSym = false;

    while (pos < sym.length) {
      if (sym[pos] === 'E') {
        out += sym.slice(pos);
        pos = sym.length;
        break;
      }
      const lenMatch = /^(\d+)/.exec(sym.slice(pos));
      if (!lenMatch) {
        out += sym.slice(pos);
        pos = sym.length;
        break;
      }
      const lenDigits = lenMatch[1];
      const segLen = Number(lenDigits);
      const identStart = pos + lenDigits.length;
      const identEnd = identStart + segLen;
      if (!Number.isSafeInteger(segLen) || segLen <= 0 || identEnd > sym.length) {
        out += sym.slice(pos);
        pos = sym.length;
        break;
      }
      const ident = sym.slice(identStart, identEnd);
      if (ident === fromIdent) {
        out += `${toIdent.length}${toIdent}`;
        changedSym = true;
        count += 1;
      } else {
        out += sym.slice(pos, identEnd);
      }
      pos = identEnd;
    }

    if (changedSym) {
      matches.push(sym);
    }
    return out;
  });

  return { updated, count, matches };
}

function isSentinelAllowed(relPath, line, ruleId, mapConfig) {
  if (!mapConfig.legacySentinelRuleIds.has(ruleId)) {
    return false;
  }
  for (const entry of mapConfig.legacySentinelAllowList) {
    if (entry.file !== relPath) continue;
    if (entry.lineRegex === null) return true;
    entry.lineRegex.lastIndex = 0;
    if (entry.lineRegex.test(line)) return true;
  }
  return false;
}

function applyRulesToLine(line, rules) {
  let updated = line;
  let replacements = 0;
  const byRule = {};

  for (const rule of rules) {
    if (rule.kind === 'rust-mangled') {
      const res = rewriteRustMangledText(updated, rule.fromIdent, rule.toIdent);
      if (res.count > 0) {
        updated = res.updated;
        replacements += res.count;
        byRule[rule.id] = (byRule[rule.id] ?? 0) + res.count;
      }
    } else {
      rule.regex.lastIndex = 0;
      let ruleCount = 0;
      updated = updated.replace(rule.regex, (...args) => {
        ruleCount += 1;
        const fullMatch = args[0];
        const captures = args.slice(1, -2);
        return rule.replacement.replace(/\$(\$|&|\d+)/g, (_, token) => {
          if (token === '$') return '$';
          if (token === '&') return fullMatch;
          const idx = Number(token) - 1;
          return captures[idx] ?? '';
        });
      });
      rule.regex.lastIndex = 0;
      if (ruleCount > 0) {
        replacements += ruleCount;
        byRule[rule.id] = (byRule[rule.id] ?? 0) + ruleCount;
      }
    }
  }

  return { updated, replacements, byRule };
}

function scanLineViolations(relPath, lineNumber, line, rules, mapConfig) {
  const hits = [];
  for (const rule of rules) {
    if (rule.kind === 'rust-mangled') {
      const res = rewriteRustMangledText(line, rule.fromIdent, rule.toIdent);
      for (const m of res.matches) {
        if (!isSentinelAllowed(relPath, line, rule.id, mapConfig)) {
          hits.push({ file: relPath, line: lineNumber, ruleId: rule.id, match: m });
        }
      }
    } else {
      rule.regex.lastIndex = 0;
      let m;
      while ((m = rule.regex.exec(line)) !== null) {
        if (!isSentinelAllowed(relPath, line, rule.id, mapConfig)) {
          hits.push({ file: relPath, line: lineNumber, ruleId: rule.id, match: m[0] });
        }
        if (m[0].length === 0) {
          rule.regex.lastIndex += 1;
        }
      }
      rule.regex.lastIndex = 0;
    }
  }
  return hits;
}

function createChangelogTracker(relPath, mapConfig) {
  const isChangelog = relPath === mapConfig.changelogFile;
  let inSkippedSection = false;
  return (line) => {
    if (!isChangelog) return false;
    const headingMatch = CHANGELOG_HEADING_RE.exec(line);
    if (headingMatch) {
      inSkippedSection = mapConfig.changelogSkipSections.has(headingMatch[1]);
      return inSkippedSection;
    }
    if (inSkippedSection && CHANGELOG_LINK_REF_RE.test(line)) {
      inSkippedSection = false;
      return false;
    }
    return inSkippedSection;
  };
}

/**
 * Transforms a single file's content preserving every original EOL (`\r\n` vs `\n`),
 * skipping `CHANGELOG.md` `## [0.1.0]` sections.
 */
export function transformFileContent(relPath, content, mapConfig) {
  // Split capturing EOL tokens so every line's exact `\r\n` or `\n` ending is preserved verbatim
  const parts = content.split(/(\r?\n)/);
  const shouldSkipLine = createChangelogTracker(relPath, mapConfig);

  let replacements = 0;
  const byRule = {};

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (shouldSkipLine(line)) continue;
    const res = applyRulesToLine(line, mapConfig.rules);
    if (res.replacements > 0) {
      parts[i] = res.updated;
      replacements += res.replacements;
      for (const [ruleId, count] of Object.entries(res.byRule)) {
        byRule[ruleId] = (byRule[ruleId] ?? 0) + count;
      }
    }
  }

  return {
    updated: replacements > 0 ? parts.join('') : content,
    replacements,
    byRule,
  };
}

/**
 * Scans a single file's content for remaining legacy identifiers / disallow-listed sentinels.
 */
export function findLegacyIdentifiers(relPath, content, mapConfig) {
  const lines = content.split(/\r?\n/);
  const shouldSkipLine = createChangelogTracker(relPath, mapConfig);
  const allCheckRules = [...mapConfig.rules, ...mapConfig.checkOnlyRules];
  const violations = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (shouldSkipLine(line)) continue;
    violations.push(...scanLineViolations(relPath, i + 1, line, allCheckRules, mapConfig));
  }

  return violations;
}

function retryRenameWin32(src, dst) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      renameSync(src, dst);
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
  throw lastErr;
}

export function atomicWriteFile(absPath, content) {
  const dir = dirname(absPath);
  const name = basename(absPath);
  const tmpPath = resolve(dir, `.${name}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);

  writeFileSync(tmpPath, content, 'utf8');
  try {
    retryRenameWin32(tmpPath, absPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function planDirectoryMoves(repoRoot, moves) {
  const planned = [];
  for (const move of moves) {
    const fromAbs = resolve(repoRoot, move.from);
    const toAbs = resolve(repoRoot, move.to);
    if (!existsSync(fromAbs)) continue;
    if (existsSync(toAbs)) {
      throw new Error(
        `Cannot move '${move.from}' -> '${move.to}': destination already exists.`,
      );
    }
    planned.push({ from: move.from, to: move.to, fromAbs, toAbs });
  }
  return planned;
}

function remapPathAfterMoves(relPath, moves) {
  for (const move of moves) {
    if (relPath === move.from || relPath.startsWith(`${move.from}/`)) {
      return `${move.to}${relPath.slice(move.from.length)}`;
    }
  }
  return relPath;
}

export function runRenameCodemod(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return { exitCode: 0, mode: 'help' };
  }

  const repoRoot = opts.root;
  const mapConfig = loadRenameMap(opts.mapPath);

  if (opts.mode === 'check') {
    const violations = [];
    for (const move of mapConfig.moves) {
      if (existsSync(resolve(repoRoot, move.from))) {
        violations.push({
          file: move.from,
          line: 0,
          ruleId: 'dir-move',
          match: `${move.from} -> ${move.to}`,
        });
      }
    }

    const files = collectTextFiles(repoRoot, mapConfig, repoRoot).sort((a, b) =>
      a.relPath.localeCompare(b.relPath),
    );
    for (const file of files) {
      const content = readFileSync(file.absPath, 'utf8');
      violations.push(...findLegacyIdentifiers(file.relPath, content, mapConfig));
    }

    if (violations.length > 0) {
      console.error(`[rename-codemod] Found ${violations.length} legacy identifier violation(s):`);
      for (const v of violations) {
        console.error(`  ${v.file}:${v.line}: [${v.ruleId}] ${v.match}`);
      }
      return { exitCode: 1, mode: 'check', violations };
    }

    console.log('[rename-codemod] OK: zero legacy identifiers remain.');
    return { exitCode: 0, mode: 'check', violations: [] };
  }

  const plannedMoves = planDirectoryMoves(repoRoot, mapConfig.moves);

  if (opts.mode === 'apply') {
    for (const move of plannedMoves) {
      mkdirSync(dirname(move.toAbs), { recursive: true });
      retryRenameWin32(move.fromAbs, move.toAbs);
    }
  }

  const files = collectTextFiles(repoRoot, mapConfig, repoRoot).sort((a, b) =>
    a.relPath.localeCompare(b.relPath),
  );
  const plannedChanges = [];
  const remainingAfter = [];
  const totalByRule = {};

  for (const file of files) {
    const effectiveRelPath =
      opts.mode === 'dry-run' ? remapPathAfterMoves(file.relPath, mapConfig.moves) : file.relPath;
    const original = readFileSync(file.absPath, 'utf8');
    const { updated, replacements, byRule } = transformFileContent(
      effectiveRelPath,
      original,
      mapConfig,
    );
    if (replacements > 0 && updated !== original) {
      plannedChanges.push({
        absPath: file.absPath,
        relPath: effectiveRelPath,
        replacements,
        updated,
      });
      for (const [ruleId, count] of Object.entries(byRule)) {
        totalByRule[ruleId] = (totalByRule[ruleId] ?? 0) + count;
      }
    }
    remainingAfter.push(...findLegacyIdentifiers(effectiveRelPath, updated, mapConfig));
  }

  if (remainingAfter.length > 0) {
    console.error(
      `[rename-codemod] Warning/Check: ${remainingAfter.length} legacy identifier(s) would remain after transform:`,
    );
    for (const v of remainingAfter) {
      console.error(`  ${v.file}:${v.line}: [${v.ruleId}] ${v.match}`);
    }
    if (opts.mode === 'apply') {
      throw new Error(
        `Aborting --apply: ${remainingAfter.length} legacy identifier(s) would remain.`,
      );
    }
  }

  const totalReplacements = plannedChanges.reduce((sum, c) => sum + c.replacements, 0);
  const isNoop = plannedMoves.length === 0 && totalReplacements === 0;

  if (opts.mode === 'apply' && isNoop) {
    const noopSummary = {
      mode: 'applied',
      filesChanged: 0,
      totalReplacements: 0,
      moves: [],
      byRule: {},
      files: [],
    };
    if (!opts.allowNoop) {
      console.error(
        '[rename-codemod] Zero legacy identifiers or directories matched (repository may already be renamed). Pass --allow-noop to succeed without changes.',
      );
      return { exitCode: 1, ...noopSummary };
    }
    console.error('[rename-codemod] Warning: zero matches found; no files changed.');
    console.log(JSON.stringify(noopSummary, null, 2));
    return { exitCode: 0, ...noopSummary };
  }

  if (opts.mode === 'apply') {
    for (const change of plannedChanges) {
      atomicWriteFile(change.absPath, change.updated);
    }
  }

  const summary = {
    mode: opts.mode === 'dry-run' ? 'dry-run' : 'applied',
    filesChanged: plannedChanges.length,
    totalReplacements,
    moves: plannedMoves.map((m) => ({ from: m.from, to: m.to })),
    byRule: totalByRule,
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
    const result = runRenameCodemod(process.argv.slice(2));
    process.exit(result.exitCode);
  } catch (err) {
    console.error(`[rename-codemod] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
