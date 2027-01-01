import {
  type AudioCommandTransport,
  type AudioPacketScratchEncoder,
  AudioBusId,
} from '@gerry-engine/audio-host';

function quantizePitchQ4_12(pitchRatio: number): number {
  const clamped = Math.max(0.125, Math.min(4.0, Number.isFinite(pitchRatio) ? pitchRatio : 1));
  return Math.max(1, Math.min(65535, Math.round(clamped * 4096)));
}
import { type AudioBusName, resolveAudioBusId } from './buses';
import { type DopplerSettings, computeDopplerPitch } from './doppler';
import type { SoundAsset } from './loader';
import type { OcclusionTargetRecord, Vec3Tuple } from './occlusion/index';

export type VoiceEndReason = 'eof' | 'stopped' | 'stolen' | 'disposed';

export interface PlayOptions {
  readonly bus?: AudioBusName | number;
  readonly priority?: number;
  readonly loop?: boolean;
  readonly looping?: boolean;
  readonly spatial3d?: boolean;
  readonly position?: Vec3Tuple;
  readonly velocity?: Vec3Tuple;
  readonly gain?: number;
  readonly pitch?: number;
  readonly obstruction?: number;
  readonly occlusion?: number;
  readonly reverbSend?: number;
  readonly fadeSamples?: number;
}

export interface CreateSourceOptions extends PlayOptions {
  readonly autoplay?: boolean;
}

export interface InternalVoiceRecord extends OcclusionTargetRecord {
  readonly voiceId: number;
  readonly assetId: number;
  readonly busId: number;
  readonly priority: number;
  readonly looping: boolean;
  readonly spatial3d: boolean;
  readonly explicitObstruction: boolean;
  readonly explicitOcclusion: boolean;
  readonly explicitReverbSend: boolean;

  velX: number;
  velY: number;
  velZ: number;
  gain: number;
  basePitch: number;
  lastSentPitch: number;
  spatialDirty: boolean;
  active: boolean;
  stopRequested: boolean;
  flushedTick: number;
  lastObstructionSent: number;
  lastOcclusionSent: number;
  lastReverbSent: number;

  onFinalize?: (voiceId: number, reason: VoiceEndReason) => void;
  ended: Promise<VoiceEndReason>;
  resolveEnded: (reason: VoiceEndReason) => void;
}

export class VoiceIdAllocator {
  private nextCursor: number;
  private readonly startId: number;
  private readonly endIdExclusive: number;

  public constructor(voiceStart = 1, voiceCount = 65534) {
    this.startId = Math.max(1, Math.trunc(voiceStart));
    this.endIdExclusive = Math.min(65536, this.startId + Math.max(1, Math.trunc(voiceCount)));
    this.nextCursor = this.startId;
  }

  public allocate(activeIds: ReadonlySet<number>): number {
    const span = this.endIdExclusive - this.startId;
    for (let i = 0; i < span; i++) {
      const candidate = this.startId + ((this.nextCursor - this.startId + i) % span);
      if (!activeIds.has(candidate)) {
        this.nextCursor = candidate + 1;
        return candidate;
      }
    }
    // Wrap fallback if all tracked IDs active (DSP steals lowest priority)
    const fallback = this.startId + ((this.nextCursor - this.startId) % span);
    this.nextCursor = fallback + 1;
    return fallback;
  }
}

export class AudioVoice {
  public readonly id: number;
  public readonly assetId: number;
  public readonly ended: Promise<VoiceEndReason>;

  public constructor(
    private readonly record: InternalVoiceRecord,
    private readonly encoder: AudioPacketScratchEncoder,
    private readonly transport: AudioCommandTransport,
    private readonly onStopCb: (voiceId: number) => void,
  ) {
    this.id = record.voiceId;
    this.assetId = record.assetId;
    this.ended = record.ended;
  }

  public get active(): boolean {
    return this.record.active;
  }

