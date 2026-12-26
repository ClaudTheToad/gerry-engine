import { INPUT_FRAME_STATE_BYTES, supportsWasmRelaxedSimd } from '@3engine/abi';

export interface EngineHostCapabilities {
  readonly crossOriginIsolated: boolean;
  readonly supportsOffscreenCanvas: boolean;
  readonly supportsWebGPU: boolean;
  readonly supportsRelaxedSimd: boolean;
  readonly mode: 'mode-a-worker-sab' | 'mode-b-mainthread-fallback';
}

export function detectEngineHostCapabilities(
  globalScope: typeof globalThis = globalThis,
): EngineHostCapabilities {
  const isolated = Boolean(
    (globalScope as { crossOriginIsolated?: boolean }).crossOriginIsolated &&
      typeof SharedArrayBuffer !== 'undefined',
  );
  const offscreen = typeof OffscreenCanvas !== 'undefined';
  const nav = (globalScope as { navigator?: { gpu?: unknown } }).navigator;
  const webgpu = Boolean(nav && 'gpu' in nav && nav.gpu);
  const relaxed = supportsWasmRelaxedSimd();
  return {
    crossOriginIsolated: isolated,
    supportsOffscreenCanvas: offscreen,
    supportsWebGPU: webgpu,
    supportsRelaxedSimd: relaxed,
    mode: isolated && offscreen ? 'mode-a-worker-sab' : 'mode-b-mainthread-fallback',
  };
}

export const ENGINE_RUNTIME_INPUT_BYTES = INPUT_FRAME_STATE_BYTES;

export * from './types';
export * from './runtime-core';
export * from './bootstrap';
