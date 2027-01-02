export interface LoadingCurtainOptions {
  readonly mountNode?: HTMLElement;
  readonly document?: Document;
  readonly title?: string;
  readonly label?: string;
  readonly phase?: string;
}

export interface LoadingCurtain {
  readonly element: HTMLElement | null;
  setProgress(phase: string, progressBps: number, label?: string): void;
  markReady(): void;
  hide(): void;
  show(phase?: string, progressBps?: number, label?: string): void;
  dispose(): void;
}

const MAX_BPS = 10_000;
const CSS =
  '[data-ge-curtain]{position:fixed;inset:0;z-index:30;contain:strict;display:grid;place-content:center;place-items:center;gap:10px;background:#090d16;color:#f8fafc;font:14px system-ui}[data-ge-curtain][data-ready=true]{display:none!important}[data-ge-curtain] progress{width:min(320px,82vw);accent-color:#22d3ee}[data-ge-curtain] p{margin:0;font-size:12px;color:#94a3b8}';

const SHEETS = new WeakMap<Document, CSSStyleSheet>();

/** Creates a Tier-1 strict-CSP, `contain: strict` loading curtain using `adoptedStyleSheets`. */
export function createLoadingCurtain(options: LoadingCurtainOptions = {}): LoadingCurtain {
  const doc = options.mountNode?.ownerDocument ?? options.document ?? document;

  try {
    let sheet = SHEETS.get(doc);
    if (!sheet) {
      sheet = new (doc.defaultView ?? globalThis).CSSStyleSheet();
      sheet.replaceSync(CSS);
      SHEETS.set(doc, sheet);
    }
    const ad = doc.adoptedStyleSheets;
    if (!ad.includes(sheet)) doc.adoptedStyleSheets = [...ad, sheet];
  } catch {
    // Host lacks constructable stylesheets; skip without DOM style tags
  }

  const mk = <K extends keyof HTMLElementTagNameMap>(t: K) => doc.createElement(t);
  let root: HTMLDivElement | null = mk('div');
  const titleEl = mk('b');
  let bar: HTMLProgressElement | null = mk('progress');
  let statusEl: HTMLParagraphElement | null = mk('p');

  let prevPhase = options.phase || 'idle';
  let prevBps = 0;
  let prevLabel = options.label ?? '';
  let ready = false;

  const attr = (k: string, v: string) => root!.setAttribute(k, v);
  attr('data-ge-curtain', '');
  attr('data-phase', prevPhase);
  attr('data-ready', 'false');
  attr('role', 'status');
  attr('aria-live', 'polite');

  titleEl.textContent = options.title ?? 'Gerry Engine';
  bar.max = MAX_BPS;
  bar.value = 0;
  statusEl.textContent = prevLabel;

  root.append(titleEl, bar, statusEl);
  (options.mountNode ?? doc.body ?? doc.documentElement)?.append(root);

  const setProgress = (phase: string, progressBps: number, label?: string): void => {
    if (!root) return;
    const p = phase || 'idle';
    const b = Math.max(0, Math.min(MAX_BPS, Math.round(progressBps || 0)));
    const l = label ?? '';
    if (p !== prevPhase) attr('data-phase', (prevPhase = p));
    if (b !== prevBps) bar!.value = prevBps = b;
    if (l !== prevLabel) statusEl!.textContent = prevLabel = l;
  };

  const setReady = (next: boolean): void => {
    if (!root || ready === next) return;
    ready = next;
    const v = String(next);
    attr('data-ready', v);
    attr('aria-hidden', v);
  };
  const hide = () => setReady(true);

  return {
    get element() {
      return root;
    },
    setProgress,
    markReady: hide,
    hide,
    show: (phase?: string, progressBps?: number, label?: string) => {
      setReady(false);
      if ((phase ?? progressBps ?? label) !== undefined) {
        setProgress(phase ?? prevPhase, progressBps ?? prevBps, label ?? prevLabel);
      }
    },
    dispose: () => {
      root?.remove();
      root = bar = statusEl = null;
    },
  };
}
