export {
  ACOUSTIC_APERTURE_RADIUS_M,
  DEFAULT_THICKNESS_HALF_TAU_M,
  FLOOR_CLEARANCE_Y,
  createEmptyOcclusionResult,
  probe5RayCrossAperture,
} from './probe-5ray';
export { BoxOccluders, type BoxOccluder, rayIntersectAabb } from './box-occluders';
export {
  OcclusionManager,
  type OcclusionManagerOptions,
  type OcclusionTargetRecord,
} from './scheduler';
export type {
  AcousticModel,
  MutableOcclusionHit,
  OcclusionHit,
  OcclusionProbeOptions,
  OcclusionProbeResult,
  OcclusionProvider,
  OcclusionRaycastFn,
  QuatTuple,
  Vec3Tuple,
} from './types';
