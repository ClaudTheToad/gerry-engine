/**
 * Strict Tier-1 Compositor-Isolated UI Stylesheet (120 Hz Safe) — Gerry Engine Brand System.
 *
 * Brand Palette:
 * - Obsidian / Slate surfaces: `#090d16`, `#111827`, `#1e293b`
 * - Electric Cyan primary accents: `#06b6d4`, `#22d3ee`
 * - Forge Amber secondary accents: `#f59e0b`, `#fb923c`
 * - Frost White / Muted Slate ink: `#f8fafc`, `#94a3b8`
 *
 * Architectural Invariants (Gate 0.5):
 * 1. `contain: strict` + `pointer-events: none` on `#ui-layer` root so active gameplay events
 *    pass directly to `<canvas>` with zero hit-test or layout coupling.
 * 2. When unpaused, `.e3-pause-scrim[data-open="false"]` applies `display: none` so ZERO DOM
 *    compositor layers sit above the WebGPU swapchain (preserving OS Direct Composition / MPO overlays).
 * 3. HARD BAN on `backdrop-filter` / `-webkit-backdrop-filter` (avoids 2.5–6.0 ms/frame 4K swapchain
 *    readback/blur passes on live 120 Hz WebGPU surfaces).
 * 4. Animations mutate ONLY compositor-thread properties (`transform`, `opacity`).
 */
export const TIER1_COMPOSITOR_CSS = `
.e3-ui-root {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  contain: strict;
  z-index: 10;
  overflow: hidden;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: #f8fafc;
  user-select: none;
}

.e3-pause-scrim {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  padding: max(12px, env(safe-area-inset-top, 0px)) max(12px, env(safe-area-inset-right, 0px)) max(12px, env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px));
  background-color: rgba(9, 13, 22, 0.86);
  pointer-events: auto;
  contain: layout style paint;
  opacity: 1;
  transition: opacity 140ms cubic-bezier(0.2, 0.8, 0.2, 1), display 140ms allow-discrete;
}

@starting-style {
  .e3-pause-scrim[data-open="true"] {
    opacity: 0;
  }
}

.e3-pause-scrim[data-open="false"] {
  display: none;
  opacity: 0;
  pointer-events: none;
  transition: none;
}

.e3-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.e3-modal-card {
  width: min(760px, 100%);
  max-height: min(90vh, 90dvh);
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  box-sizing: border-box;
  background-color: #111827;
  background-image: linear-gradient(90deg, #06b6d4 0%, #22d3ee 58%, #f59e0b 100%);
  background-repeat: no-repeat;
  background-size: 100% 3px;
  border: 1px solid #1e293b;
  border-radius: 10px;
  padding: 18px 20px 16px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
  contain: layout style paint;
  transform: translate3d(0, 0, 0);
  transition: transform 140ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 140ms linear;
}

.e3-header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid #1e293b;
}

.e3-title {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: #f8fafc;
}

.e3-brand-name {
  color: #22d3ee;
}

.e3-brand-sep {
  color: #f59e0b;
  font-weight: 600;
}

.e3-brand-sub {
  color: #f8fafc;
  font-weight: 600;
}

.e3-badge-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.e3-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 4px;
  background-color: #0e2436;
  border: 1px solid #0e7490;
  color: #67e8f9;
}

.e3-badge--amber {
  background-color: #2c1d09;
  border-color: #d97706;
  color: #fde68a;
}

.e3-section-title {
  margin: 10px 0 6px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: #94a3b8;
}

.e3-audio-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 4px 16px;
}

.e3-mouse-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid #1e293b;
}

.e3-mouse-row .e3-slider-row {
  flex: 1 1 280px;
  margin-bottom: 0;
}

.e3-checkbox-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #f8fafc;
  cursor: pointer;
  touch-action: manipulation;
}

.e3-checkbox-row input[type="checkbox"],
.e3-slider-row input[type="range"] {
  accent-color: #22d3ee;
}

.e3-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 5px 18px;
  align-items: center;
}

.e3-keybind-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: #e2e8f0;
}

.e3-btn {
  appearance: none;
  background-color: #1e293b;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  touch-action: manipulation;
  transition: opacity 100ms linear, transform 100ms linear;
}

.e3-btn--primary {
  background-color: #22d3ee;
  color: #090d16;
  border-color: #06b6d4;
  font-weight: 700;
}

.e3-btn:hover {
  opacity: 0.92;
}

.e3-btn:disabled {
  background-color: #151e2e;
  border-color: #283548;
  color: #94a3b8;
  cursor: not-allowed;
  opacity: 1;
}

.e3-btn:focus-visible,
.e3-slider-row input[type="range"]:focus-visible,
.e3-checkbox-row input[type="checkbox"]:focus-visible {
  outline: 2px solid #22d3ee;
  outline-offset: 2px;
}

.e3-btn--primary:focus-visible {
  outline-color: #f59e0b;
}

.e3-btn[data-listening="true"] {
  background-color: #3a2308;
  border-color: #f59e0b;
  color: #fde68a;
}

.e3-slider-row {
  display: grid;
  grid-template-columns: 124px 1fr 42px;
  gap: 8px;
  align-items: center;
  margin-bottom: 2px;
  font-size: 12px;
  color: #e2e8f0;
}

@media (max-width: 619px) {
  .e3-modal-card {
    padding: 16px 14px 14px;
  }

  .e3-header-row {
    flex-wrap: wrap;
  }

  .e3-slider-row {
    grid-template-columns: minmax(96px, 118px) 1fr 40px;
  }
}

@media (min-width: 620px) {
  .e3-audio-grid,
  .e3-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (pointer: coarse) {
  .e3-btn {
    min-height: 40px;
    padding: 8px 14px;
  }

  .e3-checkbox-row {
    min-height: 40px;
    padding: 4px 0;
  }

  .e3-slider-row {
    min-height: 36px;
  }

  .e3-slider-row input[type="range"] {
    min-height: 32px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .e3-pause-scrim,
  .e3-modal-card,
  .e3-btn {
    transition: none;
  }
}
`;
