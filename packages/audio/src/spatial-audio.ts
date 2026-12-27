import {
  type AudioDspProfile,
  type AudioDspWasmSource,
  AudioEngineHost,
  AudioParamId,
  type AudioTelemetrySnapshot,
  BuiltinProceduralAssetId,
  createEmptyAudioTelemetry,
} from '@gerry-engine/audio-host';
import { AudioBuses } from './buses';
import { type DopplerSettings, computeDopplerPitch, createDefaultDopplerSettings } from './doppler';
import {
  AssetIdAllocator,
  type LoadAudioOptions,
  type LoadableAudioSource,
  type SoundAsset,
  type SoundBank,
  loadGabBank,
  loadSingleAudioAsset,
} from './loader';
import { AudioListener } from './listener';
import {
  type AcousticModel,
  type BoxOccluder,
  OcclusionManager,
  type OcclusionProvider,
  type OcclusionRaycastFn,
  createEmptyOcclusionResult,
} from './occlusion/index';
import { DEFAULT_REVERB_CONFIG, type ReverbConfig, ReverbZoneManager } from './reverb-zones';
import {
  AudioVoice,
  type CreateSourceOptions,
  type InternalVoiceRecord,
  type PlayOptions,
  SpatialSource,
  VoiceIdAllocator,
  defaultPriorityForBus,
  pushVoiceSpatialUpdate,
  resolveAudioBusId,
} from './sources';
import { type AudioLocale, type AudioStrings, getAudioStrings } from './strings';
import { type AudioUnlockHandle, attachAutoUnlock } from './unlock';

export type SpatialAudioProfileOption = 'auto' | AudioDspProfile;
export type DistanceModelType = 'inverse-clamped' | 'inverse' | 'linear' | 'exponential';

export interface DistanceConfig {
  refDistance: number;
  maxDistance: number;
  rolloffFactor: number;
  model: DistanceModelType;
}

export interface DuckingConfig {
  depthDb: number;
  attackMs: number;
  releaseMs: number;
  carveDb: number;
}

export interface IdRangeConfig {
  voiceStart?: number;
  voiceCount?: number;
  assetStart?: number;
  assetCount?: number;
}

export interface OcclusionOptionConfig {
  apertureRadius?: number;
  floorClearanceY?: number;
  thicknessHalfTauM?: number;
  maxRaysPerFrame?: number;
  boxes?: readonly BoxOccluder[];
  raycast?: OcclusionRaycastFn;
  provider?: OcclusionProvider;
}

export interface CreateSpatialAudioOptions {
  context?: AudioContext;
  destination?: AudioNode;
  profile?: SpatialAudioProfileOption;
  wasmUrl?: AudioDspWasmSource;
  workletModuleUrl?: string | URL;
  forceTransferableFallback?: boolean;
  sampleRate?: number;
  latencyHint?: AudioContextLatencyCategory | number;
  occlusion?: OcclusionOptionConfig;
  acousticModel?: AcousticModel;
  worldUnitsPerMeter?: number;
  autoUnlock?: boolean;
  idRange?: IdRangeConfig;
  locale?: AudioLocale;
  reverb?: Partial<ReverbConfig>;
  distance?: Partial<DistanceConfig>;
  ducking?: Partial<DuckingConfig>;
  onProcessorError?: (err: Error) => void;
  onUnlocked?: () => void;
}

export function resolveSpatialProfile(requested: SpatialAudioProfileOption = 'auto'): AudioDspProfile {
  if (requested === 'full' || requested === 'lite') {
    return requested;
  }
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const devMem =
    nav && 'deviceMemory' in nav && typeof (nav as { deviceMemory?: unknown }).deviceMemory === 'number'
      ? (nav as { deviceMemory: number }).deviceMemory
      : undefined;
  const ua = nav && typeof nav.userAgent === 'string' ? nav.userAgent : '';
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  if ((devMem !== undefined && devMem <= 4) || isMobile) {
    return 'lite';
  }
  return 'full';
}

function encodeDistanceModelId(model: DistanceModelType): number {
  switch (model) {
    case 'inverse':
      return 1;
    case 'linear':
      return 2;
    case 'exponential':
      return 3;
    case 'inverse-clamped':
    default:
      return 0;
  }
}

