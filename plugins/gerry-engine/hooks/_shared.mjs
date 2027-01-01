import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

export async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function extractWorkspaceRoot(input) {
  return (
    input.workspacePath ||
    (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : null) ||
    input.cwd ||
    process.cwd()
  );
}

export function getToolNameAndArgs(input) {
  const toolName = String(input.toolCall?.name ?? input.toolName ?? input.tool_name ?? '');
  const args = input.toolCall?.args ?? input.toolInput ?? input.tool_input ?? {};
  return { toolName, args };
}

export const FILE_WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'write_to_file',
  'multi_replace_file_content',
  'edit',
  'write',
  'multiedit',
]);

export const SHELL_TOOL_NAMES = new Set(['run_command', 'bash']);

export function extractTargetPaths(args) {
  if (!args || typeof args !== 'object') return [];
  const raw = [];
  const single = args.Path ?? args.path ?? args.file_path ?? args.target_file ?? args.TargetFile;
  if (typeof single === 'string' && single.trim()) {
    raw.push(single);
  }
  if (Array.isArray(args.TargetFiles)) {
    for (const item of args.TargetFiles) {
      if (typeof item === 'string' && item.trim()) raw.push(item);
    }
  }
  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      const p = edit?.Path ?? edit?.path ?? edit?.file_path ?? edit?.target_file ?? edit?.TargetFile;
      if (typeof p === 'string' && p.trim()) raw.push(p);
    }
  }
  return raw;
}

