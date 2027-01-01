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
  subcommand: 'collision' | 'vat' | 'mesh' | 'ktx2' | 'gltf' | 'self-test',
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
export function runCookProgrammatic(
  argv: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly projectRoot?: string;
    readonly cookerPath?: string;
    readonly manifest?: string;
    readonly strict?: boolean;
    readonly timing?: boolean;
    readonly spawnSync?: (...args: any[]) => unknown;
  },
): Promise<CliJsonEnvelope>;
export interface InspectAssetOrSceneOptions {
  readonly cwd?: string;
  readonly root?: string;
  readonly manifest?: string;
  readonly manifestShapes?: Iterable<string>;
  readonly strict?: boolean;
  readonly compact?: boolean;
  readonly maxBounds?: number;
  readonly allBounds?: boolean;
  readonly entity?: string;
  readonly kind?: string | readonly string[];
  readonly aabb?: string | readonly [number, number, number, number, number, number];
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
export function inspectSceneObject(
  sceneObj: unknown,
  options?: InspectAssetOrSceneOptions & {
    readonly rootDir?: string;
    readonly sceneDir?: string;
  },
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
export interface TruthParityCheck {
  readonly applicable: boolean;
  readonly ok: boolean | null;
  readonly skipped?: boolean;
  readonly reason?: string;
  readonly fix?: string;
  readonly [k: string]: unknown;
}
export function computeTruthManifest(options?: {
  readonly cwd?: string;
  readonly root?: string;
  readonly wasmDir?: string;
  readonly verifyParity?: boolean;
  readonly runCargo?: boolean;
  readonly fast?: boolean;
  readonly cargoTimeoutMs?: number;
  readonly spawnSync?: (...args: any[]) => unknown;
}): Promise<{
  readonly ok: boolean;
  readonly schema: 'gerry.truth-manifest/1';
  readonly rootDir: string;
  readonly isMonorepo: boolean;
  readonly truthHash: string;
  readonly abiHash: string | null;
  readonly schemaHash: string | null;
  readonly contextHash: string | null;
  readonly cookerHash: string | null;
  readonly wasmHash: string | null;
  readonly sources: Record<string, unknown>;
  readonly parity: {
    readonly abi: TruthParityCheck;
    readonly schemas: TruthParityCheck;
    readonly context: TruthParityCheck;
    readonly cooker: TruthParityCheck;
    readonly wasm: TruthParityCheck;
  };
}>;
export function queryDeepTheoryBridge(
  query: string,
  options?: {
    readonly env?: Record<string, string | undefined>;
    readonly limit?: number;
    readonly timeoutMs?: number;
    readonly spawnSync?: (...args: any[]) => unknown;
  },
): { readonly available: boolean; readonly reason?: string; readonly results?: unknown };
export function querySchemaPointer(
  pointerOrRef: string,
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly schema?: string;
    readonly resolveRefs?: boolean;
  },
): {
  readonly ok: boolean;
  readonly found: boolean;
  readonly schema: string;
  readonly pointer: string;
  readonly value: unknown;
  readonly $defs?: Record<string, unknown>;
  readonly availableKeys?: readonly string[];
  readonly error?: string;
};
export function diagnoseError(
  input: string | Record<string, unknown> | readonly unknown[],
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly limit?: number;
    readonly deepTheory?: boolean;
    readonly env?: Record<string, string | undefined>;
  },
): {
  readonly ok: boolean;
  readonly source: string;
  readonly query: string;
  readonly matchedCodes: readonly string[];
  readonly rootCause: Record<string, unknown> | null;
  readonly matches: readonly Record<string, unknown>[];
  readonly deepTheory?: { readonly available: boolean; readonly reason?: string; readonly results?: unknown };
};
export function lookupDocs(
  query: string,
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly limit?: number;
    readonly includeAst?: boolean;
    readonly deepTheory?: boolean;
    readonly env?: Record<string, string | undefined>;
  },
): {
  readonly ok: boolean;
  readonly query: string;
  readonly rootDir: string;
  readonly totalHits: number;
  readonly hits: readonly Record<string, unknown>[];
  readonly deepTheory?: { readonly available: boolean; readonly reason?: string; readonly results?: unknown };
};
export type ScenePatchOperation =
  | { readonly op: 'upsert_entity'; readonly entity?: Record<string, unknown>; readonly id?: string; readonly merge?: boolean; readonly replace?: boolean; readonly index?: number; readonly [k: string]: unknown }
  | { readonly op: 'remove_entity'; readonly id: string; readonly ignoreMissing?: boolean }
  | { readonly op: 'move_entity'; readonly id: string; readonly position?: readonly [number, number, number]; readonly delta?: readonly [number, number, number]; readonly rotation?: readonly [number, number, number, number]; readonly scale?: unknown }
  | { readonly op: 'set_static_chunk'; readonly chunk?: Record<string, unknown>; readonly id?: string; readonly remove?: boolean; readonly [k: string]: unknown }
  | { readonly op: 'set_light'; readonly light?: Record<string, unknown>; readonly id?: string; readonly index?: number; readonly remove?: boolean; readonly [k: string]: unknown }
  | { readonly op: 'set_camera'; readonly camera?: Record<string, unknown>; readonly target?: 'main' | 'waypoint'; readonly waypointIndex?: number; readonly [k: string]: unknown }
  | { readonly op: 'set_audio_emitter'; readonly emitter?: Record<string, unknown>; readonly id?: string; readonly remove?: boolean; readonly [k: string]: unknown };
