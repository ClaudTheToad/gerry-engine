import { AudioBusId, InputAction, type InputActionId } from '@gerry-engine/abi';
import type { KeybindRegistry } from '@gerry-engine/platform-input';
import {
  type CaptionScale,
  SLICE_STRINGS,
  type SliceDifficulty,
} from './slice-strings';
import { acquireSharedStyles, releaseSharedStyles } from './style-manager';

const RESERVED_MODAL_NAV_CODES = new Set(['Tab', 'Enter', 'NumpadEnter', 'Space']);

export interface PlatformStatusSummary {
  readonly graphicsBackend: 'webgpu' | 'webgl2';
  readonly threadingMode: 'mode-a-worker-sab' | 'mode-b-mainthread-fallback';
  readonly simdTier: 'relaxed-simd' | 'simd128';
  readonly webHidAvailable: boolean;
  readonly webHidConnected?: boolean;
}

export interface EngineUiOverlayOptions {
  readonly mountNode: HTMLElement;
  readonly keybinds: KeybindRegistry;
  readonly initialStatus?: PlatformStatusSummary;
  readonly initialPaused?: boolean;
  /** Optional initial mouse look sensitivity (`0.2..3.0`, default `1.0`). */
  readonly initialMouseSensitivity?: number;
  /** Optional initial vertical look inversion (default `false`). */
  readonly initialInvertY?: boolean;
  /** Optional initial difficulty preset (`'story' | 'normal' | 'stress' | 'mobile'`). */
  readonly initialDifficulty?: SliceDifficulty;
  /** Optional initial accessibility flags & caption scale. */
  readonly initialReduceEffects?: boolean;
  readonly initialAutoFire?: boolean;
  readonly initialAimAssist?: boolean;
  readonly initialCaptionScale?: CaptionScale;
  /** Optional flag to render all legacy `?mode=slice` pause controls even without per-control handlers. */
  readonly showSliceControls?: boolean;
  /** Optional CSP nonce applied only if falling back to a `<style>` element when constructable `CSSStyleSheet` is unavailable. */
  readonly cspNonce?: string;
  readonly onPauseChange?: (paused: boolean) => void;
  readonly onAudioBusGainChange?: (busId: number, linearGain: number) => void;
  readonly onMouseSensitivityChange?: (sensitivity: number) => void;
  readonly onInvertYChange?: (invertY: boolean) => void;
  readonly onConnectWebHidRequested?: () => Promise<boolean>;
  readonly onExportBugReport?: () => Promise<unknown> | void;
  readonly onRestartRequested?: () => void;
  readonly onDifficultyChange?: (difficulty: SliceDifficulty) => void;
  readonly onReduceEffectsChange?: (reduced: boolean) => void;
  readonly onAutoFireChange?: (enabled: boolean) => void;
  readonly onAimAssistChange?: (enabled: boolean) => void;
  readonly onCaptionScaleChange?: (scale: CaptionScale) => void;
}

interface BusControlEntry {
  readonly busId: number;
  readonly label: string;
  readonly defaultGain: number;
}

const AUDIO_BUS_CONTROLS: readonly BusControlEntry[] = [
  { busId: AudioBusId.Master, label: 'Master Volume', defaultGain: 1.0 },
  { busId: AudioBusId.Dialogue, label: 'Dialogue (P0)', defaultGain: 1.0 },
  { busId: AudioBusId.Critical, label: 'Critical Cues (P1)', defaultGain: 1.0 },
  { busId: AudioBusId.Combat, label: 'Combat SFX (P2)', defaultGain: 0.9 },
  { busId: AudioBusId.Music, label: 'Adaptive Music (P3)', defaultGain: 0.75 },
  { busId: AudioBusId.Ambience, label: '3D Ambience (P4)', defaultGain: 0.8 },
];

let NEXT_OVERLAY_ID = 1;

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Tier-1 Compositor-Isolated HTML/CSS Menu, Keybind Remapper & Audio Mixer Overlay.
 *
 * Updates strictly on discrete user interaction events (`<= 10 Hz` state changes; zero per-frame
 * DOM mutations during 120 Hz gameplay).
 */
