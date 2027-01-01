import * as THREE from 'three';
import {
  Node,
  NodeMaterial,
  QuadMesh,
  RendererUtils,
  NodeUpdateType,
  type NodeBuilder,
  type NodeFrame,
  type PassNode,
  type TextureNode,
  type UniformNode,
} from 'three/webgpu';
import {
  Break,
  Fn,
  If,
  Loop,
  abs,
  clamp,
  context,
  depthToViewZ,
  dot,
  float,
  floor,
  fract,
  getScreenPositionAndDepth,
  getViewPosition,
  int,
  interleavedGradientNoise,
  isBackgroundDepth,
  ivec2,
  length,
  log2,
  luminance,
  max,
  min,
  mix,
  normalize,
  passTexture,
  pow,
  reference,
  reflect,
  safeHalfFloat,
  screenCoordinate,
  screenUV,
  select,
  smoothstep,
  texture,
  textureLoad,
  textureSize,
  uint,
  uniform,
  unpackOctahedralToNormal,
  uv,
  uvec2,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { HiZPyramidSystem, SharedHiZPyramidView } from './tsl-hiz-pyramid.js';
import { PREV_HDR_MIP_COUNT, type PrevHdrPyramidNode } from './tsl-prev-hdr-pyramid.js';
import {
  SSR_DEFAULT_INTENSITY,
  SSR_DEFAULT_MAX_DISTANCE,
  SSR_DEFAULT_MAX_ROUGHNESS,
  SSR_DEFAULT_MAX_STEPS,
  SSR_DEFAULT_THICKNESS,
} from './tsl-pass-defaults.js';

export {
  SSR_DEFAULT_INTENSITY,
  SSR_DEFAULT_MAX_DISTANCE,
  SSR_DEFAULT_MAX_ROUGHNESS,
  SSR_DEFAULT_MAX_STEPS,
  SSR_DEFAULT_THICKNESS,
};
export const SSR_ROUGHNESS_FADE_START = 0.35 as const;
export const SSR_DEFAULT_MAX_LUMINANCE = 12.0 as const;
export const SSR_FALLBACK_MARCH_STEPS = 20 as const;
export const SSR_FALLBACK_BINARY_STEPS = 4 as const;
export const SSR_DEFAULT_BORDER_FADE = 0.15 as const;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
  addStack(): void;
  removeStack(): void;
}

export interface EngineHiZSsrOptions {
  readonly intensity?: number;
  readonly maxDistance?: number;
  readonly maxRoughness?: number;
  readonly thickness?: number;
  readonly maxSteps?: number;
  readonly maxLuminance?: number;
  readonly screenEdgeFade?: number;
  readonly resolutionScale?: number;
  readonly hiZView?: SharedHiZPyramidView | null;
  readonly hiZPyramid?: HiZPyramidSystem | null;
  readonly velocityNode?: TextureNode | null;
}

export interface SsrRayBudgetCpuResult {
  readonly active: boolean;
  readonly roughnessFade: number;
  readonly maxSteps: number;
  readonly usedHiZ: boolean;
}

function maxIvec2(a: Node<'ivec2'>, b: Node<'ivec2'>): Node<'ivec2'> {
  return max(a as unknown as Node<'vec2'>, b as unknown as Node<'vec2'>) as unknown as Node<'ivec2'>;
}

function clampIvec2(
  v: Node<'ivec2'>,
  lo: Node<'ivec2'>,
  hi: Node<'ivec2'>,
): Node<'ivec2'> {
  return clamp(
    v as unknown as Node<'vec2'>,
    lo as unknown as Node<'vec2'>,
    hi as unknown as Node<'vec2'>,
  ) as unknown as Node<'ivec2'>;
}

function maxInt(a: Node<'int'>, b: Node<'int'>): Node<'int'> {
  return max(a as unknown as Node<'float'>, b as unknown as Node<'float'>) as unknown as Node<'int'>;
}

function minInt(a: Node<'int'>, b: Node<'int'>): Node<'int'> {
  return min(a as unknown as Node<'float'>, b as unknown as Node<'float'>) as unknown as Node<'int'>;
}

function safeFinite(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  const span = Math.max(edge1 - edge0, 1e-6);
  const t = Math.max(0, Math.min(1, (x - edge0) / span));
  return t * t * (3 - 2 * t);
}

function createPlaceholderFloatTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    new Float32Array([0.0]),
    1,
    1,
    THREE.RedFormat,
    THREE.FloatType,
  );
  tex.name = 'HiZSSR / PlaceholderHiZ';
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function enforceNearestFilterIfTexture(node: TextureNode | null | undefined): void {
  const tex = node?.value;
  if (!tex || !tex.isTexture) return;
  if (tex.minFilter !== THREE.NearestFilter) {
    tex.minFilter = THREE.NearestFilter;
    tex.needsUpdate = true;
  }
  if (tex.magFilter !== THREE.NearestFilter) {
    tex.magFilter = THREE.NearestFilter;
    tex.needsUpdate = true;
  }
}

/**
 * Pure CPU reference evaluating the SSR roughness gate (`[0.35, maxRoughness]`) and ray step budget.
 */
export function evaluateSsrRayBudgetCpu(
  roughness: number,
  maxRoughness: number = SSR_DEFAULT_MAX_ROUGHNESS,
  maxSteps: number = SSR_DEFAULT_MAX_STEPS,
  hasHiZNear = true,
): SsrRayBudgetCpuResult {
  const r = Math.max(0, Math.min(1, safeFinite(roughness, 1.0)));
  const rMax = Math.max(0.05, Math.min(0.75, safeFinite(maxRoughness, SSR_DEFAULT_MAX_ROUGHNESS)));
  const budget = hasHiZNear
    ? Math.max(1, Math.min(48, Math.round(safeFinite(maxSteps, SSR_DEFAULT_MAX_STEPS))))
    : SSR_FALLBACK_MARCH_STEPS;

  if (r > rMax) {
    return { active: false, roughnessFade: 0.0, maxSteps: 0, usedHiZ: hasHiZNear };
  }

  const rLo = Math.min(SSR_ROUGHNESS_FADE_START, Math.max(0.0, rMax - 0.05));
  const rHi = Math.max(rLo + 1e-4, rMax);
  const fade = 1.0 - smoothstepCpu(rLo, rHi, r);
  return {
    active: fade > 1e-4,
    roughnessFade: fade,
    maxSteps: budget,
    usedHiZ: hasHiZNear,
  };
}

