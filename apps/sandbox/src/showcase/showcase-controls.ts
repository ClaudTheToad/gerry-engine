import {
  AiFlightRecordKind,
  AudioBusId,
  DEBUG_MASK_ALL,
  GERRY_ABI_VERSION,
  GameWorldMode,
  NavDebugLayer,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_FLAG_AI_ENABLED,
  WORLD_FLAG_NAV_ENABLED,
} from '@gerry-engine/abi';
import type { GameHandle } from '@gerry-engine/gameplay';
import type { RenderBackendKind } from '@gerry-engine/renderer-webgpu';
import type {
  EngineAiFlightRecord,
  EngineAiSnapshot,
  EngineHostMode,
  EngineInspectorController,
  EngineInspectorDebugState,
  EngineNavSnapshot,
  EngineRuntimeMetrics,
} from '@gerry-engine/runtime';
import { resolveWasmBaseUrl } from '@gerry-engine/runtime/flags';
import { CaptionBox, SoundRadar } from '@gerry-engine/ui-layer';

export type ShowcaseDimMode = '3d' | '2d';

export type ShowcaseInspectorTab = 'render' | 'ai' | 'audio';

export interface ShowcaseBootStats {
  readonly bundleMode?: boolean;
  readonly assetLoadMs?: number;
  readonly assetRequests?: number;
}

export interface ShowcaseUrlPatch {
  readonly dim?: 2 | 3;
  readonly bundle?: boolean;
  readonly inspector?: boolean;
}

export type ShowcaseV04Handle = Pick<
  GameHandle,
  'backend' | 'hostMode' | 'inspector' | 'setGtaoEnabled' | 'readWorldStateHash'
>;

export interface ShowcaseInspectorLiveState {
  readonly navConnected?: boolean;
  readonly hazardActive?: boolean;
  readonly attackTokens?: number;
  readonly audioMixMode?: number;
  readonly lightSurgeActive?: boolean;
  readonly turretEjected?: boolean;
  readonly craneDropped?: boolean;
  readonly dopplerActive?: boolean;
  readonly rayHitDistM?: number;
  readonly activeLightsCount?: number;
  readonly activeDecalsCount?: number;
  readonly richAiCount?: number;
  readonly gtaoActive?: boolean;
}

export interface ShowcaseV04ActionCallbacks {
  readonly onToggleLights?: () => void;
  readonly onStampDecal?: () => void;
  readonly onDropCrane?: () => void;
  readonly onEjectTurret?: () => void;
  readonly onRaycastFire?: () => void;
  readonly onDropHazard?: () => void;
  readonly onCycleTokens?: (targetTokens?: number) => void;
  readonly onSetMixMode?: (targetMode: 0 | 1 | 2) => void;
  readonly onAudioImpulse?: () => void;
  readonly onAudioStress?: () => void;
  readonly onToggleDoppler?: () => void;
  readonly onToggleGtao?: (nextEnabled: boolean) => void;
}

export interface ShowcaseV04ControlsOptions {
  readonly doc: Document;
  readonly mode: ShowcaseDimMode;
  readonly handle: ShowcaseV04Handle;
  readonly bundleMode: boolean;
  readonly inspectorMode: boolean;
  readonly panel: HTMLElement;
  readonly capAnchorBeforeEl: HTMLElement;
  readonly navActionsExtra?: ReadonlyArray<HTMLElement>;
  readonly actionCallbacks?: ShowcaseV04ActionCallbacks;
}

export interface ShowcaseV04ControlsController {
  syncLiveState(state: ShowcaseInspectorLiveState): void;
  syncBootStats(): void;
  setDrawerOpen(open: boolean, tab?: ShowcaseInspectorTab): void;
  dispose(): void;
}

const INSPECTOR_TELEMETRY_INTERVAL_MS = 350;

const FLIGHT_KIND_LABELS: Readonly<Record<number, string>> = {
  [AiFlightRecordKind.StateChange]: 'STATE',
  [AiFlightRecordKind.TargetAcquired]: 'ACQ',
  [AiFlightRecordKind.TargetLost]: 'LOST',
  [AiFlightRecordKind.Attack]: 'ATK',
  [AiFlightRecordKind.Damaged]: 'DMG',
  [AiFlightRecordKind.Noise]: 'NOISE',
  [AiFlightRecordKind.BudgetDeferred]: 'DEFER',
  [AiFlightRecordKind.Tactical]: 'TAC',
};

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
    if (url.searchParams.get('bundle') === '0') {
      url.searchParams.delete('bundle');
    }
  }

  if (patch.bundle === true) {
    url.searchParams.set('bundle', '1');
  } else if (patch.bundle === false) {
    url.searchParams.set('bundle', '0');
  }

  if (patch.inspector === true) {
    url.searchParams.set('inspector', '1');
  } else if (patch.inspector === false) {
    url.searchParams.set('inspector', '0');
  }

  return url.toString();
}

