import { InputAction, type InputActionId } from '@gerry-engine/abi';

export type MouseButtonName = 'left' | 'middle' | 'right';
export type MouseButtonInput = MouseButtonName | number;

export type GamepadButtonName =
  | 'South'
  | 'East'
  | 'West'
  | 'North'
  | 'LB'
  | 'RB'
  | 'LT'
  | 'RT'
  | 'Select'
  | 'Start'
  | 'LStick'
  | 'RStick';
export type GamepadButtonInput = GamepadButtonName | number;

export const MOUSE_BUTTON_NAME_TO_INDEX: Readonly<Record<MouseButtonName, number>> = {
  left: 0,
  middle: 1,
  right: 2,
};

export const GAMEPAD_BUTTON_NAME_TO_INDEX: Readonly<Record<GamepadButtonName, number>> = {
  South: 0,
  East: 1,
  West: 2,
  North: 3,
  LB: 4,
  RB: 5,
  LT: 6,
  RT: 7,
  Select: 8,
  Start: 9,
  LStick: 10,
  RStick: 11,
};

export interface ActionBindingSpec {
  readonly keys?: readonly string[];
  readonly mouse?: MouseButtonInput | readonly MouseButtonInput[];
  readonly pad?: GamepadButtonInput | readonly GamepadButtonInput[];
}

export interface ActionKeyBinding {
  readonly actionId: InputActionId;
  readonly label: string;
  readonly primaryCode: string;
  readonly secondaryCode?: string;
  readonly mouseButtons?: readonly number[];
  readonly padButtons?: readonly number[];
}

const DEFAULT_BINDINGS: readonly ActionKeyBinding[] = [
  { actionId: InputAction.MoveForward, label: 'Move Forward', primaryCode: 'KeyW', secondaryCode: 'ArrowUp' },
  { actionId: InputAction.MoveBackward, label: 'Move Backward', primaryCode: 'KeyS', secondaryCode: 'ArrowDown' },
  { actionId: InputAction.MoveLeft, label: 'Strafe Left', primaryCode: 'KeyA', secondaryCode: 'ArrowLeft' },
  { actionId: InputAction.MoveRight, label: 'Strafe Right', primaryCode: 'KeyD', secondaryCode: 'ArrowRight' },
  { actionId: InputAction.Jump, label: 'Jump', primaryCode: 'Space' },
  { actionId: InputAction.Crouch, label: 'Crouch', primaryCode: 'ControlLeft', secondaryCode: 'KeyC' },
  { actionId: InputAction.Sprint, label: 'Sprint', primaryCode: 'ShiftLeft' },
  { actionId: InputAction.Interact, label: 'Interact', primaryCode: 'KeyE' },
  { actionId: InputAction.Reload, label: 'Reload', primaryCode: 'KeyR' },
  { actionId: InputAction.Melee, label: 'Melee', primaryCode: 'KeyV' },
  { actionId: InputAction.Ability1, label: 'Ability 1', primaryCode: 'KeyQ' },
  { actionId: InputAction.Ability2, label: 'Ability 2', primaryCode: 'KeyF' },
  { actionId: InputAction.PauseMenu, label: 'Pause Menu', primaryCode: 'Escape' },
  { actionId: InputAction.DebugOverlay, label: 'Telemetry HUD', primaryCode: 'F3' },
];

const DEFAULT_MOUSE_BINDINGS: ReadonlyArray<readonly [button: number, actionId: InputActionId]> = [
  [0, InputAction.PrimaryFire],
  [1, InputAction.Melee],
  [2, InputAction.SecondaryFire],
];

const DEFAULT_PAD_BINDINGS: ReadonlyArray<readonly [buttonIdx: number, actionId: InputActionId]> = [
  [0, InputAction.Jump], // A / Cross (South)
  [1, InputAction.Crouch], // B / Circle (East)
  [2, InputAction.Reload], // X / Square (West)
  [3, InputAction.Interact], // Y / Triangle (North)
  [4, InputAction.Ability1], // LB / L1
  [5, InputAction.Ability2], // RB / R1
  [6, InputAction.SecondaryFire], // LT / L2 digital threshold
  [7, InputAction.PrimaryFire], // RT / R2 digital threshold
  [9, InputAction.PauseMenu], // Start / Options
  [10, InputAction.Sprint], // L3 / LStick
  [11, InputAction.Melee], // R3 / RStick
  [12, InputAction.DpadUp],
  [13, InputAction.DpadDown],
  [14, InputAction.DpadLeft],
  [15, InputAction.DpadRight],
];

