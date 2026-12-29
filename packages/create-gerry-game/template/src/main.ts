import './styles.css';
import type { GameHandle } from '@gerry-engine/gameplay';

declare global {
  interface Window {
    __ENGINE__?: GameHandle;
    __ENGINE_READY__?: boolean;
  }
}

const canvas = document.getElementById('engine-canvas') as HTMLCanvasElement | null;
if (!canvas) {
  throw new Error('Missing #engine-canvas element.');
}

const uiMount = document.getElementById('ui-layer') ?? undefined;
const { createGame } = await import('@gerry-engine/gameplay');

const game = await createGame({
  canvas,
  uiMount,
  dim: {{SIM_DIM}},
  game: () => import('./game'),
  worker: () => new Worker(new URL('./game.worker.ts', import.meta.url), { type: 'module' }),
});
window.__ENGINE__ = game;
window.addEventListener('pagehide', () => void game.dispose().catch(() => {}), { once: true });

await new Promise<void>((resolve) => {
  requestAnimationFrame(() => resolve());
});
window.__ENGINE_READY__ = true;
