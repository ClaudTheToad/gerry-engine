import * as THREE from 'three';
import type {
  MeshStandardNodeMaterial,
  Node,
  UniformNode,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  clamp,
  dot,
  float,
  materialLightMap,
  max,
  min,
  normalWorld,
  normalize,
  positionWorld,
  smoothstep,
  uint,
  uniform,
  uniformArray,
  vec3,
  vec4,
} from 'three/tsl';

/** Maximum concurrent SH9 light probes uploaded via pure UBO arrays (`0` texture samplers). */
export const SH9_MAX_PROBES = 8 as const;

/** Sloan (2008) / Ramamoorthi & Hanrahan (2001) SH9 irradiance polynomial constants. */
export const SH9_C1 = 0.429043 as const;
export const SH9_C2 = 0.511664 as const;
export const SH9_C3 = 0.743125 as const;
export const SH9_C4 = 0.886227 as const;
export const SH9_C5 = 0.247708 as const;

/** Orthonormal real spherical harmonic basis constants matching `THREE.SphericalHarmonics3`. */
export const SH9_Y00 = 0.28209479177387814 as const; // 1 / (2 * sqrt(pi))
export const SH9_Y1 = 0.4886025119029199 as const; // sqrt(3 / (4 * pi))
export const SH9_Y2_XY = 1.0925484305920792 as const; // 0.5 * sqrt(15 / pi)
export const SH9_Y2_ZZ = 0.31539156525252005 as const; // 0.25 * sqrt(5 / pi)
export const SH9_Y2_XXYY = 0.5462742152960396 as const; // 0.25 * sqrt(15 / pi)

const INV_SQRT_PI = 1.0 / Math.sqrt(Math.PI);

export type Sh9Vec3Like = readonly [number, number, number] | THREE.Vector3;

export type Sh9RgbTuple = readonly [number, number, number];

export type Sh9RgbLike =
  | readonly [number, number, number]
  | THREE.Vector3
  | THREE.Color
  | number
  | string;

/** 9 RGB SH band coefficients `[L00, L1-1, L10, L11, L2-2, L2-1, L20, L21, L22]`. */
export type Sh9Coeffs9Rgb = readonly [
  Sh9RgbTuple,
  Sh9RgbTuple,
  Sh9RgbTuple,
  Sh9RgbTuple,
  Sh9RgbTuple,
  Sh9RgbTuple,
  Sh9RgbTuple,
  Sh9RgbTuple,
  Sh9RgbTuple,
];

/** Sloan (2008) 7x `vec4` polynomial packing for one SH9 irradiance probe. */
export interface Sh9SloanCoefficients {
  readonly Ar: THREE.Vector4;
  readonly Ag: THREE.Vector4;
  readonly Ab: THREE.Vector4;
  readonly Br: THREE.Vector4;
  readonly Bg: THREE.Vector4;
  readonly Bb: THREE.Vector4;
  readonly C: THREE.Vector4;
}

export interface Sh9ProbeSpec {
  readonly id?: string;
  readonly center: Sh9Vec3Like;
  readonly radius: number;
  readonly sloan?: Sh9SloanCoefficients;
  readonly coeffs9Rgb?: readonly (readonly [number, number, number] | THREE.Vector3)[];
}

export interface FoundrySh9ProbeOptions {
  /** Sun world direction pointing toward the sun (normalized internally). */
  readonly sunDir?: Sh9Vec3Like;
  /** Peak directional sun bounce tint (linear RGB). */
  readonly sunRgb?: Sh9RgbLike;
  /** Upper sky hemisphere bounce irradiance (linear RGB). */
  readonly skyRgb?: Sh9RgbLike;
  /** Lower ground bounce irradiance (linear RGB). */
  readonly groundRgb?: Sh9RgbLike;
}

type UniformArrayVec4Node = ReturnType<typeof uniformArray<'vec4'>>;

const _colorScratch = new THREE.Color();

function finiteOr(v: number, fallback = 0): number {
  return Number.isFinite(v) ? v : fallback;
}

