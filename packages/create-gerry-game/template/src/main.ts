import './styles.css';
import { createGame } from '@gerry-engine/gameplay';
import game from './game';

declare global {
  interface Window {
    __ENGINE_READY__?: boolean;
  }
}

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

await new Promise<void>((resolve) => {
  requestAnimationFrame(() => resolve());
});
window.__ENGINE_READY__ = true;
