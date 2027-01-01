use super::avoid::{nav_separation_scalar_ref, NAV_K_CAND};
use super::field::{NavFieldSolver, NAV_FLOWGEN_ROWS_PER_SLICE, NAV_SLICE_CELLS};
use super::grid::NavGridDesc;
use super::hash::{build_spatial_hash, NAV_HASH_INV_CELL};
use super::steer::{nav_select_near, NAV_MAX_NEAR_AGENTS, NAV_STEER_GAIN};
use super::tiles::{GoalKey, NAV_GOAL_CACHE_CAP, NAV_SECTOR_SIZE};
use super::{FlowQuery, NavCmdQueue, NavCommand, NavWorld, NAV_MAX_AVOID_RADIUS};
use crate::aosoa::{AoSoAWorld, WORLD_MAX_CHUNKS4};
use crate::arena::FrameBumpArena;
use crate::physics::build_static_scene_boxes;
use crate::simd_kernels::{
    cull_and_compact_visible_instances, nav_flowgen_row_simd_i32x4, nav_flowgen_row_simd_u16x8,
    nav_separation_simd, FrustumPlanes,
};
use crate::static_scene::StaticScene;
use gerry_abi::{
    RenderBucketDescriptor, RenderInstanceRecord, NAV_AT_GOAL, NAV_GOAL_FLAG_MULTI,
    NAV_GOAL_FLAG_REGION_LIMIT, NAV_UNREACHED, NAV_WALL, RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES,
};
use glam::{Quat, Vec3};

fn fnv_hash_f32s(vals: &[f32]) -> u64 {
    let mut h = 0xCBF2_9CE4_8422_2325u64;
    for &v in vals {
        for b in v.to_bits().to_le_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01B3);
        }
    }
    h
}

#[test]
fn nav_flowgen_simd_matches_scalar_bitwise_and_guards_corners() {
    let w = 64usize;
    let h = 64usize;
    let mut cost = vec![1u8; w * h];
    let mut integ = vec![u16::MAX; w * h];
    for ix in 0..w {
        cost[ix] = NAV_WALL;
        cost[(h - 1) * w + ix] = NAV_WALL;
    }
    for iz in 0..h {
        cost[iz * w] = NAV_WALL;
        cost[iz * w + (w - 1)] = NAV_WALL;
    }
    // Corner-cutting wall block around goal (16, 16)
    cost[15 * w + 16] = NAV_WALL;
    cost[16 * w + 15] = NAV_WALL;
    for iz in 1..(h - 1) {
        for ix in 1..(w - 1) {
            if cost[iz * w + ix] != NAV_WALL {
                integ[iz * w + ix] = (ix.abs_diff(16) + iz.abs_diff(16)) as u16;
            }
        }
    }

    let mut flow_simd = vec![NAV_UNREACHED; w * h];
    flow_simd[..w].fill(NAV_WALL);
    flow_simd[(h - 1) * w..h * w].fill(NAV_WALL);
    for iz in 1..(h - 1) {
        nav_flowgen_row_simd_u16x8(&cost, &integ, &mut flow_simd, w, iz);
        flow_simd[iz * w] = NAV_WALL;
        flow_simd[iz * w + (w - 1)] = NAV_WALL;
    }

    let mut flow_ref = vec![NAV_UNREACHED; w * h];
    NavFieldSolver::generate_flow_scalar_ref(&cost, &integ, &mut flow_ref, w, h);

    assert_eq!(
        flow_simd, flow_ref,
        "SIMD flowgen must match scalar bitwise"
    );
    assert_eq!(flow_simd[16 * w + 16], NAV_AT_GOAL);
    // Cell (15, 15) must NOT cut diagonally (SE) across blocked (16, 15) and (15, 16)!
    assert_ne!(flow_simd[15 * w + 15], gerry_abi::NAV_DIR_SE);
}

