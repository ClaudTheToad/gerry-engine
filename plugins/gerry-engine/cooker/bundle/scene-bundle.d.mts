export const GSCNB_SCHEMA: 'gerry.gscene.bin/1';
export const GSCNB_MAGIC_STR: 'GSCN';
export const GSCNB_MAGIC: number;
export const GSCNB_VERSION: number;
export const GSCNB_HEADER_BYTES: number;
export const GSCNB_TOC_ENTRY_BYTES: number;
export const GSCNB_ALIGNMENT: number;
export const GSCNB_MANIFEST_PATH: 'scene.gscene.json';
export const DEFAULT_GSCNB_MAX_TOTAL_BYTES: number;
export const DEFAULT_GSCNB_MAX_ENTRY_COUNT: number;

export const GSCNB_FLAG_SORTED_PATHS: number;
export const GSCNB_FLAG_NORMALIZED_MANIFEST: number;

export const GSCNB_ENTRY_FLAG_UTF8: number;
export const GSCNB_ENTRY_FLAG_JSON: number;

export const GSCNB_ROLE: {
  readonly ASSET: 0;
  readonly SCENE_MANIFEST: 1;
  readonly COLLISION: 2;
  readonly MESH: 3;
  readonly VAT_JSON: 4;
  readonly TEXTURE: 5;
  readonly ENVIRONMENT: 6;
  readonly AUDIO: 7;
};

export interface SceneBundleEntryInput {
  path: string;
  data: ArrayBuffer | ArrayBufferView | string;
  role?: string | number;
  flags?: number;
}

export interface BuildSceneBundleOptions {
  manifest?: Record<string, unknown> | string | ArrayBuffer | ArrayBufferView;
  manifestPath?: string;
  entries?: SceneBundleEntryInput[];
  flags?: number;
  deduplicate?: boolean;
  maxTotalBytes?: number;
  maxEntryCount?: number;
}

export interface ParsedSceneBundleEntry {
  index: number;
  path: string;
  roleCode: number;
  role: string;
  entryFlags: number;
  dataOffset: number;
  dataBytes: number;
  fnv1a32: number;
  fnv1a32Hex: string;
  data: Uint8Array;
}

export interface ParsedSceneBundle {
  schema: string;
  magic: string;
  version: number;
  flags: number;
  entryCount: number;
  headerBytes: number;
  tocBytes: number;
  totalBytes: number;
  fnv1a64: bigint;
  fnv1a64Hex: string;
  entries: ParsedSceneBundleEntry[];
  byPath: Map<string, ParsedSceneBundleEntry>;
  manifestEntry: ParsedSceneBundleEntry | null;
}

export interface UnpackedSceneBundle<TManifest = Record<string, unknown>> {
  schema: string;
  header: {
    magic: string;
    version: number;
    flags: number;
    entryCount: number;
    headerBytes: number;
    tocBytes: number;
    totalBytes: number;
    fnv1a64: bigint;
    fnv1a64Hex: string;
  };
  manifest: TManifest;
  manifestPath: string;
  entries: ParsedSceneBundleEntry[];
  byPath: Map<string, ParsedSceneBundleEntry>;
  hasEntry(ref: string): boolean;
  getEntry(ref: string): ParsedSceneBundleEntry | null;
  getBytes(ref: string): Uint8Array;
  getText(ref: string): string;
  getJson<T = unknown>(ref: string): T;
  getFloat32View(ref: string): Float32Array;
  getUint32View(ref: string): Uint32Array;
}

export interface SceneBundleSummary {
  schema: string;
  magic: string;
  version: number;
  flags: number;
  entryCount: number;
  headerBytes: number;
  tocBytes: number;
  totalBytes: number;
  fnv1a64Hex: string;
  manifestPath: string | null;
  entries: Array<{
    path: string;
    role: string;
    roleCode: number;
    entryFlags: number;
    dataOffset: number;
    dataBytes: number;
    aligned16: boolean;
    fnv1a32Hex: string;
  }>;
}

export function align16(value: number): number;
export function computeFnv1a32(bytes: Uint8Array): number;
export function computeFnv1a64(bytes: Uint8Array, skipStart?: number, skipEnd?: number): bigint;
export function splitAssetRef(rawRef: string): {
  refPath: string;
  suffix: string;
  query: string;
  fragment: string;
};
export function stripAssetRefFragment(rawRef: string): string;
export function isBuiltinAssetRef(ref: string): boolean;
export function normalizeBundlePath(rawPath: string): string;
export function resolveBundleLookupRef(rawRef: string): {
  path: string;
  suffix: string;
  fragment: string;
};
export function normalizeBundleRole(role: string | number | undefined): {
  roleCode: number;
  roleName: string;
};
export function assertNoPrototypePollution(value: unknown, label?: string): void;
export function buildSceneBundle(options: BuildSceneBundleOptions): Uint8Array;
export function parseSceneBundle(
  input: ArrayBuffer | ArrayBufferView,
  options?: {
    verifyChecksums?: boolean;
    requireManifest?: boolean;
    maxTotalBytes?: number;
    maxEntryCount?: number;
  },
): ParsedSceneBundle;
export function unpackSceneBundle<TManifest = Record<string, unknown>>(
  input: ArrayBuffer | ArrayBufferView,
  options?: { verifyChecksums?: boolean; maxTotalBytes?: number; maxEntryCount?: number },
): UnpackedSceneBundle<TManifest>;
export function inspectSceneBundle(
  input: ArrayBuffer | ArrayBufferView,
  options?: { verifyChecksums?: boolean; maxTotalBytes?: number; maxEntryCount?: number },
): SceneBundleSummary;
