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

  it('wires TouchControls to TouchInputController with zero inline styles', () => {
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

    fireBtn.dispatchEvent(makePtrEvent('pointerdown', 11, 200, 200));
    expect((readHeldLo() & (1 << InputAction.PrimaryFire)) !== 0).toBe(true);
    fireBtn.dispatchEvent(makePtrEvent('pointerup', 11, 200, 200));
    expect((readHeldLo() & (1 << InputAction.PrimaryFire)) !== 0).toBe(false);

    const stickPad = mountNode.querySelector<HTMLElement>('[data-touch-zone="stick"]')!;
    stickPad.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 120, height: 120, right: 120, bottom: 120, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    stickPad.dispatchEvent(makePtrEvent('pointerdown', 12, 60, 60));
    stickPad.dispatchEvent(makePtrEvent('pointermove', 12, 110, 10));
    const [lx, ly] = touchController.stickAxes;
    expect(lx).toBeGreaterThan(0.5);
    expect(ly).toBeLessThan(-0.5);
    stickPad.dispatchEvent(makePtrEvent('pointerup', 12, 110, 10));

    touchUi.setVisible(false);
    expect(touchUi.isVisible()).toBe(false);
    assertZeroInlineStyles(mountNode);
    touchUi.dispose();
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