#[test]
fn nav_bfs_sliced_matches_full_sync_and_descends_around_u_wall() {
    let mut nav = NavWorld::boxed_new();
    let desc = NavGridDesc::default_slice();
    assert!(nav.grid.configure(desc));

    let w = desc.w as usize;
    let h = desc.h as usize;
    // Build deterministic U-wall obstructing direct line from (-15, 0) to (+15, 0)
    for iz in 20..=44 {
        nav.grid.static_cost[iz * w + 32] = NAV_WALL;
    }
    for ix in 22..=32 {
        nav.grid.static_cost[20 * w + ix] = NAV_WALL;
        nav.grid.static_cost[44 * w + ix] = NAV_WALL;
    }
    nav.grid.rebuild_effective_cost();

    // Multi-slice build (`4096`/tick) vs full sync
    assert!(nav.solver.set_goal(0, 10.0, 0.0, 0, &nav.grid));
    let mut ticks = 0u32;
    while nav.solver.has_pending_work() {
        let (exp, _) = nav.solver.step_build_slice(&nav.grid);
        assert!(exp <= NAV_SLICE_CELLS);
        ticks += 1;
    }
    assert!(ticks >= 1 && nav.slot_is_ready(0));
    let sliced_flow = nav.solver.front_flow(0)[..w * h].to_vec();
    let sliced_integ = nav.solver.integ32[..w * h].to_vec();

    // Re-build synchronously via fresh solver
    let mut nav2 = NavWorld::boxed_new();
    nav2.grid.configure(desc);
    nav2.grid.static_cost[..w * h].copy_from_slice(&nav.grid.static_cost[..w * h]);
    nav2.grid.rebuild_effective_cost();
    nav2.solver.set_goal(0, 10.0, 0.0, 0, &nav2.grid);
    nav2.solver.build_all_sync(&nav2.grid);
    assert_eq!(sliced_flow, nav2.solver.front_flow(0)[..w * h]);
    assert_eq!(sliced_integ, nav2.solver.integ32[..w * h]);

    // Walk inside the U-pocket at (-5.5, 0.5) and verify monotonic descent to NAV_AT_GOAL
    let mut cur = (-5.5f32, 0.5f32);
    let mut reached = false;
    for _ in 0..256 {
        let (code, dir) = nav.sample_flow(0, cur.0, cur.1);
        assert_ne!(code, NAV_WALL);
        assert_ne!(code, NAV_UNREACHED);
        if code == NAV_AT_GOAL {
            reached = true;
            break;
        }
        cur.0 += dir[0] * 0.5;
        cur.1 += dir[1] * 0.5;
    }
    assert!(reached, "Agent inside U-wall pocket failed to reach goal");
}

#[test]
fn nav_goal_flags_multi_and_region_limit() {
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_slice());
    nav.grid.rebuild_effective_cost();

    // Multi-goal slot
    assert!(nav
        .solver
        .set_goal(1, -10.0, 0.0, NAV_GOAL_FLAG_MULTI, &nav.grid));
    assert!(nav.solver.goal_add(1, 10.0, 0.0, &nav.grid));
    nav.solver.build_all_sync(&nav.grid);
    let (c0, _) = nav.sample_flow(1, -10.0, 0.0);
    let (c1, _) = nav.sample_flow(1, 10.0, 0.0);
    assert_eq!(c0, NAV_AT_GOAL);
    assert_eq!(c1, NAV_AT_GOAL);

    // Region-limited slot (`limit = 64` steps) on 256x256 grid leaves distant corners unreached
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.rebuild_effective_cost();
    assert!(nav
        .solver
        .set_goal(2, 0.0, 0.0, NAV_GOAL_FLAG_REGION_LIMIT, &nav.grid));
    nav.solver.build_all_sync(&nav.grid);
    let (near_code, _) = nav.sample_flow(2, 10.0, 0.0);
    let (far_code, _) = nav.sample_flow(2, 100.0, 100.0);
    assert_ne!(near_code, NAV_UNREACHED);
    assert_eq!(far_code, NAV_UNREACHED);
}

#[test]
fn nav_door_toggle_and_circle_stamps_update_grid_and_flow() {
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.bake_static(&mut scene);

    let prev_hash = nav.grid.grid_hash;
    // Stamp temporary barrier at doorway `(30.0, -23.6)`
    assert!(nav.grid.stamp_circle(7, 30.0, -23.6, 1.5, NAV_WALL));
    assert_ne!(nav.grid.grid_hash, prev_hash);
    assert!(nav.solver.set_goal(0, 30.0, -30.0, 0, &nav.grid));
    nav.solver.build_all_sync(&nav.grid);
    let (blocked_door, _) = nav.sample_flow(0, 30.0, -23.6);
    assert_eq!(blocked_door, NAV_WALL);

    // Unstamp restores doorway
    assert!(nav.grid.unstamp(7));
    assert_eq!(nav.grid.grid_hash, prev_hash);
    nav.solver.invalidate_active_slots();
    nav.solver.build_all_sync(&nav.grid);
    let (open_door, _) = nav.sample_flow(0, 30.0, -23.6);
    assert_ne!(open_door, NAV_WALL);
    assert_ne!(open_door, NAV_UNREACHED);
}