function getBootStats(doc: Document): ShowcaseBootStats | undefined {
  const win = doc.defaultView as
    | (Window & { __GERRY_SHOWCASE_BOOT__?: ShowcaseBootStats })
    | null;
  return win?.__GERRY_SHOWCASE_BOOT__;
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

function getNavDebugLayerValue(navDebug: EngineInspectorDebugState['navDebug']): number | null {
  if (typeof navDebug === 'boolean') {
    return navDebug ? NavDebugLayer.Flow : null;
  }
  if (navDebug.enabled === false) return null;
  return navDebug.layer ?? NavDebugLayer.Flow;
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
  return `${fpsStr} FPS · Sim ${simUsStr} µs · GPU ${gpuUsStr} µs · VRAM ${vramMbStr} MB · Nav ${navStr} · AI ${aiCount}`;
}

function formatFlightRecord(rec: EngineAiFlightRecord): string {
  const kind = FLIGHT_KIND_LABELS[rec.kind] ?? `K${rec.kind}`;
  const entHex = `e${(rec.entity & 0xffff).toString(10)}`;
  if (rec.kind === AiFlightRecordKind.StateChange) {
    return `#${rec.tick} ${entHex} ${kind} ${rec.fromState}->${rec.toState} (${rec.value.toFixed(1)})`;
  }
  return `#${rec.tick} ${entHex} ${kind} t=${rec.target === 0xffffffff ? '-' : rec.target & 0xffff} v=${rec.value.toFixed(1)}`;
}

function navigateTo(doc: Document, nextUrl: string): void {
  doc.defaultView?.location.assign(nextUrl);
}

interface ReplayWasmExports {
  readonly memory: WebAssembly.Memory;
  sim_config_ptr?(): number;
  sim_nav_configure?(ox: number, oz: number, cellM: number, w: number, h: number): number;
  sim_nav_set_goal?(slot: number, x: number, z: number, flags: number): number;
  sim_init_configured?(): void;
  sim_set_seed?(seed: number): void;
  sim_init(): void;
  sim_step_ticks?(n: number): number;
  sim_step(dt: number): number;
  sim_state_hash_lo?(): number;
  sim_state_hash_hi?(): number;
}

async function runIsolatedWasmReplayPass(
  module: WebAssembly.Module,
  is3d: boolean,
  chunkTicks: number,
  totalTicks: number,
  onProgress: (ticksDone: number) => void,
  isCancelled: () => boolean,
): Promise<string> {
  const inst = await WebAssembly.instantiate(module, {});
  const sim = inst.exports as unknown as ReplayWasmExports;
  const seed = 0x5eed1234;

  if (typeof sim.sim_config_ptr === 'function' && typeof sim.sim_init_configured === 'function') {
    const cfgPtr = sim.sim_config_ptr() >>> 0;
    const dv = new DataView(sim.memory.buffer);
    new Uint8Array(sim.memory.buffer, cfgPtr, 128).fill(0);
    dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
    dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Empty, true);
    dv.setUint32(
      cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.flags,
      WORLD_FLAG_NAV_ENABLED | WORLD_FLAG_AI_ENABLED,
      true,
    );
    dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 64, true);
    dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.lightCapacity, 256, true);
    dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.gravity, 0, true);
    dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.gravity + 4, is3d ? -9.81 : 0, true);
    dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.gravity + 8, 0, true);
    dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.seed, seed, true);
    dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraQuat + 12, 1.0, true);
    sim.sim_nav_configure?.(-16, -16, 1.0, 32, 32);
    sim.sim_nav_set_goal?.(0, 6.0, 6.0, 0);
    sim.sim_init_configured();
  } else {
    sim.sim_set_seed?.(seed);
    sim.sim_init();
  }

  let done = 0;
  while (done < totalTicks) {
    if (isCancelled()) {
      throw new Error('Cancelled');
    }
    const batch = Math.min(chunkTicks, totalTicks - done);
    if (typeof sim.sim_step_ticks === 'function') {
      sim.sim_step_ticks(batch);
    } else {
      for (let i = 0; i < batch; i++) {
        sim.sim_step(1 / 60);
      }
    }
    done += batch;
    onProgress(done);
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve());
    });
  }

  const hi = typeof sim.sim_state_hash_hi === 'function' ? sim.sim_state_hash_hi() >>> 0 : 0;
  const lo = typeof sim.sim_state_hash_lo === 'function' ? sim.sim_state_hash_lo() >>> 0 : 0;
  return `0x${hi.toString(16).padStart(8, '0')}${lo.toString(16).padStart(8, '0')}`;
}

/**
 * Attaches strict-CSP v0.4.0 honest capability pills, 3D<->2D / `.gscnb` / Inspector controls,
 * and a zero-reload 3-Tab Live Inspector drawer (`<= 3 Hz` polling strictly while open).
 */
