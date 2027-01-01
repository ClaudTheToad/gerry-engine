export const VENDOR_RUNTIME_DEPS: readonly string[];
export const VENDOR_TOOLCHAIN_PURE_DEPS: readonly string[];
export const VENDOR_TOOLCHAIN_WIN32_X64_DEPS: readonly string[];

export interface ArchiveEntryInput {
  readonly path: string;
  readonly data: Buffer | Uint8Array | string;
  readonly mode?: number;
}

export interface ArchiveWriteResult {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface BundleArchiveRecord {
  readonly id: string;
  readonly channel: string;
  readonly format: 'zip' | 'tar.gz';
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface BuildEngineBundlesResult {
  readonly ok: boolean;
  readonly engine: string;
  readonly tag: string;
  readonly outDir: string;
  readonly archives: readonly BundleArchiveRecord[];
  readonly releaseManifestPath: string;
  readonly bundleManifestPath: string;
  readonly sha256SumsPath: string;
}

export function crc32(buf: Buffer | Uint8Array): number;
export function sha256Hex(buf: Buffer | Uint8Array | string): string;
export function buildDeterministicTarGzBuffer(entries: readonly ArchiveEntryInput[]): Buffer;
export function writeDeterministicTarGz(
  entries: readonly ArchiveEntryInput[],
  outPath: string,
): ArchiveWriteResult;
export function extractFilesFromTarGzBuffer(
  tgzBuffer: Buffer | Uint8Array,
): Array<{ path: string; data: Buffer; mode: number }>;
export function buildDeterministicZipBuffer(entries: readonly ArchiveEntryInput[]): Buffer;
export function writeDeterministicZip(
  entries: readonly ArchiveEntryInput[],
  outPath: string,
): ArchiveWriteResult;
export function resolvePackageInPnpmStore(
  repoRoot: string,
  pkgName: string,
  expectedVersion?: string | null,
): { dir: string; pkg: Record<string, unknown> };
export interface PackedVendorPackageRecord {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly path: string;
  readonly data: Buffer;
  readonly bytes: number;
  readonly sha256: string;
}
export function packVendorDependencyGroups(
  repoRoot: string,
  options?: { readonly optionalWin32?: boolean },
): {
  readonly runtime: PackedVendorPackageRecord[];
  readonly toolchain: PackedVendorPackageRecord[];
  readonly toolchainWin32X64: PackedVendorPackageRecord[];
};
export function assertEntriesClean(
  entries: readonly ArchiveEntryInput[],
  label: string,
  options?: {
    readonly allowNodeModulesPrefix?: string | null;
    readonly allowedTopLevelNames?: ReadonlySet<string> | null;
    readonly allowAnyNodeModules?: boolean;
    readonly forbidSecrets?: boolean;
  },
): void;
export function buildEngineBundles(options?: {
  readonly repoRoot?: string;
  readonly outDir?: string;
  readonly wasmDir?: string;
  readonly version?: string;
  readonly tag?: string;
  readonly only?: readonly string[];
}): BuildEngineBundlesResult;
export function verifyBundleOutputs(options?: {
  readonly repoRoot?: string;
  readonly outDir?: string;
}): {
  readonly ok: boolean;
  readonly checked?: number;
  readonly outDir?: string;
  readonly errors: readonly string[];
};
export function parseArgs(argv: readonly string[]): {
  root: string;
  outDir: string;
  wasmDir: string;
  version: string;
  tag: string;
  only: string[];
  check: boolean;
  json: boolean;
  help: boolean;
};
