import * as THREE from 'three';
import type { PbrMaterialSpec, ProceduralMaterialPresetName } from './types.js';

export interface ProceduralPbrTextureSet {
  readonly albedoMap: THREE.DataTexture;
  readonly normalMap: THREE.DataTexture;
  readonly ormMap: THREE.DataTexture;
  dispose(): void;
}

export interface ProceduralMaterialPresetConfig {
  readonly name: ProceduralMaterialPresetName;
  readonly baseRgb: readonly [number, number, number];
  readonly accentRgb: readonly [number, number, number];
  readonly roughness: number;
  readonly metalness: number;
  readonly diffuseRoughness: number;
  readonly bumpStrength: number;
  readonly microDetailScale: number;
  readonly microDetailStrength: number;
  readonly curvatureWearStrength: number;
  readonly cavityAoStrength: number;
  readonly seed: number;
}

export const PROCEDURAL_MATERIAL_PRESETS: Readonly<
  Record<ProceduralMaterialPresetName, ProceduralMaterialPresetConfig>
> = Object.freeze({
  concrete: Object.freeze({
    name: 'concrete',
    baseRgb: [138, 142, 146] as const,
    accentRgb: [96, 100, 105] as const,
    roughness: 0.84,
    metalness: 0.0,
    diffuseRoughness: 0.72,
    bumpStrength: 1.65,
    microDetailScale: 16.0,
    microDetailStrength: 0.16,
    curvatureWearStrength: 0.3,
    cavityAoStrength: 0.35,
    seed: 1009,
  }),
  'wet-asphalt': Object.freeze({
    name: 'wet-asphalt',
    baseRgb: [56, 60, 66] as const,
    accentRgb: [30, 34, 40] as const,
    roughness: 0.82,
    metalness: 0.0,
    diffuseRoughness: 0.75,
    bumpStrength: 1.85,
    microDetailScale: 18.0,
    microDetailStrength: 0.14,
    curvatureWearStrength: 0.15,
    cavityAoStrength: 0.35,
    seed: 2027,
  }),
  'brushed-metal': Object.freeze({
    name: 'brushed-metal',
    baseRgb: [194, 200, 208] as const,
    accentRgb: [152, 160, 170] as const,
    roughness: 0.28,
    metalness: 0.92,
    diffuseRoughness: 0.0,
    bumpStrength: 1.35,
    microDetailScale: 20.0,
    microDetailStrength: 0.08,
    curvatureWearStrength: 0.28,
    cavityAoStrength: 0.3,
    seed: 3037,
  }),
  'industrial-grate': Object.freeze({
    name: 'industrial-grate',
    baseRgb: [108, 114, 122] as const,
    accentRgb: [38, 42, 48] as const,
    roughness: 0.34,
    metalness: 0.88,
    diffuseRoughness: 0.0,
    bumpStrength: 2.4,
    microDetailScale: 18.0,
    microDetailStrength: 0.12,
    curvatureWearStrength: 0.36,
    cavityAoStrength: 0.4,
    seed: 4049,
  }),
  'painted-steel': Object.freeze({
    name: 'painted-steel',
    baseRgb: [72, 108, 142] as const,
    accentRgb: [176, 184, 194] as const,
    roughness: 0.44,
    metalness: 0.14,
    diffuseRoughness: 0.0,
    bumpStrength: 1.5,
    microDetailScale: 15.0,
    microDetailStrength: 0.12,
    curvatureWearStrength: 0.38,
    cavityAoStrength: 0.35,
    seed: 5051,
  }),
  'matte-ceramic': Object.freeze({
    name: 'matte-ceramic',
    baseRgb: [220, 222, 216] as const,
    accentRgb: [132, 134, 132] as const,
    roughness: 0.6,
    metalness: 0.0,
    diffuseRoughness: 0.55,
    bumpStrength: 1.45,
    microDetailScale: 14.0,
    microDetailStrength: 0.1,
    curvatureWearStrength: 0.18,
    cavityAoStrength: 0.35,
    seed: 6067,
  }),
  terracotta: Object.freeze({
    name: 'terracotta',
    baseRgb: [182, 98, 66] as const,
    accentRgb: [132, 66, 44] as const,
    roughness: 0.78,
    metalness: 0.0,
    diffuseRoughness: 0.82,
    bumpStrength: 1.75,
    microDetailScale: 15.0,
    microDetailStrength: 0.16,
    curvatureWearStrength: 0.28,
    cavityAoStrength: 0.38,
    seed: 7079,
  }),
  'anodized-metal': Object.freeze({
    name: 'anodized-metal',
    baseRgb: [148, 158, 174] as const,
    accentRgb: [92, 102, 118] as const,
    roughness: 0.32,
    metalness: 0.94,
    diffuseRoughness: 0.0,
    bumpStrength: 1.25,
    microDetailScale: 22.0,
    microDetailStrength: 0.08,
    curvatureWearStrength: 0.32,
    cavityAoStrength: 0.3,
    seed: 8081,
  }),
  'weathered-concrete': Object.freeze({
    name: 'weathered-concrete',
    baseRgb: [118, 120, 116] as const,
    accentRgb: [70, 74, 72] as const,
    roughness: 0.86,
    metalness: 0.0,
    diffuseRoughness: 0.85,
    bumpStrength: 2.05,
    microDetailScale: 16.0,
    microDetailStrength: 0.17,
    curvatureWearStrength: 0.36,
    cavityAoStrength: 0.42,
    seed: 9091,
  }),
});

export const PROCEDURAL_MATERIAL_PRESET_NAMES: readonly ProceduralMaterialPresetName[] =
  Object.freeze([
    'concrete',
    'wet-asphalt',
    'brushed-metal',
    'industrial-grate',
    'painted-steel',
    'matte-ceramic',
    'terracotta',
    'anodized-metal',
    'weathered-concrete',
  ]);