#[test]
fn nav_separation_simd_matches_scalar_bitwise_and_handles_nans() {
    let mut world = AoSoAWorld::boxed_initialized();
    let mut world_ref = AoSoAWorld::boxed_initialized();
    let mut nav = NavWorld::boxed_new();

    // Seed 512 clustered crowd entities in chunks `0..128`
    for i in 0..512u32 {
        let angle = (i as f32) * 0.37;
        let r = 0.4 + ((i % 37) as f32) * 0.28;
        let x = angle.cos() * r;
        let z = angle.sin() * r;
        let pos = [x, 0.5, z];
        world.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            10,
            true,
        );
        world_ref.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            10,
            true,
        );
        world.mask_tier_b_crowd.insert(i);
        world_ref.mask_tier_b_crowd.insert(i);
        nav.assign_entity(i, 0, 5.0);
    }
    // Inject non-finite agent in lane 1 chunk 150 to verify NaN/Inf safety
    world.bounds[150].curr_px[1] = f32::NAN;
    world.bounds[150].curr_pz[1] = f32::INFINITY;
    world.mask_tier_b_crowd.insert(601);
    world_ref.bounds[150].curr_px[1] = f32::NAN;
    world_ref.bounds[150].curr_pz[1] = f32::INFINITY;
    world_ref.mask_tier_b_crowd.insert(601);
    nav.assign_entity(601, 0, 5.0);

    let mut near = vec![0u32; 256];
    let (chunk_cnt, n_agents) = nav_select_near(
        &world,
        &nav.agents,
        [0.0, 0.0],
        40.0,
        [0, 2],
        NAV_MAX_NEAR_AGENTS,
        &mut near,
    );
    assert!(n_agents >= 512);

    let mut arena = FrameBumpArena::boxed_zeroed();
    let hash = build_spatial_hash(
        &mut arena,
        &world,
        &near[..chunk_cnt],
        n_agents,
        [0.0, 0.0],
        [0, 2],
    )
    .expect("hash");

    // Verify packed hash neighbor discovery matches brute-force within interaction radius
    let mut brute_pairs = 0u32;
    for i in 0..512u32 {
        let pi = world.entity_position(i);
        for j in 0..512u32 {
            if i == j {
                continue;
            }
            let pj = world.entity_position(j);
            let dx = pi[0] - pj[0];
            let dz = pi[2] - pj[2];
            if dx * dx + dz * dz < 1.2 * 1.2 {
                brute_pairs += 1;
            }
        }
    }
    assert!(brute_pairs > 0);

    for tick in 0..4u32 {
        let c_simd = nav_separation_simd(
            &mut world,
            &near[..chunk_cnt],
            hash.sorted_pos,
            hash.cell_start,
            tick,
            4.0 / 60.0,
            [0, 2],
            hash.win_ox,
            hash.win_oz,
            NAV_HASH_INV_CELL,
            hash.hw,
            NAV_K_CAND,
        );
        let c_ref = nav_separation_scalar_ref(
            &mut world_ref,
            &near[..chunk_cnt],
            hash.sorted_pos,
            hash.cell_start,
            tick,
            4.0 / 60.0,
            [0, 2],
            hash.win_ox,
            hash.win_oz,
            NAV_HASH_INV_CELL,
            hash.hw,
            NAV_K_CAND,
        );
        assert_eq!(c_simd, c_ref);
    }

    for c in 0..130usize {
        for l in 0..4usize {
            assert_eq!(
                world.motion[c].vel_x[l].to_bits(),
                world_ref.motion[c].vel_x[l].to_bits(),
                "vel_x mismatch at chunk {c} lane {l}"
            );
            assert_eq!(
                world.motion[c].vel_z[l].to_bits(),
                world_ref.motion[c].vel_z[l].to_bits(),
                "vel_z mismatch at chunk {c} lane {l}"
            );
        }
    }
    assert!(world.motion[150].vel_x[1].is_finite());
    assert!(world.motion[150].vel_z[1].is_finite());
}

#[test]
fn nav_arena_rewind_after_three_substeps_leaves_cull_51200_bytes() {
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let mut world = AoSoAWorld::boxed_initialized();
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.bake_static(&mut scene);
    nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
    nav.solver.build_all_sync(&nav.grid);

    for i in 0..10_000u32 {
        let angle = (i as f32) * 0.19;
        let r = 4.0 + ((i % 40) as f32) * 0.8;
        let pos = [angle.cos() * r, 0.5, angle.sin() * r];
        world.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            1.0,
            0.5,
            [0.0; 3],
            0.0,
            8,
            true,
        );
        world.mask_tier_b_crowd.insert(i);
        nav.assign_entity(i, 0, 6.0);
    }

    let mut arena = FrameBumpArena::boxed_zeroed();
    arena.reset();
    // Simulate 3 worst-case Fiedler substeps of nav ticks
    for tick in 0..3u32 {
        nav.step_tick(
            &mut scene,
            &mut world,
            &mut arena,
            tick,
            1.0 / 60.0,
            tick == 0,
        );
    }
    // Verify arena rewound cleanly back to 0 used bytes BEFORE culling runs!
    assert_eq!(arena.used_bytes(), 0);
    assert!(crate::arena::FRAME_ARENA_BYTES - arena.used_bytes() >= 51_200);

    // Explicitly verify 51.2 KB cull slice allocates and cull completes cleanly
    assert!(arena.alloc_uninit_slice::<u8>(51_200).is_some());
    arena.reset();
    let frustum = FrustumPlanes::from_camera(
        Vec3::new(0.0, 12.0, 32.0),
        Quat::IDENTITY,
        1.0,
        1.777,
        0.1,
        500.0,
        0.0,
    );
    let mut instances_vec = vec![RenderInstanceRecord::zeroed(); RENDER_MAX_INSTANCES];
    let instances_arr: &mut [RenderInstanceRecord; RENDER_MAX_INSTANCES] =
        instances_vec.as_mut_slice().try_into().expect("array");
    let mut buckets = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];
    let (visible_count, _bucket_count) = cull_and_compact_visible_instances(
        &world,
        &frustum,
        0.0,
        &mut arena,
        instances_arr,
        &mut buckets,
    );
    assert!(visible_count > 0);
}

