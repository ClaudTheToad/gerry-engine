import {
  type BrowserAudioGate04Options,
  type BrowserAudioGate04Result,
  runBrowserAudioWorkletGate04,
} from '@gerry-engine/audio-host';
import {
  type EngineBootstrapHandle,
  type ParsedEngineUrlFlags,
  bootstrapEngine,
  parseEngineUrlFlags,
  resolveWasmBaseUrl,
} from '@gerry-engine/runtime';
import {
  attachPauseModeSwitcher,
  resolveRequestedSandboxMode,
} from './modes/mode-switcher';

export type { BrowserAudioGate04Options, BrowserAudioGate04Result };

function resolveAppWasmBaseUrl(): string {
  return resolveWasmBaseUrl(window, undefined, import.meta.env.BASE_URL);
}

function runSandboxAudioGate04(
  wasmUrl = `${resolveAppWasmBaseUrl()}/gerry_audio_dsp.wasm`,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  return runBrowserAudioWorkletGate04(wasmUrl, options);
}

let primaryErrorMessage: string | null = null;
let additionalErrorCount = 0;

function showRuntimeErrorBanner(message: string): void {
  if (primaryErrorMessage === null) {
    primaryErrorMessage = message;
  } else {
    additionalErrorCount += 1;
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
      additionalErrorCount > 0 ? ` (+${additionalErrorCount} more)` : '';
    msgEl.textContent = `Gerry Engine runtime notice: ${primaryErrorMessage}${suffix}`;
  }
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

  const wasmBaseUrl = resolveAppWasmBaseUrl();
  const requestedMode = resolveRequestedSandboxMode(window.location.search);
  const onRuntimeError = (err: Error): void => {
    const msg = err.message || String(err);
    window.__ENGINE_RUNTIME_ERRORS__?.push(msg);
    showRuntimeErrorBanner(msg);
    console.error('[Gerry Engine runtime error]', err);
  };

  let handle: EngineBootstrapHandle;
  if (requestedMode === 'quickstart') {
    const { startQuickstartMode } = await import('./modes/quickstart');
    handle = await startQuickstartMode({
      canvas,
      uiMount,
      flags,
      wasmBaseUrl,
      onRuntimeError,
    });
  } else if (requestedMode === 'horde') {
    const { startHordeMode } = await import('./modes/horde');
    handle = await startHordeMode({
      canvas,
      uiMount,
      flags,
      wasmBaseUrl,
      onRuntimeError,
    });
  } else if (requestedMode === 'slice') {
    const { startSliceMode } = await import('./modes/slice');
    handle = await startSliceMode({
      canvas,
      uiMount,
      flags,
      wasmBaseUrl,
      onRuntimeError,
    });
  } else {
    handle = await bootstrapEngine({
      canvas,
      uiMount,
      wasmBaseUrl,
      forceWebGL: flags.forceWebGL,
      forceModeB: flags.forceModeB,
      forceSimd128: flags.forceSimd128,
      quality: flags.quality,
      enablePostProcessing: !flags.disablePostProcessing,
      enableHud: !flags.disableHud,
      collisionDebug: flags.debug === 'collision',
      navDebug: flags.navdebug || flags.nav,
      onRuntimeError,
    });
  }

  attachPauseModeSwitcher(uiMount, requestedMode);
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
if (!initialFlags.noBoot) {
  window.__ENGINE_READY__ = startSandbox(initialFlags).catch((err) => {
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    window.__ENGINE_BOOT_ERROR__ = msg;
    showRuntimeErrorBanner(err instanceof Error ? err.message : String(err));
    console.error('[Gerry Engine boot error]', err);
    throw err;
  });
}
