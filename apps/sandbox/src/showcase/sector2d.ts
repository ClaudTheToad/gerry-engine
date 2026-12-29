import { createGame, type GameHandle } from '@gerry-engine/gameplay';
import type { ParsedEngineUrlFlags } from '@gerry-engine/runtime';
import { attachSector2dUi, type Sector2dUiController } from './sector2d-ui';

export interface StartSector2dShowcaseOptions {
  readonly canvas: HTMLCanvasElement;
  readonly uiMount: HTMLElement;
  readonly flags: ParsedEngineUrlFlags;
  readonly wasmBaseUrl: string;
  readonly onRuntimeError: (err: Error) => void;
}

function resolveAssetsBaseUrl(wasmBaseUrl: string): string {
  const clean = wasmBaseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/wasm')) {
    return `${clean.slice(0, -5)}/assets`;
  }
  return './assets';
}

export async function startSector2dShowcase(
  opts: StartSector2dShowcaseOptions,
): Promise<GameHandle> {
  const params = new URLSearchParams(window.location.search);
  const probeParam = params.get('probe');
  const bundleParam = params.get('bundle');
  const probeEnabled = probeParam === '1' || probeParam === 'true';
  const bundleMode = bundleParam === '1' || bundleParam === 'true';
  const assetsBaseUrl = resolveAssetsBaseUrl(opts.wasmBaseUrl);

  let uiController: Sector2dUiController | null = null;

  const handle = await createGame({
    canvas: opts.canvas,
    uiMount: opts.uiMount,
    wasmBaseUrl: opts.wasmBaseUrl,
    dim: 2,
    probe: probeEnabled,
    inspector: opts.flags.inspector,
    quality: opts.flags.quality,
    aiQuality: opts.flags.aiQuality,
    seed: opts.flags.seed ?? undefined,
    tour: false,
    sceneUrl: `${assetsBaseUrl}/${bundleMode ? 'sector-2d.gscnb' : 'sector-2d.gscene.json'}`,
    skipDefaultStaticArchitectureMesh: true,
    autoLockOnCanvasClick: false,
    game: () => import('./sector2d.game'),
    worker: () =>
      new Worker(new URL('./sector2d.worker.ts', import.meta.url), {
        type: 'module',
      }),
    onUiState: () => {
      uiController?.update();
    },
    onRuntimeError: opts.onRuntimeError,
  });

  uiController = attachSector2dUi(opts.uiMount, handle, bundleMode, opts.flags.inspector);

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
