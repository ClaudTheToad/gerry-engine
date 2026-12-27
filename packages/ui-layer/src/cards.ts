import {
  SLICE_STRINGS,
  type SliceDifficulty,
} from './slice-strings';
import { acquireSharedStyles, releaseSharedStyles } from './style-manager';

export interface TitleCardOptions {
  readonly mountNode: HTMLElement;
  readonly initialDifficulty?: SliceDifficulty;
  readonly initialOpen?: boolean;
  readonly cspNonce?: string;
  readonly onPlay?: (difficulty: SliceDifficulty) => void;
  readonly onWatchRun?: () => void;
  readonly onOpenStressArena?: () => void;
  readonly onOpenSettings?: () => void;
  readonly onDifficultyChange?: (difficulty: SliceDifficulty) => void;
}

let NEXT_CARD_ID = 1;

/** Launch title card (`THE VAULT DOOR`) with Play, Difficulty, Accessibility, Watch Run & Stress link. */
export class TitleCard {
  private readonly doc: Document;
  private readonly scrim: HTMLDivElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly difficultySelect: HTMLSelectElement;
  private openState = false;
  private disposed = false;

  public constructor(options: TitleCardOptions) {
    this.doc = options.mountNode.ownerDocument;
    acquireSharedStyles(this.doc, options.cspNonce);
    options.mountNode.classList.add('ge-ui-root');

    const titleId = `ge-title-card-heading-${NEXT_CARD_ID++}`;
    this.scrim = this.doc.createElement('div');
    this.scrim.className = 'ge-card-scrim';
    this.scrim.setAttribute('role', 'dialog');
    this.scrim.setAttribute('aria-modal', 'true');
    this.scrim.setAttribute('aria-labelledby', titleId);

    const card = this.doc.createElement('div');
    card.className = 'ge-modal-card ge-card-body';

    const heading = this.doc.createElement('h2');
    heading.id = titleId;
    heading.className = 'ge-title';
    heading.textContent = SLICE_STRINGS.title.heading;

    const subtitle = this.doc.createElement('p');
    subtitle.className = 'ge-card-subtitle';
    subtitle.textContent = SLICE_STRINGS.title.subtitle;

    const diffRow = this.doc.createElement('label');
    diffRow.className = 'ge-slider-row';
    const diffLabel = this.doc.createElement('span');
    diffLabel.textContent = SLICE_STRINGS.title.difficultyLabel;
    this.difficultySelect = this.doc.createElement('select');
    this.difficultySelect.className = 'ge-select';
    this.difficultySelect.setAttribute('data-setting', 'title-difficulty');

    for (const key of ['story', 'normal', 'stress', 'mobile'] as const) {
      const opt = this.doc.createElement('option');
      opt.value = key;
      opt.textContent = SLICE_STRINGS.difficulties[key];
      this.difficultySelect.appendChild(opt);
    }
    this.difficultySelect.value = options.initialDifficulty ?? 'normal';
    this.difficultySelect.addEventListener('change', () => {
      options.onDifficultyChange?.(this.difficultySelect.value as SliceDifficulty);
    });
    diffRow.append(diffLabel, this.difficultySelect);

    const actions = this.doc.createElement('div');
    actions.className = 'ge-card-actions';

    this.playBtn = this.doc.createElement('button');
    this.playBtn.type = 'button';
    this.playBtn.className = 'ge-btn ge-btn--primary';
    this.playBtn.setAttribute('data-action', 'play');
    this.playBtn.textContent = SLICE_STRINGS.title.play;
    this.playBtn.addEventListener('click', () => {
      const diff = this.difficultySelect.value as SliceDifficulty;
      this.close();
      options.onPlay?.(diff);
    });

    const a11yBtn = this.doc.createElement('button');
    a11yBtn.type = 'button';
    a11yBtn.className = 'ge-btn';
    a11yBtn.setAttribute('data-action', 'open-accessibility');
    a11yBtn.textContent = SLICE_STRINGS.title.accessibilityTitle;
    a11yBtn.addEventListener('click', () => {
      options.onOpenSettings?.();
    });

    const watchBtn = this.doc.createElement('button');
    watchBtn.type = 'button';
    watchBtn.className = 'ge-btn';
    watchBtn.setAttribute('data-action', 'watch-run');
    watchBtn.textContent = SLICE_STRINGS.title.watchRun;
    watchBtn.addEventListener('click', () => {
      this.close();
      options.onWatchRun?.();
    });

    const stressBtn = this.doc.createElement('button');
    stressBtn.type = 'button';
    stressBtn.className = 'ge-btn';
    stressBtn.setAttribute('data-action', 'stress-arena');
    stressBtn.textContent = SLICE_STRINGS.title.stressArena;
    stressBtn.addEventListener('click', () => {
      options.onOpenStressArena?.();
    });

    actions.append(this.playBtn, a11yBtn, watchBtn, stressBtn);
    card.append(heading, subtitle, diffRow, actions);
    this.scrim.appendChild(card);
    options.mountNode.appendChild(this.scrim);

    if (options.initialOpen ?? true) {
      this.open();
    } else {
      this.close();
    }
  }

