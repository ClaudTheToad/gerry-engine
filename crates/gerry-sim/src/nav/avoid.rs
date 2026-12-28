//! Millington Inverse-Square Near-Field Local Separation (`K_CAND = 24`) + Scalar Reference.

use super::hash::{SpatialHashView, NAV_HASH_INV_CELL};
use crate::aosoa::{AoSoAWorld, WORLD_MAX_CHUNKS4};
use crate::simd_kernels::nav_separation_simd;

/// Hard neighbor-candidate ceiling per near agent per staggered tick (`24`).
pub const NAV_K_CAND: usize = 24;

#[inline]
pub fn nav_separation(
    world: &mut AoSoAWorld,
    near: &[u32],
    hash: &SpatialHashView<'_>,
    tick: u32,
    dt_step: f32,
    ground_axes: [usize; 2],
) -> u32 {
    nav_separation_with_k(
        world,
        near,
        hash,
        tick,
        dt_step,
        ground_axes,
        NAV_K_CAND,
    )
}

#[inline]
pub fn nav_separation_with_k(
    world: &mut AoSoAWorld,
    near: &[u32],
    hash: &SpatialHashView<'_>,
    tick: u32,
    dt_step: f32,
    ground_axes: [usize; 2],
    k_cand: usize,
) -> u32 {
    nav_separation_simd(
        world,
        near,
        hash.sorted_pos,
        hash.cell_start,
        tick,
        dt_step * 4.0,
        ground_axes,
        hash.win_ox,
        hash.win_oz,
        NAV_HASH_INV_CELL,
        hash.hw,
        k_cand,
    )
}

/// Scalar reference implementation matching `nav_separation_simd` bit-for-bit (`to_bits()`)
/// for cross-platform verification tests.
#[allow(clippy::too_many_arguments)]
pub fn nav_separation_scalar_ref(
    world: &mut AoSoAWorld,
    near: &[u32],
    sorted_pos: &[u32],
    cell_start: &[u16],
    tick: u32,
    dt4: f32,
    ground_axes: [usize; 2],
    win_ox: f32,
    win_oz: f32,
    inv_hcell: f32,
    hw: usize,
    k_cand: usize,
) -> u32 {
    if near.is_empty() || hw < 3 || k_cand == 0 || !dt4.is_finite() || dt4 <= 0.0 {
        return 0;
    }
    let lane = (tick & 3) as usize;
    let use_xy = ground_axes[1] == 1;

    const SEP_RADIUS: f32 = 1.2;
    const SEP_R2: f32 = SEP_RADIUS * SEP_RADIUS;
    const SEP_K: f32 = 0.8;
    const SEP_EPS: f32 = 0.02;
    const SEP_KR: f32 = SEP_K / (SEP_R2 + SEP_EPS);
    const INV_PACK_SCALE: f32 = 1.0 / 128.0;

    let max_cell_i = (hw as i32) - 3;
    let max_cell_f = max_cell_i as f32;
    let mut cand_evals = 0u32;

    for &entry in near {
        let c = (entry & 0xFFFF) as usize;
        let mk = (entry >> 16) as u8;
        if ((mk >> lane) & 1) == 0 || c >= WORLD_MAX_CHUNKS4 {
            continue;
        }
        let b = &world.bounds[c];
        let x = b.curr_px[lane];
        let z = if use_xy {
            b.curr_py[lane]
        } else {
            b.curr_pz[lane]
        };
        if !x.is_finite() || !z.is_finite() {
            continue;
        }

        let cx = (((x - win_ox) * inv_hcell).clamp(0.0, max_cell_f) as i32).clamp(0, max_cell_i)
            as usize
            + 1;
        let cz = (((z - win_oz) * inv_hcell).clamp(0.0, max_cell_f) as i32).clamp(0, max_cell_i)
            as usize
            + 1;
        let cell = cz * hw + cx;

        let qx = (((x - win_ox) * 128.0).clamp(0.0, 32767.0)) as u32;
        let qz = (((z - win_oz) * 128.0).clamp(0.0, 32767.0)) as u32;
        let sx = (qx as f32) * INV_PACK_SCALE + win_ox;
        let sz = (qz as f32) * INV_PACK_SCALE + win_oz;

        let mut acc_x = [0.0f32; 4];
        let mut acc_z = [0.0f32; 4];
        let mut budget = k_cand as i32;

        // Rotate 3-row neighborhood order by `tick % 3` to match `nav_separation_simd` bit-for-bit.
        let rows = match tick % 3 {
            0 => [cell - hw, cell, cell + hw],
            1 => [cell, cell + hw, cell - hw],
            _ => [cell + hw, cell - hw, cell],
        };
        for row in rows {
            let mut s = cell_start[row - 1] as usize;
            let e0 = cell_start[row + 2] as usize;
            if s >= e0 || budget <= 0 {
                continue;
            }
            while s < e0 && budget > 0 {
                let mut l = 0usize;
                while l < 4 {
                    if (s + l) < e0 && (l as i32) < budget {
                        let pv = sorted_pos[s + l];
                        let nx = ((pv & 0xFFFF) as f32) * INV_PACK_SCALE + win_ox;
                        let nz = ((pv >> 16) as f32) * INV_PACK_SCALE + win_oz;
                        let dx = sx - nx;
                        let dz = sz - nz;
                        let d2 = dx * dx + dz * dz;
                        if d2 < SEP_R2 && d2 > 1.0e-6 {
                            let w = SEP_K / (d2 + SEP_EPS) - SEP_KR;
                            acc_x[l] += dx * w;
                            acc_z[l] += dz * w;
                        }
                    }
                    l += 1;
                }
                let step_c = (e0 - s).min(budget as usize).min(4) as u32;
                cand_evals = cand_evals.wrapping_add(step_c);
                s += 4;
                budget -= step_c as i32;
            }
        }

        let fx = ((acc_x[0] + acc_x[1]) + (acc_x[2] + acc_x[3])) * dt4;
        let fz = ((acc_z[0] + acc_z[1]) + (acc_z[2] + acc_z[3])) * dt4;
        let m = &mut world.motion[c];
        m.vel_x[lane] += fx;
        if use_xy {
            m.vel_y[lane] += fz;
        } else {
            m.vel_z[lane] += fz;
        }
    }

    cand_evals
}
