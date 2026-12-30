import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineInspectorController, EngineRuntimeMetrics, EngineStateProbe } from '@gerry-engine/runtime';
import { expect, type Page } from '@playwright/test';

interface OracleWindow {
  __ENGINE__?: {
    requestMetrics(timeoutMs?: number): Promise<EngineRuntimeMetrics>;
  };
  __GERRY_STATE_PROBE__?: EngineStateProbe;
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

export interface OracleViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface HudOverlapCheckOptions {
  readonly tolerancePx?: number;
  readonly checkWithinViewport?: boolean;
  readonly minVisibleMatches?: number;
}

export const DEFAULT_HUD_VIEWPORTS: readonly OracleViewportSize[] = [
  { width: 1280, height: 720 },
  { width: 800, height: 600 },
];

export interface RenderContractOptions {
  readonly minDrawCalls?: number;
  readonly minVisibleInstances?: number;
  readonly maxShaderErrors?: number;
}

export interface CameraBookmark {
  readonly name: string;
  readonly pos: readonly [number, number, number];
  readonly targetOrQuat?:
    | readonly [number, number, number]
    | readonly [number, number, number, number];
}

export interface CapturedBookmarkResult {
  readonly name: string;
  readonly path: string;
}

async function waitTwoAnimationFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => resolve());
        });
      }),
  );
}

/**
 * Verifies zero bounding-box collisions between visible HUD elements across target viewports
 * (defaulting to `1280×720` and `800×600`), restoring the original viewport afterwards.
 */
export async function assertNoHudOverlap(
  page: Page,
  selectors: readonly string[],
  viewports: readonly OracleViewportSize[] = DEFAULT_HUD_VIEWPORTS,
  opts?: HudOverlapCheckOptions,
): Promise<void> {
  const tolerance = opts?.tolerancePx ?? 1;
  const checkWithinViewport = opts?.checkWithinViewport ?? true;
  const minVisibleMatches = opts?.minVisibleMatches ?? 1;
  const origViewport = page.viewportSize();

  try {
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await waitTwoAnimationFrames(page);

      const report = await page.evaluate(
        ({ selList, tol, checkBounds, vw, vh }) => {
          const items: Array<{
            el: Element;
            selector: string;
            left: number;
            top: number;
            right: number;
            bottom: number;
            width: number;
            height: number;
          }> = [];
          const seenEls = new Set<Element>();

          for (const sel of selList) {
            const matched = document.querySelectorAll(sel);
            for (const el of matched) {
              if (seenEls.has(el)) continue;
              const style = window.getComputedStyle(el);
              if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                parseFloat(style.opacity || '1') <= 0
              ) {
                continue;
              }
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              seenEls.add(el);
              items.push({
                el,
                selector: sel,
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                width: rect.width,
                height: rect.height,
              });
            }
          }

          const outOfBounds: string[] = [];
          if (checkBounds) {
            for (const item of items) {
              if (
                item.left < -tol ||
                item.top < -tol ||
                item.right > vw + tol ||
                item.bottom > vh + tol
              ) {
                outOfBounds.push(
                  `${item.selector} (${Math.round(item.left)},${Math.round(item.top)}..${Math.round(item.right)},${Math.round(item.bottom)}) outside ${vw}x${vh}`,
                );
              }
            }
          }

          const overlaps: string[] = [];
          for (let i = 0; i < items.length; i++) {
            const a = items[i]!;
            for (let j = i + 1; j < items.length; j++) {
              const b = items[j]!;
              if (a.el.contains(b.el) || b.el.contains(a.el)) {
                continue;
              }
              const overlapW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const overlapH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (overlapW > tol && overlapH > tol) {
                overlaps.push(
                  `${a.selector} overlaps ${b.selector} by ${Math.round(overlapW)}x${Math.round(overlapH)}px`,
                );
              }
            }
          }

          return {
            visibleCount: items.length,
            outOfBounds,
            overlaps,
          };
        },
        {
          selList: selectors,
          tol: tolerance,
          checkBounds: checkWithinViewport,
          vw: vp.width,
          vh: vp.height,
        },
      );

      expect(
        report.visibleCount,
        `Expected >= ${minVisibleMatches} visible HUD element(s) at ${vp.width}x${vp.height}`,
      ).toBeGreaterThanOrEqual(minVisibleMatches);
      expect(
        report.outOfBounds,
        `HUD out of bounds at ${vp.width}x${vp.height}`,
      ).toEqual([]);
      expect(
        report.overlaps,
        `HUD overlap detected at ${vp.width}x${vp.height}`,
      ).toEqual([]);
    }
  } finally {
    if (origViewport) {
      await page.setViewportSize(origViewport);
      await waitTwoAnimationFrames(page);
    }
  }
}

