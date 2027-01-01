import { RENDER_FRAME_MAGIC, RENDER_MAX_INSTANCES } from '@gerry-engine/abi';

export const RENDERER_STAGE1_READY = {
  magic: RENDER_FRAME_MAGIC,
  maxInstances: RENDER_MAX_INSTANCES,
} as const;

export type {
  AnimFxMode,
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
  LookAaMode,
  LookBloomConfig,
  LookBloomMode,
  LookBloomPatch,
  LookColorInput,
  LookContactShadowsPatch,
  LookDevConfig,
  LookDevPatch,
  LookFogConfig,
  LookFogMode,
  LookFogPatch,
  LookGodraysPatch,
  LookGradeConfig,
  LookGradePatch,
  LookGtaoConfig,
  LookGtaoPatch,
  LookHemisphereConfig,
  LookHemispherePatch,
  LookIblConfig,
  LookIblPatch,
  LookLocalVolumetricPatch,
  LookPostConfig,
  LookPostPatch,
  LookPresetName,
  LookProbesPatch,
  LookSkyConfig,
  LookSkyPatch,
  LookSsaoPatch,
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
  type CohortMaterialSpec,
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
  ContactShadowsNode,
  DEFAULT_BLOOM_SMOOTH_WIDTH,
  DUAL_BLOOM_DESKTOP_MIPS,
  DUAL_BLOOM_MOBILE_MIPS,
  DepthAwareAoBlurNode,
  DualKawaseBloomNode,
  EnginePostPipeline,
  EngineSmaaNode,
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
  WebGlSsaoNode,
  applyDirectionalSkyBentFactor,
  applySsaoPostScenePassHdr,
  createBlueNoise64Texture,
  createContactShadows,
  createWebGlSsao,
  dualKawaseBloom,
  engineSmaa,
  replaceGtaoNoiseTexture,
  resizeBloomNodeSafely,
  setPassContextNode,
  upsampleAoDepthAware,
  type AaMode,
  type BloomMode,
  type ColorGradingParams,
  type GbufferIsolationCapability,
  type GtaoUniformParams,
  type LookUniformsSnapshot,
  type PostPipelineCapabilities,
  type PostPipelineConfig,
  type ToneMappingMode,
} from './post-pipeline.js';

export {
  DUAL_BLOOM_DEFAULT_SMOOTH_WIDTH,
  evaluateKaris13TapGroupAverage,
  type DualKawaseBloomOptions,
} from './tsl-dual-bloom.js';

export {
  SMAA_AREATEX_MAX_DISTANCE,
  SMAA_AREATEX_MAX_DISTANCE_DIAG,
  SMAA_MAX_SEARCH_STEPS,
  SMAA_THRESHOLD,
  createSmaaAreaTexture,
  createSmaaSearchTexture,
} from './tsl-smaa-worker.js';

export {
  WEBGL_SSAO_MAX_SCREEN_RADIUS,
  WEBGL_SSAO_SAMPLES,
} from './tsl-webgl-ssao.js';

export {
  CONTACT_SHADOW_DEFAULT_MAX_DISTANCE,
  CONTACT_SHADOW_DEFAULT_THICKNESS,
  CONTACT_SHADOW_FADE_END,
  CONTACT_SHADOW_FADE_START,
  CONTACT_SHADOW_STEPS,
  type ContactShadowsOptions,
} from './tsl-contact-shadows.js';

export {
  GODRAYS_DEFAULT_DENSITY,
  GODRAYS_DEFAULT_MAX_DISTANCE,
  GODRAYS_DEFAULT_MIE_G,
  GODRAYS_RADIAL_STEPS,
  GODRAYS_RAYMARCH_STEPS,
  GODRAYS_RESOLUTION_SCALE,
  MAX_VOLUMETRIC_LOCAL_LIGHTS,
  EngineGodraysNode,
  MacklinLocalVolumetricNode,
  applyGodraysAdditive,
  createEngineGodrays,
  createMacklinLocalVolumetricNode,
  evaluateHenyeyGreensteinPhase,
  evaluateHenyeyGreensteinPhaseTSL,
  evaluateMacklinLineIntegral,
  selectNearestVolumetricLightsCpu,
  type EngineGodraysOptions,
  type GodraysLocalLightInput,
  type GodraysMode,
  type MacklinLocalVolumetricOptions,
  type SunShadowEvaluator,
} from './tsl-godrays.js';

