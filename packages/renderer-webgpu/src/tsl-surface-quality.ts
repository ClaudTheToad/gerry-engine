import * as THREE from 'three';
import type { MeshStandardNodeMaterial, Node, NodeBuilder } from 'three/webgpu';
import {
  Fn,
  abs,
  clamp,
  cos,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  fract,
  materialColor,
  materialEmissive,
  materialRoughness,
  max,
  min,
  mix,
  mod,
  normalWorld,
  normalize,
  pow,
  select,
  sin,
  sqrt,
  step,
  texture,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

export interface HexTilingSampleOptions {
  /** S-curve contrast ramp (`0.5` = linear, `> 0.5` sharpens transitions, default `0.65`). */
  readonly contrast?: number;
  /** Luminance/derivative falloff contrast (Mikkelsen `g_fallOffContrast`, default `0.6`). */
  readonly falloffContrast?: number;
  /** Simplex barycentric weight exponent (Mikkelsen `g_exp`, default `7.0`). */
  readonly falloffExponent?: number;
  /** Explicit Desktop WebGPU gate override; when omitted, inspects `builder.renderer.backend.isWebGPUBackend`. */
  readonly isWebGPU?: boolean;
}

export interface AnimVariationAndFxOptions {
  /** Maximum per-channel albedo luminance/hue shift fraction (default `0.10` = ±10%). */
  readonly tintStrength?: number;
  /** Maximum roughness jitter amplitude (default `0.08` = ±0.08). */
  readonly roughnessJitter?: number;
  /** Hit-flash emissive tint color (default `0xffffff`). */
  readonly flashColor?: number | string;
  /** HDR hit-flash intensity multiplier at `fx = 1` (default `3.5`). */
  readonly flashIntensity?: number;
}

/**
 * Kaplanyan/Vlachos screen-space geometric normal derivative Specular/Roughness Anti-Aliasing.
 *
 * Uses pure fragment ALU (`dFdx(normalWorld)`, `dFdy(normalWorld)`) with **0 texture samplers**,
 * safe across WebGPU, WebGL 2, and mobile tiers while suppressing sub-pixel specular aliasing.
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
    };
    if (nb?.geometry?.hasAttribute?.('normal') === false) {
      return baseR;
    }

    const dndu = dFdx(normalWorld);
    const dndv = dFdy(normalWorld);
    const geometricVariance = dot(dndu, dndu)
      .add(dot(dndv, dndv))
      .mul(float(safeVariance));
    const kernelRoughness2 = min(geometricVariance.mul(2.0), float(safeThreshold));
    const r2 = baseR.mul(baseR);
    return sqrt(clamp(r2.add(kernelRoughness2), float(0.0), float(1.0)));
  })() as unknown as Node<'float'>;
}

const HEX_SCALE_2_SQRT3 = 2.0 * Math.sqrt(3.0);
const HEX_INV_SQRT3 = 1.0 / Math.sqrt(3.0);
const HEX_TWO_OVER_SQRT3 = 2.0 / Math.sqrt(3.0);
const TWO_PI = Math.PI * 2.0;

function hexHash2(vertex: Node<'vec2'>): Node<'vec2'> {
  const r = vec2(
    vertex.x.mul(127.1).add(vertex.y.mul(311.7)),
    vertex.x.mul(269.5).add(vertex.y.mul(183.3)),
  );
  return fract(sin(r).mul(43758.5453)) as unknown as Node<'vec2'>;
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
    .add(hexHash2(v1)) as unknown as Node<'vec2'>;
  const st2 = hexRotateRow(st.sub(cen2) as unknown as Node<'vec2'>, rot2.cs, rot2.si)
    .add(cen2)
    .add(hexHash2(v2)) as unknown as Node<'vec2'>;
  const st3 = hexRotateRow(st.sub(cen3) as unknown as Node<'vec2'>, rot3.cs, rot3.si)
    .add(cen3)
    .add(hexHash2(v3)) as unknown as Node<'vec2'>;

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

function parseHexOptions(
  contrastOrOptions: number | HexTilingSampleOptions | undefined,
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
    contrast: contrastOrOptions?.contrast ?? 0.65,
    falloffContrast: contrastOrOptions?.falloffContrast ?? 0.6,
    falloffExponent: contrastOrOptions?.falloffExponent ?? 7.0,
    isWebGPU: contrastOrOptions?.isWebGPU,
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
  const opts = parseHexOptions(contrastOrOptions);
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1.0;
  const safeRot = Number.isFinite(rotStrength) ? rotStrength : 1.0;

  return Fn((builder: NodeBuilder) => {
    const rawUv = baseUvNode ?? (uv() as unknown as Node<'vec2'>);
    const st = (
      safeScale === 1.0 ? vec2(rawUv) : vec2(rawUv).mul(float(safeScale))
    ) as unknown as Node<'vec2'>;

    const builderIsWebGPU =
      (
        builder as unknown as {
          renderer?: { backend?: { isWebGPUBackend?: boolean } };
        }
      )?.renderer?.backend?.isWebGPUBackend === true;
    const allowHex = opts.isWebGPU !== undefined ? opts.isWebGPU : builderIsWebGPU;
    if (!allowHex) {
      return texture(tex, st);
    }

    const lat = buildHexLattice(st, safeRot);
    const c1 = texture(tex, lat.st1).grad(lat.dx1, lat.dy1);
    const c2 = texture(tex, lat.st2).grad(lat.dx2, lat.dy2);
    const c3 = texture(tex, lat.st3).grad(lat.dx3, lat.dy3);

    const lumWeights = vec3(0.299, 0.587, 0.114);
    const dW0 = vec3(
      dot(c1.rgb, lumWeights),
      dot(c2.rgb, lumWeights),
      dot(c3.rgb, lumWeights),
    );
    const dW = mix(vec3(1.0), dW0, float(opts.falloffContrast));
    const bary = max(vec3(lat.w1, lat.w2, lat.w3), float(1e-5));
    const rawW = dW.mul(pow(bary, vec3(opts.falloffExponent)));
    const normW = rawW.div(
      max(rawW.x.add(rawW.y).add(rawW.z), float(1e-5)),
    ) as unknown as Node<'vec3'>;
    const W = hexGain3(normW, opts.contrast);

    return c1.mul(W.x).add(c2.mul(W.y)).add(c3.mul(W.z));
  })() as unknown as Node<'vec4'>;
}

/**
 * Tangent-space normal variant of Mikkelsen *Practical Real-Time Hex-Tiling* (JCGT 2022, Listing 3 & 8).
 *
 * Rotates each hex tile's tangent-space normal XY back into the mesh tangent frame before blending,
 * returning an encoded `[0, 1]` tangent normal `vec3` compatible with `normalMap()`.
 * Falls back to standard `texture(tex, st).xyz` when not Desktop WebGPU.
 */
export function sampleHexTiledNormalTexture(
  tex: THREE.Texture,
  baseUvNode?: Node<'vec2'> | null,
  scale = 1.0,
  rotStrength = 1.0,
  contrastOrOptions: number | HexTilingSampleOptions = 0.65,
): Node<'vec3'> {
  const opts = parseHexOptions(contrastOrOptions);
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1.0;
  const safeRot = Number.isFinite(rotStrength) ? rotStrength : 1.0;

  return Fn((builder: NodeBuilder) => {
    const rawUv = baseUvNode ?? (uv() as unknown as Node<'vec2'>);
    const st = (
      safeScale === 1.0 ? vec2(rawUv) : vec2(rawUv).mul(float(safeScale))
    ) as unknown as Node<'vec2'>;

    const builderIsWebGPU =
      (
        builder as unknown as {
          renderer?: { backend?: { isWebGPUBackend?: boolean } };
        }
      )?.renderer?.backend?.isWebGPUBackend === true;
    const allowHex = opts.isWebGPU !== undefined ? opts.isWebGPU : builderIsWebGPU;
    if (!allowHex) {
      return texture(tex, st).xyz;
    }

    const lat = buildHexLattice(st, safeRot);
    const n1Raw = texture(tex, lat.st1).grad(lat.dx1, lat.dy1).xyz.mul(2.0).sub(1.0);
    const n2Raw = texture(tex, lat.st2).grad(lat.dx2, lat.dy2).xyz.mul(2.0).sub(1.0);
    const n3Raw = texture(tex, lat.st3).grad(lat.dx3, lat.dy3).xyz.mul(2.0).sub(1.0);

    const n1Xy = hexRotateInverse(n1Raw.xy as unknown as Node<'vec2'>, lat.rot1.cs, lat.rot1.si);
    const n2Xy = hexRotateInverse(n2Raw.xy as unknown as Node<'vec2'>, lat.rot2.cs, lat.rot2.si);
    const n3Xy = hexRotateInverse(n3Raw.xy as unknown as Node<'vec2'>, lat.rot3.cs, lat.rot3.si);

    const n1 = vec3(n1Xy, n1Raw.z);
    const n2 = vec3(n2Xy, n2Raw.z);
    const n3 = vec3(n3Xy, n3Raw.z);

    const slopeMag = vec3(
      dot(n1Xy, n1Xy),
      dot(n2Xy, n2Xy),
      dot(n3Xy, n3Xy),
    );
    const dW0 = sqrt(slopeMag.div(slopeMag.add(1.0)));
    const dW = mix(vec3(1.0), dW0, float(opts.falloffContrast));
    const bary = max(vec3(lat.w1, lat.w2, lat.w3), float(1e-5));
    const rawW = dW.mul(pow(bary, vec3(opts.falloffExponent)));
    const normW = rawW.div(
      max(rawW.x.add(rawW.y).add(rawW.z), float(1e-5)),
    ) as unknown as Node<'vec3'>;
    const W = hexGain3(normW, opts.contrast);

    const blended = normalize(n1.mul(W.x).add(n2.mul(W.y)).add(n3.mul(W.z)));
    return blended.mul(0.5).add(0.5);
  })() as unknown as Node<'vec3'>;
}

/**
 * Wires `RenderAnimRecord.variation` (`0..255` normalized) and `RenderAnimRecord.fx` (`0..1`)
 * onto a `MeshStandardNodeMaterial`:
 * - `variation` -> deterministic subtle albedo luminance/hue shift (`±10%`) & roughness jitter (`±0.08`)
 * - `fx` -> HDR emissive hit-flash pulse (`fx * flashColor * intensity`)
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

  const vSeed = clamp(float(variationNode), float(0.0), float(255.0));
  const vNorm = vSeed.div(float(255.0));
  const isVarActive = step(float(0.001), vNorm);

  const hLum = fract(sin(vNorm.mul(78.233)).mul(43758.5453))
    .mul(2.0)
    .sub(1.0);
  const hHue = fract(sin(vNorm.mul(19.913).add(1.37)).mul(24634.6345))
    .mul(2.0)
    .sub(1.0);
  const hRough = fract(sin(vNorm.mul(41.173).add(2.71)).mul(17493.2917))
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

  const baseColorNode = (mat.colorNode ?? materialColor) as unknown as Node<'vec4'>;
  const baseCol4 = vec4(baseColorNode);
  mat.colorNode = vec4(
    baseCol4.rgb.mul(albedoTint),
    baseCol4.a,
  ) as unknown as typeof mat.colorNode;

  const baseRoughNode = (
    mat.roughnessNode
      ? float(mat.roughnessNode as unknown as Node<'float'>)
      : materialRoughness
  ) as unknown as Node<'float'>;
  mat.roughnessNode = clamp(
    baseRoughNode.add(roughDelta),
    float(0.045),
    float(1.0),
  ) as unknown as typeof mat.roughnessNode;

  const safeFx = clamp(float(fxNode), float(0.0), float(1.0));
  const flashVec = vec3(flashCol.r, flashCol.g, flashCol.b).mul(
    safeFx.mul(float(flashIntensity)),
  );
  const baseEmissiveNode = (
    mat.emissiveNode
      ? vec3(mat.emissiveNode as unknown as Node<'vec3'>)
      : materialEmissive
  ) as unknown as Node<'vec3'>;
  mat.emissiveNode = baseEmissiveNode.add(flashVec) as unknown as typeof mat.emissiveNode;

  mat.userData = { ...(mat.userData ?? {}), animVariationFxApplied: true };
  mat.needsUpdate = true;
  return mat;
}
