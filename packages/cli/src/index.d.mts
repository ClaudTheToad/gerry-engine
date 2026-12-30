export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_INTEGRITY_MISMATCH = 2;
export const EXIT_OFFLINE = 3;
export const EMBEDDED_MANIFEST_PATH: string;

export interface GerryLockFileEntry {
  readonly role: string;
  readonly name: string;
  readonly sha256: string | null;
  readonly bytes: number;
  readonly optional?: boolean;
}

export interface GerryLockFile {
  readonly schemaVersion: 1;
  readonly engine: string;
  readonly tag: string;
  readonly repo: string;
  readonly signerWorkflow: string;
  readonly abiVersion: string;
  readonly dspAbiVersion?: string;
  readonly mode?: '3d' | '2d';
  readonly attestationBundle?: string | null;
  readonly files: readonly GerryLockFileEntry[];
}

export interface WasmOptions {
  readonly cwd?: string;
  readonly projectRoot?: string;
  readonly lockPath?: string;
  readonly configPath?: string;
  readonly cacheDir?: string;
  readonly wasmDir?: string;
  readonly mirror?: string;
  readonly bundlePath?: string;
  readonly attestation?: boolean;
  readonly allowUnattested?: boolean;
  readonly offline?: boolean;
  readonly strict?: boolean;
  readonly force?: boolean;
  readonly quiet?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly fetch?: typeof fetch;
  readonly spawnSync?: (...args: any[]) => unknown;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly ignoreEnvWasmDir?: boolean;
}

export class WasmIntegrityError extends Error {
  readonly exitCode: 2;
  readonly fileName: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;
}

export class WasmOfflineError extends Error {
  readonly exitCode: 3;
  readonly missingFiles: readonly string[];
}

export class WasmDownloadError extends Error {
  readonly exitCode: number;
}

export function resolveSafeArtifactName(fileName: string): string | null;
export function resolveSafeArtifactPath(baseDir: string, fileName: string): string | null;
export function sha256Buffer(buf: Uint8Array): string;
export function sha256File(filePath: string): Promise<string>;
export function loadEmbeddedReleaseManifest(manifestPath?: string): Record<string, unknown>;
export function selectFilesForMode<T extends { readonly role?: string }>(
  files: readonly T[],
  mode?: '3d' | '2d',
): T[];
export function buildLockFromManifest(
  manifest: Record<string, unknown>,
  extra?: Record<string, unknown>,
): GerryLockFile;
export function validateLockFile(lock: unknown, lockPath?: string): GerryLockFile;
export function loadLockFile(
  projectRoot: string,
  explicitLockPath?: string,
): { readonly lock: GerryLockFile; readonly lockPath: string };
export function loadGerryConfig(
  projectRoot: string,
  explicitConfigPath?: string,
): { readonly config: Record<string, unknown> | null; readonly configPath: string };
export function resolveWasmCacheDir(
  projectRoot: string,
  lock: GerryLockFile,
  options?: WasmOptions,
  config?: Record<string, unknown> | null,
): string;
export function validateDownloadUrl(rawUrl: string, extraAllowedHosts?: readonly string[]): string;
export function resolveMirrorSource(
  rawMirror: string | undefined,
  projectRoot?: string,
): { readonly kind: 'url'; readonly baseUrl: string; readonly host: string } | { readonly kind: 'dir'; readonly dirPath: string } | null;
export function downloadVerifiedFile(opts: {
  readonly url: string;
  readonly fileName: string;
  readonly destPath: string;
  readonly expectedSha256?: string | null;
  readonly expectedBytes?: number;
  readonly requireSha256?: boolean;
  readonly extraAllowedHosts?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly fallbackMaxBytes?: number;
  readonly userAgent?: string;
}): Promise<{ readonly destPath: string; readonly sha256: string; readonly bytes: number; readonly source: string }>;
export function copyVerifiedMirrorFile(opts: {
  readonly mirrorDir: string;
  readonly fileName: string;
  readonly destPath: string;
  readonly expectedSha256: string | null;
  readonly expectedBytes?: number;
}): Promise<{ readonly destPath: string; readonly sha256: string; readonly bytes: number; readonly source: string }>;
export function buildGhAttestationArgs(opts: {
  readonly filePath: string;
  readonly lock: GerryLockFile;
  readonly bundlePath?: string | null;
}): string[];
export function verifyAttestation(opts: {
  readonly filePaths: readonly string[];
  readonly lock: GerryLockFile;
  readonly bundlePath?: string | null;
  readonly spawnImpl?: (...args: unknown[]) => unknown;
  readonly cwd?: string;
}): Array<{ readonly filePath: string; readonly args: string[]; readonly stdout: string }>;
export function ensureWasm(options?: WasmOptions): Promise<{
  readonly wasmDir: string;
  readonly cacheHit: boolean;
  readonly source: string;
  readonly files: readonly string[];
  readonly attested: boolean;
  readonly lockPath: string;
}>;
export function fetchWasm(options?: WasmOptions): Promise<{
  readonly wasmDir: string;
  readonly cacheHit: boolean;
  readonly source: string;
  readonly files: readonly string[];
  readonly attested: boolean;
  readonly lockPath: string;
}>;
export function verifyWasm(options?: WasmOptions): Promise<{
  readonly ok: true;
  readonly wasmDir: string;
  readonly lockPath: string;
  readonly files: readonly string[];
  readonly attested: boolean;
}>;
export function getWasmStatus(options?: WasmOptions): Promise<Record<string, unknown>>;
export function upgradeProject(options?: WasmOptions & {
  readonly to?: string;
  readonly manifestPath?: string;
  readonly manifest?: Record<string, unknown>;
  readonly noFetch?: boolean;
  readonly dryRun?: boolean;
}): Promise<Record<string, unknown>>;
export interface DistBundleEntryMetric {
  readonly file: string;
  readonly bytes: number;
  readonly percent: number;
}

