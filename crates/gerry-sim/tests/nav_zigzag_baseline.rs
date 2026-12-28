//! Phase 0 Navigation Path-Length & Zig-Zag Baseline (`nav_zigzag_baseline`).
//!
//! Measures discrete cell-hop flow path length and continuous flow-field path length
//! (`NavWorld::sample_flow`) against true 8-neighbor octile shortest grid distance
//! (Dijkstra with corner-cutting guard) and Euclidean straight-line distance across
//! 10 deterministic maps:
//!
//! - `open`
//! - `corridor`
//! - `l_bend`
//! - `u_trap`
//! - `multi_pillar`
//! - `narrow_doorway`
//! - `staggered_blocks`
//! - `diagonal_gap`
//! - `foundry_slice_layout`
//! - `256x256_maze`

use gerry_abi::{NAV_AT_GOAL, NAV_UNREACHED, NAV_WALL};
use gerry_sim::nav::grid::NavGridDesc;
use gerry_sim::nav::{FlowQuery, NavWorld};
use std::cmp::Ordering;
use std::collections::BinaryHeap;

const OCTILE_DIRS: [(isize, isize); 8] = [
    (1, 0),
    (1, 1),
    (0, 1),
    (-1, 1),
    (-1, 0),
    (-1, -1),
    (0, -1),
    (1, -1),
];

#[derive(Copy, Clone, Eq, PartialEq)]
struct DijkstraNode {
    dist_um: u64,
    cell: usize,
}

impl Ord for DijkstraNode {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .dist_um
            .cmp(&self.dist_um)
            .then_with(|| other.cell.cmp(&self.cell))
    }
}

impl PartialOrd for DijkstraNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

struct MapCase {
    name: &'static str,
    nav: Box<NavWorld>,
    start: [f32; 2],
    goal: [f32; 2],
}

#[derive(Clone, Debug)]
struct MapZigzagMetrics {
    name: &'static str,
    grid_w: u16,
    grid_h: u16,
    cell_m: f32,
    cell_flow_m: f64,
    cont_flow_m: f64,
    grid_shortest_m: f64,
    euclidean_m: f64,
    cell_vs_grid: f64,
    cont_vs_grid: f64,
    cont_vs_euclidean: f64,
    steps: u32,
    dir_changes: u32,
    total_turn_rad: f64,
    path_hash: u64,
    reached: bool,
}

#[inline]
fn cell_center_world(nav: &NavWorld, ix: usize, iz: usize) -> [f32; 2] {
    let ox = nav.grid.desc.origin[0];
    let oz = nav.grid.desc.origin[1];
    let cm = nav.grid.desc.cell_m;
    [ox + (ix as f32 + 0.5) * cm, oz + (iz as f32 + 0.5) * cm]
}

fn fnv_mix_f64(h: &mut u64, v: f64) {
    for b in v.to_bits().to_le_bytes() {
        *h ^= b as u64;
        *h = h.wrapping_mul(0x0000_0100_0000_01B3);
    }
}

