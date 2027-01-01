import './styles.css';
import type { GameHandle } from '@gerry-engine/gameplay';
import type { LookPresetName } from '@gerry-engine/runtime/look';

declare global {
  interface Window {
    __ENGINE__?: GameHandle;
    __ENGINE_READY__?: boolean;
  }
}

const canvas = document.getElementById('engine-canvas') as HTMLCanvasElement | null;
if (!canvas) throw new Error('Missing #engine-canvas');

const [{ createGame }, { LOOK_DEV_PRESETS, LOOK_PRESET_NAMES }] = await Promise.all([
  import('@gerry-engine/gameplay'),
  import('@gerry-engine/runtime/look'),
]);
const game = await createGame({
  canvas,
  uiMount: document.getElementById('ui-layer') ?? undefined,
  dim: 3,
  game: () => import('./game'),
  worker: () => new Worker(new URL('./game.worker.ts', import.meta.url), { type: 'module' }),
});
window.__ENGINE__ = game;

const presetWrap = document.getElementById('preset-buttons');
const exposureInput = document.getElementById('exposure-slider') as HTMLInputElement | null;
const fogInput = document.getElementById('fog-slider') as HTMLInputElement | null;
const buttons = new Map<LookPresetName, HTMLButtonElement>();

const syncActive = (active: LookPresetName): void => {
  for (const [name, btn] of buttons) {
    btn.setAttribute('data-active', name === active ? 'true' : 'false');
  }
  const cfg = LOOK_DEV_PRESETS[active];
  if (exposureInput) exposureInput.value = String(cfg.post.exposure);
  if (fogInput) fogInput.value = String(cfg.fog.density);
};

for (const preset of LOOK_PRESET_NAMES) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ld-btn';
  btn.textContent = preset;
  btn.addEventListener('click', () => {
    game.applyLookPreset(preset);
    void game.call('preset', preset).catch(() => {});
    syncActive(preset);
  });
  buttons.set(preset, btn);
  presetWrap?.appendChild(btn);
}
syncActive('golden-hour');

exposureInput?.addEventListener('input', () => {
  const exposure = Number(exposureInput.value);
  game.setLook({ post: { exposure } });
  void game.call('look', { post: { exposure } }).catch(() => {});
});

fogInput?.addEventListener('input', () => {
  const density = Number(fogInput.value);
  game.setLook({ fog: { density } });
  void game.call('look', { fog: { density } }).catch(() => {});
});

window.addEventListener('pagehide', () => void game.dispose().catch(() => {}), { once: true });
await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
window.__ENGINE_READY__ = true;
