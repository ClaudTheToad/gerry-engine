import { InputAction } from '@gerry-engine/abi';
import type { GameHandle } from '@gerry-engine/gameplay';
import type { ParsedEngineUrlFlags } from '@gerry-engine/runtime/flags';
import { FOUNDRY_ACTION_BITS, FOUNDRY_UI_SLOTS, type FoundryManifest } from './foundry.manifest';
import {
  attachShowcaseV04Controls,
  computeTokenCycleSteps,
  createShowcaseAudioCueController,
  observePauseScrim,
  pulseInputAction,
  sendAttackTokensRpc,
  stepCycledInputAction,
} from './showcase-controls';

export type FoundryUiHandle = Pick<
  GameHandle<FoundryManifest>,
  | 'backend'
  | 'hostMode'
  | 'inputTransport'
  | 'uiOverlay'
  | 'touchControls'
  | 'resumeAudio'
  | 'toggleHud'
  | 'setPaused'
  | 'setGtaoEnabled'
  | 'setLook'
  | 'applyLookPreset'
  | 'getLook'
  | 'readWorldStateHash'
  | 'triggerDualRumble'
  | 'setDualSenseTriggers'
  | 'inspector'
  | 'send'
  | 'call'
>;

export interface FoundryUiOptions {
  readonly uiMount: HTMLElement;
  readonly handle: FoundryUiHandle;
  readonly flags: ParsedEngineUrlFlags;
  readonly initialTour: boolean;
  readonly mobilePreset: boolean;
  readonly bundleMode?: boolean;
  readonly inspectorMode?: boolean;
}

export interface FoundryUiController {
  syncFromUiState(slots: Float32Array): void;
  setCreditsOpen(open: boolean): void;
  dispose(): void;
}

interface CreditEntry {
  readonly title: string;
  readonly author: string;
  readonly license: string;
  readonly sourceUrl: string;
}

const FOUNDRY_CREDITS: readonly CreditEntry[] = [
  {
    title: 'Vault Door',
    author: 'MilchFrische',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/f92d408aa4d545a1a977c629f28318a3',
  },
  {
    title: 'Sci-fi Pillar',
    author: 'hebsoto',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/e72f1a69a7854423b5bf81dcdc4d95a3',
  },
  {
    title: 'Sci-Fi Platform / Teleporter Pad',
    author: 'DevPoly3D',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/ec178b39b6da429ea8d5a26f0981be77',
  },
  {
    title: 'Sci-fi cargo crate',
    author: 'andreas9343',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/ac36898521304e51a8e305aa602f1f5b',
  },
  {
    title: 'Military Drone Low-Poly (VAT Swarm)',
    author: 'lebedeventerprise',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/24456f3cf17f4a12b05fbe9d95c3687d',
  },
  {
    title: 'P.U.C. security bot #7',
    author: 'goukagouken',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/ee0a6da142b94d2bbf1d65526bec3d3e',
  },
  {
    title: 'Sci-fi Turret 3',
    author: 'everlastinggrey',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/28fb90b851b5454589f5170b08c8c66d',
  },
  {
    title: 'Buster Drone',
    author: 'lavadragon',
    license: 'CC BY 4.0',
    sourceUrl: 'https://sketchfab.com/models/294e79652f494130ad2ab00a13fdbafd',
  },
  {
    title: 'Textures & HDRI (Concrete, Metal, Generator, Barrel, Pipe HDRI)',
    author: 'Poly Haven',
    license: 'CC0 Public Domain',
    sourceUrl: 'https://polyhaven.com/',
  },
  {
    title: 'Procedural Spatial Audio (.gab IMA-ADPCM) & PBR Decal Atlas',
    author: 'Gerry Engine Contributors',
    license: 'CC0 / Apache-2.0 OR MIT',
    sourceUrl: 'https://github.com/ClaudTheToad/gerry-engine',
  },
];

const TOUR_STOPS: ReadonlyArray<{ readonly idx: number; readonly label: string; readonly actionId: number }> = [
  { idx: 0, label: '1 Arrival', actionId: FOUNDRY_ACTION_BITS.stop1 },
  { idx: 1, label: '2 Audio', actionId: FOUNDRY_ACTION_BITS.stop2 },
  { idx: 2, label: '3 AI/Phys', actionId: FOUNDRY_ACTION_BITS.stop3 },
  { idx: 3, label: '4 Render', actionId: FOUNDRY_ACTION_BITS.stop4 },
];

