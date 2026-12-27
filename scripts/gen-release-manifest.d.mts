export const DEFAULT_REPO_SLUG: string;
export const DEFAULT_SIGNER_WORKFLOW: string;
export const CANONICAL_WASM_ARTIFACTS: readonly { readonly role: string; readonly name: string }[];

export interface ReleaseManifestFileEntry {
  readonly role: string;
  readonly name: string;
  readonly sha256: string | null;
  readonly bytes: number;
  readonly gzip9Bytes: number;
  readonly brotli11Bytes: number;
}

export interface ReleaseManifest {
  readonly schemaVersion: number;
  readonly engine: string;
  readonly tag: string;
  readonly repo: string;
  readonly signerWorkflow: string;
  readonly abiVersion: string;
  readonly dspAbiVersion: string;
  readonly attestationBundle: string;
  readonly files: readonly ReleaseManifestFileEntry[];
  readonly tarballs: readonly {
    readonly role: string;
    readonly name: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

export function measureBuffer(buf: Uint8Array | Buffer): {
  readonly bytes: number;
  readonly sha256: string;
  readonly gzip9Bytes: number;
  readonly brotli11Bytes: number;
};

export function atomicWriteFile(absPath: string, content: string): void;
export function readWorkspaceVersionAndAbi(repoRoot: string): {
  readonly engine: string;
  readonly abiVersion: string;
  readonly dspAbiVersion: string;
};

export function buildReleaseManifest(options?: {
  readonly repoRoot?: string;
  readonly version?: string;
  readonly tag?: string;
  readonly wasmDir?: string;
  readonly releaseDir?: string;
  readonly repo?: string;
  readonly signerWorkflow?: string;
  readonly allowMissingWasm?: boolean;
}): ReleaseManifest;

export function parseArgs(argv: readonly string[]): {
  root: string;
  version: string;
  tag: string;
  wasmDir: string;
  releaseDir: string;
  out: string;
  check: string;
  syncCli: boolean;
  allowMissingWasm: boolean;
  help: boolean;
};

export function runGenReleaseManifest(argv: readonly string[]): number;
