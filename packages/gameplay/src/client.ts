import type { AdaptiveTriggerEffect } from '@gerry-engine/platform-input';
import {
  type BootstrapEngineOptions,
  bootstrapEngine,
  parseEngineUrlFlags,
} from '@gerry-engine/runtime/bootstrap';
import { resolveManifestTables } from './manifest';
import type {
  CreateGameOptions,
  GameDefinition,
  GameHandle,
  GameManifest,
  LazyGameLoader,
} from './types';

async function resolveGameDefinition<M extends GameManifest>(
  gameOrLoader: GameDefinition<M> | LazyGameLoader<M>,
): Promise<GameDefinition<M>> {
  if (typeof gameOrLoader !== 'function') {
    return gameOrLoader;
  }
  const mod = await gameOrLoader();
  return 'default' in mod ? mod.default : mod;
}

/**
 * Main-thread high-level launcher wiring a `defineGame()` definition cleanly to Mode A
 * (when `opts.worker` factory is supplied + crossOriginIsolated, NEVER loading `./host` or
 * `three` onto the Main Thread) or Mode B Main Thread (lazily resolving `./host` + `opts.game`).
 */
export async function createGame<M extends GameManifest>(
  opts: CreateGameOptions<M>,
): Promise<GameHandle> {
  const urlSearch =
    typeof window !== 'undefined' && window.location ? window.location.search : '';
  const urlFlags = parseEngineUrlFlags(urlSearch);
  const urlParams = new URLSearchParams(urlSearch);
  const tourParam = urlParams.get('tour');
  const resolvedTour = opts.tour ?? (tourParam !== '0' && tourParam !== 'false');

  const uiMount =
    opts.uiMount ??
    (opts.canvas.ownerDocument?.body ?? document.body).appendChild(
      opts.canvas.ownerDocument.createElement('div'),
    );

  const syncGameDef = typeof opts.game === 'function' ? null : opts.game;
  let resolvedManifest: M | undefined = opts.manifest ?? syncGameDef?.manifest;

  const forceModeB = opts.worker === undefined || urlFlags.forceModeB;
  const resolvedQuality = opts.quality ?? urlFlags.quality;
  const manifestQuality = resolvedManifest?.world?.quality;
  const resolvedAiQuality =
    opts.aiQuality ??
    (manifestQuality !== undefined && manifestQuality !== 'auto'
      ? manifestQuality
      : resolvedQuality === 'mobile-balanced'
        ? 'mobile'
        : urlFlags.aiQuality !== 'auto'
          ? urlFlags.aiQuality
          : manifestQuality) ??
    urlFlags.aiQuality;
  const resolvedSeed = opts.seed ?? urlFlags.seed ?? resolvedManifest?.world?.seed;

  const handle = await bootstrapEngine({
    canvas: opts.canvas,
    uiMount,
    wasmBaseUrl: opts.wasmBaseUrl,
    dim: opts.dim,
    probe: opts.probe,
    inspector: opts.inspector ?? urlFlags.inspector,
    forceWebGL: urlFlags.forceWebGL,
    forceModeB,
    forceSimd128: urlFlags.forceSimd128,
    quality: resolvedQuality,
    aiQuality: resolvedAiQuality,
    seed: resolvedSeed ?? undefined,
    tour: resolvedTour,
    enablePostProcessing: !urlFlags.disablePostProcessing,
    enableHud: !urlFlags.disableHud,
    autoLockOnCanvasClick: opts.autoLockOnCanvasClick,
    skipDefaultStaticArchitectureMesh: opts.skipDefaultStaticArchitectureMesh,
    enableIndirectCulling: opts.enableIndirectCulling,
    indirectCullingMinInstances: opts.indirectCullingMinInstances,
    workerFactory: opts.worker,
    gameHostFactory: async () => {
      const [{ createGameplayHost }, def] = await Promise.all([
        import('./host'),
        resolveGameDefinition(opts.game),
      ]);
      if (!resolvedManifest) {
        resolvedManifest = def.manifest;
      }
      return createGameplayHost(def, {
        onUiEvent: opts.onUiEvent,
        onAnimMarker: opts.onAnimMarker,
      });
    },
    sceneUrl: opts.sceneUrl,
    sceneGcolBytes: opts.sceneGcolBytes,
    sceneBundleBytes: opts.sceneBundleBytes,
    useConfiguredInit: true,
    collisionDebug: urlFlags.debug === 'collision',
    navDebug: urlFlags.navdebug || urlFlags.nav,
    navDebugSlot: opts.navDebugSlot,
    navDebugLayer: opts.navDebugLayer,
    debugDraw: urlFlags.debugDraw,
    debugDrawMask: urlFlags.debugMask,
    onUiState: opts.onUiState,
    onUiEvent: opts.onUiEvent as BootstrapEngineOptions['onUiEvent'],
    onAnimMarker: opts.onAnimMarker
      ? (marker) => {
          opts.onAnimMarker?.({
            kind: 128,
            flags: marker.flags,
            aux16: marker.aux16,
            entity: marker.entity,
            markerOrClip: marker.marker,
            x: marker.x,
            y: marker.y,
            z: marker.z,
            magnitude: marker.magnitude,
            tick: marker.tick,
          });
        }
      : undefined,
    onRuntimeError: opts.onRuntimeError,
  });

  // Register declarative manifest actions (keys, mouse, pad) onto Main Thread KeybindRegistry
  if (resolvedManifest) {
    resolveManifestTables(resolvedManifest, handle.keybinds);
  }

  return {
    hostMode: handle.hostMode,
    backend: handle.backend,
    inputTransport: handle.inputTransport,
    uiOverlay: handle.uiOverlay,
    touchControls: handle.touchControls,
    ready: Promise.resolve(),
    nav: handle.nav,
    ai: handle.ai,
    probe: handle.probe,
    ...(handle.inspector ? { inspector: handle.inspector } : {}),
    readUiState: (out) => handle.game.readUiState(out),
    requestMetrics: (timeoutMs) => handle.requestMetrics(timeoutMs),
    requestNavSnapshot: (timeoutMs) => handle.requestNavSnapshot(timeoutMs),
    requestAiSnapshot: (timeoutMs) => handle.requestAiSnapshot(timeoutMs),
    readWorldStateHash: (timeoutMs) => handle.readWorldStateHash(timeoutMs),
    resumeAudio: () => handle.resumeAudio(),
    toggleHud: () => handle.toggleHud(),
    setNavDebug: (config) => handle.setNavDebug(config),
    setDebugDraw: (enabled, categoryMask) => handle.setDebugDraw(enabled, categoryMask),
    setPaused: (paused) => handle.setPaused(paused),
    setAutoLockOnCanvasClick: (enabled) => handle.setAutoLockOnCanvasClick(enabled),
    setGtaoEnabled: (enabled) => handle.setGtaoEnabled(enabled),
    setDynamicLights: (lights) => handle.setDynamicLights(lights),
    setProjectedDecals: (decals) => handle.setProjectedDecals(decals),
    triggerDualRumble: (strong, weak, durationMs = 150) =>
      handle.gamepadPoller.triggerDualRumble(weak, strong, durationMs),
    setDualSenseTriggers: (cfg) => {
      if ('mode' in cfg) {
        return handle.webHidDualSense.setAdaptiveTriggers(cfg, cfg);
      }
      const off: AdaptiveTriggerEffect = { mode: 'off' };
      return handle.webHidDualSense.setAdaptiveTriggers(
        cfg.left ?? off,
        cfg.right ?? off,
      );
    },
    dispose: () => handle.dispose(),
  };
}