export class EngineUiOverlay {
  private readonly doc: Document;
  private readonly root: HTMLElement;
  private readonly scrim: HTMLDivElement;
  private readonly resumeBtn: HTMLButtonElement;
  private readonly badgeStrip: HTMLDivElement;
  private readonly keybindContainer: HTMLDivElement;
  private readonly liveStatus: HTMLDivElement;
  private readonly webHidBtn: HTMLButtonElement;
  private readonly keybinds: KeybindRegistry;

  private readonly onPauseChange?: (paused: boolean) => void;
  private readonly onAudioBusGainChange?: (busId: number, linearGain: number) => void;
  private readonly onMouseSensitivityChange?: (sensitivity: number) => void;
  private readonly onInvertYChange?: (invertY: boolean) => void;
  private readonly onConnectWebHidRequested?: () => Promise<boolean>;
  private readonly cspNonce?: string;

  private paused = false;
  private disposed = false;
  private webHidConnecting = false;
  private listeningActionId: InputActionId | null = null;
  private previouslyFocused: HTMLElement | null = null;
  private status: PlatformStatusSummary;

  private readonly boundRemapKeyListener = (e: KeyboardEvent): void => {
    if (this.listeningActionId === null || this.disposed) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const targetActionId = this.listeningActionId;
    const binding = this.keybinds.listBindings().find((b) => b.actionId === targetActionId);
    const label = binding?.label ?? `Action ${targetActionId}`;
    if (e.code === 'Escape') {
      this.announceLiveStatus(`Keybind remap for ${label} cancelled.`);
    } else if (!e.code) {
      this.announceLiveStatus(
        `Could not capture key for ${label}; press a physical keyboard key.`,
      );
    } else if (
      (targetActionId === InputAction.PauseMenu || targetActionId === InputAction.DebugOverlay) &&
      RESERVED_MODAL_NAV_CODES.has(e.code)
    ) {
      this.announceLiveStatus(
        `${e.code} is reserved for dialog navigation and cannot be bound to ${label}.`,
      );
    } else {
      this.keybinds.rebindActionPrimary(targetActionId, e.code);
      this.announceLiveStatus(`Bound ${label} to ${e.code}.`);
    }
    this.listeningActionId = null;
    this.doc.defaultView?.removeEventListener('keydown', this.boundRemapKeyListener, true);
    this.renderKeybindRows(targetActionId);
  };

