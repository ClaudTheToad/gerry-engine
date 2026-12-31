import { InputAction } from '@gerry-engine/abi';
import type { GameHandle } from '@gerry-engine/gameplay';
import { attachShowcaseWelcomeCard, buildSandboxModeUrl } from './foundry-ui';
import { SECTOR2D_ACTION_BITS, SECTOR2D_UI_SLOTS } from './sector2d.manifest';
import {
  attachShowcaseV04Controls,
  computeTokenCycleSteps,
  createShowcaseAudioCueController,
  observePauseScrim,
  pulseInputAction,
  sendAttackTokensRpc,
  stepCycledInputAction,
} from './showcase-controls';

const INPUT_SOURCE_HUD_UI = 4;

export interface Sector2dUiController {
  update(): void;
  dispose(): void;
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
  panel.setAttribute('aria-label', 'Sector 2D Showcase Controls');
  panel.setAttribute('data-paused', 'false');
  panel.setAttribute('data-inspector-open', 'false');
  panel.setAttribute('data-backend', handle.backend);
  panel.setAttribute('data-mode', handle.hostMode);

  const titleRow = doc.createElement('div');
  titleRow.className = 'ge-foundry-title-row';

  const titleEl = doc.createElement('h1');
  titleEl.className = 'ge-foundry-title';
  titleEl.textContent = 'SECTOR 2D — TILED BREACH';

  const badgeEl = doc.createElement('span');
  badgeEl.className = 'ge-foundry-badge';
  badgeEl.textContent = `${handle.backend.toUpperCase()} · dim=2${bundleMode ? ' · .gscnb' : ''}`;
  titleRow.append(titleEl, badgeEl);

