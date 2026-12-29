//! Navigation Grid Rasterization, Dirty-AABB Scene Sync, and Dynamic Cost Stamps.

use crate::static_scene::StaticScene;
use gerry_abi::{GCOL_SHAPE_FLAG_PHYS, NAV_MAX_CELLS, NAV_WALL};

/// Maximum concurrent dynamic circle cost stamps.
pub const NAV_MAX_STAMPS: usize = 32;
/// Default agent clearance inflation applied when rasterizing static geometry (meters).
pub const NAV_DEFAULT_INFLATE_M: f32 = 0.45;
/// Default static collider flag filter mask (`GCOL_SHAPE_FLAG_PHYS`).
pub const NAV_MASK_DEFAULT: u16 = GCOL_SHAPE_FLAG_PHYS;

/// Grid dimensions, world-space anchor, vertical slice band, and rasterization flags.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct NavGridDesc {
    pub origin: [f32; 2],
    pub cell_m: f32,
    pub w: u16,
    pub h: u16,
    pub y_lo: f32,
    pub y_hi: f32,
    pub inflate_m: f32,
    pub flags_mask: u16,
}

impl NavGridDesc {
    #[inline]
    pub const fn default_stress() -> Self {
        Self {
            origin: [-128.0, -128.0],
            cell_m: 1.0,
            w: 256,
            h: 256,
            y_lo: 0.05,
            y_hi: 2.2,
            inflate_m: NAV_DEFAULT_INFLATE_M,
            flags_mask: NAV_MASK_DEFAULT,
        }
    }

    #[inline]
    pub const fn default_slice() -> Self {
        Self {
            origin: [-32.0, -32.0],
            cell_m: 1.0,
            w: 64,
            h: 64,
            y_lo: 0.05,
            y_hi: 2.2,
            inflate_m: NAV_DEFAULT_INFLATE_M,
            flags_mask: NAV_MASK_DEFAULT,
        }
    }

    #[inline]
    pub fn is_valid(&self) -> bool {
        self.w >= 3
            && self.h >= 3
            && (self.w as usize) * (self.h as usize) <= NAV_MAX_CELLS
            && self.cell_m.is_finite()
            && self.cell_m >= 0.1
            && self.origin[0].is_finite()
            && self.origin[1].is_finite()
            && self.y_lo.is_finite()
            && self.y_hi.is_finite()
            && self.y_hi >= self.y_lo
            && self.inflate_m.is_finite()
            && self.inflate_m >= 0.0
    }
}

/// Dynamic circular obstacle or traversal cost modifier stamped over the static grid.
#[derive(Copy, Clone, Debug, Default)]
pub struct NavCircleStamp {
    pub active: bool,
    pub stamp_id: u32,
    pub x: f32,
    pub z: f32,
    pub radius: f32,
    pub cost: u8,
}

/// Navigation grid holding baked static wall costs + dynamic cost stamps.
pub struct NavGrid {
    pub desc: NavGridDesc,
    pub inv_cell: f32,
    pub static_cost: [u8; NAV_MAX_CELLS],
    pub cost: [u8; NAV_MAX_CELLS],
    pub stamps: [NavCircleStamp; NAV_MAX_STAMPS],
    pub stamp_epoch: u32,
    pub scene_epoch_seen: u32,
    pub ground_axes: [usize; 2],
    pub grid_hash: u64,
    pub unreachable_snaps: u32,
    pub dirty_sector_mask: [u64; 4],
    pub has_static_weights: bool,
    pub has_weighted_stamps: bool,
}

impl NavGrid {
    /// Initializes an already zeroed `NavGrid` inside `Box<NavWorld>` without stack staging.
    pub fn reset_in_place(&mut self) {
        self.desc = NavGridDesc::default_stress();
        self.inv_cell = 1.0 / self.desc.cell_m;
        self.static_cost.fill(1);
        self.cost.fill(1);
        self.stamps.fill(NavCircleStamp::default());
        self.stamp_epoch = 0;
        self.scene_epoch_seen = u32::MAX;
        self.ground_axes = [0, 2];
        self.unreachable_snaps = 0;
        self.dirty_sector_mask = [u64::MAX; 4];
        self.has_static_weights = false;
        self.has_weighted_stamps = false;
        self.enforce_border_walls();
        self.recompute_hash();
    }