/** Deterministic zero-alloc 32-bit xorshift hash for procedural surface micro-detail. */
function hash2d(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function wrapMod(n: number, period: number): number {
  const m = n % period;
  return m < 0 ? m + period : m;
}

function quinticFade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function srgbByteToLinear(byteVal: number): number {
  const c = Math.max(0, Math.min(1, byteVal / 255));
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(lin: number): number {
  const c = Math.max(0, Math.min(1, lin));
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return clampByte(Math.round(s * 255));
}

/** Seamless toroidal 2D quintic value noise at integer lattice `period`. */
function toroidalValueNoise2D(u: number, v: number, period: number, seed: number): number {
  const p = Math.max(2, period | 0);
  const px = u * p;
  const py = v * p;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = quinticFade(fx);
  const uy = quinticFade(fy);

  const x0 = wrapMod(ix, p);
  const y0 = wrapMod(iy, p);
  const x1 = (x0 + 1) % p;
  const y1 = (y0 + 1) % p;

  const a = hash2d(x0, y0, seed);
  const b = hash2d(x1, y0, seed);
  const c = hash2d(x0, y1, seed);
  const d = hash2d(x1, y1, seed);
  const ab = a + (b - a) * ux;
  const cd = c + (d - c) * ux;
  return ab + (cd - ab) * uy;
}

/** Seamless periodic toroidal 4-octave fBm in `[0, 1]`. */
function toroidalFbm2D(
  u: number,
  v: number,
  basePeriod: number,
  seed: number,
  octaves = 4,
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let period = Math.max(2, basePeriod | 0);
  for (let oct = 0; oct < octaves; oct++) {
    sum += toroidalValueNoise2D(u, v, period, seed + oct * 1013) * amp;
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return norm > 0 ? sum / norm : 0.5;
}

/** Seamless periodic 2D Worley cellular noise returning `(F1, F2 - F1)`. */
function toroidalWorley2D(
  u: number,
  v: number,
  cells: number,
  seed: number,
): { f1: number; edge: number } {
  const n = Math.max(2, cells | 0);
  const px = u * n;
  const py = v * n;
  const cx = Math.floor(px);
  const cy = Math.floor(py);
  const fx = px - cx;
  const fy = py - cy;

  let d1 = 99.0;
  let d2 = 99.0;
  for (let oy = -1; oy <= 1; oy++) {
    const ny = wrapMod(cy + oy, n);
    for (let ox = -1; ox <= 1; ox++) {
      const nx = wrapMod(cx + ox, n);
      const jx = ox + 0.15 + 0.7 * hash2d(nx, ny, seed);
      const jy = oy + 0.15 + 0.7 * hash2d(nx, ny, seed ^ 0x9e3779b9);
      const dist = Math.hypot(jx - fx, jy - fy);
      if (dist < d1) {
        d2 = d1;
        d1 = dist;
      } else if (dist < d2) {
        d2 = dist;
      }
    }
  }
  return {
    f1: Math.min(1, d1),
    edge: Math.max(0, Math.min(1, d2 - d1)),
  };
}

function finalizeProceduralTextureTriplet(
  size: number,
  albedoData: Uint8Array,
  ormData: Uint8Array,
  heightField: Float32Array,
  bumpStrength: number,
  prefix: string,
): ProceduralPbrTextureSet {
  const pixels = size * size;
  const normalData = new Uint8Array(pixels * 4);
  const unitNormals = new Float32Array(pixels * 3);

  // Sobel-like central difference height -> tangent-space normal map (POT & non-POT safe)
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1 + size) % size) * size;
    const yp = ((y + 1) % size) * size;
    const yc = y * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dX = ((heightField[yc + xp] ?? 0) - (heightField[yc + xm] ?? 0)) * bumpStrength;
      const dY = ((heightField[yp + x] ?? 0) - (heightField[ym + x] ?? 0)) * bumpStrength;

      let nx = -dX;
      let ny = -dY;
      const nz = 1.0;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      const nzn = nz * invLen;

      const idx3 = (yc + x) * 3;
      unitNormals[idx3] = nx;
      unitNormals[idx3 + 1] = ny;
      unitNormals[idx3 + 2] = nzn;

      const p4 = (yc + x) << 2;
      normalData[p4] = clampByte((nx * 0.5 + 0.5) * 255);
      normalData[p4 + 1] = clampByte((ny * 0.5 + 0.5) * 255);
      normalData[p4 + 2] = clampByte((nzn * 0.5 + 0.5) * 255);
      normalData[p4 + 3] = 255;
    }
  }

  // Toksvig normal-variance roughness pre-bake (RTR4 §9.13 Eq. 9.76, 0 runtime ALU)
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1 + size) % size) * size;
    const yc = y * size;
    const yp = ((y + 1) % size) * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;

      let ax = 0;
      let ay = 0;
      let az = 0;
      for (const row of [ym, yc, yp]) {
        for (const col of [xm, x, xp]) {
          const idx3 = (row + col) * 3;
          ax += unitNormals[idx3]!;
          ay += unitNormals[idx3 + 1]!;
          az += unitNormals[idx3 + 2]!;
        }
      }
      const inv9 = 1 / 9;
      const avgLen = Math.min(1, Math.hypot(ax * inv9, ay * inv9, az * inv9));
      const normalVariance = (1.0 - avgLen) / Math.max(avgLen, 0.25);

      const p4 = (yc + x) << 2;
      const baseR = (ormData[p4 + 1] ?? 128) / 255;
      const toksvigR = Math.sqrt(
        Math.min(1.0, Math.max(0.045 * 0.045, baseR * baseR + 0.5 * normalVariance)),
      );
      ormData[p4 + 1] = clampByte(Math.round(toksvigR * 255));
    }
  }

  const configureTex = (
    data: Uint8Array,
    colorSpace: THREE.ColorSpace,
    name: string,
  ): THREE.DataTexture => {
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.name = name;
    tex.colorSpace = colorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 4;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
  };

  const albedoMap = configureTex(albedoData, THREE.SRGBColorSpace, `${prefix}_Albedo`);
  const normalMap = configureTex(normalData, THREE.NoColorSpace, `${prefix}_Normal`);
  const ormMap = configureTex(ormData, THREE.NoColorSpace, `${prefix}_ORM`);

  return {
    albedoMap,
    normalMap,
    ormMap,
    dispose() {
      albedoMap.dispose();
      normalMap.dispose();
      ormMap.dispose();
    },
  };
}

