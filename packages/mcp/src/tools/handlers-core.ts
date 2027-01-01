import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  computeTruthManifest,
  diagnoseError,
  diffTraces,
  getWasmStatus,
  inspectAssetOrScene,
  lookupDocs,
  patchSceneFile,
  querySchemaPointer,
  runCookProgrammatic,
  runDoctor,
  runSim,
  type CliDiagnostic,
  type ScenePatchOperation,
} from '@gerry-engine/cli';
import {
  type AudioProofSummaryReport,
  evaluateAudioProofGates,
} from '../core/audio-proof.js';
import {
  assertSafeInputObject,
  GerryMcpContext,
  resolveMonorepoRootFromWorkspace,
  type McpToolEnvelopeResult,
  type ToolResultExtraBlock,
} from '../context.js';
import { sanitizeChildEnv, SandboxSecurityError } from '../security/sandbox.js';

export async function handleStatus(
  ctx: GerryMcpContext,
  args: {
    readonly workspace?: string;
    readonly includeDoctor?: boolean;
    readonly includeWasm?: boolean;
    readonly includeTruth?: boolean;
    readonly bundleDir?: string;
    readonly maxEntryBytes?: number;
    readonly timing?: boolean;
  } = {},
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    const includeDoctor = args.includeDoctor !== false;
    const includeWasm = args.includeWasm !== false;
    const includeTruth = args.includeTruth !== false;
    const resolvedBundleDir =
      args.bundleDir !== undefined && args.bundleDir !== ''
        ? ctx.workspaceRoots.resolvePath(args.bundleDir, {
            baseDir: workspaceDir,
            label: 'bundleDir',
          })
        : undefined;

    const diagnostics: CliDiagnostic[] = [];
    let wasm: Record<string, unknown> | null = null;
    if (includeWasm) {
      try {
        wasm = await getWasmStatus({ cwd: workspaceDir, projectRoot: workspaceDir, quiet: true });
      } catch (err) {
        diagnostics.push({
          code: 'GE_STATUS_WASM_UNAVAILABLE',
          severity: 'warn',
          path: '/wasm',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let doctor: Record<string, unknown> | null = null;
    if (includeDoctor) {
      try {
        doctor = await runDoctor({
          cwd: workspaceDir,
          projectRoot: workspaceDir,
          quiet: true,
          ...(resolvedBundleDir ? { bundleDir: resolvedBundleDir } : {}),
          ...(args.maxEntryBytes !== undefined ? { maxEntryBytes: args.maxEntryBytes } : {}),
        });
        const checks = Array.isArray(doctor.checks) ? doctor.checks : [];
        for (const c of checks as Array<{ name?: string; status?: string; detail?: string }>) {
          if (c.status === 'fail') {
            diagnostics.push({
              code: `GE_DOCTOR_${String(c.name ?? 'CHECK').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
              severity: 'warn',
              path: '/doctor',
              message: String(c.detail ?? 'Doctor check failed'),
            });
          }
        }
      } catch (err) {
        diagnostics.push({
          code: 'GE_STATUS_DOCTOR_ERROR',
          severity: 'warn',
          path: '/doctor',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let truth: Record<string, unknown> | null = null;
    if (includeTruth) {
      try {
        truth = await computeTruthManifest({
          cwd: workspaceDir,
          root: workspaceDir,
          runCargo: false,
          fast: true,
        });
      } catch (err) {
        diagnostics.push({
          code: 'GE_STATUS_TRUTH_ERROR',
          severity: 'warn',
          path: '/truth',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const summary = {
      workspaceDir,
      roots: ctx.workspaceRoots.getRoots(),
      dataDir: ctx.dataDir,
      readOnly: ctx.readOnly,
      activeSessions: {
        live: ctx.liveManager.list(),
        sim: ctx.simPool.list(),
      },
      ...(wasm ? { wasm } : {}),
      ...(doctor ? { doctor } : {}),
      ...(truth ? { truth } : {}),
    };

    return ctx.toToolResult({
      command: 'status',
      ok: true,
      summary,
      diagnostics,
      timing: args.timing,
      durationMs: performance.now() - t0,
      baseDir: workspaceDir,
    });
  } catch (err) {
    return ctx.errorToToolResult('status', err, {
      baseDir: workspaceDir,
      timing: args.timing,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handlePreflight(
  ctx: GerryMcpContext,
  args: {
    readonly mode?: 'changed' | 'fast' | 'full' | 'e2e';
    readonly dryRun?: boolean;
    readonly files?: readonly string[];
    readonly timing?: boolean;
    readonly workspace?: string;
  } = {},
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    const mode = args.mode ?? 'changed';
    if (!args.dryRun && (mode === 'full' || mode === 'e2e')) {
      ctx.assertMutable(`gerry_preflight (${mode})`);
    }

    const monorepoRoot = resolveMonorepoRootFromWorkspace(workspaceDir);
    const scriptPath = monorepoRoot ? resolve(monorepoRoot, 'scripts/preflight.mjs') : null;
    if (!scriptPath || !existsSync(scriptPath)) {
      const doctor = await runDoctor({ cwd: workspaceDir, projectRoot: workspaceDir, quiet: true });
      return ctx.toToolResult({
        command: 'preflight',
        ok: Boolean(doctor.ok),
        summary: {
          mode,
          dryRun: Boolean(args.dryRun),
          fallback: 'doctor',
          doctor,
        },
        diagnostics: doctor.ok
          ? []
          : [
              {
                code: 'GE_PREFLIGHT_DOCTOR_FAIL',
                severity: 'error',
                path: '/',
                message: 'Workspace doctor checks reported failures.',
              },
            ],
        timing: args.timing,
        durationMs: performance.now() - t0,
        baseDir: workspaceDir,
      });
    }

    const cliArgs = [scriptPath, `--${mode}`, '--json'];
    if (args.dryRun) cliArgs.push('--dry-run');
    if (args.timing) cliArgs.push('--timing');
    if (args.files && args.files.length > 0) {
      const safeRelFiles: string[] = [];
      for (const f of args.files) {
        if (typeof f !== 'string' || f.trim().length === 0 || f.includes(',')) {
          throw new SandboxSecurityError('GE_SANDBOX_INVALID_PATH', `Invalid file '${String(f)}'.`);
        }
        if (f.startsWith('-')) {
          throw new SandboxSecurityError('GE_SANDBOX_FLAG_INJECTION', `Invalid file '${f}'.`);
        }
        const absFile = ctx.workspaceRoots.resolvePath(f, {
          baseDir: workspaceDir,
          label: 'files',
        });
        const relFile = relative(workspaceDir, absFile).replace(/\\/g, '/');
        if (
          relFile === '..' ||
          relFile.startsWith('../') ||
          isAbsolute(relFile) ||
          relFile.startsWith('-')
        ) {
          throw new SandboxSecurityError(
            'GE_SANDBOX_PATH_ESCAPE',
            `Preflight file '${f}' must reside inside workspace '${workspaceDir}'.`,
          );
        }
        safeRelFiles.push(relFile || '.');
      }
      cliArgs.push('--files', safeRelFiles.join(','));
    }
    cliArgs.push('--root', workspaceDir);

    const proc = spawnSync(process.execPath, cliArgs, {
      cwd: workspaceDir,
      env: sanitizeChildEnv(process.env),
      encoding: 'utf8',
      stdio: 'pipe',
      shell: false,
      windowsHide: true,
    });
    const stdoutText = (proc.stdout ?? '').trim();
    if (stdoutText.length > 0) {
      try {
        const parsed = JSON.parse(stdoutText) as {
          ok: boolean;
          summary: Record<string, unknown> | null;
          diagnostics?: CliDiagnostic[];
        };
        return ctx.toToolResult({
          command: 'preflight',
          ok: Boolean(parsed.ok),
          summary: parsed.summary,
          diagnostics: parsed.diagnostics ?? [],
          timing: args.timing,
          durationMs: performance.now() - t0,
          baseDir: workspaceDir,
        });
      } catch {
        // fall through
      }
    }
    throw new Error(
      (proc.stderr ?? '').trim() || `Preflight failed with exit status ${String(proc.status ?? 1)}.`,
    );
  } catch (err) {
    return ctx.errorToToolResult('preflight', err, {
      baseDir: workspaceDir,
      timing: args.timing,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleDocs(
  ctx: GerryMcpContext,
  args: {
    readonly op: 'lookup' | 'schema' | 'diagnose' | 'truth';
    readonly query?: string;
    readonly schemaName?: string;
    readonly limit?: number;
    readonly deepTheory?: boolean;
    readonly includeAst?: boolean;
    readonly fast?: boolean;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);

    if (args.op === 'truth') {
      const res = await computeTruthManifest({
        cwd: workspaceDir,
        root: workspaceDir,
        runCargo: false,
        fast: args.fast ?? true,
      });
      const diags: CliDiagnostic[] = [];
      for (const [name, check] of Object.entries(res.parity)) {
        if (check.applicable && check.ok === false) {
          diags.push({
            code: `GE_TRUTH_PARITY_${name.toUpperCase()}`,
            severity: 'error',
            path: '/',
            message: check.reason ?? `Truth parity check '${name}' failed.`,
            ...(check.fix ? { hint: check.fix } : {}),
          });
        }
      }
      return ctx.toToolResult({
        command: 'doc truth',
        ok: res.ok,
        summary: res,
        diagnostics: diags,
        baseDir: res.rootDir ?? workspaceDir,
      });
    }

    if (args.op === 'lookup') {
      const query = args.query?.trim();
      if (!query) throw new Error("Missing 'query' for docs op='lookup'.");
      const res = lookupDocs(query, {
        cwd: workspaceDir,
        root: workspaceDir,
        limit: args.limit,
        deepTheory: args.deepTheory,
        includeAst: args.includeAst,
      });
      return ctx.toToolResult({
        command: 'doc lookup',
        ok: true,
        summary: res,
        diagnostics: [],
        baseDir: res.rootDir ?? workspaceDir,
      });
    }

    if (args.op === 'schema') {
      const pointer = args.query?.trim() || '/';
      const res = querySchemaPointer(pointer, {
        cwd: workspaceDir,
        root: workspaceDir,
        schema: args.schemaName,
      });
      return ctx.toToolResult({
        command: 'doc schema',
        ok: res.ok,
        summary: res,
        diagnostics: res.ok
          ? []
          : [
              {
                code: 'GE_SCHEMA_POINTER_NOT_FOUND',
                severity: 'error',
                path: res.pointer,
                message: res.error ?? `Schema pointer '${res.pointer}' not found.`,
              },
            ],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'diagnose') {
      const query = args.query?.trim();
      if (!query) throw new Error("Missing 'query' for docs op='diagnose'.");
      const res = diagnoseError(query, {
        cwd: workspaceDir,
        root: workspaceDir,
        limit: args.limit,
        deepTheory: args.deepTheory,
      });
      return ctx.toToolResult({
        command: 'doc diagnose',
        ok: true,
        summary: res,
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    throw new Error(`Unsupported docs op '${String(args.op)}'.`);
  } catch (err) {
    return ctx.errorToToolResult(`doc ${args.op}`, err, {
      baseDir: workspaceDir,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleInspect(
  ctx: GerryMcpContext,
  args: {
    readonly target: string;
    readonly entity?: string;
    readonly kind?: string;
    readonly aabb?: readonly number[];
    readonly strict?: boolean;
    readonly compact?: boolean;
    readonly maxBounds?: number;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    const absTarget = ctx.workspaceRoots.resolvePath(args.target, {
      baseDir: workspaceDir,
      label: 'target',
    });
    const aabbTuple =
      args.aabb && args.aabb.length === 6
        ? (args.aabb as unknown as readonly [number, number, number, number, number, number])
        : undefined;

    const res = await inspectAssetOrScene(absTarget, {
      cwd: workspaceDir,
      root: workspaceDir,
      strict: args.strict,
      compact: args.compact,
      maxBounds: args.maxBounds,
      entity: args.entity,
      kind: args.kind,
      aabb: aabbTuple,
    });
    return ctx.toToolResult({
      command: 'inspect',
      ok: res.ok,
      summary: res.summary,
      diagnostics: res.diagnostics,
      baseDir: res.rootDir ?? workspaceDir,
    });
  } catch (err) {
    return ctx.errorToToolResult('inspect', err, {
      baseDir: workspaceDir,
      durationMs: performance.now() - t0,
    });
  }
}

const COOK_PATH_BEARING_FLAGS = new Set([
  '--emit-rust',
  '--materials',
  '--lod-mesh',
  '--out',
  '--manifest',
  '--scene',
  '--gscnb',
  '--gcol',
]);

const COOK_NON_PATH_VALUE_FLAGS = new Set([
  '--dim',
  '--profile',
  '--ppm',
  '--collision-layer',
  '--clips',
  '--fps',
  '--max-verts',
  '--budget',
  '--normals',
  '--precision',
  '--supercompression',
  '--root-motion',
  '--event',
  '--lods',
  '--mode',
  '--colorspace',
]);

function takeCookFlagValue(
  rawArgs: readonly string[],
  idx: number,
  flag: string,
  inlineVal: string | undefined,
): { readonly value: string; readonly nextIdx: number } {
  if (inlineVal !== undefined) {
    if (inlineVal.length === 0) {
      throw new SandboxSecurityError('GE_MCP_INVALID_COOK_ARG', `Missing value for '${flag}'.`);
    }
    return { value: inlineVal, nextIdx: idx };
  }
  const next = rawArgs[idx + 1];
  if (next === undefined || next.length === 0 || next.startsWith('-')) {
    throw new SandboxSecurityError('GE_MCP_INVALID_COOK_ARG', `Missing or invalid value for '${flag}'.`);
  }
  if (/[\x00-\x1f\x7f]/.test(next)) {
    throw new SandboxSecurityError('GE_SANDBOX_CONTROL_CHAR', 'Control char in cooker arg.');
  }
  return { value: next, nextIdx: idx + 1 };
}

function sanitizeCookExtraArgs(
  ctx: GerryMcpContext,
  workspaceDir: string,
  rawArgs: readonly string[],
): string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const raw = rawArgs[i]!;
    if (/[\x00-\x1f\x7f]/.test(raw)) {
      throw new SandboxSecurityError('GE_SANDBOX_CONTROL_CHAR', 'Control char in cooker arg.');
    }
    if (!afterDoubleDash && raw === '--') {
      afterDoubleDash = true;
      out.push(raw);
      continue;
    }
    if (afterDoubleDash || !raw.startsWith('-')) {
      const abs = ctx.workspaceRoots.resolvePath(raw, {
        baseDir: workspaceDir,
        label: 'cookArgPath',
      });
      out.push(abs);
      continue;
    }
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
    if (flag === '--root' || flag === '-r') {
      throw new SandboxSecurityError(
        'GE_SANDBOX_FLAG_INJECTION',
        "Refusing '--root' in cook args; workspace boundary is enforced automatically.",
      );
    }
    if (flag === '--ldtk-map') {
      const { value, nextIdx } = takeCookFlagValue(rawArgs, i, flag, inlineVal);
      // Validate against path traversal / reserved names / absolute escapes while preserving `<int>=<material>` spec
      ctx.workspaceRoots.resolvePath(value, { baseDir: workspaceDir, label: '--ldtk-map' });
      out.push(flag, value);
      i = nextIdx;
      continue;
    }
    if (COOK_PATH_BEARING_FLAGS.has(flag)) {
      const { value, nextIdx } = takeCookFlagValue(rawArgs, i, flag, inlineVal);
      const abs = ctx.workspaceRoots.resolvePath(value, {
        baseDir: workspaceDir,
        label: flag,
      });
      out.push(flag, abs);
      i = nextIdx;
      continue;
    }
    if (flag === '--bundle') {
      if (inlineVal !== undefined) {
        if (inlineVal.length === 0) {
          throw new SandboxSecurityError('GE_MCP_INVALID_COOK_ARG', "Missing value for '--bundle='.");
        }
        const abs = ctx.workspaceRoots.resolvePath(inlineVal, {
          baseDir: workspaceDir,
          label: '--bundle',
        });
        out.push(`--bundle=${abs}`);
      } else {
        out.push('--bundle');
        const next = rawArgs[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          if (/[\x00-\x1f\x7f]/.test(next)) {
            throw new SandboxSecurityError('GE_SANDBOX_CONTROL_CHAR', 'Control char in cooker arg.');
          }
          const abs = ctx.workspaceRoots.resolvePath(next, {
            baseDir: workspaceDir,
            label: '--bundle',
          });
          out.push(abs);
          i += 1;
        }
      }
      continue;
    }
    if (COOK_NON_PATH_VALUE_FLAGS.has(flag)) {
      const { value, nextIdx } = takeCookFlagValue(rawArgs, i, flag, inlineVal);
      out.push(flag, value);
      i = nextIdx;
      continue;
    }
    if (inlineVal !== undefined && /[/\\.]/.test(inlineVal)) {
      const abs = ctx.workspaceRoots.resolvePath(inlineVal, {
        baseDir: workspaceDir,
        label: flag,
      });
      out.push(`${flag}=${abs}`);
      continue;
    }
    out.push(raw);
  }
  return out;
}

export async function handleCook(
  ctx: GerryMcpContext,
  args: {
    readonly subcommand: 'scene' | 'bundle' | 'collision' | 'vat' | 'mesh' | 'ktx2' | 'gltf' | 'self_test';
    readonly target?: string;
    readonly out?: string;
    readonly args?: readonly string[];
    readonly strict?: boolean;
    readonly timing?: boolean;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  const mappedSub = args.subcommand === 'self_test' ? 'self-test' : args.subcommand;
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    const isCheckOnly = Boolean(args.args?.includes('--check'));
    if (mappedSub !== 'self-test' && !isCheckOnly) {
      ctx.assertMutable(`gerry_cook (${mappedSub})`);
    }

    const argv: string[] = [mappedSub];
    if (args.target) {
      const absTarget = ctx.workspaceRoots.resolvePath(args.target, {
        baseDir: workspaceDir,
        label: 'target',
      });
      argv.push(absTarget);
    }
    if (args.out) {
      const absOut = ctx.workspaceRoots.resolvePath(args.out, {
        baseDir: workspaceDir,
        label: 'out',
      });
      if (mappedSub === 'bundle') {
        argv.push('--out', absOut);
      } else if (mappedSub === 'scene') {
        argv.push('--bundle', absOut);
      } else {
        argv.push(absOut);
      }
    }
    if (args.strict) argv.push('--strict');
    if (args.timing) argv.push('--timing');
    if (args.args && args.args.length > 0) {
      argv.push(...sanitizeCookExtraArgs(ctx, workspaceDir, args.args));
    }
    if (mappedSub !== 'self-test') {
      argv.push('--root', workspaceDir);
    }

    const env = await runCookProgrammatic(argv, {
      cwd: workspaceDir,
      root: workspaceDir,
      projectRoot: workspaceDir,
      strict: args.strict,
      timing: args.timing,
    });

    return ctx.toToolResult({
      command: env.command,
      ok: env.ok,
      summary: env.summary,
      diagnostics: env.diagnostics,
      timing: args.timing,
      durationMs: performance.now() - t0,
      baseDir: workspaceDir,
    });
  } catch (err) {
    return ctx.errorToToolResult(`cook ${mappedSub}`, err, {
      baseDir: workspaceDir,
      timing: args.timing,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleScenePatch(
  ctx: GerryMcpContext,
  args: {
    readonly scenePath: string;
    readonly ops: readonly Record<string, unknown>[];
    readonly dryRun?: boolean;
    readonly strict?: boolean;
    readonly rejectOverlaps?: boolean;
    readonly manifest?: string;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    assertSafeInputObject(args.ops);
    if (!args.dryRun) {
      ctx.assertMutable('gerry_scene_patch');
    }

    const absScene = ctx.workspaceRoots.resolvePath(args.scenePath, {
      baseDir: workspaceDir,
      label: 'scenePath',
    });
    const absManifest = args.manifest
      ? ctx.workspaceRoots.resolvePath(args.manifest, {
          baseDir: workspaceDir,
          label: 'manifest',
        })
      : undefined;

    const res = await patchSceneFile(
      absScene,
      args.ops as unknown as readonly ScenePatchOperation[],
      {
        cwd: workspaceDir,
        root: workspaceDir,
        manifest: absManifest,
        dryRun: args.dryRun,
        strict: args.strict,
        rejectOverlaps: args.rejectOverlaps,
      },
    );
    const { diagnostics, ...restSummary } = res;
    return ctx.toToolResult({
      command: 'scene patch',
      ok: res.ok,
      summary: restSummary,
      diagnostics,
      baseDir: res.rootDir ?? workspaceDir,
    });
  } catch (err) {
    return ctx.errorToToolResult('scene patch', err, {
      baseDir: workspaceDir,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleSim(
  ctx: GerryMcpContext,
  args: {
    readonly op:
      | 'run'
      | 'open'
      | 'step'
      | 'inject'
      | 'rpc'
      | 'oracle'
      | 'snapshot'
      | 'audio_prove'
      | 'trace_diff'
      | 'close';
    readonly sessionId?: string;
    readonly entry?: string;
    readonly scene?: string;
    readonly ticks?: number;
    readonly seed?: number;
    readonly dim?: 2 | 3;
    readonly input?: Record<string, unknown>;
    readonly command?: string;
    readonly payload?: unknown;
    readonly tracePath?: string;
    readonly traceBPath?: string;
    readonly outWavPath?: string;
    readonly includeAudio?: boolean;
    readonly audioDsp?: boolean;
    readonly requireNonSilent?: boolean;
    readonly requireStereo?: boolean;
    readonly assertDeterminism?: boolean;
    readonly assertIdentical?: boolean;
    readonly spatialCheck?: boolean;
    readonly strict?: boolean;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    assertSafeInputObject(args.input);
    assertSafeInputObject(args.payload);

    if (args.op === 'run') {
      if (!args.entry) throw new Error("sim op='run' requires 'entry'.");
      const absEntry = ctx.workspaceRoots.resolvePath(args.entry, {
        baseDir: workspaceDir,
        label: 'entry',
      });
      const absScene = args.scene
        ? ctx.workspaceRoots.resolvePath(args.scene, { baseDir: workspaceDir, label: 'scene' })
        : undefined;
      const absTrace = args.tracePath
        ? ctx.workspaceRoots.resolvePath(args.tracePath, {
            baseDir: workspaceDir,
            label: 'tracePath',
          })
        : undefined;
      const res = await runSim({
        entry: absEntry,
        cwd: workspaceDir,
        root: workspaceDir,
        scene: absScene,
        trace: absTrace,
        ticks: args.ticks,
        seed: args.seed,
        dim: args.dim,
        assertDeterminism: args.assertDeterminism,
        spatialCheck: args.spatialCheck,
        audioDsp: args.audioDsp,
        strict: args.strict,
      });
      return ctx.toToolResult({
        command: 'sim',
        ok: res.ok,
        summary: res.summary,
        diagnostics: res.diagnostics,
        baseDir: res.rootDir ?? workspaceDir,
      });
    }

    if (args.op === 'trace_diff') {
      if (!args.tracePath || !args.traceBPath) {
        throw new Error("sim op='trace_diff' requires 'tracePath' and 'traceBPath'.");
      }
      const absA = ctx.workspaceRoots.resolvePath(args.tracePath, {
        baseDir: workspaceDir,
        label: 'tracePath',
      });
      const absB = ctx.workspaceRoots.resolvePath(args.traceBPath, {
        baseDir: workspaceDir,
        label: 'traceBPath',
      });
      const diff = diffTraces(absA, absB, { cwd: workspaceDir, root: workspaceDir });
      const mustMatch = Boolean(args.assertIdentical || args.strict);
      const ok = mustMatch ? diff.identical : true;
      const diags: CliDiagnostic[] =
        mustMatch && !diff.identical
          ? [
              {
                code: 'GE_TRACE_DIVERGED',
                severity: 'error',
                path: diff.firstDivergingTick !== null ? `/ticks/${diff.firstDivergingTick}` : '/',
                message: `Traces diverged (firstDivergingTick=${String(diff.firstDivergingTick)}).`,
              },
            ]
          : [];
      return ctx.toToolResult({
        command: 'trace diff',
        ok,
        summary: diff,
        diagnostics: diags,
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'open') {
      if (!args.entry) throw new Error("sim op='open' requires 'entry'.");
      const handle = await ctx.simPool.spawnSession({
        sessionId: args.sessionId,
        workspaceDir,
        entryPath: args.entry,
        scenePath: args.scene,
        dim: args.dim,
        seed: args.seed,
        deterministicWasm: args.assertDeterminism,
        audioDsp: args.audioDsp,
        recordAudioPcm: Boolean(args.includeAudio || args.outWavPath),
        abortSignal: signal,
      });
      const snap = await handle.snapshot();
      return ctx.toToolResult({
        command: 'sim open',
        ok: true,
        summary: { sessionId: handle.sessionId, pid: handle.pid, snapshot: snap },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'audio_prove') {
      if (args.outWavPath) {
        ctx.assertMutable('gerry_sim (audio_prove --outWavPath)');
      }
      const absOutWav = args.outWavPath
        ? ctx.workspaceRoots.resolvePath(args.outWavPath, {
            baseDir: workspaceDir,
            label: 'outWavPath',
          })
        : undefined;
      const captureWav = Boolean(args.includeAudio || absOutWav);

      const finalizeAudioProof = (report: AudioProofSummaryReport): McpToolEnvelopeResult => {
        const { wavBase64, ...cleanReport } = report;
        const extraContent: ToolResultExtraBlock[] = [];
        let artifactId: string | undefined;
        if (wavBase64) {
          const art = ctx.registerArtifact({
            role: 'audio-wav',
            mimeType: 'audio/wav',
            base64: wavBase64,
            path: report.wavPath,
          });
          artifactId = art.id;
          if (args.includeAudio) {
            extraContent.push({ type: 'audio', data: wavBase64, mimeType: 'audio/wav' });
          }
        }
        return ctx.toToolResult({
          command: 'sim audio_prove',
          ok: report.verdict === 'PASS',
          summary: {
            ...cleanReport,
            ...(artifactId ? { artifactId } : {}),
          },
          diagnostics: report.reasons.map((r) => ({
            code: report.verdict === 'FAIL' ? 'GE_AUDIO_PROOF_FAIL' : 'GE_AUDIO_PROOF_INSUFFICIENT',
            severity: report.verdict === 'FAIL' ? ('error' as const) : ('warn' as const),
            path: '/audio',
            message: r,
          })),
          extraContent,
          baseDir: workspaceDir,
        });
      };

      if (args.sessionId) {
        const session = ctx.simPool.get(args.sessionId);
        if (!session) throw new Error(`Sim session '${args.sessionId}' not found.`);
        const rawProof = await session.audioProof({ captureWav });
        const report = evaluateAudioProofGates(rawProof, {
          requireNonSilent: args.requireNonSilent,
          requireStereo: args.requireStereo,
          captureWav,
          outWavPath: absOutWav,
          workspaceDir,
          sandbox: ctx.workspaceRoots,
          sessionId: session.sessionId,
        });
        return finalizeAudioProof(report);
      }

      if (!args.entry) {
        throw new Error("sim op='audio_prove' requires 'sessionId' or 'entry'.");
      }
      const totalTicks = Math.max(1, args.ticks ?? 120);

      const tempSession = await ctx.simPool.spawnSession({
        workspaceDir,
        entryPath: args.entry,
        scenePath: args.scene,
        dim: args.dim,
        seed: args.seed,
        audioDsp: true,
        recordAudioPcm: captureWav,
        abortSignal: signal,
      });

      let report: AudioProofSummaryReport;
      try {
        await tempSession.step(totalTicks);
        const rawProof = await tempSession.audioProof({ captureWav });
        report = evaluateAudioProofGates(rawProof, {
          requireNonSilent: args.requireNonSilent,
          requireStereo: args.requireStereo,
          captureWav,
          outWavPath: absOutWav,
          workspaceDir,
          sandbox: ctx.workspaceRoots,
          ticksExecuted: totalTicks,
        });
      } finally {
        await ctx.simPool.stop(tempSession.sessionId).catch(() => {});
      }

      return finalizeAudioProof(report);
    }

    const activeIds = ctx.simPool.list();
    const targetId = args.sessionId ?? (activeIds.length === 1 ? activeIds[0] : undefined);
    if (!targetId) {
      throw new Error(`sim op='${args.op}' requires 'sessionId' (active=${activeIds.join(', ') || 'none'}).`);
    }
    const session = ctx.simPool.get(targetId);
    if (!session) {
      throw new Error(`Sim session '${targetId}' not found.`);
    }

    if (args.op === 'step') {
      const res = await session.step(args.ticks ?? 1);
      return ctx.toToolResult({
        command: 'sim step',
        ok: true,
        summary: { sessionId: targetId, ...res },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }
    if (args.op === 'inject') {
      if (args.input) await session.setInput(args.input);
      if (args.command) await session.send(args.command, args.payload);
      return ctx.toToolResult({
        command: 'sim inject',
        ok: true,
        summary: { sessionId: targetId, injectedInput: Boolean(args.input), command: args.command ?? null },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }
    if (args.op === 'rpc') {
      if (!args.command) throw new Error("sim op='rpc' requires 'command'.");
      const res = await session.call(args.command, args.payload);
      return ctx.toToolResult({
        command: 'sim rpc',
        ok: true,
        summary: { sessionId: targetId, command: args.command, result: res },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }
    if (args.op === 'oracle') {
      const res = await session.oracle();
      return ctx.toToolResult({
        command: 'sim oracle',
        ok: true,
        summary: { sessionId: targetId, oracle: res },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }
    if (args.op === 'snapshot') {
      const snap = await session.snapshot();
      return ctx.toToolResult({
        command: 'sim snapshot',
        ok: true,
        summary: { sessionId: targetId, snapshot: snap },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }
    if (args.op === 'close') {
      const closed = await ctx.simPool.stop(targetId);
      return ctx.toToolResult({
        command: 'sim close',
        ok: closed,
        summary: { sessionId: targetId, closed },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    throw new Error(`Unsupported sim op '${String(args.op)}'.`);
  } catch (err) {
    return ctx.errorToToolResult(`sim ${args.op}`, err, {
      baseDir: workspaceDir,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleEvalRsi(
  ctx: GerryMcpContext,
  args: {
    readonly op:
      | 'eval_list'
      | 'eval_self_test'
      | 'eval_init'
      | 'eval_verify'
      | 'rsi_capture'
      | 'rsi_query'
      | 'rsi_validate';
    readonly taskId?: string;
    readonly targetDir?: string;
    readonly reference?: boolean;
    readonly category?: string;
    readonly errorCode?: string;
    readonly signature?: string;
    readonly message?: string;
    readonly incidentSha?: string;
    readonly scenePath?: string;
    readonly ops?: readonly Record<string, unknown>[];
    readonly checkTruthHash?: boolean;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    assertSafeInputObject(args.ops);

    if (args.op.startsWith('eval_')) {
      if (args.op === 'eval_init') {
        ctx.assertMutable('gerry_eval_rsi (eval_init)');
      }
      const monoRoot = resolveMonorepoRootFromWorkspace(workspaceDir);
      const evalScript = monoRoot ? resolve(monoRoot, 'scripts/eval/run-agent-eval.mjs') : null;
      if (!evalScript || !existsSync(evalScript)) {
        throw new Error('Eval harness script (scripts/eval/run-agent-eval.mjs) is not present in this workspace.');
      }

      const cliArgs: string[] = [evalScript];
      if (args.op === 'eval_list') {
        cliArgs.push('--list');
      } else if (args.op === 'eval_self_test') {
        cliArgs.push('--self-test');
      } else if (args.op === 'eval_init') {
        if (!args.taskId || !args.targetDir) {
          throw new Error("eval_init requires 'taskId' and 'targetDir'.");
        }
        const absOut = ctx.workspaceRoots.resolvePath(args.targetDir, {
          baseDir: workspaceDir,
          label: 'targetDir',
        });
        cliArgs.push('--init-task', args.taskId, '--out', absOut);
        if (args.reference) cliArgs.push('--reference');
      } else if (args.op === 'eval_verify') {
        if (!args.taskId || !args.targetDir) {
          throw new Error("eval_verify requires 'taskId' and 'targetDir'.");
        }
        const absProj = ctx.workspaceRoots.resolvePath(args.targetDir, {
          baseDir: workspaceDir,
          label: 'targetDir',
        });
        cliArgs.push('--verify-task', args.taskId, '--project', absProj);
      }
      cliArgs.push('--root', monoRoot!, '--json');

      const proc = spawnSync(process.execPath, cliArgs, {
        cwd: monoRoot!,
        env: sanitizeChildEnv(process.env),
        encoding: 'utf8',
        stdio: 'pipe',
        shell: false,
        windowsHide: true,
      });
      const out = (proc.stdout ?? '').trim();
      if (out.length > 0) {
        let parsed: {
          ok: boolean;
          summary: Record<string, unknown> | null;
          diagnostics?: CliDiagnostic[];
        };
        try {
          parsed = JSON.parse(out) as {
            ok: boolean;
            summary: Record<string, unknown> | null;
            diagnostics?: CliDiagnostic[];
          };
        } catch (parseErr) {
          throw new Error(
            `Eval runner returned malformed JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)}): ${out.slice(0, 240)}`,
          );
        }
        return ctx.toToolResult({
          command: `eval ${args.op.slice(5)}`,
          ok: Boolean(parsed.ok),
          summary: parsed.summary,
          diagnostics: parsed.diagnostics ?? [],
          baseDir: workspaceDir,
        });
      }
      throw new Error((proc.stderr ?? '').trim() || `Eval runner exited with ${String(proc.status ?? 1)}.`);
    }

    if (args.op === 'rsi_capture') {
      ctx.assertMutable('gerry_eval_rsi (rsi_capture)');
      if (!args.category || !args.errorCode || !args.signature || !args.message) {
        throw new Error("rsi_capture requires 'category', 'errorCode', 'signature', and 'message'.");
      }
      const res = await ctx.rsiEngine.captureIncident({
        category: args.category,
        errorCode: args.errorCode,
        signature: args.signature,
        message: args.message,
        repro: args.scenePath ? { scenePath: args.scenePath } : undefined,
      });
      return ctx.toToolResult({
        command: 'rsi capture',
        ok: true,
        summary: { path: res.path, incident: res.record },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'rsi_query') {
      const incident = args.incidentSha ? ctx.rsiEngine.getIncident(args.incidentSha) : null;
      const incidents = ctx.rsiEngine.listIncidents();
      const cards = ctx.rsiEngine.listKnowledgeCards();
      return ctx.toToolResult({
        command: 'rsi query',
        ok: true,
        summary: {
          ...(incident ? { incident } : {}),
          incidentCount: incidents.length,
          incidents: incidents.slice(0, 25),
          cardCount: cards.length,
          cards: cards.slice(0, 25),
        },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'rsi_validate') {
      if (args.incidentSha) {
        const res = await ctx.rsiEngine.verifyWitnessFix(args.incidentSha, {
          sceneRelativePath: args.scenePath,
          patchOps: args.ops as unknown as readonly ScenePatchOperation[] | undefined,
        });
        return ctx.toToolResult({
          command: 'rsi validate',
          ok: res.verdict === 'VERIFIED',
          summary: res,
          diagnostics: res.reasons.map((r) => ({
            code: `GE_RSI_${res.verdict}`,
            severity: 'error' as const,
            path: '/rsi',
            message: r,
          })),
          baseDir: workspaceDir,
        });
      }
      if (args.checkTruthHash) {
        ctx.assertMutable('gerry_eval_rsi (rsi_validate gc)');
      }
      const gc = await ctx.rsiEngine.gcKnowledgeCards({
        checkTruthHash: args.checkTruthHash,
        pruneExpiredIncidents: !ctx.readOnly,
        readOnly: ctx.readOnly,
      });
      return ctx.toToolResult({
        command: 'rsi validate',
        ok: true,
        summary: gc,
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    throw new Error(`Unsupported eval_rsi op '${String(args.op)}'.`);
  } catch (err) {
    return ctx.errorToToolResult(`eval_rsi ${args.op}`, err, {
      baseDir: workspaceDir,
      durationMs: performance.now() - t0,
    });
  }
}
