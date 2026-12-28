import { AI_BUDGET_PRESETS, AiQualityTier } from '@gerry-engine/abi';
import type { QualityPreset } from '@gerry-engine/renderer-webgpu';
import type { AiQualityTierName, EngineAiBudgetSnapshot } from './types';

export interface ResolvedAiBudgetSelection {
  readonly qualityTierName: Exclude<AiQualityTierName, 'auto'>;
  readonly qualityTier: number;
  readonly preset: EngineAiBudgetSnapshot;
}

export function aiQualityTierToEnum(tier: AiQualityTierName): number {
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

/**
 * Resolves Pixel-6-to-9950X3D quality tiers cleanly inside both Window and Worker contexts.
 */
export function resolveAiQualityTier(
  requested: AiQualityTierName = 'auto',
  qualityPreset?: QualityPreset,
  globalScope: typeof globalThis = globalThis,
): Exclude<AiQualityTierName, 'auto'> {
  if (requested !== 'auto') return requested;
  if (qualityPreset === 'mobile-balanced') return 'mobile';

  const nav = (globalScope as {
    navigator?: { hardwareConcurrency?: number; deviceMemory?: number; userAgent?: string };
  }).navigator;
  const ua = nav?.userAgent ?? '';
  const mem = typeof nav?.deviceMemory === 'number' ? nav.deviceMemory : undefined;
  const cores =
    typeof nav?.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : undefined;

  if (/android|iphone|ipad|ipod|mobile/i.test(ua) || (mem !== undefined && mem <= 4)) {
    return 'mobile';
  }
  if (cores !== undefined && cores >= 16) {
    return 'ultra';
  }
  if ((cores !== undefined && cores >= 8) || qualityPreset === 'high-60hz') {
    return 'desktop';
  }
  return 'balanced';
}

export function resolveAiBudgetPreset(
  requested: AiQualityTierName = 'auto',
  qualityPreset?: QualityPreset,
  globalScope: typeof globalThis = globalThis,
): ResolvedAiBudgetSelection {
  const tierName = resolveAiQualityTier(requested, qualityPreset, globalScope);
  switch (tierName) {
    case 'mobile':
      return {
        qualityTierName: 'mobile',
        qualityTier: AiQualityTier.Mobile,
        preset: {
          ...AI_BUDGET_PRESETS.Mobile,
          lodPeriodTicks: [
            AI_BUDGET_PRESETS.Mobile.lodPeriodTicks[0],
            AI_BUDGET_PRESETS.Mobile.lodPeriodTicks[1],
            AI_BUDGET_PRESETS.Mobile.lodPeriodTicks[2],
            AI_BUDGET_PRESETS.Mobile.lodPeriodTicks[3],
          ],
        },
      };
    case 'desktop':
      return {
        qualityTierName: 'desktop',
        qualityTier: AiQualityTier.Desktop,
        preset: {
          ...AI_BUDGET_PRESETS.Desktop,
          lodPeriodTicks: [
            AI_BUDGET_PRESETS.Desktop.lodPeriodTicks[0],
            AI_BUDGET_PRESETS.Desktop.lodPeriodTicks[1],
            AI_BUDGET_PRESETS.Desktop.lodPeriodTicks[2],
            AI_BUDGET_PRESETS.Desktop.lodPeriodTicks[3],
          ],
        },
      };
    case 'ultra':
      return {
        qualityTierName: 'ultra',
        qualityTier: AiQualityTier.Ultra,
        preset: {
          ...AI_BUDGET_PRESETS.Ultra,
          lodPeriodTicks: [
            AI_BUDGET_PRESETS.Ultra.lodPeriodTicks[0],
            AI_BUDGET_PRESETS.Ultra.lodPeriodTicks[1],
            AI_BUDGET_PRESETS.Ultra.lodPeriodTicks[2],
            AI_BUDGET_PRESETS.Ultra.lodPeriodTicks[3],
          ],
        },
      };
    case 'balanced':
    default:
      return {
        qualityTierName: 'balanced',
        qualityTier: AiQualityTier.Balanced,
        preset: {
          ...AI_BUDGET_PRESETS.Balanced,
          lodPeriodTicks: [
            AI_BUDGET_PRESETS.Balanced.lodPeriodTicks[0],
            AI_BUDGET_PRESETS.Balanced.lodPeriodTicks[1],
            AI_BUDGET_PRESETS.Balanced.lodPeriodTicks[2],
            AI_BUDGET_PRESETS.Balanced.lodPeriodTicks[3],
          ],
        },
      };
  }
}