export interface DoctorCheckResult {
  readonly name: string;
  readonly status: 'pass' | 'warn' | 'fail';
  readonly detail: string;
  readonly data?: Record<string, unknown> & {
    readonly totalEntryBytes?: number;
    readonly maxEntryBytes?: number;
    readonly entries?: readonly DistBundleEntryMetric[];
  };
}
export function resolveExpectedAbiForRole(
  role: string,
  expectedSimAbi: number,
  expectedDspAbi: number,
): number;
export function extractStaticModuleSpecifiers(code: string): string[];
export function inspectDistBundle(
  bundleDir: string,
  options?: { readonly projectRoot?: string; readonly maxEntryBytes?: number },
): DoctorCheckResult[];
export function runDoctor(options?: WasmOptions & {
  readonly url?: string;
  readonly nodeVersion?: string;
  readonly bundleDir?: string;
  readonly bundle?: string;
  readonly maxEntryBytes?: number;
}): Promise<{
  readonly ok: boolean;
  readonly projectRoot: string;
  readonly lockPath: string | null;
  readonly checks: readonly DoctorCheckResult[];
}>;
export interface SceneBundleCookSummary {
  readonly schema: string;
  readonly magic: string;
  readonly version: number;
  readonly flags: number;
  readonly entryCount: number;
  readonly headerBytes: number;
  readonly tocBytes: number;
  readonly totalBytes: number;
  readonly fnv1a64Hex: string;
  readonly manifestPath: string | null;
  readonly outPath: string;
  readonly scenePath: string;
  readonly rootDir: string;
  readonly assetCount: number;
  readonly totalRefsSeen: number;
  readonly deduplicatedRefs: number;
  readonly wroteFile: boolean;
  readonly entries: ReadonlyArray<{
    readonly path: string;
    readonly role: string;
    readonly roleCode: number;
    readonly entryFlags: number;
    readonly dataOffset: number;
    readonly dataBytes: number;
    readonly aligned16: boolean;
    readonly fnv1a32Hex: string;
  }>;
}

export interface CliDiagnostic {
  readonly code: string;
  readonly severity: 'error' | 'warn' | 'info';
  readonly path: string;
  readonly message: string;
  readonly hint?: string;
  readonly data?: unknown;
}

export interface CliJsonEnvelope<TSummary = Record<string, unknown> | null> {
  readonly schemaVersion: 1;
  readonly command: string;
  readonly ok: boolean;
  readonly summary: TSummary;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly timing?: { readonly durationMs: number };
}

