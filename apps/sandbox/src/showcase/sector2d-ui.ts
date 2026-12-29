import { InputAction } from '@gerry-engine/abi';
import type { GameHandle } from '@gerry-engine/gameplay';
import { attachShowcaseV04Controls } from './showcase-controls';

const INPUT_SOURCE_HUD_UI = 4;

export interface Sector2dUiController {
  update(): void;
  dispose(): void;
}

function pulseAction(handle: GameHandle, actionId: number): void {
  const nowUs = Math.round(performance.now() * 1000);
  handle.inputTransport.pressAction(actionId, nowUs, INPUT_SOURCE_HUD_UI);
  window.setTimeout(() => {
    handle.inputTransport.releaseAction(
      actionId,
      Math.round(performance.now() * 1000),
      INPUT_SOURCE_HUD_UI,
    );
  }, 160);
}

export function attachSector2dUi(
  uiMount: HTMLElement,
  handle: GameHandle,
  bundleMode: boolean,
  inspectorMode = false,
): Sector2dUiController {
  const doc = uiMount.ownerDocument;
  const panel = doc.createElement('section');
  panel.id = 'ge-sector2d-hud';
  panel.className = 'ge-foundry-panel';
  panel.setAttribute('data-paused', 'false');
  panel.setAttribute('data-backend', handle.backend);
  panel.setAttribute('data-mode', handle.hostMode);

  const titleRow = doc.createElement('div');
  titleRow.className = 'ge-foundry-title-row';

  const titleEl = doc.createElement('div');
  titleEl.className = 'ge-foundry-title';
  titleEl.textContent = 'SECTOR 2D — TILED BREACH';

  const badgeEl = doc.createElement('span');
  badgeEl.className = 'ge-foundry-badge';
  badgeEl.textContent = `${handle.backend.toUpperCase()} · dim=2${bundleMode ? ' · .gscnb' : ''}`;
  titleRow.append(titleEl, badgeEl);

  const statsEl = doc.createElement('div');
  statsEl.className = 'ge-foundry-stats';

  const mkStat = (id: string, label: string, initial: string): HTMLElement => {
    const row = doc.createElement('div');
    row.className = 'ge-foundry-stat';
    const k = doc.createElement('span');
    k.textContent = label;
    const v = doc.createElement('strong');
    v.id = id;
    v.textContent = initial;
    row.append(k, v);
    statsEl.appendChild(row);
    return v;
  };

  const doorStat = mkStat('ge-sector2d-stat-door', 'Vault Gate', 'LOCKED');
  const occStat = mkStat('ge-sector2d-stat-occ', 'Core Occlusion', '88%');
  const agentStat = mkStat('ge-sector2d-stat-agents', '2D AI Agents', '12');
  const pulseStat = mkStat('ge-sector2d-stat-pulse', 'Shockwaves', '0');

  const btnRow = doc.createElement('div');
  btnRow.className = 'ge-foundry-actions';

  const breachBtn = doc.createElement('button');
  breachBtn.id = 'ge-sector2d-breach-btn';
  breachBtn.type = 'button';
  breachBtn.className = 'ge-foundry-btn ge-foundry-btn-primary';
  breachBtn.textContent = 'Open Vault Gate [E]';
  breachBtn.addEventListener('click', () => {
    void handle.resumeAudio();
    pulseAction(handle, InputAction.Interact);
  });

  const pulseBtn = doc.createElement('button');
  pulseBtn.id = 'ge-sector2d-pulse-btn';
  pulseBtn.type = 'button';
  pulseBtn.className = 'ge-foundry-btn';
  pulseBtn.textContent = 'Shockwave [Space]';
  pulseBtn.addEventListener('click', () => {
    void handle.resumeAudio();
    pulseAction(handle, InputAction.PrimaryFire);
  });

  const pauseBtn = doc.createElement('button');
  pauseBtn.id = 'ge-sector2d-pause-btn';
  pauseBtn.type = 'button';
  pauseBtn.className = 'ge-foundry-btn';
  pauseBtn.textContent = 'Pause [Esc]';
  pauseBtn.addEventListener('click', () => {
    handle.setPaused(true);
  });

  btnRow.append(breachBtn, pulseBtn, pauseBtn);
  panel.append(titleRow, statsEl, btnRow);

  const v04Controls = attachShowcaseV04Controls({
    doc,
    mode: '2d',
    handle,
    bundleMode,
    inspectorMode,
    panel,
    capAnchorBeforeEl: statsEl,
  });

  uiMount.appendChild(panel);

  const pauseScrimEl = uiMount.querySelector<HTMLElement>('.ge-pause-scrim');
  let pauseObserver: MutationObserver | null = null;
  if (pauseScrimEl) {
    const syncPausedState = (): void => {
      const open = pauseScrimEl.getAttribute('data-open') === 'true';
      panel.setAttribute('data-paused', open ? 'true' : 'false');
    };
    syncPausedState();
    pauseObserver = new MutationObserver(syncPausedState);
    pauseObserver.observe(pauseScrimEl, { attributes: true, attributeFilter: ['data-open'] });
  }

  let disposed = false;
  const update = (): void => {
    if (disposed) return;
    const ui = handle.readUiState();
    const doorProgress = ui[0] ?? 0;
    const doorOpen = (ui[1] ?? 0) >= 0.5;
    const doorPct = Math.round(doorProgress * 100);
    const occPct = Math.round((ui[2] ?? 0) * 100);
    const shockwaves = Math.round(ui[3] ?? 0);
    const agents = Math.round(ui[4] ?? 0);

    doorStat.textContent = doorOpen ? `OPEN (${doorPct}%)` : `LOCKED (${doorPct}%)`;
    occStat.textContent = `${occPct}%`;
    agentStat.textContent = String(agents);
    pulseStat.textContent = String(shockwaves);
    breachBtn.textContent = doorOpen ? 'Close Vault Gate [E]' : 'Open Vault Gate [E]';
  };

  const timer = window.setInterval(update, 100);
  update();

  return {
    update,
    dispose() {
      disposed = true;
      window.clearInterval(timer);
      v04Controls.dispose();
      pauseObserver?.disconnect();
      panel.remove();
    },
  };
}
