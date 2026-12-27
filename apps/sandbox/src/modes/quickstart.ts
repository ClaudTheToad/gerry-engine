import { GAME_UI_SLOTS } from '@gerry-engine/abi';
import {
  createGameplayHost,
  resolveManifestTables,
} from '@gerry-engine/gameplay/unstable';
import {
  type EngineBootstrapHandle,
  type ParsedEngineUrlFlags,
  bootstrapEngine,
} from '@gerry-engine/runtime';
import quickstartGame from './quickstart-game';
import { SANDBOX_NAV_TAP_SLOTS, SANDBOX_TAP_SLOTS, wrapSandboxGameHost } from './sandbox-tap';

export interface GameplayTestSnapshot {
  readonly hostMode: string;
  readonly crossOriginIsolated: boolean;
  readonly totalEntities: number;
  readonly activeAudioVoices: number;
  readonly emittedAudioPacketsTotal: number;
  readonly lastOcclusion: number;
  readonly maxOcclusion: number;
  readonly minOcclusion: number;
  readonly lastObstruction: number;
  readonly lastVoiceId: number;
  readonly totalVoicePackets: number;
  readonly wasmSupportsGameplay: boolean;
}

export interface GameplayTestApi {
  getSnapshot(): Promise<GameplayTestSnapshot>;
}

declare global {
  interface Window {
    __GAMEPLAY_TEST__?: GameplayTestApi;
  }
}

export interface StartModeOptions {
  readonly canvas: HTMLCanvasElement;
  readonly uiMount: HTMLElement;
  readonly flags: ParsedEngineUrlFlags;
  readonly wasmBaseUrl: string;
  readonly onRuntimeError: (err: Error) => void;
}

export async function startQuickstartMode(
  opts: StartModeOptions,
): Promise<EngineBootstrapHandle> {
  const latestSlots = new Float32Array(GAME_UI_SLOTS);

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
    collisionDebug: opts.flags.debug === 'collision',
    navDebug: opts.flags.navdebug || opts.flags.nav,
    workerFactory: opts.flags.forceModeB
      ? undefined
      : () =>
          new Worker(new URL('./quickstart.worker.ts', import.meta.url), {
            type: 'module',
            name: 'gerry-sandbox-quickstart-worker',
          }),
    gameHost: wrapSandboxGameHost(createGameplayHost(quickstartGame)),
    onUiState: (slots) => {
      latestSlots.set(slots.subarray(0, GAME_UI_SLOTS));
    },
    onRuntimeError: opts.onRuntimeError,
  });

  resolveManifestTables(quickstartGame.manifest, handle.keybinds);

  window.__GAMEPLAY_TEST__ = {
    async getSnapshot(): Promise<GameplayTestSnapshot> {
      const m = await handle.requestMetrics();
      const s = handle.game.readUiState(new Float32Array(GAME_UI_SLOTS));
      const slots =
        (s[SANDBOX_TAP_SLOTS.totalVoicePackets] ?? 0) >=
        (latestSlots[SANDBOX_TAP_SLOTS.totalVoicePackets] ?? 0)
          ? s
          : latestSlots;
      const audioHostSnap = handle.audioHost?.readTelemetry();
      const sim = handle.game.sim;
      return {
        hostMode: m.hostMode,
        crossOriginIsolated: handle.crossOriginIsolated,
        totalEntities: m.totalEntities,
        activeAudioVoices: Math.max(
          m.activeAudioVoices,
          audioHostSnap?.activeVoices ?? 0,
        ),
        emittedAudioPacketsTotal: m.emittedAudioPacketsTotal,
        lastOcclusion: slots[SANDBOX_TAP_SLOTS.latestOcclusion] ?? 0,
        maxOcclusion: slots[SANDBOX_TAP_SLOTS.maxOcclusion] ?? 0,
        minOcclusion: slots[SANDBOX_TAP_SLOTS.minOcclusion] ?? 1,
        lastObstruction: slots[SANDBOX_NAV_TAP_SLOTS.latestObstruction] ?? 0,
        lastVoiceId: slots[SANDBOX_NAV_TAP_SLOTS.lastVoiceId] ?? 0,
        totalVoicePackets: slots[SANDBOX_TAP_SLOTS.totalVoicePackets] ?? 0,
        wasmSupportsGameplay: sim ? typeof sim.sim_cmd_ptr === 'function' : true,
      };
    },
  };

  return handle;
}
