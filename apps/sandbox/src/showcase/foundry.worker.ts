import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { SabAtomicInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '@gerry-engine/runtime';
import { createFoundryHost } from './foundry-host';

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<WorkerIncomingMessage>) => void) | null;
  postMessage(message: WorkerOutgoingMessage, transfer?: Transferable[]): void;
}

function resolveAssetsBaseUrl(simWasmBaseUrl?: string): string {
  if (simWasmBaseUrl) {
    const clean = simWasmBaseUrl.replace(/\/+$/, '');
    if (clean.endsWith('/wasm')) {
      return `${clean.slice(0, -5)}/assets`;
    }
  }
  const loc = typeof globalThis.location === 'object' ? globalThis.location : null;
  if (!loc) return '/assets';
  const assetsIdx = loc.pathname.lastIndexOf('/assets/');
  if (assetsIdx >= 0) {
    return `${loc.origin}${loc.pathname.slice(0, assetsIdx)}/assets`;
  }
  const basePath =
    import.meta.env.BASE_URL && import.meta.env.BASE_URL !== './'
      ? import.meta.env.BASE_URL
      : '/';
  const cleanBase = basePath.startsWith('/') ? basePath : `/${basePath}`;
  return `${loc.origin}${cleanBase.replace(/\/?$/, '/')}assets`;
}

const workerSelf = globalThis as unknown as WorkerScopeLike;
let core: EngineRuntimeCore | null = null;
let sessionGeneration = 0;
let messageQueue: Promise<void> = Promise.resolve();

