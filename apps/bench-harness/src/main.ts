import {
  type BrowserAudioGate04Options,
  type BrowserAudioGate04Result,
  runBrowserAudioWorkletGate04,
} from '@3engine/audio-host';
import {
  type EngineBootstrapHandle,
  type ParsedEngineUrlFlags,
  bootstrapEngine,
  detectEngineHostCapabilities,
  parseEngineUrlFlags,
  resolveWasmBaseUrl,
} from '@3engine/engine-runtime';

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

export const benchCapabilities = detectEngineHostCapabilities();

function resolveBenchWasmBaseUrl(): string {
  return resolveWasmBaseUrl(window, undefined, import.meta.env.BASE_URL);
}

function runBenchAudioGate04(
  wasmUrl = `${resolveBenchWasmBaseUrl()}/engine_audio_dsp.wasm`,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  return runBrowserAudioWorkletGate04(wasmUrl, options);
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
      console.error('[3.engine bench runtime error]', err);
    },
  });

  window.__ENGINE__ = handle;
  window.addEventListener(
    'pagehide',
    () => {
      void handle.dispose().catch(() => {});
    },
    { once: true },
  );
  return handle;
}

const initialFlags = parseEngineUrlFlags(window.location.search);
if (!initialFlags.noBoot) {
  window.__ENGINE_READY__ = bootBenchHarness(initialFlags).catch((err) => {
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    window.__ENGINE_BOOT_ERROR__ = msg;
    console.error('[3.engine bench boot error]', err);
    throw err;
  });
}
