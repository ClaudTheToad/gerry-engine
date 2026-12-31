import { RENDER_FRAME_MAGIC, RENDER_MAX_INSTANCES } from '@gerry-engine/abi';

export const RENDERER_STAGE1_READY = {
  magic: RENDER_FRAME_MAGIC,
  maxInstances: RENDER_MAX_INSTANCES,
} as const;

export type {
  AntiTilingMode,
  BucketDrawCommand,
  CohortLodSelectionConfig,
  EngineRenderDiagnostics,
  EngineRendererOptions,
  HudTelemetrySnapshot,
  IndirectCullStats,
  PbrMaterialSpec,
  ProceduralMaterialPresetName,
  ProjectWorldAabbResult,
  QualityPreset,
  RenderBackendKind,
  RendererOverlaysVisibility,
  ShadowAtlasRect,
  ShadowAtlasResolution,
  StaticBlockKind,
  StaticBlockSpec,
  WasmRenderSyncResult,
} from './types.js';

export type {
  LookBloomConfig,
  LookBloomPatch,
  LookColorInput,
  LookDevConfig,
  LookDevPatch,
  LookFogConfig,
  LookFogMode,
  LookFogPatch,
  LookGradeConfig,
  LookGradePatch,
  LookGtaoConfig,
  LookGtaoPatch,
  LookHemisphereConfig,
  LookHemispherePatch,
  LookIblConfig,
  LookIblPatch,
  LookPostConfig,
  LookPostPatch,
  LookPresetName,
  LookSkyConfig,
  LookSkyPatch,
  LookSunConfig,
  LookSunPatch,
  LookToneMapping,
  LookVec3,
} from './look.js';

export {
  ANIM_INSTANCES_PER_WEBGL2_ROW,
  INSTANCES_PER_WEBGL2_ROW,
  RENDER_ANIM_WEBGL2_TEX_HEIGHT,
  WasmRenderArenaSync,
  type DualTierAnimGpuTargets,
  type DualTierGpuTargets,
  type RenderHeroSample,
  type WasmAnimSyncResult,
} from './wasm-arena-sync.js';

export {
  CohortIndirectCuller,
  INDIRECT_DEFAULT_MAX_SLOTS,
  INDIRECT_DRAW_WORDS_PER_SLOT,
  createCohortNodeMaterial,
  createCohortShell,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  cullBucketInstancesCpu,
  extractFrustumPlanes6,
  packCohortKey,
  quatRotateCpu,
  quatRotateTSL,
  sphereIntersectsFrustum6Cpu,
  trsTransformCpu,
  type CohortIndirectBinding,
  type CohortShellHandle,
  type DualTierAnimStorageResources,
  type DualTierStorageResources,
} from './tsl-cohort-material.js';

export {
  VAT_ASSET_FORMAT,
  VAT_DEFAULT_TEX_WIDTH,
  VAT_MAX_CLIPS,
  VAT_MAX_PHASE_F32,
  buildVatClipTableArray,
  computeVatClipTableHash,
  configureVatDataTexture,
  createVatAssetFromArrays,
  decodeAnimClipPhase,
  decodeOctNormalUNorm,
  encodeAnimClipPhase,
  encodeOctNormalUNorm8,
  loadVatKtx2DataTexture,
  parseVatMetadata,
  vatSampleCpu,
  type VatAssetMetadata,
  type VatAssetTextures,
  type VatCanonicalMeshMeta,
  type VatCanonicalTextureMeta,
  type VatClipMeta,
} from './vat-asset.js';

export {
  createVatBindingFromAsset,
  createVatSampleNodes,
  decodeOctNormalUNorm8TSL,
  validateIndexedVatGeometry,
  type VatBindingOptions,
  type VatMaterialBinding,
  type VatSampleNodes,
} from './tsl-vat.js';

export {
  HeroSkinningManager,
  type HeroArchetypeDescriptor,
} from './hero-skinning.js';

export {
  NavDebugOverlay,
  type NavDebugLayerOptions,
  type NavInfoSnapshot,
} from './nav-debug.js';

export {
  DEBUG_DRAW_MAX_VERTICES,
  DebugDrawOverlay,
  type DebugDrawSyncStats,
} from './debug-draw.js';

export {
  createLowPolyBulletPreset,
  type LowPolyBulletPreset,
} from './procedural-pbr-assets.js';

export {
  PROCEDURAL_MATERIAL_PRESETS,
  PROCEDURAL_MATERIAL_PRESET_NAMES,
  ProceduralPbrAssetCatalog,
  acquireProceduralMaterialPreset,
  createFallbackMipTailTexture,
  createProceduralEnvironmentTexture,
  createProceduralMaterialPreset,
  createProceduralPbrTextureSet,
  getProceduralMaterialPresetPoolRefCount,
  releaseProceduralMaterialPreset,
  type ProceduralMaterialPresetConfig,
  type ProceduralPbrTextureSet,
} from './procedural-pbr-assets.js';

export {
  CollisionDebugOverlay,
  StaticArchitectureBuilder,
  createDefaultStressArenaSpecs,
  createDynamicDoorCohortPreset,
} from './static-architecture.js';

export {
  STATIC_WORLD_MAX_DRAWS_PER_CHUNK,
  STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS,
  StaticWorldChunkBuilder,
  buildStandardUvPbrNodeMaterial,
  extractCookedLodGeometries,
  type ChunkMaterialOverrideSpec,
  type CookedMeshLodDescriptor,
  type StandardUvPbrMaterialOptions,
  type StaticWorldChunkHandle,
  type StaticWorldChunkOptions,
} from './static-world.js';