/// Computes exact 8-neighbor octile shortest path length in meters (with corner-cutting guard
/// matching `NavFieldSolver::generate_flow_scalar_ref`) from `start_world` to `goal_world`.
fn true_octile_shortest_distance_m(
    nav: &NavWorld,
    start_world: [f32; 2],
    goal_world: [f32; 2],
) -> f64 {
    let w = nav.grid.desc.w as usize;
    let h = nav.grid.desc.h as usize;
    let cells = w * h;
    let cost = &nav.grid.cost[..cells];

    let (sx, sz) = nav
        .grid
        .world_to_cell_interior(start_world[0], start_world[1]);
    let (gx, gz) = nav
        .grid
        .world_to_cell_interior(goal_world[0], goal_world[1]);
    let start_c = sz * w + sx;
    let goal_c = gz * w + gx;
    assert_ne!(cost[start_c], NAV_WALL, "start cell is wall");
    assert_ne!(cost[goal_c], NAV_WALL, "goal cell is wall");

    const CARD_UM: u64 = 1_000_000;
    const DIAG_UM: u64 = 1_414_214; // round(sqrt(2) * 1e6)

    let mut dist = vec![u64::MAX; cells];
    let mut heap = BinaryHeap::new();
    dist[goal_c] = 0;
    heap.push(DijkstraNode {
        dist_um: 0,
        cell: goal_c,
    });

    while let Some(DijkstraNode { dist_um, cell }) = heap.pop() {
        if dist_um > dist[cell] {
            continue;
        }
        if cell == start_c {
            break;
        }
        let cx = (cell % w) as isize;
        let cz = (cell / w) as isize;
        for &(dx, dz) in &OCTILE_DIRS {
            let nx = cx + dx;
            let nz = cz + dz;
            if nx <= 0 || nx >= (w as isize - 1) || nz <= 0 || nz >= (h as isize - 1) {
                continue;
            }
            let nb = (nz as usize) * w + (nx as usize);
            if cost[nb] == NAV_WALL {
                continue;
            }
            if dx != 0 && dz != 0 {
                let adj_x = (cz as usize) * w + (nx as usize);
                let adj_z = (nz as usize) * w + (cx as usize);
                if cost[adj_x] == NAV_WALL || cost[adj_z] == NAV_WALL {
                    continue;
                }
            }
            let step_um = if dx != 0 && dz != 0 { DIAG_UM } else { CARD_UM };
            let nd = dist_um + step_um;
            if nd < dist[nb] {
                dist[nb] = nd;
                heap.push(DijkstraNode {
                    dist_um: nd,
                    cell: nb,
                });
            }
        }
    }

    let d_um = dist[start_c];
    assert_ne!(d_um, u64::MAX, "goal unreachable in Dijkstra");
    (d_um as f64 / 1_000_000.0) * (nav.grid.desc.cell_m as f64)
}

/// Walks the discrete `front_flow` grid cell-by-cell from start cell to goal cell.
fn discrete_cell_flow_length_m(nav: &NavWorld, start_world: [f32; 2], goal_world: [f32; 2]) -> f64 {
    let w = nav.grid.desc.w as usize;
    let h = nav.grid.desc.h as usize;
    let flow = nav.solver.front_flow(0);
    let (mut ix, mut iz) = nav
        .grid
        .world_to_cell_interior(start_world[0], start_world[1]);
    let (gx, gz) = nav
        .grid
        .world_to_cell_interior(goal_world[0], goal_world[1]);

    let mut total_cells = 0.0f64;
    let max_hops = w * h;
    for _ in 0..max_hops {
        let code = flow[iz * w + ix];
        if code == NAV_AT_GOAL || (ix == gx && iz == gz) {
            return total_cells * (nav.grid.desc.cell_m as f64);
        }
        assert!(code < 8, "discrete flow hit non-dir code {code}");
        let (dx, dz) = OCTILE_DIRS[code as usize];
        total_cells += if dx != 0 && dz != 0 {
            core::f64::consts::SQRT_2
        } else {
            1.0
        };
        ix = (ix as isize + dx) as usize;
        iz = (iz as isize + dz) as usize;
    }
    panic!("discrete flow exceeded max_hops={max_hops}");
}

