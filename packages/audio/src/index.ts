export {
  type AudioDspProfile,
  type AudioTelemetrySnapshot,
  BuiltinProceduralAssetId,
} from '@gerry-engine/audio-host';
export { AudioBuses, type AudioBusName, type FadeCurve, resolveAudioBusId } from './buses';
export {
  type DopplerSettings,
  computeDopplerPitch,
  createDefaultDopplerSettings,
} from './doppler';
export { AudioListener } from './listener';
export {
  type MixSnapshotBusState,
  type MixSnapshotDefinition,
  MixSnapshotManager,
  type MixSnapshotReverbOverride,
} from './mix-snapshots';
export {
  AudioStream,
  type GabStreamSource,
  MAX_STREAM_SLOTS,
  type OpusPacketInput,
  type OpusStreamSource,
  STREAM_CROSSFADE_MS,
  STREAM_PING_PONG_HALF_BYTES,
  type StreamByteRangeReader,
  type StreamOptions,
  StreamSlotAllocator,
  type StreamSource,
  type StreamWorkerLike,
} from './streamer';
export {
  AssetIdAllocator,
  GAB_ENTRY_BYTES,
  GAB_HEADER_BYTES,
  GAB_MAGIC,
  GAB_VERSION,
  type GabEntryDescriptor,
  type LoadAudioOptions,
  type LoadableAudioSource,
  type ParsedGabBank,
  type SoundAsset,
  type SoundBank,
  audioBufferToInt16Interleaved,
  isGabBankBytes,
  parseGabBank,
} from './loader';
export {
  ACOUSTIC_APERTURE_RADIUS_M,
  type AcousticModel,
  type BoxOccluder,
  BoxOccluders,
  DEFAULT_THICKNESS_HALF_TAU_M,
  FLOOR_CLEARANCE_Y,
  type MutableOcclusionHit,
  type OcclusionHit,
  OcclusionManager,
  type OcclusionManagerOptions,
  type OcclusionProbeOptions,
  type OcclusionProbeResult,
  type OcclusionProvider,
  type OcclusionRaycastFn,
  type OcclusionTargetRecord,
  type QuatTuple,
  type Vec3Tuple,
  createEmptyOcclusionResult,
  probe5RayCrossAperture,
  rayIntersectAabb,
} from './occlusion/index';
export {
  DEFAULT_REVERB_CONFIG,
  type ReverbConfig,
  type ReverbZone,
  ReverbZoneManager,
} from './reverb-zones';
export {
  AudioVoice,
  type CreateSourceOptions,
  type PlayOptions,
  SpatialSource,
  VoiceIdAllocator,
  type VoiceEndReason,
} from './sources';
export {
  type CreateSpatialAudioOptions,
  type DistanceConfig,
  type DistanceModelType,
  type DuckingConfig,
  type IdRangeConfig,
  type OcclusionOptionConfig,
  SpatialAudio,
  type SpatialAudioProfileOption,
  createSpatialAudio,
  resolveSpatialProfile,
} from './spatial-audio';
export {
  AUDIO_STRINGS_EN,
  AUDIO_STRINGS_FR,
  type AudioLocale,
  type AudioStrings,
  getAudioStrings,
} from './strings';
export { type AudioUnlockHandle, attachAutoUnlock } from './unlock';
