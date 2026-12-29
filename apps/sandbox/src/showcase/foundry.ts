import { createGame, type GameHandle } from '@gerry-engine/gameplay';
import type { ParsedEngineUrlFlags } from '@gerry-engine/runtime';
import type { FoundryUiController } from './foundry-ui';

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
): Promise<GameHandle> {
  const params = new URLSearchParams(window.location.search);
  const tourParam = params.get('tour');
  const probeParam = params.get('probe');
  const bundleParam = params.get('bundle');
  const initialTour =
    tourParam !== null
      ? tourParam !== '0' && tourParam !== 'false'
      : opts.flags.mode !== 'slice';
  const probeEnabled = probeParam === '1' || probeParam === 'true';
  const bundleMode = bundleParam === '1' || bundleParam === 'true';
  const mobilePreset = opts.flags.quality === 'mobile-balanced';
  const assetsBaseUrl = resolveAssetsBaseUrl(opts.wasmBaseUrl);

  let uiController: FoundryUiController | null = null;

  const handle = await createGame({
    canvas: opts.canvas,
    uiMount: opts.uiMount,
    wasmBaseUrl: opts.wasmBaseUrl,
    probe: probeEnabled,
    inspector: opts.flags.inspector,
    quality: opts.flags.quality,
    aiQuality: opts.flags.aiQuality,
    seed: opts.flags.seed ?? undefined,
    tour: initialTour,
    sceneUrl: `${assetsBaseUrl}/${bundleMode ? 'foundry-breach.gscnb' : 'foundry-breach.gscene.json'}`,
    skipDefaultStaticArchitectureMesh: true,
    autoLockOnCanvasClick: !initialTour,
    game: () => import('./foundry.game'),
    worker: () =>
      new Worker(new URL('./foundry.worker.ts', import.meta.url), {
        type: 'module',
      }),
    onUiState: (slots) => {
      uiController?.syncFromUiState(slots);
    },
    onRuntimeError: opts.onRuntimeError,
  });

  uiController = (await import('./foundry-ui')).attachFoundryShowcaseUi({
    uiMount: opts.uiMount,
    handle,
    flags: opts.flags,
    initialTour,
    mobilePreset,
    bundleMode,
    inspectorMode: opts.flags.inspector,
  });
  uiController.syncFromUiState(handle.readUiState());

  const origDispose = handle.dispose.bind(handle);
  return {
    ...handle,
    async dispose(): Promise<void> {
      uiController?.dispose();
      uiController = null;
      await origDispose();
    },
  };
}
