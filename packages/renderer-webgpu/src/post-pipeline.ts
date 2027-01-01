import * as THREE from 'three';
import {
  Node,
  NodeMaterial,
  PassNode,
  QuadMesh,
  RenderPipeline,
  RendererUtils,
  NodeUpdateType,
  VelocityNode,
  type NodeBuilder,
  type NodeFrame,
  type TextureNode,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  cameraWorldMatrix,
  cdl,
  clamp,
  context,
  dFdx,
  dFdy,
  depthPass,
  dot,
  exp2,
  float,
  length,
  materialMetalness,
  materialRoughness,
  max,
  mix,
  mrt,
  normalView,
  normalWorld,
  output,
  packNormalToOctahedral,
  pass,
  passTexture,
  positionView,
  renderOutput,
  rtt,
  sample,
  screenUV,
  select,
  smoothstep,
  texture,
  texture3D,
  uniform,
  unpackOctahedralToNormal,
  vec2,
  vec3,
  vec4,
  velocity as tslVelocity,
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import type BloomNode from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import type GTAONode from 'three/addons/tsl/display/GTAONode.js';
import { depthAwareBlur } from 'three/addons/tsl/display/depthAwareBlur.js';
import { lut3D } from 'three/addons/tsl/display/Lut3DNode.js';
import type Lut3DNode from 'three/addons/tsl/display/Lut3DNode.js';
import {
  DUAL_BLOOM_DESKTOP_MIPS,
  DUAL_BLOOM_MOBILE_MIPS,
  DualKawaseBloomNode,
  dualKawaseBloom,
} from './tsl-dual-bloom.js';
import type { EngineSmaaNode } from './tsl-smaa-worker.js';
import {
  WebGlSsaoNode,
  applySsaoPostScenePassHdr,
  createWebGlSsao,
  upsampleAoDepthAware,
} from './tsl-webgl-ssao.js';
import { ContactShadowsNode, createContactShadows } from './tsl-contact-shadows.js';
import type {
  EngineGodraysNode,
  GodraysLocalLightInput,
  GodraysMode,
  MacklinLocalVolumetricNode,
} from './tsl-godrays.js';
import {
  EngineRcasNode,
  RCAS_MAX_SHARPEN,
  createRcasPassNode,
} from './tsl-rcas.js';
import { STATIC_OCCLUDER_LAYER } from './static-architecture.js';
import {
  CohortIndirectCuller,
  HIZ_DEFAULT_MIN_INSTANCES,
} from './tsl-cohort-material.js';
import {
  HiZPyramidSystem,
  type SharedHiZPyramidView,
} from './tsl-hiz-pyramid.js';
import {
  PREV_HDR_DEFAULT_JUMP_METERS,
  PREV_HDR_DEFAULT_MIN_FWD_DOT,
  PrevHdrPyramidNode,
  createPrevHdrPyramid,
} from './tsl-prev-hdr-pyramid.js';
import type { EngineHiZSsrNode } from './tsl-hiz-ssr.js';
import type { EngineGtaoSsilvbNode } from './tsl-gtao-ssilvb.js';
import {
  GODRAYS_DEFAULT_DENSITY,
  GODRAYS_DEFAULT_MAX_DISTANCE,
  GODRAYS_DEFAULT_MIE_G,
  GODRAYS_RESOLUTION_SCALE,
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
  SSILVB_DEFAULT_BACKFACE_LIGHTING,
  SSILVB_DEFAULT_INTENSITY,
  SSILVB_DEFAULT_MAX_LUMINANCE,
  SSILVB_DEFAULT_RADIUS,
  SSILVB_DEFAULT_SLICE_COUNT,
  SSILVB_DEFAULT_STEP_COUNT,
  SSILVB_DEFAULT_TEMPORAL_ALPHA,
  SSILVB_DEFAULT_THICKNESS,
  SSR_DEFAULT_INTENSITY,
  SSR_DEFAULT_MAX_DISTANCE,
  SSR_DEFAULT_MAX_ROUGHNESS,
  SSR_DEFAULT_MAX_STEPS,
  SSR_DEFAULT_THICKNESS,
} from './tsl-pass-defaults.js';
import {
  EngineTaaNode,
  TAAU_DEFAULT_RENDER_SCALE,
  TAAU_MAX_RENDER_SCALE,
  TAAU_MIN_RENDER_SCALE,
  TAA_REACTIVE_MRT_NAME,
  createEngineTaa,
  createReactiveBlendMode,
  getUnjitteredProjectionMatrix,
  type TaaMode,
} from './tsl-taa.js';
import type { ZeroGcTelemetryHud } from './telemetry-hud.js';
import type { QualityPreset } from './types.js';

type SmaaPassModule = typeof import('./tsl-smaa-worker.js');
type GodraysPassModule = typeof import('./tsl-godrays.js');
type HiZSsrPassModule = typeof import('./tsl-hiz-ssr.js');
type GtaoSsilvbPassModule = typeof import('./tsl-gtao-ssilvb.js');

let cachedSmaaPassModule: SmaaPassModule | null = null;
let pendingSmaaPassLoad: Promise<SmaaPassModule> | null = null;
let cachedGodraysPassModule: GodraysPassModule | null = null;
let pendingGodraysPassLoad: Promise<GodraysPassModule> | null = null;
let cachedHiZSsrPassModule: HiZSsrPassModule | null = null;
let pendingHiZSsrPassLoad: Promise<HiZSsrPassModule> | null = null;
let cachedGtaoSsilvbPassModule: GtaoSsilvbPassModule | null = null;
let pendingGtaoSsilvbPassLoad: Promise<GtaoSsilvbPassModule> | null = null;

function loadSmaaPassModuleAsync(): Promise<SmaaPassModule> {
  if (cachedSmaaPassModule) return Promise.resolve(cachedSmaaPassModule);
  pendingSmaaPassLoad ??= import('./tsl-smaa-worker.js').then(
    (mod) => {
      cachedSmaaPassModule = mod;
      return mod;
    },
    (err) => {
      pendingSmaaPassLoad = null;
      throw err;
    },
  );
  return pendingSmaaPassLoad;
}

function loadGodraysPassModuleAsync(): Promise<GodraysPassModule> {
  if (cachedGodraysPassModule) return Promise.resolve(cachedGodraysPassModule);
  pendingGodraysPassLoad ??= import('./tsl-godrays.js').then(
    (mod) => {
      cachedGodraysPassModule = mod;
      return mod;
    },
    (err) => {
      pendingGodraysPassLoad = null;
      throw err;
    },
  );
  return pendingGodraysPassLoad;
}

function loadHiZSsrPassModuleAsync(): Promise<HiZSsrPassModule> {
  if (cachedHiZSsrPassModule) return Promise.resolve(cachedHiZSsrPassModule);
  pendingHiZSsrPassLoad ??= import('./tsl-hiz-ssr.js').then(
    (mod) => {
      cachedHiZSsrPassModule = mod;
      return mod;
    },
    (err) => {
      pendingHiZSsrPassLoad = null;
      throw err;
    },
  );
  return pendingHiZSsrPassLoad;
}

function loadGtaoSsilvbPassModuleAsync(): Promise<GtaoSsilvbPassModule> {
  if (cachedGtaoSsilvbPassModule) return Promise.resolve(cachedGtaoSsilvbPassModule);
  pendingGtaoSsilvbPassLoad ??= import('./tsl-gtao-ssilvb.js').then(
    (mod) => {
      cachedGtaoSsilvbPassModule = mod;
      return mod;
    },
    (err) => {
      pendingGtaoSsilvbPassLoad = null;
      throw err;
    },
  );
  return pendingGtaoSsilvbPassLoad;
}

export const BLUE_NOISE_LUT_SIZE = 64 as const;
export const BLUE_NOISE_LUT_BYTES = BLUE_NOISE_LUT_SIZE * BLUE_NOISE_LUT_SIZE * 4; // 16 KiB RGBA8
export const DEFAULT_BLOOM_SMOOTH_WIDTH = 0.2 as const;

export type ToneMappingMode = 'agx' | 'aces' | 'neutral';
export type AaMode = 'taa' | 'taau' | 'smaa' | 'fxaa' | 'none';
export type BloomMode = 'dual' | 'legacy';

const TONE_MAPPING_MAP: Readonly<Record<ToneMappingMode, THREE.ToneMapping>> = {
  agx: THREE.AgXToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  neutral: THREE.NeutralToneMapping,
};

const _blurQuadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _blurSize = /*@__PURE__*/ new THREE.Vector2();
let _blurRendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
  getNodeProperties(node: Node): Record<string, unknown>;
}

export interface ColorGradingParams {
  readonly slope?: readonly [number, number, number] | THREE.Vector3;
  readonly offset?: readonly [number, number, number] | THREE.Vector3;
  readonly power?: readonly [number, number, number] | THREE.Vector3;
  readonly saturation?: number;
  readonly vignette?: number;
  readonly vignetteSmoothness?: number;
  readonly lutIntensity?: number;
}

export interface GtaoUniformParams {
  readonly radius?: number;
  readonly thickness?: number;
  readonly scale?: number;
}

export interface GiUniformParams {
  readonly enabled?: boolean;
  readonly intensity?: number;
  readonly radius?: number;
  readonly thickness?: number;
  readonly slices?: number;
  readonly steps?: number;
  readonly backfaceLighting?: number;
  readonly maxLuminance?: number;
  readonly temporalAlpha?: number;
}

export interface LookUniformsSnapshot {
  readonly uWhiteBalance: UniformNode<'vec3'>;
  readonly uCdlSlope: UniformNode<'vec3'>;
  readonly uCdlOffset: UniformNode<'vec3'>;
  readonly uCdlPower: UniformNode<'vec3'>;
  readonly uCdlSaturation: UniformNode<'float'>;
  readonly uVignette: UniformNode<'float'>;
  readonly uVignetteSmoothness: UniformNode<'float'>;
  readonly uLutIntensity: UniformNode<'float'>;
}

export interface PostPipelineCapabilities {
  readonly quality: QualityPreset;
  readonly isWebGPU: boolean;
  readonly hasNormalPrePass: boolean;
  readonly isGtaoEnabled: boolean;
  readonly isSsilvbEnabled: boolean;
  readonly isBloomEnabled: boolean;
  readonly isFxaaEnabled: boolean;
  readonly isSmaaEnabled: boolean;
  readonly isTaaEnabled: boolean;
  readonly isSsrEnabled: boolean;
  readonly isHiZEnabled: boolean;
  readonly taaRenderScale: number;
  readonly isSsaoEnabled: boolean;
  readonly isContactShadowsEnabled: boolean;
  readonly isGodraysEnabled: boolean;
  readonly godraysMode: GodraysMode;
  readonly isLocalVolumetricEnabled: boolean;
  readonly rcasSharpness: number;
  readonly aaMode: AaMode;
  readonly bloomMode: BloomMode;
  readonly hasOpaqueDepthPrePass: boolean;
}

export interface GbufferIsolationCapability {
  readonly supported: boolean;
  readonly reason?: string;
}

export interface PostWarmupPass {
  readonly name: string;
  readonly compileAsync: (renderer: WebGPURenderer) => Promise<void>;
}

export interface PostPipelineConfig {
  readonly quality?: QualityPreset;
  readonly isWebGPU?: boolean;
  readonly isCompatMode?: boolean;
  readonly toneMapping?: ToneMappingMode;
  readonly enableBloom?: boolean;
  readonly bloomMode?: BloomMode;
  readonly bloomStrength?: number;
  readonly bloomRadius?: number;
  readonly bloomThreshold?: number;
  readonly bloomSmoothWidth?: number;
  readonly enableFxaa?: boolean;
  readonly aaMode?: AaMode;
  readonly taaRenderScale?: number;
  readonly taaHistoryWeight?: number;
  readonly taaMipBias?: number;
  readonly enableSsr?: boolean;
  readonly ssrIntensity?: number;
  readonly ssrMaxDistance?: number;
  readonly ssrMaxRoughness?: number;
  readonly ssrThickness?: number;
  readonly ssrMaxSteps?: number;
  readonly enableHiZOcclusion?: boolean | 'auto';
  readonly hiZMinInstances?: number;
  readonly activeIndirectInstances?: number;
  readonly indirectCuller?: CohortIndirectCuller | null;
  readonly onBeforeSceneRender?: () => void;
  readonly enableGtao?: boolean;
  readonly enableGtaoTemporalFiltering?: boolean;
  readonly enableGtaoBentFactor?: boolean;
  readonly gtaoSamples?: number;
  readonly gtaoRadius?: number;
  readonly gtaoThickness?: number;
  readonly gtaoScale?: number;
  readonly enableGi?: boolean;
  readonly giIntensity?: number;
  readonly giRadius?: number;
  readonly giThickness?: number;
  readonly giSlices?: number;
  readonly giSteps?: number;
  readonly giBackfaceLighting?: number;
  readonly giMaxLuminance?: number;
  readonly giTemporalAlpha?: number;
  readonly enableSsao?: boolean;
  readonly ssaoRadius?: number;
  readonly ssaoIntensity?: number;
  readonly ssaoBias?: number;
  readonly enableContactShadows?: boolean;
  readonly contactShadowMaxDistance?: number;
  readonly contactShadowThickness?: number;
  readonly contactShadowIntensity?: number;
  readonly enableGodrays?: boolean;
  readonly godraysMode?: GodraysMode;
  readonly godraysIntensity?: number;
  readonly godraysMaxDistance?: number;
  readonly godraysMieG?: number;
  readonly godraysFogDensity?: number;
  readonly enableLocalVolumetric?: boolean;
  readonly localVolumetricIntensity?: number;
  readonly localVolumetricFogDensity?: number;
  readonly localVolumetricMaxDistance?: number;
  readonly rcasSharpness?: number;
  readonly sunLight?: THREE.DirectionalLight | null;
  readonly softParticlesDepthRequested?: boolean;
  readonly exposure?: number;
  readonly whiteBalance?: readonly [number, number, number];
  readonly colorGrading?: ColorGradingParams;
  readonly lutTexture?: THREE.Data3DTexture | null;
  readonly lutSize?: number;
  readonly hudOverlay?: ZeroGcTelemetryHud | null;
  readonly onPostRebuild?: () => void;
}

/**
 * Separable 5-tap `depthAwareBlur` (`RedFormat` ping-pong) replacing `BilateralBlurNode` (`SOTA-2`).
 * Halves blur VRAM (`-2.1..3.1 MiB` vs RGBA8 `BilateralBlurNode`) while preserving depth silhouettes.
 */
export class DepthAwareAoBlurNode extends Node<'float'> {
  public static get type(): string {
    return 'DepthAwareAoBlurNode';
  }

  public inputNode: TextureNode;
  public depthNode: TextureNode;
  public readonly sharpness: UniformNode<'float'>;
  public readonly radius: UniformNode<'float'>;
  public resolutionScale = 0.5;

  private readonly _camera: THREE.Camera;
  private readonly _horizontalRT: THREE.RenderTarget;
  private readonly _verticalRT: THREE.RenderTarget;
  private readonly _blurInput: TextureNode;
  private readonly _passDirection: UniformNode<'vec2'>;
  private _material: NodeMaterial | null = null;
  private readonly _textureNode: TextureNode;
  private readonly _resolution = new THREE.Vector2(1, 1);

  constructor(
    inputNode: TextureNode,
    depthNode: TextureNode,
    camera: THREE.Camera,
    sharpness = 2.0,
    radius = 0.35,
  ) {
    super('float');
    this.inputNode = inputNode;
    this.depthNode = depthNode;
    this._camera = camera;
    this.sharpness = uniform(sharpness);
    this.radius = uniform(radius);
    this.updateBeforeType = NodeUpdateType.FRAME;

    this._horizontalRT = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this._horizontalRT.texture.name = 'GTAO_DepthAwareBlur / Horizontal (R8)';
    this._horizontalRT.texture.generateMipmaps = false;

    this._verticalRT = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this._verticalRT.texture.name = 'GTAO_DepthAwareBlur / Vertical (R8)';
    this._verticalRT.texture.generateMipmaps = false;

    this._blurInput = texture(inputNode.value);
    this._passDirection = uniform(new THREE.Vector2(1, 0));
    this._textureNode = passTexture(this as unknown as PassNode, this._verticalRT.texture);
    this._textureNode.uvNode = inputNode.uvNode;
  }

  public get horizontalRenderTarget(): THREE.RenderTarget {
    return this._horizontalRT;
  }

  public get verticalRenderTarget(): THREE.RenderTarget {
    return this._verticalRT;
  }

  public getTextureNode(): TextureNode {
    return this._textureNode;
  }

  public setSize(width: number, height: number): void {
    const hw = Math.max(1, Math.round(width * this.resolutionScale));
    const hh = Math.max(1, Math.round(height * this.resolutionScale));
    this._resolution.set(hw, hh);
    this._horizontalRT.setSize(hw, hh);
    this._verticalRT.setSize(hw, hh);
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (!renderer || !this._material) return undefined;

    _blurRendererState = RendererUtils.resetRendererState(renderer, _blurRendererState);

    const size = renderer.getDrawingBufferSize(_blurSize);
    this.setSize(size.width, size.height);

    _blurQuadMesh.material = this._material;

    // Horizontal pass: raw AO -> horizontalRT
    this._blurInput.value = this.inputNode.value;
    this._passDirection.value.set(1 / this._resolution.x, 0);
    renderer.setRenderTarget(this._horizontalRT);
    _blurQuadMesh.name = 'GTAO_DepthAwareBlur / Horizontal';
    _blurQuadMesh.render(renderer);

    // Vertical pass: horizontalRT -> verticalRT
    this._blurInput.value = this._horizontalRT.texture;
    this._passDirection.value.set(0, 1 / this._resolution.y);
    renderer.setRenderTarget(this._verticalRT);
    _blurQuadMesh.name = 'GTAO_DepthAwareBlur / Vertical';
    _blurQuadMesh.render(renderer);

    RendererUtils.restoreRendererState(renderer, _blurRendererState);
    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    const sharedContext = context(internalBuilder.getSharedContext());
    const mat = this._material ?? (this._material = new NodeMaterial());
    mat.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    mat.fragmentNode = depthAwareBlur(
      this._blurInput,
      this.depthNode,
      this._passDirection,
      this._camera,
      this.sharpness,
      this.radius,
    );
    mat.name = 'GTAO_DepthAwareBlur';
    mat.depthTest = false;
    mat.depthWrite = false;
    mat.needsUpdate = true;

    const properties = internalBuilder.getNodeProperties(this);
    properties.textureNode = this.inputNode;
    return this._textureNode;
  }

  public override dispose(): void {
    super.dispose();
    this._horizontalRT.dispose();
    this._verticalRT.dispose();
    this._material?.dispose();
    this._material = null;
  }
}

/**
 * Closed-form directional sky bent-factor computed purely from screen-space AO + view-position
 * quad derivatives (`0` extra depth taps, `0` extra texture samplers).
 */
