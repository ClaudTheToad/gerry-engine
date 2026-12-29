export const PACKAGE_ROOT: string;
export const DEFAULT_TEMPLATE_DIR: string;
export const EMBEDDED_MANIFEST_PATH: string;

export interface ScaffoldOptions {
  readonly cwd?: string;
  readonly projectDir?: string;
  readonly projectName?: string;
  readonly pm?: 'pnpm' | 'npm' | 'yarn' | 'bun';
  readonly mode?: '3d' | '2d';
  readonly noInstall?: boolean;
  readonly noGit?: boolean;
  readonly force?: boolean;
  readonly manifestPath?: string;
  readonly manifest?: Record<string, unknown>;
  readonly templateDir?: string;
  readonly quiet?: boolean;
  readonly spawnSync?: (...args: any[]) => { status?: number | null };
}

export interface ScaffoldResult {
  readonly targetDir: string;
  readonly projectName: string;
  readonly engineVersion: string;
  readonly pm: string;
  readonly mode: string;
  readonly filesWritten: readonly string[];
  readonly gitInitialized: boolean;
  readonly installed: boolean;
}

export interface ParsedScaffoldArgs {
  readonly projectDir: string;
  readonly yes: boolean;
  readonly pm: string;
  readonly mode: '3d' | '2d';
  readonly noInstall: boolean;
  readonly noGit: boolean;
  readonly force: boolean;
  readonly manifestPath?: string;
  readonly quiet: boolean;
  readonly help: boolean;
  readonly version: boolean;
}

export function detectPackageManager(env?: Record<string, string | undefined>): string;
export function sanitizePackageName(rawName: string): string;
export function parseScaffoldArgs(
  argv: readonly string[],
  env?: Record<string, string | undefined>,
): ParsedScaffoldArgs;
export function selectManifestFilesForMode<T extends { readonly role?: string }>(
  files: readonly T[],
  mode?: '3d' | '2d',
): T[];
export function buildLockJsonFromManifest(
  manifest: Record<string, unknown>,
  mode?: '3d' | '2d',
): Record<string, unknown>;
export function renderStarterGame2d(): string;
export function applyTemplatePlaceholders(
  content: string,
  vars: Record<string, string | number>,
): string;
export function scaffoldProject(options?: ScaffoldOptions): ScaffoldResult;
export function runCreateGerryGame(
  argv: readonly string[],
  deps?: Record<string, unknown>,
): Promise<number>;
