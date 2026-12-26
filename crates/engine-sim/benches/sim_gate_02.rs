//! Gate 0.2 — Falsifiable Native Criterion Micro-Benchmark Harness (`crates/engine-sim`).
//!
//! Workload:
//! - `50,000` AoSoA dynamic entities (`10,000` `rapier3d 0.36.1` rigid bodies with `<= 2,200`
//!   awake colliding + `40,000` `simd128` ballistic/crowd entities)
//! - `200` 5-ray `parry3d::Bvh` acoustic occlusion rays across `64` spatial voice slots
//! - 6-plane Gribb-Hartmann SIMD frustum culling + lazy `nlerp` compaction into `32` draw buckets.

use criterion::{criterion_group, criterion_main, Criterion};
use engine_sim::{sim_init, sim_step_frame, sim_visible_instance_count};
use std::hint::black_box;
use std::time::Duration;

fn bench_gate_02_50k_world(c: &mut Criterion) {
    sim_init();
    // Warm up 5 ticks so broadphase BVH and persistent islands settle into steady active state
    for _ in 0..5 {
        let _ = sim_step_frame(1.0 / 60.0);
    }

    let mut group = c.benchmark_group("gate_02_engine_sim_50k");
    group.warm_up_time(Duration::from_millis(800));
    group.measurement_time(Duration::from_secs(3));
    group.sample_size(40);

    // 1. Full 60 Hz Sim Tick (Rapier 10k + AoSoA SIMD 40k + 200 Acoustic Rays + 6-Plane SIMD Cull/Compact)
    group.bench_function("full_60hz_sim_tick_and_cull_50k", |b| {
        b.iter(|| {
            let pkts = sim_step_frame(black_box(1.0 / 60.0));
            black_box((pkts, sim_visible_instance_count()))
        });
    });

    // 2. Even 120 Hz Interpolation-Only Display Frame (`0` physics ticks, SIMD 6-Plane Cull + `nlerp` Compact)
    group.bench_function("even_120hz_cull_and_nlerp_only_50k", |b| {
        b.iter(|| {
            // `0.0001s` keeps accumulator < `1/60s` across iterations, measuring pure presentation pass
            let pkts = sim_step_frame(black_box(0.0));
            black_box((pkts, sim_visible_instance_count()))
        });
    });

    group.finish();
}

criterion_group!(benches, bench_gate_02_50k_world);
criterion_main!(benches);
