# `@gerry-engine/platform-input`

Low-latency coalesced touch, mouse, stylus, physical scancode keyboard, W3C Gamepad, opt-in DualSense WebHID, and lock-free `SharedArrayBuffer` / `LocalBuffer` input transports for Gerry Engine (`v0.6.1`).

## Key Exports

- **Transports**: `SabAtomicInputTransport` (Mode A `64 B` `SharedArrayBuffer` with ref-counted multi-device source masks and Q24.8 error-diffused mouse deltas) and `LocalBufferInputTransport` (Mode B fallback).
- **Devices & Bindings**: `KeybindRegistry` (`ActionSpec` keys, mouse buttons, and gamepad buttons with `> 0.45` analog trigger gating), `PointerKeyboardController`, `GamepadPoller`, `TouchInputController`, and `WebHidDualSenseModule` (adaptive triggers & haptics).

Licensed under `CC-BY-4.0`. See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