function normalizeMouseButton(input: MouseButtonInput): number {
  if (typeof input === 'string') {
    const idx = (MOUSE_BUTTON_NAME_TO_INDEX as Record<string, number | undefined>)[input];
    if (idx === undefined) {
      throw new RangeError(`Unknown mouse button name: "${input}"`);
    }
    return idx;
  }
  if (!Number.isInteger(input) || input < 0) {
    throw new RangeError(`Mouse button index (${input}) must be a non-negative integer`);
  }
  return input;
}

function normalizeGamepadButton(input: GamepadButtonInput): number {
  if (typeof input === 'string') {
    const idx = (GAMEPAD_BUTTON_NAME_TO_INDEX as Record<string, number | undefined>)[input];
    if (idx === undefined) {
      throw new RangeError(`Unknown gamepad button name: "${input}"`);
    }
    return idx;
  }
  if (!Number.isInteger(input) || input < 0 || input > 15) {
    throw new RangeError(
      `Gamepad button index (${input}) must be an integer in [0..15] (W3C Standard Gamepad)`,
    );
  }
  return input;
}

function dedupeNormalizedButtons<T>(
  rawInput: T | readonly T[] | undefined,
  normalize: (item: T) => number,
): number[] {
  if (rawInput === undefined) return [];
  const items = Array.isArray(rawInput) ? rawInput : [rawInput];
  const deduped: number[] = [];
  for (const item of items) {
    const idx = normalize(item);
    if (!deduped.includes(idx)) {
      deduped.push(idx);
    }
  }
  return deduped;
}

/**
 * Physical Scancode (`KeyboardEvent.code`), Mouse Button, and W3C Gamepad Button -> 64-bit `InputActionId` Registry.
 *
 * Layout-independent by design: physical `KeyW/KeyA/KeyS/KeyD` maps identically to
 * QWERTY `WASD`, French AZERTY `ZQSD`, German QWERTZ, and Dvorak without locale heuristics.
 */
export const CUSTOM_ACTION_MIN_BIT = 22 as const;
export const CUSTOM_ACTION_MAX_BIT = 63 as const;

export class KeybindRegistry {
  private readonly codeToAction = new Map<string, InputActionId>();
  private readonly mouseToAction = new Map<number, InputActionId>();
  private readonly padToAction = new Map<number, InputActionId>();
  private readonly actionMeta = new Map<InputActionId, ActionKeyBinding>();
  private readonly customNameToId = new Map<string, InputActionId>();
  private readonly actionExtraCodes = new Map<InputActionId, string[]>();
  private readonly actionMouseButtons = new Map<InputActionId, number[]>();
  private readonly actionPadButtons = new Map<InputActionId, number[]>();

  public constructor(initialBindings: readonly ActionKeyBinding[] = DEFAULT_BINDINGS) {
    this.resetToDefaults(initialBindings);
  }

  public resetToDefaults(bindings: readonly ActionKeyBinding[] = DEFAULT_BINDINGS): void {
    this.codeToAction.clear();
    this.mouseToAction.clear();
    this.padToAction.clear();
    this.actionMeta.clear();
    this.customNameToId.clear();
    this.actionExtraCodes.clear();
    this.actionMouseButtons.clear();
    this.actionPadButtons.clear();

    for (const [button, actionId] of DEFAULT_MOUSE_BINDINGS) {
      this.mouseToAction.set(button, actionId);
    }
    for (const [btnIdx, actionId] of DEFAULT_PAD_BINDINGS) {
      this.padToAction.set(btnIdx, actionId);
    }

    for (const b of bindings) {
      this.actionMeta.set(b.actionId, { ...b });
      if (b.primaryCode) {
        this.codeToAction.set(b.primaryCode, b.actionId);
      }
      if (b.secondaryCode) {
        this.codeToAction.set(b.secondaryCode, b.actionId);
      }
      if (b.mouseButtons) {
        for (const button of b.mouseButtons) {
          this.mouseToAction.set(button, b.actionId);
        }
      }
      if (b.padButtons) {
        for (const btnIdx of b.padButtons) {
          this.padToAction.set(btnIdx, b.actionId);
        }
      }
    }
  }

  public resolveCode(code: string): InputActionId | undefined {
    return this.codeToAction.get(code);
  }

  public resolveMouseButton(button: number): InputActionId | undefined {
    return this.mouseToAction.get(button);
  }

  public resolveGamepadButton(buttonIndex: number): InputActionId | undefined {
    return this.padToAction.get(buttonIndex);
  }

