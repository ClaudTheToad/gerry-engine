# AI & Navigation Architecture Results (`feat/ai-nav-architecture`)

Full post-implementation CI verification, memory footprint measurements, navigation path-quality comparison, work-unit budget table, and Criterion micro-benchmark results compared against [`docs/ai/BASELINE.md`](BASELINE.md).

## Environment & Configuration

- **Branch / Base Commit**: `feat/ai-nav-architecture` at `f5abaaa` (`perf(ai): vectorize crowd LOD locomotion and scheduler (41x mobile / 28x ultra speedup)`) + Wave 6 CI formatting/rustdoc fixes
- **Baseline Commit (`docs/ai/BASELINE.md`)**: `414c197`
- **Host CPU**: `AMD Ryzen 9 7950X3D 16-Core Processor` (Windows)
- **Active Rust Toolchain**: `rustc 1.98.1 (48a229cea 2026-09-01)`, `cargo 1.98.1 (797e8a9bc 2026-08-05)`
- **Installed Toolchains (`rustup toolchain list`)**: `stable-x86_64-pc-windows-msvc` (default), `1.97.1-x86_64-pc-windows-msvc`, `1.98.1-x86_64-pc-windows-msvc`, `1.101.0-x86_64-pc-windows-msvc` (*MSRV `1.90.0` declared in `Cargo.toml` is not installed locally*)
- **Node / pnpm**: `v24.14.1` / `pnpm@10.22.0`
- **Bench Profile (`[profile.bench]`)**: inherits `release` (`opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `overflow-checks = false`, `strip = "none"`)

### Wave 6 Fixes Applied During CI Verification

1. **Rust Formatting (`cargo fmt --all`)**: `cargo fmt --all -- --check` initially failed across 30 Rust files in `crates/gerry-abi` and `crates/gerry-sim` (`game.rs`, `abi_layout.rs`, `nav_gate_03.rs`, `src/ai/*`, `src/nav/*`, `src/slice/*`, `commands.rs`, `lib.rs`, `simd_kernels.rs`, `world_sim.rs`, and integration tests). Formatted cleanly and re-verified (`exit 0`).
2. **Rustdoc (`RUSTDOCFLAGS="-D warnings"`)**: `cargo doc --locked --workspace --no-deps` initially failed with 2 intra-doc link errors in `crates/gerry-sim`:
   - `crates/gerry-sim/src/ai/scheduler.rs:59`: unresolved link ``[`FrameBumpArena`]`` fixed to ``[`FrameBumpArena`](crate::arena::FrameBumpArena)``.
   - `crates/gerry-sim/src/ai/tactical.rs:157`: private intra-doc link ``[`INFLUENCE_ROWS_PER_TICK`]`` on `step_sliced_propagation` changed to `` `INFLUENCE_ROWS_PER_TICK` (`16`) ``.
3. **Package Notices (`node scripts/build-packages.mjs --copy-notices`)**: Synchronized Section 4 (*The Foundry Breach* asset attributions) from root `THIRD_PARTY_NOTICES.md` into all 14 `packages/*/THIRD_PARTY_NOTICES.md` manifests.

---

## 1. Full Local CI Verification Gate Matrix

All Rust Clippy, test, benchmark-compile, rustdoc, Wasm/ABI, and JS/TS/Playwright commands below were observed passing (`exit 0`) after the final code/doc edits (except MSRV `1.90.0`, which is absent locally).

| CI Gate / Command | Result | Exact Observed Scope & Counts |
| --- | --- | --- |
| `cargo fmt --all -- --check` | **PASS** (`0`) | 0 formatting diffs across workspace after `cargo fmt --all` |
| `cargo clippy --locked --workspace --all-targets -- -D warnings` | **PASS** (`0`) | 0 warnings (`gerry-abi`, `gerry-sim`, `gerry-audio-dsp`, `xtask`, all tests/benches) |
| `cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown -- -D warnings` | **PASS** (`0`) | 0 warnings (`wasm32` `simd128` default) |
| `cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown --features relaxed-simd -- -D warnings` | **PASS** (`0`) | 0 warnings (`wasm32` `relaxed-simd`) |
| `cargo clippy --locked -p gerry-audio-dsp --target wasm32-unknown-unknown -- -D warnings` | **PASS** (`0`) | 0 warnings (`wasm32` audio DSP) |
| `cargo clippy --locked -p gerry-sim --no-default-features --features dim2 --all-targets -- -D warnings` | **PASS** (`0`) | 0 warnings (`dim2`) |
| `cargo clippy --locked -p gerry-sim --features deterministic --all-targets -- -D warnings` | **PASS** (`0`) | 0 warnings (`deterministic`) |
| `cargo clippy --locked -p gerry-sim --no-default-features --features dim2,deterministic --all-targets -- -D warnings` | **PASS** (`0`) | 0 warnings (`dim2,deterministic`) |
| `cargo test --locked --workspace` | **PASS** (`0`) | **140 passed, 0 failed, 0 ignored**: `abi_layout` 9, `gerry-audio-dsp` 40 (`38+2`), `gerry-sim` 77 (`lib` 40, `ai_scenarios` 12, `anim_tests` 3, `gameplay_api_tests` 3, `mem_probe` 1, `nav_tests` 3, `nav_zigzag_baseline` 2, `slice_tests` 3, `static_scene_tests` 10), `xtask` 14 |
| `cargo test --locked -p gerry-sim --no-default-features --features dim2` | **PASS** (`0`) | **74 passed, 0 failed, 0 ignored** (`lib` 40, `ai_scenarios` 12, `anim_tests` 3, `gameplay_api_tests` 3, `mem_probe` 1, `nav_tests` 3, `nav_zigzag_baseline` 2, `slice_tests` 0 [`dim3` only], `static_scene_tests` 10) |
| `cargo test --locked -p gerry-sim --features deterministic` | **PASS** (`0`) | **77 passed, 0 failed, 0 ignored** (`lib` 40, `ai_scenarios` 12, `anim_tests` 3, `gameplay_api_tests` 3, `mem_probe` 1, `nav_tests` 3, `nav_zigzag_baseline` 2, `slice_tests` 3, `static_scene_tests` 10) |
| `cargo test --locked -p gerry-sim --no-default-features --features dim2,deterministic` | **PASS** (`0`) | **74 passed, 0 failed, 0 ignored** (`lib` 40, `ai_scenarios` 12, `anim_tests` 3, `gameplay_api_tests` 3, `mem_probe` 1, `nav_tests` 3, `nav_zigzag_baseline` 2, `slice_tests` 0, `static_scene_tests` 10) |
| `cargo bench --locked -p gerry-sim --no-run` | **PASS** (`0`) | Compiled `nav_gate_03` and `sim_gate_02` bench targets cleanly |
| `RUSTDOCFLAGS="-D warnings" cargo doc --locked --workspace --no-deps` | **PASS** (`0`) | 0 doc warnings across `gerry-abi`, `gerry-sim`, `gerry-audio-dsp`, `xtask` |
| `cargo run --locked -p xtask -- codegen-abi --check` | **PASS** (`0`) | ABI parity OK (`packages/abi/src/index.ts`, `packages/audio-host/src/abi.generated.ts`) |
| `cargo run --locked -p xtask -- build-wasm` | **PASS** (`0`) | `gerry_sim_simd128.wasm` `2,206,889 B`; `gerry_sim_relaxed.wasm` `2,213,543 B` (`relaxed_funcs=2`, `relaxed_ops=331`); `gerry_audio_dsp.wasm` `123,105 B`; `gerry_audio_dsp.lite.wasm` `103,305 B` |
| `XTASK_REQUIRE_WASM_BINARIES="1" cargo test --locked -p xtask` | **PASS** (`0`) | **14 passed, 0 failed** (fixed Wasm memory ceilings, `.data`/fn caps, `RelaxedSimdPolicy`, required exports) |
| MSRV `1.90.0` check | **SKIPPED (N/A)** | Toolchain `1.90.0` is not installed locally (`rustup toolchain list` has `1.97.1`, `1.98.1`, `1.101.0`, `stable`) |
| `pnpm check:names` | **PASS** (`0`) | `[rename-codemod] OK: zero legacy identifiers remain.` |
| `pnpm configure:repo --check` | **PASS** (`0`) | `[configure-repo] OK: zero publication placeholders remain.` |
| `pnpm typecheck` | **PASS** (`0`) | All `packages/*`, `apps/sandbox`, `apps/bench-harness`, and `tsconfig.test.json` clean |
| `node scripts/build-packages.mjs --copy-notices` | **PASS** (`0`) | Built all 14 publishable packages (11 `rolldown-esm` + 3 `pure-esm`) |
| `node scripts/verify-packages.mjs` | **PASS** (`0`) | All 14 packages passed manifest/export/notice/dist verification |
| `pnpm test:ts` | **PASS** (`0`) | **29/29 test files passed, 192/192 tests passed** (`17.03s`, incl. Gate 0.4 DSP `p99=0.3574 ms <= 0.45 ms`) |
| `pnpm cook:asset --self-test` | **PASS** (`0`) | Offline asset-cooker meshopt self-test passed (`cookedMeshoptBytes: 3843`) |
| `pnpm build` | **PASS** (`0`) | Built `apps/sandbox` (`80` modules, `882 ms`) and `apps/bench-harness` (`93` modules, `363 ms`) |
| Production `dist/wasm/*.wasm` & PWA asset check | **PASS** (`0`) | All 4 `.wasm` artifacts verified in `apps/sandbox/dist/wasm/` & `apps/bench-harness/dist/wasm/`, plus `favicon.svg` and `manifest.webmanifest` |
| `CI=1 PLAYWRIGHT_USE_PREVIEW=1 pnpm test:e2e:ci` | **PASS** (`0`) | **13 passed, 0 failed** (`3.7m` on `ci-software` SwiftShader against Vite preview) |

---

## 2. Memory Footprints, Wasm Binaries & Zero-Allocation Verification

| Subsystem / Artifact | Measured Value | Ceiling / Invariant | Verification |
| --- | --- | --- | --- |
| `Box<NavWorld>` (`size_of::<NavWorld>()`) | **`2,392,176 B` (`2.281 MiB`)** | `<= 2,621,440 B` (`2.5 MiB`), `0 B` `.bss` | `nav::tests::nav_world_heap_size_within_2_5_mib_ceiling` |
| `Box<AiWorld>` (`size_of::<AiWorld>()`) | **`2,657,344 B` (`2.53 MiB`)** | `<= 2,726,297 B` (`2.6 MiB`), `0 B` `.bss` | `ai::tests::ai_world_footprint_within_2_6_mib_budget` |
| `gerry_sim_simd128.wasm` | **`2,206,889 B`** (`code=2,126,154 B`, `data=74,786 B`, `max_fn=78,605 B`) | `512..512` pages (`32.0 MiB`), `imports=0`, `relaxed_ops=0` | `xtask build-wasm` + `XTASK_REQUIRE_WASM_BINARIES=1` |
| `gerry_sim_relaxed.wasm` | **`2,213,543 B`** (`code=2,132,808 B`, `data=74,786 B`, `max_fn=78,605 B`) | `512..512` pages (`32.0 MiB`), `relaxed_funcs=2`, `relaxed_ops=331` | `xtask build-wasm` + `RelaxedSimdPolicy` |
| `gerry_audio_dsp.wasm` / `.lite.wasm` | **`123,105 B`** / **`103,305 B`** | `1024..1024` (`64 MiB`) / `320..320` (`20 MiB`), `imports=0` | `xtask build-wasm` + `xtask` tests |
| Steady-State Heap Allocations | **`0` allocs / `0` reallocs** | Strict zero-alloc under `CountingAllocator` | `mem_probe`, `gameplay_api_tests`, `ai_scenarios` |

---

## 3. Deterministic Work-Unit Budgets: Pixel 6 (`Mobile`) vs Ryzen 9 (`Ultra`)

All AI & navigation budgets in `AiBudgetConfig` (`crates/gerry-abi/src/ai.rs`) are deterministic integer work-unit ceilings (never wall-clock timers), preserving bit-identical replay within any preset across hardware tiers:

| Budget Field (`AiBudgetConfig`) | Pixel 6 `Mobile` (`1`) | `Balanced` (`2` / `Auto`) | `Desktop` (`3`) | Ryzen 9 `Ultra` (`4`) |
| --- | ---: | ---: | ---: | ---: |
| `los_rays_per_tick` | `48` | `128` | `256` | `1,024` |
| `ai_think_per_tick` | `256` | `1,024` | `4,096` | `16,384` |
| `astar_expansions_per_tick` | `1,024` | `4,096` | `8,192` | `32,768` |
| `nav_slice_cells` | `2,048` | `4,096` | `4,096` | `8,192` |
| `avoid_max_near` | `512` | `2,048` | `4,096` | `4,096` |
| `avoid_k_cand` | `12` | `16` | `24` | `24` |
| `max_agents` | `2,048` | `8,192` | `32,768` | `51,200` |
| `noise_events_per_tick` | `16` | `32` | `64` | `128` |
| `attack_tokens` | `4` | `6` | `8` | `12` |
| `lod_full_radius_m` | `18.0 m` | `24.0 m` | `32.0 m` | `48.0 m` |
| `lod_reduced_radius_m` | `40.0 m` | `56.0 m` | `72.0 m` | `96.0 m` |
| `lod_crowd_radius_m` | `80.0 m` | `110.0 m` | `140.0 m` | `180.0 m` |
| `lod_period_ticks` `[full, reduced, crowd, dormant]` | `[2, 8, 16, 64]` | `[1, 4, 8, 32]` | `[1, 2, 8, 32]` | `[1, 2, 4, 16]` |

---

## 4. Navigation `nav_zigzag_baseline`: Legacy vs Octile + Smooth Steering (10 Maps)

Measured via `cargo test --locked -p gerry-sim --test nav_zigzag_baseline -- --nocapture` (`2 passed, 0 failed` in `0.37s`).

- **4-Neighbor BFS -> Octile Dijkstra Improvement (`multi_pillar`)**: `cell/oct` dropped from `1.0095` (`BASELINE.md`) to **`1.0000`** (all 10 maps now achieve exact `1.0000` `cell/oct`).
- **Legacy (`sample_flow`) vs Smooth Any-Angle (`sample_flow_smooth`)** across all 10 deterministic maps:

| Map | Grid | `cell/oct` (Base -> Final) | `cont/euc` (Legacy -> Smooth) | Turns (Legacy -> Smooth) | `turn_rad` (Legacy -> Smooth) |
| --- | :---: | :---: | :---: | :---: | :---: |
| `open` | `64x64` | `1.0000` -> `1.0000` | `1.0823` -> **`1.0000`** | `1` -> **`0`** | `0.785` -> **`0.016`** |
| `corridor` | `64x64` | `1.0000` -> `1.0000` | `1.0155` -> **`1.0000`** | `1` -> **`0`** | `0.785` -> **`0.009`** |
| `l_bend` | `64x64` | `1.0000` -> `1.0000` | `1.3682` -> **`1.3223`** | `3` -> **`1`** | `2.356` -> **`1.506`** |
| `u_trap` | `64x64` | `1.0000` -> `1.0000` | `2.6050` -> **`2.5121`** | `4` -> `4` | `3.927` -> **`3.609`** |
| `multi_pillar` | `64x64` | **`1.0095` -> `1.0000`** | `1.0446` (Base) / `1.0348` (Oct) -> **`1.0032`** | `3` -> **`0`** | `2.356` -> **`0.418`** |
| `narrow_doorway` | `64x64` | `1.0000` -> `1.0000` | `1.0379` -> **`1.0016`** | `3` -> **`0`** | `2.356` -> **`0.630`** |
| `staggered_blocks` | `64x64` | `1.0000` -> `1.0000` | `2.3890` -> **`2.1876`** | `13` -> **`9`** | `13.352` -> **`9.917`** |
| `diagonal_gap` | `64x64` | `1.0000` -> `1.0000` | `1.2646` -> **`1.1771`** | `3` -> **`2`** | `2.356` -> **`1.231`** |
| `foundry_slice_layout` | `104x132` | `1.0000` -> `1.0000` | `1.6150` -> **`1.5036`** | `9` -> **`2`** | `7.069` -> **`2.704`** |
| `256x256_maze` | `256x256` | `1.0000` -> `1.0000` | `11.3680` -> **`10.5676`** | `1047` -> **`666`** | `993.529` -> **`634.674`** |

---

## 5. Criterion Micro-Benchmark Comparison (`--profile bench`)

### 5.1 `nav_gate_03`, `slice_ai_combat`, and `ai_gate_04` (`cargo bench --locked -p gerry-sim --bench nav_gate_03`)

| Group | Benchmark | `BASELINE.md` / Pre-Opt | Final Observed (`[lo, est, hi]`) | Delta / Context |
| --- | --- | --- | --- | --- |
| `nav_gate_03` | `nav_tick_40k_hunt` | `194.04 µs` | **`331.52 µs`** `[327.49 µs .. 335.44 µs]` | Includes tiled/dirty nav sync & smooth nav checks (Wave 5 `#32` observed `257.49 µs` under quieter load) |
| `nav_gate_03` | `nav_bfs_full_65k` | `219.79 µs` | **`1.4959 ms`** `[1.4052 ms .. 1.5871 ms]` | Upgraded from unweighted 4-neighbor BFS to 8-neighbor weighted Octile Dijkstra w/ corner-cut guard |
| `nav_gate_03` | `nav_flowgen_65k` | `53.545 µs` | **`82.234 µs`** `[81.297 µs .. 83.204 µs]` | 254×254 `u16x8` SIMD flowgen pass |
| `nav_gate_03` | `nav_hash_4096` | `33.126 µs` | **`52.891 µs`** `[52.108 µs .. 53.587 µs]` | Counting-sort spatial hash over up to 4,096 near agents |
| `nav_gate_03` | `nav_sep_1024` | `7.0777 µs` | **`10.661 µs`** `[10.580 µs .. 10.743 µs]` | `nav_separation` over 1,024 near agents |
| `nav_gate_03` | `acoustic_static_scene` | `362.23 ns` | **`370.83 ns`** `[353.99 ns .. 394.86 ns]` | 5-ray cross-aperture BVH probe (flat) |
| `nav_gate_03` | `full_60hz_sim_tick_and_cull_50k_nav` | `487.61 µs` | **`471.51 µs`** `[416.93 µs .. 554.46 µs]` | **`-3.3%`** vs `BASELINE.md` |
| `slice_ai_combat` | `slice_enemies_step_64h_8t_boss` | `5.6240 µs` *(hardcoded)* | **`16.450 µs`** `[16.086 µs .. 16.770 µs]` | Real BVH LOS raycasts + `sample_flow_smooth` + `AiWorld` sync (`< 0.10%` of 16.67 ms budget) |
| `slice_ai_combat` | `slice_world_step_tick_combat` | `11.103 µs` *(hardcoded)* | **`70.729 µs`** `[69.609 µs .. 71.776 µs]` | Full `AiWorld::step_tick` + LOS perception + attack tokens + noise (`< 0.43%` of 16.67 ms budget) |
| `slice_ai_combat` | `slice_world_plus_nav_step_tick_combat` | `14.093 µs` *(hardcoded)* | **`68.162 µs`** `[67.309 µs .. 68.940 µs]` | `SliceWorld` + `NavWorld` combat tick (`< 0.41%` of 16.67 ms budget) |
| `ai_gate_04` | `ai_step_10k_crowd_mobile` | `5.0015 ms` *(Wave 4 `a864125`)* | **`175.81 µs`** `[172.62 µs .. 178.14 µs]` | **`28.4x` speedup** vs Wave 4 (`<= 350 µs` target; Wave 5 `#32` recorded `120.19 µs`) |
| `ai_gate_04` | `ai_step_10k_crowd_ultra` | `9.4202 ms` *(Wave 4 `a864125`)* | **`484.20 µs`** `[468.35 µs .. 496.52 µs]` | **`19.5x` speedup** vs Wave 4 (`<= 1.2 ms` target; Wave 5 `#32` recorded `331.64 µs`) |
| `ai_gate_04` | `ai_step_50k_crowd_ultra` | *(added in Wave 5)* | **`1.0666 ms`** `[1.0541 ms .. 1.0839 ms]` | 50k active crowd agents (`<= 4.0 ms` target) |
| `ai_gate_04` | `ai_step_200_rich_full_perception_astar_orca` | `107.43 µs` *(Wave 4 `a864125`)* | **`113.02 µs`** `[112.04 µs .. 114.17 µs]` | 200 rich agents w/ BVH LOS, A*/Theta*, tactical queries & ORCA-lite (`<= 150 µs` target) |

### 5.2 `sim_gate_02` (`cargo bench --locked -p gerry-sim --bench sim_gate_02`)

| Group | Benchmark | `BASELINE.md` | Final Observed (`[lo, est, hi]`) | Delta |
| --- | --- | --- | --- | --- |
| `gate_02_engine_sim_50k` | `full_60hz_sim_tick_and_cull_50k` | `305.14 µs` | **`263.88 µs`** `[261.82 µs .. 265.96 µs]` | **`-13.5%` faster** |
| `gate_02_engine_sim_50k` | `even_120hz_cull_and_nlerp_only_50k` | `208.87 µs` | **`203.71 µs`** `[202.78 µs .. 204.85 µs]` | **`-2.5%` faster** |

*(Note: Wave 4 pre-optimization `ai_gate_04` timings `5.0015 ms`, `9.4202 ms`, `107.43 µs` and Wave 5 `#32` timings are cited from board reports `#28` / `#32` for historical comparison against `a864125`; all Wave 6 final numbers were directly observed in this verification run.)*