  const audioCue = createShowcaseAudioCueController({
    uiMount,
    idPrefix: 'ge-sector2d',
    handle,
  });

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
    audioCue.unlockAudio();
    pulseInputAction(handle, InputAction.Interact, 140, INPUT_SOURCE_HUD_UI);
  });

  const pulseBtn = doc.createElement('button');
  pulseBtn.id = 'ge-sector2d-pulse-btn';
  pulseBtn.type = 'button';
  pulseBtn.className = 'ge-foundry-btn';
  pulseBtn.textContent = 'Shockwave [Space]';
  pulseBtn.addEventListener('click', () => {
    audioCue.unlockAudio();
    pulseInputAction(handle, SECTOR2D_ACTION_BITS.shockwave, 140, INPUT_SOURCE_HUD_UI);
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
  panel.append(titleRow, audioCue.rowEl, statsEl, btnRow);

  let currentTokens = 3;
  let currentMixMode = 0;

  const v04Controls = attachShowcaseV04Controls({
    doc,
    mode: '2d',
    handle,
    bundleMode,
    inspectorMode,
    panel,
    capAnchorBeforeEl: statsEl,
    actionCallbacks: {
      onDropCrane: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, SECTOR2D_ACTION_BITS.pulseRig, 100, INPUT_SOURCE_HUD_UI);
      },
      onRaycastFire: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, SECTOR2D_ACTION_BITS.raycastFire, 100, INPUT_SOURCE_HUD_UI);
      },
      onDropHazard: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, SECTOR2D_ACTION_BITS.dropHazard, 100, INPUT_SOURCE_HUD_UI);
      },
      onEjectTurret: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, SECTOR2D_ACTION_BITS.ejectTurret, 100, INPUT_SOURCE_HUD_UI);
      },
      onAttackTokensChange: (targetTokens) => {
        audioCue.unlockAudio();
        sendAttackTokensRpc(handle, targetTokens);
      },
      onCycleTokens: (targetTokens) => {
        audioCue.unlockAudio();
        if (targetTokens === undefined) {
          pulseInputAction(handle, SECTOR2D_ACTION_BITS.cycleTokens, 80, INPUT_SOURCE_HUD_UI);
          return;
        }
        const delta = computeTokenCycleSteps(currentTokens, targetTokens);
        if (delta > 0) {
          stepCycledInputAction(handle, SECTOR2D_ACTION_BITS.cycleTokens, delta, INPUT_SOURCE_HUD_UI);
        }
      },
      onSetMixMode: (targetMode) => {
        audioCue.unlockAudio();
        const delta = ((targetMode - currentMixMode) % 3 + 3) % 3;
        if (delta > 0) {
          stepCycledInputAction(handle, SECTOR2D_ACTION_BITS.cycleMix, delta, INPUT_SOURCE_HUD_UI);
        }
      },
      onAudioImpulse: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, SECTOR2D_ACTION_BITS.audioImpulse, 100, INPUT_SOURCE_HUD_UI);
        audioCue.announceCaption('2D Acoustic Impulse — FDN Reverb Tail');
      },
      onAudioStress: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, SECTOR2D_ACTION_BITS.audioStress, 100, INPUT_SOURCE_HUD_UI);
        audioCue.announceCaption('2D 80-Voice Audio Stress Burst');
      },
      onToggleDoppler: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, SECTOR2D_ACTION_BITS.toggleDoppler, 100, INPUT_SOURCE_HUD_UI);
      },
    },
  });

  uiMount.appendChild(panel);

  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const mobilePreset =
    new URLSearchParams(winSearch()).get('preset')?.toLowerCase() === 'mobile';
  handle.touchControls.setVisible(mobilePreset || coarsePointer);

  const setTouchLabel = (
    trigger: 'Interact' | 'PrimaryFire' | 'Ability1' | 'Ability2',
    label: string,
  ): void => {
    const btn = handle.touchControls.getTriggerButton(trigger);
    if (btn) {
      btn.textContent = label;
      btn.setAttribute('aria-label', label);
    }
  };
  setTouchLabel('Interact', 'Breach');
  setTouchLabel('PrimaryFire', 'Shockwave');
  const hazardTouchBtn = handle.touchControls.getTriggerButton('Ability1');
  if (hazardTouchBtn) {
    hazardTouchBtn.textContent = 'Hazard';
    hazardTouchBtn.setAttribute('aria-label', 'Drop Hazard');
  }
  const laserTouchBtn = handle.touchControls.getTriggerButton('Ability2');
  if (laserTouchBtn) {
    laserTouchBtn.textContent = 'Laser';
    laserTouchBtn.setAttribute('aria-label', 'Raycast Laser');
  }
  const onTouchHazard = (): void => {
    audioCue.unlockAudio();
    pulseInputAction(handle, SECTOR2D_ACTION_BITS.dropHazard, 100, INPUT_SOURCE_HUD_UI);
  };
  const onTouchLaser = (): void => {
    audioCue.unlockAudio();
    pulseInputAction(handle, SECTOR2D_ACTION_BITS.raycastFire, 100, INPUT_SOURCE_HUD_UI);
  };
  hazardTouchBtn?.addEventListener('pointerdown', onTouchHazard);
  laserTouchBtn?.addEventListener('pointerdown', onTouchLaser);

  const stopPauseObserver = observePauseScrim(uiMount, panel);

  const hudParam = new URLSearchParams(winSearch()).get('hud');
  const hideDomHud = hudParam === '0' || hudParam === 'false';
  if (hideDomHud) {
    panel.classList.add('ge-foundry-panel--hud-hidden');
    panel.setAttribute('data-hud-hidden', 'true');
  }

  const welcomeCard = attachShowcaseWelcomeCard({
    uiMount,
    mode: '2d',
    backend: handle.backend,
    hostMode: handle.hostMode,
    initialTour: false,
    mobilePreset,
    coarsePointer,
    hideDomHud,
    onSwitch3dTour: () => {},
    onSwitch3dFps: () => {},
    onOpenInspector: (tab) => {
      audioCue.unlockAudio();
      if (handle.inspector && !handle.inspector.isDisposed) {
        v04Controls.setDrawerOpen(true, tab);
        return;
      }
      const href = doc.defaultView?.location?.href;
      if (href) {
        doc.defaultView?.location.assign(buildSandboxModeUrl(href, { inspector: true }));
      }
    },
  });

  let disposed = false;
  let lastSummaryKey = '';
  let prevDoorOpen: boolean | null = null;
  let prevMixMode: number | null = null;
  let prevDoppler: boolean | null = null;
  let prevShockwaves = 0;

  const update = (): void => {
    if (disposed) return;
    const ui = handle.readUiState();
    const doorProgress = ui[SECTOR2D_UI_SLOTS.doorProgress] ?? 0;
    const doorOpen = (ui[SECTOR2D_UI_SLOTS.doorOpen] ?? 0) >= 0.5;
    const doorPct = Math.round(doorProgress * 100);
    const occlusion = ui[SECTOR2D_UI_SLOTS.occlusion] ?? 0;
    const occPct = Math.round(occlusion * 100);
    const shockwaves = Math.round(ui[SECTOR2D_UI_SLOTS.shockwaveCount] ?? 0);
    const agents = Math.round(ui[SECTOR2D_UI_SLOTS.agentCount] ?? 0);
    const navConnected = (ui[SECTOR2D_UI_SLOTS.navConnected] ?? 1) >= 0.5;
    const hazardActive = (ui[SECTOR2D_UI_SLOTS.hazardActive] ?? 0) >= 0.5;
    const attackTokens = Math.max(1, Math.min(8, Math.round(ui[SECTOR2D_UI_SLOTS.attackTokens] ?? 3)));
    const rayHitDistM = ui[SECTOR2D_UI_SLOTS.rayHitDistM] ?? 0;
    const turretEjected = (ui[SECTOR2D_UI_SLOTS.turretEjected] ?? 0) >= 0.5;
    const audioMixMode = Math.round(ui[SECTOR2D_UI_SLOTS.audioMixMode] ?? 0);
    const beaconAzimuthRad = ui[SECTOR2D_UI_SLOTS.beaconAzimuthRad] ?? Math.PI * 0.5;
    const dopplerActive = (ui[SECTOR2D_UI_SLOTS.dopplerActive] ?? 0) >= 0.5;
    const richAiCount = Math.round(ui[SECTOR2D_UI_SLOTS.richAiCount] ?? agents);
    const aiStateMask = Math.round(ui[SECTOR2D_UI_SLOTS.aiStateMask] ?? 0);
    const aiCombatActive = Math.round(ui[SECTOR2D_UI_SLOTS.aiCombatActive] ?? 0);
    const aiStateTransitions = Math.round(ui[SECTOR2D_UI_SLOTS.aiStateTransitions] ?? 0);
    const aiDistinctRolesCount = Math.round(ui[SECTOR2D_UI_SLOTS.aiDistinctRolesCount] ?? 5);

    currentTokens = attackTokens;
    currentMixMode = audioMixMode;

    audioCue.updateRadar(beaconAzimuthRad, occlusion);

    if (prevDoorOpen !== null && prevDoorOpen !== doorOpen) {
      audioCue.announceCaption(
        doorOpen ? 'Vault Breached — Clear' : 'Vault Gate Sealed — Beacon Occluded',
      );
    }
    prevDoorOpen = doorOpen;

    if (prevMixMode !== null && prevMixMode !== audioMixMode) {
      audioCue.announceCaption(
        audioMixMode === 2
          ? 'Helmet Muffle 500 Hz LPF'
          : audioMixMode === 1
            ? 'Combat Breach — Dialogue Ducking'
            : 'Audio Mix: Normal Spatial',
      );
    }
    prevMixMode = audioMixMode;

    if (prevDoppler !== null && prevDoppler !== dopplerActive) {
      audioCue.announceCaption(dopplerActive ? '2D Doppler Shift: ON' : '2D Doppler Shift: OFF');
    }
    prevDoppler = dopplerActive;

    if (shockwaves > prevShockwaves) {
      audioCue.announceCaption('2D Shockwave Impulse');
    }
    prevShockwaves = shockwaves;

    const summaryKey = `${doorOpen}|${doorPct}|${occPct}|${agents}|${shockwaves}`;
    if (summaryKey !== lastSummaryKey) {
      lastSummaryKey = summaryKey;
      doorStat.textContent = doorOpen ? `OPEN (${doorPct}%)` : `LOCKED (${doorPct}%)`;
      occStat.textContent = `${occPct}%`;
      agentStat.textContent = String(agents);
      pulseStat.textContent = String(shockwaves);
      breachBtn.textContent = doorOpen ? 'Close Vault Gate [E]' : 'Open Vault Gate [E]';
    }

    v04Controls.syncBootStats();
    v04Controls.syncLiveState({
      navConnected,
      hazardActive,
      attackTokens,
      audioMixMode,
      rayHitDistM,
      turretEjected,
      dopplerActive,
      activeLightsCount: 3,
      activeDecalsCount: 0,
      richAiCount,
      aiStateMask,
      aiCombatActive,
      aiStateTransitions,
      aiDistinctRolesCount,
    });
  };

  update();

  return {
    update,
    dispose() {
      disposed = true;
      hazardTouchBtn?.removeEventListener('pointerdown', onTouchHazard);
      laserTouchBtn?.removeEventListener('pointerdown', onTouchLaser);
      stopPauseObserver();
      welcomeCard.dispose();
      v04Controls.dispose();
      audioCue.dispose();
      panel.remove();
    },
  };
}

function winSearch(): string {
  return typeof window !== 'undefined' && window.location ? window.location.search : '';
}