/**
 * Generates a self-contained PBR texture triplet (Albedo sRGB, Tangent-Space Normal, Packed ORM
 * `R=AO, G=Roughness, B=Metalness`) using pure `Uint8Array` `DataTexture` buffers.
 * Works identically in Node.js Vitest, Dedicated Web Workers (`OffscreenCanvas`), and Main Thread.
 */
export function createProceduralPbrTextureSet(options: {
  size?: number;
  baseRgb: readonly [number, number, number];
  accentRgb?: readonly [number, number, number];
  roughness: number;
  metalness: number;
  gridCells?: number;
  bumpStrength?: number;
  seed?: number;
}): ProceduralPbrTextureSet {
  const size = options.size ?? 128;
  const pixels = size * size;
  const albedoData = new Uint8Array(pixels * 4);
  const ormData = new Uint8Array(pixels * 4);
  const heightField = new Float32Array(pixels);

  const seed = options.seed ?? 1337;
  const gridCells = options.gridCells ?? 4;
  const cellSpan = Math.max(4, Math.floor(size / gridCells));
  const accent = options.accentRgb ?? [
    Math.max(0, options.baseRgb[0] - 28),
    Math.max(0, options.baseRgb[1] - 28),
    Math.max(0, options.baseRgb[2] - 28),
  ];

  for (let y = 0; y < size; y++) {
    const gy = y % cellSpan;
    const isGrooveY = gy === 0 || gy === cellSpan - 1;
    for (let x = 0; x < size; x++) {
      const gx = x % cellSpan;
      const isGroove = isGrooveY || gx === 0 || gx === cellSpan - 1;
      const idx = y * size + x;
      const grain = hash2d(x, y, seed) * 2 - 1;
      const streak = hash2d(x >> 2, y, seed ^ 0x9e37) * 2 - 1;

      const h = (isGroove ? -0.65 : 0.15) + grain * 0.18 + streak * 0.12;
      heightField[idx] = h;

      const p4 = idx << 2;
      const c = isGroove ? accent : options.baseRgb;
      const delta = Math.round(grain * 10 + streak * 6);
      albedoData[p4] = clampByte(c[0] + delta);
      albedoData[p4 + 1] = clampByte(c[1] + delta);
      albedoData[p4 + 2] = clampByte(c[2] + delta);
      albedoData[p4 + 3] = 255;

      const ao = isGroove ? 165 : clampByte(242 + grain * 12);
      const rough = clampByte((options.roughness + (isGroove ? 0.12 : grain * 0.05)) * 255);
      const metal = clampByte(options.metalness * (isGroove ? 0.75 : 1.0) * 255);
      ormData[p4] = ao;
      ormData[p4 + 1] = rough;
      ormData[p4 + 2] = metal;
      ormData[p4 + 3] = 255;
    }
  }

  return finalizeProceduralTextureTriplet(
    size,
    albedoData,
    ormData,
    heightField,
    options.bumpStrength ?? 1.75,
    `Proc_${seed}`,
  );
}

interface PooledPresetEntry {
  readonly key: string;
  readonly texSet: ProceduralPbrTextureSet;
  refCount: number;
}

const proceduralPresetPool = new Map<string, PooledPresetEntry>();

function releasePooledPresetEntry(key: string, entry: PooledPresetEntry): void {
  if (proceduralPresetPool.get(key) !== entry) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    proceduralPresetPool.delete(key);
    entry.texSet.dispose();
  }
}