/**
 * Pure CPU reference computing the GGX cone-trace `PrevHdrPyramidNode` mip level `[0..4]`.
 */
export function computeSsrConeMipCpu(
  roughness: number,
  hitDistance: number,
  hitViewDepth: number,
  proj11: number,
  halfResHeight: number,
  maxMip: number = PREV_HDR_MIP_COUNT - 1,
): number {
  const r = Math.max(0, Math.min(1, safeFinite(roughness, 0)));
  const dist = Math.max(0, safeFinite(hitDistance, 0));
  const depth = Math.max(0.1, Math.abs(safeFinite(hitViewDepth, 1)));
  const p11 = Math.max(0.01, Math.abs(safeFinite(proj11, 1)));
  const h = Math.max(1, safeFinite(halfResHeight, 360));
  const hiMip = Math.max(0, safeFinite(maxMip, PREV_HDR_MIP_COUNT - 1));

  const worldConeRadius = r * r * dist;
  const pxConeRadius = (worldConeRadius * p11 * 0.5 * h) / depth;
  if (pxConeRadius <= 1.0) return 0.0;
  return Math.max(0.0, Math.min(hiMip, Math.log2(pxConeRadius)));
}

/**
 * Pure CPU reference for joint depth + roughness bilateral upsample weight used by
 * {@link upsampleSsrDepthAware}.
 */
export function upsampleSsrBilateralWeightCpu(
  spatialWeight: number,
  deltaViewZ: number,
  deltaRoughness: number,
): number {
  const sw = Math.max(0, safeFinite(spatialWeight, 0));
  const dz = Math.abs(safeFinite(deltaViewZ, 0));
  const dr = Math.abs(safeFinite(deltaRoughness, 0));
  const depthW = 1.0 / (1.0 + dz * dz * 16.0);
  const roughW = Math.exp(-dr * 12.0);
  return sw * depthW * roughW;
}

/**
 * 4-tap depth-only bilateral upsample of half-resolution `EngineHiZSsrNode` output
 * (or 1-binding bilinear clamp fallback when `opaqueDepthTexNode === null` on strict
 * 16-sampled-texture WebGPU adapters), returning premultiplied
 * `vec4(radiance * coverage, coverage)` for `scenePass.contextNode.indirectSpecular`
 * with `0` extra full-resolution render targets.
 *
 * When `opaqueDepthTexNode !== null`, uses only 2 texture bindings (`ssrTexNode` +
 * `opaqueDepthTexNode`) via `textureLoad` and weights `1 / (1 + dz^2 * 16)`.
 * When `opaqueDepthTexNode === null`, uses only 1 texture binding (`ssrTexNode`).
 */
export function upsampleSsrDepthAware(
  ssrTexNode: TextureNode,
  opaqueDepthTexNode: TextureNode | null,
  camera: THREE.Camera,
): Node<'vec4'>;
export function upsampleSsrDepthAware(
  ssrTexNode: TextureNode,
  opaqueDepthTexNode: TextureNode | null,
  prePassTexNode: TextureNode | null,
  camera: THREE.Camera,
): Node<'vec4'>;
export function upsampleSsrDepthAware(
  ssrTexNode: TextureNode,
  opaqueDepthTexNode: TextureNode | null,
  cameraOrPrePass: THREE.Camera | TextureNode | null,
  maybeCamera?: THREE.Camera,
): Node<'vec4'>;
export function upsampleSsrDepthAware(
  ssrTexNode: TextureNode,
  opaqueDepthTexNode: TextureNode | null,
  cameraOrPrePass: THREE.Camera | TextureNode | null,
  maybeCamera?: THREE.Camera,
): Node<'vec4'> {
  const camera = maybeCamera ?? (cameraOrPrePass as THREE.Camera);

  if (opaqueDepthTexNode === null) {
    return Fn(() => {
      const ssrSizeF = vec2(maxIvec2(ivec2(textureSize(ssrTexNode, 0)), ivec2(1))).toConst();
      const halfPx = vec2(0.5).div(ssrSizeF).toConst();
      const clampedUv = clamp(screenUV, halfPx, vec2(1.0).sub(halfPx)).toConst();
      const sampled = ssrTexNode.sample(clampedUv).level(float(0.0)).toConst();
      return vec4(max(sampled.rgb, vec3(0.0)), clamp(sampled.a, float(0.0), float(1.0)));
    })();
  }

  const camNear = reference('near', 'float', camera) as unknown as Node<'float'>;
  const camFar = reference('far', 'float', camera) as unknown as Node<'float'>;

  return Fn(() => {
    const ssrSizeI = ivec2(textureSize(ssrTexNode, 0)).toConst();
    const ssrSizeF = vec2(maxIvec2(ssrSizeI, ivec2(1))).toConst();
    const ssrMaxTexel = maxIvec2(ssrSizeI.sub(ivec2(1)), ivec2(0)).toConst();

    const fullSizeI = ivec2(textureSize(opaqueDepthTexNode, 0)).toConst();
    const fullSizeF = vec2(maxIvec2(fullSizeI, ivec2(1))).toConst();
    const fullMaxTexel = maxIvec2(fullSizeI.sub(ivec2(1)), ivec2(0)).toConst();

    const centerFullCoord = clampIvec2(ivec2(screenUV.mul(fullSizeF)), ivec2(0), fullMaxTexel).toConst();
    const centerRawDepth = textureLoad(opaqueDepthTexNode, centerFullCoord).r.toConst();
    const centerZ = depthToViewZ(centerRawDepth, camNear, camFar, camera).toConst();

    const fCoord = screenUV.mul(ssrSizeF).sub(0.5).toConst();
    const baseTexel = floor(fCoord).toConst();
    const f = fract(fCoord).toConst();

    const tap = (ox: number, oy: number, spatialW: Node<'float'>) => {
      const halfCoord = clampIvec2(ivec2(baseTexel).add(ivec2(ox, oy)), ivec2(0), ssrMaxTexel).toConst();
      const ssrVal = textureLoad(ssrTexNode, halfCoord).toConst();

      const tapUv = vec2(halfCoord).add(0.5).div(ssrSizeF).toConst();
      const tapFullCoord = clampIvec2(ivec2(tapUv.mul(fullSizeF)), ivec2(0), fullMaxTexel).toConst();
      const tapZ = depthToViewZ(
        textureLoad(opaqueDepthTexNode, tapFullCoord).r,
        camNear,
        camFar,
        camera,
      ).toConst();

      const dz = abs(tapZ.sub(centerZ)).toConst();
      const depthW = float(1.0).div(float(1.0).add(dz.mul(dz).mul(16.0)));
      const w = spatialW.mul(depthW).toConst();
      return { weightedSsr: ssrVal.mul(w), weight: w };
    };

    const oneMinusFx = float(1.0).sub(f.x);
    const oneMinusFy = float(1.0).sub(f.y);
    const t00 = tap(0, 0, oneMinusFx.mul(oneMinusFy));
    const t10 = tap(1, 0, f.x.mul(oneMinusFy));
    const t01 = tap(0, 1, oneMinusFx.mul(f.y));
    const t11 = tap(1, 1, f.x.mul(f.y));

    const sumSsr = t00.weightedSsr.add(t10.weightedSsr).add(t01.weightedSsr).add(t11.weightedSsr).toConst();
    const sumW = t00.weight.add(t10.weight).add(t01.weight).add(t11.weight).toConst();
    const fallbackSsr = textureLoad(
      ssrTexNode,
      clampIvec2(ivec2(screenUV.mul(ssrSizeF)), ivec2(0), ssrMaxTexel),
    );
    const resolved = select(
      sumW.greaterThan(float(1e-4)),
      sumSsr.div(max(sumW, float(1e-4))),
      fallbackSsr,
    );

    const outPremult = vec4(max(resolved.rgb, vec3(0.0)), clamp(resolved.a, float(0.0), float(1.0)));
    return select(isBackgroundDepth(centerRawDepth), vec4(0.0, 0.0, 0.0, 0.0), outPremult);
  })();
}