fn measure_flow_walk_mode(case: &mut MapCase, smooth: bool) -> MapZigzagMetrics {
    let name = case.name;
    let nav = &mut case.nav;
    let start_world = case.start;
    let goal_world = case.goal;

    assert!(nav
        .solver
        .set_goal(0, goal_world[0], goal_world[1], 0, &nav.grid));
    nav.solver.build_all_sync(&nav.grid);
    assert!(nav.slot_is_ready(0), "{name}: flow slot 0 not ready");

    let grid_shortest_m = true_octile_shortest_distance_m(nav, start_world, goal_world);
    let cell_flow_m = discrete_cell_flow_length_m(nav, start_world, goal_world);
    let euclidean_m =
        ((goal_world[0] - start_world[0]) as f64).hypot((goal_world[1] - start_world[1]) as f64);

    let cell_m = nav.grid.desc.cell_m;
    let step_m = 0.25 * cell_m;
    let max_steps = (nav.grid.cell_count() * 8).max(4096) as u32;

    let mut cur = start_world;
    let mut cont_flow_m = 0.0f64;
    let mut steps = 0u32;
    let mut dir_changes = 0u32;
    let mut total_turn_rad = 0.0f64;
    let mut prev_code: Option<u8> = None;
    let mut prev_dir: Option<[f32; 2]> = None;
    let mut anchor_dir: Option<[f32; 2]> = None;
    let mut reached = false;
    let mut path_hash = 0xCBF2_9CE4_8422_2325u64;

    for _ in 0..max_steps {
        let (code, dir) = if smooth {
            nav.sample_flow_smooth(0, cur[0], cur[1])
        } else {
            nav.sample_flow(0, cur[0], cur[1])
        };
        assert_ne!(
            code, NAV_WALL,
            "{name} (smooth={smooth}): flow walk entered NAV_WALL at ({:.3}, {:.3}) after {steps} steps",
            cur[0], cur[1]
        );
        assert_ne!(
            code, NAV_UNREACHED,
            "{name} (smooth={smooth}): flow walk hit NAV_UNREACHED at ({:.3}, {:.3}) after {steps} steps",
            cur[0], cur[1]
        );

        if code == NAV_AT_GOAL {
            let rem = ((goal_world[0] - cur[0]) as f64).hypot((goal_world[1] - cur[1]) as f64);
            cont_flow_m += rem;
            fnv_mix_f64(&mut path_hash, goal_world[0] as f64);
            fnv_mix_f64(&mut path_hash, goal_world[1] as f64);
            reached = true;
            break;
        }

        if let (Some(pc), Some(pd)) = (prev_code, prev_dir) {
            let dot = ((pd[0] * dir[0] + pd[1] * dir[1]) as f64).clamp(-1.0, 1.0);
            let ang = dot.acos();
            if smooth {
                total_turn_rad += ang;
                if let Some(ad) = anchor_dir {
                    let adot = ((ad[0] * dir[0] + ad[1] * dir[1]) as f64).clamp(-1.0, 1.0);
                    if adot < 0.9239 && code != pc {
                        // Significant heading transition (> 22.5 deg octant shift)
                        dir_changes += 1;
                        anchor_dir = Some(dir);
                    } else if adot < 0.866 {
                        // > 30 deg cumulative curve even within same broad octant
                        dir_changes += 1;
                        anchor_dir = Some(dir);
                    }
                }
            } else if code != pc {
                dir_changes += 1;
                total_turn_rad += ang;
            }
        } else if smooth {
            anchor_dir = Some(dir);
        }
        prev_code = Some(code);
        prev_dir = Some(dir);

        let next = [cur[0] + dir[0] * step_m, cur[1] + dir[1] * step_m];
        let seg = ((next[0] - cur[0]) as f64).hypot((next[1] - cur[1]) as f64);
        cont_flow_m += seg;
        cur = next;
        steps += 1;
        fnv_mix_f64(&mut path_hash, cur[0] as f64);
        fnv_mix_f64(&mut path_hash, cur[1] as f64);

        let dist_to_goal = ((goal_world[0] - cur[0]) as f64).hypot((goal_world[1] - cur[1]) as f64);
        if dist_to_goal <= (0.25 * cell_m as f64) {
            cont_flow_m += dist_to_goal;
            reached = true;
            break;
        }
    }

    let cell_vs_grid = cell_flow_m / grid_shortest_m.max(1e-6);
    let cont_vs_grid = cont_flow_m / grid_shortest_m.max(1e-6);
    let cont_vs_euclidean = cont_flow_m / euclidean_m.max(1e-6);

    MapZigzagMetrics {
        name,
        grid_w: nav.grid.desc.w,
        grid_h: nav.grid.desc.h,
        cell_m,
        cell_flow_m,
        cont_flow_m,
        grid_shortest_m,
        euclidean_m,
        cell_vs_grid,
        cont_vs_grid,
        cont_vs_euclidean,
        steps,
        dir_changes,
        total_turn_rad,
        path_hash,
        reached,
    }
}

