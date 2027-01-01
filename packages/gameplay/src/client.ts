import type { AdaptiveTriggerEffect } from '@gerry-engine/platform-input';
import {
  type BootstrapEngineOptions,
  bootstrapEngine,
  parseEngineUrlFlags,
} from '@gerry-engine/runtime/bootstrap';
import { createDiagnosticState, emitDiagnostic } from './diagnostics';
import { mergePolishConfigs, resolveManifestTables } from './manifest';
import type {
  ActionSpec,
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
): Promise<GameHandle<M>> {
  const urlSearch =
    typeof window !== 'undefined' && window.location ? window.location.search : '';
  const urlFlags = parseEngineUrlFlags(urlSearch);
  const urlParams = new URLSearchParams(urlSearch);
  const tourParam = urlParams.get('tour');
  const resolvedTour = opts.tour ?? (tourParam !== '0' && tourParam !== 'false');
  const diagState = createDiagnosticState(opts.strict, opts.onDiagnostic);

  const uiMount =
    opts.uiMount ??
    (opts.canvas.ownerDocument?.body ?? document.body).appendChild(
      opts.canvas.ownerDocument.createElement('div'),
    );

  const syncGameDef = typeof opts.game === 'function' ? null : opts.game;
  const initManifest: M | undefined = opts.manifest ?? syncGameDef?.manifest;
  let resolvedManifest: M | undefined = initManifest;

  const forceModeB = opts.worker === undefined || urlFlags.forceModeB;
  const resolvedDim =
    opts.dim ??
    initManifest?.world?.dim ??
    (initManifest?.world?.preset2d ? 2 : 3);
  const resolvedQuality = opts.quality ?? urlFlags.quality;
  const manifestQuality = initManifest?.world?.quality;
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
  const resolvedSeed = opts.seed ?? urlFlags.seed ?? initManifest?.world?.seed;
  const mergedPolish = mergePolishConfigs(initManifest, opts.polish, opts.lockCull);
  const resolvedLockCull =
    opts.lockCull ?? opts.polish?.lockCull ?? initManifest?.polish?.lockCull;

  let receivedWorkerMeta:
    | Parameters<NonNullable<BootstrapEngineOptions['onManifestMeta']>>[0]
    | undefined;

  const handle = await bootstrapEngine({
    canvas: opts.canvas,
    uiMount,
    wasmBaseUrl: opts.wasmBaseUrl,
    dim: resolvedDim,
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
    ...(mergedPolish !== undefined ? { polish: mergedPolish } : {}),
    ...(resolvedLockCull !== undefined ? { lockCull: resolvedLockCull } : {}),
    ...(opts.loadingScreen !== undefined ? { loadingScreen: opts.loadingScreen } : {}),
    ...(opts.onBootProgress !== undefined ? { onBootProgress: opts.onBootProgress } : {}),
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
        strict: opts.strict,
        onDiagnostic: opts.onDiagnostic,
      });
    },
    onManifestMeta: (meta) => {
      receivedWorkerMeta = meta;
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

  const effectiveMeta = handle.manifestMeta ?? receivedWorkerMeta;
  const explicitActions = opts.manifest?.actions ?? syncGameDef?.manifest?.actions;

  // Strict precedence: opts.manifest / sync manifest actions first, else worker READY.manifestMeta.actions
  if (explicitActions !== undefined) {
    resolveManifestTables(
      resolvedManifest ?? ({ actions: explicitActions } as GameManifest),
      handle.keybinds,
    );
  } else if (effectiveMeta?.actions !== undefined) {
    resolveManifestTables(
      { actions: effectiveMeta.actions as Readonly<Record<string, ActionSpec>> },
      handle.keybinds,
    );
  } else if (resolvedManifest) {
    resolveManifestTables(resolvedManifest, handle.keybinds);
  }

  if (
    handle.hostMode === 'worker-sab' &&
    explicitActions === undefined &&
    effectiveMeta?.actions === undefined
  ) {
    emitDiagnostic(
      diagState,
      {
        code: 'GE_E001',
        severity: 'warn',
        phase: 'boot',
        message: 'manifest.actions is missing in Mode A worker boot.',
        fix: 'Pass opts.manifest (from *.manifest.ts) or call hostGameWorker() so READY.manifestMeta.actions is sent.',
      },
      'GE_E001',
    );
  }

  if (effectiveMeta?.world) {
    const mw = effectiveMeta.world;
    const initSeed = resolvedSeed ?? 1;
    const dimDiff = mw.dim !== undefined && mw.dim !== resolvedDim;
    const seedDiff =
      mw.seed !== undefined &&
      opts.seed === undefined &&
      urlFlags.seed === undefined &&
      mw.seed !== initSeed;
    const qualityDiff =
      mw.quality !== undefined &&
      mw.quality !== 'auto' &&
      opts.aiQuality === undefined &&
      urlFlags.aiQuality === 'auto' &&
      mw.quality !== resolvedAiQuality;
    if ((!initManifest && syncGameDef === null && (dimDiff || seedDiff || qualityDiff)) ||
      (opts.manifest &&
        ((mw.dim !== undefined && opts.manifest.world?.dim !== undefined && mw.dim !== opts.manifest.world.dim) ||
          (mw.seed !== undefined && opts.manifest.world?.seed !== undefined && mw.seed !== opts.manifest.world.seed) ||
          (mw.quality !== undefined && opts.manifest.world?.quality !== undefined && mw.quality !== opts.manifest.world.quality)))) {
      emitDiagnostic(
        diagState,
        {
          code: 'GE_E002',
          severity: 'warn',
          phase: 'boot',
          message: 'opts.manifest world settings diverged from lazy worker manifest.',
          fix: 'Pass the shared manifest (world.seed, world.quality, world.dim) via opts.manifest so Mode A INIT uses identical values.',
          context: { workerWorld: mw, initDim: resolvedDim, initSeed, initAiQuality: resolvedAiQuality },
        },
        'GE_E002',
      );
    }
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
    send: (name, ...args) => {
      handle.sendGameCommand(name, args[0]);
    },
    call: (name, ...args) => {
      const callOpts = args[1] as { readonly timeoutMs?: number } | undefined;
      return handle.callGameRpc(name, args[0], callOpts?.timeoutMs) as Promise<any>;
    },
    readUiState: (out) => handle.game.readUiState(out),
    getMetrics: () => handle.probe.metrics,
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
    setLockCull: (locked) => handle.setLockCull(locked),
    getLockCull: () => handle.getLockCull(),
    setGtaoEnabled: (enabled) => handle.setGtaoEnabled(enabled),
    setLook: (patch) => handle.setLook(patch),
    applyLookPreset: (preset) => handle.applyLookPreset(preset),
    getLook: () => handle.getLook(),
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