  public isOpen(): boolean {
    return this.openState;
  }

  public open(): void {
    if (this.disposed) return;
    this.openState = true;
    this.scrim.setAttribute('data-open', 'true');
    this.scrim.setAttribute('aria-hidden', 'false');
    this.playBtn.focus?.();
  }

  public close(): void {
    if (this.disposed) return;
    this.openState = false;
    const active = this.doc.activeElement;
    if (active instanceof HTMLElement && this.scrim.contains(active)) {
      active.blur?.();
    }
    this.scrim.setAttribute('data-open', 'false');
    this.scrim.setAttribute('aria-hidden', 'true');
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scrim.remove();
    releaseSharedStyles(this.doc);
  }
}

export interface EndCardSummary {
  readonly outcome: 'win' | 'lose' | 'overrun';
  readonly elapsedSeconds: number;
  readonly score: number;
  readonly kills: number;
  readonly bulletsCancelled: number;
}

export interface EndCardOptions {
  readonly mountNode: HTMLElement;
  readonly storageKey?: string;
  readonly cspNonce?: string;
  readonly onRestart?: () => void;
  readonly onCopyResult?: (text: string) => void;
}

const DEFAULT_BEST_SCORE_KEY = 'gerry-engine:slice:best-score';

/** Results card shown on Win / Down / Overrun with localStorage personal-best tracking & copyable summary. */
export class EndCard {
  private readonly doc: Document;
  private readonly storageKey: string;
  private readonly scrim: HTMLDivElement;
  private readonly headingEl: HTMLHeadingElement;
  private readonly timeValEl: HTMLSpanElement;
  private readonly scoreValEl: HTMLSpanElement;
  private readonly bestValEl: HTMLSpanElement;
  private readonly killsValEl: HTMLSpanElement;
  private readonly cancelledValEl: HTMLSpanElement;
  private readonly restartBtn: HTMLButtonElement;
  private readonly copyBtn: HTMLButtonElement;

  private lastSummaryText = '';
  private openState = false;
  private disposed = false;

