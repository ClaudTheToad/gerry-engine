//! Two-Stream 64-Byte Cache-Aligned `Chunk4` AoSoA World (`AoSoAWorld`).
//!
//! Splits hot frustum-culling bounding spheres (`SpatialBoundsChunk4`, 64 B = 1 cache line
//! for 4 entities) from warm interpolation poses (`KinematicsTransformChunk4`, 192 B = 3 cache
//! lines for 4 entities), eliminating pure-SoA 17-page TLB/prefetcher thrashing and skipping
//! ~80% of cold transform memory reads on off-screen culled entities.
//!
//! Ref:
//! - Richard Fabian, *Data-Oriented Design* (Ch. 8 §8.11.1–8.11.2, Ch. 9 §9.6 & §9.11)
//! - Garney & Preisz, *Video Game Optimization* ("Fix Critical Stride Issues")

use crate::hibitset::HiBitSet64;

/// Maximum dynamic entities stored in `AoSoAWorld` (`51,200 = 50 * 1024`, multiple of `1024`).
/// Accommodates the `50,000`-entity stress benchmark plus `1,200` dynamic runtime spawn slots
/// while keeping static `.bss` well under the fixed `32.0 MiB` Wasm linear memory ceiling.
pub const WORLD_MAX_ENTITIES: usize = 51_200;
/// Number of 4-wide `Chunk4` SIMD blocks (`51,200 / 4 = 12,800`).
pub const WORLD_MAX_CHUNKS4: usize = WORLD_MAX_ENTITIES / 4;
/// Number of distinct `(mesh_id, material_id)` render cohort buckets (`32`).
pub const WORLD_COHORT_BUCKETS: usize = 32;

/// Sentinel radius (`-inf`) stored in inactive/tail `Chunk4` lanes so `-radius = +inf` and
/// `dist >= -radius` evaluates to `false` across all finite frustum plane distances with zero branches.
pub const INACTIVE_BOUND_RADIUS_SENTINEL: f32 = f32::NEG_INFINITY;

/// Stream A (HOT): Scanned linearly for ALL active renderable chunks (`12,800 * 64 B = 800 KiB`).
/// Exactly 1 CPU L1 cache line (64 bytes) for 4 entities -> 100% cache-line utilization!
#[repr(C, align(64))]
#[derive(Copy, Clone, Debug)]
pub struct SpatialBoundsChunk4 {
    pub curr_px: [f32; 4],
    pub curr_py: [f32; 4],
    pub curr_pz: [f32; 4],
    /// Conservative sphere radius (`base_radius * scale + motion_pad`), or
    /// `INACTIVE_BOUND_RADIUS_SENTINEL` (`-inf`) if inactive.
    pub bound_radius_padded: [f32; 4],
}

const _: () = assert!(core::mem::size_of::<SpatialBoundsChunk4>() == 64);
const _: () = assert!(core::mem::align_of::<SpatialBoundsChunk4>() == 64);

impl SpatialBoundsChunk4 {
    /// Strictly all-zero bit pattern so static `AoSoAWorld` resides in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            curr_px: [0.0; 4],
            curr_py: [0.0; 4],
            curr_pz: [0.0; 4],
            bound_radius_padded: [0.0; 4],
        }
    }

    #[inline]
    pub const fn inactive() -> Self {
        Self {
            curr_px: [0.0; 4],
            curr_py: [0.0; 4],
            curr_pz: [0.0; 4],
            bound_radius_padded: [INACTIVE_BOUND_RADIUS_SENTINEL; 4],
        }
    }
}

