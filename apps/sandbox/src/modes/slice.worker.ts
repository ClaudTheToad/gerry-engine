import { createSliceGameHost } from './slice-host';
import { runSandboxModeWorker } from './sandbox-worker-host';

declare const postMessage: (msg: unknown) => void;

runSandboxModeWorker(({ simWasmBaseUrl }) =>
  createSliceGameHost({
    wasmBaseUrl: simWasmBaseUrl,
    listenBroadcast: true,
    onUiEvent: (kind, payload) => {
      postMessage({ type: 'UI_EVENT', kind, payload });
    },
  }),
);
