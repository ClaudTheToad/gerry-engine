import { InputAction, type InputActionId } from '@gerry-engine/abi';
import {
  TOUCH_TRIGGER_ACTIONS,
  type TouchInputController,
  type TouchTriggerName,
} from '@gerry-engine/platform-input';
import { SLICE_STRINGS } from './slice-strings';
import { acquireSharedStyles, releaseSharedStyles } from './style-manager';

export interface TouchControlButtonConfig {
  readonly trigger: TouchTriggerName | InputActionId;
  readonly label: string;
  readonly primary?: boolean;
}

export interface TouchControlsOptions {
  readonly mountNode: HTMLElement;
  readonly controller: TouchInputController;
  readonly initialVisible?: boolean;
  readonly cspNonce?: string;
  readonly buttons?: ReadonlyArray<TouchControlButtonConfig>;
  readonly showPauseButton?: boolean;
  readonly pauseLabel?: string;
}

const DEFAULT_ACTION_BUTTONS: readonly TouchControlButtonConfig[] = [
  { trigger: 'Ability1', label: SLICE_STRINGS.touch.pulse },
  { trigger: 'PrimaryFire', label: SLICE_STRINGS.touch.fire, primary: true },
  { trigger: 'Ability2', label: SLICE_STRINGS.touch.dash },
  { trigger: 'Interact', label: SLICE_STRINGS.touch.interact },
];

function resolveActionId(trigger: TouchTriggerName | InputActionId): InputActionId {
  return typeof trigger === 'number' ? trigger : TOUCH_TRIGGER_ACTIONS[trigger];
}

function trySetPointerCapture(el: HTMLElement, pointerId: number): void {
  try {
    el.setPointerCapture?.(pointerId);
  } catch {
    // Guard against synthetic jsdom / Playwright events lacking an active native pointer
  }
}

function tryReleasePointerCapture(el: HTMLElement, pointerId: number): void {
  try {
    el.releasePointerCapture?.(pointerId);
  } catch {
    // Guard against InvalidPointerId / synthetic event errors
  }
}

function quantizeStickAxis(val: number): string {
  if (val <= -0.65) return '-3';
  if (val <= -0.25) return '-2';
  if (val >= 0.65) return '3';
  if (val >= 0.25) return '2';
  return '0';
}

/**
 * Virtual mobile touch overlay (`>= 48px` targets, zero inline styles, `contain: strict`):
 * - Left virtual stick pad -> `controller.startStick/moveStick/endStick` (with `setPointerCapture`)
 * - Right-half drag-look zone -> `controller.startLook/moveLook/endLook` (with `setPointerCapture`)
 * - Configurable action triggers -> custom `InputActionId`s or default `PrimaryFire`/`Ability1`/`Ability2`/`Interact`/`PauseMenu`
 */
export class TouchControls {
  private readonly doc: Document;
  private readonly controller: TouchInputController;
  private readonly container: HTMLDivElement;
  private readonly stickPad: HTMLDivElement;
  private readonly stickThumb: HTMLDivElement;
  private readonly lookZone: HTMLDivElement;
  private readonly buttons = new Map<TouchTriggerName | InputActionId, HTMLButtonElement>();
  private readonly buttonsByActionId = new Map<InputActionId, HTMLButtonElement>();
  private readonly cleanupHandlers: Array<() => void> = [];

  private visible: boolean;
  private disposed = false;

