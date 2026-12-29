export const CLAIMS_START_MARKER: string;
export const CLAIMS_END_MARKER: string;

export function renderClaimsMarkdown(
  manifest: {
    readonly tag?: string;
    readonly files?: readonly {
      readonly name: string;
      readonly bytes?: number;
      readonly gzip9Bytes?: number;
      readonly brotli11Bytes?: number;
      readonly sha256?: string | null;
    }[];
  },
  sizeReport?: {
    readonly wasm?: Record<string, { readonly gzip9?: number; readonly brotli11?: number }>;
    readonly packages?: Record<string, { readonly total: { readonly raw: number; readonly gzip9: number; readonly brotli11: number } }>;
  } | null,
): string;

export function updateClaimsInContent(
  content: string,
  renderedBlock: string,
): { readonly found: boolean; readonly changed: boolean; readonly updated: string };

export function runGenClaims(options?: {
  readonly repoRoot?: string;
  readonly manifestPath?: string;
  readonly sizesPath?: string;
  readonly targets?: readonly string[];
  readonly check?: boolean;
  readonly dryRun?: boolean;
  readonly requireMarkers?: boolean;
  readonly allowWasmDrift?: boolean;
}): {
  readonly ok: boolean;
  readonly mismatches: readonly string[];
  readonly updatedFiles: readonly string[];
  readonly driftedFiles: readonly string[];
  readonly block: string;
};

export function parseArgs(argv: readonly string[]): {
  root: string;
  manifest: string;
  sizes: string;
  targets: string[];
  check: boolean;
  dryRun: boolean;
  requireMarkers: boolean;
  allowWasmDrift: boolean;
  help: boolean;
};
