import { InputAction, type InputActionId } from '@gerry-engine/abi';

export interface ActionKeyBinding {
  readonly actionId: InputActionId;
  readonly label: string;
  readonly primaryCode: string;
  readonly secondaryCode?: string;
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

/**
 * Physical Scancode (`KeyboardEvent.code`) -> 64-bit `InputActionId` Registry.
 *
 * Layout-independent by design: physical `KeyW/KeyA/KeyS/KeyD` maps identically to
 * QWERTY `WASD`, French AZERTY `ZQSD`, German QWERTZ, and Dvorak without locale heuristics.
 */
export const CUSTOM_ACTION_MIN_BIT = 22 as const;
export const CUSTOM_ACTION_MAX_BIT = 63 as const;

export class KeybindRegistry {
  private readonly codeToAction = new Map<string, InputActionId>();
  private readonly actionMeta = new Map<InputActionId, ActionKeyBinding>();
  private readonly customNameToId = new Map<string, InputActionId>();
  private readonly actionExtraCodes = new Map<InputActionId, string[]>();

  public constructor(initialBindings: readonly ActionKeyBinding[] = DEFAULT_BINDINGS) {
    this.resetToDefaults(initialBindings);
  }

  public resetToDefaults(bindings: readonly ActionKeyBinding[] = DEFAULT_BINDINGS): void {
    this.codeToAction.clear();
    this.actionMeta.clear();
    this.customNameToId.clear();
    this.actionExtraCodes.clear();
    for (const b of bindings) {
      this.actionMeta.set(b.actionId, { ...b });
      if (b.primaryCode) {
        this.codeToAction.set(b.primaryCode, b.actionId);
      }
      if (b.secondaryCode) {
        this.codeToAction.set(b.secondaryCode, b.actionId);
      }
    }
  }

  public resolveCode(code: string): InputActionId | undefined {
    return this.codeToAction.get(code);
  }

  public getActionId(name: string): InputActionId | undefined {
    return this.customNameToId.get(name);
  }

  /**
   * Allocates a custom action ID in bits `22..63` of `InputFrameState` and binds physical scancodes.
   * Re-registering an existing `name` updates its key bindings and returns the same `InputActionId`.
   */
  public registerAction(name: string, keys: readonly string[] = []): InputActionId {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new Error('KeybindRegistry.registerAction requires a non-empty action name');
    }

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
      // Clear previously bound codes for this action before applying the new list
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
    }

    const deduped: string[] = [];
    for (const rawCode of keys) {
      if (rawCode && !deduped.includes(rawCode)) {
        deduped.push(rawCode);
      }
    }

    for (const code of deduped) {
      this.evictCodeConflict(code, actionId);
      this.codeToAction.set(code, actionId);
    }

    const primaryCode = deduped[0] ?? '';
    const secondaryCode = deduped[1];
    this.actionMeta.set(actionId, {
      actionId,
      label: trimmedName,
      primaryCode,
      ...(secondaryCode ? { secondaryCode } : {}),
    });
    if (deduped.length > 2) {
      this.actionExtraCodes.set(actionId, deduped.slice(2));
    }

    return actionId;
  }

  public resolveMouseButton(button: number): InputActionId | undefined {
    switch (button) {
      case 0:
        return InputAction.PrimaryFire;
      case 2:
        return InputAction.SecondaryFire;
      case 1:
        return InputAction.Melee;
      default:
        return undefined;
    }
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
        });
      } else if (otherMeta.secondaryCode === code) {
        this.actionMeta.set(previousOwner, {
          actionId: otherMeta.actionId,
          label: otherMeta.label,
          primaryCode: otherMeta.primaryCode,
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
