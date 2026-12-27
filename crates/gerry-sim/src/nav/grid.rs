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
            }
            self.scene_epoch_seen = sc_epoch;
            self.rebuild_effective_cost();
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
        self.recompute_hash();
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
        let eff_cost = if cost == 254 { NAV_WALL } else { cost.max(1) };
        self.stamps[idx] = NavCircleStamp {
            active: true,
            stamp_id,
            x,
            z,
            radius,
            cost: eff_cost,
        };
        self.stamp_epoch = self.stamp_epoch.wrapping_add(1);
        let prev_hash = self.grid_hash;
        self.rebuild_effective_cost();
        self.grid_hash != prev_hash
    }

    pub fn unstamp(&mut self, stamp_id: u32) -> bool {
        let mut found = false;
        for s in &mut self.stamps {
            if s.active && s.stamp_id == stamp_id {
                *s = NavCircleStamp::default();
                found = true;
            }
        }
        if !found {
            return false;
        }
        self.stamp_epoch = self.stamp_epoch.wrapping_add(1);
        let prev_hash = self.grid_hash;
        self.rebuild_effective_cost();
        self.grid_hash != prev_hash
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

    fn recompute_hash(&mut self) {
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
        let count = self.cell_count();
        mix(&mut h, &self.cost[..count]);
        self.grid_hash = h;
    }
}
