export type LookPresetName =
  | 'foundry-breach'
  | 'golden-hour'
  | 'alpine-daylight'
  | 'overcast-noir'
  | 'neon-cyber'
  | 'studio-clean';

export const LOOK_PRESET_NAMES: readonly LookPresetName[] = Object.freeze([
  'foundry-breach',
  'golden-hour',
  'alpine-daylight',
  'overcast-noir',
  'neon-cyber',
  'studio-clean',
] as const);

export type LookToneMapping = 'agx' | 'aces' | 'neutral';

export type LookFogMode = 'none' | 'linear' | 'exp2' | 'height';

export type LookAaMode = 'taa' | 'taau' | 'smaa' | 'fxaa' | 'none';

export type LookBloomMode = 'dual' | 'legacy';

export interface LookSsrPatch {
  readonly enabled?: boolean;
  readonly intensity?: number;
  readonly maxDistance?: number;
  readonly maxRoughness?: number;
  readonly thickness?: number;
  readonly maxSteps?: number;
}

export interface LookGiPatch {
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

export type LookSsilvbPatch = LookGiPatch;

export interface LookTaaPatch {
  readonly renderScale?: number;
  readonly historyWeight?: number;
  readonly mipBias?: number;
}

export interface LookSsaoPatch {
  readonly enabled?: boolean;
  readonly radius?: number;
  readonly intensity?: number;
  readonly bias?: number;
}

export interface LookContactShadowsPatch {
  readonly enabled?: boolean;
  readonly maxDistance?: number;
  readonly thickness?: number;
  readonly intensity?: number;
}

export interface LookGodraysPatch {
  readonly enabled?: boolean;
  readonly mode?: 'raymarch' | 'radial';
  readonly intensity?: number;
  readonly maxDistance?: number;
  readonly mieG?: number;
  readonly fogDensity?: number;
}

export interface LookLocalVolumetricPatch {
  readonly enabled?: boolean;
  readonly intensity?: number;
  readonly fogDensity?: number;
  readonly maxDistance?: number;
}

export interface LookProbesPatch {
  readonly enabled?: boolean;
  readonly intensity?: number;
  readonly ssilvbBalance?: number;
}

export type LookColorInput = string | number | readonly [number, number, number];

export type LookVec3 = readonly [number, number, number];

export interface LookSkyConfig {
  readonly enabled: boolean;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly rayleigh: number;
  readonly mieCoefficient: number;
  readonly mieDirectionalG: number;
  readonly cloudCoverage: number;
  readonly cloudDensity: number;
  readonly cloudElevation: number;
  readonly bakePmrem: boolean;
}

export interface LookSunConfig {
  readonly color: string;
  readonly intensity: number;
  readonly shadowBias: number;
  readonly shadowNormalBias: number;
  readonly shadowPcss?: boolean;
  readonly shadowLightSize?: number;
  readonly shadowPcssMaxTexels?: number;
}

export interface LookHemisphereConfig {
  readonly skyColor: string;
  readonly groundColor: string;
  readonly intensity: number;
}

export interface LookIblConfig {
  readonly envIntensity: number;
  readonly applyBackground: boolean;
  readonly backgroundColor?: string;
}

export interface LookFogConfig {
  readonly mode: LookFogMode;
  readonly color: string;
  readonly near: number;
  readonly far: number;
  readonly density: number;
  readonly baseHeight: number;
  readonly heightFalloff: number;
  readonly inscatterColor: string;
  readonly inscatterPower: number;
  readonly maxOpacity: number;
}

export interface LookBloomConfig {
  readonly enabled: boolean;
  readonly mode?: LookBloomMode;
  readonly strength: number;
  readonly radius: number;
  readonly threshold: number;
  readonly smoothWidth: number;
}

export interface LookGradeConfig {
  readonly slope: LookVec3;
  readonly offset: LookVec3;
  readonly power: LookVec3;
  readonly saturation: number;
  readonly vignette: number;
  readonly vignetteSmoothness: number;
  readonly lutUrl?: string;
  readonly lutIntensity: number;
}

export interface LookGtaoConfig {
  readonly enabled: boolean;
  readonly radius: number;
  readonly thickness: number;
  readonly scale: number;
}

export interface LookPostConfig {
  readonly toneMapping: LookToneMapping;
  readonly exposure: number;
  readonly whiteBalance: LookVec3;
  readonly aaMode?: LookAaMode;
  readonly bloom: LookBloomConfig;
  readonly grade: LookGradeConfig;
  readonly gtao: LookGtaoConfig;
  readonly ssao?: LookSsaoPatch;
  readonly contactShadows?: LookContactShadowsPatch;
  readonly godrays?: LookGodraysPatch;
  readonly localVolumetric?: LookLocalVolumetricPatch;
  readonly ssr?: LookSsrPatch;
  readonly gi?: LookGiPatch;
  readonly taa?: LookTaaPatch;
  readonly sharpen?: number;
}

export interface LookDevConfig {
  readonly preset?: LookPresetName;
  readonly sky: LookSkyConfig;
  readonly sun: LookSunConfig;
  readonly hemisphere: LookHemisphereConfig;
  readonly ibl: LookIblConfig;
  readonly fog: LookFogConfig;
  readonly post: LookPostConfig;
  readonly probes?: LookProbesPatch;
}

export interface LookSkyPatch {
  readonly enabled?: boolean;
  readonly sunElevationDeg?: number;
  readonly sunAzimuthDeg?: number;
  readonly rayleigh?: number;
  readonly mieCoefficient?: number;
  readonly mieDirectionalG?: number;
  readonly cloudCoverage?: number;
  readonly cloudDensity?: number;
  readonly cloudElevation?: number;
  readonly bakePmrem?: boolean;
}

export interface LookSunPatch {
  readonly color?: LookColorInput;
  readonly intensity?: number;
  readonly shadowBias?: number;
  readonly shadowNormalBias?: number;
  readonly shadowPcss?: boolean;
  readonly shadowLightSize?: number;
  readonly shadowPcssMaxTexels?: number;
}

export interface LookHemispherePatch {
  readonly skyColor?: LookColorInput;
  readonly groundColor?: LookColorInput;
  readonly intensity?: number;
}

export interface LookIblPatch {
  readonly envIntensity?: number;
  readonly applyBackground?: boolean;
  readonly backgroundColor?: LookColorInput;
}

export interface LookFogPatch {
  readonly mode?: LookFogMode;
  readonly color?: LookColorInput;
  readonly near?: number;
  readonly far?: number;
  readonly density?: number;
  readonly baseHeight?: number;
  readonly heightFalloff?: number;
  readonly inscatterColor?: LookColorInput;
  readonly inscatterPower?: number;
  readonly maxOpacity?: number;
}

export interface LookBloomPatch {
  readonly enabled?: boolean;
  readonly mode?: LookBloomMode;
  readonly strength?: number;
  readonly radius?: number;
  readonly threshold?: number;
  readonly smoothWidth?: number;
}

export interface LookGradePatch {
  readonly slope?: LookVec3;
  readonly offset?: LookVec3;
  readonly power?: LookVec3;
  readonly saturation?: number;
  readonly vignette?: number;
  readonly vignetteSmoothness?: number;
  readonly lutUrl?: string;
  readonly lutIntensity?: number;
}

export interface LookGtaoPatch {
  readonly enabled?: boolean;
  readonly radius?: number;
  readonly thickness?: number;
  readonly scale?: number;
}

export interface LookPostPatch {
  readonly toneMapping?: LookToneMapping;
  readonly exposure?: number;
  readonly whiteBalance?: LookVec3;
  readonly aaMode?: LookAaMode;
  readonly bloom?: LookBloomPatch;
  readonly grade?: LookGradePatch;
  readonly gtao?: LookGtaoPatch;
  readonly ssao?: LookSsaoPatch;
  readonly contactShadows?: LookContactShadowsPatch;
  readonly godrays?: LookGodraysPatch;
  readonly localVolumetric?: LookLocalVolumetricPatch;
  readonly ssr?: LookSsrPatch;
  readonly gi?: LookGiPatch;
  readonly taa?: LookTaaPatch;
  readonly sharpen?: number;
}

export interface LookDevPatch {
  readonly preset?: LookPresetName;
  readonly sky?: LookSkyPatch;
  readonly sun?: LookSunPatch;
  readonly hemisphere?: LookHemispherePatch;
  readonly ibl?: LookIblPatch;
  readonly fog?: LookFogPatch;
  readonly post?: LookPostPatch;
  readonly probes?: LookProbesPatch;
}

const MIN_SUN_ELEVATION_DEG = -5;
const MAX_SUN_ELEVATION_DEG = 85;
const PRESET_NAME_SET = new Set<string>(LOOK_PRESET_NAMES);

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function clampRange(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
  integer = false,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return normalizeZero(integer ? Math.round(fallback) : fallback);
  }
  const v = integer ? Math.round(value) : value;
  if (v <= min) return normalizeZero(min);
  if (v >= max) return normalizeZero(max);
  return normalizeZero(v);
}