export {
  RCAS_MAX_NEGATIVE_LOBE,
  RCAS_MAX_SHARPEN,
  EngineRcasNode,
  applyRcasSharpenNode,
  createRcasPassNode,
  evaluateRcasContrastWeightCpu,
  type RcasSampleEvaluation,
} from './tsl-rcas.js';

export {
  SH9_C1,
  SH9_C2,
  SH9_C3,
  SH9_C4,
  SH9_C5,
  SH9_MAX_PROBES,
  SH9_Y00,
  SH9_Y1,
  SH9_Y2_XXYY,
  SH9_Y2_XY,
  SH9_Y2_ZZ,
  Sh9ProbeVolumeSet,
  createFoundryDefaultSh9Probes,
  evaluateSh9IrradianceCpu,
  packSh9SloanMatrices,
  projectDirectionalAndHemiToSh9,
  type FoundrySh9ProbeOptions,
  type Sh9Coeffs9Rgb,
  type Sh9ProbeSpec,
  type Sh9RgbLike,
  type Sh9RgbTuple,
  type Sh9SloanCoefficients,
  type Sh9Vec3Like,
} from './tsl-sh9-probes.js';

export {
  applyIgnLodCrossFadeNode,
  computeLodCrossFadeCoverage,
  createIgnLodCrossFadeMaskNode,
  createLodFadeBandUniform,
  evalIgnCpu,
  shouldKeepLodCrossFadePixelCpu,
  type IgnLodCrossFadeOptions,
  type LodCrossFadeMode,
} from './tsl-lod-fade.js';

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
  applyCurvatureWearAndCavity,
  applyGeometricSpecularAA,
  applyMicroDetailSurfaceGradient,
  applySurfaceDetailLayersToMaterial,
  applyWetDiffuseRoughnessNode,
  applyWorldMacroBreakup,
  createDissolveKeepMaskNode,
  isDesktopWebGpuHexAllowed,
  resolveEffectiveDiffuseRoughness,
  sampleHexTiledNormalTexture,
  sampleHexTiledPbrTriplet,
  sampleHexTiledTexture,
  valueNoise3D,
  valueNoise3DGrad,
  type AnimVariationAndFxOptions,
  type CurvatureWearAndCavityOptions,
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

export {
  VFX_MAX_SOFTNESS,
  VFX_PRESET_NAMES,
  VFX_PRESET_TABLE,
  createVfxPrng,
  emitVfxBurstParticles,
  packVfxBlendSoftFlip,
  packVfxRgba8,
  packVfxRotSpin,
  resolveVfxBurstDefaults,
  stepParticleCpuMath,
  unpackVfxRgba8,
  unpackVfxRotSpin,
  unpackVfxSoftness,
  type VfxBlendMode,
  type VfxBurstOptions,
  type VfxColorLike,
  type VfxCpuStepScratch,
  type VfxEmitterOptions,
  type VfxGpuParticleConfig,
  type VfxPresetName,
  type VfxResolvedBurstParams,
  type VfxSpawnWriteTarget,
  type VfxStats,
  type VfxSystemConfig,
  type VfxTrailOptions,
  type VfxVec3Like,
} from './vfx-types.js';

export {
  VFX_ATLAS_FRAME_COUNT,
  VFX_ATLAS_GRID_COLS,
  VFX_ATLAS_GRID_ROWS,
  VFX_ATLAS_SIZE,
  VFX_ATLAS_TILE_SIZE,
  computeFlipbookAtlasUv,
  createBillboardCutoutGeometry,
  createDummyDepthTexture,
  createSoftDepthOpacityNode,
  createVfxFlipbookAtlasTexture,
  flipbookUvNode,
  syncVfxSoftCameraUniforms,
} from './vfx-atlas.js';

export {
  VFX_GPU_DEFAULT_CAPACITY,
  VFX_GPU_DEFAULT_MAX_SPAWNS,
  VFX_GPU_MAX_CAPACITY,
  VfxParticlesGpu,
  type VfxGpuDebugBuffers,
  type VfxGpuDebugComputeNodes,
  type VfxParticlesGpuOptions,
} from './vfx-particles-gpu.js';

export {
  VFX_CPU_DEFAULT_CAPACITY,
  VfxParticlesCpu,
  type VfxCpuDebugGeometries,
  type VfxParticlesCpuOptions,
} from './vfx-particles-cpu.js';

export {
  VFX_RIBBON_DEFAULT_MAX_POINTS,
  VFX_RIBBON_DEFAULT_MAX_TRAILS,
  VfxRibbons,
  computeRibbonSideVector,
  type VfxRibbonsOptions,
} from './vfx-ribbons.js';

export { VfxSystem } from './vfx-system.js';
