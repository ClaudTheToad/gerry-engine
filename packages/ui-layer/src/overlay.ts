import { AudioBusId, type InputActionId } from '@3engine/abi';
import type { KeybindRegistry } from '@3engine/platform-input';
import { TIER1_COMPOSITOR_CSS } from './styles';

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
  readonly onPauseChange?: (paused: boolean) => void;
  readonly onAudioBusGainChange?: (busId: number, linearGain: number) => void;
  readonly onConnectWebHidRequested?: () => Promise<boolean>;
}

interface BusControlEntry {
  readonly busId: number;
  readonly label: string;
  readonly defaultGain: number;
}

const AUDIO_BUS_CONTROLS: readonly BusControlEntry[] = [
  { busId: AudioBusId.Dialogue, label: 'Dialogue (P0)', defaultGain: 1.0 },
  { busId: AudioBusId.Critical, label: 'Critical Cues (P1)', defaultGain: 1.0 },
  { busId: AudioBusId.Combat, label: 'Combat SFX (P2)', defaultGain: 0.9 },
  { busId: AudioBusId.Music, label: 'Adaptive Music (P3)', defaultGain: 0.75 },
  { busId: AudioBusId.Ambience, label: '3D Ambience (P4)', defaultGain: 0.8 },
];

const STYLE_ELEMENT_ID = 'e3-tier1-ui-styles';
const DOCUMENT_STYLE_REF_COUNTS = new WeakMap<Document, number>();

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
  private readonly onConnectWebHidRequested?: () => Promise<boolean>;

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
    if (e.code !== 'Escape') {
      this.keybinds.rebindActionPrimary(targetActionId, e.code);
      this.announceLiveStatus(`Bound ${label} to ${e.code}.`);
    } else {
      this.announceLiveStatus(`Keybind remap for ${label} cancelled.`);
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
    this.onConnectWebHidRequested = options.onConnectWebHidRequested;
    this.status = options.initialStatus ?? {
      graphicsBackend: 'webgpu',
      threadingMode: 'mode-a-worker-sab',
      simdTier: 'simd128',
      webHidAvailable: false,
      webHidConnected: false,
    };

    this.injectStylesOnce();
    this.root.classList.add('e3-ui-root');

    this.scrim = this.doc.createElement('div');
    this.scrim.className = 'e3-pause-scrim';
    this.scrim.setAttribute('role', 'dialog');
    this.scrim.setAttribute('aria-modal', 'true');
    this.scrim.setAttribute('aria-label', 'Engine Settings & Controls');

    const card = this.doc.createElement('div');
    card.className = 'e3-modal-card';

    const header = this.doc.createElement('div');
    header.className = 'e3-header-row';

    const title = this.doc.createElement('h2');
    title.className = 'e3-title';
    title.textContent = '3.engine — Platform & Controls';

    const resumeBtn = this.doc.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'e3-btn';
    resumeBtn.setAttribute('data-action', 'resume');
    resumeBtn.textContent = 'Resume Game';
    resumeBtn.addEventListener('click', () => this.resume());
    this.resumeBtn = resumeBtn;

    header.append(title, resumeBtn);

    this.badgeStrip = this.doc.createElement('div');
    this.badgeStrip.className = 'e3-badge-strip';

    // Audio Bus Section
    const audioHeading = this.doc.createElement('div');
    audioHeading.className = 'e3-section-title';
    audioHeading.textContent = 'Audio Priority Buses';

    const audioBox = this.doc.createElement('div');
    for (const bus of AUDIO_BUS_CONTROLS) {
      const row = this.doc.createElement('label');
      row.className = 'e3-slider-row';

      const nameSpan = this.doc.createElement('span');
      nameSpan.textContent = bus.label;

      const defaultPct = Math.round(bus.defaultGain * 100);
      const pctSpan = this.doc.createElement('span');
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

    // Physical Scancode Keybind Remapper Section
    const keyHeading = this.doc.createElement('div');
    keyHeading.className = 'e3-section-title';
    keyHeading.textContent = 'Physical Scancode Keybinds (Layout-Independent)';

    this.keybindContainer = this.doc.createElement('div');
    this.keybindContainer.className = 'e3-grid';

    this.liveStatus = this.doc.createElement('div');
    this.liveStatus.className = 'e3-sr-only';
    this.liveStatus.setAttribute('role', 'status');
    this.liveStatus.setAttribute('aria-live', 'polite');
    this.liveStatus.setAttribute('aria-atomic', 'true');

    // Tier-2 Opt-In WebHID Section
    const hidHeading = this.doc.createElement('div');
    hidHeading.className = 'e3-section-title';
    hidHeading.textContent = 'Pro Peripherals (Opt-In Tier 2)';

    this.webHidBtn = this.doc.createElement('button');
    this.webHidBtn.type = 'button';
    this.webHidBtn.className = 'e3-btn';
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

    card.append(
      header,
      this.badgeStrip,
      audioHeading,
      audioBox,
      keyHeading,
      this.keybindContainer,
      this.liveStatus,
      hidHeading,
      this.webHidBtn,
    );
    this.scrim.appendChild(card);
    this.doc.addEventListener('keydown', this.boundModalKeyListener);
    this.root.appendChild(this.scrim);

    this.renderStatusBadges();
    this.renderKeybindRows();
    this.setPausedState(Boolean(options.initialPaused), false);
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
    this.cancelPendingRemap();
    this.doc.removeEventListener('keydown', this.boundModalKeyListener);
    this.scrim.remove();
    this.root.classList.remove('e3-ui-root');
    this.previouslyFocused = null;
    this.releaseSharedStyles();
  }

  private setPausedState(nextPaused: boolean, emitCallback: boolean): void {
    const wasPaused = this.paused;
    this.paused = nextPaused;
    this.scrim.setAttribute('data-open', nextPaused ? 'true' : 'false');
    this.scrim.setAttribute('aria-hidden', nextPaused ? 'false' : 'true');

    if (nextPaused && !wasPaused) {
      const active = this.doc.activeElement;
      if (active instanceof HTMLElement && !this.scrim.contains(active)) {
        this.previouslyFocused = active;
      }
      this.resumeBtn.focus?.();
    } else if (!nextPaused && wasPaused) {
      const prev = this.previouslyFocused;
      this.previouslyFocused = null;
      if (prev && prev.isConnected) {
        prev.focus?.();
      }
    }

    if (emitCallback) {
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
    const badges = [
      this.status.graphicsBackend === 'webgpu' ? 'GPU: WebGPU (SSBO)' : 'GPU: WebGL 2 (DataTexture)',
      this.status.threadingMode === 'mode-a-worker-sab'
        ? 'Topology: Mode A (Worker + SAB)'
        : 'Topology: Mode B (MainThread + Pool)',
      this.status.simdTier === 'relaxed-simd' ? 'Wasm: Relaxed-SIMD' : 'Wasm: IEEE SIMD128',
    ];

    for (const text of badges) {
      const span = this.doc.createElement('span');
      span.className = 'e3-badge';
      span.textContent = text;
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
      const label = this.doc.createElement('span');
      label.textContent = binding.label;

      const btn = this.doc.createElement('button');
      btn.type = 'button';
      btn.className = 'e3-btn';
      btn.setAttribute('data-rebind-action', String(binding.actionId));
      const isListening = this.listeningActionId === binding.actionId;
      btn.setAttribute('data-listening', isListening ? 'true' : 'false');
      btn.textContent = isListening
        ? 'Press key...'
        : binding.primaryCode || 'Unbound';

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

      this.keybindContainer.append(label, btn);
    }
    if (buttonToFocus && this.paused) {
      buttonToFocus.focus?.();
    }
  }

  private injectStylesOnce(): void {
    const prevCount = DOCUMENT_STYLE_REF_COUNTS.get(this.doc) ?? 0;
    DOCUMENT_STYLE_REF_COUNTS.set(this.doc, prevCount + 1);
    const existing = this.doc.getElementById(STYLE_ELEMENT_ID);
    if (existing) return;
    const style = this.doc.createElement('style');
    style.id = STYLE_ELEMENT_ID;
    style.textContent = TIER1_COMPOSITOR_CSS;
    this.doc.head.appendChild(style);
  }

  private releaseSharedStyles(): void {
    const prevCount = DOCUMENT_STYLE_REF_COUNTS.get(this.doc) ?? 0;
    const nextCount = Math.max(0, prevCount - 1);
    if (nextCount === 0) {
      DOCUMENT_STYLE_REF_COUNTS.delete(this.doc);
      this.doc.getElementById(STYLE_ELEMENT_ID)?.remove();
    } else {
      DOCUMENT_STYLE_REF_COUNTS.set(this.doc, nextCount);
    }
  }
}