/// Stream B (WARM): Fetched lazily ONLY when `SpatialBoundsChunk4` passes 6-plane frustum culling
/// (`vis_mask != 0`), or during simulation tick integration (`12,800 * 192 B = 2.34 MiB`).
#[repr(C, align(64))]
#[derive(Copy, Clone, Debug)]
pub struct KinematicsTransformChunk4 {
    // Cache Line 0 (64 B): Previous world position + strictly positive uniform scale (`> 0.0`).
    pub prev_px: [f32; 4],
    pub prev_py: [f32; 4],
    pub prev_pz: [f32; 4],
    pub uniform_scale: [f32; 4],
    // Cache Line 1 (64 B): Previous unit orientation quaternion `(x, y, z, w)`.
    pub prev_qx: [f32; 4],
    pub prev_qy: [f32; 4],
    pub prev_qz: [f32; 4],
    pub prev_qw: [f32; 4],
    // Cache Line 2 (64 B): Current unit orientation quaternion `(x, y, z, w)`.
    pub curr_qx: [f32; 4],
    pub curr_qy: [f32; 4],
    pub curr_qz: [f32; 4],
    pub curr_qw: [f32; 4],
}

const _: () = assert!(core::mem::size_of::<KinematicsTransformChunk4>() == 192);
const _: () = assert!(core::mem::align_of::<KinematicsTransformChunk4>() == 64);

impl KinematicsTransformChunk4 {
    /// Strictly all-zero bit pattern so static `AoSoAWorld` resides in `.bss` (`SHT_NOBITS`).
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            prev_px: [0.0; 4],
            prev_py: [0.0; 4],
            prev_pz: [0.0; 4],
            uniform_scale: [0.0; 4],
            prev_qx: [0.0; 4],
            prev_qy: [0.0; 4],
            prev_qz: [0.0; 4],
            prev_qw: [0.0; 4],
            curr_qx: [0.0; 4],
            curr_qy: [0.0; 4],
            curr_qz: [0.0; 4],
            curr_qw: [0.0; 4],
        }
    }

    #[inline]
    pub const fn identity() -> Self {
        Self {
            prev_px: [0.0; 4],
            prev_py: [0.0; 4],
            prev_pz: [0.0; 4],
            uniform_scale: [1.0; 4],
            prev_qx: [0.0; 4],
            prev_qy: [0.0; 4],
            prev_qz: [0.0; 4],
            prev_qw: [1.0; 4],
            curr_qx: [0.0; 4],
            curr_qy: [0.0; 4],
            curr_qz: [0.0; 4],
            curr_qw: [1.0; 4],
        }
    }
}

/// Stream C (SIMULATION): 4-wide velocity & steering/ballistic auxiliary parameters (`64 B`).
#[repr(C, align(64))]
#[derive(Copy, Clone, Debug)]
pub struct MotionChunk4 {
    pub vel_x: [f32; 4],
    pub vel_y: [f32; 4],
    pub vel_z: [f32; 4],
    /// Angular spin rate (`rad/s`) for crowd/ballistic Tier-B entities.
    pub spin_rate: [f32; 4],
}

const _: () = assert!(core::mem::size_of::<MotionChunk4>() == 64);
const _: () = assert!(core::mem::align_of::<MotionChunk4>() == 64);

impl MotionChunk4 {
    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            vel_x: [0.0; 4],
            vel_y: [0.0; 4],
            vel_z: [0.0; 4],
            spin_rate: [0.0; 4],
        }
    }
}

/// Compact 8-byte per-chunk4 navigation state (`8` chunks per 64 B cache line).
///
/// `slot_flags[lane]` packs:
/// - bit 7 (`0x80`): active/nav-enabled lane flag (`0` = disabled / unassigned / freed)
/// - bits `0..=1` (`0x03`): goal slot index (`0..NAV_MAX_SLOTS`)
///
/// `speed_q[lane]` encodes target speed in `0.1 m/s` increments (`0..=255` -> `0.0..=25.5 m/s`).
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct NavChunk4 {
    pub slot_flags: [u8; 4],
    pub speed_q: [u8; 4],
}

const _: () = assert!(core::mem::size_of::<NavChunk4>() == 8);
const _: () = assert!(core::mem::align_of::<NavChunk4>() == 8);

impl NavChunk4 {
    pub const ENABLED_BIT: u8 = 0x80;
    pub const SLOT_MASK: u8 = 0x03;

    #[inline]
    pub const fn zeroed() -> Self {
        Self {
            slot_flags: [0; 4],
            speed_q: [0; 4],
        }
    }

