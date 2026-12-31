import * as THREE from 'three';
import {
  Node,
  NodeMaterial,
  QuadMesh,
  RenderPipeline,
  RendererUtils,
  NodeUpdateType,
  type NodeBuilder,
  type NodeFrame,
  type PassNode,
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
  float,
  length,
  max,
  mix,
  mrt,
  normalView,
  normalWorld,
  pass,
  passTexture,
  positionView,
  renderOutput,
  rtt,
  screenUV,
  select,
  smoothstep,
  texture,
  texture3D,
  uniform,
  vec2,
  vec3,
  vec4,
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
import {
  EngineSmaaNode,
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
  engineSmaa,
} from './tsl-smaa-worker.js';
import {
  WebGlSsaoNode,
  applySsaoPostScenePassHdr,
  createWebGlSsao,
  upsampleAoDepthAware,
} from './tsl-webgl-ssao.js';
import { ContactShadowsNode, createContactShadows } from './tsl-contact-shadows.js';
import {
  EngineGodraysNode,
  GODRAYS_DEFAULT_DENSITY,
  GODRAYS_DEFAULT_MAX_DISTANCE,
  GODRAYS_DEFAULT_MIE_G,
  MacklinLocalVolumetricNode,
  applyGodraysAdditive,
  createEngineGodrays,
  createMacklinLocalVolumetricNode,
  type GodraysLocalLightInput,
  type GodraysMode,
} from './tsl-godrays.js';
import {
  EngineRcasNode,
  RCAS_MAX_SHARPEN,
  createRcasPassNode,
} from './tsl-rcas.js';
import type { ZeroGcTelemetryHud } from './telemetry-hud.js';
import type { QualityPreset } from './types.js';

export const BLUE_NOISE_LUT_SIZE = 64 as const;
export const BLUE_NOISE_LUT_BYTES = BLUE_NOISE_LUT_SIZE * BLUE_NOISE_LUT_SIZE * 4; // 16 KiB RGBA8
export const DEFAULT_BLOOM_SMOOTH_WIDTH = 0.2 as const;

export type ToneMappingMode = 'agx' | 'aces' | 'neutral';
export type AaMode = 'smaa' | 'fxaa' | 'none';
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
  readonly isBloomEnabled: boolean;
  readonly isFxaaEnabled: boolean;
  readonly isSmaaEnabled: boolean;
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

export interface PostPipelineConfig {
  readonly quality?: QualityPreset;
  readonly isWebGPU?: boolean;
  readonly toneMapping?: ToneMappingMode;
  readonly enableBloom?: boolean;
  readonly bloomMode?: BloomMode;
  readonly bloomStrength?: number;
  readonly bloomRadius?: number;
  readonly bloomThreshold?: number;
  readonly bloomSmoothWidth?: number;
  readonly enableFxaa?: boolean;
  readonly aaMode?: AaMode;
  readonly enableGtao?: boolean;
  readonly enableGtaoTemporalFiltering?: boolean;
  readonly enableGtaoBentFactor?: boolean;
  readonly gtaoSamples?: number;
  readonly gtaoRadius?: number;
  readonly gtaoThickness?: number;
  readonly gtaoScale?: number;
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

/**
 * Generates a deterministic `64×64` RGBA8 toroidal Blue-Noise texture LUT (`16 KiB`)
 * using spatial high-pass relaxation over a deterministic R2 quasirandom lattice.
 */
export function createBlueNoise64Texture(): THREE.DataTexture {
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

  const relax = (buf: Float32Array, seed: number): void => {
    let rng = seed >>> 0;
    const nextU32 = (): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng;
    };
    const localEnergy = (px: number, py: number, val: number): number => {
      let e = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = (px + dx + N) & (N - 1);
          const ny = (py + dy + N) & (N - 1);
          const w = Math.exp(-(dx * dx + dy * dy) / 2.4);
          const diff = val - buf[ny * N + nx]!;
          e += w * (1 - Math.abs(diff));
        }
      }
      return e;
    };

    for (let iter = 0; iter < count * 2; iter++) {
      const idx0 = nextU32() % count;
      const idx1 = nextU32() % count;
      if (idx0 === idx1) continue;
      const x0 = idx0 & (N - 1);
      const y0 = idx0 >>> 6;
      const x1 = idx1 & (N - 1);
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
export class EnginePostPipeline {
  private readonly renderer: WebGPURenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.Camera;
  private readonly quality: QualityPreset;
  private readonly webgpuBackend: boolean;
  private readonly pipeline: RenderPipeline;
  private readonly scenePass: PassNode;
  private readonly hudOverlay: ZeroGcTelemetryHud | null;
  private readonly gtaoSamplesConfig: number | undefined;
  private readonly gtaoRadiusConfig: number | undefined;
  private readonly gtaoThicknessConfig: number | undefined;
  private readonly gtaoScaleConfig: number | undefined;
  private readonly gtaoTemporalConfig: boolean | undefined;
  private readonly enableGtaoBentFactor: boolean;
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

  private opaquePrePassNode: PassNode | null = null;
  private opaquePrePassHasNormals = false;
  private gtaoEnabled: boolean;
  private ssaoEnabled: boolean;
  private contactShadowsEnabled: boolean;
  private godraysEnabled: boolean;
  private localVolumetricEnabled: boolean;
  private softParticlesDepthRequested: boolean;

  private aoNode: GTAONode | null = null;
  private aoBlurNode: DepthAwareAoBlurNode | null = null;
  private blueNoiseTexture: THREE.DataTexture | null = null;
  private ssaoNode: WebGlSsaoNode | null = null;
  private contactShadowsNode: ContactShadowsNode | null = null;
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
  private readonly smaaInputRtt: RttNodeHandle | null = null;
  private readonly smaaNode: EngineSmaaNode | null = null;
  private readonly fxaaEnabled: boolean;

  private activeToneMappingMode: ToneMappingMode;
  private gtaoNormalPrepass = false;
  private gtaoSamplesCount = 0;
  private lastWidth = 0;
  private lastHeight = 0;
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
    this.quality = quality;
    this.webgpuBackend = isWebGPU;
    this.hudOverlay = config?.hudOverlay ?? null;
    this.gtaoSamplesConfig = config?.gtaoSamples;
    this.gtaoRadiusConfig = config?.gtaoRadius;
    this.gtaoThicknessConfig = config?.gtaoThickness;
    this.gtaoScaleConfig = config?.gtaoScale;
    this.gtaoTemporalConfig = config?.enableGtaoTemporalFiltering;
    this.enableGtaoBentFactor = config?.enableGtaoBentFactor ?? true;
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
    this.rcasSharpnessConfig = Math.max(
      0,
      Math.min(RCAS_MAX_SHARPEN, safeFinite(config?.rcasSharpness, 0)),
    );

    const enableBloom = config?.enableBloom ?? quality !== 'mobile-balanced';
    this.bloomMode = config?.bloomMode ?? 'dual';
    this.aaMode =
      config?.aaMode ??
      (config?.enableFxaa === false ? 'none' : quality === 'high-60hz' ? 'smaa' : 'fxaa');
    this.fxaaEnabled = this.aaMode === 'fxaa';

    this.gtaoEnabled = config?.enableGtao ?? (isWebGPU ? quality !== 'mobile-balanced' : false);
    this.ssaoEnabled =
      config?.enableSsao ?? (!isWebGPU && !this.gtaoEnabled && quality === 'high-60hz');
    this.contactShadowsEnabled =
      Boolean(this.sunLight) &&
      (config?.enableContactShadows ?? (isWebGPU && quality === 'high-60hz'));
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
    this.syncPrePassAndContextEffects();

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
      const smaaInputRtt = rtt(lookOutput, null, null, {
        type: THREE.UnsignedByteType,
        depthBuffer: false,
      }) as unknown as RttNodeHandle;
      this.smaaInputRtt = smaaInputRtt;
      const smaaNode = engineSmaa(smaaInputRtt as unknown as TextureNode);
      this.smaaNode = smaaNode;
      postAaOutput = smaaNode;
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
  }

  private buildBalancedHdrNode(): Node<'vec4'> {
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
      const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
      const gr =
        this.godraysNode ??
        createEngineGodrays(depthTexNode, this.camera, this.sunLight, {
          mode: this.godraysModeConfig,
          intensity: this.godraysIntensityConfig,
          maxDistance: this.godraysMaxDistanceConfig,
          mieG: this.godraysMieGConfig,
          fogDensity: this.godraysFogDensityConfig,
        });
      if (gr.depthNode !== depthTexNode) {
        gr.setDepthNode(depthTexNode);
      }
      gr.setMode(this.godraysModeConfig);
      gr.intensity.value = this.godraysIntensityConfig;
      gr.maxDistance.value = this.godraysMaxDistanceConfig;
      gr.mieG.value = this.godraysMieGConfig;
      gr.fogDensity.value = this.godraysFogDensityConfig;
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        gr.setSize(this.lastWidth, this.lastHeight);
      }
      this.godraysNode = gr;
      balancedHdr = applyGodraysAdditive(
        balancedHdr,
        gr.getTextureNode(),
        depthTexNode,
        this.camera,
      );
    } else {
      this.godraysNode?.dispose();
      this.godraysNode = null;
      this.godraysEnabled = false;
    }

    if (this.localVolumetricEnabled && this.opaquePrePassNode) {
      const depthTexNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
      const lv =
        this.localVolumetricNode ??
        createMacklinLocalVolumetricNode(depthTexNode, this.camera, {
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
      this.localVolumetricNode?.dispose();
      this.localVolumetricNode = null;
      this.localVolumetricEnabled = false;
    }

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

  private rebuildOutputGraph(): void {
    const lookOutput = this.buildLookNode();
    let postAaOutput: Node = lookOutput;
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
    return this.aoNode !== null;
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
    return this.aoNode;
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
      isGtaoEnabled: this.aoNode !== null,
      isBloomEnabled: this.bloomNode !== null,
      isFxaaEnabled: this.fxaaEnabled,
      isSmaaEnabled: this.isSmaaEnabled,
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
      | 'roughness-metalness'
      | 'cluster-lights',
  ): GbufferIsolationCapability {
    if (subMode === 'normal-view' || subMode === 'ao') {
      if (!this.webgpuBackend) {
        return {
          supported: false,
          reason: `MRT normalView unavailable on tier ${this.quality} (webgl2 backend)`,
        };
      }
      if (this.quality !== 'high-60hz' || !this.gtaoNormalPrepass || !this.aoNode) {
        return {
          supported: false,
          reason: `MRT normalView unavailable on tier ${this.quality} (requires high-60hz with GTAO enabled)`,
        };
      }
    }
    return { supported: true };
  }

  public getDebugPassNodes(): {
    readonly scenePass: PassNode;
    readonly aoPrePassNode: PassNode | null;
    readonly opaquePrePassNode: PassNode | null;
    readonly aoNode: GTAONode | null;
    readonly aoBlurNode: DepthAwareAoBlurNode | null;
    readonly ssaoNode: WebGlSsaoNode | null;
    readonly contactShadowsNode: ContactShadowsNode | null;
    readonly smaaNode: EngineSmaaNode | null;
    readonly godraysNode: EngineGodraysNode | null;
    readonly localVolumetricNode: MacklinLocalVolumetricNode | null;
    readonly rcasNode: EngineRcasNode | null;
  } {
    return {
      scenePass: this.scenePass,
      aoPrePassNode: this.opaquePrePassNode,
      opaquePrePassNode: this.opaquePrePassNode,
      aoNode: this.aoNode,
      aoBlurNode: this.aoBlurNode,
      ssaoNode: this.ssaoNode,
      contactShadowsNode: this.contactShadowsNode,
      smaaNode: this.smaaNode,
      godraysNode: this.godraysNode,
      localVolumetricNode: this.localVolumetricNode,
      rcasNode: this.rcasNode,
    };
  }

  /** Estimates resident GPU VRAM allocated for half-res GTAO, depth-aware blur RTs, prepass, and blue-noise LUT. */
  public getGtaoVramBytes(width: number, height: number): number {
    if (!this.aoNode) return 0;
    const hw = Math.max(1, Math.round(width * 0.5));
    const hh = Math.max(1, Math.round(height * 0.5));
    const aoRtBytes = hw * hh * 1; // RedFormat UnsignedByte
    const blurRtBytes = hw * hh * 1 * 2; // horizontal + vertical RedFormat UnsignedByte (SOTA-2)
    const prepassBytes = this.gtaoNormalPrepass
      ? width * height * 8 + width * height * 4 // HalfFloat RGBA normals + depth
      : width * height * 4; // Depth only
    return BLUE_NOISE_LUT_BYTES + aoRtBytes + blurRtBytes + prepassBytes;
  }

  /** Estimates resident GPU VRAM across all EnginePostPipeline targets, LUTs, AA, Bloom, AO, and Contact Shadows. */
  public getPostVramBytes(width: number, height: number): number {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const px = w * h;
    const hw = Math.max(1, Math.round(w * 0.5));
    const hh = Math.max(1, Math.round(h * 0.5));

    let total = 0;

    if (this.opaquePrePassNode) {
      total += this.opaquePrePassHasNormals ? px * (8 + 4) : px * 4;
    }

    if (this.aoNode) {
      total += BLUE_NOISE_LUT_BYTES + hw * hh * 1 + hw * hh * 2;
    }

    if (this.ssaoNode) {
      total += this.ssaoNode.getVramBytes(w, h);
    }

    if (this.contactShadowsNode) {
      total += this.contactShadowsNode.getVramBytes(w, h);
    }

    total += this.godraysNode?.getVramBytes(w, h) ?? 0;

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
    return true;
  }

  /** Mutates `GTAONode` and `DepthAwareAoBlurNode` uniforms in-place with zero shader recompilation. */
  public setGtaoUniforms(params: GtaoUniformParams): boolean {
    if (!this.aoNode) return false;
    if (params.radius !== undefined) {
      const nextRadius = Math.max(0.01, safeFinite(params.radius, this.aoNode.radius.value));
      this.aoNode.radius.value = nextRadius;
      if (this.aoBlurNode) {
        this.aoBlurNode.radius.value = nextRadius;
      }
    }
    if (params.thickness !== undefined) {
      this.aoNode.thickness.value = Math.max(
        0.01,
        safeFinite(params.thickness, this.aoNode.thickness.value),
      );
    }
    if (params.scale !== undefined) {
      this.aoNode.scale.value = Math.max(0, safeFinite(params.scale, this.aoNode.scale.value));
    }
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

  private disposeGtaoResources(): void {
    this.aoBlurNode?.dispose();
    this.aoNode?.dispose();
    this.blueNoiseTexture?.dispose();
    this.aoBlurNode = null;
    this.aoNode = null;
    this.blueNoiseTexture = null;
    this.gtaoNormalPrepass = false;
    this.gtaoSamplesCount = 0;
  }

  private syncPrePassAndContextEffects(): boolean {
    const needNormals = this.webgpuBackend && this.gtaoEnabled && this.quality === 'high-60hz';
    const needDepth =
      needNormals ||
      this.gtaoEnabled ||
      this.ssaoEnabled ||
      this.contactShadowsEnabled ||
      this.godraysEnabled ||
      this.localVolumetricEnabled ||
      (this.softParticlesDepthRequested && this.quality !== 'mobile-balanced');

    let prePassChanged = false;
    if (!needDepth) {
      if (this.opaquePrePassNode !== null) {
        this.opaquePrePassNode.dispose();
        this.opaquePrePassNode = null;
        this.opaquePrePassHasNormals = false;
        prePassChanged = true;
      }
    } else if (this.opaquePrePassNode === null || this.opaquePrePassHasNormals !== needNormals) {
      this.opaquePrePassNode?.dispose();
      if (needNormals) {
        const prePass = pass(this.scene, this.camera);
        prePass.transparent = false;
        prePass.setMRT(mrt({ output: normalView }));
        this.opaquePrePassNode = prePass;
        this.opaquePrePassHasNormals = true;
      } else {
        const dPass = depthPass(this.scene, this.camera);
        dPass.transparent = false;
        this.opaquePrePassNode = dPass;
        this.opaquePrePassHasNormals = false;
      }
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.opaquePrePassNode.setSize(this.lastWidth, this.lastHeight);
      }
      prePassChanged = true;
    }

    // 1. Rebuild GTAO (+ DepthAwareAoBlur + 4-tap bilateral upsample + optional bent-sky factor)
    this.disposeGtaoResources();
    let aoContextNode: Node | null = null;

    if (this.gtaoEnabled && this.opaquePrePassNode) {
      const useNormalPrepass = this.opaquePrePassHasNormals;
      this.gtaoNormalPrepass = useNormalPrepass;
      const samples = this.gtaoSamplesConfig ?? (useNormalPrepass ? 12 : 8);
      this.gtaoSamplesCount = samples;

      const depthTexNode = this.opaquePrePassNode.getTextureNode('depth');
      const normalTexNode = useNormalPrepass
        ? this.opaquePrePassNode.getTextureNode('output')
        : null;

      const gtao = ao(depthTexNode, normalTexNode as unknown as Node, this.camera);
      gtao.resolutionScale = 0.5;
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

      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.aoNode.setSize(this.lastWidth, this.lastHeight);
        this.aoBlurNode.setSize(this.lastWidth, this.lastHeight);
      }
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
        });
        if (this.lastWidth > 0 && this.lastHeight > 0) {
          this.contactShadowsNode.setSize(this.lastWidth, this.lastHeight);
        }
      }
    } else if (this.contactShadowsNode) {
      this.contactShadowsNode.dispose();
      this.contactShadowsNode = null;
    }

    // 3. Keep SSAO / Godrays / Local Volumetric depth references synced if pre-pass node changed
    if (this.ssaoNode && this.opaquePrePassNode) {
      this.ssaoNode.setDepthNode(this.opaquePrePassNode.getTextureNode('depth'));
    }
    if (this.godraysNode && this.opaquePrePassNode && prePassChanged) {
      this.godraysNode.setDepthNode(this.opaquePrePassNode.getTextureNode('depth') as TextureNode);
    }
    if (this.localVolumetricNode && this.opaquePrePassNode && prePassChanged) {
      this.localVolumetricNode.depthNode = this.opaquePrePassNode.getTextureNode('depth') as TextureNode;
      this.localVolumetricNode.needsUpdate = true;
    }

    // 4. Combine builtinAOContext + builtinShadowContext cleanly on scenePass
    const ctxData: Record<string, unknown> = {};
    if (aoContextNode) {
      ctxData.ao = aoContextNode;
    }
    if (this.contactShadowsNode && this.sunLight) {
      ctxData.shadow = this.contactShadowsNode.getTextureNode().sample(screenUV).r;
      ctxData.shadowLight = this.sunLight;
    }
    setPassContextNode(
      this.scenePass,
      Object.keys(ctxData).length > 0 ? context(null as unknown as Node, ctxData) : null,
    );

    this.pipeline.needsUpdate = true;
    return prePassChanged;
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
    if (this.gtaoEnabled === enabled && (this.aoNode !== null) === enabled) {
      return false;
    }
    this.gtaoEnabled = enabled;
    const changed = this.syncPrePassAndContextEffects();
    if (
      changed &&
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode) &&
      this.ldrBaseOutputNode
    ) {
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
    this.syncPrePassAndContextEffects();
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
    const changed = this.syncPrePassAndContextEffects();
    if (
      changed &&
      (this.ssaoNode || this.godraysNode || this.localVolumetricNode) &&
      this.ldrBaseOutputNode
    ) {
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
    this.syncPrePassAndContextEffects();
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
    this.syncPrePassAndContextEffects();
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
    this.lastWidth = width;
    this.lastHeight = height;
    this.scenePass.setSize(width, height);
    this.opaquePrePassNode?.setSize(width, height);
    this.aoNode?.setSize(width, height);
    this.aoBlurNode?.setSize(width, height);
    this.ssaoNode?.setSize(width, height);
    this.contactShadowsNode?.setSize(width, height);
    this.godraysNode?.setSize(width, height);
    this.smaaNode?.setSize(width, height);
    this.rcasNode?.setSize(width, height);

    resizeBloomNodeSafely(this.bloomNode, width, height);
  }

  public render(): void {
    this.pipeline.render();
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
    this.opaquePrePassNode?.dispose();
    this.opaquePrePassNode = null;
    this.opaquePrePassHasNormals = false;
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
  EngineSmaaNode,
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
  engineSmaa,
  WebGlSsaoNode,
  applySsaoPostScenePassHdr,
  createWebGlSsao,
  upsampleAoDepthAware,
  ContactShadowsNode,
  createContactShadows,
};