function finiteOr(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return normalizeZero(fallback);
  }
  return normalizeZero(value);
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clampVec3(
  value: unknown,
  min: number,
  max: number,
  fallback: LookVec3,
): LookVec3 {
  if (!Array.isArray(value) || value.length < 3) {
    return Object.freeze([
      clampRange(fallback[0], min, max, fallback[0]),
      clampRange(fallback[1], min, max, fallback[1]),
      clampRange(fallback[2], min, max, fallback[2]),
    ] as const);
  }
  return Object.freeze([
    clampRange(value[0], min, max, fallback[0]),
    clampRange(value[1], min, max, fallback[1]),
    clampRange(value[2], min, max, fallback[2]),
  ] as const);
}

function isLookToneMapping(value: unknown): value is LookToneMapping {
  return value === 'agx' || value === 'aces' || value === 'neutral';
}

function isLookFogMode(value: unknown): value is LookFogMode {
  return value === 'none' || value === 'linear' || value === 'exp2' || value === 'height';
}

function isLookAaMode(value: unknown): value is LookAaMode {
  return (
    value === 'taa' ||
    value === 'taau' ||
    value === 'smaa' ||
    value === 'fxaa' ||
    value === 'none'
  );
}

function isLookBloomMode(value: unknown): value is LookBloomMode {
  return value === 'dual' || value === 'legacy';
}

function isLookGodraysMode(value: unknown): value is 'raymarch' | 'radial' {
  return value === 'raymarch' || value === 'radial';
}

export function isLookPresetName(value: unknown): value is LookPresetName {
  return typeof value === 'string' && PRESET_NAME_SET.has(value);
}

/**
 * Clamps sun elevation to `[-5, 85]` degrees so cascaded shadow lookAt matrices
 * never collapse at the `(0, 1, 0)` zenith singularity.
 */
export function clampSunElevationDeg(deg: number): number {
  if (typeof deg !== 'number' || Number.isNaN(deg)) {
    return 0;
  }
  if (deg <= MIN_SUN_ELEVATION_DEG) return MIN_SUN_ELEVATION_DEG;
  if (deg >= MAX_SUN_ELEVATION_DEG) return MAX_SUN_ELEVATION_DEG;
  return normalizeZero(deg);
}

function formatHex24(rgb24: number): string {
  const clamped = Math.max(0, Math.min(0xffffff, Math.round(rgb24))) >>> 0;
  return `#${clamped.toString(16).padStart(6, '0')}`;
}

function parseStrictHexFallback(fallback: string): string {
  const trimmed = fallback.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1]!;
    const g = trimmed[2]!;
    const b = trimmed[3]!;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return '#ffffff';
}

/**
 * Normalizes a color value (`#rrggbb`, `#rgb`, `0xrrggbb`, numeric `0xrrggbb`,
 * or normalized `[r, g, b]` in `[0, 1]`) into a canonical lowercase `#rrggbb` string.
 */
