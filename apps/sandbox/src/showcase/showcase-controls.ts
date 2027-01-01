import {
  AiFlightRecordKind,
  AudioBusId,
  DEBUG_MASK_ALL,
  GERRY_ABI_VERSION,
  GameWorldMode,
  NAV_INFO_FLAG_TILED_CACHE,
  NavDebugLayer,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_FLAG_AI_ENABLED,
  WORLD_FLAG_NAV_ENABLED,
} from '@gerry-engine/abi';
import type { CommandDef, GameHandle, GameManifest } from '@gerry-engine/gameplay';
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
import {
  LOOK_DEV_PRESETS,
  LOOK_PRESET_NAMES,
  serializeLookDevToGSceneEnvironment,
  type LookAaMode,
  type LookBloomMode,
  type LookDevConfig,
  type LookDevPatch,
  type LookFogMode,
  type LookPresetName,
  type LookToneMapping,
} from '@gerry-engine/runtime/look';
import { CaptionBox, SoundRadar } from '@gerry-engine/ui-layer';

export type ShowcaseDimMode = '3d' | '2d';

export type ShowcaseInspectorTab = 'render' | 'ai' | 'audio' | 'look';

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

export interface ShowcaseCommandsManifest extends GameManifest {
  readonly commands: {
    readonly setAttackTokens: CommandDef<number, number>;
  };
}

export type ShowcaseV04Handle = Pick<
  GameHandle,
  'backend' | 'hostMode' | 'inspector' | 'setGtaoEnabled' | 'readWorldStateHash'
> &
  Partial<Pick<GameHandle, 'setLook' | 'applyLookPreset' | 'getLook'>> & {
    readonly send?: GameHandle<ShowcaseCommandsManifest>['send'];
  };

export interface ShowcaseAiStateCounts {
  readonly patrol?: number;
  readonly chase?: number;
  readonly flank?: number;
  readonly cover?: number;
  readonly attack?: number;
  readonly investigate?: number;
  readonly flee?: number;
}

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
  readonly aiStateCounts?: ShowcaseAiStateCounts;
  readonly aiStateMask?: number;
  readonly aiCombatActive?: number;
  readonly aiVatWalkingCount?: number;
  readonly aiDistinctRolesCount?: number;
  readonly aiStateTransitions?: number;
}