  private readonly boundModalKeyListener = (e: KeyboardEvent): void => {
    if (!this.paused || this.disposed) return;

    // WAI-ARIA APG Dialog guarantee: Escape ALWAYS dismisses the open modal when not capturing a keybind
    // (even if PauseMenu was rebound to another scancode), stopping propagation to prevent double-toggle.
    if (this.listeningActionId === null && (e.key === 'Escape' || e.code === 'Escape')) {
      e.preventDefault();
      e.stopPropagation();
      this.resume();
      return;
    }

    if (e.key !== 'Tab') return;
    const focusables = Array.from(
      this.scrim.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    );
    if (focusables.length === 0) return;

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = this.doc.activeElement as HTMLElement | null;

    if (e.shiftKey) {
      if (!active || active === first || !this.scrim.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !this.scrim.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };

  public constructor(options: EngineUiOverlayOptions) {
    this.root = options.mountNode;
    this.doc = options.mountNode.ownerDocument;
    this.keybinds = options.keybinds;
    this.onPauseChange = options.onPauseChange;
    this.onAudioBusGainChange = options.onAudioBusGainChange;
    this.onMouseSensitivityChange = options.onMouseSensitivityChange;
    this.onInvertYChange = options.onInvertYChange;
    this.onConnectWebHidRequested = options.onConnectWebHidRequested;
    this.cspNonce = options.cspNonce;
    this.status = options.initialStatus ?? {
      graphicsBackend: 'webgpu',
      threadingMode: 'mode-a-worker-sab',
      simdTier: 'simd128',
      webHidAvailable: false,
      webHidConnected: false,
    };

    this.injectStylesOnce();
    this.root.classList.add('ge-ui-root');

    const titleId = `ge-dialog-title-${NEXT_OVERLAY_ID++}`;

    this.scrim = this.doc.createElement('div');
    this.scrim.className = 'ge-pause-scrim';
    this.scrim.setAttribute('role', 'dialog');
    this.scrim.setAttribute('aria-modal', 'true');
    this.scrim.setAttribute('aria-labelledby', titleId);

    const card = this.doc.createElement('div');
    card.className = 'ge-modal-card';

    const header = this.doc.createElement('div');
    header.className = 'ge-header-row';

    const title = this.doc.createElement('h2');
    title.id = titleId;
    title.className = 'ge-title';

    const brandName = this.doc.createElement('span');
    brandName.className = 'ge-brand-name';
    brandName.textContent = 'Gerry Engine';

    const brandSep = this.doc.createElement('span');
    brandSep.className = 'ge-brand-sep';
    brandSep.textContent = ' — ';

    const brandSub = this.doc.createElement('span');
    brandSub.className = 'ge-brand-sub';
    brandSub.textContent = 'Platform & Controls';

    title.append(brandName, brandSep, brandSub);

    const showSlice = Boolean(options.showSliceControls);

    const headerActions = this.doc.createElement('div');
    headerActions.className = 'ge-header-actions';

    const resumeBtn = this.doc.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'ge-btn ge-btn--primary';
    resumeBtn.setAttribute('data-action', 'resume');
    resumeBtn.textContent = 'Resume Game';
    resumeBtn.addEventListener('click', () => this.resume());
    this.resumeBtn = resumeBtn;

    headerActions.appendChild(resumeBtn);
    if (showSlice || options.onRestartRequested !== undefined) {
      const restartBtn = this.doc.createElement('button');
      restartBtn.type = 'button';
      restartBtn.className = 'ge-btn ge-btn--danger';
      restartBtn.setAttribute('data-action', 'restart');
      restartBtn.textContent = SLICE_STRINGS.pause.restart;
      restartBtn.addEventListener('click', () => {
        options.onRestartRequested?.();
        this.resume();
      });
      headerActions.appendChild(restartBtn);
    }
    header.append(title, headerActions);

    this.badgeStrip = this.doc.createElement('div');
    this.badgeStrip.className = 'ge-badge-strip';

    // Audio Bus Section
    const audioHeading = this.doc.createElement('div');
    audioHeading.className = 'ge-section-title';
    audioHeading.textContent = 'Audio Priority Buses';

    const audioBox = this.doc.createElement('div');
    audioBox.className = 'ge-audio-grid';
    for (const bus of AUDIO_BUS_CONTROLS) {
      const row = this.doc.createElement('label');
      row.className = 'ge-slider-row';

      const nameSpan = this.doc.createElement('span');
      nameSpan.textContent = bus.label;

      const defaultPct = Math.round(bus.defaultGain * 100);
      const pctSpan = this.doc.createElement('span');
      pctSpan.setAttribute('aria-hidden', 'true');
      pctSpan.textContent = `${defaultPct}%`;

      const slider = this.doc.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '100';
      slider.value = String(defaultPct);
      slider.setAttribute('aria-valuetext', `${defaultPct}%`);
      slider.setAttribute('data-bus-id', String(bus.busId));
      slider.addEventListener('input', () => {
        const pct = Number(slider.value);
        pctSpan.textContent = `${pct}%`;
        slider.setAttribute('aria-valuetext', `${pct}%`);
        this.onAudioBusGainChange?.(bus.busId, pct / 100);
      });

      row.append(nameSpan, slider, pctSpan);
      audioBox.appendChild(row);
    }

    // Mouse Look Sensitivity & Invert-Y Row
    const mouseRow = this.doc.createElement('div');
    mouseRow.className = 'ge-mouse-row';

    const sensLabel = this.doc.createElement('label');
    sensLabel.className = 'ge-slider-row';
    const sensName = this.doc.createElement('span');
    sensName.textContent = 'Mouse Sensitivity';
    const initSens = Math.max(
      0.2,
      Math.min(3.0, Number.isFinite(options.initialMouseSensitivity) ? options.initialMouseSensitivity! : 1.0),
    );
    const initSensPct = Math.round(initSens * 100);
    const sensValSpan = this.doc.createElement('span');
    sensValSpan.setAttribute('aria-hidden', 'true');
    sensValSpan.textContent = `${initSens.toFixed(2)}x`;
    const sensSlider = this.doc.createElement('input');
    sensSlider.type = 'range';
    sensSlider.min = '20';
    sensSlider.max = '300';
    sensSlider.step = '5';
    sensSlider.value = String(initSensPct);
    sensSlider.setAttribute('data-setting', 'mouse-sensitivity');
    sensSlider.setAttribute('aria-valuetext', `${initSens.toFixed(2)}x`);
    sensSlider.addEventListener('input', () => {
      const nextSens = Number(sensSlider.value) / 100;
      sensValSpan.textContent = `${nextSens.toFixed(2)}x`;
      sensSlider.setAttribute('aria-valuetext', `${nextSens.toFixed(2)}x`);
      this.onMouseSensitivityChange?.(nextSens);
    });
    sensLabel.append(sensName, sensSlider, sensValSpan);

    const invertLabel = this.doc.createElement('label');
    invertLabel.className = 'ge-checkbox-row';
    const invertBox = this.doc.createElement('input');
    invertBox.type = 'checkbox';
    invertBox.checked = Boolean(options.initialInvertY);
    invertBox.setAttribute('data-setting', 'invert-y');
    invertBox.addEventListener('change', () => {
      this.onInvertYChange?.(invertBox.checked);
    });
    const invertText = this.doc.createElement('span');
    invertText.textContent = 'Invert Y';
    invertLabel.append(invertBox, invertText);

    mouseRow.append(sensLabel, invertLabel);

    // Optional Difficulty & Accessibility Section (only rendered when handlers/options or showSliceControls are provided)
    const makeToggle = (
      setting: string,
      label: string,
      initial: boolean,
      onChange?: (val: boolean) => void,
    ): HTMLLabelElement => {
      const lbl = this.doc.createElement('label');
      lbl.className = 'ge-checkbox-row';
      const box = this.doc.createElement('input');
      box.type = 'checkbox';
      box.checked = initial;
      box.setAttribute('data-setting', setting);
      box.addEventListener('change', () => onChange?.(box.checked));
      const txt = this.doc.createElement('span');
      txt.textContent = label;
      lbl.append(box, txt);
      return lbl;
    };

    const a11yControls: HTMLElement[] = [];

    if (
      showSlice ||
      options.onDifficultyChange !== undefined ||
      options.initialDifficulty !== undefined
    ) {
      const diffLabel = this.doc.createElement('label');
      diffLabel.className = 'ge-checkbox-row';
      const diffName = this.doc.createElement('span');
      diffName.textContent = SLICE_STRINGS.pause.difficultyLabel;
      const diffSelect = this.doc.createElement('select');
      diffSelect.className = 'ge-select';
      diffSelect.setAttribute('data-setting', 'difficulty');
      for (const key of ['story', 'normal', 'stress', 'mobile'] as const) {
        const opt = this.doc.createElement('option');
        opt.value = key;
        opt.textContent = SLICE_STRINGS.difficulties[key];
        diffSelect.appendChild(opt);
      }
      diffSelect.value = options.initialDifficulty ?? 'normal';
      diffSelect.addEventListener('change', () => {
        options.onDifficultyChange?.(diffSelect.value as SliceDifficulty);
      });
      diffLabel.append(diffName, diffSelect);
      a11yControls.push(diffLabel);
    }

    if (
      showSlice ||
      options.onReduceEffectsChange !== undefined ||
      options.initialReduceEffects !== undefined
    ) {
      a11yControls.push(
        makeToggle(
          'reduce-effects',
          SLICE_STRINGS.pause.reduceEffects,
          Boolean(options.initialReduceEffects),
          options.onReduceEffectsChange,
        ),
      );
    }

    if (
      showSlice ||
      options.onAutoFireChange !== undefined ||
      options.initialAutoFire !== undefined
    ) {
      a11yControls.push(
        makeToggle(
          'auto-fire',
          SLICE_STRINGS.pause.autoFire,
          Boolean(options.initialAutoFire),
          options.onAutoFireChange,
        ),
      );
    }

    if (
      showSlice ||
      options.onAimAssistChange !== undefined ||
      options.initialAimAssist !== undefined
    ) {
      a11yControls.push(
        makeToggle(
          'aim-assist',
          SLICE_STRINGS.pause.aimAssist,
          Boolean(options.initialAimAssist),
          options.onAimAssistChange,
        ),
      );
    }

    if (
      showSlice ||
      options.onCaptionScaleChange !== undefined ||
      options.initialCaptionScale !== undefined
    ) {
      const captionLabel = this.doc.createElement('label');
      captionLabel.className = 'ge-checkbox-row';
      const captionName = this.doc.createElement('span');
      captionName.textContent = SLICE_STRINGS.pause.captionScale;
      const captionSelect = this.doc.createElement('select');
      captionSelect.className = 'ge-select';
      captionSelect.setAttribute('data-setting', 'caption-scale');
      for (const [val, txt] of [
        ['sm', 'Small (15px)'],
        ['md', 'Medium (18px)'],
        ['lg', 'Large (22px)'],
      ] as const) {
        const opt = this.doc.createElement('option');
        opt.value = val;
        opt.textContent = txt;
        captionSelect.appendChild(opt);
      }
      captionSelect.value = options.initialCaptionScale ?? 'md';
      captionSelect.addEventListener('change', () => {
        options.onCaptionScaleChange?.(captionSelect.value as CaptionScale);
      });
      captionLabel.append(captionName, captionSelect);
      a11yControls.push(captionLabel);
    }

    // Physical Scancode Keybind Remapper Section
    const keyHeading = this.doc.createElement('div');
    keyHeading.className = 'ge-section-title';
    keyHeading.textContent = 'Physical Scancode Keybinds (Layout-Independent)';

    this.keybindContainer = this.doc.createElement('div');
    this.keybindContainer.className = 'ge-grid';

    this.liveStatus = this.doc.createElement('div');
    this.liveStatus.className = 'ge-sr-only';
    this.liveStatus.setAttribute('role', 'status');
    this.liveStatus.setAttribute('aria-live', 'polite');
    this.liveStatus.setAttribute('aria-atomic', 'true');

    // Tier-2 Opt-In WebHID Section
    const hidHeading = this.doc.createElement('div');
    hidHeading.className = 'ge-section-title';
    hidHeading.textContent = 'Pro Peripherals (Opt-In Tier 2)';

    this.webHidBtn = this.doc.createElement('button');
    this.webHidBtn.type = 'button';
    this.webHidBtn.className = 'ge-btn';
    this.webHidBtn.setAttribute('data-action', 'connect-webhid');
    this.webHidBtn.addEventListener('click', () => {
      if (this.disposed || this.webHidConnecting || !this.onConnectWebHidRequested) return;
      this.webHidConnecting = true;
      void this.onConnectWebHidRequested()
        .then((connected) => {
          if (!this.disposed) {
            this.updatePlatformStatus({ ...this.status, webHidConnected: connected });
          }
        })
        .catch(() => {
          if (!this.disposed) {
            this.updatePlatformStatus({ ...this.status, webHidConnected: false });
          }
        })
        .finally(() => {
          this.webHidConnecting = false;
        });
    });

    const cardChildren: HTMLElement[] = [
      header,
      this.badgeStrip,
      audioHeading,
      audioBox,
      mouseRow,
    ];
    if (a11yControls.length > 0) {
      const a11yHeading = this.doc.createElement('div');
      a11yHeading.className = 'ge-section-title';
      a11yHeading.textContent = SLICE_STRINGS.pause.accessibilityHeading;

      const a11yGrid = this.doc.createElement('div');
      a11yGrid.className = 'ge-a11y-grid';
      a11yGrid.append(...a11yControls);
      cardChildren.push(a11yHeading, a11yGrid);
    }
    cardChildren.push(
      keyHeading,
      this.keybindContainer,
      this.liveStatus,
      hidHeading,
      this.webHidBtn,
    );
    if (options.onExportBugReport) {
      const exportBugBtn = this.doc.createElement('button');
      exportBugBtn.type = 'button';
      exportBugBtn.className = 'ge-btn';
      exportBugBtn.setAttribute('data-action', 'export-bug-report');
      exportBugBtn.textContent = 'Export Bug Bundle';
      exportBugBtn.addEventListener('click', () => {
        void options.onExportBugReport?.();
      });
      cardChildren.push(exportBugBtn);
    }
    card.append(...cardChildren);
    this.scrim.appendChild(card);
    this.doc.addEventListener('keydown', this.boundModalKeyListener);
    this.root.appendChild(this.scrim);

    this.renderStatusBadges();
    this.renderKeybindRows();
    this.setPausedState(Boolean(options.initialPaused), false);

    // Push initial UI bus mixer gains to DSP so runtime mix matches displayed slider values from Frame 0.
    for (const bus of AUDIO_BUS_CONTROLS) {
      this.onAudioBusGainChange?.(bus.busId, bus.defaultGain);
    }
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public pause(): void {
    this.setPausedState(true, true);
  }

  public resume(): void {
    this.cancelPendingRemap();
    this.setPausedState(false, true);
  }

  public togglePause(): boolean {
    if (this.paused) {
      this.resume();
    } else {
      this.pause();
    }
    return this.paused;
  }

  public updatePlatformStatus(next: PlatformStatusSummary): void {
    this.status = next;
    this.renderStatusBadges();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const wasPaused = this.paused;
    const prevFocus = this.previouslyFocused;
    this.previouslyFocused = null;
    this.cancelPendingRemap();
    this.doc.removeEventListener('keydown', this.boundModalKeyListener);
    if (wasPaused && prevFocus && prevFocus.isConnected) {
      prevFocus.focus?.();
    }
    this.scrim.remove();
    this.root.classList.remove('ge-ui-root');
    this.releaseSharedStyles();
  }

  private setPausedState(nextPaused: boolean, emitCallback: boolean): void {
    const wasPaused = this.paused;
    this.paused = nextPaused;

    if (nextPaused && !wasPaused) {
      const active = this.doc.activeElement;
      if (active instanceof HTMLElement && !this.scrim.contains(active)) {
        this.previouslyFocused = active;
      }
      this.scrim.setAttribute('data-open', 'true');
      this.scrim.setAttribute('aria-hidden', 'false');
      this.resumeBtn.focus?.();
    } else if (!nextPaused && wasPaused) {
      // Move focus OUT of the dialog BEFORE setting `aria-hidden="true"` (Chromium 130+ WAI-ARIA compliance)
      const prev = this.previouslyFocused;
      this.previouslyFocused = null;
      if (prev && prev.isConnected) {
        prev.focus?.();
      }
      const activeAfterRestore = this.doc.activeElement;
      if (activeAfterRestore instanceof HTMLElement && this.scrim.contains(activeAfterRestore)) {
        activeAfterRestore.blur?.();
      }
      this.scrim.setAttribute('data-open', 'false');
      this.scrim.setAttribute('aria-hidden', 'true');
    } else {
      this.scrim.setAttribute('data-open', nextPaused ? 'true' : 'false');
      this.scrim.setAttribute('aria-hidden', nextPaused ? 'false' : 'true');
    }

    if (emitCallback && wasPaused !== nextPaused) {
      this.onPauseChange?.(nextPaused);
    }
  }

  private cancelPendingRemap(): void {
    if (this.listeningActionId !== null) {
      this.listeningActionId = null;
      this.doc.defaultView?.removeEventListener('keydown', this.boundRemapKeyListener, true);
      this.renderKeybindRows();
    }
  }

  private renderStatusBadges(): void {
    this.badgeStrip.replaceChildren();
    const badges: Array<{ readonly text: string; readonly accent?: 'amber' }> = [
      {
        text:
          this.status.graphicsBackend === 'webgpu'
            ? 'GPU: WebGPU (SSBO)'
            : 'GPU: WebGL 2 (DataTexture)',
      },
      {
        text:
          this.status.threadingMode === 'mode-a-worker-sab'
            ? 'Topology: Mode A (Worker + SAB)'
            : 'Topology: Mode B (MainThread + Pool)',
      },
      {
        text:
          this.status.simdTier === 'relaxed-simd' ? 'Wasm: Relaxed-SIMD' : 'Wasm: IEEE SIMD128',
      },
      {
        text: 'Desktop & Mobile',
        accent: 'amber',
      },
    ];

    for (const badge of badges) {
      const span = this.doc.createElement('span');
      span.className = badge.accent === 'amber' ? 'ge-badge ge-badge--amber' : 'ge-badge';
      span.textContent = badge.text;
      this.badgeStrip.appendChild(span);
    }

    if (!this.status.webHidAvailable) {
      this.webHidBtn.disabled = true;
      this.webHidBtn.textContent = 'DualSense WebHID Unavailable (Chromium Only)';
    } else if (this.status.webHidConnected) {
      this.webHidBtn.disabled = false;
      this.webHidBtn.textContent = 'DualSense Adaptive Triggers Active';
    } else {
      this.webHidBtn.disabled = false;
      this.webHidBtn.textContent = 'Pair DualSense Adaptive Triggers (WebHID)';
    }
  }

  private announceLiveStatus(message: string): void {
    this.liveStatus.textContent = message;
  }

  private renderKeybindRows(focusActionId?: InputActionId): void {
    this.keybindContainer.replaceChildren();
    let buttonToFocus: HTMLButtonElement | null = null;
    for (const binding of this.keybinds.listBindings()) {
      const item = this.doc.createElement('div');
      item.className = 'ge-keybind-item';

      const label = this.doc.createElement('span');
      label.textContent = binding.label;

      const btn = this.doc.createElement('button');
      btn.type = 'button';
      btn.className = 'ge-btn';
      btn.setAttribute('data-rebind-action', String(binding.actionId));
      const isListening = this.listeningActionId === binding.actionId;
      btn.setAttribute('data-listening', isListening ? 'true' : 'false');
      const boundText = binding.primaryCode || 'Unbound';
      btn.textContent = isListening ? 'Press key...' : boundText;
      btn.setAttribute(
        'aria-label',
        isListening
          ? `${binding.label}: listening for key, press Escape to cancel`
          : `${binding.label}: ${boundText}`,
      );

      if (focusActionId === binding.actionId) {
        buttonToFocus = btn;
      }

      btn.addEventListener('click', () => {
        this.cancelPendingRemap();
        this.listeningActionId = binding.actionId;
        this.announceLiveStatus(
          `Listening for key for ${binding.label}. Press Escape to cancel.`,
        );
        this.renderKeybindRows(binding.actionId);
        this.doc.defaultView?.addEventListener('keydown', this.boundRemapKeyListener, true);
      });

      item.append(label, btn);
      this.keybindContainer.appendChild(item);
    }
    if (buttonToFocus && this.paused) {
      buttonToFocus.focus?.();
    }
  }

  private injectStylesOnce(): void {
    acquireSharedStyles(this.doc, this.cspNonce);
  }

  private releaseSharedStyles(): void {
    releaseSharedStyles(this.doc);
  }
}