  public constructor(options: TouchControlsOptions) {
    this.doc = options.mountNode.ownerDocument;
    this.controller = options.controller;
    this.visible = options.initialVisible ?? false;
    acquireSharedStyles(this.doc, options.cspNonce);
    options.mountNode.classList.add('ge-ui-root');

    this.container = this.doc.createElement('div');
    this.container.className = 'ge-touch-controls';
    this.container.setAttribute('data-visible', this.visible ? 'true' : 'false');

    // Right-half drag-look zone
    this.lookZone = this.doc.createElement('div');
    this.lookZone.className = 'ge-touch-look-zone';
    this.lookZone.setAttribute('aria-label', SLICE_STRINGS.touch.lookLabel);
    this.lookZone.setAttribute('data-touch-zone', 'look');

    const onLookDown = (e: PointerEvent): void => {
      e.preventDefault();
      trySetPointerCapture(this.lookZone, e.pointerId);
      this.controller.startLook(e.pointerId, e.clientX, e.clientY);
    };
    const onLookMove = (e: PointerEvent): void => {
      e.preventDefault();
      this.controller.moveLook(e.pointerId, e.clientX, e.clientY, e.timeStamp);
    };
    const onLookUp = (e: PointerEvent): void => {
      tryReleasePointerCapture(this.lookZone, e.pointerId);
      this.controller.endLook(e.pointerId);
    };
    const onLookLostCapture = (e: PointerEvent): void => {
      this.controller.endLook(e.pointerId);
    };
    this.lookZone.addEventListener('pointerdown', onLookDown);
    this.lookZone.addEventListener('pointermove', onLookMove);
    this.lookZone.addEventListener('pointerup', onLookUp);
    this.lookZone.addEventListener('pointercancel', onLookUp);
    this.lookZone.addEventListener('lostpointercapture', onLookLostCapture);
    this.cleanupHandlers.push(() => {
      this.lookZone.removeEventListener('pointerdown', onLookDown);
      this.lookZone.removeEventListener('pointermove', onLookMove);
      this.lookZone.removeEventListener('pointerup', onLookUp);
      this.lookZone.removeEventListener('pointercancel', onLookUp);
      this.lookZone.removeEventListener('lostpointercapture', onLookLostCapture);
    });

    // Left virtual stick pad
    this.stickPad = this.doc.createElement('div');
    this.stickPad.className = 'ge-touch-stick-pad';
    this.stickPad.setAttribute('role', 'application');
    this.stickPad.setAttribute('aria-label', SLICE_STRINGS.touch.stickLabel);
    this.stickPad.setAttribute('data-touch-zone', 'stick');

    this.stickThumb = this.doc.createElement('div');
    this.stickThumb.className = 'ge-touch-stick-thumb';
    this.stickThumb.setAttribute('data-sx', '0');
    this.stickThumb.setAttribute('data-sy', '0');
    this.stickPad.appendChild(this.stickThumb);

    const onStickDown = (e: PointerEvent): void => {
      e.preventDefault();
      trySetPointerCapture(this.stickPad, e.pointerId);
      const rect = this.stickPad.getBoundingClientRect();
      const cx = rect.width > 0 ? rect.left + rect.width * 0.5 : e.clientX;
      const cy = rect.height > 0 ? rect.top + rect.height * 0.5 : e.clientY;
      this.controller.startStick(e.pointerId, e.clientX, e.clientY, cx, cy);
      this.syncThumbVisual();
    };
    const onStickMove = (e: PointerEvent): void => {
      e.preventDefault();
      this.controller.moveStick(e.pointerId, e.clientX, e.clientY);
      this.syncThumbVisual();
    };
    const onStickEnd = (e: PointerEvent): void => {
      tryReleasePointerCapture(this.stickPad, e.pointerId);
      this.controller.endStick(e.pointerId);
      this.syncThumbVisual();
    };
    const onStickLostCapture = (e: PointerEvent): void => {
      this.controller.endStick(e.pointerId);
      this.syncThumbVisual();
    };
    this.stickPad.addEventListener('pointerdown', onStickDown);
    this.stickPad.addEventListener('pointermove', onStickMove);
    this.stickPad.addEventListener('pointerup', onStickEnd);
    this.stickPad.addEventListener('pointercancel', onStickEnd);
    this.stickPad.addEventListener('lostpointercapture', onStickLostCapture);
    this.cleanupHandlers.push(() => {
      this.stickPad.removeEventListener('pointerdown', onStickDown);
      this.stickPad.removeEventListener('pointermove', onStickMove);
      this.stickPad.removeEventListener('pointerup', onStickEnd);
      this.stickPad.removeEventListener('pointercancel', onStickEnd);
      this.stickPad.removeEventListener('lostpointercapture', onStickLostCapture);
    });

    const removeStickVisualListener = this.controller.addStickVisualListener((_nx, _ny, active) => {
      if (!active) {
        this.stickThumb.setAttribute('data-sx', '0');
        this.stickThumb.setAttribute('data-sy', '0');
      }
    });
    this.cleanupHandlers.push(removeStickVisualListener);

    // Action buttons grid
    const actionsCluster = this.doc.createElement('div');
    actionsCluster.className = 'ge-touch-actions';

    const makeTriggerBtn = (
      trigger: TouchTriggerName | InputActionId,
      label: string,
      extraClass = '',
    ): HTMLButtonElement => {
      const btn = this.doc.createElement('button');
      btn.type = 'button';
      btn.className = extraClass ? `ge-touch-btn ${extraClass}` : 'ge-touch-btn';
      btn.setAttribute('data-touch-trigger', String(trigger));
      btn.setAttribute('aria-label', label);
      btn.textContent = label;

      const onDown = (e: PointerEvent): void => {
        e.preventDefault();
        trySetPointerCapture(btn, e.pointerId);
        this.controller.pressTrigger(trigger, e.pointerId, e.timeStamp);
      };
      const onUp = (e: PointerEvent): void => {
        e.preventDefault();
        tryReleasePointerCapture(btn, e.pointerId);
        this.controller.releaseTrigger(trigger, e.pointerId, e.timeStamp);
      };
      const onLostCapture = (e: PointerEvent): void => {
        this.controller.releaseTrigger(trigger, e.pointerId, e.timeStamp);
      };
      btn.addEventListener('pointerdown', onDown);
      btn.addEventListener('pointerup', onUp);
      btn.addEventListener('pointercancel', onUp);
      btn.addEventListener('lostpointercapture', onLostCapture);
      this.cleanupHandlers.push(() => {
        btn.removeEventListener('pointerdown', onDown);
        btn.removeEventListener('pointerup', onUp);
        btn.removeEventListener('pointercancel', onUp);
        btn.removeEventListener('lostpointercapture', onLostCapture);
      });
      this.buttons.set(trigger, btn);
      this.buttonsByActionId.set(resolveActionId(trigger), btn);
      return btn;
    };

    const buttonConfigs = options.buttons ?? DEFAULT_ACTION_BUTTONS;
    let customPauseBtn: HTMLButtonElement | null = null;
    for (const cfg of buttonConfigs) {
      const actionId = resolveActionId(cfg.trigger);
      if (actionId === InputAction.PauseMenu) {
        customPauseBtn = makeTriggerBtn(cfg.trigger, cfg.label, 'ge-touch-btn--pause');
        continue;
      }
      const btn = makeTriggerBtn(
        cfg.trigger,
        cfg.label,
        cfg.primary ? 'ge-touch-btn--fire' : '',
      );
      actionsCluster.appendChild(btn);
    }

    this.container.append(this.lookZone, this.stickPad, actionsCluster);
    if (customPauseBtn) {
      this.container.appendChild(customPauseBtn);
    } else if (options.showPauseButton !== false) {
      const pauseBtn = makeTriggerBtn(
        'PauseMenu',
        options.pauseLabel ?? SLICE_STRINGS.touch.pause,
        'ge-touch-btn--pause',
      );
      this.container.appendChild(pauseBtn);
    }
    options.mountNode.appendChild(this.container);
  }

  private syncThumbVisual(): void {
    const [lx, ly] = this.controller.stickAxes;
    this.stickThumb.setAttribute('data-sx', quantizeStickAxis(lx));
    this.stickThumb.setAttribute('data-sy', quantizeStickAxis(ly));
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.container.setAttribute('data-visible', visible ? 'true' : 'false');
    if (!visible) {
      this.controller.releaseAll();
      this.syncThumbVisual();
    }
  }

  public getTriggerButton(
    trigger: TouchTriggerName | InputActionId,
  ): HTMLButtonElement | undefined {
    return this.buttons.get(trigger) ?? this.buttonsByActionId.get(resolveActionId(trigger));
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const fn of this.cleanupHandlers) fn();
    this.cleanupHandlers.length = 0;
    this.controller.releaseAll();
    this.container.remove();
    releaseSharedStyles(this.doc);
  }
}
