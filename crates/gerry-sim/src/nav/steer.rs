//! Near-Field Crowd Selection & Lane-Staggered Flow-Field Velocity Steering.

use super::field::NavFieldSolver;
use super::grid::NavGrid;
use crate::aosoa::{AoSoAWorld, NavChunk4, WORLD_MAX_CHUNKS4};
use crate::simd_kernels::{nav_sample_steer_simd, nav_select_near_simd};
use gerry_abi::NAV_MAX_SLOTS;

/// Default velocity convergence gain for 15 Hz lane-staggered flow steering.
pub const NAV_STEER_GAIN: f32 = 10.0;
/// Maximum agents included in near-field local separation pass (`4096`).
pub const NAV_MAX_NEAR_AGENTS: usize = 4096;
/// Default avoidance selection radius around focus point (meters).
pub const NAV_DEFAULT_AVOID_RADIUS: f32 = 38.0;

#[inline]
pub fn nav_select_near(
    world: &AoSoAWorld,
    agents: &[NavChunk4; WORLD_MAX_CHUNKS4],
    focus: [f32; 2],
    radius: f32,
    ground_axes: [usize; 2],
    max_agents: usize,
    out_near: &mut [u32],
) -> (usize, u32) {
    let r2 = if radius.is_finite() && radius > 0.0 {
        radius * radius
    } else {
        0.0
    };
    nav_select_near_simd(world, agents, focus, r2, ground_axes, max_agents, out_near)
}

#[inline]
#[allow(clippy::too_many_arguments)]
pub fn nav_sample_steer(
    world: &mut AoSoAWorld,
    agents: &[NavChunk4; WORLD_MAX_CHUNKS4],
    grid: &NavGrid,
    solver: &NavFieldSolver,
    tick: u32,
    dt_step: f32,
    steer_gain: f32,
) -> u32 {
    let w = grid.desc.w as usize;
    let h = grid.desc.h as usize;
    let cells = w * h;
    if cells == 0 || w < 3 || h < 3 {
        return 0;
    }
    let flow_slots: [&[u8]; NAV_MAX_SLOTS] = [
        &solver.front_flow(0)[..cells],
        &solver.front_flow(1)[..cells],
        &solver.front_flow(2)[..cells],
        &solver.front_flow(3)[..cells],
    ];
    let goal_centers = [
        solver.jobs[0].goal_center,
        solver.jobs[1].goal_center,
        solver.jobs[2].goal_center,
        solver.jobs[3].goal_center,
    ];
    nav_sample_steer_simd(
        world,
        agents,
        &grid.cost[..cells],
        &flow_slots,
        &goal_centers,
        &solver.lut_x,
        &solver.lut_z,
        grid.desc.origin,
        grid.inv_cell,
        w,
        h,
        grid.ground_axes,
        tick,
        dt_step,
        dt_step * 4.0,
        steer_gain,
    )
}
