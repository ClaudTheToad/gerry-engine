import { InputAction, type InputActionId } from '@gerry-engine/abi';
import { applyScaledRadialDeadzone } from './gamepad';
import { INPUT_SOURCE_TOUCH, type InputTransport } from './transport';

export const TOUCH_TRIGGER_ACTIONS = {
  PrimaryFire: InputAction.PrimaryFire,
  Ability1: InputAction.Ability1,
  Ability2: InputAction.Ability2,
  Interact: InputAction.Interact,
  PauseMenu: InputAction.PauseMenu,
} as const;

export type TouchTriggerName = keyof typeof TOUCH_TRIGGER_ACTIONS;

export interface TouchPointerEventLike {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerType?: string;
  readonly timeStamp?: number;
  preventDefault?: () => void;
}

export interface TouchViewportBounds {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface TouchInputControllerOptions {
  readonly transport: InputTransport;
  readonly stickMaxRadiusPx?: number;
  readonly stickDeadzone?: number;
  readonly lookSensitivity?: number;
  readonly invertY?: boolean;
  readonly nowUs?: () => number;
  readonly onPauseToggleRequested?: () => void;
  readonly onStickVisualChange?: (nx: number, ny: number, active: boolean) => void;
}

/**
 * Multi-touch input controller driving `InputTransport` with zero Wasm ABI changes:
 * - Virtual left stick -> `transport.writeGamepadAxes(lx, ly, 0, 0, 0, 0)`
 * - Right-half drag-look -> `transport.addMouseDelta(dx, dy, timestampUs)`
 * - Touch action triggers (`PrimaryFire`, `Ability1`, `Ability2`, `Interact`, `PauseMenu`)
 *   -> `transport.pressAction/releaseAction(..., INPUT_SOURCE_TOUCH)`
 */
export class TouchInputController {
  public readonly transport: InputTransport;

  private readonly stickMaxRadiusPx: number;
  private readonly stickDeadzone: number;
  private lookSensitivity: number;
  private invertY: boolean;
  private readonly nowUs: () => number;
  private readonly onPauseToggleRequested?: () => void;
  private readonly onStickVisualChange?: (nx: number, ny: number, active: boolean) => void;

  private uiCaptured = false;
  private stickPointerId: number | null = null;
  private stickCenterX = 0;
  private stickCenterY = 0;
  private stickAxisX = 0;
  private stickAxisY = 0;
  private readonly stickScratch: [number, number] = [0, 0];

  private lookPointerId: number | null = null;
  private lookLastX = 0;
  private lookLastY = 0;

  private readonly activeTriggerPointers = new Map<number, InputActionId>();
  private readonly triggerActionRefCount = new Uint8Array(64);
  private readonly stickVisualListeners = new Set<(nx: number, ny: number, active: boolean) => void>();

