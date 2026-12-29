import {
  type AudioCommandTransport,
  type AudioPacketScratchEncoder,
  AudioParamId,
} from '@gerry-engine/audio-host';
import type { Vec3Tuple } from './occlusion/types';

export interface ReverbConfig {
  rt60Dc: number;
  rt60Hf: number;
  damping: number;
  returnGain: number;
  preDelayMs: number;
}

export interface ReverbZone {
  id: string;
  shape: 'box' | 'sphere';
  center: Vec3Tuple;
  halfExtents?: Vec3Tuple;
  radius?: number;
  falloffMeters?: number;
  priority?: number;
  rt60Dc: number;
  rt60Hf: number;
  damping?: number;
  returnGain?: number;
  preDelayMs?: number;
}

export const DEFAULT_REVERB_CONFIG: ReverbConfig = {
  rt60Dc: 1.4,
  rt60Hf: 0.72,
  damping: 0.45,
  returnGain: 1.0,
  preDelayMs: 12.0,
};

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function zoneWeightAtMeters(zone: ReverbZone, lxM: number, lyM: number, lzM: number, invScale: number): number {
  const cx = zone.center[0] * invScale;
  const cy = zone.center[1] * invScale;
  const cz = zone.center[2] * invScale;
  const falloff = Math.max(0.05, zone.falloffMeters ?? 1.5);

  if (zone.shape === 'sphere') {
    const r = Math.max(0.01, (zone.radius ?? 5) * invScale);
    const dist = Math.hypot(lxM - cx, lyM - cy, lzM - cz);
    if (dist <= r) return 1;
    if (dist >= r + falloff) return 0;
    return clamp01(1 - (dist - r) / falloff);
  }

  const hx = Math.max(0.01, (zone.halfExtents?.[0] ?? 4) * invScale);
  const hy = Math.max(0.01, (zone.halfExtents?.[1] ?? 3) * invScale);
  const hz = Math.max(0.01, (zone.halfExtents?.[2] ?? 4) * invScale);
  const dx = Math.max(0, Math.abs(lxM - cx) - hx);
  const dy = Math.max(0, Math.abs(lyM - cy) - hy);
  const dz = Math.max(0, Math.abs(lzM - cz) - hz);
  const outsideDist = Math.hypot(dx, dy, dz);
  if (outsideDist <= 0) return 1;
  if (outsideDist >= falloff) return 0;
  return clamp01(1 - outsideDist / falloff);
}

export class ReverbZoneManager {
  private readonly zones: ReverbZone[] = [];
  private baseConfig: ReverbConfig = { ...DEFAULT_REVERB_CONFIG };
  private lastSent: ReverbConfig = { ...DEFAULT_REVERB_CONFIG };
  private lastEvaluated: ReverbConfig = { ...DEFAULT_REVERB_CONFIG };
  private activeZoneId: string | null = null;

  public constructor(
    private readonly encoder: AudioPacketScratchEncoder,
    private readonly transport: AudioCommandTransport,
  ) {}

  public add(zone: ReverbZone): void {
    const idx = this.zones.findIndex((z) => z.id === zone.id);
    if (idx >= 0) {
      this.zones[idx] = zone;
    } else {
      this.zones.push(zone);
    }
  }

  public remove(id: string): boolean {
    const idx = this.zones.findIndex((z) => z.id === id);
    if (idx < 0) return false;
    this.zones.splice(idx, 1);
    return true;
  }

  public clear(): void {
    this.zones.length = 0;
  }

  public get count(): number {
    return this.zones.length;
  }

  public get currentZoneId(): string | null {
    return this.activeZoneId;
  }

  public get currentConfig(): Readonly<ReverbConfig> {
    return this.lastEvaluated;
  }

  public setBaseReverb(config: Partial<ReverbConfig>, smoothMs = 80): void {
    this.baseConfig = { ...this.baseConfig, ...config };
    if (this.activeZoneId === null) {
      this.lastEvaluated.rt60Dc = this.baseConfig.rt60Dc;
      this.lastEvaluated.rt60Hf = this.baseConfig.rt60Hf;
      this.lastEvaluated.damping = this.baseConfig.damping;
      this.lastEvaluated.returnGain = this.baseConfig.returnGain;
      this.lastEvaluated.preDelayMs = this.baseConfig.preDelayMs;
    }
    this.pushConfig(this.baseConfig, smoothMs);
  }

