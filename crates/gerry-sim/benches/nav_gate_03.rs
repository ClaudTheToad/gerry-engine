//! Gate 0.3 — Navigation & StaticScene Acoustic Criterion Micro-Benchmark Suite (`crates/gerry-sim`).
//!
//! Includes a compile-clean `#[cfg(test)]` smoke harness until `Cargo.toml` wires `harness = false`.

#![cfg_attr(test, allow(dead_code, unused_imports))]

use criterion::{criterion_group, criterion_main, Criterion};
use gerry_sim::acoustics::probe_5ray_cross_aperture;
use gerry_sim::aosoa::AoSoAWorld;
use gerry_sim::arena::FrameBumpArena;
use gerry_sim::nav::avoid::{nav_separation, NAV_K_CAND};
use gerry_sim::nav::field::NavFieldSolver;
use gerry_sim::nav::grid::NavGridDesc;
use gerry_sim::nav::hash::{build_spatial_hash, NAV_HASH_INV_CELL};
use gerry_sim::nav::steer::{nav_select_near, NAV_MAX_NEAR_AGENTS};
use gerry_sim::nav::NavWorld;
use gerry_sim::physics::{build_static_scene_boxes, DefaultPhysicsBackend, PhysicsBackend};
use gerry_sim::simd_kernels::{nav_flowgen_row_simd_u16x8, step_tier_b_nav_entities_simd};
use gerry_sim::static_scene::StaticScene;
use gerry_sim::{
    sim_init, sim_nav_assign_bucket, sim_nav_configure, sim_nav_set_goal, sim_step_frame,
    sim_visible_instance_count,
};
use glam::Vec3;
use std::hint::black_box;
use std::time::Duration;

fn setup_40k_nav_bench() -> (
    StaticScene,
    Box<AoSoAWorld>,
    Box<FrameBumpArena>,
    Box<NavWorld>,
) {
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let mut world = AoSoAWorld::boxed_initialized();
    let arena = FrameBumpArena::boxed_zeroed();
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.bake_static(&mut scene);
    nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
    nav.solver.build_all_sync(&nav.grid);

    for i in 10_000..42_000u32 {
        let local = i - 10_000;
        let angle = (local as f32) * 2.399_963_1;
        let r = 6.0 + ((local % 64) as f32) * 0.9;
        world.spawn_entity_at(
            i,
            [angle.cos() * r, 1.0, angle.sin() * r],
            [0.0, 0.0, 0.0, 1.0],
            0.55,
            1.15,
            [0.0; 3],
            0.0,
            8,
            true,
        );
        world.mask_tier_b_crowd.insert(i);
        nav.assign_entity(i, 0, 6.0);
    }
    (scene, world, arena, nav)
}

fn bench_nav_gate_03(c: &mut Criterion) {
    let (mut scene, mut world, mut arena, mut nav) = setup_40k_nav_bench();
    let mut near = vec![0u32; NAV_MAX_NEAR_AGENTS];
    let (chunk_cnt, n_agents) = nav_select_near(
        &world,
        &nav.agents,
        [0.0, 0.0],
        38.0,
        [0, 2],
        NAV_MAX_NEAR_AGENTS,
        &mut near,
    );

    let mut group = c.benchmark_group("nav_gate_03");
    group.warm_up_time(Duration::from_millis(600));
    group.measurement_time(Duration::from_secs(3));
    group.sample_size(40);

    group.bench_function("nav_tick_40k_hunt", |b| {
        let mut tick = 0u32;
        b.iter(|| {
            arena.reset();
            nav.step_tick(&mut scene, &mut world, &mut arena, tick, 1.0 / 60.0, true);
            step_tier_b_nav_entities_simd(&mut world, 1.0 / 60.0);
            tick = tick.wrapping_add(1);
            black_box(nav.stats().hash_candidates)
        });
    });

    group.bench_function("nav_bfs_full_65k", |b| {
        b.iter(|| {
            nav.solver.set_goal(1, 10.0, -10.0, 0, &nav.grid);
            nav.solver.build_all_sync(&nav.grid);
            black_box(nav.slot_is_ready_smoke())
        });
    });

    group.bench_function("nav_flowgen_65k", |b| {
        let mut out = vec![0u8; 256 * 256];
        let cost = &nav.grid.cost[..256 * 256];
        let integ = &nav.solver.integ[..256 * 256];
        b.iter(|| {
            for iz in 1..255 {
                nav_flowgen_row_simd_u16x8(cost, integ, &mut out, 256, iz);
            }
            black_box(out[256 + 1])
        });
    });

    group.bench_function("nav_hash_4096", |b| {
        b.iter(|| {
            arena.reset();
            let h = build_spatial_hash(
                &mut arena,
                &world,
                &near[..chunk_cnt],
                n_agents,
                [0.0, 0.0],
                [0, 2],
            );
            black_box(h.map(|v| v.count))
        });
    });

    group.bench_function("nav_sep_1024", |b| {
        arena.reset();
        let h = build_spatial_hash(
            &mut arena,
            &world,
            &near[..chunk_cnt.min(256)],
            n_agents.min(1024),
            [0.0, 0.0],
            [0, 2],
        )
        .unwrap();
        let mut tick = 0u32;
        b.iter(|| {
            let cands = nav_separation(
                &mut world,
                &near[..chunk_cnt.min(256)],
                &h,
                tick,
                1.0 / 60.0,
                [0, 2],
            );
            tick = tick.wrapping_add(1);
            black_box(cands)
        });
    });

    group.bench_function("acoustic_static_scene", |b| {
        let mut backend = DefaultPhysicsBackend::new();
        backend.init_static_scene(&scene);
        b.iter(|| {
            let r = probe_5ray_cross_aperture(
                &backend,
                black_box(Vec3::new(0.0, 2.0, 0.0)),
                black_box(Vec3::new(30.0, 2.0, -30.0)),
            );
            black_box(r.occlusion)
        });
    });

    sim_init();
    sim_nav_configure(-128.0, -128.0, 1.0, 256, 256);
    sim_nav_set_goal(0, 0.0, 0.0, 0);
    sim_nav_assign_bucket(8, 0, 6.0);
    group.bench_function("full_60hz_sim_tick_and_cull_50k_nav", |b| {
        b.iter(|| {
            let pkts = sim_step_frame(black_box(1.0 / 60.0));
            black_box((pkts, sim_visible_instance_count()))
        });
    });

    group.finish();
}

trait SlotReadyExt {
    fn slot_is_ready_smoke(&self) -> bool;
}
impl SlotReadyExt for NavWorld {
    fn slot_is_ready_smoke(&self) -> bool {
        gerry_sim::nav::FlowQuery::slot_is_ready(self, 0)
    }
}
impl SlotReadyExt for NavFieldSolver {
    fn slot_is_ready_smoke(&self) -> bool {
        self.jobs[1].ready
    }
}

#[cfg(not(test))]
criterion_group!(benches, bench_nav_gate_03);
#[cfg(not(test))]
criterion_main!(benches);

#[cfg(test)]
#[test]
fn nav_gate_03_smoke() {
    let (mut scene, mut world, mut arena, mut nav) = setup_40k_nav_bench();
    arena.reset();
    nav.step_tick(&mut scene, &mut world, &mut arena, 0, 1.0 / 60.0, true);
    assert_eq!(arena.used_bytes(), 0);
    let _ = (NAV_HASH_INV_CELL, NAV_K_CAND);
}
