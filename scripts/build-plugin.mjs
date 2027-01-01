#!/usr/bin/env node
/**
 * Gerry Engine Multi-Harness Plugin Packager & Validator (`scripts/build-plugin.mjs`).
 *
 * - Validates `plugins/gerry-engine/plugin.json` against the strict Antigravity allowlist.
 * - Validates `mcp_config.json`, `hooks.json` + hook scripts, `assets/logo.svg`,
 *   `rules/AGENTS.md`, `skills/gerry-engine/`, `agents/*.md`, and `harnesses/*`.
 * - Bundles `packages/mcp/src/bin.ts` (when present) into
 *   `plugins/gerry-engine/bin/gerry-mcp.bundle.mjs` via Rolldown, embedding a deterministic
 *   SHA-256 source hash for `--check` freshness validation.
 * - Stages standalone runtime data (`schemas/`, `cooker/`, `release-manifest.json`,
 *   `docs/agent/`, pure-JS `node_modules/meshoptimizer/`) and `ui/inspector.html`.
 * - Supports `--check-static`, `--check`, `--sync-harnesses`, `--install`, `--json`.
 *
 * Usage:
 *   node scripts/build-plugin.mjs [--check-static] [--check] [--sync-harnesses] [--allow-missing-mcp] [--install] [--install-dir <dir>] [--root <dir>] [--json]
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

export const PLUGIN_JSON_ALLOWLIST = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

export const HARNESS_TEMPLATES = {
  'claude-code.mcp.json':
    JSON.stringify(
      {
        mcpServers: {
          'gerry-engine': {
            command: 'npx',
            args: ['-y', '@gerry-engine/mcp@0.6.6', '--workspace', '.'],
          },
        },
      },
      null,
      2,
    ) + '\n',
  'cursor.mcp.json':
    JSON.stringify(
      {
        mcpServers: {
          'gerry-engine': {
            command: 'npx',
            args: ['-y', '@gerry-engine/mcp@0.6.6', '--workspace', '${workspaceFolder}'],
          },
        },
      },
      null,
      2,
    ) + '\n',
  'vscode.mcp.json':
    JSON.stringify(
      {
        servers: {
          'gerry-engine': {
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@gerry-engine/mcp@0.6.6', '--workspace', '${workspaceFolder}'],
          },
        },
      },
      null,
      2,
    ) + '\n',
  'codex.config.toml':
    '[mcp_servers.gerry-engine]\ncommand = "npx"\nargs = ["-y", "@gerry-engine/mcp@0.6.6", "--workspace", "."]\n',
  'claude-desktop.json':
    JSON.stringify(
      {
        mcpServers: {
          'gerry-engine': {
            command: 'npx',
            args: ['-y', '@gerry-engine/mcp@0.6.6'],
          },
        },
      },
      null,
      2,
    ) + '\n',
};

const BUILTIN_NODE_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m : `node:${m}`)),
]);

const OPTIONAL_RUNTIME_EXTERNALS = [
  'playwright-core',
  'playwright',
  'typescript',
  'vite',
  'esbuild',
  'rolldown',
  'fsevents',
  'chromium-bidi',
];

const SOURCE_HASH_BANNER_PREFIX = '// gerry-plugin-source-sha256: ';

function isExternalModule(id) {
  if (BUILTIN_NODE_SET.has(id)) return true;
  if (id.endsWith('.node')) return true;
  for (const pkg of OPTIONAL_RUNTIME_EXTERNALS) {
    if (id === pkg || id.startsWith(`${pkg}/`)) {
      return true;
    }
  }
  return false;
}

async function loadRolldown(repoRoot) {
  const roots =
    resolve(repoRoot) === DEFAULT_REPO_ROOT ? [repoRoot] : [repoRoot, DEFAULT_REPO_ROOT];
  for (const candidateRoot of roots) {
    const pkgJsonPath = resolve(candidateRoot, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    try {
      const requireFromRoot = createRequire(pkgJsonPath);
      let rolldownEntry;
      try {
        rolldownEntry = requireFromRoot.resolve('rolldown');
      } catch {
        const viteEntry = requireFromRoot.resolve('vite');
        const requireFromVite = createRequire(viteEntry);
        rolldownEntry = requireFromVite.resolve('rolldown');
      }
      const mod = await import(pathToFileURL(rolldownEntry).href);
      if (typeof mod.rolldown === 'function') {
        return mod.rolldown;
      }
    } catch {
      // try next root
    }
  }
  throw new Error(`Could not resolve 'rolldown' from '${repoRoot}' or '${DEFAULT_REPO_ROOT}'.`);
}

function collectFilesSorted(rootDir, baseDir = rootDir, acc = []) {
  if (!existsSync(rootDir)) return acc;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue;
    const absPath = resolve(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesSorted(absPath, baseDir, acc);
    } else if (entry.isFile()) {
      const relPosix = relative(baseDir, absPath).replace(/\\/g, '/');
      acc.push({ relPosix, absPath });
    }
  }
  acc.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
  return acc;
}

export function computeMcpBundleSourceHash(repoRoot) {
  const dirs = [resolve(repoRoot, 'packages/mcp/src'), resolve(repoRoot, 'packages/cli/src')];
  const entries = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of collectFilesSorted(dir, repoRoot)) {
      entries.push(f);
    }
  }
  for (const pkgRel of ['packages/mcp/package.json', 'packages/cli/package.json']) {
    const absPath = resolve(repoRoot, pkgRel);
    if (existsSync(absPath)) {
      entries.push({ relPosix: pkgRel, absPath });
    }
  }
  if (entries.length === 0) return null;
  entries.sort((a, b) => a.relPosix.localeCompare(b.relPosix));

  const hash = createHash('sha256');
  for (const item of entries) {
    hash.update(item.relPosix);
    hash.update('\0');
    const text = readFileSync(item.absPath, 'utf8').replace(/\r\n/g, '\n');
    hash.update(Buffer.from(text, 'utf8'));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function resolveMeshoptimizerFiles(repoRoot) {
  const roots =
    resolve(repoRoot) === DEFAULT_REPO_ROOT ? [repoRoot] : [repoRoot, DEFAULT_REPO_ROOT];
  const anchors = [];
  for (const r of roots) {
    anchors.push(
      resolve(r, 'packages/renderer-webgpu/package.json'),
      resolve(r, 'packages/cli/package.json'),
      resolve(r, 'package.json'),
    );
  }
  for (const anchor of anchors) {
    if (!existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const entryPath = req.resolve('meshoptimizer');
      const meshoptDir = dirname(entryPath);
      const fileMap = new Map();
      for (const entry of readdirSync(meshoptDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (
          entry.name === 'package.json' ||
          entry.name === 'LICENSE.md' ||
          /^(?:index|meshopt_[a-z0-9_]+)\.(?:js|mjs|cjs)$/i.test(entry.name)
        ) {
          fileMap.set(entry.name, resolve(meshoptDir, entry.name));
        }
      }
      if (fileMap.has('package.json') && fileMap.has('index.js')) {
        return { meshoptDir, fileMap };
      }
    } catch {
      // try next anchor
    }
  }
  return null;
}

function syncDirectoryClean(srcDir, dstDir) {
  rmSync(dstDir, { recursive: true, force: true });
  mkdirSync(dstDir, { recursive: true });
  const copied = [];
  for (const { relPosix, absPath } of collectFilesSorted(srcDir)) {
    const target = resolve(dstDir, relPosix);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(absPath, target);
    copied.push(target);
  }
  return copied;
}

function diffDirectoryTrees(srcDir, dstDir, label, errors) {
  const srcFiles = collectFilesSorted(srcDir);
  const dstFiles = collectFilesSorted(dstDir);
  const srcMap = new Map(srcFiles.map((f) => [f.relPosix, f.absPath]));
  const dstMap = new Map(dstFiles.map((f) => [f.relPosix, f.absPath]));

  for (const [relPath, srcPath] of srcMap.entries()) {
    const dstPath = dstMap.get(relPath);
    if (!dstPath) {
      errors.push(`Staged plugin asset missing '${label}/${relPath}' (run: node scripts/build-plugin.mjs)`);
      continue;
    }
    if (!readFileSync(srcPath).equals(readFileSync(dstPath))) {
      errors.push(`Staged plugin asset drifted '${label}/${relPath}' (run: node scripts/build-plugin.mjs)`);
    }
  }
  for (const relPath of dstMap.keys()) {
    if (!srcMap.has(relPath)) {
      errors.push(`Extra stale file '${label}/${relPath}' in plugin staging dir (run: node scripts/build-plugin.mjs)`);
    }
  }
}

function diffMappedFiles(srcFileMap, dstDir, label, errors) {
  const dstFiles = collectFilesSorted(dstDir);
  const dstMap = new Map(dstFiles.map((f) => [f.relPosix, f.absPath]));
  for (const [relPath, srcPath] of srcFileMap.entries()) {
    const dstPath = dstMap.get(relPath);
    if (!dstPath) {
      errors.push(`Staged plugin package file missing '${label}/${relPath}' (run: node scripts/build-plugin.mjs)`);
      continue;
    }
    if (!readFileSync(srcPath).equals(readFileSync(dstPath))) {
      errors.push(`Staged plugin package file drifted '${label}/${relPath}' (run: node scripts/build-plugin.mjs)`);
    }
  }
  for (const relPath of dstMap.keys()) {
    if (!srcFileMap.has(relPath)) {
      errors.push(`Extra stale file '${label}/${relPath}' in plugin staging dir (run: node scripts/build-plugin.mjs)`);
    }
  }
}

function hasForbiddenPathsOrTimestamps(content) {
  const issues = [];
  if (content.includes('\r\n')) {
    issues.push('contains CRLF line endings (expected LF-only)');
  }
  if (/\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(content)) {
    issues.push('contains ISO timestamp');
  }
  if (/[A-Za-z]:\\/.test(content)) {
    issues.push('contains Windows backslash path');
  }
  return issues;
}

function parseFrontmatterBlock(content) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(content);
  return match ? match[1] : null;
}

export function validatePluginManifest(pluginDir) {
  const errors = [];
  const manifestPath = resolve(pluginDir, 'plugin.json');
  if (!existsSync(manifestPath)) {
    return { ok: false, errors: ['Missing plugins/gerry-engine/plugin.json'] };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`Invalid plugin.json: ${err instanceof Error ? err.message : String(err)}`] };
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['plugin.json must be a JSON object'] };
  }

  for (const key of Object.keys(manifest)) {
    if (!PLUGIN_JSON_ALLOWLIST.has(key)) {
      errors.push(`plugin.json has non-allowlisted top-level field '${key}'`);
    }
  }

  if (manifest.name !== 'gerry-engine') {
    errors.push(`plugin.json 'name' must be 'gerry-engine', got '${String(manifest.name)}'`);
  }
  if (typeof manifest.displayName !== 'string' || !manifest.displayName.trim()) {
    errors.push("plugin.json 'displayName' must be a non-empty string");
  }
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+/.test(manifest.version)) {
    errors.push(`plugin.json 'version' must be semver, got '${String(manifest.version)}'`);
  }
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) {
    errors.push("plugin.json 'description' must be a non-empty string");
  }
  if (manifest.logo !== 'assets/logo.svg') {
    errors.push(`plugin.json 'logo' must be 'assets/logo.svg', got '${String(manifest.logo)}'`);
  }
  if (
    !Array.isArray(manifest.suggestedPrompts) ||
    manifest.suggestedPrompts.length !== 3 ||
    manifest.suggestedPrompts.some((p) => typeof p !== 'string' || !p.trim())
  ) {
    errors.push('plugin.json suggestedPrompts must contain exactly 3 non-empty strings');
  }
  if (!manifest.author) {
    errors.push("plugin.json 'author' is required");
  }
  if (typeof manifest.homepage !== 'string' || !manifest.homepage.startsWith('https://')) {
    errors.push("plugin.json 'homepage' must be an https:// URL");
  }
  if (!manifest.repository) {
    errors.push("plugin.json 'repository' is required");
  }

  return { ok: errors.length === 0, errors, manifest };
}

export function validateHooksConfig(pluginDir) {
  const errors = [];
  const hooksPath = resolve(pluginDir, 'hooks.json');
  if (!existsSync(hooksPath)) {
    return { ok: false, errors: ['Missing plugins/gerry-engine/hooks.json'] };
  }

  let hooksJson;
  try {
    hooksJson = JSON.parse(readFileSync(hooksPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`Invalid hooks.json: ${err instanceof Error ? err.message : String(err)}`] };
  }

  if (!hooksJson || typeof hooksJson !== 'object' || Array.isArray(hooksJson)) {
    return { ok: false, errors: ['hooks.json must be an object keyed by hook name'] };
  }

  const seenEvents = new Set();
  const checkHandler = (handler, context) => {
    if (!handler || typeof handler !== 'object') {
      errors.push(`${context}: handler must be an object`);
      return;
    }
    if (handler.type !== undefined && handler.type !== 'command') {
      errors.push(`${context}: unsupported handler type '${String(handler.type)}'`);
    }
    if (typeof handler.command !== 'string' || !handler.command.trim()) {
      errors.push(`${context}: missing command`);
      return;
    }
    const match = /^node\s+\.\/hooks\/([A-Za-z0-9_.-]+\.mjs)(?:\s|$)/.exec(handler.command.trim());
    if (!match) {
      errors.push(
        `${context}: command '${handler.command}' must use portable 'node ./hooks/<script>.mjs'`,
      );
      return;
    }
    const scriptPath = resolve(pluginDir, 'hooks', match[1]);
    if (!existsSync(scriptPath)) {
      errors.push(`${context}: referenced hook script 'hooks/${match[1]}' does not exist`);
    }
  };

  for (const [hookName, spec] of Object.entries(hooksJson)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      errors.push(`hooks.json['${hookName}'] must be an object`);
      continue;
    }

    for (const flatEvent of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
      if (spec[flatEvent] === undefined) continue;
      seenEvents.add(flatEvent);
      if (!Array.isArray(spec[flatEvent])) {
        errors.push(`${hookName}.${flatEvent} must be a flat array`);
        continue;
      }
      spec[flatEvent].forEach((h, idx) => checkHandler(h, `${hookName}.${flatEvent}[${idx}]`));
    }

    for (const groupedEvent of ['PreToolUse', 'PostToolUse']) {
      if (spec[groupedEvent] === undefined) continue;
      seenEvents.add(groupedEvent);
      if (!Array.isArray(spec[groupedEvent])) {
        errors.push(`${hookName}.${groupedEvent} must be a grouped array`);
        continue;
      }
      spec[groupedEvent].forEach((group, gIdx) => {
        if (!group || typeof group !== 'object' || typeof group.matcher !== 'string' || !Array.isArray(group.hooks)) {
          errors.push(`${hookName}.${groupedEvent}[${gIdx}] must have 'matcher' and 'hooks' array`);
          return;
        }
        group.hooks.forEach((h, hIdx) => checkHandler(h, `${hookName}.${groupedEvent}[${gIdx}].hooks[${hIdx}]`));
      });
    }
  }

  for (const reqEvent of ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop']) {
    if (!seenEvents.has(reqEvent)) {
      errors.push(`hooks.json is missing required lifecycle event '${reqEvent}'`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function validatePluginStatic({ root = DEFAULT_REPO_ROOT } = {}) {
  const repoRoot = resolve(root);
  const pluginDir = resolve(repoRoot, 'plugins/gerry-engine');
  const errors = [];

  if (!existsSync(pluginDir)) {
    return { ok: false, errors: [`Missing plugin directory: ${pluginDir}`], pluginDir };
  }

  const manifestRes = validatePluginManifest(pluginDir);
  errors.push(...manifestRes.errors);

  const hooksRes = validateHooksConfig(pluginDir);
  errors.push(...hooksRes.errors);

  // Validate mcp_config.json
  const mcpPath = resolve(pluginDir, 'mcp_config.json');
  if (!existsSync(mcpPath)) {
    errors.push('Missing plugins/gerry-engine/mcp_config.json');
  } else {
    try {
      const mcpCfg = JSON.parse(readFileSync(mcpPath, 'utf8'));
      const srv = mcpCfg?.mcpServers?.['gerry-mcp'];
      if (!srv || srv.command !== 'node' || !Array.isArray(srv.args)) {
        errors.push("mcp_config.json must define mcpServers['gerry-mcp'] with command 'node' and args array");
      } else {
        const joined = srv.args.join(' ');
        if (!joined.includes('${PLUGIN_ROOT}/bin/gerry-mcp.bundle.mjs') || !joined.includes('${PLUGIN_DATA}')) {
          errors.push('mcp_config.json gerry-mcp args must reference ${PLUGIN_ROOT}/bin/gerry-mcp.bundle.mjs and ${PLUGIN_DATA}');
        }
        if (/[A-Za-z]:\\/.test(joined)) {
          errors.push('mcp_config.json must not contain hardcoded Windows paths');
        }
      }
    } catch (err) {
      errors.push(`Invalid mcp_config.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Validate logo.svg
  const logoPath = resolve(pluginDir, 'assets/logo.svg');
  if (!existsSync(logoPath)) {
    errors.push('Missing plugins/gerry-engine/assets/logo.svg');
  } else {
    const svg = readFileSync(logoPath, 'utf8');
    if (!svg.includes('<svg') || !svg.includes('width="128"') || !svg.includes('height="128"') || !svg.includes('viewBox="0 0 128 128"')) {
      errors.push('assets/logo.svg must be a square 128x128 SVG with viewBox="0 0 128 128"');
    }
  }

  // Validate rules/AGENTS.md
  const rulesPath = resolve(pluginDir, 'rules/AGENTS.md');
  if (!existsSync(rulesPath)) {
    errors.push('Missing plugins/gerry-engine/rules/AGENTS.md');
  } else {
    const rulesText = readFileSync(rulesPath, 'utf8');
    const lineCount = rulesText.replace(/\n$/, '').split('\n').length;
    if (lineCount > 45) {
      errors.push(`rules/AGENTS.md has ${lineCount} lines (max 45)`);
    }
    if (rulesText.startsWith('---')) {
      errors.push('rules/AGENTS.md must not have YAML frontmatter');
    }
    for (const issue of hasForbiddenPathsOrTimestamps(rulesText)) {
      errors.push(`rules/AGENTS.md ${issue}`);
    }
    if (!rulesText.includes('gerry doc') || !rulesText.includes('gerry sim')) {
      errors.push('rules/AGENTS.md must document CLI parity fallback commands');
    }
  }

  // Validate skills/gerry-engine/SKILL.md + references
  const skillPath = resolve(pluginDir, 'skills/gerry-engine/SKILL.md');
  if (!existsSync(skillPath)) {
    errors.push('Missing plugins/gerry-engine/skills/gerry-engine/SKILL.md');
  } else {
    const skillText = readFileSync(skillPath, 'utf8');
    const lineCount = skillText.replace(/\n$/, '').split('\n').length;
    if (lineCount > 60) {
      errors.push(`skills/gerry-engine/SKILL.md has ${lineCount} lines (max 60)`);
    }
    if (!skillText.startsWith('---\nname: gerry-engine\n')) {
      errors.push('skills/gerry-engine/SKILL.md must begin with YAML frontmatter name: gerry-engine');
    }
    for (const issue of hasForbiddenPathsOrTimestamps(skillText)) {
      errors.push(`skills/gerry-engine/SKILL.md ${issue}`);
    }
    const reqRefs = [
      'game-3d.md',
      'game-2d.md',
      'scenes-cook-inspect.md',
      'visual-audio-proof.md',
      'rust-abi-wasm.md',
      'rsi-eval.md',
    ];
    for (const refFile of reqRefs) {
      const refPath = resolve(pluginDir, 'skills/gerry-engine/references', refFile);
      if (!existsSync(refPath)) {
        errors.push(`Missing skill reference 'skills/gerry-engine/references/${refFile}'`);
      } else {
        for (const issue of hasForbiddenPathsOrTimestamps(readFileSync(refPath, 'utf8'))) {
          errors.push(`skills/gerry-engine/references/${refFile} ${issue}`);
        }
      }
    }
  }

  // Validate agents/*.md
  for (const agentFile of ['gerry-builder.md', 'gerry-verifier.md', 'gerry-rsi-curator.md']) {
    const p = resolve(pluginDir, 'agents', agentFile);
    if (!existsSync(p)) {
      errors.push(`Missing plugins/gerry-engine/agents/${agentFile}`);
      continue;
    }
    const content = readFileSync(p, 'utf8');
    for (const issue of hasForbiddenPathsOrTimestamps(content)) {
      errors.push(`agents/${agentFile} ${issue}`);
    }
    const fm = parseFrontmatterBlock(content);
    if (!fm) {
      errors.push(`agents/${agentFile} is missing YAML frontmatter`);
      continue;
    }
    if (!/^subagent:\s*true$/m.test(fm)) {
      errors.push(`agents/${agentFile} frontmatter must set 'subagent: true'`);
    }
    if (!/^mainAgent:\s*false$/m.test(fm)) {
      errors.push(`agents/${agentFile} frontmatter must set 'mainAgent: false'`);
    }
    if (!/^tools:/m.test(fm)) {
      errors.push(`agents/${agentFile} frontmatter must declare explicit 'tools' allowlist`);
    }
    if (agentFile === 'gerry-verifier.md') {
      if (!/code-blind|never edit/i.test(content)) {
        errors.push('agents/gerry-verifier.md must explicitly enforce code-blind / read-only verification');
      }
      if (/^disallowedTools:/m.test(fm)) {
        errors.push('agents/gerry-verifier.md must use Antigravity tools allowlist instead of disallowedTools');
      }
      if (/\bedit_file\b|\bwrite_file\b/.test(fm)) {
        errors.push('agents/gerry-verifier.md tools allowlist must exclude edit_file and write_file');
      }
    }
  }

  // Validate harnesses/*
  for (const [name, expected] of Object.entries(HARNESS_TEMPLATES)) {
    const hPath = resolve(pluginDir, 'harnesses', name);
    if (!existsSync(hPath)) {
      errors.push(`Missing harness template 'plugins/gerry-engine/harnesses/${name}'`);
      continue;
    }
    const actual = readFileSync(hPath, 'utf8');
    if (actual !== expected) {
      errors.push(`Harness template 'plugins/gerry-engine/harnesses/${name}' drifted from generator`);
    }
  }

  if (!existsSync(resolve(pluginDir, 'README.md'))) {
    errors.push('Missing plugins/gerry-engine/README.md');
  }

  return { ok: errors.length === 0, errors, pluginDir };
}

export function syncHarnessTemplates({ root = DEFAULT_REPO_ROOT } = {}) {
  const harnessesDir = resolve(root, 'plugins/gerry-engine/harnesses');
  mkdirSync(harnessesDir, { recursive: true });
  const written = [];
  for (const [name, content] of Object.entries(HARNESS_TEMPLATES)) {
    const target = resolve(harnessesDir, name);
    writeFileSync(target, content, 'utf8');
    written.push(target);
  }
  return written;
}

/**
 * @param {{
 *   root?: string;
 *   checkStatic?: boolean;
 *   check?: boolean;
 *   syncHarnesses?: boolean;
 *   allowMissingMcp?: boolean;
 *   install?: boolean;
 *   installDir?: string | null;
 * }} [options]
 */
