import { describe, expect, it, vi } from 'vitest';
import { InputAction } from '@gerry-engine/abi';
import {
  CUSTOM_ACTION_MAX_BIT,
  CUSTOM_ACTION_MIN_BIT,
  GamepadPoller,
  KeybindRegistry,
  LocalBufferInputTransport,
  PointerKeyboardController,
  SabAtomicInputTransport,
  TouchInputController,
} from '../src/index';

describe('Platform Input — Custom Action Registry (22..63), Mouse/Pad Bindings & Multi-Touch Controller', () => {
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

  it('binds ActionSpec.mouse and ActionSpec.pad via Map<number, InputActionId> and wires into PointerKeyboardController & GamepadPoller', () => {
    const kb = new KeybindRegistry();

    // Default mouse & pad mappings preserved before custom registration
    expect(kb.resolveMouseButton(0)).toBe(InputAction.PrimaryFire);
    expect(kb.resolveMouseButton(1)).toBe(InputAction.Melee);
    expect(kb.resolveMouseButton(2)).toBe(InputAction.SecondaryFire);
    expect(kb.resolveMouseButton(3)).toBeUndefined();
    expect(kb.resolveGamepadButton(0)).toBe(InputAction.Jump);
    expect(kb.resolveGamepadButton(8)).toBeUndefined();

    const ids = kb.applyManifestKeybinds({
      toss: {
        keys: ['KeyG'],
        mouse: ['right', 3],
        pad: ['East', 'Select'],
      },
      dash: {
        keys: ['ShiftRight'],
        mouse: ['middle'],
        pad: ['LB', 'RB'],
      },
      altAttack: {
        mouse: 4,
        pad: ['RT', 14],
      },
    });

    const tossId = ids['toss']!;
    const dashId = ids['dash']!;
    const altId = ids['altAttack']!;

    expect(kb.resolveCode('KeyG')).toBe(tossId);
    expect(kb.resolveMouseButton(2)).toBe(tossId); // right overrides default SecondaryFire
    expect(kb.resolveMouseButton(3)).toBe(tossId); // side button 3
    expect(kb.resolveMouseButton(0)).toBe(InputAction.PrimaryFire); // left default intact
    expect(kb.resolveMouseButton(1)).toBe(dashId); // middle overrides default Melee
    expect(kb.resolveMouseButton(4)).toBe(altId);

    expect(kb.resolveGamepadButton(1)).toBe(tossId); // East overrides default Crouch
    expect(kb.resolveGamepadButton(8)).toBe(tossId); // Select
    expect(kb.resolveGamepadButton(4)).toBe(dashId); // LB
    expect(kb.resolveGamepadButton(5)).toBe(dashId); // RB
    expect(kb.resolveGamepadButton(7)).toBe(altId); // RT
    expect(kb.resolveGamepadButton(14)).toBe(altId); // D-pad Left
    expect(kb.resolveGamepadButton(0)).toBe(InputAction.Jump); // South default intact

    // Validation rejects invalid mouse/pad inputs atomically without allocating a bit
    expect(() => kb.registerAction('badMouse', { mouse: ['invalid' as 'left'] })).toThrow();
    expect(() => kb.registerAction('badMouseNum', { mouse: [-1] })).toThrow();
    expect(() => kb.registerAction('badPadName', { pad: ['Center' as 'South'] })).toThrow();
    expect(() => kb.registerAction('badPadRange', { pad: [16] })).toThrow();
    expect(kb.getActionId('badMouse')).toBeUndefined();

    // Conflict eviction: stealing 'right' mouse and 'East' pad updates previous owner and cleans up on re-register
    const stealId = kb.registerAction('steal', { mouse: ['right'], pad: ['East'] });
    expect(kb.resolveMouseButton(2)).toBe(stealId);
    expect(kb.resolveMouseButton(3)).toBe(tossId);
    expect(kb.resolveGamepadButton(1)).toBe(stealId);
    expect(kb.resolveGamepadButton(8)).toBe(tossId);

    kb.registerAction('steal', { keys: ['KeyX'] });
    expect(kb.resolveMouseButton(2)).toBeUndefined();
    expect(kb.resolveGamepadButton(1)).toBeUndefined();

    // PointerKeyboardController dispatches custom mouse button 3 & 4 into buttonsHeld
    for (const transport of [new SabAtomicInputTransport(), new LocalBufferInputTransport()]) {
      const pk = new PointerKeyboardController({ transport, keybinds: kb });
      pk.handlePointerDown({ button: 3, buttons: 8, movementX: 0, movementY: 0, timeStamp: 10 });
      pk.handlePointerDown({ button: 4, buttons: 24, movementX: 0, movementY: 0, timeStamp: 11 });
      let snap = transport.drainToSnapshot();
      expect((snap.buttonsHeld & (1n << BigInt(tossId))) !== 0n).toBe(true);
      expect((snap.buttonsHeld & (1n << BigInt(altId))) !== 0n).toBe(true);

      pk.handlePointerUp({ button: 3, buttons: 16, movementX: 0, movementY: 0, timeStamp: 12 });
      pk.handlePointerUp({ button: 4, buttons: 0, movementX: 0, movementY: 0, timeStamp: 13 });
      snap = transport.drainToSnapshot();
      expect((snap.buttonsHeld & (1n << BigInt(tossId))) !== 0n).toBe(false);
      expect((snap.buttonsHeld & (1n << BigInt(altId))) !== 0n).toBe(false);
      expect((snap.buttonsReleasedLatch & (1n << BigInt(tossId))) !== 0n).toBe(true);
    }

    // GamepadPoller fires custom pad actions + preserves defaults + handles multi-button refcount & live rebind
    const gpTransport = new SabAtomicInputTransport();
    const pressedButtons = new Set<number>([0, 4, 5, 8]); // South (Jump), LB (dash), RB (dash), Select (toss)
    let r2Val = 0.8; // RT (altId)
    const onPause = vi.fn();
    const poller = new GamepadPoller({
      transport: gpTransport,
      keybinds: kb,
      onPauseToggleRequested: onPause,
      getGamepads: () => [
        {
          index: 0,
          connected: true,
          mapping: 'standard',
          axes: [0, 0, 0, 0],
          buttons: Array.from({ length: 16 }, (_, idx) => ({
            pressed: pressedButtons.has(idx) || (idx === 7 && r2Val > 0.45),
            value: idx === 7 ? r2Val : pressedButtons.has(idx) ? 1 : 0,
          })),
        },
      ],
    });

    poller.poll();
    let gpSnap = gpTransport.drainToSnapshot();
    expect((gpSnap.buttonsHeld & (1n << BigInt(InputAction.Jump))) !== 0n).toBe(true);
    expect((gpSnap.buttonsHeld & (1n << BigInt(dashId))) !== 0n).toBe(true);
    expect((gpSnap.buttonsHeld & (1n << BigInt(tossId))) !== 0n).toBe(true);
    expect((gpSnap.buttonsHeld & (1n << BigInt(altId))) !== 0n).toBe(true);

    // Releasing LB while RB stays held keeps dashId held via ref-count!
    pressedButtons.delete(4);
    r2Val = 0.1;
    poller.poll();
    gpSnap = gpTransport.drainToSnapshot();
    expect((gpSnap.buttonsHeld & (1n << BigInt(dashId))) !== 0n).toBe(true);
    expect((gpSnap.buttonsHeld & (1n << BigInt(altId))) !== 0n).toBe(false);

    // Live rebind while Select (8) is held cleanly releases tossId and presses new owner
    const reboundId = kb.registerAction('rebound', { pad: ['Select'] });
    poller.poll();
    gpSnap = gpTransport.drainToSnapshot();
    expect((gpSnap.buttonsHeld & (1n << BigInt(tossId))) !== 0n).toBe(false);
    expect((gpSnap.buttonsReleasedLatch & (1n << BigInt(tossId))) !== 0n).toBe(true);
    expect((gpSnap.buttonsHeld & (1n << BigInt(reboundId))) !== 0n).toBe(true);
    expect((gpSnap.buttonsPressedLatch & (1n << BigInt(reboundId))) !== 0n).toBe(true);

    // Start (9) still triggers pause callback cleanly
    pressedButtons.add(9);
    poller.poll();
    expect(onPause).toHaveBeenCalledOnce();
  });

  it('supports TouchInputController sensitivity/invertY hooks, visual listeners, and uiCaptured flushing', () => {
    const transport = new SabAtomicInputTransport();
    const touch = new TouchInputController({
      transport,
      lookSensitivity: 1.5,
      invertY: false,
    });

    expect(touch.getLookSensitivity()).toBe(1.5);
    expect(touch.getInvertY()).toBe(false);

    touch.setLookSensitivity(2.0);
    touch.setInvertY(true);
    expect(touch.getLookSensitivity()).toBe(2.0);
    expect(touch.getInvertY()).toBe(true);

    touch.startLook(5, 100, 100);
    touch.moveLook(5, 110, 105);
    let snap = transport.drainToSnapshot();
    expect(snap.mouseDxPx).toBeCloseTo(20, 3);
    expect(snap.mouseDyPx).toBeCloseTo(-10, 3); // inverted Y

    const visualEvents: Array<[number, number, boolean]> = [];
    const unsubscribe = touch.addStickVisualListener((nx, ny, active) => {
      visualEvents.push([nx, ny, active]);
    });
    touch.startStick(6, 50, 20, 50, 50);
    expect(visualEvents.at(-1)?.[2]).toBe(true);

    touch.setUiInputCaptured(true);
    expect(touch.isUiInputCaptured()).toBe(true);
    expect(visualEvents.at(-1)).toEqual([0, 0, false]);
    expect(touch.stickAxes).toEqual([0, 0]);

    unsubscribe();
    touch.setUiInputCaptured(false);
    expect(touch.isUiInputCaptured()).toBe(false);
    void snap;

    // Tracked pointer releaseTrigger(pointerId >= 0) is strictly idempotent:
    // two pointers sharing an actionId + duplicate release on pointer 10 (e.g. pointerup + lostpointercapture)
    // must NOT double-decrement refcount or emit spurious releaseAction.
    const sharedActionId = 25;
    const sharedBit = 1n << BigInt(sharedActionId);
    touch.pressTrigger(sharedActionId, 10, 100);
    touch.pressTrigger(sharedActionId, 11, 101);
    snap = transport.drainToSnapshot();
    expect((snap.buttonsHeld & sharedBit) !== 0n).toBe(true);

    touch.releaseTrigger(sharedActionId, 10, 102);
    touch.releaseTrigger(sharedActionId, 10, 103); // duplicate release for pointerId 10
    snap = transport.drainToSnapshot();
    expect((snap.buttonsHeld & sharedBit) !== 0n).toBe(true);
    expect((snap.buttonsReleasedLatch & sharedBit) !== 0n).toBe(false);

    touch.releaseTrigger(sharedActionId, 11, 104);
    snap = transport.drainToSnapshot();
    expect((snap.buttonsHeld & sharedBit) !== 0n).toBe(false);
    expect((snap.buttonsReleasedLatch & sharedBit) !== 0n).toBe(true);

    // Duplicate release after full release emits zero extra release latches
    touch.releaseTrigger(sharedActionId, 11, 105);
    snap = transport.drainToSnapshot();
    expect((snap.buttonsReleasedLatch & sharedBit) !== 0n).toBe(false);

    // Press + release while uiCaptured === true with pointerId >= 0 is a clean no-op
    touch.setUiInputCaptured(true);
    touch.pressTrigger(sharedActionId, 12, 106);
    touch.releaseTrigger(sharedActionId, 12, 107);
    snap = transport.drainToSnapshot();
    expect((snap.buttonsReleasedLatch & sharedBit) !== 0n).toBe(false);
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
