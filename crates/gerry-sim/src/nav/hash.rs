//! Arena-Allocated Counting-Sort Spatial Hash for Near-Field Crowd Avoidance.

use crate::aosoa::{AoSoAWorld, WORLD_MAX_CHUNKS4};
use crate::arena::FrameBumpArena;
use core::mem::MaybeUninit;

/// Spatial hash cell width in meters (`1.5 m >= SEP_RADIUS 1.2 m` so 3x3 covers neighborhood).
pub const NAV_HASH_CELL_M: f32 = 1.5;
pub const NAV_HASH_INV_CELL: f32 = 1.0 / NAV_HASH_CELL_M;
/// Spatial hash grid side length including 1-cell border (`64 x 64 = 4096` cells -> `93m x 93m`).
pub const NAV_HASH_SIDE: usize = 64;

/// Packs world `(x, z)` relative to `(win_ox, win_oz)` into `1/128 m` quantized `(x | (z << 16))`
/// matching `simd_kernels::simd4::load_packed_xz` and `nav_separation_simd` self-quantization.
#[inline(always)]
pub fn pack_xz(x: f32, z: f32, win_ox: f32, win_oz: f32) -> u32 {
    let qx = (((x - win_ox) * 128.0).clamp(0.0, 32767.0)) as u32;
    let qz = (((z - win_oz) * 128.0).clamp(0.0, 32767.0)) as u32;
    qx | (qz << 16)
}

#[inline(always)]
pub fn hash_window_origin(focus: [f32; 2]) -> (f32, f32) {
    let interior_span = ((NAV_HASH_SIDE - 2) as f32) * NAV_HASH_CELL_M;
    let ox = if focus[0].is_finite() {
        focus[0] - 0.5 * interior_span
    } else {
        -0.5 * interior_span
    };
    let oz = if focus[1].is_finite() {
        focus[1] - 0.5 * interior_span
    } else {
        -0.5 * interior_span
    };
    (ox, oz)
}

/// Owned view into arena-backed counting-sort spatial hash buffers.
pub struct SpatialHashView<'a> {
    pub cell_start: &'a [u16],
    pub sorted_pos: &'a [u32],
    pub win_ox: f32,
    pub win_oz: f32,
    pub hw: usize,
    pub count: usize,
}

/// Disjoint arena scratch backing BOTH `near` chunk selection AND spatial hash buffers
/// via a single safe `alloc_uninit_slice` split (zero Stacked-Borrows aliasing!).
pub struct AvoidArenaScratch<'a> {
    pub near: &'a mut [u32],
    pub cell_start: &'a mut [u16],
    pub counts: &'a mut [u16],
    pub sorted_pos: &'a mut [u32],
}

/// Allocates all nav avoidance scratch arrays from `arena` in one disjoint slice (`<= 48 KiB`).
pub fn alloc_avoid_scratch<'a>(
    arena: &'a mut FrameBumpArena,
    max_near: usize,
) -> Option<AvoidArenaScratch<'a>> {
    if max_near == 0 {
        return None;
    }
    let hw = NAV_HASH_SIDE;
    let num_cells = hw * hw;
    let near_words = max_near;
    let cs_words = (num_cells + 2).div_ceil(2);
    let cnt_words = num_cells.div_ceil(2);
    let sp_words = max_near + 4;
    let total_words = near_words + cs_words + cnt_words + sp_words;

    let raw = arena.alloc_uninit_slice::<u32>(total_words)?;
    for slot in raw.iter_mut() {
        slot.write(0);
    }
    // SAFETY: Every `MaybeUninit<u32>` slot in `raw` was initialized via `write(0)`.
    let words = unsafe { core::slice::from_raw_parts_mut(raw.as_mut_ptr() as *mut u32, raw.len()) };
    let (near, rest) = words.split_at_mut(near_words);
    let (cs_w, rest) = rest.split_at_mut(cs_words);
    let (cnt_w, sorted_pos) = rest.split_at_mut(cnt_words);

    // SAFETY: `cs_w` and `cnt_w` are 4-byte aligned initialized `[u32]`, reinterpretable as `[u16]`
    // with `len * 2 >= num_cells + 2` / `num_cells`.
    let cell_start =
        unsafe { core::slice::from_raw_parts_mut(cs_w.as_mut_ptr() as *mut u16, num_cells + 2) };
    let counts =
        unsafe { core::slice::from_raw_parts_mut(cnt_w.as_mut_ptr() as *mut u16, num_cells) };

    Some(AvoidArenaScratch {
        near,
        cell_start,
        counts,
        sorted_pos,
    })
}