  public getActionId(name: string): InputActionId | undefined {
    return this.customNameToId.get(name);
  }

  /**
   * Allocates a custom action ID in bits `22..63` of `InputFrameState` and binds physical scancodes,
   * mouse buttons, and W3C Standard Gamepad button indices.
   * Re-registering an existing `name` updates its bindings and returns the same `InputActionId`.
   */
  public registerAction(
    name: string,
    specOrKeys: readonly string[] | ActionBindingSpec = [],
  ): InputActionId {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new Error('KeybindRegistry.registerAction requires a non-empty action name');
    }

    const spec: ActionBindingSpec = Array.isArray(specOrKeys)
      ? { keys: specOrKeys }
      : (specOrKeys as ActionBindingSpec);

    const rawKeys = spec.keys ?? [];
    const dedupedCodes: string[] = [];
    for (const rawCode of rawKeys) {
      if (rawCode && !dedupedCodes.includes(rawCode)) {
        dedupedCodes.push(rawCode);
      }
    }

    const dedupedMouse = dedupeNormalizedButtons(spec.mouse, normalizeMouseButton);
    const dedupedPad = dedupeNormalizedButtons(spec.pad, normalizeGamepadButton);

    let actionId = this.customNameToId.get(trimmedName);
    if (actionId === undefined) {
      for (let bit = CUSTOM_ACTION_MIN_BIT; bit <= CUSTOM_ACTION_MAX_BIT; bit++) {
        if (!this.actionMeta.has(bit)) {
          actionId = bit;
          break;
        }
      }
      if (actionId === undefined) {
        throw new RangeError(
          `KeybindRegistry custom action limit reached (${CUSTOM_ACTION_MIN_BIT}..${CUSTOM_ACTION_MAX_BIT} exhausted)`,
        );
      }
      this.customNameToId.set(trimmedName, actionId);
    } else {
      // Clear previously bound codes, mouse buttons, and pad buttons for this action before applying the new list
      const prevMeta = this.actionMeta.get(actionId);
      if (prevMeta?.primaryCode && this.codeToAction.get(prevMeta.primaryCode) === actionId) {
        this.codeToAction.delete(prevMeta.primaryCode);
      }
      if (prevMeta?.secondaryCode && this.codeToAction.get(prevMeta.secondaryCode) === actionId) {
        this.codeToAction.delete(prevMeta.secondaryCode);
      }
      const prevExtras = this.actionExtraCodes.get(actionId);
      if (prevExtras) {
        for (const extra of prevExtras) {
          if (this.codeToAction.get(extra) === actionId) {
            this.codeToAction.delete(extra);
          }
        }
        this.actionExtraCodes.delete(actionId);
      }
      const prevMouse = this.actionMouseButtons.get(actionId);
      if (prevMouse) {
        for (const btn of prevMouse) {
          if (this.mouseToAction.get(btn) === actionId) {
            this.mouseToAction.delete(btn);
          }
        }
        this.actionMouseButtons.delete(actionId);
      }
      const prevPad = this.actionPadButtons.get(actionId);
      if (prevPad) {
        for (const btnIdx of prevPad) {
          if (this.padToAction.get(btnIdx) === actionId) {
            this.padToAction.delete(btnIdx);
          }
        }
        this.actionPadButtons.delete(actionId);
      }
    }

    for (const code of dedupedCodes) {
      this.evictCodeConflict(code, actionId);
      this.codeToAction.set(code, actionId);
    }
    for (const btn of dedupedMouse) {
      this.evictMappedButtonConflict(
        this.mouseToAction,
        this.actionMouseButtons,
        'mouseButtons',
        btn,
        actionId,
      );
      this.mouseToAction.set(btn, actionId);
    }
    for (const btnIdx of dedupedPad) {
      this.evictMappedButtonConflict(
        this.padToAction,
        this.actionPadButtons,
        'padButtons',
        btnIdx,
        actionId,
      );
      this.padToAction.set(btnIdx, actionId);
    }

    const primaryCode = dedupedCodes[0] ?? '';
    const secondaryCode = dedupedCodes[1];
    this.actionMeta.set(actionId, {
      actionId,
      label: trimmedName,
      primaryCode,
      ...(secondaryCode ? { secondaryCode } : {}),
      ...(dedupedMouse.length > 0 ? { mouseButtons: dedupedMouse } : {}),
      ...(dedupedPad.length > 0 ? { padButtons: dedupedPad } : {}),
    });
    if (dedupedCodes.length > 2) {
      this.actionExtraCodes.set(actionId, dedupedCodes.slice(2));
    }
    if (dedupedMouse.length > 0) {
      this.actionMouseButtons.set(actionId, dedupedMouse);
    }
    if (dedupedPad.length > 0) {
      this.actionPadButtons.set(actionId, dedupedPad);
    }

