// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { AudioBusId, InputAction } from '@gerry-engine/abi';
import { KeybindRegistry } from '@gerry-engine/platform-input';
import { EngineUiOverlay, TIER1_COMPOSITOR_CSS } from '../src/index';

describe('Tier-1 Compositor-Isolated UI Overlay (@gerry-engine/ui-layer)', () => {
  it('enforces strict compositor isolation invariants (contain: strict, zero backdrop-filter, display: none unpaused)', () => {
    expect(TIER1_COMPOSITOR_CSS).toContain('contain: strict');
    expect(TIER1_COMPOSITOR_CSS).toContain('pointer-events: none');
    expect(TIER1_COMPOSITOR_CSS).toContain('display: none');
    // Resume MUST snap immediately to display: none without a 140 ms allow-discrete exit hold over the swapchain
    expect(TIER1_COMPOSITOR_CSS).toMatch(
      /\.ge-pause-scrim\[data-open="false"\][\s\S]*?transition:\s*none;/,
    );
    // Hard architectural ban: live backdrop-filter destroys 120 Hz WebGPU swapchain pacing
    expect(TIER1_COMPOSITOR_CSS.toLowerCase()).not.toContain('backdrop-filter');
  });

  it('manages pause/resume state, physical scancode remapping, audio bus sliders, and Mode A/B badges', async () => {
    document.body.innerHTML = '<div id="ui-layer"></div>';
    const mountNode = document.getElementById('ui-layer')!;
    const keybinds = new KeybindRegistry();
    const onPauseChange = vi.fn();
    const onAudioBusGainChange = vi.fn();
    const onConnectWebHidRequested = vi.fn().mockResolvedValue(true);

    const overlay = new EngineUiOverlay({
      mountNode,
      keybinds,
      onPauseChange,
      onAudioBusGainChange,
      onConnectWebHidRequested,
      initialStatus: {
        graphicsBackend: 'webgpu',
        threadingMode: 'mode-a-worker-sab',
        simdTier: 'relaxed-simd',
        webHidAvailable: true,
      },
    });

    const scrim = mountNode.querySelector('.ge-pause-scrim')!;
    expect(overlay.isPaused()).toBe(false);
    expect(scrim.getAttribute('data-open')).toBe('false');
    expect(scrim.getAttribute('aria-hidden')).toBe('true');

    overlay.pause();
    expect(overlay.isPaused()).toBe(true);
    expect(scrim.getAttribute('data-open')).toBe('true');
    expect(onPauseChange).toHaveBeenCalledWith(true);

    // Remap Jump (Action 4) from Space to KeyG using physical KeyboardEvent.code
    const jumpBtn = mountNode.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.Jump}"]`,
    )!;
    expect(jumpBtn.textContent).toBe('Space');
    jumpBtn.click();

    const listeningBtn = mountNode.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.Jump}"]`,
    )!;
    expect(listeningBtn.getAttribute('data-listening')).toBe('true');

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG', bubbles: true }));
    expect(keybinds.resolveCode('KeyG')).toBe(InputAction.Jump);
    expect(keybinds.resolveCode('Space')).toBeUndefined();

    // Audio bus slider adjustment (Combat Bus = 2)
    const combatSlider = mountNode.querySelector<HTMLInputElement>(
      `input[data-bus-id="${AudioBusId.Combat}"]`,
    )!;
    combatSlider.value = '65';
    combatSlider.dispatchEvent(new Event('input'));
    expect(onAudioBusGainChange).toHaveBeenCalledWith(AudioBusId.Combat, 0.65);

    // Opt-in Tier-2 WebHID pairing button
    const hidBtn = mountNode.querySelector<HTMLButtonElement>(
      'button[data-action="connect-webhid"]',
    )!;
    hidBtn.click();
    await Promise.resolve();
    expect(onConnectWebHidRequested).toHaveBeenCalledOnce();
    expect(hidBtn.textContent).toContain('Active');

    // Mode B / WebGL 2 Fallback badge update
    overlay.updatePlatformStatus({
      graphicsBackend: 'webgl2',
      threadingMode: 'mode-b-mainthread-fallback',
      simdTier: 'simd128',
      webHidAvailable: false,
    });
    expect(mountNode.textContent).toContain('WebGL 2 (DataTexture)');
    expect(mountNode.textContent).toContain('Mode B (MainThread + Pool)');
    expect(hidBtn.disabled).toBe(true);

    overlay.resume();
    expect(overlay.isPaused()).toBe(false);
    expect(scrim.getAttribute('data-open')).toBe('false');
    overlay.dispose();
  });

  it('traps focus in modal, restores focus on resume, isolates Escape remap, and ref-counts shared styles', () => {
    document.body.innerHTML =
      '<button id="outside-btn">Canvas Focus</button><div id="ui-1"></div><div id="ui-2"></div>';
    const outsideBtn = document.getElementById('outside-btn') as HTMLButtonElement;
    const mount1 = document.getElementById('ui-1')!;
    const mount2 = document.getElementById('ui-2')!;

    const kb1 = new KeybindRegistry();
    const kb2 = new KeybindRegistry();
    const overlay1 = new EngineUiOverlay({ mountNode: mount1, keybinds: kb1 });
    const overlay2 = new EngineUiOverlay({ mountNode: mount2, keybinds: kb2 });

    // Prefers constructable CSSStyleSheet (`adoptedStyleSheets`, zero `<style>` tags for strict `style-src 'self'`)
    const hasAdoptedSheet =
      Array.isArray(document.adoptedStyleSheets) && document.adoptedStyleSheets.length > 0;
    const hasFallbackStyleEl = document.getElementById('ge-tier1-ui-styles') !== null;
    expect(hasAdoptedSheet || hasFallbackStyleEl).toBe(true);
    expect(mount1.classList.contains('ge-ui-root')).toBe(true);

    // Focus moves into modal on pause & restores to outsideBtn on resume
    outsideBtn.focus();
    expect(document.activeElement).toBe(outsideBtn);

    overlay1.pause();
    const resumeBtn = mount1.querySelector<HTMLButtonElement>('button[data-action="resume"]')!;
    expect(document.activeElement).toBe(resumeBtn);

    // Shift+Tab from first focusable wraps to last focusable inside modal
    const scrim = mount1.querySelector<HTMLDivElement>('.ge-pause-scrim')!;
    const shiftTabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    scrim.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(scrim.contains(document.activeElement)).toBe(true);

    // Escape during keybind remap uses stopImmediatePropagation so sibling window listeners don't close pause
    const siblingWindowKeydown = vi.fn();
    window.addEventListener('keydown', siblingWindowKeydown);
    const jumpBtn = mount1.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.Jump}"]`,
    )!;
    jumpBtn.click();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
    expect(siblingWindowKeydown).not.toHaveBeenCalled();
    expect(overlay1.isPaused()).toBe(true);
    window.removeEventListener('keydown', siblingWindowKeydown);

    overlay1.resume();
    expect(document.activeElement).toBe(outsideBtn);

    // Multi-instance style ref-counting: disposing overlay1 keeps shared stylesheet for overlay2
    overlay1.dispose();
    expect(mount1.classList.contains('ge-ui-root')).toBe(false);
    expect(
      (Array.isArray(document.adoptedStyleSheets) && document.adoptedStyleSheets.length > 0) ||
        document.getElementById('ge-tier1-ui-styles') !== null,
    ).toBe(true);

    overlay2.dispose();
    expect(mount2.classList.contains('ge-ui-root')).toBe(false);
    expect(document.getElementById('ge-tier1-ui-styles')).toBeNull();
    expect(document.adoptedStyleSheets?.length ?? 0).toBe(0);
  });

  it('closes pause modal via Escape even if PauseMenu is rebound, restores rebind button focus, and updates aria-valuetext & aria-live announcements', () => {
    document.body.innerHTML = '<div id="ui-a11y"></div>';
    const mountNode = document.getElementById('ui-a11y')!;
    const keybinds = new KeybindRegistry();
    // Rebind PauseMenu away from Escape to KeyP
    keybinds.rebindActionPrimary(InputAction.PauseMenu, 'KeyP');
    expect(keybinds.resolveCode('Escape')).toBeUndefined();

    const overlay = new EngineUiOverlay({ mountNode, keybinds });
    overlay.pause();

    // 1. aria-valuetext initializes & updates dynamically on range slider input
    const combatSlider = mountNode.querySelector<HTMLInputElement>(
      `input[data-bus-id="${AudioBusId.Combat}"]`,
    )!;
    expect(combatSlider.getAttribute('aria-valuetext')).toBe('90%');
    combatSlider.value = '42';
    combatSlider.dispatchEvent(new Event('input'));
    expect(combatSlider.getAttribute('aria-valuetext')).toBe('42%');

    // 2. Keybind remap announces status in aria-live="polite" region & restores focus to rebind button
    const liveStatus = mountNode.querySelector('[aria-live="polite"]')!;
    expect(liveStatus).not.toBeNull();

    const jumpBtn = mountNode.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.Jump}"]`,
    )!;
    jumpBtn.click();
    expect(liveStatus.textContent).toContain('Jump');

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH', bubbles: true }));
    expect(keybinds.resolveCode('KeyH')).toBe(InputAction.Jump);
    expect(liveStatus.textContent).toContain('KeyH');
    const updatedJumpBtn = mountNode.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.Jump}"]`,
    )!;
    expect(document.activeElement).toBe(updatedJumpBtn);

    // 3. Pressing Escape on document closes modal cleanly & calls stopPropagation so window listener won't double-toggle
    const windowBubbleKeydown = vi.fn();
    window.addEventListener('keydown', windowBubbleKeydown);
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(overlay.isPaused()).toBe(false);
    expect(windowBubbleKeydown).not.toHaveBeenCalled();
    window.removeEventListener('keydown', windowBubbleKeydown);

    overlay.dispose();
  });

  it('includes Master slider, pushes initial bus gains, blurs before aria-hidden, guards PauseMenu nav-key rebinds, deduplicates onPauseChange, and supports nonce <style> fallback', () => {
    document.body.innerHTML = '<div id="ui-w1b"></div>';
    const mountNode = document.getElementById('ui-w1b')!;
    const keybinds = new KeybindRegistry();
    const onPauseChange = vi.fn();
    const initialGains: Array<[number, number]> = [];

    const overlay = new EngineUiOverlay({
      mountNode,
      keybinds,
      onPauseChange,
      onAudioBusGainChange: (busId, gain) => initialGains.push([busId, gain]),
    });

    // 1. Master slider exists & initial UI bus defaults were dispatched to DSP on mount
    const masterSlider = mountNode.querySelector<HTMLInputElement>(
      `input[data-bus-id="${AudioBusId.Master}"]`,
    );
    expect(masterSlider).not.toBeNull();
    expect(initialGains).toContainEqual([AudioBusId.Master, 1.0]);
    expect(initialGains).toContainEqual([AudioBusId.Combat, 0.9]);
    expect(initialGains).toContainEqual([AudioBusId.Music, 0.75]);
    expect(initialGains).toContainEqual([AudioBusId.Ambience, 0.8]);

    // 2. Idempotent pause()/resume() does not emit redundant onPauseChange callbacks
    overlay.pause();
    overlay.pause();
    expect(onPauseChange).toHaveBeenCalledTimes(1);

    // 3. Disallow rebinding PauseMenu to reserved dialog navigation keys (Tab, Enter, Space)
    const pauseRebindBtn = mountNode.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.PauseMenu}"]`,
    )!;
    pauseRebindBtn.click();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Tab', bubbles: true }));
    expect(keybinds.resolveCode('Tab')).toBeUndefined();
    expect(keybinds.resolveCode('Escape')).toBe(InputAction.PauseMenu);

    // 4. Closing modal blurs descendant BEFORE setting aria-hidden="true" (even when previouslyFocused is null/body)
    const scrim = mountNode.querySelector<HTMLDivElement>('.ge-pause-scrim')!;
    const origSetAttr = scrim.setAttribute.bind(scrim);
    let activeInsideScrimWhenAriaHiddenSet = false;
    scrim.setAttribute = (name: string, val: string) => {
      if (name === 'aria-hidden' && val === 'true') {
        activeInsideScrimWhenAriaHiddenSet = scrim.contains(document.activeElement);
      }
      origSetAttr(name, val);
    };
    overlay.resume();
    expect(activeInsideScrimWhenAriaHiddenSet).toBe(false);
    overlay.resume();
    expect(onPauseChange).toHaveBeenCalledTimes(2);
    overlay.dispose();

    // 5. Fallback `<style nonce="...">` path when constructable adoptedStyleSheets is unavailable
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
    Object.defineProperty(document, 'adoptedStyleSheets', {
      value: undefined,
      configurable: true,
    });
    try {
      const fbOverlay = new EngineUiOverlay({
        mountNode,
        keybinds,
        cspNonce: 'nonce-abc123',
      });
      const styleEl = document.getElementById('ge-tier1-ui-styles') as HTMLStyleElement | null;
      expect(styleEl).not.toBeNull();
      expect(styleEl!.nonce).toBe('nonce-abc123');
      fbOverlay.dispose();
      expect(document.getElementById('ge-tier1-ui-styles')).toBeNull();
    } finally {
      if (desc) {
        Object.defineProperty(Document.prototype, 'adoptedStyleSheets', desc);
        delete (document as unknown as { adoptedStyleSheets?: unknown }).adoptedStyleSheets;
      }
    }
  });

  it('enforces WCAG 2.1 AA ARIA semantics, rejects empty e.code remaps, restores focus on dispose while paused, and exposes mouse sensitivity/invert-Y & reduced-motion CSS', () => {
    expect(TIER1_COMPOSITOR_CSS).toContain('prefers-reduced-motion: reduce');
    expect(TIER1_COMPOSITOR_CSS).toContain('repeat(2, minmax(0, 1fr))');

    document.body.innerHTML = '<button id="pre-focus">Play</button><div id="ui-wcag"></div>';
    const preFocus = document.getElementById('pre-focus') as HTMLButtonElement;
    const mountNode = document.getElementById('ui-wcag')!;
    const keybinds = new KeybindRegistry();
    const onSens = vi.fn();
    const onInvert = vi.fn();

    const overlay = new EngineUiOverlay({
      mountNode,
      keybinds,
      initialMouseSensitivity: 1.25,
      initialInvertY: false,
      onMouseSensitivityChange: onSens,
      onInvertYChange: onInvert,
    });

    // 1. Dialog uses aria-labelledby referencing the Gerry Engine heading element (no duplicate hardcoded aria-label)
    const scrim = mountNode.querySelector<HTMLDivElement>('.ge-pause-scrim')!;
    const title = mountNode.querySelector<HTMLHeadingElement>('h2.ge-title')!;
    expect(title.id).toBeTruthy();
    expect(title.textContent).toBe('Gerry Engine — Platform & Controls');
    expect(scrim.getAttribute('aria-labelledby')).toBe(title.id);
    expect(scrim.getAttribute('aria-label')).toBeNull();
    expect(mountNode.textContent).toContain('Desktop & Mobile');
    expect(TIER1_COMPOSITOR_CSS).toContain('safe-area-inset');
    expect(TIER1_COMPOSITOR_CSS).toContain('pointer: coarse');
    expect(TIER1_COMPOSITOR_CSS).toContain('touch-action: manipulation');

    // 2. Dynamic percentage span inside slider <label> is aria-hidden="true" so accessible name stays stable
    const masterSlider = mountNode.querySelector<HTMLInputElement>(
      `input[data-bus-id="${AudioBusId.Master}"]`,
    )!;
    const pctSpan = masterSlider.parentElement!.querySelectorAll('span')[1]!;
    expect(pctSpan.getAttribute('aria-hidden')).toBe('true');

    // 3. Keybind buttons carry descriptive aria-label naming both action & bound key
    const jumpBtn = mountNode.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.Jump}"]`,
    )!;
    expect(jumpBtn.getAttribute('aria-label')).toBe('Jump: Space');

    // 4. Empty e.code (IME / synthetic mobile event) is rejected without false "Bound Jump to ." announcement
    preFocus.focus();
    overlay.pause();
    jumpBtn.click();
    const listeningBtn = mountNode.querySelector<HTMLButtonElement>(
      `button[data-rebind-action="${InputAction.Jump}"]`,
    )!;
    expect(listeningBtn.getAttribute('aria-label')).toContain('Jump: listening');
    window.dispatchEvent(new KeyboardEvent('keydown', { code: '', bubbles: true }));
    expect(keybinds.resolveCode('Space')).toBe(InputAction.Jump);
    const liveStatus = mountNode.querySelector('[aria-live="polite"]')!;
    expect(liveStatus.textContent).not.toContain('Bound Jump');
    expect(liveStatus.textContent).toContain('physical keyboard key');

    // 5. Mouse sensitivity & Invert Y controls emit updates
    const sensSlider = mountNode.querySelector<HTMLInputElement>(
      'input[data-setting="mouse-sensitivity"]',
    )!;
    expect(sensSlider.value).toBe('125');
    sensSlider.value = '180';
    sensSlider.dispatchEvent(new Event('input'));
    expect(onSens).toHaveBeenCalledWith(1.8);

    const invertBox = mountNode.querySelector<HTMLInputElement>('input[data-setting="invert-y"]')!;
    invertBox.checked = true;
    invertBox.dispatchEvent(new Event('change'));
    expect(onInvert).toHaveBeenCalledWith(true);

    // 6. Disposing while paused restores focus to previouslyFocused element cleanly
    overlay.dispose();
    expect(document.activeElement).toBe(preFocus);
  });

  it('omits legacy ?mode=slice controls (Restart, Difficulty, Accessibility) from default EngineUiOverlay', () => {
    document.body.innerHTML = '<div id="ui-default"></div>';
    const mountNode = document.getElementById('ui-default')!;
    const overlay = new EngineUiOverlay({
      mountNode,
      keybinds: new KeybindRegistry(),
    });

    expect(mountNode.querySelector('button[data-action="resume"]')).not.toBeNull();
    expect(mountNode.querySelector('button[data-action="restart"]')).toBeNull();
    expect(mountNode.querySelector('select[data-setting="difficulty"]')).toBeNull();
    expect(mountNode.querySelector('input[data-setting="reduce-effects"]')).toBeNull();
    expect(mountNode.querySelector('input[data-setting="auto-fire"]')).toBeNull();
    expect(mountNode.querySelector('input[data-setting="aim-assist"]')).toBeNull();
    expect(mountNode.querySelector('select[data-setting="caption-scale"]')).toBeNull();
    expect(mountNode.querySelector('.ge-a11y-grid')).toBeNull();

    overlay.dispose();
  });
});
