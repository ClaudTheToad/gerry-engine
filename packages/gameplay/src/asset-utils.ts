import type { EngineAudioUploadRequest, EngineGameHostContext } from '@gerry-engine/runtime';
import type { ResolvedManifestTables } from './manifest';
import type { SceneBundleAssetResolver } from './scene-bundle';
import type { GameManifest, ShapeMaterialSpec, SoundSource } from './types';

export interface DisposableHandle {
  dispose?(): void;
}

const SURFACE_AND_FX_KEYS = [
  'materialPreset',
  'antiTiling',
  'specularAa',
  'diffuseRoughness',
  'microDetail',
  'microDetailScale',
  'microDetailStrength',
  'curvatureWear',
  'curvatureWearStrength',
  'cavityAoStrength',
  'macroBreakup',
  'fxMode',
  'dissolveScale',
] as const;

export function pickSurfaceAndFxMaterialFields(
  primary?: Partial<ShapeMaterialSpec>,
  fallback?: Partial<ShapeMaterialSpec>,
): Partial<ShapeMaterialSpec> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < SURFACE_AND_FX_KEYS.length; i++) {
    const key = SURFACE_AND_FX_KEYS[i]!;
    const val = primary?.[key] !== undefined ? primary[key] : fallback?.[key];
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out as Partial<ShapeMaterialSpec>;
}

export function resolveAssetUrl(rawUrl: string, baseUrl?: string): string {
  if (/^(?:data:|blob:|https?:)/i.test(rawUrl)) {
    return rawUrl;
  }
  const locHref =
    typeof globalThis.location === 'object' &&
    typeof globalThis.location?.href === 'string' &&
    /^https?:/i.test(globalThis.location.href)
      ? globalThis.location.href
      : undefined;
  if (baseUrl) {
    try {
      const absBase = /^(?:data:|blob:|https?:)/i.test(baseUrl)
        ? baseUrl
        : locHref
          ? new URL(baseUrl, locHref).href
          : new URL(baseUrl, 'http://__rel__/').href;
      const resolved = new URL(rawUrl, absBase);
      if (
        !locHref &&
        !/^(?:data:|blob:|https?:)/i.test(baseUrl) &&
        resolved.origin === 'http://__rel__'
      ) {
        return `${resolved.pathname}${resolved.search}${resolved.hash}`;
      }
      return resolved.href;
    } catch {
      return rawUrl;
    }
  }
  if (locHref) {
    try {
      return new URL(rawUrl, locHref).href;
    } catch {
      return rawUrl;
    }
  }
  return rawUrl;
}

export function parseColorHex(
  color: number | string | readonly [number, number, number] | undefined,
): number | undefined {
  if (color === undefined) return undefined;
  if (typeof color === 'number') return color >>> 0;
  if (typeof color === 'string') {
    const trimmed = color.trim();
    if (trimmed.startsWith('#')) {
      return Number.parseInt(trimmed.slice(1), 16) >>> 0;
    }
    if (trimmed.startsWith('0x') || trimmed.startsWith('0X')) {
      return Number.parseInt(trimmed.slice(2), 16) >>> 0;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed >>> 0 : undefined;
  }
  const r = Math.max(0, Math.min(255, Math.round(color[0] * 255)));
  const g = Math.max(0, Math.min(255, Math.round(color[1] * 255)));
  const b = Math.max(0, Math.min(255, Math.round(color[2] * 255)));
  return ((r << 16) | (g << 8) | b) >>> 0;
}

/**
 * Converts declared `manifest.sounds` (`id = 8..511`) into `EngineAudioUploadRequest`s
 * and uploads them via `ctx.uploadSounds` (supporting `.gab` and WAV/OGG/MP3 in Mode A & Mode B).
 */
export async function uploadSoundManifestEntries(
  ctx: EngineGameHostContext,
  soundsManifest: Readonly<Record<string, SoundSource>> | undefined,
  soundIds: Readonly<Record<string, number>>,
  baseUrl?: string,
  bundle?: SceneBundleAssetResolver | null,
): Promise<void> {
  if (!soundsManifest || !ctx.uploadSounds) return;
  const requests: EngineAudioUploadRequest[] = [];
  for (const [key, src] of Object.entries(soundsManifest)) {
    const assetId = soundIds[key];
    if (assetId === undefined) continue;
    const urlRaw = typeof src === 'string' ? src : src.url;
    const loopStartFrame = typeof src === 'object' ? src.loopStartFrame : undefined;
    const loopEndFrame = typeof src === 'object' ? src.loopEndFrame : undefined;
    const resolvedUrl = resolveAssetUrl(urlRaw, baseUrl);
    const bundledBytes =
      bundle?.getBytes(urlRaw) ?? bundle?.getBytes(resolvedUrl) ?? undefined;
    requests.push({
      assetId,
      format: 'encoded-url',
      url: resolvedUrl,
      ...(bundledBytes ? { data: bundledBytes } : {}),
      ...(loopStartFrame !== undefined ? { loopStartFrame } : {}),
      ...(loopEndFrame !== undefined ? { loopEndFrame } : {}),
    });
  }
  if (requests.length > 0) {
    await ctx.uploadSounds(requests);
  }
}

export async function uploadManifestSounds<M extends GameManifest>(
  ctx: EngineGameHostContext,
  manifest: M,
  resolved: ResolvedManifestTables,
  baseUrl?: string,
  bundle?: SceneBundleAssetResolver | null,
): Promise<void> {
  await uploadSoundManifestEntries(
    ctx,
    manifest.sounds,
    resolved.soundIds as Readonly<Record<string, number>>,
    baseUrl,
    bundle,
  );
}