    #[inline(always)]
    pub const fn is_enabled(&self, lane: usize) -> bool {
        (self.slot_flags[lane] & Self::ENABLED_BIT) != 0
    }

    #[inline(always)]
    pub const fn enabled_mask(&self) -> u8 {
        let m0 = (self.slot_flags[0] >> 7) & 1;
        let m1 = ((self.slot_flags[1] >> 7) & 1) << 1;
        let m2 = ((self.slot_flags[2] >> 7) & 1) << 2;
        let m3 = ((self.slot_flags[3] >> 7) & 1) << 3;
        m0 | m1 | m2 | m3
    }

    #[inline(always)]
    pub const fn slot(&self, lane: usize) -> usize {
        (self.slot_flags[lane] & Self::SLOT_MASK) as usize
    }

    #[inline(always)]
    pub const fn speed(&self, lane: usize) -> f32 {
        (self.speed_q[lane] as f32) * 0.1
    }

    #[inline(always)]
    pub fn assign_lane(&mut self, lane: usize, slot: u8, speed_q: u8) {
        self.slot_flags[lane] = Self::ENABLED_BIT | (slot & Self::SLOT_MASK);
        self.speed_q[lane] = speed_q;
    }

    #[inline(always)]
    pub fn clear_lane(&mut self, lane: usize) {
        self.slot_flags[lane] = 0;
        self.speed_q[lane] = 0;
    }
}

/// Registered `(mesh_id, material_id)` pair for each of the `32` cohort draw buckets.
#[repr(C)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CohortArchetype {
    pub mesh_id: u32,
    pub material_id: u32,
}

/// Complete pre-allocated `.bss`-resident AoSoA Entity World (`~4.15 MiB` fixed footprint).
#[repr(C, align(64))]
pub struct AoSoAWorld {
    pub bounds: [SpatialBoundsChunk4; WORLD_MAX_CHUNKS4],
    pub transforms: [KinematicsTransformChunk4; WORLD_MAX_CHUNKS4],
    pub motion: [MotionChunk4; WORLD_MAX_CHUNKS4],
    /// Render cohort bucket index (`0..31`) per entity slot.
    pub entity_bucket: [u8; WORLD_MAX_ENTITIES],
    /// Wrapping 16-bit discontinuity epoch per entity slot (`100 KiB` `.bss`), incremented on
    /// spawn, despawn, teleport, renderable toggle, and hierarchy snap resets.
    pub pose_epoch: [u16; WORLD_MAX_ENTITIES],
    /// Base unpadded sphere radius per entity slot (used when syncing awake Rapier bodies).
    pub base_radius: [f32; WORLD_MAX_ENTITIES],
    /// Archetype `(mesh_id, material_id)` table indexed by `bucket_id` (`0..32`).
    pub cohorts: [CohortArchetype; WORLD_COHORT_BUCKETS],

    // Hierarchical Component & Tier Bitsets
    pub mask_active: HiBitSet64,
    pub mask_renderable: HiBitSet64,
    /// Tier-B orbital/steering AI crowd entities (`32,000` entities).
    pub mask_tier_b_crowd: HiBitSet64,
    /// Tier-B ballistic/bouncing shard entities (`8,000` entities).
    pub mask_tier_b_ballistic: HiBitSet64,
    /// Entities participating in Pass-1 `d^2` 2-bit LOD packing (`VisibleChunkEntry._pad`).
    pub mask_lod_crowd: HiBitSet64,
    /// Vertical Slice Tier-B high-density projectile entities (strict IEEE 4-wide step).
    pub mask_tier_b_bullets: HiBitSet64,
}