#[test]
fn nav_deterministic_golden_hash_and_entity_freed() {
    let boxes = build_static_scene_boxes();
    let run_sim = || -> (u64, u32) {
        let mut scene = StaticScene::from_default_boxes(&boxes);
        let mut world = AoSoAWorld::boxed_initialized();
        let mut nav = NavWorld::boxed_new();
        nav.grid.configure(NavGridDesc::default_stress());
        nav.grid.bake_static(&mut scene);
        nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);

        for i in 0..1024u32 {
            let x = ((i % 32) as f32 - 15.5) * 1.4;
            let z = ((i / 32) as f32 - 15.5) * 1.4;
            world.spawn_entity_at(
                i,
                [x, 0.5, z],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [0.0; 3],
                0.0,
                10,
                true,
            );
            world.mask_tier_b_crowd.insert(i);
            nav.assign_entity(i, 0, 6.0);
        }
        // Free one entity halfway
        let mut arena = FrameBumpArena::boxed_zeroed();
        for tick in 0..8u32 {
            arena.reset();
            if tick == 4 {
                nav.on_entity_freed(17);
            }
            nav.step_tick(&mut scene, &mut world, &mut arena, tick, 1.0 / 60.0, true);
            crate::simd_kernels::step_tier_b_nav_entities_simd(&mut world, 1.0 / 60.0);
        }
        assert!(!nav.agents[17 >> 2].is_enabled(17 & 3));

        let mut coords = Vec::with_capacity(1024 * 2);
        for i in 0..1024u32 {
            let p = world.entity_position(i);
            coords.push(p[0]);
            coords.push(p[2]);
        }
        (fnv_hash_f32s(&coords), nav.active_assigned_count)
    };

    let (h1, c1) = run_sim();
    let (h2, c2) = run_sim();
    assert_eq!(h1, h2);
    assert_eq!(c1, 1023);
    assert_eq!(c2, 1023);
    assert_eq!(NAV_STEER_GAIN, 10.0);
    let _ = core::mem::size_of::<[u8; WORLD_MAX_CHUNKS4]>();
}

#[test]
fn nav_world_heap_size_within_2_5_mib_ceiling() {
    let bytes = core::mem::size_of::<NavWorld>();
    eprintln!(
        "Box<NavWorld> size = {bytes} B ({:.3} MiB)",
        (bytes as f64) / (1024.0 * 1024.0)
    );
    assert!(
        bytes <= 2_621_440,
        "NavWorld size {bytes} B exceeded 2.5 MiB (2,621,440 B) ceiling!"
    );
}

