//! Vertical Slice Tier-B High-Density Projectile Pool (up to `10,000` live bullets in Stress).

use super::level::{
    SLICE_ARENA_BOUNDS, SLICE_DOOR_MAX, SLICE_DOOR_MIN, SLICE_SOLID_CELL_M, SLICE_SOLID_H,
    SLICE_SOLID_LEN, SLICE_SOLID_ORIGIN, SLICE_SOLID_W,
};
use crate::aosoa::AoSoAWorld;
use crate::simd_kernels::{step_bullets_simd, BulletSimStepSummary};
use crate::static_scene::StaticScene;
use gerry_abi::GCOL_SHAPE_FLAG_PHYS;

pub const SLICE_BULLET_ENTITY_BASE: usize = 1024;
pub const SLICE_BULLET_MAX_CAPACITY: usize = 10_000;
pub const SLICE_BULLET_COHORT_BUCKET: u8 = 30;

/// Difficulty caps for simultaneous live projectiles: Stress `10,000`, Normal `6,500`, Story `3,000`, Mobile `3,500`.
#[inline]
pub const fn bullet_capacity_for_difficulty(difficulty: u32) -> usize {
    match difficulty {
        0 => 3_000,
        2 => SLICE_BULLET_MAX_CAPACITY,
        3 => 3_500,
        _ => 6_500,
    }
}

pub struct SliceBullets {
    pub capacity: usize,
    pub alive_count: u32,
    pub peak_alive: u32,
    free_stack: Vec<u16>,
    ttl_ticks: Vec<u16>,
    active_flags: Vec<u8>,
    despawn_scratch: Vec<u32>,
    solid_grid: Vec<u8>,
    cached_scene_epoch: u32,
    pub total_spawned: u32,
}

impl SliceBullets {
    /// Pre-allocates all bullet buffers once at slice initialization (zero steady-state allocations).
    pub fn new(difficulty: u32, scene: &StaticScene) -> Self {
        let cap = bullet_capacity_for_difficulty(difficulty).min(SLICE_BULLET_MAX_CAPACITY);
        let mut free_stack = Vec::with_capacity(cap);
        for i in (0..cap).rev() {
            free_stack.push(i as u16);
        }
        let mut solid_grid = vec![0u8; SLICE_SOLID_LEN];
        scene.rasterize_solid_grid(
            SLICE_SOLID_ORIGIN,
            SLICE_SOLID_CELL_M,
            SLICE_SOLID_W,
            SLICE_SOLID_H,
            0.25,
            3.2,
            0.05,
            GCOL_SHAPE_FLAG_PHYS,
            super::level::SLICE_DOOR_GROUP_ID,
            &mut solid_grid,
        );
        Self {
            capacity: cap,
            alive_count: 0,
            peak_alive: 0,
            free_stack,
            ttl_ticks: vec![0u16; cap],
            active_flags: vec![0u8; cap],
            despawn_scratch: vec![0u32; cap],
            solid_grid,
            cached_scene_epoch: scene.epoch(),
            total_spawned: 0,
        }
    }

    /// Spawns a single Tier-B bullet inside `AoSoAWorld` at zero heap cost. Returns `false` if at cap.
    #[inline]
    pub fn spawn(
        &mut self,
        aosoa: &mut AoSoAWorld,
        pos: [f32; 3],
        vel: [f32; 3],
        ttl_ticks: u16,
    ) -> bool {
        let Some(local) = self.free_stack.pop() else {
            return false;
        };
        let li = local as usize;
        self.active_flags[li] = 1;
        self.ttl_ticks[li] = ttl_ticks.max(1);
        self.alive_count += 1;
        if self.alive_count > self.peak_alive {
            self.peak_alive = self.alive_count;
        }
        self.total_spawned += 1;

        let eid = (SLICE_BULLET_ENTITY_BASE + li) as u32;
        aosoa.spawn_entity_at(
            eid,
            pos,
            [0.0, 0.0, 0.0, 1.0],
            0.22,
            0.22,
            vel,
            0.0,
            SLICE_BULLET_COHORT_BUCKET,
            true,
        );
        aosoa.mask_tier_b_bullets.insert(eid);
        true
    }

