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
import { existsSync } from 'node:fs';
import { extname } from 'node:path';

const argv = process.argv.slice(2);
const sepIdx = argv.indexOf('--');

if (sepIdx < 0 || sepIdx === argv.length - 1) {
  console.error('Usage: node scripts/run-env.mjs KEY=VAL ... -- <command> [args...]');
  process.exit(2);
}

const env = { ...process.env };
for (let i = 0; i < sepIdx; i++) {
  const assignment = argv[i];
  const eqIdx = assignment.indexOf('=');
  if (eqIdx <= 0) {
    console.error(`[run-env] Invalid environment assignment (expected KEY=VAL): ${assignment}`);
    process.exit(2);
  }
  env[assignment.slice(0, eqIdx)] = assignment.slice(eqIdx + 1);
}

const cmd = argv[sepIdx + 1];
const cmdArgs = argv.slice(sepIdx + 2);

function quoteForCmdExe(arg) {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

let result;
if (cmd === 'node') {
  result = spawnSync(process.execPath, cmdArgs, { stdio: 'inherit', env });
} else if (
  process.platform === 'win32' &&
  (cmd === 'pnpm' || cmd === 'pnpm.cmd') &&
  env.npm_execpath &&
  existsSync(env.npm_execpath) &&
  ['.cjs', '.js', '.mjs'].includes(extname(env.npm_execpath).toLowerCase())
) {
  result = spawnSync(process.execPath, [env.npm_execpath, ...cmdArgs], {
    stdio: 'inherit',
    env,
  });
} else if (process.platform === 'win32') {
  const comspec = env.ComSpec || 'cmd.exe';
  const commandLine = [cmd, ...cmdArgs].map(quoteForCmdExe).join(' ');
  result = spawnSync(comspec, ['/d', '/s', '/c', `"${commandLine}"`], {
    stdio: 'inherit',
    env,
    windowsVerbatimArguments: true,
  });
} else {
  result = spawnSync(cmd, cmdArgs, { stdio: 'inherit', env });
}

if (result.error) {
  console.error(`[run-env] Failed to execute '${cmd}': ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
