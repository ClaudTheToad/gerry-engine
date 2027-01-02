import { DEBUG_MASK_ALL } from '@gerry-engine/abi';

export type EngineRunMode = 'stress' | 'slice' | 'horde';
export type EngineDifficultyPreset = 'story' | 'normal' | 'stress' | 'mobile';
export type EngineFlagsQualityPreset = 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';
export type EngineFlagsAiQualityTier = 'mobile' | 'balanced' | 'desktop' | 'ultra' | 'auto';
export type EngineFlagsPolishGovernorMode = 'off' | 'auto-mobile-only' | 'auto-all';

export interface ParsedEngineUrlFlags {
  readonly forceWebGL: boolean;
  readonly forceModeB: boolean;
  readonly forceSimd128: boolean;
  readonly quality: EngineFlagsQualityPreset;
  readonly aiQuality: EngineFlagsAiQualityTier;
  readonly disablePostProcessing: boolean;
  readonly disableHud: boolean;
  readonly noBoot: boolean;
  readonly mode: EngineRunMode;
  readonly difficulty: EngineDifficultyPreset;
  readonly seed: number | null;
  readonly nav: boolean;
  readonly navdebug: boolean;
  readonly debugDraw: boolean;
  readonly debugMask: number;
  readonly debug: string | null;
  readonly replay: string | null;
  readonly e2e: boolean;
  readonly inspector: boolean;
  readonly lockCull: boolean;
  readonly polish: boolean;
  readonly governor: EngineFlagsPolishGovernorMode;
}

export function parseEngineUrlFlags(search = ''): ParsedEngineUrlFlags {
  const params = new URLSearchParams(search);
  const flag = (key: string): boolean => {
    const val = params.get(key);
    return val === '1' || val === 'true';
  };
  const presetRaw = (params.get('preset') ?? '120hz').toLowerCase();
  const quality: EngineFlagsQualityPreset =
    presetRaw === 'high' || presetRaw === 'high-60hz' || presetRaw === 'ultra'
      ? 'high-60hz'
      : presetRaw === 'mobile' || presetRaw === 'mobile-balanced'
        ? 'mobile-balanced'
        : 'competitive-120hz';

  const aiQualityRaw = (params.get('aiQuality') ?? params.get('ai_quality') ?? '').toLowerCase();
  let aiQuality: EngineFlagsAiQualityTier = 'auto';
  if (
    aiQualityRaw === 'mobile' ||
    aiQualityRaw === 'balanced' ||
    aiQualityRaw === 'desktop' ||
    aiQualityRaw === 'ultra' ||
    aiQualityRaw === 'auto'
  ) {
    aiQuality = aiQualityRaw;
  } else if (params.has('preset')) {
    if (presetRaw === 'mobile' || presetRaw === 'mobile-balanced') {
      aiQuality = 'mobile';
    } else if (presetRaw === 'ultra' || presetRaw === '9950x3d') {
      aiQuality = 'ultra';
    } else if (presetRaw === 'high' || presetRaw === 'high-60hz' || presetRaw === 'desktop') {
      aiQuality = 'desktop';
    } else if (presetRaw === 'balanced') {
      aiQuality = 'balanced';
    }
  }

  const modeRaw = (params.get('mode') ?? 'stress').toLowerCase();
  const mode: EngineRunMode =
    modeRaw === 'slice' ? 'slice' : modeRaw === 'horde' ? 'horde' : 'stress';

  const diffRaw = (params.get('difficulty') ?? 'normal').toLowerCase();
  const difficulty: EngineDifficultyPreset =
    diffRaw === 'story' || diffRaw === 'stress' || diffRaw === 'mobile' ? diffRaw : 'normal';

  const seedRaw = params.get('seed');
  let seed: number | null = null;
  if (seedRaw !== null && seedRaw.trim() !== '') {
    const parsed = Number(seedRaw);
    if (Number.isInteger(parsed) && parsed >= 0) {
      seed = parsed >>> 0;
    }
  }

  const debugRaw = params.get('debug');
  const debugDraw =
    flag('debugDraw') || (debugRaw !== null && debugRaw.toLowerCase().split(',').includes('ai'));
  const maskRaw = params.get('debugMask');
  let debugMask: number = DEBUG_MASK_ALL;
  if (maskRaw !== null && maskRaw.trim() !== '') {
    const parsedMask = Number(maskRaw);
    if (Number.isFinite(parsedMask) && parsedMask >= 0) {
      debugMask = parsedMask >>> 0;
    }
  }

  const polishRaw = (params.get('polish') ?? '').toLowerCase();
  const polish = polishRaw !== '0' && polishRaw !== 'off' && polishRaw !== 'false';

  const governorRaw = (params.get('governor') ?? '').toLowerCase();
  let governor: EngineFlagsPolishGovernorMode = 'auto-mobile-only';
  if (governorRaw === 'off' || governorRaw === '0' || governorRaw === 'false') {
    governor = 'off';
  } else if (governorRaw === 'all' || governorRaw === 'auto-all') {
    governor = 'auto-all';
  } else if (governorRaw === 'mobile' || governorRaw === 'auto-mobile-only') {
    governor = 'auto-mobile-only';
  }

  return {
    forceWebGL: flag('forceWebGL'),
    forceModeB: flag('forceModeB'),
    forceSimd128: flag('forceSimd128'),
    quality,
    aiQuality,
    disablePostProcessing: flag('noPost'),
    disableHud: flag('noHud'),
    noBoot: flag('noBoot'),
    mode,
    difficulty,
    seed,
    nav: flag('nav'),
    navdebug: flag('navdebug'),
    debugDraw,
    debugMask,
    debug: debugRaw,
    replay: params.get('replay'),
    e2e: flag('e2e'),
    inspector: flag('inspector'),
    lockCull: flag('lockCull'),
    polish,
    governor,
  };
}