/// Builds a deterministic counting-sort spatial hash inside caller-provided scratch buffers.
pub fn build_spatial_hash_in<'a>(
    scratch: &'a mut AvoidArenaScratch<'_>,
    chunk_cnt: usize,
    near_agents: u32,
    world: &AoSoAWorld,
    focus: [f32; 2],
    ground_axes: [usize; 2],
) -> Option<(&'a [u32], SpatialHashView<'a>)> {
    let total = (near_agents as usize).min(u16::MAX as usize - 1);
    let n_chunks = chunk_cnt.min(scratch.near.len());
    if total == 0 || n_chunks == 0 {
        return None;
    }

    let hw = NAV_HASH_SIDE;
    let num_cells = hw * hw;
    let (win_ox, win_oz) = hash_window_origin(focus);
    let use_xy = ground_axes[1] == 1;

    scratch.counts[..num_cells].fill(0);
    scratch.cell_start[..num_cells + 2].fill(0);
    scratch.sorted_pos[..total + 4].fill(0);

    let max_cell_i = (hw as i32) - 3;
    let max_cell_f = max_cell_i as f32;
    let near_slice = &scratch.near[..n_chunks];

    // Pass 1: Count agents per hash cell in deterministic `(chunk, lane)` order
    let mut seen = 0usize;
    for &entry in near_slice {
        let c = (entry & 0xFFFF) as usize;
        if c >= WORLD_MAX_CHUNKS4 {
            continue;
        }
        let mut mk = (entry >> 16) as u8;
        let b = &world.bounds[c];
        while mk != 0 && seen < total {
            let l = mk.trailing_zeros() as usize;
            mk &= mk - 1;
            let x = b.curr_px[l];
            let z = if use_xy { b.curr_py[l] } else { b.curr_pz[l] };
            if !x.is_finite() || !z.is_finite() {
                continue;
            }
            let cx = (((x - win_ox) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            let cz = (((z - win_oz) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            let cell = cz * hw + cx;
            scratch.counts[cell] = scratch.counts[cell].saturating_add(1);
            seen += 1;
        }
    }

    // Exclusive prefix sum into `cell_start[0..=num_cells]`
    let mut running = 0u16;
    for cell in 0..num_cells {
        scratch.cell_start[cell] = running;
        running = running.saturating_add(scratch.counts[cell]);
        scratch.counts[cell] = scratch.cell_start[cell];
    }
    scratch.cell_start[num_cells] = running;
    scratch.cell_start[num_cells + 1] = running;

    // Pass 2: Deterministic scatter into `sorted_pos[..total]`
    let mut placed = 0usize;
    for &entry in near_slice {
        let c = (entry & 0xFFFF) as usize;
        if c >= WORLD_MAX_CHUNKS4 {
            continue;
        }
        let mut mk = (entry >> 16) as u8;
        let b = &world.bounds[c];
        while mk != 0 && placed < total {
            let l = mk.trailing_zeros() as usize;
            mk &= mk - 1;
            let x = b.curr_px[l];
            let z = if use_xy { b.curr_py[l] } else { b.curr_pz[l] };
            if !x.is_finite() || !z.is_finite() {
                continue;
            }
            let cx = (((x - win_ox) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            let cz = (((z - win_oz) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            let cell = cz * hw + cx;
            let dst = scratch.counts[cell] as usize;
            if dst < total {
                scratch.sorted_pos[dst] = pack_xz(x, z, win_ox, win_oz);
                scratch.counts[cell] = scratch.counts[cell].saturating_add(1);
            }
            placed += 1;
        }
    }

    Some((
        &scratch.near[..n_chunks],
        SpatialHashView {
            cell_start: &scratch.cell_start[..num_cells + 2],
            sorted_pos: &scratch.sorted_pos[..total + 4],
            win_ox,
            win_oz,
            hw,
            count: running as usize,
        },
    ))
}

#[inline]
#[allow(dead_code)]
fn write_init_u16(dst: &mut [MaybeUninit<u16>], val: u16) -> &mut [u16] {
    for slot in dst.iter_mut() {
        slot.write(val);
    }
    unsafe { core::slice::from_raw_parts_mut(dst.as_mut_ptr() as *mut u16, dst.len()) }
}

/// Convenience helper allocating and building a [`SpatialHashView`] directly from `arena`
/// when `near` slice is already owned outside the arena (tests/benchmarks).
pub fn build_spatial_hash<'a>(
    arena: &'a mut FrameBumpArena,
    world: &AoSoAWorld,
    near: &[u32],
    near_agents: u32,
    focus: [f32; 2],
    ground_axes: [usize; 2],
) -> Option<SpatialHashView<'a>> {
    let total = (near_agents as usize).min(u16::MAX as usize - 1);
    if total == 0 || near.is_empty() {
        return None;
    }
    let hw = NAV_HASH_SIDE;
    let num_cells = hw * hw;
    let cs_words = (num_cells + 2).div_ceil(2);
    let cnt_words = num_cells.div_ceil(2);
    let sp_words = total + 4;
    let raw = arena.alloc_uninit_slice::<u32>(cs_words + cnt_words + sp_words)?;
    for s in raw.iter_mut() {
        s.write(0);
    }
    let words = unsafe { core::slice::from_raw_parts_mut(raw.as_mut_ptr() as *mut u32, raw.len()) };
    let (cs_w, rest) = words.split_at_mut(cs_words);
    let (cnt_w, sorted_pos) = rest.split_at_mut(cnt_words);
    let cell_start =
        unsafe { core::slice::from_raw_parts_mut(cs_w.as_mut_ptr() as *mut u16, num_cells + 2) };
    let counts =
        unsafe { core::slice::from_raw_parts_mut(cnt_w.as_mut_ptr() as *mut u16, num_cells) };

    let (win_ox, win_oz) = hash_window_origin(focus);
    let use_xy = ground_axes[1] == 1;
    let max_cell_i = (hw as i32) - 3;
    let max_cell_f = max_cell_i as f32;

    let mut seen = 0usize;
    for &entry in near {
        let c = (entry & 0xFFFF) as usize;
        if c >= WORLD_MAX_CHUNKS4 {
            continue;
        }
        let mut mk = (entry >> 16) as u8;
        let b = &world.bounds[c];
        while mk != 0 && seen < total {
            let l = mk.trailing_zeros() as usize;
            mk &= mk - 1;
            let x = b.curr_px[l];
            let z = if use_xy { b.curr_py[l] } else { b.curr_pz[l] };
            if !x.is_finite() || !z.is_finite() {
                continue;
            }
            let cx = (((x - win_ox) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            let cz = (((z - win_oz) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            counts[cz * hw + cx] = counts[cz * hw + cx].saturating_add(1);
            seen += 1;
        }
    }

    let mut running = 0u16;
    for cell in 0..num_cells {
        cell_start[cell] = running;
        running = running.saturating_add(counts[cell]);
        counts[cell] = cell_start[cell];
    }
    cell_start[num_cells] = running;
    cell_start[num_cells + 1] = running;

    let mut placed = 0usize;
    for &entry in near {
        let c = (entry & 0xFFFF) as usize;
        if c >= WORLD_MAX_CHUNKS4 {
            continue;
        }
        let mut mk = (entry >> 16) as u8;
        let b = &world.bounds[c];
        while mk != 0 && placed < total {
            let l = mk.trailing_zeros() as usize;
            mk &= mk - 1;
            let x = b.curr_px[l];
            let z = if use_xy { b.curr_py[l] } else { b.curr_pz[l] };
            if !x.is_finite() || !z.is_finite() {
                continue;
            }
            let cx = (((x - win_ox) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            let cz = (((z - win_oz) * NAV_HASH_INV_CELL).clamp(0.0, max_cell_f) as i32)
                .clamp(0, max_cell_i) as usize
                + 1;
            let cell = cz * hw + cx;
            let dst = counts[cell] as usize;
            if dst < total {
                sorted_pos[dst] = pack_xz(x, z, win_ox, win_oz);
                counts[cell] = counts[cell].saturating_add(1);
            }
            placed += 1;
        }
    }

    Some(SpatialHashView {
        cell_start,
        sorted_pos,
        win_ox,
        win_oz,
        hw,
        count: running as usize,
    })
}
