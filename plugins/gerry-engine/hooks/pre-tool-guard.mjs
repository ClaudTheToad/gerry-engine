#!/usr/bin/env node
import {
  extractTargetPaths,
  extractWorkspaceRoot,
  FILE_WRITE_TOOL_NAMES,
  getToolNameAndArgs,
  matchGeneratedTarget,
  readStdinJson,
  SHELL_TOOL_NAMES,
} from './_shared.mjs';

const PNPM_DIRECT_DOUBLE_DASH_SUBCMDS = new Set([
  'exec',
  'dlx',
  'create',
  'add',
  'install',
  'i',
  'remove',
  'rm',
  'uninstall',
  'link',
  'unlink',
  'patch',
  'patch-commit',
  'publish',
  'pack',
  'login',
  'logout',
  'env',
  'store',
  'config',
  'server',
  'help',
  '--help',
  '-h',
  '--version',
  '-v',
]);

const PNPM_OPTS_WITH_ARG = new Set(['-F', '--filter', '-C', '--dir', '--reporter', '--loglevel']);

const SANCTIONED_GENERATOR_RE =
  /\b(?:xtask|gen:schemas|gen:agent-context|gen-schemas\.mjs|gen-agent-context\.mjs|sync-cooker-only)\b/i;

function scanShellCommand(commandLine) {
  let inSingle = false;
  let inDouble = false;
  let unquoted = '';
  const ampersands = [];

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];

    if (inSingle) {
      if (ch === "'") {
        if (commandLine[i + 1] === "'") {
          i++;
          continue;
        }
        inSingle = false;
      }
      unquoted += ' ';
      continue;
    }

    if (inDouble) {
      // In Windows PowerShell 5.1, backtick (`) and doubled quote ("") escape inside double quotes.
      // Backslash (\) is strictly literal and NEVER escapes the closing quote.
      if (ch === '`') {
        i++;
        unquoted += ' ';
        continue;
      }
      if (ch === '"') {
        if (commandLine[i + 1] === '"') {
          i++;
          unquoted += ' ';
          continue;
        }
        inDouble = false;
      }
      unquoted += ' ';
      continue;
    }

    if (ch === '`') {
      const next = commandLine[i + 1];
      if (next === '&') {
        // Escaped `&` in PowerShell (e.g. ``echo ok `& calc`` or ``echo ok `&& calc``) still breaks commands.
        ampersands.push({ idx: unquoted.length, escaped: true, doubled: commandLine[i + 2] === '&' });
      }
      i++;
      unquoted += ' ';
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      unquoted += ' ';
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      unquoted += ' ';
      continue;
    }

    if (ch === '&') {
      if (commandLine[i + 1] === '&') {
        ampersands.push({ idx: unquoted.length, escaped: false, doubled: true });
        unquoted += '&&';
        i++;
        continue;
      }
      ampersands.push({ idx: unquoted.length, escaped: false, doubled: false });
    }

    unquoted += ch;
  }

  return { unquoted, ampersands };
}