    #[inline(always)]
    pub const fn cell_count(&self) -> usize {
        (self.desc.w as usize) * (self.desc.h as usize)
    }

    /// Reconfigures grid origin/size/flags; forces a full scene raster on next `sync_from_scene`.
    pub fn configure(&mut self, desc: NavGridDesc) -> bool {
        if !desc.is_valid() {
            return false;
        }
        self.desc = desc;
        self.inv_cell = 1.0 / desc.cell_m;
        let count = self.cell_count();
        self.static_cost[..count].fill(1);
        self.cost[..count].fill(1);
        self.enforce_border_walls();
        self.scene_epoch_seen = u32::MAX;
        self.dirty_sector_mask = [u64::MAX; 4];
        self.has_static_weights = false;
        self.has_weighted_stamps = false;
        self.recompute_hash();
        true
    }

    /// Performs a full static grid bake from `scene`, clearing any pending dirty AABB.
    pub fn bake_static(&mut self, scene: &mut StaticScene) {
        let count = self.cell_count();
        self.static_cost[..count].fill(1);
        scene.rasterize_solid_grid(
            self.desc.origin,
            self.desc.cell_m,
            self.desc.w,
            self.desc.h,
            self.desc.y_lo,
            self.desc.y_hi,
            self.desc.inflate_m,
            self.desc.flags_mask,
            0,
            &mut self.static_cost[..count],
        );
        for v in &mut self.static_cost[..count] {
            if *v == 0 {
                *v = 1;
            }
        }
        self.ground_axes = scene.ground_axes();
        self.scene_epoch_seen = scene.epoch();
        let _ = scene.take_dirty_aabb();
        self.rebuild_effective_cost();
    }

    /// Synchronizes grid obstacles against `scene`: incrementally re-rasterizes `take_dirty_aabb()`
    /// when only dynamic groups toggled, or performs a full bake after configure/reload.
    /// Returns `true` if the static grid changed.
    pub fn sync_from_scene(&mut self, scene: &mut StaticScene) -> bool {
        if self.scene_epoch_seen == u32::MAX || self.ground_axes != scene.ground_axes() {
            self.bake_static(scene);
            return true;
        }
        let sc_epoch = scene.epoch();
        if sc_epoch == self.scene_epoch_seen {
            return false;
        }
        if let Some(aabb) = scene.take_dirty_aabb() {
            let axes = scene.ground_axes();
            let pad = self.desc.inflate_m + self.desc.cell_m;
            let min_gx = aabb[axes[0]] - pad;
            let max_gx = aabb[3 + axes[0]] + pad;
            let min_gz = aabb[axes[1]] - pad;
            let max_gz = aabb[3 + axes[1]] + pad;

            let w = self.desc.w as usize;
            let h = self.desc.h as usize;
            let ox = self.desc.origin[0];
            let oz = self.desc.origin[1];

            let x0 = (((min_gx - ox) * self.inv_cell).floor() as isize).clamp(1, (w - 2) as isize)
                as usize;
            let x1 = ((((max_gx - ox) * self.inv_cell).ceil() as isize) + 1)
                .clamp(1, (w - 1) as isize) as usize;
            let z0 = (((min_gz - oz) * self.inv_cell).floor() as isize).clamp(1, (h - 2) as isize)
                as usize;
            let z1 = ((((max_gz - oz) * self.inv_cell).ceil() as isize) + 1)
                .clamp(1, (h - 1) as isize) as usize;

            if x0 < x1 && z0 < z1 {
                let count = self.cell_count();
                scene.rasterize_solid_grid_region(
                    self.desc.origin,
                    self.desc.cell_m,
                    self.desc.w,
                    self.desc.h,
                    self.desc.y_lo,
                    self.desc.y_hi,
                    self.desc.inflate_m,
                    self.desc.flags_mask,
                    0,
                    x0..x1,
                    z0..z1,
                    &mut self.static_cost[..count],
                );
                let w = self.desc.w as usize;
                for iz in z0..z1 {
                    for ix in x0..x1 {
                        let c = iz * w + ix;
                        if self.static_cost[c] == 0 {
                            self.static_cost[c] = 1;
                        }
                    }
                }
                self.scene_epoch_seen = sc_epoch;
                let _ = self.rebuild_cost_rect_incremental(x0, z0, x1 - 1, z1 - 1);
            } else {
                self.scene_epoch_seen = sc_epoch;
            }
        } else {
            self.bake_static(scene);
        }
        true
    }