export function assertNoPrototypePollution(value: unknown, ptr?: string): void;
export function patchSceneFile(
  scenePath: string,
  operations: ScenePatchOperation | readonly ScenePatchOperation[],
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly manifest?: string;
    readonly manifestShapes?: Iterable<string>;
    readonly dryRun?: boolean;
    readonly strict?: boolean;
    readonly rejectOverlaps?: boolean;
  },
): Promise<{
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly wroteFile: boolean;
  readonly strict: boolean;
  readonly scenePath: string;
  readonly rootDir: string;
  readonly beforeSha256: string;
  readonly afterSha256: string;
  readonly changed: boolean;
  readonly appliedOps: readonly Record<string, unknown>[];
  readonly errorCount: number;
  readonly warningCount: number;
  readonly diagnostics: readonly CliDiagnostic[];
  readonly summary: Record<string, unknown>;
}>;
export function diffTraces(
  traceA: string | Record<string, unknown>,
  traceB: string | Record<string, unknown>,
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly maxInputDiffs?: number;
    readonly entitiesA?: readonly Record<string, unknown>[];
    readonly entitiesB?: readonly Record<string, unknown>[];
    readonly oracleA?: Record<string, unknown>;
    readonly oracleB?: Record<string, unknown>;
  },
): {
  readonly identical: boolean;
  readonly firstDivergingTick: number | null;
  readonly firstCheckpointDivergenceTick: number | null;
  readonly firstInputDivergenceTick: number | null;
  readonly metadataEqual: boolean;
  readonly metadataDiffs: readonly Record<string, unknown>[];
  readonly totalInputDiffs: number;
  readonly inputDeltas: readonly Record<string, unknown>[];
  readonly stateHashDelta: Record<string, unknown>;
  readonly entityPoseDeltas: readonly Record<string, unknown>[];
  readonly oracleDelta: Record<string, unknown> | null;
  readonly ticksA: number;
  readonly ticksB: number;
  readonly checkpointsA: number;
  readonly checkpointsB: number;
};
export function runDocCommand(argv: readonly string[], options?: Record<string, unknown>): Promise<number>;
export function runSceneCommand(argv: readonly string[], options?: Record<string, unknown>): Promise<number>;
export function runTraceCommand(argv: readonly string[], options?: Record<string, unknown>): Promise<number>;
export function runBugReportCommand(argv: readonly string[], options?: Record<string, unknown>): Promise<number>;
export function redactBugReportData<T>(value: T, options?: { readonly projectRoot?: string; readonly cwd?: string }): T;
export function validateBugReport(
  report: unknown,
  options?: { readonly cwd?: string; readonly root?: string; readonly rootDir?: string },
): { readonly ok: boolean; readonly diagnostics: readonly CliDiagnostic[] };
export function generateBugReport(
  options?: {
    readonly cwd?: string;
    readonly root?: string;
    readonly projectRoot?: string;
    readonly lockPath?: string;
    readonly cacheDir?: string;
    readonly wasmDir?: string;
    readonly mirror?: string;
    readonly bundle?: string;
    readonly url?: string;
    readonly trace?: string;
    readonly entry?: string;
    readonly scene?: string;
    readonly notes?: string;
    readonly out?: string;
    readonly allowUnattested?: boolean;
    readonly allowCustomRepo?: boolean;
    readonly offline?: boolean;
    readonly deterministicWasm?: boolean;
    readonly env?: Record<string, string | undefined>;
  },
  deps?: Record<string, unknown>,
): Promise<{
  readonly ok: boolean;
  readonly outPath: string | null;
  readonly rootDir: string;
  readonly report: Record<string, unknown>;
  readonly diagnostics: readonly CliDiagnostic[];
}>;
export function readInstalledAbiPackageVersions(projectRoot: string): Record<string, unknown>;
export function scanProjectForAbiV4Migration(projectRoot: string): {
  readonly srcFindings: readonly Record<string, unknown>[];
  readonly staleBundles: readonly Record<string, unknown>[];
};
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
  readonly allowCustomRepo: boolean;
  readonly migrateAbi: boolean;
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
