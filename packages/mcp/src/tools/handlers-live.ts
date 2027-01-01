import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { CliDiagnostic } from '@gerry-engine/cli';
import { evaluateLiveAudioProof } from '../core/audio-proof.js';
import type { LiveSessionHandle, VisualDebugMode } from '../core/live-session.js';
import {
  captureFilmstripProof,
  captureVisualProof,
  diffVisualProof,
  proveVisualContract,
  type VisualProofBundle,
} from '../core/visual-proof.js';
import {
  assertSafeInputObject,
  GerryMcpContext,
  type McpToolEnvelopeResult,
  type ToolResultExtraBlock,
} from '../context.js';
import {
  isPathWithinRoot,
  MAX_APP_TOOL_RESULT_BYTES,
  SandboxSecurityError,
} from '../security/sandbox.js';

const MAX_GET_ARTIFACT_FILE_BYTES = 2 * 1024 * 1024;
const ALLOWED_ARTIFACT_EXTENSIONS = new Set(['.png', '.wav', '.json']);
import { LOOK_PRESET_NAMES, type LookPresetName } from './schemas.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveActiveLiveSession(
  ctx: GerryMcpContext,
  sessionId?: string,
): LiveSessionHandle {
  if (sessionId) {
    const found = ctx.liveManager.get(sessionId);
    if (!found) {
      throw new Error(`Live session '${sessionId}' not found (active: ${ctx.liveManager.list().join(', ') || 'none'}).`);
    }
    return found;
  }
  const active = ctx.liveManager.list();
  if (active.length === 1) {
    const only = ctx.liveManager.get(active[0]!);
    if (only) return only;
  }
  throw new Error(
    active.length === 0
      ? 'No active live session. Start one with gerry_live_session(op="start") first.'
      : `Multiple live sessions active (${active.join(', ')}); pass sessionId explicitly.`,
  );
}

function registerBundleArtifacts(
  ctx: GerryMcpContext,
  bundle: VisualProofBundle,
): ReadonlyArray<VisualProofBundle['artifacts'][number] & { readonly artifactId: string }> {
  return bundle.artifacts.map((art) => {
    const mimeType = art.path.endsWith('.png') ? 'image/png' : 'application/json';
    const stored = ctx.registerArtifact({
      role: art.role,
      mimeType,
      path: art.path,
      bytes: art.bytes,
    });
    return { ...art, artifactId: stored.id };
  });
}