export function normalizeLookColorHex(
  c: LookColorInput | undefined,
  fallback = '#ffffff',
): string {
  const safeFallback = parseStrictHexFallback(fallback);
  if (c === undefined || c === null) {
    return safeFallback;
  }
  if (typeof c === 'number') {
    if (!Number.isFinite(c)) {
      return safeFallback;
    }
    return formatHex24(c);
  }
  if (typeof c === 'string') {
    const trimmed = c.trim();
    if (trimmed.length === 0) {
      return safeFallback;
    }
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
      return trimmed.toLowerCase();
    }
    if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) {
      return trimmed.slice(0, 7).toLowerCase();
    }
    if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
      const r = trimmed[1]!;
      const g = trimmed[2]!;
      const b = trimmed[3]!;
      return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    if (/^0[xX][0-9a-fA-F]+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed.slice(2), 16);
      return Number.isFinite(parsed) ? formatHex24(parsed) : safeFallback;
    }
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? formatHex24(parsed) : safeFallback;
    }
    return safeFallback;
  }
  if (Array.isArray(c) && c.length >= 3) {
    const rRaw = c[0];
    const gRaw = c[1];
    const bRaw = c[2];
    if (
      typeof rRaw !== 'number' ||
      !Number.isFinite(rRaw) ||
      typeof gRaw !== 'number' ||
      !Number.isFinite(gRaw) ||
      typeof bRaw !== 'number' ||
      !Number.isFinite(bRaw)
    ) {
      return safeFallback;
    }
    const r = Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, rRaw)) * 255)));
    const g = Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, gRaw)) * 255)));
    const b = Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, bRaw)) * 255)));
    return formatHex24((r << 16) | (g << 8) | b);
  }
  return safeFallback;
}

function deepFreezeConfig(cfg: LookDevConfig): LookDevConfig {
  Object.freeze(cfg.sky);
  Object.freeze(cfg.sun);
  Object.freeze(cfg.hemisphere);
  Object.freeze(cfg.ibl);
  Object.freeze(cfg.fog);
  Object.freeze(cfg.post.whiteBalance);
  Object.freeze(cfg.post.bloom);
  Object.freeze(cfg.post.grade.slope);
  Object.freeze(cfg.post.grade.offset);
  Object.freeze(cfg.post.grade.power);
  Object.freeze(cfg.post.grade);
  Object.freeze(cfg.post.gtao);
  if (cfg.post.ssao) Object.freeze(cfg.post.ssao);
  if (cfg.post.contactShadows) Object.freeze(cfg.post.contactShadows);
  if (cfg.post.godrays) Object.freeze(cfg.post.godrays);
  if (cfg.post.localVolumetric) Object.freeze(cfg.post.localVolumetric);
  if (cfg.post.ssr) Object.freeze(cfg.post.ssr);
  if (cfg.post.taa) Object.freeze(cfg.post.taa);
  Object.freeze(cfg.post);
  if (cfg.probes) Object.freeze(cfg.probes);
  return Object.freeze(cfg);
}

const PRESET_FOUNDRY_BREACH: LookDevConfig = deepFreezeConfig({
  preset: 'foundry-breach',
  sky: {
    enabled: false,
    sunElevationDeg: 50,
    sunAzimuthDeg: 46,
    rayleigh: 1.2,
    mieCoefficient: 0.006,
    mieDirectionalG: 0.8,
    cloudCoverage: 0,
    cloudDensity: 0.35,
    cloudElevation: 0.5,
    bakePmrem: false,
  },
  sun: {
    color: '#ffd6a5',
    intensity: 2.6,
    shadowBias: -0.0001,
    shadowNormalBias: 0.025,
    shadowPcss: true,
  },
  hemisphere: {
    skyColor: '#7dd3fc',
    groundColor: '#172030',
    intensity: 0.45,
  },
  ibl: {
    envIntensity: 0.68,
    applyBackground: true,
    backgroundColor: '#070c14',
  },
  fog: {
    mode: 'height',
    color: '#0d1926',
    near: 16,
    far: 185,
    density: 0.014,
    baseHeight: 0,
    heightFalloff: 0.14,
    inscatterColor: '#f59e0b',
    inscatterPower: 6,
    maxOpacity: 0.88,
  },
  post: {
    toneMapping: 'agx',
    exposure: 1.08,
    whiteBalance: [1.02, 1, 0.98],
    bloom: {
      enabled: true,
      strength: 0.32,
      radius: 0.38,
      threshold: 0.88,
      smoothWidth: 0.22,
    },
    grade: {
      slope: [1.02, 1, 0.98],
      offset: [0, 0, 0],
      power: [1.04, 1.03, 1.02],
      saturation: 1.06,
      vignette: 0.18,
      vignetteSmoothness: 0.55,
      lutIntensity: 0,
    },
    gtao: {
      enabled: true,
      radius: 0.38,
      thickness: 1,
      scale: 1,
    },
    godrays: {
      enabled: true,
      intensity: 0.25,
    },
    ssr: {
      enabled: true,
    },
    gi: {
      enabled: true,
    },
    sharpen: 0.15,
  },
  probes: {
    enabled: true,
    intensity: 0.35,
  },
});

const PRESET_GOLDEN_HOUR: LookDevConfig = deepFreezeConfig({
  preset: 'golden-hour',
  sky: {
    enabled: true,
    sunElevationDeg: 14,
    sunAzimuthDeg: 132,
    rayleigh: 2.4,
    mieCoefficient: 0.014,
    mieDirectionalG: 0.86,
    cloudCoverage: 0.35,
    cloudDensity: 0.45,
    cloudElevation: 0.45,
    bakePmrem: true,
  },
  sun: {
    color: '#ffbd7a',
    intensity: 3.1,
    shadowBias: -0.00012,
    shadowNormalBias: 0.028,
    shadowPcss: true,
  },
  hemisphere: {
    skyColor: '#93c5fd',
    groundColor: '#3b2416',
    intensity: 0.58,
  },
  ibl: {
    envIntensity: 0.85,
    applyBackground: true,
  },
  fog: {
    mode: 'height',
    color: '#3b2c2a',
    near: 18,
    far: 240,
    density: 0.012,
    baseHeight: 0,
    heightFalloff: 0.12,
    inscatterColor: '#ffb36b',
    inscatterPower: 8,
    maxOpacity: 0.85,
  },
  post: {
    toneMapping: 'agx',
    exposure: 1.06,
    whiteBalance: [1.04, 1, 0.94],
    bloom: {
      enabled: true,
      strength: 0.36,
      radius: 0.44,
      threshold: 0.85,
      smoothWidth: 0.24,
    },
    grade: {
      slope: [1.03, 1, 0.96],
      offset: [0.005, 0, -0.005],
      power: [1.02, 1, 0.98],
      saturation: 1.12,
      vignette: 0.16,
      vignetteSmoothness: 0.55,
      lutIntensity: 0,
    },
    gtao: {
      enabled: true,
      radius: 0.35,
      thickness: 1,
      scale: 1,
    },
    godrays: {
      enabled: true,
      intensity: 0.38,
    },
    gi: {
      enabled: true,
    },
    sharpen: 0.2,
  },
  probes: {
    enabled: true,
    intensity: 0.28,
  },
});

