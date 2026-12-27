import { createGameplayHost } from '@gerry-engine/gameplay/unstable';
import quickstartGame from './quickstart-game';
import { wrapSandboxGameHost } from './sandbox-tap';
import { runSandboxModeWorker } from './sandbox-worker-host';

declare const postMessage: (msg: unknown) => void;

runSandboxModeWorker(() =>
  wrapSandboxGameHost(
    createGameplayHost(quickstartGame, {
      onUiEvent: (kind, payload) => {
        postMessage({ type: 'UI_EVENT', kind, payload });
      },
    }),
  ),
);
