import { BoxOccluders, type BoxOccluder } from './box-occluders';
import {
  ACOUSTIC_APERTURE_RADIUS_M,
  DEFAULT_THICKNESS_HALF_TAU_M,
  FLOOR_CLEARANCE_Y,
  createEmptyOcclusionResult,
  probe5RayCrossAperture,
} from './probe-5ray';
import type {
  AcousticModel,
  OcclusionProbeResult,
  OcclusionProvider,
  OcclusionRaycastFn,
} from './types';

export interface OcclusionManagerOptions {
  acousticModel?: AcousticModel;
  apertureRadius?: number;
  floorClearanceY?: number;
  thicknessHalfTauM?: number;
  maxRaysPerFrame?: number;
  boxes?: readonly BoxOccluder[];
  raycast?: OcclusionRaycastFn;
  provider?: OcclusionProvider;
}

export interface OcclusionTargetRecord {
  posX: number;
  posY: number;
  posZ: number;
  obstruction: number;
  occlusion: number;
  reverbSend: number;
  occlusionDirty: boolean;
  lastRaycastX: number;
  lastRaycastY: number;
  lastRaycastZ: number;
}

/**
 * Budgeted zero-allocation occlusion coordinator supporting `BoxOccluders`, custom `raycast`
 * callbacks, or custom `OcclusionProvider`s.
 */
export class OcclusionManager {
  public readonly boxes: BoxOccluders;
  public acousticModel: AcousticModel;
  public maxRaysPerFrame: number;
  public customRaycast: OcclusionRaycastFn | null;
  public customProvider: OcclusionProvider | null;
  public apertureRadius: number;
  public floorClearanceY: number;
  public thicknessHalfTauM: number;

  private readonly scratchResult: OcclusionProbeResult = createEmptyOcclusionResult();
  private cursor = 0;
  private lastListenerX = Number.NaN;
  private lastListenerY = Number.NaN;
  private lastListenerZ = Number.NaN;

  public constructor(options?: OcclusionManagerOptions) {
    this.acousticModel = options?.acousticModel ?? 'engine-v1';
    this.apertureRadius = options?.apertureRadius ?? ACOUSTIC_APERTURE_RADIUS_M;
    this.floorClearanceY = options?.floorClearanceY ?? FLOOR_CLEARANCE_Y;
    this.thicknessHalfTauM = options?.thicknessHalfTauM ?? DEFAULT_THICKNESS_HALF_TAU_M;
    this.maxRaysPerFrame = Math.max(5, options?.maxRaysPerFrame ?? 60);
    this.boxes = new BoxOccluders(options?.boxes);
    this.boxes.apertureRadius = this.apertureRadius;
    this.boxes.floorClearanceY = this.floorClearanceY;
    this.boxes.thicknessHalfTauM = this.thicknessHalfTauM;
    this.customRaycast = options?.raycast ?? null;
    this.customProvider = options?.provider ?? null;
  }

  public addBox(box: BoxOccluder): number {
    return this.boxes.addBox(box);
  }

  public removeBox(id: number): boolean {
    return this.boxes.removeBox(id);
  }

  public clearBoxes(): void {
    this.boxes.clear();
  }

  public setRaycast(raycast: OcclusionRaycastFn | null): void {
    this.customRaycast = raycast;
  }

  public setProvider(provider: OcclusionProvider | null): void {
    this.customProvider = provider;
  }

  public hasActiveGeometry(): boolean {
    return this.customProvider !== null || this.customRaycast !== null || this.boxes.count > 0;
  }

  public probeMeters(
    lx: number,
    ly: number,
    lz: number,
    ex: number,
    ey: number,
    ez: number,
    out: OcclusionProbeResult = this.scratchResult,
  ): OcclusionProbeResult {
    if (this.customProvider !== null) {
      return this.customProvider.probe(lx, ly, lz, ex, ey, ez, out, this.acousticModel);
    }
    if (this.customRaycast !== null) {
      return probe5RayCrossAperture(this.customRaycast, lx, ly, lz, ex, ey, ez, out, {
        apertureRadius: this.apertureRadius,
        floorClearanceY: this.floorClearanceY,
        thicknessHalfTauM: this.thicknessHalfTauM,
        acousticModel: this.acousticModel,
      });
    }
    if (this.boxes.count > 0) {
      this.boxes.apertureRadius = this.apertureRadius;
      this.boxes.floorClearanceY = this.floorClearanceY;
      this.boxes.thicknessHalfTauM = this.thicknessHalfTauM;
      return this.boxes.probe(lx, ly, lz, ex, ey, ez, out, this.acousticModel);
    }
    out.obstruction = 0;
    out.occlusion = 0;
    out.reverbSend = 0.38;
    out.raysCast = 0;
    out.centerHit = false;
    out.lateralHits = 0;
    out.enclosureWallHits = 0;
    return out;
  }

  /**
   * Evaluates at most `maxRaysPerFrame` rays across active targets per tick in round-robin
   * order after prioritizing moved targets/listener displacement. Returns number of updated targets.
   */
  public stepTargets(
    lxMeters: number,
    lyMeters: number,
    lzMeters: number,
    invWorldUnitsPerMeter: number,
    targets: readonly OcclusionTargetRecord[],
  ): number {
    if (!this.hasActiveGeometry() || targets.length === 0) {
      return 0;
    }

    const listenerMoved =
      !Number.isFinite(this.lastListenerX) ||
      Math.hypot(
        lxMeters - this.lastListenerX,
        lyMeters - this.lastListenerY,
        lzMeters - this.lastListenerZ,
      ) > 0.05;
    if (listenerMoved) {
      this.lastListenerX = lxMeters;
      this.lastListenerY = lyMeters;
      this.lastListenerZ = lzMeters;
    }

    let raysSpent = 0;
    let updated = 0;
    const len = targets.length;
    const startIdx = this.cursor % len;

    for (let step = 0; step < len; step++) {
      if (raysSpent >= this.maxRaysPerFrame) {
        this.cursor = (startIdx + step) % len;
        return updated;
      }
      const idx = (startIdx + step) % len;
      const t = targets[idx]!;
      const exM = t.posX * invWorldUnitsPerMeter;
      const eyM = t.posY * invWorldUnitsPerMeter;
      const ezM = t.posZ * invWorldUnitsPerMeter;

      const emitterMoved =
        t.occlusionDirty ||
        Math.hypot(
          exM - t.lastRaycastX,
          eyM - t.lastRaycastY,
          ezM - t.lastRaycastZ,
        ) > 0.05;

      if (listenerMoved || emitterMoved) {
        const res = this.probeMeters(lxMeters, lyMeters, lzMeters, exM, eyM, ezM, this.scratchResult);
        raysSpent += res.raysCast;
        t.obstruction = res.obstruction;
        t.occlusion = res.occlusion;
        t.reverbSend = res.reverbSend;
        t.lastRaycastX = exM;
        t.lastRaycastY = eyM;
        t.lastRaycastZ = ezM;
        t.occlusionDirty = false;
        updated++;
      }
    }

    this.cursor = (startIdx + len) % len;
    return updated;
  }
}
