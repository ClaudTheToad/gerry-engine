// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dismissRuntimeErrorBanner,
  showRuntimeErrorBanner,
  type RuntimeErrorBannerHandle,
} from '../src/index';
import { showRuntimeErrorBanner as showRuntimeErrorBannerSubpath } from '../src/error-banner';

const ERROR_BANNER_SRC = readFileSync(
  resolve(import.meta.dirname, '../src/error-banner.ts'),
  'utf8',
);

describe('Strict-CSP Runtime Error Banner (@gerry-engine/ui-layer/error-banner)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    document.adoptedStyleSheets = [];
    dismissRuntimeErrorBanner(document);
  });

  it('enforces strict-CSP invariants (no innerHTML, no backdrop-filter, no <style>, no inline styles, no CSS nesting)', () => {
    expect(showRuntimeErrorBannerSubpath).toBe(showRuntimeErrorBanner);
    expect(ERROR_BANNER_SRC.toLowerCase()).not.toContain('innerhtml');
    expect(ERROR_BANNER_SRC.toLowerCase()).not.toContain('backdrop-filter');
    expect(ERROR_BANNER_SRC.toLowerCase()).not.toContain('<style');
    expect(ERROR_BANNER_SRC).not.toMatch(/createElement\s*\(\s*['"]style['"]/i);
    expect(ERROR_BANNER_SRC).not.toMatch(/\.style\s*[.=]/);

    const handle = showRuntimeErrorBanner({
      title: 'WebGPU Fault',
      code: 'GE_GPU_DEVICE_LOST',
      message: 'Device lost during render pass',
      detail: 'reason=unknown\nbackend=webgpu',
    });

    expect(handle.element).not.toBeNull();
    expect(document.querySelectorAll('style').length).toBe(0);
    expect(document.querySelectorAll('[style]').length).toBe(0);
    expect(document.adoptedStyleSheets.length).toBe(1);

    const cssText = Array.from(document.adoptedStyleSheets[0]!.cssRules)
      .map((r) => r.cssText)
      .join('\n');
    expect(cssText).toContain('.ge-runtime-error-banner');
    expect(cssText).not.toContain('&');
    expect(cssText.toLowerCase()).not.toContain('backdrop-filter');
  });

  it('formats code, title, detail, stacks repeated errors, and wires Reload/Recover/Export/Dismiss callbacks cleanly', () => {
    const onReload = vi.fn();
    const onRecover = vi.fn();
    const onExportBugReport = vi.fn();
    const onDismiss = vi.fn();

    const handle: RuntimeErrorBannerHandle = showRuntimeErrorBanner({
      title: 'Gerry Engine bench notice',
      code: 'GE_TEST_ERR',
      message: 'Initial failure <script>alert(1)</script>',
      detail: 'stack line 1',
      onReload,
      onRecover,
      onExportBugReport,
      onDismiss,
    });

    const banner = document.getElementById('ge-runtime-error-banner')!;
    expect(banner).not.toBeNull();
    expect(banner.getAttribute('role')).toBe('alert');
    expect(document.getElementById('ge-runtime-error-text')!.textContent).toBe(
      '[GE_TEST_ERR] Gerry Engine bench notice: Initial failure <script>alert(1)</script>',
    );
    // Untrusted markup is rendered purely as text, never parsed HTML
    expect(banner.querySelector('script')).toBeNull();
    expect(banner.querySelector('.ge-runtime-error-detail-pre')!.textContent).toBe('stack line 1');

    // Second error increments stacked counter
    const handle2 = showRuntimeErrorBanner({
      title: 'Gerry Engine bench notice',
      message: 'Secondary failure',
    });
    expect(handle2.count).toBe(2);
    expect(document.getElementById('ge-runtime-error-text')!.textContent).toBe(
      '[GE_TEST_ERR] Gerry Engine bench notice: Initial failure <script>alert(1)</script> (+1 more)',
    );

    banner.querySelector<HTMLButtonElement>('[data-action="reload-engine"]')!.click();
    banner.querySelector<HTMLButtonElement>('[data-action="recover-engine"]')!.click();
    banner.querySelector<HTMLButtonElement>('[data-action="export-bug-report"]')!.click();
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onRecover).toHaveBeenCalledTimes(1);
    expect(onExportBugReport).toHaveBeenCalledTimes(1);

    // Update clears detail and updates message in-place
    handle.update({ message: 'Recovered failure', detail: '' });
    expect(document.getElementById('ge-runtime-error-text')!.textContent).toContain(
      'Recovered failure (+1 more)',
    );
    expect(banner.querySelector('.ge-runtime-error-details')).toBeNull();

    // Dismiss removes banner and resets counter
    banner.querySelector<HTMLButtonElement>('[data-action="dismiss-error"]')!.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(document.getElementById('ge-runtime-error-banner')).toBeNull();

    const handle3 = showRuntimeErrorBanner({
      title: 'Fresh Notice',
      message: 'Clean slate',
    });
    expect(handle3.count).toBe(1);
    expect(document.getElementById('ge-runtime-error-text')!.textContent).toBe(
      'Fresh Notice: Clean slate',
    );
    // Optional buttons omitted when callbacks not supplied
    expect(document.querySelector('[data-action="recover-engine"]')).toBeNull();
    expect(document.querySelector('[data-action="export-bug-report"]')).toBeNull();
  });
});
