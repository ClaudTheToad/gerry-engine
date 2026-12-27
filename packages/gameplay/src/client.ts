import { bootstrapEngine, parseEngineUrlFlags } from '@gerry-engine/runtime';
import { createGameplayHost } from './host';
import { resolveManifestTables } from './manifest';
import type { CreateGameOptions, GameHandle, GameManifest } from './types';

/**
 * Main-thread high-level launcher wiring a `defineGame()` definition cleanly to Mode A
 * (when `opts.worker` factory is supplied + crossOriginIsolated) or Mode B Main Thread.
 */
export async function createGame<M extends GameManifest>(
  opts: CreateGameOptions<M>,
): Promise<GameHandle> {
  const urlSearch =
    typeof window !== 'undefined' && window.location ? window.location.search : '';
  const urlFlags = parseEngineUrlFlags(urlSearch);

  const uiMount =
    opts.uiMount ??
    (opts.canvas.ownerDocument?.body ?? document.body).appendChild(
      opts.canvas.ownerDocument.createElement('div'),
    );

  const forceModeB = opts.worker === undefined || urlFlags.forceModeB;
  const gameHost = opts.worker
    ? undefined
    : createGameplayHost(opts.game, { onUiEvent: opts.onUiEvent });

  const handle = await bootstrapEngine({
    canvas: opts.canvas,
    uiMount,
    wasmBaseUrl: opts.wasmBaseUrl,
    forceWebGL: urlFlags.forceWebGL,
    forceModeB,
    forceSimd128: urlFlags.forceSimd128,
    quality: urlFlags.quality,
    enablePostProcessing: !urlFlags.disablePostProcessing,
    enableHud: !urlFlags.disableHud,
    workerFactory: opts.worker,
    gameHost,
    sceneUrl: opts.sceneUrl,
    sceneGcolBytes: opts.sceneGcolBytes,
    useConfiguredInit: true,
    collisionDebug: urlFlags.debug === 'collision',
    navDebug: urlFlags.navdebug,
    onUiState: opts.onUiState,
    onRuntimeError: opts.onRuntimeError,
  });

  // Register declarative manifest action keys onto Main Thread KeybindRegistry in exact deterministic order
  resolveManifestTables(opts.game.manifest, handle.keybinds);

  return {
    hostMode: handle.hostMode,
    ready: Promise.resolve(),
    readUiState: (out) => handle.game.readUiState(out),
    setPaused: (paused) => handle.setPaused(paused),
    dispose: () => handle.dispose(),
  };
}