export function attachShowcaseV04Controls(
  opts: ShowcaseV04ControlsOptions,
): ShowcaseV04ControlsController {
  const {
    doc,
    mode,
    handle,
    bundleMode,
    inspectorMode,
    panel,
    capAnchorBeforeEl,
    navActionsExtra,
    actionCallbacks,
  } = opts;
  const is3d = mode === '3d';
  const win = doc.defaultView;
  const crossOriginIsolated = Boolean(win?.crossOriginIsolated);

  // ---------------- 1. Honest Capability Pills ----------------
  const capRow = doc.createElement('div');
  capRow.className = 'ge-foundry-cap-row';
  capRow.setAttribute('aria-label', 'Active Engine Capabilities');

  const backendLabel =
    handle.backend === 'webgpu'
      ? is3d
        ? 'WebGPU Indirect'
        : 'WebGPU Render'
      : 'WebGL2 UBO';

  const topologyLabel =
    handle.hostMode === 'worker-sab'
      ? 'Mode A · SAB Worker'
      : crossOriginIsolated
        ? 'Mode B · Main Thread'
        : 'Mode B · Static Pages (Main Thread)';

  const formatBundlePill = (): string => {
    if (!bundleMode) return '.gscene/1';
    const ms = getBootStats(doc)?.assetLoadMs;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
      return `.gscnb 1-Fetch · ${Math.round(ms)}ms`;
    }
    return '.gscnb 1-Fetch';
  };

  const backendPill = doc.createElement('span');
  backendPill.className =
    handle.backend === 'webgpu'
      ? 'ge-foundry-cap-pill ge-foundry-cap-pill--active'
      : 'ge-foundry-cap-pill';
  backendPill.textContent = backendLabel;

  const topologyPill = doc.createElement('span');
  topologyPill.className =
    handle.hostMode === 'worker-sab'
      ? 'ge-foundry-cap-pill ge-foundry-cap-pill--active'
      : 'ge-foundry-cap-pill ge-foundry-cap-pill--warn';
  topologyPill.textContent = topologyLabel;

  const featurePill = doc.createElement('span');
  featurePill.className = 'ge-foundry-cap-pill ge-foundry-cap-pill--active';
  featurePill.textContent = is3d ? 'Spot Shadow 2048²' : 'Rapier2D · Tiled .tmj';

  const bundlePill = doc.createElement('span');
  bundlePill.className = bundleMode
    ? 'ge-foundry-cap-pill ge-foundry-cap-pill--active'
    : 'ge-foundry-cap-pill';
  bundlePill.textContent = formatBundlePill();

  capRow.append(backendPill, topologyPill, featurePill, bundlePill);
  panel.insertBefore(capRow, capAnchorBeforeEl);

  // ---------------- 2. Navigation Bar ----------------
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
  if (is3d) {
    bundleBtn.disabled = true;
    bundleBtn.setAttribute('aria-disabled', 'true');
    bundleBtn.title = 'Foundry 3D loads from single-fetch foundry-breach.gscnb';
  } else {
    bundleBtn.addEventListener('click', () => {
      const href = doc.defaultView?.location.href;
      if (!href) return;
      navigateTo(doc, buildShowcaseUrl(href, { bundle: !bundleMode }));
    });
  }

  const inspectorBtn = doc.createElement('button');
  inspectorBtn.id = is3d ? 'ge-foundry-inspector-btn' : 'ge-sector2d-inspector-btn';
  inspectorBtn.type = 'button';
  inspectorBtn.className = 'ge-foundry-btn';

  if (navActionsExtra && navActionsExtra.length > 0) {
    navRow.append(...navActionsExtra);
  }
  navRow.append(dimBtn, bundleBtn, inspectorBtn);

  // ---------------- 3. Zero-Reload 3-Tab Live Inspector Drawer ----------------
  const drawerId = is3d ? 'ge-foundry-inspector-drawer' : 'ge-sector2d-inspector-drawer';
  const drawer = doc.createElement('div');
  drawer.id = drawerId;
  drawer.className = 'ge-inspector-drawer';
  drawer.setAttribute('data-open', 'false');
  drawer.setAttribute('data-tab', 'render');

  const drawerHead = doc.createElement('div');
  drawerHead.className = 'ge-inspector-drawer-head';
  const drawerTitle = doc.createElement('span');
  drawerTitle.textContent = 'Live Inspector';
  const drawerMeta = doc.createElement('span');
  drawerMeta.className = 'ge-inspector-drawer-meta';
  drawerMeta.textContent = `${handle.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${handle.backend.toUpperCase()}`;
  drawerHead.append(drawerTitle, drawerMeta);

  const tabBar = doc.createElement('div');
  tabBar.className = 'ge-tab-bar';
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', 'Inspector Categories');

  const mkTabBtn = (tab: ShowcaseInspectorTab, label: string): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.id = `ge-inspector-tab-${tab}`;
    btn.className = 'ge-tab-btn';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('data-tab-target', tab);
    btn.setAttribute('aria-selected', tab === 'render' ? 'true' : 'false');
    btn.textContent = label;
    btn.addEventListener('click', () => setActiveTab(tab));
    return btn;
  };

  const tabRenderBtn = mkTabBtn('render', 'Render & Bundle');
  const tabAiBtn = mkTabBtn('ai', 'AI & Nav');
  const tabAudioBtn = mkTabBtn('audio', 'Audio & Hash');
  tabBar.append(tabRenderBtn, tabAiBtn, tabAudioBtn);

  // ---- Tab 1: Render & Bundle ----
  const panelRender = doc.createElement('div');
  panelRender.className = 'ge-tab-panel';
  panelRender.setAttribute('data-tab-panel', 'render');
  panelRender.setAttribute('role', 'tabpanel');

  const debugRow = doc.createElement('div');
  debugRow.className = 'ge-inspector-toggles';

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

  let gtaoActive = is3d && handle.backend === 'webgpu';
  const gtaoBtn = doc.createElement('button');
  gtaoBtn.id = 'ge-inspector-gtao-btn';
  gtaoBtn.type = 'button';
  gtaoBtn.className = 'ge-foundry-btn';
  gtaoBtn.textContent = gtaoActive ? 'GTAO: On' : 'GTAO: Off';
  gtaoBtn.setAttribute('data-active', gtaoActive ? 'true' : 'false');
  gtaoBtn.setAttribute('aria-pressed', gtaoActive ? 'true' : 'false');
  if (!is3d || handle.backend !== 'webgpu') {
    gtaoBtn.disabled = true;
    gtaoBtn.title = 'Blue-Noise GTAO requires 3D WebGPU mode';
  } else {
    gtaoBtn.addEventListener('click', () => {
      gtaoActive = !gtaoActive;
      handle.setGtaoEnabled(gtaoActive);
      getActiveInspector(doc, handle)?.setGtaoEnabled(gtaoActive);
      actionCallbacks?.onToggleGtao?.(gtaoActive);
      gtaoBtn.textContent = gtaoActive ? 'GTAO: On' : 'GTAO: Off';
      gtaoBtn.setAttribute('data-active', gtaoActive ? 'true' : 'false');
      gtaoBtn.setAttribute('aria-pressed', gtaoActive ? 'true' : 'false');
    });
  }

  debugRow.append(navToggleBtn, colToggleBtn, aiToggleBtn, gtaoBtn);

  const renderActionsRow = doc.createElement('div');
  renderActionsRow.className = 'ge-inspector-toggles';

  const lightsBtn = doc.createElement('button');
  lightsBtn.id = 'ge-inspector-lights-btn';
  lightsBtn.type = 'button';
  lightsBtn.className = 'ge-foundry-btn';
  lightsBtn.textContent = '128-Light Surge [L]';
  lightsBtn.setAttribute('data-active', 'false');
  if (actionCallbacks?.onToggleLights) {
    lightsBtn.addEventListener('click', () => actionCallbacks.onToggleLights?.());
    renderActionsRow.appendChild(lightsBtn);
  }

  const decalBtn = doc.createElement('button');
  decalBtn.id = 'ge-inspector-decal-btn';
  decalBtn.type = 'button';
  decalBtn.className = 'ge-foundry-btn';
  decalBtn.textContent = 'Stamp Decal [X]';
  if (actionCallbacks?.onStampDecal) {
    decalBtn.addEventListener('click', () => actionCallbacks.onStampDecal?.());
    renderActionsRow.appendChild(decalBtn);
  }

  const craneBtn = doc.createElement('button');
  craneBtn.id = 'ge-inspector-crane-btn';
  craneBtn.type = 'button';
  craneBtn.className = 'ge-foundry-btn';
  craneBtn.textContent = 'Drop Crane [J]';
  craneBtn.setAttribute('data-active', 'false');
  if (actionCallbacks?.onDropCrane) {
    craneBtn.addEventListener('click', () => actionCallbacks.onDropCrane?.());
    renderActionsRow.appendChild(craneBtn);
  }

  const turretBtn = doc.createElement('button');
  turretBtn.id = 'ge-inspector-turret-btn';
  turretBtn.type = 'button';
  turretBtn.className = 'ge-foundry-btn';
  turretBtn.textContent = 'Eject Turret [T]';
  turretBtn.setAttribute('data-active', 'false');
  if (actionCallbacks?.onEjectTurret) {
    turretBtn.addEventListener('click', () => actionCallbacks.onEjectTurret?.());
    renderActionsRow.appendChild(turretBtn);
  }

  const rayBtn = doc.createElement('button');
  rayBtn.id = 'ge-inspector-ray-btn';
  rayBtn.type = 'button';
  rayBtn.className = 'ge-foundry-btn';
  rayBtn.textContent = 'Raycast Laser [R]';
  if (actionCallbacks?.onRaycastFire) {
    rayBtn.addEventListener('click', () => actionCallbacks.onRaycastFire?.());
    renderActionsRow.appendChild(rayBtn);
  }

  const bundleReadout = doc.createElement('div');
  bundleReadout.id = 'ge-inspector-bundle-readout';
  bundleReadout.className = 'ge-inspector-row';
  bundleReadout.textContent = `${formatBundlePill()} · Loading telemetry…`;

  panelRender.append(debugRow);
  if (renderActionsRow.childElementCount > 0) {
    panelRender.appendChild(renderActionsRow);
  }
  panelRender.appendChild(bundleReadout);

  // ---- Tab 2: AI & Nav ----
  const panelAi = doc.createElement('div');
  panelAi.className = 'ge-tab-panel';
  panelAi.setAttribute('data-tab-panel', 'ai');
  panelAi.setAttribute('role', 'tabpanel');

  const navLayerRow = doc.createElement('div');
  navLayerRow.className = 'ge-inspector-toggles';
  const navLayerChoices: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly layer: number | null;
  }> = [
    { key: 'off', label: 'Nav: Off', layer: null },
    { key: 'flow', label: 'Flow', layer: NavDebugLayer.Flow },
    { key: 'cost', label: 'Cost', layer: NavDebugLayer.Cost },
    { key: 'integ', label: 'Integ', layer: NavDebugLayer.Integ },
  ];
  const navLayerBtns = new Map<number | null, HTMLButtonElement>();
  for (const choice of navLayerChoices) {
    const btn = doc.createElement('button');
    btn.id = `ge-inspector-navlayer-${choice.key}`;
    btn.type = 'button';
    btn.className = 'ge-foundry-btn';
    btn.textContent = choice.label;
    btn.setAttribute('data-active', choice.layer === null ? 'true' : 'false');
    btn.addEventListener('click', () => {
      const insp = getActiveInspector(doc, handle);
      if (!insp) return;
      if (choice.layer === null) {
        insp.setNavDebug(false);
      } else {
        insp.setNavDebug({ enabled: true, slot: 0, layer: choice.layer });
      }
      syncDebugButtons(insp.snapshot().debug);
    });
    navLayerBtns.set(choice.layer, btn);
    navLayerRow.appendChild(btn);
  }

  const aiControlsRow = doc.createElement('div');
  aiControlsRow.className = 'ge-inspector-row';

  const hazardBtn = doc.createElement('button');
  hazardBtn.id = 'ge-inspector-hazard-btn';
  hazardBtn.type = 'button';
  hazardBtn.className = 'ge-foundry-btn';
  hazardBtn.textContent = 'Drop Hazard [H]';
  hazardBtn.setAttribute('data-active', 'false');
  if (actionCallbacks?.onDropHazard) {
    hazardBtn.addEventListener('click', () => actionCallbacks.onDropHazard?.());
  } else {
    hazardBtn.disabled = true;
  }

  const islandBadge = doc.createElement('span');
  islandBadge.id = 'ge-inspector-island-status';
  islandBadge.className = 'ge-island-badge';
  islandBadge.setAttribute('data-connected', 'true');
  islandBadge.textContent = 'O(1) Island: CONNECTED';

  aiControlsRow.append(hazardBtn, islandBadge);

  const tokenRow = doc.createElement('div');
  tokenRow.className = 'ge-inspector-slider-label';
  const tokenName = doc.createElement('label');
  tokenName.htmlFor = 'ge-inspector-tokens-slider';
  tokenName.textContent = 'Tokens';

  const tokenSlider = doc.createElement('input');
  tokenSlider.id = 'ge-inspector-tokens-slider';
  tokenSlider.type = 'range';
  tokenSlider.className = 'ge-inspector-range';
  tokenSlider.min = '1';
  tokenSlider.max = '8';
  tokenSlider.step = '1';
  tokenSlider.value = '3';
  tokenSlider.setAttribute('aria-label', 'Attack Token Pool Limit');

  const tokenValEl = doc.createElement('span');
  tokenValEl.id = 'ge-inspector-tokens-val';
  tokenValEl.textContent = '3/8';

  const tokenCycleBtn = doc.createElement('button');
  tokenCycleBtn.id = 'ge-inspector-tokens-cycle-btn';
  tokenCycleBtn.type = 'button';
  tokenCycleBtn.className = 'ge-foundry-btn';
  tokenCycleBtn.textContent = 'Cycle [K]';

  if (actionCallbacks?.onCycleTokens) {
    tokenSlider.addEventListener('change', () => {
      const target = Math.max(1, Math.min(8, Number(tokenSlider.value) || 3));
      actionCallbacks.onCycleTokens?.(target);
    });
    tokenCycleBtn.addEventListener('click', () => {
      actionCallbacks.onCycleTokens?.();
    });
  } else {
    tokenSlider.disabled = true;
    tokenCycleBtn.disabled = true;
  }

  tokenRow.append(tokenName, tokenSlider, tokenValEl, tokenCycleBtn);

  const flightLabel = doc.createElement('div');
  flightLabel.className = 'ge-inspector-section-label';
  flightLabel.textContent = 'AI Flight Recorder (<= 3 Hz while open)';

  const flightList = doc.createElement('ul');
  flightList.id = 'ge-inspector-flight-feed';
  flightList.className = 'ge-flight-list';
  const emptyFlight = doc.createElement('li');
  emptyFlight.className = 'ge-flight-item';
  emptyFlight.textContent = 'Awaiting AI transitions…';
  flightList.appendChild(emptyFlight);

  panelAi.append(navLayerRow, aiControlsRow, tokenRow, flightLabel, flightList);

  // ---- Tab 3: Audio & Determinism ----
  const panelAudio = doc.createElement('div');
  panelAudio.className = 'ge-tab-panel';
  panelAudio.setAttribute('data-tab-panel', 'audio');
  panelAudio.setAttribute('role', 'tabpanel');

  const mixRow = doc.createElement('div');
  mixRow.className = 'ge-inspector-toggles';
  const mixPresets: ReadonlyArray<{ readonly modeVal: 0 | 1 | 2; readonly label: string }> = [
    { modeVal: 0, label: 'Mix: Normal' },
    { modeVal: 1, label: 'Breach VO Duck' },
    { modeVal: 2, label: 'Helmet LPF 500Hz' },
  ];
  const mixButtons = new Map<number, HTMLButtonElement>();
  for (const preset of mixPresets) {
    const btn = doc.createElement('button');
    btn.id = `ge-inspector-mix-${preset.modeVal}`;
    btn.type = 'button';
    btn.className = 'ge-foundry-btn';
    btn.textContent = preset.label;
    btn.setAttribute('data-active', preset.modeVal === 0 ? 'true' : 'false');
    if (actionCallbacks?.onSetMixMode) {
      btn.addEventListener('click', () => actionCallbacks.onSetMixMode?.(preset.modeVal));
    } else {
      btn.disabled = true;
    }
    mixButtons.set(preset.modeVal, btn);
    mixRow.appendChild(btn);
  }

  const audioActionsRow = doc.createElement('div');
  audioActionsRow.className = 'ge-inspector-toggles';

  const clapBtn = doc.createElement('button');
  clapBtn.id = 'ge-inspector-clap-btn';
  clapBtn.type = 'button';
  clapBtn.className = 'ge-foundry-btn';
  clapBtn.textContent = 'Impulse Clap [C]';
  if (actionCallbacks?.onAudioImpulse) {
    clapBtn.addEventListener('click', () => actionCallbacks.onAudioImpulse?.());
    audioActionsRow.appendChild(clapBtn);
  }

  const stressBtn = doc.createElement('button');
  stressBtn.id = 'ge-inspector-stress-btn';
  stressBtn.type = 'button';
  stressBtn.className = 'ge-foundry-btn';
  stressBtn.textContent = '80-Voice Stress [U]';
  if (actionCallbacks?.onAudioStress) {
    stressBtn.addEventListener('click', () => actionCallbacks.onAudioStress?.());
    audioActionsRow.appendChild(stressBtn);
  }

  const dopplerBtn = doc.createElement('button');
  dopplerBtn.id = 'ge-inspector-doppler-btn';
  dopplerBtn.type = 'button';
  dopplerBtn.className = 'ge-foundry-btn';
  dopplerBtn.textContent = 'Doppler [P]';
  dopplerBtn.setAttribute('data-active', 'false');
  if (actionCallbacks?.onToggleDoppler) {
    dopplerBtn.addEventListener('click', () => actionCallbacks.onToggleDoppler?.());
    audioActionsRow.appendChild(dopplerBtn);
  }

  const audioTelemetryEl = doc.createElement('div');
  audioTelemetryEl.id = 'ge-inspector-audio-telemetry';
  audioTelemetryEl.className = 'ge-inspector-row';
  audioTelemetryEl.textContent = 'Voices: 0/64 · DSP: 0 µs · Underruns: 0';

  const hashRow = doc.createElement('div');
  hashRow.className = 'ge-inspector-row';
  const hashLabel = doc.createElement('span');
  hashLabel.textContent = '64-bit World Hash:';
  const hashValEl = doc.createElement('code');
  hashValEl.id = 'ge-inspector-hash-val';
  hashValEl.className = 'ge-hash-code';
  hashValEl.textContent = '0x0000000000000000';
  hashRow.append(hashLabel, hashValEl);

  const replayRow = doc.createElement('div');
  replayRow.className = 'ge-inspector-toggles';

  const replayBtn = doc.createElement('button');
  replayBtn.id = 'ge-inspector-replay-btn';
  replayBtn.type = 'button';
  replayBtn.className = 'ge-foundry-btn';
  replayBtn.textContent = 'Verify 300-Tick Determinism';

  const companionBtn = doc.createElement('button');
  companionBtn.id = 'ge-inspector-companion-btn';
  companionBtn.type = 'button';
  companionBtn.className = 'ge-foundry-btn';
  companionBtn.textContent = 'Pop-Out Companion';

  const copyJsonBtn = doc.createElement('button');
  copyJsonBtn.id = 'ge-inspector-copy-json-btn';
  copyJsonBtn.type = 'button';
  copyJsonBtn.className = 'ge-foundry-btn';
  copyJsonBtn.textContent = 'Copy JSON';

  replayRow.append(replayBtn, companionBtn, copyJsonBtn);

  const replayStatusEl = doc.createElement('div');
  replayStatusEl.id = 'ge-inspector-replay-status';
  replayStatusEl.className = 'ge-inspector-row';
  replayStatusEl.textContent = 'Isolated chunked replay ready (15 ticks/frame).';

  panelAudio.append(mixRow);
  if (audioActionsRow.childElementCount > 0) {
    panelAudio.appendChild(audioActionsRow);
  }
  panelAudio.append(audioTelemetryEl, hashRow, replayRow, replayStatusEl);

  const telemetryEl = doc.createElement('p');
  telemetryEl.id = is3d ? 'ge-foundry-inspector-telemetry' : 'ge-sector2d-inspector-telemetry';
  telemetryEl.className = 'ge-inspector-telemetry';
  telemetryEl.textContent = 'Telemetry paused (open drawer to sample)';

  drawer.append(drawerHead, tabBar, panelRender, panelAi, panelAudio, telemetryEl);

  let drawerOpen = false;
  let activeTab: ShowcaseInspectorTab = 'render';
  let disposed = false;
  let telemetryTimer: number | null = null;
  let telemetryInFlight = false;
  let replayInFlight = false;
  let unsubscribeInspector: (() => void) | null = null;
  let lastLiveState: ShowcaseInspectorLiveState = {};
  let lastMetricsSnapshot: EngineRuntimeMetrics | null = null;
  let lastWorldHash = '0x0000000000000000';

  const setActiveTab = (tab: ShowcaseInspectorTab): void => {
    activeTab = tab;
    drawer.setAttribute('data-tab', tab);
    tabRenderBtn.setAttribute('aria-selected', tab === 'render' ? 'true' : 'false');
    tabAiBtn.setAttribute('aria-selected', tab === 'ai' ? 'true' : 'false');
    tabAudioBtn.setAttribute('aria-selected', tab === 'audio' ? 'true' : 'false');
  };

  const syncDebugButtons = (debug: EngineInspectorDebugState): void => {
    const navOn = isNavDebugActive(debug.navDebug);
    const colOn = Boolean(debug.collisionDebug);
    const aiOn = Boolean(debug.debugDraw.enabled);
    const activeLayer = getNavDebugLayerValue(debug.navDebug);

    navToggleBtn.setAttribute('data-active', navOn ? 'true' : 'false');
    navToggleBtn.setAttribute('aria-pressed', navOn ? 'true' : 'false');
    colToggleBtn.setAttribute('data-active', colOn ? 'true' : 'false');
    colToggleBtn.setAttribute('aria-pressed', colOn ? 'true' : 'false');
    aiToggleBtn.setAttribute('data-active', aiOn ? 'true' : 'false');
    aiToggleBtn.setAttribute('aria-pressed', aiOn ? 'true' : 'false');

    for (const [layerVal, btn] of navLayerBtns) {
      const match = layerVal === activeLayer;
      btn.setAttribute('data-active', match ? 'true' : 'false');
      btn.setAttribute('aria-pressed', match ? 'true' : 'false');
    }
  };

  const syncInspectorButtonLabel = (): void => {
    const hasInspector = inspectorMode || getActiveInspector(doc, handle) !== null;
    inspectorBtn.setAttribute('data-active', drawerOpen ? 'true' : 'false');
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

  const renderBundleReadout = (): void => {
    const m = lastMetricsSnapshot;
    const lightsStr =
      lastLiveState.activeLightsCount !== undefined
        ? `${lastLiveState.activeLightsCount}L`
        : is3d
          ? '20L'
          : '3L';
    const decalsStr =
      lastLiveState.activeDecalsCount !== undefined
        ? `${lastLiveState.activeDecalsCount}D`
        : is3d
          ? '16D'
          : '0D';
    const rayStr =
      lastLiveState.rayHitDistM !== undefined && lastLiveState.rayHitDistM > 0
        ? ` · Ray ${lastLiveState.rayHitDistM.toFixed(1)}m`
        : '';
    if (!m) {
      bundleReadout.textContent = `${formatBundlePill()} · ${lightsStr}/${decalsStr}${rayStr}`;
      return;
    }
    const vramMb = (m.vramTexturesBytes / (1024 * 1024)).toFixed(1);
    const upKb = Math.round(m.uploadBytesPerFrame / 1024);
    bundleReadout.textContent = `${formatBundlePill()} · ${lightsStr}/${decalsStr}${rayStr} · ${m.visibleInstances} inst · VRAM ${vramMb} MB · ${upKb} KB/f`;
  };

  const renderFlightFeed = (aiSnapshot: EngineAiSnapshot): void => {
    const recs = aiSnapshot.flightRecords;
    if (!recs || recs.length === 0) {
      const rich = lastLiveState.richAiCount ?? aiSnapshot.stats?.activeAgents ?? 0;
      const item = doc.createElement('li');
      item.className = 'ge-flight-item';
      item.textContent = `Active AI: ${aiSnapshot.stats?.activeAgents ?? 0} (Rich: ${rich}) · Awaiting FSM/BT events`;
      flightList.replaceChildren(item);
      return;
    }
    const start = Math.max(0, recs.length - 8);
    const nodes: HTMLLIElement[] = [];
    for (let i = recs.length - 1; i >= start; i--) {
      const li = doc.createElement('li');
      li.className = 'ge-flight-item';
      li.textContent = formatFlightRecord(recs[i]!);
      nodes.push(li);
    }
    flightList.replaceChildren(...nodes);
  };

  const refreshTelemetry = async (): Promise<void> => {
    if (disposed || !drawerOpen || telemetryInFlight) return;
    const insp = getActiveInspector(doc, handle);
    if (!insp) return;
    telemetryInFlight = true;
    try {
      const [metrics, navSnapshot, aiSnapshot, worldHash] = await Promise.all([
        insp.requestMetrics(1500),
        insp.requestNavSnapshot(1500),
        insp.requestAiSnapshot(1500),
        activeTab === 'audio'
          ? Promise.resolve(insp.requestWorldStateHash(1500)).catch(() => lastWorldHash)
          : Promise.resolve(lastWorldHash),
      ]);
      if (disposed || !drawerOpen || insp.isDisposed) return;
      lastMetricsSnapshot = metrics;
      lastWorldHash = worldHash;
      const snap = insp.snapshot();
      drawerMeta.textContent = `${snap.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${snap.backend.toUpperCase()} · ${snap.simdTier}`;
      telemetryEl.textContent = formatTelemetryReadout(metrics, navSnapshot, aiSnapshot);
      audioTelemetryEl.textContent = `Voices: ${metrics.activeAudioVoices}/64 · DSP: ${Math.round(metrics.audioQuantumUs)} µs · Underruns: ${metrics.audioUnderruns} · Rays: ${metrics.lastAcousticRaysCast}`;
      hashValEl.textContent = lastWorldHash;
      renderBundleReadout();
      renderFlightFeed(aiSnapshot);
      syncDebugButtons(snap.debug);
    } catch {
      // Ignore transient timeouts during page unload or rapid navigation
    } finally {
      telemetryInFlight = false;
    }
  };

  const setDrawerOpen = (open: boolean, tab?: ShowcaseInspectorTab): void => {
    const insp = getActiveInspector(doc, handle);
    if (!insp) {
      drawerOpen = false;
      stopTelemetryPolling();
      drawer.setAttribute('data-open', 'false');
      panel.setAttribute('data-inspector-open', 'false');
      syncInspectorButtonLabel();
      return;
    }

    if (tab) {
      setActiveTab(tab);
    }
    drawerOpen = open;
    drawer.setAttribute('data-open', open ? 'true' : 'false');
    panel.setAttribute('data-inspector-open', open ? 'true' : 'false');
    syncInspectorButtonLabel();

    if (open) {
      const snap = insp.snapshot();
      lastMetricsSnapshot = snap.metrics;
      drawerMeta.textContent = `${snap.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${snap.backend.toUpperCase()} · ${snap.simdTier}`;
      syncDebugButtons(snap.debug);
      telemetryEl.textContent = formatTelemetryReadout(
        snap.metrics,
        snap.navSnapshot,
        snap.aiSnapshot,
      );
      renderBundleReadout();
      renderFlightFeed(snap.aiSnapshot);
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
      insp.setDebugDraw(true, DEBUG_MASK_ALL);
    } else {
      insp.setDebugDraw(false);
    }
    syncDebugButtons(insp.snapshot().debug);
  });

  replayBtn.addEventListener('click', () => {
    if (replayInFlight || disposed) return;
    replayInFlight = true;
    replayBtn.disabled = true;
    replayStatusEl.textContent = 'Compiling isolated Wasm instance…';
    void (async () => {
      try {
        const baseUrl = resolveWasmBaseUrl(
          win ?? window,
          undefined,
          import.meta.env?.BASE_URL ?? './',
        );
        const wasmUrl = `${baseUrl}/${is3d ? 'gerry_sim_simd128.wasm' : 'gerry_sim_2d_simd128.wasm'}`;
        const resp = await fetch(wasmUrl);
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const bytes = await resp.arrayBuffer();
        const mod = await WebAssembly.compile(bytes);
        const hashA = await runIsolatedWasmReplayPass(
          mod,
          is3d,
          15,
          300,
          (done) => {
            if (!disposed) {
              replayStatusEl.textContent = `Isolated Run A: ${done}/300 ticks…`;
            }
          },
          () => disposed,
        );
        const hashB = await runIsolatedWasmReplayPass(
          mod,
          is3d,
          15,
          300,
          (done) => {
            if (!disposed) {
              replayStatusEl.textContent = `Isolated Run B: ${done}/300 ticks…`;
            }
          },
          () => disposed,
        );
        if (disposed) return;
        const ok = hashA === hashB;
        replayStatusEl.textContent = ok
          ? `PASS · 300 ticks · ${hashA} === ${hashB}`
          : `MISMATCH · ${hashA} !== ${hashB}`;
      } catch (err) {
        if (!disposed) {
          replayStatusEl.textContent = `Replay error: ${err instanceof Error ? err.message : String(err)}`;
        }
      } finally {
        replayInFlight = false;
        if (!disposed) {
          replayBtn.disabled = false;
        }
      }
    })();
  });

  companionBtn.addEventListener('click', () => {
    const insp = getActiveInspector(doc, handle);
    insp?.notify();
    if (!win) return;
    const compUrl = new URL(win.location.href);
    compUrl.search = '?noBoot=1&companion=1';
    const opened = win.open(compUrl.toString(), 'gerry-inspector-companion', 'width=640,height=720');
    if (opened) {
      window.setTimeout(() => insp?.notify(), 450);
    } else {
      replayStatusEl.textContent = 'Popup blocked; snapshot broadcast via BroadcastChannel.';
    }
  });

  copyJsonBtn.addEventListener('click', () => {
    const insp = getActiveInspector(doc, handle);
    const snap = insp?.snapshot();
    const payload = {
      timestampMs: Date.now(),
      mode,
      worldStateHash: lastWorldHash,
      liveState: lastLiveState,
      snapshot: snap
        ? {
            hostMode: snap.hostMode,
            backend: snap.backend,
            simdTier: snap.simdTier,
            paused: snap.paused,
            debug: snap.debug,
            metrics: snap.metrics,
            navSnapshot: snap.navSnapshot,
            aiSnapshot: snap.aiSnapshot,
            uiState: Array.from(snap.uiState),
          }
        : null,
    };
    const json = JSON.stringify(payload, null, 2);
    void navigator.clipboard?.writeText(json).catch(() => {});
    copyJsonBtn.textContent = 'Copied ✓';
    window.setTimeout(() => {
      if (!disposed) copyJsonBtn.textContent = 'Copy JSON';
    }, 1400);
  });

  syncInspectorButtonLabel();
  panel.append(navRow, drawer);

  return {
    syncLiveState(state: ShowcaseInspectorLiveState): void {
      lastLiveState = state;
      if (state.gtaoActive !== undefined && is3d && handle.backend === 'webgpu') {
        gtaoActive = state.gtaoActive;
        gtaoBtn.textContent = gtaoActive ? 'GTAO: On' : 'GTAO: Off';
        gtaoBtn.setAttribute('data-active', gtaoActive ? 'true' : 'false');
        gtaoBtn.setAttribute('aria-pressed', gtaoActive ? 'true' : 'false');
      }
      if (state.lightSurgeActive !== undefined) {
        lightsBtn.setAttribute('data-active', state.lightSurgeActive ? 'true' : 'false');
        lightsBtn.setAttribute('aria-pressed', state.lightSurgeActive ? 'true' : 'false');
      }
      if (state.craneDropped !== undefined) {
        craneBtn.setAttribute('data-active', state.craneDropped ? 'true' : 'false');
        craneBtn.textContent = state.craneDropped ? 'Crane Dropped ✓' : 'Drop Crane [J]';
      }
      if (state.turretEjected !== undefined) {
        turretBtn.setAttribute('data-active', state.turretEjected ? 'true' : 'false');
        turretBtn.textContent = state.turretEjected ? 'Turret Ejected ✓' : 'Eject Turret [T]';
      }
      if (state.hazardActive !== undefined) {
        hazardBtn.setAttribute('data-active', state.hazardActive ? 'true' : 'false');
        hazardBtn.textContent = state.hazardActive ? 'Clear Hazard [H]' : 'Drop Hazard [H]';
      }
      if (state.navConnected !== undefined) {
        islandBadge.setAttribute('data-connected', state.navConnected ? 'true' : 'false');
        islandBadge.textContent = state.navConnected
          ? 'O(1) Island: CONNECTED'
          : 'O(1) Island: ISOLATED';
      }
      if (state.attackTokens !== undefined && state.attackTokens >= 1) {
        const clamped = Math.max(1, Math.min(8, Math.round(state.attackTokens)));
        if (doc.activeElement !== tokenSlider) {
          tokenSlider.value = String(clamped);
        }
        tokenValEl.textContent = `${clamped}/8`;
      }
      if (state.audioMixMode !== undefined) {
        for (const [mVal, btn] of mixButtons) {
          const active = mVal === state.audioMixMode;
          btn.setAttribute('data-active', active ? 'true' : 'false');
          btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
      }
      if (state.dopplerActive !== undefined) {
        dopplerBtn.setAttribute('data-active', state.dopplerActive ? 'true' : 'false');
        dopplerBtn.setAttribute('aria-pressed', state.dopplerActive ? 'true' : 'false');
      }
      if (drawerOpen) {
        renderBundleReadout();
      }
    },
    syncBootStats(): void {
      bundlePill.textContent = formatBundlePill();
      if (drawerOpen) {
        renderBundleReadout();
      }
    },
    setDrawerOpen,
    dispose(): void {
      disposed = true;
      drawerOpen = false;
      stopTelemetryPolling();
      capRow.remove();
      navRow.remove();
      drawer.remove();
    },
  };
}

