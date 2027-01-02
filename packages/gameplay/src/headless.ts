import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIO_BUS_COUNT,
  AUDIO_GAIN_Q2_14_ONE,
  AUDIO_PACKET_BYTE_OFFSETS,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PITCH_Q4_12_ONE,
  AudioBusId,
  AudioOpcode,
  GAME_NONE_ENTITY,
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  GcolStatus,
  InputAction,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SIM_FEATURE_TABLE_MAX_ENTRIES,
  supportsWasmRelaxedSimd,
} from '@gerry-engine/abi';
import {
  AUDIO_QUANTUM_FRAMES_CONST,
  type AudioCommandTransport,
  type AudioTelemetrySnapshot,
  EngineAudioWorkletKernel,
  SabSpscAudioTransport,
  compileAudioDspModule,
  createEmptyAudioTelemetry,
  resolveDefaultAudioWasmUrl,
} from '@gerry-engine/audio-host';
import {
  KeybindRegistry,
  LocalBufferInputTransport,
} from '@gerry-engine/platform-input';
import type { QualityPreset } from '@gerry-engine/renderer-webgpu';
import type {
  LookDevConfig,
  LookDevPatch,
  LookPresetName,
} from '@gerry-engine/renderer-webgpu/look';
import {
  assertFeatureEntryVersion,
  assertSimAbiCompatible,
  assertSimInitStatus,
} from '@gerry-engine/runtime/errors';
import type {
  AiQualityTierName,
  EngineGameHostContext,
  SimFeatureEntry,
  SimWasmExports,
} from '@gerry-engine/runtime';
import {
  createDiagnosticState,
  emitDiagnostic,
  GerrySdkError,
  type DiagnosticState,
} from './diagnostics';
import { createGameplayHostWithInternals } from './host';
import { resolveManifestTables } from './manifest';
import { createReplayTrace, normalizeReplayTrace, verifyDeterminism } from './replay';
import { hasGscnbMagic, isGscnbUrl, unpackGameplaySceneBundle } from './scene-bundle';
import { createSpatialOracle } from './spatial-oracle';
import type {
  ActionId,
  AudioProofMetrics,
  AudioProofOptions,
  AudioProofReport,
  AudioProofTelemetry,
  BusName,
  Entity,
  GameDefinition,
  GameManifest,
  GerryDiagnostic,
  GerryReplayCheckpoint,
  GerryReplayCommandEntry,
  GerryReplayTick,
  GerryReplayTraceV1,
  GerrySceneV1,
  HeadlessGameOptions,
  HeadlessGameSession,
  HeadlessInputFrame,
  HeadlessSnapshot,
  LazyGameLoader,
  RecordedAudioEvent,
  SoundId,
  SpatialOracle,
  VoiceId,
} from './types';

export {
  createReplayTrace,
  normalizeReplayTrace,
  verifyDeterminism,
} from './replay';
export { createSpatialOracle } from './spatial-oracle';
export { GerrySdkError } from './diagnostics';
export type {
  AudioProofMetrics,
  AudioProofOptions,
  AudioProofReport,
  AudioProofTelemetry,
} from './types';

const FIXED_STEP_DT = 1 / 60;
const AUDIO_SAMPLE_RATE_HZ = 48_000;

function mapAudioBusIdToName(busId: number): BusName | 'master' {
  switch (busId & 0x07) {
    case AudioBusId.Dialogue:
      return 'dialogue';
    case AudioBusId.Critical:
      return 'critical';
    case AudioBusId.Combat:
      return 'combat';
    case AudioBusId.Music:
      return 'music';
    case AudioBusId.Ambience:
      return 'ambience';
    case AudioBusId.Master:
    default:
      return 'master';
  }
}

/**
 * Zero-DOM audio command transport used by `@gerry-engine/gameplay/headless` to record
 * both `GameplayAudio` packet emissions and Wasm outbox spatial packets.
 */
export class RecordingAudioTransport implements AudioCommandTransport {
  public readonly mode = 'transferable-pool' as const;
  public readonly sharedRingBuffer: SharedArrayBuffer | null = null;
  public readonly events: RecordedAudioEvent[] = [];

  private currentTick = 0;
  private dropped = 0;
  private totalPackets = 0;
  private readonly forwardTransport: AudioCommandTransport | null;

  public constructor(forwardTransport: AudioCommandTransport | null = null) {
    this.forwardTransport = forwardTransport;
  }

  public setTick(tick: number): void {
    this.currentTick = tick | 0;
  }

  private decodePacket(dv: DataView, byteOff: number): void {
    const packetBytes = 32;
    if (byteOff + packetBytes > dv.byteLength) return;
    const opcode = dv.getUint8(byteOff + AUDIO_PACKET_BYTE_OFFSETS.opcode);
    const busAndFlags = dv.getUint8(byteOff + AUDIO_PACKET_BYTE_OFFSETS.busAndFlags);
    const busId = busAndFlags & 0x07;
    const looping = (busAndFlags & 0x40) !== 0;
    const spatial3d = (busAndFlags & 0x80) !== 0;
    const voiceId = dv.getUint16(byteOff + AUDIO_PACKET_BYTE_OFFSETS.voiceId, true);
    const assetOrTick = dv.getUint32(byteOff + AUDIO_PACKET_BYTE_OFFSETS.assetOrTick, true);

    if (opcode === AudioOpcode.PlayVoice) {
      const gain =
        dv.getUint16(byteOff + AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14, true) /
        AUDIO_GAIN_Q2_14_ONE;
      const pitch =
        dv.getUint16(byteOff + AUDIO_PACKET_BYTE_OFFSETS.voicePitchQ4_12, true) /
        AUDIO_PITCH_Q4_12_ONE;
      const x = dv.getFloat32(byteOff + AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz, true);
      const y = dv.getFloat32(byteOff + AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 4, true);
      const z = dv.getFloat32(byteOff + AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 8, true);
      this.events.push({
        kind: spatial3d ? 'play3d' : 'play2d',
        tick: this.currentTick,
        voiceId: voiceId as VoiceId,
        soundId: assetOrTick as SoundId,
        bus: mapAudioBusIdToName(busId),
        gain,
        pitch,
        loop: looping,
        ...(spatial3d ? { x, y, z } : {}),
      });
    } else if (opcode === AudioOpcode.StopVoice) {
      this.events.push({
        kind: 'stop',
        tick: this.currentTick,
        voiceId: voiceId as VoiceId,
      });
    } else if (opcode === AudioOpcode.SetBusGain) {
      const gain =
        dv.getUint16(byteOff + AUDIO_PACKET_BYTE_OFFSETS.voiceGainQ2_14, true) /
        AUDIO_GAIN_Q2_14_ONE;
      this.events.push({
        kind: 'busGain',
        tick: this.currentTick,
        bus: mapAudioBusIdToName(busId),
        gain,
      });
    } else if (opcode === AudioOpcode.SetParam) {
      const paramId = dv.getUint16(byteOff + AUDIO_PACKET_BYTE_OFFSETS.payload, true);
      const valueF32 = dv.getFloat32(byteOff + AUDIO_PACKET_BYTE_OFFSETS.paramValueF32, true);
      const smoothMs = dv.getFloat32(byteOff + AUDIO_PACKET_BYTE_OFFSETS.paramSmoothMs, true);
      const isBusLpf =
        paramId >= AUDIO_PARAM_BUS_LPF_HZ_BASE &&
        paramId < AUDIO_PARAM_BUS_LPF_HZ_BASE + AUDIO_BUS_COUNT;
      this.events.push({
        kind: isBusLpf ? 'busLpf' : 'reverb',
        tick: this.currentTick,
        ...(isBusLpf ? { bus: mapAudioBusIdToName(paramId - AUDIO_PARAM_BUS_LPF_HZ_BASE) } : {}),
        paramId,
        valueF32,
        smoothMs,
      });
    }
    this.totalPackets += 1;
  }