function buildProceduralMaterialPresetRaw(
  preset: ProceduralMaterialPresetName,
  safeSize: number,
): ProceduralPbrTextureSet {
  const cfg = PROCEDURAL_MATERIAL_PRESETS[preset];
  if (!cfg) {
    throw new Error(`Unknown procedural material preset '${String(preset)}'`);
  }
  const pixels = safeSize * safeSize;
  const albedoData = new Uint8Array(pixels * 4);
  const ormData = new Uint8Array(pixels * 4);
  const heightField = new Float32Array(pixels);
  const invSize = 1 / safeSize;

  for (let y = 0; y < safeSize; y++) {
    const v = y * invSize;
    for (let x = 0; x < safeSize; x++) {
      const u = x * invSize;
      const idx = y * safeSize + x;
      const p4 = idx << 2;
      const fine = hash2d(x, y, cfg.seed) * 2 - 1;
      const fbm = toroidalFbm2D(u, v, 4, cfg.seed, 4);
      const fbmSigned = fbm * 2 - 1;
      const worley = toroidalWorley2D(u, v, 8, cfg.seed ^ 0x517c);

      let r = cfg.baseRgb[0];
      let g = cfg.baseRgb[1];
      let b = cfg.baseRgb[2];
      let ao = 240;
      let rough = cfg.roughness;
      let metal = cfg.metalness;
      let height = 0;

      if (preset === 'concrete') {
        const half = Math.max(4, safeSize >> 1);
        const gx = x % half;
        const gy = y % half;
        const isSeam = gx === 0 || gy === 0;
        const pit = Math.max(0, 1 - worley.f1 * 3.2);
        const speckle = fbmSigned * 14 + (worley.edge - 0.35) * 10 + fine * 5;
        if (isSeam) {
          r = cfg.accentRgb[0] + fbmSigned * 5;
          g = cfg.accentRgb[1] + fbmSigned * 5;
          b = cfg.accentRgb[2] + fbmSigned * 5;
          ao = 165;
          rough = 0.92;
          height = -0.68;
        } else {
          r += speckle - pit * 12;
          g += speckle - pit * 12;
          b += speckle + 2 - pit * 10;
          ao = 238 + fbmSigned * 10 - pit * 28;
          rough = 0.8 + fbmSigned * 0.06 + pit * 0.08;
          height = 0.1 + fbmSigned * 0.22 - pit * 0.26 + fine * 0.05;
        }
      } else if (preset === 'wet-asphalt') {
        const puddleField =
          toroidalFbm2D(u, v, 2, cfg.seed ^ 0x1b87, 4) * 2 -
          1 +
          0.35 * (toroidalFbm2D(u + 0.31, v + 0.17, 3, cfg.seed ^ 0x3c6e, 4) * 2 - 1);
        const puddleMask = Math.max(0, Math.min(1, (puddleField - 0.04) * 4.2));
        const gravel = (1 - worley.f1) * 14 - 5 + fbmSigned * 9 + fine * 4;
        const dryR = Math.max(0, Math.min(255, cfg.baseRgb[0] + gravel));
        const dryG = Math.max(0, Math.min(255, cfg.baseRgb[1] + gravel));
        const dryB = Math.max(0, Math.min(255, cfg.baseRgb[2] + gravel + 2));

        // Porosity-aware wet darkening (RTR4 §9.13): pow(c_dry, 1 + 0.8 * p * wetMask)
        const porosity = Math.max(0.45, Math.min(0.9, 0.68 + fbmSigned * 0.16));
        const exp = 1.0 + 0.8 * porosity * puddleMask;
        r = linearToSrgbByte(Math.pow(srgbByteToLinear(dryR), exp));
        g = linearToSrgbByte(Math.pow(srgbByteToLinear(dryG), exp));
        b = linearToSrgbByte(Math.pow(srgbByteToLinear(dryB), exp) * 1.04);

        ao = (232 + fbmSigned * 12) * (1 - puddleMask) + 250 * puddleMask;
        rough = (0.83 + fbmSigned * 0.06) * (1 - puddleMask) + 0.1 * puddleMask;
        height =
          (fbmSigned * 0.18 + (1 - worley.f1) * 0.16 + fine * 0.05) *
          (1 - puddleMask * 0.94);
      } else if (preset === 'brushed-metal') {
        const aniso = toroidalFbm2D(u * 0.25, v * 3.0, 8, cfg.seed ^ 0x9e37, 4) * 2 - 1;
        const streak = aniso * 0.75 + (hash2d(x >> 4, y, cfg.seed ^ 0x9e37) * 2 - 1) * 0.25;
        const seam = y % Math.max(4, safeSize >> 1) === 0;
        const delta = streak * 13 + fine * 3;
        if (seam) {
          r = cfg.accentRgb[0] + streak * 4;
          g = cfg.accentRgb[1] + streak * 4;
          b = cfg.accentRgb[2] + streak * 4;
          ao = 178;
          rough = 0.48;
          metal = 0.85;
          height = -0.45;
        } else {
          r += delta;
          g += delta;
          b += delta + 3;
          ao = 244 + streak * 8;
          rough = 0.26 + streak * 0.05 + fbmSigned * 0.02;
          metal = 0.93;
          height = streak * 0.16 + fine * 0.03;
        }
      } else if (preset === 'industrial-grate') {
        const cell = Math.max(4, safeSize >> 3);
        const cx = x % cell;
        const cy = y % cell;
        const margin = Math.max(1, Math.floor(cell * 0.22));
        const isHole = cx >= margin && cx < cell - margin && cy >= margin && cy < cell - margin;
        const isDiamond = Math.abs(cx - cy) <= 1;
        if (isHole && !isDiamond) {
          r = cfg.accentRgb[0] + fbmSigned * 4 + fine * 3;
          g = cfg.accentRgb[1] + fbmSigned * 4 + fine * 3;
          b = cfg.accentRgb[2] + fbmSigned * 4 + fine * 3;
          ao = 108;
          rough = 0.86;
          metal = 0.24;
          height = -0.85;
        } else {
          const ribBoost = isDiamond ? 18 : 0;
          const patina = fbmSigned * 8 + fine * 4;
          r += ribBoost + patina;
          g += ribBoost + patina;
          b += ribBoost + patina + 2;
          ao = 246;
          rough = 0.31 + fbmSigned * 0.04;
          metal = 0.9;
          height = (isDiamond ? 0.55 : 0.25) + fbmSigned * 0.06;
        }
      } else if (preset === 'painted-steel') {
        const panel = Math.max(4, safeSize >> 1);
        const px = x % panel;
        const py = y % panel;
        const edgeDist = Math.min(px, py, panel - 1 - px, panel - 1 - py);
        const edgeNoise = fbmSigned * 1.8 + (worley.edge - 0.3) * 1.4;
        const isSeam = px === 0 || py === 0;
        const isChipped = !isSeam && edgeDist + edgeNoise < 2.3 && fbm > 0.44;
        if (isSeam) {
          r = 42;
          g = 52;
          b = 64;
          ao = 155;
          rough = 0.78;
          metal = 0.35;
          height = -0.65;
        } else if (isChipped) {
          r = cfg.accentRgb[0] + fbmSigned * 8 + fine * 4;
          g = cfg.accentRgb[1] + fbmSigned * 8 + fine * 4;
          b = cfg.accentRgb[2] + fbmSigned * 8 + fine * 4;
          ao = 232;
          rough = 0.26 + fbmSigned * 0.04;
          metal = 0.9;
          height = -0.18;
        } else {
          const coat = fbmSigned * 7 + fine * 3;
          r += coat;
          g += coat;
          b += coat;
          ao = 244;
          rough = 0.44 + fbmSigned * 0.05;
          metal = 0.14;
          height = 0.14 + fbmSigned * 0.06;
        }
      } else if (preset === 'matte-ceramic') {
        const tile = Math.max(4, safeSize >> 2);
        const tx = x % tile;
        const ty = y % tile;
        const isGrout = tx === 0 || ty === 0;
        const isBevel = !isGrout && (tx === 1 || ty === 1 || tx === tile - 1 || ty === tile - 1);
        if (isGrout) {
          r = cfg.accentRgb[0] + fbmSigned * 5 + fine * 3;
          g = cfg.accentRgb[1] + fbmSigned * 5 + fine * 3;
          b = cfg.accentRgb[2] + fbmSigned * 5 + fine * 3;
          ao = 160;
          rough = 0.88;
          height = -0.7;
        } else {
          const tileSeed = hash2d(Math.floor(x / tile), Math.floor(y / tile), cfg.seed) * 2 - 1;
          const delta = tileSeed * 7 + fbmSigned * 4 + fine * 2;
          r += delta;
          g += delta;
          b += delta;
          ao = isBevel ? 218 : 246;
          rough = 0.58 + tileSeed * 0.04 + fbmSigned * 0.02;
          height = isBevel ? -0.15 : 0.18 + fbmSigned * 0.03;
        }
      } else if (preset === 'terracotta') {
        // Warm clay tile/plaster with kiln mottling, Worley mineral pits & trowel grain
        const clayMottle = fbmSigned * 18 + (worley.edge - 0.35) * 14;
        const clayPit = Math.max(0, 1 - worley.f1 * 3.8);
        const tile = Math.max(4, safeSize >> 2);
        const isJoint = x % tile === 0 || y % tile === 0;
        if (isJoint) {
          r = cfg.accentRgb[0] + fbmSigned * 6;
          g = cfg.accentRgb[1] + fbmSigned * 4;
          b = cfg.accentRgb[2] + fbmSigned * 3;
          ao = 168;
          rough = 0.9;
          height = -0.6;
        } else {
          r += clayMottle - clayPit * 18 + fine * 4;
          g += clayMottle * 0.68 - clayPit * 14 + fine * 3;
          b += clayMottle * 0.48 - clayPit * 10 + fine * 2;
          ao = 236 - clayPit * 34 + fbmSigned * 8;
          rough = cfg.roughness + fbmSigned * 0.05 + clayPit * 0.09;
          height = 0.14 + fbmSigned * 0.2 - clayPit * 0.32 + fine * 0.04;
        }
      } else if (preset === 'anodized-metal') {
        // Bead-blasted satin metallic with subtle machined bevel joints & isotropic micro-pitting
        const panel = Math.max(4, safeSize >> 1);
        const px = x % panel;
        const py = y % panel;
        const isBevel = px === 0 || py === 0;
        const bead = (worley.f1 - 0.45) * 12 + fbmSigned * 8 + fine * 3;
        if (isBevel) {
          r = cfg.accentRgb[0] + fbmSigned * 4;
          g = cfg.accentRgb[1] + fbmSigned * 4;
          b = cfg.accentRgb[2] + fbmSigned * 5;
          ao = 185;
          rough = 0.46;
          metal = 0.88;
          height = -0.4;
        } else {
          r += bead;
          g += bead;
          b += bead + 4;
          ao = 244 + fbmSigned * 6;
          rough = cfg.roughness + fbmSigned * 0.04 + (worley.f1 - 0.5) * 0.03;
          metal = cfg.metalness;
          height = 0.08 + (worley.f1 - 0.5) * 0.1 + fine * 0.03;
        }
      } else {
        // weathered-concrete: cast formwork joints, tie-holes & vertical rain-streak mineral staining
        const panelH = Math.max(4, safeSize >> 1);
        const py = y % panelH;
        const px = x % panelH;
        const isFormSeam = py === 0;
        const tieDist = Math.hypot(px - panelH * 0.5, py - panelH * 0.5);
        const isTieHole = tieDist < Math.max(1.5, safeSize * 0.035);
        const rainStreak = toroidalFbm2D(u * 2.0, v * 0.5, 4, cfg.seed ^ 0x7f4a, 4);
        const spall = Math.max(0, 1 - worley.f1 * 3.5);
        const stainMask = Math.max(0, Math.min(1, (rainStreak - 0.42) * 2.4 + (isFormSeam ? 0.4 : 0)));
        if (isFormSeam || isTieHole) {
          r = cfg.accentRgb[0] + fbmSigned * 5;
          g = cfg.accentRgb[1] + fbmSigned * 5;
          b = cfg.accentRgb[2] + fbmSigned * 5;
          ao = isTieHole ? 118 : 158;
          rough = 0.94;
          height = isTieHole ? -0.82 : -0.62;
        } else {
          const baseDelta = fbmSigned * 13 + (worley.edge - 0.35) * 10 + fine * 4 - spall * 15;
          const dryR = cfg.baseRgb[0] + baseDelta;
          const dryG = cfg.baseRgb[1] + baseDelta;
          const dryB = cfg.baseRgb[2] + baseDelta;
          r = dryR * (1 - stainMask * 0.42) + cfg.accentRgb[0] * (stainMask * 0.42);
          g = dryG * (1 - stainMask * 0.38) + cfg.accentRgb[1] * (stainMask * 0.38);
          b = dryB * (1 - stainMask * 0.44) + cfg.accentRgb[2] * (stainMask * 0.44);
          ao = 232 - spall * 32 - stainMask * 26 + fbmSigned * 8;
          rough = cfg.roughness + fbmSigned * 0.05 + spall * 0.07;
          height = 0.1 + fbmSigned * 0.24 - spall * 0.34 + fine * 0.05;
        }
      }

      albedoData[p4] = clampByte(r);
      albedoData[p4 + 1] = clampByte(g);
      albedoData[p4 + 2] = clampByte(b);
      albedoData[p4 + 3] = 255;

      ormData[p4] = clampByte(ao);
      ormData[p4 + 1] = clampByte(rough * 255);
      ormData[p4 + 2] = clampByte(metal * 255);
      ormData[p4 + 3] = 255;

      heightField[idx] = height;
    }
  }

  return finalizeProceduralTextureTriplet(
    safeSize,
    albedoData,
    ormData,
    heightField,
    cfg.bumpStrength,
    `ProcPreset_${preset}`,
  );
}