  public constructor(options: EndCardOptions) {
    this.doc = options.mountNode.ownerDocument;
    this.storageKey = options.storageKey ?? DEFAULT_BEST_SCORE_KEY;
    acquireSharedStyles(this.doc, options.cspNonce);
    options.mountNode.classList.add('ge-ui-root');

    const titleId = `ge-end-card-heading-${NEXT_CARD_ID++}`;
    this.scrim = this.doc.createElement('div');
    this.scrim.className = 'ge-card-scrim';
    this.scrim.setAttribute('role', 'dialog');
    this.scrim.setAttribute('aria-modal', 'true');
    this.scrim.setAttribute('aria-labelledby', titleId);

    const card = this.doc.createElement('div');
    card.className = 'ge-modal-card ge-card-body';

    this.headingEl = this.doc.createElement('h2');
    this.headingEl.id = titleId;
    this.headingEl.className = 'ge-title';
    this.headingEl.textContent = SLICE_STRINGS.end.winHeading;

    const statsGrid = this.doc.createElement('div');
    statsGrid.className = 'ge-end-stats';

    const makeStat = (label: string, key: string): HTMLSpanElement => {
      const box = this.doc.createElement('div');
      box.className = 'ge-end-stat-box';
      const lbl = this.doc.createElement('span');
      lbl.className = 'ge-hud-stat-label';
      lbl.textContent = label;
      const val = this.doc.createElement('span');
      val.className = 'ge-hud-stat-value';
      val.setAttribute('data-end-stat', key);
      val.textContent = '0';
      box.append(lbl, val);
      statsGrid.appendChild(box);
      return val;
    };

    this.timeValEl = makeStat(SLICE_STRINGS.end.timeLabel, 'time');
    this.scoreValEl = makeStat(SLICE_STRINGS.end.scoreLabel, 'score');
    this.bestValEl = makeStat(SLICE_STRINGS.end.bestLabel, 'best');
    this.killsValEl = makeStat(SLICE_STRINGS.end.killsLabel, 'kills');
    this.cancelledValEl = makeStat(SLICE_STRINGS.end.cancelledLabel, 'cancelled');

    const actions = this.doc.createElement('div');
    actions.className = 'ge-card-actions';

    this.restartBtn = this.doc.createElement('button');
    this.restartBtn.type = 'button';
    this.restartBtn.className = 'ge-btn ge-btn--primary';
    this.restartBtn.setAttribute('data-action', 'restart-end');
    this.restartBtn.textContent = SLICE_STRINGS.end.restart;
    this.restartBtn.addEventListener('click', () => {
      this.close();
      options.onRestart?.();
    });

    this.copyBtn = this.doc.createElement('button');
    this.copyBtn.type = 'button';
    this.copyBtn.className = 'ge-btn';
    this.copyBtn.setAttribute('data-action', 'copy-result');
    this.copyBtn.textContent = SLICE_STRINGS.end.copyResult;
    this.copyBtn.addEventListener('click', () => {
      if (options.onCopyResult) {
        options.onCopyResult(this.lastSummaryText);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(this.lastSummaryText).catch(() => {});
      }
      this.copyBtn.textContent = SLICE_STRINGS.end.copied;
    });

    actions.append(this.restartBtn, this.copyBtn);
    card.append(this.headingEl, statsGrid, actions);
    this.scrim.appendChild(card);
    options.mountNode.appendChild(this.scrim);
    this.close();
  }

  public isOpen(): boolean {
    return this.openState;
  }

  public show(summary: EndCardSummary): void {
    if (this.disposed) return;
    this.headingEl.textContent =
      summary.outcome === 'win'
        ? SLICE_STRINGS.end.winHeading
        : summary.outcome === 'overrun'
          ? SLICE_STRINGS.end.overrunHeading
          : SLICE_STRINGS.end.loseHeading;

    const mins = Math.floor(Math.max(0, summary.elapsedSeconds) / 60);
    const secs = (Math.max(0, summary.elapsedSeconds) % 60).toFixed(1).padStart(4, '0');
    const timeStr = `${mins}:${secs}`;
    const scoreInt = Math.max(0, Math.round(summary.score));
    const bestInt = this.readAndUpdateBestScore(scoreInt);

    this.timeValEl.textContent = timeStr;
    this.scoreValEl.textContent = String(scoreInt);
    this.bestValEl.textContent = String(bestInt);
    this.killsValEl.textContent = String(Math.max(0, Math.round(summary.kills)));
    this.cancelledValEl.textContent = String(Math.max(0, Math.round(summary.bulletsCancelled)));
    this.copyBtn.textContent = SLICE_STRINGS.end.copyResult;

    this.lastSummaryText = `THE VAULT DOOR — ${this.headingEl.textContent} | Time ${timeStr} | Score ${scoreInt} (Best ${bestInt}) | Kills ${summary.kills} | Cancelled ${summary.bulletsCancelled}`;

    this.openState = true;
    this.scrim.setAttribute('data-open', 'true');
    this.scrim.setAttribute('aria-hidden', 'false');
    this.restartBtn.focus?.();
  }

  public close(): void {
    if (this.disposed) return;
    this.openState = false;
    const active = this.doc.activeElement;
    if (active instanceof HTMLElement && this.scrim.contains(active)) {
      active.blur?.();
    }
    this.scrim.setAttribute('data-open', 'false');
    this.scrim.setAttribute('aria-hidden', 'true');
  }

  private readAndUpdateBestScore(score: number): number {
    try {
      const storage = this.doc.defaultView?.localStorage ?? globalThis.localStorage;
      if (!storage) return score;
      const prevRaw = storage.getItem(this.storageKey);
      const prev = prevRaw ? Number(prevRaw) : 0;
      const best = Number.isFinite(prev) ? Math.max(prev, score) : score;
      if (best !== prev || prevRaw === null) {
        storage.setItem(this.storageKey, String(best));
      }
      return best;
    } catch {
      return score;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scrim.remove();
    releaseSharedStyles(this.doc);
  }
}
