import { createHordeGameHost } from './horde-host';
import { runSandboxModeWorker } from './sandbox-worker-host';

declare const postMessage: (msg: unknown) => void;

runSandboxModeWorker(({ simWasmBaseUrl }) =>
  createHordeGameHost({
    wasmBaseUrl: simWasmBaseUrl,
    onUiEvent: (kind, payload) => {
      postMessage({ type: 'UI_EVENT', kind, payload });
    },
  }),
);
