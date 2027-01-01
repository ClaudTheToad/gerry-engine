import type * as THREE from 'three';
import type { LookAaMode, LookBloomMode } from './look.js';
import type { VatMaterialBinding } from './tsl-vat.js';

export type RenderBackendKind = 'webgpu' | 'webgl2';

export type QualityPreset = 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';

export interface EngineRendererOptions {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio?: number;
  readonly dim?: 2 | 3;
  readonly forceWebGL?: boolean;
  readonly reversedDepthBuffer?: boolean;
  readonly antialias?: boolean;
  readonly quality?: QualityPreset;
  readonly csmCascades?: number;
  readonly shadowMapSize?: number;
  readonly enablePostProcessing?: boolean;
  readonly enableFxaa?: boolean;
  readonly aaMode?: LookAaMode;
  readonly bloomMode?: LookBloomMode;
  readonly enableSsao?: boolean;
  readonly ssaoRadius?: number;
  readonly ssaoIntensity?: number;
  readonly ssaoBias?: number;
  readonly enableContactShadows?: boolean;
  readonly contactShadowMaxDistance?: number;
  readonly contactShadowThickness?: number;
  readonly contactShadowIntensity?: number;
  readonly enableHud?: boolean;
  readonly buildDefaultStaticArena?: boolean;
  readonly transcoderPath?: string;
  readonly baseUrl?: string;
  readonly ktx2WorkerLimit?: number;
  readonly maxTextureVramBytes?: number;
  readonly strictVatClipHash?: boolean;
  readonly enableIndirectCulling?: boolean;
  readonly indirectCullingMinInstances?: number;
  readonly enableHiZOcclusion?: boolean | 'auto';
  /** Minimum bucket instance count to dispatch Hi-Z occlusion culling (default `128`). */
  readonly hiZMinInstances?: number;
  /** Skip initial `warmupScenePipelinesAsync()` inside `EngineRenderer.init()` so `EngineRuntimeCore.init()` warms once after `onInit()`. */
  readonly skipInitialWarmup?: boolean;
  /** Force heavy 3D passes (`SSILVB`/`HiZ-SSR`/`PCSS`/`Godrays`) even on software fallback renderers. */
  readonly forceHeavyPassesOnSoftware?: boolean;
  readonly onDeviceLost?: (info: {
    api: string;
    message: string;
    reason: string | null;
    recoverable: boolean;
  }) => void;
  readonly onContextRestored?: (info: {
    api: string;
    requiresReinit: boolean;
  }) => void;
  readonly onError?: (info: {
    api: string;
    type: string;
    message: string;
  }) => void;
}

export type ProceduralMaterialPresetName =
  | 'concrete'
  | 'wet-asphalt'
  | 'brushed-metal'
  | 'industrial-grate'
  | 'painted-steel'
  | 'matte-ceramic'
  | 'terracotta'
  | 'anodized-metal'
  | 'weathered-concrete';

export type AntiTilingMode = 'none' | 'hex';

export type AnimFxMode =
  | 'hit-flash'
  | 'dissolve'
  | 'damage-scorch'
  | 'emissive-pulse';