/**
 * Acquires a ref-counted handle to a cached procedural PBR preset triplet keyed by `${preset}@${size}`.
 * Duplicate materials share the same underlying `DataTexture`s (`262 KiB` @ 128px); calling `dispose()`
 * decrements the reference count and disposes the GPU textures only when it reaches `0`.
 */
export function acquireProceduralMaterialPreset(
  preset: ProceduralMaterialPresetName,
  size = 128,
): ProceduralPbrTextureSet {
  const cfg = PROCEDURAL_MATERIAL_PRESETS[preset];
  if (!cfg) {
    throw new Error(`Unknown procedural material preset '${String(preset)}'`);
  }
  const safeSize = Math.max(8, size | 0);
  const key = `${preset}@${safeSize}`;
  let entry = proceduralPresetPool.get(key);
  if (!entry) {
    entry = {
      key,
      texSet: buildProceduralMaterialPresetRaw(preset, safeSize),
      refCount: 0,
    };
    proceduralPresetPool.set(key, entry);
  }
  entry.refCount += 1;

  let disposed = false;
  return {
    albedoMap: entry.texSet.albedoMap,
    normalMap: entry.texSet.normalMap,
    ormMap: entry.texSet.ormMap,
    dispose() {
      if (disposed) return;
      disposed = true;
      releasePooledPresetEntry(key, entry);
    },
  };
}