export function applyDirectionalSkyBentFactor(upsampledAoNode: Node<'float'>): Node<'float'> {
  return Fn(() => {
    const aoVal = clamp(upsampledAoNode, float(0.0), float(1.0)).toConst();
    const dAodx = dFdx(aoVal);
    const dAody = dFdy(aoVal);
    const dPdx = dFdx(positionView);
    const dPdy = dFdy(positionView);

    const rawTilt = dPdx.mul(dAodx).add(dPdy.mul(dAody)).toConst();
    const tiltLen = length(rawTilt).toConst();
    const safeTilt = select(
      tiltLen.greaterThan(1e-5),
      rawTilt.div(max(tiltLen, float(1e-5))),
      vec3(0.0, 0.0, 0.0),
    );

    const bentView = normalView.add(safeTilt.mul(float(1.0).sub(aoVal).mul(0.65))).normalize();
    const bentWorld = bentView.transformDirection(cameraWorldMatrix);
    const bentSkyAlign = clamp(bentWorld.y.mul(0.5).add(0.5), float(0.0), float(1.0));
    const normalSkyAlign = clamp(normalWorld.y.mul(0.5).add(0.5), float(0.0), float(1.0));
    const directionalSkyFactor = clamp(
      bentSkyAlign.sub(normalSkyAlign.mul(0.35)).add(0.35),
      float(0.7),
      float(1.15),
    );

    return clamp(
      aoVal.mul(mix(float(1.0), directionalSkyFactor, float(1.0).sub(aoVal).mul(0.5))),
      float(0.0),
      float(1.0),
    );
  })();
}

/**
 * r188 internal adapter: swaps `GTAONode`'s built-in 5x5 magic-square noise texture for our
 * 64x64 toroidal Blue-Noise LUT while guarding `_noiseTexture` & `_noiseNode` against upstream
 * field renames.
 */
export function replaceGtaoNoiseTexture(
  aoNode: unknown,
  nextTexture: THREE.DataTexture,
): { readonly replacedTexture: boolean; readonly replacedNode: boolean } {
  if (!aoNode || typeof aoNode !== 'object') {
    return { replacedTexture: false, replacedNode: false };
  }
  const internal = aoNode as {
    _noiseTexture?: { dispose?: () => void };
    _noiseNode?: { value?: THREE.Texture };
  };
  let replacedTexture = false;
  let replacedNode = false;
  if ('_noiseTexture' in internal) {
    internal._noiseTexture?.dispose?.();
    internal._noiseTexture = nextTexture;
    replacedTexture = true;
  }
  if ('_noiseNode' in internal && internal._noiseNode && typeof internal._noiseNode === 'object') {
    internal._noiseNode.value = nextTexture;
    replacedNode = true;
  }
  return { replacedTexture, replacedNode };
}

/**
 * r188 internal adapter: updates `PassNode.contextNode`, invalidates `_contextNodeCache` if
 * present, and marks `needsUpdate = true`.
 */
export function setPassContextNode(
  scenePass: unknown,
  contextNode: Node | null,
): { readonly updatedContextNode: boolean; readonly clearedContextCache: boolean } {
  if (!scenePass || typeof scenePass !== 'object') {
    return { updatedContextNode: false, clearedContextCache: false };
  }
  const internal = scenePass as {
    contextNode?: Node | null;
    _contextNodeCache?: unknown;
    needsUpdate?: boolean;
  };
  internal.contextNode = contextNode;
  let clearedContextCache = false;
  if ('_contextNodeCache' in internal) {
    internal._contextNodeCache = null;
    clearedContextCache = true;
  }
  internal.needsUpdate = true;
  return { updatedContextNode: true, clearedContextCache };
}

/**
 * r188 internal adapter: skips `BloomNode.setSize()` until `_separableBlurMaterials` has been
 * populated during `setup()`, preventing a pre-render `TypeError` when `resize()` runs early.
 */
export function resizeBloomNodeSafely(
  bloomNode: unknown,
  width: number,
  height: number,
): boolean {
  if (!bloomNode || typeof bloomNode !== 'object') return false;
  const internal = bloomNode as {
    _separableBlurMaterials?: unknown[];
    setSize?: (w: number, h: number) => void;
  };
  if (typeof internal.setSize !== 'function') return false;
  if ('_separableBlurMaterials' in internal) {
    if (
      !Array.isArray(internal._separableBlurMaterials) ||
      internal._separableBlurMaterials.length === 0
    ) {
      return false;
    }
  }
  internal.setSize(width, height);
  return true;
}

function safeFinite(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function assignVec3Clamped(
  target: THREE.Vector3,
  src: readonly [number, number, number] | THREE.Vector3,
  minComp: number,
): void {
  if (Array.isArray(src)) {
    target.set(
      Math.max(minComp, safeFinite(src[0], target.x)),
      Math.max(minComp, safeFinite(src[1], target.y)),
      Math.max(minComp, safeFinite(src[2], target.z)),
    );
  } else {
    const v = src as THREE.Vector3;
    target.set(
      Math.max(minComp, safeFinite(v.x, target.x)),
      Math.max(minComp, safeFinite(v.y, target.y)),
      Math.max(minComp, safeFinite(v.z, target.z)),
    );
  }
}

const BLUE_NOISE_NEIGHBOR_COUNT = 24;
const BLUE_NOISE_DX = new Int8Array(BLUE_NOISE_NEIGHBOR_COUNT);
const BLUE_NOISE_DY = new Int8Array(BLUE_NOISE_NEIGHBOR_COUNT);
const BLUE_NOISE_WEIGHTS = new Float64Array(BLUE_NOISE_NEIGHBOR_COUNT);
(() => {
  const lut = new Map<number, number>([
    [1, Math.exp(-1 / 2.4)],
    [2, Math.exp(-2 / 2.4)],
    [4, Math.exp(-4 / 2.4)],
    [5, Math.exp(-5 / 2.4)],
    [8, Math.exp(-8 / 2.4)],
  ]);
  let k = 0;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (dx === 0 && dy === 0) continue;
      BLUE_NOISE_DX[k] = dx;
      BLUE_NOISE_DY[k] = dy;
      BLUE_NOISE_WEIGHTS[k] = lut.get(dx * dx + dy * dy)!;
      k += 1;
    }
  }
})();

let cachedBlueNoise64Bytes: Uint8Array | null = null;

function getOrCreateBlueNoise64Bytes(): Uint8Array {
  if (cachedBlueNoise64Bytes !== null) {
    return cachedBlueNoise64Bytes;
  }
  const N = BLUE_NOISE_LUT_SIZE;
  const count = N * N;

  const fieldA = new Float32Array(count);
  const fieldB = new Float32Array(count);
  const phi2 = 1.324717957244746;
  const a1 = 1 / phi2;
  const a2 = 1 / (phi2 * phi2);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const idx = y * N + x;
      fieldA[idx] = ((0.5 + a1 * (x + y * N) + 0.37 * y) % 1 + 1) % 1;
      fieldB[idx] = ((0.5 + a2 * (x + y * N) + 0.61 * x) % 1 + 1) % 1;
    }
  }

  const mask = N - 1;
  const relax = (buf: Float32Array, seed: number): void => {
    let rng = seed >>> 0;
    const nextU32 = (): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng;
    };
    const localEnergy = (px: number, py: number, val: number): number => {
      let e = 0;
      for (let k = 0; k < BLUE_NOISE_NEIGHBOR_COUNT; k++) {
        const nx = (px + BLUE_NOISE_DX[k]! + N) & mask;
        const ny = (py + BLUE_NOISE_DY[k]! + N) & mask;
        const diff = val - buf[ny * N + nx]!;
        e += BLUE_NOISE_WEIGHTS[k]! * (1 - Math.abs(diff));
      }
      return e;
    };

    for (let iter = 0; iter < count * 2; iter++) {
      const idx0 = nextU32() % count;
      const idx1 = nextU32() % count;
      if (idx0 === idx1) continue;
      const x0 = idx0 & mask;
      const y0 = idx0 >>> 6;
      const x1 = idx1 & mask;
      const y1 = idx1 >>> 6;
      const v0 = buf[idx0]!;
      const v1 = buf[idx1]!;
      const eBefore = localEnergy(x0, y0, v0) + localEnergy(x1, y1, v1);
      const eAfter = localEnergy(x0, y0, v1) + localEnergy(x1, y1, v0);
      if (eAfter < eBefore) {
        buf[idx0] = v1;
        buf[idx1] = v0;
      }
    }
  };

  relax(fieldA, 0x9e3779b9);
  relax(fieldB, 0x85ebca6b);

  const rgba = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const angle = fieldA[i]! * Math.PI * 2;
    const vx = Math.cos(angle) * 0.5 + 0.5;
    const vy = Math.sin(angle) * 0.5 + 0.5;
    rgba[i * 4] = Math.max(0, Math.min(255, Math.round(vx * 255)));
    rgba[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(vy * 255)));
    rgba[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(fieldB[i]! * 255)));
    rgba[i * 4 + 3] = 255;
  }

  cachedBlueNoise64Bytes = rgba;
  return rgba;
}

/**
 * Generates (and memoizes) a deterministic `64×64` RGBA8 toroidal Blue-Noise texture LUT (`16 KiB`)
 * using spatial high-pass relaxation over a deterministic R2 quasirandom lattice.
 * Returns a fresh `DataTexture` wrapper around the cached pixel buffer so per-pipeline disposal
 * never invalidates the memoized buffer.
 */
