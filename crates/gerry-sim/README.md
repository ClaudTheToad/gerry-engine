# `gerry-sim`

Data-oriented 3D & 2D AoSoA simulation, tiered Rapier (`0.36.1`) & Parry (`0.31.1`) physics, flow-field navigation, scalable AI, SIMD128 / presentation-only relaxed-SIMD frustum culling, and 5-ray BVH acoustic occlusion for **Gerry Engine** (`v0.6.1`).

Built as a zero-glue Wasm `cdylib` (fixed `32.0 MiB` / `512`-page non-shared linear memory, `0` JS imports, `0` steady-state heap allocations) and embeddable Rust `rlib` (`#[cfg(not(target_arch = "wasm32"))]` host lock protected).

## Features

- `dim3` *(default)*: Enables 3D `rapier3d` / `parry3d` physics, spatial BVH queries, and 5-ray acoustic occlusion.
- `vertical-slice` *(default, implies `dim3`)*: Includes the built-in vertical-slice simulation kernel.
- `dim2`: Enables 2D `rapier2d` / `parry2d` physics and XY navigation (`gerry_sim_2d_*.wasm`).
- `deterministic`: Enables `glam/libm`, `glam/scalar-math`, and Rapier/Parry `enhanced-determinism` for cross-platform bit-exact simulation replay.
- `relaxed-simd`: Enables presentation-only `f32x4.relaxed_madd` / `relaxed_nmadd` FMA ops inside frustum culling (verified via `xtask` call-graph policy with `0` relaxed ops in physics, acoustics, AI, or navigation).

## Core Modules

- `aosoa` / `arena` / `hibitset`: `50,000`-entity 2-stream `Chunk4` AoSoA storage, 3-level `HiBitSet64`, and `256 KiB` `FrameBumpArena`.
- `physics` / `static_scene` / `hierarchy`: `10,000` Rapier bodies, `PhysicsQueryBuffer`, `KinematicCharacterController`, `ImpulseJointSet`, `.gcol` static BVH, and `TransformHierarchy`.
- `nav` / `ai`: On-demand zero-alloc `NavWorld` (`1.678 MiB`) with Octile Dijkstra + `16×16` tiled LRU cache and `AiWorld` (`2.60 MiB`) with `64` factions, BVH perception, FSM/BT/Utility brains, `64×64` influence maps, A\*/Theta\*, and Context Steering + ORCA-lite.
- `acoustics` / `anim`: Leaf-ID-filtered 5-ray `parry::Bvh` acoustic obstruction/occlusion and `AnimWorld` VAT clip blending.

## License

Licensed under `CC-BY-4.0` ([Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/)). See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
