import { SabSpscAudioTransport } from '@3engine/audio-host';
import { SabAtomicInputTransport } from '@3engine/platform-input';
import { EngineRuntimeCore } from './runtime-core';
import type { WorkerIncomingMessage, WorkerOutgoingMessage } from './types';

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<WorkerIncomingMessage>) => void) | null;
  postMessage(message: WorkerOutgoingMessage): void;
}

const workerSelf = globalThis as unknown as WorkerScopeLike;
let core: EngineRuntimeCore | null = null;

workerSelf.onmessage = async (event: MessageEvent<WorkerIncomingMessage>): Promise<void> => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'INIT': {
        if (core) {
          await core.dispose();
          core = null;
        }
        const inputTransport = new SabAtomicInputTransport(msg.inputSab);
        const audioTransport = new SabSpscAudioTransport(msg.audioRingSab ?? undefined);

        core = new EngineRuntimeCore({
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
          onRuntimeError: (err) => {
            const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
            workerSelf.postMessage({ type: 'ERROR', message });
          },
        });

        const backend = await core.init();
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

      case 'RESIZE': {
        core?.resize(msg.width, msg.height, msg.pixelRatio);
        break;
      }

      case 'PAUSE': {
        core?.setPaused(msg.paused);
        break;
      }

      case 'VISIBILITY': {
        core?.setVisibilityHidden(msg.hidden);
        break;
      }

      case 'SET_BUS_GAIN': {
        core?.setBusGain(msg.busId, msg.linearGain);
        break;
      }

      case 'REQUEST_METRICS': {
        if (core) {
          workerSelf.postMessage({
            type: 'METRICS',
            requestId: msg.requestId,
            metrics: core.getMetricsSnapshot(),
          });
        }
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
    workerSelf.postMessage({ type: 'ERROR', message });
  }
};