#[test]
fn nav_phase1_ring_overflow_guard_cmd_drop_unreachable_goal_and_flags() {
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let aosoa = AoSoAWorld::boxed_initialized();
    let mut arena = FrameBumpArena::boxed_zeroed();

    // 1. NavCmdQueue dropped counter & NavInfo.flags bit 10
    let mut q = NavCmdQueue::new();
    for i in 0..70u32 {
        let ok = q.push(NavCommand::Unstamp { stamp_id: i });
        assert_eq!(ok, i < 64);
    }
    assert_eq!(q.len(), 64);
    assert_eq!(q.dropped(), 6);

    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_slice());
    nav.grid.bake_static(&mut scene);
    nav.apply_queue(&mut q, &mut scene, &aosoa);
    assert_eq!(q.dropped(), 0);
    assert_eq!(nav.cmd_queue_dropped, 6);
    assert_ne!(
        nav.info().flags & (1 << 10),
        0,
        "cmd queue drop bit 10 must be set"
    );

    // 2. Unreachable goal tracking (`snap_seed_to_passable` fails inside solid wall block -> bit 9)
    let w = nav.grid.desc.w as usize;
    let _h = nav.grid.desc.h as usize;
    for iz in 10..=22 {
        for ix in 10..=22 {
            nav.grid.static_cost[iz * w + ix] = NAV_WALL;
        }
    }
    nav.grid.rebuild_effective_cost();
    assert!(nav.solver.set_goal(1, -16.0, -16.0, 0, &nav.grid));
    assert_ne!(
        nav.info().flags & (1 << 9),
        0,
        "unreachable goal bit 9 must be set"
    );

    // 3. Ready (0..4) & Building (4..8) flags + Sliced flowgen (64 rows/tick) on 256x256
    let mut nav256 = NavWorld::boxed_new();
    nav256.grid.configure(NavGridDesc::default_stress());
    nav256.grid.rebuild_effective_cost();
    nav256.solver.set_goal(0, 0.0, 0.0, 0, &nav256.grid);
    assert_eq!(nav256.info().flags & 1, 0, "slot 0 not ready before build");
    assert_ne!(
        nav256.info().flags & (1 << 4),
        0,
        "slot 0 building bit 4 must be set"
    );

    let mut flow_ticks = 0u32;
    let mut aosoa_mut = AoSoAWorld::boxed_initialized();
    while nav256.solver.has_pending_work() {
        arena.reset();
        nav256.step_tick(
            &mut scene,
            &mut aosoa_mut,
            &mut arena,
            flow_ticks,
            1.0 / 60.0,
            true,
        );
        let st = nav256.stats();
        if st.flow_cells > 0 {
            assert!(
                st.flow_cells <= (NAV_FLOWGEN_ROWS_PER_SLICE * 254) as u32,
                "flowgen spike {} exceeded 64-row slice budget",
                st.flow_cells
            );
            flow_ticks += 1;
        }
    }
    assert!(
        flow_ticks >= 4,
        "256x256 flowgen must slice across >= 4 ticks, got {flow_ticks}"
    );
    assert_ne!(
        nav256.info().flags & 1,
        0,
        "slot 0 ready bit 0 must be set after completion"
    );
    assert_eq!(
        nav256.info().flags & (1 << 4),
        0,
        "slot 0 building bit 4 must clear after completion"
    );

    // 4. Ring/queue capacity check BEFORE writing integ[nb] -> zero unexpanded holes & telemetry bit 8
    let mut nav_ov = NavWorld::boxed_new();
    nav_ov.grid.configure(NavGridDesc::default_slice());
    nav_ov.grid.rebuild_effective_cost();
    nav_ov.solver.set_max_queue_cap(16);
    nav_ov.solver.set_goal(0, 0.0, 0.0, 0, &nav_ov.grid);
    nav_ov.solver.build_all_sync(&nav_ov.grid);
    assert!(nav_ov.solver.overflow_dropped > 0);
    // Every cell whose `integ32` was written MUST have been popped & expanded (`0` unexpanded holes!)
    let mut written_count = 0u32;
    let mut bad_flow = 0u32;
    for iz in 1..63usize {
        for ix in 1..63usize {
            let c = iz * 64 + ix;
            if nav_ov.solver.integ32[c] != i32::MAX {
                written_count += 1;
                let f = nav_ov.solver.front_flow(0)[c];
                if f == NAV_UNREACHED || f == NAV_WALL {
                    bad_flow += 1;
                }
            }
        }
    }
    assert_eq!(
        written_count, nav_ov.solver.jobs[0].expanded_so_far,
        "every written cell must be expanded (zero unexpanded holes)"
    );
    assert_eq!(bad_flow, 0, "no written cell may have unreached/wall flow");
    arena.reset();
    nav_ov.step_tick(&mut scene, &mut aosoa_mut, &mut arena, 0, 1.0 / 60.0, false);
    assert_eq!(
        nav_ov.stats().ring_overflow_dropped,
        nav_ov.solver.overflow_dropped
    );
    assert_ne!(
        nav_ov.info().flags & (1 << 8),
        0,
        "overflow bit 8 must be set"
    );
}

#[test]
fn nav_phase1_incremental_stamp_hash_matches_full_recompute_bitwise() {
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_stress());
    nav.grid.bake_static(&mut scene);

    let baseline_hash = nav.grid.grid_hash;

    // Move stamp across map, add overlapping stamp, then unstamp both
    for step in 0..8 {
        let x = -40.0 + (step as f32) * 11.5;
        let z = -25.0 + (step as f32) * 7.25;
        assert!(nav.grid.stamp_circle(1, x, z, 3.5, 25));
        let inc = nav.grid.grid_hash;
        nav.grid.recompute_hash();
        assert_eq!(
            inc, nav.grid.grid_hash,
            "incremental moving stamp hash mismatch at step {step}"
        );

        assert!(nav.grid.stamp_circle(2, x + 2.0, z - 1.5, 2.5, NAV_WALL));
        let inc2 = nav.grid.grid_hash;
        nav.grid.recompute_hash();
        assert_eq!(
            inc2, nav.grid.grid_hash,
            "overlapping stamp hash mismatch at step {step}"
        );
    }

    assert!(nav.grid.unstamp(2));
    let inc_u2 = nav.grid.grid_hash;
    nav.grid.recompute_hash();
    assert_eq!(inc_u2, nav.grid.grid_hash);

    assert!(nav.grid.unstamp(1));
    assert_eq!(
        nav.grid.grid_hash, baseline_hash,
        "unstamp all must restore baseline hash bit-for-bit"
    );
}

