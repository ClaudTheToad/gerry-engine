import type * as THREE from 'three';

export type VfxBlendMode = 'alpha' | 'additive';

export type VfxPresetName =
  | 'spark'
  | 'smoke'
  | 'flame'
  | 'shockwave'
  | 'muzzle'
  | 'debris';

export const VFX_PRESET_NAMES: readonly VfxPresetName[] = [
  'spark',
  'smoke',
  'flame',
  'shockwave',
  'muzzle',
  'debris',
] as const;

/** Maximum supported soft-particle depth fade distance in meters (quantized to 8 bits on GPU). */
export const VFX_MAX_SOFTNESS = 4.0 as const;

const TWO_PI = Math.PI * 2;
const SPIN_MAX_RAD_PER_SEC = 32.0;

export type VfxVec3Like = readonly [number, number, number] | THREE.Vector3;
export type VfxColorLike = number | string;

export interface VfxBurstOptions {
  readonly preset?: VfxPresetName;
  readonly position?: VfxVec3Like;
  readonly velocity?: VfxVec3Like;
  readonly count?: number;
  readonly seed?: number;
  readonly blend?: VfxBlendMode;
  readonly colorStart?: VfxColorLike;
  readonly colorEnd?: VfxColorLike;
  readonly alphaStart?: number;
  readonly alphaEnd?: number;
  readonly lifetime?: number;
  readonly lifeMin?: number;
  readonly lifeMax?: number;
  readonly speedMin?: number;
  readonly speedMax?: number;
  readonly spread?: number;
  readonly spawnRadius?: number;
  readonly sizeStart?: number;
  readonly sizeEnd?: number;
  readonly sizeJitter?: number;
  readonly gravity?: number;
  readonly drag?: number;
  readonly rotationMin?: number;
  readonly rotationMax?: number;
  readonly spinMin?: number;
  readonly spinMax?: number;
  readonly softness?: number;
  readonly frameStart?: number;
  readonly frameCount?: number;
}

export interface VfxEmitterOptions extends VfxBurstOptions {
  readonly id?: number;
  readonly rate?: number;
  readonly duration?: number;
  readonly burstOnStart?: number;
  readonly enabled?: boolean;
}

export interface VfxTrailOptions {
  readonly preset?: VfxPresetName;
  readonly blend?: VfxBlendMode;
  readonly colorStart?: VfxColorLike;
  readonly colorEnd?: VfxColorLike;
  readonly alphaStart?: number;
  readonly alphaEnd?: number;
  readonly widthStart?: number;
  readonly widthEnd?: number;
  readonly lifetime?: number;
  readonly minVertexDistance?: number;
  readonly softness?: number;
  readonly maxPoints?: number;
}

export interface VfxStats {
  readonly backend: 'webgpu-compute' | 'cpu-soa';
  readonly initialized: boolean;
  readonly maxParticles: number;
  readonly activeEstimate: number;
  readonly activeEmitters: number;
  readonly activeTrails: number;
  readonly wantsSoftDepth: boolean;
  readonly vramBytes: number;
  readonly computeDispatches: number;
}

export interface VfxGpuParticleConfig {
  readonly maxParticles?: number;
  readonly maxSpawnsPerFrame?: number;
  readonly maxCpuParticles?: number;
  readonly maxTrails?: number;
  readonly maxTrailPoints?: number;
  readonly atlasTexture?: THREE.DataTexture | null;
  readonly preferCompute?: boolean;
}

export interface VfxSystemConfig extends VfxGpuParticleConfig {
  readonly isWebGPU?: boolean;
}