const PRESET_ALPINE_DAYLIGHT: LookDevConfig = deepFreezeConfig({
  preset: 'alpine-daylight',
  sky: {
    enabled: true,
    sunElevationDeg: 46,
    sunAzimuthDeg: 58,
    rayleigh: 1.35,
    mieCoefficient: 0.0035,
    mieDirectionalG: 0.78,
    cloudCoverage: 0.24,
    cloudDensity: 0.35,
    cloudElevation: 0.6,
    bakePmrem: true,
  },
  sun: {
    color: '#fff7eb',
    intensity: 3.4,
    shadowBias: -0.0001,
    shadowNormalBias: 0.022,
    shadowPcss: true,
  },
  hemisphere: {
    skyColor: '#93c5fd',
    groundColor: '#334155',
    intensity: 0.68,
  },
  ibl: {
    envIntensity: 0.9,
    applyBackground: true,
  },
  fog: {
    mode: 'height',
    color: '#9cc4e8',
    near: 28,
    far: 360,
    density: 0.0045,
    baseHeight: -2,
    heightFalloff: 0.06,
    inscatterColor: '#e0f2fe',
    inscatterPower: 6,
    maxOpacity: 0.75,
  },
  post: {
    toneMapping: 'agx',
    exposure: 1,
    whiteBalance: [0.99, 1, 1.02],
    bloom: {
      enabled: true,
      strength: 0.22,
      radius: 0.32,
      threshold: 0.96,
      smoothWidth: 0.2,
    },
    grade: {
      slope: [1.03, 1.03, 1.04],
      offset: [0, 0, 0],
      power: [1.05, 1.05, 1.05],
      saturation: 1.04,
      vignette: 0.1,
      vignetteSmoothness: 0.6,
      lutIntensity: 0,
    },
    gtao: {
      enabled: true,
      radius: 0.34,
      thickness: 1,
      scale: 1,
    },
  },
});

const PRESET_OVERCAST_NOIR: LookDevConfig = deepFreezeConfig({
  preset: 'overcast-noir',
  sky: {
    enabled: true,
    sunElevationDeg: 28,
    sunAzimuthDeg: 210,
    rayleigh: 0.85,
    mieCoefficient: 0.018,
    mieDirectionalG: 0.62,
    cloudCoverage: 0.86,
    cloudDensity: 0.76,
    cloudElevation: 0.55,
    bakePmrem: true,
  },
  sun: {
    color: '#cbd5e1',
    intensity: 1.45,
    shadowBias: -0.00012,
    shadowNormalBias: 0.03,
    shadowPcss: true,
  },
  hemisphere: {
    skyColor: '#94a3b8',
    groundColor: '#0f172a',
    intensity: 0.72,
  },
  ibl: {
    envIntensity: 0.62,
    applyBackground: true,
  },
  fog: {
    mode: 'height',
    color: '#1e293b',
    near: 10,
    far: 160,
    density: 0.022,
    baseHeight: 0.5,
    heightFalloff: 0.16,
    inscatterColor: '#64748b',
    inscatterPower: 4,
    maxOpacity: 0.92,
  },
  post: {
    toneMapping: 'agx',
    exposure: 0.96,
    whiteBalance: [0.94, 0.98, 1.06],
    bloom: {
      enabled: true,
      strength: 0.24,
      radius: 0.34,
      threshold: 0.9,
      smoothWidth: 0.22,
    },
    grade: {
      slope: [1.14, 1.14, 1.16],
      offset: [-0.02, -0.02, -0.015],
      power: [1.14, 1.13, 1.11],
      saturation: 0.74,
      vignette: 0.32,
      vignetteSmoothness: 0.45,
      lutIntensity: 0,
    },
    gtao: {
      enabled: true,
      radius: 0.42,
      thickness: 1.1,
      scale: 1.1,
    },
  },
});

const PRESET_NEON_CYBER: LookDevConfig = deepFreezeConfig({
  preset: 'neon-cyber',
  sky: {
    enabled: true,
    sunElevationDeg: -2,
    sunAzimuthDeg: 160,
    rayleigh: 3.2,
    mieCoefficient: 0.016,
    mieDirectionalG: 0.84,
    cloudCoverage: 0.42,
    cloudDensity: 0.5,
    cloudElevation: 0.48,
    bakePmrem: true,
  },
  sun: {
    color: '#ff5cc8',
    intensity: 1.6,
    shadowBias: -0.0001,
    shadowNormalBias: 0.025,
    shadowPcss: true,
  },
  hemisphere: {
    skyColor: '#38bdf8',
    groundColor: '#2e1065',
    intensity: 0.65,
  },
  ibl: {
    envIntensity: 0.78,
    applyBackground: true,
    backgroundColor: '#120824',
  },
  fog: {
    mode: 'height',
    color: '#1c1033',
    near: 12,
    far: 190,
    density: 0.018,
    baseHeight: 0,
    heightFalloff: 0.15,
    inscatterColor: '#e879f9',
    inscatterPower: 7,
    maxOpacity: 0.9,
  },
  post: {
    toneMapping: 'aces',
    exposure: 1.12,
    whiteBalance: [1.02, 0.96, 1.06],
    bloom: {
      enabled: true,
      strength: 0.56,
      radius: 0.5,
      threshold: 0.74,
      smoothWidth: 0.25,
    },
    grade: {
      slope: [1.06, 1, 1.08],
      offset: [0.005, -0.005, 0.015],
      power: [1.06, 1.04, 1.02],
      saturation: 1.24,
      vignette: 0.26,
      vignetteSmoothness: 0.5,
      lutIntensity: 0,
    },
    gtao: {
      enabled: true,
      radius: 0.36,
      thickness: 1,
      scale: 1.05,
    },
    ssr: {
      enabled: true,
    },
    gi: {
      enabled: true,
    },
  },
});