/**
 * Half-Resolution Hi-Z Cone-Traced Screen-Space Reflections (`EngineHiZSsrNode`, F2b).
 *
 * - Half-res `RGBA16F` target (`depthBuffer: false`), output premultiplied `vec4(radiance * coverage, coverage)`.
 * - 2×2 closest-depth selection (`reversedDepth ? max : min`) + roughness gate (`[0.35, uMaxRoughness]`).
 * - Stackless Hi-Z traversal on `SharedHiZPyramidView` (`hiZNear` mips `N..0`, `<= uMaxSteps`),
 *   falling back to 20-step exponential + 4-step binary refinement when Hi-Z is unavailable.
 * - Full-res `opaquePrePassNode` depth-thickness + octahedral normal validation at `hitUV` via `textureLoad`.
 * - Dynamic object reprojection via optional `velocityNode` (`hitUV - velocity * (0.5, -0.5)`) or pure
 *   camera reprojection via `PrevHdrPyramidNode.uPrevViewProjMatrix`.
 * - Roughness-aware GGX cone mip sampling via `prevHdrPyramid.sampleAtLod(prevUV, mipLod)` (`textureSampleLevel`,
 *   zero `textureSample` inside branches) with luminance clamp, border/roughness/facing/distance fades.
 */
export class EngineHiZSsrNode extends Node<'vec4'> {
  public static get type(): string {
    return 'EngineHiZSsrNode';
  }

  public depthNode: TextureNode;
  public prePassNode: TextureNode;
  public prevHdrPyramid: PrevHdrPyramidNode;
  public velocityNode: TextureNode | null;
  public readonly camera: THREE.Camera;

  public readonly uIntensity: UniformNode<'float'>;
  public readonly uMaxDistance: UniformNode<'float'>;
  public readonly uMaxRoughness: UniformNode<'float'>;
  public readonly uThickness: UniformNode<'float'>;
  public readonly uMaxSteps: UniformNode<'int'>;
  public readonly uMaxLuminance: UniformNode<'float'>;
  public readonly uScreenEdgeFade: UniformNode<'float'>;
  public resolutionScale: number;

  private _hiZPyramid: HiZPyramidSystem | null;
  private _hiZView: SharedHiZPyramidView | null;
  private readonly _placeholderHiZTex: THREE.DataTexture;
  private readonly _hiZTexNode: TextureNode;
  private readonly _uHiZSize = uniform(new THREE.Vector2(1, 1));
  private readonly _uHiZMaxMip = uniform(0, 'int') as UniformNode<'int'>;

  private readonly _cameraProjectionMatrix: UniformNode<'mat4'>;
  private readonly _cameraProjectionMatrixInverse: UniformNode<'mat4'>;
  private readonly _cameraWorldMatrix: UniformNode<'mat4'>;
  private readonly _uProj11 = uniform(1.0);
  private readonly _cameraNear: Node<'float'>;
  private readonly _cameraFar: Node<'float'>;

  private readonly _renderTarget: THREE.RenderTarget;
  private readonly _material: NodeMaterial;
  private readonly _textureNode: TextureNode;

  private _hasHiZActive = false;
  private _isPackedDual = false;
  private _hasVelocity = false;
  private _builtReversedDepth = true;
  private _sharedContext: Node | null = null;
  private _isSetupComplete = false;
  private _disposed = false;

