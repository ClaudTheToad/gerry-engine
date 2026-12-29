import {
  AUDIO_BUS_COUNT,
  AUDIO_BUS_MASTER,
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  type AudioCommandTransport,
  type AudioPacketScratchEncoder,
  AudioParamId,
} from '@gerry-engine/audio-host';
import { type AudioBuses, type AudioBusName, resolveAudioBusId } from './buses';
import { DEFAULT_REVERB_CONFIG, type ReverbConfig, type ReverbZoneManager } from './reverb-zones';

const BUS_SLOT_COUNT = AUDIO_BUS_MASTER + 1; // 0..=4 + Master (5)
const OPEN_LPF_HZ = 20_000;
const MIN_LPF_HZ = 40;
const OPEN_LPF_LOG2 = Math.log2(OPEN_LPF_HZ);

export interface MixSnapshotBusState {
  /** Additive gain offset in dB (e.g. `-12` reduces by 12 dB). */
  readonly gainDb?: number;
  /** Per-bus LPF cutoff in Hz (`< 20_000` engages Cytomic LPF; `>= 20_000` bypasses). */
  readonly lpfHz?: number;
}

export interface MixSnapshotReverbOverride {
  readonly rt60Dc?: number;
  readonly rt60Hf?: number;
  readonly damping?: number;
  readonly returnGain?: number;
  readonly preDelayMs?: number;
}

export interface MixSnapshotDefinition {
  readonly buses?: Partial<Record<AudioBusName, MixSnapshotBusState>>;
  readonly reverb?: MixSnapshotReverbOverride;
  readonly priority?: number;
}

interface ActiveSnapshotEntry {
  readonly name: string;
  readonly pushOrder: number;
  priority: number;
  weight: number;
  startWeight: number;
  targetWeight: number;
  fadeElapsedMs: number;
  fadeDurationMs: number;
  removingOnZero: boolean;

  readonly busGainDb: Float32Array;
  readonly busLpfLog2: Float32Array;
  readonly hasBusLpf: Uint8Array;

  hasReverb: boolean;
  rt60Dc: number;
  hasRt60Dc: boolean;
  rt60Hf: number;
  hasRt60Hf: boolean;
  damping: number;
  hasDamping: boolean;
  returnGain: number;
  hasReturnGain: boolean;
  preDelayMs: number;
  hasPreDelayMs: boolean;
}

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * State-based dynamic mix snapshot stack (`MixSnapshotManager`).
 *
 * - Smoothly fades stacked snapshots (`push` / `pop` / `step(dt)`).
 * - Accumulates additive bus dB offsets (`0..=5`) onto `AudioBuses` via `SetBusGain`.
 * - Interpolates per-bus LPF cutoffs (`0..=4`) in perceptual log2-Hz space over
 *   `AUDIO_PARAM_BUS_LPF_HZ_BASE + bus` (`16..=20`), bypassing cleanly at `>= 20_000 Hz`.
 * - Blends FDN reverb targets over `ReverbZoneManager` / base reverb via `SetParam`.
 */
export class MixSnapshotManager {
  public readonly busDbOffsets = new Float32Array(BUS_SLOT_COUNT);
  private readonly busLpfHz = new Float32Array(AUDIO_BUS_COUNT).fill(OPEN_LPF_HZ);
  private readonly lastSentBusLpfHz = new Float32Array(AUDIO_BUS_COUNT).fill(OPEN_LPF_HZ);
  private readonly lastSentFallbackGains = new Float32Array(BUS_SLOT_COUNT).fill(1);
  private readonly lastSentFallbackReverb: ReverbConfig = { ...DEFAULT_REVERB_CONFIG };
  private readonly reverbTargetScratch: ReverbConfig = { ...DEFAULT_REVERB_CONFIG };

  private readonly entries: ActiveSnapshotEntry[] = [];
  private readonly sortedScratch: ActiveSnapshotEntry[] = [];
  private nextPushOrder = 1;
  private dirty = false;

  public constructor(
    private readonly encoder: AudioPacketScratchEncoder,
    private readonly transport: AudioCommandTransport,
    private readonly buses?: AudioBuses,
    private readonly reverbZones?: ReverbZoneManager,
  ) {}

  public get count(): number {
    return this.entries.length;
  }

  public has(name: string): boolean {
    return this.entries.some((e) => e.name === name);
  }

  public getWeight(name: string): number {
    const entry = this.entries.find((e) => e.name === name);
    return entry ? entry.weight : 0;
  }

  public getBusDbOffset(bus: AudioBusName | number): number {
    const id = resolveAudioBusId(bus);
    return this.busDbOffsets[id] ?? 0;
  }

