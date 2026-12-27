export interface SizeFootprint {
  readonly raw: number;
  readonly gzip9: number;
  readonly brotli11: number;
}

export interface PackageSizeEntry {
  readonly total: SizeFootprint;
  readonly files: Record<string, SizeFootprint>;
}

export interface SizeReport {
  readonly schemaVersion: number;
  readonly wasmDir: string;
  readonly wasm: Record<string, SizeFootprint>;
  readonly packages: Record<string, PackageSizeEntry>;
  readonly sandbox: Record<string, SizeFootprint>;
}

export function measureBytes(buf: Uint8Array | Buffer): SizeFootprint;
export function measureRepositorySizes(options?: {
  readonly repoRoot?: string;
  readonly wasmDir?: string;
}): SizeReport;
export function parseArgs(argv: readonly string[]): {
  root: string;
  wasmDir: string;
  out: string;
  json: boolean;
  help: boolean;
};
