import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { printCliJsonEnvelope, type CliJsonEnvelope } from '@gerry-engine/cli';
import { GerryMcpContext } from './context.js';
import { assertNoPrototypePollution, isPathWithinRoot, resolveCanonicalPath } from './security/sandbox.js';
import { atomicWriteFileSync } from './session/reaper.js';
import {
  handleCook,
  handleDocs,
  handleEvalRsi,
  handleInspect,
  handlePreflight,
  handleScenePatch,
  handleSim,
  handleStatus,
} from './tools/handlers-core.js';
import {
  handleLiveControl,
  handleLiveInspect,
  handleLiveSession,
  handleVisualProof,
} from './tools/handlers-live.js';

export type McpHarnessName =
  | 'antigravity'
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'vscode'
  | 'codex'
  | 'generic';

export interface GenerateHarnessConfigResult {
  readonly harness: McpHarnessName;
  readonly targetRelPath: string;
  readonly format: 'json' | 'toml';
  readonly config: Record<string, unknown> | null;
  readonly content: string;
  readonly note: string;
}

const VALID_HARNESSES = new Set<McpHarnessName>([
  'antigravity',
  'claude-code',
  'claude-desktop',
  'cursor',
  'vscode',
  'codex',
  'generic',
]);

export function generateHarnessConfig(options: {
  readonly harness: McpHarnessName;
  readonly workspaceDir?: string;
  readonly readOnly?: boolean;
}): GenerateHarnessConfigResult {
  const harness = options.harness;
  if (!VALID_HARNESSES.has(harness)) {
    throw new Error(
      `Unsupported harness '${String(harness)}'. Expected one of: ${[...VALID_HARNESSES].join(', ')}.`,
    );
  }

  const extraFlags = options.readOnly ? ['--read-only'] : [];
  const portableWs = options.workspaceDir ? options.workspaceDir.replace(/\\/g, '/') : '.';

  if (harness === 'codex') {
    const argsList = ['-y', '@gerry-engine/mcp', '--workspace', portableWs, ...extraFlags];
    const tomlArgs = argsList.map((a) => JSON.stringify(a)).join(', ');
    const content = [
      '[mcp_servers.gerry-engine]',
      'command = "npx"',
      `args = [${tomlArgs}]`,
      '',
    ].join('\n');
    return {
      harness,
      targetRelPath: '.codex/config.toml',
      format: 'toml',
      config: null,
      content,
      note: 'Codex CLI MCP configuration (.codex/config.toml or ~/.codex/config.toml)',
    };
  }

  if (harness === 'vscode') {
    const config = {
      servers: {
        'gerry-engine': {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@gerry-engine/mcp', '--workspace', '${workspaceFolder}', ...extraFlags],
        },
      },
    };
    return {
      harness,
      targetRelPath: '.vscode/mcp.json',
      format: 'json',
      config,
      content: `${JSON.stringify(config, null, 2)}\n`,
      note: 'VS Code Copilot MCP configuration (.vscode/mcp.json)',
    };
  }

  if (harness === 'cursor') {
    const config = {
      mcpServers: {
        'gerry-engine': {
          command: 'npx',
          args: ['-y', '@gerry-engine/mcp', '--workspace', '${workspaceFolder}', ...extraFlags],
        },
      },
    };
    return {
      harness,
      targetRelPath: '.cursor/mcp.json',
      format: 'json',
      config,
      content: `${JSON.stringify(config, null, 2)}\n`,
      note: 'Cursor project MCP configuration (.cursor/mcp.json)',
    };
  }

  if (harness === 'antigravity') {
    const config = {
      mcpServers: {
        'gerry-engine': {
          command: 'npx',
          args: ['-y', '@gerry-engine/mcp', '--workspace', '${workspaceFolder}', ...extraFlags],
        },
      },
    };
    return {
      harness,
      targetRelPath: '.gemini/mcp_config.json',
      format: 'json',
      config,
      content: `${JSON.stringify(config, null, 2)}\n`,
      note: 'Antigravity MCP configuration (.gemini/mcp_config.json or user mcp_config.json)',
    };
  }

  if (harness === 'claude-code') {
    const config = {
      mcpServers: {
        'gerry-engine': {
          command: 'npx',
          args: ['-y', '@gerry-engine/mcp', '--workspace', '.', ...extraFlags],
        },
      },
    };
    return {
      harness,
      targetRelPath: '.mcp.json',
      format: 'json',
      config,
      content: `${JSON.stringify(config, null, 2)}\n`,
      note: 'Claude Code project MCP configuration (.mcp.json)',
    };
  }

  if (harness === 'claude-desktop') {
    const config = {
      mcpServers: {
        'gerry-engine': {
          command: 'npx',
          args: ['-y', '@gerry-engine/mcp', '--workspace', portableWs, ...extraFlags],
        },
      },
    };
    return {
      harness,
      targetRelPath: 'claude_desktop_config.json',
      format: 'json',
      config,
      content: `${JSON.stringify(config, null, 2)}\n`,
      note: 'Claude Desktop configuration (merge into your OS Claude Desktop config file)',
    };
  }

  const genericConfig = {
    mcpServers: {
      'gerry-engine': {
        command: 'gerry-mcp',
        args: ['--workspace', portableWs, ...extraFlags],
      },
    },
  };
  return {
    harness: 'generic',
    targetRelPath: 'mcp.json',
    format: 'json',
    config: genericConfig,
    content: `${JSON.stringify(genericConfig, null, 2)}\n`,
    note: 'Generic MCP stdio server configuration',
  };
}