/**
 * Releases an acquired preset handle (or decrements the pool entry for `(preset, size)` directly).
 */
export function releaseProceduralMaterialPreset(
  presetOrHandle: ProceduralMaterialPresetName | ProceduralPbrTextureSet,
  size = 128,
): void {
  if (typeof presetOrHandle === 'object' && presetOrHandle !== null) {
    presetOrHandle.dispose();
    return;
  }
  const safeSize = Math.max(8, size | 0);
  const key = `${presetOrHandle}@${safeSize}`;
  const entry = proceduralPresetPool.get(key);
  if (entry) {
    releasePooledPresetEntry(key, entry);
  }
}

/** Returns the active pool reference count for `${preset}@${size}` (0 when not cached). */
export function getProceduralMaterialPresetPoolRefCount(
  preset: ProceduralMaterialPresetName,
  size = 128,
): number {
  const safeSize = Math.max(8, size | 0);
  return proceduralPresetPool.get(`${preset}@${safeSize}`)?.refCount ?? 0;
}

/**
 * Returns a ref-counted deterministic zero-fetch PBR texture triplet for the 9 curated presets
 * (`concrete`, `wet-asphalt`, `brushed-metal`, `industrial-grate`, `painted-steel`, `matte-ceramic`,
 * `terracotta`, `anodized-metal`, `weathered-concrete`), delegating to `acquireProceduralMaterialPreset()`
 * so duplicate materials share 1 triplet without leaking.
 */
export function createProceduralMaterialPreset(
  preset: ProceduralMaterialPresetName,
  size = 128,
): ProceduralPbrTextureSet {
  return acquireProceduralMaterialPreset(preset, size);
}

/**
 * Generates a self-contained `64x64` procedural mip-tail fallback texture (<16 KB VRAM)
 * used while high-resolution KTX2 assets stream asynchronously.
 */
export function createFallbackMipTailTexture(): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const checker = ((x >> 3) ^ (y >> 3)) & 1;
      const v = checker ? 196 : 164;
      const o = (y * size + x) << 2;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v + 8;
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.name = 'ResidentMipTailFallback64';
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a procedural equirectangular studio-sky `HalfFloatType` (`rgba16float`) environment
 * texture suitable for `PMREMGenerator.fromEquirectangular()` with zero external `.hdr` fetch.
 * Uses `HalfFloatType` (universally filterable in WebGPU & WebGL 2 core, avoiding optional
 * `float32-filterable` / `OES_texture_float_linear` failures).
 */