function toVec3Tuple(v: Sh9Vec3Like, fallback: [number, number, number] = [0, 0, 0]): [number, number, number] {
  if (Array.isArray(v)) {
    return [
      finiteOr(Number(v[0]), fallback[0]),
      finiteOr(Number(v[1]), fallback[1]),
      finiteOr(Number(v[2]), fallback[2]),
    ];
  }
  const vec = v as THREE.Vector3;
  return [
    finiteOr(vec.x, fallback[0]),
    finiteOr(vec.y, fallback[1]),
    finiteOr(vec.z, fallback[2]),
  ];
}

function toNormalizedDirTuple(
  v: Sh9Vec3Like,
  fallback: [number, number, number] = [0, 1, 0],
): [number, number, number] {
  const [x, y, z] = toVec3Tuple(v, fallback);
  const lenSq = x * x + y * y + z * z;
  if (!(lenSq > 1e-12)) {
    return fallback;
  }
  const invLen = 1.0 / Math.sqrt(lenSq);
  return [x * invLen, y * invLen, z * invLen];
}

function toLinearRgbTuple(c: Sh9RgbLike): [number, number, number] {
  if (Array.isArray(c)) {
    return [
      Math.max(0, finiteOr(Number(c[0]), 0)),
      Math.max(0, finiteOr(Number(c[1]), 0)),
      Math.max(0, finiteOr(Number(c[2]), 0)),
    ];
  }
  if (typeof c === 'number') {
    if (!Number.isFinite(c)) return [0, 0, 0];
    _colorScratch.setHex(Math.max(0, Math.min(0xffffff, Math.round(c))));
    return [_colorScratch.r, _colorScratch.g, _colorScratch.b];
  }
  if (typeof c === 'string') {
    _colorScratch.set(c);
    return [
      Math.max(0, finiteOr(_colorScratch.r, 0)),
      Math.max(0, finiteOr(_colorScratch.g, 0)),
      Math.max(0, finiteOr(_colorScratch.b, 0)),
    ];
  }
  if ((c as THREE.Color).isColor) {
    const col = c as THREE.Color;
    return [
      Math.max(0, finiteOr(col.r, 0)),
      Math.max(0, finiteOr(col.g, 0)),
      Math.max(0, finiteOr(col.b, 0)),
    ];
  }
  const vec = c as THREE.Vector3;
  return [
    Math.max(0, finiteOr(vec.x, 0)),
    Math.max(0, finiteOr(vec.y, 0)),
    Math.max(0, finiteOr(vec.z, 0)),
  ];
}

function normalizeSloanInput(
  sloan: Sh9SloanCoefficients | readonly THREE.Vector4[],
): Sh9SloanCoefficients {
  if (Array.isArray(sloan)) {
    return {
      Ar: sloan[0] ?? new THREE.Vector4(),
      Ag: sloan[1] ?? new THREE.Vector4(),
      Ab: sloan[2] ?? new THREE.Vector4(),
      Br: sloan[3] ?? new THREE.Vector4(),
      Bg: sloan[4] ?? new THREE.Vector4(),
      Bb: sloan[5] ?? new THREE.Vector4(),
      C: sloan[6] ?? new THREE.Vector4(),
    };
  }
  return sloan as Sh9SloanCoefficients;
}

function syncUniformArrayBuffer(node: UniformArrayVec4Node): void {
  const internal = node as unknown as {
    value: Float32Array | null;
    updateBuffer: () => void;
  };
  if (internal.value !== null) {
    internal.updateBuffer();
  }
}

/**
 * Projects a directional sun lobe plus an upper/lower hemisphere sky-ground distribution
 * into 9 RGB spherical harmonic coefficients (`THREE.SphericalHarmonics3` basis order).
 *
 * Sky and ground colors follow Three.js irradiance-normalized hemisphere units (where uniform
 * `sky = ground = [1, 1, 1]` yields unit diffuse irradiance `[1, 1, 1]`), matching `sunRgb`.
 */