const MIX_CAPTION_LABELS: Readonly<Record<number, string>> = {
  0: 'Audio Mix: Normal Spatial',
  1: 'Combat Breach — Dialogue Ducking',
  2: 'Helmet Muffle 500 Hz LPF',
};

export function attachFoundryShowcaseUi(opts: FoundryUiOptions): FoundryUiController {
  const { uiMount, handle, initialTour, mobilePreset } = opts;
  const doc = uiMount.ownerDocument;
  uiMount.classList.add('ge-ui-root');

  const searchParams = new URLSearchParams(doc.defaultView?.location.search ?? '');
  const hudParam = searchParams.get('hud');
  const tourParam = searchParams.get('tour');
  const hideDomHud = hudParam === '0' || hudParam === 'false';
  const hideCanvasTelemetry = hideDomHud || tourParam === '1' || tourParam === 'true';

  const panel = doc.createElement('section');
  panel.id = 'ge-foundry-hud';
  panel.className = hideDomHud
    ? 'ge-foundry-panel ge-foundry-panel--hud-hidden'
    : 'ge-foundry-panel';
  panel.setAttribute('aria-label', 'The Foundry Breach Showcase Controls');
  panel.setAttribute('data-tour', initialTour ? 'true' : 'false');
  panel.setAttribute('data-hud-hidden', hideDomHud ? 'true' : 'false');
  panel.setAttribute('data-telemetry-hidden', hideCanvasTelemetry || opts.flags.disableHud ? 'true' : 'false');
  panel.setAttribute('data-door', 'closed');
  panel.setAttribute('data-paused', 'false');
  panel.setAttribute('data-inspector-open', 'false');
  panel.setAttribute('data-backend', handle.backend);
  panel.setAttribute('data-mode', handle.hostMode);

  if (hideCanvasTelemetry && !opts.flags.disableHud) {
    if (handle.inspector) {
      handle.inspector.setOverlaysVisible({ hud: false });
    } else {
      handle.toggleHud();
    }
  }

  const titleRow = doc.createElement('div');
  titleRow.className = 'ge-foundry-title-row';

  const titleEl = doc.createElement('h1');
  titleEl.className = 'ge-foundry-title';
  titleEl.textContent = 'THE FOUNDRY BREACH';

  const titleMeta = doc.createElement('div');
  titleMeta.className = 'ge-foundry-title-meta';

  const badgeEl = doc.createElement('span');
  badgeEl.className = 'ge-foundry-badge';
  badgeEl.textContent = `${handle.backend.toUpperCase()} · ${handle.hostMode === 'worker-sab' ? 'MODE A' : 'MODE B'}`;

  titleMeta.append(badgeEl);
  titleRow.append(titleEl, titleMeta);

  const audioCue = createShowcaseAudioCueController({
    uiMount,
    idPrefix: 'ge-foundry',
    handle,
  });

  const statsEl = doc.createElement('p');
  statsEl.id = 'ge-foundry-stats';
  statsEl.className = 'ge-foundry-stats';
  statsEl.textContent = 'Swarm: 12,288 VAT · Props: 18 Rapier3D · Occlusion: 100%';

  const btnRow = doc.createElement('div');
  btnRow.className = 'ge-foundry-actions';

  const breachBtn = doc.createElement('button');
  breachBtn.id = 'ge-foundry-breach-btn';
  breachBtn.type = 'button';
  breachBtn.className = 'ge-foundry-btn ge-foundry-btn-primary';
  breachBtn.textContent = 'Breach [E]';
  breachBtn.addEventListener('click', () => {
    audioCue.unlockAudio();
    pulseInputAction(handle, InputAction.Interact);
  });

  const pulseBtn = doc.createElement('button');
  pulseBtn.id = 'ge-foundry-pulse-btn';
  pulseBtn.type = 'button';
  pulseBtn.className = 'ge-foundry-btn';
  pulseBtn.textContent = 'Shockwave [Space]';
  pulseBtn.addEventListener('click', () => {
    audioCue.unlockAudio();
    pulseInputAction(handle, FOUNDRY_ACTION_BITS.shockwave);
  });

  const pauseBtn = doc.createElement('button');
  pauseBtn.id = 'ge-foundry-pause-btn';
  pauseBtn.type = 'button';
  pauseBtn.className = 'ge-foundry-btn';
  pauseBtn.textContent = 'Pause [Esc]';
  pauseBtn.addEventListener('click', () => {
    handle.setPaused(true);
  });

  const creditsBtn = doc.createElement('button');
  creditsBtn.id = 'ge-foundry-credits-btn';
  creditsBtn.type = 'button';
  creditsBtn.className = 'ge-foundry-btn';
  creditsBtn.textContent = 'Credits';

  btnRow.append(breachBtn, pulseBtn, pauseBtn, creditsBtn);

  // 4-Stop Tour Quick Bar
  const tourBar = doc.createElement('div');
  tourBar.className = 'ge-tour-bar';
  tourBar.setAttribute('aria-label', 'Guided Tour Stops');

  const modeBtn = doc.createElement('button');
  modeBtn.id = 'ge-foundry-mode-btn';
  modeBtn.type = 'button';
  modeBtn.className = 'ge-foundry-btn';
  modeBtn.textContent = initialTour ? '▶ Tour [Q]' : 'Free FPS [Q]';
  modeBtn.setAttribute('data-active', initialTour ? 'true' : 'false');
  modeBtn.addEventListener('click', () => {
    audioCue.unlockAudio();
    pulseInputAction(handle, InputAction.Ability1);
  });

  const stopBtns: HTMLButtonElement[] = [];
  for (const stop of TOUR_STOPS) {
    const stopBtn = doc.createElement('button');
    stopBtn.id = `ge-foundry-stop-${stop.idx + 1}`;
    stopBtn.type = 'button';
    stopBtn.className = 'ge-foundry-btn ge-foundry-btn--stop';
    stopBtn.textContent = stop.label;
    stopBtn.setAttribute('data-active', stop.idx === 0 && initialTour ? 'true' : 'false');
    stopBtn.addEventListener('click', () => {
      audioCue.unlockAudio();
      pulseInputAction(handle, stop.actionId);
    });
    stopBtns.push(stopBtn);
  }

  const nextCamBtn = doc.createElement('button');
  nextCamBtn.id = 'ge-foundry-nextcam-btn';
  nextCamBtn.type = 'button';
  nextCamBtn.className = 'ge-foundry-btn ge-foundry-btn--stop';
  nextCamBtn.textContent = 'Angle [F]';
  nextCamBtn.addEventListener('click', () => {
    audioCue.unlockAudio();
    pulseInputAction(handle, InputAction.Ability2);
  });

  tourBar.append(modeBtn, ...stopBtns, nextCamBtn);

  panel.append(titleRow, audioCue.rowEl, statsEl, btnRow, tourBar);

  let currentTokens = 3;
  let currentMixMode = 0;
  let gtaoActive = handle.backend === 'webgpu';

  const v04Controls = attachShowcaseV04Controls({
    doc,
    mode: '3d',
    handle,
    bundleMode: opts.bundleMode ?? true,
    inspectorMode: opts.inspectorMode ?? opts.flags.inspector,
    panel,
    capAnchorBeforeEl: statsEl,
    actionCallbacks: {
      onToggleLights: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.lightSurge);
      },
      onStampDecal: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.stampDecal);
      },
      onDropCrane: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.dropCrane);
      },
      onEjectTurret: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.ejectTurret);
      },
      onRaycastFire: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.raycastFire);
      },
      onDropHazard: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.dropHazard);
      },
      onAttackTokensChange: (targetTokens) => {
        audioCue.unlockAudio();
        sendAttackTokensRpc(handle, targetTokens);
      },
      onCycleTokens: (targetTokens) => {
        audioCue.unlockAudio();
        if (targetTokens === undefined) {
          pulseInputAction(handle, FOUNDRY_ACTION_BITS.cycleTokens);
          return;
        }
        const delta = computeTokenCycleSteps(currentTokens, targetTokens);
        if (delta > 0) {
          stepCycledInputAction(handle, FOUNDRY_ACTION_BITS.cycleTokens, delta);
        }
      },
      onSetMixMode: (targetMode) => {
        audioCue.unlockAudio();
        const delta = ((targetMode - currentMixMode) % 3 + 3) % 3;
        if (delta > 0) {
          stepCycledInputAction(handle, FOUNDRY_ACTION_BITS.cycleMix, delta);
        }
      },
      onAudioImpulse: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.audioImpulse);
        audioCue.announceCaption('Acoustic Impulse Clap — FDN Reverb Tail');
      },
      onAudioStress: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.audioStress);
        audioCue.announceCaption('80-Voice Debris Cascade (64+8 Fade Lanes)');
      },
      onToggleDoppler: () => {
        audioCue.unlockAudio();
        pulseInputAction(handle, FOUNDRY_ACTION_BITS.toggleDoppler);
      },
      onToggleGtao: (nextEnabled) => {
        gtaoActive = nextEnabled;
        audioCue.announceCaption(nextEnabled ? 'Blue-Noise GTAO: ON' : 'Blue-Noise GTAO: OFF');
      },
    },
  });

  const onKeyO = (ev: KeyboardEvent): void => {
    if (ev.repeat || ev.code !== 'KeyO' || handle.uiOverlay.isPaused()) return;
    if (
      ev.target instanceof HTMLInputElement ||
      ev.target instanceof HTMLTextAreaElement ||
      ev.target instanceof HTMLSelectElement
    ) {
      return;
    }
    if (handle.backend !== 'webgpu') return;
    gtaoActive = !gtaoActive;
    handle.setGtaoEnabled(gtaoActive);
    handle.inspector?.setGtaoEnabled(gtaoActive);
    v04Controls.syncLiveState({ gtaoActive });
    audioCue.announceCaption(gtaoActive ? 'Blue-Noise GTAO: ON' : 'Blue-Noise GTAO: OFF');
  };
  const onKeyF3 = (ev: KeyboardEvent): void => {
    if (ev.repeat || ev.code !== 'F3') return;
    const isHidden = panel.getAttribute('data-telemetry-hidden') === 'true';
    const nextHidden = !isHidden;
    panel.setAttribute('data-telemetry-hidden', nextHidden ? 'true' : 'false');
    if (hideDomHud) {
      panel.classList.toggle('ge-foundry-panel--hud-hidden', nextHidden);
      panel.setAttribute('data-hud-hidden', nextHidden ? 'true' : 'false');
    }
  };
  doc.addEventListener('keydown', onKeyO);
  doc.addEventListener('keydown', onKeyF3);

  uiMount.appendChild(panel);

  // Strict-CSP Credits Scrim (`display: none` when closed, zero backdrop-filter, zero inline styles)
  const creditsScrim = doc.createElement('div');
  creditsScrim.id = 'ge-foundry-credits-scrim';
  creditsScrim.className = 'ge-foundry-scrim';
  creditsScrim.setAttribute('data-open', 'false');
  creditsScrim.setAttribute('role', 'dialog');
  creditsScrim.setAttribute('aria-modal', 'true');
  creditsScrim.setAttribute('aria-labelledby', 'ge-foundry-credits-title');

  const creditsCard = doc.createElement('div');
  creditsCard.className = 'ge-foundry-dialog';

  const creditsHead = doc.createElement('div');
  creditsHead.className = 'ge-foundry-dialog-head';

  const creditsTitle = doc.createElement('h2');
  creditsTitle.id = 'ge-foundry-credits-title';
  creditsTitle.className = 'ge-foundry-dialog-title';
  creditsTitle.textContent = 'The Foundry Breach — Asset & Attribution Credits';

  const closeCreditsBtn = doc.createElement('button');
  closeCreditsBtn.id = 'ge-foundry-credits-close';
  closeCreditsBtn.type = 'button';
  closeCreditsBtn.className = 'ge-foundry-btn';
  closeCreditsBtn.textContent = 'Close';

  creditsHead.append(creditsTitle, closeCreditsBtn);

  const creditsList = doc.createElement('ul');
  creditsList.className = 'ge-foundry-credit-list';
  for (const item of FOUNDRY_CREDITS) {
    const li = doc.createElement('li');
    li.className = 'ge-foundry-credit-item';
    const link = doc.createElement('a');
    link.href = item.sourceUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.className = 'ge-foundry-credit-link';
    link.textContent = item.title;
    const meta = doc.createElement('span');
    meta.className = 'ge-foundry-credit-meta';
    meta.textContent = ` — ${item.author} (${item.license})`;
    li.append(link, meta);
    creditsList.appendChild(li);
  }

  creditsCard.append(creditsHead, creditsList);
  creditsScrim.appendChild(creditsCard);
  uiMount.appendChild(creditsScrim);

  const setCreditsOpen = (open: boolean): void => {
    creditsScrim.setAttribute('data-open', open ? 'true' : 'false');
    if (open) {
      closeCreditsBtn.focus();
    } else {
      creditsBtn.focus();
    }
  };

  creditsBtn.addEventListener('click', () => setCreditsOpen(true));
  closeCreditsBtn.addEventListener('click', () => setCreditsOpen(false));
  creditsScrim.addEventListener('click', (ev) => {
    if (ev.target === creditsScrim) setCreditsOpen(false);
  });

  // Mobile TouchControls via `handle.touchControls` (never mutate DOM attribute directly)
  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const showTouch = mobilePreset || coarsePointer;
  handle.touchControls.setVisible(showTouch);

  const customizeTouchBtn = (
    trigger: 'Interact' | 'Ability1' | 'Ability2' | 'PrimaryFire',
    label: string,
    ariaLabel: string,
  ): HTMLButtonElement | undefined => {
    const btn = handle.touchControls.getTriggerButton(trigger);
    if (btn) {
      btn.textContent = label;
      btn.setAttribute('aria-label', ariaLabel);
    }
    return btn;
  };
  customizeTouchBtn('Interact', 'Breach', 'Open Vault Breach');
  customizeTouchBtn('Ability1', 'Mode', 'Toggle Tour or Free FPS');
  customizeTouchBtn('Ability2', 'Angle', 'Next Camera Angle');
  const fireTouchBtn = customizeTouchBtn('PrimaryFire', 'Shockwave', 'Trigger Shockwave');
  const onTouchShockwave = (): void => {
    audioCue.unlockAudio();
    pulseInputAction(handle, FOUNDRY_ACTION_BITS.shockwave);
  };
  fireTouchBtn?.addEventListener('pointerdown', onTouchShockwave);

  const stopPauseObserver = observePauseScrim(uiMount, panel);

  let lastSummaryKey = '';
  let prevDoorOpen: boolean | null = null;
  let prevMixMode: number | null = null;
  let prevLightSurge: boolean | null = null;
  let prevHazard: boolean | null = null;
  let prevDoppler: boolean | null = null;
  let prevShockwaves = 0;

  return {
    syncFromUiState(slots: Float32Array): void {
      const doorProg = slots[FOUNDRY_UI_SLOTS.doorProgress] ?? 0;
      const isFreeFps = (slots[FOUNDRY_UI_SLOTS.isFreeFps] ?? 0) >= 0.5;
      const wpIdx = Math.round(slots[FOUNDRY_UI_SLOTS.tourWaypointIdx] ?? 0);
      const drones = Math.round(slots[FOUNDRY_UI_SLOTS.droneCount] ?? 0);
      const props = Math.round(slots[FOUNDRY_UI_SLOTS.propsCount] ?? 0);
      const occlusion = slots[FOUNDRY_UI_SLOTS.occlusion] ?? 1;
      const occlusionPct = Math.round(occlusion * 100);
      const shockwaves = Math.round(slots[FOUNDRY_UI_SLOTS.shockwaveCount] ?? 0);
      const doorOpen = (slots[FOUNDRY_UI_SLOTS.doorOpen] ?? 0) >= 0.5;
      const navConnected = (slots[FOUNDRY_UI_SLOTS.navConnected] ?? 1) >= 0.5;
      const hazardActive = (slots[FOUNDRY_UI_SLOTS.hazardActive] ?? 0) >= 0.5;
      const attackTokens = Math.max(1, Math.min(8, Math.round(slots[FOUNDRY_UI_SLOTS.attackTokens] ?? 3)));
      const audioMixMode = Math.round(slots[FOUNDRY_UI_SLOTS.audioMixMode] ?? 0);
      const lightSurgeActive = (slots[FOUNDRY_UI_SLOTS.lightSurgeActive] ?? 0) >= 0.5;
      const beaconAzimuthRad = slots[FOUNDRY_UI_SLOTS.beaconAzimuthRad] ?? 0;
      const turretEjected = (slots[FOUNDRY_UI_SLOTS.turretEjected] ?? 0) >= 0.5;
      const craneDropped = (slots[FOUNDRY_UI_SLOTS.craneDropped] ?? 0) >= 0.5;
      const rayHitDistM = slots[FOUNDRY_UI_SLOTS.rayHitDistM] ?? 0;
      const activeLightsCount = Math.round(slots[FOUNDRY_UI_SLOTS.activeLightsCount] ?? 20);
      const activeDecalsCount = Math.round(slots[FOUNDRY_UI_SLOTS.activeDecalsCount] ?? 16);
      const dopplerActive = (slots[FOUNDRY_UI_SLOTS.dopplerActive] ?? 0) >= 0.5;
      const richAiCount = Math.round(slots[FOUNDRY_UI_SLOTS.richAiCount] ?? 16);
      const aiStateMask = Math.round(slots[FOUNDRY_UI_SLOTS.aiStateMask] ?? 0);
      const aiCombatActive = Math.round(slots[FOUNDRY_UI_SLOTS.aiCombatActive] ?? 0);
      const aiVatWalkingCount = Math.round(slots[FOUNDRY_UI_SLOTS.aiVatWalkingCount] ?? 0);
      const aiDistinctRolesCount = Math.round(slots[FOUNDRY_UI_SLOTS.aiDistinctRolesCount] ?? 5);

      currentTokens = attackTokens;
      currentMixMode = audioMixMode;

      audioCue.updateRadar(beaconAzimuthRad, occlusion);

      if (prevDoorOpen !== null && prevDoorOpen !== doorOpen) {
        audioCue.announceCaption(
          doorOpen ? 'Vault Breached — Clear' : 'Vault Sealed — Core Occluded',
        );
        void handle.triggerDualRumble(0.55, 0.25, 140).catch(() => {});
      }
      prevDoorOpen = doorOpen;

      if (prevMixMode !== null && prevMixMode !== audioMixMode) {
        audioCue.announceCaption(MIX_CAPTION_LABELS[audioMixMode] ?? 'Audio Mix Updated');
      }
      prevMixMode = audioMixMode;

      if (prevLightSurge !== null && prevLightSurge !== lightSurgeActive) {
        audioCue.announceCaption(
          lightSurgeActive ? '128-Light Clustered Surge Active' : 'Standard Lighting Restored',
        );
      }
      prevLightSurge = lightSurgeActive;

      if (prevHazard !== null && prevHazard !== hazardActive) {
        audioCue.announceCaption(
          hazardActive ? 'Nav Hazard Stamped — Rerouting Swarm' : 'Nav Hazard Cleared',
        );
      }
      prevHazard = hazardActive;

      if (prevDoppler !== null && prevDoppler !== dopplerActive) {
        audioCue.announceCaption(dopplerActive ? 'Doppler Pitch Shift: ON' : 'Doppler Pitch Shift: OFF');
      }
      prevDoppler = dopplerActive;

      if (shockwaves > prevShockwaves) {
        audioCue.announceCaption('Shockwave Impulse');
      }
      prevShockwaves = shockwaves;

      v04Controls.syncBootStats();
      v04Controls.syncLiveState({
        navConnected,
        hazardActive,
        attackTokens,
        audioMixMode,
        lightSurgeActive,
        turretEjected,
        craneDropped,
        dopplerActive,
        rayHitDistM,
        activeLightsCount,
        activeDecalsCount,
        richAiCount,
        aiStateMask,
        aiCombatActive,
        aiVatWalkingCount,
        aiDistinctRolesCount,
      });

      const key = `${doorOpen}|${isFreeFps}|${wpIdx}|${drones}|${props}|${occlusionPct}|${lightSurgeActive}`;
      if (key === lastSummaryKey) return;
      lastSummaryKey = key;

      panel.setAttribute('data-tour', isFreeFps ? 'false' : 'true');
      panel.setAttribute('data-door', doorOpen ? 'open' : 'closed');
      panel.setAttribute('data-waypoint', String(wpIdx));
      panel.setAttribute('data-occlusion', String(occlusionPct));
      panel.setAttribute('data-door-progress', doorProg.toFixed(2));
      breachBtn.textContent = doorOpen ? 'Close Breach [E]' : 'Breach [E]';
      modeBtn.textContent = isFreeFps ? 'Free FPS [Q]' : '▶ Tour [Q]';
      modeBtn.setAttribute('data-active', isFreeFps ? 'false' : 'true');
      for (let i = 0; i < stopBtns.length; i++) {
        stopBtns[i]!.setAttribute('data-active', !isFreeFps && wpIdx === i ? 'true' : 'false');
      }
      statsEl.textContent = `Swarm: ${drones.toLocaleString()} VAT · Props: ${props} · Occ: ${occlusionPct}% · Lights: ${activeLightsCount}`;
    },
    setCreditsOpen,
    dispose(): void {
      doc.removeEventListener('keydown', onKeyO);
      doc.removeEventListener('keydown', onKeyF3);
      fireTouchBtn?.removeEventListener('pointerdown', onTouchShockwave);
      stopPauseObserver();
      v04Controls.dispose();
      audioCue.dispose();
      panel.remove();
      creditsScrim.remove();
    },
  };
}