impl AoSoAWorld {
    /// Strictly all-zero bit pattern so the static `~4.15 MiB` `AOSOA_WORLD` resides 100%
    /// in `.bss` (`SHT_NOBITS`, 0 bytes in the `.wasm` `.data` section!).
    /// Call `clear()` (done automatically in `sim_init`) before spawning entities.
    pub const fn zeroed() -> Self {
        Self {
            bounds: [SpatialBoundsChunk4::zeroed(); WORLD_MAX_CHUNKS4],
            transforms: [KinematicsTransformChunk4::zeroed(); WORLD_MAX_CHUNKS4],
            motion: [MotionChunk4::zeroed(); WORLD_MAX_CHUNKS4],
            entity_bucket: [0u8; WORLD_MAX_ENTITIES],
            pose_epoch: [0u16; WORLD_MAX_ENTITIES],
            base_radius: [0.0f32; WORLD_MAX_ENTITIES],
            cohorts: [CohortArchetype {
                mesh_id: 0,
                material_id: 0,
            }; WORLD_COHORT_BUCKETS],
            mask_active: HiBitSet64::new(),
            mask_renderable: HiBitSet64::new(),
            mask_tier_b_crowd: HiBitSet64::new(),
            mask_tier_b_ballistic: HiBitSet64::new(),
            mask_lod_crowd: HiBitSet64::new(),
            mask_tier_b_bullets: HiBitSet64::new(),
        }
    }

