import {
  type BrowserAudioGate04Options,
  type BrowserAudioGate04Result,
  runBrowserAudioWorkletGate04,
} from '@gerry-engine/audio-host';
import {
  type EngineBootstrapHandle,
  type ParsedEngineUrlFlags,
  bootstrapEngine,
  detectEngineHostCapabilities,
  parseEngineUrlFlags,
  resolveWasmBaseUrl,
} from '@gerry-engine/runtime';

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
  wasmUrl = `${resolveBenchWasmBaseUrl()}/gerry_audio_dsp.wasm`,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  return runBrowserAudioWorkletGate04(wasmUrl, options);
}

let primaryBenchErrorMessage: string | null = null;
let additionalBenchErrorCount = 0;

function showBenchRuntimeErrorBanner(message: string): void {
  if (primaryBenchErrorMessage === null) {
    primaryBenchErrorMessage = message;
  } else {
    additionalBenchErrorCount += 1;
  }

  let banner = document.getElementById('ge-runtime-error-banner');
  let msgEl = document.getElementById('ge-runtime-error-text');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'ge-runtime-error-banner';
    banner.className = 'ge-runtime-error-banner';
    banner.setAttribute('role', 'alert');

    msgEl = document.createElement('span');
    msgEl.id = 'ge-runtime-error-text';
    msgEl.className = 'ge-runtime-error-text';

    const actions = document.createElement('div');
    actions.className = 'ge-runtime-error-actions';

    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'ge-runtime-error-btn';
    reloadBtn.setAttribute('data-action', 'reload-engine');
    reloadBtn.textContent = 'Reload';
    reloadBtn.addEventListener('click', () => {
      window.location.reload();
    });

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'ge-runtime-error-btn';
    dismissBtn.setAttribute('data-action', 'dismiss-error');
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.addEventListener('click', () => {
      banner?.remove();
    });

    actions.append(reloadBtn, dismissBtn);
    banner.append(msgEl, actions);
    document.body.appendChild(banner);
  }
  if (msgEl) {
    const suffix =
      additionalBenchErrorCount > 0 ? ` (+${additionalBenchErrorCount} more)` : '';
    msgEl.textContent = `Gerry Engine bench runtime notice: ${primaryBenchErrorMessage}${suffix}`;
  }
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
      showBenchRuntimeErrorBanner(msg);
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
    showBenchRuntimeErrorBanner(err instanceof Error ? err.message : String(err));
    console.error('[Gerry Engine standalone audio boot error]', err);
    throw err;
  });
} else if (!initialFlags.noBoot) {
  window.__ENGINE_READY__ = bootBenchHarness(initialFlags).catch((err) => {
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    window.__ENGINE_BOOT_ERROR__ = msg;
    showBenchRuntimeErrorBanner(err instanceof Error ? err.message : String(err));
    console.error('[Gerry Engine bench boot error]', err);
    throw err;
  });
}
