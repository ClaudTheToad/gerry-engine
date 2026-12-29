# `@gerry-engine/platform-input`

Low-latency coalesced touch, mouse, stylus, physical scancode keyboard, W3C Gamepad, opt-in DualSense WebHID, and lock-free `SharedArrayBuffer` / `LocalBuffer` input transports for Gerry Engine.

## Key Exports

- **Transports**: `SabAtomicInputTransport` (Mode A `64 B` `SharedArrayBuffer` with ref-counted multi-device source masks and Q24.8 error-diffused mouse deltas) and `LocalBufferInputTransport` (Mode B fallback).
- **Devices & Bindings**: `KeybindRegistry` (`ActionSpec` keys, mouse buttons, and gamepad buttons with `> 0.45` analog trigger gating), `PointerKeyboardController`, `GamepadPoller`, `TouchInputController`, and `WebHidDualSenseModule` (adaptive triggers & haptics).

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
