//! Gate 0.3 — Navigation, Slice AI Combat & StaticScene Acoustic Criterion Micro-Benchmark Suite (`crates/gerry-sim`).

use criterion::{criterion_group, criterion_main, Criterion};
use gerry_abi::{
    AiBudgetConfig, GameEventBuffer, AI_AGENT_FLAG_ALERTS_SQUAD, AI_AGENT_FLAG_NAV,
    AI_AGENT_FLAG_USES_ATTACK_TOKENS, AI_BRAIN_BEHAVIOR_TREE, AI_BRAIN_CROWD_FSM, AI_BRAIN_UTILITY,
    AI_LOD_AUTO, AI_LOD_FULL, AI_RELATION_HOSTILE, AI_TACTICAL_QUERY_COVER,
};
#[cfg(feature = "vertical-slice")]
use gerry_abi::{
    AudioCommandPacket, GameUiStateBuffer, InputFrameState, SliceStateHeader,
    AUDIO_WASM_INBOX_CAPACITY, SLICE_PHASE_BOSS_WARDEN,
};
use gerry_sim::acoustics::probe_5ray_cross_aperture;
#[cfg(feature = "vertical-slice")]
use gerry_sim::acoustics::AcousticScheduler;
use gerry_sim::ai::AiWorld;
use gerry_sim::aosoa::AoSoAWorld;
use gerry_sim::arena::FrameBumpArena;
use gerry_sim::nav::avoid::nav_separation;
use gerry_sim::nav::field::NavFieldSolver;
use gerry_sim::nav::grid::NavGridDesc;
use gerry_sim::nav::hash::build_spatial_hash;
use gerry_sim::nav::steer::{nav_select_near, NAV_MAX_NEAR_AGENTS};
use gerry_sim::nav::NavWorld;
use gerry_sim::physics::{build_static_scene_boxes, DefaultPhysicsBackend, PhysicsBackend};
use gerry_sim::simd_kernels::{nav_flowgen_row_simd_i32x4, step_tier_b_nav_entities_simd};
#[cfg(feature = "vertical-slice")]
use gerry_sim::slice::bullets::SliceBullets;
#[cfg(feature = "vertical-slice")]
use gerry_sim::slice::enemies::SliceEnemies;
#[cfg(feature = "vertical-slice")]
use gerry_sim::slice::level::{
    build_slice_static_scene, SLICE_DOOR_GROUP_ID, SLICE_SOLID_CELL_M, SLICE_SOLID_H,
    SLICE_SOLID_ORIGIN, SLICE_SOLID_W,
};
#[cfg(feature = "vertical-slice")]
use gerry_sim::slice::SliceWorld;
use gerry_sim::static_scene::StaticScene;
use gerry_sim::{
    sim_init, sim_nav_assign_bucket, sim_nav_configure, sim_nav_set_goal, sim_step_frame,
    sim_visible_instance_count,
};
use glam::Vec3;
use std::hint::black_box;
use std::time::Duration;
#[cfg(feature = "vertical-slice")]
use std::time::Instant;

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
        let integ = &nav.solver.integ32[..256 * 256];
        b.iter(|| {
            for iz in 1..255 {
                nav_flowgen_row_simd_i32x4(cost, integ, &mut out, 256, iz);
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

#[cfg(feature = "vertical-slice")]
fn bench_slice_ai_combat(c: &mut Criterion) {
    use gerry_abi::ACTION_PRIMARY_FIRE;
    use gerry_sim::nav::grid::{NAV_DEFAULT_INFLATE_M, NAV_MASK_DEFAULT};

    let mut group = c.benchmark_group("slice_ai_combat");
    group.warm_up_time(Duration::from_millis(600));
    group.measurement_time(Duration::from_secs(3));
    group.sample_size(40);

    // 1. Pure SliceEnemies::step combat tick (64 Husks + 8 Spiral Turrets + Warden Boss + Nav flow)
    {
        let slice_scene = build_slice_static_scene();
        let mut phys = DefaultPhysicsBackend::new();
        phys.init_static_scene_with_capacity(&slice_scene, 32);
        phys.set_static_group_enabled(SLICE_DOOR_GROUP_ID, false, 0);

        let mut aosoa = AoSoAWorld::boxed_initialized();
        let mut nav = NavWorld::boxed_new();
        nav.grid.configure(NavGridDesc {
            origin: SLICE_SOLID_ORIGIN,
            cell_m: SLICE_SOLID_CELL_M,
            w: SLICE_SOLID_W,
            h: SLICE_SOLID_H,
            y_lo: 0.05,
            y_hi: 2.2,
            inflate_m: NAV_DEFAULT_INFLATE_M,
            flags_mask: NAV_MASK_DEFAULT,
        });
        nav.grid.bake_static(phys.static_scene_mut());
        let player_pos = [6.0f32, 1.6, -3.0];
        nav.solver
            .set_goal(0, player_pos[0], player_pos[2], 1, &nav.grid);
        nav.solver.build_all_sync(&nav.grid);

        let mut bullets = SliceBullets::new(1, phys.static_scene());
        let mut enemies = SliceEnemies::new(1, &mut aosoa);
        enemies.spawn_wave1(&mut aosoa, None, None);
        enemies.spawn_wave2(&mut aosoa, None, None);
        enemies.activate_boss(&mut aosoa, None);
        let init_husks = enemies.husks;

        group.bench_function("slice_enemies_step_64h_8t_boss", |b| {
            b.iter_custom(|iters| {
                const CHUNK: u64 = 120;
                let mut total = Duration::ZERO;
                let mut rem = iters;
                while rem > 0 {
                    let n = rem.min(CHUNK);
                    enemies.husks = init_husks;
                    if bullets.alive_count > 0 {
                        bullets.cancel_in_radius(&mut aosoa, [0.0; 3], 1.0e6);
                    }
                    let t0 = Instant::now();
                    for t in 0..n {
                        let sum = enemies.step(
                            1.0 / 60.0,
                            8100 + t as u32,
                            player_pos,
                            [0.0; 3],
                            true,
                            phys.static_scene(),
                            Some(&*nav),
                            None,
                            &mut aosoa,
                            &mut bullets,
                        );
                        black_box((sum.melee_damage, bullets.alive_count));
                    }
                    total += t0.elapsed();
                    rem -= n;
                }
                total
            });
        });
    }

    // 2. Full SliceWorld::step_tick combat tick (Player + Weapon + Director + 64H/8T/Boss + Bullets + Hash)
    {
        let slice_scene = build_slice_static_scene();
        let mut phys = DefaultPhysicsBackend::new();
        phys.init_static_scene_with_capacity(&slice_scene, 32);
        let mut aosoa = AoSoAWorld::boxed_initialized();
        let mut arena = FrameBumpArena::boxed_zeroed();
        let mut acoustics = AcousticScheduler::new();
        let mut nav = NavWorld::boxed_new();
        let mut ai = AiWorld::boxed_with_budget(AiBudgetConfig::balanced(), 2026);
        let mut outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];

        let mut slice = SliceWorld::boxed_new(
            1,
            2026,
            &mut aosoa,
            &mut phys,
            &mut acoustics,
            Some(&mut nav),
            Some(&mut ai),
            &mut outbox,
            Vec3::new(6.0, 1.6, -3.0),
        );
        phys.set_static_group_enabled(SLICE_DOOR_GROUP_ID, false, 0);
        nav.on_group_set(phys.static_scene_mut());
        nav.solver.set_goal(0, 6.0, -3.0, 1, &nav.grid);
        nav.solver.build_all_sync(&nav.grid);

        slice.director.door_open = true;
        slice.director.door_progress = 1.0;
        slice.director.phase = SLICE_PHASE_BOSS_WARDEN;
        slice.director.wave = 3;
        slice.director.tick = 8100;
        slice.player.pos = [6.0, 1.6, -3.0];
        slice.player.prev_pos = [6.0, 1.6, -3.0];
        slice
            .enemies
            .spawn_wave1(&mut aosoa, Some(&mut ai), Some(&mut nav));
        slice
            .enemies
            .spawn_wave2(&mut aosoa, Some(&mut ai), Some(&mut nav));
        slice.enemies.activate_boss(&mut aosoa, Some(&mut ai));

        let init_husks = slice.enemies.husks;
        let init_turrets = slice.enemies.turrets;
        let init_boss = slice.enemies.boss;

        let mut input = InputFrameState::zeroed();
        input.buttons_held = 1u64 << ACTION_PRIMARY_FIRE;
        let mut events = Box::new(GameEventBuffer::zeroed());
        let mut hdr = SliceStateHeader::zeroed();
        let mut ui = GameUiStateBuffer::zeroed();
        let yaw_east = -core::f32::consts::FRAC_PI_2;
        let budget = ai.budget;

        // Warm up bullets to steady-state density (~1,800 live bullets at TTL=180)
        for frame in 0..180u32 {
            events.header.count = 0;
            arena.reset();
            slice.player.hp = 100.0;
            slice.director.tick = 8100;
            slice.enemies.husks = init_husks;
            slice.enemies.turrets = init_turrets;
            slice.enemies.boss = init_boss;
            slice.step_tick(
                1.0 / 60.0,
                &input,
                0,
                yaw_east,
                0.0,
                0,
                frame,
                &mut aosoa,
                &mut arena,
                &mut phys,
                &mut acoustics,
                Some(&mut nav),
                Some(&mut ai),
                budget,
                &mut outbox,
                Some(&mut events),
                None,
                &mut hdr,
                &mut ui,
            );
        }

        group.bench_function("slice_world_step_tick_combat", |b| {
            b.iter_custom(|iters| {
                const CHUNK: u64 = 120;
                let mut total = Duration::ZERO;
                let mut rem = iters;
                while rem > 0 {
                    let n = rem.min(CHUNK);
                    slice.director.tick = 8100;
                    slice.director.phase = SLICE_PHASE_BOSS_WARDEN;
                    slice.player.hp = 100.0;
                    slice.player.pos = [6.0, 1.6, -3.0];
                    slice.player.prev_pos = [6.0, 1.6, -3.0];
                    slice.enemies.husks = init_husks;
                    slice.enemies.turrets = init_turrets;
                    slice.enemies.boss = init_boss;
                    let t0 = Instant::now();
                    for f in 0..n {
                        events.header.count = 0;
                        arena.reset();
                        slice.step_tick(
                            1.0 / 60.0,
                            &input,
                            0,
                            yaw_east,
                            0.0,
                            0,
                            f as u32,
                            &mut aosoa,
                            &mut arena,
                            &mut phys,
                            &mut acoustics,
                            Some(&mut nav),
                            Some(&mut ai),
                            budget,
                            &mut outbox,
                            Some(&mut events),
                            None,
                            &mut hdr,
                            &mut ui,
                        );
                        black_box(slice.state_hash);
                    }
                    total += t0.elapsed();
                    rem -= n;
                }
                total
            });
        });

        group.bench_function("slice_world_plus_nav_step_tick_combat", |b| {
            b.iter_custom(|iters| {
                const CHUNK: u64 = 120;
                let mut total = Duration::ZERO;
                let mut rem = iters;
                while rem > 0 {
                    let n = rem.min(CHUNK);
                    slice.director.tick = 8100;
                    slice.director.phase = SLICE_PHASE_BOSS_WARDEN;
                    slice.player.hp = 100.0;
                    slice.player.pos = [6.0, 1.6, -3.0];
                    slice.player.prev_pos = [6.0, 1.6, -3.0];
                    slice.enemies.husks = init_husks;
                    slice.enemies.turrets = init_turrets;
                    slice.enemies.boss = init_boss;
                    let t0 = Instant::now();
                    for f in 0..n {
                        events.header.count = 0;
                        arena.reset();
                        slice.step_tick(
                            1.0 / 60.0,
                            &input,
                            0,
                            yaw_east,
                            0.0,
                            0,
                            f as u32,
                            &mut aosoa,
                            &mut arena,
                            &mut phys,
                            &mut acoustics,
                            Some(&mut nav),
                            Some(&mut ai),
                            budget,
                            &mut outbox,
                            Some(&mut events),
                            None,
                            &mut hdr,
                            &mut ui,
                        );
                        black_box((slice.state_hash, nav.stats().cells_expanded));
                    }
                    total += t0.elapsed();
                    rem -= n;
                }
                total
            });
        });
    }

    group.finish();
}

#[cfg(not(feature = "vertical-slice"))]
fn bench_slice_ai_combat(_c: &mut Criterion) {}

struct AiCrowdBenchEnv {
    scene: StaticScene,
    aosoa: Box<AoSoAWorld>,
    arena: Box<FrameBumpArena>,
    nav: Box<NavWorld>,
    ai: Box<AiWorld>,
    events: Box<GameEventBuffer>,
}

fn setup_ai_crowd_bench(budget: AiBudgetConfig, agent_count: u32) -> AiCrowdBenchEnv {
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let mut aosoa = AoSoAWorld::boxed_initialized();
    let arena = FrameBumpArena::boxed_zeroed();
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.bake_static(&mut scene);
    nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
    nav.solver.build_all_sync(&nav.grid);

    let mut ai = AiWorld::boxed_with_budget(budget, 42);
    ai.factions.set_relation(1, 0, AI_RELATION_HOSTILE, true);
    aosoa.spawn_entity_at(
        0,
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
        1.0,
        0.5,
        [0.0; 3],
        0.0,
        0,
        false,
    );
    ai.factions.mark_targetable(0, 0, true, 1.0);

    for i in 100..(100 + agent_count) {
        let local = i - 100;
        let angle = (local as f32) * 2.399_963_1;
        let r = 8.0 + ((local % 80) as f32) * 0.75;
        let pos = [angle.cos() * r, 1.0, angle.sin() * r];
        aosoa.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            0.55,
            1.15,
            [0.0; 3],
            0.0,
            8,
            true,
        );
        ai.set_agent(
            i,
            0,
            Some(AI_BRAIN_CROWD_FSM),
            1,
            AI_LOD_AUTO,
            AI_AGENT_FLAG_NAV,
            pos,
            0.0,
        );
    }
    let events = Box::new(GameEventBuffer::zeroed());
    AiCrowdBenchEnv {
        scene,
        aosoa,
        arena,
        nav,
        ai,
        events,
    }
}

fn bench_ai_gate_04(c: &mut Criterion) {
    let mut group = c.benchmark_group("ai_gate_04");
    group.warm_up_time(Duration::from_millis(600));
    group.measurement_time(Duration::from_secs(3));
    group.sample_size(40);

    // 1. 10k Crowd under Mobile budget
    {
        let mut mobile_10k = AiBudgetConfig::mobile();
        mobile_10k.max_agents = 10_000;
        let AiCrowdBenchEnv {
            mut scene,
            mut aosoa,
            mut arena,
            mut nav,
            mut ai,
            mut events,
        } = setup_ai_crowd_bench(mobile_10k, 10_000);
        let mut tick = 0u32;
        group.bench_function("ai_step_10k_crowd_mobile", |b| {
            b.iter(|| {
                arena.reset();
                events.header.count = 0;
                nav.step_tick_with_budget(
                    &mut scene,
                    &mut aosoa,
                    &mut arena,
                    tick,
                    1.0 / 60.0,
                    true,
                    Some([0.0, 0.0]),
                    ai.budget.nav_slice_cells,
                    ai.budget.avoid_max_near,
                    ai.budget.avoid_k_cand,
                );
                ai.step_tick(
                    &scene,
                    Some(&mut nav),
                    &mut aosoa,
                    &mut arena,
                    None,
                    Some(&mut events),
                    None,
                    [0.0, 1.0, 0.0],
                    1.0 / 60.0,
                    tick,
                    tick,
                );
                tick = tick.wrapping_add(1);
                black_box(ai.stats().thinks_this_tick)
            });
        });
    }

    // 2. 10k Crowd under Ultra budget
    {
        let AiCrowdBenchEnv {
            mut scene,
            mut aosoa,
            mut arena,
            mut nav,
            mut ai,
            mut events,
        } = setup_ai_crowd_bench(AiBudgetConfig::ultra(), 10_000);
        let mut tick = 0u32;
        group.bench_function("ai_step_10k_crowd_ultra", |b| {
            b.iter(|| {
                arena.reset();
                events.header.count = 0;
                nav.step_tick_with_budget(
                    &mut scene,
                    &mut aosoa,
                    &mut arena,
                    tick,
                    1.0 / 60.0,
                    true,
                    Some([0.0, 0.0]),
                    ai.budget.nav_slice_cells,
                    ai.budget.avoid_max_near,
                    ai.budget.avoid_k_cand,
                );
                ai.step_tick(
                    &scene,
                    Some(&mut nav),
                    &mut aosoa,
                    &mut arena,
                    None,
                    Some(&mut events),
                    None,
                    [0.0, 1.0, 0.0],
                    1.0 / 60.0,
                    tick,
                    tick,
                );
                tick = tick.wrapping_add(1);
                black_box(ai.stats().thinks_this_tick)
            });
        });
    }

    // 2b. 50k Crowd under Ultra budget
    {
        let AiCrowdBenchEnv {
            mut scene,
            mut aosoa,
            mut arena,
            mut nav,
            mut ai,
            mut events,
        } = setup_ai_crowd_bench(AiBudgetConfig::ultra(), 50_000);
        let mut tick = 0u32;
        group.bench_function("ai_step_50k_crowd_ultra", |b| {
            b.iter(|| {
                arena.reset();
                events.header.count = 0;
                nav.step_tick_with_budget(
                    &mut scene,
                    &mut aosoa,
                    &mut arena,
                    tick,
                    1.0 / 60.0,
                    true,
                    Some([0.0, 0.0]),
                    ai.budget.nav_slice_cells,
                    ai.budget.avoid_max_near,
                    ai.budget.avoid_k_cand,
                );
                ai.step_tick(
                    &scene,
                    Some(&mut nav),
                    &mut aosoa,
                    &mut arena,
                    None,
                    Some(&mut events),
                    None,
                    [0.0, 1.0, 0.0],
                    1.0 / 60.0,
                    tick,
                    tick,
                );
                tick = tick.wrapping_add(1);
                black_box(ai.stats().thinks_this_tick)
            });
        });
    }

    // 3. 200 Rich Agents with full 3-stage BVH perception, A*/Theta*, tactical queries & ORCA-lite
    {
        let boxes = build_static_scene_boxes();
        let mut scene = StaticScene::from_default_boxes(&boxes);
        let mut aosoa = AoSoAWorld::boxed_initialized();
        let mut arena = FrameBumpArena::boxed_zeroed();
        let mut nav = NavWorld::boxed_new();
        nav.grid.configure(NavGridDesc::default_stress());
        nav.grid.bake_static(&mut scene);
        nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
        nav.solver.build_all_sync(&nav.grid);

        let mut ai = AiWorld::boxed_with_budget(AiBudgetConfig::ultra(), 777);
        ai.factions.set_relation(1, 0, AI_RELATION_HOSTILE, true);
        for tid in 0..8u32 {
            let ang = (tid as f32) * core::f32::consts::FRAC_PI_4;
            let pos = [ang.cos() * 10.0, 1.0, ang.sin() * 10.0];
            aosoa.spawn_entity_at(
                tid,
                pos,
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [0.0; 3],
                0.0,
                0,
                false,
            );
            ai.factions.mark_targetable(tid, 0, true, 1.0);
        }
        for i in 100..300u32 {
            let local = i - 100;
            let ang = (local as f32) * 2.399_963_1;
            let r = 16.0 + ((local % 20) as f32) * 1.4;
            let pos = [ang.cos() * r, 1.0, ang.sin() * r];
            aosoa.spawn_entity_at(
                i,
                pos,
                [0.0, 0.0, 0.0, 1.0],
                0.65,
                1.25,
                [0.0; 3],
                0.0,
                8,
                true,
            );
            let brain = if (i & 1) == 0 {
                AI_BRAIN_BEHAVIOR_TREE
            } else {
                AI_BRAIN_UTILITY
            };
            let arch = if (i & 1) == 0 { 3 } else { 2 };
            ai.set_agent(
                i,
                arch,
                Some(brain),
                1,
                AI_LOD_FULL as u16,
                AI_AGENT_FLAG_NAV | AI_AGENT_FLAG_USES_ATTACK_TOKENS | AI_AGENT_FLAG_ALERTS_SQUAD,
                pos,
                45.0,
            );
            ai.request_astar_path(i, [0.0, 0.0]);
        }
        let mut events = Box::new(GameEventBuffer::zeroed());
        let mut tick = 0u32;
        group.bench_function("ai_step_200_rich_full_perception_astar_orca", |b| {
            b.iter(|| {
                arena.reset();
                events.header.count = 0;
                if tick.is_multiple_of(8) {
                    let qid = 100 + (tick % 200);
                    ai.request_astar_path(qid, [0.0, 0.0]);
                    ai.request_tactical_query(
                        qid,
                        AI_TACTICAL_QUERY_COVER,
                        [0.0, 1.0, 0.0],
                        18.0,
                        tick,
                    );
                }
                ai.step_tick(
                    &scene,
                    Some(&mut nav),
                    &mut aosoa,
                    &mut arena,
                    None,
                    Some(&mut events),
                    None,
                    [0.0, 1.0, 0.0],
                    1.0 / 60.0,
                    tick,
                    tick,
                );
                tick = tick.wrapping_add(1);
                black_box((
                    ai.stats().los_rays_this_tick,
                    ai.stats().astar_expansions_this_tick,
                ))
            });
        });
    }

    group.finish();
}

criterion_group!(
    benches,
    bench_nav_gate_03,
    bench_slice_ai_combat,
    bench_ai_gate_04
);
criterion_main!(benches);
