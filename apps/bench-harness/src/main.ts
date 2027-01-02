import {
  supportsWasmRelaxedSimd,
  supportsWasmSimd128,
} from '@gerry-engine/abi';
import type {
  BrowserAudioGate04Options,
  BrowserAudioGate04Result,
} from '@gerry-engine/audio-host/gate';
import type { EngineBootstrapHandle } from '@gerry-engine/runtime/bootstrap';
import {
  type ParsedEngineUrlFlags,
  parseEngineUrlFlags,
  resolveWasmBaseUrl,
} from '@gerry-engine/runtime/flags';
import { showRuntimeErrorBanner } from '@gerry-engine/ui-layer/error-banner';

export type { BrowserAudioGate04Options, BrowserAudioGate04Result };

declare global {
  interface Window {
    __ENGINE__?: EngineBootstrapHandle;
    __ENGINE_READY__?: Promise<EngineBootstrapHandle>;
    __ENGINE_BOOT_ERROR__?: string;
    __ENGINE_RUNTIME_ERRORS__?: string[];
    __RUN_AUDIO_GATE_04__?: (
      wasmUrl?: string,
      options?: BrowserAudioGate04Options,
    ) => Promise<BrowserAudioGate04Result>;
    __RUN_GATE_0_4_BROWSER_WORKLET__?: (
      wasmUrl?: string,
      options?: BrowserAudioGate04Options,
    ) => Promise<BrowserAudioGate04Result>;
  }
}

function detectBenchHostCapabilities() {
  const isolated = Boolean(
    globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined',
  );
  const offscreen = typeof OffscreenCanvas !== 'undefined';
  const workerSupported = typeof Worker !== 'undefined';
  const canTransfer =
    typeof HTMLCanvasElement !== 'undefined'
      ? typeof HTMLCanvasElement.prototype?.transferControlToOffscreen === 'function'
      : offscreen;
  const webgpu = Boolean(typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu);
  const simd128 = supportsWasmSimd128();
  const relaxed = supportsWasmRelaxedSimd();
  return {
    crossOriginIsolated: isolated,
    supportsOffscreenCanvas: offscreen,
    supportsTransferControlToOffscreen: canTransfer,
    supportsWorker: workerSupported,
    supportsWebGPU: webgpu,
    supportsSimd128: simd128,
    supportsRelaxedSimd: relaxed,
    mode:
      isolated && offscreen && canTransfer && workerSupported
        ? ('mode-a-worker-sab' as const)
        : ('mode-b-mainthread-fallback' as const),
  };
}

export const benchCapabilities = detectBenchHostCapabilities();

function resolveBenchWasmBaseUrl(): string {
  return resolveWasmBaseUrl(window, undefined, import.meta.env.BASE_URL);
}

async function runBenchAudioGate04(
  wasmUrl = `${resolveBenchWasmBaseUrl()}/gerry_audio_dsp.wasm`,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  const { runBrowserAudioWorkletGate04 } = await import('@gerry-engine/audio-host/gate');
  return runBrowserAudioWorkletGate04(wasmUrl, options);
}

function showBenchRuntimeErrorBanner(message: string, detail?: string): void {
  showRuntimeErrorBanner({
    title: 'Gerry Engine bench runtime notice',
    message,
    detail,
    onReload: () => {
      window.location.reload();
    },
  });
}

window.__RUN_AUDIO_GATE_04__ = runBenchAudioGate04;
window.__RUN_GATE_0_4_BROWSER_WORKLET__ = runBenchAudioGate04;
window.__ENGINE_RUNTIME_ERRORS__ = [];

async function bootBenchHarness(flags: ParsedEngineUrlFlags): Promise<EngineBootstrapHandle> {
  const canvas = document.getElementById('bench-canvas') as HTMLCanvasElement | null;
  const uiMount = document.getElementById('ui-layer') as HTMLElement | null;
  if (!canvas || !uiMount) {
    throw new Error('Missing #bench-canvas or #ui-layer mount elements');
  }

  const { bootstrapEngine } = await import('@gerry-engine/runtime/bootstrap');
  const handle = await bootstrapEngine({
    canvas,
    uiMount,
    wasmBaseUrl: resolveBenchWasmBaseUrl(),
    forceWebGL: flags.forceWebGL,
    forceModeB: flags.forceModeB,
    forceSimd128: flags.forceSimd128,
    quality: flags.quality,
    enablePostProcessing: !flags.disablePostProcessing,
    enableHud: !flags.disableHud,
    onRuntimeError: (err) => {
      const msg = err.message || String(err);
      window.__ENGINE_RUNTIME_ERRORS__?.push(msg);
      showBenchRuntimeErrorBanner(msg, err.stack);
      console.error('[Gerry Engine bench runtime error]', err);
    },
  });

  window.__ENGINE__ = handle;
  let disposedOnPageHide = false;
  window.addEventListener(
    'pagehide',
    () => {
      disposedOnPageHide = true;
      void handle.dispose().catch(() => {});
    },
    { once: true },
  );
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted && disposedOnPageHide) {
      window.location.reload();
    }
  });
  return handle;
}

const initialFlags = parseEngineUrlFlags(window.location.search);
const isStandaloneAudio =
  new URLSearchParams(window.location.search).get('standaloneAudio') === '1';

if (isStandaloneAudio) {
  const canvas = document.getElementById('bench-canvas') as HTMLCanvasElement | null;
  if (!canvas) {
    throw new Error('Missing #bench-canvas element for standalone audio harness');
  }
  window.__STANDALONE_AUDIO_READY__ = import('./standalone-audio')
    .then(({ startStandaloneAudioHarness }) => startStandaloneAudioHarness(canvas))
    .catch((err) => {
      const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
      window.__STANDALONE_AUDIO_ERROR__ = msg;
      showBenchRuntimeErrorBanner(
        err instanceof Error ? err.message : String(err),
        err instanceof Error ? err.stack : undefined,
      );
      console.error('[Gerry Engine standalone audio boot error]', err);
      throw err;
    });
} else if (!initialFlags.noBoot) {
  window.__ENGINE_READY__ = bootBenchHarness(initialFlags).catch((err) => {
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    window.__ENGINE_BOOT_ERROR__ = msg;
    showBenchRuntimeErrorBanner(
      err instanceof Error ? err.message : String(err),
      err instanceof Error ? err.stack : undefined,
    );
    console.error('[Gerry Engine bench boot error]', err);
    throw err;
  });
}