export async function handleLiveSession(
  ctx: GerryMcpContext,
  args: {
    readonly op: 'start' | 'status' | 'reload' | 'stop' | 'stop_all';
    readonly sessionId?: string;
    readonly mode?: 'dev' | 'preview' | 'url';
    readonly url?: string;
    readonly appDir?: string;
    readonly gpu?: 'hardware' | 'software';
    readonly dim?: 2 | 3;
    readonly seed?: number;
    readonly visualProof?: boolean;
    readonly forceModeB?: boolean;
    readonly forceWebGL?: boolean;
    readonly allowSilentAudioFallback?: boolean;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);

    if (args.op === 'start') {
      ctx.assertMutable('gerry_live_session (start)');
      const handle = await ctx.liveManager.start({
        sessionId: args.sessionId,
        workspaceDir,
        appDir: args.appDir,
        mode: args.mode,
        url: args.url,
        gpu: args.gpu,
        dim: args.dim,
        seed: args.seed,
        visualProof: args.visualProof,
        forceModeB: args.forceModeB,
        forceWebGL: args.forceWebGL,
        allowSilentAudioFallback: args.allowSilentAudioFallback,
        abortSignal: signal,
      });
      const status = await handle.getStatus();
      return ctx.toToolResult({
        command: 'live start',
        ok: true,
        summary: status,
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'status') {
      if (!args.sessionId && ctx.liveManager.list().length === 0) {
        return ctx.toToolResult({
          command: 'live status',
          ok: true,
          summary: { sessions: [], activeCount: 0 },
          diagnostics: [],
          baseDir: workspaceDir,
        });
      }
      if (!args.sessionId && ctx.liveManager.list().length > 1) {
        const statuses = await Promise.all(
          ctx.liveManager.list().map((id) => ctx.liveManager.get(id)!.getStatus()),
        );
        return ctx.toToolResult({
          command: 'live status',
          ok: true,
          summary: { sessions: statuses, activeCount: statuses.length },
          diagnostics: [],
          baseDir: workspaceDir,
        });
      }
      const handle = resolveActiveLiveSession(ctx, args.sessionId);
      const status = await handle.getStatus();
      return ctx.toToolResult({
        command: 'live status',
        ok: true,
        summary: status,
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'reload') {
      ctx.assertMutable('gerry_live_session (reload)');
      const handle = resolveActiveLiveSession(ctx, args.sessionId);
      const status = await handle.respawnTab({
        url: args.url,
        dim: args.dim,
        seed: args.seed,
        visualProof: args.visualProof,
      });
      return ctx.toToolResult({
        command: 'live reload',
        ok: true,
        summary: status,
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'stop') {
      const handle = resolveActiveLiveSession(ctx, args.sessionId);
      const stopped = await ctx.liveManager.stop(handle.sessionId);
      return ctx.toToolResult({
        command: 'live stop',
        ok: stopped,
        summary: { sessionId: handle.sessionId, stopped },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    if (args.op === 'stop_all') {
      const ids = [...ctx.liveManager.list()];
      await ctx.liveManager.stopAll();
      return ctx.toToolResult({
        command: 'live stop_all',
        ok: true,
        summary: { stoppedIds: ids, count: ids.length },
        diagnostics: [],
        baseDir: workspaceDir,
      });
    }

    throw new Error(`Unsupported live_session op '${String(args.op)}'.`);
  } catch (err) {
    return ctx.errorToToolResult(`live ${args.op}`, err, {
      baseDir: workspaceDir,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleLiveControl(
  ctx: GerryMcpContext,
  args: {
    readonly op:
      | 'pause'
      | 'resume'
      | 'step_ticks'
      | 'inject_input'
      | 'set_camera'
      | 'clear_camera'
      | 'set_debug'
      | 'set_overlays'
      | 'set_bus_gain'
      | 'resume_audio'
      | 'toggle_hud'
      | 'rpc_send'
      | 'rpc_call'
      | 'set_look'
      | 'apply_preset';
    readonly sessionId?: string;
    readonly ticks?: number;
    readonly input?: Record<string, unknown>;
    readonly pos?: readonly [number, number, number];
    readonly target?: readonly [number, number, number];
    readonly mode?: string;
    readonly hud?: boolean;
    readonly debug?: boolean;
    readonly busId?: number;
    readonly gain?: number;
    readonly name?: string;
    readonly payload?: unknown;
    readonly preset?: LookPresetName;
    readonly look?: Record<string, unknown>;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  try {
    ctx.assertNotAborted(signal);
    assertSafeInputObject(args.input);
    assertSafeInputObject(args.payload);
    assertSafeInputObject(args.look);
    ctx.assertMutable(`gerry_live_control (${args.op})`);

    const session = resolveActiveLiveSession(ctx, args.sessionId);
    let result: Record<string, unknown> = { sessionId: session.sessionId, op: args.op };

    switch (args.op) {
      case 'pause':
        await session.setPaused(true);
        break;
      case 'resume':
        await session.setPaused(false);
        break;
      case 'step_ticks':
        result = { ...result, ...(await session.stepTicks(args.ticks ?? 1)) };
        break;
      case 'inject_input':
        await session.injectInput(args.input ?? null);
        break;
      case 'set_camera':
        if (!args.pos) throw new Error("live_control op='set_camera' requires 'pos'.");
        await session.setCameraPose(args.pos, args.target);
        break;
      case 'clear_camera':
        await session.setCameraPose(null);
        break;
      case 'set_debug': {
        const mode = (args.mode ?? 'pbr') as VisualDebugMode;
        result = { ...result, ...(await session.setVisualDebugMode(mode)) };
        break;
      }
      case 'set_overlays':
        await session.setOverlaysVisible({ hud: args.hud, debug: args.debug });
        break;
      case 'toggle_hud':
        if (args.hud === undefined) {
          result = { ...result, ...(await session.toggleHud()) };
        } else {
          await session.setOverlaysVisible({ hud: args.hud });
        }
        break;
      case 'set_bus_gain':
        await session.setBusGain(args.busId ?? 0, args.gain ?? 1);
        break;
      case 'resume_audio':
        await session.resumeAudio();
        break;
      case 'rpc_send':
        if (!args.name) throw new Error("live_control op='rpc_send' requires 'name'.");
        await session.sendGameCommand(args.name, args.payload);
        break;
      case 'rpc_call':
        if (!args.name) throw new Error("live_control op='rpc_call' requires 'name'.");
        result = { ...result, response: await session.callGameRpc(args.name, args.payload) };
        break;
      case 'set_look': {
        if (!isPlainObject(args.look)) {
          throw new Error("live_control op='set_look' requires 'look' to be a non-null plain object.");
        }
        const look = await session.setLook(args.look);
        if (look) result = { ...result, look };
        break;
      }
      case 'apply_preset': {
        if (
          typeof args.preset !== 'string' ||
          !LOOK_PRESET_NAMES.includes(args.preset as LookPresetName)
        ) {
          throw new Error(
            `live_control op='apply_preset' requires 'preset' (${LOOK_PRESET_NAMES.join(', ')}).`,
          );
        }
        const look = await session.applyLookPreset(args.preset as LookPresetName);
        result = { ...result, preset: args.preset, ...(look ? { look } : {}) };
        break;
      }
      default:
        throw new Error(`Unsupported live_control op '${String(args.op)}'.`);
    }

    return ctx.toToolResult({
      command: `live ${args.op}`,
      ok: true,
      summary: result,
      diagnostics: [],
      baseDir: session.workspaceDir,
    });
  } catch (err) {
    return ctx.errorToToolResult(`live ${args.op}`, err, {
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleLiveInspect(
  ctx: GerryMcpContext,
  args: {
    readonly sessionId?: string;
    readonly queries?: readonly Record<string, unknown>[];
    readonly voiceId?: number;
    readonly entityIds?: readonly number[];
  } = {},
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  try {
    ctx.assertNotAborted(signal);
    assertSafeInputObject(args.queries);

    const activeIds = ctx.liveManager.list();
    // Zero-arg aux_pane / inspector dashboard mode when no live session is active yet
    if (!args.sessionId && activeIds.length === 0) {
      return ctx.toToolResult({
        command: 'live inspect',
        ok: true,
        summary: {
          mode: 'aux_pane',
          workspaceDir: ctx.getPrimaryRoot(),
          activeLiveSessions: [],
          activeSimSessions: ctx.simPool.list(),
          artifacts: ctx.listArtifacts(),
        },
        diagnostics: [],
        baseDir: ctx.getPrimaryRoot(),
      });
    }

    const session = resolveActiveLiveSession(ctx, args.sessionId);
    const [snapshot, metrics, audio, buffers, evaluatedLook] = await Promise.all([
      session.snapshot(),
      session.requestMetrics().catch(() => ({})),
      session.audioTelemetry(args.voiceId ?? 0).catch(() => null),
      session.getBuffers(),
      typeof session.getLook === 'function' ? session.getLook().catch(() => null) : Promise.resolve(null),
    ]);
    const look =
      evaluatedLook ??
      (snapshot && typeof snapshot === 'object' && 'look' in snapshot && isPlainObject(snapshot.look)
        ? snapshot.look
        : null);

    const audioProof = audio ? evaluateLiveAudioProof(audio, { requireRunningContext: false }) : null;

    const queryResults: Record<string, unknown> = {};
    if (args.queries && args.queries.length > 0) {
      for (let i = 0; i < args.queries.length; i++) {
        const qItem: Record<string, unknown> = args.queries[i]!;
        const qType = String(qItem.type ?? `query_${i}`);
        queryResults[qType] = await session.inspect(qItem as Parameters<LiveSessionHandle['inspect']>[0]);
      }
    } else {
      queryResults.renderBreakdown = await session.inspect({ type: 'renderBreakdown' }).catch(() => null);
      queryResults.entities = await session
        .inspect({ type: 'entities', entityIds: args.entityIds, limit: 32 })
        .catch(() => null);
    }

    return ctx.toToolResult({
      command: 'live inspect',
      ok: true,
      summary: {
        sessionId: session.sessionId,
        url: session.url,
        gpu: session.gpu,
        snapshot,
        metrics,
        audioTelemetry: audio,
        audioProof,
        buffers,
        ...(look ? { look } : {}),
        queries: queryResults,
        artifacts: ctx.listArtifacts(),
      },
      diagnostics: [],
      baseDir: session.workspaceDir,
    });
  } catch (err) {
    return ctx.errorToToolResult('live inspect', err, {
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleVisualProof(
  ctx: GerryMcpContext,
  args: {
    readonly op: 'capture' | 'filmstrip' | 'diff' | 'prove';
    readonly sessionId?: string;
    readonly inlineImage?: boolean;
    readonly cameraMode?: 'active' | 'orbit6' | 'autoFrame' | 'topDown2d';
    readonly debugMode?: VisualDebugMode;
    readonly targetBounds?: {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    };
    readonly targetPoint?: readonly [number, number, number];
    readonly frameCount?: number;
    readonly ticksPerFrame?: number;
    readonly beforePngPath?: string;
    readonly afterPngPath?: string;
    readonly checkMobileHud?: boolean;
    readonly hideHud?: boolean;
    readonly requireHardwareWebGpu?: boolean;
    readonly prefix?: string;
    readonly workspace?: string;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  const t0 = performance.now();
  let workspaceDir = ctx.getPrimaryRoot();
  try {
    ctx.assertNotAborted(signal);
    workspaceDir = ctx.resolveWorkspace(args.workspace);
    ctx.assertMutable(`gerry_visual_proof (${args.op})`);

    let bundle: VisualProofBundle;
    if (args.op === 'diff') {
      if (!args.beforePngPath || !args.afterPngPath) {
        throw new Error("visual_proof op='diff' requires 'beforePngPath' and 'afterPngPath'.");
      }
      const absBefore = ctx.workspaceRoots.resolvePath(args.beforePngPath, {
        baseDir: workspaceDir,
        label: 'beforePngPath',
      });
      const absAfter = ctx.workspaceRoots.resolvePath(args.afterPngPath, {
        baseDir: workspaceDir,
        label: 'afterPngPath',
      });
      if (!existsSync(absBefore) || !statSync(absBefore).isFile()) {
        throw new SandboxSecurityError(
          'GE_MCP_FILE_NOT_FOUND',
          `beforePngPath file does not exist: '${args.beforePngPath}'.`,
        );
      }
      if (!existsSync(absAfter) || !statSync(absAfter).isFile()) {
        throw new SandboxSecurityError(
          'GE_MCP_FILE_NOT_FOUND',
          `afterPngPath file does not exist: '${args.afterPngPath}'.`,
        );
      }
      bundle = await diffVisualProof(
        readFileSync(absBefore),
        readFileSync(absAfter),
        {
          workspaceDir,
          dataDir: ctx.dataDir,
          inlineImage: args.inlineImage,
          prefix: args.prefix,
        },
        { sandbox: ctx.workspaceRoots, compositor: ctx.compositor },
      );
    } else {
      const session = resolveActiveLiveSession(ctx, args.sessionId);
      workspaceDir = session.workspaceDir;
      const commonOpts = {
        dataDir: ctx.dataDir,
        inlineImage: args.inlineImage,
        cameraMode: args.cameraMode,
        debugMode: args.debugMode,
        targetBounds: args.targetBounds,
        targetPoint: args.targetPoint,
        hideHud: args.hideHud,
        requireHardwareWebGpu: args.requireHardwareWebGpu,
        prefix: args.prefix,
      };
      if (args.op === 'capture') {
        bundle = await captureVisualProof(session, commonOpts, {
          sandbox: ctx.workspaceRoots,
        });
      } else if (args.op === 'filmstrip') {
        bundle = await captureFilmstripProof(
          session,
          {
            ...commonOpts,
            frameCount: args.frameCount,
            ticksPerFrame: args.ticksPerFrame,
          },
          { sandbox: ctx.workspaceRoots },
        );
      } else {
        bundle = await proveVisualContract(
          session,
          {
            ...commonOpts,
            checkMobileHud: args.checkMobileHud,
          },
          { sandbox: ctx.workspaceRoots },
        );
      }
    }

    const registeredArtifacts = registerBundleArtifacts(ctx, bundle);
    const { inlineImageBase64, ...cleanBundle } = bundle;
    const extraContent: ToolResultExtraBlock[] = [];
    if (args.inlineImage && inlineImageBase64) {
      extraContent.push({
        type: 'image',
        data: inlineImageBase64,
        mimeType: 'image/png',
      });
    }

    const diagnostics: CliDiagnostic[] = bundle.reasons.map((r) => ({
      code:
        bundle.verdict === 'FAIL'
          ? 'GE_VISUAL_PROOF_FAIL'
          : 'GE_VISUAL_PROOF_INSUFFICIENT_EVIDENCE',
      severity: bundle.verdict === 'FAIL' ? 'error' : 'warn',
      path: '/visual',
      message: r,
    }));

    return ctx.toToolResult({
      command: `visual ${args.op}`,
      ok: bundle.verdict === 'PASS',
      summary: {
        ...cleanBundle,
        artifacts: registeredArtifacts,
      },
      diagnostics,
      extraContent,
      baseDir: workspaceDir,
    });
  } catch (err) {
    return ctx.errorToToolResult(`visual ${args.op}`, err, {
      baseDir: workspaceDir,
      durationMs: performance.now() - t0,
    });
  }
}

export async function handleAppGetArtifact(
  ctx: GerryMcpContext,
  args: { readonly artifactId?: string; readonly path?: string },
): Promise<McpToolEnvelopeResult> {
  try {
    if (args.artifactId) {
      const entry = ctx.getArtifact(args.artifactId);
      if (!entry) {
        throw new Error(`Artifact '${args.artifactId}' not found.`);
      }
      if (entry.path && (!existsSync(entry.path) || !statSync(entry.path).isFile()) && entry.base64 === undefined && entry.text === undefined) {
        throw new Error(`Artifact '${args.artifactId}' backing file does not exist.`);
      }
      return ctx.toToolResult({
        command: 'app get_artifact',
        ok: true,
        summary: entry,
        diagnostics: [],
        omitBase64FromText: true,
        maxPayloadBytes: MAX_APP_TOOL_RESULT_BYTES,
      });
    }
    if (args.path) {
      if (typeof args.path !== 'string' || args.path.trim().length === 0) {
        throw new SandboxSecurityError('GE_SANDBOX_INVALID_PATH', 'Artifact path must be a non-empty string.');
      }
      if (/[\0-\x1f\x7f]/.test(args.path) || args.path.trim().startsWith('-')) {
        throw new SandboxSecurityError('GE_SANDBOX_INVALID_PATH', `Unsafe artifact path '${args.path}'.`);
      }
      const trimmedPath = args.path.trim();
      const candidate = isAbsolute(trimmedPath)
        ? resolve(trimmedPath)
        : resolve(ctx.dataDir, trimmedPath);
      if (!isPathWithinRoot(candidate, ctx.dataDir)) {
        throw new SandboxSecurityError(
          'GE_SANDBOX_PATH_ESCAPE',
          `Artifact path '${args.path}' escapes MCP artifact directory '${ctx.dataDir}'.`,
        );
      }
      const ext = extname(candidate).toLowerCase();
      if (!ALLOWED_ARTIFACT_EXTENSIONS.has(ext)) {
        throw new SandboxSecurityError(
          'GE_SANDBOX_UNSAFE_ARTIFACT_EXT',
          `Artifact file extension '${ext || '(none)'}' is not allowed; expected .png, .wav, or .json.`,
        );
      }
      if (!existsSync(candidate)) {
        throw new Error(`Artifact file '${args.path}' does not exist.`);
      }
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() && !isPathWithinRoot(candidate, ctx.dataDir)) {
        throw new SandboxSecurityError(
          'GE_SANDBOX_SYMLINK_ESCAPE',
          `Artifact symlink '${args.path}' escapes MCP artifact directory.`,
        );
      }
      const st = statSync(candidate);
      if (!st.isFile()) {
        throw new Error(`Artifact file '${args.path}' is not a regular file.`);
      }
      if (st.size > MAX_GET_ARTIFACT_FILE_BYTES) {
        throw new SandboxSecurityError(
          'GE_SANDBOX_ARTIFACT_TOO_LARGE',
          `Artifact file '${args.path}' (${st.size} B) exceeds 2 MiB limit (${MAX_GET_ARTIFACT_FILE_BYTES} B).`,
        );
      }
      const abs = candidate;
      const mimeType =
        ext === '.png'
          ? 'image/png'
          : ext === '.wav'
            ? 'audio/wav'
            : 'application/json';
      if (ext === '.json') {
        const text = readFileSync(abs, 'utf8');
        return ctx.toToolResult({
          command: 'app get_artifact',
          ok: true,
          summary: { mimeType, path: abs, text, bytes: Buffer.byteLength(text, 'utf8') },
          diagnostics: [],
          omitBase64FromText: true,
          maxPayloadBytes: MAX_APP_TOOL_RESULT_BYTES,
        });
      }
      const buf = readFileSync(abs);
      return ctx.toToolResult({
        command: 'app get_artifact',
        ok: true,
        summary: {
          mimeType,
          path: abs,
          base64: buf.toString('base64'),
          bytes: buf.byteLength,
        },
        diagnostics: [],
        omitBase64FromText: true,
        maxPayloadBytes: MAX_APP_TOOL_RESULT_BYTES,
      });
    }
    return ctx.toToolResult({
      command: 'app get_artifact',
      ok: true,
      summary: { artifacts: ctx.listArtifacts() },
      diagnostics: [],
    });
  } catch (err) {
    return ctx.errorToToolResult('app get_artifact', err);
  }
}

export async function handleAppPollTelemetry(
  ctx: GerryMcpContext,
  args: { readonly sessionId?: string; readonly voiceId?: number } = {},
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  return handleLiveInspect(
    ctx,
    { sessionId: args.sessionId, voiceId: args.voiceId },
    signal,
  );
}

export async function handleAppControl(
  ctx: GerryMcpContext,
  args: {
    readonly action:
      | 'pause'
      | 'resume'
      | 'step_1'
      | 'step_10'
      | 'set_debug'
      | 'toggle_hud'
      | 'resume_audio'
      | 'set_bus_gain'
      | 'capture'
      | 'filmstrip'
      | 'prove'
      | 'clear_camera'
      | 'stop';
    readonly sessionId?: string;
    readonly mode?: string;
    readonly hud?: boolean;
    readonly busId?: number;
    readonly gain?: number;
  },
  signal?: AbortSignal,
): Promise<McpToolEnvelopeResult> {
  try {
    if (args.action === 'capture' || args.action === 'filmstrip' || args.action === 'prove') {
      return await handleVisualProof(
        ctx,
        {
          op: args.action,
          sessionId: args.sessionId,
          inlineImage: false,
        },
        signal,
      );
    }
    if (args.action === 'stop') {
      return await handleLiveSession(
        ctx,
        { op: 'stop', sessionId: args.sessionId },
        signal,
      );
    }
    const opMap: Record<string, 'pause' | 'resume' | 'step_ticks' | 'set_debug' | 'toggle_hud' | 'resume_audio' | 'set_bus_gain' | 'clear_camera'> = {
      pause: 'pause',
      resume: 'resume',
      step_1: 'step_ticks',
      step_10: 'step_ticks',
      set_debug: 'set_debug',
      toggle_hud: 'toggle_hud',
      resume_audio: 'resume_audio',
      set_bus_gain: 'set_bus_gain',
      clear_camera: 'clear_camera',
    };
    const mappedOp = opMap[args.action];
    if (!mappedOp) {
      throw new SandboxSecurityError('GE_MCP_INVALID_ACTION', `Unsupported app control action '${args.action}'.`);
    }
    return await handleLiveControl(
      ctx,
      {
        op: mappedOp,
        sessionId: args.sessionId,
        ticks: args.action === 'step_10' ? 10 : args.action === 'step_1' ? 1 : undefined,
        mode: args.mode,
        hud: args.hud,
        busId: args.busId,
        gain: args.gain,
      },
      signal,
    );
  } catch (err) {
    return ctx.errorToToolResult('app control', err);
  }
}
