import { INPUT_STATUS_GAMEPAD_ACTIVE, InputAction } from '@gerry-engine/abi';
import { INPUT_SOURCE_GAMEPAD, type InputTransport } from './transport';

export interface GamepadButtonLike {
  readonly pressed: boolean;
  readonly value: number;
}

export interface GamepadVibrationActuatorLike {
  playEffect(
    type: 'dual-rumble',
    params: {
      startDelay?: number;
      duration: number;
      weakMagnitude: number;
      strongMagnitude: number;
    },
  ): Promise<unknown>;
}

export interface GamepadLike {
  readonly index: number;
  readonly connected: boolean;
  readonly mapping?: string;
  readonly axes: readonly number[];
  readonly buttons: readonly GamepadButtonLike[];
  readonly vibrationActuator?: GamepadVibrationActuatorLike | null;
}

export interface GamepadPollerOptions {
  readonly transport: InputTransport;
  readonly stickInnerDeadzone?: number;
  readonly stickOuterDeadzone?: number;
  readonly triggerInnerDeadzone?: number;
  readonly triggerOuterDeadzone?: number;
  readonly getGamepads?: () => readonly (GamepadLike | null)[];
  readonly nowUs?: () => number;
  readonly onPauseToggleRequested?: () => void;
}

/**
 * Scaled Radial Dead-Zone filter (Jason Gregory, *Game Engine Architecture, 2nd Ed.*, Ch. 8.5.2).
 *
 * Eliminates resting thumbstick drift inside `inner` without axial cross-snapping, while smoothly
 * rescaling `[inner..outer]` onto `[0.0..1.0]`.
 */
export function applyScaledRadialDeadzone(
  rawX: number,
  rawY: number,
  inner = 0.12,
  outer = 0.95,
  out: [number, number] = [0, 0],
): [number, number] {
  const x = Number.isFinite(rawX) ? rawX : 0;
  const y = Number.isFinite(rawY) ? rawY : 0;
  const mag = Math.hypot(x, y);
  if (mag <= inner || mag === 0) {
    out[0] = 0;
    out[1] = 0;
    return out;
  }
  const span = Math.max(1e-5, outer - inner);
  const scaled = Math.min(1, (mag - inner) / span);
  const factor = scaled / mag;
  out[0] = x * factor;
  out[1] = y * factor;
  return out;
}

export function applyTriggerDeadzone(rawVal: number, inner = 0.05, outer = 0.98): number {
  if (!Number.isFinite(rawVal) || rawVal <= inner) return 0;
  const span = Math.max(1e-5, outer - inner);
  return Math.min(1, (rawVal - inner) / span);
}

// W3C Standard Gamepad button index -> `InputActionId` table
const W3C_BUTTON_TO_ACTION: ReadonlyArray<readonly [buttonIdx: number, actionId: number]> = [
  [0, InputAction.Jump], // A / Cross
  [1, InputAction.Crouch], // B / Circle
  [2, InputAction.Reload], // X / Square
  [3, InputAction.Interact], // Y / Triangle
  [4, InputAction.Ability1], // LB / L1
  [5, InputAction.Ability2], // RB / R1
  [6, InputAction.SecondaryFire], // LT / L2 digital threshold
  [7, InputAction.PrimaryFire], // RT / R2 digital threshold
  [9, InputAction.PauseMenu], // Start / Options
  [10, InputAction.Sprint], // L3
  [11, InputAction.Melee], // R3
  [12, InputAction.DpadUp],
  [13, InputAction.DpadDown],
  [14, InputAction.DpadLeft],
  [15, InputAction.DpadRight],
];

/**
 * Main-Thread W3C Gamepad Poller (`navigator.getGamepads()` is `Window`-only).
 */
export class GamepadPoller {
  private readonly transport: InputTransport;
  private readonly stickInner: number;
  private readonly stickOuter: number;
  private readonly triggerInner: number;
  private readonly triggerOuter: number;
  private readonly getGamepadsFn: () => readonly (GamepadLike | null)[];
  private readonly nowUs: () => number;
  private readonly onPauseToggleRequested?: () => void;

  private readonly scratchLeft: [number, number] = [0, 0];
  private readonly scratchRight: [number, number] = [0, 0];
  private prevButtonMask = 0;
  private activeGamepadIdx = -1;

