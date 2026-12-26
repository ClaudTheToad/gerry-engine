/**
 * Strict Tier-1 Compositor-Isolated UI Stylesheet (120 Hz Safe).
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
  color: #eef2f9;
  user-select: none;
}

.e3-pause-scrim {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: rgba(7, 10, 17, 0.84);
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
  width: min(760px, 94vw);
  max-height: 90vh;
  overflow-y: auto;
  background-color: #101624;
  border: 1px solid #26334d;
  border-radius: 10px;
  padding: 16px 20px;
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
  border-bottom: 1px solid #1e2940;
}

.e3-title {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  letter-spacing: 0.02em;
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
  background-color: #182238;
  border: 1px solid #2e4066;
  color: #9ec1ff;
}

.e3-section-title {
  margin: 10px 0 6px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: #8b9bb8;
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
  border-top: 1px solid #1a2438;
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
  cursor: pointer;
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
}

.e3-btn {
  appearance: none;
  background-color: #1a2640;
  color: #eef2f9;
  border: 1px solid #354b78;
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 100ms linear, transform 100ms linear;
}

.e3-btn:hover {
  opacity: 0.92;
}

.e3-btn:focus-visible,
.e3-slider-row input[type="range"]:focus-visible,
.e3-checkbox-row input[type="checkbox"]:focus-visible {
  outline: 2px solid #5ef8d4;
  outline-offset: 2px;
}

.e3-btn[data-listening="true"] {
  background-color: #3d2a10;
  border-color: #f0a030;
  color: #ffd48a;
}

.e3-slider-row {
  display: grid;
  grid-template-columns: 124px 1fr 42px;
  gap: 8px;
  align-items: center;
  margin-bottom: 2px;
  font-size: 12px;
}

@media (min-width: 620px) {
  .e3-audio-grid,
  .e3-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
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
