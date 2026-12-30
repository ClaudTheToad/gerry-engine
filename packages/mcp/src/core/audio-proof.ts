import { resolveHeadlessGameplayModule } from '@gerry-engine/cli';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from '../session/reaper.js';
import { WorkspaceRootRegistry } from '../security/sandbox.js';

export type AudioProofVerdict = 'PASS' | 'FAIL' | 'INSUFFICIENT_EVIDENCE';

export interface HeadlessAudioProofOptions {
  readonly entryPath: string;
  readonly workspaceDir: string;
  readonly scenePath?: string;
  readonly wasmDir?: string;
  readonly ticks?: number;
  readonly seed?: number;
  readonly dim?: 2 | 3;
  readonly captureWav?: boolean;
  readonly outWavPath?: string;
  readonly commands?: ReadonlyArray<{ readonly tick?: number; readonly name: string; readonly payload?: unknown }>;
  readonly requireNonSilent?: boolean;
  readonly requireStereo?: boolean;
  readonly maxUnderruns?: number;
}

export interface AudioProofSummaryReport {
  readonly schema: 'gerry.audio-proof/1';
  readonly mode: 'headless-dsp' | 'live-inspector';
  readonly verdict: AudioProofVerdict;
  readonly reasons: readonly string[];
  readonly ticksExecuted?: number;
  readonly audioEventCount?: number;
  readonly wavPath?: string;
  readonly wavBase64?: string;
  readonly telemetry: {
    readonly available: boolean;
    readonly contextState: string;
    readonly activeVoices: number;
    readonly underruns: number;
    readonly droppedPackets: number;
    readonly peakL: number;
    readonly peakR: number;
    readonly voiceOcclusion?: number;
  };
  readonly metrics?: {
    readonly peakL: number;
    readonly peakR: number;
    readonly rmsL: number;
    readonly rmsR: number;
    readonly stereoDiffEnergy: number;
    readonly clippedSamples: number;
    readonly nonFiniteSamples: number;
    readonly totalFrames: number;
  };
}

function floatToPcm16(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Pure-Node stereo 16-bit PCM RIFF/WAVE encoder.
 */
export function encodeStereoPcm16Wav(
  samplesL: Float32Array | readonly number[],
  samplesR: Float32Array | readonly number[],
  sampleRateHz = 48_000,
): Buffer {
  const totalFrames = Math.min(samplesL.length, samplesR.length);
  const numChannels = 2;
  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample >> 3);
  const byteRate = sampleRateHz * blockAlign;
  const dataBytes = totalFrames * blockAlign;
  const wav = Buffer.alloc(44 + dataBytes);

  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(numChannels, 22);
  wav.writeUInt32LE(sampleRateHz, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);

  let off = 44;
  for (let i = 0; i < totalFrames; i++) {
    wav.writeInt16LE(floatToPcm16(samplesL[i] ?? 0), off);
    wav.writeInt16LE(floatToPcm16(samplesR[i] ?? 0), off + 2);
    off += 4;
  }
  return wav;
}

export function encodeStereoPcm16WavBase64(
  samplesL: Float32Array | readonly number[],
  samplesR: Float32Array | readonly number[],
  sampleRateHz = 48_000,
): string {
  return encodeStereoPcm16Wav(samplesL, samplesR, sampleRateHz).toString('base64');
}

export interface HeadlessSessionLike {
  readonly audioEvents: readonly unknown[];
  send(name: string, payload?: unknown): void;
  step(ticks?: number): void;
  audioProof(opts?: { readonly captureWav?: boolean }): {
    readonly enabled: boolean;
    readonly telemetry: {
      readonly activeVoices: number;
      readonly underruns: number;
      readonly droppedPackets: number;
      readonly peakL: number;
      readonly peakR: number;
    };
    readonly metrics: {
      readonly peakL: number;
      readonly peakR: number;
      readonly rmsL: number;
      readonly rmsR: number;
      readonly stereoDiffEnergy: number;
      readonly clippedSamples: number;
      readonly nonFiniteSamples: number;
      readonly totalFrames: number;
    };
    readonly wavBase64?: string;
  };
  dispose(): Promise<void>;
}