function takeFlagValue(args: readonly string[], idx: number, flag: string): { value: string; nextIdx: number } {
  const eqIdx = args[idx]!.indexOf('=');
  if (eqIdx > 0) {
    const v = args[idx]!.slice(eqIdx + 1);
    if (!v) throw new Error(`Missing value for ${flag}.`);
    return { value: v, nextIdx: idx };
  }
  const next = args[idx + 1];
  if (!next || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return { value: next, nextIdx: idx + 1 };
}

export async function runInitCommand(
  argv: readonly string[],
  deps: { readonly cwd?: string } = {},
): Promise<number> {
  const startedAt = performance.now();
  const cwd = resolve(deps.cwd ?? process.cwd());
  let harness: McpHarnessName = 'generic';
  let workspaceDir: string | undefined;
  let write = false;
  let readOnly = false;
  let json = false;
  let timing = false;
  let help = false;

  try {
    for (let i = 0; i < argv.length; i++) {
      const raw = argv[i]!;
      if (raw === '--help' || raw === '-h') {
        help = true;
      } else if (raw === '--write') {
        write = true;
      } else if (raw === '--read-only') {
        readOnly = true;
      } else if (raw === '--json') {
        json = true;
      } else if (raw === '--timing') {
        timing = true;
      } else if (raw === '--harness' || raw.startsWith('--harness=')) {
        const r = takeFlagValue(argv, i, '--harness');
        harness = r.value as McpHarnessName;
        i = r.nextIdx;
      } else if (raw === '--workspace' || raw.startsWith('--workspace=')) {
        const r = takeFlagValue(argv, i, '--workspace');
        workspaceDir = resolve(cwd, r.value);
        i = r.nextIdx;
      } else {
        throw new Error(`Unknown flag '${raw}' for 'gerry-mcp init'.`);
      }
    }

    if (help) {
      console.log(
        'Usage: gerry-mcp init --harness <antigravity|claude-code|claude-desktop|cursor|vscode|codex|generic> [--workspace <dir>] [--read-only] [--write] [--json]',
      );
      return 0;
    }

    const baseDir = workspaceDir ?? cwd;
    const generated = generateHarnessConfig({
      harness,
      workspaceDir: workspaceDir ? workspaceDir : undefined,
      readOnly,
    });

    let wrotePath: string | null = null;
    if (write) {
      const absTarget = resolve(baseDir, generated.targetRelPath);
      if (!isPathWithinRoot(absTarget, baseDir)) {
        throw new Error(`Refusing to write outside workspace '${baseDir}'.`);
      }
      mkdirSync(dirname(absTarget), { recursive: true });
      let finalContent = generated.content;
      if (generated.format === 'json' && generated.config && existsSync(absTarget) && statSync(absTarget).isFile()) {
        try {
          const existing = JSON.parse(readFileSync(absTarget, 'utf8')) as unknown;
          if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
            throw new Error('Top-level JSON value must be an object.');
          }
          assertNoPrototypePollution(existing);
          const rootKey = harness === 'vscode' ? 'servers' : 'mcpServers';
          const rawExistingMap = (existing as Record<string, unknown>)[rootKey];
          if (
            rawExistingMap !== undefined &&
            (!rawExistingMap || typeof rawExistingMap !== 'object' || Array.isArray(rawExistingMap))
          ) {
            throw new Error(`Existing '${rootKey}' field must be an object.`);
          }
          const existingMap = (rawExistingMap ?? {}) as Record<string, unknown>;
          const newMap = generated.config[rootKey] as Record<string, unknown>;
          const merged = {
            ...(existing as Record<string, unknown>),
            [rootKey]: {
              ...existingMap,
              ...newMap,
            },
          };
          finalContent = `${JSON.stringify(merged, null, 2)}\n`;
        } catch (err) {
          throw new Error(
            `Refusing to overwrite existing '${absTarget}' because it is not valid strict JSON (comments/JSONC or malformed syntax): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      atomicWriteFileSync(absTarget, finalContent);
      wrotePath = absTarget;
    }

    const summary = {
      harness: generated.harness,
      targetPath: generated.targetRelPath,
      format: generated.format,
      wrote: Boolean(wrotePath),
      ...(wrotePath ? { writtenPath: wrotePath } : {}),
      note: generated.note,
      config: generated.config,
      content: generated.content,
    };

    if (json) {
      printCliJsonEnvelope({
        command: 'init',
        ok: true,
        summary,
        diagnostics: [],
        timing,
        durationMs: performance.now() - startedAt,
        baseDir,
      });
    } else {
      if (wrotePath) {
        console.log(`[gerry-mcp] Wrote ${harness} config to ${wrotePath}`);
      } else {
        console.log(generated.content);
      }
    }
    return 0;
  } catch (err) {
    if (json) {
      printCliJsonEnvelope({
        command: 'init',
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_MCP_INIT_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        timing,
        durationMs: performance.now() - startedAt,
        baseDir: workspaceDir ?? cwd,
      });
    } else {
      console.error(`[gerry-mcp] ${err instanceof Error ? err.message : String(err)}`);
    }
    return 1;
  }
}

interface ParsedParityOptions {
  readonly subcmd: string;
  readonly rest: string[];
  readonly workspace?: string;
  readonly dataDir?: string;
  readonly readOnly: boolean;
  readonly json: boolean;
  readonly timing: boolean;
  readonly help: boolean;
}

function parseParityWrapperArgs(argv: readonly string[], cwd: string): ParsedParityOptions {
  let workspace: string | undefined;
  let dataDir: string | undefined;
  let readOnly = false;
  let json = false;
  let timing = false;
  let help = false;
  const remaining: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === '--workspace' || raw.startsWith('--workspace=')) {
      const r = takeFlagValue(argv, i, '--workspace');
      workspace = resolve(cwd, r.value);
      i = r.nextIdx;
    } else if (raw === '--root' || raw.startsWith('--root=')) {
      const r = takeFlagValue(argv, i, '--root');
      workspace = resolve(cwd, r.value);
      i = r.nextIdx;
    } else if (raw === '--data-dir' || raw.startsWith('--data-dir=')) {
      const r = takeFlagValue(argv, i, '--data-dir');
      dataDir = resolve(cwd, r.value);
      i = r.nextIdx;
    } else if (raw === '--read-only') {
      readOnly = true;
    } else if (raw === '--json') {
      json = true;
    } else if (raw === '--timing') {
      timing = true;
    } else if ((raw === '--help' || raw === '-h') && remaining.length === 0) {
      help = true;
    } else {
      remaining.push(raw);
    }
  }

  const [subcmd = '', ...rest] = remaining;
  return { subcmd, rest, workspace, dataDir, readOnly, json, timing, help };
}

function extractFlagsAndPositionals(args: readonly string[]): {
  readonly flags: Map<string, string | boolean>;
  readonly multiFlags: Map<string, string[]>;
  readonly positionals: string[];
} {
  const flags = new Map<string, string | boolean>();
  const multiFlags = new Map<string, string[]>();
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    if (!raw.startsWith('--')) {
      positionals.push(raw);
      continue;
    }
    const eqIdx = raw.indexOf('=');
    if (eqIdx > 0) {
      const k = raw.slice(2, eqIdx);
      const v = raw.slice(eqIdx + 1);
      flags.set(k, v);
      const list = multiFlags.get(k) ?? [];
      list.push(v);
      multiFlags.set(k, list);
      continue;
    }
    const k = raw.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(k, next);
      const list = multiFlags.get(k) ?? [];
      list.push(next);
      multiFlags.set(k, list);
      i += 1;
    } else {
      flags.set(k, true);
    }
  }

  return { flags, multiFlags, positionals };
}

function emitEnvelope(
  envelope: CliJsonEnvelope,
  json: boolean,
): number {
  if (json) {
    process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
  } else {
    console.log(
      `[gerry-mcp] ${envelope.command}: ok=${envelope.ok} diagnostics=${envelope.diagnostics.length}`,
    );
    if (envelope.diagnostics.length > 0) {
      for (const d of envelope.diagnostics) {
        console.log(`  [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
      }
    }
  }
  return envelope.ok ? 0 : 1;
}

export async function runParityCliCommand(
  argv: readonly string[],
  deps: { readonly cwd?: string; readonly projectRoot?: string; readonly ctx?: GerryMcpContext } = {},
): Promise<number> {
  const startedAt = performance.now();
  const cwd = resolve(deps.cwd ?? deps.projectRoot ?? process.cwd());
  const parsed = parseParityWrapperArgs(argv, cwd);

  if (parsed.help || !parsed.subcmd) {
    if (parsed.json) {
      printCliJsonEnvelope({
        command: 'cli',
        ok: parsed.help,
        summary: {
          subcommands: [
            'status',
            'preflight',
            'docs',
            'inspect',
            'cook',
            'scene-patch',
            'sim',
            'live-session',
            'live-control',
            'live-inspect',
            'visual',
            'eval',
            'rsi',
          ],
        },
        diagnostics: parsed.help
          ? []
          : [
              {
                code: 'GE_MCP_CLI_ARGS',
                severity: 'error',
                path: '/',
                message: 'Missing subcommand for `gerry-mcp cli <subcmd>`.',
              },
            ],
        timing: parsed.timing,
        durationMs: performance.now() - startedAt,
        baseDir: parsed.workspace ?? cwd,
      });
    } else {
      console.log(
        'Usage: gerry-mcp cli <status|preflight|docs|inspect|cook|scene-patch|sim|live-session|live-control|live-inspect|visual|eval|rsi> [args] [--workspace <dir>] [--data-dir <dir>] [--read-only] [--timing] [--json]',
      );
    }
    return parsed.help ? 0 : 1;
  }

  const workspaceDir = parsed.workspace ?? cwd;
  const ownsCtx = !deps.ctx;
  const ctx =
    deps.ctx ??
    new GerryMcpContext({
      workspaces: [workspaceDir],
      cwd: workspaceDir,
      dataDir: parsed.dataDir,
      readOnly: parsed.readOnly,
    });

  try {
    const { flags, multiFlags, positionals } = extractFlagsAndPositionals(parsed.rest);
    const sub = parsed.subcmd;

    const strFlag = (k: string): string | undefined => {
      const v = flags.get(k);
      return typeof v === 'string' ? v : undefined;
    };
    const boolFlag = (k: string): boolean | undefined => {
      const v = flags.get(k);
      if (v === true || v === 'true' || v === '1') return true;
      if (v === false || v === 'false' || v === '0') return false;
      return undefined;
    };
    const parseVec3Flag = (raw: string | undefined, flagName: string): [number, number, number] | undefined => {
      if (raw === undefined) return undefined;
      const parts = raw.split(',').map((s) => s.trim());
      if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
        throw new Error(`Invalid --${flagName} '${raw}'; expected 3 comma-separated numbers (x,y,z).`);
      }
      const nums = parts.map(Number);
      if (nums.some((n) => !Number.isFinite(n))) {
        throw new Error(`Invalid --${flagName} '${raw}'; all coordinates must be finite numbers.`);
      }
      return [nums[0]!, nums[1]!, nums[2]!];
    };

    const numFlag = (k: string): number | undefined => {
      const v = strFlag(k);
      if (v === undefined) return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };

    let res;
    if (sub === 'status') {
      res = await handleStatus(ctx, {
        workspace: workspaceDir,
        includeDoctor: boolFlag('no-doctor') ? false : true,
        includeWasm: boolFlag('no-wasm') ? false : true,
        includeTruth: boolFlag('no-truth') ? false : true,
        bundleDir: strFlag('bundle') ?? strFlag('bundle-dir') ?? strFlag('bundleDir'),
        maxEntryBytes: numFlag('max-entry-bytes') ?? numFlag('maxEntryBytes'),
        timing: parsed.timing,
      });
    } else if (sub === 'preflight') {
      const mode = boolFlag('fast')
        ? 'fast'
        : boolFlag('full')
          ? 'full'
          : boolFlag('e2e')
            ? 'e2e'
            : ((strFlag('mode') as 'changed' | 'fast' | 'full' | 'e2e' | undefined) ?? 'changed');
      const filesRaw = strFlag('files');
      res = await handlePreflight(ctx, {
        mode,
        dryRun: boolFlag('dry-run') ?? boolFlag('dryRun'),
        files: filesRaw ? filesRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        timing: parsed.timing,
        workspace: workspaceDir,
      });
    } else if (sub === 'docs' || sub === 'doc') {
      const op = (positionals[0] ?? strFlag('op') ?? 'lookup') as 'lookup' | 'schema' | 'diagnose' | 'truth';
      const query = positionals.slice(1).join(' ').trim() || strFlag('query');
      res = await handleDocs(ctx, {
        op,
        query,
        schemaName: strFlag('schema'),
        limit: numFlag('limit'),
        deepTheory: boolFlag('deep-theory') ?? boolFlag('deepTheory'),
        includeAst: boolFlag('no-ast') ? false : undefined,
        fast: boolFlag('fast'),
        workspace: workspaceDir,
      });
    } else if (sub === 'inspect') {
      const target = positionals[0] ?? strFlag('target');
      if (!target) throw new Error("Missing <target> for 'cli inspect'.");
      const aabbRaw = strFlag('aabb');
      const aabb = aabbRaw ? aabbRaw.split(',').map((s) => Number(s.trim())) : undefined;
      res = await handleInspect(ctx, {
        target,
        entity: strFlag('entity'),
        kind: strFlag('kind'),
        aabb,
        strict: boolFlag('strict'),
        compact: boolFlag('compact'),
        maxBounds: numFlag('max-bounds') ?? numFlag('maxBounds'),
        workspace: workspaceDir,
      });
    } else if (sub === 'cook') {
      const rawSub = positionals[0] ?? strFlag('subcommand') ?? 'self_test';
      const subcommand = (rawSub === 'self-test' ? 'self_test' : rawSub) as
        | 'scene'
        | 'bundle'
        | 'collision'
        | 'vat'
        | 'mesh'
        | 'ktx2'
        | 'gltf'
        | 'self_test';
      res = await handleCook(ctx, {
        subcommand,
        target: positionals[1] ?? strFlag('target'),
        out: strFlag('out') ?? strFlag('bundle') ?? positionals[2],
        strict: boolFlag('strict'),
        timing: parsed.timing,
        workspace: workspaceDir,
      });
    } else if (sub === 'scene-patch') {
      const scenePath = positionals[0] ?? strFlag('scene');
      if (!scenePath) throw new Error("Missing <scene.gscene.json> for 'cli scene-patch'.");
      const ops: Record<string, unknown>[] = [];
      for (const opStr of multiFlags.get('op') ?? []) {
        ops.push(JSON.parse(opStr) as Record<string, unknown>);
      }
      const opsStr = strFlag('ops');
      if (opsStr) {
        const parsedOps = JSON.parse(opsStr);
        if (Array.isArray(parsedOps)) ops.push(...(parsedOps as Record<string, unknown>[]));
        else ops.push(parsedOps as Record<string, unknown>);
      }
      const opsFile = strFlag('ops-file');
      if (opsFile) {
        const absOps = ctx.workspaceRoots.resolvePath(opsFile, { baseDir: workspaceDir, label: 'ops-file' });
        const parsedFile = JSON.parse(readFileSync(absOps, 'utf8'));
        if (Array.isArray(parsedFile)) ops.push(...(parsedFile as Record<string, unknown>[]));
        else ops.push(parsedFile as Record<string, unknown>);
      }
      res = await handleScenePatch(ctx, {
        scenePath,
        ops,
        dryRun: boolFlag('dry-run') ?? boolFlag('dryRun'),
        strict: boolFlag('strict'),
        rejectOverlaps: boolFlag('reject-overlaps') ?? boolFlag('rejectOverlaps'),
        manifest: strFlag('manifest'),
        workspace: workspaceDir,
      });
    } else if (sub === 'sim') {
      const knownOps = new Set([
        'run',
        'open',
        'step',
        'inject',
        'rpc',
        'oracle',
        'snapshot',
        'audio_prove',
        'trace_diff',
        'close',
      ]);
      const first = positionals[0];
      const op = (first && knownOps.has(first) ? first : 'run') as Parameters<typeof handleSim>[1]['op'];
      const entry = first && !knownOps.has(first) ? first : strFlag('entry') ?? positionals[1];
      const inputStr = strFlag('input');
      const payloadStr = strFlag('payload');
      res = await handleSim(ctx, {
        op,
        sessionId: strFlag('session') ?? strFlag('session-id'),
        entry,
        scene: strFlag('scene'),
        ticks: numFlag('ticks'),
        seed: numFlag('seed'),
        dim: numFlag('dim') as 2 | 3 | undefined,
        input: inputStr ? (JSON.parse(inputStr) as Record<string, unknown>) : undefined,
        command: strFlag('command'),
        payload: payloadStr ? JSON.parse(payloadStr) : undefined,
        tracePath: strFlag('trace') ?? (op === 'trace_diff' ? positionals[1] : undefined),
        traceBPath: strFlag('trace-b') ?? (op === 'trace_diff' ? positionals[2] : undefined),
        outWavPath: strFlag('out-wav') ?? strFlag('out'),
        includeAudio: boolFlag('include-audio') ?? boolFlag('includeAudio'),
        audioDsp: boolFlag('audio-dsp') ?? boolFlag('audioDsp'),
        requireNonSilent: boolFlag('require-non-silent'),
        requireStereo: boolFlag('require-stereo'),
        assertDeterminism: boolFlag('assert-determinism'),
        assertIdentical: boolFlag('assert-identical'),
        spatialCheck: boolFlag('spatial-check'),
        strict: boolFlag('strict'),
        workspace: workspaceDir,
      });
    } else if (sub === 'live-session') {
      const op = (positionals[0] ?? strFlag('op') ?? 'status') as Parameters<typeof handleLiveSession>[1]['op'];
      res = await handleLiveSession(ctx, {
        op,
        sessionId: strFlag('session') ?? strFlag('session-id'),
        mode: strFlag('mode') as 'dev' | 'preview' | 'url' | undefined,
        url: strFlag('url'),
        appDir: strFlag('app-dir'),
        gpu: strFlag('gpu') as 'hardware' | 'software' | undefined,
        dim: numFlag('dim') as 2 | 3 | undefined,
        seed: numFlag('seed'),
        visualProof: boolFlag('visual-proof'),
        forceModeB: boolFlag('force-mode-b'),
        forceWebGL: boolFlag('force-webgl'),
        allowSilentAudioFallback: boolFlag('allow-silent-audio-fallback'),
        workspace: workspaceDir,
      });
    } else if (sub === 'live-control') {
      const op = (positionals[0] ?? strFlag('op') ?? 'pause') as Parameters<typeof handleLiveControl>[1]['op'];
      const inputStr = strFlag('input');
      const payloadStr = strFlag('payload');
      const posStr = strFlag('pos');
      const targetStr = strFlag('target');
      res = await handleLiveControl(ctx, {
        op,
        sessionId: strFlag('session') ?? strFlag('session-id'),
        ticks: numFlag('ticks'),
        input: inputStr ? (JSON.parse(inputStr) as Record<string, unknown>) : undefined,
        pos: parseVec3Flag(posStr, 'pos'),
        target: parseVec3Flag(targetStr, 'target'),
        mode: strFlag('mode'),
        hud: boolFlag('hud'),
        debug: boolFlag('debug'),
        busId: numFlag('bus-id'),
        gain: numFlag('gain'),
        name: strFlag('name'),
        payload: payloadStr ? JSON.parse(payloadStr) : undefined,
      });
    } else if (sub === 'live-inspect') {
      const queriesStr = strFlag('queries');
      res = await handleLiveInspect(ctx, {
        sessionId: strFlag('session') ?? strFlag('session-id') ?? positionals[0],
        voiceId: numFlag('voice-id'),
        queries: queriesStr ? (JSON.parse(queriesStr) as Record<string, unknown>[]) : undefined,
      });
    } else if (sub === 'visual') {
      const op = (positionals[0] ?? strFlag('op') ?? 'capture') as Parameters<typeof handleVisualProof>[1]['op'];
      res = await handleVisualProof(ctx, {
        op,
        sessionId: strFlag('session') ?? strFlag('session-id'),
        inlineImage: boolFlag('inline-image'),
        cameraMode: strFlag('camera-mode') as 'active' | 'orbit6' | 'autoFrame' | 'topDown2d' | undefined,
        debugMode: strFlag('debug-mode') as Parameters<typeof handleVisualProof>[1]['debugMode'],
        frameCount: numFlag('frames') ?? numFlag('frame-count'),
        ticksPerFrame: numFlag('ticks-per-frame'),
        beforePngPath: strFlag('before') ?? (op === 'diff' ? positionals[1] : undefined),
        afterPngPath: strFlag('after') ?? (op === 'diff' ? positionals[2] : undefined),
        checkMobileHud: boolFlag('check-mobile-hud'),
        hideHud: boolFlag('hide-hud'),
        requireHardwareWebGpu: boolFlag('require-hardware-webgpu'),
        prefix: strFlag('prefix'),
        workspace: workspaceDir,
      });
    } else if (sub === 'eval') {
      const rawOp = (positionals[0] ?? strFlag('op') ?? 'list').replace(/-/g, '_');
      const op = (rawOp.startsWith('eval_') ? rawOp : `eval_${rawOp}`) as
        | 'eval_list'
        | 'eval_self_test'
        | 'eval_init'
        | 'eval_verify';
      res = await handleEvalRsi(ctx, {
        op,
        taskId: strFlag('task') ?? strFlag('task-id') ?? positionals[1],
        targetDir: strFlag('out') ?? strFlag('project') ?? strFlag('dir') ?? positionals[2],
        reference: boolFlag('reference'),
        workspace: workspaceDir,
      });
    } else if (sub === 'rsi') {
      const rawOp = (positionals[0] ?? strFlag('op') ?? 'query').replace(/-/g, '_');
      const op = (rawOp.startsWith('rsi_') ? rawOp : `rsi_${rawOp}`) as
        | 'rsi_capture'
        | 'rsi_query'
        | 'rsi_validate';
      const opsStr = strFlag('ops');
      res = await handleEvalRsi(ctx, {
        op,
        category: strFlag('category'),
        errorCode: strFlag('code') ?? strFlag('error-code'),
        signature: strFlag('signature'),
        message: strFlag('message'),
        incidentSha: strFlag('sha') ?? strFlag('incident-sha') ?? positionals[1],
        scenePath: strFlag('scene'),
        ops: opsStr ? (JSON.parse(opsStr) as Record<string, unknown>[]) : undefined,
        checkTruthHash: boolFlag('check-truth-hash'),
        workspace: workspaceDir,
      });
    } else {
      throw new Error(`Unknown cli subcommand '${sub}'.`);
    }

    const envelope = res.structuredContent as unknown as CliJsonEnvelope;
    return emitEnvelope(envelope, parsed.json);
  } catch (err) {
    const errRes = ctx.errorToToolResult(`cli ${parsed.subcmd}`, err, {
      baseDir: resolveCanonicalPath(workspaceDir),
      timing: parsed.timing,
      durationMs: performance.now() - startedAt,
    });
    return emitEnvelope(errRes.structuredContent as unknown as CliJsonEnvelope, parsed.json);
  } finally {
    if (ownsCtx) {
      await ctx.dispose();
    }
  }
}
