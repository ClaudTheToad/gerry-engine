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
export class KeybindRegistry {
  private readonly codeToAction = new Map<string, InputActionId>();
  private readonly actionMeta = new Map<InputActionId, ActionKeyBinding>();

  public constructor(initialBindings: readonly ActionKeyBinding[] = DEFAULT_BINDINGS) {
    this.resetToDefaults(initialBindings);
  }

  public resetToDefaults(bindings: readonly ActionKeyBinding[] = DEFAULT_BINDINGS): void {
    this.codeToAction.clear();
    this.actionMeta.clear();
    for (const b of bindings) {
      this.actionMeta.set(b.actionId, { ...b });
      this.codeToAction.set(b.primaryCode, b.actionId);
      if (b.secondaryCode) {
        this.codeToAction.set(b.secondaryCode, b.actionId);
      }
    }
  }

  public resolveCode(code: string): InputActionId | undefined {
    return this.codeToAction.get(code);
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

  public rebindActionPrimary(actionId: InputActionId, newCode: string): void {
    if (!newCode) return;
    // Resolve conflicts if another action currently owns `newCode` (primary or secondary)
    const previousOwner = this.codeToAction.get(newCode);
    if (previousOwner !== undefined && previousOwner !== actionId) {
      const otherMeta = this.actionMeta.get(previousOwner);
      if (otherMeta) {
        if (otherMeta.primaryCode === newCode) {
          // Promote secondaryCode to primary if available; otherwise clear primaryCode cleanly
          const promoted =
            otherMeta.secondaryCode && otherMeta.secondaryCode !== newCode
              ? otherMeta.secondaryCode
              : '';
          this.actionMeta.set(previousOwner, {
            actionId: otherMeta.actionId,
            label: otherMeta.label,
            primaryCode: promoted,
          });
        } else if (otherMeta.secondaryCode === newCode) {
          this.actionMeta.set(previousOwner, {
            actionId: otherMeta.actionId,
            label: otherMeta.label,
            primaryCode: otherMeta.primaryCode,
          });
        }
      }
      this.codeToAction.delete(newCode);
    }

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
