# Reference: Rust, ABI, Memory Caps & Wasm Invariants

## Hard Binary & Memory Budgets

- **`AiWorld` cap**: `crates/gerry-sim/src/ai/mod.rs` `AiWorld` is `2,593,856 B` (`2.47 MiB`), capped at `AI_WORLD_MAX_BYTES = 2_595_000` (`1,144 B` headroom); keep `0 B` in `.bss`.
- **Reserved words exhausted**: `WorldConfig::_reserved` (8 words `WORLD_CONFIG_RESERVED_AI_*`) and `NavStats::_reserved` (2 words `NAV_STATS_EXT_*`) have `0` free words. Do not repurpose without an ABI version bump.
- **`#![no_std]` zero-glue/zero-alloc**: `crates/gerry-abi` and `crates/gerry-audio-dsp` compile `#![no_std]` on `wasm32-unknown-unknown` with `0` JS imports, fixed non-shared 32-bit linear memory, and `0` steady-state heap allocations in `sim_step` and DSP `process()`.

## `relaxed-simd` Call-Graph Allowlist

- ONLY `sim_init`, `sim_step`, and `sim_step_frame` (via presentation culling helpers `cull_and_compact_visible_instances`, `test_chunk4_frustum_simd`, `interpolate_and_transpose_chunk4_simd`, `frustum_cull`) may emit `0x105`/`0x106` FMA ops.
- Never pass global `+relaxed-simd`; physics, acoustics, AI, and navigation must emit `0` relaxed ops.

## Codegen & Wasm Lock Commands

- Regenerate TS ABI bindings: `cargo run -p xtask -- codegen-abi` (check: `cargo run --locked -p xtask -- codegen-abi --check`).
- Build Wasm binaries: `pnpm build:wasm`.
- Rust checks: `pnpm fmt:rust:check; pnpm lint:rust; pnpm test:rust`.
- Consumer project Wasm cache: `gerry wasm ensure --json` | `gerry wasm verify --json` | `gerry wasm status --json`.
