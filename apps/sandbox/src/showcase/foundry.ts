import { createGame, type GameHandle } from '@gerry-engine/gameplay';
import type { ParsedEngineUrlFlags } from '@gerry-engine/runtime/flags';
import { createStaticBootCurtainController } from './boot-curtain';
import { FOUNDRY_MANIFEST } from './foundry.manifest';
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
  const inspectorParam = params.get('inspector');
  const initialTour =
    tourParam !== null
      ? tourParam !== '0' && tourParam !== 'false'
      : opts.flags.mode !== 'slice';
  const probeEnabled = probeParam === '1' || probeParam === 'true';
  // Default to single-fetch .gscnb bundle in Foundry 3D (loose Foundry duplicates removed)
  const bundleMode = bundleParam !== '0' && bundleParam !== 'false';
  const inspectorEnabled =
    inspectorParam !== '0' && inspectorParam !== 'false';
  const mobilePreset = opts.flags.quality === 'mobile-balanced';
  const assetsBaseUrl = resolveAssetsBaseUrl(opts.wasmBaseUrl);

  let uiController: FoundryUiController | null = null;
  let gameHandle: GameHandle | null = null;
  let lastAutoLockFps = !initialTour;
  const bootCurtain = createStaticBootCurtainController(opts.canvas.ownerDocument);
  const bootStartMs = performance.now();

  let handle: GameHandle;
  try {
    handle = await createGame({
      canvas: opts.canvas,
      uiMount: opts.uiMount,
      wasmBaseUrl: opts.wasmBaseUrl,
      probe: probeEnabled,
      inspector: inspectorEnabled,
      quality: opts.flags.quality,
      aiQuality: opts.flags.aiQuality,
      seed: opts.flags.seed ?? undefined,
      tour: initialTour,
      polish: {
        enabled: opts.flags.polish,
        governorMode: opts.flags.governor,
      },
      lockCull: opts.flags.lockCull,
      loadingScreen: bootCurtain.hasStaticCurtain ? false : { title: 'The Foundry Breach' },
      onBootProgress: (progress) => bootCurtain.update(progress),
      manifest: FOUNDRY_MANIFEST,
      sceneUrl: `${assetsBaseUrl}/${bundleMode ? 'foundry-breach.gscnb' : 'foundry-breach.gscene.json'}`,
      skipDefaultStaticArchitectureMesh: true,
      autoLockOnCanvasClick: !initialTour,
      game: () => import('./foundry.game'),
      worker: () =>
        new Worker(new URL('./foundry.worker.ts', import.meta.url), {
          type: 'module',
        }),
      onUiState: (slots) => {
        const isFreeFps = (slots[1] ?? 0) >= 0.5;
        if (isFreeFps !== lastAutoLockFps) {
          lastAutoLockFps = isFreeFps;
          gameHandle?.setAutoLockOnCanvasClick(isFreeFps);
        }
        uiController?.syncFromUiState(slots);
      },
      onRuntimeError: opts.onRuntimeError,
    });
  } catch (err) {
    bootCurtain.hide();
    throw err;
  }
  bootCurtain.hide();
  gameHandle = handle;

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
    assetRequests: bundleMode ? 1 : 0,
    inspectorEnabled,
  };

  handle.setAutoLockOnCanvasClick(!initialTour);

  uiController = (await import('./foundry-ui')).attachFoundryShowcaseUi({
    uiMount: opts.uiMount,
    handle,
    flags: opts.flags,
    initialTour,
    mobilePreset,
    bundleMode,
    inspectorMode: inspectorEnabled,
  });
  const initSlots = handle.readUiState();
  lastAutoLockFps = (initSlots[1] ?? 0) >= 0.5;
  handle.setAutoLockOnCanvasClick(lastAutoLockFps);
  uiController.syncFromUiState(initSlots);

  const origDispose = handle.dispose.bind(handle);
  return {
    ...handle,
    async dispose(): Promise<void> {
      uiController?.dispose();
      uiController = null;
      gameHandle = null;
      await origDispose();
    },
  };
}
