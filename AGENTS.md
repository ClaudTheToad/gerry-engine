# Gerry Engine Contributor Guide (`AGENTS.md`)

Internal monorepo contributor contract. For external game-building docs, read [`llms.txt`](./llms.txt).

## Shell, Tooling & Preflight

- **Windows PowerShell 5.1**: Chain commands with `;` (NEVER `&&` or `||`).
- **pnpm 10.22.0**: Pass script flags directly without `--` (e.g. `pnpm preflight --changed --json`).
- **Versions**: Node `^22.22.2 || ^24.15.0 || >=26.0.0`, Rust `>= 1.90` (`wasm32-unknown-unknown`, `rustfmt`, `clippy`).
- **Unified preflight**: Run `pnpm preflight --changed --json` after edits (`--fast` <15s checks, `--full` full PR matrix, `--e2e` Playwright CI).
- **Generated artifacts**: Never hand-edit generated files:
  - `packages/abi/src/index.ts` & `packages/audio-host/src/abi.generated.ts` <- `cargo run -p xtask -- codegen-abi` (check: `cargo run --locked -p xtask -- codegen-abi --check`).
  - `packages/cli/schemas/*.schema.json` <- `pnpm gen:schemas --write` (check: `--check`).
  - `docs/agent/api-cheatsheet.md`, `docs/agent/errors.md`, `packages/*/llms.txt` <- `pnpm gen:agent-context --write` (check: `--check`).

## Rust, ABI & Wasm Invariants

- **`AiWorld` cap**: `crates/gerry-sim/src/ai/mod.rs` `AiWorld` is `2,593,856 B` (`2.47 MiB`), capped at `AI_WORLD_MAX_BYTES = 2_595_000` (**`1,144 B` headroom**); keep `0 B` in `.bss`.
- **`WorldConfig` & `NavStats` have `0` free reserved words**: all 8 words of `WorldConfig::_reserved` (`WORLD_CONFIG_RESERVED_AI_*`) and both words of `NavStats::_reserved` (`NAV_STATS_EXT_*`) are occupied. Do not reuse them without an ABI bump.
- **`relaxed-simd` call-graph allowlist**: ONLY `sim_init`, `sim_step`, and `sim_step_frame` (via presentation culling helpers `cull_and_compact_visible_instances`, `test_chunk4_frustum_simd`, `interpolate_and_transpose_chunk4_simd`, `frustum_cull`) may reach `0x105`/`0x106` FMA ops. Never pass global `+relaxed-simd` target features; physics, acoustics, AI, and nav must emit `0` relaxed ops.
- **Zero-glue & zero-alloc**: `crates/gerry-abi` and `crates/gerry-audio-dsp` are `#![no_std]` on `wasm32-unknown-unknown` with `0` JS imports, fixed non-shared 32-bit linear memory, and `0` steady-state heap allocs in `sim_step` / DSP `process()`.

## Mode A Bundle & Subpath Map

- **Eager startup cap**: Mode A main-thread JS entry + static deps must stay `<= 160 KiB` (`163,840 B`) with **`0` eager `three` imports** (`node packages/cli/bin/gerry.mjs doctor --bundle <distDir> --json`).
- **Use split subpaths** (never import full barrels on Main Thread or Worklets):
  - `@gerry-engine/runtime/{flags,bootstrap,inspector,look,bugreport,errors}`
  - `@gerry-engine/audio-host/{host,uploader,gate}` (+ `/worklet-entry`)
  - `@gerry-engine/ui-layer/{loading-curtain,error-banner}`
  - `@gerry-engine/gameplay/{worker,headless}` (+ `/scene`, `/unstable`)

## Asset Cooker Parity & Three.js r188

- **`tools/asset-cooker` <-> `packages/cli/cooker` parity**: CI checks SHA-256 parity on `packages/cli/cooker`. After editing `tools/asset-cooker/`, `assets/collision-materials.json`, or `packages/renderer-webgpu/src/asset-cooker-core.ts`, run:
  `node scripts/build-packages.mjs --sync-cooker-only`
- **Three.js `r188` WebGPU draw calls**: Read per-frame `renderer.info.render.drawCalls` (**NOT** cumulative `renderer.info.render.calls`).
- **UI & runtime isolation**: Keep `packages/runtime/src/runtime-core.ts` and `defineGame()` DOM-free; never introduce `backdrop-filter` or active-gameplay DOM reflows in `@gerry-engine/ui-layer`.

## Reference Pointers

- External game-builder index: [`llms.txt`](./llms.txt)
- Full setup & PR checklist: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Agent docs & eval protocol: [`docs/agent/api-cheatsheet.md`](./docs/agent/api-cheatsheet.md), [`docs/agent/errors.md`](./docs/agent/errors.md), [`docs/agent/EVAL_PROTOCOL.md`](./docs/agent/EVAL_PROTOCOL.md)