function findInvalidWinPowerShellOp(commandLine, scan) {
  const { unquoted, ampersands } = scan;

  if (unquoted.includes('||')) {
    return { op: '||', kind: 'chain' };
  }

  for (const item of ampersands) {
    if (item.doubled) {
      return { op: item.escaped ? '`&&' : '&&', kind: 'chain' };
    }
    const before = unquoted.slice(0, item.idx);
    // Allow stream redirections such as `2>&1`, `>&1`, `*>&1`.
    if (!item.escaped && /[0-9*]?>\s*$/.test(before)) {
      continue;
    }
    // Allow PowerShell's call operator `&` at statement boundary (`& node ...`, `(& pnpm ...)`, `a; & b`).
    if (!item.escaped && /(?:^|[;\r\n({|])\s*$/.test(before)) {
      continue;
    }
    return { op: item.escaped ? '`&' : '&', kind: 'chain' };
  }

  return null;
}

function hasPnpmScriptDoubleDash(unquoted) {
  const statements = unquoted.split(/[;\r\n|(){}]+/);
  for (const rawStmt of statements) {
    const stmt = rawStmt.replace(/^\s*(?:&\s+)?/, '').trim();
    if (!stmt) continue;
    const tokens = stmt.split(/\s+/).filter(Boolean);
    if (tokens.length < 3) continue;

    let idx = 0;
    const head = tokens[0].toLowerCase();
    if (head === 'corepack' && tokens[1]?.toLowerCase() === 'pnpm') {
      idx = 2;
    } else if (/^pnpm(?:\.cmd|\.exe|\.cjs)?$/.test(head)) {
      idx = 1;
    } else {
      continue;
    }

    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      const flag = tokens[idx];
      idx++;
      if (!flag.includes('=') && PNPM_OPTS_WITH_ARG.has(flag) && idx < tokens.length) {
        idx++;
      }
    }
    if (idx >= tokens.length) continue;

    let sub = tokens[idx].toLowerCase();
    idx++;
    let explicitRun = false;
    if (sub === 'run' || sub === 'run-script') {
      explicitRun = true;
      if (idx >= tokens.length) continue;
      sub = tokens[idx].toLowerCase();
      idx++;
    }

    if (!explicitRun && PNPM_DIRECT_DOUBLE_DASH_SUBCMDS.has(sub)) {
      continue;
    }

    for (let j = idx; j < tokens.length; j++) {
      if (tokens[j] === '--') {
        return true;
      }
    }
  }
  return false;
}

function findCatastrophicShellCommand(commandLine) {
  if (/(?:^|[;\r\n|(&])\s*(?:&\s+)?rm\s+(?:[^\r\n;|&]*\s)?(?:-[A-Za-z]*r[A-Za-z]*f|-[A-Za-z]*f[A-Za-z]*r|--recursive\s+--force|--force\s+--recursive)\b[^\r\n;|&]*(?:\s|^)["']?(?:\/\*?|~|\$HOME|[A-Za-z]:[\\/]+\*?)["']?(?:\s|$|[;\r\n|)&])/i.test(commandLine)) {
    return 'Destructive recursive root deletion command is blocked.';
  }
  if (/(?:^|[;\r\n|(&])\s*(?:&\s+)?(?:Remove-Item|ri|del|rd|rmdir)\b[^\r\n;|&]*["']?(?:[A-Za-z]:[\\/]{1,2}\*?|\s\/\*?)["']?(?:\s|$|[;\r\n|)&])/i.test(commandLine) &&
    /(?:-Recurse\b|\/s\b)/i.test(commandLine)
  ) {
    return 'Destructive recursive drive/root Remove-Item command is blocked.';
  }
  if (/\b(?:Format-Volume|Clear-Disk|mkfs(?:\.[a-z0-9]+)?)\b/i.test(commandLine) ||
    /\bdd\b[^\r\n|;]*\bof=\/dev\//i.test(commandLine)
  ) {
    return 'Disk-formatting or raw block-device write command is blocked.';
  }
  if (/\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\r\n|;]*\|\s*(?:sh|bash|zsh|pwsh|powershell(?:\.exe)?|iex|Invoke-Expression)\b/i.test(commandLine)) {
    return 'Pipe-to-shell remote code execution is blocked.';
  }
  return null;
}

function findShellWriteToGenerated(commandLine, workspaceRoot) {
  if (SANCTIONED_GENERATOR_RE.test(commandLine)) {
    return null;
  }
  const writeTargetRe =
    /(?:>{1,2}\s*|(?:\b(?:Set-Content|Out-File|Add-Content|tee)\b\s+(?:-(?:Path|LiteralPath|FilePath)\s+)?))(["']?[^\s;|&>"']+["']?)/gi;

  for (const match of commandLine.matchAll(writeTargetRe)) {
    const candidate = match[1];
    if (!candidate || candidate.startsWith('&') || candidate.startsWith('-')) continue;
    const check = matchGeneratedTarget(candidate, workspaceRoot);
    if (check.driveRelative) {
      return `Drive-relative path '${check.norm.raw}' in shell write is forbidden; use an explicit workspace path.`;
    }
    if (check.reason) return check.reason;
  }
  return null;
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason }) + '\n');
}

async function main() {
  try {
    const input = await readStdinJson();
    const { toolName, args } = getToolNameAndArgs(input);
    const lowTool = toolName.toLowerCase();
    const workspaceRoot = extractWorkspaceRoot(input);

    if (FILE_WRITE_TOOL_NAMES.has(lowTool)) {
      for (const targetPath of extractTargetPaths(args)) {
        const check = matchGeneratedTarget(targetPath, workspaceRoot);
        if (check.driveRelative) {
          deny(`Ambiguous drive-relative Windows path '${check.norm.raw}' is forbidden; pass a workspace-relative or full path.`);
          return;
        }
        if (check.reason) {
          deny(check.reason);
          return;
        }
      }
      process.stdout.write('{}\n');
      return;
    }

    if (SHELL_TOOL_NAMES.has(lowTool)) {
      const commandLine = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
      const platform = input.platform ?? process.env.GERRY_HOOK_PLATFORM ?? process.platform;

      const catastrophic = findCatastrophicShellCommand(commandLine);
      if (catastrophic) {
        deny(catastrophic);
        return;
      }

      const shellWriteErr = findShellWriteToGenerated(commandLine, workspaceRoot);
      if (shellWriteErr) {
        deny(shellWriteErr);
        return;
      }

      const scan = scanShellCommand(commandLine);

      if (platform === 'win32') {
        const invalid = findInvalidWinPowerShellOp(commandLine, scan);
        if (invalid) {
          deny(
            `Windows PowerShell 5.1 forbids '${invalid.op}' command chaining (GE_ENV_PS51_CHAINING). Use ';' instead (e.g. 'cmd1; cmd2').`,
          );
          return;
        }
      }

      if (hasPnpmScriptDoubleDash(scan.unquoted)) {
        deny(
          `pnpm 10.22.0 forbids '--' before script flags (GE_ENV_PNPM_DOUBLE_DASH). Pass flags directly without '--', e.g. 'pnpm preflight --changed --json'.`,
        );
        return;
      }
    }

    process.stdout.write('{}\n');
  } catch {
    process.stdout.write('{}\n');
  }
}

await main();