export class SpatialAudio {
  public readonly host: AudioEngineHost;
  public readonly context: AudioContext;
  public readonly profile: AudioDspProfile;
  public readonly listener = new AudioListener();
  public readonly buses: AudioBuses;
  public readonly reverbZones: ReverbZoneManager;
  public readonly occlusion: OcclusionManager;
  public readonly doppler: DopplerSettings = createDefaultDopplerSettings();
  public readonly strings: AudioStrings;

  private worldUnitsScale: number;
  private distanceConfig: DistanceConfig = {
    refDistance: 1.5,
    maxDistance: 120.0,
    rolloffFactor: 1.0,
    model: 'inverse-clamped',
  };
  private readonly assetAllocator: AssetIdAllocator;
  private readonly voiceAllocator: VoiceIdAllocator;
  private readonly activeVoices = new Map<number, InternalVoiceRecord>();
  private readonly activeVoiceIds = new Set<number>();
  private readonly activeOcclusionTargets: InternalVoiceRecord[] = [];
  private readonly telemetryScratch: AudioTelemetrySnapshot = createEmptyAudioTelemetry();
  private readonly initialOccScratch = createEmptyOcclusionResult();
  private readonly sources = new Set<SpatialSource>();
  private readonly unlockHandle: AudioUnlockHandle | null;

  private lastVoiceEndedSeq = 0;
  private simTick = 0;
  private disposed = false;

  private constructor(
    host: AudioEngineHost,
    profile: AudioDspProfile,
    options: CreateSpatialAudioOptions,
  ) {
    this.host = host;
    this.context = host.context;
    this.profile = profile;
    this.worldUnitsScale =
      options.worldUnitsPerMeter !== undefined &&
      Number.isFinite(options.worldUnitsPerMeter) &&
      options.worldUnitsPerMeter > 0
        ? options.worldUnitsPerMeter
        : 1.0;

    this.strings = getAudioStrings(options.locale);
    this.buses = new AudioBuses(host.encoder, host.transport);
    this.reverbZones = new ReverbZoneManager(host.encoder, host.transport);
    this.occlusion = new OcclusionManager({
      ...options.occlusion,
      acousticModel: options.acousticModel ?? 'engine-v1',
    });

    this.assetAllocator = new AssetIdAllocator(
      options.idRange?.assetStart ?? 8,
      options.idRange?.assetCount ?? 504,
    );
    this.voiceAllocator = new VoiceIdAllocator(
      options.idRange?.voiceStart ?? 1,
      options.idRange?.voiceCount ?? 65534,
    );

    if (options.autoUnlock !== false) {
      this.unlockHandle = attachAutoUnlock(
        host.context,
        () => this.resume(),
        options.onUnlocked,
      );
    } else {
      this.unlockHandle = null;
    }

    if (options.reverb) {
      this.setReverb(options.reverb, 0);
    }
    if (options.distance) {
      this.setDistanceModel(options.distance);
    }
    if (options.ducking) {
      this.setDucking(options.ducking);
    }
    this.host.transport.flush(++this.simTick);
  }

  public static async create(options: CreateSpatialAudioOptions = {}): Promise<SpatialAudio> {
    const profile = resolveSpatialProfile(options.profile ?? 'auto');
    const host = await AudioEngineHost.create({
      context: options.context,
      destination: options.destination,
      profile,
      wasmUrlOrSource: options.wasmUrl,
      workletModuleUrl: options.workletModuleUrl,
      forceTransferableFallback: options.forceTransferableFallback,
      sampleRate: options.sampleRate,
      latencyHint: options.latencyHint,
      onProcessorError: options.onProcessorError,
    });
    return new SpatialAudio(host, profile, options);
  }

  public get worldUnitsPerMeter(): number {
    return this.worldUnitsScale;
  }