  private attachedSurface: HTMLElement | null = null;
  private attachedWindow: Window | null = null;
  private readonly boundPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    const rect = this.attachedSurface?.getBoundingClientRect();
    this.handleSurfacePointerDown(
      e,
      rect
        ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        : { left: 0, top: 0, width: 1280, height: 720 },
    );
  };
  private readonly boundPointerMove = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    this.handleSurfacePointerMove(e);
  };
  private readonly boundPointerUp = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    this.handleSurfacePointerUp(e);
  };
  private readonly boundPointerCancel = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    this.handleSurfacePointerCancel(e);
  };

  public constructor(options: TouchInputControllerOptions) {
    this.transport = options.transport;
    this.stickMaxRadiusPx = Math.max(16, options.stickMaxRadiusPx ?? 56);
    this.stickDeadzone = Math.max(0, Math.min(0.5, options.stickDeadzone ?? 0.08));
    const initSens = options.lookSensitivity ?? 1.35;
    this.lookSensitivity =
      Number.isFinite(initSens) && initSens > 0 ? Math.max(0.05, Math.min(10, initSens)) : 1.35;
    this.invertY = Boolean(options.invertY);
    this.nowUs =
      options.nowUs ??
      (() => (typeof performance !== 'undefined' ? performance.now() * 1000 : Date.now() * 1000));
    this.onPauseToggleRequested = options.onPauseToggleRequested;
    this.onStickVisualChange = options.onStickVisualChange;
  }

  public get stickAxes(): readonly [number, number] {
    return [this.stickAxisX, this.stickAxisY];
  }

  public addStickVisualListener(
    listener: (nx: number, ny: number, active: boolean) => void,
  ): () => void {
    this.stickVisualListeners.add(listener);
    return () => {
      this.stickVisualListeners.delete(listener);
    };
  }

  private emitStickVisual(nx: number, ny: number, active: boolean): void {
    this.onStickVisualChange?.(nx, ny, active);
    for (const listener of this.stickVisualListeners) {
      listener(nx, ny, active);
    }
  }

  public getLookSensitivity(): number {
    return this.lookSensitivity;
  }

  public setLookSensitivity(sensitivity: number): void {
    if (!Number.isFinite(sensitivity) || sensitivity <= 0) return;
    this.lookSensitivity = Math.max(0.05, Math.min(10, sensitivity));
  }

  public getInvertY(): boolean {
    return this.invertY;
  }

  public setInvertY(invert: boolean): void {
    this.invertY = Boolean(invert);
  }

  public setUiInputCaptured(captured: boolean): void {
    if (this.uiCaptured === captured) return;
    this.uiCaptured = captured;
    if (captured) {
      this.releaseAll();
    }
  }

  public isUiInputCaptured(): boolean {
    return this.uiCaptured;
  }

  public attachSurface(surface: HTMLElement, win?: Window | null): void {
    this.detachSurface();
    this.attachedSurface = surface;
    this.attachedWindow = win ?? surface.ownerDocument?.defaultView ?? null;
    surface.addEventListener('pointerdown', this.boundPointerDown);
    const moveTarget = this.attachedWindow ?? surface;
    moveTarget.addEventListener('pointermove', this.boundPointerMove as EventListener);
    moveTarget.addEventListener('pointerup', this.boundPointerUp as EventListener);
    moveTarget.addEventListener('pointercancel', this.boundPointerCancel as EventListener);
  }

  public detachSurface(): void {
    if (this.attachedSurface) {
      this.attachedSurface.removeEventListener('pointerdown', this.boundPointerDown);
      if (!this.attachedWindow) {
        this.attachedSurface.removeEventListener('pointermove', this.boundPointerMove);
        this.attachedSurface.removeEventListener('pointerup', this.boundPointerUp);
        this.attachedSurface.removeEventListener('pointercancel', this.boundPointerCancel);
      }
    }
    if (this.attachedWindow) {
      this.attachedWindow.removeEventListener('pointermove', this.boundPointerMove as EventListener);
      this.attachedWindow.removeEventListener('pointerup', this.boundPointerUp as EventListener);
      this.attachedWindow.removeEventListener(
        'pointercancel',
        this.boundPointerCancel as EventListener,
      );
    }
    this.attachedSurface = null;
    this.attachedWindow = null;
    this.releaseAll();
  }

  /** Directly starts virtual stick tracking around `(centerX, centerY)`. */
  public startStick(
    pointerId: number,
    clientX: number,
    clientY: number,
    centerX = clientX,
    centerY = clientY,
  ): void {
    if (this.uiCaptured) return;
    this.stickPointerId = pointerId;
    this.stickCenterX = centerX;
    this.stickCenterY = centerY;
    this.updateStickFromPoint(clientX, clientY);
  }

  public moveStick(pointerId: number, clientX: number, clientY: number): void {
    if (this.uiCaptured || this.stickPointerId !== pointerId) return;
    this.updateStickFromPoint(clientX, clientY);
  }

  public endStick(pointerId?: number): void {
    if (pointerId !== undefined && this.stickPointerId !== pointerId) return;
    if (this.stickPointerId === null && this.stickAxisX === 0 && this.stickAxisY === 0) return;
    this.stickPointerId = null;
    this.stickAxisX = 0;
    this.stickAxisY = 0;
    this.transport.writeGamepadAxes(0, 0, 0, 0, 0, 0);
    this.emitStickVisual(0, 0, false);
  }

  /** Writes normalized stick axes `[-1, 1]` directly (for custom UI stick pads). */
  public setStickVector(lx: number, ly: number): void {
    if (this.uiCaptured) return;
    const filtered = applyScaledRadialDeadzone(
      lx,
      ly,
      this.stickDeadzone,
      1.0,
      this.stickScratch,
    );
    this.stickAxisX = filtered[0];
    this.stickAxisY = filtered[1];
    this.transport.writeGamepadAxes(filtered[0], filtered[1], 0, 0, 0, 0);
    this.emitStickVisual(filtered[0], filtered[1], Math.hypot(filtered[0], filtered[1]) > 0);
  }

  private updateStickFromPoint(clientX: number, clientY: number): void {
    const rawDx = (clientX - this.stickCenterX) / this.stickMaxRadiusPx;
    const rawDy = (clientY - this.stickCenterY) / this.stickMaxRadiusPx;
    const mag = Math.hypot(rawDx, rawDy);
    const clampedX = mag > 1 ? rawDx / mag : rawDx;
    const clampedY = mag > 1 ? rawDy / mag : rawDy;
    const filtered = applyScaledRadialDeadzone(
      clampedX,
      clampedY,
      this.stickDeadzone,
      1.0,
      this.stickScratch,
    );
    this.stickAxisX = filtered[0];
    this.stickAxisY = filtered[1];
    this.transport.writeGamepadAxes(filtered[0], filtered[1], 0, 0, 0, 0);
    this.emitStickVisual(clampedX, clampedY, true);
  }

  /** Starts right-half drag-look tracking for `pointerId`. */
  public startLook(pointerId: number, clientX: number, clientY: number): void {
    if (this.uiCaptured) return;
    this.lookPointerId = pointerId;
    this.lookLastX = clientX;
    this.lookLastY = clientY;
  }

  public moveLook(
    pointerId: number,
    clientX: number,
    clientY: number,
    timeStampMs?: number,
  ): void {
    if (this.uiCaptured || this.lookPointerId !== pointerId) return;
    const dx = (clientX - this.lookLastX) * this.lookSensitivity;
    const rawDy = (clientY - this.lookLastY) * this.lookSensitivity;
    const dy = this.invertY ? -rawDy : rawDy;
    this.lookLastX = clientX;
    this.lookLastY = clientY;
    if (dx !== 0 || dy !== 0) {
      this.transport.addMouseDelta(dx, dy, this.eventTimeUs(timeStampMs));
    }
  }

  public endLook(pointerId?: number): void {
    if (pointerId !== undefined && this.lookPointerId !== pointerId) return;
    this.lookPointerId = null;
  }

  /**
   * Unified viewport pointer routing:
   * - Left half (`x < left + width / 2`) activates floating virtual left stick
   * - Right half (`x >= left + width / 2`) activates drag-look
   */
  public handleSurfacePointerDown(
    e: TouchPointerEventLike,
    bounds: TouchViewportBounds,
  ): 'stick' | 'look' | 'ignored' {
    if (this.uiCaptured) return 'ignored';
    const midX = bounds.left + bounds.width * 0.5;
    if (e.clientX < midX) {
      if (this.stickPointerId !== null) return 'ignored';
      e.preventDefault?.();
      this.startStick(e.pointerId, e.clientX, e.clientY, e.clientX, e.clientY);
      return 'stick';
    }
    if (this.lookPointerId !== null) return 'ignored';
    e.preventDefault?.();
    this.startLook(e.pointerId, e.clientX, e.clientY);
    return 'look';
  }

  public handleSurfacePointerMove(e: TouchPointerEventLike): void {
    if (this.uiCaptured) return;
    if (this.stickPointerId === e.pointerId) {
      e.preventDefault?.();
      this.moveStick(e.pointerId, e.clientX, e.clientY);
    } else if (this.lookPointerId === e.pointerId) {
      e.preventDefault?.();
      this.moveLook(e.pointerId, e.clientX, e.clientY, e.timeStamp);
    }
  }

  public handleSurfacePointerUp(e: TouchPointerEventLike): void {
    if (this.stickPointerId === e.pointerId) {
      this.endStick(e.pointerId);
    } else if (this.lookPointerId === e.pointerId) {
      this.endLook(e.pointerId);
    }
    if (this.activeTriggerPointers.has(e.pointerId)) {
      this.releaseTriggerPointer(e.pointerId, e.timeStamp);
    }
  }

  public handleSurfacePointerCancel(e: TouchPointerEventLike): void {
    this.handleSurfacePointerUp(e);
  }

  /** Triggers one of the standard touch action buttons or a custom `InputActionId`. */
  public pressTrigger(
    trigger: TouchTriggerName | InputActionId,
    pointerId = -1,
    timeStampMs?: number,
  ): void {
    const actionId =
      typeof trigger === 'number' ? trigger : TOUCH_TRIGGER_ACTIONS[trigger];
    if (actionId < 0 || actionId >= 64) return;

    if (actionId === InputAction.PauseMenu && this.onPauseToggleRequested) {
      this.onPauseToggleRequested();
      return;
    }
    if (this.uiCaptured) return;

    if (pointerId >= 0) {
      if (this.activeTriggerPointers.has(pointerId)) return;
      this.activeTriggerPointers.set(pointerId, actionId);
    }
    const prev = this.triggerActionRefCount[actionId] ?? 0;
    this.triggerActionRefCount[actionId] = Math.min(255, prev + 1);
    if (prev === 0) {
      this.transport.pressAction(actionId, this.eventTimeUs(timeStampMs), INPUT_SOURCE_TOUCH);
    }
  }

  public releaseTrigger(
    trigger: TouchTriggerName | InputActionId,
    pointerId = -1,
    timeStampMs?: number,
  ): void {
    if (pointerId >= 0 && this.activeTriggerPointers.has(pointerId)) {
      this.releaseTriggerPointer(pointerId, timeStampMs);
      return;
    }
    const actionId =
      typeof trigger === 'number' ? trigger : TOUCH_TRIGGER_ACTIONS[trigger];
    if (actionId < 0 || actionId >= 64) return;
    if (actionId === InputAction.PauseMenu && this.onPauseToggleRequested) return;

    const prev = this.triggerActionRefCount[actionId] ?? 0;
    const next = prev > 0 ? prev - 1 : 0;
    this.triggerActionRefCount[actionId] = next;
    if (next === 0) {
      this.transport.releaseAction(actionId, this.eventTimeUs(timeStampMs), INPUT_SOURCE_TOUCH);
    }
  }

  private releaseTriggerPointer(pointerId: number, timeStampMs?: number): void {
    const actionId = this.activeTriggerPointers.get(pointerId);
    if (actionId === undefined) return;
    this.activeTriggerPointers.delete(pointerId);
    const prev = this.triggerActionRefCount[actionId] ?? 0;
    const next = prev > 0 ? prev - 1 : 0;
    this.triggerActionRefCount[actionId] = next;
    if (next === 0) {
      this.transport.releaseAction(actionId, this.eventTimeUs(timeStampMs), INPUT_SOURCE_TOUCH);
    }
  }

  public releaseAll(timeStampMs?: number): void {
    const ts = this.eventTimeUs(timeStampMs);
    this.endStick();
    this.endLook();
    this.activeTriggerPointers.clear();
    for (let actionId = 0; actionId < 64; actionId++) {
      if ((this.triggerActionRefCount[actionId] ?? 0) > 0) {
        this.triggerActionRefCount[actionId] = 0;
        this.transport.releaseAction(actionId, ts, INPUT_SOURCE_TOUCH);
      }
    }
  }

  private eventTimeUs(timeStampMs?: number): number {
    return timeStampMs !== undefined && Number.isFinite(timeStampMs) && timeStampMs > 0
      ? timeStampMs * 1000
      : this.nowUs();
  }
}