    /// Re-enforces 1-cell border `NAV_WALL` around `[0..w, 0..h]` so BFS/flowgen require zero bounds checks.
    #[inline]
    fn enforce_border_walls(&mut self) {
        let w = self.desc.w as usize;
        let h = self.desc.h as usize;
        if w < 3 || h < 3 {
            return;
        }
        self.static_cost[..w].fill(NAV_WALL);
        self.static_cost[(h - 1) * w..h * w].fill(NAV_WALL);
        for iz in 0..h {
            self.static_cost[iz * w] = NAV_WALL;
            self.static_cost[iz * w + (w - 1)] = NAV_WALL;
        }
    }

    /// Rebuilds effective `cost` by layering dynamic stamps over `static_cost` + enforcing border walls.
    pub fn rebuild_effective_cost(&mut self) {
        self.enforce_border_walls();
        let count = self.cell_count();
        self.has_static_weights = self.static_cost[..count]
            .iter()
            .any(|&v| v > 1 && v != NAV_WALL);
        self.has_weighted_stamps = self.has_static_weights
            || self
                .stamps
                .iter()
                .any(|s| s.active && s.cost > 1 && s.cost != NAV_WALL);
        self.cost[..count].copy_from_slice(&self.static_cost[..count]);

        let w = self.desc.w as usize;
        let h = self.desc.h as usize;
        let ox = self.desc.origin[0];
        let oz = self.desc.origin[1];
        let cell_m = self.desc.cell_m;

        for stamp in &self.stamps {
            if !stamp.active || !stamp.radius.is_finite() || stamp.radius <= 0.0 {
                continue;
            }
            let r_eff = stamp.radius + 0.5 * cell_m;
            let r2 = r_eff * r_eff;
            let x0 = (((stamp.x - r_eff - ox) * self.inv_cell).floor() as isize)
                .clamp(1, (w - 2) as isize) as usize;
            let x1 = (((stamp.x + r_eff - ox) * self.inv_cell).ceil() as isize)
                .clamp(1, (w - 2) as isize) as usize;
            let z0 = (((stamp.z - r_eff - oz) * self.inv_cell).floor() as isize)
                .clamp(1, (h - 2) as isize) as usize;
            let z1 = (((stamp.z + r_eff - oz) * self.inv_cell).ceil() as isize)
                .clamp(1, (h - 2) as isize) as usize;

            let scost = stamp.cost.max(1);
            for iz in z0..=z1 {
                let cz = oz + ((iz as f32) + 0.5) * cell_m;
                let dz = cz - stamp.z;
                for ix in x0..=x1 {
                    let cx = ox + ((ix as f32) + 0.5) * cell_m;
                    let dx = cx - stamp.x;
                    if (dx * dx + dz * dz) <= r2 {
                        let c = iz * w + ix;
                        if scost == NAV_WALL {
                            self.cost[c] = NAV_WALL;
                        } else if self.cost[c] != NAV_WALL {
                            self.cost[c] = self.cost[c].max(scost);
                        }
                    }
                }
            }
        }

        // Keep 1-cell border strictly NAV_WALL even after stamps.
        self.cost[..w].fill(NAV_WALL);
        self.cost[(h - 1) * w..h * w].fill(NAV_WALL);
        for iz in 0..h {
            self.cost[iz * w] = NAV_WALL;
            self.cost[iz * w + (w - 1)] = NAV_WALL;
        }
        self.dirty_sector_mask = [u64::MAX; 4];
        self.recompute_hash();
    }

    #[inline]
    fn mark_sector_dirty(&mut self, ix: usize, iz: usize) {
        let sw = (self.desc.w as usize).div_ceil(16);
        let sh = (self.desc.h as usize).div_ceil(16);
        let sx = ix >> 4;
        let sz = iz >> 4;
        if sx < sw && sz < sh {
            let sid = sz * sw + sx;
            if sid < 256 {
                self.dirty_sector_mask[sid >> 6] |= 1u64 << (sid & 63);
            }
        }
    }

