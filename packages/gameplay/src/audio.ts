import {
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AUDIO_PARAM_REVERB_DAMPING,
  AUDIO_PARAM_REVERB_PRE_DELAY_MS,
  AUDIO_PARAM_REVERB_RETURN_GAIN,
  AUDIO_PARAM_REVERB_RT60_DC,
  AUDIO_PARAM_REVERB_RT60_HF,
  AudioBusId,
  GAME_NONE_ENTITY,
} from '@gerry-engine/abi';
import {
  AudioPacketScratchEncoder,
  BuiltinProceduralAssetId,
  type AudioCommandTransport,
} from '@gerry-engine/audio-host';
import type { SimWasmExports } from '@gerry-engine/runtime';
import type { GameCommandRingEncoder } from './commands';
import { type DiagnosticState, emitDiagnostic } from './diagnostics';
import type {
  Audio,
  AudioReverbParams,
  BusName,
  Play3DOptions,
  SoundId,
  VoiceId,
} from './types';

function mapBusNameToId(bus: BusName | 'master'): number {
  switch (bus) {
    case 'master':
      return AudioBusId.Master;
    case 'dialogue':
      return AudioBusId.Dialogue;
    case 'critical':
      return AudioBusId.Critical;
    case 'combat':
      return AudioBusId.Combat;
    case 'music':
      return AudioBusId.Music;
    case 'ambience':
      return AudioBusId.Ambience;
  }
}

export class GameplayAudio implements Audio {
  private readonly encoder: GameCommandRingEncoder;
  private audioTransport: AudioCommandTransport | null;
  private readonly packetEncoder = new AudioPacketScratchEncoder();
  private sim: SimWasmExports | null = null;
  private sampleRateHz = 48_000;
  private nextVoiceToken = 1;
  private readonly spatialVoiceTokens = new Set<number>();
  private diagState: DiagnosticState | null = null;
  private inGameSetupPhase = false;

  public readonly builtin = {
    rifleShot: BuiltinProceduralAssetId.RifleShot as unknown as SoundId,
    ricochet: BuiltinProceduralAssetId.RicochetImpact as unknown as SoundId,
    footstep: BuiltinProceduralAssetId.FootstepConcrete as unknown as SoundId,
    explosion: BuiltinProceduralAssetId.Explosion as unknown as SoundId,
    ping: BuiltinProceduralAssetId.CriticalPing as unknown as SoundId,
    dialogue: BuiltinProceduralAssetId.SynthDialogue as unknown as SoundId,
    music: BuiltinProceduralAssetId.CombatMusicStem as unknown as SoundId,
    ambience: BuiltinProceduralAssetId.DecorrelatedWindAmbience as unknown as SoundId,
  };

  constructor(
    encoder: GameCommandRingEncoder,
    audioTransport: AudioCommandTransport | null,
    sampleRateHz = 48_000,
    diagState: DiagnosticState | null = null,
  ) {
    this.encoder = encoder;
    this.audioTransport = audioTransport;
    this.sampleRateHz =
      Number.isFinite(sampleRateHz) && sampleRateHz > 0 ? sampleRateHz : 48_000;
    this.diagState = diagState;
  }

  public setDiagnosticState(diag: DiagnosticState | null): void {
    this.diagState = diag;
  }

  public setGameSetupPhase(active: boolean): void {
    this.inGameSetupPhase = active;
  }

  private guardCall(methodName: string): void {
    if (this.inGameSetupPhase && this.diagState) {
      emitDiagnostic(
        this.diagState,
        {
          code: 'GE_E003',
          severity: 'warn',
          phase: 'setup',
          message: `audio.${methodName}() was called inside setup() before world initialization (onInit).`,
          fix: `Move runtime mutations into g.behavior('init', { start() { ... } }).`,
          context: { method: `audio.${methodName}` },
        },
        `GE_E003:audio.${methodName}`,
      );
    }
    if (this.audioTransport === null && this.diagState) {
      emitDiagnostic(
        this.diagState,
        {
          code: 'GE_E010',
          severity: 'warn',
          phase: 'audio',
          message: `audio.${methodName}() was called while audioTransport is null.`,
          fix: 'Bind an AudioCommandTransport before playing or configuring audio, or skip audio calls when running without audio transport.',
          context: { method: `audio.${methodName}` },
        },
        `GE_E010:audio.${methodName}`,
      );
    }
  }

  public bindSim(sim: SimWasmExports | null): void {
    this.sim = sim;
  }

  public bindTransport(audioTransport: AudioCommandTransport | null): void {
    this.audioTransport = audioTransport;
  }

  public setSampleRateHz(sampleRateHz: number): void {
    if (Number.isFinite(sampleRateHz) && sampleRateHz > 0) {
      this.sampleRateHz = sampleRateHz;
    }
  }

  public getSampleRateHz(): number {
    return this.sampleRateHz;
  }

  private msToFadeSamples(fadeMs: number): number {
    const ms = Math.max(0, fadeMs);
    return Math.min(65535, Math.round((ms * this.sampleRateHz) / 1000));
  }

  private allocVoiceId(): VoiceId {
    const id = this.nextVoiceToken;
    this.nextVoiceToken = id >= 0xffff ? 1 : id + 1;
    return id as VoiceId;
  }

