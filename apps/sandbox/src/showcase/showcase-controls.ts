import type {
  EngineAiSnapshot,
  EngineHostMode,
  EngineInspectorController,
  EngineInspectorDebugState,
  EngineNavSnapshot,
  EngineRuntimeMetrics,
} from '@gerry-engine/runtime';
import type { RenderBackendKind } from '@gerry-engine/renderer-webgpu';

export type ShowcaseDimMode = '3d' | '2d';

export interface ShowcaseUrlPatch {
  readonly dim?: 2 | 3;
  readonly bundle?: boolean;
  readonly inspector?: boolean;
}

export interface ShowcaseV04Handle {
  readonly backend: RenderBackendKind;
  readonly hostMode: EngineHostMode;
  readonly inspector?: EngineInspectorController;
}

export interface ShowcaseV04ControlsOptions {
  readonly doc: Document;
  readonly mode: ShowcaseDimMode;
  readonly handle: ShowcaseV04Handle;
  readonly bundleMode: boolean;
  readonly inspectorMode: boolean;
  readonly panel: HTMLElement;
  readonly capAnchorBeforeEl: HTMLElement;
}

export interface ShowcaseV04ControlsController {
  dispose(): void;
}

const INSPECTOR_TELEMETRY_INTERVAL_MS = 350;

/**
 * Builds the next showcase URL while preserving active engine flags
 * (`bundle`, `inspector`, `preset`, `forceWebGL`, `forceModeB`, `noPost`, `forceSimd128`, etc.).
 */
export function buildShowcaseUrl(currentHref: string, patch: ShowcaseUrlPatch): string {
  const url = new URL(currentHref);
  if (patch.dim === 2) {
    url.searchParams.set('dim', '2');
  } else if (patch.dim === 3) {
    url.searchParams.delete('dim');
  }

  if (patch.bundle === true) {
    url.searchParams.set('bundle', '1');
  } else if (patch.bundle === false) {
    url.searchParams.delete('bundle');
  }

  if (patch.inspector === true) {
    url.searchParams.set('inspector', '1');
  } else if (patch.inspector === false) {
    url.searchParams.delete('inspector');
  }

  return url.toString();
}

function getActiveInspector(
  doc: Document,
  handle: ShowcaseV04Handle,
): EngineInspectorController | null {
  const win = doc.defaultView as
    | (Window & { __GERRY_INSPECTOR__?: EngineInspectorController })
    | null;
  const ctrl = win?.__GERRY_INSPECTOR__ ?? handle.inspector ?? null;
  return ctrl && !ctrl.isDisposed ? ctrl : null;
}

function isNavDebugActive(navDebug: EngineInspectorDebugState['navDebug']): boolean {
  return typeof navDebug === 'boolean' ? navDebug : navDebug.enabled !== false;
}

function formatTelemetryReadout(
  metrics: EngineRuntimeMetrics,
  navSnapshot: EngineNavSnapshot,
  aiSnapshot: EngineAiSnapshot,
): string {
  const fpsStr = Number.isFinite(metrics.fps) ? metrics.fps.toFixed(0) : '0';
  const simUsStr = Math.round(metrics.simStepUs).toLocaleString();
  const gpuUsStr = Math.round(metrics.gpuEncodeUs).toLocaleString();
  const vramMbStr = (metrics.vramTexturesBytes / (1024 * 1024)).toFixed(1);
  const navStr = navSnapshot.info
    ? `${navSnapshot.info.width}x${navSnapshot.info.height}`
    : '—';
  const aiCount = aiSnapshot.stats?.activeAgents ?? 0;
  return `${fpsStr} FPS · Sim ${simUsStr} µs · GPU ${gpuUsStr} µs · VRAM ${vramMbStr} MB · Nav ${navStr} / AI ${aiCount}`;
}

function navigateTo(doc: Document, nextUrl: string): void {
  doc.defaultView?.location.assign(nextUrl);
}