    return actionId;
  }

  /**
   * Registers all declarative manifest actions (keys, mouse, and pad bindings) in deterministic order.
   */
  public applyManifestKeybinds(
    actions: Readonly<Record<string, ActionBindingSpec | readonly string[]>>,
  ): Record<string, InputActionId> {
    const resolved: Record<string, InputActionId> = {};
    for (const [name, spec] of Object.entries(actions)) {
      resolved[name] = this.registerAction(name, spec);
    }
    return resolved;
  }

  private evictMappedButtonConflict(
    buttonMap: Map<number, InputActionId>,
    ownerButtonsMap: Map<InputActionId, number[]>,
    metaKey: 'mouseButtons' | 'padButtons',
    button: number,
    targetActionId: InputActionId,
  ): void {
    const previousOwner = buttonMap.get(button);
    if (previousOwner === undefined || previousOwner === targetActionId) return;

    const ownerButtons = ownerButtonsMap.get(previousOwner);
    if (ownerButtons) {
      const idx = ownerButtons.indexOf(button);
      if (idx >= 0) ownerButtons.splice(idx, 1);
      const ownerMeta = this.actionMeta.get(previousOwner);
      if (ownerMeta) {
        const { [metaKey]: _removed, ...rest } = ownerMeta;
        this.actionMeta.set(
          previousOwner,
          ownerButtons.length > 0 ? { ...rest, [metaKey]: [...ownerButtons] } : rest,
        );
      }
    }
    buttonMap.delete(button);
  }

  private evictCodeConflict(code: string, targetActionId: InputActionId): void {
    const previousOwner = this.codeToAction.get(code);
    if (previousOwner === undefined || previousOwner === targetActionId) return;

    const otherMeta = this.actionMeta.get(previousOwner);
    if (otherMeta) {
      if (otherMeta.primaryCode === code) {
        const promoted =
          otherMeta.secondaryCode && otherMeta.secondaryCode !== code
            ? otherMeta.secondaryCode
            : '';
        this.actionMeta.set(previousOwner, {
          actionId: otherMeta.actionId,
          label: otherMeta.label,
          primaryCode: promoted,
          ...(otherMeta.mouseButtons ? { mouseButtons: otherMeta.mouseButtons } : {}),
          ...(otherMeta.padButtons ? { padButtons: otherMeta.padButtons } : {}),
        });
      } else if (otherMeta.secondaryCode === code) {
        this.actionMeta.set(previousOwner, {
          actionId: otherMeta.actionId,
          label: otherMeta.label,
          primaryCode: otherMeta.primaryCode,
          ...(otherMeta.mouseButtons ? { mouseButtons: otherMeta.mouseButtons } : {}),
          ...(otherMeta.padButtons ? { padButtons: otherMeta.padButtons } : {}),
        });
      }
    }
    const extras = this.actionExtraCodes.get(previousOwner);
    if (extras) {
      const idx = extras.indexOf(code);
      if (idx >= 0) extras.splice(idx, 1);
    }
    this.codeToAction.delete(code);
  }

  public rebindActionPrimary(actionId: InputActionId, newCode: string): void {
    if (!newCode) return;
    // Resolve conflicts if another action currently owns `newCode` (primary or secondary)
    this.evictCodeConflict(newCode, actionId);

    const existing = this.actionMeta.get(actionId);
    if (existing) {
      if (existing.primaryCode && this.codeToAction.get(existing.primaryCode) === actionId) {
        this.codeToAction.delete(existing.primaryCode);
      }
      const nextSecondary =
        existing.secondaryCode === newCode ? undefined : existing.secondaryCode;
      this.actionMeta.set(actionId, {
        actionId: existing.actionId,
        label: existing.label,
        primaryCode: newCode,
        ...(nextSecondary ? { secondaryCode: nextSecondary } : {}),
        ...(existing.mouseButtons ? { mouseButtons: existing.mouseButtons } : {}),
        ...(existing.padButtons ? { padButtons: existing.padButtons } : {}),
      });
    } else {
      this.actionMeta.set(actionId, {
        actionId,
        label: `Action ${actionId}`,
        primaryCode: newCode,
      });
    }
    this.codeToAction.set(newCode, actionId);
  }

  public listBindings(): ActionKeyBinding[] {
    return Array.from(this.actionMeta.values());
  }
}