export function stripMatchingQuotes(rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function normalizeTargetPath(rawPath, workspaceRoot) {
  const cleaned = stripMatchingQuotes(rawPath);
  if (!cleaned) {
    return { driveRelative: false, outsideRoot: false, rel: '', raw: '' };
  }
  if (/^[A-Za-z]:(?![\\/])/.test(cleaned)) {
    return { driveRelative: true, outsideRoot: false, rel: '', raw: cleaned };
  }

  const absRoot = workspaceRoot ? resolve(String(workspaceRoot)) : null;
  const isAbsWin = /^[A-Za-z]:[\\/]/.test(cleaned);
  const absTarget = absRoot
    ? resolve(absRoot, cleaned)
    : isAbsolute(cleaned) || isAbsWin
      ? resolve(cleaned)
      : null;

  if (absRoot && absTarget) {
    const relFromRoot = relative(absRoot, absTarget).replace(/\\/g, '/');
    if (relFromRoot === '' || (!relFromRoot.startsWith('../') && relFromRoot !== '..')) {
      const norm = posix.normalize(relFromRoot || '.').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
      return { driveRelative: false, outsideRoot: false, rel: norm === '.' ? '' : norm, raw: cleaned };
    }
    return {
      driveRelative: false,
      outsideRoot: true,
      rel: posix.normalize(cleaned.replace(/\\/g, '/')).replace(/^(\.\/)+/, '').replace(/\/+$/, ''),
      raw: cleaned,
    };
  }

  const fallback = posix
    .normalize(cleaned.replace(/\\/g, '/'))
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
  return { driveRelative: false, outsideRoot: false, rel: fallback === '.' ? '' : fallback, raw: cleaned };
}

export const GENERATED_FILE_RULES = [
  {
    match: (rel) => rel === 'packages/abi/src/index.ts' || rel === 'packages/audio-host/src/abi.generated.ts',
    reason: (rel) =>
      `Cannot hand-edit generated ABI file '${rel}'. Regenerate via: cargo run -p xtask -- codegen-abi`,
  },
  {
    match: (rel) => rel === 'packages/cli/schemas/gerry-error-graph.v1.json',
    reason: (rel) =>
      `Cannot hand-edit generated error graph '${rel}'. Regenerate via: pnpm gen:agent-context --write`,
  },
  {
    match: (rel) => rel === 'packages/cli/schemas' || rel.startsWith('packages/cli/schemas/'),
    reason: (rel) =>
      `Cannot hand-edit generated JSON Schema '${rel}'. Regenerate via: pnpm gen:schemas --write`,
  },
  {
    match: (rel) => rel === 'packages/cli/cooker' || rel.startsWith('packages/cli/cooker/'),
    reason: (rel) =>
      `Cannot hand-edit staged cooker file '${rel}'. Edit tools/asset-cooker/ and run: node scripts/build-packages.mjs --sync-cooker-only`,
  },
  {
    match: (rel) => rel === 'docs/agent/api-cheatsheet.md' || rel === 'docs/agent/errors.md',
    reason: (rel) =>
      `Cannot hand-edit generated agent doc '${rel}'. Regenerate via: pnpm gen:agent-context --write`,
  },
  {
    match: (rel) => /^packages\/[^/]+\/llms\.txt$/.test(rel),
    reason: (rel) =>
      `Cannot hand-edit generated '${rel}'. Edit root llms.txt and run: pnpm gen:agent-context --write`,
  },
];

export function findMonorepoRootForHook(startDir) {
  if (!startDir) return null;
  let cur = resolve(String(startDir));
  for (let i = 0; i < 8; i++) {
    if (
      existsSync(resolve(cur, 'pnpm-workspace.yaml')) ||
      existsSync(resolve(cur, '.git')) ||
      (existsSync(resolve(cur, 'packages/abi')) && existsSync(resolve(cur, 'packages/cli')))
    ) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function matchGeneratedFileRule(relPath) {
  const low = String(relPath ?? '').toLowerCase();
  if (!low) return null;
  for (const rule of GENERATED_FILE_RULES) {
    if (rule.match(low)) {
      return rule.reason(relPath);
    }
  }
  return null;
}

export function matchGeneratedTarget(rawPath, workspaceRoot) {
  const norm = normalizeTargetPath(rawPath, workspaceRoot);
  if (norm.driveRelative) {
    return { driveRelative: true, norm, reason: null };
  }
  const directReason = matchGeneratedFileRule(norm.rel);
  if (directReason) {
    return { driveRelative: false, norm, reason: directReason };
  }

  const cleaned = norm.raw;
  if (cleaned) {
    const absTarget = workspaceRoot
      ? resolve(String(workspaceRoot), cleaned)
      : isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)
        ? resolve(cleaned)
        : null;
    const repoRoot =
      findMonorepoRootForHook(workspaceRoot) ||
      (absTarget ? findMonorepoRootForHook(dirname(absTarget)) : null);
    if (repoRoot && absTarget) {
      const repoNorm = normalizeTargetPath(absTarget, repoRoot);
      const repoReason = matchGeneratedFileRule(repoNorm.rel);
      if (repoReason) {
        return { driveRelative: false, norm: repoNorm, reason: repoReason };
      }
    }
  }

  return { driveRelative: false, norm, reason: null };
}

export function isCookerSource(relPath) {
  const low = String(relPath ?? '').toLowerCase();
  return (
    low.startsWith('tools/asset-cooker/') ||
    low === 'assets/collision-materials.json' ||
    low === 'packages/renderer-webgpu/src/asset-cooker-core.ts'
  );
}

export function resolveStateFile(input, workspaceRoot = '') {
  if (
    input.artifactDirectoryPath &&
    typeof input.artifactDirectoryPath === 'string' &&
    input.artifactDirectoryPath.trim()
  ) {
    return join(input.artifactDirectoryPath.trim(), 'scratch', '.gerry_edited_files.json');
  }

  const resolvedRoot = String(workspaceRoot || extractWorkspaceRoot(input)).replace(/\\/g, '/').toLowerCase();
  const convId =
    typeof input.conversationId === 'string' && input.conversationId.trim()
      ? input.conversationId.trim()
      : '';
  const scopeHash = createHash('sha256')
    .update(`${convId}\0${resolvedRoot}`)
    .digest('hex')
    .slice(0, 12);

  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    const pluginData = process.env.PLUGIN_DATA.trim();
    if (convId) {
      return join(pluginData, 'sessions', scopeHash, '.gerry_edited_files.json');
    }
    return join(pluginData, '.gerry_edited_files.json');
  }

  return join(tmpdir(), 'gerry-engine-hooks', scopeHash, '.gerry_edited_files.json');
}

function renameWithWinRetry(srcPath, destPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err === 'object' ? err.code : '';
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

export function atomicWriteJsonFile(targetFile, data) {
  const dir = dirname(targetFile);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.gerry_state.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  try {
    renameWithWinRetry(tmpPath, targetFile);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function withStateFileLock(stateFile, fn) {
  const dir = dirname(stateFile);
  mkdirSync(dir, { recursive: true });
  const lockFile = `${stateFile}.lock`;
  let lockFd = null;
  const deadline = Date.now() + 2500;

  while (Date.now() < deadline) {
    try {
      lockFd = openSync(lockFile, 'wx');
      break;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code !== 'EEXIST') {
        break;
      }
      try {
        const st = statSync(lockFile);
        if (Date.now() - st.mtimeMs > 5000) {
          unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      sleepSyncMs(10);
    }
  }

  try {
    return fn();
  } finally {
    if (lockFd !== null) {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        if (existsSync(lockFile)) unlinkSync(lockFile);
      } catch {
        // ignore
      }
    }
  }
}
