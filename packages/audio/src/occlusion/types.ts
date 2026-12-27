export type Vec3Tuple = readonly [number, number, number];
export type QuatTuple = readonly [number, number, number, number];

export type AcousticModel = 'engine-v1' | 'engine-v2-thickness';

export interface OcclusionHit {
  readonly toi: number;
  readonly exitToi?: number;
  readonly absorption?: number;
  readonly enclosureWall?: boolean;
  readonly occluderId?: number;
}

export interface MutableOcclusionHit {
  toi: number;
  exitToi: number;
  absorption: number;
  enclosureWall: boolean;
  occluderId: number;
}

export type OcclusionRaycastFn = (
  originX: number,
  originY: number,
  originZ: number,
  dirX: number,
  dirY: number,
  dirZ: number,
  maxDist: number,
  outHit: MutableOcclusionHit,
) => boolean | OcclusionHit | null | undefined;

export interface OcclusionProbeResult {
  obstruction: number;
  occlusion: number;
  reverbSend: number;
  raysCast: number;
  centerHit: boolean;
  lateralHits: number;
  enclosureWallHits: number;
}

export interface OcclusionProbeOptions {
  apertureRadius?: number;
  floorClearanceY?: number;
  thicknessHalfTauM?: number;
  acousticModel?: AcousticModel;
}

export interface OcclusionProvider {
  probe(
    listenerX: number,
    listenerY: number,
    listenerZ: number,
    emitterX: number,
    emitterY: number,
    emitterZ: number,
    out: OcclusionProbeResult,
    acousticModel: AcousticModel,
  ): OcclusionProbeResult;
}
