import { attachEngineWorkerSession } from '@gerry-engine/runtime';
import { createGameplayHost } from './host';
import { mergePolishConfigs } from './manifest';
import type { GameDefinition, GameManifest, LazyGameLoader } from './types';

async function resolveWorkerGame<M extends GameManifest>(
  gameOrLoader: GameDefinition<M> | LazyGameLoader<M>,
): Promise<GameDefinition<M>> {
  if (typeof gameOrLoader !== 'function') {
    return gameOrLoader;
  }
  const loaded = await gameOrLoader();
  return 'default' in loaded ? loaded.default : loaded;
}

/**
 * Installs the Mode A Dedicated Engine Worker message loop and hosts `game.setup` + per-frame
 * behaviors directly on the sim worker thread with zero-copy Wasm linear memory access.
 */
export function hostGameWorker<M extends GameManifest>(
  game: GameDefinition<M> | LazyGameLoader<M>,
): void {
  let resolvedGame: GameDefinition<M> | null = null;
  attachEngineWorkerSession({
    workerLabel: 'Gameplay worker',
    createGameHost: async (ctx) => {
      resolvedGame = await resolveWorkerGame(game);
      return createGameplayHost(resolvedGame, {
        onUiEvent: (kind, payload) => {
          ctx.postMessage({
            type: 'UI_EVENT',
            kind,
            payload: payload ?? {
              a: 0,
              b: 0,
              x: 0,
              y: 0,
              z: 0,
              magnitude: 0,
            },
          });
        },
        onAnimMarker: (marker) => {
          ctx.postMessage({
            type: 'ANIM_MARKER',
            marker: {
              entity: marker.entity,
              clip: marker.aux16 & 0xff,
              marker: marker.markerOrClip,
              aux16: marker.aux16,
              flags: marker.flags,
              x: marker.x,
              y: marker.y,
              z: marker.z,
              magnitude: marker.magnitude,
              tick: marker.tick,
            },
          });
        },
      });
    },
    onInitMessage: (msg) => {
      const resolvedPolish = resolvedGame
        ? mergePolishConfigs(resolvedGame.manifest, msg.polish, msg.lockCull)
        : msg.polish;
      return {
        useConfiguredInit: msg.useConfiguredInit ?? true,
        ...(resolvedPolish !== undefined ? { polish: resolvedPolish } : {}),
        ...(msg.lockCull !== undefined ? { lockCull: msg.lockCull } : {}),
      };
    },
  });
}
