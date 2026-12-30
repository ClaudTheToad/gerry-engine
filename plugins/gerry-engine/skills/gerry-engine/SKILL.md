---
name: gerry-engine
description: >-
  Build, inspect, debug, and verify 3D/2D WebGPU + Rust/Wasm games in Gerry Engine
  using MCP tools or CLI --json parity, SpatialOracle, visual/audio proof, and zero-drift docs.
---

# Gerry Engine Skill Router

Load ONLY the reference needed for the active task; prefer MCP tools when attached, or identical `gerry` CLI `--json` commands in swarm/headless shells.

## First Step: Ground Truth & Error Lookup

- Check workspace parity: `gerry doc truth --fast --json`
- Look up API/docs/schemas: `gerry doc lookup "<query>" --json` | `gerry doc schema "#/$defs/<Name>" --json`
- Diagnose `GE_*` error codes: `gerry doc diagnose "<GE_CODE_OR_MSG>" --json`

## Task Routing

- **3D Mode A game, Worker RPC, keybinds, physics scales**: read [references/game-3d.md](./references/game-3d.md)
- **2D (`dim: 2`) topdown/platformer, `nav2d`, parented turrets**: read [references/game-2d.md](./references/game-2d.md)
- **`.gscene.json` patching, cooking, `.gscnb`/`.glb`/`.gcol`/`.ktx2`/`.vat.json` inspection**: read [references/scenes-cook-inspect.md](./references/scenes-cook-inspect.md)
- **Visual proof overlays, camera override, Audio DSP proof**: read [references/visual-audio-proof.md](./references/visual-audio-proof.md)
- **Rust crates, `gerry-abi`, `AiWorld` cap, `relaxed-simd`, Wasm lock/cache**: read [references/rust-abi-wasm.md](./references/rust-abi-wasm.md)
- **EVAL_PROTOCOL (`T1..T10`), counterfactual holdouts, RSI & preflight**: read [references/rsi-eval.md](./references/rsi-eval.md)

## Verification Gate

1. Static/schema check: `gerry inspect <sceneOrAsset> --strict --json`
2. Headless physics + nav + determinism + audio: `gerry sim <entry> --ticks 300 --spatial-check --assert-determinism --audio-dsp --json`
3. Bundle budget (Mode A): `pnpm build; gerry doctor --bundle dist --json`
4. Monorepo contributor preflight: `pnpm preflight --changed --json`
