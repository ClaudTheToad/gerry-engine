import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { SabAtomicInputTransport } from '@gerry-engine/platform-input';
import { EngineRuntimeCore } from './runtime-core';
import type {
  EngineGameHost,
  WorkerIncomingMessage,
  WorkerOutgoingMessage,
} from './types';

export interface WorkerSessionHooks {
  readonly createGameHost?: () => EngineGameHost | Promise<EngineGameHost>;
}

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<WorkerIncomingMessage>) => void) | null;
  postMessage(message: WorkerOutgoingMessage, transfer?: Transferable[]): void;
}

function dispatchNavCommand(
  activeCore: EngineRuntimeCore,
  op: Extract<WorkerIncomingMessage, { type: 'NAV_COMMAND' }>['op'],
  args: readonly number[],
): void {
  const nav = activeCore.getNavApi();
  switch (op) {
    case 'configure':
      nav.configure(args[0] ?? 0, args[1] ?? 0, args[2] ?? 1, args[3] ?? 64, args[4] ?? 64);
      break;
    case 'setGoal':
      if (args.length <= 2) {
        nav.setGoal(args[0] ?? 0, args[1] ?? 0);
      } else {
        nav.setGoal(args[1] ?? 0, args[2] ?? 0, args[0] ?? 0, args[3] ?? 0);
      }
      break;
    case 'addGoal':
      nav.addGoal(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
      break;
    case 'releaseGoal':
      nav.releaseGoal(args[0] ?? 0);
      break;
    case 'stampCircle':
      if (args.length <= 4) {
        nav.stampCircle(args[0] ?? 0, args[1] ?? 0, args[2] ?? 1, args[3] ?? 255);
      } else {
        nav.stampCircle(args[1] ?? 0, args[2] ?? 0, args[3] ?? 1, args[4] ?? 255, args[0] ?? 1);
      }
      break;
    case 'unstamp':
      nav.unstamp(args[0] ?? 0);
      break;
    case 'setAvoidance':
      if (args.length <= 1) {
        nav.setAvoidance((args[0] ?? 0) !== 0);
      } else {
        nav.setAvoidance((args[2] ?? 0) !== 0, args[0] ?? 38, args[1] ?? 4096);
      }
      break;
  }
}

export function attachEngineWorkerSession(hooks?: WorkerSessionHooks): void {
  const workerSelf = globalThis as unknown as WorkerScopeLike;
  let core: EngineRuntimeCore | null = null;
  let sessionGeneration = 0;
  let messageQueue: Promise<void> = Promise.resolve();

  async function handleWorkerMessage(
    msg: WorkerIncomingMessage,
    enqueuedGeneration: number,
  ): Promise<void> {
    try {
      switch (msg.type) {
        case 'INIT': {
          if (enqueuedGeneration !== sessionGeneration) {
            return;
          }
          if (core) {
            await core.dispose();
            core = null;
          }
          const inputTransport = new SabAtomicInputTransport(msg.inputSab);
          const audioTransport = new SabSpscAudioTransport(msg.audioRingSab ?? undefined);
          const gameHost = hooks?.createGameHost ? await hooks.createGameHost() : undefined;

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
            quality: msg.quality,
            enablePostProcessing: msg.enablePostProcessing,
            enableHud: msg.enableHud,
            audioSuspended: msg.audioSuspended,
            sceneUrl: msg.sceneUrl,
            sceneGcolBytes: msg.sceneGcolBytes,
            useConfiguredInit: msg.useConfiguredInit,
            collisionDebug: msg.collisionDebug,
            navDebug: msg.navDebug,
            skipDefaultStaticArchitectureMesh: msg.skipDefaultStaticArchitectureMesh,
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

        case 'NAV_COMMAND':
          if (core) dispatchNavCommand(core, msg.op, msg.args);
          break;

        case 'TOGGLE_HUD': {
          if (core) {
            if (msg.enabled === undefined) {
              core.toggleHud();
            } else {
              core.setHudEnabled(msg.enabled);
            }
          }
          break;
        }

        case 'REQUEST_METRICS': {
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
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
          }
          break;
        }

        case 'PROBE_ASSET_STREAMING': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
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

        case 'DISPOSE': {
          if (core) {
            await core.dispose();
            core = null;
          }
          workerSelf.postMessage({ type: 'DISPOSED' });
          break;
        }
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
    messageQueue = messageQueue.then(() => handleWorkerMessage(msg, gen));
  };
}

if (!(globalThis as { __GERRY_DEFER_WORKER_ATTACH?: boolean }).__GERRY_DEFER_WORKER_ATTACH) {
  attachEngineWorkerSession();
}