export function projectDirectionalAndHemiToSh9(
  sunDir: Sh9Vec3Like,
  sunRgb: Sh9RgbLike,
  skyRgb: Sh9RgbLike,
  groundRgb: Sh9RgbLike,
): Sh9Coeffs9Rgb {
  const [dx, dy, dz] = toNormalizedDirTuple(sunDir);
  const sun = toLinearRgbTuple(sunRgb);
  const sky = toLinearRgbTuple(skyRgb);
  const ground = toLinearRgbTuple(groundRgb);

  const b0 = SH9_Y00;
  const b1 = SH9_Y1 * dy;
  const b2 = SH9_Y1 * dz;
  const b3 = SH9_Y1 * dx;
  const b4 = SH9_Y2_XY * dx * dy;
  const b5 = SH9_Y2_XY * dy * dz;
  const b6 = SH9_Y2_ZZ * (3.0 * dz * dz - 1.0);
  const b7 = SH9_Y2_XY * dx * dz;
  const b8 = SH9_Y2_XXYY * (dx * dx - dy * dy);

  const out: [number, number, number][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];

  for (let ch = 0; ch < 3; ch++) {
    const s = sun[ch]!;
    const skyC = sky[ch]!;
    const gndC = ground[ch]!;

    out[0]![ch] = (skyC + gndC) * INV_SQRT_PI + s * b0;
    out[1]![ch] = (skyC - gndC) * SH9_Y1 + s * b1;
    out[2]![ch] = s * b2;
    out[3]![ch] = s * b3;
    out[4]![ch] = s * b4;
    out[5]![ch] = s * b5;
    out[6]![ch] = s * b6;
    out[7]![ch] = s * b7;
    out[8]![ch] = s * b8;
  }

  return out as unknown as Sh9Coeffs9Rgb;
}

/**
 * Packs 9 RGB SH radiance coefficients into Sloan (2008) 7x `vec4` polynomial coefficients
 * (`Ar, Ag, Ab, Br, Bg, Bb, C`) ready for single-dot-product GPU evaluation.
 */
export function packSh9SloanMatrices(
  coeffs9Rgb: readonly (readonly [number, number, number] | THREE.Vector3)[],
): Sh9SloanCoefficients {
  const getCoeff = (idx: number, ch: 0 | 1 | 2): number => {
    const entry = coeffs9Rgb[idx];
    if (!entry) return 0;
    if (Array.isArray(entry)) {
      return finiteOr(Number(entry[ch]), 0);
    }
    const vec = entry as THREE.Vector3;
    return finiteOr(ch === 0 ? vec.x : ch === 1 ? vec.y : vec.z, 0);
  };

  const packChannel = (ch: 0 | 1 | 2): { A: THREE.Vector4; B: THREE.Vector4 } => {
    const l0 = getCoeff(0, ch);
    const l1 = getCoeff(1, ch);
    const l2 = getCoeff(2, ch);
    const l3 = getCoeff(3, ch);
    const l4 = getCoeff(4, ch);
    const l5 = getCoeff(5, ch);
    const l6 = getCoeff(6, ch);
    const l7 = getCoeff(7, ch);
    return {
      A: new THREE.Vector4(
        2.0 * SH9_C2 * l3,
        2.0 * SH9_C2 * l1,
        2.0 * SH9_C2 * l2,
        SH9_C4 * l0 - SH9_C5 * l6,
      ),
      B: new THREE.Vector4(
        2.0 * SH9_C1 * l4,
        2.0 * SH9_C1 * l5,
        SH9_C3 * l6,
        2.0 * SH9_C1 * l7,
      ),
    };
  };

  const r = packChannel(0);
  const g = packChannel(1);
  const b = packChannel(2);

  return {
    Ar: r.A,
    Ag: g.A,
    Ab: b.A,
    Br: r.B,
    Bg: g.B,
    Bb: b.B,
    C: new THREE.Vector4(
      SH9_C1 * getCoeff(8, 0),
      SH9_C1 * getCoeff(8, 1),
      SH9_C1 * getCoeff(8, 2),
      0,
    ),
  };
}

