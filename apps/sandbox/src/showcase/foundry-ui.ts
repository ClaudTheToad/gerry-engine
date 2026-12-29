import { InputAction } from '@gerry-engine/abi';
import type { GameHandle } from '@gerry-engine/gameplay';
import { TouchInputController } from '@gerry-engine/platform-input';
import type { ParsedEngineUrlFlags } from '@gerry-engine/runtime';
import { TouchControls } from '@gerry-engine/ui-layer';
import { attachShowcaseV04Controls } from './showcase-controls';

export type FoundryUiHandle = Pick<
  GameHandle,
  'backend' | 'hostMode' | 'inputTransport' | 'uiOverlay' | 'resumeAudio' | 'setPaused' | 'inspector'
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
];

const INPUT_SOURCE_HUD_UI = 16;

function pulseAction(handle: FoundryUiHandle, actionId: number): void {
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

export function attachFoundryShowcaseUi(opts: FoundryUiOptions): FoundryUiController {
  const { uiMount, handle, initialTour, mobilePreset } = opts;
  const doc = uiMount.ownerDocument;
  uiMount.classList.add('ge-ui-root');

  const panel = doc.createElement('section');
  panel.id = 'ge-foundry-hud';
  panel.className = 'ge-foundry-panel';
  panel.setAttribute('aria-label', 'The Foundry Breach Showcase Controls');
  panel.setAttribute('data-tour', initialTour ? 'true' : 'false');
  panel.setAttribute('data-door', 'closed');
  panel.setAttribute('data-paused', 'false');
  panel.setAttribute('data-backend', handle.backend);
  panel.setAttribute('data-mode', handle.hostMode);

  const titleRow = doc.createElement('div');
  titleRow.className = 'ge-foundry-title-row';

  const titleEl = doc.createElement('h1');
  titleEl.className = 'ge-foundry-title';
  titleEl.textContent = 'THE FOUNDRY BREACH';

  const badgeEl = doc.createElement('span');
  badgeEl.className = 'ge-foundry-badge';
  badgeEl.textContent = `${handle.backend.toUpperCase()} · ${handle.hostMode === 'worker-sab' ? 'MODE A' : 'MODE B'}`;

  titleRow.append(titleEl, badgeEl);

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
  breachBtn.textContent = 'Open Vault Breach [E]';
  breachBtn.addEventListener('click', () => {
    void handle.resumeAudio();
    pulseAction(handle, InputAction.Interact);
  });

  const modeBtn = doc.createElement('button');
  modeBtn.id = 'ge-foundry-mode-btn';
  modeBtn.type = 'button';
  modeBtn.className = 'ge-foundry-btn';
  modeBtn.textContent = initialTour ? 'Mode: Tour [Q]' : 'Mode: Free FPS [Q]';
  modeBtn.addEventListener('click', () => {
    void handle.resumeAudio();
    pulseAction(handle, InputAction.Ability1);
  });

  const nextCamBtn = doc.createElement('button');
  nextCamBtn.id = 'ge-foundry-nextcam-btn';
  nextCamBtn.type = 'button';
  nextCamBtn.className = 'ge-foundry-btn';
  nextCamBtn.textContent = 'Next Angle [F]';
  nextCamBtn.addEventListener('click', () => {
    void handle.resumeAudio();
    pulseAction(handle, InputAction.Ability2);
  });

  const pulseBtn = doc.createElement('button');
  pulseBtn.id = 'ge-foundry-pulse-btn';
  pulseBtn.type = 'button';
  pulseBtn.className = 'ge-foundry-btn';
  pulseBtn.textContent = 'Shockwave [Space]';
  pulseBtn.addEventListener('click', () => {
    void handle.resumeAudio();
    pulseAction(handle, InputAction.PrimaryFire);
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
  creditsBtn.textContent = 'Credits CC-BY';

  btnRow.append(breachBtn, modeBtn, nextCamBtn, pulseBtn, pauseBtn, creditsBtn);
  panel.append(titleRow, statsEl, btnRow);

  const v04Controls = attachShowcaseV04Controls({
    doc,
    mode: '3d',
    handle,
    bundleMode: opts.bundleMode ?? false,
    inspectorMode: opts.inspectorMode ?? opts.flags.inspector,
    panel,
    capAnchorBeforeEl: statsEl,
  });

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

  // Mobile TouchControls overlay (`>= 48px` hit targets) when mobile preset / touch device
  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const showTouch = mobilePreset || coarsePointer;
  const existingTouchEl = uiMount.querySelector<HTMLElement>('.ge-touch-controls');
  let touchController: TouchInputController | null = null;
  let touchControls: TouchControls | null = null;

  if (showTouch) {
    if (existingTouchEl) {
      existingTouchEl.setAttribute('data-visible', 'true');
    } else {
      touchController = new TouchInputController({
        transport: handle.inputTransport,
        onPauseToggleRequested: () => {
          handle.setPaused(!handle.uiOverlay.isPaused());
        },
      });
      touchControls = new TouchControls({
        mountNode: uiMount,
        controller: touchController,
        initialVisible: true,
      });
    }
  }

  let lastSummaryKey = '';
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

  return {
    syncFromUiState(slots: Float32Array): void {
      const doorProg = slots[0] ?? 0;
      const isFreeFps = (slots[1] ?? 0) >= 0.5;
      const wpIdx = Math.round(slots[2] ?? 0);
      const drones = Math.round(slots[3] ?? 0);
      const props = Math.round(slots[4] ?? 0);
      const occlusionPct = Math.round((slots[5] ?? 1) * 100);
      const doorOpen = (slots[7] ?? 0) >= 0.5;
      const key = `${doorOpen}|${isFreeFps}|${wpIdx}|${drones}|${props}|${occlusionPct}`;
      if (key === lastSummaryKey) return;
      lastSummaryKey = key;

      panel.setAttribute('data-tour', isFreeFps ? 'false' : 'true');
      panel.setAttribute('data-door', doorOpen ? 'open' : 'closed');
      panel.setAttribute('data-waypoint', String(wpIdx));
      panel.setAttribute('data-occlusion', String(occlusionPct));
      panel.setAttribute('data-door-progress', doorProg.toFixed(2));
      breachBtn.textContent = doorOpen ? 'Close Vault Breach [E]' : 'Open Vault Breach [E]';
      modeBtn.textContent = isFreeFps ? 'Mode: Free FPS [Q]' : 'Mode: Tour [Q]';
      statsEl.textContent = `Swarm: ${drones.toLocaleString()} VAT · Props: ${props} Rapier3D · Occlusion: ${occlusionPct}%`;
    },
    setCreditsOpen,
    dispose(): void {
      v04Controls.dispose();
      pauseObserver?.disconnect();
      touchControls?.dispose();
      panel.remove();
      creditsScrim.remove();
    },
  };
}