export interface PbrMaterialSpec {
  readonly name?: string;
  readonly color?: number | string;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly diffuseRoughness?: number;
  readonly emissive?: number | string;
  readonly emissiveIntensity?: number;
  readonly albedoMap?: THREE.Texture | null;
  readonly normalMap?: THREE.Texture | null;
  readonly ormMap?: THREE.Texture | null;
  readonly emissiveMap?: THREE.Texture | null;
  readonly normalScale?: number;
  readonly vat?: VatMaterialBinding;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly specularAa?: boolean;
  readonly specularAaVariance?: number;
  readonly antiTiling?: AntiTilingMode;
  readonly microDetail?: boolean;
  readonly microDetailScale?: number;
  readonly microDetailStrength?: number;
  readonly curvatureWear?: boolean;
  readonly curvatureWearStrength?: number;
  readonly cavityAoStrength?: number;
  readonly macroBreakup?: boolean;
  readonly variationTintStrength?: number;
  readonly instanceVariation?: boolean;
  readonly fxMode?: AnimFxMode;
  readonly dissolveScale?: number;
  readonly fxFlashColor?: number | string;
  readonly fxFlashIntensity?: number;
  readonly unlit?: boolean;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export type StaticBlockKind = 'ground' | 'pillar' | 'wall' | 'roof' | 'prop';

export interface StaticBlockSpec {
  readonly id?: string;
  readonly kind: StaticBlockKind;
  readonly shape?: 'box' | 'cylinder';
  readonly position: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly rotationQuat?: readonly [number, number, number, number];
  readonly color?: number;
}

export interface BucketDrawCommand {
  bucketId?: number;
  lodTier?: number;
  flags?: number;
  meshId: number;
  materialId: number;
  firstInstance: number;
  instanceCount: number;
}

export interface CohortLodSelectionConfig {
  readonly lod1Distance?: number;
  readonly lod2Distance?: number;
  readonly minSolidAngleLod0?: number;
  readonly minSolidAngleLod1?: number;
  readonly boundRadius?: number;
  readonly simplifyScale?: number;
  readonly lod1Error?: number;
  readonly lod2Error?: number;
  readonly subpixelMinPx?: number;
  readonly maxDistance?: number;
}

export interface CohortLodSpecSnapshot {
  readonly meshId: number;
  readonly boundRadius: number;
  readonly simplifyScale: number;
  readonly lod1Error: number;
  readonly lod2Error: number;
  readonly subpixelMinPx: number;
  readonly maxDistance: number;
}

export interface BootWarmupCohortSpec {
  readonly meshId: number;
  readonly materialId: number;
  readonly lodTiers?: readonly number[];
  readonly includeIndirect?: boolean;
}

export interface BootWarmupOptions {
  readonly declaredCohorts?: readonly BootWarmupCohortSpec[];
  readonly vfxPrewarm?: boolean;
  readonly budgetMs?: number;
  readonly wasmMemory?: WebAssembly.Memory;
  readonly renderHeaderByteOffset?: number;
  readonly animHeaderByteOffset?: number;
  readonly onProgress?: (progress01: number) => void;
  readonly onCompileStage?: (stage: number, count: number) => void;
}

export interface BootWarmupReport {
  readonly backend: RenderBackendKind;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly preinstantiatedShellCount: number;
  readonly compiledPostPassCount: number;
  readonly vfxPrewarmed: boolean;
  readonly webglWarmupRendered: boolean;
  readonly stageCounts: readonly [number, number, number, number, number];
}

export interface EngineFrameStats {
  directDrawCalls: number;
  indirectDrawCalls: number;
  totalDrawCalls: number;
  triangles: number;
  gpuPassUs: number;
  gpuTimerSupported: boolean;
}

export interface PolishGovernorControls {
  readonly renderScale?: number;
  readonly lodBias?: number;
  readonly vfxBudgetScale?: number;
}

export interface WasmRenderSyncResult {
  abiVersion: number;
  frameIndex: number;
  frameEpoch: number;
  simTick: number;
  totalEntityCount: number;
  frameFlags: number;
  entityMetaByteOffset: number;
  interpAlpha: number;
  visibleInstanceCount: number;
  activeBucketCount: number;
  bufferRebound: boolean;
  uploadedBytes: number;
  activeWebGL2Rows: number;
  cameraPosition: [number, number, number];
  cameraFar: number;
  cameraQuat: [number, number, number, number];
  stateHashLo: number;
  stateHashHi: number;
  cameraFovYRad: number;
  cameraAspect: number;
  cameraNear: number;
  subpixelCulledCount: number;
  cullDurationUsQ8: number;
  physicsAwakeCount: number;
}

export type ShadowAtlasResolution = 256 | 512 | 1024;

export interface ShadowAtlasRect {
  readonly lightIndex: number;
  readonly slot: number;
  readonly resolution: ShadowAtlasResolution;
  readonly px: number;
  readonly py: number;
  readonly u0: number;
  readonly v0: number;
  readonly uvScale: number;
}

export interface IndirectCullStats {
  readonly activeSlots: number;
  readonly totalInputInstances: number;
  readonly dispatches: number;
  readonly occludedInstances?: number;
}

export interface HudTelemetrySnapshot {
  fps: number;
  frameTimeMs: number;
  simTimeMs: number;
  gpuEncodeMs: number;
  backend: RenderBackendKind;
  runtimeMode: 'worker-sab' | 'main-fallback';
  totalEntities: number;
  visibleInstances: number;
  activeBuckets: number;
  awakeBodies: number;
  activeAudioVoices: number;
  audioQuantumUs: number;
  uploadBytesPerFrame: number;
  vramTexturesBytes: number;
}

export interface EngineRenderDiagnostics {
  readonly drawCalls: number;
  readonly triangles: number;
  readonly staticWorldDrawCalls: number;
  readonly activeLights: number;
  readonly activeDecals: number;
  readonly vramTexturesBytes: number;
  readonly shaderErrors: number;
  readonly pcssActive?: boolean;
  readonly ssrActive?: boolean;
  readonly ssilvbActive?: boolean;
  readonly ssilvbVramBytes?: number;
  readonly sh9EffectiveIntensity?: number;
  readonly hiZActive?: boolean;
  readonly aaModeResolved?: LookAaMode;
  readonly taaRenderScale?: number;
  readonly directDrawCalls?: number;
  readonly indirectDrawCalls?: number;
  readonly totalDrawCalls?: number;
  readonly gpuPassUs?: number;
  readonly postRebuildMissCount?: number;
  readonly isSoftwareRenderer?: boolean;
}

export interface ProjectWorldAabbResult {
  readonly inFrustum: boolean;
  readonly ndcMin: [number, number, number];
  readonly ndcMax: [number, number, number];
}

export interface RendererOverlaysVisibility {
  readonly hud?: boolean;
  readonly debug?: boolean;
}
