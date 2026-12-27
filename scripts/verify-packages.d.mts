export interface PackageVerificationResult {
  readonly name: string;
  readonly pkgDir?: string;
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface VerifyPackagesReport {
  readonly ok: boolean;
  readonly count: number;
  readonly results: readonly PackageVerificationResult[];
}

export function verifySinglePackage(
  pkgDir: string,
  options?: { readonly allowMissingNotices?: boolean },
): PackageVerificationResult;

export function verifyPackages(options?: {
  readonly repoRoot?: string;
  readonly packageNames?: readonly string[] | null;
  readonly includePrivate?: boolean;
  readonly allowMissingNotices?: boolean;
}): VerifyPackagesReport;

export function parseArgs(argv: readonly string[]): {
  root: string;
  packages: string[];
  includePrivate: boolean;
  allowMissingNotices: boolean;
  json: boolean;
  help: boolean;
};
