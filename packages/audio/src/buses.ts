import {
  type AudioCommandTransport,
  type AudioPacketScratchEncoder,
  AudioBusId,
} from '@gerry-engine/audio-host';

export type AudioBusName = 'dialogue' | 'critical' | 'combat' | 'music' | 'ambience' | 'master';
export type FadeCurve = 'linear' | 'exponential';

const BUS_SLOT_COUNT = 6;

export function resolveAudioBusId(bus: AudioBusName | number): number {
  if (typeof bus === 'number') {
    return Math.max(0, Math.min(AudioBusId.Master, Math.trunc(bus)));
  }
  switch (bus) {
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
    case 'master':
      return AudioBusId.Master;
  }
}

export class AudioBuses {
  private readonly gains = new Float32Array(BUS_SLOT_COUNT).fill(1);
  private readonly dirty = new Uint8Array(BUS_SLOT_COUNT);
  private readonly fadeActive = new Uint8Array(BUS_SLOT_COUNT);
  private readonly fadeStartGain = new Float32Array(BUS_SLOT_COUNT);
  private readonly fadeTargetGain = new Float32Array(BUS_SLOT_COUNT);
  private readonly fadeElapsedMs = new Float32Array(BUS_SLOT_COUNT);
  private readonly fadeDurationMs = new Float32Array(BUS_SLOT_COUNT);
  private readonly fadeExp = new Uint8Array(BUS_SLOT_COUNT);

  private readonly lastSentEffectiveGains = new Float32Array(BUS_SLOT_COUNT).fill(1);
  private isMuted = false;
  private preMuteMasterGain = 1;
  private snapshotDbOffsets: Float32Array | null = null;

  public constructor(
    private readonly encoder: AudioPacketScratchEncoder,
    private readonly transport: AudioCommandTransport,
  ) {}

  public attachSnapshotDbOffsets(offsets: Float32Array | null): void {
    this.snapshotDbOffsets = offsets;
  }

  public getEffectiveGain(bus: AudioBusName | number): number {
    const id = resolveAudioBusId(bus);
    if (id === AudioBusId.Master && this.isMuted) {
      return 0;
    }
    return this.computeEffectiveGain(id, this.gains[id]!);
  }

  public applySnapshotEffectiveGain(busIndex: number, effectiveGain: number): boolean {
    if (busIndex < 0 || busIndex >= BUS_SLOT_COUNT) return false;
    if (Math.abs(effectiveGain - this.lastSentEffectiveGains[busIndex]!) > 1e-5) {
      this.lastSentEffectiveGains[busIndex] = effectiveGain;
      this.transport.enqueuePacketWords(this.encoder.encodeSetBusGain(busIndex, effectiveGain));
      return true;
    }
    return false;
  }

  private emitEffectiveGain(id: number, baseGain: number): void {
    const effective = this.computeEffectiveGain(id, baseGain);
    this.lastSentEffectiveGains[id] = effective;
    this.transport.enqueuePacketWords(this.encoder.encodeSetBusGain(id, effective));
  }

  private computeEffectiveGain(id: number, baseGain: number): number {
    const db = this.snapshotDbOffsets ? (this.snapshotDbOffsets[id] ?? 0) : 0;
    if (Math.abs(db) <= 1e-6) return baseGain;
    const scaled = baseGain * Math.pow(10, db / 20);
    return scaled < 0 ? 0 : scaled > 4 ? 4 : scaled;
  }

  public get muted(): boolean {
    return this.isMuted;
  }

  public getGain(bus: AudioBusName | number): number {
    const id = resolveAudioBusId(bus);
    if (id === AudioBusId.Master && this.isMuted) {
      return this.preMuteMasterGain;
    }
    return this.gains[id]!;
  }

  public setGain(bus: AudioBusName | number, gain: number): void {
    const id = resolveAudioBusId(bus);
    const clamped = Math.max(0, Math.min(4, Number.isFinite(gain) ? gain : 0));
    this.fadeActive[id] = 0;

    if (id === AudioBusId.Master && this.isMuted) {
      this.preMuteMasterGain = clamped;
      return;
    }

    if (id === AudioBusId.Master) {
      this.preMuteMasterGain = clamped;
    }
    if (Math.abs(this.gains[id]! - clamped) > 1e-6) {
      this.gains[id] = clamped;
      this.dirty[id] = 1;
      this.emitEffectiveGain(id, clamped);
      this.dirty[id] = 0;
    }
  }

  public fadeTo(
    bus: AudioBusName | number,
    targetGain: number,
    durationMs: number,
    curve: FadeCurve = 'exponential',
  ): void {
    const id = resolveAudioBusId(bus);
    const clamped = Math.max(0, Math.min(4, Number.isFinite(targetGain) ? targetGain : 0));
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      this.setGain(id, clamped);
      return;
    }
    const start = this.getGain(id);
    this.fadeActive[id] = 1;
    this.fadeStartGain[id] = start;
    this.fadeTargetGain[id] = clamped;
    this.fadeElapsedMs[id] = 0;
    this.fadeDurationMs[id] = durationMs;
    this.fadeExp[id] = curve === 'exponential' ? 1 : 0;
  }

  public mute(): void {
    if (this.isMuted) return;
    this.preMuteMasterGain = this.gains[AudioBusId.Master]!;
    this.isMuted = true;
    this.fadeActive[AudioBusId.Master] = 0;
    this.gains[AudioBusId.Master] = 0;
    this.lastSentEffectiveGains[AudioBusId.Master] = 0;
    const words = this.encoder.encodeSetBusGain(AudioBusId.Master, 0);
    this.transport.enqueuePacketWords(words);
  }

  public unmute(): void {
    if (!this.isMuted) return;
    this.isMuted = false;
    const restored = this.preMuteMasterGain;
    this.gains[AudioBusId.Master] = restored;
    this.emitEffectiveGain(AudioBusId.Master, restored);
  }

  public stepFades(dtSeconds: number): void {
    const dtMs = Math.max(0, dtSeconds * 1000);
    if (dtMs <= 0) return;

    for (let id = 0; id < BUS_SLOT_COUNT; id++) {
      if (this.fadeActive[id] === 0) continue;
      const dur = this.fadeDurationMs[id]!;
      const elapsed = Math.min(dur, this.fadeElapsedMs[id]! + dtMs);
      this.fadeElapsedMs[id] = elapsed;

      const u = dur > 0 ? elapsed / dur : 1;
      const start = this.fadeStartGain[id]!;
      const target = this.fadeTargetGain[id]!;
      let nextGain: number;
      if (this.fadeExp[id] === 1) {
        const sFloor = Math.max(1e-4, start);
        const tFloor = Math.max(1e-4, target);
        nextGain = u >= 1 ? target : sFloor * Math.pow(tFloor / sFloor, u);
      } else {
        nextGain = start + (target - start) * u;
      }
      if (u >= 1) {
        nextGain = target;
        this.fadeActive[id] = 0;
      }

      if (id === AudioBusId.Master && this.isMuted) {
        this.preMuteMasterGain = nextGain;
        continue;
      }
      if (id === AudioBusId.Master) {
        this.preMuteMasterGain = nextGain;
      }
      this.gains[id] = nextGain;
      this.emitEffectiveGain(id, nextGain);
    }
  }
}
