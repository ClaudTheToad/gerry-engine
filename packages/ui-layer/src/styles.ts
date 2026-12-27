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
 * 2. When unpaused, `.ge-pause-scrim[data-open="false"]` applies `display: none` so ZERO DOM
 *    compositor layers sit above the WebGPU swapchain (preserving OS Direct Composition / MPO overlays).
 * 3. HARD BAN on `backdrop-filter` / `-webkit-backdrop-filter` (avoids 2.5–6.0 ms/frame 4K swapchain
 *    readback/blur passes on live 120 Hz WebGPU surfaces).
 * 4. Animations mutate ONLY compositor-thread properties (`transform`, `opacity`).
 * 5. Zero inline styles anywhere in runtime DOM: dynamic bars use `<progress>`, discrete states use `data-*`.
 */
export const TIER1_COMPOSITOR_CSS = `
.ge-ui-root {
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

.ge-pause-scrim,
.ge-card-scrim {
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
  .ge-pause-scrim[data-open="true"],
  .ge-card-scrim[data-open="true"] {
    opacity: 0;
  }
}

.ge-pause-scrim[data-open="false"],
.ge-card-scrim[data-open="false"] {
  display: none;
  opacity: 0;
  pointer-events: none;
  transition: none;
}

.ge-sr-only {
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

.ge-modal-card {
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

.ge-header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid #1e293b;
}

.ge-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ge-title {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: #f8fafc;
}

.ge-brand-name {
  color: #22d3ee;
}

.ge-brand-sep {
  color: #f59e0b;
  font-weight: 600;
}

.ge-brand-sub {
  color: #f8fafc;
  font-weight: 600;
}

.ge-badge-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.ge-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 4px;
  background-color: #0e2436;
  border: 1px solid #0e7490;
  color: #67e8f9;
}

.ge-badge--amber {
  background-color: #2c1d09;
  border-color: #d97706;
  color: #fde68a;
}

.ge-section-title {
  margin: 10px 0 6px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: #94a3b8;
}

.ge-audio-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 4px 16px;
}

.ge-mouse-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid #1e293b;
}

.ge-mouse-row .ge-slider-row {
  flex: 1 1 280px;
  margin-bottom: 0;
}

.ge-a11y-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px 14px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid #1e293b;
  align-items: center;
}

.ge-select {
  appearance: none;
  background-color: #0f172a;
  color: #f8fafc;
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.ge-select:focus-visible {
  outline: 2px solid #22d3ee;
  outline-offset: 2px;
}

.ge-checkbox-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #f8fafc;
  cursor: pointer;
  touch-action: manipulation;
}

.ge-checkbox-row input[type="checkbox"],
.ge-slider-row input[type="range"] {
  accent-color: #22d3ee;
}

.ge-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 5px 18px;
  align-items: center;
}

.ge-keybind-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: #e2e8f0;
}

.ge-btn {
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

.ge-btn--primary {
  background-color: #22d3ee;
  color: #090d16;
  border-color: #06b6d4;
  font-weight: 700;
}

.ge-btn--danger {
  background-color: #3f1520;
  color: #fecdd3;
  border-color: #be123c;
  font-weight: 600;
}

.ge-btn:hover {
  opacity: 0.92;
}

.ge-btn:disabled {
  background-color: #151e2e;
  border-color: #283548;
  color: #94a3b8;
  cursor: not-allowed;
  opacity: 1;
}

.ge-btn:focus-visible,
.ge-slider-row input[type="range"]:focus-visible,
.ge-checkbox-row input[type="checkbox"]:focus-visible {
  outline: 2px solid #22d3ee;
  outline-offset: 2px;
}

.ge-btn--primary:focus-visible {
  outline-color: #f59e0b;
}

.ge-btn[data-listening="true"] {
  background-color: #3a2308;
  border-color: #f59e0b;
  color: #fde68a;
}

.ge-slider-row {
  display: grid;
  grid-template-columns: 124px 1fr 42px;
  gap: 8px;
  align-items: center;
  margin-bottom: 2px;
  font-size: 12px;
  color: #e2e8f0;
}

/* ---------------- Game HUD (contain: strict, zero-reflow) ---------------- */
.ge-hud-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  contain: strict;
}

.ge-hud-layer[data-visible="false"] {
  display: none;
}

.ge-hud-boss-wrap {
  position: absolute;
  top: max(14px, env(safe-area-inset-top, 0px));
  left: 50%;
  transform: translateX(-50%);
  width: min(440px, 72vw);
  background-color: rgba(9, 13, 22, 0.78);
  border: 1px solid #334155;
  border-radius: 6px;
  padding: 6px 10px;
  contain: layout style paint;
}

.ge-hud-boss-wrap[data-active="false"] {
  display: none;
}

.ge-hud-boss-wrap[data-state="vulnerable"] {
  border-color: #22d3ee;
}

.ge-hud-boss-wrap[data-state="enraged"] {
  border-color: #f43f5e;
}

.ge-hud-boss-label {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #f8fafc;
  margin-bottom: 4px;
}

.ge-hud-objective {
  position: absolute;
  top: max(16px, env(safe-area-inset-top, 0px));
  right: max(16px, env(safe-area-inset-right, 0px));
  background-color: rgba(9, 13, 22, 0.76);
  border: 1px solid #1e293b;
  border-left: 3px solid #22d3ee;
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 600;
  color: #f8fafc;
  contain: layout style paint;
}

.ge-hud-stats-pill {
  position: absolute;
  top: max(56px, calc(env(safe-area-inset-top, 0px) + 46px));
  right: max(16px, env(safe-area-inset-right, 0px));
  display: flex;
  gap: 14px;
  background-color: rgba(9, 13, 22, 0.76);
  border: 1px solid #1e293b;
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  contain: layout style paint;
}

.ge-hud-stat-label {
  color: #94a3b8;
  font-size: 10px;
  text-transform: uppercase;
  margin-right: 4px;
}

.ge-hud-stat-value {
  color: #22d3ee;
  font-weight: 700;
}

.ge-hud-bullets-value {
  color: #fb923c;
  font-weight: 700;
}

.ge-hud-bottom-bar {
  position: absolute;
  left: max(16px, env(safe-area-inset-left, 0px));
  bottom: max(16px, env(safe-area-inset-bottom, 0px));
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: min(300px, 60vw);
  background-color: rgba(9, 13, 22, 0.8);
  border: 1px solid #1e293b;
  border-radius: 8px;
  padding: 8px 10px;
  contain: layout style paint;
}

.ge-hud-hp-row {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.ge-progress {
  appearance: none;
  width: 100%;
  height: 10px;
  border: 0;
  border-radius: 4px;
  background-color: #1e293b;
  overflow: hidden;
}

.ge-progress::-webkit-progress-bar {
  background-color: #1e293b;
  border-radius: 4px;
}

.ge-progress--hp::-webkit-progress-value {
  background-color: #22d3ee;
}

.ge-progress--hp::-moz-progress-bar {
  background-color: #22d3ee;
}

.ge-progress--boss::-webkit-progress-value {
  background-color: #f43f5e;
}

.ge-progress--boss::-moz-progress-bar {
  background-color: #f43f5e;
}

.ge-progress--cd {
  height: 6px;
}

.ge-progress--cd::-webkit-progress-value {
  background-color: #f59e0b;
}

.ge-progress--cd::-moz-progress-bar {
  background-color: #f59e0b;
}

.ge-hud-cooldowns {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.ge-hud-cd-box {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: #cbd5e1;
}

.ge-hud-cd-box[data-ready="true"] {
  color: #22d3ee;
}

.ge-low-hp-vignette {
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0;
  box-shadow: inset 0 0 90px 26px rgba(244, 63, 94, 0.72);
  transition: opacity 120ms linear;
}

.ge-low-hp-vignette[data-active="true"] {
  opacity: 0.85;
}

.ge-hud-layer[data-reduced-effects="true"] .ge-low-hp-vignette {
  transition: none;
  box-shadow: inset 0 0 0 4px rgba(244, 63, 94, 0.65);
}

.ge-dmg-tick {
  position: absolute;
  pointer-events: none;
  opacity: 0;
  background-color: rgba(244, 63, 94, 0.88);
  transition: opacity 140ms linear;
}

.ge-dmg-tick[data-active="true"] {
  opacity: 1;
}

.ge-dmg-tick[data-dir="n"] {
  top: 0;
  left: 35%;
  width: 30%;
  height: 6px;
}

.ge-dmg-tick[data-dir="s"] {
  bottom: 0;
  left: 35%;
  width: 30%;
  height: 6px;
}

.ge-dmg-tick[data-dir="w"] {
  left: 0;
  top: 35%;
  width: 6px;
  height: 30%;
}

.ge-dmg-tick[data-dir="e"] {
  right: 0;
  top: 35%;
  width: 6px;
  height: 30%;
}

/* ---------------- CaptionBox (accessible, bottom center) ---------------- */
.ge-caption-box {
  position: absolute;
  bottom: max(68px, calc(env(safe-area-inset-bottom, 0px) + 56px));
  left: 50%;
  transform: translateX(-50%);
  max-width: min(640px, 86vw);
  padding: 8px 14px;
  border-radius: 6px;
  background-color: rgba(9, 13, 22, 0.84);
  border: 1px solid #334155;
  color: #f8fafc;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.3;
  text-align: center;
  pointer-events: none;
  contain: layout style paint;
}

.ge-caption-box[data-visible="false"] {
  display: none;
}

.ge-caption-box[data-scale="sm"] {
  font-size: 15px;
}

.ge-caption-box[data-scale="md"] {
  font-size: 18px;
}

.ge-caption-box[data-scale="lg"] {
  font-size: 22px;
}

/* ---------------- SoundRadar (8-sector directional arc) ---------------- */
.ge-sound-radar {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 140px;
  height: 140px;
  transform: translate(-50%, -50%);
  pointer-events: none;
  contain: layout style paint;
}

.ge-sound-radar[data-enabled="false"] {
  display: none;
}

.ge-radar-sector {
  position: absolute;
  top: 0;
  left: 50%;
  width: 24px;
  height: 8px;
  margin-left: -12px;
  border-radius: 4px;
  background-color: #22d3ee;
  transform-origin: 12px 70px;
  opacity: 0;
  transition: opacity 90ms linear;
}

.ge-radar-sector[data-sector="0"] { transform: rotate(0deg); }
.ge-radar-sector[data-sector="1"] { transform: rotate(45deg); }
.ge-radar-sector[data-sector="2"] { transform: rotate(90deg); }
.ge-radar-sector[data-sector="3"] { transform: rotate(135deg); }
.ge-radar-sector[data-sector="4"] { transform: rotate(180deg); }
.ge-radar-sector[data-sector="5"] { transform: rotate(225deg); }
.ge-radar-sector[data-sector="6"] { transform: rotate(270deg); }
.ge-radar-sector[data-sector="7"] { transform: rotate(315deg); }

.ge-radar-sector[data-level="1"] { opacity: 0.35; background-color: #f59e0b; }
.ge-radar-sector[data-level="2"] { opacity: 0.65; background-color: #fb923c; }
.ge-radar-sector[data-level="3"] { opacity: 0.95; background-color: #22d3ee; }

/* ---------------- Title & End Cards ---------------- */
.ge-card-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ge-card-subtitle {
  margin: 0;
  font-size: 14px;
  color: #cbd5e1;
}

.ge-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}

.ge-end-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
}

.ge-end-stat-box {
  background-color: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 6px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* ---------------- TouchControls (>= 48px targets, zero inline styles) ---------------- */
.ge-touch-controls {
  position: absolute;
  inset: 0;
  pointer-events: none;
  contain: strict;
}

.ge-touch-controls[data-visible="false"] {
  display: none;
}

.ge-touch-look-zone {
  position: absolute;
  top: 0;
  right: 0;
  width: 50%;
  height: 100%;
  pointer-events: auto;
  touch-action: none;
}

.ge-touch-stick-pad {
  position: absolute;
  left: max(20px, env(safe-area-inset-left, 0px));
  bottom: max(24px, env(safe-area-inset-bottom, 0px));
  width: 112px;
  height: 112px;
  border-radius: 50%;
  background-color: rgba(17, 24, 39, 0.55);
  border: 2px solid rgba(34, 211, 238, 0.5);
  pointer-events: auto;
  touch-action: none;
}

.ge-touch-stick-thumb {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 48px;
  height: 48px;
  margin-top: -24px;
  margin-left: -24px;
  border-radius: 50%;
  background-color: rgba(34, 211, 238, 0.85);
  pointer-events: none;
  transform: translate3d(0, 0, 0);
}

.ge-touch-stick-thumb[data-sx="-3"][data-sy="0"] { transform: translate3d(-30px, 0, 0); }
.ge-touch-stick-thumb[data-sx="3"][data-sy="0"] { transform: translate3d(30px, 0, 0); }
.ge-touch-stick-thumb[data-sx="0"][data-sy="-3"] { transform: translate3d(0, -30px, 0); }
.ge-touch-stick-thumb[data-sx="0"][data-sy="3"] { transform: translate3d(0, 30px, 0); }
.ge-touch-stick-thumb[data-sx="-2"][data-sy="-2"] { transform: translate3d(-20px, -20px, 0); }
.ge-touch-stick-thumb[data-sx="2"][data-sy="-2"] { transform: translate3d(20px, -20px, 0); }
.ge-touch-stick-thumb[data-sx="-2"][data-sy="2"] { transform: translate3d(-20px, 20px, 0); }
.ge-touch-stick-thumb[data-sx="2"][data-sy="2"] { transform: translate3d(20px, 20px, 0); }

.ge-touch-actions {
  position: absolute;
  right: max(20px, env(safe-area-inset-right, 0px));
  bottom: max(24px, env(safe-area-inset-bottom, 0px));
  display: grid;
  grid-template-columns: repeat(2, minmax(56px, auto));
  gap: 10px;
  pointer-events: none;
}

.ge-touch-btn {
  appearance: none;
  min-width: 56px;
  min-height: 56px;
  padding: 8px 12px;
  border-radius: 999px;
  border: 2px solid #22d3ee;
  background-color: rgba(17, 24, 39, 0.78);
  color: #f8fafc;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  pointer-events: auto;
  touch-action: manipulation;
  cursor: pointer;
}

.ge-touch-btn--fire {
  border-color: #f43f5e;
  background-color: rgba(63, 21, 32, 0.85);
}

.ge-touch-btn--pause {
  position: absolute;
  top: max(16px, env(safe-area-inset-top, 0px));
  left: max(16px, env(safe-area-inset-left, 0px));
  min-width: 48px;
  min-height: 48px;
  border-radius: 8px;
  border-color: #64748b;
}

@media (max-width: 619px) {
  .ge-modal-card {
    padding: 16px 14px 14px;
  }

  .ge-header-row {
    flex-wrap: wrap;
  }

  .ge-slider-row {
    grid-template-columns: minmax(96px, 118px) 1fr 40px;
  }
}

@media (min-width: 620px) {
  .ge-audio-grid,
  .ge-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (pointer: coarse) {
  .ge-btn {
    min-height: 40px;
    padding: 8px 14px;
  }

  .ge-checkbox-row {
    min-height: 40px;
    padding: 4px 0;
  }

  .ge-slider-row {
    min-height: 36px;
  }

  .ge-slider-row input[type="range"] {
    min-height: 32px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ge-pause-scrim,
  .ge-card-scrim,
  .ge-modal-card,
  .ge-btn,
  .ge-low-hp-vignette,
  .ge-dmg-tick,
  .ge-radar-sector {
    transition: none;
  }
}
`;
