import type {
  BrowserAudioGate04Options,
  BrowserAudioGate04Result,
} from '@gerry-engine/audio-host';
import type { GameHandle } from '@gerry-engine/gameplay';

export type { BrowserAudioGate04Options, BrowserAudioGate04Result };

function resolveAppWasmBaseUrl(): string {
  const basePath = (import.meta.env.BASE_URL ?? './').replace(/\/?$/, '/');
  return new URL(`${basePath}wasm`, window.location.href).href.replace(/\/+$/, '');
}

async function runSandboxAudioGate04(
  wasmUrl = `${resolveAppWasmBaseUrl()}/gerry_audio_dsp.wasm`,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  const { runBrowserAudioWorkletGate04 } = await import('@gerry-engine/audio-host');
  return runBrowserAudioWorkletGate04(wasmUrl, options);
}

function hideBootCurtain(): void {
  const curtain = document.getElementById('ge-boot-curtain');
  if (!curtain) return;
  if (curtain.getAttribute('data-ready') !== 'true') {
    curtain.setAttribute('data-ready', 'true');
  }
  if (curtain.getAttribute('aria-hidden') !== 'true') {
    curtain.setAttribute('aria-hidden', 'true');
  }
}

function mountInspectorCompanion(): void {
  hideBootCurtain();
  const root = document.getElementById('ui-layer') ?? document.body;
  const shell = document.createElement('section');
  shell.id = 'ge-inspector-companion';
  shell.className = 'ge-companion-shell';

  const header = document.createElement('div');
  header.className = 'ge-companion-head';

  const title = document.createElement('h1');
  title.className = 'ge-foundry-title';
  title.textContent = 'GERRY ENGINE v0.6.6 — LIVE INSPECTOR COMPANION';

  const badge = document.createElement('span');
  badge.className = 'ge-foundry-badge';
  badge.textContent = 'BroadcastChannel · Live Snapshot';

  header.append(title, badge);

  const status = document.createElement('p');
  status.className = 'ge-inspector-telemetry';
  status.textContent = 'Listening on BroadcastChannel("gerry-inspector")…';

  const pre = document.createElement('pre');
  pre.className = 'ge-companion-pre';
  pre.textContent = 'Waiting for snapshot from main viewport tab…';

  shell.append(header, status, pre);
  root.appendChild(shell);

  if (typeof BroadcastChannel !== 'function') {
    status.textContent = 'BroadcastChannel is unavailable in this browser context.';
    return;
  }

  const channel = new BroadcastChannel('gerry-inspector');
  channel.onmessage = (ev: MessageEvent<unknown>) => {
    const data = ev.data as { type?: string; snapshot?: Record<string, unknown> } | null;
    if (!data || data.type !== 'INSPECTOR_SNAPSHOT' || !data.snapshot) return;
    status.textContent = `Updated ${new Date().toLocaleTimeString()} · ${String(data.snapshot.hostMode ?? '')} · ${String(data.snapshot.backend ?? '').toUpperCase()}`;
    pre.textContent = JSON.stringify(data.snapshot, null, 2);
  };
  channel.postMessage({ type: 'INSPECTOR_GET_SNAPSHOT' });
  window.addEventListener('pagehide', () => channel.close(), { once: true });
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
    __ENGINE__?: GameHandle;
    __ENGINE_READY__?: Promise<GameHandle>;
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

async function startSandbox(): Promise<GameHandle> {
  const canvas = document.getElementById('engine-canvas') as HTMLCanvasElement | null;
  const uiMount = document.getElementById('ui-layer') as HTMLElement | null;
  if (!canvas || !uiMount) {
    throw new Error('Missing #engine-canvas or #ui-layer mount elements');
  }

  const dim2 = new URLSearchParams(window.location.search).get('dim') === '2';
  const [{ parseEngineUrlFlags, resolveWasmBaseUrl }, showcaseMod] = await Promise.all([
    import('@gerry-engine/runtime/flags'),
    dim2 ? import('./showcase/sector2d') : import('./showcase/foundry'),
  ]);
  const flags = parseEngineUrlFlags(window.location.search);
  const wasmBaseUrl = resolveWasmBaseUrl(window, undefined, import.meta.env.BASE_URL);
  const onRuntimeError = (err: Error): void => {
    const msg = err.message || String(err);
    window.__ENGINE_RUNTIME_ERRORS__?.push(msg);
    showRuntimeErrorBanner(msg);
    console.error('[Gerry Engine runtime error]', err);
  };

  const startShowcase =
    'startSector2dShowcase' in showcaseMod
      ? showcaseMod.startSector2dShowcase
      : showcaseMod.startFoundryShowcase;
  const handle = await startShowcase({
    canvas,
    uiMount,
    flags,
    wasmBaseUrl,
    onRuntimeError,
  });

  window.__ENGINE__ = handle;
  hideBootCurtain();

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

const searchParams = new URLSearchParams(window.location.search);
const noBootRaw = searchParams.get('noBoot');
const noBoot = noBootRaw === '1' || noBootRaw === 'true';
const companionMode = searchParams.get('companion') === '1';

if (companionMode) {
  mountInspectorCompanion();
} else if (noBoot) {
  hideBootCurtain();
} else {
  window.__ENGINE_READY__ = startSandbox().catch((err) => {
    hideBootCurtain();
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    window.__ENGINE_BOOT_ERROR__ = msg;
    showRuntimeErrorBanner(err instanceof Error ? err.message : String(err));
    console.error('[Gerry Engine boot error]', err);
    throw err;
  });
}
