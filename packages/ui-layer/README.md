# `@gerry-engine/ui-layer`

Tier-1 compositor-isolated HTML/CSS pause menu, keybind remapper, audio mixer, touch controls, and gameplay HUD overlays with zero per-frame DOM reflows.

## Key Exports

- **`EngineUiOverlay`**: WCAG 2.1 AA `contain: strict` Pause & Settings overlay using constructable `CSSStyleSheet` (`adoptedStyleSheets`, zero inline `<style>` tags, zero `backdrop-filter`, `prefers-reduced-motion` support) with `Master` + 5-bus audio mixer, keybind remapper, mouse sensitivity/invert-Y, and WebHID DualSense connect action.
- **`TouchControls`**: Pointer-captured virtual twin-stick & action triggers (`>= 48px` targets) for coarse-pointer mobile devices and `?preset=mobile`.
- **Styles & HUD helpers**: `acquireSharedStyles`, `releaseSharedStyles`, `SLICE_STRINGS`, HUD & card primitives.

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
