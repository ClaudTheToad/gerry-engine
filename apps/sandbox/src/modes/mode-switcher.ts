export type SandboxModeName = 'stress' | 'slice' | 'horde' | 'quickstart';

const MODE_LINKS: readonly { readonly mode: SandboxModeName; readonly label: string }[] = [
  { mode: 'stress', label: 'Stress Arena (50k)' },
  { mode: 'slice', label: 'The Vault Door (Slice)' },
  { mode: 'horde', label: 'Horde (40k VAT + Flow)' },
  { mode: 'quickstart', label: 'Quickstart (30-line)' },
];

export function resolveRequestedSandboxMode(search: string): SandboxModeName {
  const raw = (new URLSearchParams(search).get('mode') ?? 'stress').toLowerCase();
  if (raw === 'slice' || raw === 'horde' || raw === 'quickstart') {
    return raw;
  }
  return 'stress';
}

/**
 * Attaches a non-intrusive mode launcher pill inside the existing Pause modal card
 * (hidden with `display: none` during active 120 Hz gameplay, preserving `LayoutCount === 0`
 * and zero screen occlusion across all 9 existing `gates.spec.ts` checks).
 */
export function attachPauseModeSwitcher(
  uiMount: HTMLElement,
  activeMode: SandboxModeName,
): void {
  const card = uiMount.querySelector<HTMLElement>('.ge-pause-scrim .ge-modal-card');
  if (!card || card.querySelector('.ge-mode-switcher')) return;

  const doc = uiMount.ownerDocument;
  const wrap = doc.createElement('nav');
  wrap.className = 'ge-mode-switcher';
  wrap.setAttribute('aria-label', 'Sandbox Modes');

  const heading = doc.createElement('span');
  heading.className = 'ge-mode-switcher-label';
  heading.textContent = 'Sandbox Mode:';
  wrap.appendChild(heading);

  const list = doc.createElement('div');
  list.className = 'ge-mode-switcher-links';

  for (const item of MODE_LINKS) {
    const link = doc.createElement('a');
    link.className = 'ge-mode-link';
    const nextUrl = new URL(doc.defaultView?.location.href ?? 'http://localhost/');
    nextUrl.searchParams.set('mode', item.mode);
    link.href = nextUrl.pathname + nextUrl.search;
    link.textContent = item.label;
    link.setAttribute('data-sandbox-mode', item.mode);
    if (item.mode === activeMode) {
      link.setAttribute('aria-current', 'page');
    }
    list.appendChild(link);
  }

  wrap.appendChild(list);
  card.appendChild(wrap);
}