const PRESET_STUDIO_CLEAN: LookDevConfig = deepFreezeConfig({
  preset: 'studio-clean',
  sky: {
    enabled: false,
    sunElevationDeg: 52,
    sunAzimuthDeg: 38,
    rayleigh: 1,
    mieCoefficient: 0.004,
    mieDirectionalG: 0.78,
    cloudCoverage: 0,
    cloudDensity: 0.3,
    cloudElevation: 0.5,
    bakePmrem: false,
  },
  sun: {
    color: '#fffdf8',
    intensity: 2.85,
    shadowBias: -0.0001,
    shadowNormalBias: 0.02,
    shadowPcss: true,
  },
  hemisphere: {
    skyColor: '#e2e8f0',
    groundColor: '#334155',
    intensity: 0.85,
  },
  ibl: {
    envIntensity: 0.95,
    applyBackground: true,
    backgroundColor: '#1a202c',
  },
  fog: {
    mode: 'linear',
    color: '#1a202c',
    near: 80,
    far: 320,
    density: 0.002,
    baseHeight: 0,
    heightFalloff: 0.1,
    inscatterColor: '#e2e8f0',
    inscatterPower: 4,
    maxOpacity: 0.35,
  },
  post: {
    toneMapping: 'neutral',
    exposure: 1.04,
    whiteBalance: [1, 1, 1],
    bloom: {
      enabled: true,
      strength: 0.16,
      radius: 0.28,
      threshold: 0.98,
      smoothWidth: 0.2,
    },
    grade: {
      slope: [1, 1, 1],
      offset: [0, 0, 0],
      power: [1, 1, 1],
      saturation: 1.02,
      vignette: 0.06,
      vignetteSmoothness: 0.65,
      lutIntensity: 0,
    },
    gtao: {
      enabled: true,
      radius: 0.32,
      thickness: 0.95,
      scale: 0.95,
    },
  },
});

export const LOOK_DEV_PRESETS: Readonly<Record<LookPresetName, LookDevConfig>> = Object.freeze({
  'foundry-breach': PRESET_FOUNDRY_BREACH,
  'golden-hour': PRESET_GOLDEN_HOUR,
  'alpine-daylight': PRESET_ALPINE_DAYLIGHT,
  'overcast-noir': PRESET_OVERCAST_NOIR,
  'neon-cyber': PRESET_NEON_CYBER,
  'studio-clean': PRESET_STUDIO_CLEAN,
});

function sanitizeConfig(cfg: LookDevConfig): LookDevConfig {
  return mergePatchOntoBase(cfg, cfg, true);
}