export {
  CLUSTER_DECAL_BUFFER_BYTES,
  CLUSTER_DECAL_VEC4_STRIDE,
  CLUSTER_EMPTY_ZBIN_WORD,
  CLUSTER_LIGHT_BUFFER_BYTES,
  CLUSTER_LIGHT_VEC4_STRIDE,
  CLUSTER_MAX_DECALS,
  CLUSTER_MAX_LIGHTS,
  CLUSTER_MAX_SHADOWED_LIGHTS,
  CLUSTER_MAX_TILES,
  CLUSTER_PRESET_LIMITS,
  CLUSTER_SHADOW_MATRIX_BUFFER_BYTES,
  CLUSTER_SHADOW_MATRIX_VEC4_STRIDE,
  CLUSTER_SHADOW_RECT_BUFFER_BYTES,
  CLUSTER_TILE_BITMASK_BUFFER_BYTES,
  CLUSTER_TILE_VEC4_STRIDE,
  CLUSTER_TOTAL_BUFFER_BYTES,
  CLUSTER_WORDS_PER_TILE,
  CLUSTER_ZBIN_BUFFER_BYTES,
  CLUSTER_ZBIN_UBO_VEC4_COUNT,
  CLUSTER_Z_BINS,
  CLUSTER_Z_MAX,
  CLUSTER_Z_NEAR,
  ClusteredLightMarker,
  ClusteredLightingSystem,
  SHADOW_ATLAS_SIZE,
  allocateShadowAtlasRects,
  binSpheresToTilesCpu,
  clusterBinRangeZ,
  computeClusterTileGrid,
  computeZBinRanges,
  packParams888ToF32,
  packRgba6ToF32,
  packUint12PairToF32,
  packZBinRange,
  sphereIntersectsTileFrustum,
  unpackZBinRange,
  zToClusterBin,
  type ClusterSortableBounds,
  type ClusterTileGrid,
  type DecalAtlasConfig,
  type DynamicLightDesc,
  type DynamicLightType,
  type ProjectedDecalDesc,
  type ShadowAtlasAllocRequest,
} from './clustered-lighting.js';

export {
  AssetStreamer,
  BASIS_TRANSCODER_WASM_URL,
  BASIS_TRANSCODER_WORKER_URL,
  CspSafeKTX2Loader,
  computeSolidAnglePriority,
  estimateTextureVramBytes,
  inferCompressedBlockKind,
  rebindEvictedTextureInObject,
  registerCspSafeGlbImagePlugin,
  type GpuCompressedBlockKind,
  type StreamRequestOptions,
  type StreamedTextureRecord,
} from './asset-streamer.js';

export {
  BLUE_NOISE_LUT_BYTES,
  BLUE_NOISE_LUT_SIZE,
  DEFAULT_BLOOM_SMOOTH_WIDTH,
  EnginePostPipeline,
  createBlueNoise64Texture,
  replaceGtaoNoiseTexture,
  resizeBloomNodeSafely,
  setPassContextNode,
  type ColorGradingParams,
  type GbufferIsolationCapability,
  type GtaoUniformParams,
  type LookUniformsSnapshot,
  type PostPipelineCapabilities,
  type PostPipelineConfig,
  type ToneMappingMode,
} from './post-pipeline.js';

export {
  SKY_ELEVATION_MAX_DEG,
  SKY_ELEVATION_MIN_DEG,
  SkyAtmosphereController,
  clampSunElevationDeg,
  computeSunDirection,
  createBranchlessAtmosphereFog,
  type AtmosphereFogMode,
  type AtmosphereFogModeIndex,
  type BranchlessAtmosphereFogHandle,
  type BranchlessAtmosphereFogParams,
  type BranchlessAtmosphereFogUniforms,
  type SkyAtmosphereConfig,
} from './tsl-atmosphere.js';

export {
  applyAnimVariationAndFxToMaterial,
  applyGeometricSpecularAA,
  isDesktopWebGpuHexAllowed,
  sampleHexTiledNormalTexture,
  sampleHexTiledPbrTriplet,
  sampleHexTiledTexture,
  type AnimVariationAndFxOptions,
  type HexTiledPbrTripletMaps,
  type HexTiledPbrTripletOptions,
  type HexTiledPbrTripletResult,
  type HexTilingSampleOptions,
} from './tsl-surface-quality.js';

export {
  createLut3DTextureFromCubeBytes,
  createLut3DTextureFromCubeText,
  createLut3DTextureFromParsedCubeLut,
  parseCubeLutBytes,
  parseCubeLutText,
  type ParsedCubeLut,
} from './lut-cube-loader.js';

export {
  HUD_TEX_HEIGHT,
  HUD_TEX_WIDTH,
  ZeroGcTelemetryHud,
  writeFixed2Ascii,
  writeUintAscii,
} from './telemetry-hud.js';

export {
  KTX2_IDENTIFIER,
  Ktx2Supercompression,
  cookMeshWithMeshopt,
  decodeCookedMeshopt,
  decodeOctahedralNormalSnorm16,
  encodeOctahedralNormalSnorm16,
  generateMeshLodChain,
  parseKtx2Header,
  type CookedMeshLodLevel,
  type CookedMeshoptPayload,
  type Ktx2HeaderSummary,
} from './asset-cooker-core.js';

export {
  EngineRenderer,
  type CameraProjectionMode,
  type CameraProjectionOptions,
  type EngineSceneGraphNodeSummary,
  type EngineSceneGraphSummary,
} from './engine-renderer.js';

export type {
  GbufferIsolationSubMode,
  VisualDebugMode,
  VisualDebugOptions,
  VisualProofCapabilityResult,
  VisualProofColliderEntityInput,
  VisualProofColliderStaticInput,
  VisualProofLodSampleInput,
  VisualProofSpatialOracleFinding,
  VisualProofAudioSphereInput,
} from './visual-proof-debug.js';