export function createBlueNoise64Texture(): THREE.DataTexture {
  const N = BLUE_NOISE_LUT_SIZE;
  const rgba = getOrCreateBlueNoise64Bytes();
  const tex = new THREE.DataTexture(rgba, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.name = 'BlueNoise64RGBA8LUT';
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

type RttNodeHandle = Node & {
  node?: Node;
  textureNeedsUpdate?: boolean;
  renderTarget?: THREE.RenderTarget | null;
  _quadMesh?: { material?: THREE.Material & { fragmentNode?: Node; needsUpdate?: boolean } };
  dispose?: () => void;
};

/**
 * Node-based HDR Post-Processing Pipeline built on `THREE.RenderPipeline` (`three@0.188.0`).
 */
interface VelocityResetTrack {
  epoch: number;
  resetFrameId: number;
}

/**
 * Per-object velocity node synced with TAA's unjittered projection matrix and
 * hero skinning / slot-reuse velocity reset signals (`resetVelocityFrame` / `velocityResetEpoch`).
 */
export class EngineVelocityNode extends VelocityNode {
  private readonly _resetTrack = new WeakMap<THREE.Object3D, VelocityResetTrack>();

  public override update(frame: NodeFrame): boolean | undefined {
    this.projectionMatrix = (
      tslVelocity as unknown as { projectionMatrix: THREE.Matrix4 | null }
    ).projectionMatrix;
    super.update(frame);

    const obj = frame.object;
    if (!obj) return undefined;
    const ud = obj.userData as Record<string, unknown> | undefined;
    if (!ud) return undefined;

    const epoch = typeof ud.velocityResetEpoch === 'number' ? ud.velocityResetEpoch : 0;
    const flagReset = ud.resetVelocityFrame === true || ud.velocityReset === true;
    let tracked = this._resetTrack.get(obj);
    if (!tracked) {
      tracked = { epoch, resetFrameId: flagReset ? frame.frameId : -1 };
      this._resetTrack.set(obj, tracked);
      if (flagReset) {
        this.snapPreviousWorldMatrix(obj);
      }
      return undefined;
    }

    if (epoch !== tracked.epoch || flagReset) {
      tracked.epoch = epoch;
      tracked.resetFrameId = frame.frameId;
      this.snapPreviousWorldMatrix(obj);
    }
    return undefined;
  }

  private snapPreviousWorldMatrix(obj: THREE.Object3D): void {
    const mat = this.previousModelWorldMatrix.value as THREE.Matrix4 | null | undefined;
    if (mat && typeof mat.copy === 'function') {
      mat.copy(obj.matrixWorld);
    }
  }
}

/**
 * Shared opaque pre-pass node supporting packed normal/PBR + velocity MRT and
 * single-RT Static-Occluder-First Current-Frame Dual Hi-Z (Pass 2a -> Hi-Z Far -> cull -> Pass 2b -> Hi-Z Near).
 */
export class EngineOpaquePrePassNode extends PassNode {
  public hiZPyramid: HiZPyramidSystem | null = null;
  public hiZOcclusionEnabled = false;
  public indirectCuller: CohortIndirectCuller | null = null;
  public taaNode: EngineTaaNode | null = null;
  public onHiZViewUpdated: ((view: SharedHiZPyramidView | null) => void) | null = null;

  private readonly _pass2aLayers = new THREE.Layers();
  private readonly _hiddenStaticScratch: THREE.Object3D[] = [];
  private readonly _traverseStack: THREE.Object3D[] = [];
  private readonly _savedProjScratch = new THREE.Matrix4();
  private readonly _savedProjInvScratch = new THREE.Matrix4();

  public override dispose(): void {
    this.lighting?.dispose();
    this.lighting = null;
    super.dispose();
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer as WebGPURenderer | null | undefined;
    const scene = this.scene as THREE.Scene & { backgroundNode?: Node | null };
    if (!renderer || !scene) {
      return super.updateBefore(frame);
    }

    const origBg = scene.background;
    const origBgNode = scene.backgroundNode;
    scene.background = null;
    scene.backgroundNode = null;

    try {
      const canRunStaticFirst =
        this.hiZOcclusionEnabled &&
        this.hiZPyramid !== null &&
        this.indirectCuller !== null &&
        this.indirectCuller.isSupported;

      if (!canRunStaticFirst) {
        this.autoClear = true;
        this.autoClearColor = true;
        this.autoClearDepth = true;
        this.autoClearStencil = true;
        this.setLayers(null as unknown as THREE.Layers);
        const res = super.updateBefore(frame);
        if (this.hiZPyramid && this.hiZPyramid.isNearActive && this.renderTarget.depthTexture) {
          const rtW = Math.max(1, this.renderTarget.width);
          const rtH = Math.max(1, this.renderTarget.height);
          this.hiZPyramid.setReversedDepthBuffer(
            Boolean((renderer as { reversedDepthBuffer?: boolean }).reversedDepthBuffer),
          );
          this.hiZPyramid.updateNearFromDepth(
            this.renderTarget.depthTexture,
            renderer,
            rtW,
            rtH,
          );
          this.onHiZViewUpdated?.(this.hiZPyramid.getSharedView());
        }
        return res;
      }

      const hiZ = this.hiZPyramid!;
      this.autoClear = true;
      this.autoClearColor = true;
      this.autoClearDepth = true;
      this.autoClearStencil = true;
      this._pass2aLayers.set(STATIC_OCCLUDER_LAYER);
      this.setLayers(this._pass2aLayers);

      // Pass 2a: Static BatchedMesh occluders ONLY (clears depth + packed MRT cleanly)
      super.updateBefore(frame);

      const rtW = Math.max(1, this.renderTarget.width);
      const rtH = Math.max(1, this.renderTarget.height);
      hiZ.setReversedDepthBuffer(
        Boolean((renderer as { reversedDepthBuffer?: boolean }).reversedDepthBuffer),
      );
      hiZ.updateFarFromDepth(this.renderTarget.depthTexture, renderer, rtW, rtH);
      const sharedView = hiZ.getSharedView();
      this.indirectCuller?.setHiZPyramidView(sharedView);

      // Restore unjittered camera projection around frustum + Hi-Z occlusion dispatch
      const hadJitter = this.taaNode !== null;
      if (hadJitter) {
        this._savedProjScratch.copy(this.camera.projectionMatrix);
        this._savedProjInvScratch.copy(this.camera.projectionMatrixInverse);
        const unjittered = getUnjitteredProjectionMatrix(this.camera);
        this.camera.projectionMatrix.copy(unjittered);
        this.camera.projectionMatrixInverse.copy(unjittered).invert();
      }
      try {
        this.indirectCuller!.dispatch(this.camera, renderer, sharedView);
        this.onHiZViewUpdated?.(sharedView);
      } finally {
        if (hadJitter) {
          this.camera.projectionMatrix.copy(this._savedProjScratch);
          this.camera.projectionMatrixInverse.copy(this._savedProjInvScratch);
        }
      }

      // Pass 2b: Dynamic opaques into the SAME prepass RenderTarget without clearing or redrawing static occluders
      this.collectAndHideStaticOccluders(scene);
      const prevTarget = renderer.getRenderTarget();
      const prevMrt = renderer.getMRT();
      const prevAutoClear = renderer.autoClear;
      const prevAutoClearColor = renderer.autoClearColor;
      const prevAutoClearDepth = renderer.autoClearDepth;
      const prevAutoClearStencil = renderer.autoClearStencil;
      const prevTransparent = renderer.transparent;
      const prevOpaque = renderer.opaque;
      const prevLighting = renderer.lighting;
      const prevMask = this.camera.layers.mask;
      const prevContext = renderer.contextNode;
      const prevOverride = scene.overrideMaterial;

      try {
        if (this.overrideMaterial !== null) {
          scene.overrideMaterial = this.overrideMaterial;
        }
        renderer.setRenderTarget(this.renderTarget);
        renderer.setMRT(this.getMRT());
        renderer.autoClear = false;
        renderer.autoClearColor = false;
        renderer.autoClearDepth = false;
        renderer.autoClearStencil = false;
        renderer.transparent = false;
        renderer.opaque = true;
        if (this.lighting !== null) {
          renderer.lighting = this.lighting;
        }
        const passInternal = this as unknown as {
          _getContextNode?: (r: WebGPURenderer) => unknown;
        };
        if (this.contextNode !== null && typeof passInternal._getContextNode === 'function') {
          renderer.contextNode = passInternal._getContextNode(renderer) as never;
        }
        this.camera.layers.set(0);
        renderer.render(scene, this.camera);
      } finally {
        this.restoreHiddenStaticOccluders();
        this.camera.layers.mask = prevMask;
        scene.overrideMaterial = prevOverride;
        renderer.setRenderTarget(prevTarget);
        renderer.setMRT(prevMrt);
        renderer.autoClear = prevAutoClear;
        renderer.autoClearColor = prevAutoClearColor;
        renderer.autoClearDepth = prevAutoClearDepth;
        renderer.autoClearStencil = prevAutoClearStencil;
        renderer.transparent = prevTransparent;
        renderer.opaque = prevOpaque;
        renderer.lighting = prevLighting;
        renderer.contextNode = prevContext;
      }

      if (hiZ.isNearActive && this.renderTarget.depthTexture) {
        hiZ.updateNearFromDepth(this.renderTarget.depthTexture, renderer, rtW, rtH);
        this.onHiZViewUpdated?.(hiZ.getSharedView());
      }
      return undefined;
    } finally {
      this.setLayers(null as unknown as THREE.Layers);
      this.autoClear = true;
      this.autoClearColor = true;
      this.autoClearDepth = true;
      this.autoClearStencil = true;
      scene.background = origBg;
      scene.backgroundNode = origBgNode;
    }
  }

  private collectAndHideStaticOccluders(root: THREE.Object3D): void {
    this._hiddenStaticScratch.length = 0;
    this._traverseStack.length = 0;
    this._traverseStack.push(root);
    while (this._traverseStack.length > 0) {
      const obj = this._traverseStack.pop()!;
      if (obj.layers.isEnabled(STATIC_OCCLUDER_LAYER) && obj.layers.isEnabled(0)) {
        obj.layers.disable(0);
        this._hiddenStaticScratch.push(obj);
      }
      const children = obj.children;
      for (let i = 0; i < children.length; i++) {
        this._traverseStack.push(children[i]!);
      }
    }
  }

  private restoreHiddenStaticOccluders(): void {
    for (let i = 0; i < this._hiddenStaticScratch.length; i++) {
      this._hiddenStaticScratch[i]!.layers.enable(0);
    }
    this._hiddenStaticScratch.length = 0;
  }
}

function createPackedOpaquePrePassMrt(includeVelocity: boolean): {
  readonly mrtNode: ReturnType<typeof mrt>;
  readonly velocityNode: EngineVelocityNode | null;
} {
  const packedOutput = Fn((_: unknown, builder: NodeBuilder) => {
    const mat = (builder as unknown as { material?: THREE.Material }).material as
      | (THREE.Material & {
          isMeshStandardMaterial?: boolean;
          isMeshStandardNodeMaterial?: boolean;
          isMeshPhysicalMaterial?: boolean;
          isMeshPhysicalNodeMaterial?: boolean;
          roughnessNode?: Node | null;
          metalnessNode?: Node | null;
        })
      | undefined;
    const isPbr = Boolean(
      mat &&
        (mat.isMeshStandardMaterial ||
          mat.isMeshStandardNodeMaterial ||
          mat.isMeshPhysicalMaterial ||
          mat.isMeshPhysicalNodeMaterial),
    );
    const packedNormal = packNormalToOctahedral(normalView);
    if (!isPbr) {
      return vec4(packedNormal, float(1.0), float(0.0));
    }
    const rawRoughness = mat?.roughnessNode
      ? float(mat.roughnessNode as unknown as Parameters<typeof float>[0])
      : materialRoughness;
    const rawMetalness = mat?.metalnessNode
      ? float(mat.metalnessNode as unknown as Parameters<typeof float>[0])
      : materialMetalness;
    return vec4(
      packedNormal,
      clamp(rawRoughness, float(0.0), float(1.0)),
      clamp(rawMetalness, float(0.0), float(1.0)),
    );
  })();

  if (includeVelocity) {
    const velocityNode = new EngineVelocityNode();
    const mrtNode = mrt({
      output: packedOutput,
      velocity: vec2(velocityNode),
    });
    mrtNode.setClearColor('output', new THREE.Color(0, 0, 1), 0);
    mrtNode.setClearColor('velocity', 0x000000, 0);
    return { mrtNode, velocityNode };
  }

  const mrtNode = mrt({ output: packedOutput });
  mrtNode.setClearColor('output', new THREE.Color(0, 0, 1), 0);
  return { mrtNode, velocityNode: null };
}

function createDisabledPassLighting(renderer: WebGPURenderer): PassNode['lighting'] {
  const baseLighting = (
    renderer as unknown as {
      lighting?: { constructor?: new () => NonNullable<PassNode['lighting']> };
    }
  ).lighting;
  const LightingCtor = baseLighting?.constructor;
  if (typeof LightingCtor !== 'function') return null;
  const disabled = new LightingCtor();
  disabled.enabled = false;
  return disabled;
}

function resolveEffectiveAaMode(
  quality: QualityPreset,
  isWebGPU: boolean,
  isCompatMode: boolean,
  requested: AaMode | undefined,
  enableFxaaLegacy: boolean | undefined,
): AaMode {
  if (requested === undefined) {
    return enableFxaaLegacy === false ? 'none' : quality === 'high-60hz' ? 'smaa' : 'fxaa';
  }
  if (requested === 'taa' || requested === 'taau') {
    if (quality === 'mobile-balanced') return 'fxaa';
    if (!isWebGPU || isCompatMode) return 'smaa';
    return requested;
  }
  return requested;
}

export class EnginePostPipeline {
  private readonly renderer: WebGPURenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.Camera;
  private readonly quality: QualityPreset;
  private readonly webgpuBackend: boolean;
  private readonly compatMode: boolean;
  private readonly pipeline: RenderPipeline;
  private readonly scenePass: PassNode;
  private readonly hudOverlay: ZeroGcTelemetryHud | null;
  private readonly gtaoSamplesConfig: number | undefined;
  private gtaoRadiusConfig: number | undefined;
  private gtaoThicknessConfig: number | undefined;
  private gtaoScaleConfig: number | undefined;
  private readonly gtaoTemporalConfig: boolean | undefined;
  private readonly enableGtaoBentFactor: boolean;
  private giEnabled: boolean;
  private giIntensityConfig: number;
  private giRadiusConfig: number;
  private giThicknessConfig: number;
  private giSlicesConfig: number;
  private giStepsConfig: number;
  private giBackfaceLightingConfig: number;
  private giMaxLuminanceConfig: number;
  private giTemporalAlphaConfig: number;
  private ssaoRadiusConfig: number | undefined;
  private ssaoIntensityConfig: number | undefined;
  private ssaoBiasConfig: number | undefined;
  private contactShadowMaxDistConfig: number | undefined;
  private contactShadowThicknessConfig: number | undefined;
  private contactShadowIntensityConfig: number | undefined;
  private godraysModeConfig: GodraysMode;
  private godraysIntensityConfig: number;
  private godraysMaxDistanceConfig: number;
  private godraysMieGConfig: number;
  private godraysFogDensityConfig: number;
  private localVolumetricIntensityConfig: number;
  private localVolumetricFogDensityConfig: number;
  private localVolumetricMaxDistanceConfig: number;
  private ssrIntensityConfig: number;
  private ssrMaxDistanceConfig: number;
  private ssrMaxRoughnessConfig: number;
  private ssrThicknessConfig: number;
  private ssrMaxStepsConfig: number;
  private taaRenderScaleConfig: number;
  private taaHistoryWeightConfig: number | undefined;
  private taaMipBiasConfig: number | undefined;
  private enableHiZOcclusionConfig: boolean | 'auto';
  private hiZMinInstancesConfig: number;
  private activeIndirectInstancesCount: number;
  private indirectCuller: CohortIndirectCuller | null;
  private onBeforeSceneRender: (() => void) | undefined;
  private rcasSharpnessConfig: number;
  private readonly sunLight: THREE.DirectionalLight | null;

  private readonly uWhiteBalance = uniform(new THREE.Vector3(1, 1, 1));
  private readonly uCdlSlope = uniform(new THREE.Vector3(1, 1, 1));
  private readonly uCdlOffset = uniform(new THREE.Vector3(0, 0, 0));
  private readonly uCdlPower = uniform(new THREE.Vector3(1, 1, 1));
  private readonly uCdlSaturation = uniform(1.0);
  private readonly uVignette = uniform(0.0);
  private readonly uVignetteSmoothness = uniform(0.45);
  private readonly uLutIntensity = uniform(1.0);
  private readonly uTaaMipScale = uniform(1.0);
  private readonly uTaaDataMipScale = uniform(1.0);
  private readonly uTaaRenderScaleInv = uniform(1.0);

  private opaquePrePassNode: EngineOpaquePrePassNode | null = null;
  private opaquePrePassHasNormals = false;
  private opaquePrePassHasVelocity = false;
  private gtaoEnabled: boolean;
  private ssaoEnabled: boolean;
  private contactShadowsEnabled: boolean;
  private ssrEnabled: boolean;
  private godraysEnabled: boolean;
  private localVolumetricEnabled: boolean;
  private softParticlesDepthRequested: boolean;

  private aoNode: GTAONode | null = null;
  private aoBlurNode: DepthAwareAoBlurNode | null = null;
  private gtaoSsilvbNode: EngineGtaoSsilvbNode | null = null;
  private blueNoiseTexture: THREE.DataTexture | null = null;
  private ssaoNode: WebGlSsaoNode | null = null;
  private contactShadowsNode: ContactShadowsNode | null = null;
  private hiZPyramid: HiZPyramidSystem | null = null;
  private prevHdrPyramid: PrevHdrPyramidNode | null = null;
  private prevHdrCaptureFrozen = false;
  private ssrNode: EngineHiZSsrNode | null = null;
  private taaNode: EngineTaaNode | null = null;
  private preTaaRtt: RttNodeHandle | null = null;
  private godraysNode: EngineGodraysNode | null = null;
  private localVolumetricNode: MacklinLocalVolumetricNode | null = null;
  private rcasNode: EngineRcasNode | null = null;

  private readonly bloomMode: BloomMode;
  private readonly bloomNode: DualKawaseBloomNode | BloomNode | null;
  private ldrBaseOutputNode: Node;
  private lutTexture: THREE.Data3DTexture | null = null;
  private lutSize = 32;
  private lutTextureNode: ReturnType<typeof texture3D> | null = null;
  private lutNode: Lut3DNode | null = null;

  private readonly aaMode: AaMode;
  private readonly fxaaInputRtt: RttNodeHandle | null = null;
  private readonly fxaaNode: (Node & { textureNode?: { dispose?: () => void }; dispose?: () => void }) | null = null;
  private smaaInputRtt: RttNodeHandle | null = null;
  private smaaNode: EngineSmaaNode | null = null;
  private readonly fxaaEnabled: boolean;
  private readonly onPostRebuild: (() => void) | undefined;
  private _postRebuildMissCount = 0;
  private _constructed = false;

  public static async preloadPassesAsync(needs: {
    readonly smaa?: boolean;
    readonly godrays?: boolean;
    readonly ssr?: boolean;
    readonly ssilvb?: boolean;
  }): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    if (needs.smaa) tasks.push(loadSmaaPassModuleAsync());
    if (needs.godrays) tasks.push(loadGodraysPassModuleAsync());
    if (needs.ssr) tasks.push(loadHiZSsrPassModuleAsync());
    if (needs.ssilvb) tasks.push(loadGtaoSsilvbPassModuleAsync());
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private activeToneMappingMode: ToneMappingMode;
  private gtaoNormalPrepass = false;
  private gtaoSamplesCount = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private readonly _renderSizeScratch = new THREE.Vector2();
  private readonly _prevCamPos = new THREE.Vector3();
  private readonly _prevCamFwd = new THREE.Vector3();
  private readonly _scratchCamPos = new THREE.Vector3();
  private readonly _scratchCamFwd = new THREE.Vector3();
  private hasPrevCamPose = false;
  private disposed = false;

  constructor(
    renderer: WebGPURenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    config?: PostPipelineConfig,
  ) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;

    const quality = config?.quality ?? 'competitive-120hz';
    const isWebGPU = config?.isWebGPU ?? true;
    const compatMode = Boolean(
      config?.isCompatMode ??
        (renderer as { backend?: { compatibilityMode?: boolean } }).backend?.compatibilityMode,
    );
    this.quality = quality;
    this.webgpuBackend = isWebGPU;
    this.compatMode = compatMode;
    this.hudOverlay = config?.hudOverlay ?? null;
    this.gtaoSamplesConfig = config?.gtaoSamples;
    this.gtaoRadiusConfig = config?.gtaoRadius;
    this.gtaoThicknessConfig = config?.gtaoThickness;
    this.gtaoScaleConfig = config?.gtaoScale;
    this.gtaoTemporalConfig = config?.enableGtaoTemporalFiltering;
    this.enableGtaoBentFactor = config?.enableGtaoBentFactor ?? true;
    this.giIntensityConfig = Math.max(
      0,
      Math.min(3, safeFinite(config?.giIntensity, SSILVB_DEFAULT_INTENSITY)),
    );
    this.giRadiusConfig = Math.max(
      0.25,
      Math.min(16, safeFinite(config?.giRadius, SSILVB_DEFAULT_RADIUS)),
    );
    this.giThicknessConfig = Math.max(
      0.05,
      Math.min(4, safeFinite(config?.giThickness, SSILVB_DEFAULT_THICKNESS)),
    );
    this.giSlicesConfig = Math.max(
      1,
      Math.min(
        4,
        Math.round(
          safeFinite(
            config?.giSlices,
            quality === 'competitive-120hz' ? 1 : SSILVB_DEFAULT_SLICE_COUNT,
          ),
        ),
      ),
    );
    this.giStepsConfig = Math.max(
      2,
      Math.min(8, Math.round(safeFinite(config?.giSteps, SSILVB_DEFAULT_STEP_COUNT))),
    );
    this.giBackfaceLightingConfig = Math.max(
      0,
      Math.min(1, safeFinite(config?.giBackfaceLighting, SSILVB_DEFAULT_BACKFACE_LIGHTING)),
    );
    this.giMaxLuminanceConfig = Math.max(
      1,
      Math.min(16, safeFinite(config?.giMaxLuminance, SSILVB_DEFAULT_MAX_LUMINANCE)),
    );
    this.giTemporalAlphaConfig = Math.max(
      0.04,
      Math.min(1, safeFinite(config?.giTemporalAlpha, SSILVB_DEFAULT_TEMPORAL_ALPHA)),
    );
    this.ssaoRadiusConfig = config?.ssaoRadius;
    this.ssaoIntensityConfig = config?.ssaoIntensity;
    this.ssaoBiasConfig = config?.ssaoBias;
    this.contactShadowMaxDistConfig = config?.contactShadowMaxDistance;
    this.contactShadowThicknessConfig = config?.contactShadowThickness;
    this.contactShadowIntensityConfig = config?.contactShadowIntensity;
    this.sunLight = config?.sunLight ?? null;

    this.godraysModeConfig =
      config?.godraysMode ??
      (isWebGPU && quality === 'high-60hz' ? 'raymarch' : 'radial');
    this.godraysIntensityConfig = Math.max(0, safeFinite(config?.godraysIntensity, 1.0));
    this.godraysMaxDistanceConfig = Math.max(
      1,
      safeFinite(config?.godraysMaxDistance, GODRAYS_DEFAULT_MAX_DISTANCE),
    );
    this.godraysMieGConfig = Math.max(
      -0.99,
      Math.min(0.99, safeFinite(config?.godraysMieG, GODRAYS_DEFAULT_MIE_G)),
    );
    this.godraysFogDensityConfig = Math.max(
      0,
      safeFinite(config?.godraysFogDensity, GODRAYS_DEFAULT_DENSITY),
    );
    this.localVolumetricIntensityConfig = Math.max(
      0,
      safeFinite(config?.localVolumetricIntensity, 1.0),
    );
    this.localVolumetricFogDensityConfig = Math.max(
      0,
      safeFinite(config?.localVolumetricFogDensity, GODRAYS_DEFAULT_DENSITY),
    );
    this.localVolumetricMaxDistanceConfig = Math.max(
      1,
      safeFinite(config?.localVolumetricMaxDistance, GODRAYS_DEFAULT_MAX_DISTANCE),
    );
    this.ssrIntensityConfig = Math.max(
      0,
      safeFinite(config?.ssrIntensity, SSR_DEFAULT_INTENSITY),
    );
    this.ssrMaxDistanceConfig = Math.max(
      0.5,
      safeFinite(config?.ssrMaxDistance, SSR_DEFAULT_MAX_DISTANCE),
    );
    this.ssrMaxRoughnessConfig = Math.max(
      0.01,
      Math.min(1.0, safeFinite(config?.ssrMaxRoughness, SSR_DEFAULT_MAX_ROUGHNESS)),
    );
    this.ssrThicknessConfig = Math.max(
      0.01,
      safeFinite(config?.ssrThickness, SSR_DEFAULT_THICKNESS),
    );
    this.ssrMaxStepsConfig = Math.max(
      4,
      Math.floor(safeFinite(config?.ssrMaxSteps, SSR_DEFAULT_MAX_STEPS)),
    );
    this.enableHiZOcclusionConfig = config?.enableHiZOcclusion ?? 'auto';
    this.hiZMinInstancesConfig = Math.max(
      1,
      Math.floor(safeFinite(config?.hiZMinInstances, HIZ_DEFAULT_MIN_INSTANCES)),
    );
    this.activeIndirectInstancesCount = Math.max(
      0,
      Math.floor(safeFinite(config?.activeIndirectInstances, 0)),
    );
    this.indirectCuller = config?.indirectCuller ?? null;
    this.onBeforeSceneRender = config?.onBeforeSceneRender;
    this.onPostRebuild = config?.onPostRebuild;

    this.rcasSharpnessConfig = Math.max(
      0,
      Math.min(RCAS_MAX_SHARPEN, safeFinite(config?.rcasSharpness, 0)),
    );

    const enableBloom = config?.enableBloom ?? quality !== 'mobile-balanced';
    this.bloomMode = config?.bloomMode ?? 'dual';
    this.aaMode = resolveEffectiveAaMode(
      quality,
      isWebGPU,
      compatMode,
      config?.aaMode,
      config?.enableFxaa,
    );
    this.fxaaEnabled = this.aaMode === 'fxaa';
    this.taaRenderScaleConfig =
      this.aaMode === 'taau'
        ? Math.max(
            TAAU_MIN_RENDER_SCALE,
            Math.min(
              TAAU_MAX_RENDER_SCALE,
              safeFinite(config?.taaRenderScale, TAAU_DEFAULT_RENDER_SCALE),
            ),
          )
        : 1.0;
    this.taaHistoryWeightConfig = config?.taaHistoryWeight;
    this.taaMipBiasConfig = config?.taaMipBias;

    this.gtaoEnabled = config?.enableGtao ?? (isWebGPU ? quality !== 'mobile-balanced' : false);
    this.giEnabled = this.isGiEligible() && Boolean(config?.enableGi);
    this.ssaoEnabled =
      config?.enableSsao ?? (!isWebGPU && !this.gtaoEnabled && quality === 'high-60hz');
    this.contactShadowsEnabled =
      Boolean(this.sunLight) &&
      (config?.enableContactShadows ?? (isWebGPU && quality === 'high-60hz'));
    this.ssrEnabled = this.isSsrEligible() && Boolean(config?.enableSsr);
    this.godraysEnabled = Boolean(config?.enableGodrays);
    this.localVolumetricEnabled = Boolean(config?.enableLocalVolumetric);
    this.softParticlesDepthRequested = Boolean(config?.softParticlesDepthRequested);

    const tmMode = config?.toneMapping ?? 'agx';
    this.activeToneMappingMode = tmMode;
    renderer.toneMapping = TONE_MAPPING_MAP[tmMode] ?? THREE.AgXToneMapping;
    renderer.toneMappingExposure = config?.exposure ?? 1.05;

    if (config?.whiteBalance) {
      this.setWhiteBalance(
        config.whiteBalance[0],
        config.whiteBalance[1],
        config.whiteBalance[2],
      );
    }
    if (config?.colorGrading) {
      this.setColorGrading(config.colorGrading);
    }
    if (config?.lutTexture) {
      this.lutTexture = config.lutTexture;
      this.lutSize = Math.max(2, Math.floor(config.lutSize ?? (config.lutTexture.image?.width || 32)));
      this.lutTextureNode = texture3D(config.lutTexture);
    }

    this.pipeline = new RenderPipeline(renderer);
    // Must be false so `renderOutput()` runs explicitly BEFORE CDL + LUT + Vignette + AA
    this.pipeline.outputColorTransform = false;

    this.scenePass = pass(scene, camera);
    this.syncPrePassAndContextEffects(true);

    const balancedHdr = this.buildBalancedHdrNode();

    let hdrNode: Node = balancedHdr;
    if (enableBloom) {
      const strength = config?.bloomStrength ?? 0.32;
      const radius = config?.bloomRadius ?? 0.38;
      const threshold = config?.bloomThreshold ?? 0.88;
      const smoothWidth = Math.max(1e-4, config?.bloomSmoothWidth ?? DEFAULT_BLOOM_SMOOTH_WIDTH);
      if (this.bloomMode === 'legacy') {
        const legacyBloom = bloom(balancedHdr as unknown as Node<'vec4'>, strength, radius, threshold);
        legacyBloom.smoothWidth.value = smoothWidth;
        this.bloomNode = legacyBloom;
      } else {
        this.bloomNode = dualKawaseBloom(balancedHdr, strength, radius, threshold, {
          mipCount: quality === 'mobile-balanced' ? DUAL_BLOOM_MOBILE_MIPS : DUAL_BLOOM_DESKTOP_MIPS,
          smoothWidth,
        });
      }
      hdrNode = (balancedHdr as unknown as { add: (n: Node) => Node }).add(this.bloomNode);
    } else {
      this.bloomNode = null;
    }

    this.ldrBaseOutputNode = renderOutput(hdrNode);

    const lookOutput = this.buildLookNode();
    let postAaOutput: Node = lookOutput;
    if (this.aaMode === 'smaa') {
      if (cachedSmaaPassModule) {
        const smaaInputRtt = rtt(lookOutput, null, null, {
          type: THREE.UnsignedByteType,
          depthBuffer: false,
        }) as unknown as RttNodeHandle;
        this.smaaInputRtt = smaaInputRtt;
        const smaaNode = cachedSmaaPassModule.engineSmaa(smaaInputRtt as unknown as TextureNode);
        this.smaaNode = smaaNode;
        postAaOutput = smaaNode;
      } else {
        void loadSmaaPassModuleAsync().then(() => {
          if (!this.disposed && this.aaMode === 'smaa' && !this.smaaNode) {
            this.rebuildOutputGraph();
          }
        });
      }
    } else if (this.aaMode === 'fxaa') {
      const fxaaInputRtt = rtt(lookOutput, null, null, { depthBuffer: false }) as unknown as RttNodeHandle;
      this.fxaaInputRtt = fxaaInputRtt;
      const fxaaNode = fxaa(fxaaInputRtt) as unknown as NonNullable<EnginePostPipeline['fxaaNode']>;
      this.fxaaNode = fxaaNode;
      postAaOutput = fxaaNode;
    }
    const finalLdrOutput = createRcasPassNode(postAaOutput, this.rcasSharpnessConfig);
    this.rcasNode = finalLdrOutput instanceof EngineRcasNode ? finalLdrOutput : null;
    this.pipeline.outputNode = this.hudOverlay
      ? this.hudOverlay.composeOverLdrNode(finalLdrOutput)
      : finalLdrOutput;
    this.pipeline.needsUpdate = true;
    this._constructed = true;
  }

  private buildBalancedHdrNode(): Node<'vec4'> {
    const taaActive = this.taaNode !== null && this.isTaaMode();
    const renderScale = taaActive ? this.getEffectiveTaaRenderScale() : 1.0;
    const sceneColor = this.scenePass.getTextureNode('output') as unknown as Node<'vec4'>;
    let balancedHdr = vec4(
      sceneColor.rgb.mul(this.uWhiteBalance),
      sceneColor.a,
    ) as unknown as Node<'vec4'>;

    if (this.ssaoEnabled && this.opaquePrePassNode) {
      const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
      const ssao = this.ssaoNode ?? createWebGlSsao(depthTexNode, this.camera);
      ssao.setDepthNode(depthTexNode);
      if (this.ssaoRadiusConfig !== undefined) {
        ssao.radius.value = Math.max(0.05, safeFinite(this.ssaoRadiusConfig, ssao.radius.value));
      }
      if (this.ssaoIntensityConfig !== undefined) {
        ssao.intensity.value = Math.max(
          0,
          safeFinite(this.ssaoIntensityConfig, ssao.intensity.value),
        );
      }
      if (this.ssaoBiasConfig !== undefined) {
        ssao.bias.value = Math.max(0, safeFinite(this.ssaoBiasConfig, ssao.bias.value));
      }
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        ssao.setSize(this.lastWidth, this.lastHeight);
      }
      this.ssaoNode = ssao;
      balancedHdr = applySsaoPostScenePassHdr(
        balancedHdr,
        ssao.getTextureNode(),
        depthTexNode,
        this.camera,
      );
    } else {
      this.ssaoNode?.dispose();
      this.ssaoNode = null;
      this.ssaoEnabled = false;
    }

    if (this.godraysEnabled && this.opaquePrePassNode) {
      if (cachedGodraysPassModule) {
        const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
        const gr =
          this.godraysNode ??
          cachedGodraysPassModule.createEngineGodrays(depthTexNode, this.camera, this.sunLight, {
            mode: this.godraysModeConfig,
            intensity: this.godraysIntensityConfig,
            maxDistance: this.godraysMaxDistanceConfig,
            mieG: this.godraysMieGConfig,
            fogDensity: this.godraysFogDensityConfig,
            resolutionScale: GODRAYS_RESOLUTION_SCALE * renderScale,
          });
        if (gr.depthNode !== depthTexNode) {
          gr.setDepthNode(depthTexNode);
        }
        gr.resolutionScale = Math.max(0.125, Math.min(0.5, GODRAYS_RESOLUTION_SCALE * renderScale));
        gr.setMode(this.godraysModeConfig);
        gr.intensity.value = this.godraysIntensityConfig;
        gr.maxDistance.value = this.godraysMaxDistanceConfig;
        gr.mieG.value = this.godraysMieGConfig;
        gr.fogDensity.value = this.godraysFogDensityConfig;
        if (this.lastWidth > 0 && this.lastHeight > 0) {
          gr.setSize(this.lastWidth, this.lastHeight);
        }
        this.godraysNode = gr;
        balancedHdr = cachedGodraysPassModule.applyGodraysAdditive(
          balancedHdr,
          gr.getTextureNode(),
          depthTexNode,
          this.camera,
        );
      } else {
        void loadGodraysPassModuleAsync().then(() => {
          if (!this.disposed && this.godraysEnabled && !this.godraysNode) {
            this.syncPrePassAndContextEffects(true);
            this.rebuildHdrAndOutputGraph();
          }
        });
      }
    } else {
      this.godraysNode?.dispose();
      this.godraysNode = null;
      this.godraysEnabled = false;
    }

    if (this.localVolumetricEnabled && this.opaquePrePassNode) {
      if (cachedGodraysPassModule) {
        const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
        const lv =
          this.localVolumetricNode ??
          cachedGodraysPassModule.createMacklinLocalVolumetricNode(depthTexNode, this.camera, {
            intensity: this.localVolumetricIntensityConfig,
            fogDensity: this.localVolumetricFogDensityConfig,
            maxDistance: this.localVolumetricMaxDistanceConfig,
            uvNode: screenUV as unknown as Node<'vec2'>,
          });
        if (lv.depthNode !== depthTexNode) {
          lv.depthNode = depthTexNode;
          lv.needsUpdate = true;
        }
        lv.intensity.value = this.localVolumetricIntensityConfig;
        lv.fogDensity.value = this.localVolumetricFogDensityConfig;
        lv.maxDistance.value = this.localVolumetricMaxDistanceConfig;
        this.localVolumetricNode = lv;
        const lvColor = lv as unknown as Node<'vec4'>;
        balancedHdr = vec4(
          balancedHdr.rgb.add(lvColor.rgb),
          balancedHdr.a,
        ) as unknown as Node<'vec4'>;
      } else {
        void loadGodraysPassModuleAsync().then(() => {
          if (!this.disposed && this.localVolumetricEnabled && !this.localVolumetricNode) {
            this.syncPrePassAndContextEffects(true);
            this.rebuildHdrAndOutputGraph();
          }
        });
      }
    } else {
      this.localVolumetricNode?.dispose();
      this.localVolumetricNode = null;
      this.localVolumetricEnabled = false;
    }

    if (taaActive && this.taaNode && this.opaquePrePassNode) {
      const hasPreTaaComposite =
        this.ssaoEnabled || this.godraysEnabled || this.localVolumetricEnabled;
      let beautyInput: TextureNode;
      if (hasPreTaaComposite) {
        const targetRtt =
          this.preTaaRtt ??
          (rtt(balancedHdr, null, null, {
            type: THREE.HalfFloatType,
            depthBuffer: false,
            resolutionScale: renderScale,
          }) as unknown as RttNodeHandle);
        targetRtt.node = balancedHdr;
        targetRtt.textureNeedsUpdate = true;
        if (targetRtt._quadMesh?.material) {
          targetRtt._quadMesh.material.fragmentNode = balancedHdr;
          targetRtt._quadMesh.material.needsUpdate = true;
        }
        (
          targetRtt as unknown as { setResolutionScale?: (s: number) => void }
        ).setResolutionScale?.(renderScale);
        this.preTaaRtt = targetRtt;
        beautyInput = targetRtt as unknown as TextureNode;
      } else {
        this.preTaaRtt?.dispose?.();
        this.preTaaRtt = null;
        beautyInput = this.scenePass.getTextureNode('output') as TextureNode;
      }

      this.taaNode.setInputs({
        beautyNode: beautyInput,
        depthNode: this.opaquePrePassNode.getTextureNode('depth') as TextureNode,
        velocityNode: this.opaquePrePassNode.getTextureNode('velocity') as TextureNode,
        reactiveNode: this.scenePass.getTextureNode(TAA_REACTIVE_MRT_NAME) as TextureNode,
      });

      const taaOut = this.taaNode.getTextureNode() as unknown as Node<'vec4'>;
      if (hasPreTaaComposite) {
        return taaOut;
      }
      return vec4(taaOut.rgb.mul(this.uWhiteBalance), taaOut.a) as unknown as Node<'vec4'>;
    }

    this.preTaaRtt?.dispose?.();
    this.preTaaRtt = null;
    return balancedHdr;
  }

  private rebuildHdrAndOutputGraph(): void {
    const balancedHdr = this.buildBalancedHdrNode();
    let hdrNode: Node = balancedHdr;
    if (this.bloomNode) {
      this.bloomNode.inputNode = balancedHdr;
      hdrNode = (balancedHdr as unknown as { add: (n: Node) => Node }).add(this.bloomNode);
    }
    this.ldrBaseOutputNode = renderOutput(hdrNode);
    this.rebuildOutputGraph();
  }

  private buildLookNode(): Node {
    this.lutNode?.dispose?.();
    this.lutNode = null;

    const ldr = this.ldrBaseOutputNode as unknown as Node<'vec4'>;
    // Clamp RGB >= 0.0 before CDL so negative inputs never NaN `pow()`
    const safeLdr = vec4(max(ldr.rgb, vec3(0.0)), ldr.a);
    const cdlNode = cdl(
      safeLdr,
      this.uCdlSlope,
      this.uCdlOffset,
      this.uCdlPower,
      this.uCdlSaturation,
    );

    let gradedNode: Node<'vec4'> = cdlNode;
    if (this.lutTextureNode) {
      const lut = lut3D(cdlNode, this.lutTextureNode, this.lutSize, this.uLutIntensity);
      this.lutNode = lut;
      gradedNode = lut as unknown as Node<'vec4'>;
    }

    // Fused analytical radial vignette in display-referred space (0 extra passes, 0 textures)
    const centeredUv = screenUV.sub(vec2(0.5, 0.5)).mul(float(1.41421356));
    const radialDist = length(centeredUv);
    const edge0 = float(1.0).sub(max(this.uVignetteSmoothness, float(0.02))).max(float(0.0));
    const vignetteFalloff = smoothstep(edge0, float(1.05), radialDist);
    const vignetteFactor = float(1.0).sub(
      vignetteFalloff.mul(this.uVignette.clamp(float(0.0), float(1.0))),
    );
    return vec4(
      clamp(gradedNode.rgb.mul(vignetteFactor), vec3(0.0), vec3(1.0)),
      gradedNode.a,
    );
  }

  private recordPostRebuild(): void {
    if (!this._constructed || this.disposed) return;
    this._postRebuildMissCount += 1;
    this.onPostRebuild?.();
  }

  public get postRebuildMissCount(): number {
    return this._postRebuildMissCount;
  }

  private rebuildOutputGraph(): void {
    const lookOutput = this.buildLookNode();
    let postAaOutput: Node = lookOutput;
    if (this.aaMode === 'smaa' && (!this.smaaInputRtt || !this.smaaNode) && cachedSmaaPassModule) {
      const smaaInputRtt = rtt(lookOutput, null, null, {
        type: THREE.UnsignedByteType,
        depthBuffer: false,
      }) as unknown as RttNodeHandle;
      this.smaaInputRtt = smaaInputRtt;
      this.smaaNode = cachedSmaaPassModule.engineSmaa(smaaInputRtt as unknown as TextureNode);
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.smaaNode.setSize(this.lastWidth, this.lastHeight);
      }
    }
    const activeRtt =
      this.aaMode === 'smaa'
        ? this.smaaInputRtt
        : this.aaMode === 'fxaa'
          ? this.fxaaInputRtt
          : null;
    const activeAaNode =
      this.aaMode === 'smaa'
        ? this.smaaNode
        : this.aaMode === 'fxaa'
          ? this.fxaaNode
          : null;

    if (activeRtt && activeAaNode) {
      activeRtt.node = lookOutput;
      activeRtt.textureNeedsUpdate = true;
      if (activeRtt._quadMesh?.material) {
        activeRtt._quadMesh.material.fragmentNode = lookOutput;
        activeRtt._quadMesh.material.needsUpdate = true;
      }
      postAaOutput = activeAaNode;
    }

    let finalLdrOutput: Node = postAaOutput;
    if (this.rcasSharpnessConfig <= 1e-4) {
      this.rcasNode?.dispose();
      this.rcasNode = null;
    } else if (this.rcasNode && this.rcasNode.inputNode === postAaOutput) {
      this.rcasNode.setSharpness(this.rcasSharpnessConfig);
      finalLdrOutput = this.rcasNode;
    } else {
      this.rcasNode?.dispose();
      const created = createRcasPassNode(postAaOutput, this.rcasSharpnessConfig);
      this.rcasNode = created instanceof EngineRcasNode ? created : null;
      if (this.rcasNode && this.lastWidth > 0 && this.lastHeight > 0) {
        this.rcasNode.setSize(this.lastWidth, this.lastHeight);
      }
      finalLdrOutput = created;
    }

    this.pipeline.outputNode = this.hudOverlay
      ? this.hudOverlay.composeOverLdrNode(finalLdrOutput)
      : finalLdrOutput;
    this.pipeline.needsUpdate = true;
    this.recordPostRebuild();
  }

  public get renderPipeline(): RenderPipeline {
    return this.pipeline;
  }

  public get currentQuality(): QualityPreset {
    return this.quality;
  }

  public get isWebGPU(): boolean {
    return this.webgpuBackend;
  }

  public getAaMode(): AaMode {
    return this.aaMode;
  }

  public getBloomMode(): BloomMode {
    return this.bloomMode;
  }

  public get isSoftParticlesDepthRequested(): boolean {
    return this.softParticlesDepthRequested;
  }

  public get isFxaaEnabled(): boolean {
    return this.fxaaEnabled;
  }

  public get isSmaaEnabled(): boolean {
    return this.aaMode === 'smaa' && this.smaaNode !== null;
  }

  public get isTaaEnabled(): boolean {
    return this.taaNode !== null && this.isTaaMode();
  }

  public get isSsrEnabled(): boolean {
    return this.ssrNode !== null;
  }

  public get isHiZEnabled(): boolean {
    return this.isHiZActive();
  }

  public get isHiZOcclusionActive(): boolean {
    return this.isHiZOcclusionDemanded();
  }

  public get taaRenderScale(): number {
    return this.isTaaEnabled ? this.getEffectiveTaaRenderScale() : 1.0;
  }

  public get isBloomEnabled(): boolean {
    return this.bloomNode !== null;
  }

  public get bloomSmoothWidth(): number {
    return this.bloomNode ? this.bloomNode.smoothWidth.value : 0;
  }

  public get toneMappingMode(): ToneMappingMode {
    return this.activeToneMappingMode;
  }

  public get isLutBound(): boolean {
    return this.lutTexture !== null;
  }

  public get lookUniforms(): LookUniformsSnapshot {
    return {
      uWhiteBalance: this.uWhiteBalance,
      uCdlSlope: this.uCdlSlope,
      uCdlOffset: this.uCdlOffset,
      uCdlPower: this.uCdlPower,
      uCdlSaturation: this.uCdlSaturation,
      uVignette: this.uVignette,
      uVignetteSmoothness: this.uVignetteSmoothness,
      uLutIntensity: this.uLutIntensity,
    };
  }

  public get isGtaoEnabled(): boolean {
    return this.aoNode !== null || this.gtaoSsilvbNode !== null;
  }

  public get isSsilvbEnabled(): boolean {
    return this.gtaoSsilvbNode !== null && this.gtaoSsilvbNode.isSsilvbActive;
  }

  public get ssilvbNode(): EngineGtaoSsilvbNode | null {
    return this.gtaoSsilvbNode;
  }

  public get isPrevHdrCaptureFrozen(): boolean {
    return this.prevHdrCaptureFrozen;
  }

  /**
   * Freezes or unfreezes post-render `PrevHdrPyramidNode.capture()`.
   * Used by `VisualProofDebugController` during `gbuffer-isolation` so isolated debug output
   * (e.g. `'gi'` / `'indirect-diffuse'`) does not overwrite the `t-1` HDR scene radiance pyramid
   * and cause self-decay to black.
   */
  public setPrevHdrCaptureFrozen(frozen: boolean): void {
    this.prevHdrCaptureFrozen = frozen;
  }

  public get isSsaoEnabled(): boolean {
    return this.ssaoNode !== null;
  }

  public get isContactShadowsEnabled(): boolean {
    return this.contactShadowsNode !== null;
  }

  public get isGodraysEnabled(): boolean {
    return this.godraysNode !== null;
  }

  public get godraysMode(): GodraysMode {
    return this.godraysModeConfig;
  }

  public get isLocalVolumetricEnabled(): boolean {
    return this.localVolumetricNode !== null;
  }

  public get rcasSharpness(): number {
    return this.rcasSharpnessConfig;
  }

  public get hasNormalPrePass(): boolean {
    return this.gtaoNormalPrepass;
  }

  public get gtaoSamples(): number {
    return this.gtaoSamplesCount;
  }

  public get gtaoNode(): GTAONode | null {
    return this.aoNode ?? (this.gtaoSsilvbNode as unknown as GTAONode | null);
  }

  public get blueNoiseLut(): THREE.DataTexture | null {
    return this.blueNoiseTexture;
  }

  public get fxaaRenderTarget(): THREE.RenderTarget | null {
    return this.fxaaInputRtt?.renderTarget ?? null;
  }

  public get smaaRenderTarget(): THREE.RenderTarget | null {
    return this.smaaInputRtt?.renderTarget ?? null;
  }

  public getOpaqueDepthTextureNode(): Node | null {
    return this.opaquePrePassNode ? this.opaquePrePassNode.getTextureNode('depth') : null;
  }

  public getCapabilities(): PostPipelineCapabilities {
    return {
      quality: this.quality,
      isWebGPU: this.webgpuBackend,
      hasNormalPrePass: this.gtaoNormalPrepass,
      isGtaoEnabled: this.isGtaoEnabled,
      isSsilvbEnabled: this.isSsilvbEnabled,
      isBloomEnabled: this.bloomNode !== null,
      isFxaaEnabled: this.fxaaEnabled,
      isSmaaEnabled: this.isSmaaEnabled,
      isTaaEnabled: this.isTaaEnabled,
      isSsrEnabled: this.isSsrEnabled,
      isHiZEnabled: this.isHiZEnabled,
      taaRenderScale: this.taaRenderScale,
      isSsaoEnabled: this.isSsaoEnabled,
      isContactShadowsEnabled: this.isContactShadowsEnabled,
      isGodraysEnabled: this.isGodraysEnabled,
      godraysMode: this.godraysModeConfig,
      isLocalVolumetricEnabled: this.isLocalVolumetricEnabled,
      rcasSharpness: this.rcasSharpnessConfig,
      aaMode: this.aaMode,
      bloomMode: this.bloomMode,
      hasOpaqueDepthPrePass: this.opaquePrePassNode !== null,
    };
  }

  public getGbufferIsolationCapability(
    subMode:
      | 'albedo'
      | 'normal-view'
      | 'depth-linear'
      | 'ao'
      | 'gi'
      | 'indirect-diffuse'
      | 'roughness-metalness'
      | 'cluster-lights',
  ): GbufferIsolationCapability {
    if (subMode === 'normal-view') {
      if (!this.webgpuBackend) {
        return {
          supported: false,
          reason: `MRT normalView unavailable on tier ${this.quality} (webgl2 backend)`,
        };
      }
      if (
        this.quality === 'mobile-balanced' ||
        this.compatMode ||
        !this.opaquePrePassHasNormals
      ) {
        return {
          supported: false,
          reason: `MRT normalView unavailable on tier ${this.quality} (requires Desktop WebGPU with packed normal pre-pass enabled)`,
        };
      }
    }
    if (subMode === 'ao') {
      if (!this.webgpuBackend) {
        return {
          supported: false,
          reason: `MRT normalView / AO isolation unavailable on tier ${this.quality} (webgl2 backend)`,
        };
      }
      if (
        this.quality === 'mobile-balanced' ||
        this.compatMode ||
        !this.gtaoNormalPrepass ||
        (!this.aoNode && !this.gtaoSsilvbNode)
      ) {
        return {
          supported: false,
          reason: `MRT AO isolation unavailable on tier ${this.quality} (requires Desktop WebGPU with GTAO/SSILVB normal pre-pass enabled)`,
        };
      }
    }
    if (subMode === 'gi' || subMode === 'indirect-diffuse') {
      if (
        !this.webgpuBackend ||
        this.quality === 'mobile-balanced' ||
        this.compatMode ||
        !this.isSsilvbEnabled
      ) {
        return {
          supported: false,
          reason: `SSILVB indirect-diffuse unavailable on tier ${this.quality} (requires Desktop WebGPU with post.gi enabled)`,
        };
      }
    }
    return { supported: true };
  }

  public get opaquePrePassNodePublic(): EngineOpaquePrePassNode | null {
    return this.opaquePrePassNode;
  }

  /**
   * Returns active post-processing passes & compute kernels that can be precompiled
   * asynchronously behind the boot loading curtain via `Promise.all(...)`.
   */
  public getActiveWarmupPasses(): ReadonlyArray<PostWarmupPass> {
    if (this.disposed) return [];
    const passes: PostWarmupPass[] = [];
    const pipeline = this.pipeline as unknown as {
      _update?: () => void;
      _quadMesh?: THREE.Object3D;
    };
    const cam = this.camera;

    if (pipeline && typeof pipeline._quadMesh === 'object' && pipeline._quadMesh !== null) {
      passes.push({
        name: 'RenderPipelineOutput',
        compileAsync: async (renderer: WebGPURenderer) => {
          const rAny = renderer as unknown as {
            _initialized?: boolean;
            backend?: { gl?: unknown; device?: unknown };
            compileAsync?: (
              scene: THREE.Object3D,
              camera: THREE.Camera,
              targetScene?: THREE.Scene | null,
            ) => Promise<void>;
          };
          const hasBackend = Boolean(rAny._initialized || rAny.backend?.device || rAny.backend?.gl);
          if (!hasBackend || typeof rAny.compileAsync !== 'function') return;
          pipeline._update?.();
          await rAny.compileAsync.call(renderer, pipeline._quadMesh!, cam);
        },
      });
    }

    if (this.webgpuBackend && this.hiZPyramid) {
      const hiZAny = this.hiZPyramid as unknown as {
        computeNodes?: readonly unknown[];
      };
      if (Array.isArray(hiZAny.computeNodes) && hiZAny.computeNodes.length > 0) {
        const nodes = [...hiZAny.computeNodes];
        passes.push({
          name: 'HiZPyramidCompute',
          compileAsync: async (renderer: WebGPURenderer) => {
            const rAny = renderer as unknown as {
              backend?: { device?: unknown };
              compileComputeAsync?: (computeNodes: unknown[]) => Promise<void>;
            };
            if (!rAny.backend?.device || typeof rAny.compileComputeAsync !== 'function') return;
            await rAny.compileComputeAsync.call(renderer, nodes);
          },
        });
      }
    }

    const maybeCompilablePasses: ReadonlyArray<readonly [string, unknown]> = [
      ['OpaquePrePass', this.opaquePrePassNode],
      ['Gtao', this.aoNode],
      ['GtaoBlur', this.aoBlurNode],
      ['GtaoSsilvb', this.gtaoSsilvbNode],
      ['Ssao', this.ssaoNode],
      ['ContactShadows', this.contactShadowsNode],
      ['Ssr', this.ssrNode],
      ['Taa', this.taaNode],
      ['Godrays', this.godraysNode],
      ['LocalVolumetric', this.localVolumetricNode],
      ['Bloom', this.bloomNode],
      ['Smaa', this.smaaNode],
      ['Rcas', this.rcasNode],
    ];
    for (let i = 0; i < maybeCompilablePasses.length; i++) {
      const [name, node] = maybeCompilablePasses[i]!;
      const compilable = node as { compileAsync?: (r: WebGPURenderer) => Promise<void> } | null;
      if (compilable && typeof compilable.compileAsync === 'function') {
        passes.push({
          name,
          compileAsync: (r) => compilable.compileAsync!(r),
        });
      }
    }

    return passes;
  }

  public getDebugPassNodes(): {
    readonly scenePass: PassNode;
    readonly aoPrePassNode: PassNode | null;
    readonly opaquePrePassNode: PassNode | null;
    readonly aoNode: GTAONode | null;
    readonly aoBlurNode: DepthAwareAoBlurNode | null;
    readonly gtaoSsilvbNode: EngineGtaoSsilvbNode | null;
    readonly ssaoNode: WebGlSsaoNode | null;
    readonly contactShadowsNode: ContactShadowsNode | null;
    readonly smaaNode: EngineSmaaNode | null;
    readonly godraysNode: EngineGodraysNode | null;
    readonly localVolumetricNode: MacklinLocalVolumetricNode | null;
    readonly rcasNode: EngineRcasNode | null;
    readonly hiZPyramid: HiZPyramidSystem | null;
    readonly prevHdrPyramid: PrevHdrPyramidNode | null;
    readonly ssrNode: EngineHiZSsrNode | null;
    readonly taaNode: EngineTaaNode | null;
  } {
    return {
      scenePass: this.scenePass,
      aoPrePassNode: this.opaquePrePassNode,
      opaquePrePassNode: this.opaquePrePassNode,
      aoNode: this.aoNode,
      aoBlurNode: this.aoBlurNode,
      gtaoSsilvbNode: this.gtaoSsilvbNode,
      ssaoNode: this.ssaoNode,
      contactShadowsNode: this.contactShadowsNode,
      smaaNode: this.smaaNode,
      godraysNode: this.godraysNode,
      localVolumetricNode: this.localVolumetricNode,
      rcasNode: this.rcasNode,
      hiZPyramid: this.hiZPyramid,
      prevHdrPyramid: this.prevHdrPyramid,
      ssrNode: this.ssrNode,
      taaNode: this.taaNode,
    };
  }

  /** Estimates resident GPU VRAM allocated for half-res GTAO / SSILVB, depth-aware blur RTs, prepass, and blue-noise LUT. */
  public getGtaoVramBytes(width: number, height: number): number {
    if (!this.aoNode && !this.gtaoSsilvbNode) return 0;
    const w = Math.max(1, Math.floor(safeFinite(width, 0)));
    const h = Math.max(1, Math.floor(safeFinite(height, 0)));
    if (w === 0 || h === 0) return 0;
    const taaActive = this.taaNode !== null && this.isTaaMode();
    const scale = taaActive ? this.getEffectiveTaaRenderScale() : 1.0;
    const inW = scale < 0.9999 ? Math.max(1, Math.floor(w * scale)) : w;
    const inH = scale < 0.9999 ? Math.max(1, Math.floor(h * scale)) : h;
    const inPx = inW * inH;
    const prepassBytes = this.gtaoNormalPrepass
      ? inPx * (8 + 4) + (this.opaquePrePassHasVelocity ? inPx * 4 : 0) // HalfFloat RGBA normals + depth (+ optional velocity)
      : inPx * 4; // Depth only
    if (this.gtaoSsilvbNode) {
      return (
        BLUE_NOISE_LUT_BYTES +
        this.gtaoSsilvbNode.getVramBytes(w, h) +
        prepassBytes
      );
    }
    const hw = Math.max(1, Math.round(w * 0.5 * scale));
    const hh = Math.max(1, Math.round(h * 0.5 * scale));
    const aoRtBytes = hw * hh * 1; // RedFormat UnsignedByte
    const blurRtBytes = hw * hh * 1 * 2; // horizontal + vertical RedFormat UnsignedByte (SOTA-2)
    return BLUE_NOISE_LUT_BYTES + aoRtBytes + blurRtBytes + prepassBytes;
  }

  /** Estimates resident GPU VRAM allocated specifically for `EngineGtaoSsilvbNode` (`0 B` when disabled). */
  public getSsilvbVramBytes(width: number, height: number): number {
    if (!this.gtaoSsilvbNode) return 0;
    return this.gtaoSsilvbNode.getVramBytes(width, height);
  }

  /** Estimates resident GPU VRAM across all EnginePostPipeline targets, LUTs, AA, Bloom, AO, Contact Shadows, Hi-Z, SSR, and TAA. */
  public getPostVramBytes(width: number, height: number): number {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const taaActive = this.taaNode !== null && this.isTaaMode();
    const scale = taaActive ? this.getEffectiveTaaRenderScale() : 1.0;
    const inW = scale < 0.9999 ? Math.max(1, Math.floor(w * scale)) : w;
    const inH = scale < 0.9999 ? Math.max(1, Math.floor(h * scale)) : h;
    const inPx = inW * inH;
    const px = w * h;
    const hw = Math.max(1, Math.round(w * 0.5 * scale));
    const hh = Math.max(1, Math.round(h * 0.5 * scale));

    let total = 0;

    if (this.opaquePrePassNode) {
      total += this.opaquePrePassHasNormals ? inPx * (8 + 4) : inPx * 4;
      if (this.opaquePrePassHasVelocity) {
        total += inPx * 4; // RGFormat HalfFloatType velocity attachment
      }
    }

    if (this.gtaoSsilvbNode) {
      total += BLUE_NOISE_LUT_BYTES + this.gtaoSsilvbNode.getVramBytes(w, h);
    } else if (this.aoNode) {
      total += BLUE_NOISE_LUT_BYTES + hw * hh * 1 + hw * hh * 2;
    }

    if (this.ssaoNode) {
      total += this.ssaoNode.getVramBytes(inW, inH);
    }

    if (this.contactShadowsNode) {
      total += this.contactShadowsNode.getVramBytes(w, h);
    }

    total += this.godraysNode?.getVramBytes(w, h) ?? 0;

    if (this.hiZPyramid) {
      total += this.hiZPyramid.getVramBytes(inW, inH);
    }
    if (this.prevHdrPyramid) {
      total += this.prevHdrPyramid.getVramBytes(inW, inH);
    }
    if (this.ssrNode) {
      total += this.ssrNode.getVramBytes(w, h);
    }
    if (this.taaNode) {
      total += this.taaNode.getVramBytes(w, h);
      total += inPx * 1; // scenePass reactive RedFormat UnsignedByteType
      if (this.preTaaRtt) {
        total += inPx * 8; // preTaaRtt HalfFloat RGBA
      }
    }

    if (this.bloomNode) {
      if (this.bloomNode instanceof DualKawaseBloomNode) {
        total += this.bloomNode.getVramBytes(w, h);
      } else {
        let bw = Math.max(1, Math.floor(w * 0.5));
        let bh = Math.max(1, Math.floor(h * 0.5));
        total += bw * bh * 8;
        for (let i = 0; i < 5; i++) {
          total += bw * bh * 8 * 2;
          bw = Math.max(1, Math.floor(bw / 2));
          bh = Math.max(1, Math.floor(bh / 2));
        }
      }
    }

    if (this.aaMode === 'smaa' && this.smaaNode) {
      total += px * 4; // smaaInputRtt (RGBA8 UnsignedByteType)
      total += this.smaaNode.getVramBytes(w, h);
    } else if (this.aaMode === 'fxaa' && this.fxaaInputRtt) {
      total += px * 8; // fxaaInputRtt (HalfFloatType)
    }

    if (this.lutTexture) {
      total += this.lutSize * this.lutSize * this.lutSize * 4;
    }

    total += this.rcasNode?.getVramBytes(w, h) ?? 0;

    return total;
  }

  /** Mutates bloom uniforms in-place with zero shader recompilation or object allocation. */
  public setBloomParameters(
    strength: number,
    radius: number,
    threshold: number,
    smoothWidth?: number,
  ): void {
    if (!this.bloomNode) return;
    this.bloomNode.strength.value = Math.max(0, safeFinite(strength, this.bloomNode.strength.value));
    this.bloomNode.radius.value = Math.max(0, Math.min(1, safeFinite(radius, this.bloomNode.radius.value)));
    this.bloomNode.threshold.value = Math.max(0, safeFinite(threshold, this.bloomNode.threshold.value));
    if (smoothWidth !== undefined) {
      this.bloomNode.smoothWidth.value = Math.max(
        1e-4,
        safeFinite(smoothWidth, this.bloomNode.smoothWidth.value),
      );
    }
  }

  /** Mutates linear HDR white-balance gain in-place with zero shader recompilation. */
  public setWhiteBalance(r: number, g: number, b: number): void {
    this.uWhiteBalance.value.set(
      Math.max(0, safeFinite(r, this.uWhiteBalance.value.x)),
      Math.max(0, safeFinite(g, this.uWhiteBalance.value.y)),
      Math.max(0, safeFinite(b, this.uWhiteBalance.value.z)),
    );
  }

  /** Mutates display-referred CDL, radial vignette, and LUT intensity uniforms with zero recompilation. */
  public setColorGrading(params: ColorGradingParams): void {
    if (params.slope !== undefined) {
      assignVec3Clamped(this.uCdlSlope.value, params.slope, 0);
    }
    if (params.offset !== undefined) {
      assignVec3Clamped(this.uCdlOffset.value, params.offset, -4);
    }
    if (params.power !== undefined) {
      assignVec3Clamped(this.uCdlPower.value, params.power, 1e-4);
    }
    if (params.saturation !== undefined) {
      this.uCdlSaturation.value = Math.max(
        0,
        safeFinite(params.saturation, this.uCdlSaturation.value),
      );
    }
    if (params.vignette !== undefined) {
      this.uVignette.value = Math.max(
        0,
        Math.min(1, safeFinite(params.vignette, this.uVignette.value)),
      );
    }
    if (params.vignetteSmoothness !== undefined) {
      this.uVignetteSmoothness.value = Math.max(
        0.02,
        Math.min(1, safeFinite(params.vignetteSmoothness, this.uVignetteSmoothness.value)),
      );
    }
    if (params.lutIntensity !== undefined) {
      this.uLutIntensity.value = Math.max(
        0,
        Math.min(1, safeFinite(params.lutIntensity, this.uLutIntensity.value)),
      );
    }
  }

  /** Switches output tone-mapping operator and marks `pipeline.needsUpdate` only when changed. */
  public setToneMappingMode(mode: ToneMappingMode): boolean {
    const target = TONE_MAPPING_MAP[mode];
    if (target === undefined) return false;
    this.activeToneMappingMode = mode;
    if (this.renderer.toneMapping === target) {
      return false;
    }
    this.renderer.toneMapping = target;
    this.pipeline.needsUpdate = true;
    this.recordPostRebuild();
    return true;
  }

  /** Mutates `GTAONode` / `EngineGtaoSsilvbNode` and `DepthAwareAoBlurNode` uniforms in-place with zero shader recompilation. */
  public setGtaoUniforms(params: GtaoUniformParams): boolean {
    if (params.radius !== undefined) {
      this.gtaoRadiusConfig = Math.max(
        0.01,
        safeFinite(params.radius, this.gtaoRadiusConfig ?? 0.35),
      );
    }
    if (params.thickness !== undefined) {
      this.gtaoThicknessConfig = Math.max(
        0.01,
        safeFinite(params.thickness, this.gtaoThicknessConfig ?? 1.0),
      );
    }
    if (params.scale !== undefined) {
      this.gtaoScaleConfig = Math.max(
        0,
        safeFinite(params.scale, this.gtaoScaleConfig ?? 1.0),
      );
    }
    if (this.gtaoSsilvbNode) {
      this.gtaoSsilvbNode.setUniforms({
        ...(this.gtaoRadiusConfig !== undefined ? { aoRadius: this.gtaoRadiusConfig } : {}),
        ...(this.gtaoThicknessConfig !== undefined ? { aoThickness: this.gtaoThicknessConfig } : {}),
        ...(this.gtaoScaleConfig !== undefined ? { aoScale: this.gtaoScaleConfig } : {}),
      });
      return true;
    }
    if (!this.aoNode) return false;
    if (this.gtaoRadiusConfig !== undefined) {
      this.aoNode.radius.value = this.gtaoRadiusConfig;
      if (this.aoBlurNode) {
        this.aoBlurNode.radius.value = this.gtaoRadiusConfig;
      }
    }
    if (this.gtaoThicknessConfig !== undefined) {
      this.aoNode.thickness.value = this.gtaoThicknessConfig;
    }
    if (this.gtaoScaleConfig !== undefined) {
      this.aoNode.scale.value = this.gtaoScaleConfig;
    }
    return true;
  }

  /** Dynamically enables or disables F2a `EngineGtaoSsilvbNode` (ref-counting `hiZNear` & `PrevHdrPyramidNode`). */
  public setGiEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    const effective = this.isGiEligible() ? enabled : false;
    const currentlyActive = this.gtaoSsilvbNode !== null;
    const nextActive = effective && this.gtaoEnabled;
    if (this.giEnabled === effective && currentlyActive === nextActive) {
      return false;
    }
    this.giEnabled = effective;
    // If GTAO is currently disabled, persist the desired `giEnabled` intent without rebuilding
    // so a subsequent `setGtaoEnabled(true)` immediately honors the requested GI state.
    if (!currentlyActive && !nextActive) {
      return false;
    }
    const willRebuild = Boolean(
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
        this.ldrBaseOutputNode,
    );
    const changed = this.syncPrePassAndContextEffects(willRebuild);
    if (changed && willRebuild) {
      this.rebuildHdrAndOutputGraph();
    }
    return true;
  }

  /** Mutates `EngineGtaoSsilvbNode` uniforms in-place with zero shader recompilation. */
  public setGiUniforms(params: GiUniformParams): boolean {
    if (params.intensity !== undefined) {
      this.giIntensityConfig = Math.max(
        0,
        Math.min(3, safeFinite(params.intensity, this.giIntensityConfig)),
      );
    }
    if (params.radius !== undefined) {
      this.giRadiusConfig = Math.max(
        0.25,
        Math.min(16, safeFinite(params.radius, this.giRadiusConfig)),
      );
    }
    if (params.thickness !== undefined) {
      this.giThicknessConfig = Math.max(
        0.05,
        Math.min(4, safeFinite(params.thickness, this.giThicknessConfig)),
      );
    }
    if (params.slices !== undefined) {
      this.giSlicesConfig = Math.max(
        1,
        Math.min(4, Math.round(safeFinite(params.slices, this.giSlicesConfig))),
      );
    }
    if (params.steps !== undefined) {
      this.giStepsConfig = Math.max(
        2,
        Math.min(8, Math.round(safeFinite(params.steps, this.giStepsConfig))),
      );
    }
    if (params.backfaceLighting !== undefined) {
      this.giBackfaceLightingConfig = Math.max(
        0,
        Math.min(1, safeFinite(params.backfaceLighting, this.giBackfaceLightingConfig)),
      );
    }
    if (params.maxLuminance !== undefined) {
      this.giMaxLuminanceConfig = Math.max(
        1,
        Math.min(16, safeFinite(params.maxLuminance, this.giMaxLuminanceConfig)),
      );
    }
    if (params.temporalAlpha !== undefined) {
      this.giTemporalAlphaConfig = Math.max(
        0.04,
        Math.min(1, safeFinite(params.temporalAlpha, this.giTemporalAlphaConfig)),
      );
    }
    if (!this.gtaoSsilvbNode) return false;
    this.gtaoSsilvbNode.setUniforms({
      ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
      intensity: this.giIntensityConfig,
      radius: this.giRadiusConfig,
      thickness: this.giThicknessConfig,
      slices: this.giSlicesConfig,
      steps: this.giStepsConfig,
      backfaceLighting: this.giBackfaceLightingConfig,
      maxLuminance: this.giMaxLuminanceConfig,
      temporalAlpha: this.giTemporalAlphaConfig,
    });
    return true;
  }

  /** Mutates `WebGlSsaoNode` uniforms in-place with zero shader recompilation. */
  public setSsaoUniforms(params: {
    readonly radius?: number;
    readonly intensity?: number;
    readonly bias?: number;
  }): boolean {
    if (params.radius !== undefined) {
      this.ssaoRadiusConfig = Math.max(0.05, safeFinite(params.radius, this.ssaoRadiusConfig ?? 0.5));
    }
    if (params.intensity !== undefined) {
      this.ssaoIntensityConfig = Math.max(
        0,
        safeFinite(params.intensity, this.ssaoIntensityConfig ?? 1.0),
      );
    }
    if (params.bias !== undefined) {
      this.ssaoBiasConfig = Math.max(0, safeFinite(params.bias, this.ssaoBiasConfig ?? 0.025));
    }
    if (!this.ssaoNode) return false;
    if (this.ssaoRadiusConfig !== undefined) {
      this.ssaoNode.radius.value = this.ssaoRadiusConfig;
    }
    if (this.ssaoIntensityConfig !== undefined) {
      this.ssaoNode.intensity.value = this.ssaoIntensityConfig;
    }
    if (this.ssaoBiasConfig !== undefined) {
      this.ssaoNode.bias.value = this.ssaoBiasConfig;
    }
    return true;
  }

  /** Mutates `ContactShadowsNode` uniforms in-place with zero shader recompilation. */
  public setContactShadowsUniforms(params: {
    readonly maxDistance?: number;
    readonly thickness?: number;
    readonly intensity?: number;
  }): boolean {
    if (params.maxDistance !== undefined) {
      this.contactShadowMaxDistConfig = Math.max(
        0.01,
        safeFinite(params.maxDistance, this.contactShadowMaxDistConfig ?? 0.32),
      );
    }
    if (params.thickness !== undefined) {
      this.contactShadowThicknessConfig = Math.max(
        0.001,
        safeFinite(params.thickness, this.contactShadowThicknessConfig ?? 0.035),
      );
    }
    if (params.intensity !== undefined) {
      this.contactShadowIntensityConfig = Math.max(
        0,
        safeFinite(params.intensity, this.contactShadowIntensityConfig ?? 1.0),
      );
    }
    if (!this.contactShadowsNode) return false;
    if (this.contactShadowMaxDistConfig !== undefined) {
      this.contactShadowsNode.maxDistance.value = this.contactShadowMaxDistConfig;
    }
    if (this.contactShadowThicknessConfig !== undefined) {
      this.contactShadowsNode.thickness.value = this.contactShadowThicknessConfig;
    }
    if (this.contactShadowIntensityConfig !== undefined) {
      this.contactShadowsNode.shadowIntensity.value = this.contactShadowIntensityConfig;
    }
    return true;
  }

  /**
   * Lazily binds or unbinds an optional 3D LUT texture (`Data3DTexture`).
   * Rebuilds the output node ONLY when transitioning between unbound <-> bound states.
   */
  public setLutTexture(
    tex3D: THREE.Data3DTexture | null,
    size?: number,
    intensity?: number,
  ): boolean {
    if (intensity !== undefined) {
      this.uLutIntensity.value = Math.max(
        0,
        Math.min(1, safeFinite(intensity, this.uLutIntensity.value)),
      );
    }

    if (tex3D === null) {
      if (this.lutTexture === null) {
        return false;
      }
      this.lutTexture = null;
      this.lutTextureNode?.dispose?.();
      this.lutTextureNode = null;
      this.rebuildOutputGraph();
      return true;
    }

    const imgWidth = (tex3D.image as { width?: number } | undefined)?.width;
    const resolvedSize = Math.max(2, Math.floor(safeFinite(size ?? imgWidth, this.lutSize)));

    if (this.lutTexture === null) {
      this.lutTexture = tex3D;
      this.lutSize = resolvedSize;
      this.lutTextureNode = texture3D(tex3D);
      this.rebuildOutputGraph();
      return true;
    }

    this.lutTexture = tex3D;
    this.lutSize = resolvedSize;
    if (this.lutTextureNode) {
      this.lutTextureNode.value = tex3D;
    }
    if (this.lutNode) {
      this.lutNode.size.value = resolvedSize;
    }
    return false;
  }

  private disposeLegacyGtaoOnly(): void {
    this.aoBlurNode?.dispose();
    this.aoNode?.dispose();
    this.aoBlurNode = null;
    this.aoNode = null;
  }

  private disposeGtaoResources(): void {
    this.disposeLegacyGtaoOnly();
    this.gtaoSsilvbNode?.dispose();
    this.gtaoSsilvbNode = null;
    this.blueNoiseTexture?.dispose();
    this.blueNoiseTexture = null;
    this.gtaoNormalPrepass = false;
    this.gtaoSamplesCount = 0;
  }

  private syncPrePassAndContextEffects(willRebuildGraph = false): boolean {
    const taaActive = this.isTaaMode();
    const ssrActive = this.isSsrEligible() && this.ssrEnabled;
    const ssilvbActive = this.isSsilvbActiveInPipeline();
    const hiZEligible = this.isHiZEligible();
    const hiZOcclusionDemanded = hiZEligible && this.isHiZOcclusionDemanded();
    const hiZAnyActive = hiZEligible && (hiZOcclusionDemanded || ssrActive || ssilvbActive);
    const renderScale = taaActive ? this.getEffectiveTaaRenderScale() : 1.0;

    const needNormals =
      this.webgpuBackend &&
      !this.compatMode &&
      ((this.gtaoEnabled && this.quality === 'high-60hz') || ssrActive || ssilvbActive || taaActive);
    const needVelocity = taaActive && needNormals;
    const needDepth =
      needNormals ||
      this.gtaoEnabled ||
      this.ssaoEnabled ||
      this.contactShadowsEnabled ||
      this.godraysEnabled ||
      this.localVolumetricEnabled ||
      hiZAnyActive ||
      (this.softParticlesDepthRequested && this.quality !== 'mobile-balanced');

    this.scenePass.setResolutionScale(renderScale);
    this.syncTaaMipScaleUniform(
      this.lastWidth > 0 ? this.lastWidth : 1920,
      this.lastHeight > 0 ? this.lastHeight : 1080,
    );

    let prePassChanged = false;
    if (!needDepth) {
      if (this.opaquePrePassNode !== null) {
        this.opaquePrePassNode.dispose();
        this.opaquePrePassNode = null;
        this.opaquePrePassHasNormals = false;
        this.opaquePrePassHasVelocity = false;
        prePassChanged = true;
      }
    } else if (
      this.opaquePrePassNode === null ||
      this.opaquePrePassHasNormals !== needNormals ||
      this.opaquePrePassHasVelocity !== needVelocity
    ) {
      this.opaquePrePassNode?.dispose();
      if (needNormals) {
        const prePass = new EngineOpaquePrePassNode(PassNode.COLOR, this.scene, this.camera, {
          type: THREE.HalfFloatType,
        });
        prePass.transparent = false;
        prePass.lighting = createDisabledPassLighting(this.renderer);
        const { mrtNode } = createPackedOpaquePrePassMrt(needVelocity);
        prePass.setMRT(mrtNode);
        const packedOutTex = prePass.getTexture('output');
        packedOutTex.format = THREE.RGBAFormat;
        packedOutTex.type = THREE.HalfFloatType;
        packedOutTex.minFilter = THREE.NearestFilter;
        packedOutTex.magFilter = THREE.NearestFilter;
        packedOutTex.generateMipmaps = false;
        if (needVelocity) {
          const velTex = prePass.getTexture('velocity');
          velTex.format = THREE.RGFormat;
          velTex.type = THREE.HalfFloatType;
          velTex.minFilter = THREE.NearestFilter;
          velTex.magFilter = THREE.NearestFilter;
          velTex.generateMipmaps = false;
        }
        this.opaquePrePassNode = prePass;
        this.opaquePrePassHasNormals = true;
        this.opaquePrePassHasVelocity = needVelocity;
      } else {
        const dPass = new EngineOpaquePrePassNode(PassNode.DEPTH, this.scene, this.camera);
        dPass.transparent = false;
        dPass.lighting = createDisabledPassLighting(this.renderer);
        this.opaquePrePassNode = dPass;
        this.opaquePrePassHasNormals = false;
        this.opaquePrePassHasVelocity = false;
      }
      this.opaquePrePassNode.setResolutionScale(renderScale);
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.opaquePrePassNode.setSize(this.lastWidth, this.lastHeight);
      }
      prePassChanged = true;
    } else {
      this.opaquePrePassNode.setResolutionScale(renderScale);
    }

    // 0. Static-Occluder-First Dual Hi-Z Pyramid management
    if (hiZAnyActive && this.opaquePrePassNode) {
      if (!this.hiZPyramid) {
        this.hiZPyramid = new HiZPyramidSystem({
          reversedDepthBuffer: Boolean(
            (this.renderer as { reversedDepthBuffer?: boolean }).reversedDepthBuffer,
          ),
        });
      }
      if (ssrActive) {
        this.hiZPyramid.acquireNearPyramidConsumer('ssr');
      } else {
        this.hiZPyramid.releaseNearPyramidConsumer('ssr');
      }
      if (ssilvbActive) {
        this.hiZPyramid.acquireNearPyramidConsumer('ssilvb');
      } else {
        this.hiZPyramid.releaseNearPyramidConsumer('ssilvb');
      }
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        const inW = Math.max(1, Math.floor(this.lastWidth * renderScale));
        const inH = Math.max(1, Math.floor(this.lastHeight * renderScale));
        this.hiZPyramid.setSize(inW, inH);
      }
      this.opaquePrePassNode.hiZPyramid = this.hiZPyramid;
      this.opaquePrePassNode.hiZOcclusionEnabled = hiZOcclusionDemanded;
      this.opaquePrePassNode.indirectCuller = this.indirectCuller;
      const sharedHiZView = this.hiZPyramid.getSharedView();
      this.indirectCuller?.setHiZPyramidView(hiZOcclusionDemanded ? sharedHiZView : null);
    } else {
      if (this.opaquePrePassNode) {
        this.opaquePrePassNode.hiZPyramid = null;
        this.opaquePrePassNode.hiZOcclusionEnabled = false;
        this.opaquePrePassNode.indirectCuller = null;
        this.opaquePrePassNode.onHiZViewUpdated = null;
      }
      this.indirectCuller?.setHiZPyramidView(null);
      if (this.hiZPyramid) {
        this.hiZPyramid.releaseNearPyramidConsumer('ssr');
        this.hiZPyramid.releaseNearPyramidConsumer('ssilvb');
        this.hiZPyramid.dispose();
        this.hiZPyramid = null;
      }
    }

    // 0b. Shared PrevHdrPyramidNode lifecycle (retained whenever SSR OR SSILVB is active)
    const needPrevHdr =
      (ssrActive || ssilvbActive) &&
      this.opaquePrePassNode !== null &&
      this.opaquePrePassHasNormals;
    if (needPrevHdr) {
      const initialPrevHdrSrc =
        taaActive && this.taaNode
          ? this.taaNode.resolveRenderTarget.texture
          : this.scenePass.getTexture('output');
      if (!this.prevHdrPyramid) {
        this.prevHdrPyramid = createPrevHdrPyramid(initialPrevHdrSrc, {
          renderer: this.renderer,
        });
        this.prevHdrPyramid.updateBeforeType = NodeUpdateType.NONE;
      } else {
        this.prevHdrPyramid.setSourceTexture(initialPrevHdrSrc);
      }
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        const inW = Math.max(1, Math.floor(this.lastWidth * renderScale));
        const inH = Math.max(1, Math.floor(this.lastHeight * renderScale));
        this.prevHdrPyramid.setSize(inW, inH);
      }
    } else if (this.prevHdrPyramid) {
      this.prevHdrPyramid.dispose();
      this.prevHdrPyramid = null;
    }

    // 1. Rebuild GTAO OR unified F2a EngineGtaoSsilvbNode (4-tap bilateral upsample, shared once() var)
    let aoContextNode: Node | null = null;
    let indirectDiffuseContextNode: Node | null = null;
    let depthBoundInScenePass = false;

    if (ssilvbActive && this.opaquePrePassNode && this.opaquePrePassHasNormals && this.prevHdrPyramid) {
      this.disposeLegacyGtaoOnly();
      if (!this.blueNoiseTexture) {
        this.blueNoiseTexture = createBlueNoise64Texture();
      }
      if (cachedGtaoSsilvbPassModule) {
        this.gtaoNormalPrepass = true;
        this.gtaoSamplesCount = this.giSlicesConfig * this.giStepsConfig * 2;

        const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
        const packedTexNode = this.opaquePrePassNode.getTextureNode('output') as TextureNode;
        const velocityTexNode = this.opaquePrePassHasVelocity
          ? (this.opaquePrePassNode.getTextureNode('velocity') as TextureNode)
          : null;

        if (!this.gtaoSsilvbNode) {
          this.gtaoSsilvbNode = cachedGtaoSsilvbPassModule.createEngineGtaoSsilvb(
            depthTexNode,
            packedTexNode,
            this.prevHdrPyramid,
            this.camera,
            {
              enabled: true,
              intensity: this.giIntensityConfig,
              radius: this.giRadiusConfig,
              thickness: this.giThicknessConfig,
              aoRadius: this.gtaoRadiusConfig ?? 0.38,
              aoThickness: this.gtaoThicknessConfig ?? 1.0,
              aoScale: this.gtaoScaleConfig ?? 1.0,
              sliceCount: this.giSlicesConfig,
              stepCount: this.giStepsConfig,
              backfaceLighting: this.giBackfaceLightingConfig,
              maxLuminance: this.giMaxLuminanceConfig,
              temporalAlpha: this.giTemporalAlphaConfig,
              resolutionScale: 0.5 * renderScale,
              hiZPyramid: this.hiZPyramid,
              hiZView: this.hiZPyramid?.getSharedView() ?? null,
              velocityNode: velocityTexNode,
              blueNoiseTexture: this.blueNoiseTexture,
            },
          );
        } else {
          this.gtaoSsilvbNode.setDepthAndPrePassNodes(depthTexNode, packedTexNode);
          this.gtaoSsilvbNode.setVelocityNode(velocityTexNode);
          this.gtaoSsilvbNode.setHiZPyramid(this.hiZPyramid);
          this.gtaoSsilvbNode.setHiZView(this.hiZPyramid?.getSharedView() ?? null);
          this.gtaoSsilvbNode.resolutionScale = 0.5 * renderScale;
          this.gtaoSsilvbNode.setUniforms({
            enabled: true,
            intensity: this.giIntensityConfig,
            radius: this.giRadiusConfig,
            thickness: this.giThicknessConfig,
            aoRadius: this.gtaoRadiusConfig ?? 0.38,
            aoThickness: this.gtaoThicknessConfig ?? 1.0,
            aoScale: this.gtaoScaleConfig ?? 1.0,
            slices: this.giSlicesConfig,
            steps: this.giStepsConfig,
            backfaceLighting: this.giBackfaceLightingConfig,
            maxLuminance: this.giMaxLuminanceConfig,
            temporalAlpha: this.giTemporalAlphaConfig,
          });
        }

        if (this.lastWidth > 0 && this.lastHeight > 0) {
          this.gtaoSsilvbNode.setSize(this.lastWidth, this.lastHeight);
        }

        const giNodeRef = this.gtaoSsilvbNode;
        const ssilvbMod = cachedGtaoSsilvbPassModule;
        const sharedGtaoSsilvb = Fn(() =>
          ssilvbMod.upsampleGtaoSsilvbDepthAware(
            giNodeRef.getTextureNode(),
            depthTexNode,
            this.camera,
          ),
        )
          .once()()
          .toVar('gtaoSsilvbPacked') as unknown as Node<'vec4'>;

        aoContextNode = sharedGtaoSsilvb.a;
        indirectDiffuseContextNode = ssilvbMod.buildSsilvbIndirectDiffuseContext(
          sharedGtaoSsilvb,
          this.prevHdrPyramid.uHistoryValid,
          giNodeRef.uGiIntensity,
          giNodeRef.uSsilvbEnabled,
        );
        depthBoundInScenePass = true;
      } else {
        void loadGtaoSsilvbPassModuleAsync().then(() => {
          if (!this.disposed && this.isSsilvbActiveInPipeline() && !this.gtaoSsilvbNode) {
            const willRebuild = Boolean(
              (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
                this.ldrBaseOutputNode,
            );
            const chg = this.syncPrePassAndContextEffects(willRebuild);
            if (chg && willRebuild) {
              this.rebuildHdrAndOutputGraph();
            }
          }
        });
      }
    } else if (this.gtaoEnabled && this.opaquePrePassNode) {
      this.disposeGtaoResources();
      const useNormalPrepass = this.opaquePrePassHasNormals;
      this.gtaoNormalPrepass = useNormalPrepass;
      const samples = this.gtaoSamplesConfig ?? (useNormalPrepass ? 12 : 8);
      this.gtaoSamplesCount = samples;

      const depthTexNode = this.opaquePrePassNode.getTextureNode('depth');
      const normalTexNode = useNormalPrepass
        ? (() => {
            const packedOutNode = this.opaquePrePassNode!.getTextureNode('output');
            return sample((uvNode) =>
              unpackOctahedralToNormal(packedOutNode.sample(uvNode).rg),
            );
          })()
        : null;

      const gtao = ao(depthTexNode, normalTexNode as unknown as Node, this.camera);
      gtao.resolutionScale = 0.5 * renderScale;
      gtao.samples.value = samples;
      gtao.radius.value = this.gtaoRadiusConfig ?? 0.35;
      if (this.gtaoThicknessConfig !== undefined) {
        gtao.thickness.value = Math.max(0.01, this.gtaoThicknessConfig);
      }
      if (this.gtaoScaleConfig !== undefined) {
        gtao.scale.value = Math.max(0, this.gtaoScaleConfig);
      }
      gtao.useTemporalFiltering = this.gtaoTemporalConfig ?? false;

      const bnTex = createBlueNoise64Texture();
      this.blueNoiseTexture = bnTex;
      replaceGtaoNoiseTexture(gtao, bnTex);

      const blur = new DepthAwareAoBlurNode(
        gtao.getTextureNode(),
        depthTexNode,
        this.camera,
        2.0,
        gtao.radius.value,
      );
      blur.resolutionScale = 0.5 * renderScale;
      this.aoNode = gtao;
      this.aoBlurNode = blur;

      const upsampledAo = upsampleAoDepthAware(
        blur.getTextureNode(),
        depthTexNode,
        this.camera,
      );
      aoContextNode =
        this.enableGtaoBentFactor && useNormalPrepass
          ? applyDirectionalSkyBentFactor(upsampledAo)
          : upsampledAo;
      depthBoundInScenePass = true;

      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.aoNode.setSize(this.lastWidth, this.lastHeight);
        this.aoBlurNode.setSize(this.lastWidth, this.lastHeight);
      }
    } else {
      this.disposeGtaoResources();
    }

    // 2. Manage Contact Shadows (applied ONLY to sunLight via builtinShadowContext)
    if (this.contactShadowsEnabled && this.sunLight && this.opaquePrePassNode) {
      const depthTexNode = this.opaquePrePassNode.getTextureNode('depth');
      if (!this.contactShadowsNode || prePassChanged) {
        this.contactShadowsNode?.dispose();
        this.contactShadowsNode = createContactShadows(depthTexNode, this.camera, this.sunLight, {
          maxDistance: this.contactShadowMaxDistConfig,
          thickness: this.contactShadowThicknessConfig,
          shadowIntensity: this.contactShadowIntensityConfig,
          resolutionScale: 0.5 * renderScale,
        });
      } else {
        this.contactShadowsNode.resolutionScale = 0.5 * renderScale;
      }
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.contactShadowsNode.setSize(this.lastWidth, this.lastHeight);
      }
    } else if (this.contactShadowsNode) {
      this.contactShadowsNode.dispose();
      this.contactShadowsNode = null;
    }

    // 2b. Manage EngineHiZSsrNode (F2b indirectSpecular, sharing PrevHdrPyramidNode & HiZ fan-out)
    let ssrContextNode: Node | null = null;
    if (ssrActive && this.opaquePrePassNode && this.opaquePrePassHasNormals && this.prevHdrPyramid) {
      if (cachedHiZSsrPassModule) {
        const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
        const packedTexNode = this.opaquePrePassNode.getTextureNode('output') as TextureNode;
        const velocityTexNode = this.opaquePrePassHasVelocity
          ? (this.opaquePrePassNode.getTextureNode('velocity') as TextureNode)
          : null;

        if (!this.ssrNode) {
          this.ssrNode = cachedHiZSsrPassModule.createEngineHiZSsr(
            depthTexNode,
            packedTexNode,
            this.prevHdrPyramid,
            this.camera,
            {
              intensity: this.ssrIntensityConfig,
              maxDistance: this.ssrMaxDistanceConfig,
              maxRoughness: this.ssrMaxRoughnessConfig,
              thickness: this.ssrThicknessConfig,
              maxSteps: this.ssrMaxStepsConfig,
              resolutionScale: 0.5 * renderScale,
              hiZPyramid: this.hiZPyramid,
              hiZView: this.hiZPyramid?.getSharedView() ?? null,
              velocityNode: velocityTexNode,
            },
          );
        } else {
          this.ssrNode.setDepthAndPrePassNodes(depthTexNode, packedTexNode);
          this.ssrNode.setVelocityNode(velocityTexNode);
          this.ssrNode.setHiZPyramid(this.hiZPyramid);
          this.ssrNode.setHiZView(this.hiZPyramid?.getSharedView() ?? null);
          this.ssrNode.resolutionScale = 0.5 * renderScale;
        }
        if (this.lastWidth > 0 && this.lastHeight > 0) {
          this.ssrNode.setSize(this.lastWidth, this.lastHeight);
        }
        const maxSampledTextures =
          (
            this.renderer as unknown as {
              backend?: {
                device?: { limits?: { maxSampledTexturesPerShaderStage?: number } } | null;
              };
            }
          ).backend?.device?.limits?.maxSampledTexturesPerShaderStage ?? 16;
        ssrContextNode = cachedHiZSsrPassModule.upsampleSsrDepthAware(
          this.ssrNode.getTextureNode(),
          maxSampledTextures >= 18 || depthBoundInScenePass ? depthTexNode : null,
          this.camera,
        );
      } else {
        void loadHiZSsrPassModuleAsync().then(() => {
          if (!this.disposed && this.isSsrEligible() && this.ssrEnabled && !this.ssrNode) {
            const willRebuild = Boolean(
              (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
                this.ldrBaseOutputNode,
            );
            const chg = this.syncPrePassAndContextEffects(willRebuild);
            if (chg && willRebuild) {
              this.rebuildHdrAndOutputGraph();
            }
          }
        });
      }
    } else {
      this.ssrNode?.dispose();
      this.ssrNode = null;
    }

    // Fan-out Hi-Z view updates to ALL active hiZNear consumers (SSR + SSILVB)
    if (this.opaquePrePassNode) {
      if (this.ssrNode || this.gtaoSsilvbNode) {
        const ssrRef = this.ssrNode;
        const giRef = this.gtaoSsilvbNode;
        this.opaquePrePassNode.onHiZViewUpdated = (view) => {
          ssrRef?.setHiZView(view);
          giRef?.setHiZView(view);
        };
      } else {
        this.opaquePrePassNode.onHiZViewUpdated = null;
      }
    }

    // 2c. Manage scenePass 'reactive' MRT + EngineTaaNode (F1)
    if (taaActive && this.opaquePrePassNode && this.opaquePrePassHasVelocity) {
      if (this.scenePass.getMRT() === null) {
        const reactiveMrt = mrt({
          output,
          [TAA_REACTIVE_MRT_NAME]: float(0.0),
        });
        reactiveMrt.setBlendMode(TAA_REACTIVE_MRT_NAME, createReactiveBlendMode());
        reactiveMrt.setClearColor(TAA_REACTIVE_MRT_NAME, 0x000000, 0);
        this.scenePass.setMRT(reactiveMrt);
        const reactiveTex = this.scenePass.getTexture(TAA_REACTIVE_MRT_NAME);
        reactiveTex.format = THREE.RedFormat;
        reactiveTex.type = THREE.UnsignedByteType;
        reactiveTex.minFilter = THREE.LinearFilter;
        reactiveTex.magFilter = THREE.LinearFilter;
        reactiveTex.generateMipmaps = false;
      }

      const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
      const velocityTexNode = this.opaquePrePassNode.getTextureNode('velocity') as TextureNode;
      const reactiveTexNode = this.scenePass.getTextureNode(TAA_REACTIVE_MRT_NAME) as TextureNode;
      if (!this.taaNode) {
        this.taaNode = createEngineTaa(
          this.scenePass.getTextureNode('output') as TextureNode,
          depthTexNode,
          velocityTexNode,
          this.camera,
          {
            mode: this.aaMode as TaaMode,
            renderScale,
            historyWeight: this.taaHistoryWeightConfig,
            reactiveNode: reactiveTexNode,
            renderer: this.renderer,
          },
        );
      } else {
        this.taaNode.setMode(
          this.aaMode as TaaMode,
          renderScale,
          this.taaHistoryWeightConfig,
        );
        this.taaNode.setInputs({
          depthNode: depthTexNode,
          velocityNode: velocityTexNode,
          reactiveNode: reactiveTexNode,
        });
      }
      this.opaquePrePassNode.taaNode = this.taaNode;
      if (this.prevHdrPyramid) {
        this.prevHdrPyramid.setSourceTexture(this.taaNode.resolveRenderTarget.texture);
      }
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.taaNode.setSize(this.lastWidth, this.lastHeight);
      }
    } else {
      if (this.scenePass.getMRT() !== null) {
        this.scenePass.setMRT(null);
      }
      if (this.opaquePrePassNode) {
        this.opaquePrePassNode.taaNode = null;
      }
      if (this.taaNode) {
        this.taaNode.clearJitter();
        this.taaNode.dispose();
        this.taaNode = null;
      }
      if (this.prevHdrPyramid) {
        this.prevHdrPyramid.setSourceTexture(this.scenePass.getTexture('output'));
      }
    }

    // 3. Keep SSAO / Godrays / Local Volumetric depth references & scales synced if pre-pass node changed
    if (this.ssaoNode && this.opaquePrePassNode) {
      this.ssaoNode.setDepthNode(this.opaquePrePassNode.getTextureNode('depth'));
    }
    if (this.godraysNode && this.opaquePrePassNode) {
      this.godraysNode.resolutionScale = Math.max(
        0.125,
        Math.min(0.5, GODRAYS_RESOLUTION_SCALE * renderScale),
      );
      if (prePassChanged) {
        this.godraysNode.setDepthNode(this.opaquePrePassNode.getTextureNode('depth') as TextureNode);
      }
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.godraysNode.setSize(this.lastWidth, this.lastHeight);
      }
    }
    if (this.localVolumetricNode && this.opaquePrePassNode && prePassChanged) {
      this.localVolumetricNode.depthNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
      this.localVolumetricNode.needsUpdate = true;
    }

    // 4. Combine builtinAOContext + indirectDiffuse + builtinShadowContext + indirectSpecular + TAA texture gradient on scenePass
    const ctxData: Record<string, unknown> = {};
    if (aoContextNode) {
      ctxData.ao = aoContextNode;
    }
    if (indirectDiffuseContextNode) {
      ctxData.indirectDiffuse = indirectDiffuseContextNode;
    }
    if (this.contactShadowsNode && this.sunLight) {
      ctxData.shadow = this.contactShadowsNode.getTextureNode().sample(screenUV).r;
      ctxData.shadowLight = this.sunLight;
    }
    if (ssrContextNode) {
      ctxData.indirectSpecular = ssrContextNode;
    }
    if (taaActive) {
      const mipScaleUniform = this.uTaaMipScale;
      const dataMipScaleUniform = this.uTaaDataMipScale;
      const taaGradientHandler = (texNode: TextureNode, builder: NodeBuilder) => {
        if (
          (builder as unknown as { shaderStage?: string | null }).shaderStage !==
          'fragment'
        ) {
          return undefined;
        }
        const tex = texNode.value as
          | (THREE.Texture & {
              isData3DTexture?: boolean;
              isDepthTexture?: boolean;
              isRenderTargetTexture?: boolean;
              isCubeTexture?: boolean;
            })
          | null
          | undefined;
        if (
          (texNode as unknown as { isCubeTextureNode?: boolean }).isCubeTextureNode ||
          (texNode as unknown as { isTexture3DNode?: boolean }).isTexture3DNode ||
          tex?.isData3DTexture ||
          tex?.isDepthTexture ||
          tex?.isRenderTargetTexture ||
          tex?.isCubeTexture
        ) {
          return undefined;
        }
        const mat = (
          builder as unknown as {
            material?: {
              normalMap?: THREE.Texture | null;
              bumpMap?: THREE.Texture | null;
              roughnessMap?: THREE.Texture | null;
              metalnessMap?: THREE.Texture | null;
              aoMap?: THREE.Texture | null;
            };
          }
        ).material;
        const isDataTexture = Boolean(
          tex &&
            (mat?.normalMap === tex ||
              mat?.bumpMap === tex ||
              mat?.roughnessMap === tex ||
              mat?.metalnessMap === tex ||
              mat?.aoMap === tex ||
              tex.colorSpace === THREE.NoColorSpace),
        );
        const scaleUniform = isDataTexture ? dataMipScaleUniform : mipScaleUniform;
        const baseUv = (texNode as unknown as { getDefaultUV: () => Node<'vec2'> }).getDefaultUV();
        return [dFdx(baseUv).mul(scaleUniform), dFdy(baseUv).mul(scaleUniform)];
      };
      ctxData.taaMipScale = this.uTaaMipScale;
      ctxData.taaDataMipScale = this.uTaaDataMipScale;
      ctxData.taaRenderScaleInv = this.uTaaRenderScaleInv;
      ctxData.getTextureGradient = taaGradientHandler;

      if (this.opaquePrePassNode && this.opaquePrePassHasNormals) {
        setPassContextNode(
          this.opaquePrePassNode,
          context(null as unknown as Node, {
            taaMipScale: this.uTaaMipScale,
            taaDataMipScale: this.uTaaDataMipScale,
            taaRenderScaleInv: this.uTaaRenderScaleInv,
            getTextureGradient: taaGradientHandler,
          }),
        );
      } else if (this.opaquePrePassNode) {
        setPassContextNode(this.opaquePrePassNode, null);
      }
    } else if (this.opaquePrePassNode) {
      setPassContextNode(this.opaquePrePassNode, null);
    }
    if (
      hiZAnyActive &&
      this.opaquePrePassNode &&
      !aoContextNode &&
      !this.contactShadowsNode &&
      !ssrContextNode &&
      !taaActive &&
      !this.godraysEnabled &&
      !this.localVolumetricEnabled &&
      !this.ssaoEnabled &&
      !this.softParticlesDepthRequested
    ) {
      // Ensure opaquePrePassNode is always visited during scenePass.build() before scenePass updates
      ctxData.__hiZPrePassDepth = this.opaquePrePassNode.getTextureNode('depth');
    }

    setPassContextNode(
      this.scenePass,
      Object.keys(ctxData).length > 0 ? context(null as unknown as Node, ctxData) : null,
    );

    this.pipeline.needsUpdate = true;
    if (!willRebuildGraph) {
      this.recordPostRebuild();
    }
    return prePassChanged;
  }

  private isTaaMode(): boolean {
    return this.aaMode === 'taa' || this.aaMode === 'taau';
  }

  private isSsrEligible(): boolean {
    return this.webgpuBackend && !this.compatMode && this.quality !== 'mobile-balanced';
  }

  private isGiEligible(): boolean {
    return this.webgpuBackend && !this.compatMode && this.quality !== 'mobile-balanced';
  }

  private isSsilvbActiveInPipeline(): boolean {
    return this.isGiEligible() && this.giEnabled && this.gtaoEnabled;
  }

  private isHiZEligible(): boolean {
    return this.webgpuBackend && !this.compatMode && this.quality !== 'mobile-balanced';
  }

  private isHiZOcclusionDemanded(): boolean {
    if (!this.isHiZEligible()) return false;
    if (this.enableHiZOcclusionConfig === false) return false;
    if (!this.indirectCuller || !this.indirectCuller.isSupported) return false;
    if (this.enableHiZOcclusionConfig === true) return true;
    return this.activeIndirectInstancesCount >= this.hiZMinInstancesConfig;
  }

  private isHiZActive(): boolean {
    if (!this.isHiZEligible()) return false;
    const ssrActive = this.isSsrEligible() && this.ssrEnabled;
    const ssilvbActive = this.isSsilvbActiveInPipeline();
    if (ssrActive || ssilvbActive) return true;
    if (this.enableHiZOcclusionConfig === false) return false;
    if (this.enableHiZOcclusionConfig === true) return true;
    return this.activeIndirectInstancesCount >= this.hiZMinInstancesConfig;
  }

  private getEffectiveTaaRenderScale(): number {
    if (this.aaMode === 'taau') {
      return Math.max(
        TAAU_MIN_RENDER_SCALE,
        Math.min(TAAU_MAX_RENDER_SCALE, this.taaRenderScaleConfig),
      );
    }
    return 1.0;
  }

  private syncTaaMipScaleUniform(outW: number, _outH: number): void {
    if (!this.isTaaMode()) {
      this.uTaaMipScale.value = 1.0;
      this.uTaaDataMipScale.value = 1.0;
      this.uTaaRenderScaleInv.value = 1.0;
      return;
    }
    const scale = this.getEffectiveTaaRenderScale();
    const safeOutW = Math.max(1, Math.floor(outW));
    const inW = Math.max(1, Math.floor(safeOutW * scale));
    const ratio = safeOutW / Math.max(1, inW);
    const mipBias =
      this.taaMipBiasConfig !== undefined
        ? this.taaMipBiasConfig
        : -Math.log2(ratio) - 0.35;
    this.uTaaMipScale.value = Math.pow(2.0, mipBias);
    this.uTaaDataMipScale.value = Math.pow(2.0, -0.5 * Math.log2(ratio));
    this.uTaaRenderScaleInv.value = 1.0 / Math.max(1e-4, scale);
  }

  public setIndirectCuller(culler: CohortIndirectCuller | null): boolean {
    if (this.disposed) return false;
    if (this.indirectCuller === culler) return false;
    this.indirectCuller = culler;
    const willRebuild = Boolean(
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
        this.ldrBaseOutputNode,
    );
    const changed = this.syncPrePassAndContextEffects(willRebuild);
    if (changed && willRebuild) {
      this.rebuildHdrAndOutputGraph();
    }
    return true;
  }

  public setOnBeforeSceneRender(callback: (() => void) | undefined): void {
    this.onBeforeSceneRender = callback;
  }

  public setHiZDemand(params: {
    readonly enableHiZOcclusion?: boolean | 'auto';
    readonly hiZMinInstances?: number;
    readonly activeIndirectInstances?: number;
  }): boolean {
    if (this.disposed) return false;
    const nextMode =
      params.enableHiZOcclusion !== undefined
        ? params.enableHiZOcclusion
        : this.enableHiZOcclusionConfig;
    const nextMin =
      params.hiZMinInstances !== undefined
        ? Math.max(1, Math.floor(safeFinite(params.hiZMinInstances, this.hiZMinInstancesConfig)))
        : this.hiZMinInstancesConfig;
    const nextCount =
      params.activeIndirectInstances !== undefined
        ? Math.max(0, Math.floor(safeFinite(params.activeIndirectInstances, this.activeIndirectInstancesCount)))
        : this.activeIndirectInstancesCount;

    const wasAny = this.isHiZActive();
    const wasOcc = this.isHiZOcclusionDemanded();
    this.enableHiZOcclusionConfig = nextMode;
    this.hiZMinInstancesConfig = nextMin;
    this.activeIndirectInstancesCount = nextCount;
    const nowAny = this.isHiZActive();
    const nowOcc = this.isHiZOcclusionDemanded();

    if (wasAny === nowAny && wasOcc === nowOcc) {
      return false;
    }

    const willRebuild = Boolean(
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
        this.ldrBaseOutputNode,
    );
    const changed = this.syncPrePassAndContextEffects(willRebuild);
    if (changed && willRebuild) {
      this.rebuildHdrAndOutputGraph();
    }
    return true;
  }

  public setSsrEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    const effective = this.isSsrEligible() ? enabled : false;
    if (this.ssrEnabled === effective && (this.ssrNode !== null) === effective) {
      return false;
    }
    this.ssrEnabled = effective;
    const willRebuild = Boolean(
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
        this.ldrBaseOutputNode,
    );
    const changed = this.syncPrePassAndContextEffects(willRebuild);
    if (changed && willRebuild) {
      this.rebuildHdrAndOutputGraph();
    }
    return true;
  }

  public setSsrUniforms(params: {
    readonly intensity?: number;
    readonly maxDistance?: number;
    readonly maxRoughness?: number;
    readonly thickness?: number;
    readonly maxSteps?: number;
  }): boolean {
    if (params.intensity !== undefined) {
      this.ssrIntensityConfig = Math.max(0, safeFinite(params.intensity, this.ssrIntensityConfig));
    }
    if (params.maxDistance !== undefined) {
      this.ssrMaxDistanceConfig = Math.max(
        0.5,
        safeFinite(params.maxDistance, this.ssrMaxDistanceConfig),
      );
    }
    if (params.maxRoughness !== undefined) {
      this.ssrMaxRoughnessConfig = Math.max(
        0.01,
        Math.min(1.0, safeFinite(params.maxRoughness, this.ssrMaxRoughnessConfig)),
      );
    }
    if (params.thickness !== undefined) {
      this.ssrThicknessConfig = Math.max(0.01, safeFinite(params.thickness, this.ssrThicknessConfig));
    }
    if (params.maxSteps !== undefined) {
      this.ssrMaxStepsConfig = Math.max(
        4,
        Math.floor(safeFinite(params.maxSteps, this.ssrMaxStepsConfig)),
      );
    }
    if (!this.ssrNode) return false;
    this.ssrNode.setUniforms({
      intensity: this.ssrIntensityConfig,
      maxDistance: this.ssrMaxDistanceConfig,
      maxRoughness: this.ssrMaxRoughnessConfig,
      thickness: this.ssrThicknessConfig,
      maxSteps: this.ssrMaxStepsConfig,
    });
    return true;
  }

  public setTaaUniforms(params: {
    readonly renderScale?: number;
    readonly historyWeight?: number;
    readonly mipBias?: number;
  }): boolean {
    if (this.disposed) return false;
    if (!this.taaNode || !this.isTaaMode()) {
      return false;
    }
    let scaleChanged = false;
    if (params.renderScale !== undefined && this.aaMode === 'taau') {
      const nextScale = Math.max(
        TAAU_MIN_RENDER_SCALE,
        Math.min(TAAU_MAX_RENDER_SCALE, safeFinite(params.renderScale, this.taaRenderScaleConfig)),
      );
      if (Math.abs(nextScale - this.taaRenderScaleConfig) > 1e-4) {
        this.taaRenderScaleConfig = nextScale;
        scaleChanged = true;
      }
    }
    if (params.historyWeight !== undefined) {
      this.taaHistoryWeightConfig = params.historyWeight;
      this.taaNode.setHistoryWeight(params.historyWeight);
    }
    if (params.mipBias !== undefined) {
      this.taaMipBiasConfig = params.mipBias;
    }

    const scale = this.getEffectiveTaaRenderScale();
    if (scaleChanged) {
      this.scenePass.setResolutionScale(scale);
      this.opaquePrePassNode?.setResolutionScale(scale);
      (
        this.preTaaRtt as unknown as { setResolutionScale?: (s: number) => void } | null
      )?.setResolutionScale?.(scale);
      if (this.aoNode) this.aoNode.resolutionScale = 0.5 * scale;
      if (this.aoBlurNode) this.aoBlurNode.resolutionScale = 0.5 * scale;
      if (this.gtaoSsilvbNode) this.gtaoSsilvbNode.resolutionScale = 0.5 * scale;
      if (this.contactShadowsNode) this.contactShadowsNode.resolutionScale = 0.5 * scale;
      if (this.ssrNode) this.ssrNode.resolutionScale = 0.5 * scale;
      if (this.godraysNode) {
        this.godraysNode.resolutionScale = Math.max(
          0.125,
          Math.min(0.5, GODRAYS_RESOLUTION_SCALE * scale),
        );
      }
      this.taaNode.setRenderScale(scale);
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.resize(this.lastWidth, this.lastHeight);
      }
      this.resetTemporalHistory();
    } else {
      this.syncTaaMipScaleUniform(
        this.lastWidth > 0 ? this.lastWidth : 1920,
        this.lastHeight > 0 ? this.lastHeight : 1080,
      );
    }
    return true;
  }

  public resetTemporalHistory(): void {
    this.taaNode?.resetHistory();
    this.prevHdrPyramid?.invalidateHistory();
    this.gtaoSsilvbNode?.resetHistory();
  }

  /**
   * Dynamically enables or disables GTAO at runtime, disposing previous AO targets
   * and preserving `opaquePrePassNode` whenever another depth consumer (Contact Shadows,
   * SSAO, or Soft Particles) still requires it.
   */
  public setGtaoEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    if (!this.webgpuBackend && enabled) {
      return false;
    }
    if (this.gtaoEnabled === enabled && this.isGtaoEnabled === enabled) {
      return false;
    }
    this.gtaoEnabled = enabled;
    const willRebuild = Boolean(
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
        this.ldrBaseOutputNode,
    );
    const changed = this.syncPrePassAndContextEffects(willRebuild);
    if (changed && willRebuild) {
      this.rebuildHdrAndOutputGraph();
    }
    return true;
  }

  /** Dynamically enables or disables WebGL2 Post-Pass SSAO while preserving shared prepass invariants. */
  public setSsaoEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    if (this.ssaoEnabled === enabled && (this.ssaoNode !== null) === enabled) {
      return false;
    }
    this.ssaoEnabled = enabled;
    this.syncPrePassAndContextEffects(true);
    this.rebuildHdrAndOutputGraph();
    return true;
  }

  /** Dynamically enables or disables Screen-Space Contact Shadows (`sunLight` only). */
  public setContactShadowsEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    if (enabled && !this.sunLight) return false;
    if (this.contactShadowsEnabled === enabled && (this.contactShadowsNode !== null) === enabled) {
      return false;
    }
    this.contactShadowsEnabled = enabled;
    this.syncPrePassAndContextEffects();
    return true;
  }

  /**
   * Requests or releases the shared `opaquePrePassNode` depth texture for soft particles
   * without triggering `viewportDepthTexture()` pass splits.
   */
  public setSoftParticlesDepthRequested(requested: boolean): boolean {
    if (this.disposed) return false;
    if (this.softParticlesDepthRequested === requested) return false;
    this.softParticlesDepthRequested = requested;
    const willRebuild = Boolean(
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode || this.taaNode) &&
        this.ldrBaseOutputNode,
    );
    const changed = this.syncPrePassAndContextEffects(willRebuild);
    if (changed && willRebuild) {
      this.rebuildHdrAndOutputGraph();
    }
    return true;
  }

  /** Dynamically enables or disables quarter-resolution volumetric Godrays (`EngineGodraysNode`). */
  public setGodraysEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    if (this.godraysEnabled === enabled && (this.godraysNode !== null) === enabled) {
      return false;
    }
    this.godraysEnabled = enabled;
    this.syncPrePassAndContextEffects(true);
    this.rebuildHdrAndOutputGraph();
    return true;
  }

  /** Mutates `EngineGodraysNode` mode and uniforms cleanly without pipeline graph rebuilds. */
  public setGodraysUniforms(params: {
    readonly mode?: GodraysMode;
    readonly intensity?: number;
    readonly maxDistance?: number;
    readonly mieG?: number;
    readonly fogDensity?: number;
  }): boolean {
    if (params.mode === 'raymarch' || params.mode === 'radial') {
      this.godraysModeConfig = params.mode;
    }
    if (params.intensity !== undefined) {
      this.godraysIntensityConfig = Math.max(
        0,
        safeFinite(params.intensity, this.godraysIntensityConfig),
      );
    }
    if (params.maxDistance !== undefined) {
      this.godraysMaxDistanceConfig = Math.max(
        1,
        safeFinite(params.maxDistance, this.godraysMaxDistanceConfig),
      );
    }
    if (params.mieG !== undefined) {
      this.godraysMieGConfig = Math.max(
        -0.99,
        Math.min(0.99, safeFinite(params.mieG, this.godraysMieGConfig)),
      );
    }
    if (params.fogDensity !== undefined) {
      this.godraysFogDensityConfig = Math.max(
        0,
        safeFinite(params.fogDensity, this.godraysFogDensityConfig),
      );
    }
    if (!this.godraysNode) return false;
    this.godraysNode.setMode(this.godraysModeConfig);
    this.godraysNode.intensity.value = this.godraysIntensityConfig;
    this.godraysNode.maxDistance.value = this.godraysMaxDistanceConfig;
    this.godraysNode.mieG.value = this.godraysMieGConfig;
    this.godraysNode.fogDensity.value = this.godraysFogDensityConfig;
    return true;
  }

  /** Syncs directional sun / CSM cascade 0 shadow map and matrix onto `EngineGodraysNode` safely. */
  public syncGodraysSunShadow(
    sunLight: THREE.DirectionalLight | null = this.sunLight,
    csmShadowNode?: {
      readonly lights?: readonly {
        readonly shadow?: {
          readonly map?: { readonly depthTexture?: THREE.Texture | null } | null;
          readonly matrix?: THREE.Matrix4;
        } | null;
      }[];
    } | null,
  ): void {
    if (!this.godraysNode) return;
    const resolvedCsm =
      csmShadowNode !== undefined
        ? csmShadowNode
        : ((
            sunLight?.shadow as
              | (THREE.DirectionalLightShadow & {
                  shadowNode?: {
                    readonly lights?: readonly {
                      readonly shadow?: {
                        readonly map?: { readonly depthTexture?: THREE.Texture | null } | null;
                        readonly matrix?: THREE.Matrix4;
                      } | null;
                    }[];
                  } | null;
                })
              | undefined
          )?.shadowNode ?? null);

    const cascade0Shadow = resolvedCsm?.lights?.[0]?.shadow ?? null;
    const shadowMap =
      cascade0Shadow?.map?.depthTexture ??
      (!resolvedCsm ? (sunLight?.shadow?.map?.depthTexture ?? null) : null);
    const shadowMatrix = shadowMap
      ? (cascade0Shadow?.matrix ?? (!resolvedCsm ? (sunLight?.shadow?.matrix ?? null) : null))
      : null;

    if (shadowMap) {
      this.godraysNode.setSunLight(sunLight, {
        shadowMap,
        shadowMatrix,
      });
    } else if (this.godraysNode.sunShadowMap !== null) {
      this.godraysNode.setSunLight(sunLight, { shadowMap: null });
    } else {
      this.godraysNode.setSunLight(sunLight);
    }
  }

  /** Dynamically enables or disables SOTA-7 Macklin local volumetric light scattering. */
  public setLocalVolumetricEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    if (
      this.localVolumetricEnabled === enabled &&
      (this.localVolumetricNode !== null) === enabled
    ) {
      return false;
    }
    this.localVolumetricEnabled = enabled;
    this.syncPrePassAndContextEffects(true);
    this.rebuildHdrAndOutputGraph();
    return true;
  }

  /** Mutates SOTA-7 Macklin local volumetric uniforms in-place with zero shader recompilation. */
  public setLocalVolumetricUniforms(params: {
    readonly intensity?: number;
    readonly fogDensity?: number;
    readonly maxDistance?: number;
  }): boolean {
    if (params.intensity !== undefined) {
      this.localVolumetricIntensityConfig = Math.max(
        0,
        safeFinite(params.intensity, this.localVolumetricIntensityConfig),
      );
    }
    if (params.fogDensity !== undefined) {
      this.localVolumetricFogDensityConfig = Math.max(
        0,
        safeFinite(params.fogDensity, this.localVolumetricFogDensityConfig),
      );
    }
    if (params.maxDistance !== undefined) {
      this.localVolumetricMaxDistanceConfig = Math.max(
        1,
        safeFinite(params.maxDistance, this.localVolumetricMaxDistanceConfig),
      );
    }
    if (!this.localVolumetricNode) return false;
    this.localVolumetricNode.intensity.value = this.localVolumetricIntensityConfig;
    this.localVolumetricNode.fogDensity.value = this.localVolumetricFogDensityConfig;
    this.localVolumetricNode.maxDistance.value = this.localVolumetricMaxDistanceConfig;
    return true;
  }

  /** Selects up to 4 nearest local lights into `MacklinLocalVolumetricNode` zero-allocation. */
  public setLocalVolumetricLights(
    lights: readonly GodraysLocalLightInput[],
    cameraPosition?: THREE.Vector3,
  ): number {
    if (!this.localVolumetricNode) return 0;
    return this.localVolumetricNode.setLocalLights(lights, cameraPosition);
  }

  /**
   * Updates RCAS sharpness (`[0, 1]`).
   * Rebuilds the output graph ONLY on active <-> inactive (`0 <-> > 0`) transitions;
   * scalar adjustments within `(0, 1]` mutate the uniform in-place with 0 recompilation.
   */
  public setRcasSharpness(sharpness: number): boolean {
    if (this.disposed) return false;
    const next = Number.isFinite(sharpness)
      ? Math.max(0, Math.min(RCAS_MAX_SHARPEN, sharpness))
      : 0;
    const prev = this.rcasSharpnessConfig;
    this.rcasSharpnessConfig = next;
    const wasActive = prev > 1e-4;
    const nowActive = next > 1e-4;

    if (!wasActive && !nowActive) {
      return false;
    }
    if (wasActive && nowActive && this.rcasNode) {
      this.rcasNode.setSharpness(next);
      return false;
    }
    this.rebuildOutputGraph();
    return true;
  }

  public setExposure(exposure: number): void {
    this.renderer.toneMappingExposure = Math.max(0, safeFinite(exposure, this.renderer.toneMappingExposure));
  }

  public resize(width: number, height: number): void {
    const safeW = Math.max(1, Math.floor(width));
    const safeH = Math.max(1, Math.floor(height));
    const sizeChanged =
      this.lastWidth > 0 &&
      this.lastHeight > 0 &&
      (safeW !== this.lastWidth || safeH !== this.lastHeight);

    this.lastWidth = safeW;
    this.lastHeight = safeH;
    this.syncTaaMipScaleUniform(safeW, safeH);

    const scale = this.taaNode ? this.getEffectiveTaaRenderScale() : 1.0;
    const inW = Math.max(1, Math.floor(safeW * scale));
    const inH = Math.max(1, Math.floor(safeH * scale));

    if (sizeChanged) {
      this.resetTemporalHistory();
    }

    this.scenePass.setSize(safeW, safeH);
    this.opaquePrePassNode?.setSize(safeW, safeH);
    this.aoNode?.setSize(safeW, safeH);
    this.aoBlurNode?.setSize(safeW, safeH);
    this.gtaoSsilvbNode?.setSize(safeW, safeH);
    this.ssaoNode?.setSize(safeW, safeH);
    this.contactShadowsNode?.setSize(safeW, safeH);
    this.godraysNode?.setSize(safeW, safeH);
    this.hiZPyramid?.setSize(inW, inH);
    this.prevHdrPyramid?.setSize(inW, inH);
    this.ssrNode?.setSize(safeW, safeH);
    this.taaNode?.setSize(safeW, safeH);
    this.smaaNode?.setSize(safeW, safeH);
    this.rcasNode?.setSize(safeW, safeH);

    resizeBloomNodeSafely(this.bloomNode, safeW, safeH);
  }

  public render(): void {
    if (this.disposed) return;
    const rendererAny = this.renderer as unknown as {
      getDrawingBufferSize?: (target: THREE.Vector2) => THREE.Vector2;
    };
    const drawSize =
      typeof rendererAny.getDrawingBufferSize === 'function'
        ? rendererAny.getDrawingBufferSize(this._renderSizeScratch)
        : this._renderSizeScratch.set(
            Math.max(1, this.lastWidth || 1),
            Math.max(1, this.lastHeight || 1),
          );
    const outW = Math.max(1, Math.floor(drawSize.width));
    const outH = Math.max(1, Math.floor(drawSize.height));
    const scale = this.taaNode ? this.getEffectiveTaaRenderScale() : 1.0;
    const inW = Math.max(1, Math.floor(outW * scale));
    const inH = Math.max(1, Math.floor(outH * scale));
    this.syncTaaMipScaleUniform(outW, outH);

    if (
      this.taaNode !== null ||
      this.prevHdrPyramid !== null ||
      this.gtaoSsilvbNode !== null
    ) {
      this.camera.updateMatrixWorld();
      this.camera.getWorldPosition(this._scratchCamPos);
      this.camera.getWorldDirection(this._scratchCamFwd);
      if (this.hasPrevCamPose) {
        const jumpSq = this._scratchCamPos.distanceToSquared(this._prevCamPos);
        const fwdDot = this._scratchCamFwd.dot(this._prevCamFwd);
        if (
          jumpSq > PREV_HDR_DEFAULT_JUMP_METERS * PREV_HDR_DEFAULT_JUMP_METERS ||
          fwdDot < PREV_HDR_DEFAULT_MIN_FWD_DOT
        ) {
          this.resetTemporalHistory();
        }
      }
      this._prevCamPos.copy(this._scratchCamPos);
      this._prevCamFwd.copy(this._scratchCamFwd);
      this.hasPrevCamPose = true;
    }

    this.prevHdrPyramid?.beginFrame(this.camera);

    // Sync CSM frustums BEFORE applying projection jitter
    this.onBeforeSceneRender?.();

    if (this.taaNode) {
      this.taaNode.applyJitter(inW, inH);
    }
    try {
      this.pipeline.render();
    } finally {
      this.taaNode?.clearJitter();
    }

    const canRunBackendSubpasses =
      typeof (
        this.renderer as unknown as {
          backend?: { setScissorTest?: unknown };
        }
      ).backend?.setScissorTest === 'function';
    if (
      this.prevHdrPyramid &&
      !this.prevHdrCaptureFrozen &&
      (this.ssrNode || this.gtaoSsilvbNode?.isSsilvbActive) &&
      canRunBackendSubpasses
    ) {
      const useTaaResolved = this.taaNode !== null && this.isTaaMode();
      const prevHdrSource = useTaaResolved
        ? this.taaNode!.resolveRenderTarget.texture
        : this.scenePass.getTexture('output');
      const prevHdrSrcW = useTaaResolved ? outW : inW;
      const prevHdrSrcH = useTaaResolved ? outH : inH;
      this.prevHdrPyramid.capture(
        this.renderer,
        this.camera,
        prevHdrSource,
        inW,
        inH,
        prevHdrSrcW,
        prevHdrSrcH,
      );
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.lutNode?.dispose?.();
    this.lutNode = null;
    this.lutTextureNode?.dispose?.();
    this.lutTextureNode = null;
    this.lutTexture = null;
    this.bloomNode?.dispose();
    this.disposeGtaoResources();
    this.ssaoNode?.dispose();
    this.ssaoNode = null;
    this.contactShadowsNode?.dispose();
    this.contactShadowsNode = null;
    this.godraysNode?.dispose();
    this.godraysNode = null;
    this.localVolumetricNode?.dispose();
    this.localVolumetricNode = null;
    this.rcasNode?.dispose();
    this.rcasNode = null;
    this.preTaaRtt?.dispose?.();
    this.preTaaRtt = null;
    this.taaNode?.clearJitter();
    this.taaNode?.dispose();
    this.taaNode = null;
    this.ssrNode?.dispose();
    this.ssrNode = null;
    this.prevHdrPyramid?.dispose();
    this.prevHdrPyramid = null;
    this.indirectCuller?.setHiZPyramidView(null);
    this.hiZPyramid?.releaseNearPyramidConsumer('ssr');
    this.hiZPyramid?.releaseNearPyramidConsumer('ssilvb');
    this.hiZPyramid?.dispose();
    this.hiZPyramid = null;
    this.opaquePrePassNode?.dispose();
    this.opaquePrePassNode = null;
    this.opaquePrePassHasNormals = false;
    this.opaquePrePassHasVelocity = false;
    this.fxaaInputRtt?.dispose?.();
    if (this.fxaaNode?.textureNode && this.fxaaNode.textureNode !== this.fxaaInputRtt) {
      this.fxaaNode.textureNode.dispose?.();
    }
    this.fxaaNode?.dispose?.();
    this.smaaInputRtt?.dispose?.();
    this.smaaNode?.dispose();
    this.scenePass.dispose();
    this.pipeline.dispose();
  }
}

export {
  DUAL_BLOOM_DESKTOP_MIPS,
  DUAL_BLOOM_MOBILE_MIPS,
  DualKawaseBloomNode,
  dualKawaseBloom,
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
  WebGlSsaoNode,
  applySsaoPostScenePassHdr,
  createWebGlSsao,
  upsampleAoDepthAware,
  ContactShadowsNode,
  createContactShadows,
};
