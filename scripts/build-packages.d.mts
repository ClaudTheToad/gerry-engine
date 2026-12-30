export interface BuildPackagesOptions {
  readonly repoRoot?: string;
  readonly packageNames?: readonly string[] | null;
  readonly wasmDir?: string | null;
  readonly includePrivate?: boolean;
  readonly copyNotices?: boolean;
  readonly minify?: boolean;
  readonly emitDts?: boolean;
}

export interface BuiltPackageSummary {
  readonly name: string;
  readonly dirName: string;
  readonly kind: 'pure-esm' | 'rolldown-esm';
  readonly entries: readonly string[];
  readonly copiedBasisWasm?: boolean;
}

export function createStandardEsmRewritePlugin(options: {
  readonly pkgDir: string;
  readonly repoRoot: string;
  readonly onBasisWasmUsed?: () => void;
}): Record<string, unknown>;

export function discoverBuildInputs(
  pkgDir: string,
  pkgJson: Record<string, unknown>,
): Record<string, string>;

export interface SyncCliCookerResult {
  readonly ok: boolean;
  readonly cookerDir: string;
  readonly elapsedMs: number;
}

export function transformStagedCookerFile(relPath: string, content: string): string;
export function stageCliCooker(
  repoRoot: string,
  cliPkgDir: string,
  rolldown?: unknown,
): Promise<boolean>;
export function syncCliCooker(options?: {
  readonly repoRoot?: string;
}): Promise<SyncCliCookerResult>;

export function assertCleanDistOutput(distDir: string): void;
export function copyNoticesToPackage(repoRoot: string, pkgDir: string): void;
export function buildPackages(options?: BuildPackagesOptions): Promise<BuiltPackageSummary[]>;
export function parseArgs(argv: readonly string[]): {
  root: string;
  packages: string[];
  wasmDir: string;
  includePrivate: boolean;
  copyNotices: boolean;
  minify: boolean;
  emitDts: boolean;
  syncCookerOnly: boolean;
  help: boolean;
};