export interface VfxResolvedBurstParams {
  readonly preset: VfxPresetName;
  readonly blend: VfxBlendMode;
  readonly count: number;
  readonly seed: number;
  readonly position: readonly [number, number, number];
  readonly velocity: readonly [number, number, number];
  readonly rgbaStart: number;
  readonly rgbaEnd: number;
  readonly lifeMin: number;
  readonly lifeMax: number;
  readonly speedMin: number;
  readonly speedMax: number;
  readonly spread: number;
  readonly spawnRadius: number;
  readonly sizeStart: number;
  readonly sizeEnd: number;
  readonly sizeJitter: number;
  readonly gravity: number;
  readonly drag: number;
  readonly rotationMin: number;
  readonly rotationMax: number;
  readonly spinMin: number;
  readonly spinMax: number;
  readonly softness: number;
  readonly frameStart: number;
  readonly frameCount: number;
}

export interface VfxCpuStepScratch {
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
}

export interface VfxSpawnWriteTarget {
  writeParticle(
    px: number,
    py: number,
    pz: number,
    initAge: number,
    vx: number,
    vy: number,
    vz: number,
    maxLife: number,
    startSize: number,
    endSize: number,
    gravity: number,
    drag: number,
    rgbaStartU32: number,
    rgbaEndU32: number,
    packedBlendSoftFlipU32: number,
    packedRotSpinU32: number,
  ): void;
}

interface PresetDefaultsEntry {
  readonly blend: VfxBlendMode;
  readonly count: number;
  readonly colorStart: number;
  readonly colorEnd: number;
  readonly alphaStart: number;
  readonly alphaEnd: number;
  readonly lifeMin: number;
  readonly lifeMax: number;
  readonly speedMin: number;
  readonly speedMax: number;
  readonly spread: number;
  readonly spawnRadius: number;
  readonly sizeStart: number;
  readonly sizeEnd: number;
  readonly sizeJitter: number;
  readonly gravity: number;
  readonly drag: number;
  readonly rotationMin: number;
  readonly rotationMax: number;
  readonly spinMin: number;
  readonly spinMax: number;
  readonly softness: number;
  readonly frameStart: number;
  readonly frameCount: number;
}

