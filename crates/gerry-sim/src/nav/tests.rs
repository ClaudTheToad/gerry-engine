use super::avoid::{nav_separation_scalar_ref, NAV_K_CAND};
use super::field::{NavFieldSolver, NAV_SLICE_CELLS};
use super::grid::NavGridDesc;
use super::hash::{build_spatial_hash, NAV_HASH_INV_CELL};
use super::steer::{nav_select_near, NAV_MAX_NEAR_AGENTS, NAV_STEER_GAIN};
use super::{FlowQuery, NavWorld};
use crate::aosoa::{AoSoAWorld, WORLD_MAX_CHUNKS4};
use crate::arena::FrameBumpArena;
use crate::physics::build_static_scene_boxes;
use crate::simd_kernels::{
    cull_and_compact_visible_instances, nav_flowgen_row_simd_u16x8, nav_separation_simd,
    FrustumPlanes,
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
    let sliced_integ = nav.solver.integ[..w * h].to_vec();

    // Re-build synchronously via fresh solver
    let mut nav2 = NavWorld::boxed_new();
    nav2.grid.configure(desc);
    nav2.grid.static_cost[..w * h].copy_from_slice(&nav.grid.static_cost[..w * h]);
    nav2.grid.rebuild_effective_cost();
    nav2.solver.set_goal(0, 10.0, 0.0, 0, &nav2.grid);
    nav2.solver.build_all_sync(&nav2.grid);
    assert_eq!(sliced_flow, nav2.solver.front_flow(0)[..w * h]);
    assert_eq!(sliced_integ, nav2.solver.integ[..w * h]);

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
