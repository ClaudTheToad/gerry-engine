import { describe, expect, it, vi } from 'vitest';
import {
  INPUT_FIXED_INV_SCALE,
  INPUT_STATUS_GAMEPAD_ACTIVE,
  INPUT_STATUS_POINTER_LOCKED,
  INPUT_STATUS_UNADJUSTED_MOVEMENT,
  INPUT_STATUS_WEBHID_ACTIVE,
  INPUT_STATUS_WINDOW_FOCUSED,
  InputAction,
  createInputBufferViews,
} from '@gerry-engine/abi';
import {
  DUALSENSE_PRODUCT_ID,
  GamepadPoller,
  KeybindRegistry,
  LocalBufferInputTransport,
  PointerKeyboardController,
  SONY_VENDOR_ID,
  SabAtomicInputTransport,
  WebHidDualSenseModule,
  applyScaledRadialDeadzone,
  createEmptyInputSnapshot,
} from '../src/index';

describe('Gate 0.1 — Platform Input Sub-Frame Latching, 100k Coalesced Q24.8 & Mode A/B Parity', () => {
  it('captures 100,000 synthetic 1000 Hz coalesced mouse micro-deltas with ZERO Q24.8 cumulative drift', () => {
    const transport = new SabAtomicInputTransport();
    const controller = new PointerKeyboardController({ transport });
    const snapshot = createEmptyInputSnapshot();

    let analyticalSumX = 0;
    let analyticalSumY = 0;
    let drainedSumX = 0;
    let drainedSumY = 0;

    // 10,000 frames @ 100 Hz (10 coalesced 1000 Hz USB reports per frame = 100,000 micro-deltas)
    const coalescedBatch: Array<{ movementX: number; movementY: number }> = Array.from(
      { length: 10 },
      () => ({ movementX: 0, movementY: 0 }),
    );

    let sampleIdx = 0;
    for (let frame = 0; frame < 10_000; frame++) {
      for (let sub = 0; sub < 10; sub++) {
        // Non-dyadic fractional sub-pixel values that would drift massively without error diffusion
        const dx = Math.sin(sampleIdx * 0.0173) * 1.3719 + 0.0053;
        const dy = Math.cos(sampleIdx * 0.0231) * 0.9147 - 0.0031;
        coalescedBatch[sub] = { movementX: dx, movementY: dy };
        analyticalSumX += dx;
        analyticalSumY += dy;
        sampleIdx++;
      }

      controller.handlePointerMove({
        button: -1,
        buttons: 1, // active primary-button drag (or pointer lock) required for camera look
        movementX: 0,
        movementY: 0,
        timeStamp: frame * 10,
        getCoalescedEvents: () => coalescedBatch,
      });

      transport.drainToSnapshot(snapshot);
      drainedSumX += snapshot.mouseDxPx;
      drainedSumY += snapshot.mouseDyPx;
    }

    expect(sampleIdx).toBe(100_000);
    // Error-diffused Q24.8 residual bounds total cumulative error across 100,000 samples to <= 0.5 LSB (1/512 px)!
    expect(Math.abs(drainedSumX - analyticalSumX)).toBeLessThanOrEqual(INPUT_FIXED_INV_SCALE * 0.5 + 1e-6);
    expect(Math.abs(drainedSumY - analyticalSumY)).toBeLessThanOrEqual(INPUT_FIXED_INV_SCALE * 0.5 + 1e-6);
  });

  it('captures 1,000 < 2 ms sub-frame click taps with 0 dropped latches (100.00% capture rate)', () => {
    const transport = new SabAtomicInputTransport();
    const controller = new PointerKeyboardController({ transport });
    const snapshot = createEmptyInputSnapshot();
    const fireBit = 1n << BigInt(InputAction.PrimaryFire);

    let capturedPresses = 0;
    let capturedReleases = 0;

    for (let frame = 0; frame < 1_000; frame++) {
      const frameStartMs = frame * 8.333;
      // Rapid mechanical switch tap: down at +0.35ms, up at +1.75ms (1.40ms duration < 8.33ms 120Hz frame)
      controller.handlePointerDown({
        button: 0,
        movementX: 0,
        movementY: 0,
        timeStamp: frameStartMs + 0.35,
      });
      controller.handlePointerUp({
        button: 0,
        movementX: 0,
        movementY: 0,
        timeStamp: frameStartMs + 1.75,
      });

      transport.drainToSnapshot(snapshot);
      // At end of frame, live button is NOT held, yet both pressed & released latches MUST be observed!
      expect(snapshot.buttonsHeld & fireBit).toBe(0n);
      if ((snapshot.buttonsPressedLatch & fireBit) !== 0n) capturedPresses++;
      if ((snapshot.buttonsReleasedLatch & fireBit) !== 0n) capturedReleases++;

      // Next idle drain must see latches atomically cleared to 0
      const idleSnap = transport.drainToSnapshot();
      expect(idleSnap.buttonsPressedLatch).toBe(0n);
      expect(idleSnap.buttonsReleasedLatch).toBe(0n);
    }

    expect(capturedPresses).toBe(1_000);
    expect(capturedReleases).toBe(1_000);
  });

  it('guarantees physical scancode parity across French AZERTY (ZQSD) and US QWERTY (WASD) & ignores key repeat', () => {
    const sabTransport = new SabAtomicInputTransport();
    const azertyController = new PointerKeyboardController({ transport: sabTransport });

    // On French AZERTY, pressing physical top-left Z/Q/S/D keys emits physical codes KeyW/KeyA/KeyS/KeyD
    azertyController.handleKeyDown({ code: 'KeyW', repeat: false, timeStamp: 1 });
    azertyController.handleKeyDown({ code: 'KeyA', repeat: false, timeStamp: 2 });
    // OS auto-repeat on held key must not re-fire pressed latch after drain
    const snap1 = sabTransport.drainToSnapshot();
    const expectedMask =
      (1n << BigInt(InputAction.MoveForward)) | (1n << BigInt(InputAction.MoveLeft));
    expect(snap1.buttonsHeld).toBe(expectedMask);
    expect(snap1.buttonsPressedLatch).toBe(expectedMask);

    azertyController.handleKeyDown({ code: 'KeyW', repeat: true, timeStamp: 20 });
    const snap2 = sabTransport.drainToSnapshot();
    expect(snap2.buttonsHeld).toBe(expectedMask);
    expect(snap2.buttonsPressedLatch).toBe(0n);
  });

  it('flushes stuck held keys and latches releases on window blur / focus loss', () => {
    const transport = new SabAtomicInputTransport();
    const controller = new PointerKeyboardController({ transport, nowUs: () => 55_000 });

    controller.handleKeyDown({ code: 'KeyW', repeat: false, timeStamp: 10 });
    controller.handleKeyDown({ code: 'ShiftLeft', repeat: false, timeStamp: 12 });
    controller.handlePointerDown({ button: 0, movementX: 0, movementY: 0, timeStamp: 15 });
    transport.drainToSnapshot(); // clear initial pressed latches while buttons stay held

    controller.handleFocusLost();
    const flushed = transport.drainToSnapshot();
    const expectedMask =
      (1n << BigInt(InputAction.MoveForward)) |
      (1n << BigInt(InputAction.Sprint)) |
      (1n << BigInt(InputAction.PrimaryFire));

    expect(flushed.buttonsHeld).toBe(0n);
    expect(flushed.buttonsReleasedLatch).toBe(expectedMask);
    expect((flushed.statusFlags & INPUT_STATUS_WINDOW_FOCUSED) !== 0).toBe(false);
  });

  it('degrades gracefully when requestPointerLock({ unadjustedMovement: true }) is rejected by OS/browser', async () => {
    const transport = new SabAtomicInputTransport();
    const controller = new PointerKeyboardController({ transport });

    const callLog: Array<{ unadjustedMovement?: boolean } | undefined> = [];
    const fallbackElement = {
      async requestPointerLock(opts?: { unadjustedMovement?: boolean }): Promise<void> {
        callLog.push(opts);
        if (opts?.unadjustedMovement) {
          throw new DOMException('unadjustedMovement not supported on Wayland', 'NotSupportedError');
        }
      },
    };

    const res = await controller.requestRawPointerLock(fallbackElement);
    expect(res).toEqual({ locked: true, unadjustedMovement: false });
    expect(callLog).toEqual([{ unadjustedMovement: true }, undefined]);

    const snap = transport.drainToSnapshot();
    expect((snap.statusFlags & INPUT_STATUS_POINTER_LOCKED) !== 0).toBe(true);
    expect((snap.statusFlags & INPUT_STATUS_UNADJUSTED_MOVEMENT) !== 0).toBe(false);
  });

  it('produces bit-for-bit identical 64-byte Wasm linear memory writes between Mode A (SAB) and Mode B (LocalBuffer)', () => {
    const modeA = new SabAtomicInputTransport();
    const modeB = new LocalBufferInputTransport();

    for (const t of [modeA, modeB]) {
      t.pressAction(InputAction.Jump, 123_456);
      t.pressAction(InputAction.PrimaryFire, 123_500);
      t.releaseAction(InputAction.PrimaryFire, 123_900);
      t.addMouseDelta(14.75, -6.125, 124_000);
      t.addWheelDelta(1.5, 124_000);
      t.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, true);
      t.setActiveGamepadIndex(1);
      t.writeGamepadAxes(-0.5, 0.75, 0.25, -1.0, 0.0, 1.0);
    }

    const wasmMemA = new ArrayBuffer(256);
    const wasmMemB = new ArrayBuffer(256);
    const offset = 64;

    modeA.drainIntoWasm(wasmMemA, offset);
    modeB.drainIntoWasm(wasmMemB, offset);

    const bytesA = new Uint8Array(wasmMemA, offset, 64);
    const bytesB = new Uint8Array(wasmMemB, offset, 64);
    expect(Array.from(bytesA)).toEqual(Array.from(bytesB));

    const wasmViews = createInputBufferViews(wasmMemA, offset);
    expect(wasmViews.u32[15]).toBe(1); // frame_epoch == 1
  });

  it('filters gamepad drift via scaled radial deadzone and maps W3C axes/buttons + opt-in WebHID DualSense', async () => {
    // Sub-threshold stick drift (hypot(0.06, 0.08) = 0.10 <= 0.12) must zero cleanly
    expect(applyScaledRadialDeadzone(0.06, 0.08, 0.12, 0.95)).toEqual([0, 0]);
    // Full deflection (>= 0.95) saturates cleanly to unit length
    const full = applyScaledRadialDeadzone(0.98, 0, 0.12, 0.95);
    expect(full[0]).toBeCloseTo(1.0, 5);

    const transport = new SabAtomicInputTransport();
    const playEffect = vi.fn().mockResolvedValue(undefined);
    const poller = new GamepadPoller({
      transport,
      nowUs: () => 99_000,
      getGamepads: () => [
        {
          index: 0,
          connected: true,
          axes: [0.05, 0.05, 0.95, 0.0],
          buttons: Array.from({ length: 16 }, (_, idx) => ({
            pressed: idx === 0,
            value: idx === 7 ? 0.98 : idx === 0 ? 1 : 0,
          })),
          vibrationActuator: { playEffect },
        },
      ],
    });

    poller.poll();
    const snap = transport.drainToSnapshot();
    expect((snap.statusFlags & INPUT_STATUS_GAMEPAD_ACTIVE) !== 0).toBe(true);
    expect(snap.gamepadAxes[0]).toBe(0); // filtered out by radial deadzone
    expect(snap.gamepadAxes[1]).toBe(0);
    expect(snap.gamepadAxes[2]).toBeCloseTo(1.0, 3);
    expect(snap.gamepadAxes[5]).toBeCloseTo(1.0, 3); // R2 trigger
    expect((snap.buttonsHeld & (1n << BigInt(InputAction.Jump))) !== 0n).toBe(true);
    expect((snap.buttonsHeld & (1n << BigInt(InputAction.PrimaryFire))) !== 0n).toBe(true);

    expect(await poller.triggerDualRumble(0.4, 0.8, 120)).toBe(true);
    expect(playEffect).toHaveBeenCalledOnce();

    // Non-Chromium fallback (Firefox/Safari: navigator.hid absent)
    const unsupportedHid = new WebHidDualSenseModule(transport, null);
    expect(unsupportedHid.isSupported()).toBe(false);
    expect(await unsupportedHid.requestAndConnect()).toBe(false);

    // Opt-in Chromium WebHID DualSense Output Report 0x02 verification
    const sendReport = vi.fn().mockResolvedValue(undefined);
    const mockDevice = {
      opened: false,
      vendorId: SONY_VENDOR_ID,
      productId: DUALSENSE_PRODUCT_ID,
      productName: 'DualSense Wireless Controller',
      open: async () => {
        mockDevice.opened = true;
      },
      close: async () => {
        mockDevice.opened = false;
      },
      sendReport,
    };
    const mockHid = new WebHidDualSenseModule(transport, {
      requestDevice: async ({ filters }) => {
        expect(filters[0]?.vendorId).toBe(SONY_VENDOR_ID);
        expect(filters[0]?.productId).toBe(DUALSENSE_PRODUCT_ID);
        return [mockDevice];
      },
    });

    expect(await mockHid.requestAndConnect()).toBe(true);
    expect(
      await mockHid.setAdaptiveTriggers(
        { mode: 'continuous', startPosition: 40, force: 180 },
        { mode: 'weapon-section', startPosition: 70, endPosition: 160, force: 255 },
      ),
    ).toBe(true);
    expect(sendReport).toHaveBeenCalledOnce();
    expect(sendReport.mock.calls[0]?.[0]).toBe(0x02);
    const hidSnap = transport.drainToSnapshot();
    expect((hidSnap.statusFlags & INPUT_STATUS_WEBHID_ACTIVE) !== 0).toBe(true);
  });

  it('resolves primary keybind conflicts cleanly without corrupting subsequent rebinds', () => {
    const kb = new KeybindRegistry();
    // MoveForward starts on KeyW (secondary ArrowUp); Jump starts on Space
    kb.rebindActionPrimary(InputAction.Jump, 'KeyW');
    expect(kb.resolveCode('KeyW')).toBe(InputAction.Jump);
    expect(kb.resolveCode('Space')).toBeUndefined();

    // MoveForward should have promoted its secondary ArrowUp to primaryCode (not still claim KeyW!)
    const bindingsAfterConflict = kb.listBindings();
    const moveFwd = bindingsAfterConflict.find((b) => b.actionId === InputAction.MoveForward)!;
    expect(moveFwd.primaryCode).toBe('ArrowUp');

    // Rebinding MoveForward later MUST NOT delete Jump's KeyW binding!
    kb.rebindActionPrimary(InputAction.MoveForward, 'KeyI');
    expect(kb.resolveCode('KeyI')).toBe(InputAction.MoveForward);
    expect(kb.resolveCode('KeyW')).toBe(InputAction.Jump);
  });

  it('handles tear-free 64-bit atomic finite/non-finite timestamps and latch-before-held ordering in SabAtomicInputTransport', () => {
    const transport = new SabAtomicInputTransport();
    // Non-finite timestamps must not throw RangeError (writes 0)
    expect(() => transport.pressAction(InputAction.Jump, Number.NaN)).not.toThrow();
    expect(() => transport.addMouseDelta(1, 0, Number.POSITIVE_INFINITY)).not.toThrow();
    const nonFiniteSnap = transport.drainToSnapshot();
    expect(nonFiniteSnap.timestampUs).toBe(0n);

    // > 2^32 microsecond timestamps round-trip identically via lo/hi u32 words
    const largeTs = 5_000_000_123;
    transport.pressAction(InputAction.Reload, largeTs);
    const snap = transport.drainToSnapshot();
    expect(snap.timestampUs).toBe(BigInt(largeTs));
    expect((snap.buttonsPressedLatch & (1n << BigInt(InputAction.Reload))) !== 0n).toBe(true);
    expect((snap.buttonsHeld & (1n << BigInt(InputAction.Reload))) !== 0n).toBe(true);
  });

  it('gates unlocked hover look, restores focus flag, prevents F3 default, and prevents Escape leak', () => {
    const transport = new SabAtomicInputTransport();
    const onPause = vi.fn();
    const controller = new PointerKeyboardController({
      transport,
      onPauseToggleRequested: onPause,
    });

    // Unlocked cursor hover without primary drag must NOT spin camera
    controller.handlePointerMove({ button: -1, buttons: 0, movementX: 50, movementY: -20 });
    let snap = transport.drainToSnapshot();
    expect(snap.mouseDxPx).toBe(0);
    expect(snap.mouseDyPx).toBe(0);

    // Active primary-button drag (`buttons: 1`) IS accepted while unlocked
    controller.handlePointerMove({ button: -1, buttons: 1, movementX: 12, movementY: -4 });
    snap = transport.drainToSnapshot();
    expect(snap.mouseDxPx).toBeCloseTo(12, 4);
    expect(snap.mouseDyPx).toBeCloseTo(-4, 4);

    // F3 (DebugOverlay) invokes preventDefault
    const f3Prevent = vi.fn();
    controller.handleKeyDown({ code: 'F3', repeat: false, preventDefault: f3Prevent });
    expect(f3Prevent).toHaveBeenCalledOnce();

    // Escape invokes pause callback without leaking PauseMenu press latch to Wasm
    const escPrevent = vi.fn();
    controller.handleKeyDown({ code: 'Escape', repeat: false, preventDefault: escPrevent });
    expect(onPause).toHaveBeenCalledOnce();
    expect(escPrevent).toHaveBeenCalledOnce();
    snap = transport.drainToSnapshot();
    expect(snap.buttonsPressedLatch & (1n << BigInt(InputAction.PauseMenu))).toBe(0n);

    // Focus lost -> regained restores WINDOW_FOCUSED bit
    controller.handleFocusLost();
    snap = transport.drainToSnapshot();
    expect((snap.statusFlags & INPUT_STATUS_WINDOW_FOCUSED) !== 0).toBe(false);
    controller.handleFocusRegained();
    snap = transport.drainToSnapshot();
    expect((snap.statusFlags & INPUT_STATUS_WINDOW_FOCUSED) !== 0).toBe(true);
  });

  it('closes prior HIDDevice on reconnect, clears flag on USB disconnect, and routes Gamepad Start to pause', async () => {
    const transport = new SabAtomicInputTransport();
    const close1 = vi.fn(async () => {
      dev1.opened = false;
    });
    const dev1 = {
      opened: false,
      vendorId: SONY_VENDOR_ID,
      productId: DUALSENSE_PRODUCT_ID,
      productName: 'DualSense #1',
      open: async () => {
        dev1.opened = true;
      },
      close: close1,
      sendReport: vi.fn().mockResolvedValue(undefined),
    };
    const dev2 = {
      opened: false,
      vendorId: SONY_VENDOR_ID,
      productId: DUALSENSE_PRODUCT_ID,
      productName: 'DualSense #2',
      open: async () => {
        dev2.opened = true;
      },
      close: vi.fn(async () => {
        dev2.opened = false;
      }),
      sendReport: vi.fn().mockResolvedValue(undefined),
    };

    const disconnectRef: { listener: ((ev: { device?: typeof dev1 }) => void) | null } = {
      listener: null,
    };
    let callCount = 0;
    const hid = new WebHidDualSenseModule(transport, {
      requestDevice: async () => (++callCount === 1 ? [dev1] : [dev2]),
      addEventListener: (_t, fn) => {
        disconnectRef.listener = fn as (ev: { device?: typeof dev1 }) => void;
      },
      removeEventListener: () => {
        disconnectRef.listener = null;
      },
    });

    expect(await hid.requestAndConnect()).toBe(true);
    expect(await hid.requestAndConnect()).toBe(true);
    expect(close1).toHaveBeenCalledOnce();

    // Simulate physical USB disconnect -> clears INPUT_STATUS_WEBHID_ACTIVE
    disconnectRef.listener?.({ device: dev2 });
    const snap = transport.drainToSnapshot();
    expect((snap.statusFlags & INPUT_STATUS_WEBHID_ACTIVE) !== 0).toBe(false);
    await hid.disconnect();

    // Gamepad Start button (index 9) triggers onPauseToggleRequested
    const onPause = vi.fn();
    const poller = new GamepadPoller({
      transport,
      onPauseToggleRequested: onPause,
      getGamepads: () => [
        {
          index: 0,
          connected: true,
          axes: [0, 0, 0, 0],
          buttons: Array.from({ length: 16 }, (_, idx) => ({
            pressed: idx === 9,
            value: idx === 9 ? 1 : 0,
          })),
        },
      ],
    });
    poller.poll();
    expect(onPause).toHaveBeenCalledOnce();
  });

  it('stores 64-bit timestamps atomically across 32-bit rollover and saturates huge mouse deltas without corrupting Q24.8 residual', () => {
    for (const transport of [new SabAtomicInputTransport(), new LocalBufferInputTransport()]) {
      const rolloverTs = 0x0000_0001_0000_002a; // 4,294,967,338 (> 2^32)
      transport.addMouseDelta(1e12, -1e12, rolloverTs);
      transport.addWheelDelta(1e12, rolloverTs);

      const wasmMem = new ArrayBuffer(128);
      transport.drainIntoWasm(wasmMem, 64);
      const views = createInputBufferViews(wasmMem, 64);
      expect(views.u64[3]).toBe(BigInt(rolloverTs));
      expect(views.i32[8]).toBe(2_147_483_647);
      expect(views.i32[9]).toBe(-2_147_483_648);
      expect(views.i32[10]).toBe(2_147_483_647);

      // Residual must remain bounded in [-1, 1] so subsequent normal deltas stay accurate!
      transport.addMouseDelta(2.5, -1.25, rolloverTs + 100);
      const nextSnap = transport.drainToSnapshot();
      expect(Math.abs(nextSnap.mouseDxPx - 2.5)).toBeLessThan(0.01);
      expect(Math.abs(nextSnap.mouseDyPx - -1.25)).toBeLessThan(0.01);
    }
  });

  it('handles non-Promise void requestPointerLock fallback, pointercancel release, NaN coalesced guard, F3 HUD callback & lock-loss callback', async () => {
    const transport = new SabAtomicInputTransport();
    const onHudToggle = vi.fn();
    const onLockLost = vi.fn();
    const controller = new PointerKeyboardController({
      transport,
      onDebugOverlayToggleRequested: onHudToggle,
      onPointerLockLost: onLockLost,
    });

    // F3 fires onDebugOverlayToggleRequested
    controller.handleKeyDown({ code: 'F3', repeat: false });
    expect(onHudToggle).toHaveBeenCalledOnce();

    // Non-Promise void requestPointerLock() awaits pointerlockerror then retries without unadjustedMovement
    const listeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      pointerLockElement: null as unknown,
      visibilityState: 'visible',
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
      emit: (type: string) => {
        for (const fn of [...(listeners.get(type) ?? [])]) fn();
      },
    };
    const calls: Array<unknown> = [];
    const voidLockTarget = {
      ownerDocument: mockDoc,
      requestPointerLock(opts?: { unadjustedMovement?: boolean }): void {
        calls.push(opts);
        queueMicrotask(() => {
          if (opts?.unadjustedMovement) {
            mockDoc.emit('pointerlockerror');
          } else {
            mockDoc.pointerLockElement = voidLockTarget;
            mockDoc.emit('pointerlockchange');
          }
        });
      },
    };

    const lockRes = await controller.requestRawPointerLock(voidLockTarget);
    expect(lockRes).toEqual({ locked: true, unadjustedMovement: false });
    expect(calls).toEqual([{ unadjustedMovement: true }, undefined]);

    // pointercancel releases held primary button cleanly
    controller.handlePointerDown({ button: 0, movementX: 0, movementY: 0 });
    transport.drainToSnapshot();
    controller.handlePointerCancel({ button: 0, movementX: 0, movementY: 0 });
    const cancelSnap = transport.drainToSnapshot();
    const fireBit = 1n << BigInt(InputAction.PrimaryFire);
    expect(cancelSnap.buttonsHeld & fireBit).toBe(0n);
    expect(cancelSnap.buttonsReleasedLatch & fireBit).toBe(fireBit);

    // NaN / undefined coalesced deltas must not poison accumulator
    controller.handlePointerMove({
      button: -1,
      buttons: 1,
      movementX: Number.NaN,
      movementY: Number.POSITIVE_INFINITY,
      getCoalescedEvents: () => [
        { movementX: Number.NaN, movementY: Number.NaN },
        { movementX: 4, movementY: -2 },
      ],
    });
    const nanSnap = transport.drainToSnapshot();
    expect(nanSnap.mouseDxPx).toBeCloseTo(4, 4);
    expect(nanSnap.mouseDyPx).toBeCloseTo(-2, 4);

    // Exiting pointer lock triggers onPointerLockLost
    const mockWin = {
      document: mockDoc,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window;
    const mockEl = {
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLElement;
    controller.attach(mockWin, mockEl);
    mockDoc.pointerLockElement = mockEl;
    mockDoc.emit('pointerlockchange');
    expect(controller.isPointerLocked()).toBe(true);
    mockDoc.pointerLockElement = null;
    mockDoc.emit('pointerlockchange');
    expect(controller.isPointerLocked()).toBe(false);
    expect(onLockLost).toHaveBeenCalledOnce();
    controller.detach();
  });

  it('guards GamepadPoller against SecurityError, allows Start unpause while uiCaptured, releases buttons on pad switch & validates DualSense USB Report 0x02', async () => {
    const transport = new SabAtomicInputTransport();

    // 1. SecurityError from Permissions-Policy: gamepad=() is caught gracefully
    const restrictedPoller = new GamepadPoller({
      transport,
      getGamepads: () => {
        throw new DOMException('Gamepad blocked by Permissions-Policy', 'SecurityError');
      },
    });
    expect(() => restrictedPoller.poll()).not.toThrow();

    // 2. While paused (`uiCaptured = true`), Start (button 9) edge still fires onPauseToggleRequested while gameplay sticks/buttons stay suppressed
    const onPause = vi.fn();
    let padState = {
      index: 0,
      connected: true,
      axes: [0.9, -0.8, 0.7, 0.6],
      buttons: Array.from({ length: 16 }, (_, idx) => ({
        pressed: idx === 0 || idx === 9,
        value: idx === 0 || idx === 9 ? 1 : 0,
      })),
    };
    const pausePoller = new GamepadPoller({
      transport,
      onPauseToggleRequested: onPause,
      getGamepads: () => [padState],
    });
    pausePoller.poll(true);
    expect(onPause).toHaveBeenCalledOnce();
    const pausedSnap = transport.drainToSnapshot();
    expect(pausedSnap.gamepadAxes[0]).toBe(0);
    expect(pausedSnap.buttonsHeld).toBe(0n);

    // 3. Switching active gamepad index releases prior gamepad's held buttons cleanly
    let activePadIndex = 0;
    const switchPoller = new GamepadPoller({
      transport,
      getGamepads: () =>
        activePadIndex === 0
          ? [
              {
                index: 0,
                connected: true,
                axes: [0, 0, 0, 0],
                buttons: Array.from({ length: 16 }, (_, idx) => ({
                  pressed: idx === 0,
                  value: idx === 0 ? 1 : 0,
                })),
              },
            ]
          : [
              null,
              {
                index: 1,
                connected: true,
                axes: [0, 0, 0, 0],
                buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
              },
            ],
    });
    switchPoller.poll(false);
    expect((transport.drainToSnapshot().buttonsHeld & (1n << BigInt(InputAction.Jump))) !== 0n).toBe(
      true,
    );
    activePadIndex = 1;
    switchPoller.poll(false);
    const afterSwitch = transport.drainToSnapshot();
    expect(afterSwitch.buttonsHeld & (1n << BigInt(InputAction.Jump))).toBe(0n);
    expect(afterSwitch.buttonsReleasedLatch & (1n << BigInt(InputAction.Jump))).not.toBe(0n);

    // 4. WebHidDualSenseModule invokes onDisconnect & rejects Bluetooth collections lacking Output Report 0x02
    const onDisconnect = vi.fn();
    const disconnectCbRef: { fn: ((ev: { device?: unknown }) => void) | null } = { fn: null };
    const sendReport = vi.fn().mockResolvedValue(undefined);
    const btDevice = {
      opened: false,
      vendorId: SONY_VENDOR_ID,
      productId: DUALSENSE_PRODUCT_ID,
      productName: 'DualSense Bluetooth',
      collections: [{ outputReports: [{ reportId: 0x31 }] }], // BT report 0x31 only, NO USB 0x02!
      open: async () => {
        btDevice.opened = true;
      },
      close: async () => {
        btDevice.opened = false;
      },
      sendReport,
    };
    const btHid = new WebHidDualSenseModule(
      transport,
      {
        requestDevice: async () => [btDevice],
        addEventListener: (_t, fn) => {
          disconnectCbRef.fn = fn as (ev: { device?: unknown }) => void;
        },
        removeEventListener: () => {
          disconnectCbRef.fn = null;
        },
      },
      { onDisconnect },
    );
    expect(await btHid.requestAndConnect()).toBe(true);
    expect(
      await btHid.setAdaptiveTriggers(
        { mode: 'continuous', startPosition: 30, force: 160 },
        { mode: 'off' },
      ),
    ).toBe(false);
    expect(sendReport).not.toHaveBeenCalled();

    disconnectCbRef.fn?.({ device: btDevice });
    expect(onDisconnect).toHaveBeenCalledOnce();
    await btHid.disconnect();
  });

  it('zeroes gamepad axes & mouse deltas on flushAllHeldActions, ref-counts multi-binding/multi-device holds, syncs focus, gates unfocused gamepad & preserves WebHID on cancelled re-pair', async () => {
    // 1. flushAllHeldActions clears gamepadAxesWord0..2 and mouse/wheel accumulators on both Mode A & Mode B
    for (const transport of [new SabAtomicInputTransport(), new LocalBufferInputTransport()]) {
      transport.addMouseDelta(42.5, -18.25, 1000);
      transport.addWheelDelta(3.0, 1000);
      transport.writeGamepadAxes(0.85, -0.75, 0.9, -0.5, 0.8, 1.0);
      transport.pressAction(InputAction.MoveForward, 1000);
      transport.flushAllHeldActions(2000);
      const snap = transport.drainToSnapshot();
      expect(snap.buttonsHeld).toBe(0n);
      expect(snap.mouseDxPx).toBe(0);
      expect(snap.mouseDyPx).toBe(0);
      expect(snap.wheelTicks).toBe(0);
      expect(snap.gamepadAxes).toEqual([0, 0, 0, 0, 0, 0]);
    }

    // 2. Multi-binding & multi-device ref-counting: releasing ArrowUp while KeyW is held keeps MoveForward held,
    //    and releasing Gamepad A while Space is held keeps Jump held!
    const transport = new SabAtomicInputTransport();
    const pk = new PointerKeyboardController({ transport });
    pk.handleKeyDown({ code: 'KeyW', repeat: false, timeStamp: 1 });
    pk.handleKeyDown({ code: 'ArrowUp', repeat: false, timeStamp: 2 });
    transport.drainToSnapshot();

    pk.handleKeyUp({ code: 'ArrowUp', repeat: false, timeStamp: 3 });
    let snap = transport.drainToSnapshot();
    const fwdBit = 1n << BigInt(InputAction.MoveForward);
    expect(snap.buttonsHeld & fwdBit).toBe(fwdBit);
    expect(snap.buttonsReleasedLatch & fwdBit).toBe(0n);

    pk.handleKeyUp({ code: 'KeyW', repeat: false, timeStamp: 4 });
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & fwdBit).toBe(0n);
    expect(snap.buttonsReleasedLatch & fwdBit).toBe(fwdBit);

    // Cross-device: Space (keyboard) + Gamepad A (gamepad) both hold Jump
    let gpJumpDown = true;
    const gp = new GamepadPoller({
      transport,
      getGamepads: () => [
        {
          index: 0,
          connected: true,
          axes: [0.9, 0, 0, 0],
          buttons: Array.from({ length: 16 }, (_, idx) => ({
            pressed: idx === 0 && gpJumpDown,
            value: idx === 0 && gpJumpDown ? 1 : 0,
          })),
        },
      ],
    });
    pk.handleKeyDown({ code: 'Space', repeat: false, timeStamp: 10 });
    gp.poll(false, true);
    transport.drainToSnapshot();

    // Release Gamepad A while Space stays held -> Jump MUST stay held!
    gpJumpDown = false;
    gp.poll(false, true);
    const jumpBit = 1n << BigInt(InputAction.Jump);
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & jumpBit).toBe(jumpBit);

    // Unfocused window suppresses gamepad sticks & buttons
    gpJumpDown = true;
    gp.poll(false, false);
    snap = transport.drainToSnapshot();
    expect(snap.gamepadAxes).toEqual([0, 0, 0, 0, 0, 0]);

    // Release Space -> Jump finally releases
    pk.handleKeyUp({ code: 'Space', repeat: false, timeStamp: 12 });
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & jumpBit).toBe(0n);
    expect(snap.buttonsReleasedLatch & jumpBit).toBe(jumpBit);

    // 3. attach() syncs INPUT_STATUS_WINDOW_FOCUSED from document.hasFocus() / document.hidden
    const unfocusedDoc = {
      hidden: false,
      pointerLockElement: null,
      hasFocus: () => false,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const mockWin = {
      document: unfocusedDoc,
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Window;
    const mockEl = {
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLElement;
    pk.attach(mockWin, mockEl);
    snap = transport.drainToSnapshot();
    expect((snap.statusFlags & INPUT_STATUS_WINDOW_FOCUSED) !== 0).toBe(false);
    pk.detach();

    // 4. W3C pointercancel({ button: -1 }) drains tracked heldButtonToAction so subsequent pointerdown(0) still fires!
    pk.handlePointerDown({ button: 0, movementX: 0, movementY: 0, timeStamp: 20 });
    transport.drainToSnapshot();
    pk.handlePointerCancel({ button: -1, movementX: 0, movementY: 0, timeStamp: 21 });
    const fireBit = 1n << BigInt(InputAction.PrimaryFire);
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & fireBit).toBe(0n);
    expect(snap.buttonsReleasedLatch & fireBit).toBe(fireBit);

    pk.handlePointerDown({ button: 0, movementX: 0, movementY: 0, timeStamp: 22 });
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & fireBit).toBe(fireBit);
    expect(snap.buttonsPressedLatch & fireBit).toBe(fireBit);
    pk.handlePointerUp({ button: 0, movementX: 0, movementY: 0, timeStamp: 23 });
    transport.drainToSnapshot();

    // 5. WebHidDualSenseModule preserves true status when re-pair chooser is cancelled while already connected
    const activeDev = {
      opened: false,
      vendorId: SONY_VENDOR_ID,
      productId: DUALSENSE_PRODUCT_ID,
      productName: 'DualSense Connected',
      open: async () => {
        activeDev.opened = true;
      },
      close: async () => {
        activeDev.opened = false;
      },
      sendReport: vi.fn().mockResolvedValue(undefined),
    };
    let reqCalls = 0;
    const hid = new WebHidDualSenseModule(transport, {
      requestDevice: async () => (++reqCalls === 1 ? [activeDev] : []),
    });
    expect(await hid.requestAndConnect()).toBe(true);
    // Second requestDevice returns [] (user pressed Cancel) -> MUST return true (still connected!)
    expect(await hid.requestAndConnect()).toBe(true);
    expect(hid.isConnected()).toBe(true);
    await hid.disconnect();
  });

  it('prevents R2/L2 trigger double-fire, prefers mapping="standard" gamepads, reconciles stuck mouse buttons, supports sensitivity/invertY, and hardens pointer-lock & WebHID re-pair errors', async () => {
    const transport = new SabAtomicInputTransport();

    // 1. Gamepad R2/L2 uses pure canonical > 0.45 analog threshold (ignoring early browser btn.pressed=true at value=0.2)
    let r2Val = 0.2;
    let l2Val = 0.2;
    const triggerPoller = new GamepadPoller({
      transport,
      getGamepads: () => [
        {
          index: 0,
          connected: true,
          mapping: 'standard',
          axes: [0, 0, 0, 0],
          buttons: Array.from({ length: 16 }, (_, idx) => ({
            pressed: idx === 6 || idx === 7,
            value: idx === 6 ? l2Val : idx === 7 ? r2Val : 0,
          })),
        },
      ],
    });
    triggerPoller.poll();
    let snap = transport.drainToSnapshot();
    const fireBit = 1n << BigInt(InputAction.PrimaryFire);
    const altFireBit = 1n << BigInt(InputAction.SecondaryFire);
    expect(snap.buttonsHeld & fireBit).toBe(0n);
    expect(snap.buttonsPressedLatch & fireBit).toBe(0n);
    expect(snap.buttonsHeld & altFireBit).toBe(0n);

    // Crossing canonical 0.45 fires exactly ONCE
    r2Val = 0.65;
    l2Val = 0.65;
    triggerPoller.poll();
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & fireBit).toBe(fireBit);
    expect(snap.buttonsPressedLatch & fireBit).toBe(fireBit);
    expect(snap.buttonsHeld & altFireBit).toBe(altFireBit);

    // Continuing deeper travel does NOT re-fire pressed latch
    r2Val = 0.95;
    triggerPoller.poll();
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & fireBit).toBe(fireBit);
    expect(snap.buttonsPressedLatch & fireBit).toBe(0n);

    // Release back below 0.45 releases cleanly
    r2Val = 0.1;
    l2Val = 0.1;
    triggerPoller.poll();
    snap = transport.drainToSnapshot();
    expect(snap.buttonsHeld & fireBit).toBe(0n);
    expect(snap.buttonsReleasedLatch & fireBit).toBe(fireBit);

    // 2. GamepadPoller prefers `mapping === 'standard'` in slot 1 over non-standard HID device in slot 0
    const prefTransport = new SabAtomicInputTransport();
    const prefPoller = new GamepadPoller({
      transport: prefTransport,
      getGamepads: () => [
        {
          index: 0,
          connected: true,
          mapping: '',
          axes: [0.9, 0.9, 0, 0],
          buttons: [],
        },
        {
          index: 1,
          connected: true,
          mapping: 'standard',
          axes: [0, 0, 0.8, 0],
          buttons: Array.from({ length: 16 }, (_, idx) => ({
            pressed: idx === 0,
            value: idx === 0 ? 1 : 0,
          })),
        },
      ],
    });
    prefPoller.poll();
    const prefSnap = prefTransport.drainToSnapshot();
    expect((prefSnap.buttonsHeld & (1n << BigInt(InputAction.Jump))) !== 0n).toBe(true);
    expect(prefSnap.gamepadAxes[0]).toBe(0);
    expect(prefSnap.gamepadAxes[2]).toBeGreaterThan(0.5);

    // 3. Releasing mouse buttons outside viewport without blur reconciles cleanly via e.buttons in handlePointerMove
    const pkTransport = new SabAtomicInputTransport();
    const pk = new PointerKeyboardController({
      transport: pkTransport,
      mouseSensitivity: 1.5,
      invertY: true,
    });
    pk.handlePointerDown({ button: 0, buttons: 1, movementX: 0, movementY: 0 });
    pk.handlePointerDown({ button: 2, buttons: 3, movementX: 0, movementY: 0 });
    pkTransport.drainToSnapshot();

    // Active drag applies sensitivity (1.5) & invertY (negates dy)
    pk.handlePointerMove({ button: -1, buttons: 3, movementX: 10, movementY: 4 });
    snap = pkTransport.drainToSnapshot();
    expect(snap.mouseDxPx).toBeCloseTo(15, 3);
    expect(snap.mouseDyPx).toBeCloseTo(-6, 3);

    // Returning to viewport with buttons === 0 clears stuck primaryButtonHeld & releases PrimaryFire + SecondaryFire,
    // and suppresses unlocked hover camera spin immediately!
    pk.handlePointerMove({ button: -1, buttons: 0, movementX: 80, movementY: -40 });
    snap = pkTransport.drainToSnapshot();
    expect(snap.buttonsHeld & (fireBit | altFireBit)).toBe(0n);
    expect(snap.buttonsReleasedLatch & (fireBit | altFireBit)).toBe(fireBit | altFireBit);
    expect(snap.mouseDxPx).toBe(0);
    expect(snap.mouseDyPx).toBe(0);

    // Runtime sensitivity & invertY mutators work cleanly
    pk.setMouseSensitivity(0.5);
    pk.setInvertY(false);
    expect(pk.getMouseSensitivity()).toBe(0.5);
    expect(pk.getInvertY()).toBe(false);
    pk.handlePointerMove({ button: -1, buttons: 1, movementX: 10, movementY: 6 });
    snap = pkTransport.drainToSnapshot();
    expect(snap.mouseDxPx).toBeCloseTo(5, 3);
    expect(snap.mouseDyPx).toBeCloseTo(3, 3);

    // 4. requestRawPointerLock does NOT retry on SecurityError cooldown and aborts cleanly if detach() runs mid-await
    const secCalls: Array<unknown> = [];
    const secElement = {
      async requestPointerLock(opts?: { unadjustedMovement?: boolean }): Promise<void> {
        secCalls.push(opts);
        throw new DOMException('Cooldown active', 'SecurityError');
      },
    };
    const secRes = await pk.requestRawPointerLock(secElement);
    expect(secRes).toEqual({ locked: false, unadjustedMovement: false });
    expect(secCalls).toHaveLength(1);

    let resolvePendingLock!: () => void;
    const pendingEl = {
      requestPointerLock: () =>
        new Promise<void>((r) => {
          resolvePendingLock = r;
        }),
    };
    const pendingPromise = pk.requestRawPointerLock(pendingEl);
    pk.detach(); // increments attachGeneration while request is in-flight
    resolvePendingLock();
    const detachedRes = await pendingPromise;
    expect(detachedRes).toEqual({ locked: false, unadjustedMovement: false });
    expect(pk.isPointerLocked()).toBe(false);

    // 5. WebHidDualSenseModule invokes onDisconnect & removes disconnect listener when re-pair open() fails
    const onDisconnect = vi.fn();
    const removeListenerSpy = vi.fn();
    const oldDev = {
      opened: false,
      vendorId: SONY_VENDOR_ID,
      productId: DUALSENSE_PRODUCT_ID,
      productName: 'Old DualSense',
      open: async () => {
        oldDev.opened = true;
      },
      close: async () => {
        oldDev.opened = false;
      },
      sendReport: vi.fn().mockResolvedValue(undefined),
    };
    const brokenNewDev = {
      opened: false,
      vendorId: SONY_VENDOR_ID,
      productId: DUALSENSE_PRODUCT_ID,
      productName: 'Broken New DualSense',
      open: async () => {
        throw new Error('USB open failed');
      },
      close: async () => {},
      sendReport: vi.fn().mockResolvedValue(undefined),
    };
    let pairAttempt = 0;
    const hidRepair = new WebHidDualSenseModule(
      pkTransport,
      {
        requestDevice: async () => (++pairAttempt === 1 ? [oldDev] : [brokenNewDev]),
        addEventListener: vi.fn(),
        removeEventListener: removeListenerSpy,
      },
      { onDisconnect },
    );
    expect(await hidRepair.requestAndConnect()).toBe(true);
    expect(await hidRepair.requestAndConnect()).toBe(false);
    expect(onDisconnect).toHaveBeenCalledOnce();
    expect(removeListenerSpy).toHaveBeenCalledOnce();
    expect(hidRepair.isConnected()).toBe(false);
  });
});