fn measure_flow_walk(case: &mut MapCase) -> MapZigzagMetrics {
    measure_flow_walk_mode(case, false)
}

fn make_slice_grid_nav(build_walls: impl FnOnce(&mut [u8], usize, usize)) -> Box<NavWorld> {
    let mut nav = NavWorld::boxed_new();
    let mut desc = NavGridDesc::default_slice();
    desc.inflate_m = 0.0;
    assert!(nav.grid.configure(desc));
    let w = desc.w as usize;
    let h = desc.h as usize;
    build_walls(&mut nav.grid.static_cost[..w * h], w, h);
    nav.grid.rebuild_effective_cost();
    nav
}

fn build_all_10_maps() -> Vec<MapCase> {
    let mut out = Vec::with_capacity(10);

    // 1. Open arena (non-axis slope exposes 8-dir Manhattan dogleg vs Euclidean)
    {
        let nav = make_slice_grid_nav(|_, _, _| {});
        let start = cell_center_world(&nav, 10, 12);
        let goal = cell_center_world(&nav, 50, 28);
        out.push(MapCase {
            name: "open",
            nav,
            start,
            goal,
        });
    }

    // 2. Corridor (3m-wide constrained hallway with vertical start/goal offset)
    {
        let nav = make_slice_grid_nav(|cost, w, h| {
            for iz in 1..(h - 1) {
                for ix in 1..(w - 1) {
                    if !(4..=59).contains(&ix) || !(30..=32).contains(&iz) {
                        cost[iz * w + ix] = NAV_WALL;
                    }
                }
            }
        });
        let start = cell_center_world(&nav, 6, 30);
        let goal = cell_center_world(&nav, 57, 32);
        out.push(MapCase {
            name: "corridor",
            nav,
            start,
            goal,
        });
    }

    // 3. L-bend (90-degree corridor turn)
    {
        let nav = make_slice_grid_nav(|cost, w, h| {
            for iz in 1..(h - 1) {
                for ix in 1..(w - 1) {
                    let in_vert = (12..=16).contains(&ix) && (10..=50).contains(&iz);
                    let in_horiz = (12..=52).contains(&ix) && (46..=50).contains(&iz);
                    if !in_vert && !in_horiz {
                        cost[iz * w + ix] = NAV_WALL;
                    }
                }
            }
        });
        let start = cell_center_world(&nav, 14, 12);
        let goal = cell_center_world(&nav, 50, 48);
        out.push(MapCase {
            name: "l_bend",
            nav,
            start,
            goal,
        });
    }

    // 4. U-trap (deep pocket facing away from goal)
    {
        let nav = make_slice_grid_nav(|cost, w, h| {
            for iz in 20..=44 {
                cost[iz * w + 36] = NAV_WALL;
            }
            for ix in 22..=36 {
                cost[20 * w + ix] = NAV_WALL;
                cost[44 * w + ix] = NAV_WALL;
            }
            let _ = h;
        });
        let start = cell_center_world(&nav, 28, 32);
        let goal = cell_center_world(&nav, 46, 32);
        out.push(MapCase {
            name: "u_trap",
            nav,
            start,
            goal,
        });
    }

    // 5. Multi-pillar (4x4 grid of 2x2 solid pillars)
    {
        let nav = make_slice_grid_nav(|cost, w, _h| {
            for &px in &[16usize, 26, 36, 46] {
                for &pz in &[16usize, 26, 36, 46] {
                    for dz in 0..2 {
                        for dx in 0..2 {
                            cost[(pz + dz) * w + (px + dx)] = NAV_WALL;
                        }
                    }
                }
            }
        });
        let start = cell_center_world(&nav, 8, 10);
        let goal = cell_center_world(&nav, 54, 48);
        out.push(MapCase {
            name: "multi_pillar",
            nav,
            start,
            goal,
        });
    }

    // 6. Narrow doorway (2m-thick partition with single 1m doorway)
    {
        let nav = make_slice_grid_nav(|cost, w, h| {
            for iz in 1..(h - 1) {
                if iz != 32 {
                    cost[iz * w + 31] = NAV_WALL;
                    cost[iz * w + 32] = NAV_WALL;
                }
            }
        });
        let start = cell_center_world(&nav, 10, 14);
        let goal = cell_center_world(&nav, 52, 48);
        out.push(MapCase {
            name: "narrow_doorway",
            nav,
            start,
            goal,
        });
    }

    // 7. Staggered blocks (alternating slalom baffles)
    {
        let nav = make_slice_grid_nav(|cost, w, _h| {
            for iz in 1..=42 {
                cost[iz * w + 16] = NAV_WALL;
                cost[iz * w + 36] = NAV_WALL;
            }
            for iz in 22..=62 {
                cost[iz * w + 26] = NAV_WALL;
                cost[iz * w + 46] = NAV_WALL;
            }
        });
        let start = cell_center_world(&nav, 8, 12);
        let goal = cell_center_world(&nav, 56, 52);
        out.push(MapCase {
            name: "staggered_blocks",
            nav,
            start,
            goal,
        });
    }

    // 8. Diagonal gap (diagonal wall across grid with off-center 3x3 aperture)
    {
        let nav = make_slice_grid_nav(|cost, w, h| {
            for iz in 1..(h - 1) {
                for ix in 1..(w - 1) {
                    let sum = ix + iz;
                    if (63..=65).contains(&sum) {
                        let in_gap = (19..=21).contains(&ix) && (43..=45).contains(&iz);
                        if !in_gap {
                            cost[iz * w + ix] = NAV_WALL;
                        }
                    }
                }
            }
        });
        let start = cell_center_world(&nav, 14, 14);
        let goal = cell_center_world(&nav, 50, 50);
        out.push(MapCase {
            name: "diagonal_gap",
            nav,
            start,
            goal,
        });
    }

    // 9. Foundry slice layout (actual build_slice_static_scene with Door D open, 0.5m grid)
    #[cfg(all(feature = "dim3", feature = "vertical-slice"))]
    {
        use gerry_sim::nav::grid::{NAV_DEFAULT_INFLATE_M, NAV_MASK_DEFAULT};
        use gerry_sim::physics::{DefaultPhysicsBackend, PhysicsBackend};
        use gerry_sim::slice::level::{
            build_slice_static_scene, SLICE_DOOR_GROUP_ID, SLICE_PLAYER_SPAWN, SLICE_SOLID_CELL_M,
            SLICE_SOLID_H, SLICE_SOLID_ORIGIN, SLICE_SOLID_W,
        };

        let slice_scene = build_slice_static_scene();
        let mut phys = DefaultPhysicsBackend::new();
        phys.init_static_scene_with_capacity(&slice_scene, 32);
        phys.set_static_group_enabled(SLICE_DOOR_GROUP_ID, false, 0);

        let mut nav = NavWorld::boxed_new();
        assert!(nav.grid.configure(NavGridDesc {
            origin: SLICE_SOLID_ORIGIN,
            cell_m: SLICE_SOLID_CELL_M,
            w: SLICE_SOLID_W,
            h: SLICE_SOLID_H,
            y_lo: 0.05,
            y_hi: 2.2,
            inflate_m: NAV_DEFAULT_INFLATE_M,
            flags_mask: NAV_MASK_DEFAULT,
        }));
        nav.grid.bake_static(phys.static_scene_mut());
        out.push(MapCase {
            name: "foundry_slice_layout",
            nav,
            start: [26.0, 8.0],
            goal: [SLICE_PLAYER_SPAWN[0], SLICE_PLAYER_SPAWN[2]],
        });
    }

    #[cfg(not(all(feature = "dim3", feature = "vertical-slice")))]
    {
        let nav = make_slice_grid_nav(|_, _, _| {});
        let start = cell_center_world(&nav, 10, 12);
        let goal = cell_center_world(&nav, 50, 28);
        out.push(MapCase {
            name: "foundry_slice_layout_stub",
            nav,
            start,
            goal,
        });
    }

    // 10. 256x256 maze (deterministic DFS spanning tree over 63x63 rooms with 3m corridors)
    {
        let mut nav = NavWorld::boxed_new();
        let mut desc = NavGridDesc::default_stress();
        desc.inflate_m = 0.0;
        assert!(nav.grid.configure(desc));
        let w = desc.w as usize;
        let h = desc.h as usize;
        let cost = &mut nav.grid.static_cost[..w * h];
        cost.fill(NAV_WALL);

        const ROOMS: usize = 63;
        let mut visited = vec![false; ROOMS * ROOMS];
        let mut stack: Vec<(usize, usize)> = Vec::with_capacity(ROOMS * ROOMS);

        let carve_room = |cost: &mut [u8], rx: usize, rz: usize| {
            let bx = 2 + rx * 4;
            let bz = 2 + rz * 4;
            for dz in 0..3 {
                for dx in 0..3 {
                    cost[(bz + dz) * w + (bx + dx)] = 1;
                }
            }
        };
        let carve_link = |cost: &mut [u8], x0: usize, z0: usize, x1: usize, z1: usize| {
            if x1 > x0 {
                let wx = 2 + x0 * 4 + 3;
                let bz = 2 + z0 * 4;
                for dz in 0..3 {
                    cost[(bz + dz) * w + wx] = 1;
                }
            } else if x1 < x0 {
                let wx = 2 + x1 * 4 + 3;
                let bz = 2 + z0 * 4;
                for dz in 0..3 {
                    cost[(bz + dz) * w + wx] = 1;
                }
            } else if z1 > z0 {
                let wz = 2 + z0 * 4 + 3;
                let bx = 2 + x0 * 4;
                for dx in 0..3 {
                    cost[wz * w + (bx + dx)] = 1;
                }
            } else if z1 < z0 {
                let wz = 2 + z1 * 4 + 3;
                let bx = 2 + x0 * 4;
                for dx in 0..3 {
                    cost[wz * w + (bx + dx)] = 1;
                }
            }
        };

        let mut rng = 0x9E37_79B9_7F4A_7C15u64;
        let mut next_u64 = || -> u64 {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            rng
        };

        visited[0] = true;
        carve_room(cost, 0, 0);
        stack.push((0, 0));

        while let Some(&(cx, cz)) = stack.last() {
            let mut nbs = [(0usize, 0usize); 4];
            let mut nb_cnt = 0usize;
            if cx + 1 < ROOMS && !visited[cz * ROOMS + (cx + 1)] {
                nbs[nb_cnt] = (cx + 1, cz);
                nb_cnt += 1;
            }
            if cx > 0 && !visited[cz * ROOMS + (cx - 1)] {
                nbs[nb_cnt] = (cx - 1, cz);
                nb_cnt += 1;
            }
            if cz + 1 < ROOMS && !visited[(cz + 1) * ROOMS + cx] {
                nbs[nb_cnt] = (cx, cz + 1);
                nb_cnt += 1;
            }
            if cz > 0 && !visited[(cz - 1) * ROOMS + cx] {
                nbs[nb_cnt] = (cx, cz - 1);
                nb_cnt += 1;
            }
            if nb_cnt == 0 {
                stack.pop();
            } else {
                let pick = (next_u64() as usize) % nb_cnt;
                let (nx, nz) = nbs[pick];
                visited[nz * ROOMS + nx] = true;
                carve_room(cost, nx, nz);
                carve_link(cost, cx, cz, nx, nz);
                stack.push((nx, nz));
            }
        }

        nav.grid.rebuild_effective_cost();
        let start = cell_center_world(&nav, 3, 3);
        let goal = cell_center_world(&nav, 251, 251);
        out.push(MapCase {
            name: "256x256_maze",
            nav,
            start,
            goal,
        });
    }

    out
}