export interface ShowcaseV04ActionCallbacks {
  readonly onToggleLights?: () => void;
  readonly onStampDecal?: () => void;
  readonly onDropCrane?: () => void;
  readonly onEjectTurret?: () => void;
  readonly onRaycastFire?: () => void;
  readonly onDropHazard?: () => void;
  readonly onCycleTokens?: (targetTokens?: number) => void;
  readonly onAttackTokensChange?: (targetTokens: number) => void;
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
const FLIGHT_FEED_MAX_ITEMS = 10;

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

const AI_STATE_LABELS: Readonly<Record<number, string>> = {
  0: 'Idle',
  1: 'Patrol',
  2: 'Investigate',
  3: 'Chase',
  4: 'Attack',
  5: 'Flee',
  6: 'Cover',
  7: 'Flank',
  8: 'ReturnHome',
  9: 'Dead',
};

const AI_BRAIN_LABELS: Readonly<Record<number, string>> = {
  0: 'None',
  1: 'Crowd',
  2: 'FSM',
  3: 'Util',
  4: 'BT',
};

function countSetBits4(mask: number): number {
  let m = mask & 0x0f;
  let c = 0;
  while (m !== 0) {
    c += m & 1;
    m >>>= 1;
  }
  return c;
}

function setTextIfChanged(el: Element, text: string): void {
  if (el.textContent !== text) {
    el.textContent = text;
  }
}

function setAttrIfChanged(el: Element, name: string, val: string): void {
  if (el.getAttribute(name) !== val) {
    el.setAttribute(name, val);
  }
}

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

function getNavDebugSlotValue(navDebug: EngineInspectorDebugState['navDebug']): number {
  if (typeof navDebug === 'boolean') return 0;
  return Math.max(0, Math.min(3, Math.round(navDebug.slot ?? 0)));
}

type ShowcaseRenderMetricsExt = EngineRuntimeMetrics & {
  readonly occludedInstances?: number;
  readonly pcssActive?: boolean;
  readonly ssrActive?: boolean;
  readonly ssilvbActive?: boolean;
  readonly sh9EffectiveIntensity?: number;
  readonly hiZActive?: boolean;
  readonly aaModeResolved?: LookAaMode;
  readonly taaRenderScale?: number;
};

function formatPipelineReadout(m: ShowcaseRenderMetricsExt | null): string {
  if (!m) {
    return 'AA: — · PCSS: — · SSR: — · GI: — · Hi-Z: — · Occ: —';
  }
  const aaStr = m.aaModeResolved ?? '—';
  const scaleStr =
    typeof m.taaRenderScale === 'number' ? ` (${m.taaRenderScale.toFixed(2)}x)` : '';
  const pcssStr = m.pcssActive !== undefined ? (m.pcssActive ? 'ON' : 'OFF') : '—';
  const ssrStr = m.ssrActive !== undefined ? (m.ssrActive ? 'ON' : 'OFF') : '—';
  const giStr = m.ssilvbActive !== undefined ? (m.ssilvbActive ? 'ON' : 'OFF') : '—';
  const hiZStr = m.hiZActive !== undefined ? (m.hiZActive ? 'ON' : 'OFF') : '—';
  const occStr =
    typeof m.occludedInstances === 'number' ? String(m.occludedInstances) : '—';
  return `AA: ${aaStr}${scaleStr} · PCSS: ${pcssStr} · SSR: ${ssrStr} · GI: ${giStr} · Hi-Z: ${hiZStr} · Occ: ${occStr}`;
}

export function formatTelemetryReadout(
  metrics: EngineRuntimeMetrics,
  navSnapshot: EngineNavSnapshot,
  aiSnapshot: EngineAiSnapshot,
): string {
  const fpsStr = Number.isFinite(metrics.fps) ? metrics.fps.toFixed(0) : '0';
  const p95Str =
    typeof metrics.frameP95Ms === 'number' && Number.isFinite(metrics.frameP95Ms)
      ? `${metrics.frameP95Ms.toFixed(1)}ms`
      : '—';
  const hitchStr =
    typeof metrics.hitchCount === 'number' && Number.isFinite(metrics.hitchCount)
      ? String(Math.round(metrics.hitchCount))
      : '—';
  const totalDraws = metrics.totalDrawCalls ?? metrics.drawCalls;
  const drawsStr =
    typeof totalDraws === 'number' && Number.isFinite(totalDraws)
      ? String(Math.round(totalDraws))
      : '—';
  const missStr =
    typeof metrics.compileDrawMiss === 'number' && Number.isFinite(metrics.compileDrawMiss)
      ? String(Math.round(metrics.compileDrawMiss))
      : '—';
  const scaleStr =
    typeof metrics.polishRenderScale === 'number' && Number.isFinite(metrics.polishRenderScale)
      ? `${metrics.polishRenderScale.toFixed(2)}x`
      : '—';
  const simUsStr = Math.round(metrics.simStepUs).toLocaleString();
  const gpuUsStr = Math.round(metrics.gpuEncodeUs).toLocaleString();
  const vramMbStr = (metrics.vramTexturesBytes / (1024 * 1024)).toFixed(1);
  const navStr = navSnapshot.info
    ? `${navSnapshot.info.width}x${navSnapshot.info.height}`
    : '—';
  const aiCount = aiSnapshot.stats?.activeAgents ?? 0;
  return `${fpsStr} FPS · P95 ${p95Str} · Hitch ${hitchStr} · Draws ${drawsStr} · Miss ${missStr} · Scale ${scaleStr} · Sim ${simUsStr} µs · GPU ${gpuUsStr} µs · VRAM ${vramMbStr} MB · Nav ${navStr} · AI ${aiCount}`;
}

function formatFlightRecord(rec: EngineAiFlightRecord): string {
  const kind = FLIGHT_KIND_LABELS[rec.kind] ?? `K${rec.kind}`;
  const brain = AI_BRAIN_LABELS[rec.brainKind] ?? `B${rec.brainKind}`;
  const entIdx = (rec.entity & 0xffff).toString(10);
  const fromName = AI_STATE_LABELS[rec.fromState] ?? String(rec.fromState);
  const toName = AI_STATE_LABELS[rec.toState] ?? String(rec.toState);
  if (rec.kind === AiFlightRecordKind.StateChange) {
    return `#${rec.tick} e${entIdx} [${brain}] ${kind} ${fromName}->${toName} (${rec.value.toFixed(1)})`;
  }
  if (rec.kind === AiFlightRecordKind.Tactical) {
    return `#${rec.tick} e${entIdx} [${brain}] ${kind} ${toName} q=${rec.target & 0xffff} (${rec.value.toFixed(1)})`;
  }
  const targetStr = rec.target === 0xffffffff ? '-' : String(rec.target & 0xffff);
  return `#${rec.tick} e${entIdx} [${brain}] ${kind} ${toName} t=${targetStr} v=${rec.value.toFixed(1)}`;
}

function selectDiverseFlightRecords(
  recs: readonly EngineAiFlightRecord[],
  limit = FLIGHT_FEED_MAX_ITEMS,
): EngineAiFlightRecord[] {
  if (recs.length === 0) return [];
  const chosenIndices: number[] = [];
  const chosenSet = new Set<number>();
  const sigCounts = new Map<string, number>();

  // First pass (newest -> oldest): capture representative transitions across distinct
  // `(kind, toState, brainKind)` buckets, prioritizing Rich brains & tactical variety.
  for (let i = recs.length - 1; i >= 0 && chosenIndices.length < limit; i--) {
    const r = recs[i]!;
    const isCrowd = r.brainKind === 1;
    const key = isCrowd
      ? `${r.kind}:${r.toState}:C`
      : `${r.kind}:${r.toState}:${r.brainKind}`;
    const cap = isCrowd ? 1 : 2;
    const count = sigCounts.get(key) ?? 0;
    if (count < cap) {
      sigCounts.set(key, count + 1);
      chosenIndices.push(i);
      chosenSet.add(i);
    }
  }

  // Second pass (newest -> oldest): fill remaining slots with most recent records.
  for (let i = recs.length - 1; i >= 0 && chosenIndices.length < limit; i--) {
    if (!chosenSet.has(i)) {
      chosenIndices.push(i);
      chosenSet.add(i);
    }
  }

  chosenIndices.sort((a, b) => b - a);
  return chosenIndices.map((idx) => recs[idx]!);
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
  const tabLookBtn = mkTabBtn('look', 'Look-Dev');
  tabBar.append(tabRenderBtn, tabAiBtn, tabAudioBtn, tabLookBtn);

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

  const pipelineReadout = doc.createElement('div');
  pipelineReadout.id = 'ge-inspector-pipeline-readout';
  pipelineReadout.className = 'ge-inspector-row';
  pipelineReadout.textContent = formatPipelineReadout(null);

  panelRender.append(debugRow);
  if (renderActionsRow.childElementCount > 0) {
    panelRender.appendChild(renderActionsRow);
  }
  panelRender.append(bundleReadout, pipelineReadout);

  // ---- Tab 2: AI & Nav ----
  const panelAi = doc.createElement('div');
  panelAi.className = 'ge-tab-panel';
  panelAi.setAttribute('data-tab-panel', 'ai');
  panelAi.setAttribute('role', 'tabpanel');

  let selectedNavSlot = 0;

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
        insp.setNavDebug({ enabled: true, slot: selectedNavSlot, layer: choice.layer });
      }
      syncDebugButtons(insp.snapshot().debug);
    });
    navLayerBtns.set(choice.layer, btn);
    navLayerRow.appendChild(btn);
  }

  const navSlotsRow = doc.createElement('div');
  navSlotsRow.className = 'ge-nav-slot-bar';
  const navSlotBtnGroup = doc.createElement('div');
  navSlotBtnGroup.className = 'ge-nav-slot-btns';
  navSlotBtnGroup.setAttribute('aria-label', 'Nav Flow-Field Slots');
  const navSlotBtns: HTMLButtonElement[] = [];
  for (let s = 0; s < 4; s++) {
    const sBtn = doc.createElement('button');
    sBtn.id = `ge-inspector-navslot-${s}`;
    sBtn.type = 'button';
    sBtn.className = 'ge-foundry-btn ge-foundry-btn--stop';
    sBtn.textContent = `S${s}`;
    sBtn.setAttribute('data-active', s === 0 ? 'true' : 'false');
    sBtn.setAttribute('aria-pressed', s === 0 ? 'true' : 'false');
    sBtn.setAttribute('aria-label', `Inspect Flow Slot ${s}`);
    sBtn.addEventListener('click', () => {
      selectedNavSlot = s;
      const insp = getActiveInspector(doc, handle);
      if (!insp) return;
      const curLayer = getNavDebugLayerValue(insp.snapshot().debug.navDebug) ?? NavDebugLayer.Flow;
      insp.setNavDebug({ enabled: true, slot: s, layer: curLayer });
      syncDebugButtons(insp.snapshot().debug);
    });
    navSlotBtns.push(sBtn);
    navSlotBtnGroup.appendChild(sBtn);
  }

  const navCacheBadge = doc.createElement('span');
  navCacheBadge.id = 'ge-inspector-nav-slots';
  navCacheBadge.className = 'ge-nav-cache-badge';
  navCacheBadge.setAttribute('data-tiled', 'true');
  navCacheBadge.textContent = '4 Slots · NavTileCache: ON';

  navSlotsRow.append(navSlotBtnGroup, navCacheBadge);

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

  const hasTokenControl = Boolean(
    actionCallbacks?.onAttackTokensChange ||
      typeof handle.send === 'function' ||
      actionCallbacks?.onCycleTokens,
  );
  let pendingTokenTarget: number | null = null;
  let lastDispatchedTokenTarget = -1;
  let pendingTokenTimeoutId: number | null = null;

  if (hasTokenControl) {
    tokenSlider.disabled = false;
    tokenCycleBtn.disabled = false;

    const dispatchTokenTarget = (commitFallback: boolean): void => {
      const raw = Number(tokenSlider.value);
      const target = Number.isFinite(raw) ? Math.max(1, Math.min(8, Math.round(raw))) : 3;
      setTextIfChanged(tokenValEl, `${target}/8`);
      pendingTokenTarget = target;
      if (pendingTokenTimeoutId !== null) {
        window.clearTimeout(pendingTokenTimeoutId);
      }
      pendingTokenTimeoutId = window.setTimeout(() => {
        pendingTokenTarget = null;
        pendingTokenTimeoutId = null;
      }, 5_000);

      if (actionCallbacks?.onAttackTokensChange) {
        if (target === lastDispatchedTokenTarget) return;
        lastDispatchedTokenTarget = target;
        actionCallbacks.onAttackTokensChange(target);
      } else if (typeof handle.send === 'function') {
        if (target === lastDispatchedTokenTarget) return;
        lastDispatchedTokenTarget = target;
        sendAttackTokensRpc(
          handle as Pick<GameHandle<ShowcaseCommandsManifest>, 'send'>,
          target,
        );
      } else if (commitFallback && actionCallbacks?.onCycleTokens) {
        lastDispatchedTokenTarget = target;
        actionCallbacks.onCycleTokens(target);
      }
    };

    tokenSlider.addEventListener('input', () => dispatchTokenTarget(false));
    tokenSlider.addEventListener('change', () => dispatchTokenTarget(true));
    tokenCycleBtn.addEventListener('click', () => {
      pendingTokenTarget = null;
      if (pendingTokenTimeoutId !== null) {
        window.clearTimeout(pendingTokenTimeoutId);
        pendingTokenTimeoutId = null;
      }
      actionCallbacks?.onCycleTokens?.();
    });
  } else {
    tokenSlider.disabled = true;
    tokenCycleBtn.disabled = true;
  }

  tokenRow.append(tokenName, tokenSlider, tokenValEl, tokenCycleBtn);

  const aiMetaEl = doc.createElement('div');
  aiMetaEl.id = 'ge-inspector-ai-meta';
  aiMetaEl.className = 'ge-inspector-row';
  aiMetaEl.textContent = 'AI: 0 active · Tokens: 0/3 · LOD F0/R0/C0';

  const aiDistGrid = doc.createElement('div');
  aiDistGrid.id = 'ge-inspector-ai-dist';
  aiDistGrid.className = 'ge-ai-dist-grid';
  aiDistGrid.setAttribute('aria-label', 'AI State Distribution');

  const roleChipSpecs: ReadonlyArray<{
    readonly key: keyof ShowcaseAiStateCounts;
    readonly label: string;
  }> = [
    { key: 'attack', label: 'Attack' },
    { key: 'flank', label: 'Flank' },
    { key: 'cover', label: 'Cover' },
    { key: 'chase', label: 'Chase' },
    { key: 'patrol', label: 'Patrol' },
    { key: 'investigate', label: 'Investigate' },
  ];
  const roleChipNodes = new Map<
    keyof ShowcaseAiStateCounts,
    { readonly chip: HTMLDivElement; readonly val: HTMLElement }
  >();
  for (const spec of roleChipSpecs) {
    const chip = doc.createElement('div');
    chip.id = `ge-inspector-role-${spec.key}`;
    chip.className = 'ge-ai-dist-chip';
    chip.setAttribute('data-active', 'false');
    const nameEl = doc.createElement('span');
    nameEl.textContent = spec.label;
    const valEl = doc.createElement('strong');
    valEl.textContent = '0';
    chip.append(nameEl, valEl);
    aiDistGrid.appendChild(chip);
    roleChipNodes.set(spec.key, { chip, val: valEl });
  }

  const flightLabel = doc.createElement('div');
  flightLabel.className = 'ge-inspector-section-label';
  flightLabel.textContent = 'AI Flight Recorder (<= 3 Hz while open)';

  const flightList = doc.createElement('ul');
  flightList.id = 'ge-inspector-flight-feed';
  flightList.className = 'ge-flight-list';
  const flightItemPool: HTMLLIElement[] = [];
  for (let i = 0; i < FLIGHT_FEED_MAX_ITEMS; i++) {
    const li = doc.createElement('li');
    li.className = 'ge-flight-item';
    if (i === 0) {
      li.textContent = 'Awaiting AI transitions…';
      flightList.appendChild(li);
    }
    flightItemPool.push(li);
  }

  panelAi.append(
    navLayerRow,
    navSlotsRow,
    aiControlsRow,
    tokenRow,
    aiMetaEl,
    aiDistGrid,
    flightLabel,
    flightList,
  );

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

  // ---- Tab 4: Look-Dev (Lazy-rendered when selected) ----
  const panelLook = doc.createElement('div');
  panelLook.className = 'ge-tab-panel ge-look-panel';
  panelLook.setAttribute('data-tab-panel', 'look');
  panelLook.setAttribute('role', 'tabpanel');

  const LOOK_PRESET_LABELS: Readonly<Record<LookPresetName, string>> = {
    'foundry-breach': 'Foundry Breach',
    'golden-hour': 'Golden Hour',
    'alpine-daylight': 'Alpine Daylight',
    'overcast-noir': 'Overcast Noir',
    'neon-cyber': 'Neon Cyber',
    'studio-clean': 'Studio Clean',
  };

  interface LookPanelController {
    sync(cfg: LookDevConfig): void;
    syncDiagnostics(m: ShowcaseRenderMetricsExt | null): void;
    dispose(): void;
  }

  let lookPanelCtrl: LookPanelController | null = null;
  let cachedLookState: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];

  const readCurrentLook = (): LookDevConfig => {
    const insp = getActiveInspector(doc, handle);
    if (insp) {
      cachedLookState = insp.getLook();
    } else if (typeof handle.getLook === 'function') {
      cachedLookState = handle.getLook();
    }
    return cachedLookState;
  };

  const syncGtaoRenderButton = (enabled: boolean): void => {
    if (!is3d || handle.backend !== 'webgpu') return;
    gtaoActive = enabled;
    setTextIfChanged(gtaoBtn, gtaoActive ? 'GTAO: On' : 'GTAO: Off');
    setAttrIfChanged(gtaoBtn, 'data-active', gtaoActive ? 'true' : 'false');
    setAttrIfChanged(gtaoBtn, 'aria-pressed', gtaoActive ? 'true' : 'false');
  };

  const applyLookPatch = (patch: LookDevPatch): LookDevConfig => {
    const insp = getActiveInspector(doc, handle);
    let nextCfg: LookDevConfig | undefined;
    if (insp) {
      nextCfg = insp.setLook(patch);
    } else if (typeof handle.setLook === 'function') {
      nextCfg = handle.setLook(patch);
    }
    if (nextCfg) {
      cachedLookState = nextCfg;
    } else {
      cachedLookState = readCurrentLook();
    }
    syncGtaoRenderButton(cachedLookState.post.gtao.enabled);
    lookPanelCtrl?.sync(cachedLookState);
    return cachedLookState;
  };

  const applyLookPresetChoice = (preset: LookPresetName): LookDevConfig => {
    const insp = getActiveInspector(doc, handle);
    let nextCfg: LookDevConfig | undefined;
    if (insp) {
      nextCfg = insp.applyLookPreset(preset);
    } else if (typeof handle.applyLookPreset === 'function') {
      nextCfg = handle.applyLookPreset(preset);
    }
    if (nextCfg) {
      cachedLookState = nextCfg;
    } else {
      cachedLookState = readCurrentLook();
    }
    syncGtaoRenderButton(cachedLookState.post.gtao.enabled);
    lookPanelCtrl?.sync(cachedLookState);
    return cachedLookState;
  };

  const ensureLookPanelBuilt = (): void => {
    if (lookPanelCtrl !== null) return;

    const presetsLabel = doc.createElement('div');
    presetsLabel.className = 'ge-inspector-section-label';
    presetsLabel.textContent = 'Look-Dev Presets';

    const presetsGrid = doc.createElement('div');
    presetsGrid.className = 'ge-look-presets';
    presetsGrid.setAttribute('role', 'group');
    presetsGrid.setAttribute('aria-label', 'Look-Dev Presets');

    const presetButtons = new Map<LookPresetName, HTMLButtonElement>();
    for (const preset of LOOK_PRESET_NAMES) {
      const btn = doc.createElement('button');
      btn.id = `ge-look-preset-${preset}`;
      btn.type = 'button';
      btn.className = 'ge-foundry-btn ge-look-preset-btn';
      btn.setAttribute('data-preset', preset);
      btn.setAttribute('data-active', 'false');
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = LOOK_PRESET_LABELS[preset];
      btn.addEventListener('click', () => {
        applyLookPresetChoice(preset);
      });
      presetButtons.set(preset, btn);
      presetsGrid.appendChild(btn);
    }

    const skySection = doc.createElement('div');
    skySection.className = 'ge-look-section';
    const skyHeader = doc.createElement('div');
    skyHeader.className = 'ge-inspector-toggles';

    const skyEnabledBtn = doc.createElement('button');
    skyEnabledBtn.id = 'ge-look-sky-enabled';
    skyEnabledBtn.type = 'button';
    skyEnabledBtn.className = 'ge-foundry-btn';
    skyEnabledBtn.textContent = 'Sky Dome: Off';
    skyEnabledBtn.setAttribute('data-active', 'false');
    skyEnabledBtn.setAttribute('aria-pressed', 'false');
    skyEnabledBtn.addEventListener('click', () => {
      const cur = readCurrentLook();
      applyLookPatch({ sky: { enabled: !cur.sky.enabled } });
    });

    const lookGtaoBtn = doc.createElement('button');
    lookGtaoBtn.id = 'ge-look-gtao-btn';
    lookGtaoBtn.type = 'button';
    lookGtaoBtn.className = 'ge-foundry-btn';
    lookGtaoBtn.textContent = 'GTAO: On';
    lookGtaoBtn.setAttribute('data-active', 'true');
    lookGtaoBtn.setAttribute('aria-pressed', 'true');
    if (!is3d || handle.backend !== 'webgpu') {
      lookGtaoBtn.disabled = true;
      lookGtaoBtn.title = 'Blue-Noise GTAO requires 3D WebGPU mode';
    } else {
      lookGtaoBtn.addEventListener('click', () => {
        const cur = readCurrentLook();
        const nextEnabled = !cur.post.gtao.enabled;
        handle.setGtaoEnabled(nextEnabled);
        applyLookPatch({ post: { gtao: { enabled: nextEnabled } } });
        actionCallbacks?.onToggleGtao?.(nextEnabled);
      });
    }

    const pcssBtn = doc.createElement('button');
    pcssBtn.id = 'ge-look-shadow-pcss';
    pcssBtn.type = 'button';
    pcssBtn.className = 'ge-foundry-btn';
    pcssBtn.textContent = 'PCSS: On';
    pcssBtn.setAttribute('data-active', 'true');
    pcssBtn.setAttribute('aria-pressed', 'true');
    pcssBtn.addEventListener('click', () => {
      const cur = readCurrentLook();
      const curPcss = cur.sun.shadowPcss ?? true;
      applyLookPatch({ sun: { shadowPcss: !curPcss } });
    });

    skyHeader.append(skyEnabledBtn, lookGtaoBtn, pcssBtn);

    interface SliderBinding {
      readonly input: HTMLInputElement;
      readonly valEl: HTMLSpanElement;
      readonly format: (v: number) => string;
      readonly read: (cfg: LookDevConfig) => number;
    }
    const sliderBindings: SliderBinding[] = [];

    const mkLookSlider = (
      parent: HTMLElement,
      id: string,
      label: string,
      min: number,
      max: number,
      step: number,
      read: (cfg: LookDevConfig) => number,
      format: (v: number) => string,
      onCommit: (v: number) => void,
    ): HTMLInputElement => {
      const row = doc.createElement('div');
      row.className = 'ge-look-row';

      const lbl = doc.createElement('label');
      lbl.className = 'ge-look-label';
      lbl.htmlFor = id;
      lbl.textContent = label;

      const input = doc.createElement('input');
      input.id = id;
      input.type = 'range';
      input.className = 'ge-inspector-range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);

      const valEl = doc.createElement('span');
      valEl.id = `${id}-val`;
      valEl.className = 'ge-look-val';

      const applyInput = (): void => {
        const val = Number(input.value);
        if (!Number.isFinite(val)) return;
        setTextIfChanged(valEl, format(val));
        onCommit(val);
      };

      input.addEventListener('input', applyInput);
      input.addEventListener('change', applyInput);

      row.append(lbl, input, valEl);
      parent.appendChild(row);
      sliderBindings.push({ input, valEl, format, read });
      return input;
    };

    const mkLookSelect = <T extends string>(
      parent: HTMLElement,
      id: string,
      label: string,
      options: readonly T[],
      onChange: (val: T) => void,
    ): HTMLSelectElement => {
      const row = doc.createElement('div');
      row.className = 'ge-look-row ge-look-row--select';

      const lbl = doc.createElement('label');
      lbl.className = 'ge-look-label';
      lbl.htmlFor = id;
      lbl.textContent = label;

      const sel = doc.createElement('select');
      sel.id = id;
      sel.className = 'ge-look-select';
      for (const optVal of options) {
        const opt = doc.createElement('option');
        opt.value = optVal;
        opt.textContent = optVal;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () => {
        onChange(sel.value as T);
      });

      row.append(lbl, sel);
      parent.appendChild(row);
      return sel;
    };

    skySection.appendChild(skyHeader);
    mkLookSlider(
      skySection,
      'ge-look-sun-elev',
      'Sun Elev',
      -5,
      85,
      1,
      (c) => c.sky.sunElevationDeg,
      (v) => `${Math.round(v)}°`,
      (v) => applyLookPatch({ sky: { sunElevationDeg: v } }),
    );
    mkLookSlider(
      skySection,
      'ge-look-sun-azim',
      'Sun Azim',
      0,
      360,
      1,
      (c) => c.sky.sunAzimuthDeg,
      (v) => `${Math.round(v)}°`,
      (v) => applyLookPatch({ sky: { sunAzimuthDeg: v } }),
    );
    mkLookSlider(
      skySection,
      'ge-look-sun-intensity',
      'Sun Power',
      0,
      8,
      0.05,
      (c) => c.sun.intensity,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ sun: { intensity: v } }),
    );
    mkLookSlider(
      skySection,
      'ge-look-sun-light-size',
      'Light Size',
      0,
      0.08,
      0.002,
      (c) => c.sun.shadowLightSize ?? 0.02,
      (v) => v.toFixed(3),
      (v) => applyLookPatch({ sun: { shadowLightSize: v } }),
    );
    mkLookSlider(
      skySection,
      'ge-look-hemi-intensity',
      'Hemi Fill',
      0,
      3,
      0.05,
      (c) => c.hemisphere.intensity,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ hemisphere: { intensity: v } }),
    );
    mkLookSlider(
      skySection,
      'ge-look-sky-rayleigh',
      'Rayleigh',
      0,
      8,
      0.05,
      (c) => c.sky.rayleigh,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ sky: { rayleigh: v } }),
    );
    mkLookSlider(
      skySection,
      'ge-look-sky-clouds',
      'Clouds',
      0,
      1,
      0.02,
      (c) => c.sky.cloudCoverage,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ sky: { cloudCoverage: v } }),
    );

    const fogSection = doc.createElement('div');
    fogSection.className = 'ge-look-section';
    const fogModeSelect = mkLookSelect<LookFogMode>(
      fogSection,
      'ge-look-fog-mode',
      'Fog Mode',
      ['none', 'linear', 'exp2', 'height'],
      (mode) => applyLookPatch({ fog: { mode } }),
    );
    mkLookSlider(
      fogSection,
      'ge-look-fog-density',
      'Fog Density',
      0,
      0.08,
      0.001,
      (c) => c.fog.density,
      (v) => v.toFixed(3),
      (v) => applyLookPatch({ fog: { density: v } }),
    );
    mkLookSlider(
      fogSection,
      'ge-look-fog-base-height',
      'Base Height',
      -10,
      20,
      0.5,
      (c) => c.fog.baseHeight,
      (v) => `${v.toFixed(1)}m`,
      (v) => applyLookPatch({ fog: { baseHeight: v } }),
    );
    mkLookSlider(
      fogSection,
      'ge-look-fog-falloff',
      'Height Fall',
      0,
      1,
      0.01,
      (c) => c.fog.heightFalloff,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ fog: { heightFalloff: v } }),
    );
    mkLookSlider(
      fogSection,
      'ge-look-fog-inscatter',
      'Inscatter',
      1,
      32,
      0.5,
      (c) => c.fog.inscatterPower,
      (v) => v.toFixed(1),
      (v) => applyLookPatch({ fog: { inscatterPower: v } }),
    );

    const postSection = doc.createElement('div');
    postSection.className = 'ge-look-section';
    const postHeader = doc.createElement('div');
    postHeader.className = 'ge-inspector-toggles';
    const ssrEnabledBtn = doc.createElement('button');
    ssrEnabledBtn.id = 'ge-look-ssr-enabled';
    ssrEnabledBtn.type = 'button';
    ssrEnabledBtn.className = 'ge-foundry-btn';
    ssrEnabledBtn.textContent = 'SSR: Off';
    ssrEnabledBtn.setAttribute('data-active', 'false');
    ssrEnabledBtn.setAttribute('aria-pressed', 'false');
    ssrEnabledBtn.addEventListener('click', () => {
      const cur = readCurrentLook();
      const curSsr = Boolean(cur.post.ssr?.enabled);
      applyLookPatch({ post: { ssr: { enabled: !curSsr } } });
    });
    postHeader.appendChild(ssrEnabledBtn);
    const giEnabledBtn = doc.createElement('button');
    giEnabledBtn.id = 'ge-look-gi-enabled';
    giEnabledBtn.type = 'button';
    giEnabledBtn.className = 'ge-foundry-btn';
    giEnabledBtn.textContent = 'GI: Off';
    giEnabledBtn.setAttribute('data-active', 'false');
    giEnabledBtn.setAttribute('aria-pressed', 'false');
    giEnabledBtn.addEventListener('click', () => {
      const cur = readCurrentLook();
      const curGi = Boolean(cur.post.gi?.enabled);
      applyLookPatch({ post: { gi: { enabled: !curGi } } });
    });
    postHeader.appendChild(giEnabledBtn);
    postSection.appendChild(postHeader);

    const toneMapSelect = mkLookSelect<LookToneMapping>(
      postSection,
      'ge-look-tonemap',
      'Tone Map',
      ['agx', 'aces', 'neutral'],
      (toneMapping) => applyLookPatch({ post: { toneMapping } }),
    );
    const aaModeSelect = mkLookSelect<LookAaMode>(
      postSection,
      'ge-look-aa-mode',
      'AA Mode',
      ['taa', 'taau', 'smaa', 'fxaa', 'none'],
      (aaMode) => applyLookPatch({ post: { aaMode } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-taa-render-scale',
      'TAA Scale',
      0.67,
      1,
      0.01,
      (c) => c.post.taa?.renderScale ?? (c.post.aaMode === 'taau' ? 0.75 : 1.0),
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { taa: { renderScale: v } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-ssr-intensity',
      'SSR Power',
      0,
      2,
      0.05,
      (c) => c.post.ssr?.intensity ?? 1.0,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { ssr: { intensity: v } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-ssr-max-roughness',
      'SSR Rough',
      0.05,
      0.75,
      0.01,
      (c) => c.post.ssr?.maxRoughness ?? 0.48,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { ssr: { maxRoughness: v } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-gi-intensity',
      'GI Power',
      0,
      3,
      0.05,
      (c) => c.post.gi?.intensity ?? 1.0,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { gi: { intensity: v } } }),
    );
    const bloomModeSelect = mkLookSelect<LookBloomMode>(
      postSection,
      'ge-look-bloom-mode',
      'Bloom Mode',
      ['dual', 'legacy'],
      (mode) => applyLookPatch({ post: { bloom: { mode } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-exposure',
      'Exposure',
      0.2,
      2.5,
      0.02,
      (c) => c.post.exposure,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { exposure: v } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-bloom-strength',
      'Bloom',
      0,
      1.5,
      0.02,
      (c) => (c.post.bloom.enabled ? c.post.bloom.strength : 0),
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { bloom: { enabled: v > 0, strength: v } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-bloom-threshold',
      'Threshold',
      0.1,
      2,
      0.02,
      (c) => c.post.bloom.threshold,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { bloom: { threshold: v } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-godrays-intensity',
      'Godrays',
      0,
      1,
      0.02,
      (c) => (c.post.godrays?.enabled ? (c.post.godrays.intensity ?? 0.3) : 0),
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { godrays: { enabled: v > 0, intensity: v } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-rcas-sharpen',
      'RCAS Sharpen',
      0,
      1,
      0.02,
      (c) => c.post.sharpen ?? 0,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { sharpen: v } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-sh9-intensity',
      'SH9 Probes',
      0,
      1,
      0.02,
      (c) => (c.probes?.enabled ? (c.probes.intensity ?? 0.35) : 0),
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ probes: { enabled: v > 0, intensity: v } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-sh9-balance',
      'SH9 Balance',
      0,
      1,
      0.02,
      (c) => c.probes?.ssilvbBalance ?? 0.6,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ probes: { ssilvbBalance: v } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-grade-temp',
      'Temp',
      -0.4,
      0.4,
      0.02,
      (c) => (c.post.whiteBalance[0] - c.post.whiteBalance[2]) * 0.5,
      (v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)),
      (v) => {
        const cur = readCurrentLook();
        const wbG = cur.post.whiteBalance[1];
        applyLookPatch({ post: { whiteBalance: [1 + v, wbG, 1 - v] } });
      },
    );
    mkLookSlider(
      postSection,
      'ge-look-grade-tint',
      'Tint',
      -0.3,
      0.3,
      0.02,
      (c) => c.post.whiteBalance[1] - 1,
      (v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)),
      (v) => {
        const cur = readCurrentLook();
        applyLookPatch({
          post: { whiteBalance: [cur.post.whiteBalance[0], 1 + v, cur.post.whiteBalance[2]] },
        });
      },
    );
    mkLookSlider(
      postSection,
      'ge-look-grade-saturation',
      'Saturation',
      0,
      2,
      0.02,
      (c) => c.post.grade.saturation,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { grade: { saturation: v } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-grade-contrast',
      'Contrast',
      0.5,
      1.8,
      0.02,
      (c) => (c.post.grade.slope[0] + c.post.grade.slope[1] + c.post.grade.slope[2]) / 3,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { grade: { slope: [v, v, v] } } }),
    );
    mkLookSlider(
      postSection,
      'ge-look-grade-vignette',
      'Vignette',
      0,
      0.6,
      0.02,
      (c) => c.post.grade.vignette,
      (v) => v.toFixed(2),
      (v) => applyLookPatch({ post: { grade: { vignette: v } } }),
    );

    const exportRow = doc.createElement('div');
    exportRow.className = 'ge-look-export-row';

    const copyGsceneBtn = doc.createElement('button');
    copyGsceneBtn.id = 'ge-look-copy-gscene-btn';
    copyGsceneBtn.type = 'button';
    copyGsceneBtn.className = 'ge-foundry-btn ge-foundry-btn-primary';
    copyGsceneBtn.textContent = 'Copy .gscene.json';

    const exportStatus = doc.createElement('span');
    exportStatus.id = 'ge-look-export-status';
    exportStatus.className = 'ge-look-export-status';
    exportStatus.textContent = 'Ready';

    const jsonPreview = doc.createElement('pre');
    jsonPreview.id = 'ge-look-gscene-json';
    jsonPreview.className = 'ge-look-json-pre';
    jsonPreview.setAttribute('data-visible', 'false');

    let copyTimerId: number | null = null;
    copyGsceneBtn.addEventListener('click', () => {
      const cfg = readCurrentLook();
      const envObj = serializeLookDevToGSceneEnvironment(cfg);
      const serialized = JSON.stringify(envObj, null, 2);
      setTextIfChanged(jsonPreview, serialized);
      setAttrIfChanged(jsonPreview, 'data-visible', 'true');
      void navigator.clipboard?.writeText(serialized).catch(() => {});
      setTextIfChanged(copyGsceneBtn, 'Copied .gscene.json ✓');
      setTextIfChanged(exportStatus, `${serialized.length} B serialized`);
      if (copyTimerId !== null) {
        window.clearTimeout(copyTimerId);
      }
      copyTimerId = window.setTimeout(() => {
        copyTimerId = null;
        if (!disposed) {
          setTextIfChanged(copyGsceneBtn, 'Copy .gscene.json');
        }
      }, 1400);
    });

    const lookDiagReadout = doc.createElement('div');
    lookDiagReadout.id = 'ge-look-diagnostics';
    lookDiagReadout.className = 'ge-inspector-row';
    lookDiagReadout.textContent = formatPipelineReadout(
      lastMetricsSnapshot as ShowcaseRenderMetricsExt | null,
    );

    exportRow.append(copyGsceneBtn, exportStatus);
    panelLook.append(
      presetsLabel,
      presetsGrid,
      skySection,
      fogSection,
      postSection,
      lookDiagReadout,
      exportRow,
      jsonPreview,
    );

    lookPanelCtrl = {
      sync(cfg: LookDevConfig): void {
        for (const [pName, btn] of presetButtons) {
          const isMatch = cfg.preset === pName;
          setAttrIfChanged(btn, 'data-active', isMatch ? 'true' : 'false');
          setAttrIfChanged(btn, 'aria-pressed', isMatch ? 'true' : 'false');
        }
        setTextIfChanged(skyEnabledBtn, cfg.sky.enabled ? 'Sky Dome: On' : 'Sky Dome: Off');
        setAttrIfChanged(skyEnabledBtn, 'data-active', cfg.sky.enabled ? 'true' : 'false');
        setAttrIfChanged(skyEnabledBtn, 'aria-pressed', cfg.sky.enabled ? 'true' : 'false');

        setTextIfChanged(lookGtaoBtn, cfg.post.gtao.enabled ? 'GTAO: On' : 'GTAO: Off');
        setAttrIfChanged(lookGtaoBtn, 'data-active', cfg.post.gtao.enabled ? 'true' : 'false');
        setAttrIfChanged(lookGtaoBtn, 'aria-pressed', cfg.post.gtao.enabled ? 'true' : 'false');

        const pcssOn = cfg.sun.shadowPcss ?? true;
        setTextIfChanged(pcssBtn, pcssOn ? 'PCSS: On' : 'PCSS: Off');
        setAttrIfChanged(pcssBtn, 'data-active', pcssOn ? 'true' : 'false');
        setAttrIfChanged(pcssBtn, 'aria-pressed', pcssOn ? 'true' : 'false');

        const ssrOn = Boolean(cfg.post.ssr?.enabled);
        setTextIfChanged(ssrEnabledBtn, ssrOn ? 'SSR: On' : 'SSR: Off');
        setAttrIfChanged(ssrEnabledBtn, 'data-active', ssrOn ? 'true' : 'false');
        setAttrIfChanged(ssrEnabledBtn, 'aria-pressed', ssrOn ? 'true' : 'false');

        const giOn = Boolean(cfg.post.gi?.enabled);
        setTextIfChanged(giEnabledBtn, giOn ? 'GI: On' : 'GI: Off');
        setAttrIfChanged(giEnabledBtn, 'data-active', giOn ? 'true' : 'false');
        setAttrIfChanged(giEnabledBtn, 'aria-pressed', giOn ? 'true' : 'false');

        if (doc.activeElement !== fogModeSelect && fogModeSelect.value !== cfg.fog.mode) {
          fogModeSelect.value = cfg.fog.mode;
        }
        if (
          doc.activeElement !== toneMapSelect &&
          toneMapSelect.value !== cfg.post.toneMapping
        ) {
          toneMapSelect.value = cfg.post.toneMapping;
        }
        const resolvedMetrics = lastMetricsSnapshot as ShowcaseRenderMetricsExt | null;
        const nextAaMode = cfg.post.aaMode ?? resolvedMetrics?.aaModeResolved ?? 'smaa';
        if (doc.activeElement !== aaModeSelect && aaModeSelect.value !== nextAaMode) {
          aaModeSelect.value = nextAaMode;
        }
        const nextBloomMode = cfg.post.bloom.mode ?? 'dual';
        if (doc.activeElement !== bloomModeSelect && bloomModeSelect.value !== nextBloomMode) {
          bloomModeSelect.value = nextBloomMode;
        }
        for (const b of sliderBindings) {
          const val = b.read(cfg);
          if (!Number.isFinite(val)) continue;
          if (doc.activeElement !== b.input) {
            const nextStr = String(val);
            if (b.input.value !== nextStr) {
              b.input.value = nextStr;
            }
          }
          setTextIfChanged(b.valEl, b.format(val));
        }
        setTextIfChanged(lookDiagReadout, formatPipelineReadout(resolvedMetrics));
      },
      syncDiagnostics(m: ShowcaseRenderMetricsExt | null): void {
        setTextIfChanged(lookDiagReadout, formatPipelineReadout(m));
      },
      dispose(): void {
        if (copyTimerId !== null) {
          window.clearTimeout(copyTimerId);
          copyTimerId = null;
        }
      },
    };
  };

  const telemetryEl = doc.createElement('p');
  telemetryEl.id = is3d ? 'ge-foundry-inspector-telemetry' : 'ge-sector2d-inspector-telemetry';
  telemetryEl.className = 'ge-inspector-telemetry';
  telemetryEl.textContent = 'Telemetry paused (open drawer to sample)';

  drawer.append(drawerHead, tabBar, panelRender, panelAi, panelAudio, panelLook, telemetryEl);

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
  let lastFlightRenderKey = '';

  const setActiveTab = (tab: ShowcaseInspectorTab): void => {
    activeTab = tab;
    setAttrIfChanged(drawer, 'data-tab', tab);
    setAttrIfChanged(tabRenderBtn, 'aria-selected', tab === 'render' ? 'true' : 'false');
    setAttrIfChanged(tabAiBtn, 'aria-selected', tab === 'ai' ? 'true' : 'false');
    setAttrIfChanged(tabAudioBtn, 'aria-selected', tab === 'audio' ? 'true' : 'false');
    setAttrIfChanged(tabLookBtn, 'aria-selected', tab === 'look' ? 'true' : 'false');
    if (tab === 'look') {
      ensureLookPanelBuilt();
      lookPanelCtrl?.sync(readCurrentLook());
    }
  };

  const syncDebugButtons = (debug: EngineInspectorDebugState): void => {
    const navOn = isNavDebugActive(debug.navDebug);
    const colOn = Boolean(debug.collisionDebug);
    const aiOn = Boolean(debug.debugDraw.enabled);
    const activeLayer = getNavDebugLayerValue(debug.navDebug);
    if (navOn) {
      selectedNavSlot = getNavDebugSlotValue(debug.navDebug);
    }

    setAttrIfChanged(navToggleBtn, 'data-active', navOn ? 'true' : 'false');
    setAttrIfChanged(navToggleBtn, 'aria-pressed', navOn ? 'true' : 'false');
    setAttrIfChanged(colToggleBtn, 'data-active', colOn ? 'true' : 'false');
    setAttrIfChanged(colToggleBtn, 'aria-pressed', colOn ? 'true' : 'false');
    setAttrIfChanged(aiToggleBtn, 'data-active', aiOn ? 'true' : 'false');
    setAttrIfChanged(aiToggleBtn, 'aria-pressed', aiOn ? 'true' : 'false');

    for (const [layerVal, btn] of navLayerBtns) {
      const match = layerVal === activeLayer;
      setAttrIfChanged(btn, 'data-active', match ? 'true' : 'false');
      setAttrIfChanged(btn, 'aria-pressed', match ? 'true' : 'false');
    }

    for (let s = 0; s < navSlotBtns.length; s++) {
      const match = s === selectedNavSlot;
      const btn = navSlotBtns[s]!;
      setAttrIfChanged(btn, 'data-active', match ? 'true' : 'false');
      setAttrIfChanged(btn, 'aria-pressed', match ? 'true' : 'false');
    }
  };

  const syncInspectorButtonLabel = (): void => {
    const hasInspector = inspectorMode || getActiveInspector(doc, handle) !== null;
    setAttrIfChanged(inspectorBtn, 'data-active', drawerOpen ? 'true' : 'false');
    if (hasInspector) {
      setTextIfChanged(inspectorBtn, drawerOpen ? 'Inspector ▴' : 'Inspector ▾');
      setAttrIfChanged(inspectorBtn, 'aria-controls', drawerId);
      setAttrIfChanged(inspectorBtn, 'aria-expanded', drawerOpen ? 'true' : 'false');
    } else {
      setTextIfChanged(inspectorBtn, 'Inspector');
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
      setTextIfChanged(bundleReadout, `${formatBundlePill()} · ${lightsStr}/${decalsStr}${rayStr}`);
      setTextIfChanged(pipelineReadout, formatPipelineReadout(null));
      lookPanelCtrl?.syncDiagnostics(null);
      return;
    }
    const vramMb = (m.vramTexturesBytes / (1024 * 1024)).toFixed(1);
    const upKb = Math.round(m.uploadBytesPerFrame / 1024);
    setTextIfChanged(
      bundleReadout,
      `${formatBundlePill()} · ${lightsStr}/${decalsStr}${rayStr} · ${m.visibleInstances} inst · VRAM ${vramMb} MB · ${upKb} KB/f`,
    );
    const ext = m as ShowcaseRenderMetricsExt;
    setTextIfChanged(pipelineReadout, formatPipelineReadout(ext));
    lookPanelCtrl?.syncDiagnostics(ext);
  };

  const renderNavAndAiSummary = (
    navSnapshot: EngineNavSnapshot,
    aiSnapshot: EngineAiSnapshot,
  ): void => {
    const navInfo = navSnapshot.info;
    if (navInfo) {
      const liveSlots = countSetBits4(navInfo.slotsLive);
      const readySlots = countSetBits4(navInfo.flags);
      const tiledOn = (navInfo.flags & NAV_INFO_FLAG_TILED_CACHE) !== 0;
      setAttrIfChanged(navCacheBadge, 'data-tiled', tiledOn ? 'true' : 'false');
      setTextIfChanged(
        navCacheBadge,
        `${liveSlots}/4 Slots (${readySlots} rdy) · NavTileCache: ${tiledOn ? 'ON' : 'OFF'}`,
      );
    }

    const stats = aiSnapshot.stats;
    const budget = aiSnapshot.info?.budget;
    const activeTotal = stats?.activeAgents ?? 0;
    const tokActive = stats?.attackTokensActive ?? 0;
    const tokMax = budget?.attackTokens ?? lastLiveState.attackTokens ?? 3;
    const lod = stats?.lodCounts ?? [0, 0, 0, 0];
    const rolesPart =
      lastLiveState.aiDistinctRolesCount !== undefined
        ? ` · Roles:${lastLiveState.aiDistinctRolesCount}`
        : '';
    const extraPart =
      lastLiveState.aiVatWalkingCount !== undefined
        ? ` · Walk:${lastLiveState.aiVatWalkingCount}`
        : lastLiveState.aiStateTransitions !== undefined
          ? ` · Trans:${lastLiveState.aiStateTransitions}`
          : '';
    setTextIfChanged(
      aiMetaEl,
      `AI: ${activeTotal.toLocaleString()} · Tok:${tokActive}/${tokMax}${rolesPart}${extraPart} · LOD F${lod[0]}/R${lod[1]}/C${lod[2]}`,
    );

    const explicitCounts = lastLiveState.aiStateCounts;
    const stateMask = lastLiveState.aiStateMask ?? 0;
    const latestEntityState = new Map<number, number>();
    const recs = aiSnapshot.flightRecords;
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i]!;
      if (r.kind === AiFlightRecordKind.BudgetDeferred) continue;
      latestEntityState.set(r.entity & 0xffff, r.toState);
    }
    let patrol = 0;
    let chase = 0;
    let flank = 0;
    let cover = 0;
    let attack = 0;
    let investigate = 0;
    for (const st of latestEntityState.values()) {
      if (st === 1) patrol += 1;
      else if (st === 2) investigate += 1;
      else if (st === 3) chase += 1;
      else if (st === 4) attack += 1;
      else if (st === 6) cover += 1;
      else if (st === 7) flank += 1;
    }

    const resolvedCounts: Record<keyof ShowcaseAiStateCounts, number> = {
      attack: explicitCounts?.attack ?? attack,
      flank: explicitCounts?.flank ?? flank,
      cover: explicitCounts?.cover ?? cover,
      chase: explicitCounts?.chase ?? chase,
      patrol: explicitCounts?.patrol ?? patrol,
      investigate: explicitCounts?.investigate ?? investigate,
      flee: explicitCounts?.flee ?? 0,
    };

    const stateBitMap: Record<keyof ShowcaseAiStateCounts, number> = {
      patrol: 1 << 1,
      investigate: 1 << 2,
      chase: 1 << 3,
      attack: 1 << 4,
      flee: 1 << 5,
      cover: 1 << 6,
      flank: 1 << 7,
    };

    for (const [key, nodes] of roleChipNodes) {
      const count = Math.max(0, Math.round(resolvedCounts[key] ?? 0));
      const maskHit = (stateMask & stateBitMap[key]) !== 0;
      setTextIfChanged(nodes.val, count > 0 ? String(count) : maskHit ? '✓' : '0');
      setAttrIfChanged(nodes.chip, 'data-active', count > 0 || maskHit ? 'true' : 'false');
    }
  };

  const renderFlightFeed = (aiSnapshot: EngineAiSnapshot): void => {
    const recs = aiSnapshot.flightRecords;
    if (!recs || recs.length === 0) {
      const rich = lastLiveState.richAiCount ?? aiSnapshot.stats?.activeAgents ?? 0;
      const fallbackText = `Active AI: ${aiSnapshot.stats?.activeAgents ?? 0} (Rich: ${rich}) · Awaiting FSM/BT events`;
      const emptyKey = `empty:${fallbackText}`;
      if (emptyKey === lastFlightRenderKey) return;
      lastFlightRenderKey = emptyKey;
      const firstLi = flightItemPool[0]!;
      setTextIfChanged(firstLi, fallbackText);
      if (flightList.childElementCount !== 1 || flightList.firstElementChild !== firstLi) {
        flightList.replaceChildren(firstLi);
      }
      return;
    }

    const diverse = selectDiverseFlightRecords(recs, FLIGHT_FEED_MAX_ITEMS);
    const cursor = aiSnapshot.stats?.flightRecordCursor ?? recs.length;
    const newest = diverse[0];
    const renderKey = `${cursor}:${recs.length}:${diverse.length}:${newest?.tick ?? 0}:${newest?.entity ?? 0}:${newest?.toState ?? 0}`;
    if (renderKey === lastFlightRenderKey) return;
    lastFlightRenderKey = renderKey;

    const targetCount = diverse.length;
    for (let i = 0; i < targetCount; i++) {
      const li = flightItemPool[i]!;
      setTextIfChanged(li, formatFlightRecord(diverse[i]!));
    }
    if (flightList.childElementCount !== targetCount) {
      flightList.replaceChildren(...flightItemPool.slice(0, targetCount));
    }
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
      setTextIfChanged(
        drawerMeta,
        `${snap.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${snap.backend.toUpperCase()} · ${snap.simdTier}`,
      );
      setTextIfChanged(telemetryEl, formatTelemetryReadout(metrics, navSnapshot, aiSnapshot));
      setTextIfChanged(
        audioTelemetryEl,
        `Voices: ${metrics.activeAudioVoices}/64 · DSP: ${Math.round(metrics.audioQuantumUs)} µs · Underruns: ${metrics.audioUnderruns} · Rays: ${metrics.lastAcousticRaysCast}`,
      );
      setTextIfChanged(hashValEl, lastWorldHash);
      renderBundleReadout();
      renderNavAndAiSummary(navSnapshot, aiSnapshot);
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
      setAttrIfChanged(drawer, 'data-open', 'false');
      setAttrIfChanged(panel, 'data-inspector-open', 'false');
      syncInspectorButtonLabel();
      return;
    }

    if (tab) {
      setActiveTab(tab);
    }
    drawerOpen = open;
    setAttrIfChanged(drawer, 'data-open', open ? 'true' : 'false');
    setAttrIfChanged(panel, 'data-inspector-open', open ? 'true' : 'false');
    syncInspectorButtonLabel();

    if (open) {
      const snap = insp.snapshot();
      lastMetricsSnapshot = snap.metrics;
      setTextIfChanged(
        drawerMeta,
        `${snap.hostMode === 'worker-sab' ? 'Mode A' : 'Mode B'} · ${snap.backend.toUpperCase()} · ${snap.simdTier}`,
      );
      syncDebugButtons(snap.debug);
      setTextIfChanged(
        telemetryEl,
        formatTelemetryReadout(snap.metrics, snap.navSnapshot, snap.aiSnapshot),
      );
      renderBundleReadout();
      renderNavAndAiSummary(snap.navSnapshot, snap.aiSnapshot);
      renderFlightFeed(snap.aiSnapshot);
      stopTelemetryPolling();
      unsubscribeInspector = insp.subscribe((nextSnap) => {
        syncDebugButtons(nextSnap.debug);
        syncGtaoRenderButton(nextSnap.look.post.gtao.enabled);
        lastMetricsSnapshot = nextSnap.metrics;
        setTextIfChanged(
          pipelineReadout,
          formatPipelineReadout(nextSnap.metrics as ShowcaseRenderMetricsExt),
        );
        if (activeTab === 'look' && lookPanelCtrl !== null) {
          cachedLookState = nextSnap.look;
          lookPanelCtrl.sync(nextSnap.look);
        }
      });
      if (activeTab === 'look') {
        ensureLookPanelBuilt();
        lookPanelCtrl?.sync(snap.look);
      }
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
        setTextIfChanged(gtaoBtn, gtaoActive ? 'GTAO: On' : 'GTAO: Off');
        setAttrIfChanged(gtaoBtn, 'data-active', gtaoActive ? 'true' : 'false');
        setAttrIfChanged(gtaoBtn, 'aria-pressed', gtaoActive ? 'true' : 'false');
      }
      if (state.lightSurgeActive !== undefined) {
        setAttrIfChanged(lightsBtn, 'data-active', state.lightSurgeActive ? 'true' : 'false');
        setAttrIfChanged(lightsBtn, 'aria-pressed', state.lightSurgeActive ? 'true' : 'false');
      }
      if (state.craneDropped !== undefined) {
        setAttrIfChanged(craneBtn, 'data-active', state.craneDropped ? 'true' : 'false');
        setTextIfChanged(craneBtn, state.craneDropped ? 'Crane Dropped ✓' : 'Drop Crane [J]');
      }
      if (state.turretEjected !== undefined) {
        setAttrIfChanged(turretBtn, 'data-active', state.turretEjected ? 'true' : 'false');
        setTextIfChanged(turretBtn, state.turretEjected ? 'Turret Ejected ✓' : 'Eject Turret [T]');
      }
      if (state.hazardActive !== undefined) {
        setAttrIfChanged(hazardBtn, 'data-active', state.hazardActive ? 'true' : 'false');
        setTextIfChanged(hazardBtn, state.hazardActive ? 'Clear Hazard [H]' : 'Drop Hazard [H]');
      }
      if (state.navConnected !== undefined) {
        setAttrIfChanged(islandBadge, 'data-connected', state.navConnected ? 'true' : 'false');
        setTextIfChanged(
          islandBadge,
          state.navConnected ? 'O(1) Island: CONNECTED' : 'O(1) Island: ISOLATED',
        );
      }
      if (state.attackTokens !== undefined && state.attackTokens >= 1) {
        const clamped = Math.max(1, Math.min(8, Math.round(state.attackTokens)));
        if (pendingTokenTarget !== null && clamped === pendingTokenTarget) {
          pendingTokenTarget = null;
          if (pendingTokenTimeoutId !== null) {
            window.clearTimeout(pendingTokenTimeoutId);
            pendingTokenTimeoutId = null;
          }
        }
        if (doc.activeElement !== tokenSlider && pendingTokenTarget === null) {
          const strVal = String(clamped);
          if (tokenSlider.value !== strVal) {
            tokenSlider.value = strVal;
          }
          setTextIfChanged(tokenValEl, `${clamped}/8`);
          lastDispatchedTokenTarget = clamped;
        }
      }
      if (state.audioMixMode !== undefined) {
        for (const [mVal, btn] of mixButtons) {
          const active = mVal === state.audioMixMode;
          setAttrIfChanged(btn, 'data-active', active ? 'true' : 'false');
          setAttrIfChanged(btn, 'aria-pressed', active ? 'true' : 'false');
        }
      }
      if (state.dopplerActive !== undefined) {
        setAttrIfChanged(dopplerBtn, 'data-active', state.dopplerActive ? 'true' : 'false');
        setAttrIfChanged(dopplerBtn, 'aria-pressed', state.dopplerActive ? 'true' : 'false');
      }
      if (drawerOpen) {
        renderBundleReadout();
        if (state.aiStateCounts) {
          for (const [key, nodes] of roleChipNodes) {
            const c = state.aiStateCounts[key];
            if (c !== undefined) {
              const count = Math.max(0, Math.round(c));
              setTextIfChanged(nodes.val, String(count));
              setAttrIfChanged(nodes.chip, 'data-active', count > 0 ? 'true' : 'false');
            }
          }
        }
      }
    },
    syncBootStats(): void {
      setTextIfChanged(bundlePill, formatBundlePill());
      if (drawerOpen) {
        renderBundleReadout();
      }
    },
    setDrawerOpen,
    dispose(): void {
      disposed = true;
      drawerOpen = false;
      if (pendingTokenTimeoutId !== null) {
        window.clearTimeout(pendingTokenTimeoutId);
        pendingTokenTimeoutId = null;
      }
      stopTelemetryPolling();
      lookPanelCtrl?.dispose();
      lookPanelCtrl = null;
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

const TOKEN_PRESET_CYCLE: readonly number[] = [3, 4, 5, 6, 7, 8, 1, 2];

/** Clamps `1..8` and dispatches the typed `setAttackTokens` RPC command cleanly. */
export function sendAttackTokensRpc(
  handle: Pick<GameHandle<ShowcaseCommandsManifest>, 'send'>,
  targetTokens: number,
): number {
  const raw = Number(targetTokens);
  const clamped = Number.isFinite(raw) ? Math.max(1, Math.min(8, Math.round(raw))) : 3;
  handle.send('setAttackTokens', clamped);
  return clamped;
}

/** Computes exact press count along `[3, 4, 5, 6, 7, 8, 1, 2]` to reach the nearest Attack Token preset. */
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
