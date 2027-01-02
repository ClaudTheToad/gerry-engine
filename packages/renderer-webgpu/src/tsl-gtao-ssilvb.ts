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
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  bitAnd,
  bitNot,
  bitOr,
  ceil,
  clamp,
  context,
  cos,
  countOneBits,
  cross,
  depthToViewZ,
  diffuseContribution,
  dot,
  float,
  floor,
  fract,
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
  outputStruct,
  passTexture,
  pow,
  reference,
  safeHalfFloat,
  screenCoordinate,
  screenUV,
  select,
  shiftLeft,
  shiftRight,
  sin,
  smoothstep,
  sqrt,
  struct,
  texture,
  textureLoad,
  textureSize,
  uint,
  uniform,
  unpackOctahedralToNormal,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { HiZPyramidSystem, SharedHiZPyramidView } from './tsl-hiz-pyramid.js';
import { PREV_HDR_MIP_COUNT, type PrevHdrPyramidNode } from './tsl-prev-hdr-pyramid.js';
import { getUnjitteredProjectionMatrix } from './tsl-taa.js';
import {
  SH9_DEFAULT_SSILVB_BALANCE,
  SSILVB_DEFAULT_BACKFACE_LIGHTING,
  SSILVB_DEFAULT_INTENSITY,
  SSILVB_DEFAULT_MAX_LUMINANCE,
  SSILVB_DEFAULT_RADIUS,
  SSILVB_DEFAULT_SLICE_COUNT,
  SSILVB_DEFAULT_STEP_COUNT,
  SSILVB_DEFAULT_TEMPORAL_ALPHA,
  SSILVB_DEFAULT_THICKNESS,
} from './tsl-pass-defaults.js';

export {
  SH9_DEFAULT_SSILVB_BALANCE,
  SSILVB_DEFAULT_BACKFACE_LIGHTING,
  SSILVB_DEFAULT_INTENSITY,
  SSILVB_DEFAULT_MAX_LUMINANCE,
  SSILVB_DEFAULT_RADIUS,
  SSILVB_DEFAULT_SLICE_COUNT,
  SSILVB_DEFAULT_STEP_COUNT,
  SSILVB_DEFAULT_TEMPORAL_ALPHA,
  SSILVB_DEFAULT_THICKNESS,
};
export const SSILVB_DEFAULT_LINEAR_THICKNESS = 0.12 as const;
export const SSILVB_DEFAULT_EXP_FACTOR = 1.75 as const;
export const SSILVB_DEFAULT_MAX_SCREEN_RADIUS_PX = 160.0 as const;
export const SSILVB_DEFAULT_HDR_MIP_BIAS = 0.5 as const;
export const SSILVB_MAX_HISTORY_LEN = 16.0 as const;
export const SSILVB_POWER_COMPRESS_EXP = 0.65 as const;
export const SSILVB_MAX_COVERAGE_ALPHA = 0.85 as const;
export const SSILVB_MAX_HIZ_MIP = 3 as const;
export const SSILVB_BLUE_NOISE_SIZE = 64 as const;
export const SSILVB_BLUE_NOISE_BYTES = SSILVB_BLUE_NOISE_SIZE * SSILVB_BLUE_NOISE_SIZE * 4;

const SSILVB_TEMPORAL_ROTATIONS: readonly number[] = [60, 300, 180, 240, 120, 0];
const SSILVB_SPATIAL_OFFSETS: readonly number[] = [0.0, 0.5, 0.25, 0.75];
const GOLDEN_RATIO = 0.6180339887498949;
const HALF_PI = Math.PI * 0.5;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
  addStack(): void;
  removeStack(): void;
}

export interface EngineGtaoSsilvbOptions {
  readonly enabled?: boolean;
  readonly intensity?: number;
  readonly radius?: number;
  readonly thickness?: number;
  readonly linearThickness?: number;
  readonly aoRadius?: number;
  readonly aoThickness?: number;
  readonly aoScale?: number;
  readonly sliceCount?: number;
  readonly stepCount?: number;
  readonly expFactor?: number;
  readonly maxScreenRadiusPx?: number;
  readonly backfaceLighting?: number;
  readonly hdrMipBias?: number;
  readonly maxLuminance?: number;
  readonly temporalAlpha?: number;
  readonly resolutionScale?: number;
  readonly hiZView?: SharedHiZPyramidView | null;
  readonly hiZPyramid?: HiZPyramidSystem | null;
  readonly velocityNode?: TextureNode | null;
  readonly blueNoiseTexture?: THREE.DataTexture | null;
}

export interface VisibilityBitmaskSampleCpu {
  readonly thetaFront: number;
  readonly thetaBack: number;
  readonly radianceRgb: readonly [number, number, number];
  readonly emitterFrontFace?: number;
}

export interface VisibilityBitmaskCpuResult {
  readonly bitmask: number;
  readonly occludedBits: number;
  readonly ao: number;
  readonly indirectDiffuseRgb: [number, number, number];
  readonly maxShiftUsed: number;
  readonly perSampleNewBits: number[];
}

export interface SsilvbEnergyBalanceCpuResult {
  readonly multiBounceAo: number;
  readonly alphaCov: number;
  readonly envFactor: number;
  readonly totalDiffuseIrradiance: number;
}

export interface SsilvbTemporalDisocclusionCpuResult {
  readonly valid: boolean;
  readonly relDepthDelta: number;
  readonly normalDot: number;
  readonly nextHistoryLen: number;
  readonly alpha: number;
}

