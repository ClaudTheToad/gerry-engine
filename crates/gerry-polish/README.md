# `gerry-polish`

Pure-Rust `#![no_std]` `#![forbid(unsafe_code)]` zero-allocation optimization subsystem for **Gerry Engine** (`v0.6.6`).

Zero external dependencies, zero heap containers (`alloc` / `Vec` / `Box` / `HashMap`), zero panics/unwraps, and a fixed `<= 128 KiB` footprint (`PolishWorld`).

## Subsystems

- **`pool`**: Generational `NonZeroU32` `PolishHandle` + `HandlePool`, `DoubleBufferedArena`, and `BatchedMeshGuard` pre-reservation (`1.10x`) & idle optimization math.
- **`warmup`**: Staged 64-job / 16-phase `BootWarmupDag` and 5-stage `PipelineCompileMonitor` (`canvas_2d`, `mesh_load`, `surface_add`, `runtime_draw_miss`, `async_spec`).
- **`lod`**: Meshoptimizer / RTR4 Eq. 19.6 screen-space error (`classify_entity_lod`, `classify_entity_lod_sq`), `20%` hysteresis, `16`-frame staggered phase-stride `SseLodState`, non-colliding `256`-bucket mapping, and 32-bit draw sort keys.
- **`streaming`**: Unified `2Q-SIEVE!` + `DT-SIEVE` GPU VRAM `ResidencyPlanner2QSieve` with watermark hysteresis (`90% -> 78%`), bounded in-flight upload limits, and `3`-frame deferred retirement.
- **`governor`**: Rolling `256`-frame `P50 / P95 / P99 / max` `FrameTelemetryRing` and presentation-only `AdaptiveQualityGovernor` with CPU-bound protection, asymmetric hysteresis, and deterministic locking.

## Features & Target Support

- `default = []`: Strictly `#![no_std]`, compatible with `wasm32-unknown-unknown` and embedded hosts.
- `std`: Optional `std` feature for host test harnesses.
- **MSRV**: Rust `1.90.0` (`edition = "2021"`).

## License

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
