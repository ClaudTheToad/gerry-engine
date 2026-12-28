# Phase 0 AI & Navigation Baseline (`feat/ai-nav-architecture`)

Measured empirical baseline prior to any `src/` changes in the AI & Navigation Architecture upgrade.

## Environment & Configuration

- **Git commit**: `414c197` (`feat/ai-nav-architecture`)
- **Host CPU**: `AMD Ryzen 9 7950X3D 16-Core Processor` (16 cores / 32 logical processors, Windows)
- **Toolchain**: `rustc 1.98.1 (48a229cea 2026-09-01)`, `cargo 1.98.1 (797e8a9bc 2026-08-05)`
- **Bench profile (`[profile.bench]`)**: inherits `release` (`opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `overflow-checks = false`, `strip = "none"`)
- **Deliverables added/wired in Phase 0**:
  - `crates/gerry-sim/Cargo.toml`: wired `[[bench]] name = "nav_gate_03" harness = false`
  - `crates/gerry-sim/benches/nav_gate_03.rs`: removed temporary `#[cfg(test)]` smoke stub and added `slice_ai_combat` Criterion group
  - `crates/gerry-sim/tests/nav_zigzag_baseline.rs`: 10-map deterministic flow-field path-length & turn-angle baseline test
  - `docs/ai/BASELINE.md`: this report

---

## 1. Workspace Test, Clippy & Memory Invariant Baseline

All checks ran after final edits to `crates/gerry-sim/Cargo.toml`, `crates/gerry-sim/benches/nav_gate_03.rs`, and `crates/gerry-sim/tests/nav_zigzag_baseline.rs`:

| Check Command | Result | Scope & Exact Counts |
| --- | --- | --- |
| `cargo clippy --locked --workspace --all-targets -- -D warnings` | **PASS** (exit `0`) | 0 warnings across `gerry-abi`, `gerry-audio-dsp`, `gerry-sim` (incl. `nav_gate_03`, `sim_gate_02`, `nav_zigzag_baseline`), `xtask` |
| `cargo test --locked --workspace` | **PASS** (exit `0`) | **105 passed, 0 failed, 0 ignored** |
| └─ `gerry-abi` (`abi_layout`) | 6 passed (`0.00s`) | Byte-exact `#[repr(C)]` layout & `.bss` zero-pattern assertions |
| └─ `gerry-audio-dsp` (`lib` + `occlusion_conformance`) | 40 passed (`1.61s`) | 38 unit tests + 2 occlusion conformance tests |
| └─ `gerry-sim` (`lib`) | 28 passed (`2.10s`) | Includes 6 `nav::tests::*` (SIMD/scalar parity, sliced BFS, stamps, arena rewind, golden hash) |
| └─ `gerry-sim` (`anim_tests`) | 3 passed (`0.17s`) | VAT phase/scatter/40k horde golden hash |
| └─ `gerry-sim` (`gameplay_api_tests`) | 2 passed (`0.20s`) | Counting allocator 0 steady-state allocs (10k spawn/despawn & voice ops) + gating/replay |
| └─ `gerry-sim` (`mem_probe`) | 1 passed (`0.12s`) | Counting allocator **0 allocs / 0 reallocs** steady-state across GCOL, `NavWorld`, `AcousticScheduler`, pooled Rapier bodies, door toggle |
| └─ `gerry-sim` (`nav_tests`) | 2 passed (`0.76s`) | Stress lazy unallocated `NavWorld`, C-ABI nav lifecycle, dirty-AABB door sync |
| └─ `gerry-sim` (`nav_zigzag_baseline`) | 1 passed (`0.10s`) | 10-map deterministic zig-zag & path-length ratio baseline |
| └─ `gerry-sim` (`slice_tests`) | 3 passed (`5.80s`) | M0 doorway occlusion, 10k bullets stress + Pulse cancel, 10,800-tick golden win replay |
| └─ `gerry-sim` (`static_scene_tests`) | 5 passed (`3.36s`) | Pool/events, default arena parity, sleeping wake, GCOL 20k fuzz, TriMesh/Hull CCD |
| └─ `xtask` (`main`) | 14 passed (`0.00s`) | `32.0 MiB` (`512` pages) Wasm ceiling, `128 KiB` `.data`/fn caps, `RelaxedSimdPolicy` verifier |

### Key Memory & Determinism Invariants

- **Wasm Linear Memory Ceiling**: `512` pages = `33,554,432 B` (`32.0 MiB`, unshared, zero `memory.grow()`).
- **Per-Frame Scratch (`FrameBumpArena`)**: `262,144 B` (`256 KiB`) `.bss` slab; `NavWorld::step_tick` rewinds cleanly via `mark`/`rewind` back to `0 B` used before presentation culling (`>= 51,200 B` guaranteed available).
- **On-Demand `NavWorld` Allocation**: Heap-allocated lazily via `alloc_zeroed` (`0 B` `.bss` in default Stress mode until `sim_nav_configure` or `WORLD_FLAG_NAV_ENABLED` / `GAME_WORLD_MODE_SLICE`).
- **Steady-State Allocations**: `0` allocations and `0` reallocations verified under `CountingAllocator` (`mem_probe` and `gameplay_api_tests`).

---

## 2. Criterion Micro-Benchmark Baselines (`--profile bench`)

### 2.1 `nav_gate_03` & `slice_ai_combat` (`cargo bench --locked -p gerry-sim --bench nav_gate_03`)

Settings: `warm_up_time = 600 ms`, `measurement_time = 3 s`, `sample_size = 40`.

| Group | Benchmark | Lower Bound | Median / Mean Est. | Upper Bound | Notes |
| --- | --- | --- | --- | --- | --- |
| `nav_gate_03` | `nav_tick_40k_hunt` | `192.72 µs` | **`194.04 µs`** | `195.62 µs` | 32k active nav agents (`nav.step_tick` + `step_tier_b_nav_entities_simd`) |
| `nav_gate_03` | `nav_bfs_full_65k` | `216.08 µs` | **`219.79 µs`** | `224.48 µs` | Full synchronous 256×256 BFS + `u16x8` flowgen |
| `nav_gate_03` | `nav_flowgen_65k` | `52.990 µs` | **`53.545 µs`** | `54.275 µs` | Full 254×254 `nav_flowgen_row_simd_u16x8` pass |
| `nav_gate_03` | `nav_hash_4096` | `32.923 µs` | **`33.126 µs`** | `33.349 µs` | `build_spatial_hash` over up to 4,096 near agents |
| `nav_gate_03` | `nav_sep_1024` | `6.9284 µs` | **`7.0777 µs`** | `7.2666 µs` | `nav_separation` (`NAV_K_CAND = 24`) over 1,024 near agents |
| `nav_gate_03` | `acoustic_static_scene` | `334.30 ns` | **`362.23 ns`** | `390.22 ns` | 5-ray cross-aperture BVH probe |
| `nav_gate_03` | `full_60hz_sim_tick_and_cull_50k_nav` | `446.37 µs` | **`487.61 µs`** | `538.83 µs` | Full `sim_step_frame(1/60)` w/ 50k entities + nav bucket 8 |
| `slice_ai_combat` | `slice_enemies_step_64h_8t_boss` | `5.5407 µs` | **`5.6240 µs`** | `5.7435 µs` | `SliceEnemies::step` (64 Husks + 8 Turrets + Boss + `FlowQuery`) |
| `slice_ai_combat` | `slice_world_step_tick_combat` | `11.009 µs` | **`11.103 µs`** | `11.206 µs` | `SliceWorld::step_tick` (Player + Hitscan BVH + Director + 64H/8T/Boss + ~1.8k Bullets + Hash + UI) |
| `slice_ai_combat` | `slice_world_plus_nav_step_tick_combat` | `13.889 µs` | **`14.093 µs`** | `14.310 µs` | `SliceWorld::step_tick` + `NavWorld::step_tick` (Arena C + Door D open) |

### 2.2 `sim_gate_02` (`cargo bench --locked -p gerry-sim --bench sim_gate_02`)

Settings: `warm_up_time = 800 ms`, `measurement_time = 3 s`, `sample_size = 40`.

| Group | Benchmark | Lower Bound | Median / Mean Est. | Upper Bound | Notes |
| --- | --- | --- | --- | --- | --- |
| `gate_02_engine_sim_50k` | `full_60hz_sim_tick_and_cull_50k` | `288.76 µs` | **`305.14 µs`** | `332.25 µs` | 10k Rapier + 40k AoSoA SIMD + 200 acoustic rays + 6-plane SIMD cull |
| `gate_02_engine_sim_50k` | `even_120hz_cull_and_nlerp_only_50k` | `205.39 µs` | **`208.87 µs`** | `212.36 µs` | Display-only `sim_step_frame(0.0)` 6-plane SIMD cull + `nlerp` compact |

*(Note: Criterion compared against an older cached baseline in `C:\.cargo-target\criterion` and flagged `+70.81%..+148.82%` / `+23.54%..+27.32%` vs that prior run; `README.md` recorded `223.8 µs` and `168.6 µs` from an earlier release benchmark.)*

---

## 3. Navigation Zig-Zag & Path-Length Baseline (10 Deterministic Maps)

Measured via `cargo test -p gerry-sim --test nav_zigzag_baseline -- --nocapture` (`0.10s`):

- **`cell_m`**: Discrete cell-hop path length following `NavFieldSolver::front_flow(0)` cell-by-cell from start cell to goal cell.
- **`cont_m`**: Continuous `0.25 * cell_m` step integration sampling `NavWorld::sample_flow(0, x, z)`.
- **`oct_m`**: True 8-neighbor octile shortest grid distance (Dijkstra with corner-cutting guard matching `generate_flow_scalar_ref`).
- **`euc_m`**: Straight-line Euclidean distance `hypot(dx, dz)`.
- **`turns` / `turn_rad`**: Number of flow direction transitions and cumulative heading change in radians during the continuous walk.

| Map | Grid | Cell (m) | `cell_m` | `cont_m` | `oct_m` | `euc_m` | `cell/oct` | `cont/oct` | `cont/euc` | Steps | Turns | `turn_rad` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `open` | 64×64 | 1.00 | 46.627 | 46.627 | 46.627 | 43.081 | 1.0000 | 1.0000 | **1.0823** | 184 | 1 | 0.785 |
| `corridor` | 64×64 | 1.00 | 51.828 | 51.828 | 51.828 | 51.039 | 1.0000 | 1.0000 | **1.0155** | 205 | 1 | 0.785 |
| `l_bend` | 64×64 | 1.00 | 69.657 | 69.657 | 69.657 | 50.912 | 1.0000 | 1.0000 | **1.3682** | 276 | 3 | 2.356 |
| `u_trap` | 64×64 | 1.00 | 48.627 | 46.889 | 48.627 | 18.000 | 1.0000 | 0.9643 | **2.6050** | 185 | 4 | 3.927 |
| `multi_pillar` | 64×64 | 1.00 | 62.326 | 62.326 | 61.740 | 59.666 | **1.0095** | **1.0095** | **1.0446** | 247 | 3 | 2.356 |
| `narrow_doorway` | 64×64 | 1.00 | 56.083 | 56.083 | 56.083 | 54.037 | 1.0000 | 1.0000 | **1.0379** | 222 | 3 | 2.356 |
| `staggered_blocks` | 64×64 | 1.00 | 152.569 | 149.267 | 152.569 | 62.482 | 1.0000 | 0.9784 | **2.3890** | 595 | 13 | 13.352 |
| `diagonal_gap` | 64×64 | 1.00 | 64.385 | 64.385 | 64.385 | 50.912 | 1.0000 | 1.0000 | **1.2646** | 255 | 3 | 2.356 |
| `foundry_slice_layout` | 104×132 | 0.50 | 71.577 | 71.132 | 71.577 | 44.045 | 1.0000 | 0.9938 | **1.6150** | 565 | 9 | 7.069 |
| `256x256_maze` | 256×256 | 1.00 | 4174.782 | 3987.025 | 4174.783 | 350.725 | 1.0000 | 0.9550 | **11.3680** | 15946 | 1047 | 993.529 |

### Key Baseline Takeaways

1. **8-Direction Quantization Dogleg (`open` map)**: Even with zero obstacles, 4-neighbor BFS + 8-heading flow produces a 45° diagonal + East dogleg (`46.627 m` vs `43.081 m` Euclidean, **`+8.23%`** inflation) instead of straight any-angle steering.
2. **4-Neighbor BFS Metric Distortion (`multi_pillar`)**: Unit-cost 4-neighbor BFS treats diagonal traversal as Manhattan `2` instead of `sqrt(2)`, producing a longer discrete grid path around obstacles than true octile Dijkstra (`cell/oct = 1.0095`).
3. **Corner-Cutting Artifact vs High Turn Count**: Continuous flow stepping transitions immediately upon entering a new cell boundary (making `cont_m` `0.6%–4.5%` shorter than cell-center Dijkstra on `u_trap`, `staggered_blocks`, `foundry_slice_layout`, and `256x256_maze`), while still incurring `9` discrete turns (`7.069 rad`) on the Foundry slice and `1,047` turns (`993.529 rad`) across the 256×256 maze.
4. **Slice AI Combat Headroom**: Current hardcoded `SliceEnemies::step` (64 Husks O(N²) + 8 Turrets + Boss) takes **`5.62 µs`**, and full `SliceWorld::step_tick + NavWorld::step_tick` takes **`14.09 µs`** (`< 0.1%` of the 16.67 ms 60 Hz frame budget).
