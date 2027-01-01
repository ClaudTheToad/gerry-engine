import * as THREE from 'three';
import type {
  MeshStandardNodeMaterial,
  Node,
  UniformNode,
} from 'three/webgpu';
import {
  Fn,
  If,
  bool,
  cameraPosition,
  float,
  interleavedGradientNoise,
  length,
  max,
  min,
  positionWorld,
  screenCoordinate,
  smoothstep,
  uniform,
  vec3,
} from 'three/tsl';

export type LodCrossFadeMode = 'fade-in' | 'fade-out';

export interface IgnLodCrossFadeOptions {
  /** Near edge of the distance cross-fade band in world meters. */
  readonly lodDistStart: number;
  /** Far edge of the distance cross-fade band in world meters (`> lodDistStart`). */
  readonly lodDistEnd: number;
  /** `'fade-out'` ramps coverage `1 -> 0` over `[d0, d1]`; `'fade-in'` ramps `0 -> 1`. */
  readonly mode: LodCrossFadeMode;
  /** Optional `vec2(d0, d1)` or `vec4(d0, d1, ...)` uniform for live distance tuning without recompile. */
  readonly uFadeBand?: UniformNode<THREE.Vector2> | UniformNode<THREE.Vector4>;
  /** Optional camera world position node (defaults to `cameraPosition`). */
  readonly cameraPositionNode?: Node<'vec3'>;
  /** Optional fragment world position node (defaults to `positionWorld`). */
  readonly worldPositionNode?: Node<'vec3'>;
  /**
   * When `true`, skips discard outside `(lodDistStart, lodDistEnd)` (useful when testing or
   * keeping a fallback LOD visible beyond the transition band). Default `false` (full LOD cut).
   */
  readonly keepOutsideZone?: boolean;
  /**
   * When `true` (default), `'fade-out'` keeps `ign >= 1 - coverage` while `'fade-in'` keeps
   * `ign < coverage`, forming an exact complementary screen-door partition with zero holes.
   */
  readonly complementary?: boolean;
  /**
   * When `true`, also evaluates LOD dither in shadow passes (only safe when `cameraPositionNode`
   * holds main-camera position rather than shadow-camera `cameraPosition`). Default `false`.
   */
  readonly ditherShadows?: boolean;
}

function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

function normalizeFadeBand(fadeStart: number, fadeEnd: number): [number, number] {
  const raw0 = Math.max(0, finiteOr(fadeStart, 0));
  const raw1 = Math.max(0, finiteOr(fadeEnd, raw0 + 1e-4));
  const lo = Math.min(raw0, raw1);
  const hi = Math.max(lo + 1e-4, Math.max(raw0, raw1));
  return [lo, hi];
}

/**
 * Pure CPU reference of Jimenez (2014) Interleaved Gradient Noise (`three/tsl` `interleavedGradientNoise`).
 * Returns a deterministic value in `[0, 1)`.
 */
export function evalIgnCpu(x: number, y: number): number {
  const safeX = finiteOr(x, 0);
  const safeY = finiteOr(y, 0);
  const dotVal = safeX * 0.06711056 + safeY * 0.00583715;
  const frac1 = dotVal - Math.floor(dotVal);
  const scaled = 52.9829189 * frac1;
  return scaled - Math.floor(scaled);
}

/**
 * Pure CPU reference of smooth LOD cross-fade coverage in `[0, 1]`:
 * - `'fade-out'`: `1` for `distance <= fadeStart`, smoothly ramps `1 -> 0` over `[fadeStart, fadeEnd]`, `0` for `distance >= fadeEnd`.
 * - `'fade-in'`: `0` for `distance <= fadeStart`, smoothly ramps `0 -> 1` over `[fadeStart, fadeEnd]`, `1` for `distance >= fadeEnd`.
 */
export function computeLodCrossFadeCoverage(
  distance: number,
  fadeStart: number,
  fadeEnd: number,
  mode: LodCrossFadeMode,
): number {
  const d = Math.max(0, finiteOr(distance, 0));
  const [lo, hi] = normalizeFadeBand(fadeStart, fadeEnd);
  const u = Math.max(0, Math.min(1, (d - lo) / (hi - lo)));
  const t = u * u * (3.0 - 2.0 * u);
  return mode === 'fade-out' ? 1.0 - t : t;
}

/**
 * Pure CPU reference of per-pixel IGN LOD screen-door keep decision matching `createIgnLodCrossFadeMaskNode`.
 */
export function shouldKeepLodCrossFadePixelCpu(
  distance: number,
  fadeStart: number,
  fadeEnd: number,
  mode: LodCrossFadeMode,
  screenX: number,
  screenY: number,
  options?: {
    readonly keepOutsideZone?: boolean;
    readonly complementary?: boolean;
  },
): boolean {
  const d = Math.max(0, finiteOr(distance, 0));
  const [lo, hi] = normalizeFadeBand(fadeStart, fadeEnd);
  const keepOutsideZone = options?.keepOutsideZone === true;
  const complementary = options?.complementary !== false;

  if (keepOutsideZone) {
    if (d <= lo || d >= hi) {
      return true;
    }
  } else if (mode === 'fade-out') {
    if (d >= hi) return false;
    if (d <= lo) return true;
  } else {
    if (d <= lo) return false;
    if (d >= hi) return true;
  }

  const coverage = computeLodCrossFadeCoverage(d, lo, hi, mode);
  const ign = evalIgnCpu(screenX, screenY);
  if (mode === 'fade-out' && complementary) {
    return ign >= 1.0 - coverage;
  }
  return ign < coverage;
}