const DOCUMENT_FILE_EXT_RE = /\.(?:html?|xhtml|php|aspx?)$/i;

export function normalizeDirectoryHref(rawHref: string): string {
  const url = new URL(rawHref);
  url.search = '';
  url.hash = '';
  const lastSeg = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
  if (DOCUMENT_FILE_EXT_RE.test(lastSeg)) {
    url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);
  } else if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url.href;
}

/**
 * Resolves a base-aware absolute Wasm directory URL safe for subpath deployments
 * (including dotted repo subpaths like `/my.game` without a trailing slash)
 * and Dedicated Workers bundled under `/assets/`.
 */
export function resolveWasmBaseUrl(
  win: Window,
  explicit?: string,
  baseUrl?: string,
): string {
  const originHref = win.location?.href ?? 'http://localhost/';
  const pageDirHref = normalizeDirectoryHref(originHref);
  if (explicit) {
    return new URL(explicit, pageDirHref).href.replace(/\/+$/, '');
  }
  const viteBase =
    baseUrl ??
    (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ??
    './';
  const resolvedBase = new URL(viteBase, pageDirHref).href;
  const baseDirHref = resolvedBase.endsWith('/') ? resolvedBase : `${resolvedBase}/`;
  return new URL('wasm', baseDirHref).href.replace(/\/+$/, '');
}

/**
 * Resolves an optional scene URL (`.gcol` or `.gscene.json`) against the Main Thread page
 * directory URL so relative paths such as `/scenes/foundry.gscene.json` or `./scenes/...`
 * keep their origin and directory prefix when forwarded into Dedicated Workers.
 */
export function resolveSceneUrl(
  win: Pick<Window, 'location'> | undefined,
  explicit?: string,
): string | undefined {
  if (!explicit) return undefined;
  if (/^(?:data:|blob:|https?:)/i.test(explicit)) {
    return explicit;
  }
  const rawLoc = win?.location?.href;
  const originHref =
    rawLoc && rawLoc !== 'about:blank' && /^https?:/i.test(rawLoc)
      ? rawLoc
      : 'http://localhost/';
  const pageDirHref = normalizeDirectoryHref(originHref);
  try {
    return new URL(explicit, pageDirHref).href;
  } catch {
    return explicit;
  }
}