function mergeOptionalNumber(
  patchObj: unknown,
  seedObj: unknown,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number | undefined {
  const p = patchObj && typeof patchObj === 'object' ? (patchObj as Record<string, unknown>) : undefined;
  const s = seedObj && typeof seedObj === 'object' ? (seedObj as Record<string, unknown>) : undefined;
  const hasS = Boolean(s && key in s && s[key] !== undefined);
  if (p && key in p && p[key] !== undefined) {
    return clampRange(p[key], min, max, hasS ? finiteOr(s![key], fallback) : fallback);
  }
  if (hasS) {
    return clampRange(s![key], min, max, fallback);
  }
  return undefined;
}

type OptionalFieldBound =
  | readonly [number, number, number]
  | readonly [number, number, number, boolean];

function mergeOptionalFields<T extends object>(
  patch: T | undefined,
  seed: T | undefined,
  bounds: Readonly<Record<string, OptionalFieldBound>>,
): T | undefined {
  const p = patch && typeof patch === 'object' ? (patch as Record<string, unknown>) : undefined;
  const s = seed && typeof seed === 'object' ? (seed as Record<string, unknown>) : undefined;
  if (!p && !s) return undefined;
  const out: Record<string, unknown> = {};
  const enabled = typeof p?.enabled === 'boolean' ? p.enabled : typeof s?.enabled === 'boolean' ? s.enabled : undefined;
  if (enabled !== undefined) out.enabled = enabled;
  for (const [k, [min, max, def, integer]] of Object.entries(bounds)) {
    const hasP = Boolean(p && k in p && p[k] !== undefined);
    const hasS = Boolean(s && k in s && s[k] !== undefined);
    if (hasP) {
      out[k] = clampRange(p![k], min, max, hasS ? finiteOr(s![k], def) : def, Boolean(integer));
    } else if (hasS) {
      out[k] = clampRange(s![k], min, max, def, Boolean(integer));
    }
  }
  return Object.keys(out).length > 0 ? (out as T) : undefined;
}

const SSAO_BOUNDS = {
  radius: [0.05, 5, 0.5],
  intensity: [0, 4, 1],
  bias: [0, 1, 0.025],
} as const;

const CONTACT_SHADOW_BOUNDS = {
  maxDistance: [0.02, 5, 0.32],
  thickness: [0.002, 1, 0.035],
  intensity: [0, 4, 1],
} as const;

const GODRAYS_BOUNDS = {
  intensity: [0, 10, 1],
  maxDistance: [1, 500, 90],
  mieG: [-0.99, 0.99, 0.76],
  fogDensity: [0, 1, 0.018],
} as const;

const LOCAL_VOLUMETRIC_BOUNDS = {
  intensity: [0, 10, 1],
  fogDensity: [0, 1, 0.018],
  maxDistance: [1, 500, 90],
} as const;

const SSR_BOUNDS = {
  intensity: [0.0, 2.0, 1.0],
  maxDistance: [1.0, 100.0, 24.0],
  maxRoughness: [0.05, 0.75, 0.48],
  thickness: [0.02, 2.0, 0.18],
  maxSteps: [8, 48, 28, true],
} as const;

const GI_BOUNDS = {
  intensity: [0.0, 3.0, 1.0],
  radius: [0.25, 16.0, 3.5],
  thickness: [0.05, 4.0, 0.65],
  slices: [1, 4, 2, true],
  steps: [2, 8, 4, true],
  backfaceLighting: [0.0, 1.0, 0.15],
  maxLuminance: [1.0, 16.0, 6.0],
  temporalAlpha: [0.04, 1.0, 0.12],
} as const;

const PROBES_BOUNDS = {
  intensity: [0, 4, 0.35],
  ssilvbBalance: [0, 1, 0.6],
} as const;

function mergePatchOntoBase(
  patch: LookDevPatch | null | undefined,
  seed: LookDevConfig,
  preserveSeedPreset: boolean,
): LookDevConfig {
  const skyPatch = patch?.sky;
  const sunPatch = patch?.sun;
  const hemiPatch = patch?.hemisphere;
  const iblPatch = patch?.ibl;
  const fogPatch = patch?.fog;
  const postPatch = patch?.post;
  const bloomPatch = postPatch?.bloom;
  const gradePatch = postPatch?.grade;
  const gtaoPatch = postPatch?.gtao;

  const resolvedPreset = isLookPresetName(patch?.preset)
    ? patch.preset
    : preserveSeedPreset
      ? (isLookPresetName(seed.preset) ? seed.preset : undefined)
      : (isLookPresetName(seed.preset) ? seed.preset : undefined);

  const fogNear = clampRange(fogPatch?.near, 0, 100_000, seed.fog.near);
  const fogFarFallback = Math.max(seed.fog.far, fogNear + 0.01);
  const fogFar = clampRange(fogPatch?.far, fogNear + 0.01, 100_000, fogFarFallback);
  const legacyFogType = (fogPatch as { type?: unknown } | undefined)?.type;
  const fogModeCandidate = fogPatch?.mode ?? legacyFogType;
  const fogMode: LookFogMode = isLookFogMode(fogModeCandidate)
    ? fogModeCandidate
    : seed.fog.mode;

  const toneCandidate = postPatch?.toneMapping;
  const toneMapping: LookToneMapping = isLookToneMapping(toneCandidate)
    ? toneCandidate
    : seed.post.toneMapping;
  const aaMode: LookAaMode | undefined = isLookAaMode(postPatch?.aaMode)
    ? postPatch.aaMode
    : isLookAaMode(seed.post.aaMode)
      ? seed.post.aaMode
      : undefined;
  const bloomMode: LookBloomMode | undefined = isLookBloomMode(bloomPatch?.mode)
    ? bloomPatch.mode
    : isLookBloomMode(seed.post.bloom.mode)
      ? seed.post.bloom.mode
      : undefined;
  const ssao = mergeOptionalFields<LookSsaoPatch>(postPatch?.ssao, seed.post.ssao, SSAO_BOUNDS);
  const contactShadows = mergeOptionalFields<LookContactShadowsPatch>(
    postPatch?.contactShadows,
    seed.post.contactShadows,
    CONTACT_SHADOW_BOUNDS,
  );
  const godraysBase = mergeOptionalFields<LookGodraysPatch>(
    postPatch?.godrays,
    seed.post.godrays,
    GODRAYS_BOUNDS,
  );
  const rawGodraysMode = postPatch?.godrays?.mode ?? seed.post.godrays?.mode;
  const godraysMode = isLookGodraysMode(rawGodraysMode) ? rawGodraysMode : undefined;
  const godrays: LookGodraysPatch | undefined =
    godraysBase !== undefined || godraysMode !== undefined
      ? {
          ...(godraysBase ?? {}),
          ...(godraysMode !== undefined ? { mode: godraysMode } : {}),
        }
      : undefined;
  const localVolumetric = mergeOptionalFields<LookLocalVolumetricPatch>(
    postPatch?.localVolumetric,
    seed.post.localVolumetric,
    LOCAL_VOLUMETRIC_BOUNDS,
  );
  const ssr = mergeOptionalFields<LookSsrPatch>(
    postPatch?.ssr,
    seed.post.ssr,
    SSR_BOUNDS,
  );
  const gi = mergeOptionalFields<LookGiPatch>(
    postPatch?.gi,
    seed.post.gi,
    GI_BOUNDS,
  );
  const taaDefaultScale = aaMode === 'taau' ? 0.75 : 1.0;
  const taaDefaultHistoryWeight = aaMode === 'taau' ? 0.04 : 0.08;
  const taaScaleCandidate =
    postPatch?.taa?.renderScale !== undefined
      ? clampRange(
          postPatch.taa.renderScale,
          0.67,
          1.0,
          seed.post.taa?.renderScale !== undefined
            ? finiteOr(seed.post.taa.renderScale, taaDefaultScale)
            : taaDefaultScale,
        )
      : seed.post.taa?.renderScale !== undefined
        ? clampRange(seed.post.taa.renderScale, 0.67, 1.0, taaDefaultScale)
        : taaDefaultScale;
  const taaAutoMipBias = clampRange(
    -Math.log2(1 / taaScaleCandidate) - 0.5,
    -1.5,
    0.0,
    -0.5,
  );
  const taa = mergeOptionalFields<LookTaaPatch>(postPatch?.taa, seed.post.taa, {
    renderScale: [0.67, 1.0, taaDefaultScale],
    historyWeight: [0.02, 0.5, taaDefaultHistoryWeight],
    mipBias: [-1.5, 0.0, taaAutoMipBias],
  });
  const probes = mergeOptionalFields<LookProbesPatch>(
    patch?.probes,
    seed.probes,
    PROBES_BOUNDS,
  );

  const shadowPcss: boolean | undefined =
    typeof sunPatch?.shadowPcss === 'boolean'
      ? sunPatch.shadowPcss
      : typeof seed.sun.shadowPcss === 'boolean'
        ? seed.sun.shadowPcss
        : undefined;
  const shadowLightSize = mergeOptionalNumber(
    sunPatch,
    seed.sun,
    'shadowLightSize',
    0.0,
    0.08,
    0.02,
  );
  const shadowPcssMaxTexels = mergeOptionalNumber(
    sunPatch,
    seed.sun,
    'shadowPcssMaxTexels',
    2.0,
    16.0,
    10.0,
  );
  const sharpen = mergeOptionalNumber(postPatch, seed.post, 'sharpen', 0, 1, 0);

  let backgroundColor: string | undefined = seed.ibl.backgroundColor
    ? normalizeLookColorHex(seed.ibl.backgroundColor)
    : undefined;
  if (iblPatch && 'backgroundColor' in iblPatch) {
    const rawBg = iblPatch.backgroundColor as unknown;
    if (rawBg === null || rawBg === '') {
      backgroundColor = undefined;
    } else if (rawBg !== undefined) {
      backgroundColor = normalizeLookColorHex(
        iblPatch.backgroundColor,
        backgroundColor ?? '#000000',
      );
    }
  }

  let lutUrl: string | undefined =
    typeof seed.post.grade.lutUrl === 'string' && seed.post.grade.lutUrl.trim().length > 0
      ? seed.post.grade.lutUrl.trim()
      : undefined;
  if (gradePatch && 'lutUrl' in gradePatch) {
    const rawLut = gradePatch.lutUrl as unknown;
    if (rawLut === null || (typeof rawLut === 'string' && rawLut.trim().length === 0)) {
      lutUrl = undefined;
    } else if (typeof rawLut === 'string') {
      lutUrl = rawLut.trim();
    }
  }

  const sunElevRaw =
    skyPatch && typeof skyPatch.sunElevationDeg === 'number'
      ? skyPatch.sunElevationDeg
      : seed.sky.sunElevationDeg;

  const out: LookDevConfig = {
    ...(resolvedPreset !== undefined ? { preset: resolvedPreset } : {}),
    sky: {
      enabled: boolOr(skyPatch?.enabled, seed.sky.enabled),
      sunElevationDeg: clampSunElevationDeg(sunElevRaw),
      sunAzimuthDeg: finiteOr(skyPatch?.sunAzimuthDeg, seed.sky.sunAzimuthDeg),
      rayleigh: clampRange(skyPatch?.rayleigh, 0, 20, seed.sky.rayleigh),
      mieCoefficient: clampRange(skyPatch?.mieCoefficient, 0, 0.2, seed.sky.mieCoefficient),
      mieDirectionalG: clampRange(skyPatch?.mieDirectionalG, 0, 0.999, seed.sky.mieDirectionalG),
      cloudCoverage: clampRange(skyPatch?.cloudCoverage, 0, 1, seed.sky.cloudCoverage),
      cloudDensity: clampRange(skyPatch?.cloudDensity, 0, 1, seed.sky.cloudDensity),
      cloudElevation: clampRange(skyPatch?.cloudElevation, 0, 1, seed.sky.cloudElevation),
      bakePmrem: boolOr(skyPatch?.bakePmrem, seed.sky.bakePmrem),
    },
    sun: {
      color: normalizeLookColorHex(sunPatch?.color, seed.sun.color),
      intensity: clampRange(sunPatch?.intensity, 0, 20, seed.sun.intensity),
      shadowBias: clampRange(sunPatch?.shadowBias, -0.05, 0.05, seed.sun.shadowBias),
      shadowNormalBias: clampRange(
        sunPatch?.shadowNormalBias,
        0,
        0.5,
        seed.sun.shadowNormalBias,
      ),
      ...(shadowPcss !== undefined ? { shadowPcss } : {}),
      ...(shadowLightSize !== undefined ? { shadowLightSize } : {}),
      ...(shadowPcssMaxTexels !== undefined ? { shadowPcssMaxTexels } : {}),
    },
    hemisphere: {
      skyColor: normalizeLookColorHex(hemiPatch?.skyColor, seed.hemisphere.skyColor),
      groundColor: normalizeLookColorHex(hemiPatch?.groundColor, seed.hemisphere.groundColor),
      intensity: clampRange(hemiPatch?.intensity, 0, 10, seed.hemisphere.intensity),
    },
    ibl: {
      envIntensity: clampRange(iblPatch?.envIntensity, 0, 10, seed.ibl.envIntensity),
      applyBackground: boolOr(iblPatch?.applyBackground, seed.ibl.applyBackground),
      ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    },
    fog: {
      mode: fogMode,
      color: normalizeLookColorHex(fogPatch?.color, seed.fog.color),
      near: fogNear,
      far: fogFar,
      density: clampRange(fogPatch?.density, 0, 1, seed.fog.density),
      baseHeight: clampRange(fogPatch?.baseHeight, -10_000, 10_000, seed.fog.baseHeight),
      heightFalloff: clampRange(fogPatch?.heightFalloff, 0, 10, seed.fog.heightFalloff),
      inscatterColor: normalizeLookColorHex(
        fogPatch?.inscatterColor,
        seed.fog.inscatterColor,
      ),
      inscatterPower: clampRange(fogPatch?.inscatterPower, 1, 64, seed.fog.inscatterPower),
      maxOpacity: clampRange(fogPatch?.maxOpacity, 0, 1, seed.fog.maxOpacity),
    },
    post: {
      toneMapping,
      exposure: clampRange(postPatch?.exposure, 0.05, 10, seed.post.exposure),
      whiteBalance: clampVec3(postPatch?.whiteBalance, 0.1, 4, seed.post.whiteBalance),
      ...(aaMode !== undefined ? { aaMode } : {}),
      bloom: {
        enabled: boolOr(bloomPatch?.enabled, seed.post.bloom.enabled),
        ...(bloomMode !== undefined ? { mode: bloomMode } : {}),
        strength: clampRange(bloomPatch?.strength, 0, 4, seed.post.bloom.strength),
        radius: clampRange(bloomPatch?.radius, 0, 1, seed.post.bloom.radius),
        threshold: clampRange(bloomPatch?.threshold, 0, 10, seed.post.bloom.threshold),
        smoothWidth: clampRange(bloomPatch?.smoothWidth, 0.001, 2, seed.post.bloom.smoothWidth),
      },
      grade: {
        slope: clampVec3(gradePatch?.slope, 0, 4, seed.post.grade.slope),
        offset: clampVec3(gradePatch?.offset, -1, 1, seed.post.grade.offset),
        power: clampVec3(gradePatch?.power, 0.1, 4, seed.post.grade.power),
        saturation: clampRange(gradePatch?.saturation, 0, 3, seed.post.grade.saturation),
        vignette: clampRange(gradePatch?.vignette, 0, 1, seed.post.grade.vignette),
        vignetteSmoothness: clampRange(
          gradePatch?.vignetteSmoothness,
          0.05,
          1,
          seed.post.grade.vignetteSmoothness,
        ),
        ...(lutUrl !== undefined ? { lutUrl } : {}),
        lutIntensity: clampRange(gradePatch?.lutIntensity, 0, 1, seed.post.grade.lutIntensity),
      },
      gtao: {
        enabled: boolOr(gtaoPatch?.enabled, seed.post.gtao.enabled),
        radius: clampRange(gtaoPatch?.radius, 0.01, 10, seed.post.gtao.radius),
        thickness: clampRange(gtaoPatch?.thickness, 0.01, 10, seed.post.gtao.thickness),
        scale: clampRange(gtaoPatch?.scale, 0, 4, seed.post.gtao.scale),
      },
      ...(ssao !== undefined ? { ssao } : {}),
      ...(contactShadows !== undefined ? { contactShadows } : {}),
      ...(godrays !== undefined ? { godrays } : {}),
      ...(localVolumetric !== undefined ? { localVolumetric } : {}),
      ...(ssr !== undefined ? { ssr } : {}),
      ...(gi !== undefined ? { gi } : {}),
      ...(taa !== undefined ? { taa } : {}),
      ...(sharpen !== undefined ? { sharpen } : {}),
    },
    ...(probes !== undefined ? { probes } : {}),
  };

  return deepFreezeConfig(out);
}

/**
 * Resolves a `LookDevPatch` onto an optional `base` config (or `foundry-breach` preset).
 * If `patch.preset` names a known preset, that preset replaces the base before applying
 * explicit `sky/sun/hemisphere/ibl/fog/post` overrides, clamping bounds and normalizing colors.
 */
export function resolveLookDev(
  patch?: LookDevPatch | null,
  base?: LookDevConfig,
): LookDevConfig {
  const defaultBase = base ? sanitizeConfig(base) : LOOK_DEV_PRESETS['foundry-breach'];
  if (!patch) {
    return defaultBase;
  }
  const seed = isLookPresetName(patch.preset)
    ? LOOK_DEV_PRESETS[patch.preset]
    : defaultBase;
  return mergePatchOntoBase(patch, seed, false);
}

/**
 * Emits a clean plain-JSON `.gscene.json` `environment` object suitable for
 * Inspector "Copy .gscene.json" and round-tripping through `resolveLookDev()`.
 */
export function serializeLookDevToGSceneEnvironment(
  cfg: LookDevConfig,
): Record<string, unknown> {
  const c = sanitizeConfig(cfg);
  return {
    ...(c.preset !== undefined ? { preset: c.preset } : {}),
    sky: {
      enabled: c.sky.enabled,
      sunElevationDeg: c.sky.sunElevationDeg,
      sunAzimuthDeg: c.sky.sunAzimuthDeg,
      rayleigh: c.sky.rayleigh,
      mieCoefficient: c.sky.mieCoefficient,
      mieDirectionalG: c.sky.mieDirectionalG,
      cloudCoverage: c.sky.cloudCoverage,
      cloudDensity: c.sky.cloudDensity,
      cloudElevation: c.sky.cloudElevation,
      bakePmrem: c.sky.bakePmrem,
    },
    sun: {
      color: c.sun.color,
      intensity: c.sun.intensity,
      shadowBias: c.sun.shadowBias,
      shadowNormalBias: c.sun.shadowNormalBias,
      ...(c.sun.shadowPcss !== undefined ? { shadowPcss: c.sun.shadowPcss } : {}),
      ...(c.sun.shadowLightSize !== undefined
        ? { shadowLightSize: c.sun.shadowLightSize }
        : {}),
      ...(c.sun.shadowPcssMaxTexels !== undefined
        ? { shadowPcssMaxTexels: c.sun.shadowPcssMaxTexels }
        : {}),
    },
    hemisphere: {
      skyColor: c.hemisphere.skyColor,
      groundColor: c.hemisphere.groundColor,
      intensity: c.hemisphere.intensity,
    },
    ibl: {
      envIntensity: c.ibl.envIntensity,
      applyBackground: c.ibl.applyBackground,
      ...(c.ibl.backgroundColor !== undefined
        ? { backgroundColor: c.ibl.backgroundColor }
        : {}),
    },
    fog: {
      mode: c.fog.mode,
      color: c.fog.color,
      near: c.fog.near,
      far: c.fog.far,
      density: c.fog.density,
      baseHeight: c.fog.baseHeight,
      heightFalloff: c.fog.heightFalloff,
      inscatterColor: c.fog.inscatterColor,
      inscatterPower: c.fog.inscatterPower,
      maxOpacity: c.fog.maxOpacity,
    },
    post: {
      toneMapping: c.post.toneMapping,
      exposure: c.post.exposure,
      whiteBalance: [c.post.whiteBalance[0], c.post.whiteBalance[1], c.post.whiteBalance[2]],
      ...(c.post.aaMode !== undefined ? { aaMode: c.post.aaMode } : {}),
      bloom: {
        enabled: c.post.bloom.enabled,
        ...(c.post.bloom.mode !== undefined ? { mode: c.post.bloom.mode } : {}),
        strength: c.post.bloom.strength,
        radius: c.post.bloom.radius,
        threshold: c.post.bloom.threshold,
        smoothWidth: c.post.bloom.smoothWidth,
      },
      grade: {
        slope: [
          c.post.grade.slope[0],
          c.post.grade.slope[1],
          c.post.grade.slope[2],
        ],
        offset: [
          c.post.grade.offset[0],
          c.post.grade.offset[1],
          c.post.grade.offset[2],
        ],
        power: [
          c.post.grade.power[0],
          c.post.grade.power[1],
          c.post.grade.power[2],
        ],
        saturation: c.post.grade.saturation,
        vignette: c.post.grade.vignette,
        vignetteSmoothness: c.post.grade.vignetteSmoothness,
        ...(c.post.grade.lutUrl !== undefined ? { lutUrl: c.post.grade.lutUrl } : {}),
        lutIntensity: c.post.grade.lutIntensity,
      },
      gtao: {
        enabled: c.post.gtao.enabled,
        radius: c.post.gtao.radius,
        thickness: c.post.gtao.thickness,
        scale: c.post.gtao.scale,
      },
      ...(c.post.ssao !== undefined ? { ssao: { ...c.post.ssao } } : {}),
      ...(c.post.contactShadows !== undefined
        ? { contactShadows: { ...c.post.contactShadows } }
        : {}),
      ...(c.post.godrays !== undefined ? { godrays: { ...c.post.godrays } } : {}),
      ...(c.post.localVolumetric !== undefined
        ? { localVolumetric: { ...c.post.localVolumetric } }
        : {}),
      ...(c.post.ssr !== undefined ? { ssr: { ...c.post.ssr } } : {}),
      ...(c.post.gi !== undefined ? { gi: { ...c.post.gi } } : {}),
      ...(c.post.taa !== undefined ? { taa: { ...c.post.taa } } : {}),
      ...(c.post.sharpen !== undefined ? { sharpen: c.post.sharpen } : {}),
    },
    ...(c.probes !== undefined ? { probes: { ...c.probes } } : {}),
  };
}