  public setPosition(x: number, y: number, z: number): this {
    if (!this.record.active) return this;
    if (
      Math.abs(x - this.record.posX) > 1e-6 ||
      Math.abs(y - this.record.posY) > 1e-6 ||
      Math.abs(z - this.record.posZ) > 1e-6
    ) {
      this.record.posX = x;
      this.record.posY = y;
      this.record.posZ = z;
      this.record.spatialDirty = true;
    }
    return this;
  }

  public setVelocity(vx: number, vy: number, vz: number): this {
    if (!this.record.active) return this;
    this.record.velX = Number.isFinite(vx) ? vx : 0;
    this.record.velY = Number.isFinite(vy) ? vy : 0;
    this.record.velZ = Number.isFinite(vz) ? vz : 0;
    this.record.spatialDirty = true;
    return this;
  }

  public setGain(gain: number): this {
    if (!this.record.active) return this;
    const clamped = Math.max(0, Math.min(4, Number.isFinite(gain) ? gain : 0));
    if (Math.abs(clamped - this.record.gain) > 1e-5) {
      this.record.gain = clamped;
      this.record.spatialDirty = true;
    }
    return this;
  }

  public setPitch(pitchRatio: number): this {
    if (!this.record.active) return this;
    const clamped = Math.max(0.125, Math.min(4.0, Number.isFinite(pitchRatio) ? pitchRatio : 1));
    if (Math.abs(clamped - this.record.basePitch) > 1e-5) {
      this.record.basePitch = clamped;
      this.record.spatialDirty = true;
    }
    return this;
  }

  public setOcclusion(obstruction: number, occlusion: number, reverbSend?: number): this {
    if (!this.record.active) return this;
    this.record.obstruction = Math.max(0, Math.min(1, obstruction));
    this.record.occlusion = Math.max(0, Math.min(1, occlusion));
    if (reverbSend !== undefined) {
      this.record.reverbSend = Math.max(0, Math.min(1, reverbSend));
    }
    this.record.spatialDirty = true;
    return this;
  }

  public stop(fadeSamples = 64): void {
    if (!this.record.active) return;
    this.record.stopRequested = true;
    const words = this.encoder.encodeStopVoice(this.record.voiceId, fadeSamples);
    this.transport.enqueuePacketWords(words);
    this.onStopCb(this.record.voiceId);
  }
}

export class SpatialSource {
  private posX: number;
  private posY: number;
  private posZ: number;
  private velX: number;
  private velY: number;
  private velZ: number;
  private gainValue: number;
  private pitchValue: number;
  private currentVoice: AudioVoice | null = null;
  private disposed = false;

  public constructor(
    public readonly asset: SoundAsset | number,
    private readonly baseOptions: CreateSourceOptions,
    private readonly playFn: (
      asset: SoundAsset | number,
      opts: PlayOptions,
    ) => AudioVoice,
  ) {
    this.posX = baseOptions.position?.[0] ?? 0;
    this.posY = baseOptions.position?.[1] ?? 0;
    this.posZ = baseOptions.position?.[2] ?? 0;
    this.velX = baseOptions.velocity?.[0] ?? 0;
    this.velY = baseOptions.velocity?.[1] ?? 0;
    this.velZ = baseOptions.velocity?.[2] ?? 0;
    this.gainValue = baseOptions.gain ?? 1;
    this.pitchValue = baseOptions.pitch ?? 1;
    if (baseOptions.autoplay) {
      this.play();
    }
  }

  public get playing(): boolean {
    return this.currentVoice !== null && this.currentVoice.active;
  }

  public get voice(): AudioVoice | null {
    return this.currentVoice;
  }

  public get position(): Vec3Tuple {
    return [this.posX, this.posY, this.posZ];
  }

  public get velocity(): Vec3Tuple {
    return [this.velX, this.velY, this.velZ];
  }

  public get gain(): number {
    return this.gainValue;
  }

  public get pitch(): number {
    return this.pitchValue;
  }