    #[inline]
    fn stamp_interior_rect(&self, stamp: &NavCircleStamp) -> Option<(usize, usize, usize, usize)> {
        if !stamp.active || !stamp.radius.is_finite() || stamp.radius <= 0.0 {
            return None;
        }
        let w = self.desc.w as usize;
        let h = self.desc.h as usize;
        if w < 3 || h < 3 {
            return None;
        }
        let ox = self.desc.origin[0];
        let oz = self.desc.origin[1];
        let r_eff = stamp.radius + 0.5 * self.desc.cell_m;
        let x0 = (((stamp.x - r_eff - ox) * self.inv_cell).floor() as isize)
            .clamp(1, (w - 2) as isize) as usize;
        let x1 = (((stamp.x + r_eff - ox) * self.inv_cell).ceil() as isize)
            .clamp(1, (w - 2) as isize) as usize;
        let z0 = (((stamp.z - r_eff - oz) * self.inv_cell).floor() as isize)
            .clamp(1, (h - 2) as isize) as usize;
        let z1 = (((stamp.z + r_eff - oz) * self.inv_cell).ceil() as isize)
            .clamp(1, (h - 2) as isize) as usize;
        if x0 <= x1 && z0 <= z1 {
            Some((x0, z0, x1, z1))
        } else {
            None
        }
    }

    /// Incrementally updates `cost`, `grid_hash`, and `dirty_sector_mask` ONLY inside the
    /// bounded interior cell rectangle `[x0..=x1, z0..=z1]`. Bit-identical to `recompute_hash()`.
    fn rebuild_cost_rect_incremental(
        &mut self,
        x0: usize,
        z0: usize,
        x1: usize,
        z1: usize,
    ) -> bool {
        let w = self.desc.w as usize;
        let h = self.desc.h as usize;
        if w < 3 || h < 3 {
            return false;
        }
        let rx0 = x0.max(1);
        let rx1 = x1.min(w - 2);
        let rz0 = z0.max(1);
        let rz1 = z1.min(h - 2);
        if rx0 > rx1 || rz0 > rz1 {
            return false;
        }

        // Gather only active stamps whose AABB overlaps `[rx0..=rx1, rz0..=rz1]`.
        let ox = self.desc.origin[0];
        let oz = self.desc.origin[1];
        let cell_m = self.desc.cell_m;
        let mut active_rects =
            [(0usize, 0usize, 0usize, 0usize, 0.0f32, 0.0f32, 0.0f32, 1u8); NAV_MAX_STAMPS];
        let mut active_cnt = 0usize;
        for s in &self.stamps {
            if let Some((sx0, sz0, sx1, sz1)) = self.stamp_interior_rect(s) {
                if sx1 >= rx0 && sx0 <= rx1 && sz1 >= rz0 && sz0 <= rz1 {
                    let r_eff = s.radius + 0.5 * cell_m;
                    active_rects[active_cnt] =
                        (sx0, sz0, sx1, sz1, s.x, s.z, r_eff * r_eff, s.cost.max(1));
                    active_cnt += 1;
                }
            }
        }

        let mut any_changed = false;
        for iz in rz0..=rz1 {
            let cz = oz + ((iz as f32) + 0.5) * cell_m;
            for ix in rx0..=rx1 {
                let c = iz * w + ix;
                let mut new_cost = self.static_cost[c];
                if new_cost != NAV_WALL && active_cnt > 0 {
                    let cx = ox + ((ix as f32) + 0.5) * cell_m;
                    for &(sx0, sz0, sx1, sz1, sx, sz, r2, scost) in &active_rects[..active_cnt] {
                        if ix >= sx0 && ix <= sx1 && iz >= sz0 && iz <= sz1 {
                            let dx = cx - sx;
                            let dz = cz - sz;
                            if (dx * dx + dz * dz) <= r2 {
                                if scost == NAV_WALL {
                                    new_cost = NAV_WALL;
                                    break;
                                } else {
                                    new_cost = new_cost.max(scost);
                                }
                            }
                        }
                    }
                }
                let old_cost = self.cost[c];
                if new_cost != old_cost {
                    self.grid_hash ^=
                        Self::mix_cell_hash(c, old_cost) ^ Self::mix_cell_hash(c, new_cost);
                    self.cost[c] = new_cost;
                    self.mark_sector_dirty(ix, iz);
                    any_changed = true;
                }
            }
        }
        any_changed
    }