  constructor(
    depthNode: TextureNode,
    prePassNode: TextureNode,
    prevHdrPyramid: PrevHdrPyramidNode,
    camera: THREE.Camera,
    options?: EngineHiZSsrOptions,
  ) {
    super('vec4');

    this.depthNode = depthNode;
    this.prePassNode = prePassNode;
    this.prevHdrPyramid = prevHdrPyramid;
    this.camera = camera;
    this.velocityNode = options?.velocityNode ?? null;
    this._hiZPyramid = options?.hiZPyramid ?? null;
    this._hiZView = options?.hiZView ?? this._hiZPyramid?.getSharedView() ?? null;
    this.resolutionScale = Math.max(0.25, Math.min(1.0, safeFinite(options?.resolutionScale, 0.5)));

    this.uIntensity = uniform(Math.max(0.0, safeFinite(options?.intensity, SSR_DEFAULT_INTENSITY)));
    this.uMaxDistance = uniform(Math.max(1.0, safeFinite(options?.maxDistance, SSR_DEFAULT_MAX_DISTANCE)));
    this.uMaxRoughness = uniform(
      Math.max(0.05, Math.min(0.75, safeFinite(options?.maxRoughness, SSR_DEFAULT_MAX_ROUGHNESS))),
    );
    this.uThickness = uniform(Math.max(0.01, safeFinite(options?.thickness, SSR_DEFAULT_THICKNESS)));
    this.uMaxSteps = uniform(
      Math.max(1, Math.min(48, Math.round(safeFinite(options?.maxSteps, SSR_DEFAULT_MAX_STEPS)))),
      'int',
    ) as UniformNode<'int'>;
    this.uMaxLuminance = uniform(
      Math.max(0.1, safeFinite(options?.maxLuminance, SSR_DEFAULT_MAX_LUMINANCE)),
    );
    this.uScreenEdgeFade = uniform(
      Math.max(0.01, Math.min(0.45, safeFinite(options?.screenEdgeFade, SSR_DEFAULT_BORDER_FADE))),
    );

    this._cameraProjectionMatrix = uniform(camera.projectionMatrix);
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse);
    this._cameraWorldMatrix = uniform(camera.matrixWorld);
    this._cameraNear = reference('near', 'float', camera) as unknown as Node<'float'>;
    this._cameraFar = reference('far', 'float', camera) as unknown as Node<'float'>;

    this._placeholderHiZTex = createPlaceholderFloatTexture();
    this._hiZTexNode = texture(this._placeholderHiZTex);

    this._renderTarget = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    this._renderTarget.texture.name = 'HiZSSR / Reflections (RGBA16F Half)';
    this._renderTarget.texture.colorSpace = THREE.NoColorSpace;
    this._renderTarget.texture.generateMipmaps = false;

    this._material = new NodeMaterial();
    this._material.name = 'EngineHiZSsr';
    this._material.depthTest = false;
    this._material.depthWrite = false;

    this._textureNode = passTexture(this as unknown as PassNode, this._renderTarget.texture);
    this.updateBeforeType = NodeUpdateType.FRAME;

