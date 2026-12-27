import { SLICE_FLAG_BOSS_ENRAGED, SLICE_FLAG_BOSS_VULNERABLE } from '@gerry-engine/abi';
import {
  type CaptionScale,
  SLICE_STRINGS,
} from './slice-strings';
import { acquireSharedStyles, releaseSharedStyles } from './style-manager';

export interface GameHudState {
  readonly phase: number;
  readonly hp: number;
  readonly hpMax: number;
  readonly score: number;
  readonly bulletsAlive: number;
  readonly pulseCdS: number;
  readonly dashCdS: number;
  readonly bossHp: number;
  readonly bossHpMax: number;
  readonly flags: number;
  readonly objectiveText?: string;
}

export interface GameHudOptions {
  readonly mountNode: HTMLElement;
  readonly cspNonce?: string;
  readonly reduceEffects?: boolean;
}

const INT_FORMAT = new Intl.NumberFormat('en-US');

/**
 * Tier-1 DOM HUD (`contain: strict`, dirty-checked, zero inline styles).
 * Displays HP, Pulse/Dash cooldowns, live bullet counter, boss bar, low-HP vignette, and damage ticks.
 */
export class GameHud {
  private readonly doc: Document;
  private readonly root: HTMLElement;
  private readonly container: HTMLDivElement;
  private readonly hpProgress: HTMLProgressElement;
  private readonly hpText: HTMLSpanElement;
  private readonly pulseBox: HTMLDivElement;
  private readonly pulseText: HTMLSpanElement;
  private readonly pulseProgress: HTMLProgressElement;
  private readonly dashBox: HTMLDivElement;
  private readonly dashText: HTMLSpanElement;
  private readonly dashProgress: HTMLProgressElement;
  private readonly bulletsValue: HTMLSpanElement;
  private readonly scoreValue: HTMLSpanElement;
  private readonly objectiveEl: HTMLDivElement;
  private readonly bossWrap: HTMLDivElement;
  private readonly bossProgress: HTMLProgressElement;
  private readonly bossValueText: HTMLSpanElement;
  private readonly lowHpVignette: HTMLDivElement;
  private readonly dmgTicks: Record<'n' | 'e' | 's' | 'w', HTMLDivElement>;

  private reduceEffects = false;
  private visible = true;
  private disposed = false;

  // Cached values to skip redundant DOM mutations when state hasn't changed
  private prevHp = -1;
  private prevHpMax = -1;
  private prevScore = -1;
  private prevBullets = -1;
  private prevPulseText = '';
  private prevDashText = '';
  private prevObjective = '';
  private prevBossActive = false;
  private prevBossHp = -1;
  private prevBossHpMax = -1;
  private prevBossState = '';
  private prevLowHp = false;
  private tickTimers: Partial<Record<'n' | 'e' | 's' | 'w', ReturnType<typeof setTimeout>>> = {};

