import { AudioBusId, GAME_NONE_ENTITY } from '@gerry-engine/abi';
import {
  AudioPacketScratchEncoder,
  BuiltinProceduralAssetId,
  type AudioCommandTransport,
} from '@gerry-engine/audio-host';
import type { SimWasmExports } from '@gerry-engine/runtime';
import type { GameCommandRingEncoder } from './commands';
import type { Audio, BusName, Play3DOptions, SoundId, VoiceId } from './types';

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
  private nextVoiceToken = 1;

  public readonly builtin = {
    rifleShot: BuiltinProceduralAssetId.RifleShot as unknown as SoundId,
    ricochet: BuiltinProceduralAssetId.RicochetImpact as unknown as SoundId,
    footstep: BuiltinProceduralAssetId.FootstepConcrete as unknown as SoundId,
    explosion: BuiltinProceduralAssetId.Explosion as unknown as SoundId,
    ping: BuiltinProceduralAssetId.CriticalPing as unknown as SoundId,
  };

  constructor(
    encoder: GameCommandRingEncoder,
    audioTransport: AudioCommandTransport | null,
  ) {
    this.encoder = encoder;
    this.audioTransport = audioTransport;
  }

  public bindSim(sim: SimWasmExports | null): void {
    this.sim = sim;
  }

  public bindTransport(audioTransport: AudioCommandTransport | null): void {
    this.audioTransport = audioTransport;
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
    const voiceId = this.allocVoiceId();
    const busId = mapBusNameToId(opts?.bus ?? 'combat');
    const gain = opts?.gain ?? 1.0;
    const pitch = opts?.pitch ?? 1.0;
    const looping = opts?.loop ?? false;
    const priority = opts?.priority ?? 3;
    const durationTicks = opts?.durationTicks ?? 120;
    const fadeMs = opts?.fadeMs ?? 0;
    const attachEntity = opts?.attach !== undefined ? (opts.attach as number) >>> 0 : GAME_NONE_ENTITY;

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
        fadeSamples: Math.round((opts?.fadeMs ?? 0) * 48),
      });
      this.audioTransport.enqueuePacketWords(words, 0);
      this.audioTransport.flush(tick);
    }
    return voiceId;
  }

  public stop(v: VoiceId, fadeMs = 15): void {
    const tick = this.sim ? this.sim.sim_tick_count() : 0;
    if (this.audioTransport) {
      const words = this.packetEncoder.encodeStopVoice(
        (v as number) >>> 0,
        Math.round(Math.max(0, fadeMs) * 48),
      );
      this.audioTransport.enqueuePacketWords(words, 0);
      this.audioTransport.flush(tick);
    }
  }

  public setBusGain(bus: BusName | 'master', gain: number): void {
    const busId = mapBusNameToId(bus);
    const tick = this.sim ? this.sim.sim_tick_count() : 0;
    if (this.audioTransport) {
      const words = this.packetEncoder.encodeSetBusGain(busId, gain);
      this.audioTransport.enqueuePacketWords(words, 0);
      this.audioTransport.flush(tick);
    }
  }
}