/**
 * Pure CPU reference evaluation of Sloan (2008) 7-`vec4` SH9 polynomial irradiance, clamped `>= 0`.
 * Matches `Sh9ProbeVolumeSet.sampleIrradianceNode` WGSL/GLSL math bit-for-bit.
 */
export function evaluateSh9IrradianceCpu(
  sloanVectors: Sh9SloanCoefficients | readonly THREE.Vector4[],
  worldNormal: Sh9Vec3Like,
): [number, number, number] {
  const s = normalizeSloanInput(sloanVectors);
  const [nx, ny, nz] = toNormalizedDirTuple(worldNormal);

  const x1r = s.Ar.x * nx + s.Ar.y * ny + s.Ar.z * nz + s.Ar.w;
  const x1g = s.Ag.x * nx + s.Ag.y * ny + s.Ag.z * nz + s.Ag.w;
  const x1b = s.Ab.x * nx + s.Ab.y * ny + s.Ab.z * nz + s.Ab.w;

  const bxy = nx * ny;
  const byz = ny * nz;
  const bzz = nz * nz;
  const bxz = nx * nz;

  const x2r = s.Br.x * bxy + s.Br.y * byz + s.Br.z * bzz + s.Br.w * bxz;
  const x2g = s.Bg.x * bxy + s.Bg.y * byz + s.Bg.z * bzz + s.Bg.w * bxz;
  const x2b = s.Bb.x * bxy + s.Bb.y * byz + s.Bb.z * bzz + s.Bb.w * bxz;

  const vC = nx * nx - ny * ny;
  const x3r = s.C.x * vC;
  const x3g = s.C.y * vC;
  const x3b = s.C.z * vC;

  return [
    Math.max(0, x1r + x2r + x3r),
    Math.max(0, x1g + x2g + x3g),
    Math.max(0, x1b + x2b + x3b),
  ];
}

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  const lo = Math.min(edge0, edge1);
  const hi = Math.max(lo + 1e-4, edge1);
  const t = Math.max(0, Math.min(1, (x - lo) / (hi - lo)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Generates procedural multi-zone bounce probes tailored to the Foundry arena layout:
 * - Central open yard bounce (`(0, 3, 0)`)
 * - Acoustic Occlusion Chamber cool steel interior (`(30, 2.6, -30)`)
 * - Chamber `+Z` doorway amber portal bounce (`(30, 2.2, -23.6)`)
 * - Inner & outer pillar ring bounce zones
 */
export function createFoundryDefaultSh9Probes(
  options?: FoundrySh9ProbeOptions,
): Sh9ProbeSpec[] {
  const sunDir = toNormalizedDirTuple(options?.sunDir ?? [0.46, 0.77, 0.44]);
  const sunRgb = toLinearRgbTuple(options?.sunRgb ?? [0.42, 0.34, 0.24]);
  const skyRgb = toLinearRgbTuple(options?.skyRgb ?? [0.16, 0.26, 0.38]);
  const groundRgb = toLinearRgbTuple(options?.groundRgb ?? [0.18, 0.14, 0.11]);

  const makeProbe = (
    id: string,
    center: readonly [number, number, number],
    radius: number,
    dir: readonly [number, number, number],
    dirBounce: readonly [number, number, number],
    hemiSky: readonly [number, number, number],
    hemiGround: readonly [number, number, number],
  ): Sh9ProbeSpec => {
    const coeffs9Rgb = projectDirectionalAndHemiToSh9(dir, dirBounce, hemiSky, hemiGround);
    return {
      id,
      center,
      radius,
      coeffs9Rgb,
      sloan: packSh9SloanMatrices(coeffs9Rgb),
    };
  };

  return [
    makeProbe(
      'foundry-center-yard',
      [0, 3.0, 0],
      34.0,
      sunDir,
      sunRgb,
      skyRgb,
      groundRgb,
    ),
    makeProbe(
      'foundry-chamber-interior',
      [30.0, 2.6, -30.0],
      11.5,
      [0.0, 0.35, 0.94],
      [0.14, 0.2, 0.28],
      [0.08, 0.11, 0.16],
      [0.06, 0.07, 0.09],
    ),
    makeProbe(
      'foundry-chamber-doorway',
      [30.0, 2.2, -23.6],
      12.0,
      [0.0, 0.4, 0.92],
      [0.36, 0.24, 0.12],
      [0.18, 0.2, 0.24],
      [0.24, 0.15, 0.08],
    ),
    makeProbe(
      'foundry-west-pillars',
      [-22.0, 3.0, 0.0],
      26.0,
      [sunDir[0], sunDir[1] * 0.8, sunDir[2]],
      [sunRgb[0] * 0.78, sunRgb[1] * 0.82, sunRgb[2] * 0.9],
      [skyRgb[0] * 1.05, skyRgb[1] * 1.08, skyRgb[2] * 1.12],
      [0.14, 0.15, 0.18],
    ),
    makeProbe(
      'foundry-south-forge',
      [0.0, 3.0, 26.0],
      28.0,
      [-0.35, 0.65, -0.67],
      [0.48, 0.3, 0.16],
      [skyRgb[0] * 0.95, skyRgb[1] * 0.95, skyRgb[2] * 1.0],
      [0.26, 0.16, 0.09],
    ),
  ];
}

/**
 * Pure-UBO Sloan (2008) SH9 Light Probe Volume Set (`<= 8` probes, `0` texture samplers).
 *
 * Designed for WebGPU & WebGL 2 parity where fragment sampler count is at `15/16`
 * (`MAX_TEXTURE_IMAGE_UNITS = 16`): all 8 probe bounds and 7x `vec4` polynomial matrices
 * live exclusively in `uniformArray<'vec4'>` UBO vectors.
 */
export class Sh9ProbeVolumeSet {
  public readonly probeBounds: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );
  public readonly probeAr: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );
  public readonly probeAg: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );
  public readonly probeAb: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );
  public readonly probeBr: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );
  public readonly probeBg: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );
  public readonly probeBb: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );
  public readonly probeC: THREE.Vector4[] = Array.from(
    { length: SH9_MAX_PROBES },
    () => new THREE.Vector4(0, 0, 0, 0),
  );

  /**
   * Interleaved `[bounds, Ar, Ag, Ab, Br, Bg, Bb, C]` x `SH9_MAX_PROBES` (`64` `vec4`s = `1024 B`)
   * sharing the exact `Vector4` instances above so all 8 probes occupy **1** UBO binding slot
   * (staying safely beneath WebGPU's `maxUniformBuffersPerShaderStage = 12` limit even alongside
   * Clustered Lighting + CSM + VAT).
   */
  public readonly probeUboData: THREE.Vector4[];
  public readonly probeUboUniform: UniformArrayVec4Node;

  public readonly uSh9ActiveCount: UniformNode<number>;
  public readonly uSh9Intensity: UniformNode<number>;
  /** Live `[0, 1]` attenuation applied when F2a SSILVB is active (`0` shader recompiles). */
  public readonly uSh9SsilvbBalance: UniformNode<number>;

  private activeProbeSpecs: Sh9ProbeSpec[] = [];

  constructor(initialProbes?: readonly Sh9ProbeSpec[], intensity = 1.0) {
    this.probeUboData = new Array<THREE.Vector4>(SH9_MAX_PROBES * 8);
    for (let i = 0; i < SH9_MAX_PROBES; i++) {
      const base = i * 8;
      this.probeUboData[base + 0] = this.probeBounds[i]!;
      this.probeUboData[base + 1] = this.probeAr[i]!;
      this.probeUboData[base + 2] = this.probeAg[i]!;
      this.probeUboData[base + 3] = this.probeAb[i]!;
      this.probeUboData[base + 4] = this.probeBr[i]!;
      this.probeUboData[base + 5] = this.probeBg[i]!;
      this.probeUboData[base + 6] = this.probeBb[i]!;
      this.probeUboData[base + 7] = this.probeC[i]!;
    }
    this.probeUboUniform = uniformArray<'vec4'>(this.probeUboData, 'vec4');

    this.uSh9ActiveCount = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uSh9Intensity = uniform(1.0) as unknown as UniformNode<number>;
    this.uSh9SsilvbBalance = uniform(1.0) as unknown as UniformNode<number>;

    this.setIntensity(intensity);
    if (initialProbes && initialProbes.length > 0) {
      this.setProbes(initialProbes);
    }
  }

  public get activeCount(): number {
    return (this.uSh9ActiveCount as unknown as { value: number }).value;
  }

  public get intensity(): number {
    return (this.uSh9Intensity as unknown as { value: number }).value;
  }

  public get ssilvbBalance(): number {
    return (this.uSh9SsilvbBalance as unknown as { value: number }).value;
  }

  public get effectiveIntensity(): number {
    return Math.max(0, this.intensity) * Math.max(0, Math.min(1, this.ssilvbBalance));
  }

  public get probes(): readonly Sh9ProbeSpec[] {
    return this.activeProbeSpecs;
  }

  /**
   * Uploads up to `SH9_MAX_PROBES = 8` zone probes into the pre-allocated UBO `Vector4[]`
   * arrays without heap churn. Returns the active probe count clamped to `[0, 8]`.
   */
  public setProbes(probes: readonly Sh9ProbeSpec[]): number {
    const count = Math.min(SH9_MAX_PROBES, probes.length);
    const accepted: Sh9ProbeSpec[] = [];

    for (let i = 0; i < count; i++) {
      const p = probes[i]!;
      const center = toVec3Tuple(p.center);
      const radius = Math.max(1e-3, finiteOr(p.radius, 1.0));
      const invRadiusSq = 1.0 / (radius * radius);

      const sloan = p.sloan
        ? p.sloan
        : p.coeffs9Rgb
          ? packSh9SloanMatrices(p.coeffs9Rgb)
          : packSh9SloanMatrices([]);

      this.probeBounds[i]!.set(center[0], center[1], center[2], invRadiusSq);
      this.probeAr[i]!.copy(sloan.Ar);
      this.probeAg[i]!.copy(sloan.Ag);
      this.probeAb[i]!.copy(sloan.Ab);
      this.probeBr[i]!.copy(sloan.Br);
      this.probeBg[i]!.copy(sloan.Bg);
      this.probeBb[i]!.copy(sloan.Bb);
      this.probeC[i]!.copy(sloan.C);

      accepted.push({
        id: p.id,
        center,
        radius,
        sloan: {
          Ar: this.probeAr[i]!.clone(),
          Ag: this.probeAg[i]!.clone(),
          Ab: this.probeAb[i]!.clone(),
          Br: this.probeBr[i]!.clone(),
          Bg: this.probeBg[i]!.clone(),
          Bb: this.probeBb[i]!.clone(),
          C: this.probeC[i]!.clone(),
        },
        coeffs9Rgb: p.coeffs9Rgb,
      });
    }

    for (let i = count; i < SH9_MAX_PROBES; i++) {
      this.probeBounds[i]!.set(0, 0, 0, 0);
      this.probeAr[i]!.set(0, 0, 0, 0);
      this.probeAg[i]!.set(0, 0, 0, 0);
      this.probeAb[i]!.set(0, 0, 0, 0);
      this.probeBr[i]!.set(0, 0, 0, 0);
      this.probeBg[i]!.set(0, 0, 0, 0);
      this.probeBb[i]!.set(0, 0, 0, 0);
      this.probeC[i]!.set(0, 0, 0, 0);
    }

    this.activeProbeSpecs = accepted;
    (this.uSh9ActiveCount as unknown as { value: number }).value = count;

    syncUniformArrayBuffer(this.probeUboUniform);

    return count;
  }

  /** Updates the global SH9 probe irradiance multiplier (`>= 0`). */
  public setIntensity(intensity: number): void {
    (this.uSh9Intensity as unknown as { value: number }).value = Math.max(
      0,
      finiteOr(intensity, 1.0),
    );
  }

  /**
   * Updates the live SSILVB energy-balance attenuation multiplier (`[0, 1]`, default `1.0`
   * when SSILVB is inactive, typically `0.60` when SSILVB is active) with zero recompiles.
   */
  public setSsilvbBalance(balance: number): void {
    (this.uSh9SsilvbBalance as unknown as { value: number }).value = Math.max(
      0,
      Math.min(1, finiteOr(balance, 1.0)),
    );
  }

  /**
   * Builds a zero-sampler TSL node returning additive diffuse irradiance `vec3` (`>= 0`)
   * blended smoothly across all active probes containing `worldPosNode`.
   * Early-exits when `uSh9ActiveCount === 0` or `effectiveIntensity <= 0`.
   */
  public sampleIrradianceNode(
    worldPosNode: Node<'vec3'> = positionWorld as unknown as Node<'vec3'>,
    worldNormalNode: Node<'vec3'> = normalWorld as unknown as Node<'vec3'>,
  ): Node<'vec3'> {
    return Fn(() => {
      const result = vec3(0.0, 0.0, 0.0).toVar();
      const activeCount = (
        min as unknown as (a: Node<'uint'>, b: Node<'uint'>) => Node<'uint'>
      )(this.uSh9ActiveCount as unknown as Node<'uint'>, uint(SH9_MAX_PROBES)).toConst();
      const baseIntensity = max(
        float(0.0),
        this.uSh9Intensity as unknown as Node<'float'>,
      ).toConst();
      const balance = clamp(
        this.uSh9SsilvbBalance as unknown as Node<'float'>,
        float(0.0),
        float(1.0),
      ).toConst();
      const intensity = baseIntensity.mul(balance).toConst();

      If(activeCount.greaterThan(uint(0)).and(intensity.greaterThan(float(0.0))), () => {
        const n = normalize(vec3(worldNormalNode)).toConst();
        const vN = vec4(n, float(1.0)).toConst();
        const vB = vec4(
          n.x.mul(n.y),
          n.y.mul(n.z),
          n.z.mul(n.z),
          n.x.mul(n.z),
        ).toConst();
        const vC = n.x.mul(n.x).sub(n.y.mul(n.y)).toConst();
        const wp = vec3(worldPosNode).toConst();

        const accumIrr = vec3(0.0, 0.0, 0.0).toVar();
        const weightSum = float(0.0).toVar();
        const maxWindow = float(0.0).toVar();

        (Loop as unknown as (p: unknown, cb: (inputs: { sh9ProbeIdx: Node<'uint'> }) => void) => void)(
          {
            name: 'sh9ProbeIdx',
            start: uint(0),
            end: activeCount,
            type: 'uint',
            condition: '<',
          },
          ({ sh9ProbeIdx }) => {
            const base = sh9ProbeIdx.mul(uint(8)).toConst();
            const bounds = this.probeUboUniform.element(base).toConst();
            const delta = wp.sub(bounds.xyz).toConst();
            const normDistSq = dot(delta, delta).mul(bounds.w).toConst();

            If(bounds.w.greaterThan(float(0.0)).and(normDistSq.lessThan(float(1.0))), () => {
              const window = float(1.0)
                .sub(smoothstep(float(0.25), float(1.0), normDistSq))
                .toConst();
              const weight = window.div(normDistSq.add(float(0.02))).toConst();

              If(weight.greaterThan(float(0.0)), () => {
                const ar = this.probeUboUniform.element(base.add(uint(1))).toConst();
                const ag = this.probeUboUniform.element(base.add(uint(2))).toConst();
                const ab = this.probeUboUniform.element(base.add(uint(3))).toConst();
                const br = this.probeUboUniform.element(base.add(uint(4))).toConst();
                const bg = this.probeUboUniform.element(base.add(uint(5))).toConst();
                const bb = this.probeUboUniform.element(base.add(uint(6))).toConst();
                const c = this.probeUboUniform.element(base.add(uint(7))).toConst();

                const x1 = vec3(dot(ar, vN), dot(ag, vN), dot(ab, vN));
                const x2 = vec3(dot(br, vB), dot(bg, vB), dot(bb, vB));
                const x3 = c.xyz.mul(vC);
                const probeIrr = max(x1.add(x2).add(x3), vec3(0.0));

                accumIrr.addAssign(probeIrr.mul(weight));
                weightSum.addAssign(weight);
                maxWindow.assign(max(maxWindow, window));
              });
            });
          },
        );

        If(weightSum.greaterThan(float(0.0)), () => {
          result.assign(
            accumIrr.div(weightSum).mul(maxWindow).mul(intensity),
          );
        });
      });

      return result;
    })() as unknown as Node<'vec3'>;
  }

  /**
   * Exact CPU mirror of `sampleIrradianceNode(worldPos, worldNormal)` for parity & smoothness tests.
   */
  public evaluateCpu(
    worldPos: Sh9Vec3Like,
    worldNormal: Sh9Vec3Like,
  ): [number, number, number] {
    const count = Math.min(SH9_MAX_PROBES, Math.max(0, Math.floor(this.activeCount)));
    const intensity = Math.max(0, finiteOr(this.effectiveIntensity, 0));
    if (count === 0 || intensity <= 0) {
      return [0, 0, 0];
    }

    const wp = toVec3Tuple(worldPos);
    const n = toNormalizedDirTuple(worldNormal);
    let accR = 0;
    let accG = 0;
    let accB = 0;
    let weightSum = 0;
    let maxWindow = 0;

    for (let i = 0; i < count; i++) {
      const b = this.probeBounds[i]!;
      const invRadiusSq = b.w;
      if (!(invRadiusSq > 0)) continue;
      const dx = wp[0] - b.x;
      const dy = wp[1] - b.y;
      const dz = wp[2] - b.z;
      const normDistSq = (dx * dx + dy * dy + dz * dz) * invRadiusSq;
      if (!(normDistSq < 1.0)) continue;

      const window = 1.0 - smoothstepCpu(0.25, 1.0, normDistSq);
      const weight = window / (normDistSq + 0.02);
      if (!(weight > 0)) continue;

      const [ir, ig, ib] = evaluateSh9IrradianceCpu(
        {
          Ar: this.probeAr[i]!,
          Ag: this.probeAg[i]!,
          Ab: this.probeAb[i]!,
          Br: this.probeBr[i]!,
          Bg: this.probeBg[i]!,
          Bb: this.probeBb[i]!,
          C: this.probeC[i]!,
        },
        n,
      );

      accR += ir * weight;
      accG += ig * weight;
      accB += ib * weight;
      weightSum += weight;
      if (window > maxWindow) maxWindow = window;
    }

    if (!(weightSum > 0)) {
      return [0, 0, 0];
    }
    const scale = (maxWindow * intensity) / weightSum;
    return [accR * scale, accG * scale, accB * scale];
  }

  /**
   * Attaches additive SH9 probe irradiance to a `MeshStandardNodeMaterial` via `lightMapNode`
   * (`IrradianceNode`, `0` extra texture samplers, idempotent).
   */
  public applyToNodeMaterial<T extends MeshStandardNodeMaterial>(
    mat: T,
    worldPosNode?: Node<'vec3'>,
    worldNormalNode?: Node<'vec3'>,
  ): T {
    if (mat.userData?.sh9ProbesApplied === true) {
      return mat;
    }
    const probeIrr = this.sampleIrradianceNode(worldPosNode, worldNormalNode);
    if (mat.lightMapNode) {
      mat.lightMapNode = vec3(mat.lightMapNode as unknown as Node<'vec3'>).add(
        probeIrr,
      ) as unknown as typeof mat.lightMapNode;
    } else if (mat.lightMap) {
      mat.lightMapNode = vec3(materialLightMap as unknown as Node<'vec3'>).add(
        probeIrr,
      ) as unknown as typeof mat.lightMapNode;
    } else {
      mat.lightMapNode = probeIrr as unknown as typeof mat.lightMapNode;
    }
    mat.userData = { ...(mat.userData ?? {}), sh9ProbesApplied: true };
    mat.needsUpdate = true;
    return mat;
  }

  public dispose(): void {
    this.setProbes([]);
    this.setIntensity(1.0);
    this.setSsilvbBalance(1.0);
  }
}
