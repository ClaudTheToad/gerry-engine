import {
  INPUT_STATUS_POINTER_LOCKED,
  INPUT_STATUS_UNADJUSTED_MOVEMENT,
  INPUT_STATUS_WINDOW_FOCUSED,
  InputAction,
} from '@3engine/abi';
import { KeybindRegistry } from './keybinds';
import type { InputTransport } from './transport';

export interface CoalescedPointerLike {
  readonly movementX: number;
  readonly movementY: number;
}

export interface PointerEventLike {
  readonly button: number;
  readonly buttons?: number;
  readonly movementX: number;
  readonly movementY: number;
  readonly timeStamp?: number;
  getCoalescedEvents?: () => readonly CoalescedPointerLike[];
  preventDefault?: () => void;
}

export interface KeyboardEventLike {
  readonly code: string;
  readonly repeat: boolean;
  readonly timeStamp?: number;
  preventDefault?: () => void;
}

export interface WheelEventLike {
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly timeStamp?: number;
  preventDefault?: () => void;
}

export interface PointerLockCapableElement {
  requestPointerLock(options?: { unadjustedMovement?: boolean }): Promise<void> | void;
}

export interface PointerKeyboardControllerOptions {
  readonly transport: InputTransport;
  readonly keybinds?: KeybindRegistry;
  readonly nowUs?: () => number;
  readonly onPauseToggleRequested?: () => void;
  /**
   * When `true` (default), mouse-look deltas require either active Pointer Lock or an active
   * primary-button drag (`buttons & 1`), preventing unlocked cursor hover from spinning the camera.
   */
  readonly requirePointerLockForLook?: boolean;
}

/**
 * Tier-1 Universal Low-Latency Mouse (`PointerEvent.getCoalescedEvents` + `unadjustedMovement`)
 * and Physical Scancode (`KeyboardEvent.code`) Controller.
 */
export class PointerKeyboardController {
  public readonly transport: InputTransport;
  public readonly keybinds: KeybindRegistry;

  private readonly nowUs: () => number;
  private readonly onPauseToggleRequested?: () => void;
  private readonly requirePointerLockForLook: boolean;
  private uiCaptured = false;
  private pointerLocked = false;
  private primaryButtonHeld = false;
  private attachedWindow: Window | null = null;
  private attachedTarget: HTMLElement | null = null;