export const VFX_PRESET_TABLE: Readonly<Record<VfxPresetName, PresetDefaultsEntry>> = {
  spark: {
    blend: 'additive',
    count: 24,
    colorStart: 0xfff0a0,
    colorEnd: 0xff5a10,
    alphaStart: 1.0,
    alphaEnd: 0.0,
    lifeMin: 0.25,
    lifeMax: 0.55,
    speedMin: 4.5,
    speedMax: 10.5,
    spread: Math.PI * 0.65,
    spawnRadius: 0.04,
    sizeStart: 0.14,
    sizeEnd: 0.03,
    sizeJitter: 0.35,
    gravity: -9.8,
    drag: 1.8,
    rotationMin: 0,
    rotationMax: TWO_PI,
    spinMin: -4.0,
    spinMax: 4.0,
    softness: 0.0,
    frameStart: 4,
    frameCount: 4,
  },
  smoke: {
    blend: 'alpha',
    count: 14,
    colorStart: 0xb8bec8,
    colorEnd: 0x454a54,
    alphaStart: 0.55,
    alphaEnd: 0.0,
    lifeMin: 0.9,
    lifeMax: 1.6,
    speedMin: 0.6,
    speedMax: 1.8,
    spread: Math.PI * 0.45,
    spawnRadius: 0.18,
    sizeStart: 0.45,
    sizeEnd: 1.45,
    sizeJitter: 0.3,
    gravity: 0.65,
    drag: 1.6,
    rotationMin: 0,
    rotationMax: TWO_PI,
    spinMin: -1.2,
    spinMax: 1.2,
    softness: 0.85,
    frameStart: 0,
    frameCount: 4,
  },
  flame: {
    blend: 'additive',
    count: 18,
    colorStart: 0xffd260,
    colorEnd: 0xe62e00,
    alphaStart: 0.9,
    alphaEnd: 0.0,
    lifeMin: 0.35,
    lifeMax: 0.7,
    speedMin: 1.6,
    speedMax: 3.8,
    spread: Math.PI * 0.28,
    spawnRadius: 0.1,
    sizeStart: 0.38,
    sizeEnd: 0.75,
    sizeJitter: 0.25,
    gravity: 2.2,
    drag: 1.1,
    rotationMin: -0.6,
    rotationMax: 0.6,
    spinMin: -2.0,
    spinMax: 2.0,
    softness: 0.45,
    frameStart: 8,
    frameCount: 4,
  },
  shockwave: {
    blend: 'additive',
    count: 3,
    colorStart: 0xa6e8ff,
    colorEnd: 0x2a7fff,
    alphaStart: 0.85,
    alphaEnd: 0.0,
    lifeMin: 0.28,
    lifeMax: 0.42,
    speedMin: 0.0,
    speedMax: 0.2,
    spread: Math.PI * 0.1,
    spawnRadius: 0.02,
    sizeStart: 0.35,
    sizeEnd: 3.2,
    sizeJitter: 0.08,
    gravity: 0.0,
    drag: 0.5,
    rotationMin: 0,
    rotationMax: TWO_PI,
    spinMin: -0.8,
    spinMax: 0.8,
    softness: 0.5,
    frameStart: 12,
    frameCount: 2,
  },
  muzzle: {
    blend: 'additive',
    count: 8,
    colorStart: 0xfff6c8,
    colorEnd: 0xff7b1a,
    alphaStart: 1.0,
    alphaEnd: 0.0,
    lifeMin: 0.06,
    lifeMax: 0.13,
    speedMin: 4.0,
    speedMax: 9.0,
    spread: Math.PI * 0.22,
    spawnRadius: 0.02,
    sizeStart: 0.32,
    sizeEnd: 0.58,
    sizeJitter: 0.25,
    gravity: 0.0,
    drag: 6.0,
    rotationMin: 0,
    rotationMax: TWO_PI,
    spinMin: -3.0,
    spinMax: 3.0,
    softness: 0.2,
    frameStart: 8,
    frameCount: 4,
  },
  debris: {
    blend: 'alpha',
    count: 16,
    colorStart: 0x7c746a,
    colorEnd: 0x3b3630,
    alphaStart: 1.0,
    alphaEnd: 0.0,
    lifeMin: 0.45,
    lifeMax: 0.95,
    speedMin: 2.5,
    speedMax: 6.8,
    spread: Math.PI * 0.7,
    spawnRadius: 0.08,
    sizeStart: 0.16,
    sizeEnd: 0.09,
    sizeJitter: 0.4,
    gravity: -14.0,
    drag: 0.6,
    rotationMin: 0,
    rotationMax: TWO_PI,
    spinMin: -8.0,
    spinMax: 8.0,
    softness: 0.0,
    frameStart: 14,
    frameCount: 2,
  },
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function safeFinite(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function parseHexNibble(ch: number): number {
  if (ch >= 48 && ch <= 57) return ch - 48; // 0-9
  if (ch >= 97 && ch <= 102) return ch - 87; // a-f
  if (ch >= 65 && ch <= 70) return ch - 55; // A-F
  return -1;
}

function parseHexPair(s: string, idx: number): number {
  const hi = parseHexNibble(s.charCodeAt(idx));
  const lo = parseHexNibble(s.charCodeAt(idx + 1));
  if (hi < 0 || lo < 0) return -1;
  return (hi << 4) | lo;
}

/**
 * Packs color + alpha into a little-endian `RGBA8` `uint32` matching TSL `unpackUnorm4x8`:
 * bits `0..7 = R`, `8..15 = G`, `16..23 = B`, `24..31 = A`.
 *
 * Accepts `0xRRGGBB` numbers, `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`, or `0xRRGGBB` strings.
 * Clamps out-of-range inputs and guards against `NaN`/`Infinity`.
 */
export function packVfxRgba8(color: VfxColorLike = 0xffffff, alpha?: number): number {
  let r8 = 255;
  let g8 = 255;
  let b8 = 255;
  let embeddedAlpha = 1.0;

  if (typeof color === 'number') {
    if (Number.isFinite(color)) {
      const clampedHex = Math.max(0, Math.min(0xffffff, Math.round(color)));
      r8 = (clampedHex >>> 16) & 0xff;
      g8 = (clampedHex >>> 8) & 0xff;
      b8 = clampedHex & 0xff;
    }
  } else if (typeof color === 'string') {
    const trimmed = color.trim();
    const body = trimmed.startsWith('#')
      ? trimmed.slice(1)
      : trimmed.startsWith('0x') || trimmed.startsWith('0X')
        ? trimmed.slice(2)
        : trimmed;

    if (body.length === 3 || body.length === 4) {
      const rn = parseHexNibble(body.charCodeAt(0));
      const gn = parseHexNibble(body.charCodeAt(1));
      const bn = parseHexNibble(body.charCodeAt(2));
      const an = body.length === 4 ? parseHexNibble(body.charCodeAt(3)) : 15;
      if (rn >= 0 && gn >= 0 && bn >= 0 && an >= 0) {
        r8 = rn * 17;
        g8 = gn * 17;
        b8 = bn * 17;
        embeddedAlpha = (an * 17) / 255;
      }
    } else if (body.length === 6 || body.length === 8) {
      const r = parseHexPair(body, 0);
      const g = parseHexPair(body, 2);
      const b = parseHexPair(body, 4);
      const a = body.length === 8 ? parseHexPair(body, 6) : 255;
      if (r >= 0 && g >= 0 && b >= 0 && a >= 0) {
        r8 = r;
        g8 = g;
        b8 = b;
        embeddedAlpha = a / 255;
      }
    }
  }

  const alphaMul = alpha === undefined ? 1.0 : clamp01(alpha);
  const a8 = Math.max(0, Math.min(255, Math.round(embeddedAlpha * alphaMul * 255)));

  return ((r8 & 0xff) | ((g8 & 0xff) << 8) | ((b8 & 0xff) << 16) | ((a8 & 0xff) << 24)) >>> 0;
}

/**
 * Unpacks a little-endian `RGBA8` `uint32` into normalized `[r, g, b, a]` floats in `[0..1]`.
 */
export function unpackVfxRgba8(
  packed: number,
  out: [number, number, number, number] = [0, 0, 0, 0],
): [number, number, number, number] {
  const u = packed >>> 0;
  out[0] = (u & 0xff) / 255;
  out[1] = ((u >>> 8) & 0xff) / 255;
  out[2] = ((u >>> 16) & 0xff) / 255;
  out[3] = ((u >>> 24) & 0xff) / 255;
  return out;
}

/** Packs `(blend, softness, frameStart, frameCount)` into one `u32`. */
export function packVfxBlendSoftFlip(
  blend: VfxBlendMode,
  softness: number,
  frameStart: number,
  frameCount: number,
): number {
  const blendByte = blend === 'additive' ? 1 : 0;
  const safeSoft = Number.isFinite(softness)
    ? Math.max(0, Math.min(VFX_MAX_SOFTNESS, softness))
    : 0;
  const softByte =
    safeSoft > 0
      ? Math.max(1, Math.min(255, Math.round((safeSoft / VFX_MAX_SOFTNESS) * 255)))
      : 0;
  const fs = Math.max(0, Math.min(15, Math.floor(safeFinite(frameStart, 0))));
  const fc = Math.max(1, Math.min(16, Math.floor(safeFinite(frameCount, 1))));
  return (
    (blendByte & 0xff) |
    ((softByte & 0xff) << 8) |
    ((fs & 0xff) << 16) |
    ((fc & 0xff) << 24)
  ) >>> 0;
}

/** Unpacks `softness` in meters from `packedBlendSoftFlip`. */
export function unpackVfxSoftness(packedBlendSoftFlip: number): number {
  const softByte = (packedBlendSoftFlip >>> 8) & 0xff;
  return (softByte / 255) * VFX_MAX_SOFTNESS;
}

/** Packs `(initRotRad, spinRadPerSec)` into one `u32` (two `u16` fields). */
export function packVfxRotSpin(initRotRad: number, spinRadPerSec: number): number {
  const safeRot = safeFinite(initRotRad, 0);
  const wrappedRot = ((safeRot % TWO_PI) + TWO_PI) % TWO_PI;
  const rotU16 = Math.max(0, Math.min(65535, Math.round((wrappedRot / TWO_PI) * 65535)));

  const safeSpin = Math.max(
    -SPIN_MAX_RAD_PER_SEC,
    Math.min(SPIN_MAX_RAD_PER_SEC, safeFinite(spinRadPerSec, 0)),
  );
  const spinNorm = (safeSpin + SPIN_MAX_RAD_PER_SEC) / (SPIN_MAX_RAD_PER_SEC * 2);
  const spinU16 = Math.max(0, Math.min(65535, Math.round(spinNorm * 65535)));

  return ((rotU16 & 0xffff) | ((spinU16 & 0xffff) << 16)) >>> 0;
}

/** Unpacks `(initRotRad, spinRadPerSec)` from `packedRotSpin`. */
export function unpackVfxRotSpin(
  packedRotSpin: number,
  out: [number, number] = [0, 0],
): [number, number] {
  const u = packedRotSpin >>> 0;
  const rotU16 = u & 0xffff;
  const spinU16 = (u >>> 16) & 0xffff;
  out[0] = (rotU16 / 65535) * TWO_PI;
  out[1] = (spinU16 / 65535) * (SPIN_MAX_RAD_PER_SEC * 2) - SPIN_MAX_RAD_PER_SEC;
  return out;
}

/** Deterministic 32-bit Mulberry32 PRNG returning floats in `[0, 1)`. */
export function createVfxPrng(seed: number): () => number {
  let state = (Number.isFinite(seed) ? seed : 0x9e3779b9) >>> 0;
  if (state === 0) state = 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function readVec3Tuple(
  v: VfxVec3Like | undefined,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  if (!v) return fallback;
  if (Array.isArray(v)) {
    return [
      safeFinite(v[0], fallback[0]),
      safeFinite(v[1], fallback[1]),
      safeFinite(v[2], fallback[2]),
    ];
  }
  const vec = v as THREE.Vector3;
  return [
    safeFinite(vec.x, fallback[0]),
    safeFinite(vec.y, fallback[1]),
    safeFinite(vec.z, fallback[2]),
  ];
}

/**
 * Resolves a preset name + partial burst options into validated, finite, clamped burst parameters
 * ready for deterministic seeded spawn sampling.
 */
export function resolveVfxBurstDefaults(opts?: VfxBurstOptions): VfxResolvedBurstParams {
  const rawPreset = opts?.preset;
  const preset: VfxPresetName =
    rawPreset && rawPreset in VFX_PRESET_TABLE ? rawPreset : 'spark';
  const def = VFX_PRESET_TABLE[preset];

  const blend: VfxBlendMode =
    opts?.blend === 'alpha' || opts?.blend === 'additive' ? opts.blend : def.blend;
  const count = Math.max(0, Math.floor(safeFinite(opts?.count, def.count)));
  const seed = (Number.isFinite(opts?.seed) ? (opts!.seed as number) : 0x9e3779b9) >>> 0;

  const position = readVec3Tuple(opts?.position, [0, 0, 0]);
  const velocity = readVec3Tuple(opts?.velocity, [0, 0, 0]);

  const alphaStart = clamp01(safeFinite(opts?.alphaStart, def.alphaStart));
  const alphaEnd = clamp01(safeFinite(opts?.alphaEnd, def.alphaEnd));

  const rgbaStart = packVfxRgba8(opts?.colorStart ?? def.colorStart, alphaStart);
  const rgbaEnd = packVfxRgba8(opts?.colorEnd ?? def.colorEnd, alphaEnd);

  const hasLifetime = opts?.lifetime !== undefined && Number.isFinite(opts.lifetime);
  const baseLife = hasLifetime ? Math.max(0.01, opts!.lifetime!) : undefined;
  const rawLifeMin = Math.max(
    0.01,
    safeFinite(opts?.lifeMin, baseLife !== undefined ? baseLife * 0.85 : def.lifeMin),
  );
  const rawLifeMax = Math.max(
    rawLifeMin,
    safeFinite(opts?.lifeMax, baseLife !== undefined ? baseLife * 1.15 : def.lifeMax),
  );

  const speedMin = Math.max(0, safeFinite(opts?.speedMin, def.speedMin));
  const speedMax = Math.max(speedMin, safeFinite(opts?.speedMax, def.speedMax));
  const spread = Math.max(0, Math.min(Math.PI, safeFinite(opts?.spread, def.spread)));
  const spawnRadius = Math.max(0, safeFinite(opts?.spawnRadius, def.spawnRadius));

  const sizeStart = Math.max(0.001, safeFinite(opts?.sizeStart, def.sizeStart));
  const sizeEnd = Math.max(0, safeFinite(opts?.sizeEnd, def.sizeEnd));
  const sizeJitter = clamp01(safeFinite(opts?.sizeJitter, def.sizeJitter));

  const gravity = safeFinite(opts?.gravity, def.gravity);
  const drag = Math.max(0, safeFinite(opts?.drag, def.drag));

  const rotationMin = safeFinite(opts?.rotationMin, def.rotationMin);
  const rotationMax = Math.max(rotationMin, safeFinite(opts?.rotationMax, def.rotationMax));
  const spinMin = safeFinite(opts?.spinMin, def.spinMin);
  const spinMax = Math.max(spinMin, safeFinite(opts?.spinMax, def.spinMax));

  const softness = Math.max(0, Math.min(VFX_MAX_SOFTNESS, safeFinite(opts?.softness, def.softness)));
  const frameStart = Math.max(0, Math.min(15, Math.floor(safeFinite(opts?.frameStart, def.frameStart))));
  const frameCount = Math.max(1, Math.min(16, Math.floor(safeFinite(opts?.frameCount, def.frameCount))));

  return {
    preset,
    blend,
    count,
    seed,
    position,
    velocity,
    rgbaStart,
    rgbaEnd,
    lifeMin: rawLifeMin,
    lifeMax: rawLifeMax,
    speedMin,
    speedMax,
    spread,
    spawnRadius,
    sizeStart,
    sizeEnd,
    sizeJitter,
    gravity,
    drag,
    rotationMin,
    rotationMax,
    spinMin,
    spinMax,
    softness,
    frameStart,
    frameCount,
  };
}

/**
 * Generates `params.count` deterministic spawned particles into `target` with zero heap allocations.
 */
export function emitVfxBurstParticles(
  params: VfxResolvedBurstParams,
  target: VfxSpawnWriteTarget,
  seedOffset = 0,
): void {
  const count = params.count;
  if (count <= 0) return;

  const rand = createVfxPrng((params.seed + (seedOffset >>> 0)) >>> 0);
  const packedBlendSoftFlip = packVfxBlendSoftFlip(
    params.blend,
    params.softness,
    params.frameStart,
    params.frameCount,
  );

  // Orthonormal basis around base velocity direction (falls back to +Y when base velocity is near zero)
  const bvx = params.velocity[0];
  const bvy = params.velocity[1];
  const bvz = params.velocity[2];
  const baseSpeedSq = bvx * bvx + bvy * bvy + bvz * bvz;
  let ax = 0;
  let ay = 1;
  let az = 0;
  if (baseSpeedSq > 1e-8) {
    const invLen = 1 / Math.sqrt(baseSpeedSq);
    ax = bvx * invLen;
    ay = bvy * invLen;
    az = bvz * invLen;
  }

  // Tangent u = normalize(cross(ref, axis))
  let ux: number;
  let uy: number;
  let uz: number;
  if (Math.abs(ay) < 0.99) {
    // cross((0,1,0), axis) = (az, 0, -ax)
    const len = Math.hypot(az, ax) || 1;
    ux = az / len;
    uy = 0;
    uz = -ax / len;
  } else {
    // cross((1,0,0), axis) = (0, -az, ay)
    const len = Math.hypot(az, ay) || 1;
    ux = 0;
    uy = -az / len;
    uz = ay / len;
  }
  // Bitangent w = cross(axis, u)
  const wx = ay * uz - az * uy;
  const wy = az * ux - ax * uz;
  const wz = ax * uy - ay * ux;

  const cosSpreadMin = Math.cos(params.spread);
  const [px0, py0, pz0] = params.position;

  for (let i = 0; i < count; i++) {
    // Spatial spherical jitter
    let ox = 0;
    let oy = 0;
    let oz = 0;
    if (params.spawnRadius > 0) {
      const u1 = rand() * 2 - 1;
      const phi = rand() * TWO_PI;
      const sinTheta = Math.sqrt(Math.max(0, 1 - u1 * u1));
      const r = params.spawnRadius * Math.cbrt(rand());
      ox = r * sinTheta * Math.cos(phi);
      oy = r * u1;
      oz = r * sinTheta * Math.sin(phi);
    }

    // Cone directional scatter around axis
    const cosTheta = cosSpreadMin + (1 - cosSpreadMin) * rand();
    const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
    const phi = rand() * TWO_PI;
    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);

    const dx = ax * cosTheta + (ux * cosPhi + wx * sinPhi) * sinTheta;
    const dy = ay * cosTheta + (uy * cosPhi + wy * sinPhi) * sinTheta;
    const dz = az * cosTheta + (uz * cosPhi + wz * sinPhi) * sinTheta;

    const speed = params.speedMin + (params.speedMax - params.speedMin) * rand();
    const vx = bvx + dx * speed;
    const vy = bvy + dy * speed;
    const vz = bvz + dz * speed;

    const maxLife = params.lifeMin + (params.lifeMax - params.lifeMin) * rand();
    const jitterScale = 1 + (rand() * 2 - 1) * params.sizeJitter;
    const startSize = Math.max(0.001, params.sizeStart * jitterScale);
    const endSize = Math.max(0, params.sizeEnd * jitterScale);

    const initRot = params.rotationMin + (params.rotationMax - params.rotationMin) * rand();
    const spin = params.spinMin + (params.spinMax - params.spinMin) * rand();
    const packedRotSpin = packVfxRotSpin(initRot, spin);

    target.writeParticle(
      px0 + ox,
      py0 + oy,
      pz0 + oz,
      0,
      vx,
      vy,
      vz,
      maxLife,
      startSize,
      endSize,
      params.gravity,
      params.drag,
      params.rgbaStart,
      params.rgbaEnd,
      packedBlendSoftFlip,
      packedRotSpin,
    );
  }
}

/**
 * Pure semi-implicit Euler + exponential drag integration shared by CPU SoA and unit tests
 * (matching the GPU compute `simCompute` kernel exactly).
 */
export function stepParticleCpuMath(
  state: VfxCpuStepScratch,
  gravity: number,
  drag: number,
  dt: number,
): void {
  const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.1) : 0;
  if (safeDt <= 0) return;
  const safeDrag = Number.isFinite(drag) && drag > 0 ? drag : 0;
  const safeGravity = Number.isFinite(gravity) ? gravity : 0;
  const damp = safeDrag > 0 ? Math.exp(-safeDrag * safeDt) : 1.0;

  state.vx *= damp;
  state.vy = state.vy * damp + safeGravity * safeDt;
  state.vz *= damp;

  state.px += state.vx * safeDt;
  state.py += state.vy * safeDt;
  state.pz += state.vz * safeDt;
  state.age += safeDt;
}