export interface SceneValidationSummary {
  readonly status: 'ok';
  readonly schema: 'gerry.scene/1';
  readonly dim: 2 | 3;
  readonly rootDir: string;
  readonly scenePath?: string;
  readonly assetCount: number;
  readonly entityCount: number;
  readonly collisionGroupCount: number;
  readonly audioEmitterCount: number;
  readonly gcolFiles: readonly string[];
  readonly vatFiles: readonly string[];
  readonly diagnostics?: readonly CliDiagnostic[];
  readonly warnings?: readonly string[];
  readonly warningCount?: number;
  readonly errorCount?: number;
  readonly strict?: boolean;
  readonly bundle?: SceneBundleCookSummary;
}

export interface SpatialOtEntry {
  readonly id: string;
  readonly kind: 'entity' | 'static-mesh' | 'gcol-shape' | 'glb-mesh';
  readonly worldAabbMin: readonly [number, number, number];
  readonly worldAabbMax: readonly [number, number, number];
  readonly center: readonly [number, number, number];
  readonly extents: readonly [number, number, number];
  readonly gcolOverlapRatio: number | null;
  readonly nearestClearanceM: number | null;
}

export function resolveAssetCookerPath(options?: {
  readonly cookerPath?: string;
  readonly cwd?: string;
  readonly projectRoot?: string;
}): string;
export function buildCookerArgs(
  subcommand: 'collision' | 'vat' | 'mesh',
  rawArgs?: readonly string[],
): {
  readonly cookerArgs: string[];
  readonly json: boolean;
  readonly timing: boolean;
  readonly quiet: boolean;
  readonly help: boolean;
};
export function loadSchema(schemaName: string): Record<string, unknown>;
export function validateAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  options?: {
    readonly rootSchema?: Record<string, unknown>;
    readonly path?: string;
    readonly unknownPropertySeverity?: 'error' | 'warn';
  },
): { readonly ok: boolean; readonly diagnostics: readonly CliDiagnostic[] };
export function loadManifestShapeNamesPassive(manifestPath: string, rootDir?: string): Set<string>;
export interface SceneDocumentValidationResult {
  readonly ok: boolean;
  readonly status: 'ok' | 'error';
  readonly schema: unknown;
  readonly dim: 2 | 3;
  readonly strict: boolean;
  readonly rootDir: string;
  readonly assetCount: number;
  readonly entityCount: number;
  readonly collisionGroupCount: number;
  readonly audioEmitterCount: number;
  readonly gcolFiles: readonly string[];
  readonly vatFiles: readonly string[];
  readonly resolvedAssets: Record<string, unknown>;
  readonly unreferencedAssets: readonly string[];
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly warnings: readonly string[];
}

export function validateSceneDocument(
  scene: unknown,
  options?: {
    readonly rootDir?: string;
    readonly sceneDir?: string;
    readonly strict?: boolean;
    readonly manifestShapes?: Iterable<string>;
  },
): SceneDocumentValidationResult;
export function validateSceneManifest(
  scene: unknown,
  options?: {
    readonly rootDir?: string;
    readonly sceneDir?: string;
    readonly strict?: boolean;
    readonly manifest?: string;
    readonly manifestShapes?: Iterable<string>;
  },
): SceneValidationSummary;
export function cookScene(
  scenePath: string,
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly bundle?: boolean | string;
    readonly bundleOut?: string;
    readonly strict?: boolean;
    readonly manifest?: string;
    readonly manifestShapes?: Iterable<string>;
  },
): SceneValidationSummary;
export function cookBundle(
  scenePath: string,
  outPath?: string | {
    readonly cwd?: string;
    readonly root?: string;
    readonly out?: string;
    readonly outPath?: string;
    readonly check?: boolean;
    readonly strict?: boolean;
    readonly manifest?: string;
    readonly manifestShapes?: Iterable<string>;
  },
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly out?: string;
    readonly outPath?: string;
    readonly check?: boolean;
    readonly strict?: boolean;
    readonly manifest?: string;
    readonly manifestShapes?: Iterable<string>;
  },
): SceneBundleCookSummary;
export function runCookCommand(
  argv: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly projectRoot?: string;
    readonly cookerPath?: string;
    readonly quiet?: boolean;
    readonly json?: boolean;
    readonly timing?: boolean;
    readonly strict?: boolean;
    readonly spawnSync?: (...args: any[]) => unknown;
  },
): Promise<number>;
export interface InspectAssetOrSceneOptions {
  readonly cwd?: string;
  readonly root?: string;
  readonly manifest?: string;
  readonly manifestShapes?: Iterable<string>;
  readonly strict?: boolean;
  readonly compact?: boolean;
  readonly maxBounds?: number;
  readonly allBounds?: boolean;
}