const DEFAULT_PULSE_SOURCE = 16;

/** Pulses a discrete `InputAction` / custom manifest bit cleanly across fixed simulation ticks. */
export function pulseInputAction(
  handle: Pick<GameHandle, 'inputTransport'>,
  actionId: number,
  holdMs = 90,
  source = DEFAULT_PULSE_SOURCE,
): void {
  const nowUs = Math.round(performance.now() * 1000);
  handle.inputTransport.pressAction(actionId, nowUs, source);
  window.setTimeout(() => {
    handle.inputTransport.releaseAction(
      actionId,
      Math.round(performance.now() * 1000),
      source,
    );
  }, holdMs);
}

/** Pulses a cycling action `steps` times spaced safely so each fixed 60 Hz tick catches one edge. */
export function stepCycledInputAction(
  handle: Pick<GameHandle, 'inputTransport'>,
  actionId: number,
  steps: number,
  source = DEFAULT_PULSE_SOURCE,
): void {
  const count = Math.max(0, Math.min(8, Math.round(steps)));
  for (let i = 0; i < count; i++) {
    window.setTimeout(() => {
      pulseInputAction(handle, actionId, 35, source);
    }, i * 65);
  }
}

const TOKEN_PRESET_CYCLE: readonly number[] = [3, 5, 8, 1, 2];

