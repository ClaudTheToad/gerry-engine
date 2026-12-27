import { describe, expect, it, vi } from 'vitest';
import { InputAction } from '@gerry-engine/abi';
import {
  CUSTOM_ACTION_MAX_BIT,
  CUSTOM_ACTION_MIN_BIT,
  KeybindRegistry,
  LocalBufferInputTransport,
  SabAtomicInputTransport,
  TouchInputController,
} from '../src/index';

describe('Platform Input — Custom Action Registry (22..63) & Multi-Touch Controller', () => {
  it('allocates custom action bits 22..63 cleanly, handles conflicts, and rejects exhaustion past bit 63', () => {
    const kb = new KeybindRegistry();

    const toss = kb.registerAction('toss', ['KeyG', 'KeyB']);
    const dash = kb.registerAction('dash', ['KeyC']); // conflicts with Crouch secondaryCode
    expect(toss).toBe(CUSTOM_ACTION_MIN_BIT);
    expect(dash).toBe(CUSTOM_ACTION_MIN_BIT + 1);
    expect(kb.resolveCode('KeyG')).toBe(toss);
    expect(kb.resolveCode('KeyB')).toBe(toss);
    expect(kb.resolveCode('KeyC')).toBe(dash);
    expect(kb.getActionId('toss')).toBe(toss);

    // Re-registering the same name returns the same bit and replaces old keys
    const tossAgain = kb.registerAction('toss', ['KeyT']);
    expect(tossAgain).toBe(toss);
    expect(kb.resolveCode('KeyG')).toBeUndefined();
    expect(kb.resolveCode('KeyT')).toBe(toss);

    // Fill remaining custom bits up to 63
    let lastBit = dash;
    for (let i = 2; i < CUSTOM_ACTION_MAX_BIT - CUSTOM_ACTION_MIN_BIT + 1; i++) {
      lastBit = kb.registerAction(`custom_${i}`, []);
    }
    expect(lastBit).toBe(CUSTOM_ACTION_MAX_BIT);
    expect(() => kb.registerAction('overflow_action', [])).toThrow(/exhausted/i);

    // Empty name is rejected
    expect(() => kb.registerAction('   ', [])).toThrow(/non-empty/i);
  });

  it('drives virtual left stick (writeGamepadAxes), right-half drag-look (addMouseDelta), and multi-touch action triggers', () => {
    for (const transport of [new SabAtomicInputTransport(), new LocalBufferInputTransport()]) {
      const onPause = vi.fn();
      const visualLog: Array<[number, number, boolean]> = [];
      const touch = new TouchInputController({
        transport,
        stickMaxRadiusPx: 50,
        stickDeadzone: 0.1,
        lookSensitivity: 2.0,
        nowUs: () => 50_000,
        onPauseToggleRequested: onPause,
        onStickVisualChange: (nx, ny, active) => visualLog.push([nx, ny, active]),
      });

      const bounds = { left: 0, top: 0, width: 1000, height: 600 };

      // 1. Left-half pointer -> virtual stick; pushing up (-Y) writes negative LY (move forward)
      expect(
        touch.handleSurfacePointerDown({ pointerId: 1, clientX: 200, clientY: 400 }, bounds),
      ).toBe('stick');
      touch.handleSurfacePointerMove({ pointerId: 1, clientX: 200, clientY: 350 }); // dy = -50 -> ly = -1.0
      let snap = transport.drainToSnapshot();
      expect(snap.gamepadAxes[0]).toBeCloseTo(0, 3);
      expect(snap.gamepadAxes[1]).toBeCloseTo(-1.0, 3);
      expect(visualLog.at(-1)).toEqual([0, -1, true]);

      // 2. Right-half pointer concurrently -> drag-look addMouseDelta without disturbing stick!
      expect(
        touch.handleSurfacePointerDown({ pointerId: 2, clientX: 700, clientY: 300 }, bounds),
      ).toBe('look');
      touch.handleSurfacePointerMove({
        pointerId: 2,
        clientX: 715,
        clientY: 290,
        timeStamp: 60,
      });
      snap = transport.drainToSnapshot();
      expect(snap.mouseDxPx).toBeCloseTo(30, 3); // 15 * 2.0
      expect(snap.mouseDyPx).toBeCloseTo(-20, 3); // -10 * 2.0
      expect(snap.gamepadAxes[1]).toBeCloseTo(-1.0, 3);

      // 3. Touch action triggers: PrimaryFire, Ability1, Ability2, Interact, PauseMenu
      touch.pressTrigger('PrimaryFire', 10, 70);
      touch.pressTrigger('Ability1', 11, 71);
      touch.pressTrigger('Ability2', 12, 72);
      touch.pressTrigger('Interact', 13, 73);
      snap = transport.drainToSnapshot();
      for (const actionId of [
        InputAction.PrimaryFire,
        InputAction.Ability1,
        InputAction.Ability2,
        InputAction.Interact,
      ]) {
        expect((snap.buttonsHeld & (1n << BigInt(actionId))) !== 0n).toBe(true);
        expect((snap.buttonsPressedLatch & (1n << BigInt(actionId))) !== 0n).toBe(true);
      }

      // PauseMenu trigger invokes onPauseToggleRequested
      touch.pressTrigger('PauseMenu', 14, 74);
      expect(onPause).toHaveBeenCalledOnce();

      // Releasing triggers + ending stick zeroes axes and latches releases
      touch.releaseTrigger('PrimaryFire', 10, 75);
      touch.handleSurfacePointerUp({ pointerId: 1, clientX: 200, clientY: 350 });
      touch.handleSurfacePointerCancel({ pointerId: 2, clientX: 715, clientY: 290 });
      snap = transport.drainToSnapshot();
      expect((snap.buttonsHeld & (1n << BigInt(InputAction.PrimaryFire))) !== 0n).toBe(false);
      expect((snap.buttonsReleasedLatch & (1n << BigInt(InputAction.PrimaryFire))) !== 0n).toBe(true);
      expect(snap.gamepadAxes[0]).toBe(0);
      expect(snap.gamepadAxes[1]).toBe(0);

      // uiCaptured flushes remaining held triggers (Ability1, Ability2, Interact)
      touch.setUiInputCaptured(true);
      snap = transport.drainToSnapshot();
      expect(snap.buttonsHeld).toBe(0n);
    }
  });
});
