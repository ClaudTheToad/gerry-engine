import { createGame, type GameHandle } from '@gerry-engine/gameplay';
import type { ParsedEngineUrlFlags } from '@gerry-engine/runtime/flags';
import { createStaticBootCurtainController } from './boot-curtain';
import { SECTOR2D_MANIFEST } from './sector2d.manifest';
import type { Sector2dUiController } from './sector2d-ui';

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
  const basePath = import.meta.env.BASE_URL ?? './';
  return `${basePath.replace(/\/?$/, '/')}assets`;
}

export async function startSector2dShowcase(
  opts: StartSector2dShowcaseOptions,
): Promise<GameHandle> {
  const params = new URLSearchParams(window.location.search);
  const probeParam = params.get('probe');
  const bundleParam = params.get('bundle');
  const inspectorParam = params.get('inspector');
  const probeEnabled = probeParam === '1' || probeParam === 'true';
  const bundleMode = bundleParam !== '0' && bundleParam !== 'false';
  const inspectorEnabled =
    inspectorParam !== '0' && inspectorParam !== 'false';
  const assetsBaseUrl = resolveAssetsBaseUrl(opts.wasmBaseUrl);

  let uiController: Sector2dUiController | null = null;
  const bootCurtain = createStaticBootCurtainController(opts.canvas.ownerDocument);
  const bootStartMs = performance.now();

  let handle: GameHandle;
  try {
    handle = await createGame({
      canvas: opts.canvas,
      uiMount: opts.uiMount,
      wasmBaseUrl: opts.wasmBaseUrl,
      dim: 2,
      probe: probeEnabled,
      inspector: inspectorEnabled,
      quality: opts.flags.quality,
      aiQuality: opts.flags.aiQuality,
      seed: opts.flags.seed ?? undefined,
      tour: false,
      polish: {
        enabled: opts.flags.polish,
        governorMode: opts.flags.governor,
      },
      lockCull: opts.flags.lockCull,
      loadingScreen: bootCurtain.hasStaticCurtain ? false : { title: 'Sector 2D' },
      onBootProgress: (progress) => bootCurtain.update(progress),
      manifest: SECTOR2D_MANIFEST,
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
  } catch (err) {
    bootCurtain.hide();
    throw err;
  }
  bootCurtain.hide();

  const assetLoadMs = Math.round(performance.now() - bootStartMs);
  (
    window as unknown as {
      __GERRY_SHOWCASE_BOOT__?: {
        readonly bundleMode: boolean;
        readonly assetLoadMs: number;
        readonly assetRequests: number;
        readonly inspectorEnabled: boolean;
      };
    }
  ).__GERRY_SHOWCASE_BOOT__ = {
    bundleMode,
    assetLoadMs,
    assetRequests: bundleMode ? 1 : 2,
    inspectorEnabled,
  };

  const { attachSector2dUi } = await import('./sector2d-ui');
  uiController = attachSector2dUi(opts.uiMount, handle, bundleMode, inspectorEnabled);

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
