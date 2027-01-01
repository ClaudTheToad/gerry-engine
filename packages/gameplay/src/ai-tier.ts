import { AiQualityTier } from '@gerry-engine/abi';
import type { AiQualityTierName } from '@gerry-engine/runtime';

export function mapAiQualityTierEnum(tier: AiQualityTierName): number {
  switch (tier) {
    case 'mobile':
      return AiQualityTier.Mobile;
    case 'balanced':
      return AiQualityTier.Balanced;
    case 'desktop':
      return AiQualityTier.Desktop;
    case 'ultra':
      return AiQualityTier.Ultra;
    case 'auto':
    default:
      return AiQualityTier.Auto;
  }
}

export function resolveAutoAiQualityTierEnum(
  globalScope: typeof globalThis = globalThis,
): number {
  const nav = (globalScope as {
    navigator?: { hardwareConcurrency?: number; deviceMemory?: number; userAgent?: string };
  }).navigator;
  const ua = nav?.userAgent ?? '';
  const mem = typeof nav?.deviceMemory === 'number' ? nav.deviceMemory : undefined;
  const cores = typeof nav?.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : undefined;
  if (/android|iphone|ipad|ipod|mobile/i.test(ua) || (mem !== undefined && mem <= 4)) {
    return AiQualityTier.Mobile;
  }
  if (cores !== undefined && cores >= 16) {
    return AiQualityTier.Ultra;
  }
  if (cores !== undefined && cores >= 8) {
    return AiQualityTier.Desktop;
  }
  return AiQualityTier.Balanced;
}