async function handleMessage(
  msg: WorkerIncomingMessage,
  enqueuedGeneration: number,
): Promise<void> {
  try {
    switch (msg.type) {
      case 'INIT': {
        if (enqueuedGeneration !== sessionGeneration) return;
        if (core) {
          await core.dispose();
          core = null;
        }

        const inputTransport = new SabAtomicInputTransport(msg.inputSab);
        const audioTransport = new SabSpscAudioTransport(msg.audioRingSab ?? undefined);
        const quality = msg.quality ?? 'competitive-120hz';
        const mobilePreset = quality === 'mobile-balanced';
        const gameHost = createFoundryHost({
          assetsBaseUrl: resolveAssetsBaseUrl(msg.simWasmBaseUrl),
          quality,
          initialTour: true,
          mobilePreset,
        });

        const nextCore = new EngineRuntimeCore({
          canvas: msg.canvas,
          width: msg.width,
          height: msg.height,
          pixelRatio: msg.pixelRatio,
          inputTransport,
          audioTransport,
          hostMode: 'worker-sab',
          simWasmBaseUrl: msg.simWasmBaseUrl,
          forceSimd128: msg.forceSimd128,
          forceWebGL: msg.forceWebGL,
          quality,
          enablePostProcessing: msg.enablePostProcessing,
          enableHud: msg.enableHud,
          audioSuspended: msg.audioSuspended,
          sceneUrl: msg.sceneUrl,
          sceneGcolBytes: msg.sceneGcolBytes,
          useConfiguredInit: msg.useConfiguredInit ?? true,
          skipDefaultStaticArchitectureMesh: msg.skipDefaultStaticArchitectureMesh ?? true,
          collisionDebug: msg.collisionDebug,
          navDebug: msg.navDebug,
          gameHost,
          onUiStateSnapshot: (slots) => {
            workerSelf.postMessage({ type: 'UI_STATE', slots }, [slots.buffer]);
          },
          onRuntimeError: (err) => {
            const message =
              err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
            workerSelf.postMessage({ type: 'ERROR', message });
          },
        });

        const backend = await nextCore.init();
        if (enqueuedGeneration !== sessionGeneration) {
          await nextCore.dispose();
          return;
        }

        core = nextCore;
        core.startLoop();

        workerSelf.postMessage({
          type: 'READY',
          backend,
          simdTier: core.simdTier,
          hostMode: 'worker-sab',
          metrics: core.getMetricsSnapshot(),
        });
        break;
      }

      case 'AUDIO_SUSPENDED':
        core?.setAudioSuspended(msg.suspended);
        break;
      case 'RESIZE':
        core?.resize(msg.width, msg.height, msg.pixelRatio);
        break;
      case 'PAUSE':
        core?.setPaused(msg.paused);
        break;
      case 'VISIBILITY':
        core?.setVisibilityHidden(msg.hidden);
        break;
      case 'SET_BUS_GAIN':
        core?.setBusGain(msg.busId, msg.linearGain);
        break;
      case 'SET_COLLISION_DEBUG':
        core?.setCollisionDebug(msg.enabled);
        break;
      case 'SET_NAV_DEBUG':
        core?.setNavDebug(msg.enabled);
        break;
      case 'TOGGLE_HUD':
        if (core) {
          if (msg.enabled === undefined) core.toggleHud();
          else core.setHudEnabled(msg.enabled);
        }
        break;
      case 'NAV_COMMAND': {
        if (core) {
          const nav = core.getNavApi();
          const a = msg.args;
          if (msg.op === 'configure') nav.configure(a[0] ?? 0, a[1] ?? 0, a[2] ?? 1, a[3] ?? 64, a[4] ?? 64);
          else if (msg.op === 'setGoal') nav.setGoal(a[1] ?? 0, a[2] ?? 0, a[0] ?? 0, a[3] ?? 0);
          else if (msg.op === 'addGoal') nav.addGoal(a[0] ?? 0, a[1] ?? 0, a[2] ?? 0);
          else if (msg.op === 'releaseGoal') nav.releaseGoal(a[0] ?? 0);
          else if (msg.op === 'stampCircle') nav.stampCircle(a[1] ?? 0, a[2] ?? 0, a[3] ?? 1, a[4] ?? 255, a[0] ?? 1);
          else if (msg.op === 'unstamp') nav.unstamp(a[0] ?? 0);
          else if (msg.op === 'setAvoidance') nav.setAvoidance((a[2] ?? 0) !== 0, a[0] ?? 38, a[1] ?? 4096);
        }
        break;
      }
      case 'REQUEST_METRICS':
        if (core) {
          workerSelf.postMessage({
            type: 'METRICS',
            requestId: msg.requestId,
            metrics: core.getMetricsSnapshot(),
          });
        } else {
          workerSelf.postMessage({
            type: 'ERROR',
            requestId: msg.requestId,
            message: 'Foundry worker runtime core is not initialized or already disposed',
          });
        }
        break;
      case 'PROBE_ASSET_STREAMING': {
        if (enqueuedGeneration !== sessionGeneration) return;
        if (!core) {
          workerSelf.postMessage({
            type: 'ERROR',
            requestId: msg.requestId,
            message: 'Foundry worker runtime core is not initialized or already disposed',
          });
          break;
        }
        const result = await core.probeAssetStreaming(msg.request);
        if (enqueuedGeneration !== sessionGeneration) return;
        workerSelf.postMessage({
          type: 'ASSET_STREAMING_PROBE',
          requestId: msg.requestId,
          result,
        });
        break;
      }
      case 'DISPOSE':
        if (core) {
          await core.dispose();
          core = null;
        }
        workerSelf.postMessage({ type: 'DISPOSED' });
        break;
    }
  } catch (err) {
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    const requestId =
      msg.type === 'REQUEST_METRICS' || msg.type === 'PROBE_ASSET_STREAMING'
        ? msg.requestId
        : undefined;
    workerSelf.postMessage(
      requestId !== undefined ? { type: 'ERROR', requestId, message } : { type: 'ERROR', message },
    );
  }
}

workerSelf.onmessage = (event: MessageEvent<WorkerIncomingMessage>): void => {
  const msg = event.data;
  if (msg.type === 'INIT' || msg.type === 'DISPOSE') {
    sessionGeneration += 1;
  }
  const gen = sessionGeneration;
  messageQueue = messageQueue.then(() => handleMessage(msg, gen));
};