/** Computes exact press count along `[3, 5, 8, 1, 2]` to reach the nearest Attack Token preset. */
export function computeTokenCycleSteps(currentTokens: number, targetTokens: number): number {
  let nearest = TOKEN_PRESET_CYCLE[0]!;
  let bestDist = Math.abs(nearest - targetTokens);
  for (let i = 1; i < TOKEN_PRESET_CYCLE.length; i++) {
    const val = TOKEN_PRESET_CYCLE[i]!;
    const dist = Math.abs(val - targetTokens);
    if (dist < bestDist) {
      bestDist = dist;
      nearest = val;
    }
  }
  const curIdx = TOKEN_PRESET_CYCLE.indexOf(currentTokens);
  const dstIdx = TOKEN_PRESET_CYCLE.indexOf(nearest);
  if (curIdx < 0 || dstIdx < 0) return 1;
  return (dstIdx - curIdx + TOKEN_PRESET_CYCLE.length) % TOKEN_PRESET_CYCLE.length;
}

/** Mirrors `.ge-pause-scrim[data-open]` onto `panel[data-paused]` to avoid duplicate pause UI layers. */
export function observePauseScrim(uiMount: HTMLElement, panel: HTMLElement): () => void {
  const pauseScrimEl = uiMount.querySelector<HTMLElement>('.ge-pause-scrim');
  if (!pauseScrimEl) return () => {};
  const syncPausedState = (): void => {
    const open = pauseScrimEl.getAttribute('data-open') === 'true';
    panel.setAttribute('data-paused', open ? 'true' : 'false');
  };
  syncPausedState();
  const observer = new MutationObserver(syncPausedState);
  observer.observe(pauseScrimEl, { attributes: true, attributeFilter: ['data-open'] });
  return () => observer.disconnect();
}