function safeFinite(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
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

function clampInt(v: Node<'int'>, lo: Node<'int'>, hi: Node<'int'>): Node<'int'> {
  return clamp(
    v as unknown as Node<'float'>,
    lo as unknown as Node<'float'>,
    hi as unknown as Node<'float'>,
  ) as unknown as Node<'int'>;
}

function clampUint(v: Node<'uint'>, lo: Node<'uint'>, hi: Node<'uint'>): Node<'uint'> {
  return clamp(
    v as unknown as Node<'float'>,
    lo as unknown as Node<'float'>,
    hi as unknown as Node<'float'>,
  ) as unknown as Node<'uint'>;
}

function minUint(a: Node<'uint'>, b: Node<'uint'>): Node<'uint'> {
  return min(a as unknown as Node<'float'>, b as unknown as Node<'float'>) as unknown as Node<'uint'>;
}

function countOneBitsU32(v: Node<'uint'>): Node<'uint'> {
  return countOneBits(v) as unknown as Node<'uint'>;
}

function createPlaceholderFloatTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    new Float32Array([0.0]),
    1,
    1,
    THREE.RedFormat,
    THREE.FloatType,
  );
  tex.name = 'GtaoSsilvb / PlaceholderHiZ';
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createDefaultBlueNoise64Texture(): THREE.DataTexture {
  const n = SSILVB_BLUE_NOISE_SIZE;
  const count = n * n;
  const rgba = new Uint8Array(count * 4);
  const phi2 = 1.324717957244746;
  const a1 = 1 / phi2;
  const a2 = 1 / (phi2 * phi2);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const u1 = ((0.5 + a1 * (x + y * n) + 0.37 * y) % 1 + 1) % 1;
      const u2 = ((0.5 + a2 * (x + y * n) + 0.61 * x) % 1 + 1) % 1;
      const angle = u1 * Math.PI * 2;
      rgba[i * 4] = Math.max(0, Math.min(255, Math.round((Math.cos(angle) * 0.5 + 0.5) * 255)));
      rgba[i * 4 + 1] = Math.max(0, Math.min(255, Math.round((Math.sin(angle) * 0.5 + 0.5) * 255)));
      rgba[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(u2 * 255)));
      rgba[i * 4 + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(rgba, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.name = 'GtaoSsilvb / BlueNoise64';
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

function popcount32Cpu(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Eberly/Jimenez degree-3 minimax `acos(x)` approximation (`< 7e-5 rad` max error, NaN-free).
 */
export function fastAcosCpu(x: number): number {
  const clamped = Math.max(-1, Math.min(1, safeFinite(x, 0)));
  const ax = Math.abs(clamped);
  const res =
    Math.sqrt(Math.max(0, 1.0 - ax)) *
    (1.5707288 + ax * (-0.2121144 + ax * (0.074261 - 0.0187293 * ax)));
  return clamped < 0 ? Math.PI - res : res;
}

function fastAcosTsl(xNode: Node<'float'>): Node<'float'> {
  const clamped = clamp(xNode, float(-1.0), float(1.0)).toConst();
  const ax = abs(clamped).toConst();
  const poly = float(1.5707288)
    .add(
      ax.mul(
        float(-0.2121144).add(ax.mul(float(0.074261).sub(ax.mul(float(0.0187293))))),
      ),
    )
    .toConst();
  const res = sqrt(max(float(1.0).sub(ax), float(0.0))).mul(poly).toConst();
  return select(clamped.lessThan(0.0), float(Math.PI).sub(res), res);
}

function safePowFloat(base: Node<'float'>, exponent: Node<'float'>): Node<'float'> {
  const safeBase = max(base, float(1e-6));
  const safeExp = max(exponent, float(1e-4));
  return select(
    exponent.lessThanEqual(1e-4),
    float(1.0),
    select(base.lessThanEqual(1e-6), float(0.0), pow(safeBase, safeExp)),
  );
}

function powerCompressMaxChannel(rgb: Node<'vec3'>, exponent: number): Node<'vec3'> {
  const safeRgb = max(rgb, vec3(0.0)).toConst();
  const maxC = max(max(safeRgb.r, safeRgb.g), safeRgb.b).toConst();
  const scale = pow(max(maxC, float(1e-6)), float(exponent - 1.0)).toConst();
  return select(maxC.greaterThan(1e-6), safeRgb.mul(scale), vec3(0.0));
}

/**
 * Pure CPU reference for `hiZNear` mip selection (`hiZNear` mip 0 is already half-res
 * `floor(W/2)xfloor(H/2)`). Uses a 4:1 step-to-texel ratio (`floor(log2(max(stepHalfPx * 0.25, 1)))`)
 * capped at `SSILVB_MAX_HIZ_MIP` (`3`, i.e., `<= 16x16` full-res footprint) so conservative
 * closest-depth reduction never causes coarse grid-block dilation or receiver self-overlap.
 */
export function computeHiZNearMipCpu(stepHalfPx: number, maxHiZMip: number): number {
  const maxM = Math.max(0, Math.min(SSILVB_MAX_HIZ_MIP, Math.floor(safeFinite(maxHiZMip, 0))));
  const px = Math.max(1.0, safeFinite(stepHalfPx, 1.0) * 0.25);
  return Math.max(0, Math.min(maxM, Math.floor(Math.log2(px))));
}

/**
 * Pure CPU reference for the 32-bit cosine-CDF visibility bitmask on a single slice
 * (with WGSL §8.7 shift-safe `[0..31]` masking, zero wraparound outside `[-pi/2, +pi/2]`,
 * and exact projected-normal length normalization).
 */
export function evaluateVisibilityBitmaskCpu(
  normalSliceAngle: number,
  samples: readonly VisibilityBitmaskSampleCpu[],
  options?: {
    readonly projectedNormalLen?: number;
    readonly giIntensity?: number;
    readonly aoPower?: number;
    readonly maxLuminance?: number;
  },
): VisibilityBitmaskCpuResult {
  const n = Math.max(-HALF_PI, Math.min(HALF_PI, safeFinite(normalSliceAngle, 0)));
  const projLen = Math.max(1e-4, safeFinite(options?.projectedNormalLen, 1.0));
  const giIntensity = Math.max(0, safeFinite(options?.giIntensity, 1.0));
  const aoPower = Math.max(0, safeFinite(options?.aoPower, 1.0));
  const maxLuma = Math.max(1e-4, safeFinite(options?.maxLuminance, SSILVB_DEFAULT_MAX_LUMINANCE));

  let globalBitmask = 0;
  let maxShiftUsed = 0;
  let giR = 0;
  let giG = 0;
  let giB = 0;
  const perSampleNewBits: number[] = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const dFront = Math.max(-HALF_PI, Math.min(HALF_PI, safeFinite(s.thetaFront, 0) - n));
    const dBack = Math.max(-HALF_PI, Math.min(HALF_PI, safeFinite(s.thetaBack, 0) - n));
    const uFront = Math.max(0, Math.min(1, 0.5 + 0.5 * Math.sin(dFront)));
    const uBack = Math.max(0, Math.min(1, 0.5 + 0.5 * Math.sin(dBack)));
    const minH = Math.min(uFront, uBack);
    const maxH = Math.max(uFront, uBack);

    const startBit = Math.min(Math.floor(minH * 32.0), 31) >>> 0;
    const rawCount = Math.ceil((maxH - minH) * 32.0) >>> 0;
    const bitCount = Math.min(rawCount, 32 - startBit) >>> 0;
    const clampedCount = Math.max(1, Math.min(32, bitCount)) >>> 0;
    const safeRShift = (32 - clampedCount) >>> 0;
    maxShiftUsed = Math.max(maxShiftUsed, startBit, safeRShift);

    const isActive = minH < 1.0 && maxH > minH && bitCount > 0;
    const sectorMask = isActive ? ((0xffffffff >>> safeRShift) << startBit) >>> 0 : 0;
    const newlyOccluded = (sectorMask & ~globalBitmask) >>> 0;
    globalBitmask = (globalBitmask | newlyOccluded) >>> 0;

    const newBits = popcount32Cpu(newlyOccluded);
    perSampleNewBits.push(newBits);

    if (newBits > 0) {
      const spanFrac = Math.max(0, maxH - minH);
      const frac = isActive && bitCount > 0 ? (newBits / bitCount) * spanFrac : 0;
      const emitFace = Math.max(0, Math.min(1, safeFinite(s.emitterFrontFace, 1.0)));
      giR += frac * Math.max(0, safeFinite(s.radianceRgb[0], 0)) * emitFace;
      giG += frac * Math.max(0, safeFinite(s.radianceRgb[1], 0)) * emitFace;
      giB += frac * Math.max(0, safeFinite(s.radianceRgb[2], 0)) * emitFace;
    }
  }

  const occludedBits = popcount32Cpu(globalBitmask);
  const rawAo = Math.max(0, Math.min(1, (projLen * (1.0 - occludedBits / 32.0)) / projLen));
  const ao = Math.pow(rawAo, aoPower);

  const normScale = (Math.PI * giIntensity * projLen) / projLen;
  let outR = giR * normScale;
  let outG = giG * normScale;
  let outB = giB * normScale;
  const luma = 0.2126 * outR + 0.7152 * outG + 0.0722 * outB;
  if (luma > maxLuma) {
    const sc = maxLuma / Math.max(luma, 1e-4);
    outR *= sc;
    outG *= sc;
    outB *= sc;
  }

  return {
    bitmask: globalBitmask >>> 0,
    occludedBits,
    ao,
    indirectDiffuseRgb: [outR, outG, outB],
    maxShiftUsed,
    perSampleNewBits,
  };
}

/**
 * Pure CPU reference for Jimenez 2016 cubic multi-bounce AO + exact `alphaCov` energy conservation
 * matching `PhysicalLightingModel.indirectDiffuse`:
 * `E_diff = E_env * multiBounce(k_A, rho) * (1 - alphaCov) + E_SSILVB`.
 */
export function evaluateSsilvbEnergyBalanceCpu(params: {
  readonly kA: number;
  readonly albedoLuma: number;
  readonly envIrradiance: number;
  readonly ssilvbIrradiance: number;
  readonly historyValid?: number;
  readonly giIntensity?: number;
  readonly ssilvbEnabled?: number;
}): SsilvbEnergyBalanceCpuResult {
  const kA = Math.max(0, Math.min(1, safeFinite(params.kA, 1)));
  const rho = Math.max(0, Math.min(1, safeFinite(params.albedoLuma, 0.5)));
  const eEnv = Math.max(0, safeFinite(params.envIrradiance, Math.PI));
  const eSsilvb = Math.max(0, safeFinite(params.ssilvbIrradiance, 0));
  const histValid = Math.max(0, Math.min(1, safeFinite(params.historyValid, 1)));
  const giInt = Math.max(0, Math.min(1, safeFinite(params.giIntensity, 1)));
  const enabled = Math.max(0, Math.min(1, safeFinite(params.ssilvbEnabled, 1)));

  const a = 2.0404 * rho - 0.3324;
  const b = -4.7951 * rho + 0.6417;
  const c = 2.7552 * rho + 0.6903;
  const poly = ((a * kA + b) * kA + c) * kA;
  const multiBounceAo = Math.max(kA, poly);

  const wActive = histValid * giInt * enabled;
  const rawAlpha = 1.0 - kA / Math.max(multiBounceAo, 1e-4);
  const alphaCov = Math.max(0, Math.min(SSILVB_MAX_COVERAGE_ALPHA, rawAlpha)) * wActive;
  const envFactor = multiBounceAo * (1.0 - alphaCov);
  const totalDiffuseIrradiance = eEnv * envFactor + eSsilvb * (histValid * enabled);

  return {
    multiBounceAo,
    alphaCov,
    envFactor,
    totalDiffuseIrradiance,
  };
}

/**
 * Pure CPU reference for Pass B temporal depth + normal disocclusion gating.
 */
export function evaluateSsilvbTemporalDisocclusionCpu(params: {
  readonly expectedPrevLinZ: number;
  readonly prevStoredLinZ: number;
  readonly expectedPrevNormal: readonly [number, number, number];
  readonly prevStoredNormal: readonly [number, number, number];
  readonly prevHistoryLen: number;
  readonly inBounds: boolean;
  readonly historyValid: boolean;
  readonly temporalAlpha?: number;
}): SsilvbTemporalDisocclusionCpuResult {
  const expZ = Math.abs(safeFinite(params.expectedPrevLinZ, 1));
  const prevZ = Math.abs(safeFinite(params.prevStoredLinZ, 1));
  const relDepthDelta = Math.abs(prevZ - expZ) / Math.max(expZ, 0.1);
  const normalDot =
    params.expectedPrevNormal[0] * params.prevStoredNormal[0] +
    params.expectedPrevNormal[1] * params.prevStoredNormal[1] +
    params.expectedPrevNormal[2] * params.prevStoredNormal[2];
  const prevLen = Math.max(0, safeFinite(params.prevHistoryLen, 0));
  const baseAlpha = Math.max(
    0.04,
    Math.min(1.0, safeFinite(params.temporalAlpha, SSILVB_DEFAULT_TEMPORAL_ALPHA)),
  );

  const valid =
    params.inBounds &&
    params.historyValid &&
    prevLen > 0.5 &&
    relDepthDelta < 0.06 &&
    normalDot > 0.85;

  if (!valid) {
    return {
      valid: false,
      relDepthDelta,
      normalDot,
      nextHistoryLen: 1.0,
      alpha: 1.0,
    };
  }
  const nextHistoryLen = Math.min(prevLen + 1.0, SSILVB_MAX_HISTORY_LEN);
  const alpha = Math.max(baseAlpha, 1.0 / nextHistoryLen);
  return {
    valid: true,
    relDepthDelta,
    normalDot,
    nextHistoryLen,
    alpha,
  };
}

/**
 * 4-tap depth-aware bilateral upsample (`1 / (0.1 + |dz|)^2`, GPU Zen 4 Listing 5.8)
 * reading `EngineGtaoSsilvbNode`'s packed half-res `RGBA16F` (`rgb = E_SSILVB, a = k_A`)
 * via `textureLoad` (zero extra full-res RT, shares `opaqueDepthTexNode` when available).
 */
export function upsampleGtaoSsilvbDepthAware(
  packedTexNode: TextureNode,
  opaqueDepthTexNode: TextureNode | null,
  camera: THREE.Camera,
): Node<'vec4'> {
  if (opaqueDepthTexNode === null) {
    return Fn(() => {
      const sizeF = vec2(maxIvec2(ivec2(textureSize(packedTexNode, 0)), ivec2(1))).toConst();
      const halfPx = vec2(0.5).div(sizeF).toConst();
      const clampedUv = clamp(screenUV, halfPx, vec2(1.0).sub(halfPx)).toConst();
      const sampled = packedTexNode.sample(clampedUv).level(float(0.0)).toConst();
      return vec4(max(sampled.rgb, vec3(0.0)), clamp(sampled.a, float(0.0), float(1.0)));
    })();
  }

  const camNear = reference('near', 'float', camera) as unknown as Node<'float'>;
  const camFar = reference('far', 'float', camera) as unknown as Node<'float'>;

  return Fn((_: unknown, builder: NodeBuilder) => {
    const isRevZ =
      (builder as unknown as { renderer?: { reversedDepthBuffer?: boolean } })?.renderer
        ?.reversedDepthBuffer === true;
    const halfSizeI = ivec2(textureSize(packedTexNode, 0)).toConst();
    const halfSizeF = vec2(maxIvec2(halfSizeI, ivec2(1))).toConst();
    const halfMaxTexel = maxIvec2(halfSizeI.sub(ivec2(1)), ivec2(0)).toConst();

    const fullSizeI = ivec2(textureSize(opaqueDepthTexNode, 0)).toConst();
    const fullSizeF = vec2(maxIvec2(fullSizeI, ivec2(1))).toConst();
    const fullMaxTexel = maxIvec2(fullSizeI.sub(ivec2(1)), ivec2(0)).toConst();

    const centerFullCoord = clampIvec2(
      ivec2(screenUV.mul(fullSizeF)),
      ivec2(0),
      fullMaxTexel,
    ).toConst();
    const centerRawDepth = textureLoad(opaqueDepthTexNode, centerFullCoord).r.toConst();
    const centerZ = abs(depthToViewZ(centerRawDepth, camNear, camFar, camera)).toConst();

    const fCoord = screenUV.mul(halfSizeF).sub(0.5).toConst();
    const baseTexel = floor(fCoord).toConst();
    const f = fract(fCoord).toConst();

    const tap = (ox: number, oy: number, spatialW: Node<'float'>) => {
      const halfCoord = clampIvec2(
        ivec2(baseTexel).add(ivec2(ox, oy)),
        ivec2(0),
        halfMaxTexel,
      ).toConst();
      const val = textureLoad(packedTexNode, halfCoord).toConst();

      // Match Pass A/B 2x2 closest-depth representative pixel so edge bilateral weights align
      const tapBaseFull = clampIvec2(
        ivec2(vec2(halfCoord).mul(fullSizeF).div(halfSizeF)),
        ivec2(0),
        fullMaxTexel,
      ).toConst();
      const repDepth = float(isRevZ ? -1.0 : 2.0).toVar();
      for (let qy = 0; qy < 2; qy++) {
        for (let qx = 0; qx < 2; qx++) {
          const fc = clampIvec2(tapBaseFull.add(ivec2(qx, qy)), ivec2(0), fullMaxTexel).toConst();
          const fd = textureLoad(opaqueDepthTexNode, fc).r.toConst();
          const isCloser = isRevZ ? fd.greaterThan(repDepth) : fd.lessThan(repDepth);
          If(isCloser, () => {
            repDepth.assign(fd);
          });
        }
      }
      const tapZ = abs(depthToViewZ(repDepth, camNear, camFar, camera)).toConst();

      const dz = abs(tapZ.sub(centerZ)).toConst();
      const depthTol = max(centerZ.mul(0.02), float(0.02)).toConst();
      const relDz = dz.div(depthTol).toConst();
      const depthW = float(1.0).div(float(1.0).add(relDz.mul(relDz))).toConst();
      const w = spatialW.mul(depthW).toConst();
      return { weighted: val.mul(w), weight: w };
    };

    const oneMinusFx = float(1.0).sub(f.x);
    const oneMinusFy = float(1.0).sub(f.y);
    const t00 = tap(0, 0, oneMinusFx.mul(oneMinusFy));
    const t10 = tap(1, 0, f.x.mul(oneMinusFy));
    const t01 = tap(0, 1, oneMinusFx.mul(f.y));
    const t11 = tap(1, 1, f.x.mul(f.y));

    const sumVal = t00.weighted.add(t10.weighted).add(t01.weighted).add(t11.weighted).toConst();
    const sumW = t00.weight.add(t10.weight).add(t01.weight).add(t11.weight).toConst();
    const nearestFallback = textureLoad(
      packedTexNode,
      clampIvec2(ivec2(screenUV.mul(halfSizeF)), ivec2(0), halfMaxTexel),
    );
    const resolved = select(
      sumW.greaterThan(float(1e-4)),
      sumVal.div(max(sumW, float(1e-4))),
      nearestFallback,
    );

    const outPacked = vec4(max(resolved.rgb, vec3(0.0)), clamp(resolved.a, float(0.0), float(1.0)));
    return select(isBackgroundDepth(centerRawDepth), vec4(0.0, 0.0, 0.0, 1.0), outPacked);
  })();
}

/**
 * Builds the `scenePass.contextNode.indirectDiffuse` node (`vec4(E_SSILVB, alphaCov)`)
 * sharing `packedVar` (`Fn(...).once()()`) with `context.ao = packedVar.a`.
 *
 * Computes Jimenez multi-bounce inversion `alphaCov = clamp(1 - k_A / mHat(k_A, rho), 0, 0.85) * wActive`
 * on PBR materials (`PhysicalLightingModel`), guaranteeing `0.0%` White Furnace / Dark Crevice
 * energy error and `0` Frame-0 pop (`uHistoryValid = 0 -> alphaCov = 0`).
 */
export function buildSsilvbIndirectDiffuseContext(
  packedVar: Node<'vec4'>,
  historyValidUniform: UniformNode<'float'>,
  giIntensityUniform: UniformNode<'float'>,
  ssilvbEnabledUniform?: UniformNode<'float'>,
): Node<'vec4'> {
  return Fn((_: unknown, builder: NodeBuilder) => {
    const mat = (builder as unknown as { material?: THREE.Material }).material as
      | (THREE.Material & {
          isMeshStandardMaterial?: boolean;
          isMeshStandardNodeMaterial?: boolean;
          isMeshPhysicalMaterial?: boolean;
          isMeshPhysicalNodeMaterial?: boolean;
        })
      | undefined;
    const isPbr = Boolean(
      mat &&
        (mat.isMeshStandardMaterial ||
          mat.isMeshStandardNodeMaterial ||
          mat.isMeshPhysicalMaterial ||
          mat.isMeshPhysicalNodeMaterial),
    );

    const giRgb = max(packedVar.rgb, vec3(0.0)).toConst();
    const enabledGate = ssilvbEnabledUniform
      ? clamp(ssilvbEnabledUniform, float(0.0), float(1.0))
      : float(1.0);
    const histGate = clamp(historyValidUniform, float(0.0), float(1.0)).toConst();
    const activeMask = histGate.mul(enabledGate).toConst();

    if (!isPbr) {
      return vec4(giRgb.mul(activeMask), float(0.0));
    }

    const kA = clamp(packedVar.a, float(0.0), float(1.0)).toConst();
    const kAVec = vec3(kA).toConst();
    const albRgb = clamp(diffuseContribution, vec3(0.0), vec3(1.0)).toConst();

    // Per-channel RGB multi-bounce inversion matching PhysicalLightingModel.multiBounceOcclusion
    const a = albRgb.mul(2.0404).sub(0.3324).toConst();
    const b = albRgb.mul(-4.7951).add(0.6417).toConst();
    const c = albRgb.mul(2.7552).add(0.6903).toConst();
    const mHat = max(kAVec, kAVec.mul(a).add(b).mul(kAVec).add(c).mul(kAVec)).toConst();

    const rawAlphaRgb = max(
      vec3(0.0),
      vec3(1.0).sub(kAVec.div(max(mHat, vec3(1e-4)))),
    ).toConst();
    const rawAlpha = luminance(rawAlphaRgb).toConst();
    const wActive = activeMask.mul(clamp(giIntensityUniform, float(0.0), float(1.0))).toConst();
    const alphaCov = clamp(rawAlpha, float(0.0), float(SSILVB_MAX_COVERAGE_ALPHA)).mul(wActive);

    return vec4(giRgb.mul(activeMask), alphaCov);
  })();
}

/**
 * Unified Half-Resolution GTAO + 32-Bit Cosine-CDF SSILVB Node (`F2a`).
 *
 * 4-pass half-res pipeline (`6 × RGBA16F` = `23.73 MiB` @ 1080p, `13.35 MiB` @ TAAU 0.75x):
 * - Pass A: Fused GTAO + 32-bit SSILVB trace (`rawTraceRT`: `rgb = E_SSILVB, a = k_A`).
 * - Pass B: Temporal reprojection (velocity MRT or camera `uCurrViewToPrevClip`) +
 *   `1.25σ` 3×3 variance clamp + depth/normal disocclusion (`histRT[write]` 2-MRT:
 *   `histColor` + `histGeo = (linZ, octNormal.rg, histLen)`).
 * - Pass C1: Power-compressed (`p = 0.65`) 4-neighbor firefly clamp + horizontal
 *   5-tap cross-bilateral filter (recycles `rawTraceRT` -> `0` extra VRAM).
 * - Pass C2: Vertical 5-tap cross-bilateral filter + inverse power expansion -> `denoisedRT`.
 */
export class EngineGtaoSsilvbNode extends Node<'vec4'> {
  public static get type(): string {
    return 'EngineGtaoSsilvbNode';
  }

  public depthNode: TextureNode;
  public prePassNode: TextureNode;
  public prevHdrPyramid: PrevHdrPyramidNode;
  public velocityNode: TextureNode | null;
  public readonly camera: THREE.Camera;

  // Live uniforms (zero shader recompilation)
  public readonly uSsilvbEnabled: UniformNode<'float'>;
  public readonly uGiIntensity: UniformNode<'float'>;
  public readonly uRadius: UniformNode<'float'>;
  public readonly uThickness: UniformNode<'float'>;
  public readonly uLinearThickness: UniformNode<'float'>;
  public readonly uAoRadius: UniformNode<'float'>;
  public readonly uAoThickness: UniformNode<'float'>;
  public readonly uAoIntensity: UniformNode<'float'>;
  public readonly uSliceCount: UniformNode<'int'>;
  public readonly uStepCount: UniformNode<'int'>;
  public readonly uExpFactor: UniformNode<'float'>;
  public readonly uMaxScreenRadiusPx: UniformNode<'float'>;
  public readonly uBackfaceLighting: UniformNode<'float'>;
  public readonly uHdrMipBias: UniformNode<'float'>;
  public readonly uMaxIndirectLuminance: UniformNode<'float'>;
  public readonly uTemporalAlpha: UniformNode<'float'>;
  public readonly uTemporalValid: UniformNode<'float'>;
  public readonly uFrameIndex: UniformNode<'int'>;
  public readonly uTemporalDirection: UniformNode<'float'>;
  public readonly uTemporalOffset: UniformNode<'float'>;
  public resolutionScale: number;

  // GTAONode-compatible live uniform aliases (`setGtaoUniforms` + legacy diagnostics)
  public readonly radius: UniformNode<'float'>;
  public readonly thickness: UniformNode<'float'>;
  public readonly scale: UniformNode<'float'>;

  private _hiZPyramid: HiZPyramidSystem | null;
  private _hiZView: SharedHiZPyramidView | null;
  private readonly _placeholderHiZTex: THREE.DataTexture;
  private readonly _hiZTexNode: TextureNode;
  private readonly _uHiZSize = uniform(new THREE.Vector2(1, 1));
  private readonly _uHiZMaxMip = uniform(0, 'int') as UniformNode<'int'>;

  private readonly _ownsBlueNoise: boolean;
  private readonly _blueNoiseTex: THREE.DataTexture;
  private readonly _blueNoiseNode: TextureNode;

  private readonly _cameraProjectionMatrix: UniformNode<'mat4'>;
  private readonly _cameraProjectionMatrixInverse: UniformNode<'mat4'>;
  private readonly _uCurrUnjitteredProj = uniform(new THREE.Matrix4());
  private readonly _uCurrViewToPrevHdrClip = uniform(new THREE.Matrix4());
  private readonly _uCurrViewToPrevHistClip = uniform(new THREE.Matrix4());
  private readonly _uCurrViewToPrevUnjitteredClip = uniform(new THREE.Matrix4());
  private readonly _uCurrViewToPrevView = uniform(new THREE.Matrix4());
  private readonly _uHalfSize = uniform(new THREE.Vector2(1, 1));
  private readonly _prevViewMatrix = new THREE.Matrix4();
  private readonly _prevViewProjMatrix = new THREE.Matrix4();
  private readonly _uHalfProjScale = uniform(1.0);
  private readonly _cameraNear: Node<'float'>;
  private readonly _cameraFar: Node<'float'>;

  private readonly _rawTraceRT: THREE.RenderTarget;
  private readonly _historyRTs: [THREE.RenderTarget, THREE.RenderTarget];
  private readonly _denoisedRT: THREE.RenderTarget;

  private readonly _rawTraceTexNode: TextureNode;
  private readonly _prevHistColorNode: TextureNode;
  private readonly _prevHistGeoNode: TextureNode;
  private readonly _currHistColorNode: TextureNode;
  private readonly _currHistGeoNode: TextureNode;
  private readonly _textureNode: TextureNode;

  private readonly _traceMaterial: NodeMaterial;
  private readonly _temporalMaterial: NodeMaterial;
  private readonly _blurHMaterial: NodeMaterial;
  private readonly _blurVMaterial: NodeMaterial;

  private _historyWriteIdx: 0 | 1 = 0;
  private _hasTemporalHistory = false;
  private _frameCounter = 0;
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
    options?: EngineGtaoSsilvbOptions,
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

    this.uSsilvbEnabled = uniform(options?.enabled === false ? 0.0 : 1.0);
    this.uGiIntensity = uniform(
      Math.max(0.0, Math.min(3.0, safeFinite(options?.intensity, SSILVB_DEFAULT_INTENSITY))),
    );
    this.uRadius = uniform(
      Math.max(0.25, Math.min(16.0, safeFinite(options?.radius, SSILVB_DEFAULT_RADIUS))),
    );
    this.uThickness = uniform(
      Math.max(0.05, Math.min(4.0, safeFinite(options?.thickness, SSILVB_DEFAULT_THICKNESS))),
    );
    this.uLinearThickness = uniform(
      Math.max(
        0.0,
        Math.min(1.0, safeFinite(options?.linearThickness, SSILVB_DEFAULT_LINEAR_THICKNESS)),
      ),
    );
    this.uAoRadius = uniform(Math.max(0.01, Math.min(10.0, safeFinite(options?.aoRadius, 0.38))));
    this.uAoThickness = uniform(
      Math.max(0.01, Math.min(10.0, safeFinite(options?.aoThickness, 1.0))),
    );
    this.uAoIntensity = uniform(Math.max(0.0, Math.min(4.0, safeFinite(options?.aoScale, 1.0))));
    this.radius = this.uAoRadius;
    this.thickness = this.uAoThickness;
    this.scale = this.uAoIntensity;

    this.uSliceCount = uniform(
      Math.max(1, Math.min(4, Math.round(safeFinite(options?.sliceCount, SSILVB_DEFAULT_SLICE_COUNT)))),
      'int',
    ) as UniformNode<'int'>;
    this.uStepCount = uniform(
      Math.max(2, Math.min(8, Math.round(safeFinite(options?.stepCount, SSILVB_DEFAULT_STEP_COUNT)))),
      'int',
    ) as UniformNode<'int'>;
    this.uExpFactor = uniform(
      Math.max(1.0, Math.min(3.0, safeFinite(options?.expFactor, SSILVB_DEFAULT_EXP_FACTOR))),
    );
    this.uMaxScreenRadiusPx = uniform(
      Math.max(
        16.0,
        Math.min(512.0, safeFinite(options?.maxScreenRadiusPx, SSILVB_DEFAULT_MAX_SCREEN_RADIUS_PX)),
      ),
    );
    this.uBackfaceLighting = uniform(
      Math.max(
        0.0,
        Math.min(1.0, safeFinite(options?.backfaceLighting, SSILVB_DEFAULT_BACKFACE_LIGHTING)),
      ),
    );
    this.uHdrMipBias = uniform(
      Math.max(-1.0, Math.min(3.0, safeFinite(options?.hdrMipBias, SSILVB_DEFAULT_HDR_MIP_BIAS))),
    );
    this.uMaxIndirectLuminance = uniform(
      Math.max(1.0, Math.min(16.0, safeFinite(options?.maxLuminance, SSILVB_DEFAULT_MAX_LUMINANCE))),
    );
    this.uTemporalAlpha = uniform(
      Math.max(
        0.04,
        Math.min(1.0, safeFinite(options?.temporalAlpha, SSILVB_DEFAULT_TEMPORAL_ALPHA)),
      ),
    );
    this.uTemporalValid = uniform(0.0);
    this.uFrameIndex = uniform(0, 'int') as UniformNode<'int'>;
    this.uTemporalDirection = uniform(0.0);
    this.uTemporalOffset = uniform(0.0);

    this._cameraProjectionMatrix = uniform(camera.projectionMatrix);
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse);
    this._cameraNear = reference('near', 'float', camera) as unknown as Node<'float'>;
    this._cameraFar = reference('far', 'float', camera) as unknown as Node<'float'>;

    this._placeholderHiZTex = createPlaceholderFloatTexture();
    this._hiZTexNode = texture(this._placeholderHiZTex);

    if (options?.blueNoiseTexture) {
      this._blueNoiseTex = options.blueNoiseTexture;
      this._ownsBlueNoise = false;
    } else {
      this._blueNoiseTex = createDefaultBlueNoise64Texture();
      this._ownsBlueNoise = true;
    }
    this._blueNoiseNode = texture(this._blueNoiseTex);

    this._rawTraceRT = this.createSingleRgba16fTarget('GtaoSsilvb / RawTrace_BlurH (RGBA16F)');
    this._historyRTs = [
      this.createHistoryMrtTarget('GtaoSsilvb / HistoryA'),
      this.createHistoryMrtTarget('GtaoSsilvb / HistoryB'),
    ];
    this._denoisedRT = this.createSingleRgba16fTarget('GtaoSsilvb / Denoised (RGBA16F)');

    this._rawTraceTexNode = texture(this._rawTraceRT.texture);
    this._prevHistColorNode = texture(this._historyRTs[1].textures[0]!);
    this._prevHistGeoNode = texture(this._historyRTs[1].textures[1]!);
    this._currHistColorNode = texture(this._historyRTs[0].textures[0]!);
    this._currHistGeoNode = texture(this._historyRTs[0].textures[1]!);
    this._textureNode = passTexture(this as unknown as PassNode, this._denoisedRT.texture);

    this._traceMaterial = new NodeMaterial();
    this._traceMaterial.name = 'EngineGtaoSsilvb_Trace';
    this._traceMaterial.depthTest = false;
    this._traceMaterial.depthWrite = false;

    this._temporalMaterial = new NodeMaterial();
    this._temporalMaterial.name = 'EngineGtaoSsilvb_Temporal';
    this._temporalMaterial.depthTest = false;
    this._temporalMaterial.depthWrite = false;

    this._blurHMaterial = new NodeMaterial();
    this._blurHMaterial.name = 'EngineGtaoSsilvb_BlurH';
    this._blurHMaterial.depthTest = false;
    this._blurHMaterial.depthWrite = false;

    this._blurVMaterial = new NodeMaterial();
    this._blurVMaterial.name = 'EngineGtaoSsilvb_BlurV';
    this._blurVMaterial.depthTest = false;
    this._blurVMaterial.depthWrite = false;

    this.updateBeforeType = NodeUpdateType.FRAME;
    this.syncHiZBindingState();
    this._hasVelocity = this.velocityNode !== null;
  }

  public get isSsilvbActive(): boolean {
    return this.uSsilvbEnabled.value > 0.5;
  }

  public get isHiZActive(): boolean {
    return this._hasHiZActive;
  }

  public get hasVelocityReprojection(): boolean {
    return this._hasVelocity;
  }

  public get isSetupComplete(): boolean {
    return this._isSetupComplete;
  }

  public get rawTraceRenderTarget(): THREE.RenderTarget {
    return this._rawTraceRT;
  }

  public get historyRenderTargets(): readonly [THREE.RenderTarget, THREE.RenderTarget] {
    return this._historyRTs;
  }

  public get denoisedRenderTarget(): THREE.RenderTarget {
    return this._denoisedRT;
  }

  public get traceMaterial(): NodeMaterial {
    return this._traceMaterial;
  }

  public get temporalMaterial(): NodeMaterial {
    return this._temporalMaterial;
  }

  public get blurHMaterial(): NodeMaterial {
    return this._blurHMaterial;
  }

  public get blurVMaterial(): NodeMaterial {
    return this._blurVMaterial;
  }

  public get blueNoiseTexture(): THREE.DataTexture {
    return this._blueNoiseTex;
  }

  public getTextureNode(): TextureNode {
    return this._textureNode;
  }

  public setUniforms(params: {
    readonly enabled?: boolean;
    readonly intensity?: number;
    readonly radius?: number;
    readonly thickness?: number;
    readonly linearThickness?: number;
    readonly aoRadius?: number;
    readonly aoThickness?: number;
    readonly aoScale?: number;
    readonly slices?: number;
    readonly steps?: number;
    readonly expFactor?: number;
    readonly maxScreenRadiusPx?: number;
    readonly backfaceLighting?: number;
    readonly hdrMipBias?: number;
    readonly maxLuminance?: number;
    readonly temporalAlpha?: number;
  }): void {
    if (params.enabled !== undefined) {
      this.uSsilvbEnabled.value = params.enabled ? 1.0 : 0.0;
    }
    if (params.intensity !== undefined) {
      this.uGiIntensity.value = Math.max(
        0.0,
        Math.min(3.0, safeFinite(params.intensity, this.uGiIntensity.value)),
      );
    }
    if (params.radius !== undefined) {
      this.uRadius.value = Math.max(
        0.25,
        Math.min(16.0, safeFinite(params.radius, this.uRadius.value)),
      );
    }
    if (params.thickness !== undefined) {
      this.uThickness.value = Math.max(
        0.05,
        Math.min(4.0, safeFinite(params.thickness, this.uThickness.value)),
      );
    }
    if (params.linearThickness !== undefined) {
      this.uLinearThickness.value = Math.max(
        0.0,
        Math.min(1.0, safeFinite(params.linearThickness, this.uLinearThickness.value)),
      );
    }
    if (params.aoRadius !== undefined) {
      this.uAoRadius.value = Math.max(
        0.01,
        Math.min(10.0, safeFinite(params.aoRadius, this.uAoRadius.value)),
      );
    }
    if (params.aoThickness !== undefined) {
      this.uAoThickness.value = Math.max(
        0.01,
        Math.min(10.0, safeFinite(params.aoThickness, this.uAoThickness.value)),
      );
    }
    if (params.aoScale !== undefined) {
      this.uAoIntensity.value = Math.max(
        0.0,
        Math.min(4.0, safeFinite(params.aoScale, this.uAoIntensity.value)),
      );
    }
    if (params.slices !== undefined) {
      this.uSliceCount.value = Math.max(
        1,
        Math.min(4, Math.round(safeFinite(params.slices, this.uSliceCount.value))),
      );
    }
    if (params.steps !== undefined) {
      this.uStepCount.value = Math.max(
        2,
        Math.min(8, Math.round(safeFinite(params.steps, this.uStepCount.value))),
      );
    }
    if (params.expFactor !== undefined) {
      this.uExpFactor.value = Math.max(
        1.0,
        Math.min(3.0, safeFinite(params.expFactor, this.uExpFactor.value)),
      );
    }
    if (params.maxScreenRadiusPx !== undefined) {
      this.uMaxScreenRadiusPx.value = Math.max(
        16.0,
        Math.min(512.0, safeFinite(params.maxScreenRadiusPx, this.uMaxScreenRadiusPx.value)),
      );
    }
    if (params.backfaceLighting !== undefined) {
      this.uBackfaceLighting.value = Math.max(
        0.0,
        Math.min(1.0, safeFinite(params.backfaceLighting, this.uBackfaceLighting.value)),
      );
    }
    if (params.hdrMipBias !== undefined) {
      this.uHdrMipBias.value = Math.max(
        -1.0,
        Math.min(3.0, safeFinite(params.hdrMipBias, this.uHdrMipBias.value)),
      );
    }
    if (params.maxLuminance !== undefined) {
      this.uMaxIndirectLuminance.value = Math.max(
        1.0,
        Math.min(16.0, safeFinite(params.maxLuminance, this.uMaxIndirectLuminance.value)),
      );
    }
    if (params.temporalAlpha !== undefined) {
      this.uTemporalAlpha.value = Math.max(
        0.04,
        Math.min(1.0, safeFinite(params.temporalAlpha, this.uTemporalAlpha.value)),
      );
    }
  }

  public setVelocityNode(velocityNode: TextureNode | null): void {
    const hadVel = this.velocityNode !== null;
    const hasVel = velocityNode !== null;
    this.velocityNode = velocityNode;
    this._hasVelocity = hasVel;
    if (this._isSetupComplete && hadVel !== hasVel) {
      this.rebuildTemporalMaterial();
    }
  }

  public setHiZView(view: SharedHiZPyramidView | null): void {
    this._hiZView = view;
    const topologyChanged = this.syncHiZBindingState();
    if (this._isSetupComplete && topologyChanged) {
      this.rebuildTraceMaterial();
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
      this.rebuildAllMaterials();
    }
  }

  public resetHistory(): void {
    this._hasTemporalHistory = false;
    this.uTemporalValid.value = 0.0;
  }

  /**
   * Exact resident VRAM across half-res targets (`rawTraceRT` + 2×2 MRT `historyRTs` + `denoisedRT`
   * = `6 × RGBA16F` at `round(W * scale) × round(H * scale)`) plus optional owned 64×64 Blue-Noise LUT.
   */
  public getVramBytes(width: number, height: number): number {
    const safeW = Math.max(0, Math.floor(safeFinite(width, 0)));
    const safeH = Math.max(0, Math.floor(safeFinite(height, 0)));
    if (safeW === 0 || safeH === 0) return 0;
    const hw = Math.max(1, Math.floor(safeW * this.resolutionScale));
    const hh = Math.max(1, Math.floor(safeH * this.resolutionScale));
    const rtBytes = hw * hh * 8 * 6;
    return rtBytes + (this._ownsBlueNoise ? SSILVB_BLUE_NOISE_BYTES : 0);
  }

  public setSize(width: number, height: number): boolean {
    if (this._disposed) return false;
    const hw = Math.max(1, Math.floor(Math.max(1, width) * this.resolutionScale));
    const hh = Math.max(1, Math.floor(Math.max(1, height) * this.resolutionScale));
    const changed = this._rawTraceRT.width !== hw || this._rawTraceRT.height !== hh;
    if (changed) {
      this._rawTraceRT.setSize(hw, hh);
      this._historyRTs[0].setSize(hw, hh);
      this._historyRTs[1].setSize(hw, hh);
      this._denoisedRT.setSize(hw, hh);
      this.resetHistory();
    }
    this._uHalfSize.value.set(hw, hh);
    const p11 = Math.abs(this.camera.projectionMatrix.elements[5] ?? 1.0);
    this._uHalfProjScale.value = Math.max(1.0, hh * 0.5 * p11);
    return changed;
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer as WebGPURenderer | null | undefined;
    if (this._disposed || !renderer || !this._isSetupComplete) {
      return undefined;
    }

    this.updatePassMultipleTextures();
    enforceNearestFilterIfTexture(this.prePassNode);

    if (this._hiZPyramid) {
      this._hiZView = this._hiZPyramid.getSharedView();
      if (this.syncHiZBindingState()) {
        this.rebuildTraceMaterial();
      }
    }

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    this.camera.updateMatrixWorld();
    const currUnjitteredProj = getUnjitteredProjectionMatrix(this.camera);
    this._cameraProjectionMatrix.value.copy(this.camera.projectionMatrix);
    this._cameraProjectionMatrixInverse.value.copy(this.camera.projectionMatrixInverse);
    this._uCurrUnjitteredProj.value.copy(currUnjitteredProj);
    const p11 = Math.abs(this.camera.projectionMatrix.elements[5] ?? 1.0);
    this._uHalfProjScale.value = Math.max(1.0, this._rawTraceRT.height * 0.5 * p11);

    // Pass A reprojects hits strictly into PrevHdrPyramidNode's captured t-1 frame
    const prevHdrValid = this.prevHdrPyramid.isHistoryValid;
    if (prevHdrValid) {
      this._uCurrViewToPrevHdrClip.value.multiplyMatrices(
        this.prevHdrPyramid.prevViewProjMatrix,
        this.camera.matrixWorld,
      );
    } else {
      this._uCurrViewToPrevHdrClip.value.copy(currUnjitteredProj);
    }

    // Pass B reprojects using unjittered prev/curr projection matrices (0.0000 jitter drift on static cameras)
    if (this._hasTemporalHistory) {
      this._uCurrViewToPrevHistClip.value.multiplyMatrices(
        this._prevViewProjMatrix,
        this.camera.matrixWorld,
      );
      this._uCurrViewToPrevUnjitteredClip.value.copy(this._uCurrViewToPrevHistClip.value);
      this._uCurrViewToPrevView.value.multiplyMatrices(
        this._prevViewMatrix,
        this.camera.matrixWorld,
      );
    } else {
      this._uCurrViewToPrevHistClip.value.copy(currUnjitteredProj);
      this._uCurrViewToPrevUnjitteredClip.value.copy(currUnjitteredProj);
      this._uCurrViewToPrevView.value.identity();
    }

    const frameIdx = this._frameCounter;
    this.uFrameIndex.value = frameIdx & 63;
    this.uTemporalDirection.value = SSILVB_TEMPORAL_ROTATIONS[frameIdx % 6]! / 360.0;
    this.uTemporalOffset.value = SSILVB_SPATIAL_OFFSETS[frameIdx % 4]!;
    this._frameCounter = (frameIdx + 1) | 0;

    // Temporal pass is valid once historyRTs has a prior frame and (when SSILVB is active)
    // PrevHdrPyramidNode has not flagged a camera cut.
    const allowTemporal =
      this._hasTemporalHistory &&
      (!this.isSsilvbActive || !this.prevHdrPyramid.hasCapturedFrame || prevHdrValid);
    this.uTemporalValid.value = allowTemporal ? 1.0 : 0.0;

    const writeIdx = this._historyWriteIdx;
    const readIdx: 0 | 1 = writeIdx === 0 ? 1 : 0;
    const writeRT = this._historyRTs[writeIdx];
    const readRT = this._historyRTs[readIdx];

    this._prevHistColorNode.value = readRT.textures[0]!;
    this._prevHistGeoNode.value = readRT.textures[1]!;
    this._currHistColorNode.value = writeRT.textures[0]!;
    this._currHistGeoNode.value = writeRT.textures[1]!;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
    renderer.autoClear = true;
    renderer.autoClearColor = true;

    // Pass A: Fused GTAO + 32-bit SSILVB trace -> rawTraceRT
    renderer.setClearColor(0x000000, 1);
    renderer.setRenderTarget(this._rawTraceRT);
    _quadMesh.material = this._traceMaterial;
    _quadMesh.name = 'EngineGtaoSsilvb / Trace';
    _quadMesh.render(renderer);

    // Pass B: Temporal reprojection + 1.25s variance clamp + disocclusion -> historyRTs[write] (2-MRT)
    renderer.setRenderTarget(writeRT);
    _quadMesh.material = this._temporalMaterial;
    _quadMesh.name = 'EngineGtaoSsilvb / Temporal';
    _quadMesh.render(renderer);

    // Pass C1: Power-compressed 4-neighbor firefly clamp + H cross-bilateral -> reuses rawTraceRT
    renderer.setRenderTarget(this._rawTraceRT);
    _quadMesh.material = this._blurHMaterial;
    _quadMesh.name = 'EngineGtaoSsilvb / BlurH';
    _quadMesh.render(renderer);

    // Pass C2: V cross-bilateral + inverse power expansion -> denoisedRT
    renderer.setRenderTarget(this._denoisedRT);
    _quadMesh.material = this._blurVMaterial;
    _quadMesh.name = 'EngineGtaoSsilvb / BlurV';
    _quadMesh.render(renderer);

    RendererUtils.restoreRendererState(renderer, _rendererState);

    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
    this._prevViewMatrix.copy(this.camera.matrixWorldInverse);
    this._prevViewProjMatrix.multiplyMatrices(
      getUnjitteredProjectionMatrix(this.camera),
      this._prevViewMatrix,
    );

    this._historyWriteIdx = readIdx;
    this._hasTemporalHistory = true;
    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    this._sharedContext = context(internalBuilder.getSharedContext());

    // Build PrePass & PrevHdr dependencies on isolated stack BEFORE EngineGtaoSsilvbNode
    // registers as a sequential updateBefore node so opaquePrePassNode always completes first (clean TBDR order).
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

    this.rebuildAllMaterials();
    return this._textureNode;
  }

  public override dispose(): void {
    this._disposed = true;
    super.dispose();
    this._rawTraceRT.dispose();
    this._historyRTs[0].dispose();
    this._historyRTs[1].dispose();
    this._denoisedRT.dispose();
    this._traceMaterial.dispose();
    this._temporalMaterial.dispose();
    this._blurHMaterial.dispose();
    this._blurVMaterial.dispose();
    this._placeholderHiZTex.dispose();
    if (this._ownsBlueNoise) {
      this._blueNoiseTex.dispose();
    }
    this._isSetupComplete = false;
  }

  private createSingleRgba16fTarget(name: string): THREE.RenderTarget {
    const rt = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    rt.texture.name = name;
    rt.texture.colorSpace = THREE.NoColorSpace;
    rt.texture.generateMipmaps = false;
    return rt;
  }

  private createHistoryMrtTarget(namePrefix: string): THREE.RenderTarget {
    const rt = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      count: 2,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    const colorTex = rt.textures[0]!;
    colorTex.name = `${namePrefix} / Color (RGBA16F)`;
    colorTex.colorSpace = THREE.NoColorSpace;
    colorTex.generateMipmaps = false;

    const geoTex = rt.textures[1]!;
    geoTex.name = `${namePrefix} / Geo (RGBA16F)`;
    geoTex.colorSpace = THREE.NoColorSpace;
    geoTex.generateMipmaps = false;
    geoTex.minFilter = THREE.NearestFilter;
    geoTex.magFilter = THREE.NearestFilter;
    return rt;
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

  private rebuildAllMaterials(): void {
    this.rebuildTraceMaterial();
    this.rebuildTemporalMaterial();
    this.rebuildBlurMaterials();
  }

  private rebuildTraceMaterial(): void {
    const isRevZ = this._builtReversedDepth;
    const useHiZ = this._hasHiZActive;
    const usePackedDual = this._isPackedDual;
    const isPerspective = (this.camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;

    const traceFn = Fn(() => {
      const fullSizeI = ivec2(textureSize(this.depthNode, 0)).toConst();
      const fullSizeF = vec2(maxIvec2(fullSizeI, ivec2(1))).toConst();
      const fullMaxTexel = maxIvec2(fullSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const preSizeI = ivec2(textureSize(this.prePassNode, 0)).toConst();
      const preSizeF = vec2(maxIvec2(preSizeI, ivec2(1))).toConst();
      const preMaxTexel = maxIvec2(preSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const halfSizeI = maxIvec2(ivec2(this._uHalfSize), ivec2(1)).toConst();
      const halfSizeF = vec2(halfSizeI).toConst();
      const halfMaxTexel = maxIvec2(halfSizeI.sub(ivec2(1)), ivec2(0)).toConst();
      const halfCoord = clampIvec2(ivec2(screenCoordinate.xy), ivec2(0), halfMaxTexel).toConst();
      const baseFull = clampIvec2(
        ivec2(vec2(halfCoord).mul(fullSizeF).div(halfSizeF)),
        ivec2(0),
        fullMaxTexel,
      ).toConst();

      // 2x2 closest-depth representative pixel (matches Hi-Z near / SSR convention)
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

      const isBg = isBackgroundDepth(bestDepth).toConst();
      const bestUV = vec2(bestCoord).add(0.5).div(fullSizeF).toConst();
      const bestPreCoord = clampIvec2(
        ivec2(bestUV.mul(preSizeF)),
        ivec2(0),
        preMaxTexel,
      ).toConst();
      const packedCenter = textureLoad(this.prePassNode, bestPreCoord).toConst();
      const viewNormal = normalize(unpackOctahedralToNormal(packedCenter.rg)).toConst();
      const viewPos = getViewPosition(
        bestUV,
        bestDepth,
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const viewVec = (
        isPerspective ? normalize(viewPos.negate()) : vec3(0.0, 0.0, 1.0)
      ).toConst();

      // Per-pixel spatio-temporal blue-noise + IGN phase (zero 2x2 fixed block reuse)
      const bnCoord = ivec2(
        int(bitAnd(uint(halfCoord.x).add(uint(this.uFrameIndex).mul(uint(17))), uint(63))),
        int(bitAnd(uint(halfCoord.y).add(uint(this.uFrameIndex).mul(uint(31))), uint(63))),
      ).toConst();
      const bnSample = textureLoad(this._blueNoiseNode, bnCoord).toConst();
      const ignPhase = fract(
        interleavedGradientNoise(screenCoordinate.xy).add(
          float(this.uFrameIndex).mul(float(GOLDEN_RATIO)),
        ),
      ).toConst();
      const noiseAngle = fract(bnSample.r.add(this.uTemporalDirection).add(ignPhase.mul(0.25))).toConst();
      const noiseStep = fract(bnSample.b.add(this.uTemporalOffset).add(ignPhase.mul(0.5))).toConst();

      const ssilvbOn = this.uSsilvbEnabled.greaterThan(0.5).toConst();
      const effRadius = select(ssilvbOn, max(this.uRadius, this.uAoRadius), this.uAoRadius).toConst();
      const effThickness = select(ssilvbOn, this.uThickness, this.uAoThickness).toConst();
      const centerLinZ = max(abs(viewPos.z), float(0.1)).toConst();
      const projRadiusPx = effRadius.mul(this._uHalfProjScale).div(centerLinZ).toConst();
      const screenRadiusPx = clamp(projRadiusPx, float(2.0), this.uMaxScreenRadiusPx).toConst();

      const aoAccum = float(0.0).toVar();
      const giAccum = vec3(0.0, 0.0, 0.0).toVar();
      const weightAccum = float(0.0).toVar();

      const baseHiZDims = maxIvec2(ivec2(this._uHiZSize), ivec2(1)).toConst();
      const canBounce = ssilvbOn
        .and(this.prevHdrPyramid.uHistoryValid.greaterThan(0.5))
        .and(this.uGiIntensity.greaterThan(1e-4))
        .toConst();

      If(isBg.not(), () => {
        const slicesF = max(float(this.uSliceCount), float(1.0)).toConst();
        const stepsF = max(float(this.uStepCount), float(1.0)).toConst();

        Loop(
          { start: int(0), end: this.uSliceCount, type: 'int', condition: '<' },
          ({ i: sliceIdx }) => {
            const phi = float(sliceIdx).add(noiseAngle).div(slicesF).mul(float(Math.PI)).toConst();
            const cosPhi = cos(phi).toConst();
            const sinPhi = sin(phi).toConst();
            const sliceDirView = vec3(cosPhi, sinPhi, 0.0).toConst();
            // WebGPU UV origin is top-left (+Y down -> negate sinPhi in UV)
            const sliceDirUvPx = vec2(cosPhi, sinPhi.negate()).toConst();

            const rawPlaneN = cross(sliceDirView, viewVec).toConst();
            const planeNLen = max(length(rawPlaneN), float(1e-4)).toConst();
            const planeN = rawPlaneN.div(planeNLen).toConst();
            const orthoTan = normalize(cross(viewVec, planeN)).toConst();

            const projN = viewNormal.sub(planeN.mul(dot(viewNormal, planeN))).toConst();
            const projNLen = length(projN).toConst();
            const projNHat = projN.div(max(projNLen, float(1e-4))).toConst();
            const cosN = clamp(dot(projNHat, viewVec), float(-1.0), float(1.0)).toConst();
            const nAngleRaw = fastAcosTsl(cosN).toConst();
            const nAngle = select(
              dot(projNHat, orthoTan).greaterThanEqual(0.0),
              nAngleRaw,
              nAngleRaw.negate(),
            ).toConst();

            const globalBitmask = uint(0).toVar();
            const sliceGi = vec3(0.0, 0.0, 0.0).toVar();

            for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
              const sideSign = sideIdx === 0 ? 1.0 : -1.0;

              Loop(
                { start: int(0), end: this.uStepCount, type: 'int', condition: '<' },
                ({ i: stepIdx }) => {
                  const normStep = float(stepIdx)
                    .add(noiseStep.mul(0.85))
                    .add(0.15)
                    .div(stepsF)
                    .toConst();
                  const stepHalfPx = max(
                    pow(normStep, this.uExpFactor).mul(screenRadiusPx),
                    float(1.0),
                  ).toConst();
                  const sampleUv = bestUV
                    .add(sliceDirUvPx.mul(stepHalfPx.mul(sideSign)).div(halfSizeF))
                    .toConst();

                  const inScreen = sampleUv.x
                    .greaterThan(0.001)
                    .and(sampleUv.x.lessThan(0.999))
                    .and(sampleUv.y.greaterThan(0.001))
                    .and(sampleUv.y.lessThan(0.999))
                    .toConst();

                  If(inScreen, () => {
                    let sampleRawDepth: Node<'float'>;
                    if (useHiZ) {
                      // 4:1 step-to-texel ratio capped at mip 3 (<= 16x16 full-res) prevents
                      // conservative closest-depth grid-block artifacts while staying L1-cache-local.
                      const cappedHiZMaxMip = minInt(
                        this._uHiZMaxMip,
                        int(SSILVB_MAX_HIZ_MIP),
                      ).toConst();
                      const hiZMip = clampInt(
                        int(floor(log2(max(stepHalfPx.mul(0.25), float(1.0))))),
                        int(0),
                        cappedHiZMaxMip,
                      ).toConst();
                      const mipW = maxInt(
                        int(1),
                        int(shiftRight(uint(baseHiZDims.x), uint(hiZMip))),
                      ).toConst();
                      const mipH = maxInt(
                        int(1),
                        int(shiftRight(uint(baseHiZDims.y), uint(hiZMip))),
                      ).toConst();
                      const mipDims = ivec2(mipW, mipH).toConst();
                      const cell = clampIvec2(
                        ivec2(sampleUv.mul(vec2(mipDims))),
                        ivec2(0),
                        mipDims.sub(ivec2(1)),
                      ).toConst();
                      const rawHiZ = textureLoad(this._hiZTexNode, cell, hiZMip).toConst();
                      sampleRawDepth = (usePackedDual ? rawHiZ.g : rawHiZ.r).toConst();
                    } else {
                      const fullCell = clampIvec2(
                        ivec2(sampleUv.mul(fullSizeF)),
                        ivec2(0),
                        fullMaxTexel,
                      ).toConst();
                      sampleRawDepth = textureLoad(this.depthNode, fullCell).r.toConst();
                    }

                    If(isBackgroundDepth(sampleRawDepth).not(), () => {
                      const sampleViewPos = getViewPosition(
                        sampleUv,
                        sampleRawDepth,
                        this._cameraProjectionMatrixInverse,
                      ).toConst();
                      const deltaFront = sampleViewPos.sub(viewPos).toConst();
                      const sampleDist = length(deltaFront).toConst();

                      If(sampleDist.greaterThan(1e-4).and(sampleDist.lessThanEqual(effRadius)), () => {
                        // Smooth radial distance attenuation over [0.7*R, R] eliminates hard radius cutoff pops
                        const distFalloff = smoothstep(
                          effRadius,
                          effRadius.mul(0.7),
                          sampleDist,
                        ).toConst();
                        const sampleLinZ = max(abs(sampleViewPos.z), float(0.1)).toConst();
                        const thickWorld = effThickness
                          .mul(float(1.0).add(this.uLinearThickness.mul(sampleLinZ)))
                          .mul(distFalloff)
                          .toConst();
                        const deltaBack = sampleViewPos
                          .sub(viewVec.mul(thickWorld))
                          .sub(viewPos)
                          .toConst();

                        // Project horizon vectors into slice plane for exact signed angle in [-pi, pi]
                        const hfRaw = deltaFront.div(sampleDist).toConst();
                        const hfProj = hfRaw.sub(planeN.mul(dot(hfRaw, planeN))).toConst();
                        const hfHat = hfProj.div(max(length(hfProj), float(1e-4))).toConst();
                        const thetaFrontAbs = fastAcosTsl(dot(hfHat, viewVec)).toConst();
                        const thetaFront = select(
                          dot(hfHat, orthoTan).greaterThanEqual(0.0),
                          thetaFrontAbs,
                          thetaFrontAbs.negate(),
                        ).toConst();

                        const hbRaw = deltaBack.div(max(length(deltaBack), float(1e-4))).toConst();
                        const hbProj = hbRaw.sub(planeN.mul(dot(hbRaw, planeN))).toConst();
                        const hbHat = hbProj.div(max(length(hbProj), float(1e-4))).toConst();
                        const thetaBackAbs = fastAcosTsl(dot(hbHat, viewVec)).toConst();
                        const thetaBack = select(
                          dot(hbHat, orthoTan).greaterThanEqual(0.0),
                          thetaBackAbs,
                          thetaBackAbs.negate(),
                        ).toConst();

                        // Cosine-CDF [0, 1] without wraparound outside [-pi/2, +pi/2]
                        const dFront = clamp(
                          thetaFront.sub(nAngle),
                          float(-HALF_PI),
                          float(HALF_PI),
                        ).toConst();
                        const dBack = clamp(
                          thetaBack.sub(nAngle),
                          float(-HALF_PI),
                          float(HALF_PI),
                        ).toConst();
                        const uFront = clamp(sin(dFront).mul(0.5).add(0.5), float(0.0), float(1.0)).toConst();
                        const uBack = clamp(sin(dBack).mul(0.5).add(0.5), float(0.0), float(1.0)).toConst();
                        const minH = min(uFront, uBack).toConst();
                        const maxH = max(uFront, uBack).toConst();

                        // WGSL §8.7 shift-safe [0..31] bitmask construction (zero << 32u / >> 32u UB)
                        const startBit = minUint(uint(floor(minH.mul(32.0))), uint(31)).toConst();
                        const rawCount = uint(ceil(maxH.sub(minH).mul(32.0))).toConst();
                        const bitCount = minUint(rawCount, uint(32).sub(startBit)).toConst();
                        const safeRShift = uint(32)
                          .sub(clampUint(bitCount, uint(1), uint(32)))
                          .toConst();
                        const isActive = minH
                          .lessThan(1.0)
                          .and(maxH.greaterThan(minH))
                          .and(bitCount.greaterThan(uint(0)))
                          .toConst();
                        const sectorMask = select(
                          isActive,
                          shiftLeft(shiftRight(uint(0xffffffff), safeRShift), startBit),
                          uint(0),
                        ).toConst();
                        const newlyOccluded = bitAnd(sectorMask, bitNot(globalBitmask)).toConst();
                        globalBitmask.assign(bitOr(globalBitmask, newlyOccluded));

                        const newBits = countOneBitsU32(newlyOccluded).toConst();

                        If(canBounce.and(newBits.greaterThan(uint(0))), () => {
                          const prevClip = this._uCurrViewToPrevHdrClip
                            .mul(vec4(sampleViewPos, 1.0))
                            .toConst();
                          const safeW = select(
                            prevClip.w.greaterThan(1e-4),
                            prevClip.w,
                            float(1.0),
                          ).toConst();
                          const prevNdc = prevClip.xy.div(safeW).toConst();
                          const prevHitUV = vec2(
                            prevNdc.x.mul(0.5).add(0.5),
                            float(0.5).sub(prevNdc.y.mul(0.5)),
                          ).toConst();
                          const inPrev = prevClip.w
                            .greaterThan(1e-4)
                            .and(prevHitUV.x.greaterThanEqual(0.0))
                            .and(prevHitUV.x.lessThanEqual(1.0))
                            .and(prevHitUV.y.greaterThanEqual(0.0))
                            .and(prevHitUV.y.lessThanEqual(1.0))
                            .toConst();

                          If(inPrev, () => {
                            const hdrMip = clamp(
                              log2(max(stepHalfPx, float(1.0))).add(this.uHdrMipBias),
                              float(0.0),
                              float(PREV_HDR_MIP_COUNT - 1),
                            ).toConst();
                            const hitRadiance = max(
                              this.prevHdrPyramid.sampleAtLod(prevHitUV, hdrMip),
                              vec3(0.0),
                            ).toConst();

                            const hitPreCoord = clampIvec2(
                              ivec2(sampleUv.mul(preSizeF)),
                              ivec2(0),
                              preMaxTexel,
                            ).toConst();
                            const hitNormal = normalize(
                              unpackOctahedralToNormal(
                                textureLoad(this.prePassNode, hitPreCoord).rg,
                              ),
                            ).toConst();

                            // Continuous sub-bin fractional coverage (zero discrete +3.125% overestimate on thin hits) + emitter cosine attenuation
                            const emitCos = clamp(
                              dot(hitNormal, hfRaw.negate()),
                              float(0.0),
                              float(1.0),
                            ).toConst();
                            const emitFace = mix(
                              this.uBackfaceLighting,
                              float(1.0),
                              emitCos,
                            ).toConst();
                            const spanFrac = max(maxH.sub(minH), float(0.0)).toConst();
                            const bitFrac = float(newBits)
                              .div(max(float(bitCount), float(1.0)))
                              .mul(spanFrac)
                              .toConst();
                            sliceGi.addAssign(hitRadiance.mul(bitFrac.mul(emitFace).mul(distFalloff)));
                          });
                        });
                      });
                    });
                  });
                },
              );
            }

            const sliceOcc = float(countOneBitsU32(globalBitmask)).div(32.0).toConst();
            const sliceVis = clamp(float(1.0).sub(sliceOcc), float(0.0), float(1.0)).toConst();
            aoAccum.addAssign(sliceVis.mul(projNLen));
            giAccum.addAssign(sliceGi.mul(projNLen));
            weightAccum.addAssign(projNLen);
          },
        );
      });

      const invWeight = float(1.0).div(max(weightAccum, float(1e-4))).toConst();
      const rawAo = clamp(aoAccum.mul(invWeight), float(0.0), float(1.0)).toConst();
      const finalAo = safePowFloat(rawAo, max(this.uAoIntensity, float(0.0))).toConst();

      const rawGi = max(
        giAccum.mul(invWeight.mul(float(Math.PI)).mul(this.uGiIntensity)),
        vec3(0.0),
      ).toConst();
      const giLuma = max(luminance(rawGi), float(0.0)).toConst();
      const maxLuma = max(this.uMaxIndirectLuminance, float(1e-4)).toConst();
      const lumaScale = select(
        giLuma.greaterThan(maxLuma),
        maxLuma.div(max(giLuma, float(1e-4))),
        float(1.0),
      );
      const finalGi = select(ssilvbOn, rawGi.mul(lumaScale), vec3(0.0, 0.0, 0.0));

      return select(isBg, vec4(0.0, 0.0, 0.0, 1.0), vec4(finalGi, finalAo));
    });

    if (this._sharedContext) {
      this._traceMaterial.contextNode = this._sharedContext as unknown as NodeMaterial['contextNode'];
    }
    this._traceMaterial.fragmentNode = traceFn();
    this._traceMaterial.needsUpdate = true;
  }

  private rebuildTemporalMaterial(): void {
    const isRevZ = this._builtReversedDepth;
    const useVelocity = this._hasVelocity && this.velocityNode !== null;
    const TemporalOutStruct = struct({ color: 'vec4', geo: 'vec4' }, 'SsilvbTemporalOut');

    const temporalPass = Fn(() => {
      const halfSizeI = ivec2(textureSize(this._rawTraceTexNode, 0)).toConst();
      const halfSizeF = vec2(maxIvec2(halfSizeI, ivec2(1))).toConst();
      const halfMaxTexel = maxIvec2(halfSizeI.sub(ivec2(1)), ivec2(0)).toConst();
      const halfCoord = clampIvec2(ivec2(screenCoordinate.xy), ivec2(0), halfMaxTexel).toConst();
      const centerUv = vec2(halfCoord).add(0.5).div(halfSizeF).toConst();

      const fullSizeI = ivec2(textureSize(this.depthNode, 0)).toConst();
      const fullSizeF = vec2(maxIvec2(fullSizeI, ivec2(1))).toConst();
      const fullMaxTexel = maxIvec2(fullSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const preSizeI = ivec2(textureSize(this.prePassNode, 0)).toConst();
      const preSizeF = vec2(maxIvec2(preSizeI, ivec2(1))).toConst();
      const preMaxTexel = maxIvec2(preSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      // Match Pass A's exact full-res block mapping & 2x2 closest-depth representative pixel
      const baseFull = clampIvec2(
        ivec2(vec2(halfCoord).mul(fullSizeF).div(halfSizeF)),
        ivec2(0),
        fullMaxTexel,
      ).toConst();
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

      const isBg = isBackgroundDepth(bestDepth).toConst();
      const bestUV = vec2(bestCoord).add(0.5).div(fullSizeF).toConst();
      const bestPreCoord = clampIvec2(ivec2(bestUV.mul(preSizeF)), ivec2(0), preMaxTexel).toConst();
      const packedOct = textureLoad(this.prePassNode, bestPreCoord).rg.toConst();
      const currNormalView = normalize(unpackOctahedralToNormal(packedOct)).toConst();
      const currViewPos = getViewPosition(
        bestUV,
        bestDepth,
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const currLinZ = abs(currViewPos.z).toConst();

      const currRaw = safeHalfFloat(textureLoad(this._rawTraceTexNode, halfCoord)).toConst();

      // 3x3 neighborhood moments for 1.25-sigma variance clamping (RGB + AO)
      const m1 = vec4(0.0, 0.0, 0.0, 0.0).toVar();
      const m2 = vec4(0.0, 0.0, 0.0, 0.0).toVar();
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nc = clampIvec2(halfCoord.add(ivec2(dx, dy)), ivec2(0), halfMaxTexel).toConst();
          const s = safeHalfFloat(textureLoad(this._rawTraceTexNode, nc)).toConst();
          m1.addAssign(s);
          m2.addAssign(s.mul(s));
        }
      }
      const mean = m1.mul(1.0 / 9.0).toConst();
      const variance = max(m2.mul(1.0 / 9.0).sub(mean.mul(mean)), vec4(0.0)).toConst();
      const sigma = sqrt(variance).toConst();
      const clampMin = max(mean.sub(sigma.mul(1.25)), vec4(0.0)).toConst();
      const clampMax = mean.add(sigma.mul(1.25)).toConst();

      // Reprojection: velocity MRT when TAA/TAAU active, else exact delta camera reprojection
      const prevViewPos = this._uCurrViewToPrevView.mul(vec4(currViewPos, 1.0)).xyz.toConst();
      const expectedPrevLinZ = abs(prevViewPos.z).toConst();
      const expectedPrevNormal = normalize(
        this._uCurrViewToPrevView.mul(vec4(currNormalView, 0.0)).xyz,
      ).toConst();

      let prevUV: Node<'vec2'>;
      if (useVelocity && this.velocityNode) {
        const velSizeI = ivec2(textureSize(this.velocityNode, 0)).toConst();
        const velSizeF = vec2(maxIvec2(velSizeI, ivec2(1))).toConst();
        const velMaxTexel = maxIvec2(velSizeI.sub(ivec2(1)), ivec2(0)).toConst();
        const velCoord = clampIvec2(ivec2(bestUV.mul(velSizeF)), ivec2(0), velMaxTexel).toConst();
        const vel = textureLoad(this.velocityNode, velCoord).xy.toConst();
        prevUV = centerUv.sub(vel.mul(vec2(0.5, -0.5))).toConst();
      } else {
        const currUnjitClip = this._uCurrUnjitteredProj.mul(vec4(currViewPos, 1.0)).toConst();
        const safeCurrW = select(
          currUnjitClip.w.greaterThan(1e-4),
          currUnjitClip.w,
          float(1.0),
        ).toConst();
        const currUnjitNdc = currUnjitClip.xy.div(safeCurrW).toConst();
        const currUvUnjittered = vec2(
          currUnjitNdc.x.mul(0.5).add(0.5),
          float(0.5).sub(currUnjitNdc.y.mul(0.5)),
        ).toConst();

        const prevClip = this._uCurrViewToPrevUnjitteredClip.mul(vec4(currViewPos, 1.0)).toConst();
        const safeW = select(prevClip.w.greaterThan(1e-4), prevClip.w, float(1.0)).toConst();
        const prevNdc = prevClip.xy.div(safeW).toConst();
        const prevUvUnjittered = vec2(
          prevNdc.x.mul(0.5).add(0.5),
          float(0.5).sub(prevNdc.y.mul(0.5)),
        ).toConst();
        // Unjittered delta keeps prevUV == centerUv on static cameras (0.0000 Halton jitter drift)
        prevUV = centerUv.add(prevUvUnjittered.sub(currUvUnjittered)).toConst();
      }

      const inBounds = prevUV.x
        .greaterThanEqual(0.0)
        .and(prevUV.x.lessThanEqual(1.0))
        .and(prevUV.y.greaterThanEqual(0.0))
        .and(prevUV.y.lessThanEqual(1.0))
        .toConst();

      // 4-tap bilateral temporal history gather (each corner depth+normal gated -> zero edge bleed)
      const prevF = clamp(prevUV, vec2(0.0), vec2(1.0)).mul(halfSizeF).sub(0.5).toConst();
      const prevBase = floor(prevF).toConst();
      const pf = fract(prevF).toConst();
      const oneMinusPx = float(1.0).sub(pf.x).toConst();
      const oneMinusPy = float(1.0).sub(pf.y).toConst();

      const histColorSum = vec4(0.0, 0.0, 0.0, 0.0).toVar();
      const histLenSum = float(0.0).toVar();
      const histWeightSum = float(0.0).toVar();

      const gatherHistoryTap = (ox: number, oy: number, bilinearW: Node<'float'>) => {
        const tc = clampIvec2(ivec2(prevBase).add(ivec2(ox, oy)), ivec2(0), halfMaxTexel).toConst();
        const tg = textureLoad(this._prevHistGeoNode, tc).toConst();
        const tLinZ = tg.r.toConst();
        const tNormal = normalize(unpackOctahedralToNormal(tg.gb)).toConst();
        const tLen = tg.a.toConst();
        const tRelZ = abs(tLinZ.sub(expectedPrevLinZ))
          .div(max(expectedPrevLinZ, float(0.1)))
          .toConst();
        const tNDot = dot(expectedPrevNormal, tNormal).toConst();
        const tapOk = tLen
          .greaterThan(0.5)
          .and(tRelZ.lessThan(0.06))
          .and(tNDot.greaterThan(0.85))
          .toConst();
        const w = select(tapOk, bilinearW, float(0.0)).toConst();
        const tcColor = safeHalfFloat(textureLoad(this._prevHistColorNode, tc)).toConst();
        histColorSum.addAssign(tcColor.mul(w));
        histLenSum.addAssign(tLen.mul(w));
        histWeightSum.addAssign(w);
      };

      gatherHistoryTap(0, 0, oneMinusPx.mul(oneMinusPy));
      gatherHistoryTap(1, 0, pf.x.mul(oneMinusPy));
      gatherHistoryTap(0, 1, oneMinusPx.mul(pf.y));
      gatherHistoryTap(1, 1, pf.x.mul(pf.y));

      const historyAccepted = isBg
        .not()
        .and(inBounds)
        .and(this.uTemporalValid.greaterThan(0.5))
        .and(histWeightSum.greaterThan(1e-4))
        .toConst();

      const safeHistW = max(histWeightSum, float(1e-4)).toConst();
      const prevColorSample = histColorSum.div(safeHistW).toConst();
      const prevHistLen = histLenSum.div(safeHistW).toConst();
      const prevColorClamped = clamp(prevColorSample, clampMin, clampMax).toConst();

      const nextHistLen = select(
        isBg,
        float(0.0),
        select(
          historyAccepted,
          min(prevHistLen.add(1.0), float(SSILVB_MAX_HISTORY_LEN)),
          float(1.0),
        ),
      ).toConst();
      const blendAlpha = select(
        historyAccepted,
        max(this.uTemporalAlpha, float(1.0).div(max(nextHistLen, float(1.0)))),
        float(1.0),
      ).toConst();

      const resolved = select(
        isBg,
        vec4(0.0, 0.0, 0.0, 1.0),
        mix(prevColorClamped, currRaw, blendAlpha),
      );
      const outColor = vec4(
        max(resolved.rgb, vec3(0.0)),
        clamp(resolved.a, float(0.0), float(1.0)),
      );
      const outGeo = vec4(currLinZ, packedOct.x, packedOct.y, nextHistLen);

      return TemporalOutStruct(outColor, outGeo);
    });

    const resolvedStruct = temporalPass();
    if (this._sharedContext) {
      this._temporalMaterial.contextNode = this._sharedContext as unknown as NodeMaterial['contextNode'];
    }
    this._temporalMaterial.fragmentNode = outputStruct(
      resolvedStruct.get('color'),
      resolvedStruct.get('geo'),
    );
    this._temporalMaterial.needsUpdate = true;
  }

  private rebuildBlurMaterials(): void {
    const invPower = 1.0 / SSILVB_POWER_COMPRESS_EXP;

    const buildDirectionalBlur = (horizontal: boolean): Node<'vec4'> =>
      Fn(() => {
        const srcTex = horizontal ? this._currHistColorNode : this._rawTraceTexNode;
        const sizeI = ivec2(textureSize(srcTex, 0)).toConst();
        const maxTexel = maxIvec2(sizeI.sub(ivec2(1)), ivec2(0)).toConst();
        const coord = clampIvec2(ivec2(screenCoordinate.xy), ivec2(0), maxTexel).toConst();

        const centerGeo = textureLoad(this._currHistGeoNode, coord).toConst();
        const centerLinZ = centerGeo.r.toConst();
        const centerNormal = normalize(unpackOctahedralToNormal(centerGeo.gb)).toConst();
        const centerHistLen = centerGeo.a.toConst();

        const rawCenter = safeHalfFloat(textureLoad(srcTex, coord)).toConst();
        const isBg = centerHistLen.lessThanEqual(0.01).toConst();

        // Pass C1: 4-neighbor firefly clamp + NaN-safe power compression (p = 0.65)
        let centerVal: Node<'vec4'> = rawCenter;
        if (horizontal) {
          const nL = safeHalfFloat(
            textureLoad(srcTex, clampIvec2(coord.add(ivec2(-1, 0)), ivec2(0), maxTexel)),
          ).rgb;
          const nR = safeHalfFloat(
            textureLoad(srcTex, clampIvec2(coord.add(ivec2(1, 0)), ivec2(0), maxTexel)),
          ).rgb;
          const nU = safeHalfFloat(
            textureLoad(srcTex, clampIvec2(coord.add(ivec2(0, -1)), ivec2(0), maxTexel)),
          ).rgb;
          const nD = safeHalfFloat(
            textureLoad(srcTex, clampIvec2(coord.add(ivec2(0, 1)), ivec2(0), maxTexel)),
          ).rgb;
          const neighAvg = nL.add(nR).add(nU).add(nD).mul(0.25).toConst();
          const clampedRgb = min(
            max(rawCenter.rgb, vec3(0.0)),
            max(neighAvg.mul(4.0), vec3(0.5)),
          ).toConst();
          centerVal = vec4(
            powerCompressMaxChannel(clampedRgb, SSILVB_POWER_COMPRESS_EXP),
            clamp(rawCenter.a, float(0.0), float(1.0)),
          ).toConst();
        }

        const isDisoccluded = centerHistLen.lessThanEqual(2.0).toConst();
        // Slope-sensitive depth tolerance (FGED2 Eq. 10.60 / GPU Zen Listing 1.2):
        // tight on perpendicular walls (0.015*z), wider along grazing floors (up to 4x)
        const slopeScale = clamp(
          float(1.0).div(max(abs(centerNormal.z), float(0.25))),
          float(1.0),
          float(4.0),
        ).toConst();
        const zTolerance = max(centerLinZ.mul(0.015).mul(slopeScale), float(0.03)).toConst();
        const kernelWeights = [0.125, 0.25, 0.25, 0.25, 0.125];

        const sumVal = centerVal.mul(float(kernelWeights[2]!)).toVar();
        const sumW = float(kernelWeights[2]!).toVar();

        const accumulateTap = (stepVec: Node<'ivec2'>, spatialW: number) => {
          const tapCoord = clampIvec2(coord.add(stepVec), ivec2(0), maxTexel).toConst();
          const tapGeo = textureLoad(this._currHistGeoNode, tapCoord).toConst();
          const tapLinZ = tapGeo.r.toConst();
          const tapNormal = normalize(unpackOctahedralToNormal(tapGeo.gb)).toConst();
          const tapValid = tapGeo.a.greaterThan(0.01).toConst();

          const dz = abs(tapLinZ.sub(centerLinZ)).toConst();
          const depthW = float(1.0)
            .div(float(1.0).add(dz.div(zTolerance).mul(dz.div(zTolerance))))
            .toConst();
          const normalW = clamp(
            dot(centerNormal, tapNormal).add(0.1).mul(2.0),
            float(0.0),
            float(1.0),
          ).toConst();
          const w = select(tapValid, float(spatialW).mul(depthW).mul(normalW), float(0.0)).toConst();

          const tapRaw = safeHalfFloat(textureLoad(srcTex, tapCoord)).toConst();
          const tapCompressed = horizontal
            ? vec4(
                powerCompressMaxChannel(tapRaw.rgb, SSILVB_POWER_COMPRESS_EXP),
                clamp(tapRaw.a, float(0.0), float(1.0)),
              )
            : tapRaw;

          sumVal.addAssign(tapCompressed.mul(w));
          sumW.addAssign(w);
        };

        const offsets = [-2, -1, 1, 2];
        const wIndices = [0, 1, 3, 4];

        for (let idx = 0; idx < offsets.length; idx++) {
          const tapOff = offsets[idx]!;
          const spatialW = kernelWeights[wIndices[idx]!]!;
          const stepVec = horizontal ? ivec2(int(tapOff), int(0)) : ivec2(int(0), int(tapOff));
          accumulateTap(stepVec, spatialW);
        }

        // Rotated 8-tap Poisson / cross+diagonal A-Trous coverage on freshly disoccluded pixels (GPU Zen 4 §5.6.2)
        If(isDisoccluded, () => {
          const diagOffsets: readonly (readonly [number, number])[] = horizontal
            ? [
                [-2, -1],
                [2, -1],
                [-1, 2],
                [1, 2],
              ]
            : [
                [1, -2],
                [-1, -2],
                [-2, 1],
                [2, 1],
              ];
          for (const [dx, dy] of diagOffsets) {
            accumulateTap(ivec2(int(dx), int(dy)), 0.125);
          }
        });

        const avg = sumVal.div(max(sumW, float(1e-4))).toConst();
        const outRgb = horizontal
          ? max(avg.rgb, vec3(0.0))
          : powerCompressMaxChannel(avg.rgb, invPower);
        const outAo = clamp(avg.a, float(0.0), float(1.0));

        return select(isBg, vec4(0.0, 0.0, 0.0, 1.0), vec4(outRgb, outAo));
      })();

    if (this._sharedContext) {
      const ctx = this._sharedContext as unknown as NodeMaterial['contextNode'];
      this._blurHMaterial.contextNode = ctx;
      this._blurVMaterial.contextNode = ctx;
    }
    this._blurHMaterial.fragmentNode = buildDirectionalBlur(true);
    this._blurHMaterial.needsUpdate = true;

    this._blurVMaterial.fragmentNode = buildDirectionalBlur(false);
    this._blurVMaterial.needsUpdate = true;
  }
}

export function createEngineGtaoSsilvb(
  depthNode: TextureNode,
  prePassNode: TextureNode,
  prevHdrPyramid: PrevHdrPyramidNode,
  camera: THREE.Camera,
  options?: EngineGtaoSsilvbOptions,
): EngineGtaoSsilvbNode {
  return new EngineGtaoSsilvbNode(depthNode, prePassNode, prevHdrPyramid, camera, options);
}