export async function buildPlugin({
  root = DEFAULT_REPO_ROOT,
  checkStatic = false,
  check = false,
  syncHarnesses = false,
  allowMissingMcp = false,
  install = false,
  installDir = null,
} = {}) {
  const repoRoot = resolve(root);
  const pluginDir = resolve(repoRoot, 'plugins/gerry-engine');

  if (syncHarnesses) {
    syncHarnessTemplates({ root: repoRoot });
  }

  const staticRes = validatePluginStatic({ root: repoRoot });
  const errors = [...staticRes.errors];
  const outputs = [];

  if (checkStatic && !check && !install) {
    return {
      ok: errors.length === 0,
      mode: 'check-static',
      pluginDir,
      errors,
      outputs,
    };
  }

  const mcpTsEntry = resolve(repoRoot, 'packages/mcp/src/bin.ts');
  const mcpMjsEntry = resolve(repoRoot, 'packages/mcp/src/bin.mjs');
  const mcpEntry = existsSync(mcpTsEntry) ? mcpTsEntry : existsSync(mcpMjsEntry) ? mcpMjsEntry : null;
  const bundleOut = resolve(pluginDir, 'bin/gerry-mcp.bundle.mjs');

  const uiSrcCandidates = [
    resolve(repoRoot, 'packages/mcp/dist/app/inspector.html'),
    resolve(repoRoot, 'packages/mcp/dist/ui/inspector.html'),
    resolve(repoRoot, 'packages/mcp/ui/inspector.html'),
  ];
  const uiSrc = uiSrcCandidates.find((p) => existsSync(p)) ?? null;
  const uiOut = resolve(pluginDir, 'ui/inspector.html');

  const srcSchemasDir = resolve(repoRoot, 'packages/cli/schemas');
  const dstSchemasDir = resolve(pluginDir, 'schemas');
  const srcCookerDir = resolve(repoRoot, 'packages/cli/cooker');
  const dstCookerDir = resolve(pluginDir, 'cooker');
  const srcReleaseManifest = resolve(repoRoot, 'packages/cli/release-manifest.json');
  const dstReleaseManifest = resolve(pluginDir, 'release-manifest.json');
  const srcDocsDir = resolve(repoRoot, 'docs/agent');
  const dstDocsDir = resolve(pluginDir, 'docs/agent');
  const dstMeshoptDir = resolve(pluginDir, 'node_modules/meshoptimizer');

  const expectedSourceHash = computeMcpBundleSourceHash(repoRoot);
  const meshoptResolved = resolveMeshoptimizerFiles(repoRoot);

  if (check) {
    if (!existsSync(bundleOut)) {
      errors.push('Missing built bundle plugins/gerry-engine/bin/gerry-mcp.bundle.mjs (run: node scripts/build-plugin.mjs)');
    } else if (expectedSourceHash) {
      const bundleText = readFileSync(bundleOut, 'utf8');
      const headerMatch = /^\/\/ gerry-plugin-source-sha256: ([0-9a-f]{64})$/m.exec(
        bundleText.slice(0, 512),
      );
      if (!headerMatch) {
        errors.push(
          'Stale or unversioned plugins/gerry-engine/bin/gerry-mcp.bundle.mjs (missing gerry-plugin-source-sha256 header; run: node scripts/build-plugin.mjs)',
        );
      } else if (headerMatch[1] !== expectedSourceHash) {
        errors.push(
          `Stale plugins/gerry-engine/bin/gerry-mcp.bundle.mjs (source hash ${headerMatch[1].slice(0, 12)} !== current ${expectedSourceHash.slice(0, 12)}; run: node scripts/build-plugin.mjs)`,
        );
      }
    }

    if (!existsSync(uiOut)) {
      errors.push(
        uiSrc
          ? 'Missing copied MCP App UI plugins/gerry-engine/ui/inspector.html (run: node scripts/build-plugin.mjs)'
          : 'Missing MCP App UI plugins/gerry-engine/ui/inspector.html and no built source found in packages/mcp/dist/app/inspector.html',
      );
    } else if (uiSrc && !readFileSync(uiSrc).equals(readFileSync(uiOut))) {
      errors.push(
        `Drifted MCP App UI plugins/gerry-engine/ui/inspector.html differs from '${uiSrc}' (run: node scripts/build-plugin.mjs)`,
      );
    }

    if (!existsSync(dstSchemasDir)) {
      errors.push('Missing staged plugins/gerry-engine/schemas/ (run: node scripts/build-plugin.mjs)');
    } else if (existsSync(srcSchemasDir)) {
      diffDirectoryTrees(srcSchemasDir, dstSchemasDir, 'schemas', errors);
    }

    if (!existsSync(dstCookerDir)) {
      errors.push('Missing staged plugins/gerry-engine/cooker/ (run: node scripts/build-plugin.mjs)');
    } else if (existsSync(srcCookerDir)) {
      diffDirectoryTrees(srcCookerDir, dstCookerDir, 'cooker', errors);
    }

    if (!existsSync(dstReleaseManifest)) {
      errors.push('Missing staged plugins/gerry-engine/release-manifest.json (run: node scripts/build-plugin.mjs)');
    } else if (existsSync(srcReleaseManifest) && !readFileSync(srcReleaseManifest).equals(readFileSync(dstReleaseManifest))) {
      errors.push('Drifted plugins/gerry-engine/release-manifest.json (run: node scripts/build-plugin.mjs)');
    }

    if (!existsSync(dstDocsDir)) {
      errors.push('Missing staged plugins/gerry-engine/docs/agent/ (run: node scripts/build-plugin.mjs)');
    } else if (existsSync(srcDocsDir)) {
      diffDirectoryTrees(srcDocsDir, dstDocsDir, 'docs/agent', errors);
    }

    if (!existsSync(resolve(dstMeshoptDir, 'package.json'))) {
      errors.push('Missing staged plugins/gerry-engine/node_modules/meshoptimizer/ (run: node scripts/build-plugin.mjs)');
    } else if (meshoptResolved) {
      diffMappedFiles(meshoptResolved.fileMap, dstMeshoptDir, 'node_modules/meshoptimizer', errors);
    }
  } else {
    if (mcpEntry) {
      const rolldown = await loadRolldown(repoRoot);
      mkdirSync(dirname(bundleOut), { recursive: true });
      const bundle = await rolldown({
        input: mcpEntry,
        platform: 'node',
        external: isExternalModule,
      });
      await bundle.write({
        file: bundleOut,
        format: 'esm',
        codeSplitting: false,
      });
      await bundle.close();
      let written = readFileSync(bundleOut, 'utf8');
      if (written.startsWith('#!')) {
        const nlIdx = written.indexOf('\n');
        written = nlIdx >= 0 ? written.slice(nlIdx + 1) : '';
      }
      const banner = expectedSourceHash
        ? `#!/usr/bin/env node\n${SOURCE_HASH_BANNER_PREFIX}${expectedSourceHash}\n`
        : '#!/usr/bin/env node\n';
      writeFileSync(bundleOut, `${banner}${written}`, 'utf8');
      outputs.push(bundleOut);
    } else if (!allowMissingMcp) {
      errors.push(
        "Missing MCP entrypoint 'packages/mcp/src/bin.ts' (or 'bin.mjs'). Run with '--check-static' or '--allow-missing-mcp'.",
      );
    }

    if (uiSrc) {
      mkdirSync(dirname(uiOut), { recursive: true });
      copyFileSync(uiSrc, uiOut);
      outputs.push(uiOut);
    }

    if (existsSync(srcSchemasDir)) {
      outputs.push(...syncDirectoryClean(srcSchemasDir, dstSchemasDir));
    } else if (!allowMissingMcp) {
      errors.push("Missing source schemas directory 'packages/cli/schemas'.");
    }

    if (existsSync(srcCookerDir)) {
      outputs.push(...syncDirectoryClean(srcCookerDir, dstCookerDir));
    } else if (!allowMissingMcp) {
      errors.push("Missing source cooker directory 'packages/cli/cooker'.");
    }

    if (existsSync(srcReleaseManifest)) {
      mkdirSync(dirname(dstReleaseManifest), { recursive: true });
      copyFileSync(srcReleaseManifest, dstReleaseManifest);
      outputs.push(dstReleaseManifest);
    } else if (!allowMissingMcp) {
      errors.push("Missing source release manifest 'packages/cli/release-manifest.json'.");
    }

    if (existsSync(srcDocsDir)) {
      outputs.push(...syncDirectoryClean(srcDocsDir, dstDocsDir));
    } else if (!allowMissingMcp) {
      errors.push("Missing source agent docs directory 'docs/agent'.");
    }

    if (meshoptResolved) {
      rmSync(dstMeshoptDir, { recursive: true, force: true });
      mkdirSync(dstMeshoptDir, { recursive: true });
      for (const [name, srcFile] of meshoptResolved.fileMap.entries()) {
        const dstFile = resolve(dstMeshoptDir, name);
        copyFileSync(srcFile, dstFile);
        outputs.push(dstFile);
      }
    } else if (!allowMissingMcp) {
      errors.push("Unable to resolve pure-JS 'meshoptimizer' package for standalone plugin staging.");
    }
  }

  let installedTo = null;
  if (install && errors.length === 0) {
    const destDir = resolve(
      installDir ?? resolve(homedir(), '.gemini', 'config', 'plugins', 'gerry-engine'),
    );
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    cpSync(pluginDir, destDir, {
      recursive: true,
      filter: (src) => !src.endsWith('.DS_Store') && !src.endsWith('Thumbs.db'),
    });
    installedTo = destDir;
  }

  return {
    ok: errors.length === 0,
    mode: check ? 'check' : install ? 'install' : 'build',
    pluginDir,
    bundleOut: existsSync(bundleOut) ? bundleOut : null,
    uiOut: existsSync(uiOut) ? uiOut : null,
    sourceHash: expectedSourceHash,
    staged: {
      schemas: existsSync(dstSchemasDir),
      cooker: existsSync(dstCookerDir),
      releaseManifest: existsSync(dstReleaseManifest),
      docsAgent: existsSync(dstDocsDir),
      meshoptimizer: existsSync(resolve(dstMeshoptDir, 'package.json')),
    },
    installedTo,
    errors,
    outputs,
  };
}

function parseCliArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    checkStatic: false,
    check: false,
    syncHarnesses: false,
    allowMissingMcp: false,
    install: false,
    installDir: null,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--check-static') opts.checkStatic = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--sync-harnesses') opts.syncHarnesses = true;
    else if (arg === '--allow-missing-mcp') opts.allowMissingMcp = true;
    else if (arg === '--install') opts.install = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--root') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --root');
      opts.root = resolve(next);
    } else if (arg === '--install-dir') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --install-dir');
      opts.installDir = resolve(next);
    } else {
      throw new Error(`Unknown flag '${arg}' for build-plugin.mjs`);
    }
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(__filename);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/build-plugin.mjs [--check-static] [--check] [--sync-harnesses] [--allow-missing-mcp] [--install] [--install-dir <dir>] [--root <dir>] [--json]',
    );
    process.exit(0);
  }
  const res = await buildPlugin(opts);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.ok) {
    console.log(`[build-plugin] OK (${res.mode})${res.installedTo ? ` -> ${res.installedTo}` : ''}`);
  } else {
    for (const err of res.errors) {
      console.error(`[build-plugin] ERROR: ${err}`);
    }
  }
  process.exit(res.ok ? 0 : 1);
}