  public play3d(
    sound: SoundId,
    x: number,
    y: number,
    z: number,
    opts?: Play3DOptions,
  ): VoiceId {
    this.guardCall('play3d');
    const voiceId = this.allocVoiceId();
    const busId = mapBusNameToId(opts?.bus ?? 'combat');
    const gain = opts?.gain ?? 1.0;
    const pitch = opts?.pitch ?? 1.0;
    const looping = opts?.loop ?? false;
    const priority = opts?.priority ?? 3;
    const durationTicks = opts?.durationTicks ?? 120;
    const fadeMs = opts?.fadeMs ?? 0;
    const attachEntity = opts?.attach !== undefined ? (opts.attach as number) >>> 0 : GAME_NONE_ENTITY;

    this.spatialVoiceTokens.add(voiceId as number);
    this.encoder.encodePlaySound3D(
      voiceId,
      (sound as number) >>> 0,
      x,
      y,
      z,
      gain,
      pitch,
      durationTicks,
      fadeMs,
      attachEntity,
      busId,
      priority,
      looping,
    );
    return voiceId;
  }

  public play2d(sound: SoundId, opts?: Omit<Play3DOptions, 'attach'>): VoiceId {
    this.guardCall('play2d');
    const voiceId = this.allocVoiceId();
    const busId = mapBusNameToId(opts?.bus ?? 'critical');
    const gain = opts?.gain ?? 1.0;
    const pitch = opts?.pitch ?? 1.0;
    const looping = opts?.loop ?? false;
    const priority = opts?.priority ?? 2;
    const tick = this.sim ? this.sim.sim_tick_count() : 0;

    if (this.audioTransport) {
      const words = this.packetEncoder.encodePlayVoice({
        voiceId: voiceId as number,
        assetId: (sound as number) >>> 0,
        busId,
        priorityTier: priority,
        looping,
        spatial3d: false,
        gain,
        pitchRatio: pitch,
        fadeSamples: this.msToFadeSamples(opts?.fadeMs ?? 0),
      });
      this.audioTransport.enqueuePacketWords(words, 0);
      this.audioTransport.flush(tick);
    }
    return voiceId;
  }

  public stop(v: VoiceId, fadeMs = 15): void {
    this.guardCall('stop');
    const voiceNum = (v as number) >>> 0;
    if (this.spatialVoiceTokens.delete(voiceNum)) {
      this.encoder.encodeStopVoice(voiceNum);
      return;
    }
    const tick = this.sim ? this.sim.sim_tick_count() : 0;
    if (this.audioTransport) {
      const words = this.packetEncoder.encodeStopVoice(
        voiceNum,
        this.msToFadeSamples(fadeMs),
      );
      this.audioTransport.enqueuePacketWords(words, 0);
      this.audioTransport.flush(tick);
    }
  }

  public getVoiceOcclusion(v: VoiceId | number): number {
    if (!this.sim || typeof this.sim.sim_voice_occlusion !== 'function') {
      return 0;
    }
    const occ = this.sim.sim_voice_occlusion((v as number) >>> 0);
    return Number.isFinite(occ) ? occ : 0;
  }

  public setReverbParams(params: AudioReverbParams): void {
    this.guardCall('setReverbParams');
    if (!this.audioTransport) return;
    const tick = this.sim ? this.sim.sim_tick_count() : 0;
    let enqueued = false;
    if (params.rt60Dc !== undefined) {
      this.audioTransport.enqueuePacketWords(
        this.packetEncoder.encodeSetParam({
          paramId: AUDIO_PARAM_REVERB_RT60_DC,
          value: params.rt60Dc,
        }),
        0,
      );
      enqueued = true;
    }
    if (params.rt60Hf !== undefined) {
      this.audioTransport.enqueuePacketWords(
        this.packetEncoder.encodeSetParam({
          paramId: AUDIO_PARAM_REVERB_RT60_HF,
          value: params.rt60Hf,
        }),
        0,
      );
      enqueued = true;
    }
    if (params.damping !== undefined) {
      this.audioTransport.enqueuePacketWords(
        this.packetEncoder.encodeSetParam({
          paramId: AUDIO_PARAM_REVERB_DAMPING,
          value: params.damping,
        }),
        0,
      );
      enqueued = true;
    }
    if (params.returnGain !== undefined) {
      this.audioTransport.enqueuePacketWords(
        this.packetEncoder.encodeSetParam({
          paramId: AUDIO_PARAM_REVERB_RETURN_GAIN,
          value: params.returnGain,
        }),
        0,
      );
      enqueued = true;
    }
    if (params.preDelayMs !== undefined) {
      this.audioTransport.enqueuePacketWords(
        this.packetEncoder.encodeSetParam({
          paramId: AUDIO_PARAM_REVERB_PRE_DELAY_MS,
          value: params.preDelayMs,
        }),
        0,
      );
      enqueued = true;
    }
    if (enqueued) {
      this.audioTransport.flush(tick);
    }
  }

  public setBusGain(bus: BusName | 'master', gain: number): void {
    this.guardCall('setBusGain');
    const busId = mapBusNameToId(bus);
    const tick = this.sim ? this.sim.sim_tick_count() : 0;
    if (this.audioTransport) {
      const words = this.packetEncoder.encodeSetBusGain(busId, gain);
      this.audioTransport.enqueuePacketWords(words, 0);
      this.audioTransport.flush(tick);
    }
  }

  public setBusLpf(bus: BusName, cutoffHz: number, smoothMs = 0): void {
    this.guardCall('setBusLpf');
    if (!this.audioTransport || !Number.isFinite(cutoffHz)) return;
    const busId = mapBusNameToId(bus);
    if (busId >= AudioBusId.Master) return;
    const clampedHz = Math.max(40, Math.min(24_000, cutoffHz));
    const tick = this.sim ? this.sim.sim_tick_count() : 0;
    const words = this.packetEncoder.encodeSetParam({
      paramId: AUDIO_PARAM_BUS_LPF_HZ_BASE + busId,
      value: clampedHz,
      smoothMs,
    });
    this.audioTransport.enqueuePacketWords(words, 0);
    this.audioTransport.flush(tick);
  }
}