export interface ShowcaseAudioCueOptions {
  readonly uiMount: HTMLElement;
  readonly idPrefix: string;
  readonly handle: Pick<GameHandle, 'resumeAudio' | 'inspector'>;
}

export interface ShowcaseAudioCueController {
  readonly audioBtn: HTMLButtonElement;
  readonly captionsBtn: HTMLButtonElement;
  readonly rowEl: HTMLDivElement;
  unlockAudio(): void;
  updateRadar(azimuthRad: number, occlusion: number): void;
  announceCaption(text: string, durationMs?: number): void;
  dispose(): void;
}

/**
 * Coordinates the non-blocking Audio Unlock pill, synchronous first-gesture `resumeAudio()`,
 * mute toggle, and auto-visible `SoundRadar` + `CaptionBox` accessibility cues.
 */
export function createShowcaseAudioCueController(
  opts: ShowcaseAudioCueOptions,
): ShowcaseAudioCueController {
  const { uiMount, idPrefix, handle } = opts;
  const doc = uiMount.ownerDocument;

  const rowEl = doc.createElement('div');
  rowEl.className = 'ge-audio-bar';

  const audioBtn = doc.createElement('button');
  audioBtn.id = `${idPrefix}-audio-btn`;
  audioBtn.type = 'button';
  audioBtn.className = 'ge-audio-pill';
  audioBtn.setAttribute('data-unlocked', 'false');
  audioBtn.setAttribute('data-muted', 'false');
  audioBtn.textContent = '🔊 Enable 3D Spatial Audio';

  const captionsBtn = doc.createElement('button');
  captionsBtn.id = `${idPrefix}-captions-btn`;
  captionsBtn.type = 'button';
  captionsBtn.className = 'ge-foundry-btn';
  captionsBtn.setAttribute('data-active', 'false');
  captionsBtn.setAttribute('aria-pressed', 'false');
  captionsBtn.textContent = 'CC: Auto';

  rowEl.append(audioBtn, captionsBtn);

  const soundRadar = new SoundRadar({ mountNode: uiMount, enabled: true });
  const captionBox = new CaptionBox({ mountNode: uiMount });

  let unlocked = false;
  let muted = false;
  let captionsForced = false;
  let disposed = false;
  let lastSector = -1;
  let lastLevel: 0 | 1 | 2 | 3 = 0;

  const isCueLayerActive = (): boolean => !unlocked || muted || captionsForced;

  const syncVisualState = (): void => {
    const active = isCueLayerActive();
    soundRadar.setEnabled(active);
    if (!active) {
      captionBox.clear();
      lastSector = -1;
      lastLevel = 0;
    }

    audioBtn.setAttribute('data-unlocked', unlocked ? 'true' : 'false');
    audioBtn.setAttribute('data-muted', muted ? 'true' : 'false');
    if (!unlocked) {
      audioBtn.textContent = '🔊 Enable 3D Spatial Audio';
      audioBtn.setAttribute('aria-pressed', 'false');
    } else if (muted) {
      audioBtn.textContent = '🔇 Muted';
      audioBtn.setAttribute('aria-pressed', 'true');
    } else {
      audioBtn.textContent = '🔊 3D Audio';
      audioBtn.setAttribute('aria-pressed', 'false');
    }

    captionsBtn.setAttribute('data-active', captionsForced ? 'true' : 'false');
    captionsBtn.setAttribute('aria-pressed', captionsForced ? 'true' : 'false');
    captionsBtn.textContent = captionsForced ? 'CC: On' : 'CC: Auto';
  };

  const readPauseMasterGain = (): number => {
    const slider = uiMount.querySelector<HTMLInputElement>('input[data-bus-id="5"]');
    const pct = slider ? Number(slider.value) : 100;
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 1;
  };

  const removeFirstGestureListeners = (): void => {
    doc.removeEventListener('pointerdown', onFirstGesture, true);
    doc.removeEventListener('keydown', onFirstGesture, true);
    doc.removeEventListener('touchstart', onFirstGesture, true);
  };

  const unlockAudio = (): void => {
    if (disposed) return;
    void handle.resumeAudio();
    if (!unlocked) {
      unlocked = true;
      removeFirstGestureListeners();
      syncVisualState();
    }
  };

  const onFirstGesture = (ev: Event): void => {
    if (disposed) return;
    // Let dedicated audio pill handle its own first unlock click without double-muting
    if (ev.target instanceof Node && audioBtn.contains(ev.target)) {
      return;
    }
    unlockAudio();
  };

  doc.addEventListener('pointerdown', onFirstGesture, { capture: true, passive: true });
  doc.addEventListener('keydown', onFirstGesture, { capture: true, passive: true });
  doc.addEventListener('touchstart', onFirstGesture, { capture: true, passive: true });

  audioBtn.addEventListener('click', () => {
    if (!unlocked) {
      unlockAudio();
      return;
    }
    muted = !muted;
    const insp = getActiveInspector(doc, handle as unknown as ShowcaseV04Handle);
    insp?.setBusGain(AudioBusId.Master, muted ? 0 : readPauseMasterGain());
    syncVisualState();
    if (muted) {
      captionBox.show('Audio Muted — Acoustic Radar & Captions Active', 2600);
    }
  });

  captionsBtn.addEventListener('click', () => {
    captionsForced = !captionsForced;
    syncVisualState();
    if (captionsForced) {
      captionBox.show('Accessibility Captions & SoundRadar Enabled', 2400);
    }
  });

  syncVisualState();
  captionBox.show('Spatial Audio Suspended — Click 🔊 Pill or Interact', 4200);

  return {
    audioBtn,
    captionsBtn,
    rowEl,
    unlockAudio,
    updateRadar(azimuthRad: number, occlusion: number): void {
      if (disposed || !isCueLayerActive() || !Number.isFinite(azimuthRad)) return;
      const level: 1 | 2 | 3 = occlusion >= 0.65 ? 1 : occlusion >= 0.25 ? 2 : 3;
      const twoPi = Math.PI * 2;
      const wrapped = ((azimuthRad % twoPi) + twoPi) % twoPi;
      const sectorIdx = Math.round((wrapped / twoPi) * 8) & 7;
      if (sectorIdx !== lastSector || level !== lastLevel) {
        soundRadar.clear();
        soundRadar.setAzimuthCue(azimuthRad, level);
        lastSector = sectorIdx;
        lastLevel = level;
      }
    },
    announceCaption(text: string, durationMs = 2800): void {
      if (disposed || !isCueLayerActive()) return;
      captionBox.show(text, durationMs);
    },
    dispose(): void {
      disposed = true;
      removeFirstGestureListeners();
      soundRadar.dispose();
      captionBox.dispose();
      rowEl.remove();
    },
  };
}