  public step(lxM: number, lyM: number, lzM: number, invScale: number, skipSend = false): void {
    if (this.zones.length === 0) return;

    let bestZone: ReverbZone | null = null;
    let bestWeight = 0;
    let bestPri = -Infinity;

    for (let i = 0; i < this.zones.length; i++) {
      const z = this.zones[i]!;
      const w = zoneWeightAtMeters(z, lxM, lyM, lzM, invScale);
      if (w <= 0) continue;
      const pri = z.priority ?? 0;
      if (pri > bestPri || (pri === bestPri && w > bestWeight)) {
        bestPri = pri;
        bestWeight = w;
        bestZone = z;
      }
    }

    const base = this.baseConfig;
    let targetRt60Dc = base.rt60Dc;
    let targetRt60Hf = base.rt60Hf;
    let targetDamp = base.damping;
    let targetRet = base.returnGain;
    let targetPre = base.preDelayMs;

    if (bestZone !== null && bestWeight > 0) {
      this.activeZoneId = bestZone.id;
      const w = bestWeight;
      targetRt60Dc = base.rt60Dc + (bestZone.rt60Dc - base.rt60Dc) * w;
      targetRt60Hf = base.rt60Hf + (bestZone.rt60Hf - base.rt60Hf) * w;
      if (bestZone.damping !== undefined) {
        targetDamp = base.damping + (bestZone.damping - base.damping) * w;
      }
      if (bestZone.returnGain !== undefined) {
        targetRet = base.returnGain + (bestZone.returnGain - base.returnGain) * w;
      }
      if (bestZone.preDelayMs !== undefined) {
        targetPre = base.preDelayMs + (bestZone.preDelayMs - base.preDelayMs) * w;
      }
    } else {
      this.activeZoneId = null;
    }

    this.lastEvaluated.rt60Dc = targetRt60Dc;
    this.lastEvaluated.rt60Hf = targetRt60Hf;
    this.lastEvaluated.damping = targetDamp;
    this.lastEvaluated.returnGain = targetRet;
    this.lastEvaluated.preDelayMs = targetPre;

    if (!skipSend) {
      this.pushConfig(this.lastEvaluated, 100);
    }
  }

  public pushConfig(cfg: Readonly<ReverbConfig>, smoothMs: number): void {
    if (Math.abs(cfg.rt60Dc - this.lastSent.rt60Dc) > 1e-3) {
      this.lastSent.rt60Dc = cfg.rt60Dc;
      this.transport.enqueuePacketWords(
        this.encoder.encodeSetParam({
          paramId: AudioParamId.ReverbRt60Dc,
          value: cfg.rt60Dc,
          smoothMs,
        }),
      );
    }
    if (Math.abs(cfg.rt60Hf - this.lastSent.rt60Hf) > 1e-3) {
      this.lastSent.rt60Hf = cfg.rt60Hf;
      this.transport.enqueuePacketWords(
        this.encoder.encodeSetParam({
          paramId: AudioParamId.ReverbRt60Hf,
          value: cfg.rt60Hf,
          smoothMs,
        }),
      );
    }
    if (Math.abs(cfg.damping - this.lastSent.damping) > 1e-3) {
      this.lastSent.damping = cfg.damping;
      this.transport.enqueuePacketWords(
        this.encoder.encodeSetParam({
          paramId: AudioParamId.ReverbDamping,
          value: cfg.damping,
          smoothMs,
        }),
      );
    }
    if (Math.abs(cfg.returnGain - this.lastSent.returnGain) > 1e-3) {
      this.lastSent.returnGain = cfg.returnGain;
      this.transport.enqueuePacketWords(
        this.encoder.encodeSetParam({
          paramId: AudioParamId.ReverbReturnGain,
          value: cfg.returnGain,
          smoothMs,
        }),
      );
    }
    if (Math.abs(cfg.preDelayMs - this.lastSent.preDelayMs) > 0.1) {
      this.lastSent.preDelayMs = cfg.preDelayMs;
      this.transport.enqueuePacketWords(
        this.encoder.encodeSetParam({
          paramId: AudioParamId.ReverbPreDelayMs,
          value: cfg.preDelayMs,
          smoothMs,
        }),
      );
    }
  }
}
