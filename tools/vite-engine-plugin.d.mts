import type { Plugin } from 'vite';

export const ENGINE_CSP_HEADER: string;
export const ENGINE_DEV_CSP_HEADER: string;
export const BASIS_WORKER_CSP_HEADER: string;

export function isBasisTranscoderWorkerPath(rawUrl: string): boolean;

export function applySecurityAndIsolationHeaders(
  res: { setHeader(name: string, value: string): void },
  isDev?: boolean,
  options?: { readonly isBasisWorker?: boolean },
): void;

export function resolveSafeWasmFilePath(wasmDir: string, fileName: string): string | null;

export function createBasisEsmShimPlugin(namePrefix?: string): Plugin;

export function createEngineVitePlugins(options: {
  readonly wasmDir: string;
  readonly namePrefix?: string;
}): Plugin[];