  public setWorldUnitsPerMeter(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new RangeError(`worldUnitsPerMeter must be positive and finite, got ${scale}`);
    }
    this.worldUnitsScale = scale;
    this.listener.posDirty = true;
    for (const rec of this.activeVoices.values()) {
      rec.spatialDirty = true;
      rec.occlusionDirty = true;
    }
    // Re-apply distance config scaled cleanly in meters
    this.setDistanceModel(this.distanceConfig);
  }

  public get acousticModel(): AcousticModel {
    return this.occlusion.acousticModel;
  }

  public setAcousticModel(model: AcousticModel): void {
    this.occlusion.acousticModel = model;
    for (const rec of this.activeVoices.values()) {
      rec.occlusionDirty = true;
    }
  }

  public get activeVoiceCount(): number {
    return this.activeVoices.size;
  }

  public async resume(): Promise<void> {
    await this.host.resume();
  }

  public async suspend(): Promise<void> {
    await this.host.suspend();
  }

  public setReverb(config: Partial<ReverbConfig>, smoothMs = 80): void {
    this.reverbZones.setBaseReverb(
      { ...DEFAULT_REVERB_CONFIG, ...this.reverbZones.currentConfig, ...config },
      smoothMs,
    );
  }

  public setDistanceModel(config: Partial<DistanceConfig>): void {
    this.distanceConfig = { ...this.distanceConfig, ...config };
    const invScale = 1 / this.worldUnitsScale;
    const enc = this.host.encoder;
    const t = this.host.transport;
    t.enqueuePacketWords(
      enc.encodeSetParam({
        paramId: AudioParamId.DistRefM,
        value: Math.max(0.05, this.distanceConfig.refDistance * invScale),
      }),
    );
    t.enqueuePacketWords(
      enc.encodeSetParam({
        paramId: AudioParamId.DistMaxM,
        value: Math.max(0.1, this.distanceConfig.maxDistance * invScale),
      }),
    );
    t.enqueuePacketWords(
      enc.encodeSetParam({
        paramId: AudioParamId.DistRolloff,
        value: this.distanceConfig.rolloffFactor,
      }),
    );
    t.enqueuePacketWords(
      enc.encodeSetParam({
        paramId: AudioParamId.DistModel,
        value: encodeDistanceModelId(this.distanceConfig.model),
        valueU32: encodeDistanceModelId(this.distanceConfig.model),
        isU32: true,
      }),
    );
  }

  public setDucking(config: Partial<DuckingConfig>): void {
    const enc = this.host.encoder;
    const t = this.host.transport;
    if (config.depthDb !== undefined) {
      t.enqueuePacketWords(
        enc.encodeSetParam({ paramId: AudioParamId.DuckDepthDb, value: config.depthDb }),
      );
    }
    if (config.attackMs !== undefined) {
      t.enqueuePacketWords(
        enc.encodeSetParam({ paramId: AudioParamId.DuckAttackMs, value: config.attackMs }),
      );
    }
    if (config.releaseMs !== undefined) {
      t.enqueuePacketWords(
        enc.encodeSetParam({ paramId: AudioParamId.DuckReleaseMs, value: config.releaseMs }),
      );
    }
    if (config.carveDb !== undefined) {
      t.enqueuePacketWords(
        enc.encodeSetParam({ paramId: AudioParamId.DuckCarveDb, value: config.carveDb }),
      );
    }
  }

  public async load(source: LoadableAudioSource, options?: LoadAudioOptions): Promise<SoundAsset> {
    this.assertNotDisposed();
    return loadSingleAudioAsset(this.host, this.assetAllocator, source, options);
  }

  public async loadBank(
    source: string | URL | ArrayBuffer | Uint8Array,
    signal?: AbortSignal,
  ): Promise<SoundBank> {
    this.assertNotDisposed();
    return loadGabBank(this.host, this.assetAllocator, source, signal);
  }

  public unload(asset: SoundAsset | number): void {
    const id = typeof asset === 'number' ? asset : asset.id;
    this.assetAllocator.release(id);
  }

  public play(asset: SoundAsset | number, options: PlayOptions = {}): AudioVoice {
    this.assertNotDisposed();
    const assetId = typeof asset === 'number' ? asset : asset.id;
    const busId = resolveAudioBusId(options.bus ?? 'combat');
    const priority = options.priority ?? defaultPriorityForBus(busId);
    const looping = Boolean(options.loop ?? options.looping ?? false);
    const spatial3d = options.spatial3d ?? options.position !== undefined;

    const invScale = 1 / this.worldUnitsScale;
    const posX = options.position?.[0] ?? 0;
    const posY = options.position?.[1] ?? 0;
    const posZ = options.position?.[2] ?? 0;
    const velX = options.velocity?.[0] ?? 0;
    const velY = options.velocity?.[1] ?? 0;
    const velZ = options.velocity?.[2] ?? 0;
    const gain = Math.max(0, Math.min(1, options.gain ?? 1));
    const basePitch = Math.max(0.125, Math.min(4.0, options.pitch ?? 1));

    const lxM = this.listener.posX * invScale;
    const lyM = this.listener.posY * invScale;
    const lzM = this.listener.posZ * invScale;
    const sxM = posX * invScale;
    const syM = posY * invScale;
    const szM = posZ * invScale;

    let obstruction = options.obstruction ?? 0;
    let occlusion = options.occlusion ?? 0;
    let reverbSend = options.reverbSend ?? 0.38;

    const explicitObstruction = options.obstruction !== undefined;
    const explicitOcclusion = options.occlusion !== undefined;
    const explicitReverbSend = options.reverbSend !== undefined;

    if (spatial3d && (!explicitObstruction || !explicitOcclusion || !explicitReverbSend) && this.occlusion.hasActiveGeometry()) {
      const occ = this.occlusion.probeMeters(lxM, lyM, lzM, sxM, syM, szM, this.initialOccScratch);
      if (!explicitObstruction) obstruction = occ.obstruction;
      if (!explicitOcclusion) occlusion = occ.occlusion;
      if (!explicitReverbSend) reverbSend = occ.reverbSend;
    }

    const initialPitch = spatial3d
      ? computeDopplerPitch(
          lxM,
          lyM,
          lzM,
          this.listener.velX * invScale,
          this.listener.velY * invScale,
          this.listener.velZ * invScale,
          sxM,
          syM,
          szM,
          velX * invScale,
          velY * invScale,
          velZ * invScale,
          basePitch,
          this.doppler,
        )
      : basePitch;

    const voiceId = this.voiceAllocator.allocate(this.activeVoiceIds);

    let resolveEnded!: (reason: 'eof' | 'stopped' | 'stolen' | 'disposed') => void;
    const ended = new Promise<'eof' | 'stopped' | 'stolen' | 'disposed'>((res) => {
      resolveEnded = res;
    });

    const record: InternalVoiceRecord = {
      voiceId,
      assetId,
      busId,
      priority,
      looping,
      spatial3d,
      explicitObstruction,
      explicitOcclusion,
      explicitReverbSend,
      posX,
      posY,
      posZ,
      velX,
      velY,
      velZ,
      gain,
      basePitch,
      lastSentPitch: initialPitch,
      obstruction,
      occlusion,
      reverbSend,
      lastObstructionSent: obstruction,
      lastOcclusionSent: occlusion,
      lastReverbSent: reverbSend,
      occlusionDirty: false,
      lastRaycastX: sxM,
      lastRaycastY: syM,
      lastRaycastZ: szM,
      spatialDirty: false,
      active: true,
      stopRequested: false,
      ended,
      resolveEnded,
    };

    this.activeVoices.set(voiceId, record);
    this.activeVoiceIds.add(voiceId);
    if (spatial3d && (!explicitObstruction || !explicitOcclusion || !explicitReverbSend)) {
      this.activeOcclusionTargets.push(record);
    }

    const words = this.host.encoder.encodePlayVoice({
      voiceId,
      assetId,
      busId,
      priorityTier: priority,
      looping,
      spatial3d,
      posX: sxM,
      posY: syM,
      posZ: szM,
      gain,
      pitchRatio: initialPitch,
      obstruction,
      occlusion,
      reverbSend,
      fadeSamples: options.fadeSamples ?? 32,
    });
    this.host.transport.enqueuePacketWords(words);

    return new AudioVoice(
      record,
      this.host.encoder,
      this.host.transport,
      (id) => {
        const rec = this.activeVoices.get(id);
        if (rec) {
          rec.stopRequested = true;
        }
      },
    );
  }

  public createSource(
    asset: SoundAsset | number = BuiltinProceduralAssetId.RifleShot,
    options: CreateSourceOptions = {},
  ): SpatialSource {
    this.assertNotDisposed();
    const src = new SpatialSource(asset, options, (a, opts) => this.play(a, opts));
    this.sources.add(src);
    return src;
  }

  /**
   * Advances listener transforms, bus fades, reverb zones, budgeted occlusion rays, Doppler
   * pitch updates, and voice-ended lifecycle telemetry. Call once per animation/simulation frame.
   */
  public update(dtSeconds = 1 / 60): AudioTelemetrySnapshot {
    if (this.disposed) {
      return this.telemetryScratch;
    }

    const invScale = 1 / this.worldUnitsScale;
    const lxM = this.listener.posX * invScale;
    const lyM = this.listener.posY * invScale;
    const lzM = this.listener.posZ * invScale;

    if (this.listener.posDirty) {
      this.listener.posDirty = false;
      this.host.transport.enqueuePacketWords(
        this.host.encoder.encodeSetListenerPos(lxM, lyM, lzM),
      );
      if (this.doppler.enabled) {
        for (const rec of this.activeVoices.values()) {
          if (rec.spatial3d) rec.spatialDirty = true;
        }
      }
    }

    if (this.listener.rotDirty) {
      this.listener.rotDirty = false;
      this.host.transport.enqueuePacketWords(
        this.host.encoder.encodeSetListenerRot(
          this.listener.quatX,
          this.listener.quatY,
          this.listener.quatZ,
          this.listener.quatW,
        ),
      );
    }

    this.buses.stepFades(dtSeconds);
    this.reverbZones.step(lxM, lyM, lzM, invScale);

    if (this.activeOcclusionTargets.length > 0 && this.occlusion.hasActiveGeometry()) {
      this.occlusion.stepTargets(lxM, lyM, lzM, invScale, this.activeOcclusionTargets);
    }

    const lvxMs = this.listener.velX * invScale;
    const lvyMs = this.listener.velY * invScale;
    const lvzMs = this.listener.velZ * invScale;

    for (const rec of this.activeVoices.values()) {
      if (!rec.active) continue;
      if (this.doppler.enabled && rec.spatial3d) {
        rec.spatialDirty = true;
      }
      pushVoiceSpatialUpdate(
        rec,
        invScale,
        lxM,
        lyM,
        lzM,
        lvxMs,
        lvyMs,
        lvzMs,
        this.doppler,
        this.host.encoder,
        this.host.transport,
      );
    }

    this.host.transport.flush(++this.simTick);

    const telem = this.host.readTelemetry(this.telemetryScratch);
    this.processEndedTelemetry(telem);
    return telem;
  }

  public readTelemetry(out: AudioTelemetrySnapshot = createEmptyAudioTelemetry()): AudioTelemetrySnapshot {
    const snap = this.host.readTelemetry(out);
    this.processEndedTelemetry(snap);
    return snap;
  }

  private processEndedTelemetry(telem: Readonly<AudioTelemetrySnapshot>): void {
    const seq = telem.voiceEndedSeq;
    if (seq !== this.lastVoiceEndedSeq) {
      this.lastVoiceEndedSeq = seq;
      const endedId = telem.lastEndedVoiceId;
      const rec = this.activeVoices.get(endedId);
      if (rec && rec.active) {
        this.finalizeVoiceRecord(rec, rec.stopRequested ? 'stopped' : 'eof');
      }
    }

    if (telem.activeVoices === 0 && this.activeVoices.size > 0 && seq > 0) {
      for (const rec of this.activeVoices.values()) {
        if (!rec.looping && rec.active) {
          this.finalizeVoiceRecord(rec, rec.stopRequested ? 'stopped' : 'eof');
        }
      }
    }
  }

  private finalizeVoiceRecord(
    rec: InternalVoiceRecord,
    reason: 'eof' | 'stopped' | 'stolen' | 'disposed',
  ): void {
    if (!rec.active) return;
    rec.active = false;
    this.activeVoices.delete(rec.voiceId);
    this.activeVoiceIds.delete(rec.voiceId);
    const occIdx = this.activeOcclusionTargets.indexOf(rec);
    if (occIdx >= 0) {
      this.activeOcclusionTargets.splice(occIdx, 1);
    }
    rec.resolveEnded(reason);
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('SpatialAudio instance has been disposed');
    }
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unlockHandle?.dispose();
    for (const src of this.sources) {
      src.dispose();
    }
    this.sources.clear();
    for (const rec of Array.from(this.activeVoices.values())) {
      this.finalizeVoiceRecord(rec, 'disposed');
    }
    await this.host.dispose();
  }
}

export async function createSpatialAudio(
  options: CreateSpatialAudioOptions = {},
): Promise<SpatialAudio> {
  return SpatialAudio.create(options);
}