  public enqueuePacketWords(packetWords8: Uint32Array, wordOffset = 0): boolean {
    const dv = new DataView(
      packetWords8.buffer,
      packetWords8.byteOffset + wordOffset * 4,
      32,
    );
    this.decodePacket(dv, 0);
    this.forwardTransport?.enqueuePacketWords(packetWords8, wordOffset);
    return true;
  }

  public enqueueBatchFromWasmMemory(
    wasmMemoryBuffer: ArrayBufferLike,
    outboxByteOffset: number,
    packetCount: number,
  ): number {
    const dv = new DataView(wasmMemoryBuffer);
    const packetBytes = 32;
    let processed = 0;
    for (let i = 0; i < packetCount; i++) {
      const off = outboxByteOffset + i * packetBytes;
      if (off + packetBytes > wasmMemoryBuffer.byteLength) {
        this.dropped += packetCount - i;
        break;
      }
      this.decodePacket(dv, off);
      processed += 1;
    }
    if (processed > 0) {
      this.forwardTransport?.enqueueBatchFromWasmMemory(
        wasmMemoryBuffer,
        outboxByteOffset,
        processed,
      );
    }
    return processed;
  }

  public flush(simTick = 0): number {
    this.currentTick = simTick | 0;
    this.forwardTransport?.flush(simTick);
    return this.totalPackets;
  }

  public readTelemetry(out?: AudioTelemetrySnapshot): AudioTelemetrySnapshot {
    if (this.forwardTransport) {
      const target = this.forwardTransport.readTelemetry(out);
      if (this.dropped > 0) {
        target.droppedPackets += this.dropped;
      }
      return target;
    }
    const target: AudioTelemetrySnapshot = out ?? createEmptyAudioTelemetry();
    target.droppedPackets = this.dropped;
    return target;
  }

  public dispose(): void {
    this.forwardTransport?.dispose?.();
  }
}

async function resolveGameDef<M extends GameManifest>(
  gameOrLoader: GameDefinition<M> | LazyGameLoader<M>,
  diagState: DiagnosticState,
): Promise<GameDefinition<M>> {
  if (typeof gameOrLoader !== 'function') {
    return gameOrLoader;
  }
  try {
    const loaded = await gameOrLoader();
    return 'default' in loaded ? loaded.default : loaded;
  } catch (err) {
    wrapDomGlobalError(err, 'load', diagState);
    throw err;
  }
}

function wrapDomGlobalError(err: unknown, phase: string, diagState: DiagnosticState): never {
  if (err instanceof GerrySdkError) {
    throw err;
  }
  if (err instanceof ReferenceError) {
    const match = /\b(window|document|navigator|localStorage|sessionStorage)\b/.exec(
      err.message,
    );
    if (match && (match[1] === 'window' || match[1] === 'document')) {
      const diag = {
        code: 'GE_E012' as const,
        severity: 'error' as const,
        phase,
        message: `DOM global "${match[1]}" was accessed inside defineGame() during headless execution.`,
        fix: `Guard DOM access with typeof ${match[1]} !== 'undefined' or keep UI/DOM code outside defineGame() setup/behaviors.`,
        context: { global: match[1], originalError: err.message },
      };
      emitDiagnostic(diagState, diag);
      throw new GerrySdkError(diag, { cause: err });
    }
  }
  throw err;
}