    pub fn stamp_circle(&mut self, stamp_id: u32, x: f32, z: f32, radius: f32, cost: u8) -> bool {
        if !x.is_finite() || !z.is_finite() || !radius.is_finite() || radius <= 0.0 {
            return false;
        }
        // Update matching ID if present, otherwise claim first inactive slot
        let mut target_idx = None;
        let mut free_idx = None;
        for (i, s) in self.stamps.iter().enumerate() {
            if s.active && s.stamp_id == stamp_id {
                target_idx = Some(i);
                break;
            }
            if !s.active && free_idx.is_none() {
                free_idx = Some(i);
            }
        }
        let Some(idx) = target_idx.or(free_idx) else {
            return false;
        };
        let old_rect = self.stamp_interior_rect(&self.stamps[idx]);
        let eff_cost = if cost == 254 { NAV_WALL } else { cost.max(1) };
        let new_stamp = NavCircleStamp {
            active: true,
            stamp_id,
            x,
            z,
            radius,
            cost: eff_cost,
        };
        let new_rect = self.stamp_interior_rect(&new_stamp);
        self.stamps[idx] = new_stamp;
        self.stamp_epoch = self.stamp_epoch.wrapping_add(1);
        self.has_weighted_stamps = self.has_static_weights
            || self
                .stamps
                .iter()
                .any(|s| s.active && s.cost > 1 && s.cost != NAV_WALL);

        let prev_hash = self.grid_hash;
        let mut changed = false;
        if let Some((x0, z0, x1, z1)) = old_rect {
            changed |= self.rebuild_cost_rect_incremental(x0, z0, x1, z1);
        }
        if let Some((x0, z0, x1, z1)) = new_rect {
            changed |= self.rebuild_cost_rect_incremental(x0, z0, x1, z1);
        }
        changed || self.grid_hash != prev_hash
    }

    pub fn unstamp(&mut self, stamp_id: u32) -> bool {
        let mut rects = [(0usize, 0usize, 0usize, 0usize); NAV_MAX_STAMPS];
        let mut rect_cnt = 0usize;
        let mut found = false;
        for i in 0..NAV_MAX_STAMPS {
            if self.stamps[i].active && self.stamps[i].stamp_id == stamp_id {
                if let Some(r) = self.stamp_interior_rect(&self.stamps[i]) {
                    rects[rect_cnt] = r;
                    rect_cnt += 1;
                }
                self.stamps[i] = NavCircleStamp::default();
                found = true;
            }
        }
        if !found {
            return false;
        }
        self.stamp_epoch = self.stamp_epoch.wrapping_add(1);
        self.has_weighted_stamps = self.has_static_weights
            || self
                .stamps
                .iter()
                .any(|s| s.active && s.cost > 1 && s.cost != NAV_WALL);
        let prev_hash = self.grid_hash;
        let mut changed = false;
        for &(x0, z0, x1, z1) in &rects[..rect_cnt] {
            changed |= self.rebuild_cost_rect_incremental(x0, z0, x1, z1);
        }
        changed || self.grid_hash != prev_hash
    }

    /// Maps world `(x, z)` into interior cell `[1..w-2] x [1..h-2]`, clamping in float domain
    /// before int truncation for cross-ISA determinism (`x86_64` vs `wasm32`).
    #[inline]
    pub fn world_to_cell_interior(&self, x: f32, z: f32) -> (usize, usize) {
        let w = self.desc.w as usize;
        let h = self.desc.h as usize;
        let sx = if x.is_finite() {
            x
        } else {
            self.desc.origin[0]
        };
        let sz = if z.is_finite() {
            z
        } else {
            self.desc.origin[1]
        };
        let fx = ((sx - self.desc.origin[0]) * self.inv_cell).clamp(1.0, (w - 2) as f32);
        let fz = ((sz - self.desc.origin[1]) * self.inv_cell).clamp(1.0, (h - 2) as f32);
        let ix = (fx as i32).clamp(1, (w - 2) as i32) as usize;
        let iz = (fz as i32).clamp(1, (h - 2) as i32) as usize;
        (ix, iz)
    }

    /// Maps world `(x, z)` into raw grid cell without interior clamping, returning `None` if OOB.
    #[inline]
    pub fn world_to_cell_raw(&self, x: f32, z: f32) -> Option<(usize, usize)> {
        if !x.is_finite() || !z.is_finite() {
            return None;
        }
        let fx = (x - self.desc.origin[0]) * self.inv_cell;
        let fz = (z - self.desc.origin[1]) * self.inv_cell;
        if fx < 0.0 || fz < 0.0 || fx >= (self.desc.w as f32) || fz >= (self.desc.h as f32) {
            return None;
        }
        Some((fx as usize, fz as usize))
    }

