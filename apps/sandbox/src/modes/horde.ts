import { GAME_UI_SLOTS } from '@gerry-engine/abi';
import { resolveManifestTables } from '@gerry-engine/gameplay/unstable';
import {
  type EngineBootstrapHandle,
  type ParsedEngineUrlFlags,
  bootstrapEngine,
} from '@gerry-engine/runtime';
import {
  HORDE_PILLARS,
  HORDE_UI_SLOTS,
  createHordeGameDefinition,
  createHordeGameHost,
} from './horde-host';
import type { StartModeOptions } from './quickstart';
import { SANDBOX_NAV_TAP_SLOTS } from './sandbox-tap';

export interface HordeTestSnapshot {
  readonly hostMode: string;
  readonly backend: string;
  readonly vatLoaded: boolean;
  readonly heroLoaded: boolean;
  readonly vatClipCount: number;
  readonly heroClipCount: number;
  readonly navConfigured: boolean;
  readonly navDebugRequested: boolean;
  readonly collisionDebugRequested: boolean;
  readonly totalEntities: number;
  readonly visibleInstances: number;
  readonly navCellsExpanded: number;
  readonly navFlowCells: number;
  readonly navNearAgents: number;
}

export interface HordeTestApi {
  getSnapshot(): Promise<HordeTestSnapshot>;
  setGoal(x: number, z: number): void;
}

declare global {
  interface Window {
    __HORDE_TEST__?: HordeTestApi;
  }
}

function getHordeSeed(flags: ParsedEngineUrlFlags): number {
  return flags.seed ?? 2026;
}

export async function startHordeMode(
  opts: StartModeOptions,
): Promise<EngineBootstrapHandle> {
  const latestSlots = new Float32Array(GAME_UI_SLOTS);
  const navDebugEnabled = opts.flags.navdebug || opts.flags.nav;
  const collisionDebugEnabled = opts.flags.debug === 'collision';
  const seed = getHordeSeed(opts.flags);
  const manifestDef = createHordeGameDefinition(seed);

  const handle = await bootstrapEngine({
    canvas: opts.canvas,
    uiMount: opts.uiMount,
    wasmBaseUrl: opts.wasmBaseUrl,
    forceWebGL: opts.flags.forceWebGL,
    forceModeB: opts.flags.forceModeB,
    forceSimd128: opts.flags.forceSimd128,
    quality: opts.flags.quality,
    enablePostProcessing: !opts.flags.disablePostProcessing,
    enableHud: !opts.flags.disableHud,
    useConfiguredInit: true,
    collisionDebug: collisionDebugEnabled,
    navDebug: navDebugEnabled,
    workerFactory: opts.flags.forceModeB
      ? undefined
      : () =>
          new Worker(new URL('./horde.worker.ts', import.meta.url), {
            type: 'module',
            name: 'gerry-sandbox-horde-worker',
          }),
    gameHost: createHordeGameHost({
      wasmBaseUrl: opts.wasmBaseUrl,
      seed,
    }),
    onUiState: (slots) => {
      latestSlots.set(slots.subarray(0, GAME_UI_SLOTS));
    },
    onRuntimeError: opts.onRuntimeError,
  });

  resolveManifestTables(manifestDef.manifest, handle.keybinds);

  // Also dispatch nav configuration over EngineNavApi cleanly in both Mode A and Mode B
  handle.nav.configure(-64, -64, 1.0, 128, 128);
  for (let i = 0; i < HORDE_PILLARS.length; i++) {
    const p = HORDE_PILLARS[i]!;
    handle.nav.stampCircle(p.x, p.z, p.r + 0.5, 255, i + 1);
  }
  handle.nav.setGoal(0, 0);
  handle.nav.setAvoidance(true);
  handle.setNavDebug(navDebugEnabled);
  handle.setCollisionDebug(collisionDebugEnabled);

  window.__HORDE_TEST__ = {
    setGoal(x: number, z: number): void {
      handle.nav.setGoal(x, z);
    },
    async getSnapshot(): Promise<HordeTestSnapshot> {
      const m = await handle.requestMetrics();
      const s = handle.game.readUiState(new Float32Array(GAME_UI_SLOTS));
      const slots =
        (s[HORDE_UI_SLOTS.vatLoaded] ?? 0) >= (latestSlots[HORDE_UI_SLOTS.vatLoaded] ?? 0)
          ? s
          : latestSlots;
      const navStats = handle.nav.readStats();
      return {
        hostMode: m.hostMode,
        backend: m.backend,
        vatLoaded: (slots[HORDE_UI_SLOTS.vatLoaded] ?? 0) > 0.5,
        heroLoaded: (slots[HORDE_UI_SLOTS.heroLoaded] ?? 0) > 0.5,
        vatClipCount: slots[HORDE_UI_SLOTS.vatClipCount] ?? 0,
        heroClipCount: slots[HORDE_UI_SLOTS.heroClipCount] ?? 0,
        navConfigured: (slots[HORDE_UI_SLOTS.navConfigured] ?? 0) > 0.5,
        navDebugRequested: navDebugEnabled,
        collisionDebugRequested: collisionDebugEnabled,
        totalEntities: m.totalEntities,
        visibleInstances: m.visibleInstances,
        navCellsExpanded: navStats?.cellsExpanded ?? slots[SANDBOX_NAV_TAP_SLOTS.navCellsExpanded] ?? 0,
        navFlowCells: navStats?.flowCells ?? slots[SANDBOX_NAV_TAP_SLOTS.navFlowCells] ?? 0,
        navNearAgents: navStats?.nearAgents ?? slots[SANDBOX_NAV_TAP_SLOTS.navNearAgents] ?? 0,
      };
    },
  };

  return handle;
}