    /// Allocates a strictly all-zero `AoSoAWorld` directly on the heap without staging
    /// `~4.3 MiB` on the call stack (safe on 1 MiB Windows/Wasm stacks).
    pub fn boxed_zeroed() -> Box<Self> {
        let layout = std::alloc::Layout::new::<Self>();
        // SAFETY: `AoSoAWorld::zeroed()` is strictly all-zero bits and `layout.size() > 0`.
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut Self };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        // SAFETY: `ptr` was allocated via the global allocator with `Layout::new::<Self>()`.
        unsafe { Box::from_raw(ptr) }
    }

    /// Allocates and initializes an empty `AoSoAWorld` (with `-inf` inactive sentinels,
    /// identity transforms, and canonical cohort table) directly on the heap without
    /// overflowing 1 MiB Windows/Wasm call stacks.
    ///
    /// Note: `AoSoAWorld` (`~4.3 MiB`) intentionally does NOT implement `Default` or a public
    /// by-value `new()` constructor so callers cannot accidentally stage `4.3 MiB` on a 1 MiB
    /// Windows/Wasm call stack. Use `AoSoAWorld::zeroed()` strictly inside `static` `.bss` items
    /// (followed by `.clear()`), or `AoSoAWorld::boxed_initialized()` for heap allocation.
    pub fn boxed_initialized() -> Box<Self> {
        let mut world = Self::boxed_zeroed();
        world.clear();
        world
    }

    pub fn clear(&mut self) {
        self.bounds.fill(SpatialBoundsChunk4::inactive());
        self.transforms.fill(KinematicsTransformChunk4::identity());
        self.motion.fill(MotionChunk4::zeroed());
        self.entity_bucket.fill(0);
        self.pose_epoch.fill(0);
        self.base_radius.fill(0.5);
        for (i, cohort) in self.cohorts.iter_mut().enumerate() {
            *cohort = CohortArchetype {
                mesh_id: (i as u32) & 0x3,
                material_id: (i as u32) >> 2,
            };
        }
        self.mask_active.clear();
        self.mask_renderable.clear();
        self.mask_tier_b_crowd.clear();
        self.mask_tier_b_ballistic.clear();
        self.mask_lod_crowd.clear();
        self.mask_tier_b_bullets.clear();
    }

    #[inline(always)]
    pub const fn active_entity_count(&self) -> u32 {
        self.mask_active.len()
    }

    /// Wrapping-increments the discontinuity `pose_epoch` for `idx` so GPU temporal history
    /// invalidates `t-1` motion vectors across spawns, despawns, teleports, and pose snaps.
    #[inline]
    pub fn bump_pose_epoch(&mut self, idx: usize) {
        if idx < WORLD_MAX_ENTITIES {
            self.pose_epoch[idx] = self.pose_epoch[idx].wrapping_add(1);
        }
    }

    /// Initializes an entity slot in AoSoA storage with identical `prev` and `curr` pose.
    /// `bound_radius` is unscaled local bounding radius (scaled automatically by `scale`).
    #[allow(clippy::too_many_arguments)]
    #[inline]
    pub fn spawn_entity_at(
        &mut self,
        entity_id: u32,
        pos: [f32; 3],
        quat: [f32; 4],
        scale: f32,
        bound_radius: f32,
        vel: [f32; 3],
        spin_rate: f32,
        bucket_id: u8,
        renderable: bool,
    ) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let chunk = idx >> 2;
        let lane = idx & 3;
        let safe_scale = if scale.is_finite() && scale > 1.0e-5 {
            scale
        } else {
            1.0e-5
        };
        let safe_bound = if bound_radius.is_finite() {
            bound_radius.max(0.05)
        } else {
            0.05
        };
        let scaled_radius = (safe_bound * safe_scale).max(0.05);
        let safe_pos = [
            if pos[0].is_finite() { pos[0] } else { 0.0 },
            if pos[1].is_finite() { pos[1] } else { 0.0 },
            if pos[2].is_finite() { pos[2] } else { 0.0 },
        ];
        let safe_vel = [
            if vel[0].is_finite() { vel[0] } else { 0.0 },
            if vel[1].is_finite() { vel[1] } else { 0.0 },
            if vel[2].is_finite() { vel[2] } else { 0.0 },
        ];
        let safe_spin = if spin_rate.is_finite() {
            spin_rate
        } else {
            0.0
        };
        let q_len_sq =
            quat[0] * quat[0] + quat[1] * quat[1] + quat[2] * quat[2] + quat[3] * quat[3];
        let safe_quat = if q_len_sq.is_finite() && q_len_sq > 1.0e-12 {
            let inv = 1.0 / q_len_sq.sqrt();
            [quat[0] * inv, quat[1] * inv, quat[2] * inv, quat[3] * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };

        let b = &mut self.bounds[chunk];
        b.curr_px[lane] = safe_pos[0];
        b.curr_py[lane] = safe_pos[1];
        b.curr_pz[lane] = safe_pos[2];
        b.bound_radius_padded[lane] = if renderable {
            scaled_radius
        } else {
            INACTIVE_BOUND_RADIUS_SENTINEL
        };

        let t = &mut self.transforms[chunk];
        t.prev_px[lane] = safe_pos[0];
        t.prev_py[lane] = safe_pos[1];
        t.prev_pz[lane] = safe_pos[2];
        t.uniform_scale[lane] = safe_scale;
        t.prev_qx[lane] = safe_quat[0];
        t.prev_qy[lane] = safe_quat[1];
        t.prev_qz[lane] = safe_quat[2];
        t.prev_qw[lane] = safe_quat[3];
        t.curr_qx[lane] = safe_quat[0];
        t.curr_qy[lane] = safe_quat[1];
        t.curr_qz[lane] = safe_quat[2];
        t.curr_qw[lane] = safe_quat[3];

        let m = &mut self.motion[chunk];
        m.vel_x[lane] = safe_vel[0];
        m.vel_y[lane] = safe_vel[1];
        m.vel_z[lane] = safe_vel[2];
        m.spin_rate[lane] = safe_spin;

        self.entity_bucket[idx] = bucket_id & ((WORLD_COHORT_BUCKETS - 1) as u8);
        self.base_radius[idx] = scaled_radius;

        self.mask_active.insert(entity_id);
        if renderable {
            self.mask_renderable.insert(entity_id);
        } else {
            self.mask_renderable.remove(entity_id);
        }
        self.bump_pose_epoch(idx);
    }

    /// Sets conservative motion padding (`base_radius * scale + motion_pad`) on an active entity
    /// so `prev -> curr` interpolation never pops at frustum edges.
    #[inline(always)]
    pub fn set_motion_pad(&mut self, entity_id: u32, motion_pad: f32) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let b = &mut self.bounds[idx >> 2];
        let lane = idx & 3;
        if b.bound_radius_padded[lane] >= 0.0 {
            b.bound_radius_padded[lane] = self.base_radius[idx] + motion_pad.max(0.0);
        }
    }

    /// Snapshots `curr -> prev` for a specific entity BEFORE advancing a fixed 60 Hz physics tick
    /// (used selectively for ONLY the `<= 2,200` awake Rapier rigid bodies so sleeping bodies pay 0 cost!).
    #[inline(always)]
    pub fn snapshot_curr_to_prev_single(&mut self, entity_id: u32) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let chunk = idx >> 2;
        let lane = idx & 3;
        let b = &self.bounds[chunk];
        let t = &mut self.transforms[chunk];
        t.prev_px[lane] = b.curr_px[lane];
        t.prev_py[lane] = b.curr_py[lane];
        t.prev_pz[lane] = b.curr_pz[lane];
        t.prev_qx[lane] = t.curr_qx[lane];
        t.prev_qy[lane] = t.curr_qy[lane];
        t.prev_qz[lane] = t.curr_qz[lane];
        t.prev_qw[lane] = t.curr_qw[lane];
    }

    /// Writes a newly solved current pose (`pos`, `quat`) for an awake entity,
    /// guarding against non-finite solver blowups (`NaN`/`Inf`) and unnormalized quaternions.
    #[inline(always)]
    pub fn write_awake_pose(
        &mut self,
        entity_id: u32,
        pos: [f32; 3],
        quat: [f32; 4],
        speed_pad: f32,
    ) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        if !pos[0].is_finite() || !pos[1].is_finite() || !pos[2].is_finite() {
            return;
        }
        let q_len_sq =
            quat[0] * quat[0] + quat[1] * quat[1] + quat[2] * quat[2] + quat[3] * quat[3];
        let safe_quat = if q_len_sq.is_finite() && q_len_sq > 1.0e-12 {
            let inv = 1.0 / q_len_sq.sqrt();
            [quat[0] * inv, quat[1] * inv, quat[2] * inv, quat[3] * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };
        let safe_pad = if speed_pad.is_finite() {
            speed_pad.max(0.0)
        } else {
            0.0
        };
        let chunk = idx >> 2;
        let lane = idx & 3;
        let b = &mut self.bounds[chunk];
        b.curr_px[lane] = pos[0];
        b.curr_py[lane] = pos[1];
        b.curr_pz[lane] = pos[2];
        if b.bound_radius_padded[lane] >= 0.0 {
            b.bound_radius_padded[lane] = self.base_radius[idx] + safe_pad;
        }
        let t = &mut self.transforms[chunk];
        t.curr_qx[lane] = safe_quat[0];
        t.curr_qy[lane] = safe_quat[1];
        t.curr_qz[lane] = safe_quat[2];
        t.curr_qw[lane] = safe_quat[3];
    }

    /// Teleports an entity cleanly (e.g. recycled player projectile) so `prev == curr` (no lerp streak!),
    /// sanitizing non-finite `pos` or degenerate `quat` inputs.
    #[inline]
    pub fn teleport_entity(
        &mut self,
        entity_id: u32,
        pos: [f32; 3],
        quat: [f32; 4],
        renderable: bool,
    ) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let safe_pos = [
            if pos[0].is_finite() { pos[0] } else { 0.0 },
            if pos[1].is_finite() { pos[1] } else { 0.0 },
            if pos[2].is_finite() { pos[2] } else { 0.0 },
        ];
        let q_len_sq =
            quat[0] * quat[0] + quat[1] * quat[1] + quat[2] * quat[2] + quat[3] * quat[3];
        let safe_quat = if q_len_sq.is_finite() && q_len_sq > 1.0e-12 {
            let inv = 1.0 / q_len_sq.sqrt();
            [quat[0] * inv, quat[1] * inv, quat[2] * inv, quat[3] * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };
        let chunk = idx >> 2;
        let lane = idx & 3;
        let b = &mut self.bounds[chunk];
        b.curr_px[lane] = safe_pos[0];
        b.curr_py[lane] = safe_pos[1];
        b.curr_pz[lane] = safe_pos[2];
        b.bound_radius_padded[lane] = if renderable {
            self.base_radius[idx] + 0.5
        } else {
            INACTIVE_BOUND_RADIUS_SENTINEL
        };
        let t = &mut self.transforms[chunk];
        t.prev_px[lane] = safe_pos[0];
        t.prev_py[lane] = safe_pos[1];
        t.prev_pz[lane] = safe_pos[2];
        t.prev_qx[lane] = safe_quat[0];
        t.prev_qy[lane] = safe_quat[1];
        t.prev_qz[lane] = safe_quat[2];
        t.prev_qw[lane] = safe_quat[3];
        t.curr_qx[lane] = safe_quat[0];
        t.curr_qy[lane] = safe_quat[1];
        t.curr_qz[lane] = safe_quat[2];
        t.curr_qw[lane] = safe_quat[3];

        if renderable {
            self.mask_renderable.insert(entity_id);
        } else {
            self.mask_renderable.remove(entity_id);
        }
        self.bump_pose_epoch(idx);
    }

    #[inline(always)]
    pub fn entity_position(&self, entity_id: u32) -> [f32; 3] {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return [0.0; 3];
        }
        let b = &self.bounds[idx >> 2];
        let lane = idx & 3;
        [b.curr_px[lane], b.curr_py[lane], b.curr_pz[lane]]
    }

    /// Reads an entity's current `(pos, quat)` pose `[px, py, pz]` and `[qx, qy, qz, qw]`.
    #[inline(always)]
    pub fn entity_pose(&self, entity_id: u32) -> ([f32; 3], [f32; 4]) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return ([0.0; 3], [0.0, 0.0, 0.0, 1.0]);
        }
        let chunk = idx >> 2;
        let lane = idx & 3;
        let b = &self.bounds[chunk];
        let t = &self.transforms[chunk];
        (
            [b.curr_px[lane], b.curr_py[lane], b.curr_pz[lane]],
            [
                t.curr_qx[lane],
                t.curr_qy[lane],
                t.curr_qz[lane],
                t.curr_qw[lane],
            ],
        )
    }

    /// Reads an entity's current `(pos, quat, uniform_scale)` tuple.
    #[inline(always)]
    pub fn entity_pose_scale(&self, entity_id: u32) -> ([f32; 3], [f32; 4], f32) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return ([0.0; 3], [0.0, 0.0, 0.0, 1.0], 1.0);
        }
        let chunk = idx >> 2;
        let lane = idx & 3;
        let b = &self.bounds[chunk];
        let t = &self.transforms[chunk];
        (
            [b.curr_px[lane], b.curr_py[lane], b.curr_pz[lane]],
            [
                t.curr_qx[lane],
                t.curr_qy[lane],
                t.curr_qz[lane],
                t.curr_qw[lane],
            ],
            t.uniform_scale[lane],
        )
    }

    /// Reads an entity's current linear velocity `[vx, vy, vz]`.
    #[inline(always)]
    pub fn entity_vel(&self, entity_id: u32) -> [f32; 3] {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return [0.0; 3];
        }
        let chunk = idx >> 2;
        let lane = idx & 3;
        let m = &self.motion[chunk];
        [m.vel_x[lane], m.vel_y[lane], m.vel_z[lane]]
    }

    /// Writes a topologically propagated parent-child pose into `entity_id`, snapshotting
    /// `prev <- curr` before updating `curr` (unless `snap_prev == true`, where `prev == curr`).
    #[inline(always)]
    pub fn write_hierarchy_pose(
        &mut self,
        entity_id: u32,
        pos: [f32; 3],
        quat: [f32; 4],
        scale: f32,
        snap_prev: bool,
    ) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        if !pos[0].is_finite() || !pos[1].is_finite() || !pos[2].is_finite() {
            return;
        }
        let q_len_sq =
            quat[0] * quat[0] + quat[1] * quat[1] + quat[2] * quat[2] + quat[3] * quat[3];
        let safe_quat = if q_len_sq.is_finite() && q_len_sq > 1.0e-12 {
            let inv = 1.0 / q_len_sq.sqrt();
            [quat[0] * inv, quat[1] * inv, quat[2] * inv, quat[3] * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };
        let safe_scale = if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        };

        let chunk = idx >> 2;
        let lane = idx & 3;
        let b = &mut self.bounds[chunk];
        let t = &mut self.transforms[chunk];

        if snap_prev {
            t.prev_px[lane] = pos[0];
            t.prev_py[lane] = pos[1];
            t.prev_pz[lane] = pos[2];
            t.prev_qx[lane] = safe_quat[0];
            t.prev_qy[lane] = safe_quat[1];
            t.prev_qz[lane] = safe_quat[2];
            t.prev_qw[lane] = safe_quat[3];
        } else {
            t.prev_px[lane] = b.curr_px[lane];
            t.prev_py[lane] = b.curr_py[lane];
            t.prev_pz[lane] = b.curr_pz[lane];
            t.prev_qx[lane] = t.curr_qx[lane];
            t.prev_qy[lane] = t.curr_qy[lane];
            t.prev_qz[lane] = t.curr_qz[lane];
            t.prev_qw[lane] = t.curr_qw[lane];
        }

        b.curr_px[lane] = pos[0];
        b.curr_py[lane] = pos[1];
        b.curr_pz[lane] = pos[2];
        let old_scale = t.uniform_scale[lane];
        t.uniform_scale[lane] = safe_scale;
        if old_scale > 1.0e-6 && (old_scale - safe_scale).abs() > 1.0e-6 {
            self.base_radius[idx] *= safe_scale / old_scale;
            if b.bound_radius_padded[lane] >= 0.0 {
                b.bound_radius_padded[lane] = self.base_radius[idx].max(0.05) + 0.5;
            }
        }
        t.curr_qx[lane] = safe_quat[0];
        t.curr_qy[lane] = safe_quat[1];
        t.curr_qz[lane] = safe_quat[2];
        t.curr_qw[lane] = safe_quat[3];
        if snap_prev {
            self.bump_pose_epoch(idx);
        }
    }

    /// Clears all component/tier masks and resets sentinel bounds on `entity_id` without heap allocations.
    #[inline]
    pub fn despawn_entity(&mut self, entity_id: u32) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let chunk = idx >> 2;
        let lane = idx & 3;
        self.bounds[chunk].bound_radius_padded[lane] = INACTIVE_BOUND_RADIUS_SENTINEL;
        self.motion[chunk].vel_x[lane] = 0.0;
        self.motion[chunk].vel_y[lane] = 0.0;
        self.motion[chunk].vel_z[lane] = 0.0;
        self.motion[chunk].spin_rate[lane] = 0.0;
        self.entity_bucket[idx] = 0;
        self.base_radius[idx] = 0.0;
        self.mask_active.remove(entity_id);
        self.mask_renderable.remove(entity_id);
        self.mask_tier_b_crowd.remove(entity_id);
        self.mask_tier_b_ballistic.remove(entity_id);
        self.mask_lod_crowd.remove(entity_id);
        self.mask_tier_b_bullets.remove(entity_id);
        self.bump_pose_epoch(idx);
    }

    /// Toggles renderable culling participation for an already-spawned entity.
    #[inline]
    pub fn set_renderable(&mut self, entity_id: u32, renderable: bool) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let was_renderable = self.mask_renderable.contains(entity_id);
        let b = &mut self.bounds[idx >> 2];
        let lane = idx & 3;
        if renderable {
            b.bound_radius_padded[lane] = self.base_radius[idx].max(0.05);
            self.mask_renderable.insert(entity_id);
        } else {
            b.bound_radius_padded[lane] = INACTIVE_BOUND_RADIUS_SENTINEL;
            self.mask_renderable.remove(entity_id);
        }
        if was_renderable != renderable {
            self.bump_pose_epoch(idx);
        }
    }

    /// Updates `vel_*` for a Tier-B / light entity directly.
    #[inline]
    pub fn set_entity_velocity(&mut self, entity_id: u32, vel: [f32; 3]) {
        let idx = entity_id as usize;
        if idx >= WORLD_MAX_ENTITIES {
            return;
        }
        let m = &mut self.motion[idx >> 2];
        let lane = idx & 3;
        m.vel_x[lane] = if vel[0].is_finite() { vel[0] } else { 0.0 };
        m.vel_y[lane] = if vel[1].is_finite() { vel[1] } else { 0.0 };
        m.vel_z[lane] = if vel[2].is_finite() { vel[2] } else { 0.0 };
    }
}