  public play(override?: PlayOptions): AudioVoice {
    if (this.disposed) {
      throw new Error('Cannot play a disposed SpatialSource');
    }
    if (this.currentVoice && this.currentVoice.active) {
      this.currentVoice.stop(32);
    }
    const voice = this.playFn(this.asset, {
      ...this.baseOptions,
      ...override,
      position: override?.position ?? [this.posX, this.posY, this.posZ],
      velocity: override?.velocity ?? [this.velX, this.velY, this.velZ],
      gain: override?.gain ?? this.gainValue,
      pitch: override?.pitch ?? this.pitchValue,
      spatial3d: override?.spatial3d ?? this.baseOptions.spatial3d ?? true,
    });
    this.currentVoice = voice;
    return voice;
  }

  public stop(fadeSamples = 64): void {
    this.currentVoice?.stop(fadeSamples);
  }

  public setPosition(x: number, y: number, z: number): this {
    this.posX = x;
    this.posY = y;
    this.posZ = z;
    this.currentVoice?.setPosition(x, y, z);
    return this;
  }

  public setVelocity(vx: number, vy: number, vz: number): this {
    this.velX = vx;
    this.velY = vy;
    this.velZ = vz;
    this.currentVoice?.setVelocity(vx, vy, vz);
    return this;
  }

  public setGain(gain: number): this {
    this.gainValue = Math.max(0, Math.min(4, gain));
    this.currentVoice?.setGain(this.gainValue);
    return this;
  }

  public setPitch(pitch: number): this {
    this.pitchValue = Math.max(0.125, Math.min(4.0, pitch));
    this.currentVoice?.setPitch(this.pitchValue);
    return this;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.currentVoice?.stop(32);
    this.currentVoice = null;
  }
}

export function defaultPriorityForBus(busId: number): number {
  switch (busId) {
    case AudioBusId.Dialogue:
      return 5;
    case AudioBusId.Critical:
      return 4;
    case AudioBusId.Combat:
      return 3;
    case AudioBusId.Music:
      return 2;
    case AudioBusId.Ambience:
    default:
      return 1;
  }
}

export function pushVoiceSpatialUpdate(
  record: InternalVoiceRecord,
  invWorldScale: number,
  lxM: number,
  lyM: number,
  lzM: number,
  lvxMs: number,
  lvyMs: number,
  lvzMs: number,
  doppler: Readonly<DopplerSettings>,
  encoder: AudioPacketScratchEncoder,
  transport: AudioCommandTransport,
): void {
  const sxM = record.posX * invWorldScale;
  const syM = record.posY * invWorldScale;
  const szM = record.posZ * invWorldScale;

  const pitch = record.spatial3d
    ? computeDopplerPitch(
        lxM,
        lyM,
        lzM,
        lvxMs,
        lvyMs,
        lvzMs,
        sxM,
        syM,
        szM,
        record.velX * invWorldScale,
        record.velY * invWorldScale,
        record.velZ * invWorldScale,
        record.basePitch,
        doppler,
      )
    : record.basePitch;

  const occChanged =
    Math.abs(record.obstruction - record.lastObstructionSent) > 2e-3 ||
    Math.abs(record.occlusion - record.lastOcclusionSent) > 2e-3 ||
    Math.abs(record.reverbSend - record.lastReverbSent) > 2e-3;
  const pitchChanged = quantizePitchQ4_12(pitch) !== quantizePitchQ4_12(record.lastSentPitch);

  if (!record.spatialDirty && !occChanged && !pitchChanged) {
    return;
  }

  record.spatialDirty = false;
  record.lastSentPitch = pitch;
  record.lastObstructionSent = record.obstruction;
  record.lastOcclusionSent = record.occlusion;
  record.lastReverbSent = record.reverbSend;

  const words = encoder.encodeUpdateVoiceSpatial({
    voiceId: record.voiceId,
    posX: sxM,
    posY: syM,
    posZ: szM,
    gain: record.gain,
    pitchRatio: pitch,
    obstruction: record.obstruction,
    occlusion: record.occlusion,
    reverbSend: record.reverbSend,
  });
  transport.enqueuePacketWords(words);
}

export { resolveAudioBusId };