/** Creates a live-tunable `vec2(lodDistStart, lodDistEnd)` uniform for `applyIgnLodCrossFadeNode`. */
export function createLodFadeBandUniform(
  lodDistStart: number,
  lodDistEnd: number,
): UniformNode<THREE.Vector2> {
  const [lo, hi] = normalizeFadeBand(lodDistStart, lodDistEnd);
  return uniform(new THREE.Vector2(lo, hi)) as unknown as UniformNode<THREE.Vector2>;
}

/**
 * Builds a pure-ALU `Node<'bool'>` fragment keep-mask using Jimenez (2014) Interleaved Gradient
 * Noise (`0` texture samplers, compatible with `NodeMaterial.maskNode` and opaque depth prepass).
 */
export function createIgnLodCrossFadeMaskNode(
  options: IgnLodCrossFadeOptions,
): Node<'bool'> {
  const bandUniform =
    options.uFadeBand ??
    createLodFadeBandUniform(options.lodDistStart, options.lodDistEnd);
  const camPos = (options.cameraPositionNode ??
    cameraPosition) as unknown as Node<'vec3'>;
  const worldPos = (options.worldPositionNode ??
    positionWorld) as unknown as Node<'vec3'>;
  const mode = options.mode;
  const keepOutsideZone = options.keepOutsideZone === true;
  const isFadeOutComplementary =
    mode === 'fade-out' && options.complementary !== false;

  return Fn(() => {
    const bandNode = bandUniform as unknown as Node<'vec2'>;
    const rawD0 = max(float(0.0), bandNode.x).toConst();
    const rawD1 = max(float(0.0), bandNode.y).toConst();
    const d0 = min(rawD0, rawD1).toConst();
    const d1 = max(d0.add(float(1e-4)), max(rawD0, rawD1)).toConst();

    const dist = length(vec3(worldPos).sub(vec3(camPos))).toConst();
    const keep = bool(true).toVar();

    const evalBandKeep = () => {
      const t = smoothstep(d0, d1, dist).toConst();
      const ign = interleavedGradientNoise(screenCoordinate.xy);
      if (isFadeOutComplementary) {
        keep.assign(ign.greaterThanEqual(t));
      } else {
        const coverage = mode === 'fade-out' ? float(1.0).sub(t) : t;
        keep.assign(ign.lessThan(coverage));
      }
    };

    if (keepOutsideZone) {
      If(dist.greaterThan(d0).and(dist.lessThan(d1)), evalBandKeep);
    } else if (mode === 'fade-out') {
      If(dist.greaterThanEqual(d1), () => {
        keep.assign(bool(false));
      }).ElseIf(dist.greaterThan(d0), evalBandKeep);
    } else {
      If(dist.lessThanEqual(d0), () => {
        keep.assign(bool(false));
      }).ElseIf(dist.lessThan(d1), evalBandKeep);
    }

    return keep;
  })() as unknown as Node<'bool'>;
}

/**
 * Attaches pure-ALU IGN dithered LOD cross-fade to an opaque `MeshStandardNodeMaterial`
 * (`transparent` remains `false`, preserving opaque depth prepass and `0` extra texture samplers).
 */
export function applyIgnLodCrossFadeNode<T extends MeshStandardNodeMaterial>(
  mat: T,
  options: IgnLodCrossFadeOptions,
): T {
  if (mat.userData?.ignLodCrossFadeApplied === true) {
    return mat;
  }

  const bandUniform =
    options.uFadeBand ??
    createLodFadeBandUniform(options.lodDistStart, options.lodDistEnd);
  const lodKeepMask = createIgnLodCrossFadeMaskNode({
    ...options,
    uFadeBand: bandUniform,
  });

  const existingMask = mat.maskNode as unknown as Node<'bool'> | null;
  const existingShadowMask = mat.maskShadowNode as unknown as Node<'bool'> | null;

  mat.transparent = false;
  mat.maskNode = (
    existingMask ? bool(existingMask).and(lodKeepMask) : lodKeepMask
  ) as unknown as typeof mat.maskNode;

  if (options.ditherShadows === true) {
    if (existingShadowMask) {
      mat.maskShadowNode = bool(existingShadowMask).and(
        lodKeepMask,
      ) as unknown as typeof mat.maskShadowNode;
    }
  } else if (!existingShadowMask) {
    // Preserve solid shadows when `cameraPosition` in shadow pass refers to the light camera.
    mat.maskShadowNode = (existingMask ??
      bool(true)) as unknown as typeof mat.maskShadowNode;
  }

  mat.userData = {
    ...(mat.userData ?? {}),
    ignLodCrossFadeApplied: true,
    lodCrossFadeMode: options.mode,
    lodCrossFadeUniform: bandUniform,
  };
  mat.needsUpdate = true;
  return mat;
}
