export interface RuntimeErrorBannerOptions {
  readonly title?: string;
  readonly message: string;
  readonly code?: string;
  readonly detail?: string;
  readonly document?: Document;
  readonly mountNode?: HTMLElement;
  readonly onReload?: () => void;
  readonly onRecover?: () => void;
  readonly onExportBugReport?: () => void;
  readonly onDismiss?: () => void;
}

export interface RuntimeErrorBannerHandle {
  readonly element: HTMLElement | null;
  readonly count: number;
  update(
    options: Partial<Omit<RuntimeErrorBannerOptions, 'document' | 'mountNode'>> & {
      readonly message?: string;
    },
  ): void;
  dismiss(): void;
}

const BANNER_ID = 'ge-runtime-error-banner';
const TEXT_ID = 'ge-runtime-error-text';

const BANNER_CSS =
  '.ge-runtime-error-banner{position:fixed;bottom:calc(16px + env(safe-area-inset-bottom,0px));left:50%;transform:translateX(-50%);display:flex;flex-wrap:wrap;align-items:center;gap:10px 12px;max-width:min(720px,92vw);padding:10px 16px;border-radius:8px;background-color:#2c1218;border:1px solid #f43f5e;color:#ffe4e6;font-family:system-ui,-apple-system,sans-serif;font-size:13px;z-index:40;pointer-events:auto;box-shadow:0 12px 32px rgba(0,0,0,.55)}' +
  '.ge-runtime-error-body{flex:1 1 240px;min-width:0;display:flex;flex-direction:column;gap:4px}' +
  '.ge-runtime-error-text{word-break:break-word;line-height:1.35}' +
  '.ge-runtime-error-details{font-size:11px;color:#fecdd3}' +
  '.ge-runtime-error-details summary{cursor:pointer;user-select:none}' +
  '.ge-runtime-error-detail-pre{margin:4px 0 0;padding:6px 8px;border-radius:4px;background-color:#1c0b10;border:1px solid #881337;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow:auto;font:11px/1.35 ui-monospace,SFMono-Regular,Consolas,monospace}' +
  '.ge-runtime-error-actions{display:inline-flex;flex-wrap:wrap;gap:8px;flex-shrink:0}' +
  '.ge-runtime-error-btn{appearance:none;background-color:#4c1d28;color:#ffe4e6;border:1px solid #fb7185;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;touch-action:manipulation}' +
  '.ge-runtime-error-btn[data-action=recover-engine],.ge-runtime-error-btn[data-action=export-bug-report]{background-color:#0f2938;border-color:#22d3ee;color:#cffafe}' +
  '.ge-runtime-error-btn:focus-visible{outline:2px solid #22d3ee;outline-offset:2px}' +
  '@media (pointer:coarse){.ge-runtime-error-btn{min-height:40px;padding:8px 14px}}';

const BANNER_SHEETS = new WeakMap<Document, CSSStyleSheet>();

interface DocumentBannerState {
  banner: HTMLDivElement;
  textEl: HTMLSpanElement;
  detailsEl: HTMLDetailsElement;
  detailPreEl: HTMLPreElement;
  actionsEl: HTMLDivElement;
  reloadBtn: HTMLButtonElement;
  recoverBtn: HTMLButtonElement;
  exportBtn: HTMLButtonElement;
  dismissBtn: HTMLButtonElement;
  primaryTitle: string;
  primaryMessage: string;
  primaryCode: string;
  detailText: string;
  additionalCount: number;
  onReload?: () => void;
  onRecover?: () => void;
  onExportBugReport?: () => void;
  onDismiss?: () => void;
}

const BANNER_STATES = new WeakMap<Document, DocumentBannerState>();