#[test]
fn nav_zigzag_baseline_10_maps_deterministic() {
    let mut maps_a = build_all_10_maps();
    let mut maps_b = build_all_10_maps();
    assert_eq!(maps_a.len(), 10);

    let mut results_a = Vec::with_capacity(10);
    for case in &mut maps_a {
        results_a.push(measure_flow_walk(case));
    }
    let mut results_b = Vec::with_capacity(10);
    for case in &mut maps_b {
        results_b.push(measure_flow_walk(case));
    }

    eprintln!(
        "\n{:<22} | {:>7} | {:>4} | {:>8} | {:>8} | {:>8} | {:>8} | {:>8} | {:>8} | {:>8} | {:>5} | {:>5} | {:>8}",
        "map",
        "grid",
        "cell",
        "cell_m",
        "cont_m",
        "oct_m",
        "euc_m",
        "cell/oct",
        "cont/oct",
        "cont/euc",
        "steps",
        "turns",
        "turn_rad"
    );
    eprintln!("{}", "-".repeat(134));

    for (a, b) in results_a.iter().zip(results_b.iter()) {
        eprintln!(
            "{:<22} | {:>3}x{:<3} | {:>4.2} | {:>8.3} | {:>8.3} | {:>8.3} | {:>8.3} | {:>8.4} | {:>8.4} | {:>8.4} | {:>5} | {:>5} | {:>8.3}",
            a.name,
            a.grid_w,
            a.grid_h,
            a.cell_m,
            a.cell_flow_m,
            a.cont_flow_m,
            a.grid_shortest_m,
            a.euclidean_m,
            a.cell_vs_grid,
            a.cont_vs_grid,
            a.cont_vs_euclidean,
            a.steps,
            a.dir_changes,
            a.total_turn_rad,
        );
        assert!(a.reached, "{}: failed to reach goal", a.name);
        assert!(
            a.cont_flow_m.is_finite() && a.cont_flow_m > 0.0,
            "{}: invalid cont_flow_m {}",
            a.name,
            a.cont_flow_m
        );
        assert!(
            a.cell_vs_grid >= 0.999_999 && a.cell_vs_grid <= 1.50,
            "{}: unexpected cell_vs_grid={}",
            a.name,
            a.cell_vs_grid
        );
        assert!(
            a.cont_vs_grid >= 0.95 && a.cont_vs_grid <= 1.50,
            "{}: unexpected cont_vs_grid={}",
            a.name,
            a.cont_vs_grid
        );
        assert!(
            a.cont_vs_euclidean >= 0.95,
            "{}: path shorter than Euclidean distance! ratio={}",
            a.name,
            a.cont_vs_euclidean
        );
        // Bit-identical determinism across independent runs
        assert_eq!(
            a.path_hash, b.path_hash,
            "{}: non-deterministic path hash",
            a.name
        );
        assert_eq!(
            a.cell_flow_m.to_bits(),
            b.cell_flow_m.to_bits(),
            "{}: non-deterministic cell_flow_m",
            a.name
        );
        assert_eq!(
            a.cont_flow_m.to_bits(),
            b.cont_flow_m.to_bits(),
            "{}: non-deterministic cont_flow_m",
            a.name
        );
        assert_eq!(
            a.dir_changes, b.dir_changes,
            "{}: non-deterministic dir_changes",
            a.name
        );
    }
}