    #[inline]
    fn despawn_by_entity_id(&mut self, aosoa: &mut AoSoAWorld, eid: u32) {
        let idx = eid as usize;
        if idx < SLICE_BULLET_ENTITY_BASE {
            return;
        }
        let li = idx - SLICE_BULLET_ENTITY_BASE;
        if li < self.capacity && self.active_flags[li] != 0 {
            self.active_flags[li] = 0;
            self.ttl_ticks[li] = 0;
            self.alive_count = self.alive_count.saturating_sub(1);
            self.free_stack.push(li as u16);
            aosoa.despawn_entity(eid);
        }
    }

    /// Cancels all live bullets within `radius` meters of `center` (Pulse ability), returning count.
    pub fn cancel_in_radius(
        &mut self,
        aosoa: &mut AoSoAWorld,
        center: [f32; 3],
        radius: f32,
    ) -> u32 {
        let r2 = radius * radius;
        let mut to_kill = 0usize;
        for li in 0..self.capacity {
            if self.active_flags[li] == 0 {
                continue;
            }
            let eid = (SLICE_BULLET_ENTITY_BASE + li) as u32;
            let p = aosoa.entity_position(eid);
            let dx = p[0] - center[0];
            let dy = p[1] - center[1];
            let dz = p[2] - center[2];
            if dx * dx + dy * dy + dz * dz <= r2 {
                self.despawn_scratch[to_kill] = eid;
                to_kill += 1;
            }
        }
        for i in 0..to_kill {
            let eid = self.despawn_scratch[i];
            self.despawn_by_entity_id(aosoa, eid);
        }
        to_kill as u32
    }

    /// Steps all live bullets via strict-IEEE 4-wide [`step_bullets_simd`] + TTL expiration.
    pub fn step(
        &mut self,
        dt: f32,
        aosoa: &mut AoSoAWorld,
        scene: &StaticScene,
        door_closed: bool,
        player_pos: [f32; 3],
    ) -> BulletSimStepSummary {
        if scene.epoch() != self.cached_scene_epoch {
            self.cached_scene_epoch = scene.epoch();
            scene.rasterize_solid_grid(
                SLICE_SOLID_ORIGIN,
                SLICE_SOLID_CELL_M,
                SLICE_SOLID_W,
                SLICE_SOLID_H,
                0.25,
                3.2,
                0.05,
                GCOL_SHAPE_FLAG_PHYS,
                super::level::SLICE_DOOR_GROUP_ID,
                &mut self.solid_grid,
            );
        }

        let summary = step_bullets_simd(
            aosoa,
            dt,
            &self.solid_grid,
            SLICE_SOLID_ORIGIN[0],
            SLICE_SOLID_ORIGIN[1],
            1.0 / SLICE_SOLID_CELL_M,
            SLICE_SOLID_W as usize,
            SLICE_SOLID_H as usize,
            door_closed,
            SLICE_DOOR_MIN,
            SLICE_DOOR_MAX,
            SLICE_ARENA_BOUNDS,
            player_pos,
            0.55 * 0.55,
            &mut self.despawn_scratch,
        );

        for i in 0..summary.despawn_count {
            let eid = self.despawn_scratch[i];
            self.despawn_by_entity_id(aosoa, eid);
        }

        // TTL expiry pass over active bullets (strictly 0 allocations).
        let mut ttl_kills = 0usize;
        for li in 0..self.capacity {
            if self.active_flags[li] == 0 {
                continue;
            }
            if self.ttl_ticks[li] <= 1 {
                self.despawn_scratch[ttl_kills] = (SLICE_BULLET_ENTITY_BASE + li) as u32;
                ttl_kills += 1;
            } else {
                self.ttl_ticks[li] -= 1;
            }
        }
        for i in 0..ttl_kills {
            let eid = self.despawn_scratch[i];
            self.despawn_by_entity_id(aosoa, eid);
        }

        summary
    }
}