function ensureBannerStyles(doc: Document): void {
  try {
    let sheet = BANNER_SHEETS.get(doc);
    if (!sheet) {
      const Ctor =
        doc.defaultView?.CSSStyleSheet ??
        (typeof CSSStyleSheet === 'function' ? CSSStyleSheet : undefined);
      if (!Ctor || typeof Ctor.prototype?.replaceSync !== 'function') return;
      sheet = new Ctor();
      sheet.replaceSync(BANNER_CSS);
      BANNER_SHEETS.set(doc, sheet);
    }
    const adopted = (doc as unknown as { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets;
    if (Array.isArray(adopted) && !adopted.includes(sheet)) {
      doc.adoptedStyleSheets = [...adopted, sheet];
    }
  } catch {
    // Host lacks constructable stylesheets; rely on app CSS or graceful unstyled alert
  }
}

function formatBannerSummary(state: DocumentBannerState): string {
  const codePrefix = state.primaryCode ? `[${state.primaryCode}] ` : '';
  const titlePrefix = state.primaryTitle ? `${state.primaryTitle}: ` : '';
  const suffix =
    state.additionalCount > 0 ? ` (+${state.additionalCount} more)` : '';
  return `${codePrefix}${titlePrefix}${state.primaryMessage}${suffix}`;
}

function syncBannerDom(state: DocumentBannerState): void {
  state.textEl.textContent = formatBannerSummary(state);

  if (state.detailText) {
    state.detailPreEl.textContent = state.detailText;
    if (!state.detailsEl.isConnected) {
      state.textEl.parentElement?.appendChild(state.detailsEl);
    }
  } else {
    state.detailPreEl.textContent = '';
    state.detailsEl.remove();
  }

  if (state.onRecover) {
    if (!state.recoverBtn.isConnected) {
      state.actionsEl.insertBefore(state.recoverBtn, state.dismissBtn);
    }
  } else {
    state.recoverBtn.remove();
  }

  if (state.onExportBugReport) {
    if (!state.exportBtn.isConnected) {
      state.actionsEl.insertBefore(state.exportBtn, state.dismissBtn);
    }
  } else {
    state.exportBtn.remove();
  }
}

/**
 * Dismisses any active runtime error banner attached to `doc` and resets its stacked counter.
 */
export function dismissRuntimeErrorBanner(doc: Document = document): void {
  const state = BANNER_STATES.get(doc);
  if (state) {
    state.banner.remove();
    BANNER_STATES.delete(doc);
    return;
  }
  doc.getElementById(BANNER_ID)?.remove();
}

/**
 * Displays or updates a strict-CSP runtime error banner using DOM text/attribute APIs only
 * (zero HTML string parsing, zero style elements, zero CSS blur filters, zero inline styles).
 */
export function showRuntimeErrorBanner(
  options: RuntimeErrorBannerOptions,
): RuntimeErrorBannerHandle {
  const doc = options.mountNode?.ownerDocument ?? options.document ?? document;
  ensureBannerStyles(doc);

  let state = BANNER_STATES.get(doc);
  if (state && !state.banner.isConnected) {
    BANNER_STATES.delete(doc);
    state = undefined;
  }

  const normalizedTitle = options.title?.trim() ?? 'Gerry Engine runtime notice';
  const normalizedCode = options.code?.trim() ?? '';
  const normalizedMessage = String(options.message || 'Unknown runtime error');
  const normalizedDetail = options.detail?.trim() ?? '';

  if (!state) {
    const mk = <K extends keyof HTMLElementTagNameMap>(tag: K) => doc.createElement(tag);
    const banner = mk('div');
    banner.id = BANNER_ID;
    banner.className = 'ge-runtime-error-banner';
    banner.setAttribute('data-ge-error-banner', '');
    banner.setAttribute('role', 'alert');
    banner.setAttribute('aria-live', 'assertive');

    const bodyEl = mk('div');
    bodyEl.className = 'ge-runtime-error-body';

    const textEl = mk('span');
    textEl.id = TEXT_ID;
    textEl.className = 'ge-runtime-error-text';

    const detailsEl = mk('details');
    detailsEl.className = 'ge-runtime-error-details';
    const summaryEl = mk('summary');
    summaryEl.textContent = 'Technical details';
    const detailPreEl = mk('pre');
    detailPreEl.className = 'ge-runtime-error-detail-pre';
    detailsEl.append(summaryEl, detailPreEl);

    bodyEl.appendChild(textEl);

    const actionsEl = mk('div');
    actionsEl.className = 'ge-runtime-error-actions';

    const mkBtn = (action: string, label: string): HTMLButtonElement => {
      const btn = mk('button');
      btn.type = 'button';
      btn.className = 'ge-runtime-error-btn';
      btn.setAttribute('data-action', action);
      btn.textContent = label;
      return btn;
    };

    const reloadBtn = mkBtn('reload-engine', 'Reload');
    const recoverBtn = mkBtn('recover-engine', 'Recover');
    const exportBtn = mkBtn('export-bug-report', 'Export Bug Bundle');
    const dismissBtn = mkBtn('dismiss-error', 'Dismiss');

    actionsEl.append(reloadBtn, dismissBtn);
    banner.append(bodyEl, actionsEl);

    const createdState: DocumentBannerState = {
      banner,
      textEl,
      detailsEl,
      detailPreEl,
      actionsEl,
      reloadBtn,
      recoverBtn,
      exportBtn,
      dismissBtn,
      primaryTitle: normalizedTitle,
      primaryMessage: normalizedMessage,
      primaryCode: normalizedCode,
      detailText: normalizedDetail,
      additionalCount: 0,
      onReload: options.onReload,
      onRecover: options.onRecover,
      onExportBugReport: options.onExportBugReport,
      onDismiss: options.onDismiss,
    };

    reloadBtn.addEventListener('click', () => {
      if (createdState.onReload) {
        createdState.onReload();
      } else {
        doc.defaultView?.location?.reload();
      }
    });
    recoverBtn.addEventListener('click', () => {
      createdState.onRecover?.();
    });
    exportBtn.addEventListener('click', () => {
      createdState.onExportBugReport?.();
    });
    dismissBtn.addEventListener('click', () => {
      const cb = createdState.onDismiss;
      dismissRuntimeErrorBanner(doc);
      cb?.();
    });

    (options.mountNode ?? doc.body ?? doc.documentElement)?.appendChild(banner);
    BANNER_STATES.set(doc, createdState);
    state = createdState;
  } else {
    state.additionalCount += 1;
    if (options.title !== undefined) state.primaryTitle = normalizedTitle;
    if (options.code !== undefined) state.primaryCode = normalizedCode;
    if (options.detail !== undefined) state.detailText = normalizedDetail;
    if (options.onReload !== undefined) state.onReload = options.onReload;
    if (options.onRecover !== undefined) state.onRecover = options.onRecover;
    if (options.onExportBugReport !== undefined) {
      state.onExportBugReport = options.onExportBugReport;
    }
    if (options.onDismiss !== undefined) state.onDismiss = options.onDismiss;
  }

  syncBannerDom(state);

  const activeState = state;
  return {
    get element() {
      return activeState.banner.isConnected ? activeState.banner : null;
    },
    get count() {
      return 1 + activeState.additionalCount;
    },
    update(patch) {
      if (!activeState.banner.isConnected) return;
      if (patch.title !== undefined) activeState.primaryTitle = patch.title.trim();
      if (patch.message !== undefined) activeState.primaryMessage = String(patch.message);
      if (patch.code !== undefined) activeState.primaryCode = patch.code.trim();
      if (patch.detail !== undefined) activeState.detailText = patch.detail.trim();
      if (patch.onReload !== undefined) activeState.onReload = patch.onReload;
      if (patch.onRecover !== undefined) activeState.onRecover = patch.onRecover;
      if (patch.onExportBugReport !== undefined) {
        activeState.onExportBugReport = patch.onExportBugReport;
      }
      if (patch.onDismiss !== undefined) activeState.onDismiss = patch.onDismiss;
      syncBannerDom(activeState);
    },
    dismiss() {
      dismissRuntimeErrorBanner(doc);
    },
  };
}
