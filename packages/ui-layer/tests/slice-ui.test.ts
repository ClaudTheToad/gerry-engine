// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INPUT_FRAME_STATE_BYTES,
  InputAction,
  SLICE_FLAG_BOSS_ENRAGED,
  SLICE_FLAG_BOSS_VULNERABLE,
} from '@gerry-engine/abi';
import {
  KeybindRegistry,
  LocalBufferInputTransport,
  TouchInputController,
} from '@gerry-engine/platform-input';
import {
  CaptionBox,
  EndCard,
  EngineUiOverlay,
  GameHud,
  SLICE_STRINGS,
  SoundRadar,
  TIER1_COMPOSITOR_CSS,
  TitleCard,
  TouchControls,
} from '../src/index';

function assertZeroInlineStyles(root: HTMLElement): void {
  expect(root.querySelectorAll('[style]').length).toBe(0);
}

describe('Vertical Slice UI Components (@gerry-engine/ui-layer)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    try {
      localStorage.clear();
    } catch {
      // ignore if unavailable
    }
  });

  it('includes strict containment and >=48px touch targets in stylesheet rules without backdrop-filter', () => {
    expect(TIER1_COMPOSITOR_CSS).toContain('.ge-hud-layer');
    expect(TIER1_COMPOSITOR_CSS).toContain('.ge-caption-box');
    expect(TIER1_COMPOSITOR_CSS).toContain('.ge-sound-radar');
    expect(TIER1_COMPOSITOR_CSS).toContain('.ge-touch-controls');
    expect(TIER1_COMPOSITOR_CSS).toContain('min-width: 56px');
    expect(TIER1_COMPOSITOR_CSS).toContain('min-height: 56px');
    expect(TIER1_COMPOSITOR_CSS).toContain('width: 48px');
    expect(TIER1_COMPOSITOR_CSS.toLowerCase()).not.toContain('backdrop-filter');
  });

  it('updates GameHud HP, cooldowns, live bullet count, boss bar, vignette, and damage ticks with zero inline styles', () => {
    vi.useFakeTimers();
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const hud = new GameHud({ mountNode });
    hud.update({
      phase: 3,
      hp: 20,
      hpMax: 100,
      score: 12345,
      bulletsAlive: 6500,
      pulseCdS: 0,
      dashCdS: 0.6,
      bossHp: 450,
      bossHpMax: 1000,
      flags: SLICE_FLAG_BOSS_VULNERABLE,
    });

    expect(mountNode.querySelector('[data-hud="hp"]')?.textContent).toBe('20 / 100');
    expect(mountNode.querySelector('[data-hud="bullets"]')?.textContent).toBe('6,500');
    expect(mountNode.querySelector('[data-hud="score"]')?.textContent).toBe('12,345');
    expect(mountNode.querySelector('[data-hud="pulse-cd"]')?.textContent).toBe(
      SLICE_STRINGS.hud.ready,
    );
    expect(mountNode.querySelector('[data-hud="dash-cd"]')?.textContent).toBe('0.6s');
    expect(mountNode.querySelector('.ge-low-hp-vignette')?.getAttribute('data-active')).toBe(
      'true',
    );
    expect(mountNode.querySelector('.ge-hud-boss-wrap')?.getAttribute('data-active')).toBe('true');
    expect(mountNode.querySelector('.ge-hud-boss-wrap')?.getAttribute('data-state')).toBe(
      'vulnerable',
    );
    expect(mountNode.querySelector('[data-hud="objective"]')?.textContent).toBe(
      SLICE_STRINGS.phases[3],
    );

    // Enraged transition & damage tick
    hud.update({
      phase: 5,
      hp: 80,
      hpMax: 100,
      score: 13000,
      bulletsAlive: 9876,
      pulseCdS: 3.2,
      dashCdS: 0,
      bossHp: 100,
      bossHpMax: 1000,
      flags: SLICE_FLAG_BOSS_ENRAGED,
    });
    expect(mountNode.querySelector('.ge-hud-boss-wrap')?.getAttribute('data-state')).toBe('enraged');
    expect(mountNode.querySelector('.ge-low-hp-vignette')?.getAttribute('data-active')).toBe(
      'false',
    );

    hud.triggerDamageFromDelta(10, 2);
    const eastTick = mountNode.querySelector('.ge-dmg-tick[data-dir="e"]')!;
    expect(eastTick.getAttribute('data-active')).toBe('true');
    vi.advanceTimersByTime(300);
    expect(eastTick.getAttribute('data-active')).toBe('false');

    // Reduce effects suppresses damage ticks
    hud.setReduceEffects(true);
    hud.triggerDamageTick('n');
    expect(mountNode.querySelector('.ge-dmg-tick[data-dir="n"]')?.getAttribute('data-active')).toBe(
      'false',
    );

    assertZeroInlineStyles(mountNode);
    hud.dispose();
    vi.useRealTimers();
  });

  it('renders CaptionBox cleanly with ARIA live status, scale classes, and timed dismissal', () => {
    vi.useFakeTimers();
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const captions = new CaptionBox({ mountNode, initialScale: 'lg' });
    const boxEl = mountNode.querySelector('.ge-caption-box')!;
    expect(boxEl.getAttribute('role')).toBe('status');
    expect(boxEl.getAttribute('aria-live')).toBe('polite');
    expect(boxEl.getAttribute('data-scale')).toBe('lg');
    expect(captions.isVisible()).toBe(false);

    captions.show('Vault door unlocking', 1500);
    expect(captions.isVisible()).toBe(true);
    expect(boxEl.textContent).toBe('Vault door unlocking');

    captions.setScale('sm');
    expect(boxEl.getAttribute('data-scale')).toBe('sm');

    vi.advanceTimersByTime(1600);
    expect(captions.isVisible()).toBe(false);
    expect(boxEl.textContent).toBe('');

    assertZeroInlineStyles(mountNode);
    captions.dispose();
    vi.useRealTimers();
  });

  it('maps SoundRadar azimuths to 8 directional sectors and disables cleanly', () => {
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const radar = new SoundRadar({ mountNode });
    radar.setAzimuthCue(0, 3);
    radar.setAzimuthCue(Math.PI * 0.5, 1);

    expect(
      mountNode.querySelector('.ge-radar-sector[data-sector="0"]')?.getAttribute('data-level'),
    ).toBe('3');
    expect(
      mountNode.querySelector('.ge-radar-sector[data-sector="2"]')?.getAttribute('data-level'),
    ).toBe('1');

    radar.setEnabled(false);
    expect(mountNode.querySelector('.ge-sound-radar')?.getAttribute('data-enabled')).toBe('false');
    expect(
      mountNode.querySelector('.ge-radar-sector[data-sector="0"]')?.getAttribute('data-level'),
    ).toBe('0');

    assertZeroInlineStyles(mountNode);
    radar.dispose();
  });

  it('manages TitleCard and EndCard interactions, localStorage best score, and copy callback', () => {
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const onPlay = vi.fn();
    const onWatchRun = vi.fn();
    const onOpenStressArena = vi.fn();
    const onOpenSettings = vi.fn();

    const title = new TitleCard({
      mountNode,
      initialDifficulty: 'normal',
      onPlay,
      onWatchRun,
      onOpenStressArena,
      onOpenSettings,
    });
    expect(title.isOpen()).toBe(true);

    const diffSelect = mountNode.querySelector<HTMLSelectElement>(
      'select[data-setting="title-difficulty"]',
    )!;
    diffSelect.value = 'stress';
    mountNode.querySelector<HTMLButtonElement>('button[data-action="open-accessibility"]')!.click();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    mountNode.querySelector<HTMLButtonElement>('button[data-action="play"]')!.click();
    expect(onPlay).toHaveBeenCalledWith('stress');
    expect(title.isOpen()).toBe(false);

    title.open();
    mountNode.querySelector<HTMLButtonElement>('button[data-action="watch-run"]')!.click();
    expect(onWatchRun).toHaveBeenCalledTimes(1);
    mountNode.querySelector<HTMLButtonElement>('button[data-action="stress-arena"]')!.click();
    expect(onOpenStressArena).toHaveBeenCalledTimes(1);

    const onRestart = vi.fn();
    const onCopyResult = vi.fn();
    const endCard = new EndCard({
      mountNode,
      storageKey: 'test:best',
      onRestart,
      onCopyResult,
    });
    expect(endCard.isOpen()).toBe(false);

    endCard.show({
      outcome: 'win',
      elapsedSeconds: 95.4,
      score: 4200,
      kills: 18,
      bulletsCancelled: 710,
    });
    expect(endCard.isOpen()).toBe(true);
    expect(mountNode.querySelector('[data-end-stat="time"]')?.textContent).toBe('1:35.4');
    expect(mountNode.querySelector('[data-end-stat="best"]')?.textContent).toBe('4200');

    // Second run with lower score preserves personal best
    endCard.show({
      outcome: 'lose',
      elapsedSeconds: 32.0,
      score: 1200,
      kills: 4,
      bulletsCancelled: 90,
    });
    expect(mountNode.querySelector('[data-end-stat="best"]')?.textContent).toBe('4200');

    mountNode.querySelector<HTMLButtonElement>('button[data-action="copy-result"]')!.click();
    expect(onCopyResult).toHaveBeenCalledTimes(1);
    expect(onCopyResult.mock.calls[0]?.[0]).toContain('Best 4200');

    mountNode.querySelector<HTMLButtonElement>('button[data-action="restart-end"]')!.click();
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(endCard.isOpen()).toBe(false);

    assertZeroInlineStyles(mountNode);
    title.dispose();
    endCard.dispose();
  });

  it('wires TouchControls with setPointerCapture drag-out recovery, custom buttons, and zero inline styles', () => {
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const transport = new LocalBufferInputTransport();
    const touchController = new TouchInputController({ transport });
    const touchUi = new TouchControls({
      mountNode,
      controller: touchController,
      initialVisible: true,
    });

    const fireBtn = touchUi.getTriggerButton('PrimaryFire')!;
    expect(fireBtn).toBeDefined();

    // PointerEvents in jsdom may lack native PointerEvent constructor; fallback to Event with props
    const makePtrEvent = (type: string, pointerId: number, x: number, y: number): Event => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        pointerId: number;
        clientX: number;
        clientY: number;
        pointerType: string;
      };
      ev.pointerId = pointerId;
      ev.clientX = x;
      ev.clientY = y;
      ev.pointerType = 'touch';
      return ev;
    };

    const drained = new ArrayBuffer(INPUT_FRAME_STATE_BYTES);
    const readHeldLo = (): number => {
      transport.drainIntoWasm(drained, 0);
      return new Uint32Array(drained)[0]!;
    };
    const readHeldHi = (): number => {
      transport.drainIntoWasm(drained, 0);
      return new Uint32Array(drained)[1]!;
    };

    fireBtn.dispatchEvent(makePtrEvent('pointerdown', 11, 200, 200));
    expect((readHeldLo() & (1 << InputAction.PrimaryFire)) !== 0).toBe(true);
    fireBtn.dispatchEvent(makePtrEvent('pointerup', 11, 200, 200));
    expect((readHeldLo() & (1 << InputAction.PrimaryFire)) !== 0).toBe(false);

    // Stick pad pointer capture + drag-out + pointerup / pointercancel recovery
    const stickPad = mountNode.querySelector<HTMLElement>('[data-touch-zone="stick"]')!;
    const lookZone = mountNode.querySelector<HTMLElement>('[data-touch-zone="look"]')!;
    const stickSetCap = vi.fn();
    const stickRelCap = vi.fn();
    const lookSetCap = vi.fn();
    const lookRelCap = vi.fn();
    stickPad.setPointerCapture = stickSetCap;
    stickPad.releasePointerCapture = stickRelCap;
    lookZone.setPointerCapture = lookSetCap;
    lookZone.releasePointerCapture = lookRelCap;

    stickPad.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 120, height: 120, right: 120, bottom: 120, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    stickPad.dispatchEvent(makePtrEvent('pointerdown', 12, 60, 60));
    expect(stickSetCap).toHaveBeenCalledWith(12);
    // Drag far outside stickPad bounds (x=400, y=-200) -> clamped vector stays active, then pointerup releases cleanly
    stickPad.dispatchEvent(makePtrEvent('pointermove', 12, 400, -200));
    const [lx, ly] = touchController.stickAxes;
    expect(lx).toBeGreaterThan(0.5);
    expect(ly).toBeLessThan(-0.5);
    stickPad.dispatchEvent(makePtrEvent('pointerup', 12, 400, -200));
    expect(stickRelCap).toHaveBeenCalledWith(12);
    expect(touchController.stickAxes).toEqual([0, 0]);
    expect(mountNode.querySelector('.ge-touch-stick-thumb')?.getAttribute('data-sx')).toBe('0');
    expect(mountNode.querySelector('.ge-touch-stick-thumb')?.getAttribute('data-sy')).toBe('0');

    // Stick pointercancel & throwing pointer capture (synthetic jsdom/Playwright safety) never throw or stick
    stickPad.setPointerCapture = () => {
      throw new DOMException('InvalidPointerId', 'NotFoundError');
    };
    stickPad.releasePointerCapture = () => {
      throw new DOMException('InvalidPointerId', 'NotFoundError');
    };
    expect(() => stickPad.dispatchEvent(makePtrEvent('pointerdown', 13, 60, 60))).not.toThrow();
    stickPad.dispatchEvent(makePtrEvent('pointermove', 13, 110, 60));
    expect(touchController.stickAxes[0]).toBeGreaterThan(0.5);
    expect(() => stickPad.dispatchEvent(makePtrEvent('pointercancel', 13, 500, 500))).not.toThrow();
    expect(touchController.stickAxes).toEqual([0, 0]);

    // Look zone pointer capture + drag-out release + lostpointercapture
    lookZone.dispatchEvent(makePtrEvent('pointerdown', 14, 700, 300));
    expect(lookSetCap).toHaveBeenCalledWith(14);
    lookZone.dispatchEvent(makePtrEvent('pointermove', 14, 720, 290));
    lookZone.dispatchEvent(makePtrEvent('pointercancel', 14, -50, -50));
    expect(lookRelCap).toHaveBeenCalledWith(14);
    const lookSnap = transport.drainToSnapshot();
    expect(lookSnap.mouseDxPx).toBeGreaterThan(0);

    // Subsequent look move after release must NOT emit residual deltas
    lookZone.dispatchEvent(makePtrEvent('pointermove', 14, 800, 300));
    expect(transport.drainToSnapshot().mouseDxPx).toBe(0);

    touchUi.setVisible(false);
    expect(touchUi.isVisible()).toBe(false);
    assertZeroInlineStyles(mountNode);
    touchUi.dispose();

    // Custom configurable TouchControls buttons (e.g., Foundry Breach / custom InputActionId >= 22)
    const customMount = document.createElement('div');
    document.body.appendChild(customMount);
    const customTossId = 22;
    const customDashId = 35; // bit 3 in high u32 word (35 - 32 = 3)
    const customUi = new TouchControls({
      mountNode: customMount,
      controller: touchController,
      initialVisible: true,
      buttons: [
        { trigger: customTossId, label: 'TOSS', primary: true },
        { trigger: customDashId, label: 'BLINK' },
      ],
    });

    expect(customUi.getTriggerButton('PrimaryFire')).toBeUndefined();
    expect(customUi.getTriggerButton('Ability1')).toBeUndefined();
    expect(customUi.getTriggerButton('PauseMenu')).toBeDefined();
    const tossBtn = customUi.getTriggerButton(customTossId)!;
    const blinkBtn = customUi.getTriggerButton(customDashId)!;
    expect(tossBtn.textContent).toBe('TOSS');
    expect(tossBtn.classList.contains('ge-touch-btn--fire')).toBe(true);
    expect(blinkBtn.textContent).toBe('BLINK');
    expect(blinkBtn.classList.contains('ge-touch-btn--fire')).toBe(false);

    tossBtn.dispatchEvent(makePtrEvent('pointerdown', 21, 100, 100));
    blinkBtn.dispatchEvent(makePtrEvent('pointerdown', 22, 120, 100));
    expect((readHeldLo() & (1 << customTossId)) !== 0).toBe(true);
    expect((readHeldHi() & (1 << (customDashId - 32))) !== 0).toBe(true);

    tossBtn.dispatchEvent(makePtrEvent('pointerup', 21, 100, 100));
    blinkBtn.dispatchEvent(makePtrEvent('pointerup', 22, 120, 100));
    expect((readHeldLo() & (1 << customTossId)) !== 0).toBe(false);
    expect((readHeldHi() & (1 << (customDashId - 32))) !== 0).toBe(false);

    assertZeroInlineStyles(customMount);
    customUi.dispose();

    // Two-button shared-actionId + lostpointercapture-after-pointerup regression test
    const sharedMount = document.createElement('div');
    document.body.appendChild(sharedMount);
    const sharedActionId = 26;
    const sharedUi = new TouchControls({
      mountNode: sharedMount,
      controller: touchController,
      initialVisible: true,
      buttons: [
        { trigger: sharedActionId, label: 'BTN A', primary: true },
        { trigger: sharedActionId, label: 'BTN B' },
      ],
    });
    const [btnA, btnB] = Array.from(
      sharedMount.querySelectorAll<HTMLButtonElement>(`[data-touch-trigger="${sharedActionId}"]`),
    );
    expect(btnA).toBeDefined();
    expect(btnB).toBeDefined();

    btnA!.dispatchEvent(makePtrEvent('pointerdown', 31, 100, 100));
    btnB!.dispatchEvent(makePtrEvent('pointerdown', 32, 150, 100));
    transport.drainToSnapshot();

    // pointerup followed by lostpointercapture on btnA must decrement refcount ONCE, keeping sharedActionId held via btnB
    btnA!.dispatchEvent(makePtrEvent('pointerup', 31, 100, 100));
    btnA!.dispatchEvent(makePtrEvent('lostpointercapture', 31, 100, 100));
    let sharedSnap = transport.drainToSnapshot();
    const sharedMask = 1n << BigInt(sharedActionId);
    expect((sharedSnap.buttonsHeld & sharedMask) !== 0n).toBe(true);
    expect((sharedSnap.buttonsReleasedLatch & sharedMask) !== 0n).toBe(false);

    // Releasing btnB + lostpointercapture releases sharedActionId cleanly once
    btnB!.dispatchEvent(makePtrEvent('pointerup', 32, 150, 100));
    sharedSnap = transport.drainToSnapshot();
    expect((sharedSnap.buttonsHeld & sharedMask) !== 0n).toBe(false);
    expect((sharedSnap.buttonsReleasedLatch & sharedMask) !== 0n).toBe(true);

    btnB!.dispatchEvent(makePtrEvent('lostpointercapture', 32, 150, 100));
    sharedSnap = transport.drainToSnapshot();
    expect((sharedSnap.buttonsReleasedLatch & sharedMask) !== 0n).toBe(false);

    assertZeroInlineStyles(sharedMount);
    sharedUi.dispose();
  });

  it('strips legacy ?mode=slice controls from default EngineUiOverlay while rendering provided or showSliceControls controls', () => {
    const defaultMount = document.createElement('div');
    document.body.appendChild(defaultMount);
    const keybinds = new KeybindRegistry();

    const defaultOverlay = new EngineUiOverlay({
      mountNode: defaultMount,
      keybinds,
    });
    expect(defaultMount.querySelector('button[data-action="restart"]')).toBeNull();
    expect(defaultMount.querySelector('select[data-setting="difficulty"]')).toBeNull();
    expect(defaultMount.querySelector('input[data-setting="reduce-effects"]')).toBeNull();
    expect(defaultMount.querySelector('input[data-setting="auto-fire"]')).toBeNull();
    expect(defaultMount.querySelector('input[data-setting="aim-assist"]')).toBeNull();
    expect(defaultMount.querySelector('select[data-setting="caption-scale"]')).toBeNull();
    expect(defaultMount.querySelector('.ge-a11y-grid')).toBeNull();
    expect(defaultMount.querySelector('button[data-action="resume"]')).not.toBeNull();
    assertZeroInlineStyles(defaultMount);
    defaultOverlay.dispose();

    // showSliceControls: true renders all slice controls even without handlers
    const sliceMount = document.createElement('div');
    document.body.appendChild(sliceMount);
    const sliceOverlay = new EngineUiOverlay({
      mountNode: sliceMount,
      keybinds,
      showSliceControls: true,
    });
    expect(sliceMount.querySelector('button[data-action="restart"]')).not.toBeNull();
    expect(sliceMount.querySelector('select[data-setting="difficulty"]')).not.toBeNull();
    expect(sliceMount.querySelector('input[data-setting="reduce-effects"]')).not.toBeNull();
    expect(sliceMount.querySelector('input[data-setting="auto-fire"]')).not.toBeNull();
    expect(sliceMount.querySelector('input[data-setting="aim-assist"]')).not.toBeNull();
    expect(sliceMount.querySelector('select[data-setting="caption-scale"]')).not.toBeNull();
    sliceOverlay.dispose();

    // Partial handler opt-in renders ONLY the matching control
    const partialMount = document.createElement('div');
    document.body.appendChild(partialMount);
    const partialOverlay = new EngineUiOverlay({
      mountNode: partialMount,
      keybinds,
      onReduceEffectsChange: () => {},
    });
    expect(partialMount.querySelector('button[data-action="restart"]')).toBeNull();
    expect(partialMount.querySelector('select[data-setting="difficulty"]')).toBeNull();
    expect(partialMount.querySelector('input[data-setting="reduce-effects"]')).not.toBeNull();
    expect(partialMount.querySelector('input[data-setting="auto-fire"]')).toBeNull();
    partialOverlay.dispose();
  });

  it('exposes Pause menu Restart, Difficulty, and Accessibility controls on EngineUiOverlay', () => {
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const keybinds = new KeybindRegistry();
    const onRestartRequested = vi.fn();
    const onDifficultyChange = vi.fn();
    const onReduceEffectsChange = vi.fn();
    const onAutoFireChange = vi.fn();
    const onAimAssistChange = vi.fn();
    const onCaptionScaleChange = vi.fn();

    const overlay = new EngineUiOverlay({
      mountNode,
      keybinds,
      onRestartRequested,
      onDifficultyChange,
      onReduceEffectsChange,
      onAutoFireChange,
      onAimAssistChange,
      onCaptionScaleChange,
    });

    overlay.pause();

    const diffSelect = mountNode.querySelector<HTMLSelectElement>(
      'select[data-setting="difficulty"]',
    )!;
    diffSelect.value = 'mobile';
    diffSelect.dispatchEvent(new Event('change'));
    expect(onDifficultyChange).toHaveBeenCalledWith('mobile');

    const toggleSetting = (name: string): void => {
      const box = mountNode.querySelector<HTMLInputElement>(`input[data-setting="${name}"]`)!;
      box.checked = true;
      box.dispatchEvent(new Event('change'));
    };
    toggleSetting('reduce-effects');
    toggleSetting('auto-fire');
    toggleSetting('aim-assist');
    expect(onReduceEffectsChange).toHaveBeenCalledWith(true);
    expect(onAutoFireChange).toHaveBeenCalledWith(true);
    expect(onAimAssistChange).toHaveBeenCalledWith(true);

    const capSelect = mountNode.querySelector<HTMLSelectElement>(
      'select[data-setting="caption-scale"]',
    )!;
    capSelect.value = 'lg';
    capSelect.dispatchEvent(new Event('change'));
    expect(onCaptionScaleChange).toHaveBeenCalledWith('lg');

    mountNode.querySelector<HTMLButtonElement>('button[data-action="restart"]')!.click();
    expect(onRestartRequested).toHaveBeenCalledTimes(1);
    expect(overlay.isPaused()).toBe(false);

    assertZeroInlineStyles(mountNode);
    overlay.dispose();
  });
});
