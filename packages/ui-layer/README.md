# `@gerry-engine/ui-layer`

Tier-1 compositor-isolated HTML/CSS pause menu, keybind remapper, audio mixer, touch controls, loading curtain, error banner, and gameplay HUD overlays with zero per-frame DOM reflows (`v0.6.6`).

## Key Exports

- **`@gerry-engine/ui-layer`**:
  - **`EngineUiOverlay`**: WCAG 2.1 AA `contain: strict` Pause & Settings overlay using constructable `CSSStyleSheet` (`adoptedStyleSheets`, zero inline `<style>` tags, zero `backdrop-filter`, `prefers-reduced-motion` support) with `Master` + 5-bus audio mixer, keybind remapper, mouse sensitivity/invert-Y, and WebHID DualSense connect action.
  - **`TouchControls`**: Pointer-captured virtual twin-stick & action triggers (`>= 48px` targets) for coarse-pointer mobile devices and `?preset=mobile`.
  - **Styles & HUD helpers**: `acquireSharedStyles`, `releaseSharedStyles`, `SLICE_STRINGS`, `SoundRadar`, `CaptionBox`, HUD & card primitives.
- **`@gerry-engine/ui-layer/loading-curtain`**: Tree-shakable `createLoadingCurtain()` (`< 1.6 KiB`, strict-CSP `adoptedStyleSheets`, `contain: strict`, `0` inline styles) tracking `BootWarmupDag` phases (`0..10_000` bps).
- **`@gerry-engine/ui-layer/error-banner`**: Strict-CSP fatal/device-lost runtime error banner (`showRuntimeErrorBanner()`) with `Reload`, optional `Recover`, collapsible technical detail, and `Export Bug Bundle` (`gerry.bugreport/1`) support.

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
