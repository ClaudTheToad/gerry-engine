# `@gerry-engine/ui-layer`

Tier-1 compositor-isolated HTML/CSS pause menu, keybind remapper, audio mixer, touch controls, and gameplay HUD overlays with zero per-frame DOM reflows (`v0.6.1`).

## Key Exports

- **`EngineUiOverlay`**: WCAG 2.1 AA `contain: strict` Pause & Settings overlay using constructable `CSSStyleSheet` (`adoptedStyleSheets`, zero inline `<style>` tags, zero `backdrop-filter`, `prefers-reduced-motion` support) with `Master` + 5-bus audio mixer, keybind remapper, mouse sensitivity/invert-Y, and WebHID DualSense connect action.
- **`TouchControls`**: Pointer-captured virtual twin-stick & action triggers (`>= 48px` targets) for coarse-pointer mobile devices and `?preset=mobile`.
- **Styles & HUD helpers**: `acquireSharedStyles`, `releaseSharedStyles`, `SLICE_STRINGS`, `SoundRadar`, `CaptionBox`, HUD & card primitives.

Licensed under `CC-BY-4.0`. See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