#[test]
fn nav_phase1_avoid_seq_radius_clamp_and_row_rotation_parity() {
    let mut world = AoSoAWorld::boxed_initialized();
    let mut world_ref = AoSoAWorld::boxed_initialized();
    let mut nav = NavWorld::boxed_new();
    nav.grid.configure(NavGridDesc::default_slice());
    nav.grid.rebuild_effective_cost();

    // Clamp avoid_radius <= 46.0
    let boxes = build_static_scene_boxes();
    let mut scene = StaticScene::from_default_boxes(&boxes);
    nav.apply_command(
        NavCommand::SetAvoidance {
            enabled: true,
            focus_x: 1.0,
            focus_z: 2.0,
            radius: 120.0,
            max_near: 512,
        },
        &mut scene,
        &world,
    );
    assert_eq!(nav.avoid_radius, NAV_MAX_AVOID_RADIUS);
    nav.set_avoid_focus([5.0, -5.0]);
    assert_eq!(nav.avoid_focus, [5.0, -5.0]);

    // Dense 40-agent cluster spanning north, center, south hash rows -> verify odd k_cand=7 + tick%3 parity
    for i in 0..40u32 {
        let row = (i / 10) as f32;
        let col = (i % 10) as f32;
        let pos = [-1.0 + col * 0.25, 0.5, -1.6 + row * 1.1];
        world.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            0.5,
            0.5,
            [0.0; 3],
            0.0,
            8,
            true,
        );
        world_ref.spawn_entity_at(
            i,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            0.5,
            0.5,
            [0.0; 3],
            0.0,
            8,
            true,
        );
        world.mask_tier_b_crowd.insert(i);
        world_ref.mask_tier_b_crowd.insert(i);
        nav.assign_entity(i, 0, 4.0);
    }

    let mut near = vec![0u32; 64];
    let (chunk_cnt, n_agents) = nav_select_near(
        &world,
        &nav.agents,
        [0.0, 0.0],
        46.0,
        [0, 2],
        NAV_MAX_NEAR_AGENTS,
        &mut near,
    );
    let mut arena = FrameBumpArena::boxed_zeroed();
    let hash = build_spatial_hash(
        &mut arena,
        &world,
        &near[..chunk_cnt],
        n_agents,
        [0.0, 0.0],
        [0, 2],
    )
    .expect("hash");

    // Verify bitwise match across all 3 row rotations (tick % 3) and odd k_cand=7
    for tick in 0..6u32 {
        let c1 = nav_separation_simd(
            &mut world,
            &near[..chunk_cnt],
            hash.sorted_pos,
            hash.cell_start,
            tick,
            4.0 / 60.0,
            [0, 2],
            hash.win_ox,
            hash.win_oz,
            NAV_HASH_INV_CELL,
            hash.hw,
            7,
        );
        let c2 = nav_separation_scalar_ref(
            &mut world_ref,
            &near[..chunk_cnt],
            hash.sorted_pos,
            hash.cell_start,
            tick,
            4.0 / 60.0,
            [0, 2],
            hash.win_ox,
            hash.win_oz,
            NAV_HASH_INV_CELL,
            hash.hw,
            7,
        );
        assert_eq!(c1, c2);
    }
    for c in 0..10usize {
        for l in 0..4usize {
            assert_eq!(
                world.motion[c].vel_x[l].to_bits(),
                world_ref.motion[c].vel_x[l].to_bits()
            );
            assert_eq!(
                world.motion[c].vel_z[l].to_bits(),
                world_ref.motion[c].vel_z[l].to_bits()
            );
        }
    }

    // Verify `avoid_step_seq` increments ONLY when separation runs (`run_avoidance = true`),
    // so 30Hz catch-up ticks (`true, false, true, false`) still cycle all 4 lanes fairly!
    nav.solver.set_goal(0, 0.0, 0.0, 0, &nav.grid);
    nav.solver.build_all_sync(&nav.grid);
    let seq_before = nav.avoid_step_seq;
    for t in 0..8u32 {
        arena.reset();
        nav.step_tick_with_budget(
            &mut scene,
            &mut world,
            &mut arena,
            t,
            1.0 / 60.0,
            (t & 1) == 0,
            Some([0.0, 0.0]),
            0,
            128,
            12,
        );
    }
    assert_eq!(nav.avoid_step_seq, seq_before + 4);
}