function safeEngineDirName(engineVersion: string): string {
  return engineVersion.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function collectWasmSearchDirs(opts: {
  readonly wasmDir?: string;
  readonly rootDir: string;
}): string[] {
  const dirs: string[] = [];
  const pushIfDir = (p?: string): void => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!dirs.includes(resolved) && existsSync(resolved)) {
      try {
        if (statSync(resolved).isDirectory()) {
          dirs.push(resolved);
        }
      } catch {
        // ignore
      }
    }
  };

  pushIfDir(opts.wasmDir);
  pushIfDir(process.env.GERRY_WASM_DIR);

  const lockPath = path.join(opts.rootDir, 'gerry.lock.json');
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        wasm?: { engine?: string };
      };
      if (lock.wasm?.engine) {
        pushIfDir(
          path.join(
            opts.rootDir,
            'node_modules',
            '.cache',
            'gerry-engine',
            'wasm',
            safeEngineDirName(lock.wasm.engine),
          ),
        );
      }
    } catch {
      // ignore malformed lockfile
    }
  }

  const walkAncestors = (startDir: string): void => {
    let cur = path.resolve(startDir);
    for (let i = 0; i < 10; i++) {
      pushIfDir(path.join(cur, 'packages', 'abi', 'wasm'));
      pushIfDir(path.join(cur, 'node_modules', '@gerry-engine', 'abi', 'wasm'));
      pushIfDir(path.join(cur, 'wasm'));
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };

  walkAncestors(opts.rootDir);
  try {
    walkAncestors(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // ignore if import.meta.url is non-file
  }

  return dirs;
}

function resolveWasmBytes(opts: {
  readonly wasmBytes?: Uint8Array | ArrayBuffer;
  readonly wasmDir?: string;
  readonly rootDir: string;
  readonly dim: 2 | 3;
  readonly deterministicWasm: boolean;
}): { readonly bytes: Uint8Array; readonly deterministicUsed: boolean; readonly sourcePath: string } {
  if (opts.wasmBytes) {
    const view =
      opts.wasmBytes instanceof ArrayBuffer
        ? new Uint8Array(opts.wasmBytes)
        : new Uint8Array(
            opts.wasmBytes.buffer,
            opts.wasmBytes.byteOffset,
            opts.wasmBytes.byteLength,
          );
    return {
      bytes: view,
      deterministicUsed: Boolean(opts.deterministicWasm),
      sourcePath: '<in-memory>',
    };
  }

  const prefix = opts.dim === 2 ? 'gerry_sim_2d' : 'gerry_sim';
  const relaxedOk = supportsWasmRelaxedSimd();
  const candidates = opts.deterministicWasm
    ? [`${prefix}_deterministic.wasm`, `${prefix}_simd128.wasm`, `${prefix}_relaxed.wasm`]
    : relaxedOk
      ? [`${prefix}_relaxed.wasm`, `${prefix}_simd128.wasm`, `${prefix}_deterministic.wasm`]
      : [`${prefix}_simd128.wasm`, `${prefix}_relaxed.wasm`, `${prefix}_deterministic.wasm`];

  const searchDirs = collectWasmSearchDirs({ wasmDir: opts.wasmDir, rootDir: opts.rootDir });
  for (const dir of searchDirs) {
    for (const fileName of candidates) {
      const fullPath = path.join(dir, fileName);
      if (existsSync(fullPath)) {
        const bytes = new Uint8Array(readFileSync(fullPath));
        return {
          bytes,
          deterministicUsed: fileName.includes('_deterministic.wasm'),
          sourcePath: fullPath,
        };
      }
    }
  }

  throw new Error(
    `Could not locate Gerry sim Wasm binary for dim=${opts.dim} (looked for ${candidates.join(', ')} in ${searchDirs.join(', ') || 'no candidate directories'}). Pass opts.wasmBytes or opts.wasmDir.`,
  );
}

function resolveAudioDspWasmBytes(opts: {
  readonly wasmDir?: string;
  readonly rootDir: string;
}): Uint8Array {
  const searchDirs = collectWasmSearchDirs({ wasmDir: opts.wasmDir, rootDir: opts.rootDir });
  const candidatePaths: string[] = [];
  for (const dir of searchDirs) {
    candidatePaths.push(path.join(dir, 'gerry_audio_dsp.wasm'));
  }
  try {
    const defaultUrl = resolveDefaultAudioWasmUrl('full');
    if (defaultUrl.startsWith('file://')) {
      candidatePaths.push(fileURLToPath(defaultUrl));
    }
  } catch {
    // ignore non-file URL
  }
  try {
    const req = createRequire(import.meta.url);
    candidatePaths.push(req.resolve('@gerry-engine/audio-host/wasm/gerry_audio_dsp.wasm'));
  } catch {
    // ignore when package export is not installed
  }

  for (const fullPath of candidatePaths) {
    if (existsSync(fullPath)) {
      return new Uint8Array(readFileSync(fullPath));
    }
  }

  throw new Error(
    `Could not locate gerry_audio_dsp.wasm (looked in ${candidatePaths.join(', ') || 'no candidate paths'}). Pass opts.wasmDir.`,
  );
}

function floatToPcm16(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

function encodeStereoPcm16WavBase64(
  chunks: readonly Int16Array[],
  totalFrames: number,
  sampleRateHz: number,
): string {
  const numChannels = 2;
  const bitsPerSample = 16;
  const blockAlign = numChannels * (bitsPerSample >> 3);
  const byteRate = sampleRateHz * blockAlign;
  const dataBytes = totalFrames * blockAlign;
  const wavBytes = new Uint8Array(44 + dataBytes);
  const dv = new DataView(wavBytes.buffer);

  // RIFF chunk descriptor
  wavBytes[0] = 0x52; // R
  wavBytes[1] = 0x49; // I
  wavBytes[2] = 0x46; // F
  wavBytes[3] = 0x46; // F
  dv.setUint32(4, 36 + dataBytes, true);
  wavBytes[8] = 0x57; // W
  wavBytes[9] = 0x41; // A
  wavBytes[10] = 0x56; // V
  wavBytes[11] = 0x45; // E

  // fmt sub-chunk
  wavBytes[12] = 0x66; // f
  wavBytes[13] = 0x6d; // m
  wavBytes[14] = 0x74; // t
  wavBytes[15] = 0x20; // ' '
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, numChannels, true);
  dv.setUint32(24, sampleRateHz, true);
  dv.setUint32(28, byteRate, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bitsPerSample, true);

  // data sub-chunk
  wavBytes[36] = 0x64; // d
  wavBytes[37] = 0x61; // a
  wavBytes[38] = 0x74; // t
  wavBytes[39] = 0x61; // a
  dv.setUint32(40, dataBytes, true);

  let byteOffset = 44;
  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c]!;
    const chunkBytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    wavBytes.set(chunkBytes, byteOffset);
    byteOffset += chunkBytes.byteLength;
  }

  return Buffer.from(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength).toString('base64');
}

function resolveCanonicalExistingPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (!existsSync(abs)) {
    return abs;
  }
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isConfinedWithinRoot(canonicalRoot: string, canonicalCandidate: string): boolean {
  const rel = path.relative(canonicalRoot, canonicalCandidate);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveConfinedAssetPath(rootDir: string, ref: string, baseSceneDir?: string): string {
  const canonicalRoot = resolveCanonicalExistingPath(rootDir);
  const cleanRef = (ref.split(/[?#]/)[0] ?? ref).trim();

  if (path.isAbsolute(cleanRef)) {
    const canonicalAbs = resolveCanonicalExistingPath(cleanRef);
    if (isConfinedWithinRoot(canonicalRoot, canonicalAbs)) {
      if (existsSync(canonicalAbs)) {
        return canonicalAbs;
      }
      throw new Error(`Headless asset not found under rootDir "${rootDir}": ${ref}`);
    }
    if (!cleanRef.startsWith('/') || existsSync(canonicalAbs)) {
      throw new Error(`Headless asset path "${ref}" escapes rootDir "${rootDir}"`);
    }
  }

  const normalizedRel = cleanRef.replace(/^\/+/, '');
  const primary = path.resolve(canonicalRoot, normalizedRel);
  const canonicalPrimary = resolveCanonicalExistingPath(primary);
  if (!isConfinedWithinRoot(canonicalRoot, canonicalPrimary)) {
    throw new Error(`Headless asset path "${ref}" escapes rootDir "${rootDir}"`);
  }
  if (existsSync(canonicalPrimary)) {
    return canonicalPrimary;
  }

  if (baseSceneDir) {
    const canonicalBase = resolveCanonicalExistingPath(baseSceneDir);
    const secondary = path.resolve(
      canonicalBase,
      cleanRef.startsWith('./') ? cleanRef : normalizedRel,
    );
    const canonicalSecondary = resolveCanonicalExistingPath(secondary);
    if (isConfinedWithinRoot(canonicalRoot, canonicalSecondary) && existsSync(canonicalSecondary)) {
      return canonicalSecondary;
    }
  }

  // Fallback for sandbox `/assets/...` URLs pointing into `public/assets/...` or `apps/sandbox/public/...`
  if (cleanRef.startsWith('/assets/') || cleanRef.startsWith('assets/')) {
    const sub = normalizedRel;
    for (const prefix of ['public', path.join('apps', 'sandbox', 'public')]) {
      const cand = path.resolve(canonicalRoot, prefix, sub);
      const canonicalCand = resolveCanonicalExistingPath(cand);
      if (isConfinedWithinRoot(canonicalRoot, canonicalCand) && existsSync(canonicalCand)) {
        return canonicalCand;
      }
    }
  }

  throw new Error(`Headless asset not found under rootDir "${rootDir}": ${ref}`);
}

function readFeatureTable(sim: SimWasmExports, wasmPath?: string): Map<number, SimFeatureEntry> {
  const features = new Map<number, SimFeatureEntry>();
  if (
    typeof sim.sim_feature_table_ptr !== 'function' ||
    typeof sim.sim_feature_table_len !== 'function'
  ) {
    return features;
  }
  const tablePtr = sim.sim_feature_table_ptr() >>> 0;
  const tableLen = Math.min(
    SIM_FEATURE_TABLE_MAX_ENTRIES,
    sim.sim_feature_table_len() >>> 0,
  );
  if (
    tablePtr <= 0 ||
    tableLen <= 0 ||
    tablePtr + tableLen * SIM_FEATURE_TABLE_ENTRY_BYTES > sim.memory.buffer.byteLength
  ) {
    return features;
  }
  const dv = new DataView(sim.memory.buffer);
  for (let i = 0; i < tableLen; i++) {
    const base = tablePtr + i * SIM_FEATURE_TABLE_ENTRY_BYTES;
    const featureId = dv.getUint32(
      base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId,
      true,
    );
    const version = dv.getUint32(
      base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
      true,
    );
    assertFeatureEntryVersion(featureId, version, wasmPath, 'headless-feature-table');
    const ptr = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, true);
    const len = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, true);
    features.set(featureId, { featureId, version, ptr, len });
  }
  return features;
}

function readWorldStateHashHex(sim: SimWasmExports): string {
  if (typeof sim.sim_state_hash_lo !== 'function' || typeof sim.sim_state_hash_hi !== 'function') {
    return '0x0000000000000000';
  }
  const hi = (sim.sim_state_hash_hi() >>> 0).toString(16).padStart(8, '0');
  const lo = (sim.sim_state_hash_lo() >>> 0).toString(16).padStart(8, '0');
  return `0x${hi}${lo}`;
}

function readSceneHashHex(sim: SimWasmExports): string | null {
  if (typeof sim.sim_scene_hash_lo !== 'function' || typeof sim.sim_scene_hash_hi !== 'function') {
    return null;
  }
  const hiNum = sim.sim_scene_hash_hi() >>> 0;
  const loNum = sim.sim_scene_hash_lo() >>> 0;
  if (hiNum === 0 && loNum === 0) return null;
  return `0x${hiNum.toString(16).padStart(8, '0')}${loNum.toString(16).padStart(8, '0')}`;
}

const BUILTIN_ACTION_ALIASES: Readonly<Record<string, number>> = {
  MoveForward: InputAction.MoveForward,
  moveForward: InputAction.MoveForward,
  MoveBackward: InputAction.MoveBackward,
  moveBackward: InputAction.MoveBackward,
  MoveLeft: InputAction.MoveLeft,
  moveLeft: InputAction.MoveLeft,
  MoveRight: InputAction.MoveRight,
  moveRight: InputAction.MoveRight,
  Jump: InputAction.Jump,
  jump: InputAction.Jump,
  Crouch: InputAction.Crouch,
  crouch: InputAction.Crouch,
  Sprint: InputAction.Sprint,
  sprint: InputAction.Sprint,
  PrimaryFire: InputAction.PrimaryFire,
  primaryFire: InputAction.PrimaryFire,
  SecondaryFire: InputAction.SecondaryFire,
  secondaryFire: InputAction.SecondaryFire,
  Reload: InputAction.Reload,
  reload: InputAction.Reload,
  Interact: InputAction.Interact,
  interact: InputAction.Interact,
  Melee: InputAction.Melee,
  melee: InputAction.Melee,
  Ability1: InputAction.Ability1,
  ability1: InputAction.Ability1,
  Ability2: InputAction.Ability2,
  ability2: InputAction.Ability2,
  PauseMenu: InputAction.PauseMenu,
  pauseMenu: InputAction.PauseMenu,
  DebugOverlay: InputAction.DebugOverlay,
  debugOverlay: InputAction.DebugOverlay,
};

/**
 * Boots any `defineGame()` definition directly inside Node / Vitest / CI without browser DOM,
 * canvas, or WebGPU dependencies.
 */
export async function createHeadlessGame<M extends GameManifest = GameManifest>(
  opts: HeadlessGameOptions<M>,
): Promise<HeadlessGameSession<M>> {
  const rootDir = path.resolve(opts.rootDir ?? process.cwd());
  const collectedDiagnostics: GerryDiagnostic[] = [];
  const diagState = createDiagnosticState(opts.strict, (diag) => {
    collectedDiagnostics.push(diag);
    opts.onDiagnostic?.(diag);
  });

  const resolvedDef = await resolveGameDef(opts.game, diagState);
  const effectiveManifest: M = (opts.manifest ?? resolvedDef.manifest) as M;
  const gameDef: GameDefinition<M> =
    opts.manifest !== undefined && opts.manifest !== resolvedDef.manifest
      ? { manifest: effectiveManifest, setup: resolvedDef.setup }
      : resolvedDef;

  const worldSpec = effectiveManifest.world ?? {};
  const dim: 2 | 3 =
    opts.dim ??
    worldSpec.dim ??
    (worldSpec.preset2d ? 2 : 3);
  const seed = (opts.seed ?? worldSpec.seed ?? 1) >>> 0;
  const quality: QualityPreset = opts.quality ?? 'competitive-120hz';
  const aiQuality: AiQualityTierName =
    opts.aiQuality ??
    (worldSpec.quality !== undefined && worldSpec.quality !== 'auto'
      ? worldSpec.quality
      : 'balanced');

  const resolvedWasm = resolveWasmBytes({
    wasmBytes: opts.wasmBytes,
    wasmDir: opts.wasmDir,
    rootDir,
    dim,
    deterministicWasm: Boolean(opts.deterministicWasm),
  });

  const wasmModule = await WebAssembly.compile(resolvedWasm.bytes);
  const wasmInstance = await WebAssembly.instantiate(wasmModule, {});
  const sim = wasmInstance.exports as unknown as SimWasmExports;
  const abiVersion = assertSimAbiCompatible({
    reportedAbi:
      typeof sim.sim_abi_version === 'function' ? sim.sim_abi_version() : undefined,
    layoutHashLo:
      typeof sim.sim_abi_layout_hash_lo === 'function'
        ? sim.sim_abi_layout_hash_lo()
        : undefined,
    layoutHashHi:
      typeof sim.sim_abi_layout_hash_hi === 'function'
        ? sim.sim_abi_layout_hash_hi()
        : undefined,
    requireAbiExport: true,
    requireLayoutHashExports: true,
    wasmUrl: resolvedWasm.sourcePath,
    phase: 'headless-init',
  });

  const audioDspEnabled = Boolean(opts.audioDsp);
  const capturePcmChunks = audioDspEnabled && opts.recordAudioPcm !== false;
  let sabAudioTransport: SabSpscAudioTransport | null = null;
  let dspKernel: EngineAudioWorkletKernel | null = null;
  let dspOutL: Float32Array | null = null;
  let dspOutR: Float32Array | null = null;

  if (audioDspEnabled) {
    const dspBytes = resolveAudioDspWasmBytes({ wasmDir: opts.wasmDir, rootDir });
    const dspModule = await compileAudioDspModule(dspBytes);
    sabAudioTransport = new SabSpscAudioTransport();
    dspKernel = new EngineAudioWorkletKernel();
    dspKernel.initFromModule(
      dspModule,
      AUDIO_SAMPLE_RATE_HZ,
      sabAudioTransport.sharedRingBuffer,
    );
    dspOutL = new Float32Array(AUDIO_QUANTUM_FRAMES_CONST);
    dspOutR = new Float32Array(AUDIO_QUANTUM_FRAMES_CONST);
  }

  const inputTransport = new LocalBufferInputTransport();
  const audioTransport = new RecordingAudioTransport(sabAudioTransport);
  const keybinds = new KeybindRegistry();
  const resolvedTables = resolveManifestTables(effectiveManifest, keybinds);

  const sceneRef = opts.scenePath ?? opts.sceneUrl;
  const sceneBaseDir = sceneRef
    ? path.dirname(
        resolveConfinedAssetPath(
          rootDir,
          sceneRef,
          undefined,
        ),
      )
    : rootDir;

  const readAssetBytes = async (ref: string): Promise<Uint8Array> => {
    const absPath = resolveConfinedAssetPath(rootDir, ref, sceneBaseDir);
    return new Uint8Array(await readFile(absPath));
  };

  let gcolBytes: Uint8Array | undefined = opts.sceneGcolBytes;
  let sceneData: GerrySceneV1 | undefined = opts.sceneData;
  let sceneBundleEntries: Readonly<Record<string, Uint8Array>> | undefined;
  const resolvedSceneUrl = sceneRef;

  if (opts.sceneBundleBytes) {
    const unpacked = unpackGameplaySceneBundle(opts.sceneBundleBytes);
    sceneData = unpacked.manifest;
    if (!gcolBytes && unpacked.gcolBytes) {
      gcolBytes = unpacked.gcolBytes;
    }
    sceneBundleEntries = Object.fromEntries(unpacked.entries);
  } else if (sceneRef && !sceneData) {
    const rawBytes = await readAssetBytes(sceneRef);
    if (isGscnbUrl(sceneRef) || hasGscnbMagic(rawBytes)) {
      const unpacked = unpackGameplaySceneBundle(rawBytes);
      sceneData = unpacked.manifest;
      if (!gcolBytes && unpacked.gcolBytes) {
        gcolBytes = unpacked.gcolBytes;
      }
      sceneBundleEntries = Object.fromEntries(unpacked.entries);
    } else if (sceneRef.toLowerCase().endsWith('.gscene.json')) {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
      sceneData = JSON.parse(text) as GerrySceneV1;
      const gcolRef =
        sceneData.collision?.gcolUrl ??
        sceneData.collision?.gcol ??
        sceneData.collision?.url ??
        sceneData.collision?.path ??
        sceneData.collision?.file ??
        sceneData.gcol;
      if (gcolRef && !gcolBytes) {
        gcolBytes = await readAssetBytes(gcolRef);
      }
    } else if (!gcolBytes) {
      gcolBytes = rawBytes;
    }
  } else if (sceneData && !gcolBytes) {
    const gcolRef =
      sceneData.collision?.gcolUrl ??
      sceneData.collision?.gcol ??
      sceneData.collision?.url ??
      sceneData.collision?.path ??
      sceneData.collision?.file ??
      sceneData.gcol;
    if (gcolRef) {
      gcolBytes = await readAssetBytes(gcolRef);
    }
  }

  let stagedGcolBytes = gcolBytes;
  const bundle = createGameplayHostWithInternals(gameDef, {
    onUiEvent: opts.onUiEvent,
    onAnimMarker: opts.onAnimMarker,
    strict: opts.strict,
    onDiagnostic: (d) => {
      collectedDiagnostics.push(d);
      opts.onDiagnostic?.(d);
    },
  });

  const features = readFeatureTable(sim, resolvedWasm.sourcePath);
  const hostCtx: EngineGameHostContext = {
    sim,
    renderer: null,
    headless: true,
    readAssetBytes,
    inputTransport,
    audioTransport,
    hostMode: 'main-fallback',
    abiVersion,
    features,
    dim,
    quality,
    seed,
    tour: false,
    audioSampleRateHz: AUDIO_SAMPLE_RATE_HZ,
    sceneUrl: resolvedSceneUrl,
    sceneGcolBytes: gcolBytes,
    sceneData,
    sceneBundleEntries,
    setStagedSceneGcolBytes: (bytes) => {
      stagedGcolBytes = bytes;
    },
  };

  try {
    await bundle.host.onBeforeInit?.(hostCtx);
  } catch (err) {
    wrapDomGlobalError(err, 'setup', diagState);
  }

  if (
    stagedGcolBytes &&
    stagedGcolBytes.byteLength > 0 &&
    typeof sim.sim_scene_stage_alloc === 'function' &&
    typeof sim.sim_scene_commit === 'function'
  ) {
    const stagePtr = sim.sim_scene_stage_alloc(stagedGcolBytes.byteLength);
    if (stagePtr === 0) {
      throw new Error(`sim_scene_stage_alloc(${stagedGcolBytes.byteLength}) failed`);
    }
    new Uint8Array(sim.memory.buffer, stagePtr, stagedGcolBytes.byteLength).set(
      stagedGcolBytes,
    );
    const status = sim.sim_scene_commit(stagedGcolBytes.byteLength);
    if (status !== GcolStatus.Ok) {
      throw new Error(`sim_scene_commit failed in headless mode (status=${status})`);
    }
  }

  if (typeof sim.sim_init_configured === 'function') {
    const initStatus = sim.sim_init_configured();
    assertSimInitStatus(initStatus, sim, resolvedWasm.sourcePath, 'headless-init');
  } else {
    sim.sim_init();
  }
  if (typeof sim.sim_set_seed === 'function') {
    sim.sim_set_seed(seed >>> 0);
  }

  const refreshedFeatures = readFeatureTable(sim, resolvedWasm.sourcePath);
  features.clear();
  for (const [k, v] of refreshedFeatures) {
    features.set(k, v);
  }

  try {
    await bundle.host.onInit?.(hostCtx);
  } catch (err) {
    wrapDomGlobalError(err, 'init', diagState);
  }

  // Flush Frame-0 startup commands spawned inside start() into Wasm immediately
  try {
    inputTransport.drainIntoWasm(sim.memory.buffer, sim.sim_input_ptr());
    bundle.host.onBeforeFrame?.(0, hostCtx);
    sim.sim_step_frame(0);
    const outbox0 = sim.sim_audio_outbox_len();
    if (outbox0 > 0) {
      audioTransport.enqueueBatchFromWasmMemory(
        sim.memory.buffer,
        sim.sim_audio_outbox_ptr(),
        outbox0,
      );
    }
    audioTransport.flush(0);
    bundle.host.onAfterFrame?.(0, 0, hostCtx);
  } catch (err) {
    wrapDomGlobalError(err, 'init', diagState);
  }

  const uiScratch = new Float32Array(GAME_UI_SLOTS);
  const checkpointInterval = Math.max(1, opts.checkpointIntervalTicks ?? 60);
  const recordEnabled = Boolean(opts.recordTrace);
  const recordedTicks: GerryReplayTick[] = [];
  const recordedCheckpoints: GerryReplayCheckpoint[] = [];
  const heldActionIds = new Set<number>();
  let activeInputFrame: HeadlessInputFrame = {};
  let pendingCommands: GerryReplayCommandEntry[] = [];
  let timestampUs = 0;

  // Audio DSP headless accumulator state (only active when `audioDsp: true`)
  let pendingDspSamples = 0;
  let dspPeakL = 0;
  let dspPeakR = 0;
  let dspSumSqL = 0;
  let dspSumSqR = 0;
  let dspStereoDiffEnergy = 0;
  let dspClippedSamples = 0;
  let dspNonFiniteSamples = 0;
  let dspTotalFrames = 0;
  const dspPcmChunks: Int16Array[] = [];

  const advanceAudioDsp = (dtSeconds: number): void => {
    if (!dspKernel || !dspOutL || !dspOutR) return;
    const dt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
    pendingDspSamples += dt * AUDIO_SAMPLE_RATE_HZ;
    while (pendingDspSamples >= AUDIO_QUANTUM_FRAMES_CONST - 1e-6) {
      pendingDspSamples -= AUDIO_QUANTUM_FRAMES_CONST;
      if (pendingDspSamples < 0) pendingDspSamples = 0;
      dspKernel.processQuantum(dspOutL, dspOutR, 50);

      let chunk: Int16Array | null = null;
      if (capturePcmChunks) {
        chunk = new Int16Array(AUDIO_QUANTUM_FRAMES_CONST * 2);
      }

      for (let i = 0; i < AUDIO_QUANTUM_FRAMES_CONST; i++) {
        const l = dspOutL[i]!;
        const r = dspOutR[i]!;
        const lFinite = Number.isFinite(l);
        const rFinite = Number.isFinite(r);
        if (!lFinite) dspNonFiniteSamples += 1;
        if (!rFinite) dspNonFiniteSamples += 1;

        const cleanL = lFinite ? l : 0;
        const cleanR = rFinite ? r : 0;
        const absL = cleanL < 0 ? -cleanL : cleanL;
        const absR = cleanR < 0 ? -cleanR : cleanR;
        if (absL > dspPeakL) dspPeakL = absL;
        if (absR > dspPeakR) dspPeakR = absR;
        if (absL > 1.0) dspClippedSamples += 1;
        if (absR > 1.0) dspClippedSamples += 1;

        dspSumSqL += cleanL * cleanL;
        dspSumSqR += cleanR * cleanR;
        const diff = cleanL - cleanR;
        dspStereoDiffEnergy += diff * diff;
        dspTotalFrames += 1;

        if (chunk !== null) {
          chunk[i * 2] = floatToPcm16(cleanL);
          chunk[i * 2 + 1] = floatToPcm16(cleanR);
        }
      }

      if (chunk !== null) {
        dspPcmChunks.push(chunk);
      }
    }
  };

  const resolveActionIdByName = (name: string): number | undefined => {
    const manifestId = resolvedTables.actionIds[name] as number | undefined;
    if (manifestId !== undefined) return manifestId;
    const builtinId = BUILTIN_ACTION_ALIASES[name];
    if (builtinId !== undefined) return builtinId;
    const numeric = Number(name);
    if (Number.isInteger(numeric) && numeric >= 0 && numeric < 64) {
      return numeric;
    }
    return undefined;
  };

  const setInput = (frame: HeadlessInputFrame): void => {
    timestampUs += 16_667;
    activeInputFrame = frame ?? {};
    const nextActionIds = new Set<number>();
    if (frame?.actions) {
      for (const actionName of frame.actions) {
        const aid = resolveActionIdByName(actionName);
        if (aid !== undefined) {
          nextActionIds.add(aid);
        }
      }
    }
    for (const prevAid of heldActionIds) {
      if (!nextActionIds.has(prevAid)) {
        inputTransport.releaseAction(prevAid, timestampUs);
      }
    }
    for (const aid of nextActionIds) {
      if (!heldActionIds.has(aid)) {
        inputTransport.pressAction(aid, timestampUs);
      }
    }
    heldActionIds.clear();
    for (const aid of nextActionIds) {
      heldActionIds.add(aid);
    }

    if (frame?.lookDelta) {
      inputTransport.addMouseDelta(frame.lookDelta[0], frame.lookDelta[1], timestampUs);
    }

    const axes = frame?.axes;
    inputTransport.writeGamepadAxes(
      axes?.moveX ?? 0,
      -(axes?.moveY ?? 0),
      axes?.lookX ?? 0,
      axes?.lookY ?? 0,
      axes?.triggerL ?? 0,
      axes?.triggerR ?? 0,
    );
  };

  const makeCheckpoint = (tickNum: number): GerryReplayCheckpoint => ({
    tick: tickNum,
    stateHash: readWorldStateHashHex(sim),
    entityCount: sim.sim_total_entity_count(),
    awakeBodies: sim.sim_awake_body_count(),
  });

  const stepSingleTick = (dtSeconds: number, forceRecordTick?: number): void => {
    const preTick = sim.sim_tick_count();
    const tickNum = forceRecordTick ?? preTick;
    audioTransport.setTick(tickNum);

    if (recordEnabled) {
      const tickEntry: {
        tick: number;
        dt?: number;
        actions?: readonly string[];
        axes?: HeadlessInputFrame['axes'];
        lookDelta?: readonly [number, number];
        commands?: readonly GerryReplayCommandEntry[];
      } = {
        tick: preTick,
      };
      if (Math.abs(dtSeconds - FIXED_STEP_DT) > 1e-6) {
        tickEntry.dt = dtSeconds;
      }
      if (activeInputFrame.actions && activeInputFrame.actions.length > 0) {
        tickEntry.actions = [...activeInputFrame.actions];
      }
      if (activeInputFrame.axes) {
        tickEntry.axes = { ...activeInputFrame.axes };
      }
      if (activeInputFrame.lookDelta) {
        tickEntry.lookDelta = [activeInputFrame.lookDelta[0], activeInputFrame.lookDelta[1]];
      }
      if (pendingCommands.length > 0) {
        tickEntry.commands = pendingCommands.slice();
        pendingCommands = [];
      }
      recordedTicks.push(tickEntry);
    } else if (pendingCommands.length > 0) {
      pendingCommands = [];
    }

    try {
      inputTransport.drainIntoWasm(sim.memory.buffer, sim.sim_input_ptr());
      bundle.host.onBeforeFrame?.(dtSeconds, hostCtx);
      bundle.host.stepFixedTick?.(dtSeconds, 0, hostCtx);
      if (typeof sim.sim_step_ticks === 'function') {
        sim.sim_step_ticks(1);
      } else {
        sim.sim_step_frame(dtSeconds);
      }
      bundle.views.refresh(sim.memory);
      const outboxLen = sim.sim_audio_outbox_len();
      if (outboxLen > 0) {
        audioTransport.enqueueBatchFromWasmMemory(
          sim.memory.buffer,
          sim.sim_audio_outbox_ptr(),
          outboxLen,
        );
      }
      bundle.host.onAfterFixedTick?.(dtSeconds, 0, hostCtx);
      bundle.host.onAfterFrame?.(dtSeconds, 1, hostCtx);
      audioTransport.flush(sim.sim_tick_count());
      if (audioDspEnabled) {
        advanceAudioDsp(dtSeconds);
      }
    } catch (err) {
      wrapDomGlobalError(err, 'step', diagState);
    }

    const postTick = sim.sim_tick_count();
    if (recordEnabled && (postTick % checkpointInterval === 0 || preTick === 0)) {
      recordedCheckpoints.push(makeCheckpoint(postTick));
    }
  };

  const step = (ticks = 1, dtSeconds = FIXED_STEP_DT): void => {
    const n = Math.max(0, Math.trunc(ticks));
    for (let i = 0; i < n; i++) {
      stepSingleTick(dtSeconds);
    }
  };

  const send = (name: string, payload?: unknown): void => {
    if (recordEnabled) {
      pendingCommands.push(payload !== undefined ? { name, payload } : { name });
    }
    bundle.host.enqueueCommand?.(name, payload);
  };

  const call = async (name: string, payload?: unknown): Promise<any> => {
    if (!bundle.host.handleRpc) {
      throw new Error(`Headless game host does not support RPC for "${name}"`);
    }
    return await bundle.host.handleRpc(name, payload);
  };

  const runTrace = async (traceInput: GerryReplayTraceV1): Promise<GerryReplayTraceV1> => {
    const norm = normalizeReplayTrace(traceInput);
    const outCheckpoints: GerryReplayCheckpoint[] = [];
    const expectedCpTicks = new Set<number>(norm.checkpoints.map((cp) => cp.tick));
    let lastStepTick = sim.sim_tick_count();

    for (let i = 0; i < norm.ticks.length; i++) {
      const t = norm.ticks[i]!;
      setInput({
        ...(t.actions ? { actions: t.actions } : {}),
        ...(t.axes ? { axes: t.axes } : {}),
        ...(t.lookDelta ? { lookDelta: t.lookDelta } : {}),
      });
      if (t.commands) {
        for (const cmd of t.commands) {
          bundle.host.enqueueCommand?.(cmd.name, cmd.payload);
        }
      }
      stepSingleTick(t.dt ?? FIXED_STEP_DT, t.tick);
      lastStepTick = sim.sim_tick_count();
      if (
        expectedCpTicks.has(t.tick) ||
        expectedCpTicks.has(lastStepTick) ||
        (i + 1) % checkpointInterval === 0 ||
        i === norm.ticks.length - 1
      ) {
        outCheckpoints.push(makeCheckpoint(lastStepTick));
      }
    }

    if (norm.ticks.length === 0) {
      outCheckpoints.push(makeCheckpoint(sim.sim_tick_count()));
    }

    return createReplayTrace({
      abiVersion,
      dim,
      seed,
      sceneHash: readSceneHashHex(sim),
      deterministicWasm: resolvedWasm.deterministicUsed,
      ticks: norm.ticks,
      checkpoints: outCheckpoints,
    });
  };

  const exportTrace = (): GerryReplayTraceV1 => {
    const curTick = sim.sim_tick_count();
    const cps =
      recordedCheckpoints.length > 0 &&
      recordedCheckpoints[recordedCheckpoints.length - 1]!.tick === curTick
        ? recordedCheckpoints
        : [...recordedCheckpoints, makeCheckpoint(curTick)];

    return createReplayTrace({
      abiVersion,
      dim,
      seed,
      sceneHash: readSceneHashHex(sim),
      deterministicWasm: resolvedWasm.deterministicUsed,
      ticks: recordedTicks,
      checkpoints: cps,
    });
  };

  const stateHash = (): string => readWorldStateHashHex(sim);

  const snapshot = (): HeadlessSnapshot => {
    bundle.host.readUiState?.(hostCtx, uiScratch);
    bundle.world.syncStats();
    return {
      tick: sim.sim_tick_count(),
      frame: bundle.gameContext.time.frame,
      dim,
      seed,
      abiVersion,
      stateHash: readWorldStateHashHex(sim),
      stats: { ...bundle.world.stats },
      uiState: new Float32Array(uiScratch),
      entities: bundle.world.inspectLiveEntities(),
      audioEvents: [...audioTransport.events],
      diagnostics: [...collectedDiagnostics],
    };
  };

  const defaultGravityY =
    worldSpec.gravity?.[1] ?? (worldSpec.preset2d === 'topdown' ? 0 : -9.81);

  const oracleInstance: SpatialOracle = createSpatialOracle({
    world: bundle.world,
    ai: bundle.ai,
    sim,
    hostCtx,
    dim,
    preset2d: worldSpec.preset2d,
    gravityY: defaultGravityY,
    getDiagnostics: () => collectedDiagnostics,
    stepTicks: (ticks) => step(ticks, FIXED_STEP_DT),
  });

  const audioProof = (proofOpts?: AudioProofOptions): AudioProofReport => {
    if (!audioDspEnabled) {
      return {
        enabled: false,
        telemetry: {
          activeVoices: 0,
          underruns: 0,
          droppedPackets: 0,
          peakL: 0,
          peakR: 0,
        },
        metrics: {
          peakL: 0,
          peakR: 0,
          rmsL: 0,
          rmsR: 0,
          stereoDiffEnergy: 0,
          clippedSamples: 0,
          nonFiniteSamples: 0,
          totalFrames: 0,
        },
      };
    }

    const snap = audioTransport.readTelemetry();
    const telemetry: AudioProofTelemetry = {
      activeVoices: snap.activeVoices,
      underruns: snap.underrunCount,
      droppedPackets: snap.droppedPackets,
      peakL: snap.peakL,
      peakR: snap.peakR,
    };
    const metrics: AudioProofMetrics = {
      peakL: dspPeakL,
      peakR: dspPeakR,
      rmsL: dspTotalFrames > 0 ? Math.sqrt(dspSumSqL / dspTotalFrames) : 0,
      rmsR: dspTotalFrames > 0 ? Math.sqrt(dspSumSqR / dspTotalFrames) : 0,
      stereoDiffEnergy: dspStereoDiffEnergy,
      clippedSamples: dspClippedSamples,
      nonFiniteSamples: dspNonFiniteSamples,
      totalFrames: dspTotalFrames,
    };

    if (proofOpts?.captureWav && capturePcmChunks) {
      return {
        enabled: true,
        telemetry,
        metrics,
        wavBase64: encodeStereoPcm16WavBase64(dspPcmChunks, dspTotalFrames, AUDIO_SAMPLE_RATE_HZ),
      };
    }

    return {
      enabled: true,
      telemetry,
      metrics,
    };
  };

  const dispose = async (): Promise<void> => {
    await bundle.host.dispose?.();
    dspKernel?.handleControlMessage({ type: 'SHUTDOWN' });
    dspPcmChunks.length = 0;
    audioTransport.dispose();
  };

  const setLook = (patch: LookDevPatch | LookPresetName): LookDevConfig => {
    const patchObj: LookDevPatch = typeof patch === 'string' ? { preset: patch } : patch;
    bundle.scene.setLook(patchObj);
    return bundle.scene.getLook();
  };

  const applyLookPreset = (preset: LookPresetName): LookDevConfig => {
    bundle.scene.applyLookPreset(preset);
    return bundle.scene.getLook();
  };

  const getLook = (): LookDevConfig => bundle.scene.getLook();

  return {
    hostMode: 'headless',
    dim,
    seed,
    abiVersion,
    deterministicWasm: resolvedWasm.deterministicUsed,
    game: bundle.gameContext,
    audioEvents: audioTransport.events,
    diagnostics: collectedDiagnostics,
    setInput,
    send: send as HeadlessGameSession<M>['send'],
    call: call as HeadlessGameSession<M>['call'],
    step,
    runTrace,
    exportTrace,
    stateHash,
    snapshot,
    audioProof,
    oracle: () => oracleInstance,
    setLook,
    applyLookPreset,
    getLook,
    dispose,
  };
}