export interface HeadlessAudioProofRawResult {
  readonly enabled: boolean;
  readonly telemetry: {
    readonly activeVoices: number;
    readonly underruns: number;
    readonly droppedPackets: number;
    readonly peakL: number;
    readonly peakR: number;
  };
  readonly metrics: {
    readonly peakL: number;
    readonly peakR: number;
    readonly rmsL: number;
    readonly rmsR: number;
    readonly stereoDiffEnergy: number;
    readonly clippedSamples: number;
    readonly nonFiniteSamples: number;
    readonly totalFrames: number;
  };
  readonly wavBase64?: string;
}

export interface AudioProofGateOptions {
  readonly requireNonSilent?: boolean;
  readonly requireStereo?: boolean;
  readonly maxUnderruns?: number;
  readonly captureWav?: boolean;
  readonly outWavPath?: string;
  readonly workspaceDir?: string;
  readonly sandbox?: WorkspaceRootRegistry;
  readonly ticksExecuted?: number;
  readonly audioEventCount?: number;
  readonly sessionId?: string;
}

export function writeAudioProofWavFile(
  wavBase64: string,
  outWavPath: string,
  options: { readonly workspaceDir?: string; readonly sandbox?: WorkspaceRootRegistry } = {},
): string {
  const baseDir = options.workspaceDir ?? process.cwd();
  const absOutWav = options.sandbox
    ? options.sandbox.resolvePath(outWavPath, { baseDir, label: 'outWavPath' })
    : resolve(baseDir, outWavPath);
  atomicWriteFileSync(absOutWav, Buffer.from(wavBase64, 'base64'));
  return absOutWav.replace(/\\/g, '/');
}

export function evaluateAudioProofGates(
  rawInput: HeadlessAudioProofRawResult | Record<string, unknown>,
  options: AudioProofGateOptions = {},
): AudioProofSummaryReport {
  const raw = rawInput as Partial<HeadlessAudioProofRawResult>;
  const enabled = Boolean(raw.enabled);
  const tel = (raw.telemetry ?? {}) as Partial<HeadlessAudioProofRawResult['telemetry']>;
  const met = (raw.metrics ?? {}) as Partial<HeadlessAudioProofRawResult['metrics']>;

  const telemetry = {
    activeVoices: Number(tel.activeVoices ?? 0),
    underruns: Number(tel.underruns ?? 0),
    droppedPackets: Number(tel.droppedPackets ?? 0),
    peakL: Number(tel.peakL ?? 0),
    peakR: Number(tel.peakR ?? 0),
  };
  const metrics = {
    peakL: Number(met.peakL ?? 0),
    peakR: Number(met.peakR ?? 0),
    rmsL: Number(met.rmsL ?? 0),
    rmsR: Number(met.rmsR ?? 0),
    stereoDiffEnergy: Number(met.stereoDiffEnergy ?? 0),
    clippedSamples: Number(met.clippedSamples ?? 0),
    nonFiniteSamples: Number(met.nonFiniteSamples ?? 0),
    totalFrames: Number(met.totalFrames ?? 0),
  };

  let wavPath: string | undefined;
  if (options.outWavPath && typeof raw.wavBase64 === 'string' && raw.wavBase64.length > 0) {
    wavPath = writeAudioProofWavFile(raw.wavBase64, options.outWavPath, {
      workspaceDir: options.workspaceDir,
      sandbox: options.sandbox,
    });
  }

  const failReasons: string[] = [];
  const insufficientReasons: string[] = [];
  const maxUnderruns = options.maxUnderruns ?? 0;

  if (!enabled) {
    insufficientReasons.push('Headless audioDsp was not enabled.');
  } else {
    if (!Number.isFinite(metrics.totalFrames) || metrics.totalFrames <= 0) {
      insufficientReasons.push('Zero DSP audio frames were rendered.');
    }
    if (
      !Number.isFinite(metrics.nonFiniteSamples) ||
      metrics.nonFiniteSamples > 0 ||
      !Number.isFinite(telemetry.peakL) ||
      !Number.isFinite(telemetry.peakR) ||
      !Number.isFinite(metrics.rmsL) ||
      !Number.isFinite(metrics.rmsR)
    ) {
      failReasons.push(`nonFiniteSamples=${metrics.nonFiniteSamples} (expected 0)`);
    }
    if (metrics.clippedSamples > 0) {
      failReasons.push(`clippedSamples=${metrics.clippedSamples} (expected 0)`);
    }
    if (telemetry.underruns > maxUnderruns) {
      failReasons.push(`underruns=${telemetry.underruns} > maxUnderruns=${maxUnderruns}`);
    }
    if (telemetry.droppedPackets > 0) {
      failReasons.push(`droppedPackets=${telemetry.droppedPackets} (expected 0)`);
    }
    if (options.requireNonSilent && metrics.rmsL <= 0 && metrics.rmsR <= 0) {
      failReasons.push('Audio output is silent (rmsL === 0 && rmsR === 0)');
    }
    if (options.requireStereo && metrics.stereoDiffEnergy <= 0) {
      failReasons.push('Audio output is mono/identical L=R (stereoDiffEnergy === 0)');
    }
  }

  const verdict: AudioProofVerdict =
    failReasons.length > 0
      ? 'FAIL'
      : insufficientReasons.length > 0
        ? 'INSUFFICIENT_EVIDENCE'
        : 'PASS';

  return {
    schema: 'gerry.audio-proof/1',
    mode: 'headless-dsp',
    verdict,
    reasons: [...failReasons, ...insufficientReasons],
    ...(options.ticksExecuted !== undefined ? { ticksExecuted: options.ticksExecuted } : {}),
    ...(options.audioEventCount !== undefined ? { audioEventCount: options.audioEventCount } : {}),
    ...(wavPath ? { wavPath } : {}),
    ...(options.captureWav && typeof raw.wavBase64 === 'string'
      ? { wavBase64: raw.wavBase64 }
      : {}),
    telemetry: {
      available: enabled,
      contextState: enabled ? 'headless-running' : 'unavailable',
      activeVoices: telemetry.activeVoices,
      underruns: telemetry.underruns,
      droppedPackets: telemetry.droppedPackets,
      peakL: Number.isFinite(telemetry.peakL) ? telemetry.peakL : 0,
      peakR: Number.isFinite(telemetry.peakR) ? telemetry.peakR : 0,
    },
    metrics,
  };
}