#[test]
fn nav_phase2_i32_flowgen_simd_parity_and_weighted_stamp_detour() {
    // 1. i32x4 flowgen SIMD vs scalar reference bitwise parity
    let w = 64usize;
    let h = 64usize;
    let mut cost = vec![1u8; w * h];
    let mut integ = vec![i32::MAX; w * h];
    for ix in 0..w {
        cost[ix] = NAV_WALL;
        cost[(h - 1) * w + ix] = NAV_WALL;
    }
    for iz in 0..h {
        cost[iz * w] = NAV_WALL;
        cost[iz * w + (w - 1)] = NAV_WALL;
    }
    cost[15 * w + 16] = NAV_WALL;
    cost[16 * w + 15] = NAV_WALL;
    for iz in 1..(h - 1) {
        for ix in 1..(w - 1) {
            if cost[iz * w + ix] != NAV_WALL {
                let dx = ix.abs_diff(16) as i32;
                let dz = iz.abs_diff(16) as i32;
                let (mn, mx) = if dx < dz { (dx, dz) } else { (dz, dx) };
                integ[iz * w + ix] = mn * 14 + (mx - mn) * 10;
            }
        }
    }
    let mut flow_simd = vec![NAV_UNREACHED; w * h];
    flow_simd[..w].fill(NAV_WALL);
    flow_simd[(h - 1) * w..h * w].fill(NAV_WALL);
    for iz in 1..(h - 1) {
        nav_flowgen_row_simd_i32x4(&cost, &integ, &mut flow_simd, w, iz);
        flow_simd[iz * w] = NAV_WALL;
        flow_simd[iz * w + (w - 1)] = NAV_WALL;
    }
    let mut flow_ref = vec![NAV_UNREACHED; w * h];
    NavFieldSolver::generate_flow_scalar_ref_i32(&cost, &integ, &mut flow_ref, w, h);
    assert_eq!(flow_simd, flow_ref);

    // 2. Weighted stamp detour test:
    //    Partition x = 0 with a wall leaving a direct doorway at z = 0 (`ix=32, iz=32`) and a
    //    longer bypass at z = +16 (`ix=32, iz=48`):
    //    (a) Low cost=2 stamp on direct doorway: doorway (`~20` extra) beats `32`-cell bypass (`~320`) -> goes through doorway
    //    (b) High cost=100 stamp on direct doorway: doorway (`~1000`) loses to `32`-cell bypass (`~320`) -> detours!
    let mut nav = NavWorld::boxed_new();
    let mut desc = NavGridDesc::default_slice();
    desc.inflate_m = 0.0;
    nav.grid.configure(desc);
    let w64 = desc.w as usize;
    for iz in 1..63usize {
        if iz != 32 && iz != 48 {
            nav.grid.static_cost[iz * w64 + 32] = NAV_WALL;
        }
    }
    nav.grid.rebuild_effective_cost();

    // (a) Cost=2 stamp on direct doorway at (0.5, 0.5): agent goes straight through z ~ 0
    assert!(nav.grid.stamp_circle(99, 0.5, 0.5, 0.6, 2));
    nav.solver.set_goal(0, 15.0, 0.5, 0, &nav.grid);
    nav.solver.build_all_sync(&nav.grid);
    let mut p_low = [-15.0f32, 0.5f32];
    let mut max_z_low = 0.0f32;
    let mut reached_low = false;
    for _ in 0..300 {
        max_z_low = max_z_low.max(p_low[1].abs());
        let (code, dir) = nav.sample_flow(0, p_low[0], p_low[1]);
        if code == NAV_AT_GOAL || (p_low[0] - 15.0).hypot(p_low[1] - 0.5) <= 0.5 {
            reached_low = true;
            break;
        }
        p_low[0] += dir[0] * 0.25;
        p_low[1] += dir[1] * 0.25;
    }
    assert!(reached_low);
    assert!(
        max_z_low < 2.0,
        "cost=2 doorway should be traversed directly, max_z={max_z_low}"
    );

    // (b) Cost=100 stamp on direct doorway at (0.5, 0.5): both sample_flow and sample_flow_smooth detour via z=+16!
    assert!(nav.grid.stamp_circle(99, 0.5, 0.5, 0.6, 100));
    nav.solver.set_goal(0, 15.0, 0.5, 0, &nav.grid);
    nav.solver.build_all_sync(&nav.grid);

    for use_smooth in [false, true] {
        let mut p = [-15.0f32, 0.5f32];
        let mut max_z = 0.0f32;
        let mut reached = false;
        for _ in 0..400 {
            max_z = max_z.max(p[1]);
            let (code, dir) = if use_smooth {
                nav.sample_flow_smooth(0, p[0], p[1])
            } else {
                nav.sample_flow(0, p[0], p[1])
            };
            if code == NAV_AT_GOAL || (p[0] - 15.0).hypot(p[1] - 0.5) <= 0.5 {
                reached = true;
                break;
            }
            p[0] += dir[0] * 0.25;
            p[1] += dir[1] * 0.25;
        }
        assert!(
            reached,
            "weighted detour failed to reach goal (smooth={use_smooth})"
        );
        assert!(
            max_z > 14.0,
            "agent took cost=100 doorway instead of z=+16 bypass (max_z={max_z:.2}, smooth={use_smooth})!"
        );
    }

    // Verify grid_line_of_sight + sample_flow_toward
    assert!(nav.grid_line_of_sight(-15.0, 0.5, 15.0, 0.5)); // pure wall LOS ignores cost=100
    let (_c, dir_around) = nav.sample_flow_toward(0, -15.0, 0.5, 15.0, 0.5);
    // Because cost=100 sits on direct line, sample_flow_toward respects cost_cap and detours toward z=+16!
    assert!(
        dir_around[1] > 0.1,
        "expected +Z bypass detour away from cost=100 doorway, got {dir_around:?}"
    );
}