export function createProceduralEnvironmentTexture(
  width = 128,
  height = 64,
): THREE.DataTexture {
  const data = new Uint16Array(width * height * 4);
  const oneHalf = THREE.DataUtils.toHalfFloat(1.0);
  for (let y = 0; y < height; y++) {
    // v = 0 bottom, 1 top
    const v = y / Math.max(1, height - 1);
    const phi = (v - 0.5) * Math.PI; // -pi/2 .. +pi/2
    const sinPhi = Math.sin(phi);

    for (let x = 0; x < width; x++) {
      const u = x / width;
      const theta = u * Math.PI * 2;
      const dirX = Math.cos(phi) * Math.cos(theta);
      const dirY = sinPhi;
      const dirZ = Math.cos(phi) * Math.sin(theta);

      // Sun lobe around normalized (0.45, 0.78, 0.43)
      const sunDot = Math.max(0, dirX * 0.45 + dirY * 0.78 + dirZ * 0.43);
      const sunBoost = Math.pow(sunDot, 32) * 6.0 + Math.pow(sunDot, 6) * 0.65;

      let r: number;
      let g: number;
      let b: number;
      if (dirY >= 0) {
        const t = Math.pow(dirY, 0.6);
        r = 0.24 * (1 - t) + 0.14 * t + sunBoost * 1.05;
        g = 0.30 * (1 - t) + 0.26 * t + sunBoost * 0.98;
        b = 0.38 * (1 - t) + 0.52 * t + sunBoost * 0.88;
      } else {
        const gnd = Math.min(1, -dirY * 2.0);
        r = 0.14 * (1 - gnd) + 0.06 * gnd;
        g = 0.15 * (1 - gnd) + 0.07 * gnd;
        b = 0.17 * (1 - gnd) + 0.08 * gnd;
      }

      const idx = (y * width + x) << 2;
      data[idx] = THREE.DataUtils.toHalfFloat(r);
      data[idx + 1] = THREE.DataUtils.toHalfFloat(g);
      data[idx + 2] = THREE.DataUtils.toHalfFloat(b);
      data[idx + 3] = oneHalf;
    }
  }

  const envTex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  envTex.name = 'ProceduralSkyIBL';
  envTex.mapping = THREE.EquirectangularReflectionMapping;
  envTex.colorSpace = THREE.LinearSRGBColorSpace;
  envTex.minFilter = THREE.LinearFilter;
  envTex.magFilter = THREE.LinearFilter;
  envTex.needsUpdate = true;
  return envTex;
}

/**
 * Canonical procedural PBR archetype catalog (`mesh_id` `0..7` & `material_id` `0..7` with
 * automatic deterministic synthesis for any `id >= 8` emitted by `sim-physics`).
 */
export class ProceduralPbrAssetCatalog {
  private readonly textureSize: number;
  private readonly geometries = new Map<number, THREE.BufferGeometry>();
  private readonly ownedGeometries = new Set<THREE.BufferGeometry>();
  private readonly materialSpecs = new Map<number, PbrMaterialSpec>();
  private readonly presetSpecs = new Map<ProceduralMaterialPresetName, PbrMaterialSpec>();
  private readonly ownedTextures: ProceduralPbrTextureSet[] = [];

  constructor(textureSize = 128) {
    this.textureSize = textureSize;
    this.initDefaultGeometries();
    this.initDefaultMaterials(textureSize);
  }

  private initDefaultGeometries(): void {
    const finalize = (geom: THREE.BufferGeometry, name: string): THREE.BufferGeometry => {
      geom.name = name;
      if (!geom.getAttribute('normal')) {
        geom.computeVertexNormals();
      }
      if (geom.getIndex() && geom.getAttribute('uv') && geom.getAttribute('normal')) {
        geom.computeTangents();
      }
      geom.computeBoundingBox();
      geom.computeBoundingSphere();
      this.ownedGeometries.add(geom);
      return geom;
    };

    this.geometries.set(0, finalize(new THREE.BoxGeometry(1, 1, 1), 'Mesh0_RigidCrate'));
    this.geometries.set(1, finalize(new THREE.IcosahedronGeometry(0.5, 1), 'Mesh1_BallisticSphere'));
    this.geometries.set(2, finalize(new THREE.CapsuleGeometry(0.35, 0.7, 4, 10), 'Mesh2_CrowdCapsule'));
    this.geometries.set(3, finalize(new THREE.CylinderGeometry(0.45, 0.45, 1.0, 12), 'Mesh3_CylinderCore'));
    this.geometries.set(4, finalize(new THREE.OctahedronGeometry(0.55, 0), 'Mesh4_PickupCrystal'));
    this.geometries.set(5, finalize(new THREE.ConeGeometry(0.35, 1.0, 8), 'Mesh5_ProjectileDart'));
    this.geometries.set(6, finalize(new THREE.TorusGeometry(0.4, 0.14, 8, 16), 'Mesh6_DroneRing'));
    this.geometries.set(7, finalize(new THREE.DodecahedronGeometry(0.5, 0), 'Mesh7_DebrisRock'));
  }