/**
 * Attaches strict-CSP v0.4.0 capability pills, 3D<->2D / `.gscnb` / Inspector navigation,
 * and a collapsible Live Inspector drawer (`<= 4 Hz` telemetry ONLY while open).
 */
export function attachShowcaseV04Controls(
  opts: ShowcaseV04ControlsOptions,
): ShowcaseV04ControlsController {
  const { doc, mode, handle, bundleMode, inspectorMode, panel, capAnchorBeforeEl } = opts;
  const is3d = mode === '3d';

  const capRow = doc.createElement('div');
  capRow.className = 'ge-foundry-cap-row';
  capRow.setAttribute('aria-label', 'Active Engine Capabilities');

  const caps: ReadonlyArray<{ readonly label: string; readonly active: boolean }> = [
    {
      label: handle.backend === 'webgpu' ? 'WebGPU Indirect' : 'WebGL2 UBO',
      active: handle.backend === 'webgpu',
    },
    {
      label: is3d ? 'Spot Shadow 2048²' : 'Rapier2D · Tiled .tmj',
      active: true,
    },
    {
      label: bundleMode ? '.gscnb 1-Fetch' : '.gscene/1',
      active: bundleMode,
    },
  ];

  for (const cap of caps) {
    const pill = doc.createElement('span');
    pill.className = cap.active
      ? 'ge-foundry-cap-pill ge-foundry-cap-pill--active'
      : 'ge-foundry-cap-pill';
    pill.textContent = cap.label;
    capRow.appendChild(pill);
  }
  panel.insertBefore(capRow, capAnchorBeforeEl);

  const navRow = doc.createElement('div');
  navRow.className = 'ge-foundry-actions ge-foundry-actions--nav';

  const dimBtn = doc.createElement('button');
  dimBtn.id = is3d ? 'ge-foundry-dim2-btn' : 'ge-sector2d-dim3-btn';
  dimBtn.type = 'button';
  dimBtn.className = 'ge-foundry-btn';
  dimBtn.textContent = is3d ? '2D Tiled' : '3D Foundry';
  dimBtn.addEventListener('click', () => {
    const href = doc.defaultView?.location.href;
    if (!href) return;
    navigateTo(doc, buildShowcaseUrl(href, { dim: is3d ? 2 : 3 }));
  });

  const bundleBtn = doc.createElement('button');
  bundleBtn.id = is3d ? 'ge-foundry-bundle-btn' : 'ge-sector2d-bundle-btn';
  bundleBtn.type = 'button';
  bundleBtn.className = 'ge-foundry-btn';
  bundleBtn.textContent = bundleMode ? 'Loader: .gscnb ✓' : 'Use .gscnb (1-Fetch)';
  bundleBtn.setAttribute('data-active', bundleMode ? 'true' : 'false');
  bundleBtn.setAttribute('aria-pressed', bundleMode ? 'true' : 'false');
  bundleBtn.addEventListener('click', () => {
    const href = doc.defaultView?.location.href;
    if (!href) return;
    navigateTo(doc, buildShowcaseUrl(href, { bundle: !bundleMode }));
  });

  const inspectorBtn = doc.createElement('button');
  inspectorBtn.id = is3d ? 'ge-foundry-inspector-btn' : 'ge-sector2d-inspector-btn';
  inspectorBtn.type = 'button';
  inspectorBtn.className = 'ge-foundry-btn';

  const drawerId = is3d ? 'ge-foundry-inspector-drawer' : 'ge-sector2d-inspector-drawer';
  const drawer = doc.createElement('div');
  drawer.id = drawerId;
  drawer.className = 'ge-inspector-drawer';
  drawer.setAttribute('data-open', 'false');

  const drawerHead = doc.createElement('div');
  drawerHead.className = 'ge-inspector-drawer-head';
  const drawerTitle = doc.createElement('span');
  drawerTitle.textContent = 'Live Inspector';
  const drawerMeta = doc.createElement('span');
  drawerMeta.className = 'ge-inspector-drawer-meta';
  drawerMeta.textContent = `${handle.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${handle.backend.toUpperCase()}`;
  drawerHead.append(drawerTitle, drawerMeta);

  const togglesRow = doc.createElement('div');
  togglesRow.className = 'ge-inspector-toggles';

  const navToggleBtn = doc.createElement('button');
  navToggleBtn.id = 'ge-inspector-nav-btn';
  navToggleBtn.type = 'button';
  navToggleBtn.className = 'ge-foundry-btn';
  navToggleBtn.textContent = 'Nav Flow-Field';
  navToggleBtn.setAttribute('data-active', 'false');
  navToggleBtn.setAttribute('aria-pressed', 'false');

  const colToggleBtn = doc.createElement('button');
  colToggleBtn.id = 'ge-inspector-col-btn';
  colToggleBtn.type = 'button';
  colToggleBtn.className = 'ge-foundry-btn';
  colToggleBtn.textContent = 'GCOL Wireframes';
  colToggleBtn.setAttribute('data-active', 'false');
  colToggleBtn.setAttribute('aria-pressed', 'false');

  const aiToggleBtn = doc.createElement('button');
  aiToggleBtn.id = 'ge-inspector-ai-btn';
  aiToggleBtn.type = 'button';
  aiToggleBtn.className = 'ge-foundry-btn';
  aiToggleBtn.textContent = 'AI & LOS Rays';
  aiToggleBtn.setAttribute('data-active', 'false');
  aiToggleBtn.setAttribute('aria-pressed', 'false');

  togglesRow.append(navToggleBtn, colToggleBtn, aiToggleBtn);

  const telemetryEl = doc.createElement('p');
  telemetryEl.id = is3d ? 'ge-foundry-inspector-telemetry' : 'ge-sector2d-inspector-telemetry';
  telemetryEl.className = 'ge-inspector-telemetry';
  telemetryEl.textContent = 'Telemetry paused (open drawer to sample)';

  drawer.append(drawerHead, togglesRow, telemetryEl);

  let drawerOpen = false;
  let disposed = false;
  let telemetryTimer: number | null = null;
  let telemetryInFlight = false;
  let unsubscribeInspector: (() => void) | null = null;

  const syncDebugButtons = (debug: EngineInspectorDebugState): void => {
    const navOn = isNavDebugActive(debug.navDebug);
    const colOn = Boolean(debug.collisionDebug);
    const aiOn = Boolean(debug.debugDraw.enabled);

    navToggleBtn.setAttribute('data-active', navOn ? 'true' : 'false');
    navToggleBtn.setAttribute('aria-pressed', navOn ? 'true' : 'false');
    colToggleBtn.setAttribute('data-active', colOn ? 'true' : 'false');
    colToggleBtn.setAttribute('aria-pressed', colOn ? 'true' : 'false');
    aiToggleBtn.setAttribute('data-active', aiOn ? 'true' : 'false');
    aiToggleBtn.setAttribute('aria-pressed', aiOn ? 'true' : 'false');
  };

  const syncInspectorButtonLabel = (): void => {
    const hasInspector = inspectorMode || getActiveInspector(doc, handle) !== null;
    inspectorBtn.setAttribute('data-active', hasInspector ? 'true' : 'false');
    if (hasInspector) {
      inspectorBtn.textContent = drawerOpen ? 'Inspector ▴' : 'Inspector ▾';
      inspectorBtn.setAttribute('aria-controls', drawerId);
      inspectorBtn.setAttribute('aria-expanded', drawerOpen ? 'true' : 'false');
    } else {
      inspectorBtn.textContent = 'Inspector';
      inspectorBtn.removeAttribute('aria-controls');
      inspectorBtn.removeAttribute('aria-expanded');
    }
  };

  const stopTelemetryPolling = (): void => {
    if (telemetryTimer !== null) {
      window.clearInterval(telemetryTimer);
      telemetryTimer = null;
    }
    if (unsubscribeInspector) {
      unsubscribeInspector();
      unsubscribeInspector = null;
    }
  };

  const refreshTelemetry = async (): Promise<void> => {
    if (disposed || !drawerOpen || telemetryInFlight) return;
    const insp = getActiveInspector(doc, handle);
    if (!insp) return;
    telemetryInFlight = true;
    try {
      const [metrics, navSnapshot, aiSnapshot] = await Promise.all([
        insp.requestMetrics(1500),
        insp.requestNavSnapshot(1500),
        insp.requestAiSnapshot(1500),
      ]);
      if (disposed || !drawerOpen || insp.isDisposed) return;
      const snap = insp.snapshot();
      drawerMeta.textContent = `${snap.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${snap.backend.toUpperCase()} · ${snap.simdTier}`;
      telemetryEl.textContent = formatTelemetryReadout(metrics, navSnapshot, aiSnapshot);
      syncDebugButtons(snap.debug);
    } catch {
      // Ignore transient request timeouts if the page is navigating or disposing
    } finally {
      telemetryInFlight = false;
    }
  };

  const setDrawerOpen = (open: boolean): void => {
    const insp = getActiveInspector(doc, handle);
    if (!insp) {
      drawerOpen = false;
      stopTelemetryPolling();
      drawer.setAttribute('data-open', 'false');
      syncInspectorButtonLabel();
      return;
    }

    drawerOpen = open;
    drawer.setAttribute('data-open', open ? 'true' : 'false');
    syncInspectorButtonLabel();

    if (open) {
      const snap = insp.snapshot();
      drawerMeta.textContent = `${snap.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${snap.backend.toUpperCase()} · ${snap.simdTier}`;
      syncDebugButtons(snap.debug);
      telemetryEl.textContent = formatTelemetryReadout(
        snap.metrics,
        snap.navSnapshot,
        snap.aiSnapshot,
      );
      stopTelemetryPolling();
      unsubscribeInspector = insp.subscribe((nextSnap) => {
        syncDebugButtons(nextSnap.debug);
      });
      void refreshTelemetry();
      telemetryTimer = window.setInterval(() => {
        void refreshTelemetry();
      }, INSPECTOR_TELEMETRY_INTERVAL_MS);
    } else {
      stopTelemetryPolling();
    }
  };

  inspectorBtn.addEventListener('click', () => {
    const insp = getActiveInspector(doc, handle);
    if (!insp) {
      const href = doc.defaultView?.location.href;
      if (!href) return;
      navigateTo(doc, buildShowcaseUrl(href, { inspector: true }));
      return;
    }
    setDrawerOpen(!drawerOpen);
  });

  navToggleBtn.addEventListener('click', () => {
    const insp = getActiveInspector(doc, handle);
    if (!insp) return;
    const navOn = isNavDebugActive(insp.snapshot().debug.navDebug);
    insp.setNavDebug(!navOn);
    syncDebugButtons(insp.snapshot().debug);
  });

  colToggleBtn.addEventListener('click', () => {
    const insp = getActiveInspector(doc, handle);
    if (!insp) return;
    const colOn = Boolean(insp.snapshot().debug.collisionDebug);
    insp.setCollisionDebug(!colOn);
    syncDebugButtons(insp.snapshot().debug);
  });

  aiToggleBtn.addEventListener('click', () => {
    const insp = getActiveInspector(doc, handle);
    if (!insp) return;
    const aiOn = Boolean(insp.snapshot().debug.debugDraw.enabled);
    if (!aiOn) {
      insp.setDebugDraw(true, 0xff);
    } else {
      insp.setDebugDraw(false);
    }
    syncDebugButtons(insp.snapshot().debug);
  });

  syncInspectorButtonLabel();
  navRow.append(dimBtn, bundleBtn, inspectorBtn);
  panel.append(navRow, drawer);

  return {
    dispose(): void {
      disposed = true;
      drawerOpen = false;
      stopTelemetryPolling();
    },
  };
}
