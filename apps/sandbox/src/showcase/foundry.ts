import { InputAction } from '@gerry-engine/abi';
import {
  type EngineBootstrapHandle,
  type ParsedEngineUrlFlags,
  bootstrapEngine,
} from '@gerry-engine/runtime';
import { createFoundryHost } from './foundry-host';
import { attachFoundryShowcaseUi, type FoundryUiController } from './foundry-ui';

export interface StartFoundryShowcaseOptions {
  readonly canvas: HTMLCanvasElement;
  readonly uiMount: HTMLElement;
  readonly flags: ParsedEngineUrlFlags;
  readonly wasmBaseUrl: string;
  readonly onRuntimeError: (err: Error) => void;
}

function resolveAssetsBaseUrl(wasmBaseUrl: string): string {
  const normalized = wasmBaseUrl.replace(/\/+$/, '');
  if (normalized.endsWith('/wasm')) {
    return `${normalized.slice(0, -5)}/assets`;
  }
  const basePath = import.meta.env.BASE_URL ?? './';
  return `${basePath.replace(/\/?$/, '/')}assets`;
}

export async function startFoundryShowcase(
  opts: StartFoundryShowcaseOptions,
): Promise<EngineBootstrapHandle> {
  const params = new URLSearchParams(window.location.search);
  const tourParam = params.get('tour');
  const initialTour = tourParam !== '0' && tourParam !== 'false';
  const mobilePreset = opts.flags.quality === 'mobile-balanced';
  const assetsBaseUrl = resolveAssetsBaseUrl(opts.wasmBaseUrl);

  let uiController: FoundryUiController | null = null;
  let handleRef: EngineBootstrapHandle | null = null;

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
    sceneUrl: `${assetsBaseUrl}/foundry-breach.gcol`,
    skipDefaultStaticArchitectureMesh: true,
    useConfiguredInit: true,
    autoLockOnCanvasClick: !initialTour,
    collisionDebug: opts.flags.debug === 'collision',
    navDebug: opts.flags.navdebug || opts.flags.nav,
    workerFactory: () =>
      new Worker(new URL('./foundry.worker.ts', import.meta.url), {
        type: 'module',
      }),
    gameHost: createFoundryHost({
      assetsBaseUrl,
      quality: opts.flags.quality,
      initialTour,
      mobilePreset,
      seed: opts.flags.seed ?? undefined,
    }),
    onUiState: (slots) => {
      uiController?.syncFromUiState(slots);
    },
    onRuntimeError: opts.onRuntimeError,
  });

  handleRef = handle;
  uiController = attachFoundryShowcaseUi({
    uiMount: opts.uiMount,
    handle,
    flags: opts.flags,
    initialTour,
    mobilePreset,
  });
  uiController.syncFromUiState(handle.game.readUiState());

  // If `?tour=0` was requested while running in Mode A worker (which defaults to tour=true), pulse Ability1 once
  if (!initialTour && handle.hostMode === 'worker-sab') {
    const tUs = Math.round(performance.now() * 1000);
    handle.inputTransport.pressAction(InputAction.Ability1, tUs);
    window.setTimeout(() => {
      handle.inputTransport.releaseAction(InputAction.Ability1, Math.round(performance.now() * 1000));
    }, 50);
  }

  const origDispose = handle.dispose.bind(handle);
  return {
    ...handle,
    async dispose(): Promise<void> {
      uiController?.dispose();
      uiController = null;
      await origDispose();
      if (handleRef === handle) handleRef = null;
    },
  };
}
