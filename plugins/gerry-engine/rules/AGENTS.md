# Gerry Engine Agent Rules

- **Worker & Lifecycle**: Keep `defineGame()` DOM-free (`GE_E012`). Register `addStaticBox`, `commands.on`, and `behavior` in `setup(g)` (`GE_E004`); run `spawnBody`, `ai.nav`/`nav2d`, `scene.load`, and `audio.play3d` in `g.behavior('init', { start() })` (`GE_E003`).
- **Mode A Bundle Budget**: Keep main-thread JS entry + static deps `<= 160 KiB` (`163,840 B`) with `0` eager `three` imports (`gerry doctor --bundle <distDir> --json`). Use split subpaths: `@gerry-engine/runtime/{flags,bootstrap,inspector,look,bugreport,errors}`, `@gerry-engine/audio-host/{host,uploader,gate,worklet-entry}`, `@gerry-engine/ui-layer/{loading-curtain,error-banner}`, `@gerry-engine/gameplay/{worker,headless,scene,unstable}`.
- **Physics & 2D**: `BodyDesc.scale` is visual-only (`GE_E009`) and never rescales Rapier collider `dims`. For `dim: 2` (`preset2d: 'topdown' | 'platformer'`), use `shapes.box2d`/`shapes.circle`, `g.ai.nav2d` XY API, and raycast `exclude`/group filters to avoid child self-hit.
- **Renderer & Audio**: Read per-frame `renderer.info.render.drawCalls` (not cumulative `.calls`). Verify DSP audio via `createHeadlessGame({ audioDsp: true })` + `session.audioProof({ captureWav: true })` (`nonFiniteSamples === 0`, `clippedSamples === 0`).
- **Rust/Wasm Invariants**: Keep `AiWorld` `<= 2,595,000 B` (`0 B` in `.bss`), `0` free words in `WorldConfig`/`NavStats` `_reserved`, `#![no_std]` zero-alloc `sim_step`/`process()`, and `relaxed-simd` strictly on presentation culling helpers.
- **Generated Artifacts & Parity**: Never hand-edit `packages/abi/src/index.ts`, `packages/audio-host/src/abi.generated.ts`, `packages/cli/schemas/*.schema.json`, `packages/cli/schemas/gerry-error-graph.v1.json`, `docs/agent/{api-cheatsheet,errors}.md`, or `packages/*/llms.txt`. Sync cooker after `tools/asset-cooker/` edits with `node scripts/build-packages.mjs --sync-cooker-only`.
- **Windows PowerShell 5.1 & pnpm 10**: Chain commands with `;` (never bare `&&` or `||`). Pass `pnpm` script flags directly without `--` (e.g. `pnpm preflight --changed --json`).
- **CLI Parity (Swarm / Non-MCP Workers)**: When MCP tools are unavailable, run the identical core via CLI `--json`:
  - `gerry doc truth --fast --json` | `gerry doc lookup <query> --json` | `gerry doc schema <pointer> --json` | `gerry doc diagnose <code> --json`
  - `gerry scene patch <file> --op <json> --strict --json` | `gerry cook <subcmd> ... --json` | `gerry inspect <file> --strict --json`
  - `gerry sim <entry> --ticks 300 --spatial-check --assert-determinism --audio-dsp --json` | `gerry trace diff <a> <b> --assert-identical --json`
  - `gerry doctor --bundle <distDir> --json` | `pnpm preflight --changed --json`
