import * as THREE from 'three';
import type {
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  Node,
  NodeBuilder,
} from 'three/webgpu';
import {
  Fn,
  abs,
  cameraViewMatrix,
  clamp,
  cos,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  fract,
  fwidth,
  hash,
  int,
  length,
  materialAO,
  materialColor,
  materialEmissive,
  materialNormal,
  materialRoughness,
  max,
  min,
  mix,
  mod,
  normalView,
  normalViewGeometry,
  normalWorld,
  normalWorldGeometry,
  normalize,
  positionGeometry,
  positionViewDirection,
  positionWorld,
  pow,
  round,
  select,
  sin,
  smoothstep,
  sqrt,
  step,
  struct,
  texture,
  uint,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { AnimFxMode, QualityPreset } from './types.js';

function getContextTaaFloat(
  builder: NodeBuilder,
  key: 'taaMipScale' | 'taaDataMipScale' | 'taaRenderScaleInv',
): Node<'float'> | undefined {
  return (
    builder as unknown as {
      context?: Record<string, Node<'float'> | undefined>;
    }
  )?.context?.[key];
}

export interface HexTilingSampleOptions {
  /** S-curve contrast ramp (`0.5` = linear, `> 0.5` sharpens transitions, default `0.65` for color, `0.5` for normals). */
  readonly contrast?: number;
  /** Luminance/derivative falloff contrast (Mikkelsen `g_fallOffContrast`, default `0.6`). */
  readonly falloffContrast?: number;
  /** Simplex barycentric weight exponent (Mikkelsen `g_exp`, default `7.0`). */
  readonly falloffExponent?: number;
  /** Explicit Desktop WebGPU gate override; when omitted, inspects `builder.renderer.backend.isWebGPUBackend`. */
  readonly isWebGPU?: boolean;
}

export interface HexTiledPbrTripletMaps {
  readonly albedoMap?: THREE.Texture | null;
  readonly normalMap?: THREE.Texture | null;
  readonly ormMap?: THREE.Texture | null;
}

export interface HexTiledPbrTripletOptions {
  readonly scale?: number;
  readonly rotStrength?: number;
  /** S-curve contrast ramp for albedo & ORM (`0.5` = linear, default `0.70`). */
  readonly contrast?: number;
  /** S-curve contrast ramp for tangent-space normal derivatives (Mikkelsen §4 default `0.5` = disabled). */
  readonly normalContrast?: number;
  /** Luminance/derivative falloff contrast (default `0.6`). */
  readonly falloffContrast?: number;
  /** Simplex barycentric weight exponent (default `7.0`). */
  readonly falloffExponent?: number;
  /** Explicit Desktop WebGPU gate override. */
  readonly isDesktopWebGPU?: boolean;
  readonly isWebGPU?: boolean;
  readonly quality?: QualityPreset;
}

export interface HexTiledPbrTripletResult {
  readonly albedoNode: Node<'vec4'> | null;
  readonly normal01Node: Node<'vec3'> | null;
  readonly ormNode: Node<'vec4'> | null;
}

export interface AnimVariationAndFxOptions {
  /** Maximum per-channel albedo luminance/hue shift fraction (default `0.10` = ±10%). */
  readonly tintStrength?: number;
  /** Maximum roughness jitter amplitude (default `0.08` = ±0.08). */
  readonly roughnessJitter?: number;
  /** Hit-flash / dissolve / damage-scorch / emissive-pulse mode (default `'hit-flash'`). */
  readonly fxMode?: AnimFxMode;
  /** 3D procedural dissolve/scorch noise spatial frequency (default `4.5`). */
  readonly dissolveScale?: number;
  /** Hit-flash / burn-rim / ember emissive tint color (default `0xffffff`). */
  readonly flashColor?: number | string;
  /** HDR hit-flash intensity multiplier at `fx = 1` (default `3.5`). */
  readonly flashIntensity?: number;
}

export interface CurvatureWearAndCavityOptions {
  /** Convex edge wear highlight/scuff strength (default `0.3`). */
  readonly wearStrength?: number;
  /** Concave cavity AO attenuation factor clamped to `[0, 0.45]` (default `0.35`). */
  readonly cavityAoStrength?: number;
  /** Optional explicit edge wear albedo tint color; omits for luminance-preserving lift. */
  readonly wearColor?: number | string;
  /** World-space frequency for organic wear breakup noise (default `8.0`). */
  readonly wearScale?: number;
}

/**
 * Canonical Desktop WebGPU capability gate for Mikkelsen 3-tap hex-tiling.
 * Mobile TBDR and WebGL 2 tiers bypass hex-tiling to protect bandwidth and sampler ceilings.
 */
export function isDesktopWebGpuHexAllowed(
  isWebGPU: boolean,
  quality: QualityPreset,
): boolean {
  return isWebGPU === true && quality !== 'mobile-balanced';
}

/**
 * Kaplanyan/Vlachos screen-space geometric/detail normal derivative Specular/Roughness Anti-Aliasing.
 *
 * When `builder.material` has a `normalMap`, `normalNode`, or `bumpMap`, computes derivatives on
 * `normalView.sub(normalViewGeometry)` so Three.js r188's built-in `getGeometryRoughness()` is never
 * double-counted (saving 1 varying + 1 mat4 multiply vs world space). Falls back to `normalWorld`
 * when no detail normal node/map is present. Zero extra texture samplers.
 */
export function applyGeometricSpecularAA(
  baseRoughnessNode: Node | number | null | undefined,
  variance = 0.25,
  threshold = 0.18,
): Node<'float'> {
  const safeVariance = Number.isFinite(variance) ? Math.max(0, variance) : 0.25;
  const safeThreshold = Number.isFinite(threshold) ? Math.max(0, threshold) : 0.18;

  return Fn((builder: NodeBuilder) => {
    const rawBase = baseRoughnessNode ?? materialRoughness;
    const baseR = clamp(
      typeof rawBase === 'number'
        ? float(rawBase)
        : float(rawBase as unknown as Node<'float'>),
      float(0.0),
      float(1.0),
    );

    const nb = builder as unknown as {
      geometry?: { hasAttribute?: (name: string) => boolean };
      material?: { normalMap?: unknown; normalNode?: unknown; bumpMap?: unknown };
    };
    if (nb?.geometry?.hasAttribute?.('normal') === false) {
      return baseR;
    }

    const hasDetailNormal = Boolean(
      nb?.material?.normalMap || nb?.material?.normalNode || nb?.material?.bumpMap,
    );
    let rawVariance: Node<'float'>;
    if (hasDetailNormal) {
      // Preserve BOTH macro geometry curvature (v_normalViewGeometry) and normal-mapped
      // detail variation without adding an extra world-normal varying.
      const dndu = dFdx(normalView);
      const dndv = dFdy(normalView);
      const detailVar = dot(dndu, dndu).add(dot(dndv, dndv));
      const dgdu = dFdx(normalViewGeometry);
      const dgdv = dFdy(normalViewGeometry);
      const geomVar = dot(dgdu, dgdu).add(dot(dgdv, dgdv));
      rawVariance = max(detailVar, geomVar);
    } else {
      const dndu = dFdx(normalWorld);
      const dndv = dFdy(normalWorld);
      rawVariance = dot(dndu, dndu).add(dot(dndv, dndv));
    }
    const scaleInv = getContextTaaFloat(builder, 'taaRenderScaleInv');
    const scaledVar = scaleInv ? rawVariance.mul(scaleInv) : rawVariance;
    const geometricVariance = scaledVar.mul(float(safeVariance));
    const kernelRoughness2 = min(geometricVariance.mul(2.0), float(safeThreshold));
    const r2 = baseR.mul(baseR);
    return sqrt(clamp(r2.add(kernelRoughness2), float(0.0), float(1.0)));
  })() as unknown as Node<'float'>;
}

const HEX_SCALE_2_SQRT3 = 2.0 * Math.sqrt(3.0);
const HEX_INV_SQRT3 = 1.0 / Math.sqrt(3.0);
const HEX_TWO_OVER_SQRT3 = 2.0 / Math.sqrt(3.0);
const TWO_PI = Math.PI * 2.0;

/** Bit-exact PCG 2D hash for hex tile offsets (deterministic across WebGPU & WebGL2). */
function hexPcgHash2(vertex: Node<'vec2'>): Node<'vec2'> {
  const ix = uint(int(vertex.x));
  const iy = uint(int(vertex.y));
  const seed = ix.mul(uint(1664525)).bitXor(iy.mul(uint(1013904223)));
  return vec2(
    hash(seed),
    hash(seed.add(uint(0x9e3779b9))),
  ) as unknown as Node<'vec2'>;
}

function hexMakeCenST(vertex: Node<'vec2'>): Node<'vec2'> {
  return vec2(
    vertex.x.add(vertex.y.mul(0.5)),
    vertex.y.div(HEX_TWO_OVER_SQRT3),
  ).div(HEX_SCALE_2_SQRT3) as unknown as Node<'vec2'>;
}

function hexLoadRotCosSin(
  vertex: Node<'vec2'>,
  rotStrength: number,
): { cs: Node<'float'>; si: Node<'float'> } {
  const rawAngle = abs(vertex.x.mul(vertex.y))
    .add(abs(vertex.x.add(vertex.y)))
    .add(Math.PI);
  const modAngle = mod(rawAngle, TWO_PI);
  const wrapped = select(modAngle.greaterThan(Math.PI), modAngle.sub(TWO_PI), modAngle);
  const angle = wrapped.mul(float(rotStrength));
  return {
    cs: cos(angle) as unknown as Node<'float'>,
    si: sin(angle) as unknown as Node<'float'>,
  };
}

function hexRotateRow(
  v: Node<'vec2'>,
  cs: Node<'float'>,
  si: Node<'float'>,
): Node<'vec2'> {
  // Matches Mikkelsen Listing 4 & 6 `mul(v, float2x2(cs, -si, si, cs))`
  return vec2(
    v.x.mul(cs).add(v.y.mul(si)),
    v.y.mul(cs).sub(v.x.mul(si)),
  ) as unknown as Node<'vec2'>;
}

function hexRotateInverse(
  v: Node<'vec2'>,
  cs: Node<'float'>,
  si: Node<'float'>,
): Node<'vec2'> {
  // Matches Mikkelsen Listing 3 `mul(rot, deriv)`
  return vec2(
    v.x.mul(cs).sub(v.y.mul(si)),
    v.x.mul(si).add(v.y.mul(cs)),
  ) as unknown as Node<'vec2'>;
}

/** Mikkelsen (2022) Listing 9: tangent-space normal [-1,1] -> height partial derivative (-dH/du, -dH/dv). */
function tspaceNormalToDerivative(vM: Node<'vec3'>): Node<'vec2'> {
  const vMa = abs(vM);
  const zMa = max(vMa.z, max(vMa.x, vMa.y).mul(float(1.0 / 128.0)));
  return vM.xy.negate().div(zMa) as unknown as Node<'vec2'>;
}

/** Mikkelsen *Practical Real-Time Hex-Tiling* Listing 8 (`Gain3`). */
function hexGain3(x: Node<'vec3'>, r: number): Node<'vec3'> {
  const safeR = Math.min(0.999, Math.max(0.001, r));
  if (Math.abs(safeR - 0.5) < 1e-5) {
    return x;
  }
  const k = Math.log(1.0 - safeR) / Math.log(0.5);
  const s = step(float(0.5), x).mul(2.0);
  const m = float(1.0).sub(s).mul(2.0);
  const res = s
    .mul(0.5)
    .add(m.mul(0.25).mul(pow(max(float(0.0), s.add(x.mul(m))), float(k))));
  return res.div(max(res.x.add(res.y).add(res.z), float(1e-5))) as unknown as Node<'vec3'>;
}

function buildHexLattice(st: Node<'vec2'>, rotStrength: number) {
  const dSTdx = dFdx(st).toConst();
  const dSTdy = dFdy(st).toConst();

  // Mikkelsen Listing 1: TriangleGrid
  const scaled = st.mul(HEX_SCALE_2_SQRT3);
  const skewed = vec2(
    scaled.x.sub(scaled.y.mul(HEX_INV_SQRT3)),
    scaled.y.mul(HEX_TWO_OVER_SQRT3),
  );
  const baseId = floor(skewed);
  const f = fract(skewed);
  const tempZ = float(1.0).sub(f.x).sub(f.y);
  const s = step(float(0.0), tempZ.negate());
  const s2 = s.mul(2.0).sub(1.0);
  const w1 = tempZ.negate().mul(s2);
  const w2 = s.sub(f.y.mul(s2));
  const w3 = s.sub(f.x.mul(s2));

  const v1 = baseId.add(vec2(s, s)) as unknown as Node<'vec2'>;
  const v2 = baseId.add(vec2(s, float(1.0).sub(s))) as unknown as Node<'vec2'>;
  const v3 = baseId.add(vec2(float(1.0).sub(s), s)) as unknown as Node<'vec2'>;

  const rot1 = hexLoadRotCosSin(v1, rotStrength);
  const rot2 = hexLoadRotCosSin(v2, rotStrength);
  const rot3 = hexLoadRotCosSin(v3, rotStrength);

  const cen1 = hexMakeCenST(v1);
  const cen2 = hexMakeCenST(v2);
  const cen3 = hexMakeCenST(v3);

  const st1 = hexRotateRow(st.sub(cen1) as unknown as Node<'vec2'>, rot1.cs, rot1.si)
    .add(cen1)
    .add(hexPcgHash2(v1)) as unknown as Node<'vec2'>;
  const st2 = hexRotateRow(st.sub(cen2) as unknown as Node<'vec2'>, rot2.cs, rot2.si)
    .add(cen2)
    .add(hexPcgHash2(v2)) as unknown as Node<'vec2'>;
  const st3 = hexRotateRow(st.sub(cen3) as unknown as Node<'vec2'>, rot3.cs, rot3.si)
    .add(cen3)
    .add(hexPcgHash2(v3)) as unknown as Node<'vec2'>;

  const dx1 = hexRotateRow(dSTdx, rot1.cs, rot1.si);
  const dy1 = hexRotateRow(dSTdy, rot1.cs, rot1.si);
  const dx2 = hexRotateRow(dSTdx, rot2.cs, rot2.si);
  const dy2 = hexRotateRow(dSTdy, rot2.cs, rot2.si);
  const dx3 = hexRotateRow(dSTdx, rot3.cs, rot3.si);
  const dy3 = hexRotateRow(dSTdy, rot3.cs, rot3.si);

  return {
    w1,
    w2,
    w3,
    rot1,
    rot2,
    rot3,
    st1,
    st2,
    st3,
    dx1,
    dy1,
    dx2,
    dy2,
    dx3,
    dy3,
  };
}

function computeColorHexWeights(
  c1: Node<'vec4'>,
  c2: Node<'vec4'>,
  c3: Node<'vec4'>,
  baryPow: Node<'vec3'>,
  falloffContrast: number,
  contrast: number,
): Node<'vec3'> {
  const rec709 = vec3(0.2126, 0.7152, 0.0722);
  const dW0 = vec3(
    dot(c1.rgb, rec709),
    dot(c2.rgb, rec709),
    dot(c3.rgb, rec709),
  );
  const dW = mix(vec3(1.0), dW0, float(falloffContrast));
  const rawW = dW.mul(baryPow);
  const normW = rawW.div(
    max(rawW.x.add(rawW.y).add(rawW.z), float(1e-5)),
  ) as unknown as Node<'vec3'>;
  return hexGain3(normW, contrast);
}

function computeHexNormalFromSamples(
  n1Sample01: Node<'vec3'>,
  n2Sample01: Node<'vec3'>,
  n3Sample01: Node<'vec3'>,
  lat: ReturnType<typeof buildHexLattice>,
  baryPow: Node<'vec3'>,
  falloffContrast: number,
  normalContrast: number,
): Node<'vec3'> {
  const d1Tile = tspaceNormalToDerivative(n1Sample01.mul(2.0).sub(1.0) as unknown as Node<'vec3'>);
  const d2Tile = tspaceNormalToDerivative(n2Sample01.mul(2.0).sub(1.0) as unknown as Node<'vec3'>);
  const d3Tile = tspaceNormalToDerivative(n3Sample01.mul(2.0).sub(1.0) as unknown as Node<'vec3'>);

  const d1 = hexRotateInverse(d1Tile, lat.rot1.cs, lat.rot1.si);
  const d2 = hexRotateInverse(d2Tile, lat.rot2.cs, lat.rot2.si);
  const d3 = hexRotateInverse(d3Tile, lat.rot3.cs, lat.rot3.si);

  const slopeSq = vec3(dot(d1, d1), dot(d2, d2), dot(d3, d3));
  const dWn = mix(
    vec3(1.0),
    sqrt(slopeSq.div(slopeSq.add(1.0))),
    float(falloffContrast),
  );
  const rawWn = dWn.mul(baryPow);
  const normWn = rawWn.div(
    max(rawWn.x.add(rawWn.y).add(rawWn.z), float(1e-5)),
  ) as unknown as Node<'vec3'>;
  const Wn = hexGain3(normWn, normalContrast);

  const deriv = d1.mul(Wn.x).add(d2.mul(Wn.y)).add(d3.mul(Wn.z));
  const nTs = normalize(vec3(deriv.x.negate(), deriv.y.negate(), float(1.0)));
  return nTs.mul(0.5).add(0.5) as unknown as Node<'vec3'>;
}

function parseHexOptions(
  contrastOrOptions: number | HexTilingSampleOptions | undefined,
  defaultContrast: number,
): Required<Omit<HexTilingSampleOptions, 'isWebGPU'>> & {
  isWebGPU: boolean | undefined;
} {
  if (typeof contrastOrOptions === 'number') {
    return {
      contrast: contrastOrOptions,
      falloffContrast: 0.6,
      falloffExponent: 7.0,
      isWebGPU: undefined,
    };
  }
  return {
    contrast: contrastOrOptions?.contrast ?? defaultContrast,
    falloffContrast: contrastOrOptions?.falloffContrast ?? 0.6,
    falloffExponent: contrastOrOptions?.falloffExponent ?? 7.0,
    isWebGPU: contrastOrOptions?.isWebGPU,
  };
}

function resolveBuilderIsWebGPU(builder: NodeBuilder): boolean {
  return (
    (
      builder as unknown as {
        renderer?: { backend?: { isWebGPUBackend?: boolean } };
      }
    )?.renderer?.backend?.isWebGPUBackend === true
  );
}

const HexTiledPbrTripletStruct = struct(
  {
    albedo: 'vec4',
    normal01: 'vec3',
    orm: 'vec4',
  },
  'HexTiledPbrTriplet',
);

/**
 * Fused single-lattice Mikkelsen (2022) PBR triplet sampler (`0` extra samplers, 1x `buildHexLattice`):
 * - Evaluates simplex lattice, rotations, offsets, and `dFdx/dFdy` ONCE per fragment.
 * - Albedo & ORM share coherent Rec.709 luminance + `Gain3` weights (eliminating seam halos).
 * - Normals blend exact height partial derivatives (`tspaceNormalToDerivative`) with `normalContrast = 0.5`.
 */
export function sampleHexTiledPbrTriplet(
  maps: HexTiledPbrTripletMaps,
  baseUvNode?: Node<'vec2'> | null,
  options?: HexTiledPbrTripletOptions,
): HexTiledPbrTripletResult {
  if (!maps.albedoMap && !maps.normalMap && !maps.ormMap) {
    return { albedoNode: null, normal01Node: null, ormNode: null };
  }

  const safeScale =
    Number.isFinite(options?.scale) && options!.scale! > 0 ? options!.scale! : 1.0;
  const safeRot = Number.isFinite(options?.rotStrength) ? options!.rotStrength! : 1.0;
  const contrast = options?.contrast ?? 0.7;
  const normalContrast = options?.normalContrast ?? 0.5;
  const beta = options?.falloffContrast ?? 0.6;
  const gamma = options?.falloffExponent ?? 7.0;

  const evalTripletOnce = (
    Fn((builder: NodeBuilder) => {
      const rawUv = baseUvNode ?? (uv() as unknown as Node<'vec2'>);
      const st = (
        safeScale === 1.0 ? vec2(rawUv) : vec2(rawUv).mul(float(safeScale))
      ) as unknown as Node<'vec2'>;

      const builderIsWebGPU = resolveBuilderIsWebGPU(builder);
      const allowHex =
        options?.isDesktopWebGPU !== undefined
          ? options.isDesktopWebGPU
          : isDesktopWebGpuHexAllowed(
              options?.isWebGPU !== undefined ? options.isWebGPU : builderIsWebGPU,
              options?.quality ?? 'competitive-120hz',
            );

      if (!allowHex) {
        return (HexTiledPbrTripletStruct as unknown as (fields: {
          albedo: Node<'vec4'>;
          normal01: Node<'vec3'>;
          orm: Node<'vec4'>;
        }) => Node)({
          albedo: (maps.albedoMap ? texture(maps.albedoMap, st) : vec4(1.0)) as unknown as Node<'vec4'>,
          normal01: (maps.normalMap ? texture(maps.normalMap, st).xyz : vec3(0.5, 0.5, 1.0)) as unknown as Node<'vec3'>,
          orm: (maps.ormMap ? texture(maps.ormMap, st) : vec4(1.0)) as unknown as Node<'vec4'>,
        });
      }

      const lat = buildHexLattice(st, safeRot);
      const colorMipScale = getContextTaaFloat(builder, 'taaMipScale');
      const dataMipScale = getContextTaaFloat(builder, 'taaDataMipScale') ?? colorMipScale;
      const scaleGrad = (
        dx: Node<'vec2'>,
        dy: Node<'vec2'>,
        scale: Node<'float'> | undefined,
      ): readonly [Node<'vec2'>, Node<'vec2'>] =>
        scale
          ? ([dx.mul(scale) as unknown as Node<'vec2'>, dy.mul(scale) as unknown as Node<'vec2'>] as const)
          : ([dx, dy] as const);
      const [cdx1, cdy1] = scaleGrad(lat.dx1, lat.dy1, colorMipScale);
      const [cdx2, cdy2] = scaleGrad(lat.dx2, lat.dy2, colorMipScale);
      const [cdx3, cdy3] = scaleGrad(lat.dx3, lat.dy3, colorMipScale);
      const [ddx1, ddy1] = scaleGrad(lat.dx1, lat.dy1, dataMipScale);
      const [ddx2, ddy2] = scaleGrad(lat.dx2, lat.dy2, dataMipScale);
      const [ddx3, ddy3] = scaleGrad(lat.dx3, lat.dy3, dataMipScale);

      const baryPow = pow(
        max(vec3(lat.w1, lat.w2, lat.w3), float(1e-5)),
        vec3(gamma),
      ).toConst();

      let albedoVal = vec4(1.0) as unknown as Node<'vec4'>;
      let coherentW: Node<'vec3'> | null = null;
      if (maps.albedoMap) {
        const c1 = texture(maps.albedoMap, lat.st1).grad(cdx1, cdy1).toConst();
        const c2 = texture(maps.albedoMap, lat.st2).grad(cdx2, cdy2).toConst();
        const c3 = texture(maps.albedoMap, lat.st3).grad(cdx3, cdy3).toConst();
        coherentW = computeColorHexWeights(
          c1 as unknown as Node<'vec4'>,
          c2 as unknown as Node<'vec4'>,
          c3 as unknown as Node<'vec4'>,
          baryPow as unknown as Node<'vec3'>,
          beta,
          contrast,
        ).toConst() as unknown as Node<'vec3'>;
        albedoVal = c1
          .mul(coherentW.x)
          .add(c2.mul(coherentW.y))
          .add(c3.mul(coherentW.z)) as unknown as Node<'vec4'>;
      }

      let ormVal = vec4(1.0) as unknown as Node<'vec4'>;
      if (maps.ormMap) {
        const o1 = texture(maps.ormMap, lat.st1).grad(ddx1, ddy1);
        const o2 = texture(maps.ormMap, lat.st2).grad(ddx2, ddy2);
        const o3 = texture(maps.ormMap, lat.st3).grad(ddx3, ddy3);
        const wOrm =
          coherentW ??
          hexGain3(
            baryPow.div(
              max(baryPow.x.add(baryPow.y).add(baryPow.z), float(1e-5)),
            ) as unknown as Node<'vec3'>,
            contrast,
          );
        ormVal = o1.mul(wOrm.x).add(o2.mul(wOrm.y)).add(o3.mul(wOrm.z)) as unknown as Node<'vec4'>;
      }

      let normal01Val = vec3(0.5, 0.5, 1.0) as unknown as Node<'vec3'>;
      if (maps.normalMap) {
        const n1 = texture(maps.normalMap, lat.st1).grad(ddx1, ddy1).xyz as unknown as Node<'vec3'>;
        const n2 = texture(maps.normalMap, lat.st2).grad(ddx2, ddy2).xyz as unknown as Node<'vec3'>;
        const n3 = texture(maps.normalMap, lat.st3).grad(ddx3, ddy3).xyz as unknown as Node<'vec3'>;
        normal01Val = computeHexNormalFromSamples(
          n1,
          n2,
          n3,
          lat,
          baryPow as unknown as Node<'vec3'>,
          beta,
          normalContrast,
        );
      }

      return (HexTiledPbrTripletStruct as unknown as (fields: {
        albedo: Node<'vec4'>;
        normal01: Node<'vec3'>;
        orm: Node<'vec4'>;
      }) => Node)({
        albedo: albedoVal,
        normal01: normal01Val,
        orm: ormVal,
      });
    }) as unknown as {
      once: () => () => Node & { toVar: (name?: string) => Node };
    }
  )
    .once()()
    .toVar('hexTiledPbrTriplet');

  return {
    albedoNode: maps.albedoMap
      ? (evalTripletOnce.get('albedo') as unknown as Node<'vec4'>)
      : null,
    normal01Node: maps.normalMap
      ? (evalTripletOnce.get('normal01') as unknown as Node<'vec3'>)
      : null,
    ormNode: maps.ormMap
      ? (evalTripletOnce.get('orm') as unknown as Node<'vec4'>)
      : null,
  };
}

/**
 * Mikkelsen *Practical Real-Time Hex-Tiling* (JCGT 2022, Listing 4 & 8).
 *
 * Simplex-hex 3-tap lattice blend using explicit `.grad(dSTdx, dSTdy)` per rotated tile
 * (**0 new texture samplers**, mip-seam-free). Automatically falls back to standard 1-tap
 * `texture(tex, st)` when not running on Desktop WebGPU (`builder.renderer.backend.isWebGPUBackend !== true`
 * or `options.isWebGPU === false`). Never stack on `static-architecture.ts` triplanar!
 */
export function sampleHexTiledTexture(
  tex: THREE.Texture,
  baseUvNode?: Node<'vec2'> | null,
  scale = 1.0,
  rotStrength = 1.0,
  contrastOrOptions: number | HexTilingSampleOptions = 0.65,
): Node<'vec4'> {
  const opts = parseHexOptions(contrastOrOptions, 0.65);
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1.0;
  const safeRot = Number.isFinite(rotStrength) ? rotStrength : 1.0;

  return Fn((builder: NodeBuilder) => {
    const rawUv = baseUvNode ?? (uv() as unknown as Node<'vec2'>);
    const st = (
      safeScale === 1.0 ? vec2(rawUv) : vec2(rawUv).mul(float(safeScale))
    ) as unknown as Node<'vec2'>;

    const builderIsWebGPU = resolveBuilderIsWebGPU(builder);
    const allowHex = opts.isWebGPU !== undefined ? opts.isWebGPU : builderIsWebGPU;
    if (!allowHex) {
      return texture(tex, st);
    }

    const lat = buildHexLattice(st, safeRot);
    const isDataTex = tex.colorSpace === THREE.NoColorSpace;
    const texMipScale = isDataTex
      ? getContextTaaFloat(builder, 'taaDataMipScale') ??
        getContextTaaFloat(builder, 'taaMipScale')
      : getContextTaaFloat(builder, 'taaMipScale');
    const baryPow = pow(
      max(vec3(lat.w1, lat.w2, lat.w3), float(1e-5)),
      vec3(opts.falloffExponent),
    ).toConst();
    const dx1 = texMipScale ? (lat.dx1.mul(texMipScale) as unknown as Node<'vec2'>) : lat.dx1;
    const dy1 = texMipScale ? (lat.dy1.mul(texMipScale) as unknown as Node<'vec2'>) : lat.dy1;
    const dx2 = texMipScale ? (lat.dx2.mul(texMipScale) as unknown as Node<'vec2'>) : lat.dx2;
    const dy2 = texMipScale ? (lat.dy2.mul(texMipScale) as unknown as Node<'vec2'>) : lat.dy2;
    const dx3 = texMipScale ? (lat.dx3.mul(texMipScale) as unknown as Node<'vec2'>) : lat.dx3;
    const dy3 = texMipScale ? (lat.dy3.mul(texMipScale) as unknown as Node<'vec2'>) : lat.dy3;
    const c1 = texture(tex, lat.st1).grad(dx1, dy1);
    const c2 = texture(tex, lat.st2).grad(dx2, dy2);
    const c3 = texture(tex, lat.st3).grad(dx3, dy3);

    const W = computeColorHexWeights(
      c1 as unknown as Node<'vec4'>,
      c2 as unknown as Node<'vec4'>,
      c3 as unknown as Node<'vec4'>,
      baryPow as unknown as Node<'vec3'>,
      opts.falloffContrast,
      opts.contrast,
    );

    return c1.mul(W.x).add(c2.mul(W.y)).add(c3.mul(W.z));
  })() as unknown as Node<'vec4'>;
}

/**
 * Tangent-space normal variant of Mikkelsen *Practical Real-Time Hex-Tiling* (JCGT 2022, Listing 3, 8 & 9).
 *
 * Converts sampled tangent normals into height partial derivatives (`tspaceNormalToDerivative`),
 * rotates derivatives back into mesh tangent space (`hexRotateInverse`), blends linearly (`contrast = 0.5`
 * by default per Mikkelsen §4), and reconstructs an encoded `[0, 1]` tangent normal `vec3`.
 * Falls back to standard `texture(tex, st).xyz` when not Desktop WebGPU.
 */
export function sampleHexTiledNormalTexture(
  tex: THREE.Texture,
  baseUvNode?: Node<'vec2'> | null,
  scale = 1.0,
  rotStrength = 1.0,
  contrastOrOptions: number | HexTilingSampleOptions = 0.5,
): Node<'vec3'> {
  const opts = parseHexOptions(contrastOrOptions, 0.5);
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1.0;
  const safeRot = Number.isFinite(rotStrength) ? rotStrength : 1.0;

  return Fn((builder: NodeBuilder) => {
    const rawUv = baseUvNode ?? (uv() as unknown as Node<'vec2'>);
    const st = (
      safeScale === 1.0 ? vec2(rawUv) : vec2(rawUv).mul(float(safeScale))
    ) as unknown as Node<'vec2'>;

    const builderIsWebGPU = resolveBuilderIsWebGPU(builder);
    const allowHex = opts.isWebGPU !== undefined ? opts.isWebGPU : builderIsWebGPU;
    if (!allowHex) {
      return texture(tex, st).xyz;
    }

    const lat = buildHexLattice(st, safeRot);
    const dataMipScale =
      getContextTaaFloat(builder, 'taaDataMipScale') ??
      getContextTaaFloat(builder, 'taaMipScale');
    const baryPow = pow(
      max(vec3(lat.w1, lat.w2, lat.w3), float(1e-5)),
      vec3(opts.falloffExponent),
    ).toConst();
    const dx1 = dataMipScale ? (lat.dx1.mul(dataMipScale) as unknown as Node<'vec2'>) : lat.dx1;
    const dy1 = dataMipScale ? (lat.dy1.mul(dataMipScale) as unknown as Node<'vec2'>) : lat.dy1;
    const dx2 = dataMipScale ? (lat.dx2.mul(dataMipScale) as unknown as Node<'vec2'>) : lat.dx2;
    const dy2 = dataMipScale ? (lat.dy2.mul(dataMipScale) as unknown as Node<'vec2'>) : lat.dy2;
    const dx3 = dataMipScale ? (lat.dx3.mul(dataMipScale) as unknown as Node<'vec2'>) : lat.dx3;
    const dy3 = dataMipScale ? (lat.dy3.mul(dataMipScale) as unknown as Node<'vec2'>) : lat.dy3;
    const n1 = texture(tex, lat.st1).grad(dx1, dy1).xyz as unknown as Node<'vec3'>;
    const n2 = texture(tex, lat.st2).grad(dx2, dy2).xyz as unknown as Node<'vec3'>;
    const n3 = texture(tex, lat.st3).grad(dx3, dy3).xyz as unknown as Node<'vec3'>;

    return computeHexNormalFromSamples(
      n1,
      n2,
      n3,
      lat,
      baryPow as unknown as Node<'vec3'>,
      opts.falloffContrast,
      opts.contrast,
    );
  })() as unknown as Node<'vec3'>;
}

/**
 * Bit-exact integer 3D lattice hash via Three.js r188 PCG `hash(uint)` (0 samplers).
 */
const hash3i = Fn(([p]: [Node<'vec3'>]) => {
  const ix = uint(int(p.x));
  const iy = uint(int(p.y));
  const iz = uint(int(p.z));
  return hash(
    ix
      .mul(uint(1664525))
      .bitXor(iy.mul(uint(1013904223)))
      .bitXor(iz.mul(uint(374761393))),
  );
});

function computeValueNoise3DCoeffs(p: Node<'vec3'>) {
  const i = floor(p).toConst();
  const f = fract(p).toConst();
  const u = f
    .mul(f)
    .mul(f)
    .mul(f.mul(f.mul(6.0).sub(15.0)).add(10.0))
    .toConst();

  const a = hash3i(i);
  const b = hash3i(i.add(vec3(1, 0, 0)));
  const c = hash3i(i.add(vec3(0, 1, 0)));
  const d = hash3i(i.add(vec3(1, 1, 0)));
  const e = hash3i(i.add(vec3(0, 0, 1)));
  const f1 = hash3i(i.add(vec3(1, 0, 1)));
  const g = hash3i(i.add(vec3(0, 1, 1)));
  const h = hash3i(i.add(vec3(1, 1, 1)));

  const k0 = a;
  const k1 = b.sub(a);
  const k2 = c.sub(a);
  const k3 = e.sub(a);
  const k4 = a.sub(b).sub(c).add(d);
  const k5 = a.sub(c).sub(e).add(g);
  const k6 = a.sub(b).sub(e).add(f1);
  const k7 = a.negate().add(b).add(c).sub(d).add(e).sub(f1).sub(g).add(h);

  const val = k0
    .add(k1.mul(u.x))
    .add(k2.mul(u.y))
    .add(k3.mul(u.z))
    .add(k4.mul(u.x).mul(u.y))
    .add(k5.mul(u.y).mul(u.z))
    .add(k6.mul(u.z).mul(u.x))
    .add(k7.mul(u.x).mul(u.y).mul(u.z));

  return { f, u, k1, k2, k3, k4, k5, k6, k7, val };
}

/**
 * Pure-ALU 3D quintic Hermite value noise returning scalar `[0, 1]` (0 samplers).
 */
export const valueNoise3D = Fn(([p]: [Node<'vec3'>]) => {
  return computeValueNoise3DCoeffs(p).val;
});

/**
 * Pure-ALU 3D quintic Hermite value noise returning `vec4(value, dH/dx, dH/dy, dH/dz)`
 * with exact analytical quintic derivatives (`u'(t) = 30 t^2 (t - 1)^2`), **0 samplers**.
 */
export const valueNoise3DGrad = Fn(([p]: [Node<'vec3'>]) => {
  const { f, u, k1, k2, k3, k4, k5, k6, k7, val } = computeValueNoise3DCoeffs(p);
  const du = f.mul(f).mul(f.sub(1.0)).mul(f.sub(1.0)).mul(30.0).toConst();
  const grad = du.mul(
    vec3(
      k1.add(k4.mul(u.y)).add(k6.mul(u.z)).add(k7.mul(u.y).mul(u.z)),
      k2.add(k5.mul(u.z)).add(k4.mul(u.x)).add(k7.mul(u.z).mul(u.x)),
      k3.add(k6.mul(u.x)).add(k5.mul(u.y)).add(k7.mul(u.x).mul(u.y)),
    ),
  );
  return vec4(val, grad);
});

/**
 * Mikkelsen (2020) Listing 8 & §4.6 pure-ALU micro-detail normal perturbation in Surface Gradient space.
 * Uses analytical 3D quintic noise gradients (`valueNoise3DGrad`) + Nyquist distance fade
 * (`1 - smoothstep(0.25, 0.85, length(fwidth(p)))`), **0 samplers**.
 */
export function applyMicroDetailSurfaceGradient(
  baseNormalView?: Node<'vec3'> | null,
  freq = 14.0,
  strength = 0.16,
): Node<'vec3'> {
  const safeFreq = Number.isFinite(freq) && freq > 0 ? freq : 14.0;
  const safeStrength = Number.isFinite(strength) ? Math.max(0, strength) : 0.16;

  return Fn((builder: NodeBuilder) => {
    const nV = normalize(
      (baseNormalView ?? normalView) as unknown as Node<'vec3'>,
    );
    if (safeStrength <= 0) {
      return nV;
    }
    const rawScaleInv = getContextTaaFloat(builder, 'taaRenderScaleInv');
    const p = positionWorld.mul(float(safeFreq));
    const footprint = rawScaleInv
      ? length(fwidth(p)).mul(rawScaleInv)
      : length(fwidth(p));
    const fade = rawScaleInv
      ? float(1.0).sub(smoothstep(float(0.18), float(0.45), footprint))
      : float(1.0).sub(smoothstep(float(0.25), float(0.85), footprint));
    const volGradW = valueNoise3DGrad(p).yzw.mul(float(safeStrength)).mul(fade);
    const volGradV = cameraViewMatrix.mul(vec4(volGradW, float(0.0))).xyz;
    // SurfgradFromVolumeGradient (Mikkelsen 2020 Listing 8): grad - dot(n, grad) * n
    const surfGrad = volGradV.sub(nV.mul(dot(nV, volGradV)));
    return normalize(nV.sub(surfGrad));
  })() as unknown as Node<'vec3'>;
}

/**
 * Pure-ALU low-frequency (`0.12 m^-1`) 3D world-space macro breakup (`±6%` albedo, `±0.07` roughness,
 * **0 samplers**) for WebGL 2 & Mobile tiers when 3-tap hex-tiling is bypassed.
 */
export function applyWorldMacroBreakup(
  mat: MeshStandardNodeMaterial,
  strength = 1.0,
): MeshStandardNodeMaterial {
  if (mat.userData?.worldMacroBreakupApplied === true) {
    return mat;
  }
  const safeStrength = Number.isFinite(strength)
    ? Math.max(0, Math.min(2.0, strength))
    : 1.0;
  if (safeStrength <= 0) {
    return mat;
  }

  const macroNoise = valueNoise3D(positionWorld.mul(float(0.12))).toConst();
  const centered = macroNoise.mul(2.0).sub(1.0).toConst();
  const albedoFactor = float(1.0).add(centered.mul(float(0.06 * safeStrength)));
  const roughDelta = centered.mul(float(0.07 * safeStrength));

  const baseCol4 = vec4((mat.colorNode ?? materialColor) as unknown as Node<'vec4'>);
  mat.colorNode = vec4(
    baseCol4.rgb.mul(albedoFactor),
    baseCol4.a,
  ) as unknown as typeof mat.colorNode;

  const baseRough = (
    mat.roughnessNode
      ? float(mat.roughnessNode as unknown as Node<'float'>)
      : materialRoughness
  ) as unknown as Node<'float'>;
  mat.roughnessNode = clamp(
    baseRough.add(roughDelta),
    float(0.045),
    float(1.0),
  ) as unknown as typeof mat.roughnessNode;

  mat.userData = { ...(mat.userData ?? {}), worldMacroBreakupApplied: true };
  mat.needsUpdate = true;
  return mat;
}

/**
 * Pure-ALU screen-space derivative curvature (`dFdx/dFdy` on `normalWorldGeometry` & `positionWorld`
 * with grazing + quad-jump silhouette guard):
 * - Convex edges (`k > 0`): adds subtle scuffed edge highlight (modulated by 3D noise).
 * - Concave crevices (`k < 0`): multiplies `1 - clamp(-k * cavityAoStrength, 0, 0.45)` into `mat.aoNode`,
 *   activating Three.js r188 Lagarde Specular Occlusion + Jimenez Multi-Bounce AO on WebGL 2 & Mobile!
 */
export function applyCurvatureWearAndCavity(
  mat: MeshStandardNodeMaterial,
  opts?: CurvatureWearAndCavityOptions,
): MeshStandardNodeMaterial {
  if (mat.userData?.curvatureWearCavityApplied === true) {
    return mat;
  }

  const wearStrength = Number.isFinite(opts?.wearStrength)
    ? Math.max(0, Math.min(1.0, opts!.wearStrength!))
    : 0.3;
  const cavityAoStrength = Number.isFinite(opts?.cavityAoStrength)
    ? Math.max(0, Math.min(1.0, opts!.cavityAoStrength!))
    : 0.35;
  const wearScale =
    Number.isFinite(opts?.wearScale) && opts!.wearScale! > 0 ? opts!.wearScale! : 8.0;
  const wearCol =
    opts?.wearColor !== undefined ? new THREE.Color(opts.wearColor) : null;

  const evalCurvature = (
    Fn((builder: NodeBuilder) => {
      const nb = builder as unknown as {
        geometry?: { hasAttribute?: (name: string) => boolean };
      };
      if (nb?.geometry?.hasAttribute?.('normal') === false) {
        return float(0.0);
      }

      const nWg = normalize(normalWorldGeometry);
      const pW = positionWorld;
      const dpdxW = dFdx(pW).toConst();
      const dpdyW = dFdy(pW).toConst();
      const dndxW = dFdx(nWg).toConst();
      const dndyW = dFdy(nWg).toConst();
      const len2x = max(dot(dpdxW, dpdxW), float(1e-6));
      const len2y = max(dot(dpdyW, dpdyW), float(1e-6));
      const rawKappa = dot(dndxW, dpdxW)
        .div(len2x)
        .add(dot(dndyW, dpdyW).div(len2y));

      // Silhouette depth-jump guard: fade on grazing view angles & discontinuous 2x2 quad jumps
      const ndv = clamp(
        abs(dot(normalize(normalViewGeometry), positionViewDirection)),
        float(0.0),
        float(1.0),
      );
      const grazingGuard = smoothstep(float(0.08), float(0.28), ndv);
      const stepX = length(dpdxW);
      const stepY = length(dpdyW);
      const stepMax = max(stepX, stepY);
      const stepMin = max(min(stepX, stepY), float(1e-4));
      const jumpGuard = float(1.0).sub(
        smoothstep(float(3.0), float(8.0), stepMax.div(stepMin)),
      );

      return clamp(rawKappa.mul(float(0.25)), float(-2.0), float(2.0))
        .mul(grazingGuard)
        .mul(jumpGuard);
    }) as unknown as {
      once: () => () => Node<'float'> & { toVar: (name?: string) => Node<'float'> };
    }
  )
    .once()()
    .toVar('surfaceCurvatureK');

  if (cavityAoStrength > 0) {
    const cavityAo = float(1.0).sub(
      clamp(
        evalCurvature.negate().mul(float(cavityAoStrength)),
        float(0.0),
        float(0.45),
      ),
    );
    const baseAo = (
      mat.aoNode
        ? float(mat.aoNode as unknown as Node<'float'>)
        : mat.aoMap
          ? materialAO
          : float(1.0)
    ) as unknown as Node<'float'>;
    mat.aoNode = baseAo.mul(cavityAo) as unknown as typeof mat.aoNode;
  }

  if (wearStrength > 0) {
    const wearNoise = valueNoise3D(positionWorld.mul(float(wearScale)));
    const wearMask = clamp(
      clamp(evalCurvature, float(0.0), float(1.0))
        .mul(mix(float(0.65), float(1.25), wearNoise))
        .mul(float(wearStrength)),
      float(0.0),
      float(0.75),
    ).toConst();

    const baseCol4 = vec4((mat.colorNode ?? materialColor) as unknown as Node<'vec4'>);
    const wornRgb = wearCol
      ? mix(baseCol4.rgb, vec3(wearCol.r, wearCol.g, wearCol.b), wearMask)
      : baseCol4.rgb
          .mul(float(1.0).add(wearMask.mul(0.35)))
          .add(vec3(0.08).mul(wearMask));
    mat.colorNode = vec4(wornRgb, baseCol4.a) as unknown as typeof mat.colorNode;
  }

  mat.userData = { ...(mat.userData ?? {}), curvatureWearCavityApplied: true };
  mat.needsUpdate = true;
  return mat;
}

/**
 * Shared step-3 micro-detail normal + curvature wear/cavity composition helper for
 * cohort & static-world PBR materials (`0` texture samplers).
 */
export function applySurfaceDetailLayersToMaterial(
  mat: MeshStandardNodeMaterial,
  opts: {
    readonly hasNormalMap: boolean;
    readonly enableMicroDetail: boolean;
    readonly microDetailScale?: number;
    readonly microDetailStrength?: number;
    readonly enableCurvature: boolean;
    readonly curvatureWearStrength?: number;
    readonly cavityAoStrength?: number;
  },
): MeshStandardNodeMaterial {
  if (opts.enableMicroDetail) {
    const baseNormalView = (
      mat.normalNode ?? (opts.hasNormalMap ? materialNormal : normalViewGeometry)
    ) as unknown as Node<'vec3'>;
    mat.normalNode = applyMicroDetailSurfaceGradient(
      baseNormalView,
      opts.microDetailScale ?? 14.0,
      opts.microDetailStrength ?? 0.16,
    ) as unknown as typeof mat.normalNode;
  }
  if (opts.enableCurvature) {
    applyCurvatureWearAndCavity(mat, {
      wearStrength: opts.curvatureWearStrength,
      cavityAoStrength: opts.cavityAoStrength,
    });
  }
  return mat;
}

/** Resolves effective `BRDF_EON` diffuse roughness in `[0, 1]` from explicit spec + preset defaults. */
export function resolveEffectiveDiffuseRoughness(
  explicitDiffuseRoughness: number | undefined,
  presetDiffuseRoughness: number | undefined,
): number {
  const raw = explicitDiffuseRoughness ?? presetDiffuseRoughness ?? 0;
  return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
}

/**
 * Drives `MeshPhysicalNodeMaterial.diffuseRoughnessNode` proportionally to pre-AA surface
 * roughness for `wet-asphalt` so glossy puddles (`r ~ 0.1`) approach smooth Lambert while dry
 * aggregate (`r ~ 0.85`) receives full Portsmouth (2025) `BRDF_EON` retro-reflection.
 */
export function applyWetDiffuseRoughnessNode(
  mat: MeshStandardNodeMaterial,
  effectiveDiffuseRoughness: number,
  preAaRoughnessNode?: Node | null,
): void {
  if (effectiveDiffuseRoughness <= 0) return;
  const phys = mat as unknown as MeshPhysicalNodeMaterial;
  if (!phys.isMeshPhysicalNodeMaterial) return;
  const roughSource = (
    preAaRoughnessNode
      ? float(preAaRoughnessNode as unknown as Node<'float'>)
      : materialRoughness
  ) as unknown as Node<'float'>;
  phys.diffuseRoughnessNode = clamp(
    roughSource.mul(float(effectiveDiffuseRoughness)),
    float(0.0),
    float(1.0),
  ) as unknown as typeof phys.diffuseRoughnessNode;
}

function buildDissolveNoiseAndKeepMask(fxNode: Node<'float'>, dissolveScale = 4.5) {
  const safeScale =
    Number.isFinite(dissolveScale) && dissolveScale > 0 ? dissolveScale : 4.5;
  const safeFx = clamp(float(fxNode), float(0.0), float(1.0)).toConst();
  const localPos = positionGeometry.toVarying('vAnimFxLocalPos');
  const noise = valueNoise3D(localPos.mul(float(safeScale))).toConst();
  const threshold = safeFx.mul(float(1.002)).sub(float(0.001));
  const keepMask = safeFx
    .lessThanEqual(float(0.001))
    .or(noise.greaterThanEqual(threshold)) as unknown as Node<'bool'>;
  return { safeFx, noise, keepMask };
}

/** Builds a 0-sampler 3D procedural dissolve keep-mask node (`true` = keep fragment). */
export function createDissolveKeepMaskNode(
  fxNode: Node<'float'>,
  dissolveScale = 4.5,
): Node<'bool'> {
  return buildDissolveNoiseAndKeepMask(fxNode, dissolveScale).keepMask;
}

/**
 * Wires `RenderAnimRecord.variation` (`0..255` integer seed) and `RenderAnimRecord.fx` (`0..1`)
 * onto a `MeshStandardNodeMaterial` using deterministic PCG `hash(uint)`:
 * - `variation` -> bit-exact cross-GPU albedo luminance/hue shift (`±10%`) & roughness jitter (`±0.08`)
 * - `fx` -> `'hit-flash'` (Fresnel rim HDR flash), `'dissolve'` (0-sampler 3D noise `maskNode` +
 *   `maskShadowNode` + hot burn rim), `'damage-scorch'` (soot + rough + embers), or `'emissive-pulse'`.
 *
 * Works seamlessly whether `mat.map` / `mat.ormMap` / `mat.emissiveMap` are set or not,
 * and preserves `visual-proof-debug.ts` `gbuffer-isolation` (`outputNode` override).
 */
export function applyAnimVariationAndFxToMaterial(
  mat: MeshStandardNodeMaterial,
  variationNode: Node<'float'>,
  fxNode: Node<'float'>,
  opts?: AnimVariationAndFxOptions,
): MeshStandardNodeMaterial {
  if (mat.userData?.animVariationFxApplied === true) {
    return mat;
  }

  const tintStrength = Number.isFinite(opts?.tintStrength)
    ? Math.max(0, Math.min(0.5, opts!.tintStrength!))
    : 0.1;
  const roughnessJitter = Number.isFinite(opts?.roughnessJitter)
    ? Math.max(0, Math.min(0.5, opts!.roughnessJitter!))
    : 0.08;
  const flashIntensity = Number.isFinite(opts?.flashIntensity)
    ? Math.max(0, opts!.flashIntensity!)
    : 3.5;
  const flashCol = new THREE.Color(opts?.flashColor ?? 0xffffff);
  const fxMode: AnimFxMode = opts?.fxMode ?? 'hit-flash';
  const dissolveScale =
    Number.isFinite(opts?.dissolveScale) && opts!.dissolveScale! > 0
      ? opts!.dissolveScale!
      : 4.5;

  const seedU = uint(round(clamp(float(variationNode), float(0.0), float(255.0)))).toConst();
  const isVarActive = step(float(0.5), float(seedU));

  const hLum = hash(seedU.mul(uint(747796405)).add(uint(11)))
    .mul(2.0)
    .sub(1.0);
  const hHue = hash(seedU.mul(uint(2891336453)).add(uint(37)))
    .mul(2.0)
    .sub(1.0);
  const hRough = hash(seedU.mul(uint(277803737)).add(uint(73)))
    .mul(2.0)
    .sub(1.0);

  const lumDelta = hLum.mul(float(tintStrength * 0.65)).mul(isVarActive);
  const hueDelta = hHue.mul(float(tintStrength * 0.35)).mul(isVarActive);
  const albedoTint = vec3(
    float(1.0).add(lumDelta).add(hueDelta),
    float(1.0).add(lumDelta),
    float(1.0).add(lumDelta).sub(hueDelta),
  );
  const roughDelta = hRough.mul(float(roughnessJitter)).mul(isVarActive);

  const safeFx = clamp(float(fxNode), float(0.0), float(1.0)).toConst();
  const baseColorNode = (mat.colorNode ?? materialColor) as unknown as Node<'vec4'>;
  const baseCol4 = vec4(baseColorNode);
  const baseRoughNode = (
    mat.roughnessNode
      ? float(mat.roughnessNode as unknown as Node<'float'>)
      : materialRoughness
  ) as unknown as Node<'float'>;
  const baseEmissiveNode = (
    mat.emissiveNode
      ? vec3(mat.emissiveNode as unknown as Node<'vec3'>)
      : materialEmissive
  ) as unknown as Node<'vec3'>;

  let nextColorRgb = baseCol4.rgb.mul(albedoTint) as unknown as Node<'vec3'>;
  let nextRough = clamp(
    baseRoughNode.add(roughDelta),
    float(0.045),
    float(1.0),
  ) as unknown as Node<'float'>;
  let nextEmissive = baseEmissiveNode;

  if (fxMode === 'hit-flash') {
    const ndv = clamp(dot(normalView, positionViewDirection), float(0.0), float(1.0));
    const rimBoost = float(0.65).add(
      pow(float(1.0).sub(ndv), float(2.0)).mul(0.35),
    );
    const flashVec = vec3(flashCol.r, flashCol.g, flashCol.b).mul(
      safeFx.mul(float(flashIntensity)).mul(rimBoost),
    );
    nextEmissive = baseEmissiveNode.add(flashVec) as unknown as Node<'vec3'>;
  } else if (fxMode === 'emissive-pulse') {
    const pulse = vec3(flashCol.r, flashCol.g, flashCol.b).mul(
      safeFx.mul(float(flashIntensity)),
    );
    nextEmissive = baseEmissiveNode
      .mul(float(1.0).add(safeFx))
      .add(pulse) as unknown as Node<'vec3'>;
  } else if (fxMode === 'damage-scorch') {
    const localPos = positionGeometry.toVarying('vAnimFxLocalPos');
    const scorchNoise = valueNoise3D(localPos.mul(float(dissolveScale))).toConst();
    const scorchMask = smoothstep(float(0.05), float(0.95), safeFx).toConst();
    const sootFactor = clamp(
      float(1.0).sub(
        scorchMask.mul(float(0.55)).mul(mix(float(0.75), float(1.15), scorchNoise)),
      ),
      float(0.25),
      float(1.0),
    );
    nextColorRgb = nextColorRgb.mul(sootFactor) as unknown as Node<'vec3'>;
    nextRough = clamp(
      mix(nextRough, float(0.95), scorchMask),
      float(0.045),
      float(1.0),
    ) as unknown as Node<'float'>;
    const veinMask = smoothstep(float(0.55), float(0.85), scorchNoise);
    const ember = smoothstep(float(0.4), float(1.0), safeFx).mul(veinMask);
    nextEmissive = baseEmissiveNode.add(
      vec3(flashCol.r, flashCol.g, flashCol.b).mul(ember.mul(float(flashIntensity))),
    ) as unknown as Node<'vec3'>;
  } else if (fxMode === 'dissolve') {
    const { noise, keepMask } = buildDissolveNoiseAndKeepMask(
      safeFx as unknown as Node<'float'>,
      dissolveScale,
    );
    mat.maskNode = keepMask as unknown as typeof mat.maskNode;
    mat.maskShadowNode = keepMask as unknown as typeof mat.maskShadowNode;

    const burnBand = float(1.0)
      .sub(smoothstep(safeFx, safeFx.add(float(0.12)), noise))
      .mul(step(float(0.005), safeFx));
    nextEmissive = baseEmissiveNode.add(
      vec3(flashCol.r, flashCol.g, flashCol.b).mul(burnBand.mul(float(flashIntensity))),
    ) as unknown as Node<'vec3'>;
  }

  mat.colorNode = vec4(nextColorRgb, baseCol4.a) as unknown as typeof mat.colorNode;
  mat.roughnessNode = nextRough as unknown as typeof mat.roughnessNode;
  mat.emissiveNode = nextEmissive as unknown as typeof mat.emissiveNode;

  mat.userData = { ...(mat.userData ?? {}), animVariationFxApplied: true };
  mat.needsUpdate = true;
  return mat;
}