  private initDefaultMaterials(texSize: number): void {
    const titanium = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [195, 204, 214],
      roughness: 0.34,
      metalness: 0.88,
      gridCells: 4,
      seed: 101,
    });
    const polymer = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [68, 138, 218],
      roughness: 0.52,
      metalness: 0.12,
      gridCells: 2,
      seed: 202,
    });
    const copper = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [219, 132, 86],
      roughness: 0.28,
      metalness: 0.92,
      gridCells: 4,
      seed: 303,
    });
    const hazard = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [232, 178, 44],
      accentRgb: [46, 48, 54],
      roughness: 0.48,
      metalness: 0.32,
      gridCells: 6,
      seed: 404,
    });
    this.ownedTextures.push(titanium, polymer, copper, hazard);

    this.materialSpecs.set(0, {
      name: 'Mat0_BrushedTitanium',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: titanium.albedoMap,
      normalMap: titanium.normalMap,
      ormMap: titanium.ormMap,
    });
    this.materialSpecs.set(1, {
      name: 'Mat1_TacticalCobaltPolymer',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: polymer.albedoMap,
      normalMap: polymer.normalMap,
      ormMap: polymer.ormMap,
    });
    this.materialSpecs.set(2, {
      name: 'Mat2_AnodizedCopper',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: copper.albedoMap,
      normalMap: copper.normalMap,
      ormMap: copper.ormMap,
    });
    this.materialSpecs.set(3, {
      name: 'Mat3_EmissivePlasmaCyan',
      color: 0x38bdf8,
      roughness: 0.22,
      metalness: 0.1,
      emissive: 0x0ea5e9,
      emissiveIntensity: 2.4,
    });
    this.materialSpecs.set(4, {
      name: 'Mat4_HazardIndustrial',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: hazard.albedoMap,
      normalMap: hazard.normalMap,
      ormMap: hazard.ormMap,
    });
    this.materialSpecs.set(5, {
      name: 'Mat5_EmeraldComposite',
      color: 0x34d399,
      roughness: 0.42,
      metalness: 0.28,
      normalMap: polymer.normalMap,
    });
    this.materialSpecs.set(6, {
      name: 'Mat6_CrimsonTracerEmissive',
      color: 0xfb7185,
      roughness: 0.25,
      metalness: 0.15,
      emissive: 0xf43f5e,
      emissiveIntensity: 2.8,
    });
    this.materialSpecs.set(7, {
      name: 'Mat7_ObsidianCarbon',
      color: 0x334155,
      roughness: 0.36,
      metalness: 0.65,
      normalMap: titanium.normalMap,
    });
  }

  public registerGeometry(meshId: number, geometry: THREE.BufferGeometry): void {
    this.geometries.set(meshId >>> 0, geometry);
  }

  public registerMaterialSpec(materialId: number, spec: PbrMaterialSpec): void {
    this.materialSpecs.set(materialId >>> 0, spec);
  }

  /** Rebinds any evicted texture stored inside registered `PbrMaterialSpec`s back to `fallbackTex`. */
  public rebindEvictedTexture(
    evictedTex: THREE.Texture,
    fallbackTex: THREE.Texture,
  ): number {
    let rebound = 0;
    const rebindMap = <K>(map: Map<K, PbrMaterialSpec>) => {
      for (const [id, spec] of map) {
        let nextSpec = spec;
        let changed = false;
        if (spec.albedoMap === evictedTex) {
          nextSpec = { ...nextSpec, albedoMap: fallbackTex };
          changed = true;
          rebound += 1;
        }
        if (spec.normalMap === evictedTex) {
          nextSpec = { ...nextSpec, normalMap: fallbackTex };
          changed = true;
          rebound += 1;
        }
        if (spec.ormMap === evictedTex) {
          nextSpec = { ...nextSpec, ormMap: fallbackTex };
          changed = true;
          rebound += 1;
        }
        if (changed) {
          map.set(id, nextSpec);
        }
      }
    };
    rebindMap(this.materialSpecs);
    rebindMap(this.presetSpecs);
    return rebound;
  }

  public getPresetMaterialSpec(preset: ProceduralMaterialPresetName): PbrMaterialSpec {
    const existing = this.presetSpecs.get(preset);
    if (existing) return existing;

    const cfg = PROCEDURAL_MATERIAL_PRESETS[preset];
    const texSet = acquireProceduralMaterialPreset(preset, this.textureSize);
    this.ownedTextures.push(texSet);
    const spec: PbrMaterialSpec = {
      name: `Preset_${preset}`,
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      diffuseRoughness: cfg.diffuseRoughness,
      albedoMap: texSet.albedoMap,
      normalMap: texSet.normalMap,
      ormMap: texSet.ormMap,
      materialPreset: preset,
      specularAa: true,
    };
    this.presetSpecs.set(preset, spec);
    return spec;
  }

  public getOrSynthesizeGeometry(meshId: number): THREE.BufferGeometry {
    const id = meshId >>> 0;
    const existing = this.geometries.get(id);
    if (existing) return existing;
    return this.geometries.get(id & 7)!;
  }

  public getOrSynthesizeMaterialSpec(materialId: number): PbrMaterialSpec {
    const id = materialId >>> 0;
    const existing = this.materialSpecs.get(id);
    if (existing) return existing;

    // Golden-angle deterministic HSL palette for arbitrary simulation material IDs
    const hue = ((id * 137.507764) % 360) / 360;
    const color = new THREE.Color().setHSL(hue, 0.66, 0.54).getHex();
    const synthesized: PbrMaterialSpec = {
      name: `MatSynth_${id}`,
      color,
      roughness: 0.35 + ((id * 17) % 45) / 100,
      metalness: (id & 1) === 0 ? 0.72 : 0.18,
    };
    this.materialSpecs.set(id, synthesized);
    return synthesized;
  }

  public dispose(): void {
    // Only dispose catalog-owned geometries; never dispose external caller-registered geometries.
    for (const geom of this.ownedGeometries) {
      geom.dispose();
    }
    this.ownedGeometries.clear();
    this.geometries.clear();
    this.materialSpecs.clear();
    this.presetSpecs.clear();
    for (const texSet of this.ownedTextures) {
      texSet.dispose();
    }
    this.ownedTextures.length = 0;
  }
}

export interface LowPolyBulletPreset {
  readonly geometry: THREE.BufferGeometry;
  readonly material: PbrMaterialSpec;
}

/**
 * Creates an 8-triangle indexed octahedron mesh + cheap unlit emissive material
 * (`castShadow: false`, `receiveShadow: false`) for dense bullet-curtain cohorts (`5,000-10,000` rounds).
 */
export function createLowPolyBulletPreset(
  radius = 0.16,
  colorHex = 0x38bdf8,
  emissiveIntensity = 1.65,
): LowPolyBulletPreset {
  const geom = new THREE.BufferGeometry();
  geom.name = 'LowPolyBulletOctahedron';

  const r = Math.max(0.02, radius);
  const positions = new Float32Array([
    0, r, 0, // +Y top (0)
    r, 0, 0, // +X (1)
    0, 0, r, // +Z (2)
    -r, 0, 0, // -X (3)
    0, 0, -r, // -Z (4)
    0, -r, 0, // -Y bottom (5)
  ]);
  const indices = new Uint16Array([
    0, 2, 1,
    0, 1, 4,
    0, 4, 3,
    0, 3, 2,
    5, 1, 2,
    5, 4, 1,
    5, 3, 4,
    5, 2, 3,
  ]);
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.computeVertexNormals();
  geom.computeBoundingSphere();

  return {
    geometry: geom,
    material: {
      name: 'LowPolyBulletEmissive',
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity,
      unlit: true,
      castShadow: false,
      receiveShadow: false,
    },
  };
}