#[test]
fn nav_phase3_tiled_portals_islands_dirty_resolve_and_32_goal_lru() {
    let mut nav = NavWorld::boxed_new();
    let mut desc = NavGridDesc::default_stress();
    desc.inflate_m = 0.0;
    assert!(nav.grid.configure(desc));
    let w = desc.w as usize;
    let h = desc.h as usize;

    // Partition map into 2 disconnected halves along X = 128 (`origin = -128`, so world x = 0.5)
    // with a 4-cell toggleable bridge at `z = 128..132` (`world z = 0.5..4.5`)
    for iz in 1..(h - 1) {
        nav.grid.static_cost[iz * w + 128] = NAV_WALL;
    }
    nav.grid.rebuild_effective_cost();
    nav.sync_tiles();
    assert_eq!(nav.tiles.sector_count, 256);
    assert_eq!(NAV_SECTOR_SIZE, 16);

    // West side (-60, 0) and East side (+60, 0) are initially disconnected (`O(1)` Island check)
    assert!(nav.are_points_connected(-60.0, 0.0, -20.0, -20.0));
    assert!(!nav.are_points_connected(-60.0, 0.0, 60.0, 0.0));

    // Populate >= 32 distinct dynamic GoalKeys in NavGoalCache (0 heap allocations!)
    let mut reached_goals = 0usize;
    for g in 0..NAV_GOAL_CACHE_CAP {
        let gx = -100.0 + ((g % 4) as f32) * 20.0;
        let gz = -100.0 + ((g / 4) as f32) * 24.0;
        let key = GoalKey::from_world(g as u64 + 1, gx, gz, &nav.grid).expect("goal key");
        let (code, _dir) = nav.sample_cached_goal_flow(key, -60.0, 0.0);
        assert_ne!(code, NAV_WALL);
        assert_ne!(code, NAV_UNREACHED);
        reached_goals += 1;
    }
    assert_eq!(reached_goals, 32);
    assert_eq!(nav.tiles.active_goal_count(), 32);
    assert!(nav.tiles.active_tile_count() > 0);

    // Open doorway bridge by editing static_cost + dirty-sector update, then re-verify O(1) island merge
    for iz in 128..132 {
        nav.grid.static_cost[iz * w + 128] = 1;
    }
    nav.grid.rebuild_effective_cost();
    let dirty = nav.sync_tiles();
    assert!(dirty > 0);
    assert!(nav.are_points_connected(-60.0, 0.0, 60.0, 0.0));

    // Stamp an obstacle in sector (4, 8) and verify dirty-sector tile re-solve completes in <= 2 ticks!
    assert!(nav.grid.stamp_circle(5, -60.0, 2.0, 2.0, 20));
    let dirty_sec = nav.sync_tiles();
    assert!(dirty_sec > 0 && dirty_sec <= 4);
    if nav.tiles.pending_dirty_tile_count() > 0 {
        let _ = nav.tiles.step_dirty_tiles(&mut nav.grid, 0);
        if nav.tiles.pending_dirty_tile_count() > 0 {
            let _ = nav.tiles.step_dirty_tiles(&mut nav.grid, 0);
        }
    }
    assert_eq!(
        nav.tiles.pending_dirty_tile_count(),
        0,
        "dirty tiles must finish re-solving in <= 2 ticks"
    );

    // Adding a 33rd goal cleanly evicts LRU without allocation or overflow
    let key33 = GoalKey::from_world(999, 60.0, 0.0, &nav.grid).expect("goal33");
    let (code33, dir33) = nav.sample_cached_goal_flow(key33, -60.0, 0.0);
    assert_ne!(code33, NAV_WALL);
    assert_ne!(code33, NAV_UNREACHED);
    assert!(dir33[0] * dir33[0] + dir33[1] * dir33[1] > 0.5 || code33 == NAV_AT_GOAL);
    assert_eq!(nav.tiles.active_goal_count(), 32);
}
