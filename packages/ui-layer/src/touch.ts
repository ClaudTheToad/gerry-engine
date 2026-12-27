import type { TouchInputController, TouchTriggerName } from '@gerry-engine/platform-input';
import { SLICE_STRINGS } from './slice-strings';
import { acquireSharedStyles, releaseSharedStyles } from './style-manager';

export interface TouchControlsOptions {
  readonly mountNode: HTMLElement;
  readonly controller: TouchInputController;
  readonly initialVisible?: boolean;
  readonly cspNonce?: string;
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
 * - Left virtual stick pad -> `controller.startStick/moveStick/endStick`
 * - Right-half drag-look zone -> `controller.startLook/moveLook/endLook`
 * - Action triggers -> `PrimaryFire`, `Ability1`, `Ability2`, `Interact`, `PauseMenu`
 */
export class TouchControls {
  private readonly doc: Document;
  private readonly controller: TouchInputController;
  private readonly container: HTMLDivElement;
  private readonly stickPad: HTMLDivElement;
  private readonly stickThumb: HTMLDivElement;
  private readonly lookZone: HTMLDivElement;
  private readonly buttons = new Map<TouchTriggerName, HTMLButtonElement>();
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
      this.controller.startLook(e.pointerId, e.clientX, e.clientY);
    };
    const onLookMove = (e: PointerEvent): void => {
      e.preventDefault();
      this.controller.moveLook(e.pointerId, e.clientX, e.clientY, e.timeStamp);
    };
    const onLookUp = (e: PointerEvent): void => {
      this.controller.endLook(e.pointerId);
    };
    this.lookZone.addEventListener('pointerdown', onLookDown);
    this.lookZone.addEventListener('pointermove', onLookMove);
    this.lookZone.addEventListener('pointerup', onLookUp);
    this.lookZone.addEventListener('pointercancel', onLookUp);
    this.cleanupHandlers.push(() => {
      this.lookZone.removeEventListener('pointerdown', onLookDown);
      this.lookZone.removeEventListener('pointermove', onLookMove);
      this.lookZone.removeEventListener('pointerup', onLookUp);
      this.lookZone.removeEventListener('pointercancel', onLookUp);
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
      this.controller.endStick(e.pointerId);
      this.syncThumbVisual();
    };
    this.stickPad.addEventListener('pointerdown', onStickDown);
    this.stickPad.addEventListener('pointermove', onStickMove);
    this.stickPad.addEventListener('pointerup', onStickEnd);
    this.stickPad.addEventListener('pointercancel', onStickEnd);
    this.cleanupHandlers.push(() => {
      this.stickPad.removeEventListener('pointerdown', onStickDown);
      this.stickPad.removeEventListener('pointermove', onStickMove);
      this.stickPad.removeEventListener('pointerup', onStickEnd);
      this.stickPad.removeEventListener('pointercancel', onStickEnd);
    });

    // Action buttons grid
    const actionsCluster = this.doc.createElement('div');
    actionsCluster.className = 'ge-touch-actions';

    const makeTriggerBtn = (
      trigger: TouchTriggerName,
      label: string,
      extraClass = '',
    ): HTMLButtonElement => {
      const btn = this.doc.createElement('button');
      btn.type = 'button';
      btn.className = extraClass ? `ge-touch-btn ${extraClass}` : 'ge-touch-btn';
      btn.setAttribute('data-touch-trigger', trigger);
      btn.setAttribute('aria-label', label);
      btn.textContent = label;

      const onDown = (e: PointerEvent): void => {
        e.preventDefault();
        this.controller.pressTrigger(trigger, e.pointerId, e.timeStamp);
      };
      const onUp = (e: PointerEvent): void => {
        e.preventDefault();
        this.controller.releaseTrigger(trigger, e.pointerId, e.timeStamp);
      };
      btn.addEventListener('pointerdown', onDown);
      btn.addEventListener('pointerup', onUp);
      btn.addEventListener('pointercancel', onUp);
      this.cleanupHandlers.push(() => {
        btn.removeEventListener('pointerdown', onDown);
        btn.removeEventListener('pointerup', onUp);
        btn.removeEventListener('pointercancel', onUp);
      });
      this.buttons.set(trigger, btn);
      return btn;
    };

    const fireBtn = makeTriggerBtn('PrimaryFire', SLICE_STRINGS.touch.fire, 'ge-touch-btn--fire');
    const pulseBtn = makeTriggerBtn('Ability1', SLICE_STRINGS.touch.pulse);
    const dashBtn = makeTriggerBtn('Ability2', SLICE_STRINGS.touch.dash);
    const interactBtn = makeTriggerBtn('Interact', SLICE_STRINGS.touch.interact);
    const pauseBtn = makeTriggerBtn('PauseMenu', SLICE_STRINGS.touch.pause, 'ge-touch-btn--pause');

    actionsCluster.append(pulseBtn, fireBtn, dashBtn, interactBtn);
    this.container.append(this.lookZone, this.stickPad, actionsCluster, pauseBtn);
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

  public getTriggerButton(trigger: TouchTriggerName): HTMLButtonElement | undefined {
    return this.buttons.get(trigger);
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