  public constructor(options: GamepadPollerOptions) {
    this.transport = options.transport;
    this.stickInner = options.stickInnerDeadzone ?? 0.12;
    this.stickOuter = options.stickOuterDeadzone ?? 0.95;
    this.triggerInner = options.triggerInnerDeadzone ?? 0.05;
    this.triggerOuter = options.triggerOuterDeadzone ?? 0.98;
    this.onPauseToggleRequested = options.onPauseToggleRequested;
    this.getGamepadsFn =
      options.getGamepads ??
      (() => {
        if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
          return [];
        }
        try {
          return navigator.getGamepads() as unknown as readonly (GamepadLike | null)[];
        } catch {
          // Permissions-Policy `gamepad=()` throws SecurityError in restricted iframes
          return [];
        }
      });
    this.nowUs =
      options.nowUs ??
      (() => (typeof performance !== 'undefined' ? performance.now() * 1000 : Date.now() * 1000));
  }

  /**
   * Polls W3C gamepads.
   * - Pass `uiCaptured = true` while a pause/settings modal is open so gameplay sticks/triggers/actions
   *   are suppressed while `PauseMenu` (Start/Options) edge transitions still toggle pause cleanly.
   * - Pass `windowFocused = false` when the browser window is unfocused (e.g. dual-monitor Alt-Tab)
   *   so all gamepad buttons and axes are cleanly suppressed without driving background gameplay.
   */
  public poll(uiCaptured = false, windowFocused = true): void {
    if (!windowFocused) {
      this.releaseAllGamepadButtons();
      this.transport.writeGamepadAxes(0, 0, 0, 0, 0, 0);
      return;
    }
    let pads: readonly (GamepadLike | null)[];
    try {
      pads = this.getGamepadsFn();
    } catch {
      pads = [];
    }
    let selected: GamepadLike | null = null;
    for (let i = 0; i < pads.length; i++) {
      const candidate = pads[i];
      if (!candidate || !candidate.connected) continue;
      if (candidate.mapping === 'standard') {
        selected = candidate;
        break;
      }
      if (selected === null) {
        selected = candidate;
      }
    }

    if (!selected) {
      if (this.activeGamepadIdx !== -1) {
        this.releaseAllGamepadButtons();
        this.transport.writeGamepadAxes(0, 0, 0, 0, 0, 0);
        this.transport.updateStatusFlag(INPUT_STATUS_GAMEPAD_ACTIVE, false);
        this.activeGamepadIdx = -1;
      }
      return;
    }

    if (this.activeGamepadIdx !== selected.index) {
      if (this.activeGamepadIdx !== -1) {
        this.releaseAllGamepadButtons();
      }
      this.activeGamepadIdx = selected.index;
      this.transport.setActiveGamepadIndex(selected.index);
      this.transport.updateStatusFlag(INPUT_STATUS_GAMEPAD_ACTIVE, true);
    }

    if (uiCaptured) {
      // Suppress gameplay axes & release any non-pause held buttons while still edge-detecting Start
      this.releaseNonPauseButtons();
      this.transport.writeGamepadAxes(0, 0, 0, 0, 0, 0);
      let nextMask = 0;
      for (let i = 0; i < W3C_BUTTON_TO_ACTION.length; i++) {
        const entry = W3C_BUTTON_TO_ACTION[i]!;
        if (entry[1] !== InputAction.PauseMenu) continue;
        const btn = selected.buttons[entry[0]];
        const isDown = Boolean(btn?.pressed);
        const bit = 1 << i;
        const wasDown = (this.prevButtonMask & bit) !== 0;
        if (isDown) nextMask |= bit;
        if (isDown && !wasDown && this.onPauseToggleRequested) {
          this.onPauseToggleRequested();
        }
      }
      this.prevButtonMask = nextMask;
      return;
    }

    const left = applyScaledRadialDeadzone(
      selected.axes[0] ?? 0,
      selected.axes[1] ?? 0,
      this.stickInner,
      this.stickOuter,
      this.scratchLeft,
    );
    const right = applyScaledRadialDeadzone(
      selected.axes[2] ?? 0,
      selected.axes[3] ?? 0,
      this.stickInner,
      this.stickOuter,
      this.scratchRight,
    );
    const l2 = applyTriggerDeadzone(
      selected.buttons[6]?.value ?? 0,
      this.triggerInner,
      this.triggerOuter,
    );
    const r2 = applyTriggerDeadzone(
      selected.buttons[7]?.value ?? 0,
      this.triggerInner,
      this.triggerOuter,
    );

    this.transport.writeGamepadAxes(left[0], left[1], right[0], right[1], l2, r2);

    const ts = this.nowUs();
    let currentMask = 0;
    for (let i = 0; i < W3C_BUTTON_TO_ACTION.length; i++) {
      const entry = W3C_BUTTON_TO_ACTION[i]!;
      const btnIdx = entry[0];
      const actionId = entry[1];
      const btn = selected.buttons[btnIdx];
      // Single canonical 0.45 analog trigger threshold for L2/R2 (removes `btn.pressed ||` so
      // low-travel browser digital thresholds ~0.10-0.25 never double-fire against Wasm simulation).
      const isDown = Boolean(
        btn && (btnIdx === 6 ? l2 > 0.45 : btnIdx === 7 ? r2 > 0.45 : btn.pressed),
      );
      const bit = 1 << i;
      const wasDown = (this.prevButtonMask & bit) !== 0;
      if (isDown) currentMask |= bit;

      if (actionId === InputAction.PauseMenu && this.onPauseToggleRequested) {
        if (isDown && !wasDown) {
          this.onPauseToggleRequested();
        }
        continue;
      }

      if (isDown && !wasDown) {
        this.transport.pressAction(actionId, ts, INPUT_SOURCE_GAMEPAD);
      } else if (!isDown && wasDown) {
        this.transport.releaseAction(actionId, ts, INPUT_SOURCE_GAMEPAD);
      }
    }
    this.prevButtonMask = currentMask;
  }

  /**
   * Triggers W3C `vibrationActuator.playEffect('dual-rumble')` on Chromium & Safari 16.4+,
   * degrading cleanly to a no-op on Firefox where `vibrationActuator` is absent.
   */
  public async triggerDualRumble(
    weakMagnitude: number,
    strongMagnitude: number,
    durationMs: number,
  ): Promise<boolean> {
    let pads: readonly (GamepadLike | null)[];
    try {
      pads = this.getGamepadsFn();
    } catch {
      return false;
    }
    const pad =
      this.activeGamepadIdx >= 0
        ? (pads.find((p) => p?.connected && p.index === this.activeGamepadIdx) ??
          pads[this.activeGamepadIdx])
        : pads.find((p) => p?.connected);
    const actuator = pad?.vibrationActuator;
    if (!actuator || typeof actuator.playEffect !== 'function') {
      return false;
    }
    try {
      await actuator.playEffect('dual-rumble', {
        startDelay: 0,
        duration: Math.max(0, Math.min(5000, durationMs)),
        weakMagnitude: Math.max(0, Math.min(1, weakMagnitude)),
        strongMagnitude: Math.max(0, Math.min(1, strongMagnitude)),
      });
      return true;
    } catch {
      return false;
    }
  }

  private releaseNonPauseButtons(): void {
    if (this.prevButtonMask === 0) return;
    const ts = this.nowUs();
    for (let i = 0; i < W3C_BUTTON_TO_ACTION.length; i++) {
      const actionId = W3C_BUTTON_TO_ACTION[i]![1];
      if (actionId === InputAction.PauseMenu) continue;
      if ((this.prevButtonMask & (1 << i)) !== 0) {
        this.transport.releaseAction(actionId, ts, INPUT_SOURCE_GAMEPAD);
      }
    }
  }

  private releaseAllGamepadButtons(): void {
    if (this.prevButtonMask === 0) return;
    const ts = this.nowUs();
    for (let i = 0; i < W3C_BUTTON_TO_ACTION.length; i++) {
      if ((this.prevButtonMask & (1 << i)) !== 0) {
        this.transport.releaseAction(W3C_BUTTON_TO_ACTION[i]![1], ts, INPUT_SOURCE_GAMEPAD);
      }
    }
    this.prevButtonMask = 0;
  }
}