  public constructor(options: GameHudOptions) {
    this.root = options.mountNode;
    this.doc = options.mountNode.ownerDocument;
    this.reduceEffects = Boolean(options.reduceEffects);
    acquireSharedStyles(this.doc, options.cspNonce);
    this.root.classList.add('ge-ui-root');

    this.container = this.doc.createElement('div');
    this.container.className = 'ge-hud-layer';
    this.container.setAttribute('data-visible', 'true');
    this.container.setAttribute('data-reduced-effects', this.reduceEffects ? 'true' : 'false');

    // Low-HP vignette + 4 directional damage ticks
    this.lowHpVignette = this.doc.createElement('div');
    this.lowHpVignette.className = 'ge-low-hp-vignette';
    this.lowHpVignette.setAttribute('data-active', 'false');
    this.container.appendChild(this.lowHpVignette);

    const makeTick = (dir: 'n' | 'e' | 's' | 'w'): HTMLDivElement => {
      const el = this.doc.createElement('div');
      el.className = 'ge-dmg-tick';
      el.setAttribute('data-dir', dir);
      el.setAttribute('data-active', 'false');
      this.container.appendChild(el);
      return el;
    };
    this.dmgTicks = {
      n: makeTick('n'),
      e: makeTick('e'),
      s: makeTick('s'),
      w: makeTick('w'),
    };

    // Boss Bar
    this.bossWrap = this.doc.createElement('div');
    this.bossWrap.className = 'ge-hud-boss-wrap';
    this.bossWrap.setAttribute('data-active', 'false');
    this.bossWrap.setAttribute('data-state', 'normal');
    const bossLabelRow = this.doc.createElement('div');
    bossLabelRow.className = 'ge-hud-boss-label';
    const bossName = this.doc.createElement('span');
    bossName.textContent = SLICE_STRINGS.hud.bossName;
    this.bossValueText = this.doc.createElement('span');
    bossLabelRow.append(bossName, this.bossValueText);
    this.bossProgress = this.doc.createElement('progress');
    this.bossProgress.className = 'ge-progress ge-progress--boss';
    this.bossProgress.max = 100;
    this.bossProgress.value = 0;
    this.bossWrap.append(bossLabelRow, this.bossProgress);

    // Objective banner
    this.objectiveEl = this.doc.createElement('div');
    this.objectiveEl.className = 'ge-hud-objective';
    this.objectiveEl.setAttribute('data-hud', 'objective');

    // Stats pill (live bullets + score)
    const statsPill = this.doc.createElement('div');
    statsPill.className = 'ge-hud-stats-pill';

    const bulletsGroup = this.doc.createElement('div');
    const bulletsLbl = this.doc.createElement('span');
    bulletsLbl.className = 'ge-hud-stat-label';
    bulletsLbl.textContent = SLICE_STRINGS.hud.bulletsLabel;
    this.bulletsValue = this.doc.createElement('span');
    this.bulletsValue.className = 'ge-hud-bullets-value';
    this.bulletsValue.setAttribute('data-hud', 'bullets');
    this.bulletsValue.textContent = '0';
    bulletsGroup.append(bulletsLbl, this.bulletsValue);

    const scoreGroup = this.doc.createElement('div');
    const scoreLbl = this.doc.createElement('span');
    scoreLbl.className = 'ge-hud-stat-label';
    scoreLbl.textContent = SLICE_STRINGS.hud.scoreLabel;
    this.scoreValue = this.doc.createElement('span');
    this.scoreValue.className = 'ge-hud-stat-value';
    this.scoreValue.setAttribute('data-hud', 'score');
    this.scoreValue.textContent = '0';
    scoreGroup.append(scoreLbl, this.scoreValue);
    statsPill.append(bulletsGroup, scoreGroup);

    // Bottom-left HP + Cooldowns
    const bottomBar = this.doc.createElement('div');
    bottomBar.className = 'ge-hud-bottom-bar';

    const hpRow = this.doc.createElement('div');
    hpRow.className = 'ge-hud-hp-row';
    const hpLbl = this.doc.createElement('span');
    hpLbl.textContent = SLICE_STRINGS.hud.hpLabel;
    this.hpText = this.doc.createElement('span');
    this.hpText.setAttribute('data-hud', 'hp');
    this.hpText.textContent = '100 / 100';
    hpRow.append(hpLbl, this.hpText);

    this.hpProgress = this.doc.createElement('progress');
    this.hpProgress.className = 'ge-progress ge-progress--hp';
    this.hpProgress.max = 100;
    this.hpProgress.value = 100;

    const cdGrid = this.doc.createElement('div');
    cdGrid.className = 'ge-hud-cooldowns';

    this.pulseBox = this.doc.createElement('div');
    this.pulseBox.className = 'ge-hud-cd-box';
    this.pulseBox.setAttribute('data-ready', 'true');
    const pulseRow = this.doc.createElement('div');
    pulseRow.className = 'ge-hud-hp-row';
    const pulseLbl = this.doc.createElement('span');
    pulseLbl.textContent = SLICE_STRINGS.hud.pulseLabel;
    this.pulseText = this.doc.createElement('span');
    this.pulseText.setAttribute('data-hud', 'pulse-cd');
    this.pulseText.textContent = SLICE_STRINGS.hud.ready;
    pulseRow.append(pulseLbl, this.pulseText);
    this.pulseProgress = this.doc.createElement('progress');
    this.pulseProgress.className = 'ge-progress ge-progress--cd';
    this.pulseProgress.max = 8;
    this.pulseProgress.value = 8;
    this.pulseBox.append(pulseRow, this.pulseProgress);

    this.dashBox = this.doc.createElement('div');
    this.dashBox.className = 'ge-hud-cd-box';
    this.dashBox.setAttribute('data-ready', 'true');
    const dashRow = this.doc.createElement('div');
    dashRow.className = 'ge-hud-hp-row';
    const dashLbl = this.doc.createElement('span');
    dashLbl.textContent = SLICE_STRINGS.hud.dashLabel;
    this.dashText = this.doc.createElement('span');
    this.dashText.setAttribute('data-hud', 'dash-cd');
    this.dashText.textContent = SLICE_STRINGS.hud.ready;
    dashRow.append(dashLbl, this.dashText);
    this.dashProgress = this.doc.createElement('progress');
    this.dashProgress.className = 'ge-progress ge-progress--cd';
    this.dashProgress.max = 1.2;
    this.dashProgress.value = 1.2;
    this.dashBox.append(dashRow, this.dashProgress);

    cdGrid.append(this.pulseBox, this.dashBox);
    bottomBar.append(hpRow, this.hpProgress, cdGrid);

    this.container.append(this.bossWrap, this.objectiveEl, statsPill, bottomBar);
    this.root.appendChild(this.container);
  }