    this.syncHiZBindingState();
    this._hasVelocity = this.velocityNode !== null;
  }

  public get renderTarget(): THREE.RenderTarget {
    return this._renderTarget;
  }

  public get material(): NodeMaterial {
    return this._material;
  }

  public get isHiZActive(): boolean {
    return this._hasHiZActive;
  }

  public get isSetupComplete(): boolean {
    return this._isSetupComplete;
  }

  public getTextureNode(): TextureNode {
    return this._textureNode;
  }

  public setUniforms(params: {
    readonly intensity?: number;
    readonly maxDistance?: number;
    readonly maxRoughness?: number;
    readonly thickness?: number;
    readonly maxSteps?: number;
    readonly maxLuminance?: number;
    readonly screenEdgeFade?: number;
  }): void {
    if (params.intensity !== undefined) {
      this.uIntensity.value = Math.max(0.0, safeFinite(params.intensity, this.uIntensity.value));
    }
    if (params.maxDistance !== undefined) {
      this.uMaxDistance.value = Math.max(1.0, safeFinite(params.maxDistance, this.uMaxDistance.value));
    }
    if (params.maxRoughness !== undefined) {
      this.uMaxRoughness.value = Math.max(
        0.05,
        Math.min(0.75, safeFinite(params.maxRoughness, this.uMaxRoughness.value)),
      );
    }
    if (params.thickness !== undefined) {
      this.uThickness.value = Math.max(0.01, safeFinite(params.thickness, this.uThickness.value));
    }
    if (params.maxSteps !== undefined) {
      this.uMaxSteps.value = Math.max(
        1,
        Math.min(48, Math.round(safeFinite(params.maxSteps, this.uMaxSteps.value))),
      );
    }
    if (params.maxLuminance !== undefined) {
      this.uMaxLuminance.value = Math.max(
        0.1,
        safeFinite(params.maxLuminance, this.uMaxLuminance.value),
      );
    }
    if (params.screenEdgeFade !== undefined) {
      this.uScreenEdgeFade.value = Math.max(
        0.01,
        Math.min(0.45, safeFinite(params.screenEdgeFade, this.uScreenEdgeFade.value)),
      );
    }
  }

  public setVelocityNode(velocityNode: TextureNode | null): void {
    const hadVel = this.velocityNode !== null;
    const hasVel = velocityNode !== null;
    this.velocityNode = velocityNode;
    this._hasVelocity = hasVel;
    if (this._isSetupComplete && hadVel !== hasVel) {
      this.rebuildMaterial();
    }
  }

  public setHiZView(view: SharedHiZPyramidView | null): void {
    this._hiZView = view;
    const topologyChanged = this.syncHiZBindingState();
    if (this._isSetupComplete && topologyChanged) {
      this.rebuildMaterial();
    }
  }

  public setHiZPyramid(pyramid: HiZPyramidSystem | null): void {
    this._hiZPyramid = pyramid;
    this.setHiZView(pyramid ? pyramid.getSharedView() : null);
  }

  public setDepthAndPrePassNodes(depthNode: TextureNode, prePassNode: TextureNode): void {
    this.depthNode = depthNode;
    this.prePassNode = prePassNode;
    if (this._isSetupComplete) {
      this.rebuildMaterial();
    }
  }

  /**
   * Computes exact half-resolution `RGBA16F` VRAM in bytes (`8 B/px` at `W/2 x H/2`).
   */
  public getVramBytes(width: number, height: number): number {
    const safeW = Math.max(0, Math.floor(safeFinite(width, 0)));
    const safeH = Math.max(0, Math.floor(safeFinite(height, 0)));
    if (safeW === 0 || safeH === 0) return 0;
    const hw = Math.max(1, Math.floor(safeW * this.resolutionScale));
    const hh = Math.max(1, Math.floor(safeH * this.resolutionScale));
    return hw * hh * 8;
  }

  public setSize(width: number, height: number): void {
    if (this._disposed) return;
    const hw = Math.max(1, Math.floor(Math.max(1, width) * this.resolutionScale));
    const hh = Math.max(1, Math.floor(Math.max(1, height) * this.resolutionScale));
    if (this._renderTarget.width !== hw || this._renderTarget.height !== hh) {
      this._renderTarget.setSize(hw, hh);
    }
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (this._disposed || !renderer || !this._isSetupComplete) {
      return undefined;
    }

    this.updatePassMultipleTextures();
    enforceNearestFilterIfTexture(this.prePassNode);

    if (this._hiZPyramid) {
      this._hiZView = this._hiZPyramid.getSharedView();
      if (this.syncHiZBindingState()) {
        this.rebuildMaterial();
      }
    }

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    this.camera.updateMatrixWorld();
    this._cameraWorldMatrix.value.copy(this.camera.matrixWorld);
    this._cameraProjectionMatrix.value.copy(this.camera.projectionMatrix);
    this._cameraProjectionMatrixInverse.value.copy(this.camera.projectionMatrixInverse);
    this._uProj11.value = Math.abs(this.camera.projectionMatrix.elements[5] ?? 1.0);

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(this._renderTarget);
    _quadMesh.material = this._material;
    _quadMesh.name = 'EngineHiZSsr';
    _quadMesh.render(renderer);
    RendererUtils.restoreRendererState(renderer, _rendererState);

    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    this._sharedContext = context(internalBuilder.getSharedContext());

    // Build PrePass & PrevHdr dependencies before EngineHiZSsrNode registers sequentially
    internalBuilder.addStack();
    this.depthNode.build(builder);
    this.prePassNode.build(builder);
    if (this.velocityNode) {
      this.velocityNode.build(builder);
    }
    this.prevHdrPyramid.build(builder);
    internalBuilder.removeStack();

    this.updatePassMultipleTextures();
    enforceNearestFilterIfTexture(this.prePassNode);

    if (this._hiZPyramid) {
      this._hiZView = this._hiZPyramid.getSharedView();
    }
    this.syncHiZBindingState();
    this._hasVelocity = this.velocityNode !== null;
    this._builtReversedDepth = builder.renderer.reversedDepthBuffer === true;
    this._isSetupComplete = true;

    this.rebuildMaterial();
    return this._textureNode;
  }

  public override dispose(): void {
    this._disposed = true;
    super.dispose();
    this._renderTarget.dispose();
    this._material.dispose();
    this._placeholderHiZTex.dispose();
    this._isSetupComplete = false;
  }

  private syncHiZBindingState(): boolean {
    const view = this._hiZView;
    const tex =
      view && view.nearActive
        ? view.isPackedDual && view.packedDualTexture
          ? view.packedDualTexture
          : view.hiZNear
        : null;

    const nextHasHiZ = tex !== null && (view?.mipCount ?? 0) > 0;
    const nextPackedDual = Boolean(view?.isPackedDual && view.nearChannelIndex === 1);
    const changed = nextHasHiZ !== this._hasHiZActive || nextPackedDual !== this._isPackedDual;

    this._hasHiZActive = nextHasHiZ;
    this._isPackedDual = nextPackedDual;

    if (nextHasHiZ && tex && view) {
      this._hiZTexNode.value = tex;
      this._uHiZSize.value.set(Math.max(1, view.width), Math.max(1, view.height));
      this._uHiZMaxMip.value = Math.max(0, view.mipCount - 1);
    } else {
      this._hiZTexNode.value = this._placeholderHiZTex;
      this._uHiZSize.value.set(1, 1);
      this._uHiZMaxMip.value = 0;
    }

    return changed;
  }

  private updatePassMultipleTextures(): void {
    const maybeUpdate = (node: TextureNode | null | undefined): void => {
      if (!node) return;
      (node as unknown as { updateTexture?: () => void }).updateTexture?.();
    };
    maybeUpdate(this.depthNode);
    maybeUpdate(this.prePassNode);
    maybeUpdate(this.velocityNode);
  }

  private rebuildMaterial(): void {
    const isRevZ = this._builtReversedDepth;
    const useHiZ = this._hasHiZActive;
    const usePackedDual = this._isPackedDual;
    const useVelocity = this._hasVelocity && this.velocityNode !== null;
    const isPerspective = (this.camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;

    const ssrFn = Fn(() => {
      const uvNode = uv();
      const fullSizeI = ivec2(textureSize(this.depthNode, 0)).toConst();
      const fullSizeF = vec2(maxIvec2(fullSizeI, ivec2(1))).toConst();
      const fullMaxTexel = maxIvec2(fullSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const preSizeI = ivec2(textureSize(this.prePassNode, 0)).toConst();
      const preMaxTexel = maxIvec2(preSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const halfSizeI = maxIvec2(fullSizeI.div(ivec2(2)), ivec2(1)).toConst();
      const halfMaxTexel = maxIvec2(halfSizeI.sub(ivec2(1)), ivec2(0)).toConst();
      const halfCoord = clampIvec2(ivec2(uvNode.mul(vec2(halfSizeI))), ivec2(0), halfMaxTexel).toConst();
      const baseFull = halfCoord.mul(ivec2(2)).toConst();

      // 1. 2x2 closest-depth selection (reversedDepth ? max : min)
      const bestDepth = float(isRevZ ? -1.0 : 2.0).toVar();
      const bestCoord = clampIvec2(baseFull, ivec2(0), fullMaxTexel).toVar();

      for (let qy = 0; qy < 2; qy++) {
        for (let qx = 0; qx < 2; qx++) {
          const fc = clampIvec2(baseFull.add(ivec2(qx, qy)), ivec2(0), fullMaxTexel).toConst();
          const fd = textureLoad(this.depthNode, fc).r.toConst();
          const isCloser = isRevZ ? fd.greaterThan(bestDepth) : fd.lessThan(bestDepth);
          If(isCloser, () => {
            bestDepth.assign(fd);
            bestCoord.assign(fc);
          });
        }
      }

      const bestPreCoord = clampIvec2(
        ivec2(vec2(bestCoord).mul(vec2(maxIvec2(preSizeI, ivec2(1)))).div(fullSizeF)),
        ivec2(0),
        preMaxTexel,
      ).toConst();
      const packed = textureLoad(this.prePassNode, bestPreCoord).toConst();
      const viewNormal = unpackOctahedralToNormal(packed.rg).toConst();
      const roughness = clamp(packed.b, float(0.0), float(1.0)).toConst();

      // Roughness gate: smooth fade across [0.35, uMaxRoughness]
      const rFadeLo = min(
        float(SSR_ROUGHNESS_FADE_START),
        max(this.uMaxRoughness.sub(0.05), float(0.0)),
      ).toConst();
      const rFadeHi = max(rFadeLo.add(1e-4), this.uMaxRoughness).toConst();
      const roughnessFade = float(1.0).sub(smoothstep(rFadeLo, rFadeHi, roughness)).toConst();

      const bestUV = vec2(bestCoord).add(0.5).div(fullSizeF).toConst();
      const viewPosition = getViewPosition(
        bestUV,
        bestDepth,
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const viewIncidentDir = (
        isPerspective ? normalize(viewPosition) : vec3(0.0, 0.0, -1.0)
      ).toConst();
      const viewReflectDir = normalize(reflect(viewIncidentDir, viewNormal)).toConst();

      const rayLen = this.uMaxDistance.toVar();
      if (isPerspective) {
        const endZ = viewPosition.z.add(viewReflectDir.z.mul(rayLen)).toConst();
        If(endZ.greaterThan(this._cameraNear.negate()).and(viewReflectDir.z.greaterThan(1e-5)), () => {
          const tNear = this._cameraNear.negate().sub(viewPosition.z).div(viewReflectDir.z);
          rayLen.assign(clamp(tNear, float(0.0), this.uMaxDistance));
        });
      }

      const d1ViewPos = viewPosition.add(viewReflectDir.mul(rayLen)).toConst();
      const origin = vec3(bestUV, bestDepth).toConst();
      const rawEnd = getScreenPositionAndDepth(d1ViewPos, this._cameraProjectionMatrix).toConst();
      const rawExtent = rawEnd.xy.sub(origin.xy).toConst();
      const exitT = vec2(
        select(rawExtent.x.greaterThanEqual(0.0), float(1.0).sub(origin.x), origin.x),
        select(rawExtent.y.greaterThanEqual(0.0), float(1.0).sub(origin.y), origin.y),
      ).div(max(abs(rawExtent), vec2(1e-7)));
      const clipRatio = clamp(min(exitT.x, exitT.y), float(0.0), float(1.0)).toConst();
      const end = mix(origin, rawEnd, clipRatio).toConst();
      const delta = end.sub(origin).toConst();

      const pixelSpan = length(delta.xy.mul(vec2(halfSizeI))).toConst();
      const frontFacing = dot(viewIncidentDir.negate(), viewNormal).greaterThan(float(0.0)).toConst();
      const shouldTrace = isBackgroundDepth(bestDepth)
        .not()
        .and(this.prevHdrPyramid.uHistoryValid.greaterThan(0.5))
        .and(roughness.lessThanEqual(this.uMaxRoughness))
        .and(roughnessFade.greaterThan(1e-4))
        .and(pixelSpan.greaterThan(0.5))
        .and(frontFacing)
        .toConst();

      const hit = float(0.0).toVar();
      const hitUV = bestUV.toVar();
      const hitRayDepth = bestDepth.toVar();
      const hitSceneDepth = bestDepth.toVar();

      const ign = interleavedGradientNoise(screenCoordinate.xy).toConst();

      If(shouldTrace, () => {
        if (useHiZ) {
          // 2a. Stackless Hi-Z traversal on hiZNear mips (N..0 half-res, <= uMaxSteps)
          const baseHiZDims = maxIvec2(ivec2(this._uHiZSize), ivec2(1)).toConst();
          const startMip = minInt(this._uHiZMaxMip, maxInt(int(0), this.uMaxSteps.div(int(4)))).toConst();
          const level = startMip.toVar();
          const startS = max(float(1.0).add(ign.mul(0.5)).div(max(pixelSpan, float(1.0))), float(1e-4)).toConst();
          const t = startS.toVar();

          Loop({ start: int(0), end: this.uMaxSteps, type: 'int', condition: '<' }, () => {
            If(t.greaterThanEqual(1.0), () => {
              Break();
            });

            const curUv = origin.xy.add(delta.xy.mul(t)).toConst();
            If(
              curUv.x.lessThan(0.0)
                .or(curUv.x.greaterThan(1.0))
                .or(curUv.y.lessThan(0.0))
                .or(curUv.y.greaterThan(1.0)),
              () => {
                Break();
              },
            );

            const mipW = maxInt(int(1), int(uint(baseHiZDims.x).shiftRight(uint(level)))).toConst();
            const mipH = maxInt(int(1), int(uint(baseHiZDims.y).shiftRight(uint(level)))).toConst();
            const mipDims = ivec2(mipW, mipH).toConst();
            const mipDimsF = vec2(mipDims).toConst();
            const cell = clampIvec2(ivec2(curUv.mul(mipDimsF)), ivec2(0), mipDims.sub(ivec2(1))).toConst();

            const rawHiZSample = textureLoad(this._hiZTexNode, cell, level).toConst();
            const cellDepth = (usePackedDual ? rawHiZSample.g : rawHiZSample.r).toConst();

            // Ray exit parameter tBoundary for the current mip cell
            const cellMinUv = vec2(cell).div(mipDimsF).toConst();
            const cellMaxUv = vec2(cell.add(ivec2(1))).div(mipDimsF).toConst();
            const boundUvX = select(delta.x.greaterThanEqual(0.0), cellMaxUv.x, cellMinUv.x);
            const boundUvY = select(delta.y.greaterThanEqual(0.0), cellMaxUv.y, cellMinUv.y);
            const tx = select(
              abs(delta.x).greaterThan(1e-7),
              boundUvX.sub(origin.x).div(delta.x),
              float(1e9),
            );
            const ty = select(
              abs(delta.y).greaterThan(1e-7),
              boundUvY.sub(origin.y).div(delta.y),
              float(1e9),
            );
            const epsNudge = float(0.02).div(max(mipDimsF.x, mipDimsF.y)).div(
              max(max(abs(delta.x), abs(delta.y)), float(1e-5)),
            );
            const tBoundary = min(min(tx, ty).add(max(epsNudge, float(1e-5))), float(1.0001)).toConst();
            const tExit = min(tBoundary, float(1.0)).toConst();

            const zEnter = origin.z.add(delta.z.mul(t)).toConst();
            const zExit = origin.z.add(delta.z.mul(tExit)).toConst();

            const segTouchesCell = isRevZ
              ? min(zEnter, zExit).lessThanEqual(cellDepth)
              : max(zEnter, zExit).greaterThanEqual(cellDepth);

            const enterBehind = isRevZ
              ? zEnter.lessThanEqual(cellDepth)
              : zEnter.greaterThanEqual(cellDepth);

            const rawTCross = select(
              abs(delta.z).greaterThan(1e-7),
              cellDepth.sub(origin.z).div(delta.z),
              t,
            );
            const tCross = select(enterBehind, t, clamp(rawTCross, t, tExit)).toConst();

            If(segTouchesCell, () => {
              If(level.equal(int(0)), () => {
                // Full-res confirmation at Mip 0 so 2x2 foreground edges never stall background rays
                const candUv = origin.xy.add(delta.xy.mul(tCross)).toConst();
                const candFull = clampIvec2(ivec2(candUv.mul(fullSizeF)), ivec2(0), fullMaxTexel).toConst();
                const fullD = textureLoad(this.depthNode, candFull).r.toConst();
                const rayZ = origin.z.add(delta.z.mul(tCross)).toConst();
                const behindFull = isRevZ ? rayZ.lessThanEqual(fullD) : rayZ.greaterThanEqual(fullD);

                If(behindFull.and(isBackgroundDepth(fullD).not()), () => {
                  hit.assign(1.0);
                  hitUV.assign(candUv);
                  hitRayDepth.assign(rayZ);
                  hitSceneDepth.assign(fullD);
                  Break();
                }).Else(() => {
                  t.assign(max(tBoundary, t.add(1e-4)));
                });
              }).Else(() => {
                t.assign(tCross);
                level.assign(maxInt(level.sub(int(1)), int(0)));
              });
            }).Else(() => {
              t.assign(max(tBoundary, t.add(1e-4)));
              level.assign(minInt(level.add(int(1)), this._uHiZMaxMip));
            });
          });
        } else {
          // 2b. Fallback: 20-step exponential march + 4-step binary refinement
          const prevS = float(0.0).toVar();
          const prevInFront = float(1.0).toVar();
          const candHit = float(0.0).toVar();
          const candS = float(0.0).toVar();
          const candPrevS = float(0.0).toVar();
          const candSceneD = bestDepth.toVar();

          Loop({ start: int(0), end: int(SSR_FALLBACK_MARCH_STEPS), type: 'int', condition: '<' }, ({ i }) => {
            const fracIdx = float(i).add(0.5 + 0.5).sub(0.5).add(ign.mul(0.5)).div(float(SSR_FALLBACK_MARCH_STEPS));
            const expS = fracIdx.mul(fracIdx).toConst();
            const minTexelS = float(i).add(1.0).div(max(pixelSpan, float(1.0)));
            const s = max(expS, minTexelS).toConst();

            If(s.greaterThan(1.0), () => {
              Break();
            });

            const sampleUv = origin.xy.add(delta.xy.mul(s)).toConst();
            If(
              sampleUv.x.lessThan(0.0)
                .or(sampleUv.x.greaterThan(1.0))
                .or(sampleUv.y.lessThan(0.0))
                .or(sampleUv.y.greaterThan(1.0)),
              () => {
                Break();
              },
            );

            const sampleTexel = clampIvec2(ivec2(sampleUv.mul(fullSizeF)), ivec2(0), fullMaxTexel).toConst();
            const rawD = textureLoad(this.depthNode, sampleTexel).r.toConst();
            const rayZ = origin.z.add(delta.z.mul(s)).toConst();
            const inFront = isRevZ ? rayZ.greaterThan(rawD) : rayZ.lessThan(rawD);

            If(inFront.not().and(prevInFront.greaterThan(0.5)).and(isBackgroundDepth(rawD).not()), () => {
              candHit.assign(1.0);
              candS.assign(s);
              candPrevS.assign(prevS);
              candSceneD.assign(rawD);
              Break();
            });

            prevS.assign(s);
            prevInFront.assign(select(inFront, float(1.0), float(0.0)));
          });

          If(candHit.greaterThan(0.5), () => {
            const loS = candPrevS.toVar();
            const hiS = candS.toVar();
            Loop({ start: int(0), end: int(SSR_FALLBACK_BINARY_STEPS), type: 'int', condition: '<' }, () => {
              const midS = loS.add(hiS).mul(0.5).toConst();
              const midUv = origin.xy.add(delta.xy.mul(midS)).toConst();
              const midTexel = clampIvec2(ivec2(midUv.mul(fullSizeF)), ivec2(0), fullMaxTexel).toConst();
              const midD = textureLoad(this.depthNode, midTexel).r.toConst();
              const midRayZ = origin.z.add(delta.z.mul(midS)).toConst();
              const midBehind = isRevZ ? midRayZ.lessThanEqual(midD) : midRayZ.greaterThanEqual(midD);
              If(midBehind, () => {
                hiS.assign(midS);
                candSceneD.assign(midD);
              }).Else(() => {
                loS.assign(midS);
              });
            });

            hit.assign(1.0);
            hitUV.assign(origin.xy.add(delta.xy.mul(hiS)));
            hitRayDepth.assign(origin.z.add(delta.z.mul(hiS)));
            hitSceneDepth.assign(candSceneD);
          });
        }
      });

      // 3. Full-res depth-thickness + normal validation at hitUV
      const hitTexel = clampIvec2(ivec2(hitUV.mul(fullSizeF)), ivec2(0), fullMaxTexel).toConst();
      const validatedSceneD = textureLoad(this.depthNode, hitTexel).r.toConst();
      const validatedPreTexel = clampIvec2(
        ivec2(hitUV.mul(vec2(maxIvec2(preSizeI, ivec2(1))))),
        ivec2(0),
        preMaxTexel,
      ).toConst();
      const hitPacked = textureLoad(this.prePassNode, validatedPreTexel).toConst();
      const hitNormal = unpackOctahedralToNormal(hitPacked.rg).toConst();

      const hitSceneViewZ = depthToViewZ(
        validatedSceneD,
        this._cameraNear,
        this._cameraFar,
        this.camera,
      ).toConst();
      const hitRayViewZ = depthToViewZ(
        hitRayDepth,
        this._cameraNear,
        this._cameraFar,
        this.camera,
      ).toConst();

      // ViewZ is negative in front of camera: ray behind surface means hitSceneViewZ >= hitRayViewZ
      const dzThickness = hitSceneViewZ.sub(hitRayViewZ).toConst();
      const thicknessOk = dzThickness
        .greaterThanEqual(float(-0.02))
        .and(dzThickness.lessThanEqual(this.uThickness))
        .toConst();
      const normalOk = dot(viewReflectDir, hitNormal).lessThan(float(0.1)).toConst();

      const hitViewPos = getViewPosition(
        hitUV,
        validatedSceneD,
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const hitDist = length(hitViewPos.sub(viewPosition)).toConst();
      const distOk = hitDist.lessThanEqual(this.uMaxDistance).toConst();

      const validHit = hit
        .greaterThan(0.5)
        .and(isBackgroundDepth(validatedSceneD).not())
        .and(thicknessOk)
        .and(normalOk)
        .and(distOk)
        .toConst();

      // 4. Reprojection to t-1 UV (velocity subtraction when TAA active, else pure camera reprojection)
      let prevUV: Node<'vec2'>;
      const hitWorldPos = this._cameraWorldMatrix.mul(vec4(hitViewPos, 1.0)).xyz.toConst();
      const prevClip = this.prevHdrPyramid.uPrevViewProjMatrix.mul(vec4(hitWorldPos, 1.0)).toConst();
      const safeW = select(abs(prevClip.w).greaterThan(1e-5), prevClip.w, float(1.0)).toConst();
      const prevNdc = prevClip.xy.div(safeW).toConst();
      const camPrevUV = vec2(prevNdc.x.mul(0.5).add(0.5), float(0.5).sub(prevNdc.y.mul(0.5))).toConst();
      if (useVelocity && this.velocityNode) {
        const velSizeI = ivec2(textureSize(this.velocityNode, 0)).toConst();
        const velMaxTexel = maxIvec2(velSizeI.sub(ivec2(1)), ivec2(0)).toConst();
        const velTexel = clampIvec2(
          ivec2(hitUV.mul(vec2(maxIvec2(velSizeI, ivec2(1))))),
          ivec2(0),
          velMaxTexel,
        ).toConst();
        const vel = safeHalfFloat(textureLoad(this.velocityNode, velTexel)).xy.toConst();
        const velPrevUV = hitUV.sub(vel.mul(vec2(0.5, -0.5))).toConst();
        prevUV = select(isBackgroundDepth(validatedSceneD), camPrevUV, velPrevUV).toConst();
      } else {
        prevUV = camPrevUV;
      }

      const inPrevBounds = prevUV.x
        .greaterThanEqual(0.0)
        .and(prevUV.x.lessThanEqual(1.0))
        .and(prevUV.y.greaterThanEqual(0.0))
        .and(prevUV.y.lessThanEqual(1.0))
        .toConst();

      // 5. Cone-mip LOD + unconditional PrevHdrPyramid.sampleAtLod (zero textureSample inside branches)
      const worldConeR = roughness.mul(roughness).mul(hitDist).toConst();
      const pxConeR = worldConeR
        .mul(max(this._uProj11, float(0.01)))
        .mul(0.5)
        .mul(vec2(halfSizeI).y)
        .div(max(abs(hitViewPos.z), float(0.1)))
        .toConst();
      const mipLod = clamp(
        log2(max(pxConeR, float(1.0))),
        float(0.0),
        float(PREV_HDR_MIP_COUNT - 1),
      ).toConst();

      const sampleCoord = select(validHit.and(inPrevBounds), prevUV, bestUV).toConst();
      const rawRadiance = this.prevHdrPyramid.sampleAtLod(sampleCoord, mipLod).toConst();

      const luma = max(luminance(rawRadiance), float(0.0)).toConst();
      const maxLuma = max(this.uMaxLuminance, float(1e-4)).toConst();
      const lumaScale = select(luma.greaterThan(maxLuma), maxLuma.div(max(luma, float(1e-4))), float(1.0));
      const clampedRadiance = max(rawRadiance.mul(lumaScale), vec3(0.0)).toConst();

      // 6. Border, roughness, facing, and distance fades -> premultiplied indirectSpecular output
      const hitEdgeDist = min(
        min(hitUV.x, float(1.0).sub(hitUV.x)),
        min(hitUV.y, float(1.0).sub(hitUV.y)),
      );
      const prevEdgeDist = min(
        min(prevUV.x, float(1.0).sub(prevUV.x)),
        min(prevUV.y, float(1.0).sub(prevUV.y)),
      );
      const edgeDist = min(hitEdgeDist, prevEdgeDist).toConst();
      const borderWidth = max(this.uScreenEdgeFade, float(1e-4)).toConst();
      const borderFade = smoothstep(float(0.0), borderWidth, edgeDist).toConst();

      const facingFade = float(1.0).sub(smoothstep(float(0.0), float(0.5), viewReflectDir.z)).toConst();
      const distRatio = clamp(hitDist.div(max(this.uMaxDistance, float(1e-4))), float(0.0), float(1.0));
      const distFade = clamp(float(1.0).sub(pow(distRatio, float(2.0))), float(0.0), float(1.0)).toConst();

      const baseCoverage = select(
        validHit.and(inPrevBounds).and(this.prevHdrPyramid.uHistoryValid.greaterThan(0.5)),
        clamp(borderFade.mul(roughnessFade).mul(facingFade).mul(distFade), float(0.0), float(1.0)),
        float(0.0),
      ).toConst();

      const scaledWeight = baseCoverage.mul(max(this.uIntensity, float(0.0))).toConst();
      const coverage = clamp(scaledWeight, float(0.0), float(1.0)).toConst();
      const premultRadiance = clampedRadiance.mul(scaledWeight);

      void hitSceneDepth;
      return vec4(premultRadiance, coverage);
    });

    if (this._sharedContext) {
      this._material.contextNode = this._sharedContext as unknown as NodeMaterial['contextNode'];
    }
    this._material.fragmentNode = ssrFn();
    this._material.needsUpdate = true;
  }
}

export function createEngineHiZSsr(
  depthNode: TextureNode,
  prePassNode: TextureNode,
  prevHdrPyramid: PrevHdrPyramidNode,
  camera: THREE.Camera,
  options?: EngineHiZSsrOptions,
): EngineHiZSsrNode {
  return new EngineHiZSsrNode(depthNode, prePassNode, prevHdrPyramid, camera, options);
}
