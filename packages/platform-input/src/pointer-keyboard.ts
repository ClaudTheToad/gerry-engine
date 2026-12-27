import {
  INPUT_STATUS_POINTER_LOCKED,
  INPUT_STATUS_UNADJUSTED_MOVEMENT,
  INPUT_STATUS_WINDOW_FOCUSED,
  InputAction,
} from '@gerry-engine/abi';
import { KeybindRegistry } from './keybinds';
import {
  INPUT_SOURCE_KEYBOARD,
  INPUT_SOURCE_MOUSE,
  type InputTransport,
} from './transport';

const MODAL_INTERACTIVE_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A']);
const MODAL_NAV_CODES = new Set([
  'Tab',
  'Enter',
  'NumpadEnter',
  'Space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);

export interface CoalescedPointerLike {
  readonly movementX: number;
  readonly movementY: number;
}

export interface PointerEventLike {
  readonly button: number;
  readonly buttons?: number;
  readonly pointerId?: number;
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
  readonly target?: EventTarget | null;
  preventDefault?: () => void;
}

export interface WheelEventLike {
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly timeStamp?: number;
  preventDefault?: () => void;
}

export interface PointerLockDocumentLike {
  readonly pointerLockElement?: unknown;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface PointerLockCapableElement {
  readonly ownerDocument?: PointerLockDocumentLike | null;
  requestPointerLock(options?: { unadjustedMovement?: boolean }): Promise<void> | void;
}

export interface PointerKeyboardControllerOptions {
  readonly transport: InputTransport;
  readonly keybinds?: KeybindRegistry;
  readonly nowUs?: () => number;
  readonly onPauseToggleRequested?: () => void;
  readonly onDebugOverlayToggleRequested?: () => void;
  readonly onPointerLockLost?: () => void;
  /**
   * When `true` (default), mouse-look deltas require either active Pointer Lock or an active
   * primary-button drag (`buttons & 1`), preventing unlocked cursor hover from spinning the camera.
   */
  readonly requirePointerLockForLook?: boolean;
  /** Multiplier applied to mouse look deltas (`movementX`/`movementY`), default `1.0`. */
  readonly mouseSensitivity?: number;
  /** Inverts vertical mouse-look axis (`dy`), default `false`. */
  readonly invertY?: boolean;
}

function mouseButtonToButtonsMask(button: number): number {
  switch (button) {
    case 0:
      return 1;
    case 2:
      return 2;
    case 1:
      return 4;
    case 3:
      return 8;
    case 4:
      return 16;
    default:
      return 0;
  }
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
  private readonly onDebugOverlayToggleRequested?: () => void;
  private readonly onPointerLockLost?: () => void;
  private readonly requirePointerLockForLook: boolean;
  private mouseSensitivity: number;
  private invertY: boolean;
  private uiCaptured = false;
  private pointerLocked = false;
  private primaryButtonHeld = false;
  private activeCapturePointerId: number | null = null;
  private attachGeneration = 0;
  private readonly heldCodeToAction = new Map<string, number>();
  private readonly heldButtonToAction = new Map<number, number>();
  private readonly keyboardActionRefCount = new Uint8Array(64);
  private readonly mouseActionRefCount = new Uint8Array(64);
  private attachedWindow: Window | null = null;
  private attachedTarget: HTMLElement | null = null;

  private readonly boundKeyDown = (e: KeyboardEvent): void => this.handleKeyDown(e);
  private readonly boundKeyUp = (e: KeyboardEvent): void => this.handleKeyUp(e);
  private readonly boundPointerMove = (e: PointerEvent): void => this.handlePointerMove(e);
  private readonly boundPointerDown = (e: PointerEvent): void => this.handlePointerDown(e);
  private readonly boundPointerUp = (e: PointerEvent): void => this.handlePointerUp(e);
  private readonly boundPointerCancel = (e: PointerEvent): void => this.handlePointerCancel(e);
  private readonly boundWheel = (e: WheelEvent): void => this.handleWheel(e);
  private readonly boundBlur = (): void => this.handleFocusLost();
  private readonly boundFocus = (): void => this.handleFocusRegained();
  private readonly boundVisibility = (): void => {
    const doc = this.getAttachedDocument();
    if (!doc) return;
    if (doc.hidden) {
      this.handleFocusLost();
    } else if (doc.hasFocus?.() !== false) {
      this.handleFocusRegained();
    }
  };
  private readonly boundPointerLockChange = (): void => {
    const doc = this.getAttachedDocument();
    if (!doc) return;
    const wasLocked = this.pointerLocked;
    const locked =
      this.attachedTarget !== null && doc.pointerLockElement === this.attachedTarget;
    this.pointerLocked = locked;
    this.transport.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, locked);
    if (!locked) {
      this.clearLocalHeldState();
      this.transport.updateStatusFlag(INPUT_STATUS_UNADJUSTED_MOVEMENT, false);
      this.transport.flushAllHeldActions(this.nowUs());
      if (wasLocked && !this.uiCaptured) {
        this.onPointerLockLost?.();
      }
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
    this.onDebugOverlayToggleRequested = options.onDebugOverlayToggleRequested;
    this.onPointerLockLost = options.onPointerLockLost;
    this.requirePointerLockForLook = options.requirePointerLockForLook ?? true;
    const initSens = options.mouseSensitivity ?? 1.0;
    this.mouseSensitivity =
      Number.isFinite(initSens) && initSens > 0 ? Math.max(0.05, Math.min(10, initSens)) : 1.0;
    this.invertY = Boolean(options.invertY);
    this.transport.updateStatusFlag(INPUT_STATUS_WINDOW_FOCUSED, true);
  }

  public getMouseSensitivity(): number {
    return this.mouseSensitivity;
  }

  public setMouseSensitivity(sensitivity: number): void {
    if (!Number.isFinite(sensitivity) || sensitivity <= 0) return;
    this.mouseSensitivity = Math.max(0.05, Math.min(10, sensitivity));
  }

  public getInvertY(): boolean {
    return this.invertY;
  }

  public setInvertY(invert: boolean): void {
    this.invertY = Boolean(invert);
  }

  private getAttachedDocument(): Document | null {
    return this.attachedWindow?.document ?? (typeof document !== 'undefined' ? document : null);
  }

  private clearLocalHeldState(): void {
    this.releaseActivePointerCapture();
    this.primaryButtonHeld = false;
    this.heldCodeToAction.clear();
    this.heldButtonToAction.clear();
    this.keyboardActionRefCount.fill(0);
    this.mouseActionRefCount.fill(0);
  }

  private releaseActivePointerCapture(pointerId?: number): void {
    const id = pointerId ?? this.activeCapturePointerId;
    if (id === null || id === undefined) return;
    if (this.activeCapturePointerId === id) {
      this.activeCapturePointerId = null;
    }
    const el = this.attachedTarget as
      | (HTMLElement & {
          hasPointerCapture?: (pointerId: number) => boolean;
          releasePointerCapture?: (pointerId: number) => void;
        })
      | null;
    if (!el || typeof el.releasePointerCapture !== 'function') return;
    try {
      if (typeof el.hasPointerCapture !== 'function' || el.hasPointerCapture(id)) {
        el.releasePointerCapture(id);
      }
    } catch {
      // Ignore InvalidPointerId / detached element errors
    }
  }

  public setUiInputCaptured(captured: boolean): void {
    if (this.uiCaptured === captured) return;
    this.uiCaptured = captured;
    if (captured) {
      this.clearLocalHeldState();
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
    const hasFocusFn = win.document.hasFocus;
    const isFocused =
      !win.document.hidden && (typeof hasFocusFn === 'function' ? hasFocusFn.call(win.document) : true);
    this.transport.updateStatusFlag(INPUT_STATUS_WINDOW_FOCUSED, isFocused);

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
    win.addEventListener('pointercancel', this.boundPointerCancel);
    targetElement.addEventListener('wheel', this.boundWheel, { passive: false });
    targetElement.addEventListener('contextmenu', this.boundContextMenu);
  }

  public detach(): void {
    this.attachGeneration += 1;
    this.releaseActivePointerCapture();
    if (this.attachedWindow) {
      const win = this.attachedWindow;
      win.removeEventListener('keydown', this.boundKeyDown);
      win.removeEventListener('keyup', this.boundKeyUp);
      win.removeEventListener('blur', this.boundBlur);
      win.removeEventListener('focus', this.boundFocus);
      win.removeEventListener('pointerup', this.boundPointerUp);
      win.removeEventListener('pointercancel', this.boundPointerCancel);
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
    this.clearLocalHeldState();
    this.attachedWindow = null;
    this.attachedTarget = null;
  }

  public dispose(): void {
    this.detach();
  }

  private resolveElementDocument(
    element: PointerLockCapableElement,
  ): PointerLockDocumentLike | null {
    if (element.ownerDocument) {
      return element.ownerDocument;
    }
    return this.getAttachedDocument();
  }

  private verifyPointerLockedElement(element: PointerLockCapableElement): boolean {
    const doc = this.resolveElementDocument(element);
    if (!doc) {
      return true; // Headless non-DOM unit test stub
    }
    return (doc.pointerLockElement as unknown) === (element as unknown);
  }

  private async attemptPointerLock(
    element: PointerLockCapableElement,
    options?: { unadjustedMovement?: boolean },
  ): Promise<{ locked: boolean; errorName: string | null }> {
    const doc = this.resolveElementDocument(element);
    let syncError = false;
    let syncChanged = false;
    let resolveVoid: ((locked: boolean) => void) | null = null;
    const onChange = (): void => {
      syncChanged = true;
      resolveVoid?.((doc?.pointerLockElement as unknown) === (element as unknown));
    };
    const onError = (): void => {
      syncError = true;
      resolveVoid?.(false);
    };

    if (doc) {
      doc.addEventListener('pointerlockchange', onChange);
      doc.addEventListener('pointerlockerror', onError);
    }

    let res: Promise<void> | void;
    try {
      res = options ? element.requestPointerLock(options) : element.requestPointerLock();
    } catch (err) {
      doc?.removeEventListener('pointerlockchange', onChange);
      doc?.removeEventListener('pointerlockerror', onError);
      const errName =
        err && typeof err === 'object' && 'name' in err && typeof err.name === 'string'
          ? err.name
          : null;
      return { locked: false, errorName: errName };
    }

    if (res && typeof (res as PromiseLike<void>).then === 'function') {
      doc?.removeEventListener('pointerlockchange', onChange);
      doc?.removeEventListener('pointerlockerror', onError);
      try {
        await res;
        return { locked: this.verifyPointerLockedElement(element), errorName: null };
      } catch (err) {
        const errName =
          err && typeof err === 'object' && 'name' in err && typeof err.name === 'string'
            ? err.name
            : null;
        return { locked: false, errorName: errName };
      }
    }

    // Classic pre-Promise void `requestPointerLock()`: headless stub succeeds directly.
    if (!doc) {
      return { locked: true, errorName: null };
    }
    if (syncError) {
      doc.removeEventListener('pointerlockchange', onChange);
      doc.removeEventListener('pointerlockerror', onError);
      return { locked: false, errorName: null };
    }
    if (syncChanged || (doc.pointerLockElement as unknown) === (element as unknown)) {
      doc.removeEventListener('pointerlockchange', onChange);
      doc.removeEventListener('pointerlockerror', onError);
      return {
        locked: (doc.pointerLockElement as unknown) === (element as unknown),
        errorName: null,
      };
    }

    // Await asynchronous browser lock acquisition (`pointerlockchange` vs `pointerlockerror`)
    const locked = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        doc.removeEventListener('pointerlockchange', onChange);
        doc.removeEventListener('pointerlockerror', onError);
        resolve(ok);
      };
      resolveVoid = finish;
      const timer = setTimeout(() => {
        finish((doc.pointerLockElement as unknown) === (element as unknown));
      }, 500);
    });
    return { locked, errorName: null };
  }

  /**
   * Requests raw OS mouse input (`unadjustedMovement: true`) bypassing pointer ballistics,
   * degrading gracefully to standard `requestPointerLock()` ONLY when `unadjustedMovement` is
   * unsupported (`NotSupportedError` / `TypeError` or void `pointerlockerror`), never retrying
   * on `SecurityError` cooldowns or mutating state after `detach()`.
   */
  public async requestRawPointerLock(
    element: PointerLockCapableElement | null = this.attachedTarget,
  ): Promise<{ locked: boolean; unadjustedMovement: boolean }> {
    if (!element) {
      return { locked: false, unadjustedMovement: false };
    }

    const gen = this.attachGeneration;
    const rawAttempt = await this.attemptPointerLock(element, { unadjustedMovement: true });
    if (this.attachGeneration !== gen) {
      return { locked: false, unadjustedMovement: false };
    }
    if (rawAttempt.locked) {
      this.pointerLocked = true;
      this.transport.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, true);
      this.transport.updateStatusFlag(INPUT_STATUS_UNADJUSTED_MOVEMENT, true);
      return { locked: true, unadjustedMovement: true };
    }

    const canFallback =
      rawAttempt.errorName === null ||
      rawAttempt.errorName === 'NotSupportedError' ||
      rawAttempt.errorName === 'TypeError';
    if (!canFallback) {
      this.pointerLocked = false;
      this.transport.updateStatusFlag(
        INPUT_STATUS_POINTER_LOCKED | INPUT_STATUS_UNADJUSTED_MOVEMENT,
        false,
      );
      return { locked: false, unadjustedMovement: false };
    }

    const fallbackAttempt = await this.attemptPointerLock(element);
    if (this.attachGeneration !== gen) {
      return { locked: false, unadjustedMovement: false };
    }
    this.pointerLocked = fallbackAttempt.locked;
    this.transport.updateStatusFlag(INPUT_STATUS_POINTER_LOCKED, fallbackAttempt.locked);
    this.transport.updateStatusFlag(INPUT_STATUS_UNADJUSTED_MOVEMENT, false);
    return { locked: fallbackAttempt.locked, unadjustedMovement: false };
  }

  private isInteractiveUiTarget(target: EventTarget | null | undefined): boolean {
    if (!target || typeof target !== 'object') return false;
    const tag = (target as { tagName?: string }).tagName;
    return typeof tag === 'string' && MODAL_INTERACTIVE_TAGS.has(tag.toUpperCase());
  }

  public handleKeyDown(e: KeyboardEventLike): void {
    if (e.repeat) return;
    const actionId = this.keybinds.resolveCode(e.code);
    if (actionId === undefined) return;

    if (actionId === InputAction.PauseMenu && this.onPauseToggleRequested) {
      if (this.uiCaptured && this.isInteractiveUiTarget(e.target) && MODAL_NAV_CODES.has(e.code)) {
        return;
      }
      e.preventDefault?.();
      this.onPauseToggleRequested();
      return;
    }
    if (actionId === InputAction.DebugOverlay && this.onDebugOverlayToggleRequested) {
      if (this.uiCaptured && this.isInteractiveUiTarget(e.target) && MODAL_NAV_CODES.has(e.code)) {
        return;
      }
      e.preventDefault?.();
      this.onDebugOverlayToggleRequested();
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

    if (actionId >= 0 && actionId < 64) {
      if (this.heldCodeToAction.has(e.code)) return;
      this.heldCodeToAction.set(e.code, actionId);
      const prev = this.keyboardActionRefCount[actionId] ?? 0;
      this.keyboardActionRefCount[actionId] = Math.min(255, prev + 1);
      if (prev === 0) {
        this.transport.pressAction(actionId, this.eventTimeUs(e.timeStamp), INPUT_SOURCE_KEYBOARD);
      }
    }
  }

  public handleKeyUp(e: KeyboardEventLike): void {
    const recordedAction = this.heldCodeToAction.get(e.code);
    if (recordedAction !== undefined) {
      this.heldCodeToAction.delete(e.code);
      const prev = this.keyboardActionRefCount[recordedAction] ?? 0;
      const next = prev > 0 ? prev - 1 : 0;
      this.keyboardActionRefCount[recordedAction] = next;
      if (!this.uiCaptured && next === 0) {
        this.transport.releaseAction(
          recordedAction,
          this.eventTimeUs(e.timeStamp),
          INPUT_SOURCE_KEYBOARD,
        );
      }
      return;
    }

    const actionId = this.keybinds.resolveCode(e.code);
    if (actionId === undefined) return;
    if (actionId === InputAction.PauseMenu && this.onPauseToggleRequested) return;
    if (actionId === InputAction.DebugOverlay && this.onDebugOverlayToggleRequested) return;
    if (this.uiCaptured) return;
    if (actionId >= 0 && actionId < 64 && (this.keyboardActionRefCount[actionId] ?? 0) > 0) {
      return;
    }
    this.transport.releaseAction(actionId, this.eventTimeUs(e.timeStamp), INPUT_SOURCE_KEYBOARD);
  }

  public handlePointerDown(e: PointerEventLike): void {
    if (this.uiCaptured) return;
    if (e.button === 0) {
      this.primaryButtonHeld = true;
      if (
        !this.pointerLocked &&
        typeof e.pointerId === 'number' &&
        this.attachedTarget &&
        typeof (this.attachedTarget as { setPointerCapture?: (id: number) => void })
          .setPointerCapture === 'function'
      ) {
        try {
          (this.attachedTarget as { setPointerCapture: (id: number) => void }).setPointerCapture(
            e.pointerId,
          );
          this.activeCapturePointerId = e.pointerId;
        } catch {
          // Ignore synthetic/non-active pointerId errors
        }
      }
    }
    const actionId = this.keybinds.resolveMouseButton(e.button);
    if (actionId === undefined || actionId < 0 || actionId >= 64) return;
    if (this.heldButtonToAction.has(e.button)) return;
    this.heldButtonToAction.set(e.button, actionId);
    const prev = this.mouseActionRefCount[actionId] ?? 0;
    this.mouseActionRefCount[actionId] = Math.min(255, prev + 1);
    if (prev === 0) {
      this.transport.pressAction(actionId, this.eventTimeUs(e.timeStamp), INPUT_SOURCE_MOUSE);
    }
  }

  public handlePointerUp(e: PointerEventLike): void {
    if (e.button === 0) {
      this.primaryButtonHeld = false;
      this.releaseActivePointerCapture(e.pointerId);
    }
    const recordedAction = this.heldButtonToAction.get(e.button);
    if (recordedAction !== undefined) {
      this.heldButtonToAction.delete(e.button);
      const prev = this.mouseActionRefCount[recordedAction] ?? 0;
      const next = prev > 0 ? prev - 1 : 0;
      this.mouseActionRefCount[recordedAction] = next;
      if (!this.uiCaptured && next === 0) {
        this.transport.releaseAction(
          recordedAction,
          this.eventTimeUs(e.timeStamp),
          INPUT_SOURCE_MOUSE,
        );
      }
      return;
    }
    if (this.uiCaptured) return;
    const actionId = this.keybinds.resolveMouseButton(e.button);
    if (actionId === undefined) return;
    if (actionId >= 0 && actionId < 64 && (this.mouseActionRefCount[actionId] ?? 0) > 0) {
      return;
    }
    this.transport.releaseAction(actionId, this.eventTimeUs(e.timeStamp), INPUT_SOURCE_MOUSE);
  }

  public handlePointerCancel(e: PointerEventLike): void {
    this.primaryButtonHeld = false;
    this.releaseActivePointerCapture(e.pointerId);
    const ts = this.eventTimeUs(e.timeStamp);
    const recordedAction = this.heldButtonToAction.get(e.button);
    if (recordedAction !== undefined) {
      this.heldButtonToAction.delete(e.button);
      const prev = this.mouseActionRefCount[recordedAction] ?? 0;
      const next = prev > 0 ? prev - 1 : 0;
      this.mouseActionRefCount[recordedAction] = next;
      if (!this.uiCaptured && next === 0) {
        this.transport.releaseAction(recordedAction, ts, INPUT_SOURCE_MOUSE);
      }
      return;
    }

    // W3C Pointer Events typically fire `pointercancel` with `button === -1` and no subsequent `pointerup`.
    // Drain all tracked held mouse buttons so `heldButtonToAction` never deadlocks future clicks.
    if (this.heldButtonToAction.size > 0) {
      const actionsToRelease = new Set<number>();
      for (const actionId of this.heldButtonToAction.values()) {
        actionsToRelease.add(actionId);
      }
      this.heldButtonToAction.clear();
      this.mouseActionRefCount.fill(0);
      if (!this.uiCaptured) {
        for (const actionId of actionsToRelease) {
          this.transport.releaseAction(actionId, ts, INPUT_SOURCE_MOUSE);
        }
      }
      return;
    }

    if (this.uiCaptured) return;
    const actionId = this.keybinds.resolveMouseButton(e.button);
    if (actionId !== undefined) {
      this.transport.releaseAction(actionId, ts, INPUT_SOURCE_MOUSE);
    } else {
      this.transport.releaseAction(InputAction.PrimaryFire, ts, INPUT_SOURCE_MOUSE);
    }
  }

  /**
   * Accumulates all 500–1000+ Hz USB HID sub-frame micro-deltas via `getCoalescedEvents()`,
   * guarding against historical browser quirks where coalesced items zero out `movementX/Y`
   * or emit non-finite values.
   * Gates mouse-look on active Pointer Lock or primary-button drag when `requirePointerLockForLook` is true.
   */
  public handlePointerMove(e: PointerEventLike): void {
    if (this.uiCaptured) return;
    const ts = this.eventTimeUs(e.timeStamp);

    // Reconcile held mouse buttons against live `e.buttons` bitmask so releasing a button
    // outside the browser viewport without triggering window `blur` never leaves drag-look or
    // fire actions stuck held.
    if (typeof e.buttons === 'number') {
      if ((e.buttons & 1) === 0 && this.primaryButtonHeld) {
        this.primaryButtonHeld = false;
        this.releaseActivePointerCapture();
      }
      if (this.heldButtonToAction.size > 0) {
        for (const [btn, actionId] of Array.from(this.heldButtonToAction.entries())) {
          const mask = mouseButtonToButtonsMask(btn);
          if (mask !== 0 && (e.buttons & mask) === 0) {
            this.heldButtonToAction.delete(btn);
            const prev = this.mouseActionRefCount[actionId] ?? 0;
            const next = prev > 0 ? prev - 1 : 0;
            this.mouseActionRefCount[actionId] = next;
            if (next === 0) {
              this.transport.releaseAction(actionId, ts, INPUT_SOURCE_MOUSE);
            }
          }
        }
      }
    }

    if (this.requirePointerLockForLook) {
      const isDraggingPrimary = this.primaryButtonHeld || ((e.buttons ?? 0) & 1) !== 0;
      if (!this.pointerLocked && !isDraggingPrimary) {
        return;
      }
    }
    const outerDx = Number.isFinite(e.movementX) ? e.movementX : 0;
    const outerDy = Number.isFinite(e.movementY) ? e.movementY : 0;
    let dx = 0;
    let dy = 0;

    if (typeof e.getCoalescedEvents === 'function') {
      const coalesced = e.getCoalescedEvents();
      const len = coalesced.length;
      if (len > 0) {
        for (let i = 0; i < len; i++) {
          const sub = coalesced[i]!;
          dx += Number.isFinite(sub.movementX) ? sub.movementX : 0;
          dy += Number.isFinite(sub.movementY) ? sub.movementY : 0;
        }
        // Fallback guard if browser left coalesced movementX/Y as 0 while populating outer event
        if (dx === 0 && dy === 0 && (outerDx !== 0 || outerDy !== 0)) {
          dx = outerDx;
          dy = outerDy;
        }
        const sens = this.mouseSensitivity;
        const scaledDx = dx * sens;
        const scaledDy = (this.invertY ? -dy : dy) * sens;
        this.transport.addMouseDelta(scaledDx, scaledDy, ts);
        return;
      }
    }

    const sens = this.mouseSensitivity;
    this.transport.addMouseDelta(outerDx * sens, (this.invertY ? -outerDy : outerDy) * sens, ts);
  }

  public handleWheel(e: WheelEventLike): void {
    if (this.uiCaptured) return;
    e.preventDefault?.();
    // Normalize DOM_DELTA_PIXEL (0) -> ~100px per notch, DOM_DELTA_LINE (1) -> ~3 lines per notch
    const scale = e.deltaMode === 1 ? 1 / 3 : e.deltaMode === 2 ? 1 : 1 / 100;
    this.transport.addWheelDelta(-e.deltaY * scale, this.eventTimeUs(e.timeStamp));
  }

  public handleFocusLost(): void {
    this.clearLocalHeldState();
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