  private readonly boundKeyDown = (e: KeyboardEvent): void => this.handleKeyDown(e);
  private readonly boundKeyUp = (e: KeyboardEvent): void => this.handleKeyUp(e);
  private readonly boundPointerMove = (e: PointerEvent): void => this.handlePointerMove(e);
  private readonly boundPointerDown = (e: PointerEvent): void => this.handlePointerDown(e);
  private readonly boundPointerUp = (e: PointerEvent): void => this.handlePointerUp(e);
  private readonly boundWheel = (e: WheelEvent): void => this.handleWheel(e);
  private readonly boundBlur = (): void => this.handleFocusLost();
  private readonly boundFocus = (): void => this.handleFocusRegained();
  private readonly boundVisibility = (): void => {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      this.handleFocusLost();
    } else if (document.hasFocus?.() !== false) {
      this.handleFocusRegained();
    }
  };
  private readonly boundPointerLockChange = (): void => {
    if (typeof document === 'undefined') return;
    const locked =
      this.attachedTarget !== null && document.pointerLockElement === this.attachedTarget;
    this.pointerLocked = locked;
    this.transport.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, locked);
    if (!locked) {
      this.transport.updateStatusFlag(INPUT_STATUS_UNADJUSTED_MOVEMENT, false);
      this.transport.flushAllHeldActions(this.nowUs());
    }
  };
  private readonly boundPointerLockError = (): void => {
    this.pointerLocked = false;
    this.transport.updateStatusFlag(
      INPUT_STATUS_POINTER_LOCKED | INPUT_STATUS_UNADJUSTED_MOVEMENT,
      false,
    );
  };
  private readonly boundContextMenu = (e: MouseEvent): void => {
    if (!this.uiCaptured) e.preventDefault();
  };

  public constructor(options: PointerKeyboardControllerOptions) {
    this.transport = options.transport;
    this.keybinds = options.keybinds ?? new KeybindRegistry();
    this.nowUs =
      options.nowUs ??
      (() => (typeof performance !== 'undefined' ? performance.now() * 1000 : Date.now() * 1000));
    this.onPauseToggleRequested = options.onPauseToggleRequested;
    this.requirePointerLockForLook = options.requirePointerLockForLook ?? true;
    this.transport.updateStatusFlag(INPUT_STATUS_WINDOW_FOCUSED, true);
  }

  public setUiInputCaptured(captured: boolean): void {
    if (this.uiCaptured === captured) return;
    this.uiCaptured = captured;
    if (captured) {
      this.primaryButtonHeld = false;
      this.transport.flushAllHeldActions(this.nowUs());
    }
  }

  public isUiInputCaptured(): boolean {
    return this.uiCaptured;
  }

  public isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  public attach(win: Window, targetElement: HTMLElement): void {
    this.detach();
    this.attachedWindow = win;
    this.attachedTarget = targetElement;
    this.pointerLocked = win.document.pointerLockElement === targetElement;
    this.transport.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, this.pointerLocked);

    win.addEventListener('keydown', this.boundKeyDown);
    win.addEventListener('keyup', this.boundKeyUp);
    win.addEventListener('blur', this.boundBlur);
    win.addEventListener('focus', this.boundFocus);
    win.document.addEventListener('visibilitychange', this.boundVisibility);
    win.document.addEventListener('pointerlockchange', this.boundPointerLockChange);
    win.document.addEventListener('pointerlockerror', this.boundPointerLockError);

    targetElement.addEventListener('pointermove', this.boundPointerMove);
    targetElement.addEventListener('pointerdown', this.boundPointerDown);
    win.addEventListener('pointerup', this.boundPointerUp);
    targetElement.addEventListener('wheel', this.boundWheel, { passive: false });
    targetElement.addEventListener('contextmenu', this.boundContextMenu);
  }

  public detach(): void {
    if (this.attachedWindow) {
      const win = this.attachedWindow;
      win.removeEventListener('keydown', this.boundKeyDown);
      win.removeEventListener('keyup', this.boundKeyUp);
      win.removeEventListener('blur', this.boundBlur);
      win.removeEventListener('focus', this.boundFocus);
      win.removeEventListener('pointerup', this.boundPointerUp);
      win.document.removeEventListener('visibilitychange', this.boundVisibility);
      win.document.removeEventListener('pointerlockchange', this.boundPointerLockChange);
      win.document.removeEventListener('pointerlockerror', this.boundPointerLockError);
    }
    if (this.attachedTarget) {
      this.attachedTarget.removeEventListener('pointermove', this.boundPointerMove);
      this.attachedTarget.removeEventListener('pointerdown', this.boundPointerDown);
      this.attachedTarget.removeEventListener('wheel', this.boundWheel);
      this.attachedTarget.removeEventListener('contextmenu', this.boundContextMenu);
    }
    this.pointerLocked = false;
    this.primaryButtonHeld = false;
    this.attachedWindow = null;
    this.attachedTarget = null;
  }

  public dispose(): void {
    this.detach();
  }

  private verifyPointerLockedElement(element: PointerLockCapableElement): boolean {
    const doc = this.attachedWindow?.document ?? (typeof document !== 'undefined' ? document : null);
    if (!doc) {
      return true; // Headless non-DOM unit test stub
    }
    return (doc.pointerLockElement as unknown) === (element as unknown);
  }

  /**
   * Requests raw OS mouse input (`unadjustedMovement: true`) bypassing pointer ballistics,
   * degrading gracefully to standard `requestPointerLock()` on unsupported OS/browsers.
   * Derives `INPUT_STATUS_POINTER_LOCKED` solely from `document.pointerLockElement === element`
   * (avoiding false positives on browsers where `requestPointerLock()` returns `undefined`).
   */
  public async requestRawPointerLock(
    element: PointerLockCapableElement | null = this.attachedTarget,
  ): Promise<{ locked: boolean; unadjustedMovement: boolean }> {
    if (!element) {
      return { locked: false, unadjustedMovement: false };
    }
    try {
      const res = element.requestPointerLock({ unadjustedMovement: true });
      if (res && typeof (res as PromiseLike<void>).then === 'function') {
        await res;
      }
      const locked = this.verifyPointerLockedElement(element);
      this.pointerLocked = locked;
      this.transport.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, locked);
      this.transport.updateStatusFlag(INPUT_STATUS_UNADJUSTED_MOVEMENT, locked);
      return { locked, unadjustedMovement: locked };
    } catch {
      try {
        const res = element.requestPointerLock();
        if (res && typeof (res as PromiseLike<void>).then === 'function') {
          await res;
        }
        const locked = this.verifyPointerLockedElement(element);
        this.pointerLocked = locked;
        this.transport.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, locked);
        this.transport.updateStatusFlag(INPUT_STATUS_UNADJUSTED_MOVEMENT, false);
        return { locked, unadjustedMovement: false };
      } catch {
        this.pointerLocked = false;
        this.transport.updateStatusFlag(
          INPUT_STATUS_POINTER_LOCKED | INPUT_STATUS_UNADJUSTED_MOVEMENT,
          false,
        );
        return { locked: false, unadjustedMovement: false };
      }
    }
  }

  public handleKeyDown(e: KeyboardEventLike): void {
    if (e.repeat) return;
    const actionId = this.keybinds.resolveCode(e.code);
    if (actionId === undefined) return;

    if (actionId === InputAction.PauseMenu && this.onPauseToggleRequested) {
      e.preventDefault?.();
      this.onPauseToggleRequested();
      return;
    }
    if (this.uiCaptured) return;

    if (
      actionId === InputAction.Jump ||
      actionId === InputAction.MoveForward ||
      actionId === InputAction.MoveBackward ||
      actionId === InputAction.MoveLeft ||
      actionId === InputAction.MoveRight ||
      actionId === InputAction.DebugOverlay
    ) {
      e.preventDefault?.();
    }
    this.transport.pressAction(actionId, this.eventTimeUs(e.timeStamp));
  }

  public handleKeyUp(e: KeyboardEventLike): void {
    const actionId = this.keybinds.resolveCode(e.code);
    if (actionId === undefined) return;
    if (actionId === InputAction.PauseMenu && this.onPauseToggleRequested) return;
    if (this.uiCaptured) return;
    this.transport.releaseAction(actionId, this.eventTimeUs(e.timeStamp));
  }

  public handlePointerDown(e: PointerEventLike): void {
    if (this.uiCaptured) return;
    if (e.button === 0) {
      this.primaryButtonHeld = true;
    }
    const actionId = this.keybinds.resolveMouseButton(e.button);
    if (actionId === undefined) return;
    this.transport.pressAction(actionId, this.eventTimeUs(e.timeStamp));
  }

  public handlePointerUp(e: PointerEventLike): void {
    if (e.button === 0) {
      this.primaryButtonHeld = false;
    }
    if (this.uiCaptured) return;
    const actionId = this.keybinds.resolveMouseButton(e.button);
    if (actionId === undefined) return;
    this.transport.releaseAction(actionId, this.eventTimeUs(e.timeStamp));
  }

  /**
   * Accumulates all 500–1000+ Hz USB HID sub-frame micro-deltas via `getCoalescedEvents()`,
   * guarding against historical browser quirks where coalesced items zero out `movementX/Y`.
   * Gates mouse-look on active Pointer Lock or primary-button drag when `requirePointerLockForLook` is true.
   */
  public handlePointerMove(e: PointerEventLike): void {
    if (this.uiCaptured) return;
    if (this.requirePointerLockForLook) {
      const isDraggingPrimary = this.primaryButtonHeld || ((e.buttons ?? 0) & 1) !== 0;
      if (!this.pointerLocked && !isDraggingPrimary) {
        return;
      }
    }
    const ts = this.eventTimeUs(e.timeStamp);
    let dx = 0;
    let dy = 0;

    if (typeof e.getCoalescedEvents === 'function') {
      const coalesced = e.getCoalescedEvents();
      const len = coalesced.length;
      if (len > 0) {
        for (let i = 0; i < len; i++) {
          const sub = coalesced[i]!;
          dx += sub.movementX;
          dy += sub.movementY;
        }
        // Fallback guard if browser left coalesced movementX/Y as 0 while populating outer event
        if (dx === 0 && dy === 0 && (e.movementX !== 0 || e.movementY !== 0)) {
          dx = e.movementX;
          dy = e.movementY;
        }
        this.transport.addMouseDelta(dx, dy, ts);
        return;
      }
    }

    this.transport.addMouseDelta(e.movementX, e.movementY, ts);
  }

  public handleWheel(e: WheelEventLike): void {
    if (this.uiCaptured) return;
    e.preventDefault?.();
    // Normalize DOM_DELTA_PIXEL (0) -> ~100px per notch, DOM_DELTA_LINE (1) -> ~3 lines per notch
    const scale = e.deltaMode === 1 ? 1 / 3 : e.deltaMode === 2 ? 1 : 1 / 100;
    this.transport.addWheelDelta(-e.deltaY * scale, this.eventTimeUs(e.timeStamp));
  }

  public handleFocusLost(): void {
    this.primaryButtonHeld = false;
    this.transport.updateStatusFlag(INPUT_STATUS_WINDOW_FOCUSED, false);
    this.transport.flushAllHeldActions(this.nowUs());
  }

  public handleFocusRegained(): void {
    this.transport.updateStatusFlag(INPUT_STATUS_WINDOW_FOCUSED, true);
  }

  private eventTimeUs(timeStampMs?: number): number {
    return timeStampMs !== undefined && Number.isFinite(timeStampMs) && timeStampMs > 0
      ? timeStampMs * 1000
      : this.nowUs();
  }
}
