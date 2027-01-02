import type { Plugin } from 'vite';

export const EXPECTED_WASM_FILES: readonly [
  'gerry_sim_simd128.wasm',
  'gerry_sim_relaxed.wasm',
  'gerry_audio_dsp.wasm',
];

export const EXPECTED_2D_WASM_FILES: readonly [
  'gerry_sim_2d_simd128.wasm',
  'gerry_sim_2d_relaxed.wasm',
  'gerry_audio_dsp.wasm',
];

export const OPTIONAL_WASM_FILES: readonly ['gerry_audio_dsp.lite.wasm'];

export const ENGINE_CSP_HEADER: string;
export const ENGINE_DEV_CSP_HEADER: string;
export const BASIS_WORKER_CSP_HEADER: string;

export interface EngineWasmPluginOptions {
  readonly dir?: string;
  readonly configPath?: string;
  readonly lockPath?: string;
  readonly cacheDir?: string;
  readonly mirror?: string;
  readonly offline?: boolean;
  readonly strict?: boolean;
  readonly allowUnattested?: boolean;
  readonly quiet?: boolean;
}

export interface EngineSceneBundlePluginOptions {
  readonly dir?: string;
  readonly files?: readonly string[];
  readonly mountPath?: string;
  readonly outDir?: string;
}

export interface EngineVitePluginOptions {
  readonly wasmDir?: string;
  readonly wasm?: string | EngineWasmPluginOptions;
  readonly sceneBundlesDir?: string;
  readonly gscnbDir?: string;
  readonly sceneBundlesMountPath?: string;
  readonly sceneBundles?: string | EngineSceneBundlePluginOptions;
  readonly mode?: '3d' | '2d';
  readonly namePrefix?: string;
  readonly projectRoot?: string;
  readonly expectedWasmFiles?: readonly string[];
  readonly validateSceneOnHmr?: boolean;
  readonly logger?: {
    info?(msg: string): void;
    warn?(msg: string): void;
    error?(msg: string): void;
  };
  readonly env?: Record<string, string | undefined>;
  readonly ensureWasm?: (options: Record<string, unknown>) => Promise<{ readonly wasmDir: string }>;
}

export interface ResolvedWasmDirResult {
  readonly wasmDir: string;
  readonly source:
    | 'option:wasmDir'
    | 'option:wasm'
    | 'option:wasm.dir'
    | 'env:GERRY_WASM_DIR'
    | 'config:gerry.config.json'
    | 'cli:ensureWasm';
  readonly ensureResult?: unknown;
}

export function isBasisTranscoderWorkerPath(rawUrl: string): boolean;

export function applySecurityAndIsolationHeaders(
  res: { setHeader(name: string, value: string): void },
  isDev?: boolean,
  options?: { readonly isBasisWorker?: boolean },
): void;

export function resolveSafeWasmFilePath(wasmDir: string, fileName: string): string | null;

export function resolveSafeSceneBundlePath(bundleDir: string, rawRelPath: string): string | null;

export function resolveExpectedWasmFiles(
  options?: EngineVitePluginOptions,
  projectRoot?: string,
): readonly string[];

export function resolveExplicitOrConfiguredWasmDir(
  options?: EngineVitePluginOptions,
): ResolvedWasmDirResult | null;

export function resolveEngineWasmDir(
  options?: EngineVitePluginOptions,
): Promise<ResolvedWasmDirResult>;

export function createBasisEsmShimPlugin(namePrefix?: string): Plugin;

export function createEngineVitePlugins(options?: EngineVitePluginOptions): Plugin[];

export function gerryEngine(options?: EngineVitePluginOptions): Plugin[];
