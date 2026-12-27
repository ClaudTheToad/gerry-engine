import './styles.css';
import { createGame } from '@gerry-engine/gameplay';
import game from './game';

const canvas = document.getElementById('engine-canvas') as HTMLCanvasElement | null;
if (!canvas) {
  throw new Error('Missing #engine-canvas element.');
}

const uiMount = document.getElementById('ui-layer') ?? undefined;

await createGame({
  canvas,
  uiMount,
  game,
  worker: () => new Worker(new URL('./game.worker.ts', import.meta.url), { type: 'module' }),
});