  public setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.container.setAttribute('data-visible', visible ? 'true' : 'false');
  }

  public setReduceEffects(reduced: boolean): void {
    if (this.reduceEffects === reduced) return;
    this.reduceEffects = reduced;
    this.container.setAttribute('data-reduced-effects', reduced ? 'true' : 'false');
    if (reduced) {
      for (const dir of ['n', 'e', 's', 'w'] as const) {
        this.dmgTicks[dir].setAttribute('data-active', 'false');
      }
    }
  }

  /** Flashes a directional damage indicator on the screen edge (`'n' | 'e' | 's' | 'w'`). */
  public triggerDamageTick(direction: 'n' | 'e' | 's' | 'w', durationMs = 260): void {
    if (this.disposed || this.reduceEffects) return;
    const el = this.dmgTicks[direction];
    el.setAttribute('data-active', 'true');
    const prev = this.tickTimers[direction];
    if (prev !== undefined) clearTimeout(prev);
    this.tickTimers[direction] = setTimeout(() => {
      this.tickTimers[direction] = undefined;
      if (!this.disposed) {
        el.setAttribute('data-active', 'false');
      }
    }, durationMs);
  }

  /** Triggers a directional damage tick from a world-space / relative `(dx, dz)` vector. */
  public triggerDamageFromDelta(dx: number, dz: number): void {
    if (Math.abs(dx) >= Math.abs(dz)) {
      this.triggerDamageTick(dx >= 0 ? 'e' : 'w');
    } else {
      this.triggerDamageTick(dz >= 0 ? 's' : 'n');
    }
  }

  public update(state: GameHudState): void {
    if (this.disposed) return;

    const hpMax = Math.max(1, Math.round(state.hpMax));
    const hp = Math.max(0, Math.min(hpMax, Math.round(state.hp)));
    if (hp !== this.prevHp || hpMax !== this.prevHpMax) {
      this.prevHp = hp;
      this.prevHpMax = hpMax;
      this.hpProgress.max = hpMax;
      this.hpProgress.value = hp;
      this.hpText.textContent = `${hp} / ${hpMax}`;
    }

    const lowHp = hp > 0 && hp / hpMax <= 0.25;
    if (lowHp !== this.prevLowHp) {
      this.prevLowHp = lowHp;
      this.lowHpVignette.setAttribute('data-active', lowHp ? 'true' : 'false');
    }

    const bullets = Math.max(0, Math.round(state.bulletsAlive));
    if (bullets !== this.prevBullets) {
      this.prevBullets = bullets;
      this.bulletsValue.textContent = INT_FORMAT.format(bullets);
    }

    const score = Math.max(0, Math.round(state.score));
    if (score !== this.prevScore) {
      this.prevScore = score;
      this.scoreValue.textContent = INT_FORMAT.format(score);
    }

    const pulseReady = state.pulseCdS <= 0.01;
    const pulseTxt = pulseReady ? SLICE_STRINGS.hud.ready : `${state.pulseCdS.toFixed(1)}s`;
    if (pulseTxt !== this.prevPulseText) {
      this.prevPulseText = pulseTxt;
      this.pulseText.textContent = pulseTxt;
      this.pulseBox.setAttribute('data-ready', pulseReady ? 'true' : 'false');
    }
    this.pulseProgress.value = Math.max(0, Math.min(8, 8 - state.pulseCdS));

    const dashReady = state.dashCdS <= 0.01;
    const dashTxt = dashReady ? SLICE_STRINGS.hud.ready : `${state.dashCdS.toFixed(1)}s`;
    if (dashTxt !== this.prevDashText) {
      this.prevDashText = dashTxt;
      this.dashText.textContent = dashTxt;
      this.dashBox.setAttribute('data-ready', dashReady ? 'true' : 'false');
    }
    this.dashProgress.value = Math.max(0, Math.min(1.2, 1.2 - state.dashCdS));

    const objText =
      state.objectiveText ??
      SLICE_STRINGS.phases[state.phase as keyof typeof SLICE_STRINGS.phases] ??
      '';
    if (objText !== this.prevObjective) {
      this.prevObjective = objText;
      this.objectiveEl.textContent = objText;
    }

    const bossActive = state.bossHpMax > 0 && state.bossHp > 0;
    if (bossActive !== this.prevBossActive) {
      this.prevBossActive = bossActive;
      this.bossWrap.setAttribute('data-active', bossActive ? 'true' : 'false');
    }
    if (bossActive) {
      const bhpMax = Math.max(1, Math.round(state.bossHpMax));
      const bhp = Math.max(0, Math.min(bhpMax, Math.round(state.bossHp)));
      if (bhp !== this.prevBossHp || bhpMax !== this.prevBossHpMax) {
        this.prevBossHp = bhp;
        this.prevBossHpMax = bhpMax;
        this.bossProgress.max = bhpMax;
        this.bossProgress.value = bhp;
        this.bossValueText.textContent = `${bhp} / ${bhpMax}`;
      }
      const bossState =
        (state.flags & SLICE_FLAG_BOSS_ENRAGED) !== 0
          ? 'enraged'
          : (state.flags & SLICE_FLAG_BOSS_VULNERABLE) !== 0
            ? 'vulnerable'
            : 'normal';
      if (bossState !== this.prevBossState) {
        this.prevBossState = bossState;
        this.bossWrap.setAttribute('data-state', bossState);
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const dir of ['n', 'e', 's', 'w'] as const) {
      const t = this.tickTimers[dir];
      if (t !== undefined) clearTimeout(t);
    }
    this.container.remove();
    releaseSharedStyles(this.doc);
  }
}