  public getBusLpfHz(bus: AudioBusName | number): number {
    const id = resolveAudioBusId(bus);
    if (id >= AUDIO_BUS_COUNT) return OPEN_LPF_HZ;
    return this.busLpfHz[id] ?? OPEN_LPF_HZ;
  }

  public hasActiveReverbOverride(): boolean {
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.hasReverb && (e.weight > 1e-5 || e.targetWeight > 1e-5)) {
        return true;
      }
    }
    return false;
  }

  private applyDefinition(entry: ActiveSnapshotEntry, def: MixSnapshotDefinition): void {
    entry.priority = def.priority ?? 0;
    entry.busGainDb.fill(0);
    entry.busLpfLog2.fill(OPEN_LPF_LOG2);
    entry.hasBusLpf.fill(0);

    if (def.buses) {
      const names = Object.keys(def.buses) as AudioBusName[];
      for (let i = 0; i < names.length; i++) {
        const key = names[i]!;
        const cfg = def.buses[key];
        if (!cfg) continue;
        const id = resolveAudioBusId(key);
        if (cfg.gainDb !== undefined && Number.isFinite(cfg.gainDb)) {
          entry.busGainDb[id] = clamp(cfg.gainDb, -96, 24);
        }
        if (id < AUDIO_BUS_COUNT && cfg.lpfHz !== undefined && Number.isFinite(cfg.lpfHz)) {
          const clampedHz = clamp(cfg.lpfHz, MIN_LPF_HZ, OPEN_LPF_HZ);
          entry.busLpfLog2[id] = Math.log2(clampedHz);
          entry.hasBusLpf[id] = 1;
        }
      }
    }

    const rev = def.reverb;
    entry.hasReverb = Boolean(
      rev &&
        (rev.rt60Dc !== undefined ||
          rev.rt60Hf !== undefined ||
          rev.damping !== undefined ||
          rev.returnGain !== undefined ||
          rev.preDelayMs !== undefined),
    );
    entry.hasRt60Dc = rev?.rt60Dc !== undefined && Number.isFinite(rev.rt60Dc);
    entry.rt60Dc = rev?.rt60Dc ?? DEFAULT_REVERB_CONFIG.rt60Dc;
    entry.hasRt60Hf = rev?.rt60Hf !== undefined && Number.isFinite(rev.rt60Hf);
    entry.rt60Hf = rev?.rt60Hf ?? DEFAULT_REVERB_CONFIG.rt60Hf;
    entry.hasDamping = rev?.damping !== undefined && Number.isFinite(rev.damping);
    entry.damping = rev?.damping ?? DEFAULT_REVERB_CONFIG.damping;
    entry.hasReturnGain = rev?.returnGain !== undefined && Number.isFinite(rev.returnGain);
    entry.returnGain = rev?.returnGain ?? DEFAULT_REVERB_CONFIG.returnGain;
    entry.hasPreDelayMs = rev?.preDelayMs !== undefined && Number.isFinite(rev.preDelayMs);
    entry.preDelayMs = rev?.preDelayMs ?? DEFAULT_REVERB_CONFIG.preDelayMs;
  }

  public push(name: string, def: MixSnapshotDefinition, fadeMs = 0): void {
    let entry = this.entries.find((e) => e.name === name);
    if (!entry) {
      entry = {
        name,
        pushOrder: this.nextPushOrder++,
        priority: def.priority ?? 0,
        weight: 0,
        startWeight: 0,
        targetWeight: 1,
        fadeElapsedMs: 0,
        fadeDurationMs: 0,
        removingOnZero: false,
        busGainDb: new Float32Array(BUS_SLOT_COUNT),
        busLpfLog2: new Float32Array(AUDIO_BUS_COUNT).fill(OPEN_LPF_LOG2),
        hasBusLpf: new Uint8Array(AUDIO_BUS_COUNT),
        hasReverb: false,
        rt60Dc: DEFAULT_REVERB_CONFIG.rt60Dc,
        hasRt60Dc: false,
        rt60Hf: DEFAULT_REVERB_CONFIG.rt60Hf,
        hasRt60Hf: false,
        damping: DEFAULT_REVERB_CONFIG.damping,
        hasDamping: false,
        returnGain: DEFAULT_REVERB_CONFIG.returnGain,
        hasReturnGain: false,
        preDelayMs: DEFAULT_REVERB_CONFIG.preDelayMs,
        hasPreDelayMs: false,
      };
      this.entries.push(entry);
    }

    this.applyDefinition(entry, def);
    entry.removingOnZero = false;
    entry.targetWeight = 1;
    entry.startWeight = entry.weight;
    entry.fadeElapsedMs = 0;

    if (!Number.isFinite(fadeMs) || fadeMs <= 0) {
      entry.fadeDurationMs = 0;
      entry.weight = 1;
      this.dirty = true;
      this.evaluateAndEmit(0);
    } else {
      entry.fadeDurationMs = fadeMs;
      this.dirty = true;
    }
  }

  public pop(name: string, fadeMs = 0): boolean {
    const idx = this.entries.findIndex((e) => e.name === name);
    if (idx < 0) return false;
    const entry = this.entries[idx]!;
    entry.removingOnZero = true;
    entry.targetWeight = 0;
    entry.startWeight = entry.weight;
    entry.fadeElapsedMs = 0;

    if (!Number.isFinite(fadeMs) || fadeMs <= 0) {
      entry.fadeDurationMs = 0;
      entry.weight = 0;
      this.entries.splice(idx, 1);
      this.dirty = true;
      this.evaluateAndEmit(0);
    } else {
      entry.fadeDurationMs = fadeMs;
      this.dirty = true;
    }
    return true;
  }

  public clear(fadeMs = 0): void {
    if (this.entries.length === 0) return;
    if (!Number.isFinite(fadeMs) || fadeMs <= 0) {
      this.entries.length = 0;
      this.dirty = true;
      this.evaluateAndEmit(0);
      return;
    }
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      e.removingOnZero = true;
      e.targetWeight = 0;
      e.startWeight = e.weight;
      e.fadeElapsedMs = 0;
      e.fadeDurationMs = fadeMs;
    }
    this.dirty = true;
  }

  public step(dtSeconds: number): void {
    const dtMs = Math.max(0, Number.isFinite(dtSeconds) ? dtSeconds * 1000 : 0);
    let anyMoving = this.dirty;

    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (Math.abs(e.weight - e.targetWeight) > 1e-6) {
        if (e.fadeDurationMs <= 0) {
          e.weight = e.targetWeight;
        } else {
          e.fadeElapsedMs = Math.min(e.fadeDurationMs, e.fadeElapsedMs + dtMs);
          const u = e.fadeElapsedMs / e.fadeDurationMs;
          e.weight = u >= 1 ? e.targetWeight : e.startWeight + (e.targetWeight - e.startWeight) * u;
        }
        anyMoving = true;
      }
      if (e.removingOnZero && e.weight <= 1e-6) {
        this.entries.splice(i, 1);
        anyMoving = true;
      }
    }

    if (anyMoving || this.hasActiveReverbOverride()) {
      this.evaluateAndEmit(dtMs);
      this.dirty = false;
    }
  }

  private evaluateAndEmit(dtMs: number): void {
    this.busDbOffsets.fill(0);
    const entries = this.entries;

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const w = e.weight;
      if (w <= 1e-6) continue;
      for (let b = 0; b < BUS_SLOT_COUNT; b++) {
        this.busDbOffsets[b]! += w * e.busGainDb[b]!;
      }
    }

    // 1. Emit composite SetBusGain commands whenever base*snapshot gain changes
    const isMuted = this.buses?.muted ?? false;
    for (let b = 0; b < BUS_SLOT_COUNT; b++) {
      const base = this.buses ? this.buses.getGain(b) : 1.0;
      const offsetDb = this.busDbOffsets[b]!;
      const effective =
        b === AUDIO_BUS_MASTER && isMuted ? 0 : clamp(base * dbToLinear(offsetDb), 0, 1);
      if (this.buses) {
        this.buses.applySnapshotEffectiveGain(b, effective);
      } else if (Math.abs(effective - this.lastSentFallbackGains[b]!) > 1e-5) {
        this.lastSentFallbackGains[b] = effective;
        this.transport.enqueuePacketWords(this.encoder.encodeSetBusGain(b, effective));
      }
    }

    // 2. Emit per-bus LPF cutoffs (16..=20) interpolated in log2-Hz space
    const lpfSmoothMs = dtMs > 0 ? Math.min(30, dtMs) : 0;
    for (let b = 0; b < AUDIO_BUS_COUNT; b++) {
      let minLog2 = OPEN_LPF_LOG2;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.hasBusLpf[b] === 1 && e.weight > 1e-6) {
          const targetLog2 = OPEN_LPF_LOG2 + e.weight * (e.busLpfLog2[b]! - OPEN_LPF_LOG2);
          if (targetLog2 < minLog2) {
            minLog2 = targetLog2;
          }
        }
      }
      const targetHz = minLog2 >= OPEN_LPF_LOG2 - 1e-4 ? OPEN_LPF_HZ : Math.pow(2, minLog2);
      this.busLpfHz[b] = targetHz;
      if (Math.abs(targetHz - this.lastSentBusLpfHz[b]!) > 0.5) {
        this.lastSentBusLpfHz[b] = targetHz;
        this.transport.enqueuePacketWords(
          this.encoder.encodeSetParam({
            paramId: AUDIO_PARAM_BUS_LPF_HZ_BASE + b,
            value: targetHz,
            smoothMs: targetHz >= OPEN_LPF_HZ ? 0 : lpfSmoothMs,
          }),
        );
      }
    }

    // 3. Blend FDN reverb targets over base/zone reverb configuration
    const baseRev = this.reverbZones ? this.reverbZones.currentConfig : DEFAULT_REVERB_CONFIG;
    let rt60Dc = baseRev.rt60Dc;
    let rt60Hf = baseRev.rt60Hf;
    let damping = baseRev.damping;
    let returnGain = baseRev.returnGain;
    let preDelayMs = baseRev.preDelayMs;

    if (entries.length > 0) {
      const sorted = this.sortedScratch;
      sorted.length = 0;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.hasReverb && e.weight > 1e-6) {
          sorted.push(e);
        }
      }
      if (sorted.length > 1) {
        sorted.sort((a, b) =>
          a.priority !== b.priority ? a.priority - b.priority : a.pushOrder - b.pushOrder,
        );
      }
      for (let i = 0; i < sorted.length; i++) {
        const e = sorted[i]!;
        const w = e.weight;
        if (e.hasRt60Dc) rt60Dc += w * (e.rt60Dc - rt60Dc);
        if (e.hasRt60Hf) rt60Hf += w * (e.rt60Hf - rt60Hf);
        if (e.hasDamping) damping += w * (e.damping - damping);
        if (e.hasReturnGain) returnGain += w * (e.returnGain - returnGain);
        if (e.hasPreDelayMs) preDelayMs += w * (e.preDelayMs - preDelayMs);
      }
    }

    const revSmoothMs = dtMs > 0 ? Math.min(40, dtMs) : 0;
    if (this.reverbZones) {
      const t = this.reverbTargetScratch;
      t.rt60Dc = rt60Dc;
      t.rt60Hf = rt60Hf;
      t.damping = damping;
      t.returnGain = returnGain;
      t.preDelayMs = preDelayMs;
      this.reverbZones.pushConfig(t, revSmoothMs);
    } else {
      if (Math.abs(rt60Dc - this.lastSentFallbackReverb.rt60Dc) > 1e-3) {
        this.lastSentFallbackReverb.rt60Dc = rt60Dc;
        this.transport.enqueuePacketWords(
          this.encoder.encodeSetParam({
            paramId: AudioParamId.ReverbRt60Dc,
            value: rt60Dc,
            smoothMs: revSmoothMs,
          }),
        );
      }
      if (Math.abs(rt60Hf - this.lastSentFallbackReverb.rt60Hf) > 1e-3) {
        this.lastSentFallbackReverb.rt60Hf = rt60Hf;
        this.transport.enqueuePacketWords(
          this.encoder.encodeSetParam({
            paramId: AudioParamId.ReverbRt60Hf,
            value: rt60Hf,
            smoothMs: revSmoothMs,
          }),
        );
      }
      if (Math.abs(damping - this.lastSentFallbackReverb.damping) > 1e-3) {
        this.lastSentFallbackReverb.damping = damping;
        this.transport.enqueuePacketWords(
          this.encoder.encodeSetParam({
            paramId: AudioParamId.ReverbDamping,
            value: damping,
            smoothMs: revSmoothMs,
          }),
        );
      }
      if (Math.abs(returnGain - this.lastSentFallbackReverb.returnGain) > 1e-3) {
        this.lastSentFallbackReverb.returnGain = returnGain;
        this.transport.enqueuePacketWords(
          this.encoder.encodeSetParam({
            paramId: AudioParamId.ReverbReturnGain,
            value: returnGain,
            smoothMs: revSmoothMs,
          }),
        );
      }
      if (Math.abs(preDelayMs - this.lastSentFallbackReverb.preDelayMs) > 0.1) {
        this.lastSentFallbackReverb.preDelayMs = preDelayMs;
        this.transport.enqueuePacketWords(
          this.encoder.encodeSetParam({
            paramId: AudioParamId.ReverbPreDelayMs,
            value: preDelayMs,
            smoothMs: revSmoothMs,
          }),
        );
      }
    }
  }
}