export function inspectAssetOrScene(
  targetPath: string,
  options?: InspectAssetOrSceneOptions & { readonly compact?: false },
): Promise<{
  readonly ok: boolean;
  readonly strict: boolean;
  readonly rootDir: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly summary: Record<string, unknown> & {
    readonly ot: readonly SpatialOtEntry[];
    readonly otTotalCount: number;
    readonly otTruncated: boolean;
  };
}>;
export function inspectAssetOrScene(
  targetPath: string,
  options: InspectAssetOrSceneOptions,
): Promise<{
  readonly ok: boolean;
  readonly strict: boolean;
  readonly rootDir: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly summary: Record<string, unknown> & {
    readonly ot?: readonly SpatialOtEntry[];
    readonly otTotalCount: number;
    readonly otTruncated: boolean;
  };
}>;
export function runInspectCommand(
  argv: readonly string[],
  options?: Record<string, unknown>,
): Promise<number>;
export function parseSimArgs(args: readonly string[]): Record<string, unknown>;
export function resolveHeadlessGameplayModule(
  entryAbsPath: string,
  cwd: string,
  deps?: Record<string, unknown>,
): Promise<{ readonly createHeadlessGame: (...args: any[]) => unknown; readonly source: string }>;
export function runSim(
  options?: Record<string, unknown>,
  deps?: Record<string, unknown>,
): Promise<{
  readonly ok: boolean;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly rootDir: string;
  readonly summary: Record<string, unknown>;
}>;
export function runSimCommand(
  argv: readonly string[],
  options?: Record<string, unknown>,
): Promise<number>;
export function toPosixPath(inputPath: string, baseDir?: string): string;
export function canonicalizeJson<T>(value: T): T;
export function normalizeSummaryPaths<T>(value: T, baseDir?: string, options?: { readonly timing?: boolean }): T;
export function buildCliJsonEnvelope<TSummary = Record<string, unknown> | null>(opts: {
  readonly command: string;
  readonly ok: boolean;
  readonly summary?: TSummary;
  readonly diagnostics?: readonly CliDiagnostic[];
  readonly timing?: boolean;
  readonly durationMs?: number;
  readonly baseDir?: string;
}): CliJsonEnvelope<TSummary>;
export function printCliJsonEnvelope<TSummary = Record<string, unknown> | null>(opts: {
  readonly command: string;
  readonly ok: boolean;
  readonly summary?: TSummary;
  readonly diagnostics?: readonly CliDiagnostic[];
  readonly timing?: boolean;
  readonly durationMs?: number;
  readonly baseDir?: string;
}): CliJsonEnvelope<TSummary>;
export interface ParsedCliArgs {
  readonly positionals: readonly string[];
  readonly lockPath: string | undefined;
  readonly cacheDir: string | undefined;
  readonly mirror: string | undefined;
  readonly bundlePath: string | undefined;
  readonly maxEntryBytes: number | undefined;
  readonly url: string | undefined;
  readonly to: string | undefined;
  readonly manifestPath: string | undefined;
  readonly attestation: boolean;
  readonly allowUnattested: boolean;
  readonly offline: boolean;
  readonly strict: boolean;
  readonly force: boolean;
  readonly noFetch: boolean;
  readonly dryRun: boolean;
  readonly timing: boolean;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly help: boolean;
  readonly version: boolean;
}
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs;
export function runCli(argv: readonly string[], deps?: Record<string, unknown>): Promise<number>;