#[test]
fn nav_zigzag_smooth_10_maps_beats_baseline() {
    let mut legacy_maps = build_all_10_maps();
    let mut smooth_a = build_all_10_maps();
    let mut smooth_b = build_all_10_maps();

    let mut leg = Vec::with_capacity(10);
    let mut sm_a = Vec::with_capacity(10);
    let mut sm_b = Vec::with_capacity(10);
    for c in &mut legacy_maps {
        leg.push(measure_flow_walk_mode(c, false));
    }
    for c in &mut smooth_a {
        sm_a.push(measure_flow_walk_mode(c, true));
    }
    for c in &mut smooth_b {
        sm_b.push(measure_flow_walk_mode(c, true));
    }

    eprintln!(
        "\n[SMOOTH+OCTILE] {:<20} | {:>8} | {:>8} | {:>8} | {:>8} | {:>9} | {:>9}",
        "map", "cell/oct", "leg_euc", "sm_euc", "leg_turn", "sm_turn", "sm_rad (vs leg)"
    );
    eprintln!("{}", "-".repeat(106));

    for ((l, a), b) in leg.iter().zip(sm_a.iter()).zip(sm_b.iter()) {
        eprintln!(
            "[SMOOTH+OCTILE] {:<20} | {:>8.4} | {:>8.4} | {:>8.4} | {:>8} | {:>9} | {:>7.3} ({:.3})",
            a.name,
            a.cell_vs_grid,
            l.cont_vs_euclidean,
            a.cont_vs_euclidean,
            l.dir_changes,
            a.dir_changes,
            a.total_turn_rad,
            l.total_turn_rad,
        );
        assert!(a.reached, "{}: smooth walk failed to reach goal", a.name);
        assert!(
            a.cont_flow_m.is_finite() && a.cont_flow_m > 0.0,
            "{}: invalid smooth cont_flow_m",
            a.name
        );
        assert!(
            a.cont_vs_euclidean >= 0.99,
            "{}: smooth walk shorter than Euclidean! {}",
            a.name,
            a.cont_vs_euclidean
        );
        assert_eq!(
            a.path_hash, b.path_hash,
            "{}: smooth path non-deterministic",
            a.name
        );
        assert_eq!(
            a.cont_flow_m.to_bits(),
            b.cont_flow_m.to_bits(),
            "{}: smooth cont_flow_m non-deterministic",
            a.name
        );

        match a.name {
            "open" => {
                assert!(
                    a.cont_vs_euclidean <= 1.02,
                    "open smooth cont/euc = {}, expected <= 1.02",
                    a.cont_vs_euclidean
                );
                assert_eq!(a.dir_changes, 0, "open smooth turns should be 0");
            }
            "multi_pillar" => {
                assert!(
                    (a.cell_vs_grid - 1.0).abs() < 1e-6,
                    "multi_pillar cell/oct = {}, expected 1.0000",
                    a.cell_vs_grid
                );
                assert!(
                    a.cont_vs_euclidean <= l.cont_vs_euclidean,
                    "multi_pillar smooth cont/euc {} should not exceed legacy {}",
                    a.cont_vs_euclidean,
                    l.cont_vs_euclidean
                );
            }
            "foundry_slice_layout" => {
                assert!(
                    a.dir_changes < l.dir_changes || a.total_turn_rad < l.total_turn_rad * 0.75,
                    "foundry_slice_layout smooth turns ({}, {:.3} rad) did not sharply beat legacy ({}, {:.3} rad)",
                    a.dir_changes,
                    a.total_turn_rad,
                    l.dir_changes,
                    l.total_turn_rad
                );
                assert!(
                    a.cont_vs_euclidean < l.cont_vs_euclidean,
                    "foundry_slice_layout smooth cont/euc {} should beat legacy {}",
                    a.cont_vs_euclidean,
                    l.cont_vs_euclidean
                );
            }
            "256x256_maze" => {
                assert!(
                    a.dir_changes <= (l.dir_changes * 7) / 10,
                    "256x256_maze smooth turns {} did not sharply beat legacy {}",
                    a.dir_changes,
                    l.dir_changes
                );
                assert!(
                    a.total_turn_rad < l.total_turn_rad * 0.70,
                    "256x256_maze smooth turn_rad {:.3} did not sharply beat legacy {:.3}",
                    a.total_turn_rad,
                    l.total_turn_rad
                );
                assert!(
                    a.cont_vs_euclidean < l.cont_vs_euclidean,
                    "256x256_maze smooth cont/euc {} did not improve over legacy {}",
                    a.cont_vs_euclidean,
                    l.cont_vs_euclidean
                );
            }
            _ => {}
        }
    }
}