export interface CaptionBoxOptions {
  readonly mountNode: HTMLElement;
  readonly initialScale?: CaptionScale;
  readonly cspNonce?: string;
}

/** Accessible bottom-center caption box for audio/combat cues (`role="status"`, `aria-live="polite"`). */
export class CaptionBox {
  private readonly doc: Document;
  private readonly box: HTMLDivElement;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  public constructor(options: CaptionBoxOptions) {
    this.doc = options.mountNode.ownerDocument;
    acquireSharedStyles(this.doc, options.cspNonce);
    options.mountNode.classList.add('ge-ui-root');

    this.box = this.doc.createElement('div');
    this.box.className = 'ge-caption-box';
    this.box.setAttribute('role', 'status');
    this.box.setAttribute('aria-live', 'polite');
    this.box.setAttribute('aria-atomic', 'true');
    this.box.setAttribute('data-visible', 'false');
    this.box.setAttribute('data-scale', options.initialScale ?? 'md');
    options.mountNode.appendChild(this.box);
  }

  public show(text: string, durationMs = 2600): void {
    if (this.disposed) return;
    if (this.hideTimer !== null) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (!text) {
      this.clear();
      return;
    }
    this.box.textContent = text;
    this.box.setAttribute('data-visible', 'true');
    if (durationMs > 0 && Number.isFinite(durationMs)) {
      this.hideTimer = setTimeout(() => {
        this.hideTimer = null;
        this.clear();
      }, durationMs);
    }
  }

