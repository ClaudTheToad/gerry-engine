// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLoadingCurtain,
  type LoadingCurtain,
  type LoadingCurtainOptions,
} from '../src/index';
import { createLoadingCurtain as createLoadingCurtainSubpath } from '../src/loading-curtain';

const LOADING_CURTAIN_SRC = readFileSync(
  resolve(import.meta.dirname, '../src/loading-curtain.ts'),
  'utf8',
);

describe('Tier-1 Strict-CSP Engine Loading Curtain (@gerry-engine/ui-layer)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    document.adoptedStyleSheets = [];
  });

  it('enforces strict-CSP invariants (adoptedStyleSheets only, zero <style>, zero [style], zero backdrop-filter, zero innerHTML)', () => {
    expect(createLoadingCurtainSubpath).toBe(createLoadingCurtain);
    expect(LOADING_CURTAIN_SRC.toLowerCase()).not.toContain('backdrop-filter');
    expect(LOADING_CURTAIN_SRC.toLowerCase()).not.toContain('innerhtml');
    expect(LOADING_CURTAIN_SRC.toLowerCase()).not.toContain('<style');
    expect(LOADING_CURTAIN_SRC).not.toMatch(/createElement\s*\(\s*['"]style['"]/i);
    expect(LOADING_CURTAIN_SRC).not.toMatch(/\.style\s*[.=]/);

    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const opts: LoadingCurtainOptions = {
      mountNode,
      title: 'Gerry Engine Test',
      label: 'Booting...',
    };
    const curtainA: LoadingCurtain = createLoadingCurtain(opts);
    const curtainB: LoadingCurtain = createLoadingCurtain({ mountNode });

    expect(document.querySelectorAll('style').length).toBe(0);
    expect(document.querySelectorAll('[style]').length).toBe(0);
    expect(document.adoptedStyleSheets.length).toBe(1);

    const cssText = Array.from(document.adoptedStyleSheets[0]!.cssRules)
      .map((r) => r.cssText)
      .join('\n');
    expect(cssText).toContain('contain: strict');
    expect(cssText).toContain('position: fixed');
    expect(cssText).toContain('display: none !important');
    expect(cssText.toLowerCase()).not.toContain('backdrop-filter');
    // Safari <17.2 compatibility: flattened rules, zero native CSS nesting (`&`)
    expect(LOADING_CURTAIN_SRC).not.toContain('&');
    expect(cssText).not.toContain('&');

    curtainA.dispose();
    curtainB.dispose();
  });

  it('creates clean DOM structure with [data-ge-curtain], <progress max="10000" value="0">, and computed CSS rules', () => {
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const curtain = createLoadingCurtain({ mountNode, title: 'Foundry Breach' });
    const root = mountNode.querySelector<HTMLElement>('[data-ge-curtain]')!;
    expect(root).not.toBeNull();
    expect(curtain.element).toBe(root);
    expect(root.getAttribute('data-phase')).toBe('idle');
    expect(root.getAttribute('data-ready')).toBe('false');
    expect(root.getAttribute('role')).toBe('status');
    expect(root.getAttribute('aria-live')).toBe('polite');
    expect(root.textContent).toContain('Foundry Breach');

    const progress = root.querySelector<HTMLProgressElement>('progress')!;
    expect(progress).not.toBeNull();
    expect(progress.getAttribute('max')).toBe('10000');
    expect(progress.getAttribute('value')).toBe('0');
    expect(progress.max).toBe(10_000);
    expect(progress.value).toBe(0);

    const cs = window.getComputedStyle(root);
    expect(cs.position).toBe('fixed');
    expect(cs.contain).toBe('strict');
    expect(cs.display).not.toBe('none');

    curtain.dispose();
  });

  it('dirty-checks setProgress writes and clamps basis points to 0..10000', () => {
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const curtain = createLoadingCurtain({ mountNode });
    const root = mountNode.querySelector<HTMLElement>('[data-ge-curtain]')!;
    const progress = root.querySelector<HTMLProgressElement>('progress')!;
    const status = root.querySelector<HTMLElement>('p')!;

    const setAttrSpy = vi.spyOn(root, 'setAttribute');
    const progDesc = Object.getOwnPropertyDescriptor(HTMLProgressElement.prototype, 'value')!;
    let valueWrites = 0;
    Object.defineProperty(progress, 'value', {
      configurable: true,
      get: () => progDesc.get!.call(progress),
      set: (v: number) => {
        valueWrites += 1;
        progDesc.set!.call(progress, v);
      },
    });
    const textDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!;
    let textWrites = 0;
    Object.defineProperty(status, 'textContent', {
      configurable: true,
      get: () => textDesc.get!.call(status),
      set: (v: string) => {
        textWrites += 1;
        textDesc.set!.call(status, v);
      },
    });

    // Initial state ('idle', 0, '') must perform zero writes
    curtain.setProgress('idle', 0);
    expect(setAttrSpy).not.toHaveBeenCalled();
    expect(valueWrites).toBe(0);
    expect(textWrites).toBe(0);

    // First distinct update writes once per field
    curtain.setProgress('wasm', 2500, 'Compiling Wasm');
    expect(root.getAttribute('data-phase')).toBe('wasm');
    expect(progress.value).toBe(2500);
    expect(status.textContent).toBe('Compiling Wasm');
    expect(setAttrSpy).toHaveBeenCalledTimes(1);
    expect(valueWrites).toBe(1);
    expect(textWrites).toBe(1);

    // Identical repeat skips all DOM writes
    curtain.setProgress('wasm', 2500, 'Compiling Wasm');
    expect(setAttrSpy).toHaveBeenCalledTimes(1);
    expect(valueWrites).toBe(1);
    expect(textWrites).toBe(1);

    // Changing only progressBps skips attribute & text writes
    curtain.setProgress('wasm', 5000, 'Compiling Wasm');
    expect(setAttrSpy).toHaveBeenCalledTimes(1);
    expect(valueWrites).toBe(2);
    expect(textWrites).toBe(1);

    // Clamping bounds: > 10000 -> 10000, < 0 -> 0, NaN -> 0
    curtain.setProgress('wasm', 25_000, 'Compiling Wasm');
    expect(progress.value).toBe(10_000);
    curtain.setProgress('wasm', 99_999, 'Compiling Wasm');
    expect(valueWrites).toBe(3);

    curtain.setProgress('wasm', -200, 'Compiling Wasm');
    expect(progress.value).toBe(0);
    curtain.setProgress('wasm', Number.NaN, 'Compiling Wasm');
    expect(progress.value).toBe(0);
    expect(valueWrites).toBe(4);

    curtain.dispose();
  });

  it('toggles ready/hidden state with markReady(), hide(), show(), and cleans up on dispose()', () => {
    const mountNode = document.createElement('div');
    document.body.appendChild(mountNode);

    const curtain = createLoadingCurtain({ mountNode });
    const root = mountNode.querySelector<HTMLElement>('[data-ge-curtain]')!;
    const progress = root.querySelector<HTMLProgressElement>('progress')!;
    const status = root.querySelector<HTMLElement>('p')!;
    const setAttrSpy = vi.spyOn(root, 'setAttribute');

    curtain.setProgress('assets', 7500, 'Streaming .gscnb');
    setAttrSpy.mockClear();

    curtain.markReady();
    expect(root.getAttribute('data-ready')).toBe('true');
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(window.getComputedStyle(root).display).toBe('none');

    // Redundant markReady / hide skips DOM writes
    const callsAfterReady = setAttrSpy.mock.calls.length;
    curtain.markReady();
    curtain.hide();
    expect(setAttrSpy).toHaveBeenCalledTimes(callsAfterReady);

    // show() with no arguments re-displays preserving existing state
    curtain.show();
    expect(root.getAttribute('data-ready')).toBe('false');
    expect(root.getAttribute('aria-hidden')).toBe('false');
    expect(window.getComputedStyle(root).display).not.toBe('none');
    expect(root.getAttribute('data-phase')).toBe('assets');
    expect(progress.value).toBe(7500);
    expect(status.textContent).toBe('Streaming .gscnb');

    curtain.hide();
    expect(root.getAttribute('data-ready')).toBe('true');
    expect(window.getComputedStyle(root).display).toBe('none');

    curtain.show('reload', 1200, 'Reloading scene');
    expect(root.getAttribute('data-ready')).toBe('false');
    expect(root.getAttribute('data-phase')).toBe('reload');
    expect(progress.value).toBe(1200);
    expect(status.textContent).toBe('Reloading scene');

    curtain.dispose();
    expect(mountNode.querySelector('[data-ge-curtain]')).toBeNull();
    expect(curtain.element).toBeNull();

    // Post-dispose calls are safe no-ops
    expect(() => {
      curtain.setProgress('after', 5000, 'nope');
      curtain.show('after', 100);
      curtain.markReady();
      curtain.hide();
      curtain.dispose();
    }).not.toThrow();
    expect(mountNode.querySelector('[data-ge-curtain]')).toBeNull();
  });
});
