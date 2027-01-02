# `gerry-engine`

Unified Rust facade crate for **Gerry Engine** (`v0.6.6`), re-exporting cross-layer binary ABI contracts (`gerry-abi`), the `#![no_std]` `#![forbid(unsafe_code)]` optimization core (`gerry-polish`), the AoSoA + Rapier/Parry simulation engine (`gerry-sim`), and the `#![no_std]` 3D spatial audio DSP engine (`gerry-audio-dsp`) behind a single dependency with unified feature flags and zero symbol or panic-handler collisions.

## Installation

```toml
[dependencies]
gerry-engine = "0.6.6"
```

Or enable only the subsystems you need:

```toml
# Pure #![no_std] ABI types only
gerry-engine = { version = "0.6.6", default-features = false, features = ["abi"] }

# Deterministic 2D simulation + 3D spatial audio with IMA-ADPCM encoder
gerry-engine = { version = "0.6.6", default-features = false, features = ["abi", "sim", "audio", "dim2", "deterministic", "audio-encoder"] }
```

## Feature Flags

| Feature | Default | Description |
| :--- | :--- | :--- |
| `abi` | Yes | Re-exports `gerry_abi` as `gerry_engine::abi` (`#![no_std]` cross-layer binary ABI structs and constants). |
| `sim` | Yes | Re-exports `gerry_sim` as `gerry_engine::sim` (AoSoA ECS, Rapier/Parry physics, flow-field nav, AI director, VAT animation, acoustic occlusion). Requires `dim3` or `dim2`. |
| `audio` | Yes | Re-exports `gerry_audio_dsp` as `gerry_engine::audio` (and `AudioDsp` at crate root on non-`wasm32`) with `c-abi` disabled (no `dsp_*` `#[no_mangle]` exports or `#[panic_handler]` collisions) and `audio-procedural-bank` enabled. |
| `dim3` | Yes | Enables 3D physics/BVH backend (`rapier3d` / `parry3d`) when `sim` is active. |
| `dim2` | No | Enables 2D physics/BVH backend (`rapier2d` / `parry2d`) when `sim` is active (use `--no-default-features --features abi,sim,audio,dim2` for pure 2D builds). |
| `vertical-slice` | No | Enables the built-in `"THE VAULT DOOR"` vertical slice (`SliceWorld`, implies `dim3`). |
| `deterministic` | No | Enables `glam/libm`, `glam/scalar-math`, and Rapier/Parry `enhanced-determinism` on `gerry-sim`. |
| `relaxed-simd` | No | Enables presentation-only FMA culling kernels in `gerry-sim`. |
| `audio-procedural-bank` | Via `audio` | Populates built-in procedural SFX/VO/Music/Ambience assets (`0..=7`) on `AudioDsp::new()`. |
| `audio-slab-mib-16` | No | Shrinks the audio sample slab from `56 MiB` to `16 MiB` for memory-constrained targets. |
| `audio-encoder` | No | Exposes `encode_ima_adpcm_block_64`, `IMA_ADPCM_BLOCK_BYTES`, and `IMA_ADPCM_BLOCK_FRAMES`. |

## Module Layout & Symbol Isolation

- `gerry_engine::abi` — re-exports `gerry_abi`.
- `gerry_engine::polish` — re-exports `gerry_polish` (`#![no_std]` `#![forbid(unsafe_code)]` warmup DAG, 256-bucket SSE LOD, `2Q-SIEVE!` residency planner, and adaptive quality governor; `PolishWorld` is also re-exported at root and in `prelude` when `sim` is active).
- `gerry_engine::sim` — re-exports `gerry_sim` (compiled with `default-features = false` + selected dimension/determinism flags).
- `gerry_engine::audio` — re-exports `gerry_audio_dsp` with `c-abi` **disabled**, preventing duplicate `#[panic_handler]` errors and avoiding raw `dsp_*` global `#[no_mangle]` symbol exports. Use `gerry_engine::AudioDsp` (`prelude::AudioDsp`) on native hosts, or depend directly on `gerry-audio-dsp` when compiling the standalone AudioWorklet `.wasm` `cdylib`.
- `gerry_engine::prelude` — ergonomic imports for core ABI structs, `WorldSimulation`, `AoSoAWorld`, `DefaultPhysicsBackend`, `AudioDsp`, and crate metadata (`VERSION`, `LICENSE`, `active_features()`).

> **Target Note (`wasm32-unknown-unknown`)**: `gerry-engine` compiles cleanly on `wasm32-unknown-unknown` with `abi`, `sim` (`dim3` or `dim2`), `vertical-slice`, `deterministic`, and `relaxed-simd` (`--no-default-features --features abi,sim,dim3`). Enabling `audio` on `wasm32-unknown-unknown` via the facade is unsupported because `gerry-audio-dsp` builds both `cdylib` and `rlib` targets as `#![no_std]` (`c-abi` supplies the `cdylib` `#[panic_handler]` for standalone AudioWorklet builds, which would collide with `std` when linked alongside `gerry-sim`).

## Quick Example

```rust,no_run
use gerry_engine::prelude::*;

fn main() {
    let caps = active_features();
    assert!(caps.abi && caps.sim && caps.audio);

    let mut dsp = AudioDsp::new(48_000.0);
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();
    let mut sim = WorldSimulation::new(DefaultPhysicsBackend::new());

    let boxes = build_static_scene_boxes();
    let mut render_header = RenderFrameHeader::zeroed();
    let mut render_instances =
        vec![RenderInstanceRecord::identity(); gerry_engine::abi::RENDER_MAX_INSTANCES]
            .into_boxed_slice();
    let mut render_buckets =
        [RenderBucketDescriptor::zeroed(); gerry_engine::abi::RENDER_MAX_BUCKETS];
    let mut audio_outbox =
        [AudioCommandPacket::nop(); gerry_engine::abi::AUDIO_WASM_INBOX_CAPACITY];

    let instances_arr: &mut [RenderInstanceRecord; gerry_engine::abi::RENDER_MAX_INSTANCES] =
        (&mut *render_instances).try_into().unwrap();

    sim.init_world(
        &boxes,
        None,
        &mut aosoa,
        &mut arena,
        &mut render_header,
        instances_arr,
        &mut render_buckets,
        &mut audio_outbox,
        gerry_engine::abi::SIM_WASM_MEMORY_PAGES,
    );

    let initial_packets = sim.acoustics.outbox_len() as usize;
    dsp.process_quantum(&audio_outbox[..initial_packets]);

    let mut input = InputFrameState::zeroed();
    let packet_count = sim.step_frame(
        FIXED_DT_F32,
        &mut input,
        &mut aosoa,
        &mut arena,
        &mut render_header,
        instances_arr,
        &mut render_buckets,
        &mut audio_outbox,
        gerry_engine::abi::SIM_WASM_MEMORY_PAGES,
    );

    dsp.process_quantum(&audio_outbox[..packet_count as usize]);
}
```

## MSRV

Minimum Supported Rust Version: **1.90.0** (`edition = "2021"`).

## License

Licensed under **MIT** ([`LICENSE`](../../LICENSE)).