/**
 * Verifies live rendering diagnostics (`drawCalls > 0`, `shaderErrors === 0`, `visibleInstances > 0`)
 * via `__GERRY_STATE_PROBE__` / `__GERRY_INSPECTOR__`.
 */
export async function assertRenderContract(
  page: Page,
  opts?: RenderContractOptions,
): Promise<EngineRuntimeMetrics> {
  const minDrawCalls = opts?.minDrawCalls ?? 1;
  const minVisibleInstances = opts?.minVisibleInstances ?? 1;
  const maxShaderErrors = opts?.maxShaderErrors ?? 0;

  const metrics = await page.evaluate(async () => {
    const w = window as unknown as OracleWindow;
    if (w.__GERRY_STATE_PROBE__?.refresh) {
      const snap = await w.__GERRY_STATE_PROBE__.refresh();
      return snap.metrics;
    }
    if (w.__GERRY_INSPECTOR__ && !w.__GERRY_INSPECTOR__.isDisposed) {
      return await w.__GERRY_INSPECTOR__.requestMetrics();
    }
    if (w.__ENGINE__) {
      return await w.__ENGINE__.requestMetrics();
    }
    throw new Error(
      'Neither __GERRY_STATE_PROBE__, __GERRY_INSPECTOR__, nor __ENGINE__ is available on window',
    );
  });

  expect(metrics.drawCalls ?? 0).toBeGreaterThanOrEqual(minDrawCalls);
  expect(metrics.shaderErrors ?? 0).toBeLessThanOrEqual(maxShaderErrors);
  expect(metrics.visibleInstances).toBeGreaterThanOrEqual(minVisibleInstances);
  return metrics;
}

/**
 * Opt-in deterministic camera bookmark capture helper.
 * Pauses the sim, suppresses HUD/debug overlays, steps 1 deterministic tick per bookmark pose,
 * captures clean PNGs into `outDir`, and restores previous pause/camera/overlay state.
 */
export async function captureCameraBookmarks(
  page: Page,
  bookmarks: readonly CameraBookmark[],
  outDir: string,
): Promise<CapturedBookmarkResult[]> {
  if (bookmarks.length === 0) return [];
  mkdirSync(outDir, { recursive: true });

  const initialState = await page.evaluate(() => {
    const w = window as unknown as OracleWindow;
    const insp = w.__GERRY_INSPECTOR__;
    if (!insp || insp.isDisposed) {
      throw new Error('captureCameraBookmarks requires active __GERRY_INSPECTOR__ (?inspector=1)');
    }
    const snap = insp.snapshot();
    insp.setPaused(true);
    insp.setOverlaysVisible({ hud: false, debug: false });
    return {
      paused: snap.paused,
      hudEnabled: snap.hudEnabled,
      debugEnabled:
        snap.debug.collisionDebug ||
        (typeof snap.debug.navDebug === 'boolean'
          ? snap.debug.navDebug
          : snap.debug.navDebug.enabled !== false) ||
        snap.debug.debugDraw.enabled,
    };
  });

  const results: CapturedBookmarkResult[] = [];
  try {
    for (const bm of bookmarks) {
      await page.evaluate(
        async ({ pos, targetOrQuat }) => {
          const insp = (window as unknown as OracleWindow).__GERRY_INSPECTOR__!;
          insp.setCameraPose(pos, targetOrQuat);
          await insp.stepTicks(1);
        },
        { pos: bm.pos, targetOrQuat: bm.targetOrQuat },
      );
      await waitTwoAnimationFrames(page);
      const safeName = bm.name.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'bookmark';
      const outPath = join(outDir, `${safeName}.png`);
      await page.screenshot({ path: outPath, type: 'png' });
      results.push({ name: bm.name, path: outPath });
    }
  } finally {
    await page.evaluate(
      ({ paused, hudEnabled, debugEnabled }) => {
        const insp = (window as unknown as OracleWindow).__GERRY_INSPECTOR__;
        if (!insp || insp.isDisposed) return;
        insp.clearCameraPose();
        insp.setOverlaysVisible({ hud: hudEnabled, debug: debugEnabled });
        insp.setPaused(paused);
      },
      initialState,
    );
  }
  return results;
}