    /// Snaps cell `(ix, iz)` to the nearest interior non-wall cell within radius `<= 3`.
    pub fn snap_seed_to_passable(&self, ix: usize, iz: usize) -> Option<(u16, u16)> {
        let w = self.desc.w as usize;
        let h = self.desc.h as usize;
        if ix > 0 && ix + 1 < w && iz > 0 && iz + 1 < h && self.cost[iz * w + ix] != NAV_WALL {
            return Some((ix as u16, iz as u16));
        }
        for r in 1isize..=3 {
            for dz in -r..=r {
                for dx in -r..=r {
                    let nx = ix as isize + dx;
                    let nz = iz as isize + dz;
                    if nx >= 1 && nx < (w as isize - 1) && nz >= 1 && nz < (h as isize - 1) {
                        let ux = nx as usize;
                        let uz = nz as usize;
                        if self.cost[uz * w + ux] != NAV_WALL {
                            return Some((ux as u16, uz as u16));
                        }
                    }
                }
            }
        }
        None
    }

    /// Snaps cell `(ix, iz)` to passable and increments `unreachable_snaps` telemetry on failure.
    pub fn snap_seed_to_passable_tracked(&mut self, ix: usize, iz: usize) -> Option<(u16, u16)> {
        let res = self.snap_seed_to_passable(ix, iz);
        if res.is_none() {
            self.unreachable_snaps = self.unreachable_snaps.saturating_add(1);
        }
        res
    }

    /// Deterministic integer (`i64`) Amanatides-Woo supercover grid DDA line-of-sight check.
    /// Returns `true` iff every crossed cell along the segment `(x0, z0) -> (x1, z1)` (including
    /// both orthogonal bridge cells on exact vertex crossings) is passable (`cost != NAV_WALL`).
    #[inline]
    pub fn grid_line_of_sight(&self, x0: f32, z0: f32, x1: f32, z1: f32) -> bool {
        self.grid_line_of_sight_max_cost(x0, z0, x1, z1, NAV_WALL - 1)
    }