interface OptionalTypeScriptCompiler {
  transpileModule?: (...args: any[]) => { outputText: string };
  ModuleKind?: { ESNext?: number };
  ScriptTarget?: { ES2022?: number };
  JsxEmit?: { ReactJSX?: number };
}

let audioTsHooksRegistered = false;
const audioTsWorkspaceRoots = new Set<string>();
let cachedOptionalTs: OptionalTypeScriptCompiler | null | undefined;

function isRegularFile(absPath: string): boolean {
  try {
    return existsSync(absPath) && statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function probeTsOrJs(basePath: string): string | null {
  if (isRegularFile(basePath)) return basePath;
  const ext = extname(basePath).toLowerCase();
  if (ext === '.js' || ext === '.mjs') {
    const stem = basePath.slice(0, -ext.length);
    for (const repl of ['.ts', '.mts', '.tsx', '.js', '.mjs']) {
      if (isRegularFile(stem + repl)) return stem + repl;
    }
  }
  for (const suffix of ['.ts', '.mts', '.tsx', '/index.ts', '/index.mts', '.js', '.mjs', '/index.js']) {
    if (isRegularFile(basePath + suffix)) return basePath + suffix;
  }
  return null;
}

function resolveGerryPkgFromWorkspace(specifier: string, parentFile: string | null): string | null {
  const m = /^@gerry-engine\/([^/?#]+)(?:\/([^?#]+))?([?#].*)?$/.exec(specifier);
  if (!m) return null;
  const pkg = m[1]!;
  const sub = m[2] ?? '';
  const tail = m[3] ?? '';
  const bases = new Set<string>();
  const walkUp = (start: string): void => {
    let cur = resolve(start);
    for (let i = 0; i < 10; i++) {
      bases.add(cur);
      const p = dirname(cur);
      if (p === cur) break;
      cur = p;
    }
  };
  if (parentFile) walkUp(dirname(parentFile));
  for (const r of audioTsWorkspaceRoots) walkUp(r);
  for (const root of bases) {
    const pkgDir = resolve(root, 'packages', pkg);
    const pkgJsonPath = resolve(pkgDir, 'package.json');
    if (!isRegularFile(pkgJsonPath)) continue;
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        exports?: Record<string, unknown>;
      };
      const expKey = sub ? `./${sub}` : '.';
      const rawTarget = pkgJson.exports?.[expKey];
      const targetStr =
        typeof rawTarget === 'string'
          ? rawTarget
          : rawTarget && typeof rawTarget === 'object'
            ? ((rawTarget as { import?: string; default?: string }).import ??
              (rawTarget as { default?: string }).default)
            : undefined;
      if (targetStr) {
        const hit = probeTsOrJs(resolve(pkgDir, targetStr));
        if (hit) return `${pathToFileURL(hit).href}${tail}`;
        if (targetStr.startsWith('./dist/')) {
          const srcHit = probeTsOrJs(resolve(pkgDir, 'src', targetStr.slice('./dist/'.length)));
          if (srcHit) return `${pathToFileURL(srcHit).href}${tail}`;
        }
      }
      const fallback = sub
        ? probeTsOrJs(resolve(pkgDir, 'src', sub))
        : probeTsOrJs(resolve(pkgDir, 'src/index'));
      if (fallback) return `${pathToFileURL(fallback).href}${tail}`;
    } catch {
      // keep scanning
    }
  }
  return null;
}

function resolveOptionalTypeScript(): OptionalTypeScriptCompiler | null {
  if (cachedOptionalTs !== undefined) return cachedOptionalTs;
  for (const base of [
    ...[...audioTsWorkspaceRoots].map((r) => resolve(r, 'package.json')),
    resolve(process.cwd(), 'package.json'),
    import.meta.url,
  ]) {
    try {
      const req = createRequire(base);
      const tsMod = req('typescript') as OptionalTypeScriptCompiler;
      if (tsMod && typeof tsMod.transpileModule === 'function') {
        cachedOptionalTs = tsMod;
        return tsMod;
      }
    } catch {
      // keep searching
    }
  }
  cachedOptionalTs = null;
  return null;
}

function ensureAudioProofTsHooks(workspaceDir: string, absEntry: string): void {
  audioTsWorkspaceRoots.add(resolve(workspaceDir));
  audioTsWorkspaceRoots.add(dirname(resolve(absEntry)));
  if (audioTsHooksRegistered || typeof registerHooks !== 'function') return;
  audioTsHooksRegistered = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        const parentUrl = context?.parentURL;
        const parentFile =
          typeof parentUrl === 'string' && parentUrl.startsWith('file:')
            ? fileURLToPath(parentUrl.split(/[?#]/, 1)[0]!)
            : null;
        if (parentFile && (specifier.startsWith('./') || specifier.startsWith('../'))) {
          const cutIdx = specifier.search(/[?#]/);
          const cleanSpec = cutIdx >= 0 ? specifier.slice(0, cutIdx) : specifier;
          const tail = cutIdx >= 0 ? specifier.slice(cutIdx) : '';
          const hit = probeTsOrJs(resolve(dirname(parentFile), cleanSpec));
          if (hit) return { url: `${pathToFileURL(hit).href}${tail}`, shortCircuit: true };
        }
        if (specifier.startsWith('@gerry-engine/')) {
          const hitUrl = resolveGerryPkgFromWorkspace(specifier, parentFile);
          if (hitUrl) return { url: hitUrl, shortCircuit: true };
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (typeof url === 'string' && url.startsWith('file:')) {
        const cutIdx = url.search(/[?#]/);
        const cleanUrl = cutIdx >= 0 ? url.slice(0, cutIdx) : url;
        const tail = cutIdx >= 0 ? url.slice(cutIdx) : '';
        if (tail.startsWith('?')) {
          const query = tail.slice(1).split('#', 1)[0] ?? '';
          const params = new URLSearchParams(query);
          if (params.has('url')) {
            return {
              format: 'module',
              source: `export default ${JSON.stringify(cleanUrl)};\n`,
              shortCircuit: true,
            };
          }
          if (params.has('raw')) {
            const rawFile = fileURLToPath(cleanUrl);
            if (isRegularFile(rawFile)) {
              return {
                format: 'module',
                source: `export default ${JSON.stringify(readFileSync(rawFile, 'utf8'))};\n`,
                shortCircuit: true,
              };
            }
          }
        }
      }
      try {
        return nextLoad(url, context);
      } catch (err) {
        if (typeof url === 'string' && url.startsWith('file:')) {
          const filePath = fileURLToPath(url.split(/[?#]/, 1)[0]!);
          if (/\.(?:ts|mts|tsx|cts)$/i.test(filePath) && isRegularFile(filePath)) {
            const ts = resolveOptionalTypeScript();
            if (ts?.transpileModule) {
              const src = readFileSync(filePath, 'utf8');
              const out = ts.transpileModule(src, {
                fileName: filePath,
                compilerOptions: {
                  module: ts.ModuleKind?.ESNext ?? 99,
                  target: ts.ScriptTarget?.ES2022 ?? 9,
                  jsx: ts.JsxEmit?.ReactJSX ?? 4,
                  verbatimModuleSyntax: false,
                },
              });
              return { format: 'module', source: out.outputText, shortCircuit: true };
            }
          }
        }
        throw err;
      }
    },
  });
}

/**
 * Runs a game entry in `createHeadlessGame({ audioDsp: true })`, optionally writes
 * a stereo PCM16 WAV file, and enforces strict DSP audio-proof gates.
 */
export async function runHeadlessAudioProof(
  options: HeadlessAudioProofOptions,
  deps: {
    readonly sandbox?: WorkspaceRootRegistry;
    readonly createHeadlessGame?: (opts: Record<string, unknown>) => Promise<HeadlessSessionLike>;
  } = {},
): Promise<AudioProofSummaryReport> {
  const sandbox =
    deps.sandbox ?? new WorkspaceRootRegistry({ workspaces: [options.workspaceDir] });
  const workspaceDir = sandbox.resolvePath(options.workspaceDir, { label: 'workspaceDir' });
  const absEntry = sandbox.resolvePath(options.entryPath, {
    baseDir: workspaceDir,
    label: 'entryPath',
  });
  const absScene = options.scenePath
    ? sandbox.resolvePath(options.scenePath, { baseDir: workspaceDir, label: 'scenePath' })
    : undefined;
  const absWasmDir = options.wasmDir
    ? sandbox.resolvePath(options.wasmDir, { baseDir: workspaceDir, label: 'wasmDir' })
    : undefined;
  const outWavRelOrAbs = options.outWavPath
    ? sandbox.resolvePath(options.outWavPath, { baseDir: workspaceDir, label: 'outWavPath' })
    : undefined;

  ensureAudioProofTsHooks(workspaceDir, absEntry);

  let createHeadless = deps.createHeadlessGame;
  if (!createHeadless) {
    const resolved = await resolveHeadlessGameplayModule(absEntry, workspaceDir);
    createHeadless = resolved.createHeadlessGame as (
      opts: Record<string, unknown>,
    ) => Promise<HeadlessSessionLike>;
  }

  const mod = (await import(pathToFileURL(absEntry).href)) as Record<string, unknown>;
  const gameFactoryCtx = {
    dim: options.dim ?? 3,
    seed: options.seed ?? 1,
    ...(absScene ? { scenePath: absScene } : {}),
  };
  let gameDef: unknown = mod.default ?? mod.game;
  if (typeof mod.createGame === 'function') {
    gameDef = await (mod.createGame as (ctx: Record<string, unknown>) => unknown)(gameFactoryCtx);
  } else if (typeof gameDef === 'function') {
    gameDef = await (gameDef as (ctx: Record<string, unknown>) => unknown)(gameFactoryCtx);
  } else if (!gameDef) {
    gameDef = mod;
  }

  const session = await createHeadless({
    game: gameDef,
    rootDir: workspaceDir,
    ...(absScene ? { scenePath: absScene } : {}),
    ...(absWasmDir ? { wasmDir: absWasmDir } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.dim !== undefined ? { dim: options.dim } : {}),
    audioDsp: true,
    recordAudioPcm: Boolean(options.captureWav || outWavRelOrAbs),
  });

  try {
    const totalTicks = Math.max(1, options.ticks ?? 120);
    const commandsByTick = new Map<number, Array<{ name: string; payload?: unknown }>>();
    for (const c of options.commands ?? []) {
      const t = Math.max(0, Math.trunc(c.tick ?? 0));
      const list = commandsByTick.get(t) ?? [];
      list.push({ name: c.name, payload: c.payload });
      commandsByTick.set(t, list);
    }

    for (let t = 0; t < totalTicks; t++) {
      const cmds = commandsByTick.get(t);
      if (cmds) {
        for (const cmd of cmds) {
          session.send(cmd.name, cmd.payload);
        }
      }
      session.step(1);
    }

    const report = session.audioProof({
      captureWav: Boolean(options.captureWav || outWavRelOrAbs),
    });

    return evaluateAudioProofGates(report, {
      requireNonSilent: options.requireNonSilent,
      requireStereo: options.requireStereo,
      maxUnderruns: options.maxUnderruns,
      captureWav: options.captureWav,
      outWavPath: outWavRelOrAbs,
      workspaceDir,
      sandbox,
      ticksExecuted: totalTicks,
      audioEventCount: session.audioEvents.length,
    });
  } finally {
    await session.dispose();
  }
}

export interface LiveAudioTelemetryInput {
  readonly available: boolean;
  readonly contextState: string;
  readonly telemetry: {
    readonly activeVoices?: number;
    readonly underrunCount?: number;
    readonly droppedPackets?: number;
    readonly peakL?: number;
    readonly peakR?: number;
    readonly clipCount?: number;
  } | null;
  readonly voiceOcclusion?: number;
}

/**
 * Evaluates live browser `window.__GERRY_INSPECTOR__.audioTelemetry()` against
 * audio-proof quality gates (`nonFiniteSamples`, clipping, underruns, contextState).
 */
export function evaluateLiveAudioProof(
  input: LiveAudioTelemetryInput,
  options: {
    readonly requireRunningContext?: boolean;
    readonly requireAudible?: boolean;
    readonly maxUnderruns?: number;
  } = {},
): AudioProofSummaryReport {
  const failReasons: string[] = [];
  const insufficientReasons: string[] = [];

  const peakL = Number(input.telemetry?.peakL ?? 0);
  const peakR = Number(input.telemetry?.peakR ?? 0);
  const underruns = Number(input.telemetry?.underrunCount ?? 0);
  const droppedPackets = Number(input.telemetry?.droppedPackets ?? 0);
  const activeVoices = Number(input.telemetry?.activeVoices ?? 0);
  const clipCount = Number(input.telemetry?.clipCount ?? 0);

  if (!input.available || !input.telemetry) {
    failReasons.push('AudioEngineHost unavailable (audioHost === null silent fallback)');
  }
  if (!Number.isFinite(peakL) || !Number.isFinite(peakR)) {
    failReasons.push(`Non-finite live audio peak detected (peakL=${peakL}, peakR=${peakR})`);
  }
  if (clipCount > 0 || peakL > 1.0 || peakR > 1.0) {
    failReasons.push(`Audio clipping detected (clipCount=${clipCount}, peakL=${peakL}, peakR=${peakR})`);
  }
  if (underruns > (options.maxUnderruns ?? 0)) {
    failReasons.push(`AudioWorklet underruns=${underruns}`);
  }
  if (droppedPackets > 0) {
    failReasons.push(`Audio SPSC droppedPackets=${droppedPackets}`);
  }
  if (options.requireRunningContext !== false && input.contextState !== 'running') {
    insufficientReasons.push(
      `AudioContext state is '${input.contextState}' (expected 'running'; call resumeAudio())`,
    );
  }
  if (options.requireAudible && peakL <= 0 && peakR <= 0) {
    failReasons.push('Live audio output is silent (peakL === 0 && peakR === 0)');
  }

  const verdict: AudioProofVerdict =
    failReasons.length > 0
      ? 'FAIL'
      : insufficientReasons.length > 0
        ? 'INSUFFICIENT_EVIDENCE'
        : 'PASS';

  return {
    schema: 'gerry.audio-proof/1',
    mode: 'live-inspector',
    verdict,
    reasons: [...failReasons, ...insufficientReasons],
    telemetry: {
      available: input.available,
      contextState: input.contextState,
      activeVoices,
      underruns,
      droppedPackets,
      peakL: Number.isFinite(peakL) ? peakL : 0,
      peakR: Number.isFinite(peakR) ? peakR : 0,
      ...(input.voiceOcclusion !== undefined ? { voiceOcclusion: input.voiceOcclusion } : {}),
    },
  };
}
