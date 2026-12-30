export function canonicalSortJson<T>(value: T): T;

export function parseWasmMetadata(buf: Uint8Array): {
  readonly rawBytes: number;
  readonly gzip9Bytes: number;
  readonly brotli11Bytes: number;
  readonly initMemPages: number;
  readonly maxMemPages: number | null;
  readonly dataSegments: number;
  readonly dataBytes: number;
  readonly imports: readonly { readonly kind: number }[];
  readonly exports: readonly { readonly name: string; readonly kind: number; readonly index: number }[];
  readonly globals: readonly Record<string, unknown>[];
  readonly sections: readonly { readonly id: number; readonly size: number }[];
};

export function loadSceneForBench(
  sceneSpec: string,
  repoRoot?: string,
): {
  readonly dim: number;
  readonly gcolBytes: Uint8Array | null;
  readonly gcolInfo: {
    readonly bytes: number;
    readonly dim: number;
    readonly payloadHashHex: string;
    readonly shapeCount: number;
  } | null;
  readonly gcolPath: string | null;
  readonly kind: 'gscene' | 'gscnb';
  readonly manifest: Record<string, unknown>;
  readonly path: string;
  readonly schema: string;
};

export function parseArgs(argv: readonly string[]): {
  compare: [string, string] | null;
  help: boolean;
  json: boolean;
  root: string;
  scene: string;
  timing: boolean;
  wasmDir: string;
};

export interface BenchSimWasmReport {
  readonly schemaVersion: 1;
  readonly benchmark: {
    readonly comparison: Record<string, unknown> | null;
    readonly mode: 'default' | 'compare';
    readonly timingIncluded: boolean;
    readonly wasmFileCount: number;
  };
  readonly memory: {
    readonly allFixedMemoryContractsOk: boolean;
    readonly maxFinalBytes: number;
    readonly maxInitBytes: number;
    readonly perFile: Readonly<Record<string, Record<string, unknown>>>;
  };
  readonly scene?: {
    readonly dim: number;
    readonly gcolInfo: Record<string, unknown> | null;
    readonly gcolPath: string | null;
    readonly kind: 'gscene' | 'gscnb';
    readonly path: string;
    readonly schema: string;
  };
  readonly wasmFiles: readonly Record<string, unknown>[];
}

export function runBenchSimWasm(options?: {
  readonly compare?: readonly [string, string] | null;
  readonly json?: boolean;
  readonly repoRoot?: string;
  readonly scene?: string;
  readonly timing?: boolean;
  readonly wasmDir?: string;
}): Promise<BenchSimWasmReport>;