    /// Same as [`Self::grid_line_of_sight`], additionally requiring every visited cell to have
    /// traversal cost `<= max_cost` (prevents straight shortcuts across high-cost terrain stamps).
    pub fn grid_line_of_sight_max_cost(
        &self,
        x0: f32,
        z0: f32,
        x1: f32,
        z1: f32,
        max_cost: u8,
    ) -> bool {
        let Some((ix0, iz0)) = self.world_to_cell_raw(x0, z0) else {
            return false;
        };
        let Some((ix1, iz1)) = self.world_to_cell_raw(x1, z1) else {
            return false;
        };
        let w = self.desc.w as usize;
        let h = self.desc.h as usize;
        if w < 3 || h < 3 {
            return false;
        }
        let c0 = self.cost[iz0 * w + ix0];
        let c1 = self.cost[iz1 * w + ix1];
        if c0 == NAV_WALL || c1 == NAV_WALL || c1 > max_cost {
            return false;
        }
        if ix0 == ix1 && iz0 == iz1 {
            return true;
        }

        let ox = self.desc.origin[0];
        let oz = self.desc.origin[1];
        let fx0 = ((x0 - ox) * self.inv_cell).clamp(0.0, (w as f32) - 1.0e-4);
        let fz0 = ((z0 - oz) * self.inv_cell).clamp(0.0, (h as f32) - 1.0e-4);
        let fx1 = ((x1 - ox) * self.inv_cell).clamp(0.0, (w as f32) - 1.0e-4);
        let fz1 = ((z1 - oz) * self.inv_cell).clamp(0.0, (h as f32) - 1.0e-4);

        let sub_x0 = (((fx0 - (ix0 as f32)) * 256.0) as i64).clamp(0, 255);
        let sub_z0 = (((fz0 - (iz0 as f32)) * 256.0) as i64).clamp(0, 255);
        let sub_x1 = (((fx1 - (ix1 as f32)) * 256.0) as i64).clamp(0, 255);
        let sub_z1 = (((fz1 - (iz1 as f32)) * 256.0) as i64).clamp(0, 255);

        let px0 = (ix0 as i64) * 256 + sub_x0;
        let pz0 = (iz0 as i64) * 256 + sub_z0;
        let px1 = (ix1 as i64) * 256 + sub_x1;
        let pz1 = (iz1 as i64) * 256 + sub_z1;

        let dx = px1 - px0;
        let dz = pz1 - pz0;
        let adx = dx.abs();
        let adz = dz.abs();

        let mut ix = ix0 as isize;
        let mut iz = iz0 as isize;
        let ex = ix1 as isize;
        let ez = iz1 as isize;

        let cell_ok = |cx: isize, cz: isize| -> bool {
            if cx < 0 || cz < 0 || (cx as usize) >= w || (cz as usize) >= h {
                return false;
            }
            let cv = self.cost[(cz as usize) * w + (cx as usize)];
            cv != NAV_WALL && cv <= max_cost
        };

        if adx == 0 {
            let sz: isize = if ez > iz { 1 } else { -1 };
            while iz != ez {
                iz += sz;
                if !cell_ok(ix, iz) {
                    return false;
                }
            }
            return true;
        }
        if adz == 0 {
            let sx: isize = if ex > ix { 1 } else { -1 };
            while ix != ex {
                ix += sx;
                if !cell_ok(ix, iz) {
                    return false;
                }
            }
            return true;
        }

        let step_x: isize = if dx > 0 { 1 } else { -1 };
        let step_z: isize = if dz > 0 { 1 } else { -1 };
        let mut rx: i64 = if dx > 0 {
            ((ix as i64) + 1) * 256 - px0
        } else {
            px0 - (ix as i64) * 256
        };
        let mut rz: i64 = if dz > 0 {
            ((iz as i64) + 1) * 256 - pz0
        } else {
            pz0 - (iz as i64) * 256
        };

        let max_steps = ix0.abs_diff(ix1) + iz0.abs_diff(iz1) + 4;
        for _ in 0..max_steps {
            if ix == ex && iz == ez {
                return true;
            }
            let can_x = ix != ex;
            let can_z = iz != ez;
            if !can_x {
                iz += step_z;
                rz += 256;
                if !cell_ok(ix, iz) {
                    return false;
                }
                continue;
            }
            if !can_z {
                ix += step_x;
                rx += 256;
                if !cell_ok(ix, iz) {
                    return false;
                }
                continue;
            }

            let lhs = rx * adz;
            let rhs = rz * adx;
            if lhs < rhs {
                ix += step_x;
                rx += 256;
                if !cell_ok(ix, iz) {
                    return false;
                }
            } else if rhs < lhs {
                iz += step_z;
                rz += 256;
                if !cell_ok(ix, iz) {
                    return false;
                }
            } else {
                if !cell_ok(ix + step_x, iz) || !cell_ok(ix, iz + step_z) {
                    return false;
                }
                ix += step_x;
                iz += step_z;
                rx += 256;
                rz += 256;
                if !cell_ok(ix, iz) {
                    return false;
                }
            }
        }
        ix == ex && iz == ez
    }

    #[inline(always)]
    const fn mix_cell_hash(cell: usize, val: u8) -> u64 {
        let mut z = (((cell as u64) << 8) | (val as u64)).wrapping_add(0x9E37_79B9_7F4A_7C15);
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn mix_header_hash(&self) -> u64 {
        let mut h = 0xCBF2_9CE4_8422_2325u64;
        #[inline(always)]
        fn mix(h: &mut u64, bytes: &[u8]) {
            for &b in bytes {
                *h ^= b as u64;
                *h = h.wrapping_mul(0x0000_0100_0000_01B3);
            }
        }
        mix(&mut h, &self.desc.w.to_le_bytes());
        mix(&mut h, &self.desc.h.to_le_bytes());
        mix(&mut h, &self.desc.origin[0].to_bits().to_le_bytes());
        mix(&mut h, &self.desc.origin[1].to_bits().to_le_bytes());
        mix(&mut h, &self.desc.cell_m.to_bits().to_le_bytes());
        h
    }

    pub fn recompute_hash(&mut self) {
        let mut h = self.mix_header_hash();
        let count = self.cell_count();
        for (c, &v) in self.cost[..count].iter().enumerate() {
            h ^= Self::mix_cell_hash(c, v);
        }
        self.grid_hash = h;
    }
}
