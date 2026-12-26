#!/usr/bin/env node
/**
 * Cross-platform environment variable wrapper for workspace scripts.
 * Works identically in Windows PowerShell 5.1, cmd.exe, macOS, and Linux
 * with zero third-party dependencies and zero Node 24 DEP0190 warnings.
 *
 * Usage:
 *   node scripts/run-env.mjs KEY=VAL [KEY2=VAL2 ...] -- <command> [args...]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

export function parseRunEnvArgs(argv) {
  const sepIdx = argv.indexOf('--');
  if (sepIdx < 0 || sepIdx === argv.length - 1) {
    throw new Error('Usage: node scripts/run-env.mjs KEY=VAL ... -- <command> [args...]');
  }

  const assignments = [];
  for (let i = 0; i < sepIdx; i++) {
    const assignment = argv[i];
    const eqIdx = assignment.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`[run-env] Invalid environment assignment (expected KEY=VAL): ${assignment}`);
    }
    assignments.push([assignment.slice(0, eqIdx), assignment.slice(eqIdx + 1)]);
  }

  return {
    assignments,
    cmd: argv[sepIdx + 1],
    cmdArgs: argv.slice(sepIdx + 2),
  };
}

export function findEnvValue(env, targetKey, platform = process.platform) {
  if (platform !== 'win32') {
    return env[targetKey];
  }
  const needle = targetKey.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === needle) {
      return env[key];
    }
  }
  return undefined;
}

/**
 * Merges environment assignments into a copy of `baseEnv`.
 * On Windows (`win32`), env var names are case-insensitive, so any pre-existing key
 * matching case-insensitively is removed before setting the canonical key.
 */
export function mergeEnv(baseEnv, assignments, platform = process.platform) {
  const env = { ...baseEnv };
  for (const [key, val] of assignments) {
    if (platform === 'win32') {
      const needle = key.toLowerCase();
      for (const existingKey of Object.keys(env)) {
        if (existingKey !== key && existingKey.toLowerCase() === needle) {
          delete env[existingKey];
        }
      }
    }
    env[key] = val;
  }
  return env;
}

/**
 * Quotes an argument safely for `cmd.exe /d /s /c "..."` + Windows `CommandLineToArgvW`:
 * - Rejects NUL / CR / LF control characters that break `cmd.exe` command lines.
 * - Doubles backslashes preceding `"`, preceding `%` (where `"^%"` closes quotes), and at end-of-arg.
 * - Escapes embedded `"` as `""` inside double quotes so `cmd.exe` quote parity stays balanced
 *   (preventing `&`, `|`, `<`, `>` command injection) while MSVC/UCRT `CommandLineToArgvW` decodes
 *   `""` inside quotes to a literal `"` character.
 * - Neutralizes `cmd.exe` `%VAR%` expansion by breaking `%` outside quotes with `"^%"`.
 */
export function quoteForCmdExe(arg) {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('[run-env] Refusing Windows cmd.exe argument containing CR, LF, or NUL.');
  }
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()%\\=;,!]/.test(arg)) return arg;

  // 1. Escape backslashes before `"` (`\"` -> `\\""`), before `%` (where `"^%"` closes quotes),
  //    and at end-of-string so inserted `"` delimiters are never escaped into literal quotes.
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\*)(?=%)/g, '$1$1')
    .replace(/(\\+)$/, '$1$1');

  // 2. Break `%` outside quotes with `^%` so cmd.exe phase-1 env expansion cannot match `%VAR%`
  const pctSafe = escaped.replace(/%/g, '"^%"');
  return `"${pctSafe}"`;
}

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves a command to a direct Windows `.exe` executable if it is natively invocable
 * without `cmd.exe` (respecting PATH order and PATHEXT precedence so `.cmd`/`.bat`
 * wrappers in earlier PATH entries are never shadowed).
 */
export function resolveWin32DirectExe(cmd, env) {
  const lower = cmd.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1')) {
    return null;
  }

  if (cmd.includes('\\') || cmd.includes('/')) {
    if (lower.endsWith('.exe') && isFile(cmd)) return cmd;
    if (!extname(cmd) && isFile(`${cmd}.exe`)) return `${cmd}.exe`;
    return null;
  }

  const pathEnv = findEnvValue(env, 'PATH', 'win32') || '';
  const dirs = pathEnv.split(';').filter(Boolean);
  const pathExtRaw = findEnvValue(env, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD';
  const exts = pathExtRaw
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"+|"+$/g, '');
    if (!dir) continue;
    if (lower.endsWith('.exe')) {
      const candidate = join(dir, cmd);
      if (isFile(candidate)) return candidate;
      continue;
    }
    if (extname(cmd)) {
      return null;
    }
    for (const ext of exts) {
      const candidate = join(dir, `${cmd}${ext}`);
      if (isFile(candidate)) {
        return ext === '.exe' ? candidate : null;
      }
    }
  }
  return null;
}

export function runEnv(argv, baseEnv = process.env) {
  const { assignments, cmd, cmdArgs } = parseRunEnvArgs(argv);
  const env = mergeEnv(baseEnv, assignments, process.platform);
  const npmExecPath = findEnvValue(env, 'npm_execpath', process.platform);

  let result;
  if (cmd === 'node') {
    result = spawnSync(process.execPath, cmdArgs, { stdio: 'inherit', env });
  } else if (
    process.platform === 'win32' &&
    (cmd === 'pnpm' || cmd === 'pnpm.cmd') &&
    npmExecPath &&
    existsSync(npmExecPath) &&
    ['.cjs', '.js', '.mjs'].includes(extname(npmExecPath).toLowerCase())
  ) {
    result = spawnSync(process.execPath, [npmExecPath, ...cmdArgs], {
      stdio: 'inherit',
      env,
    });
  } else if (process.platform === 'win32') {
    const directExe = resolveWin32DirectExe(cmd, env);
    if (directExe) {
      result = spawnSync(directExe, cmdArgs, { stdio: 'inherit', env });
    } else {
      const comspec = findEnvValue(env, 'ComSpec', 'win32') || 'cmd.exe';
      const commandLine = [cmd, ...cmdArgs].map(quoteForCmdExe).join(' ');
      result = spawnSync(comspec, ['/d', '/s', '/c', `"${commandLine}"`], {
        stdio: 'inherit',
        env,
        windowsVerbatimArguments: true,
      });
    }
  } else {
    result = spawnSync(cmd, cmdArgs, { stdio: 'inherit', env });
  }

  return result;
}

function isDirectCliExecution() {
  if (!process.argv[1]) return false;
  const a = resolve(process.argv[1]);
  const b = resolve(__filename);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectCliExecution()) {
  let result;
  try {
    result = runEnv(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  if (result.error) {
    console.error(`[run-env] Failed to execute command: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  process.exit(result.status ?? 1);
}
