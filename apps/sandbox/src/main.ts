import {
  type BrowserAudioGate04Options,
  type BrowserAudioGate04Result,
  runBrowserAudioWorkletGate04,
} from '@3engine/audio-host';
import {
  type EngineBootstrapHandle,
  type ParsedEngineUrlFlags,
  bootstrapEngine,
  parseEngineUrlFlags,
  resolveWasmBaseUrl,
} from '@3engine/engine-runtime';

export type { BrowserAudioGate04Options, BrowserAudioGate04Result };

function resolveAppWasmBaseUrl(): string {
  return resolveWasmBaseUrl(window, undefined, import.meta.env.BASE_URL);
}

function runSandboxAudioGate04(
  wasmUrl = `${resolveAppWasmBaseUrl()}/engine_audio_dsp.wasm`,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  return runBrowserAudioWorkletGate04(wasmUrl, options);
}

function showRuntimeErrorBanner(message: string): void {
  let banner = document.getElementById('e3-runtime-error-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'e3-runtime-error-banner';
    banner.className = 'e3-runtime-error-banner';
    banner.setAttribute('role', 'alert');
    document.body.appendChild(banner);
  }
  banner.textContent = `3.engine runtime notice: ${message}`;
}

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

window.__RUN_AUDIO_GATE_04__ = runSandboxAudioGate04;
window.__RUN_GATE_0_4_BROWSER_WORKLET__ = runSandboxAudioGate04;
window.__ENGINE_RUNTIME_ERRORS__ = [];

async function startSandbox(flags: ParsedEngineUrlFlags): Promise<EngineBootstrapHandle> {
  const canvas = document.getElementById('engine-canvas') as HTMLCanvasElement | null;
  const uiMount = document.getElementById('ui-layer') as HTMLElement | null;
  if (!canvas || !uiMount) {
    throw new Error('Missing #engine-canvas or #ui-layer mount elements');
  }

  const handle = await bootstrapEngine({
    canvas,
    uiMount,
    wasmBaseUrl: resolveAppWasmBaseUrl(),
    forceWebGL: flags.forceWebGL,
    forceModeB: flags.forceModeB,
    forceSimd128: flags.forceSimd128,
    quality: flags.quality,
    enablePostProcessing: !flags.disablePostProcessing,
    enableHud: !flags.disableHud,
    onRuntimeError: (err) => {
      const msg = err.message || String(err);
      window.__ENGINE_RUNTIME_ERRORS__?.push(msg);
      showRuntimeErrorBanner(msg);
      console.error('[3.engine runtime error]', err);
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
  window.__ENGINE_READY__ = startSandbox(initialFlags).catch((err) => {
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    window.__ENGINE_BOOT_ERROR__ = msg;
    showRuntimeErrorBanner(err instanceof Error ? err.message : String(err));
    console.error('[3.engine boot error]', err);
    throw err;
  });
}
