import type { SceneBundleSummary } from './scene-bundle.mjs';

export interface CollectedSceneBundleAsset {
  path: string;
  absPath: string;
  data: Uint8Array;
  roleCode: number;
  refCount: number;
  originalRefs: string[];
}

export interface CollectedSceneBundleInputs {
  scenePath: string;
  rootDir: string;
  manifest: Record<string, unknown>;
  assets: CollectedSceneBundleAsset[];
  totalRefsSeen: number;
  deduplicatedCount: number;
}

export interface CookSceneBundleResult extends SceneBundleSummary {
  outPath: string;
  scenePath: string;
  rootDir: string;
  assetCount: number;
  totalRefsSeen: number;
  deduplicatedRefs: number;
  wroteFile: boolean;
}

export function collectSceneBundleInputs(
  scenePath: string,
  options?: { rootDir?: string; maxTotalBytes?: number; maxEntryCount?: number },
): CollectedSceneBundleInputs;

export function cookSceneBundleFile(
  scenePath: string,
  outPath: string,
  options?: { rootDir?: string; checkOnly?: boolean; maxTotalBytes?: number; maxEntryCount?: number },
): CookSceneBundleResult;
