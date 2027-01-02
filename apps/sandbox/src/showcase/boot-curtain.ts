import type { BootProgressInfo } from '@gerry-engine/runtime';

export interface StaticBootCurtainController {
  readonly hasStaticCurtain: boolean;
  update(progress: BootProgressInfo): void;
  hide(): void;
}

const MAX_PROGRESS_BPS = 10_000;

/**
 * Dirty-checked controller for the static `#ge-boot-curtain` shell in `index.html`.
 * Uses native `<progress>` and attributes (zero inline styles, zero `backdrop-filter`).
 */
export function createStaticBootCurtainController(
  doc: Document | null | undefined,
): StaticBootCurtainController {
  const curtain = doc?.getElementById('ge-boot-curtain') ?? null;
  if (!curtain || !doc) {
    return {
      hasStaticCurtain: false,
      update() {},
      hide() {},
    };
  }

  const hintEl = curtain.querySelector<HTMLElement>('.ge-boot-hint');
  const trackEl = curtain.querySelector<HTMLElement>('.ge-boot-track');
  let progressEl = trackEl?.querySelector<HTMLProgressElement>('progress.ge-boot-progress') ?? null;

  let prevPhase = curtain.getAttribute('data-phase') ?? '';
  let prevBps = -1;
  let prevLabel = hintEl?.textContent ?? '';
  let ready = curtain.getAttribute('data-ready') === 'true';

  const hide = (): void => {
    if (ready) return;
    ready = true;
    curtain.setAttribute('data-ready', 'true');
    curtain.setAttribute('aria-hidden', 'true');
  };

  const update = (progress: BootProgressInfo): void => {
    if (ready) return;

    const phase = progress.phase || 'bootstrap';
    if (phase !== prevPhase) {
      prevPhase = phase;
      curtain.setAttribute('data-phase', phase);
    }

    const rawBps = Number.isFinite(progress.progressBps) ? progress.progressBps : 0;
    const bps = Math.max(0, Math.min(MAX_PROGRESS_BPS, Math.round(rawBps)));
    if (bps !== prevBps) {
      prevBps = bps;
      curtain.setAttribute('data-progress-bps', String(bps));
      if (trackEl) {
        if (!progressEl) {
          curtain.setAttribute('data-progress-active', 'true');
          progressEl = doc.createElement('progress');
          progressEl.className = 'ge-boot-progress';
          progressEl.max = MAX_PROGRESS_BPS;
          progressEl.setAttribute('aria-hidden', 'true');
          trackEl.appendChild(progressEl);
        }
        progressEl.value = bps;
      }
    }

    if (hintEl && typeof progress.label === 'string' && progress.label.length > 0 && progress.label !== prevLabel) {
      prevLabel = progress.label;
      hintEl.textContent = prevLabel;
    }

    if (progress.curtainDropped || phase === 'ready') {
      hide();
    }
  };

  return {
    hasStaticCurtain: true,
    update,
    hide,
  };
}