  public clear(): void {
    if (this.disposed) return;
    if (this.hideTimer !== null) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.box.setAttribute('data-visible', 'false');
    this.box.textContent = '';
  }

  public setScale(scale: CaptionScale): void {
    this.box.setAttribute('data-scale', scale);
  }

  public isVisible(): boolean {
    return this.box.getAttribute('data-visible') === 'true';
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.hideTimer !== null) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.box.remove();
    releaseSharedStyles(this.doc);
  }
}

export interface SoundRadarOptions {
  readonly mountNode: HTMLElement;
  readonly enabled?: boolean;
  readonly cspNonce?: string;
}

/**
 * 8-sector directional sound radar (`ge-sound-radar`) conveying occluded/open acoustic direction
 * visually so zero gameplay-critical information is audio-only.
 */
export class SoundRadar {
  private readonly doc: Document;
  private readonly container: HTMLDivElement;
  private readonly sectors: HTMLDivElement[] = [];
  private readonly sectorLevels = new Uint8Array(8);
  private enabled: boolean;
  private disposed = false;

  public constructor(options: SoundRadarOptions) {
    this.doc = options.mountNode.ownerDocument;
    this.enabled = options.enabled ?? true;
    acquireSharedStyles(this.doc, options.cspNonce);
    options.mountNode.classList.add('ge-ui-root');

    this.container = this.doc.createElement('div');
    this.container.className = 'ge-sound-radar';
    this.container.setAttribute('role', 'region');
    this.container.setAttribute('aria-label', SLICE_STRINGS.hud.radarAriaLabel);
    this.container.setAttribute('data-enabled', this.enabled ? 'true' : 'false');

    for (let i = 0; i < 8; i++) {
      const sector = this.doc.createElement('div');
      sector.className = 'ge-radar-sector';
      sector.setAttribute('data-sector', String(i));
      sector.setAttribute('data-level', '0');
      this.sectors.push(sector);
      this.container.appendChild(sector);
    }

    options.mountNode.appendChild(this.container);
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.container.setAttribute('data-enabled', enabled ? 'true' : 'false');
    if (!enabled) this.clear();
  }

  /**
   * Updates one radar sector from an azimuth in radians (`0 = front`, `+PI/2 = right`, `PI = back`, `-PI/2 = left`)
   * and level `0..3` (`0=off, 1=muffled/occluded, 2=obstructed, 3=clear/open`).
   */
  public setAzimuthCue(azimuthRad: number, level: 0 | 1 | 2 | 3): void {
    if (this.disposed || !this.enabled || !Number.isFinite(azimuthRad)) return;
    const twoPi = Math.PI * 2;
    const wrapped = ((azimuthRad % twoPi) + twoPi) % twoPi;
    const sectorIdx = Math.round((wrapped / twoPi) * 8) & 7;
    if (this.sectorLevels[sectorIdx] !== level) {
      this.sectorLevels[sectorIdx] = level;
      this.sectors[sectorIdx]!.setAttribute('data-level', String(level));
    }
  }

  public clear(): void {
    for (let i = 0; i < 8; i++) {
      if (this.sectorLevels[i] !== 0) {
        this.sectorLevels[i] = 0;
        this.sectors[i]!.setAttribute('data-level', '0');
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.container.remove();
    releaseSharedStyles(this.doc);
  }
}
