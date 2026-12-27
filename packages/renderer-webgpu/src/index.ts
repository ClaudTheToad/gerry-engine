import { RENDER_FRAME_MAGIC, RENDER_MAX_INSTANCES } from '@gerry-engine/abi';

export const RENDERER_STAGE1_READY = {
  magic: RENDER_FRAME_MAGIC,
  maxInstances: RENDER_MAX_INSTANCES,
} as const;

export type {
  BucketDrawCommand,
  EngineRendererOptions,
  HudTelemetrySnapshot,
  PbrMaterialSpec,
  QualityPreset,
  RenderBackendKind,
  StaticBlockKind,
  StaticBlockSpec,
  WasmRenderSyncResult,
} from './types.js';

export {
  INSTANCES_PER_WEBGL2_ROW,
  WasmRenderArenaSync,
  type DualTierGpuTargets,
} from './wasm-arena-sync.js';

export {
  createCohortNodeMaterial,
  createCohortShell,
  createDualTierStorageResources,
  packCohortKey,
  quatRotateCpu,
  quatRotateTSL,
  trsTransformCpu,
  type CohortShellHandle,
  type DualTierStorageResources,
} from './tsl-cohort-material.js';

export {
  ProceduralPbrAssetCatalog,
  createFallbackMipTailTexture,
  createProceduralEnvironmentTexture,
  createProceduralPbrTextureSet,
  type ProceduralPbrTextureSet,
} from './procedural-pbr-assets.js';

export {
  StaticArchitectureBuilder,
  createDefaultStressArenaSpecs,
} from './static-architecture.js';

export {
  AssetStreamer,
  BASIS_TRANSCODER_WASM_URL,
  BASIS_TRANSCODER_WORKER_URL,
  CspSafeKTX2Loader,
  computeSolidAnglePriority,
  estimateTextureVramBytes,
  inferCompressedBlockKind,
  registerCspSafeGlbImagePlugin,
  type GpuCompressedBlockKind,
  type StreamRequestOptions,
  type StreamedTextureRecord,
} from './asset-streamer.js';

export {
  EnginePostPipeline,
  type PostPipelineConfig,
} from './post-pipeline.js';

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

export { EngineRenderer } from './engine-renderer.js';
